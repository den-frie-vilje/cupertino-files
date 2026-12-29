#!/usr/bin/env node
/**
 * Read Keynote's transition vocabulary from Keynote itself.
 *
 *   node scripts/harvest-transitions.ts --app /Applications/Keynote.app   # macOS: runs sdef
 *   node scripts/harvest-transitions.ts --sdef Keynote.sdef               # anywhere, from a saved dictionary
 *   node scripts/harvest-transitions.ts --check [--app …|--sdef …]        # compare, write nothing
 *
 * ## Why this exists
 *
 * `KN.AnimationAttributesArchive.effect` is a string Keynote plays by
 * name, and the names appear in no schema. A guessed string loads and
 * plays as nothing. The one place Apple publishes the pairing between the
 * name the inspector shows and the string the file carries is the app's
 * scripting dictionary: the `transition effects` enumeration lists every
 * effect, and each enumerator carries the wire string as its
 * `cocoa string-value`. `sdef` prints that dictionary as XML.
 *
 * The output is `src/keynote/transition-effects.generated.ts`, in the
 * dictionary's order. A new Keynote release means a new run; `--check`
 * is the staleness gate and exits 1 when the app and the table disagree.
 *
 * Save a dictionary for later with `sdef /Applications/Keynote.app > Keynote.sdef`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { HARVESTED_TRANSITION_EFFECTS } from "../src/keynote/transition-effects.generated.ts";

const OUT = new URL("../src/keynote/transition-effects.generated.ts", import.meta.url);

interface Row {
  name: string;
  identifier: string;
}

/** The `transition effects` enumeration of an sdef, in document order. */
export function transitionEffectsFromSdef(xml: string): Row[] {
  const enumeration = /<enumeration\b[^>]*\bname="transition effects"[^>]*>([\s\S]*?)<\/enumeration>/.exec(xml);
  if (!enumeration) throw new Error("the dictionary has no `transition effects` enumeration");
  const rows: Row[] = [];
  const enumerator = /<enumerator\b([^>]*?)(?:\/>|>([\s\S]*?)<\/enumerator>)/g;
  for (const match of enumeration[1]!.matchAll(enumerator)) {
    const attributes = match[1] ?? "";
    const body = match[2] ?? "";
    const name = /\bname="([^"]*)"/.exec(attributes)?.[1];
    const identifier = /<cocoa\b[^>]*\bstring-value="([^"]*)"/.exec(body)?.[1];
    if (name === undefined) continue;
    if (identifier === undefined) {
      throw new Error(`enumerator ${JSON.stringify(name)} carries no cocoa string-value`);
    }
    rows.push({ name: decodeEntities(name), identifier: decodeEntities(identifier) });
  }
  if (rows.length === 0) throw new Error("the enumeration lists no enumerators");
  return rows;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function appVersion(app: string): string {
  try {
    const plist = execFileSync("defaults", ["read", `${app}/Contents/Info`, "CFBundleShortVersionString"], {
      encoding: "utf8",
    }).trim();
    const build = execFileSync("defaults", ["read", `${app}/Contents/Info`, "CFBundleVersion"], {
      encoding: "utf8",
    }).trim();
    return `${plist} (${build})`;
  } catch {
    return "unknown version";
  }
}

function render(rows: Row[], source: string): string {
  const lines = rows.map((r) => `  { name: ${JSON.stringify(r.name)}, identifier: ${JSON.stringify(r.identifier)} },`);
  return `/**
 * Keynote transition effects: the inspector's name and the wire identifier.
 *
 * GENERATED — do not edit by hand. Regenerate with:
 *   node scripts/harvest-transitions.ts --app /Applications/Keynote.app
 *
 * The rows are the \`transition effects\` enumeration of Keynote's scripting
 * dictionary, each enumerator's name beside its \`cocoa string-value\`, in
 * the dictionary's order. The pairing is the app's own and is not
 * derivable from the names.
 *
 * Harvested: ${source}
 * Coverage:  ${rows.length} effects
 */
import type { TransitionEffect } from "./transitions.ts";

export const HARVESTED_TRANSITION_EFFECTS: readonly TransitionEffect[] = [
${lines.join("\n")}
];
`;
}

function diff(current: readonly Row[], fresh: Row[]): string[] {
  const out: string[] = [];
  const byName = new Map(current.map((r) => [r.name, r.identifier]));
  for (const r of fresh) {
    const have = byName.get(r.name);
    if (have === undefined) out.push(`new: ${r.name} = ${r.identifier}`);
    else if (have !== r.identifier) out.push(`changed: ${r.name} was ${have}, now ${r.identifier}`);
    byName.delete(r.name);
  }
  for (const [name, identifier] of byName) out.push(`gone: ${name} = ${identifier}`);
  if (out.length === 0 && current.map((r) => r.name).join("|") !== fresh.map((r) => r.name).join("|")) {
    out.push("order differs");
  }
  return out;
}

function main(argv: string[]): number {
  const check = argv.includes("--check");
  const appIndex = argv.indexOf("--app");
  const sdefIndex = argv.indexOf("--sdef");
  let xml: string;
  let source: string;
  if (sdefIndex >= 0) {
    const path = argv[sdefIndex + 1];
    if (!path) throw new Error("--sdef needs a path");
    xml = readFileSync(path, "utf8");
    source = `${new Date().toISOString().slice(0, 10)} from ${path}`;
  } else {
    const app = appIndex >= 0 ? argv[appIndex + 1] : "/Applications/Keynote.app";
    if (!app) throw new Error("--app needs a path");
    xml = execFileSync("sdef", [app], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    source = `${new Date().toISOString().slice(0, 10)} from Keynote ${appVersion(app)} scripting dictionary`;
  }
  const rows = transitionEffectsFromSdef(xml);
  const changes = diff(HARVESTED_TRANSITION_EFFECTS, rows);
  if (check) {
    if (changes.length === 0) {
      console.log(`transition effects: ${rows.length} rows, table is current`);
      return 0;
    }
    console.log("transition effects: the table differs from the dictionary");
    for (const c of changes) console.log(`  ${c}`);
    return 1;
  }
  writeFileSync(OUT, render(rows, source));
  console.log(`wrote ${rows.length} effects to ${OUT.pathname}`);
  for (const c of changes) console.log(`  ${c}`);
  return 0;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()!)) {
  process.exit(main(process.argv.slice(2)));
}
