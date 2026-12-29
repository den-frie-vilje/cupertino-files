import { readFileSync } from "node:fs";
import { describe, expect, it } from "./harness.ts";
import {
  KeynoteDocument,
  TRANSITION_EFFECTS,
  TransitionDirection,
  transitionDirectionName,
  transitionEffectIdentifier,
  transitionEffectName,
} from "../src/index.ts";
import { Slide, Transition, TransitionAttributes } from "../src/keynote/schema.ts";

const FIXTURES = new URL("../fixtures/", import.meta.url);
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(name, FIXTURES)));
const DECK = "zenodo-v26.1-hyperlinks-masks.key";

describe("transition vocabulary", () => {
  it("is the dictionary's 44 effects, each name and identifier unique", () => {
    expect(TRANSITION_EFFECTS.length).toBe(44);
    expect(new Set(TRANSITION_EFFECTS.map((e) => e.name)).size).toBe(44);
    expect(new Set(TRANSITION_EFFECTS.map((e) => e.identifier)).size).toBe(44);
    // The first row is the explicit "none" the corpus is unanimous about.
    expect(TRANSITION_EFFECTS[0]).toEqual({ name: "no transition effect", identifier: "none" });
    // Three identifiers are the app's own, not a transformation of the name.
    expect(transitionEffectName("apple:revolve")).toBe("flip");
    expect(transitionEffectName("apple:ca-revolve")).toBe("object revolve");
    expect(transitionEffectName("apple:bounce")).toBe("drop");
  });

  it("resolves a name or an identifier to the identifier, and nothing else", () => {
    expect(transitionEffectIdentifier("dissolve")).toBe("apple:dissolve");
    expect(transitionEffectIdentifier("Fade Through Color")).toBe("com.apple.iWork.Keynote.BLTFadeThruColor");
    expect(transitionEffectIdentifier("apple:ca-push")).toBe("apple:ca-push");
    expect(transitionEffectIdentifier("apple:transition/dissolve")).toBe(undefined);
    expect(transitionEffectIdentifier("")).toBe(undefined);
    for (const { name, identifier } of TRANSITION_EFFECTS) {
      expect(transitionEffectIdentifier(name)).toBe(identifier);
      expect(transitionEffectName(identifier)).toBe(name);
    }
  });

  it("names the measured direction codes and renders the rest as numbers", () => {
    expect(transitionDirectionName(undefined)).toBe("the effect's default");
    expect(transitionDirectionName(TransitionDirection.DEFAULT)).toBe("the effect's default");
    expect(transitionDirectionName(TransitionDirection.BOTTOM_TO_TOP)).toBe("bottom to top");
    expect(transitionDirectionName(TransitionDirection.TOP_RIGHT_TO_BOTTOM_LEFT)).toBe("top right to bottom left");
    expect(transitionDirectionName(7)).toBe("direction 7");
  });
});

describe("slide transitions", () => {
  it("reads every corpus slide as the explicit none, with no parameters", () => {
    const doc = KeynoteDocument.load(fixture(DECK));
    for (const slide of doc.slides()) {
      const t = slide.transition()!;
      expect(t.effect).toBe("none");
      expect(t.enabled).toBe(false);
      expect(t.effectName).toBe("no transition effect");
      expect(t.directionName).toBe("the effect's default");
      expect(Object.keys(t.parameters)).toEqual([]);
    }
  });

  it("writes the identifier for a name, keeps an identifier, and refuses a stranger", () => {
    const doc = KeynoteDocument.load(fixture(DECK));
    const slide = doc.slides()[0]!;
    slide.setTransition({ effect: "Dissolve", duration: 1.5 });
    expect(slide.transition()!.effect).toBe("apple:dissolve");
    expect(slide.transition()!.effectName).toBe("dissolve");
    expect(slide.transition()!.enabled).toBe(true);

    slide.setTransition({ effect: "apple:push", direction: TransitionDirection.LEFT_TO_RIGHT });
    const t = slide.transition()!;
    expect(t.effect).toBe("apple:push");
    expect(t.direction).toBe(11);
    expect(t.directionName).toBe("left to right");

    expect(() => { slide.setTransition({ effect: "apple:transition/dissolve" }); }).toThrow(/unknown transition effect/);
    // A refused effect leaves the slide as it was.
    expect(slide.transition()!.effect).toBe("apple:push");

    const reloaded = KeynoteDocument.load(doc.save()).slides()[0]!.transition()!;
    expect(reloaded.effect).toBe("apple:push");
    expect(reloaded.direction).toBe(11);
    expect(reloaded.duration).toBeCloseTo(1.5);
  });

  it("reports the custom parameter block field by field when a file carries one", () => {
    // No corpus deck carries a custom block; write one in the schema's
    // shape to pin the reader until a Keynote-authored deck does.
    const doc = KeynoteDocument.load(fixture(DECK));
    const slide = doc.slides()[1]!;
    slide.setTransition({ effect: "radial wipe" });
    const attributes = slide.object.message.getMessage(Slide.TRANSITION)!.getMessage(Transition.ATTRIBUTES)!;
    attributes.setFloat(TransitionAttributes.CUSTOM_ANGLE, 90);
    attributes.setFloat(TransitionAttributes.CUSTOM_BLUR_AMOUNT, 0.5);
    attributes.setBool(TransitionAttributes.CUSTOM_BOUNCE, false);
    slide.object.message.markDirty();
    const t = KeynoteDocument.load(doc.save()).slides()[1]!.transition()!;
    expect(t.parameters.angle).toBeCloseTo(90);
    expect(t.parameters.blurAmount).toBeCloseTo(0.5);
    expect(t.parameters.bounce).toBe(false);
    expect(t.parameters.twist).toBe(undefined);
  });
});
