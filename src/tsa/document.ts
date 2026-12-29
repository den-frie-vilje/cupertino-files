/**
 * IWorkDocument — the app-agnostic base class for Pages, Numbers and
 * Keynote documents. Everything built on the shared families (TSP packaging,
 * TSWP text, TSS styles, TSD drawables) lives here; app subclasses add their
 * own object-graph roots (TP.* / TN.* / KN.*).
 *
 * Version awareness: the constructor never rejects a file for being newer
 * than this library. Instead {@link FormatInfo} surfaces the declared
 * versions and any compatibility notes as warnings, and the RawMessage layer
 * guarantees that unknown fields, types and components survive a load→save
 * round-trip untouched. This is the same posture the apps themselves take
 * (forward-compatible readers, additive schema evolution).
 */
import { drawableParent } from "../tsd/schema.ts";
import { keynoteContainerParent } from "../keynote/schema.ts";
import { IWorkContainer } from "../tsp/package.ts";
import {
  ObjectStore,
  type ContainerParentResolver,
  type ReferenceExtractor,
} from "../tsp/store.ts";
import type { IwaObject } from "../tsp/iwa.ts";
import { RawMessage } from "../base/protobuf.ts";
import {
  KEYNOTE_TYPES,
  NUMBERS_TYPES,
  PAGES_TYPES,
  SHARED_TYPES,
  typeName,
  type IWorkApp,
} from "../tsp/registry.ts";
import { encodeBinaryPlist, parseBinaryPlist, xmlPlistStrings, type PlistValue } from "../base/plist.ts";
import { randomUuid } from "../base/uuid.ts";
import { utf8Decode, utf8Encode } from "../base/bytes.ts";
import {
  buildCompatibilityReport,
  eraOf,
  IWorkVersion,
  probeStructure,
  summarizeCompatibility,
  type CompatibilityReport,
  type IWorkEra,
} from "../tsp/version.ts";
import { SHARED_REFERENCE_EXTRACTORS } from "./extractors.ts";
import { StorageKind, TSWP_TYPE } from "../tswp/schema.ts";
import { TSS_TYPE } from "../tss/schema.ts";
import { TextStorage, verifyTextStorageIntegrity } from "../tswp/textstorage.ts";
import { chartToMarkdown, joinBlocks, namedTable, storageToMarkdown, type MarkdownOptions } from "./markdown.ts";
import { StylesheetModel } from "../tss/stylesheet.ts";
import { tableInfoOwner } from "../tst/tables.ts";
import { DrawableModel, findDrawableCore } from "../tsd/drawables.ts";
import { imagesOf, type ImageModel } from "../tsd/images.ts";
import { chartsOf, type ChartModel } from "../tsch/charts.ts";
import { tablesOf, verifyCellStorageIntegrity, type AuditFinding, type TableModel } from "../tst/tables.ts";

/**
 * The container-parent rule, composed per app.
 *
 * The shared map in `tsd/schema.ts` covers the shared-range drawable type
 * ids, which mean the same thing in every app. Keynote's placeholders sit
 * at app-local ids (7 and 12 are other archives entirely in Pages and
 * Numbers), so their rule joins only when the store is a Keynote store —
 * for `load` and `open` alike.
 */
function containerParentFor(app: IWorkApp): ContainerParentResolver {
  if (app !== "keynote") return (type, message) => drawableParent(type, message) ?? tableInfoOwner(type, message);
  return (type, message) =>
    keynoteContainerParent(type, message) ?? drawableParent(type, message) ?? tableInfoOwner(type, message);
}

// TSP.PackageMetadata version fields.
const PKG_READ_VERSION = 5;
const PKG_WRITE_VERSION = 6;
const PKG_FILE_FORMAT_VERSION = 7;

/** Versions and identity read from the package (all optional, never gating). */
export class FormatInfo {
  /** TSP.PackageMetadata read/write/file-format version triples. */
  readVersion: number[] = [];
  writeVersion: number[] = [];
  fileFormatVersion: number[] = [];
  /** `fileFormatVersion` string from Metadata/Properties.plist (e.g. "14.1.1"). */
  propertiesFileFormatVersion: string | undefined;
  documentUUID: string | undefined;
  /** Build strings from Metadata/BuildVersionHistory.plist (template + app builds). */
  buildHistory: string[] = [];
  /** Non-fatal compatibility observations. */
  warnings: string[] = [];

  static read(container: IWorkContainer, packageMetadata: RawMessage): FormatInfo {
    const info = new FormatInfo();
    info.readVersion = packageMetadata.getPackedVarints(PKG_READ_VERSION).map(Number);
    info.writeVersion = packageMetadata.getPackedVarints(PKG_WRITE_VERSION).map(Number);
    info.fileFormatVersion = packageMetadata.getPackedVarints(PKG_FILE_FORMAT_VERSION).map(Number);
    const others = container.otherFiles();
    const props = others.get("Metadata/Properties.plist");
    if (props) {
      try {
        const plist = parseBinaryPlist(props) as { [k: string]: PlistValue };
        if (typeof plist["fileFormatVersion"] === "string") {
          info.propertiesFileFormatVersion = plist["fileFormatVersion"];
        }
        if (typeof plist["documentUUID"] === "string") {
          info.documentUUID = plist["documentUUID"];
        }
      } catch {
        info.warnings.push("Metadata/Properties.plist could not be parsed (non-fatal)");
      }
    }
    const history = others.get("Metadata/BuildVersionHistory.plist");
    if (history) {
      try {
        info.buildHistory = xmlPlistStrings(history);
      } catch {
        /* ignore */
      }
    }
    return info;
  }
}

export interface DocumentStats {
  app: IWorkApp;
  components: { name: string; objects: number }[];
  objectCount: number;
  typeHistogram: Map<string, number>;
}

export class IWorkDocument {
  readonly container: IWorkContainer;
  readonly store: ObjectStore;
  readonly format: FormatInfo;

  protected constructor(container: IWorkContainer, store: ObjectStore) {
    this.container = container;
    this.store = store;
    this.format = FormatInfo.read(container, store.packageMetadata.message);
  }

  /**
   * Load any modern iWork document, auto-detecting the app. Prefer the app
   * subclasses' `load` when the type is known — they expose richer APIs.
   */
  static open(bytes: Uint8Array): IWorkDocument {
    const container = IWorkContainer.fromBytes(bytes);
    const app = detectApp(container);
    const store = new ObjectStore(container, {
      app,
      referenceExtractors: SHARED_REFERENCE_EXTRACTORS,
      // Same rule the app subclasses inject via loadStore — open() must not
      // scan references differently from PagesDocument.load and friends.
      containerParentOf: containerParentFor(app),
    });
    return new IWorkDocument(container, store);
  }

  protected static loadStore(
    bytes: Uint8Array,
    app: IWorkApp,
    extractors: ReadonlyMap<number, ReferenceExtractor>,
  ): { container: IWorkContainer; store: ObjectStore } {
    const container = IWorkContainer.fromBytes(bytes);
    const store = new ObjectStore(container, {
      app,
      referenceExtractors: extractors,
      // The drawable parent rule, injected so tsp never imports a family.
      containerParentOf: containerParentFor(app),
    });
    return { container, store };
  }

  get app(): IWorkApp {
    return this.store.app;
  }

  /** Every text storage in the document (bodies, headers, cells, notes …). */
  textStorages(kind?: StorageKind): TextStorage[] {
    const out: TextStorage[] = [];
    for (const { obj } of this.store.allObjects()) {
      if (obj.type !== TSWP_TYPE.STORAGE) continue;
      const storage = new TextStorage(this.store, obj);
      if (kind === undefined || storage.kind === kind) out.push(storage);
    }
    return out;
  }

  /** All stylesheets (document + theme). */
  stylesheets(): StylesheetModel[] {
    const out: StylesheetModel[] = [];
    for (const { obj } of this.store.allObjects()) {
      if (obj.type === TSS_TYPE.STYLESHEET) out.push(new StylesheetModel(this.store, obj));
    }
    return out;
  }

  /** Every object that carries drawable geometry (shapes, images, boxes). */
  drawables(): DrawableModel[] {
    const out: DrawableModel[] = [];
    for (const { obj } of this.store.allObjects()) {
      // Cheap pre-filter: drawable archives live in the TSD/TSWP/app ranges;
      // findDrawableCore does the authoritative structural check.
      try {
        if (findDrawableCore(obj.message)) out.push(new DrawableModel(this.store, obj));
      } catch {
        /* opaque/corrupt payloads are skipped, never fatal */
      }
    }
    return out;
  }

  /** Every chart, with its plotted data (see ChartModel). */
  charts(): ChartModel[] {
    return chartsOf(this.store);
  }

  /** Every image, with filter/mask access (see ImageModel). */
  images(): ImageModel[] {
    return imagesOf(this.store);
  }

  /**
   * Every table (see TableModel).
   *
   * Lives on the base because tables are not a Numbers feature: Pages
   * documents and Keynote slides embed the same TST archives, and the
   * reading and writing code is identical for all three.
   */
  tables(): TableModel[] {
    return tablesOf(this.store);
  }

  /**
   * Every fault this library knows how to recognise offline, across the
   * whole document — the checks a person otherwise performs by opening
   * the file in an app. Each finding names a state some review round
   * has already watched an app refuse, repair destructively, or render
   * against the author's intent. `save()` refuses the `error` classes
   * it can see; `audit()` reports them without saving, warnings
   * included, so a builder can ask "what would a person object to?"
   * before shipping a document.
   *
   * @agentTool audit_document
   */
  audit(): AuditFinding[] {
    const findings: AuditFinding[] = [];
    for (const storage of this.textStorages()) {
      const violation = storage.tablePositionViolation();
      if (violation) {
        findings.push({
          severity: "error",
          code: "text/table-position",
          message:
            `text storage ${storage.object.identifier}: table_${violation.table} entry at ` +
            `position ${violation.position} with text length ${storage.text.length} — the app ` +
            `repairs this with document-wide style loss`,
        });
      }
    }
    for (const table of this.tables()) findings.push(...table.audit());
    return findings;
  }

  /**
   * The document as Markdown: paragraphs as paragraphs, headings by their
   * named style, list paragraphs as list items, tables as pipe tables and
   * charts as a table of their series. Pages, Numbers and Keynote each
   * arrange this in their own structure — body, sheets, slides. Pictures
   * are written through `images`, a sink that places each one and
   * returns its link; without it they are left out.
   * @agentTool export_document
   */
  toMarkdown(options: MarkdownOptions = {}): string {
    return joinBlocks([
      ...this.textStorages().map((s) => storageToMarkdown(s, options)),
      ...this.tables().map((t) => namedTable(t, 3)),
      ...this.charts().map((c) => chartToMarkdown(c)),
    ]);
  }

  /** Concatenated plain text of all in-document storages (reading order approximation). */
  allText(): string {
    return this.textStorages()
      .map((s) => s.text)
      .filter((t) => t.length > 0)
      .join("\n");
  }

  object(id: bigint): IwaObject | undefined {
    return this.store.object(id);
  }

  typeNameOf(obj: IwaObject): string | undefined {
    return typeName(obj.type, this.app);
  }

  stats(): DocumentStats {
    const histogram = new Map<string, number>();
    let count = 0;
    for (const { obj } of this.store.allObjects()) {
      count++;
      const name = typeName(obj.type, this.app) ?? `type ${obj.type}`;
      histogram.set(name, (histogram.get(name) ?? 0) + 1);
    }
    return {
      app: this.app,
      components: this.store.components.map((c) => ({ name: c.name, objects: c.objects.length })),
      objectCount: count,
      typeHistogram: histogram,
    };
  }

  /**
   * What this library can and cannot do with THIS document: declared
   * versions, the era they place it in, structural probes (unknown type
   * IDs, cell-storage generation, patch archives, collaboration state) and
   * any unsupported features. Loading never fails on version grounds — this
   * is how a caller finds out what to expect.
   */
  compatibility(): CompatibilityReport {
    const f = this.format;
    return buildCompatibilityReport({
      app: this.app,
      formatVersion: IWorkVersion.parse(f.propertiesFileFormatVersion),
      packageFormatVersion: IWorkVersion.parse(f.fileFormatVersion),
      readVersion: IWorkVersion.parse(f.readVersion),
      writeVersion: IWorkVersion.parse(f.writeVersion),
      appBuilds: f.buildHistory,
      probe: probeStructure(this.store),
    });
  }

  /** One-line human summary of {@link compatibility}. */
  compatibilitySummary(): string {
    return summarizeCompatibility(this.compatibility());
  }

  /** Format era this document was written by (see tsp/version.ts). */
  get era(): IWorkEra {
    return eraOf(
      IWorkVersion.parse(this.format.propertiesFileFormatVersion) ??
        IWorkVersion.parse(this.format.fileFormatVersion),
    );
  }

  /**
   * Drop archives nothing can reach, returning how many went.
   *
   * **What this collects today is very little, and that is worth knowing
   * before reaching for it.** Removing a sheet or a table unlinks it from
   * the document tree, but the calc engine keeps its own references to
   * every table it ever knew, so those archives stay genuinely reachable.
   * The gap is in *removal* — unregistering a table's formula owners is
   * calc-engine surgery this library does not do yet — not in the walk.
   * What compaction does reclaim is objects created and then abandoned,
   * and the Data/ files (a removed picture's bytes) that no surviving
   * object names; the count is archives and files together.
   *
   * Roots are the package metadata, each component's first object, and
   * every selection archive; see {@link ObjectStore.prune} for the scan and
   * for why it errs towards keeping things, and {@link ObjectStore.collectData}
   * for how a file is known to be live. It is a no-op on every
   * untouched document in the corpus, which is the property that matters:
   * a collector that trims a file nobody edited is broken.
   */
  compact(): number {
    return this.store.prune(this.pruneRoots()) + this.store.collectData();
  }

  /**
   * Give the document an identity of its own, as the apps' Save As does.
   *
   * `Metadata/Properties.plist` names a document four ways, and a copy
   * is meant to keep only one of them. Measured on Pages Save As (iwork-rs,
   * FORMAT.md §11, confirmed by resaving the result in all three apps):
   * `documentUUID`, `shareUUID` and `privateUUID` are minted anew (the first
   * two equal, as in every file of this corpus), `versionUUID` is new with
   * `revision` carrying it, `stableDocumentUUID`, the lineage, is kept, and
   * `Metadata/DocumentIdentifier` is rewritten to the new `documentUUID`.
   * A byte copy the apps open gets the same treatment from the app itself;
   * one re-identified here is left alone, which is what makes the
   * identity settled rather than pending.
   *
   * Only keys the file already carries are written, because the key set
   * differs by era (six keys in 2013-era files, ten now), and the
   * generation before `::` in `revision` is kept, since Save As was
   * measured on generation 0 only. `blankFrom` calls this, so documents
   * stamped from one template stop sharing the template's identity.
   * Whether a shared identity does harm outside iCloud is not measured;
   * the app's own behaviour on a copy is the evidence that it matters.
   */
  reidentify(): void {
    const others = this.container.otherFiles();
    const name = [...others.keys()].find((k) => k.endsWith("Metadata/Properties.plist"));
    if (name === undefined) return;
    const props = parseBinaryPlist(others.get(name)!);
    if (props === null || typeof props !== "object" || Array.isArray(props) || props instanceof Uint8Array || props instanceof Date) {
      return;
    }
    const document = randomUuid().toUpperCase();
    const version = randomUuid().toUpperCase();
    const next: { [key: string]: PlistValue } = { ...props };
    if ("documentUUID" in next) next["documentUUID"] = document;
    if ("shareUUID" in next) next["shareUUID"] = document;
    if ("privateUUID" in next) next["privateUUID"] = randomUuid().toUpperCase();
    if ("versionUUID" in next) next["versionUUID"] = version;
    if (typeof next["revision"] === "string") {
      const generation = next["revision"].split("::")[0] ?? "0";
      next["revision"] = `${generation}::${version}`;
    }
    this.store.pendingFiles.set(name, encodeBinaryPlist(next));
    const identifier = [...others.keys()].find((k) => k.endsWith("Metadata/DocumentIdentifier"));
    if (identifier !== undefined) {
      const old = utf8Decode(others.get(identifier)!);
      // Keep whatever trailing newline the file had.
      this.store.pendingFiles.set(identifier, utf8Encode(old.replace(/[0-9A-Fa-f-]{36}/, document)));
    }
  }

  /**
   * Objects that must survive {@link compact}.
   *
   * The package metadata anchors the component and data tables, and each
   * component's first object anchors that component — a component whose
   * objects all vanished would still be listed in the metadata, which is a
   * worse state than a few extra archives.
   */
  protected pruneRoots(): bigint[] {
    const roots: bigint[] = [2n];
    for (const component of this.store.components) {
      const first = component.objects[0];
      if (first) roots.push(first.identifier);
    }
    // Selection archives — which cell was active, which slide was showing —
    // are the one category of object nothing in the document points at.
    // They are view state the apps restore on open, not garbage, and a
    // reachability walk has no way to tell the difference. Rooting them by
    // type is narrower and more honest than loosening the walk.
    for (const { obj } of this.store.allObjects()) {
      if ((this.store.typeNameOf(obj) ?? "").endsWith("SelectionArchive")) {
        roots.push(obj.identifier);
      }
    }
    return roots;
  }

  save(): Uint8Array {
    // Refuse to persist a record whose text reference resolves to nothing —
    // the file would open, and those cells would be empty. Scoped to tables
    // whose storage changed this session, so loading and re-saving a
    // document costs nothing.
    verifyCellStorageIntegrity(this.store);
    // Likewise a text storage whose attribute tables place entries where
    // no app file does — the app repairs those with document-wide style
    // loss. Scoped to storages edited this session.
    verifyTextStorageIntegrity(this.store);
    return this.store.save();
  }
}

/**
 * Detect which app produced a container by scoring app-exclusive type IDs.
 * Data-driven from the registry, so new type additions refine rather than
 * break detection.
 */
export function detectApp(container: IWorkContainer): IWorkApp {
  const store = new ObjectStore(container, { app: "pages" });
  const scores: Record<IWorkApp, number> = { pages: 0, keynote: 0, numbers: 0 };
  for (const { obj } of store.allObjects()) {
    const t = obj.type;
    const inShared = SHARED_TYPES[t] !== undefined;
    if (inShared) continue;
    if (PAGES_TYPES[t] !== undefined) scores.pages++;
    if (KEYNOTE_TYPES[t] !== undefined) scores.keynote++;
    if (NUMBERS_TYPES[t] !== undefined) scores.numbers++;
  }
  // The ambiguous low IDs (1 = app DocumentArchive in both KN and TN) cancel
  // out; app-unique ranges (TP 10000+, KN slides, TN 12000+) decide.
  let best: IWorkApp = "pages";
  for (const app of ["keynote", "numbers"] as const) {
    if (scores[app] > scores[best]) best = app;
  }
  return best;
}
