/**
 * Keynote transition effects: the inspector's name and the wire identifier.
 *
 * GENERATED — do not edit by hand. Regenerate with:
 *   node scripts/harvest-transitions.ts --app /Applications/Keynote.app
 *
 * The rows are the `transition effects` enumeration of Keynote's scripting
 * dictionary, each enumerator's name beside its `cocoa string-value`, in
 * the dictionary's order. The pairing is the app's own and is not
 * derivable from the names.
 *
 * Harvested: by iwork-rs (zebra-pig/iwork-rs, src/keynote.rs) from Keynote 15.3.1; not yet re-read here
 * Coverage:  44 effects
 */
import type { TransitionEffect } from "./transitions.ts";

export const HARVESTED_TRANSITION_EFFECTS: readonly TransitionEffect[] = [
  { name: "no transition effect", identifier: "none" },
  { name: "magic move", identifier: "apple:magic-move-implied-motion-path" },
  { name: "shimmer", identifier: "apple:ca-text-shimmer" },
  { name: "sparkle", identifier: "apple:ca-text-sparkle" },
  { name: "swing", identifier: "apple:ca-swing" },
  { name: "object cube", identifier: "apple:ca-cube" },
  { name: "object flip", identifier: "apple:ca-dissolve-and-flip" },
  { name: "object pop", identifier: "apple:ca-pop" },
  { name: "object push", identifier: "apple:ca-push" },
  { name: "object revolve", identifier: "apple:ca-revolve" },
  { name: "object zoom", identifier: "apple:ca-zoom" },
  { name: "perspective", identifier: "apple:ca-isometric" },
  { name: "clothesline", identifier: "apple:ClotheslinePush" },
  { name: "confetti", identifier: "com.apple.iWork.Keynote.KLNConfetti" },
  { name: "dissolve", identifier: "apple:dissolve" },
  { name: "drop", identifier: "apple:bounce" },
  { name: "droplet", identifier: "apple:droplet" },
  { name: "fade through color", identifier: "com.apple.iWork.Keynote.BLTFadeThruColor" },
  { name: "grid", identifier: "apple:apple-grid" },
  { name: "iris", identifier: "apple:wipe-iris" },
  { name: "move in", identifier: "apple:slide" },
  { name: "push", identifier: "apple:push" },
  { name: "reveal", identifier: "apple:reveal" },
  { name: "switch", identifier: "apple:FlipThrough" },
  { name: "wipe", identifier: "apple:wipe" },
  { name: "blinds", identifier: "com.apple.iWork.Keynote.BLTBlinds" },
  { name: "color planes", identifier: "com.apple.iWork.Keynote.KLNColorPlanes" },
  { name: "cube", identifier: "apple:3D-cube" },
  { name: "doorway", identifier: "apple:doorway" },
  { name: "fall", identifier: "apple:fall" },
  { name: "flip", identifier: "apple:revolve" },
  { name: "flop", identifier: "com.apple.iWork.Keynote.BUKFlop" },
  { name: "mosaic", identifier: "com.apple.iWork.Keynote.BLTMosaicFlip" },
  { name: "page flip", identifier: "apple:pageflip" },
  { name: "pivot", identifier: "apple:pivot" },
  { name: "reflection", identifier: "com.apple.iWork.Keynote.BLTReflection" },
  { name: "revolving door", identifier: "com.apple.iWork.Keynote.BLTRevolvingDoor" },
  { name: "scale", identifier: "apple:scale" },
  { name: "swap", identifier: "com.apple.iWork.Keynote.KLNSwap" },
  { name: "swoosh", identifier: "com.apple.iWork.Keynote.BLTSwoosh" },
  { name: "twirl", identifier: "apple:twirl" },
  { name: "twist", identifier: "com.apple.iWork.Keynote.BUKTwist" },
  { name: "fade and move", identifier: "apple:fade-and-move" },
  { name: "radial wipe", identifier: "apple:radial wipe" },
];
