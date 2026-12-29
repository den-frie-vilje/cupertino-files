import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "./harness.ts";
import { encodeBinaryPlist, parseBinaryPlist, type PlistValue } from "../src/base/plist.ts";
import { IWorkContainer } from "../src/tsp/package.ts";
import { utf8Decode } from "../src/base/bytes.ts";
import { IWorkDocument, KeynoteDocument, NumbersDocument, PagesDocument } from "../src/index.ts";

const FIXTURES = new URL("../fixtures/", import.meta.url);
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(name, FIXTURES)));
const fixtures = () => readdirSync(FIXTURES).filter((f) => /\.(pages|numbers|key)$/.test(f));

type Dict = { [key: string]: PlistValue };
function properties(doc: IWorkDocument): Dict {
  const others = doc.container.otherFiles();
  const name = [...others.keys()].find((k) => k.endsWith("Metadata/Properties.plist"))!;
  return parseBinaryPlist(others.get(name)!) as Dict;
}
function identifier(doc: IWorkDocument): string {
  const others = doc.container.otherFiles();
  const name = [...others.keys()].find((k) => k.endsWith("Metadata/DocumentIdentifier"))!;
  return utf8Decode(others.get(name)!).trim();
}

describe("binary plist writer", () => {
  it("round-trips every fixture's Properties.plist through parse and encode", () => {
    let count = 0;
    for (const f of fixtures()) {
      let c: IWorkContainer;
      try {
        c = IWorkContainer.fromBytes(fixture(f));
      } catch {
        continue;
      }
      const bytes = c.otherFiles().get("Metadata/Properties.plist");
      if (!bytes) continue;
      const value = parseBinaryPlist(bytes);
      expect(JSON.stringify(parseBinaryPlist(encodeBinaryPlist(value)))).toBe(JSON.stringify(value));
      count++;
    }
    expect(count).toBeGreaterThan(70);
  });

  it("encodes every value kind the parser reads", () => {
    const value: PlistValue = {
      ascii: "plain",
      unicode: "æøå",
      flag: true,
      off: false,
      nothing: null,
      small: 7,
      wide: 70000,
      real: 2.5,
      when: new Date(1700000000000),
      bytes: new Uint8Array([1, 2, 3]),
      list: ["a", 1, [true]],
    };
    const back = parseBinaryPlist(encodeBinaryPlist(value)) as Dict;
    expect(back["ascii"]).toBe("plain");
    expect(back["unicode"]).toBe("æøå");
    expect(back["flag"]).toBe(true);
    expect(back["off"]).toBe(false);
    expect(back["nothing"]).toBe(null);
    expect(back["small"]).toBe(7);
    expect(back["wide"]).toBe(70000);
    expect(back["real"]).toBe(2.5);
    expect((back["when"] as Date).getTime()).toBe(1700000000000);
    expect([...(back["bytes"] as Uint8Array)]).toEqual([1, 2, 3]);
    expect(back["list"]).toEqual(["a", 1, [true]]);
  });
});

describe("the corpus agrees on how a document names itself", () => {
  it("shareUUID equals documentUUID and DocumentIdentifier equals both, in every fixture", () => {
    let count = 0;
    for (const f of fixtures()) {
      let doc: IWorkDocument;
      try {
        doc = IWorkDocument.open(fixture(f));
      } catch {
        continue;
      }
      const p = properties(doc);
      expect(p["shareUUID"]).toBe(p["documentUUID"]);
      expect(identifier(doc)).toBe(p["documentUUID"]);
      count++;
    }
    expect(count).toBeGreaterThan(70);
  });

  it("the key set varies by era, so a writer keeps the keys a file has", () => {
    // Current files carry ten keys; a 2013-era file carries six and one
    // mid-era file merges two of the booleans into one key.
    const keySets = new Set<string>();
    for (const f of fixtures()) {
      let doc: IWorkDocument;
      try {
        doc = IWorkDocument.open(fixture(f));
      } catch {
        continue;
      }
      keySets.add(Object.keys(properties(doc)).sort().join(","));
    }
    expect(keySets.size).toBeGreaterThan(3);
  });
});

describe("reidentify", () => {
  const cases: [string, { blankFrom(t: Uint8Array): IWorkDocument; blank(): IWorkDocument }][] = [
    ["zenodo-v26.1-hyperlinks-masks.key", KeynoteDocument],
    ["numbers-parser-v26.1-date-formats.numbers", NumbersDocument],
    ["draftjs-v2.3-comments.pages", PagesDocument],
  ];

  it("mints the four identities Save As mints and keeps the lineage", () => {
    for (const [name, D] of cases) {
      const template = fixture(name);
      const before = properties(IWorkDocument.open(template));
      const doc = IWorkDocument.open(D.blankFrom(template).save());
      const after = properties(doc);
      expect(after["documentUUID"]).not.toBe(before["documentUUID"]);
      expect(after["shareUUID"]).toBe(after["documentUUID"]);
      expect(after["versionUUID"]).not.toBe(before["versionUUID"]);
      expect(after["revision"]).toBe(`0::${after["versionUUID"] as string}`);
      if (before["privateUUID"] !== undefined) {
        expect(after["privateUUID"]).not.toBe(before["privateUUID"]);
      }
      expect(after["stableDocumentUUID"]).toBe(before["stableDocumentUUID"]);
      expect(after["fileFormatVersion"]).toBe(before["fileFormatVersion"]);
      expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
      expect(identifier(doc)).toBe(after["documentUUID"]);
      expect(doc.format.documentUUID).toBe(after["documentUUID"]);
    }
  });

  it("gives two documents from one template, and two from nothing, different identities", () => {
    for (const [name, D] of cases) {
      const template = fixture(name);
      const a = properties(IWorkDocument.open(D.blankFrom(template).save()));
      const b = properties(IWorkDocument.open(D.blankFrom(template).save()));
      expect(a["documentUUID"]).not.toBe(b["documentUUID"]);
      const c = properties(IWorkDocument.open(D.blank().save()));
      const d = properties(IWorkDocument.open(D.blank().save()));
      expect(c["documentUUID"]).not.toBe(d["documentUUID"]);
    }
  });

  it("keeps the revision generation a file already has", () => {
    // A 2018 deck carries generation 463; Save As was measured at 0 only,
    // so the generation is kept and the version part moves.
    const doc = KeynoteDocument.load(fixture("tika-testKeynote2018.key"));
    const before = properties(doc);
    expect((before["revision"] as string).startsWith("463::")).toBe(true);
    doc.reidentify();
    const after = properties(KeynoteDocument.load(doc.save()));
    expect(after["revision"]).toBe(`463::${after["versionUUID"] as string}`);
  });

  it("leaves Properties.plist in place in the package rather than appending it", () => {
    const doc = KeynoteDocument.load(fixture("zenodo-v26.1-hyperlinks-masks.key"));
    const order = (bytes: Uint8Array) => [...IWorkContainer.fromBytes(bytes).otherFiles().keys()];
    const before = order(fixture("zenodo-v26.1-hyperlinks-masks.key"));
    doc.reidentify();
    expect(order(doc.save())).toEqual(before);
  });
});
