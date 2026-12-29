# The modern Apple iWork file format (IWA), reverse-engineered

This document specifies the file format used by Apple Pages, Numbers, and
Keynote since 2013 ("iWork '13" through the current 2025/26 releases), at the
level of detail needed to **read and write** documents that the apps accept.
It is the specification behind the `cupertino-files` TypeScript implementation in
this repository.

Sources: black-box analysis of real files (see `fixtures/`), the proto-dump
schema extractions under `proto/`, behavioral analysis of two
proven-in-production open-source writers (`keynote-parser`, `numbers-parser`),
and a 2026 live dump of the apps' type registries. Line-level citations for
every load-bearing claim are collected in `research/format-invariants.md`.

Notation: `Message.field = N` gives protobuf field numbers. All multi-byte
integers are little-endian unless noted. "The apps" = Pages, Numbers, and
Keynote for macOS/iOS/iCloud.

---

## 1. Format generations

| Generation | Container | Content encoding | This library |
|---|---|---|---|
| iWork '05–'09 | `.pages/.numbers/.key` bundle or zip | gzipped XML (`index.xml.gz`) | detected, rejected with a clear error |
| iWork '13+ (**IWA**) | zip / bundle, see §2 | Snappy-compressed protobuf streams (`.iwa`) | full support |

The IWA generation has been structurally stable from 2013 through today:
Apple evolves it by **adding** protobuf fields and type IDs, never by
reusing or reshaping existing ones (verified by diffing the 2013, 14.4,
15.1 and 15.4 schema dumps: every shared field number is unchanged; changes are
additions plus a handful of renames). Version markers moved from "5.x" to year-based
"26.x" in 2025 with no structural change.

## 2. Package container

A modern iWork document is one of three shapes (all produced by current
apps depending on save options; all must be supported):

```
1. flat zip                    2. nested zip                 3. directory bundle
   Index/Document.iwa             Index.zip ─┐                  (same as 1 or 2 but
   Index/Metadata.iwa               └─ Index/*.iwa               as a folder on disk)
   Index/…                        Metadata/…
   Metadata/Properties.plist      Data/…
   Data/…                         preview.jpg
   preview.jpg
```

Either shape may additionally be wrapped in a single top-level directory
inside the zip (for example `Project Proposal.pages/…`)—produced when a bundle
directory is zipped. Detect by finding the common leading path component.

Notes:

- Zip entries may be STORED or DEFLATEd (Apple uses STORED; third-party
  zips of bundles often deflate). Read via the central directory (local
  headers can carry zero sizes + data descriptors). Writers should emit
  STORED—every `.iwa` is already compressed.
- `Metadata/Properties.plist`—**binary plist**; keys include
  `fileFormatVersion` (for example `"14.1.1"`), `documentUUID`, `versionUUID`,
  `revision`, `isMultiPage`, `stableDocumentUUID`, `shareUUID`.
- `Metadata/DocumentIdentifier`—bare UUID text (equals `documentUUID`).
  A document names itself four ways, and a copy keeps one: Save As mints
  `documentUUID`, `shareUUID` (equal to it in all 80 fixtures),
  `privateUUID` and `versionUUID`, moves `revision`
  (`<generation>::<versionUUID>`) and keeps `stableDocumentUUID`, the
  lineage. The key set varies by era, from six keys to ten, so a writer
  changes the keys a file has and adds none (`reidentify`).
- `Metadata/BuildVersionHistory.plist`—XML plist array of build strings,
  for example `Template: Blank (2014-07-09 11:15)`, `M5.5.3-2152-2`.
- `Data/`—media referenced by the document (images etc.), addressed by a
  **separate identifier space** (see §5.4).
- `preview*.jpg`—QuickLook previews; optional, opaque.
- **Writers must pass every non-`.iwa` file through byte-identical.** The
  apps regenerate previews and metadata themselves; third-party rewriting
  of these files is neither needed nor safe.
- A **password-protected** document contains an `.iwph` entry (iWork
  protection header); the whole package is then encrypted and unreadable
  without the password. Detect and refuse.
- **Apple's zip writer, for the byte-faithful:** general-purpose flags
  `0x0000` (no UTF-8 bit), version-needed 20, version-made-by 62, no
  central-directory extras or comments. `Metadata/*` and the root
  `preview*.jpg` local headers carry a redundant ZIP64 extended-info extra
  (id `0x0001`, both sizes as 64-bit values, while the real sizes also sit
  in the 32-bit fields); `Index/*` and `Data/*` never do—1895 of 1895
  top-level IWA entries across this corpus are bare. In incrementally saved
  documents the **local records' physical order can differ from the
  central directory's order**; both orders are meaningful and must be
  preserved independently to reproduce the file.

## 3. `.iwa` files: Snappy chunk framing

Every `Index/*.iwa` file is a sequence of chunks:

```
offset 0: 01 byte  chunk type      — always 0x00
          03 bytes payload length  — 24-bit little-endian, length of the
                                     compressed payload that follows
          N bytes  payload         — one raw Snappy block
(repeat until end of file)
```

**Not every component uses this framing.** A component's first bytes
identify its codec: `0x00` starts the Snappy chunking above, while `bvxn` /
`bvx1` / `bvx2` / `bvx-` / `bvx$` are Apple **LZFSE/LZVN** containers.
Collaboration-mode documents write `Index/OperationStorage.iwa` as LZFSE
while every other component in the same package uses Snappy—so a package
can mix codecs, and a reader must detect per component rather than assume.
(`Index/ActivityStream.iwa` is another component seen only in that mode.)
A reader that fails the whole document over one such component throws away
the many that parse fine; this library reports them as opaque, preserves
their bytes verbatim, and loads the rest.

The LZFSE container is a sequence of blocks, each opening with a 4-byte
magic: `bvx-` raw bytes (header: `n_raw_bytes`), `bvxn` one
LZVN-compressed block (header: `n_raw_bytes`, `n_payload_bytes`),
`bvx1`/`bvx2` FSE-entropy-coded blocks, `bvx$` end of stream. The one
measured iWork specimen is a single LZVN block. `decodeLzfseStream`
decodes the raw and LZVN forms (LZVN per Apple's published reference—a
byte-code of literal/match ops with small/medium/large/previous
distance encodings); the FSE forms are refused with a precise error.
What the decoded `OperationStorage` payload *means* is unmeasured—the
document model keeps such components opaque until a specimen exists.

The Snappy framing itself is **not** the standard Snappy framing format:
there is no `sNaPpY` stream identifier and no CRC-32C anywhere. Each payload is a standalone raw
Snappy block (its own uncompressed-length varint preamble + literal/copy
tags). Apple writes chunks of ≤ 64 KiB uncompressed; copy back-references
never cross chunk boundaries.

Decoding: decompress each chunk and **concatenate**—a protobuf archive may
straddle chunk boundaries. Encoding: split the archive stream at 64 KiB
boundaries and Snappy-compress each piece. (The apps tolerate chunks whose
payload fails Snappy decoding by treating them as stored-uncompressed;
writers never emit that.)

### 3.1 Which Snappy, exactly

Apple links stock [google/snappy], and its compressor output is
reproducible bit for bit—which vintage depends on when the writing app
shipped:

- **2013–2016 writers** emit the classic `CompressFragment` (snappy
  ≤ 1.1.8): linear scan acceleration (`skip++ >> 5`), top-bits hashing.
- **2023+ writers** emit the 1.1.9 (2020) rewrite: each restart begins
  with an unrolled probe of the next 16 positions, the accelerator grows
  geometrically (`skip += skip >> 5`), and a smaller-than-16 KiB input
  hashes with the bits just above the 2-byte entry stride, so only
  full-size hash tables coincide with the classic form.

Across this repository's corpus, 1884 of 1895 stored components re-encode
byte-identically with one of the two (`test/byte-identity.test.ts` pins
the split as floors, so a growing corpus cannot silently regress it). Mixed-age documents contain both at once—incremental save
keeps whatever bytes an older writer left. The 11 holdouts are ordinary
Snappy in standard 64 KiB chunks whose matches were found *better* than
google's greedy encoder finds them (a 263 KiB stylesheet stored in
42 KiB)—certain old iOS-era builds evidently linked a stronger
encoder—and rewriting them with either vintage produces a valid,
slightly larger component.

Matching the compressor matters for one reason: it makes a re-serialised
component identical to what the app would have written, which upgrades
"the document round-trips" to "the document is byte-for-byte Apple's
file"—the strongest form of write verification this format allows.

[google/snappy]: https://github.com/google/snappy

## 4. Archive streams: objects

The decompressed stream is a sequence of **archives** (= objects):

```
varint  L                    — byte length of the ArchiveInfo message
bytes   ArchiveInfo (L)      — TSP.ArchiveInfo
bytes   payload[0]           — message_infos[0].length bytes
bytes   payload[1]           — message_infos[1].length bytes
…
```

```proto
message ArchiveInfo {                    // TSPArchiveMessages.proto
  optional uint64 identifier = 1;        // document-unique object ID
  repeated MessageInfo message_infos = 2;
  optional bool should_merge = 3;
}
message MessageInfo {
  required uint32 type = 1;              // registry type ID (§6)
  repeated uint32 version = 2 [packed];  // e.g. [1,0,5]
  required uint32 length = 3;            // exact payload byte length
  repeated FieldInfo field_infos = 4;    // per-field compat rules (preserve!)
  repeated uint64 object_references = 5 [packed];  // all objects referenced (§5.2)
  repeated uint64 data_references = 6 [packed];    // all Data/ items referenced
  optional uint32 base_message_index = 7;          // patch base (below)
  repeated uint32 diff_merge_version = 8 [packed];
  optional FieldPath diff_field_path = 9;
  repeated FieldPath fields_to_remove = 10;
  repeated uint32 diff_read_version = 11 [packed];
}
```

Nearly every object has exactly one `MessageInfo`. Multi-info archives are
**patches**: an info with `type == 0` under `should_merge` is decoded using
`message_infos[base_message_index].type` and merged onto the base payload.
Writers never need to create these; readers should at minimum parse and
preserve them.

Payloads are ordinary proto2 messages. Object references inside payloads are
`TSP.Reference { required uint64 identifier = 1; }` submessages; media
references are `TSP.DataReference { required uint64 identifier = 1; }`.

## 5. The object graph

### 5.1 Components

Each `.iwa` file is a **component**—a unit of lazy loading. The special
component `Index/Metadata.iwa` holds a single object, **identifier 2**, of
type **11006 `TSP.PackageMetadata`**:

```proto
message PackageMetadata {
  required uint64 last_object_identifier = 1;   // high-water mark for object IDs
  optional DocumentRevision revision = 2;
  repeated ComponentInfo components = 3;        // one per component
  repeated DataInfo datas = 4;                  // one per Data/ file
  repeated uint32 read_version = 5 [packed];
  repeated uint32 write_version = 6 [packed];
  repeated uint32 file_format_version = 7 [packed];
  optional uint64 save_token = 8;
  optional PackageType preferred_package_type = 9;
  optional Reference data_metadata_map = 10;
  repeated ComponentInfo versioned_components = 11;
}
message ComponentInfo {
  required uint64 identifier = 1;         // == the component's root object ID
  required string preferred_locator = 2;  // "Document", "Tables/DataList"
  optional string locator = 3;            // set when != preferred ("Tables/DataList-5")
  repeated uint32 document_read_version = 4 [packed];
  repeated uint32 document_write_version = 5 [packed];
  repeated ComponentExternalReference external_references = 6;   // §5.3
  repeated ComponentDataReference data_references = 7;
  optional bool is_stored_outside_object_archive = 10;
  repeated ObjectUUIDMapEntry object_uuid_map_entries = 11;
  optional uint64 save_token = 12;
  repeated FeatureInfo feature_infos = 13;
  …
}
```

A component's file name is `Index/<locator>.iwa` (locator falls back to
`preferred_locator`). Typical Pages components: `Document`,
`DocumentStylesheet`, `ThemeStylesheet`, `Metadata`, `DocumentMetadata`,
`AnnotationAuthorStorage`, `ViewState`, `CalculationEngine`,
`Tables/DataList*`.

### 5.2 Object identifiers and references

Object IDs are unique across the whole document (all components). The
document root has a well-known ID/type per app: Pages `TP.DocumentArchive`
(type 10000), Numbers `TN.DocumentArchive` (1), Keynote `KN.DocumentArchive`
(1)—object identifier 1 in practice; `PackageMetadata` is always object 2.

**Load-bearing invariant:** each object's `MessageInfo.object_references`
must list every object ID its payload references (the apps use it for
dependency-ordered loading and GC). After editing a payload's references,
recompute the list from the message content. Same for `data_references` and
`Data/` items.

**ID allocation** (when creating objects): new IDs must exceed
`last_object_identifier`; write each allocation back to that field. This
library follows numbers-parser's proven scheme—round the current maximum
up to the next multiple of 1,000,000 and allocate upward from there.

#### 5.2.0 `required` fields, and why a writer must honour them

The protos are proto2, and proto2 has `required`. A message missing one is
not a message with less in it—it is a message **no conforming parser
accepts**, so the app refuses the whole document rather than the field.

This is the easiest invariant in the format to break from a schema-light
writer, because nothing in the bytes hints at it and every local check
passes. Concretely, `TST.ConditionalStyleRule` declares

```proto
required .TSP.Reference cell_style = 2;
required .TSP.Reference text_style = 3;
```

so there is **no such thing as a conditional rule that formats nothing**.
Rules were written here without either, and: the reader read them back
correctly, the round-trip tests passed, and a byte-comparison against a
rule Apple wrote passed too—because Apple only ever writes the styled
case, so the comparison covered a case that was already right. Numbers was
the first thing in the chain to object.

Two lessons generalise. **Reading back what you wrote cannot find this**,
because a tolerant reader mirrors a tolerant writer. **Comparing against
the app's output only proves the cases the app produces**; the dangerous
shapes are the ones it never produces, so there is nothing to compare with.

`npm run required:check` reads the vendored protos and verifies every
archive the library authors, recursively. A second violation turned up the
moment it existed: `TST.CellStyleArchive.super` is `required`, and a cell
style created without a parent to clone omitted it—which affected cell
formatting generally, not just conditional rules.

#### 5.2.1 `field_infos` is a schema descriptor, not a reference index

`MessageInfo.field_infos` looks like a second, finer-grained copy of
`object_references`—one entry per field path, each with its own
`object_references` list. It is tempting to recompute it the same way. That
would be wrong, and a survey of 34,579 archives across the corpus says why:

| observation | count |
| --- | --- |
| archives carrying `object_references` **with no `field_infos` at all** | 7,970 |
| `field_infos` present but `object_references` empty | 5,784 |
| both present, and the per-field union **differs** from the top-level list | 4,471 |
| both present and in agreement | 5,820 |
| `FieldInfo.type` = `Value`(0) / `ObjectReference`(1) / `DataReference`(2) / `Message`(3) | 19,226 / 6,701 / 6 / 8,820 |
| `unknown_field_rule` = `IgnoreAndPreserveUntilModified`(0) / `IgnoreAndPreserve`(1) | 7,395 / 27,358 |

Field paths run up to four levels deep (`[4,22]`, `[11,43]`).

The first row settles it: a well-formed archive can declare references and
carry no `field_infos` whatsoever, so their absence is not an error. What
the entries actually encode is Apple's *schema*—which field holds what
kind of value, and what a reader that does not understand the field should
do with it. That comes from the `.proto` definitions the writer was
compiled against, not from the bytes, so it cannot be derived by scanning a
message. A schema-light library that generated them would be asserting
compatibility rules it has no basis for.

So they are preserved verbatim. The one hazard that remains is staleness—an
entry naming an object a later edit removed. Auditing every authoring
path in the library (cells, formulas, merges, controls, conditional rules,
row deletion, `blankFrom`, inline images, placeholders, bookmarks,
comments, footnotes, style creation, build edits, filters turned on and off) found
**zero** dangling ids, at either level,
because the edits reshape field *contents* rather than the reference
topology those entries describe. Should an authoring feature ever move
references between field paths, this is the invariant it would break.

### 5.3 Cross-component references

When an object in component A references an object X in component B, A's
`ComponentInfo.external_references` should contain
`ComponentExternalReference { component_identifier: B.identifier,
object_identifier: X }` (object_identifier omitted for a reference to the
component as a whole; `is_weak` for non-owning links). Apple maintains these
for incremental loading; writers adding cross-component references must
append the corresponding entries.

`ComponentInfo.object_uuid_map_entries` is the other per-component
registry: `ObjectUUIDMapEntry { identifier, uuid }` for every model
object the app gives a UUID (in a Keynote slide component that is the
slide, its placeholders, storages, captions, note, guides, comments and
builds; not build chunks). References that carry a `TSP.UUID` rather
than an object identifier resolve through it: a build chunk's `build_id`
names its build this way. An object with no entry is minted a fresh UUID
on the app's next save, so a writer that invents a UUID for such a
reference must register the referenced object under it, or the reference
points at nothing (Keynote then shows the build and refuses to reorder
it).

### 5.4 Data files

`PackageMetadata.datas` carries one `DataInfo` per `Data/` file:
`identifier` (a **separate** ID space from objects), `digest` (raw 20-byte
SHA-1 of the file contents), `preferred_file_name`/`file_name`,
`materialized_length`. Payload fields reference them via
`TSP.DataReference.identifier`, mirrored in `MessageInfo.data_references`.

## 6. The type registry

`MessageInfo.type` → protobuf message class, extracted from the apps'
`TSPRegistry`. The full tables (535 shared + per-app IDs, from a 2026 live
dump cross-checked against 14.4 parser dumps) are in
`research/type-registry.json` and compiled into `src/tsp/registry.ts`.

Ranges (shared families identical across all three apps):

| Range | Family | Highlights |
|---|---|---|
| 1–199 | app documents (KN/TN) | 1 = KN/TN.DocumentArchive |
| 200–299 | TSK | 200 TSK.DocumentArchive, commands |
| 400–419 | TSS | **401 StylesheetArchive**, 402 ThemeArchive |
| 600–642 | TSA | application layer |
| 2001–2413 | TSWP | **2001 StorageArchive**, 2021 CharacterStyleArchive, 2022 ParagraphStyleArchive, 2023 ListStyleArchive, 2024 ColumnStyleArchive |
| 3002–3098 | TSD | drawables, images, groups |
| 4000–4011 | TSCE | calculation engine |
| 5000–5157 | TSCH | charts |
| 6000–6384 | TST | tables (6000 TableInfo, 6001 TableModel, 6002 Tile) |
| 10000–10175 | **TP (Pages)** | 10000 DocumentArchive, 10011 SectionArchive, 10012 SettingsArchive, 10143 SectionTemplateArchive |
| 11000–11027 | TSP | **11006 PackageMetadata**, 11007 PasteboardMetadata |
| 12002–12059 | TN (Numbers) | sheets, forms |

The one genuinely app-divergent ID: **10011** is `TP.SectionArchive` in
Pages but `TSWP.SectionPlaceholderArchive` in Keynote/Numbers—resolve
app-specific tables before the shared one.

## 7. Text: `TSWP.StorageArchive` (type 2001)

One storage holds all text of one flow: the Pages body, one header/footer
box, one text box, one table cell, one footnote, one comment.

```proto
message StorageArchive {
  optional KindType kind = 1;            // BODY=0, HEADER=1, FOOTNOTE=2, TEXTBOX=3,
                                         // NOTE=4, CELL=5, UNCLASSIFIED=6, TOC=7
  optional TSP.Reference style_sheet = 2;
  repeated string text = 3;              // one element: the whole plain text
  optional bool has_itext = 4;
  optional bool in_document = 10;
  // attribute tables (all optional):
  //  5 table_para_style    ObjectAttributeTable → ParagraphStyleArchive
  //  6 table_para_data     ParaDataAttributeTable (per-paragraph uint pairs)
  //  7 table_list_style    ObjectAttributeTable → ListStyleArchive
  //  8 table_char_style    ObjectAttributeTable → CharacterStyleArchive
  //  9 table_attachment    ObjectAttributeTable → DrawableAttachmentArchive etc.
  // 11 table_smartfield    ObjectAttributeTable → HyperlinkFieldArchive etc.
  // 12 table_layout_style  ObjectAttributeTable → ColumnStyleArchive
  // 14 table_para_starts   ParaDataAttributeTable
  // 15 table_bookmark      16 table_footnote     17 table_section (Pages: → TP.SectionArchive)
  // 18 table_rubyfield     19 table_language (StringAttributeTable)
  // 20 table_dictation     21 table_insertion    22 table_deletion (change tracking)
  // 23 table_highlight     24 table_para_bidi
  // 25 table_overlapping_highlight, 26 table_pencil_annotation (OverlappingFieldAttributeTable)
  // 27 table_tatechuyoko   28 table_drop_cap_style
}
message ObjectAttributeTable {
  message ObjectAttribute { required uint32 character_index = 1;
                            optional TSP.Reference object = 2; }
  repeated ObjectAttribute entries = 1;
}
```

Semantics (established empirically and from app behaviour):

- **Text conventions:** paragraphs are terminated by `"\n"` (the final
  paragraph's terminator is optional); section breaks are paragraph
  boundaries carrying a `table_section` entry.
- **Anchor characters differ per table**—a detail that silently breaks
  naive implementations:
  - `U+FFFC` (OBJECT REPLACEMENT CHARACTER) anchors **`table_attachment`**
    entries: inline drawables, table-of-contents entries, page-number
    fields.
  - `U+000E` (SHIFT OUT) anchors **`table_footnote`** entries—footnote and
    endnote references. They do *not* use `U+FFFC`.
  Verified on a document with 8 footnotes and 25 attachments: the `U+FFFC`
  count matched the attachment table exactly, and every footnote anchor sat
  on `U+000E`.
- **Indexes are UTF-16 code units**—identical to JavaScript string
  indexing. (Astral characters count as 2.)
- Entries are sorted by `character_index`; entry *i* covers characters
  `[index_i, index_{i+1})`, the last entry running to end of text.
- **Character-run tables** (char_style, smartfield, language, …): an entry
  with no `object` *ends* the previous run ("no attribute here").
- **Paragraph-aligned tables** (para_style, list_style, layout_style): one
  entry at every paragraph start; an entry with no `object` means
  "**unchanged from the previous paragraph**" (dedup, not clearing). Every
  paragraph therefore has a well-defined style via carry-forward.
- `ParaDataAttributeTable` entries carry two uint32s per paragraph
  (numbering/bidi bookkeeping); `OverlappingFieldAttributeTable` entries
  carry an explicit `TSP.Range { location = 1, length = 2 }` and may
  overlap.

**Editing rule (critical):** after any text change, every table must be
fixed up—shift indexes after the edit point by the length delta, drop
entries inside the replaced range, rebuild paragraph-aligned tables to one
entry per paragraph, keep every index ≤ text length. A stale index past the
end of text makes the apps mis-layout or crash. (This library routes all
edits through `TextStorage.replaceRange`, which does exactly this.)

## 8. Styles

Concrete style archives embed a common core:

```proto
message TSS.StyleArchive {              // embedded as `super = 1`
  optional string name = 1;             // UI name ("Body", "Heading 1"); unset = anonymous
  optional string style_identifier = 2; // machine ID ("paragraph-style-32")
  optional TSP.Reference parent = 3;    // inheritance
  optional bool is_variation = 4;
  optional TSP.Reference stylesheet = 5;
}
message TSWP.ParagraphStyleArchive {    // type 2022
  required TSS.StyleArchive super = 1;
  optional uint32 override_count = 10;  // #properties overridden vs parent
  optional CharacterStylePropertiesArchive char_properties = 11;
  optional ParagraphStylePropertiesArchive para_properties = 12;
}
// CharacterStyleArchive (2021): super=1, override_count=10, char_properties=11
```

`CharacterStylePropertiesArchive` fields (all optional; paired `*_null`
booleans express "explicitly cleared"): bold=1, italic=2, font_size=3,
font_name=5 (PostScript name), font_color=7, language=9, superscript=10
(0 normal/1 super/2 sub), underline=11 (0 none/1 single/2 double/3 wavy),
strikethru=12 (0 none…3 triple), capitalization=13 (0 none/1 all caps/2
small caps/3 title), baseline_shift=14, kerning=15, ligatures=16 (0
required/1 standard/2 all), outline_color=18, outline=19,
shadow=21 (`TSD.ShadowArchive`), strikethru_color=23, strikethru_width=24,
background_color=26 (the highlight behind the glyphs), tracking=27,
underline_color=29, underline_width=30, word_strikethru=31,
word_underline=32.

`ParagraphStylePropertiesArchive`: alignment=1 (0 left/1 right/2 center/3
justified/4 natural), decimal_tab=3, default_tab_stops=4, fill=6,
first_line_indent=7, hyphenate=8, keep_lines_together=9, keep_with_next=10,
left_indent=11, line_spacing=13 (`LineSpacingArchive{mode=1, amount=2}`),
page_break_before=14, rule_width=18, right_indent=19, space_after=20,
space_before=21, tabs=25, widow_control=26, outline_level=27, stroke=32,
show_in_toc=33, writing_direction=38, list_style=40 (ref),
following_style=42 (ref), border_positions=45, rounded_corners=46.

Three of these are easy to get wrong:

- **`fill` (6) is a bare `TSP.Color`, not a `TSD.FillArchive`.** A paragraph
  background can only be a flat colour—never a gradient or image.
- **`border_positions` (45) is a bitmask of sides**, measured against the
  app: bit 1 top, bit 2 bottom, and two *logical* side bits—4 the
  leading edge, 8 the trailing edge—that swap visual sides with the
  paragraph's writing direction (the left-edge control on an RTL
  paragraph stores 8; measured on app-written documents from both the
  macOS and iOS writers). A union means exactly its bits (3 draws top
  and bottom, 15 all four) and 0 is none. The library names them
  `LEADING`/`TRAILING`, with `LEFT`/`RIGHT` as the left-to-right
  aliases, and exposes the raw integer alongside.
  **The bitmask alone does not draw**: the app keys its border buttons
  on `deprecated_borders` (15), the historical enum, and writes both on
  every bordered style—17 of 17 corpus styles with non-zero positions,
  6474 more agreeing on 0·0. The old values keep 1 top and 2 bottom,
  state top-and-bottom as 3 and all four as 4, and move the sides to
  8 leading and 16 trailing with the horizontal bits added on (9–11,
  17–19); measured pairs are 1·1, 2·2, 4·8 and 8·16. A style carrying
  only the bitmask shows unselected border buttons and no border, and old
  documents carry only the enum—the library writes both and reads
  either.
  The text-to-rule distance is `historical_rule_offset` (17), a
  `TSP.Point` whose slots agree in 8637 of the corpus's 8638 instances
  (the one exception, (−5.5, −6), shows they are stored independently).
  Non-zero values are all negative—the stock templates use −3—a
  style without the field gets the app's default gap, and the paired
  null flag (16) is never used.
- **`left_indent` (11) travels with `first_line_indent` (7).** Of the
  8647 corpus paragraph styles that set the left indent, 8645 set the
  first line beside it—and a style carrying the left indent alone was
  observed not to indent in Pages at all. The library's writer supplies
  the matching first line when a caller gives only the left.

### 8.1 Shared style values (TSD)

Fills, strokes, and shadows are not per-family. The same messages carry a
paragraph background, a table-cell fill, a shape fill and a chart series
fill; the same `TSD.StrokeArchive` is a paragraph rule, a cell border and a
shape outline. Modelling them once is what lets one API style text, tables
and drawables.

```proto
message TSD.FillArchive {               // exactly one of:
  optional TSP.Color color = 1;
  optional TSD.GradientArchive gradient = 2;
  optional TSD.ImageFillArchive image = 3;
}
message TSD.GradientArchive {
  optional GradientType type = 1;       // 0 linear, 1 radial
  repeated GradientStop stops = 2;      // { color=1, fraction=2, inflection=3 }
  optional float opacity = 3;
}
message TSD.StrokeArchive {
  optional TSP.Color color = 1;
  optional float width = 2;
  optional LineCap cap = 3;             // 0 butt, 1 round, 2 square
  optional LineJoin join = 4;           // 0 miter, 1 round, 2 bevel
  optional float miter_limit = 5;
  optional StrokePatternArchive pattern = 6;
}
message TSD.StrokePatternArchive {
  optional StrokePatternType type = 1;  // 0 dash pattern, 1 solid, 2 empty
  optional float phase = 2;
  optional uint32 count = 3;
  repeated float pattern = 4;           // dash lengths — FLOATS, not varints
}
message TSD.ShadowArchive {
  optional TSP.Color color = 1;
  optional float angle = 2 [default = 315];
  optional float offset = 3 [default = 5];
  optional int32 radius = 4 [default = 1];
  optional float opacity = 5 [default = 1];
  optional bool is_enabled = 6 [default = true];
}
```

`StrokePatternArchive.pattern` being `repeated float` is a real trap:
encoding dash lengths as packed varints produces a message that parses but
renders wrong.

**`TSP.Color` and colour spaces.** `model = 1` (1 rgb, 2 cmyk, 3 white),
`r/g/b = 3/4/5`, `a = 6`, cmyk `c/m/y/k = 7..10`, white `w = 11`, and
`rgbspace = 12` (1 sRGB, 2 Display P3). The 26.x-era apps write an explicit
`rgbspace` on essentially every colour, so a reader that ignores field 12
will silently render P3 colours as sRGB. `headroom = 13` is a float
defaulting to 1 (named by the 15.1 schema); the 26.x-era apps write it
explicitly beside `rgbspace`, and it is `1.0` in every document examined.

**Stylesheets** (`TSS.StylesheetArchive`, type 401): `styles = 1` (refs),
`identifier_to_style_map = 2` (`{identifier=1, style=2}` entries),
`parent = 3` (theme stylesheet chain), `parent_to_children_style_map = 5`,
plus `styles_for_10_0 … styles_for_14_4` (fields 7–22)—per-version
snapshots for collaboration; leave them untouched. A Pages document has a
document stylesheet (named styles) whose parent is the theme stylesheet
(presets). Direct formatting = anonymous styles (no name) parented on the
run's current style.

Registering a new style: create the style object **in the stylesheet's
component**, point its `super.stylesheet` at the sheet, append to
`styles`, add an `identifier_to_style_map` entry if it has an identifier,
and add it under its parent in `parent_to_children_style_map`.

### 8.2 Image masks: cropping

Cropping does not touch the media. The image keeps its whole extent and a
`TSD.MaskArchive` (type 3006) is laid over it—a second drawable whose
frame is the window you see through.

**The two frames are in different spaces**, and confusing them misplaces
every crop:

- the **image**'s geometry is in its parent's space (page, slide, sheet)
  and covers the entire picture, cropped parts included;
- the **mask**'s geometry is in the **image's** space.

So the visible rectangle is `image.position + mask.position`, sized by the
mask. That is measured rather than assumed: across the 87 masked images in
the corpus this reading puts the visible rectangle at a non-negative
position and the crop window inside the image for all but a handful, against far fewer
for the alternative—and it explains the full-bleed cases exactly, where an
image at (-91, -102) carries a mask at (91, 102) so the crop begins
precisely at the page origin.

```proto
message TSD.MaskArchive {
  required TSD.DrawableArchive super = 1;      // geometry = the crop window
  optional TSD.PathSourceArchive pathsource = 2;
}
message TSD.BezierPathSourceArchive {
  optional TSP.Size naturalSize = 2;           // what the path is drawn at
  optional TSP.Path path = 3;
}
```

Every corpus mask is a rectangle, but **not at the size it appears to be**.
The path lives in its own coordinate space and is stretched—independently
per axis—to `naturalSize`. Of the 87 masks, a third write the path at exactly
`naturalSize`, some at a uniform scale of it, and the rest at some other scale; one
is a plain 100×100 reference box stretched to 860×880. So the path's own
dimensions carry nothing beyond "this shape is a rectangle", and what sizes
the crop is `naturalSize`—which equals the mask's frame in every file
examined.

The path Apple writes is `moveTo(0,0)`, three `lineTo`s round the corners,
`closeSubpath`, then a redundant trailing `moveTo(0,0)`.

Resizing therefore changes the geometry and `naturalSize` and leaves the
path alone. Instant-alpha and shape crops would not be rectangles—none
appears in any corpus file—so a mask whose path is not one is refused
rather than flattened into a box.

### 8.3 Smart fields and inline attachments

Two mechanisms live in text and are easy to confuse.

A **smart field** spans a *range of real characters*, recorded in
`StorageArchive.table_smartfield`. A hyperlink is one: the words stay in the
text and the field decorates them.

An **attachment** occupies a *single* U+FFFC OBJECT REPLACEMENT CHARACTER,
recorded in `table_attachment`, and is rendered from its archive rather than
from the text. A page number is one—no digits exist in the storage at all,
because the value depends on pagination.

```proto
message TSWP.TextualAttachmentArchive {              // type 2004
  enum Kind { kKindPageNumber = 0; kKindPageCount = 1; kKindFootnoteMark = 2; }
  optional string string_equivalent = 1;             // what copy-paste yields
  optional Kind kind = 2;
}
message TSWP.NumberAttachmentArchive {               // type 2043
  optional TSWP.TextualAttachmentArchive super = 1;
  optional uint32 number_format = 2;
  optional string string_value = 3;                  // last rendered value
  optional string number_format_name = 4;
}
```

`number_format` is an unpublished enum, and most archives carry a
`number_format_name` alongside, so the pairing need not be guessed. The
corpus pairs 0 with `"decimal"` (×80) and 2 with `"lower-roman"` (×3);
six 2013-era archives write 0 with no name at all.
`string_value` is a *cache* of the last number the app rendered—writing
one means asserting a page number nobody computed.

**Two anchor characters exist, and they are not interchangeable.** An
attachment sits at U+FFFC; a **footnote reference** sits at U+000E and lives
in `table_footnote`, its own table. A footnote is two storages:

```
body text …\u000E…                       ← the reference character
  table_footnote[i] → TSWP.FootnoteReferenceAttachmentArchive (2008)
                         └ contained_storage → TSWP.StorageArchive, kind = FOOTNOTE (2)
                              text = "\uFFFC <the note>"
                              table_attachment[0] → TSWP.TextualAttachmentArchive
                                                       kind = kKindFootnoteMark (2)
```

The note's own text begins with a U+FFFC—the spot where the app draws the
footnote's number. Nothing outside the two storages registers the footnote:
the only references are body → reference archive → note storage.

### 8.4 Comments

A comment is three objects. The **highlight** makes the words show
highlighted, the **comment storage** holds the text, and the **author** is
shared across every comment that person made:

```
table_highlight run → TSWP.HighlightArchive (2013)
                         ├ commentStorage → TSD.CommentStorageArchive (3056)
                         │                     ├ text, creation_date (TSP.Date, 2001 epoch)
                         │                     └ author → TSK.AnnotationAuthorArchive (212)
                         └ text_attribute_uuid_string — uppercase v4 UUID
```

Authors are listed in the document's single
`TSK.AnnotationAuthorStorageArchive` (213). That sharing is load-bearing: a
document where each comment carries its own copy of the same person looks
right in the pane and wrong the moment someone filters by commenter, so a
writer reuses an existing author rather than minting one, and registers any
genuinely new author in the roster.

A comment can be anchored through either `table_highlight` (a character run)
or `table_overlapping_highlight` (a `TSP.Range`), and both occur.

**Run tables and anchor tables delete differently.** An entry at exactly the
start of a deleted range is a run boundary in `table_char_style` or
`table_smartfield`—it must survive, or the formatting after the deletion
collapses—but in `table_attachment`, `table_footnote` or `table_section`
it is the anchor of the *first deleted character*, and must go with it.
Treating both alike leaves an attachment pointing at whatever character
moves into the gap.

## 9. The Pages document graph (TP)

```
TP.DocumentArchive (type 10000, object 1, in Index/Document.iwa)
├─ super = 15            → TSA.DocumentArchive ─ super=1 → TSK.DocumentArchive
├─ stylesheet = 2        → TSS.StylesheetArchive   (Index/DocumentStylesheet.iwa)
├─ floating_drawables = 3→ TP.FloatingDrawablesArchive (per-page drawable lists)
├─ body_storage = 4      → TSWP.StorageArchive (kind=BODY)
├─ theme = 6             → TP.ThemeArchive ─ super → TSS.ThemeArchive
├─ settings = 7          → TP.SettingsArchive (footnote config, hyphenation, RTL…)
├─ drawables_zorder = 20 → TP.DrawablesZOrderArchive
├─ uses_single_header_footer = 21 (bool)
└─ page geometry (floats, in points):
   page_width = 30, page_height = 31, left_margin = 32, right_margin = 33,
   top_margin = 34, bottom_margin = 35, header_margin = 36, footer_margin = 37,
   page_scale = 38, orientation = 42 (0 portrait / 1 landscape)
```

**Sections.** The body storage's `table_section` (field 17) maps ranges of
body text to `TP.SectionArchive` objects (type 10011)—one entry at each
section's first character:

```proto
message TP.SectionArchive {
  optional bool inherit_previous_header_footer = 17;
  optional bool page_master_first_page_different = 18;
  optional bool page_master_even_odd_pages_different = 19;
  optional uint32 section_start_kind = 20;       // new page / odd / even…
  optional uint32 section_page_number_kind = 21;
  optional uint32 section_page_number_start = 22;
  optional TSP.Reference first_page_master = 23; // → TP.SectionTemplateArchive
  optional TSP.Reference even_page_master = 24;
  optional TSP.Reference odd_page_master = 25;
  optional string name = 26;
  optional bool page_master_first_page_hides_header_footer = 28;
  // fields 1–16 are OBSOLETE_* pre-5.0 leftovers — never write them
}
```

**Headers and footers** have no dedicated archive: each
`TP.SectionTemplateArchive` (type 10143; named PageMasterArchive in 2013)
holds `headers = 1` and `footers = 2`—each a list of **three**
`TSWP.StorageArchive` refs (left, center, right box)—plus
`master_drawables = 3`. Sections reference up to three templates
(first/even/odd page variants).

**Drawables.** Everything placed on a page embeds
`TSD.DrawableArchive` through a `super`-chain at field 1
(for example `TSWP.ShapeInfoArchive → TSD.ShapeArchive → TSD.DrawableArchive`).
The drawable core: `geometry = 1` (`TSD.GeometryArchive { position=1
(TSP.Point{x=1,y=2}), size=2 (TSP.Size{width=1,height=2}), flags=3,
angle=4 }`), `parent = 2`, `hyperlink_url = 4`, `locked = 5`,
accessibility_description = 8`. Inline drawables hang off the body's
`table_attachment` via `TSWP.DrawableAttachmentArchive { drawable = 1 }`
anchored at a `U+FFFC`; floating ones live in
`TP.FloatingDrawablesArchive.page_groups` and the z-order list.

## 10. Writing files: the full invariant checklist

A writer that violates any of these produces files the apps reject or
mis-render:

1. **`MessageInfo.length`** must equal the serialised payload length—recompute
   for every rewritten object.
2. **`MessageInfo.object_references`** must match the payload's actual
   `TSP.Reference` targets—recompute after reference edits (§5.2).
3. **Attribute-table indexes** must be consistent with the text after every
   edit (§7)—all tables, not just the ones you meant to touch.
4. **New object IDs** above `last_object_identifier`, which is updated on
   every allocation (§5.2).
5. **Cross-component references** appended to the referencing component's
   `external_references` (§5.3).
6. **New styles registered** in their stylesheet's lists/maps (§8).
7. **Unknown fields, field_infos, versions, should_merge/patches**:
   preserve byte-for-byte. Version lists on new structures: `MessageInfo.
   version = [1,0,5]`, `ComponentInfo.document_read/write_version =
   [2,0,0]`, `save_token = 1` (values current apps write).
8. **Non-IWA package entries** byte-identical; `.iwa` chunking per §3;
   zip entries STORED.
9. **Never write OBSOLETE_/deprecated fields**; never touch the
   `styles_for_*` snapshots.
10. **Data/ additions** need a `DataInfo` with SHA-1 digest and a fresh
    data-space identifier (§5.4).

This library additionally keeps every **untouched component's** `.iwa`
bytes identical (the reference Python writers recompress everything;
byte-stability makes diffs and testing tractable).

## 11. Version markers and format eras

Three independent version markers travel with every document; they agree
where they overlap, and this library reads all of them.

| Marker | Location | Example |
|---|---|---|
| `fileFormatVersion` | `Metadata/Properties.plist` (binary plist) | `"3.2.13"` |
| `file_format_version` | `TSP.PackageMetadata` field 7 (packed) | `[3, 2, 13]` |
| `read_version` / `write_version` | `TSP.PackageMetadata` fields 5 / 6 | `[2, 0, 0]` |
| application build | `Metadata/BuildVersionHistory.plist` (XML) | `"G-r320-3C102"` |

The first two are the same number in two encodings (verified across every
fixture). `read_version` is the *minimum reader* the package requires and
moves far more slowly than the format version. `BuildVersionHistory` names
the actual application build that last wrote the file, plus the template it
came from.

**Format eras.** The `fileFormatVersion` sequence is not continuous, and the
discontinuity is meaningful—Apple changed what the number *means*:

| Era | `fileFormatVersion` | Apps | Observed in fixtures |
|---|---|---|---|
| `iwork13` | `1.x` | Pages 5.x / Numbers 3.x / Keynote 6.x (2013–14) | `1.5.0`, build `M5.5.3-2152-2` |
| `iwork16` | `2.x` | 2015–2016 releases | `2.0.24`, build `T2.6.1 (2160)` |
| `iwork19` | `3.x`–`4.x` | 2017–2019 releases | `3.2.13` (`G-r320-3C102`), `4.2.3` (`M8.2-6520-2`) |
| `modern` | `10.x`–`14.x` | mirrors the **application** version (2020–2024) | `14.4.1`, build `M14.5-7045.0.17-4` |
| `current` | `26.x` | year-versioned 2025/2026 releases | `26.0.0` (build `M15.1`), `26.1.0` (builds `M15.2`, `M15.2.1`), `26.3.1` (builds `M15.3`, iOS `T15.3`) |
| `future` | anything higher | released after this library's survey |—|

The build-string prefix identifies the **writing platform**: `M…` for macOS,
`T…` for iOS/iPadOS, `G…` for some older releases. Both platforms write the
same format versions—a `26.0.0` Keynote in the corpus was written by iOS
build `T15.1 (7373.0.281)`, and `26.3.1` documents exist from both
`M15.3` (macOS) and `T15.3` (iOS) writers.

Note the build string stops matching the format version in the `current`
era: Apple's marketing version jumped to 26 while internal builds continued
from 15.x, so a `26.1.0` document is written by an `M15.2.x` build and a
`26.3.1` one by `M15.3`/`T15.3`. Use
`fileFormatVersion` for era decisions, not the build string.

Two further observations from the corpus, both relevant to writers:

- **Cell-storage generation is not implied by era.** A 2018-era file
  (`3.2.13`) already uses BNC/v5 storage, and modern writers *also* emit the
  legacy pre-BNC buffers as stubs (field 3 padded to `cell_count × 12`
  bytes). Detect on `Tile.last_saved_in_BNC` / `storage_version`, never on
  buffer presence.
- **`Metadata/Properties.plist` keys can be renamed between releases.** The
  `26.1.0` writer splits
  `hasExternalReferenceOrMissingOrUnmaterializedRemoteData` into
  `hasExternalReferenceOrMissingData` + `hasUnmaterializedRemoteData`;
  `26.0.0` still uses the old key. Readers matching plist key literals must
  tolerate both.

From 2020 the format version simply tracks the app version, which is why
`10.x` follows `3.x`. Era classification is exposed as `doc.era`; it is
**reporting metadata only**—no code path gates on it.

### 11.1 Structural probes

Behavior is decided by what a document *contains*, not what it claims.
`doc.compatibility()` returns declared versions alongside probes of:

- **container layout**—flat, nested `Index.zip`, or wrapper directory
- **cell-storage generation**—`v5` or `preBNC`. Both read; only v5 is
  written, and `setCell` on a pre-BNC table refuses rather than converting
  it. Note the generation is *not* predictable from the era: a 2018-era
  file (`3.2.13`) in the test corpus already uses v5, while 2015-era files
  do not.
- **unknown type IDs**—object types absent from the bundled registry, in
  either direction: newer files may carry types added after the registry
  dump, and *older* files carry types since removed (the `1.5.0` fixture
  contains type `608`, which current apps no longer emit)
- **patch archives** (`should_merge`), **collaboration state**, and
  **versioned style snapshots** (`styles_for_*`)

Anything unrecognized is reported through `unsupportedFeatures` /
`warnings` and preserved byte-for-byte—never guessed at, never silently
dropped.

## 12. Version compatibility strategy

How this library stays correct as Apple ships new versions:

- **Additive-schema reality.** All observed evolution 2013→2026 is
  field/type additions and renames. We address fields by number (names are
  cosmetic) and never enumerate-and-rewrite unknown content.
- **Unknown-preserving round-trip.** The RawMessage layer keeps unknown
  fields (and whole unknown payload types, components, and package entries)
  bit-exact; editing a document written by a future Pages keeps its new
  features intact as long as edits don't semantically collide with them.
- **Data-driven registry** regenerated from published dumps
  (`research/type-registry.json` → `src/tsp/registry.ts`); unknown type IDs
  degrade to opaque-but-preserved objects, never failures.
- **Warn, don't gate.** `FormatInfo` surfaces `file_format_version`,
  plist versions and build history; loading never hard-fails on newer
  versions (matching the reference implementations' posture).
- **Structural detection over version sniffing**—layouts (§2), chunk
  framing (§3) and geometry shapes (§9) are detected from bytes, so
  cosmetic changes in names/locations don't break parsing.

## 13. Concurrency: open documents and iCloud collaboration

Two questions come up constantly, and the format itself answers both.

### 13.1 Editing a document while an app has it open

**Don't.** There is no file-level handshake that makes this safe, and the
format provides none:

- The apps load the whole object graph into memory on open and write the
  **entire package** on save (autosave included). They do not re-read the
  package while it is open, so your edit is invisible to the running app—and
  the app's next autosave replaces the file wholesale, silently
  discarding your changes.
- Coordination on macOS happens above the format, in the document
  architecture (`NSFileCoordinator`/`NSFilePresenter`, plus APFS document
  versions). Those are process-level Objective-C APIs; a portable
  JavaScript library cannot join that protocol, and even doing so would
  only serialise access—it would not merge edits into the app's live
  in-memory graph.
- iWork exposes no plugin or IPC surface for third-party mutation. (macOS
  AppleScript/JXA automation drives the *application*, not the file, and
  requires the app to be installed and running.)

Safe workflow: **close the document in the app, edit, reopen.** If a file
may be open, treat it as read-only—reading a package that is being
written can also yield a torn zip, so check that the file size and mtime
are stable before parsing.

### 13.2 iCloud real-time collaboration

**Not harnessable from the file layer**—but it is worth being precise
about why, because the file *does* carry collaboration state.

iWork collaboration is **operation-based with server-assigned ordering**,
not a file-merge or CRDT scheme that a library could join offline. The
evidence is in the schemas:

- **Edits are commands, not diffs.** Around half of the ~750 registry
  types are command classes—164 names end in `CommandArchive`, and
  nearly 400 contain "Command"—spread across every family's own id
  range rather than under one shared base type.
  Every user action has a serialisable command form.
- **Operational transformation.** `TSCK.CollaborationDocumentSessionState`
  (type 226) carries `rsvp_command_queue_items`,
  `transformer_from_unprocessed_command_operations_entries`,
  `collaborator_cursor_transformer_entries` and
  `acknowledged_commands_pending_resume_process_diffs`—command and cursor
  *transformers* against unacknowledged operations, that is, classic OT.
- **A server is the ordering authority.** The same message has
  `mailbox_request_document_revision_sequence`,
  `mailbox_request_document_revision_identifier` and
  `last_command_send_marker_sequence`; `TSP.DocumentRevision` is
  `(identifier, sequence)`. Clients send commands to a mailbox and apply
  what comes back at the revision the service assigns.
  `TSCK.CollaborationCommandHistoryItem` records each applied command with
  its `revision_sequence`.
- **Identity is Apple-account-scoped.** `collaborator_ids`,
  `TSCK.ActivityAuthorArchive`, `TSCK.SetActivityAuthorShareParticipantIDCommandArchive`
  and `TSK.AnnotationAuthorArchive` are keyed to share participants.

Joining a live session would therefore require speaking Apple's
undocumented, authenticated mailbox protocol against their CloudKit-backed
service, implementing the transformation semantics of hundreds of command
types, and holding valid Apple-ID credentials. None of that is reachable
from a file, and none of it is public API. **Treat live collaboration as
out of scope.**

What *is* available at the file layer, and what this library does:

| Capability | Available? |
|---|---|
| Read collaboration/authorship residue (authors, change sessions, comment authors, revision) | ✅ read |
| Preserve collaboration state across an edit (session state, command history, save tokens, `object_uuid_map_entries`) | ✅ preserved byte-exactly |
| Edit a document that lives in an iCloud Drive folder, while nobody has it open | ✅ (the sync client uploads it like any file) |
| Join a live session / merge with concurrent editors / push operations | ❌ not possible |

Practical guidance for iCloud-synced files: edit only when the document is
closed everywhere, and let sync settle before and after. Two clients
writing the same package independently produces an iCloud **conflict copy**,
not a merge—the service resolves at file granularity for non-session
writes. Because this library preserves object identifiers, save tokens and
the collaboration history rather than renumbering them, a document it edits
can subsequently be opened and collaborated on normally.

## 14. Tables (TST): cell storage and styling

### 14.1 From table to cells

```
TST.TableInfoArchive (6000)     ← the drawable on the sheet/page/slide
└─ tableModel = 2 → TST.TableModelArchive (6001)
   ├─ table_style = 3            → TST.TableStyleArchive (6003)
   ├─ base_data_store = 4        (embedded TST.DataStore)
   │  ├─ rowHeaders = 1          → HeaderStorageBucket(s) (6006)
   │  ├─ columnHeaders = 2       → HeaderStorageBucket
   │  ├─ tiles = 3               (embedded TileStorage → TST.Tile, 6002)
   │  ├─ stringTable = 4         → TST.TableDataList (6005)
   │  ├─ styleTable = 5          → TableDataList of cell-style references
   │  ├─ formula_table = 6       → TableDataList of TSCE.FormulaArchive
   │  ├─ merge_region_map = 13   → TST.MergeRegionMapArchive (6144)
   │  └─ rich_text_table = 17    → TableDataList of rich-text payloads
   ├─ number_of_rows = 6, number_of_columns = 7, table_name = 8
   ├─ number_of_header_rows = 9, header_columns = 10, footer_rows = 11
   ├─ body_cell_style = 18, header_row_style = 19,
   │  header_column_style = 20, footer_row_style = 21   → CellStyleArchive (6004)
   └─ default_row_height = 16, default_column_width = 17
```

`Tile.rowInfos` holds one `TileRowInfo` per materialized row; the table row
is `tileid * tile_size + tile_row_index` (tile size is 256). Rows with no
storage are entirely empty.

### 14.2 The v5 ("BNC") cell record

`TileRowInfo.cell_storage_buffer` (field 6) concatenates the row's records;
`cell_offsets` (field 7) is a signed-16-bit little-endian array indexed by
column, `-1` meaning "no record". A record runs from its offset to the next
non-negative offset, or to the end of the buffer. `has_wide_offsets` (8)
multiplies every offset by 4—lossless because every record is a 4-byte
multiple.

```
offset  size  meaning
0       u8    storage version — must be 5
1       u8    cell type (below)
2–5     4     zero in every file examined
6–7     u16   "extras": duplicates which format id is present. Informational
8–11    u32   flags — which optional fields follow
12…           optional fields, in ASCENDING BIT ORDER of `flags`
```

| Cell type | Meaning | Value read from |
|---:|---|---|
| 0 | empty |—|
| 1 | span |—(covered by a merge; the anchor holds the value) |
| 2 | number | decimal128 |
| 3 | text | `string_id` → stringTable |
| 4 | formula placeholder |—(value arrives when the app recomputes) |
| 5 | date | `seconds` since 2001-01-01 |
| 6 | bool | `double > 0` |
| 7 | duration | `double` seconds |
| 8 | formula error |—|
| 9 | rich text | `rich_id` → rich_text_table → TSWP storage |
| 10 | currency | decimal128 |

Flags and payload sizes: `0x1` decimal128 (16), `0x2` double (8), `0x4`
seconds (8), `0x8` string_id (4), `0x10` rich_id (4), `0x20` cell_style_id
(4), `0x40` text_style_id (4), `0x80` conditional style (4), `0x100`
conditional rule style (4), `0x200` formula_id (4), `0x400` control_id (4),
`0x800` formula-error id (4), `0x1000` suggest_id (4), `0x2000`…`0x40000`
the six per-type format ids (4 each), `0x80000` comment id (4), `0x100000`
import-warning id (4).

Numbers are **decimal128** (IEEE 754-2008, binary integer significand,
biased exponent `0x1820`), not doubles—which is why 0.1 in a Numbers cell
is exactly 0.1. A writer must therefore derive the significand from the
*shortest decimal string* that round-trips the value, not from the binary
mantissa.

### 14.3 Writing a cell: the invariants

1. **Preserve the record's other fields.** Style ids, format ids, comment
   ids and conditional styles live in the same record as the value.
   Decoding to a field map and rewriting only the value flags is what stops
   an edit from stripping a cell's formatting.
2. **Drop format ids when the value type changes**—a date format on a
   number renders nonsense—and clear `formula_id` when writing a literal.
3. **Reference-count the string table.** `TableDataList.entries` carry
   `{key=1, refcount=2, string=3}` and the list carries `nextListID = 2`.
   Reuse an existing entry (incrementing its refcount) or allocate
   `nextListID`; on overwrite, decrement the old entry and remove it at zero.
4. **Rebuild the whole row**: `cell_storage_buffer`, `cell_offsets`
   (Apple writes 255 slots regardless of table width), `cell_count`, and
   the matching `HeaderStorageBucket.Header.numberOfCells`.
5. **Keep the pre-BNC stubs consistent.** Fields 3/4 are `required` in
   proto2 and current Apple writers still emit them—as a 12-byte all-zero
   record per cell with version byte `4`, plus an offsets array at stride
   12. They are inert (readers use 6/7 once `last_saved_in_BNC` is set) but
   leaving stale offsets pointing into a rebuilt buffer is worse than
   reproducing the stub.
6. `Tile.maxColumn`/`maxRow`/`numCells` are **0** in Apple's own output;
   maintaining them where the app zeroes them is a gratuitous difference.

### 14.4 Merged cells live in the calc engine, not the region map

The obvious place to look is `DataStore.merge_region_map` (field 13), a
list of `TST.CellRange` with packed origin/size. **No document in the
corpus has one**—not Numbers, not Pages, not 2013 through 26.x. Real
merges are stored as formulas:

```
TableModelArchive.merge_owner = 47        → TST.MergeOwnerArchive
├─ owner_id = 1                            (a CFUUID, NOT the table's own)
└─ formula_store = 2                      → TST.FormulaStoreArchive
   └─ formulas = 3                        → { formula_index = 1, formula = 2 }
      └─ TSCE.FormulaArchive.AST_node_array = 1 → repeated AST_node = 1
```

Each merge is two AST nodes: a **colon-tract node** (type 67) and a
one-argument function node (type 16). The rectangle is in the colon
tract:

```proto
message ASTColonTractArchive {              // AST_node field 40
  repeated Relative relative_column = 1;    // { range_begin = 1, range_end = 2 }
  repeated Relative relative_row = 2;
  repeated Absolute absolute_column = 3;    // { range_begin = 1, range_end = 2 }
  repeated Absolute absolute_row = 4;
  optional bool preserve_rectangular = 5 [default = true];
}
```

`absolute_column` and `absolute_row` give the merge; an omitted
`range_end` means a single row or column. Merges observed this way are
self-consistent in a way that is hard to fake: every anchor holds a value,
**no covered cell ever holds one**, and the 14.4 and 26.0 saves of the
same document decode identically.

Writing a merge **is** supported—`mergeCells` writes the formula-store
pair and the kind-5 owner's dependency-ledger record, byte-identical to
Apple's own merges and confirmed by Numbers re-emitting one through a
full resave. The owner-UUID derivation that once blocked this is
documented in §14.11.

### 14.5 Formulas

Formulas are a **table** feature, not a Numbers feature: the corpus has
formula cells in Pages documents too, and a Keynote table would carry the
same archives.

A cell with flag `0x200` has a `formula_id`—a key into
`DataStore.formula_table` (field 6), a `TableDataList` whose entries hold a
`TSCE.FormulaArchive`. The cell record *also* holds the cached result with
its normal type byte, so reading values never needs an evaluator.

```proto
message TSCE.FormulaArchive {
  required ASTNodeArrayArchive AST_node_array = 1;   // repeated AST_node = 1
  optional uint32 host_column = 2;                   // absent in practice
  optional uint32 host_row = 3;
}
```

The node array is **post-order (RPN)**, so rendering is a stack walk:
operands push, operators pop their arity. The archive stores no brackets,
so a renderer must re-derive them from precedence.

Node fields worth naming: `AST_node_type = 1`, `AST_function_node_index = 2`,
`AST_function_node_numArgs = 3`, `AST_number_node_number = 4` (double) with
`_decimal_low/high = 42/43` (decimal128 halves, authoritative),
`AST_string_node_string = 6`, `AST_whitespace = 25`, `AST_column = 26`,
`AST_row = 27`, `AST_cross_table_reference_extra_info = 28`,
`AST_colon_tract = 40`.

Three traps:

- **Coordinates are relative offsets from the cell using the formula**,
  zigzag `sint32`, unless the coordinate's `absolute` flag is set. One
  formula entry is shared by every cell in a filled-down column and renders
  differently in each. `host_column`/`host_row` are absent in every file
  examined, so the anchor is the using cell, not the archive.
- **Colon tracts come in two encodings.** `absolute_column`/`absolute_row`
  (3/4) hold indexes; `relative_column`/`relative_row` (1/2) hold `int32`
  offsets. A reader that knows only the absolute pair renders real ranges
  as `#REF!`.
- **Function names are not in the format.** `AST_function_node_index` is an
  index into an Apple-internal list absent from every public schema. Two
  entries are derivable from the corpus by arithmetic—**168 = SUM**
  (`libetonyek-pages5-extra-dir.pages` sums 5500 + 1170 + 1250 to a cached
  7920) and **212 = DURATION** (BLOCKERS ledger)—plus **86 = MEDIAN**
  from the live-app harvest. The complete table—363 names, every function
the 15.4 build registers—is read from the registration code in the
app's TSTables framework (`scripts/harvest-functions.ts --binary`), and
the document harvest confirms every one it reaches. Guessing beyond that would
convert a visible gap into silent wrong answers, so unknown ids render as
`FUNCTION_<id>` and callers can supply their own table.

Cross-table references **do** resolve to table names—the `table_id` in
`AST_cross_table_reference_extra_info` is the target's kind-1 calc-engine
owner identity, and §14.11 documents the mapping (all 1020 corpus
cross-table references resolve). `setFormula` authors them the same way.

Writing formulas is implemented: `setFormula` compiles infix text to the
postfix AST byte-identically to Apple's encoding, and no dependency-
tracker write is needed—Numbers rebuilds the tracker on open (measured
by the e2e recompute probe). Writing a *literal* over a formula cell
correctly clears `formula_id`.

### 14.6 Cell and table styles

Both are `TSS.StyleArchive` subclasses with their property bag at field 11.

```proto
message TST.CellStylePropertiesArchive {
  optional TSD.FillArchive cell_fill = 1;
  optional bool text_wrap = 3;
  optional int32 vertical_alignment = 8;   // 0 top, 1 middle, 2 bottom
  optional TSWP.PaddingArchive padding = 9;
  optional TSD.StrokeArchive top_stroke = 10;
  optional TSD.StrokeArchive right_stroke = 11;
  optional TSD.StrokeArchive bottom_stroke = 12;
  optional TSD.StrokeArchive left_stroke = 13;
}
message TST.TableStylePropertiesArchive {
  optional bool banded_rows = 1;
  optional TSD.FillArchive banded_fill = 2;
  optional bool v_strokes_visible = 33;    // …h_strokes_visible = 34,
  optional bool table_border_visible = 38; //   separators 35–37, 39, 42–44
  optional TSD.StrokeArchive header_row_separator_stroke = 46;
  optional TSD.StrokeArchive table_body_horizontal_border_stroke = 58;
  optional TSD.StrokeArchive table_body_vertical_border_stroke = 59;
  optional TSD.StrokeArchive table_body_horizontal_stroke = 60;
  optional TSD.StrokeArchive table_body_vertical_stroke = 61;
}
```

Neither archive has a **shadow**. A shadow on a table is a shadow on its
drawable—`TSD.ShapeStyleArchive.shape_properties.shadow`—not on any
cell. The same is true of opacity and reflection.

A cell points at its style through `cell_style_id` (flag `0x20`), which is a
**key into `DataStore.styleTable`**, not an object id—the entry's
`reference = 4` holds the object id. Styling one cell therefore means:
create a `TST.CellStyleArchive` (cloning the cell's current style so
unspecified properties are inherited, but clearing the clone's name and
identifier), append a style-table entry, and point the record at the new
key. Because `TableDataList` holds its references inline in entries rather
than in a shape the generic reference extractor understands, its
`object_references` must be refreshed explicitly.

### 14.7 Predicates: conditional formatting and filters

Two features that look unrelated in the UI share one archive.
`TST.FormulaPredicateArchive` answers "does this cell match?" for both
**conditional formatting** ("colour this red when it is below zero") and
**filters** ("show rows where this column is below zero"); the only thing
distinguishing them is a `for_conditional_style` flag.

```proto
message TST.FormulaPredicateArchive {
  required int32 predicate_type = 1;          // unpublished enum
  required int32 qualifier1 = 2;
  required int32 qualifier2 = 3;
  optional TST.FormulaPredArgArchive param_value0 = 4;   // …1 = 5, 2 = 6
  optional TSCE.FormulaArchive formula = 7;
  optional bool for_conditional_style = 8;
}
```

A predicate stores its condition **twice**, and that redundancy is what
makes it decodable without Apple's enum:

- as a real TSCE **formula**—the AST `<cell> < 0`, which the calc engine
  evaluates; and
- as a **template**—`predicate_type` naming the comparison, plus the
  operands in `param_value0..2`, which is what the condition editor
  round-trips.

`predicate_type` is an integer no public schema names. The formula's
terminal operator node is the *documented* `TSCE.ASTNodeType` enum, whose
meaning is visible in any formula bar. So the formula is authoritative for
what a condition means, and `predicate_type` is carried through opaquely.
The corpus supplies all six comparisons—5 = `=`, 6 = `<>`, 7 = `>`,
8 = `>=`, 9 = `<`, 10 = `<=`—with filters and conditional formatting
sharing the encoding. The filter menu's conditions are identified from
a document that authored each on its own column
(`PREDICATE_TYPE_CONDITIONS`): text 1 starts with, 2 ends with, 3
contains (compiled as `NOT(ISERROR(FIND.CASEINSENSITIVE(needle,
cell)))`), 4 does not contain, 36 is, 37 is not, 61 does not start with,
62 does not end with; 11 above average, 12 below average, 13 between,
32 not between, 15 is a duplicate, 16 is unique, 30 in the top and 31
in the bottom with `qualifier1` saying values (10) or percent (9); 34
is blank and 35 is not blank; dates 17 today, 18 yesterday, 19 tomorrow, 20 is, 21
before, 22 after, 23 in the range, 24 in the next, 25 in the last, 26
exactly, 27 before and 28 after a relative point, 29 between two
relative points, 33 in this unit; durations 38 equal to, 40 greater
than, 44 between; checkboxes 55 is checked, 56 is not checked. A date
condition over a unit carries it in `qualifier1` (2 day, 3 week, 4
month, 5 year, 8 quarter) and a direction in `qualifier2` (6 ago, 7
from now); durations 39 not equal to, 41 greater than or equal to, 42
less than and 43 less than or equal to complete 38 to 44. The "is" and
"is not" formulas wrap their IF branches in
`BEGIN_THUNK_NODE` (34) and `END_THUNK_NODE` (35), brackets around a
lazily evaluated argument that carry no operand; the checkbox formulas
call function index 326, which the registry does not name, and compare
it with the checkbox control's interaction type 8. A value outside the
known set reads as `undefined` rather than a guess. Every one of these
conditions is written too (`addFilterRule`), its predicate and formula
byte for byte as the app's, which test/filter-conditions.test.ts holds
against every app-written rule in the fixtures.

The operand under test carries **no address**. A predicate is written once
and applied to a whole range, so Apple encodes the tested cell as a
`LINKED_CELL_REFERENCE_NODE` (type 63) with a table identity but no row or
column. It renders as `THIS_CELL` unless the caller says which cell they
are asking about.

**Conditional formatting** interns its rule sets exactly like strings and
formats: `DataStore.conditionalstyletable` (field 18) is a
`TST.TableDataList` mapping a small key to a `TST.ConditionalStyleSetArchive`,
and a cell's record carries that key in flag `0x80`. Sets are shared
aggressively—in `numbers-parser-v26.1-xlsx-lineage.numbers`, three sets
cover 1921 cells, and each entry's `refcount` equals its cell count exactly.
Every set is written twice, as `rules_prepivot` (pre-2016, operands as AST
indexes) and `rules` (operands as values); readers should prefer the latter
and fall back.

The second conditional id (flag `0x100`) is **not** interpreted here. By
position it corresponds to `CellArchive.conditional_style_applied_rule`, but
the corpus contradicts that reading: every cell on a one-rule set carries
15 regardless of content, and cells on other sets carry 0, which is not a
valid key in any of the table's lists. It is preserved verbatim and flagged
in `docs/VERIFICATION.md`.

**Filters** hang off the hidden-state machinery rather than the table:

```
TableModelArchive.hidden_states_owner (70)
  └ HiddenStatesArchive.row_hidden_state_extent (3) / column_… (2)
      └ HiddenStateExtentArchive.filter_set (8) → TST.FilterSetArchive
```

That indirection is the format being precise about cause and effect: the
filter set says *why* rows should be hidden, the hidden-state extent
records *which* ones are. Changing a rule does not change visibility until
something re-evaluates the predicates.

A filter set's rules each name their column inside their predicate, as an
offset from a host column (every app-authored rule sits on column 1 or 2
with offset 0 or 1); `filter_offsets` is a boundary list, one entry more
than there are rules, written **unpacked** (one varint key per value),
the proto2 default; `filter_enabled`, a per-rule switch, is absent on
every app-written set, where absent means on.

#### 14.7.1 A control needs a format, not just a spec

A cell widget is **two** things, and writing only one of them produces a
document that opens cleanly and shows nothing:

1. a `TST.CellSpecArchive` in the table's control list, saying *what* the
   widget is, pointed at by the cell record's `CONTROL_ID`; and
2. a **format** on the cell, saying to draw the cell as that widget rather
   than as its value.

Without (2), a checkbox cell is a boolean cell that reads back as having a
checkbox and renders as the word `TRUE`. This library shipped exactly that:
the spec was written, every reader resolved it, the tests passed, and no
cell ever showed a widget.

The format id used is the one matching the cell's **value type**—bool
cells `bool_format`, string cells `text_format`, numeric cells
`num_format`. Across four borrowed documents every control cell has one.
The minimal case shows which part is load-bearing: a checkbox in
`test-format-save.numbers` carries the boolean format and *no* number
format at all.

| widget | cell type | format id | format type |
| --- | --- | --- | --- |
| checkbox | boolean | `bool_format` | **263**, body `{ format_type: 263 }` |
| star rating | number | `num_format` | **267**, body `{ format_type: 267 }` |
| slider, stepper | number | `num_format` | 256 (plain number) |
| pop-up menu | string | `text_format` | 260 (text) |

263 and 267 are unpublished—the format-type enum is not in any available
proto, so they are measured, like `predicate_type`. Both bodies are a bare
type code, byte-identical to Apple's, and 263 appears in two independent
documents. Sliders and steppers take an ordinary number format because they
*display* their value; a checkbox and a rating do not.

Nearly every `FilterSetArchive` in the fixture corpus is empty, across
all three apps: mode "all", disabled, no rules—the exception being the
populated two-rule set in `olekristensen-v26.3-mac-filters.numbers`
(column A `>`, column B text-contains, mode "all", enabled), which is
what pins rule reading to app-written bytes. The emptiness is not a
corpus accident—across
176 borrowed tables from public parser projects, **164 had a filter
set and 163 of them were empty**; Numbers writes the container for almost
every table whether or not anyone filters. The single populated one among
those carries four rules, all with `predicate_type` **54**, whose
predicates render as function calls (`SUM(OTHER_TABLE::C[0])`) rather than
simple comparisons.

That populated set is the measured common case: a `>` rule and a
text-contains rule, each an ordinary `TST.FormulaPredicateArchive`—filters
and conditional formatting share the predicate encoding, down to
the type codes (7 = `>` is confirmed from both systems; "text contains"
is type 3 in both, compiling to `NOT(ISERROR(…))` around an unnamed
function index). A set can be turned on or off, switched between "all"
and "any", and have its individual rules turned on and off; *synthesising* a rule stays
on the roadmap, because which rows a filter hides is stored separately,
in `TST.HiddenStateExtentArchive`, and computing it means evaluating the
predicates.

#### Formula tracking ids and the TableInfo uid shorthand

Two engine-adjacent details resolved from an app save over a library
build: `TSCE.NamedReferenceManagerArchive` is a single reference to a
document-level `TSCE.TrackedReferenceStoreArchive` whose entries pair a
node type (36, the reference node) with a monotonically allocated id—the
app allocates one per formula while recompiling a table it
re-registers, so the store grows as a *consequence* of adoption. And
`TST.TableInfoArchive` fields 7 and 8 carry the table's +8 and +4
derived-owner uid *lows* as bare varints—a shorthand a uid rewriter
must handle separately from the message-shaped uid fields.

#### The header-word index: TST.HeaderNameMgrArchive

A Numbers document keeps a document-level index of the words in header
cells, resolved from returned app saves: `TST.HeaderNameMgrArchive`
holds one entry per adopted table—the table's owner base UUID (1), a
slot counter (2), and an anchor row/column UUID (5, a second one at 6
for tables off the first sheet)—and its
`TST.HeaderNameMgrTileArchive` maps each lowercased header word (1) to
occurrence records (2) and location chains (3) that walk table UUID →
header row/column UUID. The app rebuilds the index when it adopts
tables at open; a table this library adds is not enrolled until then,
which leaves name-based header references stale but does not affect
UUID-addressed references.

#### The paragraph-aligned run tables do not share a density rule

`table_para_style` (5), `table_list_style` (7) and `table_layout_style` (12)
all map character offsets to objects, and they are **not** maintained the
same way. Measured across the Pages fixtures, for 4021 paragraphs:

| table | entries | documents where every paragraph has one |
| --- | ---: | --- |
| `table_para_style` | 4045 | **25 of 25** |
| `table_list_style` | 1589 | sparse in every multi-paragraph document |
| `table_layout_style` | 26 | sparse in every multi-paragraph document |

So the paragraph-style table is **dense**—every paragraph carries an
entry, without exception—while the other two are **sparse**, carrying one
only where the value changes. An entry with no object reference means "carry
the previous value forward", which is why the dense table still contains
entries that look empty.

Both halves matter, and each is visible only in the app:

- Leave an appended paragraph out of `table_para_style` and Pages drops the
  styling for the **whole body**, not just that paragraph. The same document
  with an explicit entry renders correctly, which is the cleanest way to see
  it: append a line and set its style, and everything is fine; append a line
  and set nothing, and the document arrives unstyled.
- Densify `table_list_style` or `table_layout_style` and a single run
  covering the text becomes one entry per paragraph, which is not what Apple
  writes.

A writer that picks one rule for all three gets two of them wrong.

#### Where the field numbers in this library come from

Every number is looked up from the vendored schemas rather than typed. The
declaration names fields; `proto/` supplies the integers:

```ts
export const Storage = protoFields("TSWP.StorageArchive", {
  KIND: "kind",
  TABLE_PARA_STYLE: "table_para_style",
});
```

Three things are worth knowing about doing it this way.

**The schemas are read by `protobufjs`, not by a parser of ours.** They
were, twice—two regex parsers tracking brace depth, one in `src/` and one
in a script—and they agreed with the real thing on 1468 of 1469 messages
and all 163 enums. Not wrong, then, but only on the inputs at hand: they
also silently missed five fields, the members of the two `oneof` blocks in
`TSWP.ContainedObjectsCommandArchive`, because a `oneof` member carries no
`required`/`optional`/`repeated` label and the field regex demanded one.
Swapping to the canonical parser regenerated the embedded table
byte-identically, so nothing the library relies on changed.

**Merging 40 files is safe, and that is measured rather than assumed.**
Across every vendored file, no field *number* maps to two different names,
and exactly one field *name* maps to two different numbers: `extension`, the
name protobuf convention gives every extension field. `TSA`, `TSCH`, `TSD`,
`TST`, and `TSWP` each extend `TSS.ThemeArchive` with a field called
`extension`, at 210, 120, 100, 200 and 110. protobufjs disambiguates them by
declaring scope (`.TSWP.ThemePresetsArchive.extension`); this library keys
them by the message type they carry, which is what a caller means by "the
paragraph-style preset list". Scalar-typed extensions keep their own names—`TSCH.ChartArchive`
is extended by half a dozen `bool`s, and filing those
under `bool` would be worse than the collision it fixed.

**The wire codec stays hand-written, and that is not inconsistency.** A
typed protobuf decoder discards fields it does not model: encode field 1
plus an unmodelled field 7 as `082a3a066b6565706d65`, decode and re-encode
through `protobuf.Type`, and you get back `082a`. This library models a few
dozen of 1468 messages and promises untouched archives come back
byte-identical, so the typed API is not a preference to weigh—it
contradicts the guarantee. The low-level `Reader`/`Writer` are the right
shape but speak `Long` where everything here speaks `bigint`, which would
add a conversion per 64-bit field, keep the whole raw-message model above
it, and cost the zero-runtime-dependency property.

**Enums cannot be checked against messages.** An enum's values live in the
same small integer range as its parent message's field numbers, so
`LineCap = { BUTT: 0, ROUND: 1, SQUARE: 2 }` "matches" fields 1 and 2 of
`TSD.StrokeArchive`—unrelated meanings, coinciding numbers. They get their
own lookup, and a first attempt at conversion that ignored this would have
written `LineJoin` as `LineCap` and `TextDelivery` as `Acceleration`: sibling
enums, same arity, silently wrong.

**What cannot be looked up is listed rather than hidden.** The dumps are
one release of the applications (16.0), so a field a newer release adds is
declared with `measuredFields`, which requires a sentence of evidence and
refuses a number the schema already defines—when a refreshed dump
contains it, the declaration throws until it moves. Archive
type ids are not in any `.proto` and never will be: `TSWP_TYPE.STORAGE =
2001` is the app's object registry, and the only authority for it is the
corpus.

#### The container rule is per type, not per family

A drawable carries a `parent`—the group or canvas holding it—and Apple
does not declare it in `object_references`. Measured across the corpus:

| archive | carries `parent` | declares it |
| --- | ---: | ---: |
| `TSWP.ShapeInfoArchive` | 414 | 0 |
| `TSD.ImageArchive` | 171 | 0 |
| `TSD.MaskArchive` | 87 | 0 |
| `TSD.GroupArchive` | 27 | 0 |
| `TSD.MovieArchive` | 10 | 0 |
| `TSD.ConnectionLineArchive` | 36 | **36** |

The connection line is the exception, and it is not an accident: a line
joins two shapes, so its parent is part of what the line *is* rather than
just where it sits. Generalising from the first five would drop 36
references Apple writes—the omission direction, which is what makes an app
call a document damaged.

This matters for copies specifically. A clone arrives whole, `parent` and
all, and an object this library created has its references recomputed by a
generic scan rather than by an extractor—so copying a grouped image gave
the mask a declaration of the image it masks and each shape a declaration of
its group. The scan subtracts the parent edge for the five types above and
leaves the connection line alone.

#### Well-formed is not complete: what a new archive has to carry

Four defects in this project have had the identical shape—an archive that
satisfies the schema, round-trips, and does nothing. That is a shape a
script can look for, and `npm run shape:audit` does: it runs every rung of
both ladders, then compares each archive they write against what the corpus
gives that type. Its first run named four omissions nothing else had seen.

| what was written | what Apple writes | consequence |
| --- | --- | --- |
| a footnote storage with a kind, a stylesheet and a string | 4011 of 4011 storages carry `table_para_style`, `table_para_data`, `table_list_style`, `in_document`, `table_para_starts`, `table_para_bidi` | no paragraph style—the omission that rendered a body unstyled once already |
| an image with no `style` and no `naturalSize` | 171 of 171 point at a media style; 171 of 171 set both sizes | the cell-control-with-no-format shape |
| an attachment with only `drawable` | 102 of 102 carry `h_offset_type`, `h_offset`, `v_offset_type`, `v_offset` | placement unstated |
| a section with its `name` removed | 53 of 53 carry one—the page master's, `"Blank"` in a stock template | unnamed in the section list |

None of these is malformed. Every field is `optional`, `required:check`
passes on all four, and the reader gives back exactly what was written.

The audit's third question is the one no archive can answer about itself:
**who points at this?** For each type it records the whole set of referrer
types per instance, and reports an object whose set has no precedent in the
corpus. Asking for the whole set rather than "is referrer X missing" is what
keeps it usable: every one of the 1684 chart series styles in these fixtures
is pointed at by a `TSCH.ChartStylePreset`, which reads like a rule until
you notice the 18 that are *also* pointed at by a `TSCH.ChartDrawableArchive`
are the only ones belonging to a chart rather than a theme.

#### A floating drawable needs the paint order, not just a page group

Pages keeps floating objects in per-page groups, and separately keeps one
`TP.DrawablesZOrderArchive` per document listing every floating drawable in
paint order. **Both are required.** A drawable placed in a page group but
absent from the z-order archive does not render—no warning, no empty
frame, nothing.

The symptom is indistinguishable from the drawable not being placed at all,
and it does not depend on which page: copying onto the page the drawable
already lived on fails exactly as completely as copying onto a fresh page.
That equality is the diagnostic—it rules out the page group, which is the
only thing that differs between the two.

`TSD.GroupArchive` is referenced from two places in a working document, and
the pair is worth remembering: the page group, which says *where*, and the
z-order archive, which says *whether*.

Keynote and Numbers do not work this way. They keep paint order inside the
container itself, which is why a single "add to container" operation is
enough there and not here.

#### A named style is not a listed style

`TSS.StyleArchive.super` carries both a `name` and an `identifier`, and the
stylesheet separately holds `identifier_to_style_map`. Setting only the name
produces a style that renders correctly everywhere it is applied and never
appears in the app's style list.

Measured in `patrickomatic-termpaper-footers-masks.pages`: 146 paragraph
styles, all of them in `stylesheet.styles`, of which **23** carry a
`super.name` and **21** of those also sit in `identifier_to_style_map` under
a key equal to their own `super.identifier`. The remaining 123 are anonymous
overrides—a style created for one range, which is not something a user
should see listed.

So a listed style needs three things that agree:

- `super.name`—the display name
- `super.identifier`—a stable string
- `identifier_to_style_map`—an entry keyed by that identifier

Apple's identifiers are `<origin>-<n>-paragraphstyle-<Name>`, the origin
saying where the style came from—`text` for the document's own, alongside
`captions`, `chart`, and others. A style created by a library is a document
style and takes `text` with the next free index.

The distinction matters both ways. An anonymous override that acquires an
identifier becomes a stray entry in the user's style panel.

Registration is necessary but not sufficient. A paragraph style also has to
*look* like one:

| archive | top-level fields | count |
| --- | --- | ---: |
| `TSWP.ParagraphStyleArchive` | `[1, 10, 11, 12]` | **9068 of 9069** |
| `TSWP.CharacterStyleArchive` | `[1, 10, 11]` | 383 of 429 (rest are `[1]`) |

Every paragraph style in the corpus but one carries `super`,
`override_count` and **both** property bags—character *and* paragraph—empty
bags included (the lone exception, a bare `[1]` archive in a
2013-era deck, is the kind of outlier the rule is stated against, not
with). Character styles are the counter-case that stops this being a
blanket rule: they carry no paragraph bag at all.

And registration in the stylesheet is still not the panel. The paragraph
style list the app shows lives on the **theme**:
`TP.ThemeArchive.super.110.7`—`TSWP.ThemePresetsArchive` extension 110,
`paragraph_style_presets`—holding one reference per listed style. Present
in all 30 IWA-format Pages fixtures (the corpus's one remaining `.pages` file is
iWork ’09 XML, a different format entirely), always field 7, and its contents are exactly the
panel's entries, localised with the document so a German template lists
Titel and Überschrift. Its length tracks what the user sees: twelve in a
stock document, 35 and 61 in the two imported from Word with their own
styles. Sibling lists in the same archive hold list styles (`110.1`),
character styles (`110.6`) and drop caps (`110.8`); object titles and
captions live at `210.1`.

##### What a *new* style needs to appear in that panel—confirmed

Four requirements, each measured from the corpus, each individually
insufficient, together confirmed in Pages ("P15 works now"):

1. `super.name`
2. `super.identifier`, matched by an `identifier_to_style_map` entry
3. both property bags, `[1, 10, 11, 12]`
4. a reference in the theme's `paragraph_style_presets`

The first three make the style *apply* correctly and give Pages its name—the
app will prefill it when you go to add the style by hand—and the
style still does not list until the fourth is written. It took four rounds
in the app to find that, because an addition that changes nothing cannot
say whether the list is wrong or the entry is; the eventual ladder paired
the addition with its control, a rung that *removes* a built-in name from
the same list.

One fine point is unrecorded: the confirming report did not distinguish the
dense-bag rung (property bags copied from Body) from the sparse one (three
properties), so whether density is also required is not established.
`createParagraphStyle({ copyOf })` produces the dense form either way.

#### A paragraph does not end only at `\n`

`table_para_style` maps character offsets to paragraph styles, and an entry
sits at the first character of each paragraph. So the table itself says
where Pages thinks paragraphs begin: an entry at index `i > 0` means the
character at `i - 1` ended one.

Counting that across the Pages fixtures gives the terminator set:

| character | entries following it | what it is |
| --- | ---: | --- |
| `U+000A` | 2607 | line feed |
| `U+0004` | 28 | section break |
| `U+0005` | 18 | page break—what Insert ▸ Page Break writes |
| `U+000C` | 1 | a break of an unmeasured kind |
| `U+2028` | **0** (209 present) | soft line break—*not* a terminator |

The section breaks run the other way too: **writing** a section needs the
character, not just the bookkeeping. All 28 boundaries in the corpus's
multi-section documents place U+0004 where the previous paragraph's newline
was (replacing it—the character before is ordinary text). A
`table_section` entry without it produces a document Pages opens, lists the
new section in the sidebar, and does not paginate: the table names a
section, the character breaks the page.

`U+2028` is the one that stops this being "any control character". It is
what a shift-return inserts, it appears throughout the corpus, and it never
starts a paragraph.

Splitting on `\n` alone is not a read-side inaccuracy that stops there.
Rebuilding `table_para_style` after an edit uses the writer's own idea of
where paragraphs start, so a boundary it cannot see loses its entry—and
the document opens with its body unstyled. A single `\f` is enough, and
nothing offline notices, because a reader that splits the same wrong way
agrees with the writer perfectly.

#### A storage must not declare its own stylesheet in `object_references`

Every archive's `ArchiveInfo.message_info.object_references` lists the
objects its payload points at. It is bookkeeping the apps rely on, and it is
**not** simply "every reference in the message".

A `TSWP.StorageArchive` points at its stylesheet through `style_sheet`
(field 2). Apple never lists that target in `object_references`. Across the
fixtures here, 4011 storages carry the field and **zero** declare it. What
they declare is what the run tables *resolve to*—the paragraph, list, and
column styles—plus same-component placeholders.

Declaring it anyway is not inert, and the symptom is nowhere near the cause:
Pages opens the document, keeps every character, and renders the entire body
**unstyled**. Nothing is malformed. The reference is real, the target
exists, the schema is satisfied, and the file round-trips byte for byte
through its own reader.

Worse, it fires on *any* edit. The list is recomputed whenever an archive is
re-serialised, so replacing one character breaks a document as completely as
appending a paragraph—while loading and saving with no edit at all is
fine, because unmodified components are passed through untouched.

The same rule holds one level down: `TSS.StyleArchive` has both `parent`
(field 3) and `stylesheet` (field 5) inside its `super`, and only the parent
is declared.

| archive | declares | does not declare |
| --- | --- | --- |
| `TSWP.StorageArchive` | styles the run tables resolve to | its `style_sheet` |
| `TSWP.*StyleArchive` | `parent`, list style, following style | its owning `stylesheet` |
| document root | the stylesheet |—|

`test/reference-extractors.test.ts` checks this without an app: an
unmodified Apple archive already carries the correct list, so running our
extractor over the corpus and comparing is ground truth. It found 10381
disagreements across 11253 archives the first time it ran.

#### The same rule, elsewhere: a child never declares its container

The storage/stylesheet case is one instance of a general pattern, and a
sweep of the corpus found more:

| archive | field | present | Apple declares |
| --- | --- | ---: | ---: |
| `TSWP.StorageArchive` | `style_sheet` | 4011 | **0** |
| `TSD.ImageArchive` | `drawable.parent` | 171 | **0** |
| `TSD.ImageArchive` | `style` | most | equal—always declared |
| `TSD.ImageArchive` | `mask` | 87 | 87 |
| `TSD.ImageArchive` | `title` / `caption` | most | equal—always declared |
| `TSWP.*StyleArchive` | `super.stylesheet` | many | **0** |

An archive declares what it *resolves through* and never the container that
holds it. The same shows up in `ComponentInfo.external_references`: a
component declares every cross-component object it references **except**
another component's root—in one measured document, 374 of 378 targets
declared, the four omissions being exactly the stylesheet, view state,
calculation engine and author storage roots.

It is not a universal ban on referencing a root. 1755 `object_references`
in the corpus do target a foreign component root, almost all from
`TST.TableModelArchive` and `TST.SummaryModelArchive`. The rule is
per-archive-type, which is why `test/reference-extractors.test.ts` compares
against the corpus rather than encoding a principle.

#### Text colour lives in the fill, not in `font_color`

`TSWP.CharacterStylePropertiesArchive` has an `optional .TSP.Color
font_color = 7`, and it is not what a recent Pages renders from. Text colour
comes from `optional .TSD.FillArchive tsd_fill = 46`, holding a plain
`{ color }`.

A style with only `font_color` is accepted and partly honoured: other
properties in the same bag apply normally, and the glyphs stay in the
inherited colour. Bold arrives, red does not. Nothing is malformed, the
field number is right, the colour is right, and reading the file back
returns exactly what was written.

Both fields are written by every current Pages. Older writers set only
`font_color`—it still exists and is still read on import—so the pairing
is what to emit, not a replacement:

| what the style carries | what Pages draws |
| --- | --- |
| `font_color` only | inherited colour; the setting is ignored |
| `tsd_fill` only | the fill colour |
| both | the fill colour |

`tsd_fill_null` is field 45, and clearing the colour means clearing both.

#### 14.7.2 A pop-up menu's first item is not a choice

A menu is the only control needing a second archive: `TST.PopUpMenuModel`,
holding the list of choices as `repeated TSCE.CellValueArchive tsce_item`.

`tsce_item[0]` is the menu's **None entry**, not its first choice. It holds
a bare `NIL_TYPE` value—`cell_value_type` and nothing else—and the real
choices begin at index 1.

Get this wrong and nothing complains. The document opens, the widget draws,
the menu works, and it offers one fewer item than it was given: a model
written as `[Apple, Pear, Quince]` shows Pear and Quince. There is no
warning, because from the file's point of view nothing is malformed.

Three readings fit that symptom, and one document each separated them:

| written into slot 0 | what Numbers showed |
| --- | --- |
| nothing (plain list, `start_w_first` off) | a "none" row, then Pear, Quince—item still lost |
| `NIL_TYPE` | Apple, Pear, Quince, Pear selected ✅ |
| a copy of the selected value | Apple, Pear, Quince, but **no checkmark** on Pear |

The third row is what settles it. With `Pear` in slot 0 the choices all came
back, but the menu no longer marked which one was current—Pear appeared in
the list with no checkmark against it. So slot 0 is not a selection holder:
occupying it with a real value restores the count and breaks the match
instead. It is the None entry, and it wants nil.

The first row separately fixes `chooser_control_start_w_first`: that flag
decides whether the None entry is *offered as a row*, not whether it
exists. Off, the menu lists None above the choices; on, it lists only the
choices. The slot is present either way.

Each item also carries a `required` format—`TSK.FormatStructArchive`, at
field 2 on a string value and field **3** on a number value. Omitting it is
the ordinary kind of broken: a malformed message, and the document is
refused.


### 14.8 Row and column identities

Most of a table addresses cells by position, but anything that must survive
a sort, an insert or a move addresses them by **UID** instead—categories,
hidden states, calc-engine dependencies. `TableModelArchive.base_column_row_uids`
(field 46) holds the translation, laid out for binary search rather than as
a map:

```proto
message TST.ColumnRowUIDMapArchive {
  repeated TSP.UUID sorted_column_uids = 1;
  repeated uint32 column_index_for_uid = 2;   // parallel to the above
  repeated uint32 column_uid_for_index = 3;   // slots into the above
  repeated TSP.UUID sorted_row_uids = 4;      // …rows likewise, 5 and 6
}
```

`column_index_for_uid[i]` is where `sorted_column_uids[i]` lives;
`column_uid_for_index[n]` is the *slot* holding column `n`'s UID, so the
reverse direction dereferences through the sorted list rather than reading
straight out.

UIDs are **not unique across a document**. A table duplicated from another
keeps its source's row and column UIDs—in the categories fixture, two
different tables' row 0 share an identity—so a UID identifies a row
within its table and must never be used as a document-wide key.

### 14.9 Categories: row grouping

Categorising a table collapses its rows into named groups, up to five
levels deep. `TableModelArchive.category_owner` (field 86) points at a
`TST.CategoryOwnerRefArchive`, which references one or more
`TST.GroupByArchive`—a table can hold a definition with grouping switched
off, so `is_enabled` says which is live.

```proto
message TST.GroupByArchive {
  required TSP.UUID group_by_uid = 1;
  repeated TST.GroupColumnArchive group_column = 2;   // outermost first
  optional GroupNodeArchive group_node_root = 3;      // older: inline
  repeated TST.ColumnAggregateArchive column_agg_type = 5;
  required bool is_enabled = 6;
  optional TSP.Reference group_node_root_ref = 18;    // current: referenced
}
message TST.GroupColumnArchive {
  required TSP.UUID column_uid = 1;      // resolved through §14.8
  required uint32 grouping_type = 2;
  optional TSCE.FunctorArchive grouping_functor = 3;
}
```

`grouping_type` selects how values become buckets. The enum is not
published, but `numbers-parser-v26.0-categories.numbers` has one table per
bucketing the UI offers, and each code is confirmed by the *shape* of the
dates it produces rather than by the table's name:

| Code | Grouping | Confirmed by |
|---|---|---|
| 0 | one group per value | group values equal the cells' values |
| 1 | year | every group value is 1 January |
| 2 | year and month | every group value is the 1st, months vary |
| 3 | weekday | ≤7 groups, all dated inside one reference week |
| 4 | day | one group per distinct date |
| 5 | year and week | every group value lands on the *same weekday* |
| 6 | year and quarter | group values only in months 1, 4, 7, 10 |

The groups themselves are a tree of `GroupNodeArchive`. Each node carries
the value defining it (`group_cell_value`, a `TSCE.CellValueArchive`) and
its rows in `row_lookup_uids`—which, despite the name, is a plain
`TSCE.IndexSetArchive` of **row indexes**. That reading is not inferred: in
every categorised table in the corpus, the rows a group names hold exactly
that group's value in the grouping column, and the groups partition the
data rows exactly once.

Children come two ways, matching the root: `child_ref` (referenced, current)
or `child` (inline, older). A parent's rows are the union of its children's.

The tree is a **cache the app recomputes**, like a table of contents.
Editing cells here does not regroup them—but unlike a TOC, the staleness
is both checkable *and fixable*, because the grouping column's values are
right there in the table. Comparison must be on *values*, not rendered
text: a boolean group is `false` where the cell renders `FALSE`.

Rewriting membership means rewriting `row_lookup_uids`, and the index-set
encoding has to match the app's exactly or the archive stops being
byte-comparable: **consecutive indexes collapse into one range, and a range
covering a single index is written with `range_begin` alone**, no
`range_end`. Apple's root node stores rows 1–30 as one entry *with* an end;
a group holding seven scattered rows stores seven entries *without* one.
Either encoding reads back correctly, so only a byte comparison catches it.

The fields beside the tree are constant. Fields 7–13 and 16 are
`TSCE.CellCoordinateArchive` coordinates of the eight internal formulas
the grouping registers with the calc engine—aggregate-type change,
grouping columns, aggregates in the root, grouping column headers, column
order, row order, row order ignoring recalc, hidden states—at columns
0–7 of row 0 of the grouping's own owner in every archive in the corpus,
categorised or not; `owner_index` (14) is 8 everywhere; `row_uid_lookup`
(15) is the table's row-uid list in map order. Every table carries the
archive, so defining a category fills it in: the group column (the
column's uid, grouping type 0, a fresh grouping-column uid), the lookup
list, and a tree of one leaf per distinct value, listed in the code-unit
order of their text, each leaf carrying the value, a format manager that
restates the value with the cells' format and the row set, and the rows.
`addCategory` writes that shape; the app has yet to confirm it draws it.

Two further shape notes. A real archive carries **both** `group_node_root`
(3, inline) and `group_node_root_ref` (18)—the reference is the live tree
and the inline copy is the older encoding, so a reader taking the first
match gets a stale tree. And `row_lookup_uids`, despite the name, is a
plain `TSCE.IndexSetArchive` of row indexes, not UUIDs; that reading is
confirmed against cell contents across the corpus.

A per-group summary is what the summary pop-up in a group row writes, and
the app reads every part of it rather than rebuilding any from the
entry—an entry written alone draws nothing. `addCategorySummary` writes
them all:

- a `column_agg_type` entry: the column's uid, level 1, `agg_type` 1
  to 5 for count, sum, average, min and max, `show_as_type` 0;
- an `AggregatorArchive` per summarised column, referenced from
  `aggregator_ref` (17) and copied inline into `aggregator` (4) the way
  the tree is. Its root `AggNodeArchive` caches a `TST.AccumulatorArchive`
  over every data row and one child per group over the group's rows.
  The record is the same whatever the aggregate shown: over numbers the
  count, min, max and sum as number cell values (each with its decimal and
  the automatic number format), the sum again as `secs_to_add`, and the
  product; over text the string count, the first and last string in
  code-unit order, and a zero sum and product. Each node sits at a
  `formula_coord` of row 0 in the grouping's own owner, columns 8 upward
  after the eight internal formulas, groups first and root last, and the
  owning group node repeats the coordinate in `agg_formula_coords`;
- the summary model's cells. `TST.SummaryModelArchive` (table info field
  4, present in every table) is a second data store shaped like the
  table's. Its identity map (field 3) holds a fresh column before the
  host's columns and a row per group under the group's own uid, so the
  summary of host column c sits at column c + 1 of the row keyed by the
  group. The cell is a number formula cell—decimal128, formula id,
  suggest id 1 and the automatic number format interned in the summary's
  own `format_table`—whose single AST node is a category reference (node
  type 66, `AST_category_ref` 39) naming the grouping's uid, the column's
  uid, the aggregate, group level 2, column-absolute preserve flags, the
  group's uid and `agg_index_level` 65535. The header buckets count the
  cells, and the summary cell vendor (field 5) carries, per aggregate,
  the same formula over the wildcard group {1, 0} under the wildcard key
  {1, 1}: the template the app draws a new group row from. The model's
  `aggregate_formula_owner_uuid` is the grouping's uid plus one, in every
  table, summarised or not;
- the calc engine's registration, without which the app draws only the
  cells it registers itself on open, one at most. The table's formula
  owner (kind 8, the owner the grouping's uid names) gets a cell record
  per aggregator coordinate in its `cell_dependencies` and in its tiled
  copy: a group's at (coordinate, 0) with one edge per group row to that
  row of the summarised column on the table's cell owner (`edge_with_owner_*`
  and the cell owner's internal id), the root's with an edge per group to
  (coordinate, 0) on the owner itself (`edge_without_owner_*`), and the
  grouping's own formula at column 3 gains an edge to every root. The
  summary's owner (kind 9) gets a record per summary cell at (column + 1,
  row) with one edge to the group's coordinate on the formula owner, the
  same records in a tiled copy under its internal id, and a
  `uuid_references` entry naming the formula owner over the cells'
  column and rows.

Only a one-level category's summary is measured.

### 14.10 Charts (TSCH): the data grid

A chart on a canvas is a `TSCH.ChartDrawableArchive` (5021) whose real
payload hangs off a protobuf **extension** field (`unity = 10000`) holding a
`TSCH.ChartArchive`. The plotted numbers are inline:

```proto
message TSCH.ChartGridArchive {
  repeated string row_name = 1;                 // series names
  repeated string column_name = 2;              // category names
  repeated TSCH.GridRow grid_row = 3;           // row-major values
  optional ChartGridRowColumnIdMap idMap = 4;   // UUID → index, per axis
}
message TSCH.GridValue { double numeric = 1; double date_1_0 = 2;
                         double duration = 3;  double date = 4; }
```

**Nothing is indexed by a value**, which is what makes editing numbers
safe: series styling, axes, and the id map all key off *positions*. Changing
the grid's shape is where the care goes, because three structures are
position-indexed and must move together:

- `idMap`—a UUID per row and per column, which the apps use to follow a
  series across a reorder. Removing series 1 means dropping its entry and
  renumbering every higher index down.
- `series_private_styles` (18) and `series_non_styles` (19)—`TSP.SparseReferenceArray`s
  whose entries carry an explicit `index`. An
  absent entry means "use the theme", so a *new* series needs none; but a
  removed one leaves every later override a position too high, which reads
  as a chart whose colours have slid onto their neighbours.

In every array examined, `SparseReferenceArray.count` equals the number of
entries, so it is maintained that way.

`series_theme_styles` (17) is **not** per-series: it is the theme's
six-colour palette, six entries regardless of how many series the chart
has, which the app cycles.

Two flags matter when writing. `contains_default_data` marks a chart still
holding Apple's template numbers—the apps replace those wholesale on
first edit, so it must be cleared once real data is written. `is_dirty`
tells the app the chart needs redrawing.

#### 14.10.1 Chart appearance, and why it cannot be edited in place

Colour and opacity are in a parallel set of archives, one per styleable
thing: `ChartStyleArchive` (5022), `LegendStyleArchive` (5024),
`ChartAxisStyleArchive` (5026), `ChartSeriesStyleArchive` (5028), each with
a `NonStyle` twin. They all have the same declaration:

```proto
optional .TSS.StyleArchive super = 1;
extensions 10000 to 536870911;
```

In each, `TSCH.Generated.<name> current = 10000` fills the extension. That
generated message is a **flat property bag whose field numbers name the
properties**: on a series, 11–17 are `TSD.FillArchive` fills (area, bar,
column, default, mixed-area, mixed-column, pie), 18–29 are paragraph style
indexes, 24 is a float opacity. A real archive holds 108 of them. The
values are ordinary `TSD` types, so the fill/stroke/shadow codecs apply
unchanged.

A series carries a **fill per geometry** so that turning a column chart
into a pie keeps its colours; Apple writes all six identically and leaves
`tschchartseriesdefaultfill`—the template fallback—different.

**The trap: these archives are shared.** They live in the document
stylesheet, and a template hands the same archive to every chart using that
palette slot. In one document a single `ChartSeriesStyleArchive` is
referenced by **ten** charts, and nine of the eighteen present are used by
more than one. Editing one in place recolours every chart sharing it, and
the result is perfectly well-formed—it just belongs to more charts than
the caller meant. So a writer must copy on write: clone, repoint this
chart's entry in `series_private_styles` (a `TSP.SparseReferenceArray`,
whose entry `index` is authoritative and not its position), and move the
reference declaration across.

`MessageInfo.object_references` is the cheap way to ask whether an archive
is shared: Apple keeps those declarations current, so counting the objects
that name an id answers it without parsing a single payload.

**Axis styles carry every property twice.** `ChartAxisStyleArchive`'s bag
declares a category variant and a value variant of nearly everything—`show_axis`
is 24 and 25, the major-gridline stroke 16 and 17, the
minor-gridline opacity 18 and 19—and an archive populates **only its own
family**. A real category axis fills 1, 3, 5, 12, 14, 16, 18, 20, 22, 24…;
its value counterpart fills 2, 4, 13, 15, 17, 19, 21, 23, 25…, sharing only
the label-style field 7. Reading one through the other's numbers returns
`undefined` for every property, which looks like an inherited archive
rather than a mistake. Nothing needs to be inferred, though: `ChartArchive`
keeps `value_axis_styles` (13) and `category_axis_styles` (15) in separate
repeated fields, so the chart says which is which.

The values read back coherently, which is the check that matters. A default
column chart reports its category axis line on with no vertical gridlines,
and its value axis line off with horizontal gridlines on—which is exactly
how such a chart is drawn.

#### A Numbers chart follows a table

In Numbers the grid is a cache. `ChartArchive.mediator` (8) references a
`TN.ChartMediatorArchive` (12006) holding one `TSCE.FormulaArchive` per
series and per label, each a reference into a table wrapped in function
175, which the registry does not name; Numbers recomputes the grid from
them on open. Pages and Keynote charts have no mediator and the grid is
the data. The library reads the binding (`isBound`, `mediator()`) and
refuses grid edits on a bound chart; it does not author one.

### 14.11 Calc-engine formula owners: naming a cross-table reference

The calc engine does not address tables by object id. Every table gets an
**owner UUID**, and every structure that owns formulas on it—merges,
conditional styles, hidden states, categories—gets a *derived* owner UUID.
A cross-table formula reference stores one of these, which is why the target
looks unnameable until the map is built.

```proto
message TSCE.FormulaOwnerDependenciesArchive {   // type 4008
  required TSP.UUID formula_owner_uid = 1;
  required uint32 internal_formula_owner_id = 2;
  optional uint32 owner_kind = 3;
  optional TSP.Reference formula_owner = 11;     // the object, when it has one
  optional TSP.UUID base_owner_uid = 12;         // the table this derives from
}
```

**Resolution is two hops.** An entry carrying `formula_owner` names its
object; a derived entry follows `base_owner_uid` to the entry that does.
Across the corpus that resolves 472 of 564 owners, and every resolution
lands on a `TST.TableInfoArchive`—nothing else. A table also states its own
owner through `TableModelArchive.haunted_owner` (field 84), which agrees in
all 34 cases where both exist.

`TSP.CFUUIDArchive` and `TSP.UUID` are **the same 128 bits in different
clothes**: the AST writes four `uint32` words, the calc engine two
`uint64`s, packed `lo = w0 | w1<<32`, `hi = w2 | w3<<32`. That equivalence
is what lets an AST's `table_id` be looked up in the owner map at all.

Derived UUIDs are additionally *computable* in current files—`formula_owner_uid
== base_owner_uid + owner_kind` in the low 64 bits, true
for 339 of the 409 entries carrying a base—but older files use unrelated
random UUIDs, so a reader must follow the stored base rather than the
arithmetic.

**`owner_kind` is nameable from files alone.** Apple publishes no enum, but
every derived owner is *used* by a field somewhere, and matching each
field's UUID back to its owner entry names the kind. Nine of the thirteen
values in the corpus were established that way, each unanimous:

| kind | meaning | evidence |
|---|---|---|
| 1 | the table itself | the only entries carrying `formula_owner`; every other kind's base |
| 3 | conditional-style formulas | `TableModelArchive.conditional_style_formula_owner_id` ×44 |
| 4 | hidden-state formulas, **rows** | `hidden_state_formula_owner_for_rows` ×44 |
| 5 | merge formulas | the inline `merge_owner`'s id ×18—and it names the table it sits on |
| 8 | categories (group-by) | `GroupByArchive.group_by_uid` ×32 |
| 9 | summary aggregates | `SummaryModelArchive.aggregate_formula_owner_uuid` ×44 |
| 11 | hidden-state formulas, **columns** | `hidden_state_formula_owner_for_columns` ×39 |
| 35 | the "haunted" owner | `TableModelArchive.haunted_owner` ×34 |
| 200 | the document | fixed sentinel `uid = 666` from `base = 466`, in all 23 files that have one |

Kinds 6, 7, 10 and 12 occur without any field in the available protos
pointing at them, and are left unnamed. Naming one means finding the field
that uses it—the method above, not a guess.

## 15. Known gaps / roadmap

This list is kept honest by deletion: an entry leaves it when the thing
ships, not when it looks close. Pre-BNC storage, formula authoring, merge
writing and chart appearance all used to be here.

- **Keynote actions and build order.** The model reads whole—effect,
  timing, delivery, and chunks, pinned against the three app-authored
  builds in `olekristensen-v26.3-mac-builds-effects.key`—and
  all-at-once and by-paragraph builds are written from nothing
  (`addBuild`), Keynote plays one on a current deck and on a converted
  14.x deck, and `setBuildOrder` writes the order the Build Order drag
  writes (the slide's build list and chunk list, and the archives' place
  in the slide's component: right after the slide, builds then chunks,
  as every app-written deck keeps them); a Move action is authored and
  Keynote plays it, and the other actions are read and not authored. The
  app writes a text placeholder's dissolve as `apple:dissolve character`.
- **Binding a chart to a table.** A Numbers chart's mediator is read and
  its grid protected (§14.10); writing one needs the calc-engine owner and
  tracker registrations, and a recalculation in Numbers to prove it.
- **Transition parameters.** Effects and directions are written; the
  `custom_*` parameters each effect carries are read and not yet written.
- Creating documents **from nothing at all**. `blank()` instantiates an
  embedded, Apple-authored donor and `blankFrom()` empties any document
  you have—both the practical route the apps themselves take.
  Synthesising a package with no donor whatsoever is not attempted.
- **Floating media placement and media swap.** Inline image insertion is
  shipped (`PagesDocument.insertInlineImage`, app-confirmed); what remains
  is placing new floating media beyond copying an existing drawable, and
  swapping the media a placed image or movie points at.
- **Change-tracking editing.** Its tables are preserved and shifted
  correctly, but there is no semantic API. Comments and footnotes *can* be
  created (`buildComment`, the footnote helpers); change tracking cannot.
- Password-protected files (`.iwph` + encrypted payload).
- `TSP.FieldInfo` entries are preserved byte-for-byte and never recomputed.
  This is deliberate, not pending—see §5.2.1 for the measurement behind it.
- Live iCloud collaboration (§13.2) and editing documents open in an app
  (§13.1) are out of scope by construction, not by omission.

## 16. Prior art & provenance

- `obriensp/iWorkFileFormat` (2013)—first public IWA analysis + Pages '13
  proto dump (MIT).
- `psobot/keynote-parser` (MIT)—Python read/write for Keynote; source of
  several write-path invariants.
- `masaccio/numbers-parser` (MIT)—the most complete third-party writer;
  source of ID-allocation, component, and external-reference behaviour;
  current shared proto dumps.
- `6over3/WorkKit` (2026)—live `TSPRegistry` dump confirming the current
  type tables, including Pages.
- `zebra-pig/iwork-rs` (2026, MIT)—Rust reader and writer for all three
  apps; source of the transition effect table and direction codes, the
  Save As identity measurement, and the chart mediator's shape.
- Schema files under `proto/`, extraction notes and line-cited invariants
  under `research/`, real-world fixtures with licence attribution under
  `fixtures/`.

All proto definitions originate from Apple's applications (extracted for
interoperability); the extraction lineage is documented in
`proto/README.md`.
