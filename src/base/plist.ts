/**
 * Minimal Apple property-list readers, pure TS.
 *
 * `Metadata/Properties.plist` in iWork packages is a binary plist
 * (`bplist00`); `Metadata/BuildVersionHistory.plist` is XML. Both are
 * read for version and identity introspection, and the binary form is
 * written when a document is re-identified ({@link encodeBinaryPlist});
 * every other save passes them through byte-identical.
 */
import { APPLE_EPOCH_MS, utf8Decode } from "./bytes.ts";

export type PlistValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | Date
  | PlistValue[]
  | { [key: string]: PlistValue };

/** Parse a binary plist (`bplist00`). Throws on other formats. */
export function parseBinaryPlist(data: Uint8Array): PlistValue {
  if (data.length < 40 || utf8Decode(data.subarray(0, 7)) !== "bplist0") {
    throw new RangeError("not a binary plist");
  }
  const trailer = data.subarray(data.length - 32);
  const offsetIntSize = trailer[6]!;
  const objectRefSize = trailer[7]!;
  const numObjects = Number(readBEUint(trailer, 8, 8));
  const topObject = Number(readBEUint(trailer, 16, 8));
  const offsetTableOffset = Number(readBEUint(trailer, 24, 8));

  const offsets: number[] = [];
  for (let i = 0; i < numObjects; i++) {
    offsets.push(Number(readBEUint(data, offsetTableOffset + i * offsetIntSize, offsetIntSize)));
  }

  const parseAt = (index: number, depth: number): PlistValue => {
    if (depth > 32) throw new RangeError("plist: nesting too deep");
    const offset = offsets[index];
    if (offset === undefined) throw new RangeError("plist: bad object index");
    const marker = data[offset]!;
    const type = marker >> 4;
    let count = marker & 0x0f;
    let pos = offset + 1;
    const readCount = (): void => {
      if (count === 0x0f) {
        const intMarker = data[pos]!;
        if (intMarker >> 4 !== 1) throw new RangeError("plist: expected int count");
        const n = 1 << (intMarker & 0x0f);
        count = Number(readBEUint(data, pos + 1, n));
        pos += 1 + n;
      }
    };
    switch (type) {
      case 0x0:
        if (marker === 0x00) return null;
        if (marker === 0x08) return false;
        if (marker === 0x09) return true;
        throw new RangeError(`plist: unknown marker 0x${marker.toString(16)}`);
      case 0x1: {
        const n = 1 << count;
        const v = readBEUint(data, pos, n);
        return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
      }
      case 0x2: {
        const n = 1 << count;
        const view = new DataView(data.buffer, data.byteOffset + pos, n);
        return n === 4 ? view.getFloat32(0) : view.getFloat64(0);
      }
      case 0x3: {
        const view = new DataView(data.buffer, data.byteOffset + pos, 8);
        return new Date(APPLE_EPOCH_MS + view.getFloat64(0) * 1000);
      }
      case 0x4: {
        readCount();
        return data.slice(pos, pos + count);
      }
      case 0x5: {
        readCount();
        return utf8Decode(data.subarray(pos, pos + count)); // ASCII
      }
      case 0x6: {
        readCount();
        let s = "";
        for (let i = 0; i < count; i++) {
          s += String.fromCharCode((data[pos + i * 2]! << 8) | data[pos + i * 2 + 1]!);
        }
        return s;
      }
      case 0x8: {
        // UID (keyed-archiver reference) — expose as number.
        const n = count + 1;
        return Number(readBEUint(data, pos, n));
      }
      case 0xa: {
        readCount();
        const arr: PlistValue[] = [];
        for (let i = 0; i < count; i++) {
          arr.push(parseAt(Number(readBEUint(data, pos + i * objectRefSize, objectRefSize)), depth + 1));
        }
        return arr;
      }
      case 0xd: {
        readCount();
        const obj: { [key: string]: PlistValue } = {};
        for (let i = 0; i < count; i++) {
          const keyRef = Number(readBEUint(data, pos + i * objectRefSize, objectRefSize));
          const valRef = Number(
            readBEUint(data, pos + (count + i) * objectRefSize, objectRefSize),
          );
          const key = parseAt(keyRef, depth + 1);
          // A dictionary key that is not a string would coerce to garbage
          // like "[object Object]" — better to name the malformation.
          if (typeof key !== "string") {
            throw new RangeError(`plist: non-string dictionary key (0x${keyRef.toString(16)})`);
          }
          obj[key] = parseAt(valRef, depth + 1);
        }
        return obj;
      }
      default:
        throw new RangeError(`plist: unsupported object type 0x${type.toString(16)}`);
    }
  };

  return parseAt(topObject, 0);
}

/** Extract the <string> values of a simple XML plist (BuildVersionHistory). */
export function xmlPlistStrings(data: Uint8Array): string[] {
  const text = utf8Decode(data);
  const out: string[] = [];
  const re = /<string>([\s\S]*?)<\/string>/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push(
      m[1]!
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&"),
    );
  }
  return out;
}

function readBEUint(b: Uint8Array, pos: number, n: number): bigint {
  let v = 0n;
  for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(b[pos + i] ?? 0);
  return v;
}

/**
 * Encode a value as a binary plist (`bplist00`).
 *
 * Writes the object table in document order with the trailer the readers
 * expect (object-ref and offset-int sizes as small as the counts allow),
 * which is also what CoreFoundation writes for a flat dictionary of
 * strings and booleans, so a `Properties.plist` encoded here parses back
 * to the same value through {@link parseBinaryPlist}. Byte equality with
 * Apple's writer is not a goal: the apps rewrite the file on every save.
 */
export function encodeBinaryPlist(value: PlistValue): Uint8Array {
  const objects: Uint8Array[] = [];
  const encodeHeader = (type: number, count: number): number[] => {
    if (count < 15) return [(type << 4) | count];
    return [(type << 4) | 0x0f, ...encodeIntBytes(count)];
  };
  const encodeIntBytes = (n: number | bigint): number[] => {
    const v = BigInt(n);
    if (v < 0n) {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setBigInt64(0, v);
      return [0x13, ...b];
    }
    if (v < 256n) return [0x10, Number(v)];
    if (v < 65536n) return [0x11, Number(v >> 8n), Number(v & 0xffn)];
    if (v < 4294967296n) return [0x12, ...bigEndian(v, 4)];
    return [0x13, ...bigEndian(v, 8)];
  };
  const add = (bytes: number[] | Uint8Array): number => {
    objects.push(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes));
    return objects.length - 1;
  };
  const encode = (v: PlistValue): number => {
    if (v === null) return add([0x00]);
    if (typeof v === "boolean") return add([v ? 0x09 : 0x08]);
    if (typeof v === "bigint") return add(encodeIntBytes(v));
    if (typeof v === "number") {
      if (Number.isInteger(v)) return add(encodeIntBytes(v));
      const b = new Uint8Array(9);
      b[0] = 0x23;
      new DataView(b.buffer, 1).setFloat64(0, v);
      return add(b);
    }
    if (v instanceof Date) {
      const b = new Uint8Array(9);
      b[0] = 0x33;
      new DataView(b.buffer, 1).setFloat64(0, (v.getTime() - APPLE_EPOCH_MS) / 1000);
      return add(b);
    }
    if (v instanceof Uint8Array) return add([...encodeHeader(0x4, v.length), ...v]);
    if (typeof v === "string") {
      // ASCII strings use the 0x5 form; anything else is UTF-16BE (0x6).
      // eslint-disable-next-line no-control-regex
      if (/^[\x00-\x7f]*$/.test(v)) {
        const ascii: number[] = [];
        for (let i = 0; i < v.length; i++) ascii.push(v.charCodeAt(i));
        return add([...encodeHeader(0x5, v.length), ...ascii]);
      }
      const units: number[] = [];
      for (let i = 0; i < v.length; i++) {
        const u = v.charCodeAt(i);
        units.push(u >> 8, u & 0xff);
      }
      return add([...encodeHeader(0x6, v.length), ...units]);
    }
    if (Array.isArray(v)) {
      const slot = add([]); // placeholder, filled once the refs are known
      const refs = v.map(encode);
      pending.push({ slot, header: encodeHeader(0xa, refs.length), refs });
      return slot;
    }
    const keys = Object.keys(v);
    const slot = add([]);
    const keyRefs = keys.map((k) => encode(k));
    const valueRefs = keys.map((k) => encode(v[k]!));
    pending.push({ slot, header: encodeHeader(0xd, keys.length), refs: [...keyRefs, ...valueRefs] });
    return slot;
  };
  const pending: { slot: number; header: number[]; refs: number[] }[] = [];
  const top = encode(value);
  const refSize = byteSizeFor(objects.length);
  for (const { slot, header, refs } of pending) {
    const body: number[] = [];
    for (const r of refs) body.push(...bigEndian(BigInt(r), refSize));
    objects[slot] = Uint8Array.from([...header, ...body]);
  }
  const header = new TextEncoder().encode("bplist00");
  let size = header.length;
  const offsets: number[] = [];
  for (const o of objects) {
    offsets.push(size);
    size += o.length;
  }
  const offsetSize = byteSizeFor(size);
  const out = new Uint8Array(size + offsets.length * offsetSize + 32);
  out.set(header, 0);
  let pos = header.length;
  for (const o of objects) {
    out.set(o, pos);
    pos += o.length;
  }
  for (const off of offsets) {
    out.set(bigEndian(BigInt(off), offsetSize), pos);
    pos += offsetSize;
  }
  const trailer = new Uint8Array(32);
  trailer[6] = offsetSize;
  trailer[7] = refSize;
  trailer.set(bigEndian(BigInt(objects.length), 8), 8);
  trailer.set(bigEndian(BigInt(top), 8), 16);
  trailer.set(bigEndian(BigInt(size), 8), 24);
  out.set(trailer, pos);
  return out;
}

function byteSizeFor(n: number): number {
  if (n < 256) return 1;
  if (n < 65536) return 2;
  if (n < 4294967296) return 4;
  return 8;
}

function bigEndian(v: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
