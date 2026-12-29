/**
 * Does the app repair anything while opening a document this library wrote?
 *
 * The dictionaries answer "what does the app see"; the unified log answers
 * "what did the app mend on the way". A document the app wrote itself
 * opens with no `TSUAssertCat` line. One this library wrote should too,
 * and when it does not, the lines name the class and the invariant, which
 * is the fault's address. Runs on a Mac with the apps; skips elsewhere.
 */
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "../harness.ts";
import { KeynoteDocument, NumbersDocument, PagesDocument } from "../../src/index.ts";
import { assertionsDuring, busySkipReason, E2ESession, withDocument, type IWorkApp } from "./applescript.ts";

const skip: Record<IWorkApp, string | null> = {
  Pages: busySkipReason("Pages"),
  Numbers: busySkipReason("Numbers"),
  Keynote: busySkipReason("Keynote"),
};

const session = skip.Pages && skip.Numbers && skip.Keynote ? undefined : E2ESession.create();
process.on("exit", () => session?.cleanup());

const cases: {
  app: IWorkApp;
  file: string;
  make: () => Uint8Array;
  probe: string;
}[] = [
  {
    app: "Pages",
    file: "blank.pages",
    make: () => {
      const doc = PagesDocument.blank();
      doc.body.setText("Opened clean.");
      return doc.save();
    },
    probe: "body text of theDoc",
  },
  {
    app: "Numbers",
    file: "blank.numbers",
    make: () => {
      const doc = NumbersDocument.blank();
      doc.tables()[0]!.setCell(0, 0, "Opened clean.");
      return doc.save();
    },
    probe: "value of cell 1 of row 1 of table 1 of sheet 1 of theDoc",
  },
  {
    app: "Keynote",
    file: "blank.key",
    make: () => {
      const doc = KeynoteDocument.blank();
      doc.slides()[0]!.title = "Opened clean.";
      return doc.save();
    },
    probe: "object text of default title item of slide 1 of theDoc",
  },
];

describe("e2e: the apps open our documents without repairing them", () => {
  for (const { app, file, make, probe } of cases) {
    it(`${app} opens a blank() document with no assertion in its log`, { skip: skip[app] ?? false }, () => {
      session!.remember(app);
      const path = session!.path(file);
      writeFileSync(path, make());
      const { result, assertions } = assertionsDuring(app, () => withDocument(app, path, probe));
      expect(result.includes("Opened clean.")).toBe(true);
      if (assertions.length > 0) {
        console.log(`${app} repaired ${file}:`);
        for (const a of assertions) console.log(`  ${a.count} × ${a.message}`);
      }
      expect(assertions).toEqual([]);
    });
  }
});
