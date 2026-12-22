// Bundles Inter rather than fetching it.
//
// The font has to satisfy two constraints at once, and most fonts fail one:
//
//   - The browser must actually render it, or `snap` measures a fallback.
//   - Figma's *plugin* context must have it. That context exposes mostly
//     Google Fonts, so a system font a designer sees in the desktop app's
//     picker, such as Arial or Helvetica, is unavailable to the agent doing
//     the push. snap measures such text in the stand-in Figma sets it in
//     (Inter for Arial; see cli/fonts.ts), so it is no longer the font the
//     code asks for.
//
// Installing from npm satisfies both: nothing is fetched at runtime, and Figma
// has Inter with a real Semi Bold.
import "@fontsource/inter/400.css";
import "@fontsource/inter/600.css";
