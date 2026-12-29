/**
 * A ladder of Keynote presentations, one feature per file.
 *
 * **No document this library authored has ever been opened in Keynote.**
 * The Pages ladder closed that gap for Pages and found twelve
 * well-formed-but-wrong defects on the way; this is the same instrument
 * pointed at the third app. Every rung changes exactly one thing more than
 * the rung below, so whatever breaks names itself.
 *
 * Each slide carries its own pass criterion in its visible text — a
 * checker reads the slide and compares it with what they see, without
 * needing this script, the original deck, or the conversation that asked.
 *
 * ## Transitions
 *
 * The corpus is unanimous that "no transition" is the explicit string
 * "none" and carries no other value, so the effect vocabulary comes from
 * Keynote's own scripting dictionary (`src/keynote/transitions.ts`), where
 * each effect name sits beside the string the file carries. K18 writes
 * all 44 on 44 slides and K19 the measured direction codes; each slide's
 * title says what the Animate inspector should show, so a slide that
 * says one thing while the inspector says another, or "None", is the
 * finding, and so is a parameter the inspector offers that the saved file
 * then carries (the e2e suite reads those back).
 *
 * Usage: `npm run keynote:docs -- ~/Desktop/keynote-rungs`
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { KeynoteDocument, TRANSITION_EFFECTS, TransitionDirection } from "../src/index.ts";
import { Slide } from "../src/keynote/schema.ts";
import { refId } from "../src/tsp/schema.ts";

/**
 * Two bases, same reasoning as the Pages ladder: a rung proves something
 * about the era of the deck it was built on. Keynote upgrades an old
 * document on open, which is a different code path from loading a native
 * current one, so every rung is emitted against both.
 */
export const BASES: { tag: string; url: URL; note: string }[] = [
  {
    tag: "v26",
    url: new URL("../fixtures/zenodo-v26.1-hyperlinks-masks.key", import.meta.url),
    note: "file format 26.1.0, 4 slides — written by a current Keynote",
  },
  {
    tag: "v14",
    url: new URL("../fixtures/iwork-mcp-v14.5-sample.key", import.meta.url),
    note: "file format 14.4.1, 3 slides — an older deck Keynote upgrades on open",
  },
];

/**
 * Refuse a base a rung's change would be lost in. A document that reads as
 * empty to the obvious metrics can still draw as a full-page diagram, so
 * the caps here are deliberately tight. For a deck, legibility is a small
 * slide count and slides that are not crowded.
 */
function assertLegibleBase(bytes: Uint8Array): KeynoteDocument {
  const doc = KeynoteDocument.load(bytes);
  const slides = doc.slides();
  if (slides.length > 6) {
    throw new Error(`base has ${slides.length} slides; a change should be findable at a glance`);
  }
  for (const [i, slide] of slides.entries()) {
    const drawables = slide.drawables().length;
    if (drawables > 8) {
      throw new Error(`base slide ${i + 1} carries ${drawables} drawables; too busy to read against`);
    }
    if (slide.placeholder("title") === undefined) {
      throw new Error(`base slide ${i + 1} has no title placeholder; rungs write their answers there`);
    }
  }
  return doc;
}

export const RUNGS: {
  name: string;
  note: string;
  build: (doc: KeynoteDocument) => void;
}[] = [
  {
    name: "K00-untouched",
    note: "loaded and saved with no edit at all — isolates the container layer",
    build: () => {},
  },
  {
    name: "K01-title",
    note: "one slide title rewritten through the title placeholder",
    build: (doc) => {
      doc.slides()[0]!.title = "K01: this title was written by cupertino-files.";
    },
  },
  {
    name: "K02-body",
    note: "one slide body rewritten through the body placeholder",
    build: (doc) => {
      const slide = doc.slides()[0]!;
      slide.title = "K02: the body below was written by cupertino-files.";
      slide.body =
        "This body text replaced the slide's original content.\n" +
        "It should read as normal body text on the slide's layout.";
    },
  },
  {
    name: "K03-presenter-notes",
    note: "presenter notes rewritten (View ▸ Show Presenter Notes)",
    build: (doc) => {
      const slide = doc.slides()[0]!;
      slide.title = "K03: presenter notes for THIS slide should read: “KEYNOTE LADDER NOTE.”";
      slide.notes = "KEYNOTE LADDER NOTE.";
    },
  },
  {
    name: "K04-add-slide",
    note: "a new slide appended (fresh placeholders on the same layout)",
    build: (doc) => {
      const added = doc.addSlide({ copyOf: 0, after: doc.slideCount() - 1 });
      added.title = `K04: this LAST slide was added by cupertino-files — the deck should have ${doc.slideCount()} slides.`;
    },
  },
  {
    name: "K05-duplicate-slide",
    note: "slide 1 duplicated, content and all",
    build: (doc) => {
      doc.slides()[0]!.title = "K05: this slide should appear TWICE in a row, identical.";
      doc.duplicateSlide(0);
    },
  },
  {
    name: "K06-remove-slide",
    note: "the last slide removed",
    build: (doc) => {
      doc.removeSlide(doc.slideCount() - 1);
      doc.slides()[0]!.title = `K06: the last slide was removed — the deck should have exactly ${doc.slideCount()} slides.`;
    },
  },
  {
    name: "K07-reorder",
    note: "the first slide moved to the end",
    build: (doc) => {
      doc.slides()[0]!.title = "K07: this slide should be LAST in the deck.";
      doc.moveSlide(0, doc.slideCount() - 1);
    },
  },
  {
    name: "K08-auto-advance",
    note: "slide 1 advances by itself after ~2 seconds when playing",
    build: (doc) => {
      const slide = doc.slides()[0]!;
      slide.title = "K08: when PLAYING, this slide should advance BY ITSELF after about 2 seconds.";
      slide.setTransition({ automatic: true, delay: 2 });
    },
  },
  {
    name: "K09-skip-slide",
    note: "slide 2 marked skipped — kept in the navigator, not presented",
    build: (doc) => {
      doc.slides()[0]!.title =
        "K09: the NEXT slide is marked skipped — it stays in the slide navigator (collapsed) and is NOT shown when playing.";
      doc.slides()[1]!.isSkipped = true;
    },
  },
  {
    name: "K10-slide-size",
    note: "deck resized from 16:9 to 4:3 (1024×768)",
    build: (doc) => {
      doc.slides()[0]!.title = "K10: this deck should be 4:3 (1024×768) — squarer than widescreen.";
      doc.setSlideSize(1024, 768);
    },
  },
  {
    name: "K11-build",
    note: "the title placeholder animated in with a dissolve build written from nothing — the corpus's builds animate placeholders",
    build: (doc) => {
      const slide = doc.slides()[0]!;
      slide.title =
        "K11: this title should dissolve in on the first click. Already there with no animation is the finding.";
      // The build targets the placeholder drawable, which the slide lists as
      // its title placeholder; the placeholder wrapper's object is its storage.
      const title = refId(slide.object.message, Slide.TITLE_PLACEHOLDER);
      if (title === undefined) throw new Error("K11: base slide has no title placeholder");
      slide.addBuild({ drawableId: title, effect: "apple:dissolve", duration: 1 });
    },
  },
  {
    name: "K17-action",
    note: "the title moved 200 points to the right by a Move action written from nothing, in the shape of the app's own",
    build: (doc) => {
      const slide = doc.slides()[0]!;
      slide.title =
        "K17: this title should slide 200 points to the right on the first click. Standing still is the finding.";
      const title = refId(slide.object.message, Slide.TITLE_PLACEHOLDER);
      if (title === undefined) throw new Error("K17: base slide has no title placeholder");
      slide.addBuild({ drawableId: title, effect: "apple:action-motion-path", move: { dx: 200, dy: 0 } });
    },
  },
  {
    name: "K13-slide-from-layout",
    note: "a slide instantiated from a named layout, appended last",
    build: (doc) => {
      const layout = doc.masterSlides().find((m) => m.name !== undefined && /bullet|punkt/i.test(m.name)) ?? doc.masterSlides()[1];
      if (!layout) throw new Error("deck has no layouts");
      const added = doc.addSlide({ master: layout.id, after: doc.slideCount() - 1 });
      added.title = `K13: this LAST slide was made from the layout '${layout.name}' — it should look like that layout, with this title and a body saying so.`;
      if (added.placeholders().some((p) => p.role === "body")) added.body = "This body sits where the layout puts it.";
    },
  },
  {
    name: "K14-slide-background",
    note: "the first slide's background set to a dark green, as a style of its own",
    build: (doc) => {
      const slide = doc.slides()[0]!;
      slide.title = "K14: this slide's background should be dark green (not the theme's). White means the style was ignored.";
      slide.setBackground({ kind: "color", color: { r: 0.1, g: 0.23, b: 0.16, space: "srgb" } });
    },
  },
  {
    name: "K16-set-layout",
    note: "the first slide moved onto the Title & Bullets layout, its title kept",
    build: (doc) => {
      const slide = doc.slides()[0]!;
      slide.title = "K16: this slide was moved to the Title & Bullets layout — a bullet body box should sit below this title, and this title should read as the layout's title.";
      slide.setLayout("Title & Bullets");
      slide.body = "A body line, in the layout's bullet style.";
    },
  },
  {
    name: "K15-table",
    note: "a table placed on the first slide from the neutral donor, wired to the theme's first preset, filled with three rows",
    build: (doc) => {
      const slide = doc.slides()[0]!;
      slide.title = "K15: a 3×2 table headed Item / Count (Apples 3, Pears 5) should sit on this slide.";
      slide.addTable({
        rows: [
          ["Item", "Count"],
          ["Apples", "3"],
          ["Pears", "5"],
        ],
        x: 300,
        y: 500,
      });
    },
  },
  {
    name: "K18-transitions",
    note: "one slide per effect in Keynote's dictionary, 44 in all, each titled with the effect name the Animate inspector should show",
    build: (doc) => {
      while (doc.slideCount() < TRANSITION_EFFECTS.length) {
        doc.addSlide({ copyOf: 0, after: doc.slideCount() - 1 });
      }
      TRANSITION_EFFECTS.forEach((effect, i) => {
        const slide = doc.slides()[i]!;
        slide.title = `K18 slide ${i + 1} of ${TRANSITION_EFFECTS.length}: Animate ▸ Transition should say “${effect.name}” (${effect.identifier}). “None” or another name is the finding.`;
        slide.setTransition({ effect: effect.identifier, duration: 1 });
      });
    },
  },
  {
    name: "K19-transition-directions",
    note: "a Push transition on four slides, one per measured direction code; the inspector's direction popup should agree with each title",
    build: (doc) => {
      const directions: [number, string][] = [
        [TransitionDirection.LEFT_TO_RIGHT, "left to right"],
        [TransitionDirection.RIGHT_TO_LEFT, "right to left"],
        [TransitionDirection.TOP_TO_BOTTOM, "top to bottom"],
        [TransitionDirection.BOTTOM_TO_TOP, "bottom to top"],
      ];
      while (doc.slideCount() < directions.length + 1) {
        doc.addSlide({ copyOf: 0, after: doc.slideCount() - 1 });
      }
      directions.forEach(([code, name], i) => {
        const slide = doc.slides()[i]!;
        slide.title = `K19 slide ${i + 1}: Push, direction ${name} (code ${code}). Playing, the NEXT slide should push in ${name}; the inspector's direction popup should say so.`;
        slide.setTransition({ effect: "push", duration: 1, direction: code });
      });
      doc.slides()[directions.length]!.title = "K19: last slide, no transition. If every push ran the same way, the direction codes were ignored: that is the finding.";
    },
  },
  {
    name: "K12-text-box",
    note: "a text box copied from the deck's own and placed on the first slide with new text",
    build: (doc) => {
      const slide = doc.slides()[0]!;
      slide.title = "K12: a text box saying 'Written by cupertino-files' should sit in the lower half.";
      slide.addTextBox("Written by cupertino-files", { x: 300, y: 650, width: 1300, height: 120 });
    },
  },
];

function main(argv: string[]): number {
  const outDir = (argv[0] ?? ".").replace(/\/$/, "");
  mkdirSync(outDir, { recursive: true });

  let failed = 0;
  for (const base of BASES) {
    const bytes = new Uint8Array(readFileSync(base.url));
    assertLegibleBase(bytes);
    console.log(`\n=== ${base.tag}: ${base.note} ===`);
    for (const rung of RUNGS) {
      const path = `${outDir}/${base.tag}-${rung.name}.key`;
      try {
        const doc = KeynoteDocument.load(bytes);
        rung.build(doc);
        writeFileSync(path, doc.save());
        console.log(`${(base.tag + "-" + rung.name).padEnd(28)} ${rung.note}`);
      } catch (error) {
        failed++;
        console.log(
          `${(base.tag + "-" + rung.name).padEnd(28)} COULD NOT BUILD: ${(error as Error).message}`,
        );
      }
    }
  }

  console.log("");
  console.log("Open these in order and stop at the first one Keynote refuses.");
  console.log("K00-untouched failing means the container layer, not any feature.");
  console.log("Everything from K01 up changes exactly one thing more than the rung below.");
  console.log("Check the v26 set first: it is the current format, v14 is the upgrade path.");
  if (failed) console.log(`\n${failed} rung(s) could not be built — see above.`);
  return 0;
}

// Importable: the shape audit runs these same rungs and inspects what each
// one wrote, so a rung added here is audited without being listed twice.
if (import.meta.filename === process.argv[1]) process.exit(main(process.argv.slice(2)));
