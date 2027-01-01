<img src="assets/logo.png" alt="Storysync logo" width="88" height="88">

# Storysync

[![CI](https://github.com/brendanciccone/storysync/actions/workflows/ci.yml/badge.svg)](https://github.com/brendanciccone/storysync/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/storysync)](https://www.npmjs.com/package/storysync)

Sync your design system from code to Figma, then check that the two still match.

![Illustration: Claude Code runs /storysync-push, which pushes the Button component from Storybook to Figma as a set of 12 variants, then checks that everything matches](assets/screenshot.webp)

**Works with Claude Code, Cursor and Codex.** Have ChatGPT? Use Codex, OpenAI's coding agent: [install it and sign in with your ChatGPT account](https://github.com/openai/codex). An ordinary ChatGPT chat won't work, because it can't run commands on your computer.

Storysync reads your design tokens (colors, spacing, type) from a Tailwind config, CSS custom properties or theme files, and your components from Storybook. Your AI app then creates matching variables and component sets in Figma. Styling is measured in a real browser, not guessed, and Storysync never changes your components' code.

**Why does it need an AI app?** Only apps [Figma supports](https://help.figma.com/hc/en-us/articles/32132100833559-Guide-to-the-Figma-MCP-server) can write to a Figma file this way. So the work is split: Storysync measures your components and writes the instructions for Figma, and your AI app sends them. The app reaches Storybook and Figma over MCP, a standard way to connect AI apps to other programs. Storysync itself needs no API key and never calls an AI model.

This page covers the common path. The [reference](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md) has every command and flag, how each step works, and [troubleshooting](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#troubleshooting).

## Requirements

**To measure components:**

- Storybook 10.1 or later with a Vite-based framework: `@storybook/react-vite`, `@storybook/nextjs-vite` or `@storybook/sveltekit`.
- Its dev server running (`storybook dev`), not a static build.
- Node.js 22 or later, and a Chromium-based browser such as Chrome.

**To write to Figma:** Claude Code, Cursor or Codex, and a Full seat on a paid Figma plan. A Dev seat can write [only to files in your drafts](https://help.figma.com/hc/en-us/articles/39252411778583-Figma-MCP-server-FAQs). Figma also [limits calls](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/) by plan and seat.

**To read tokens only:** Node.js 22 or later. `storysync tokens` reads local files, so it needs no Storybook and no sign-in.

## Install

```bash
npm install -g storysync                # or: pnpm add -g storysync

cd your-project
npx storysync init                      # adds @storybook/addon-mcp to Storybook, if needed
npx storysync setup --client claude     # or: --client cursor, --client codex
```

`setup` writes the skill file (the instructions your AI app follows), plus slash commands for Claude Code. It then prints the connection steps below.

In Claude Code you can install the same skill and commands as a [plugin](https://github.com/brendanciccone/storysync/tree/main/plugin) instead, for every project at once. Skip `setup` and install the npm package, which the plugin runs but doesn't include:

```bash
npm install -g storysync@latest
```

Then run this in Claude Code:

```
/plugin install storysync --marketplace brendanciccone/storysync
```

The plugin's commands are `/storysync:storysync-push` and `/storysync:storysync-diff`.

No Storybook of your own? Try the [example project](https://github.com/brendanciccone/storysync/tree/main/examples/storybook-vite). It has one component that measures cleanly and one that is broken on purpose, so you can see the warning.

## Connect your AI app

Your app needs two MCP servers: Storybook's, which runs with your Storybook, and Figma's.

### Claude Code

```bash
claude mcp add --transport http storybook http://localhost:6006/mcp
claude plugin install figma@claude-plugins-official
```

Then start Claude Code, type `/mcp`, pick Figma and sign in.

### Cursor

Add Storybook to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "storybook": { "url": "http://localhost:6006/mcp" }
  }
}
```

In Agent chat, type `/add-plugin figma` and sign in to Figma. During a push, approve the commands Cursor asks to run outside its sandbox. See [Cursor details](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#cursor-details).

### Codex

```bash
codex mcp add storybook --url http://localhost:6006/mcp
codex mcp add figma --url https://mcp.figma.com/mcp      # signs you in to Figma
```

See [Codex details](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#codex-details) for its sandbox and timeouts.

## Push

A push copies your tokens and components into a Figma file. Start Storybook, then ask your AI app:

- **Claude Code:** `/storysync-push <figma-file-key>`, or `/storysync:storysync-push <figma-file-key>` with the plugin
- **Cursor or Codex:** "Push my Storybook to Figma (file key `<key>`)"

The file key is the part of a Figma URL between `/design/` and the next `/`. Your AI app then works through these steps, and [asks you](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#what-the-agent-asks-you) when a choice is yours:

1. **Tokens.** It creates or updates Figma variables from your tokens. A dark theme becomes a Dark mode.
2. **Pick.** With more than about 20 components, it asks which to push.
3. **Measure.** `storysync snap` renders every variant in a browser and records what was drawn. This can take minutes.
4. **Estimate.** `storysync figma code` writes the Figma calls and estimates their cost in AI tokens. Your AI app waits for your go-ahead.
5. **Build.** It sends each call to Figma unchanged. You get a page per Storybook category and a component set per component. Colors and corner radii that match a token use its variable, and frames use auto layout wherever that gives the browser's result.
6. **Check.** It reads the result back from Figma, and `storysync verify` scores that against the measurements.

**What a push changes in your file.** If your file already has a variable or component set with the same name, where the push would put one, the push updates it, even if you made it by hand. Styling you changed in Figma goes back to what the code says. Instances stay linked, and layers you added to a component Storysync built are kept. Nothing else you made is changed. Still, try your first push on an empty file or a copy.

## Check the result

A push ends with a score. This is a clean one for the example project's two components (12 Button variants and one more), shortened:

```text
Fidelity: 100.0% of elements (26 of 26 verified), 100.0% of properties (338/338)
13 verified, 0 drifted, 0 missing from Figma, across 13 variants
```

An element is one layer, such as a button's box or its label. When Figma differs, a line names the variant, the layer, the property and both values:

```text
~ Forms/Button variant=primary, size=sm, disabled=false › #text: color measured #ffffff, Figma #ff00ff (node 1:2)
```

A **coverage** line lists what couldn't be scored. That never counts as a match. The comparison is of numbers, not pictures. See [how verify scores](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#how-verify-scores), and [test the score](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#test-the-score) once on your own file.

To score the last push again, say "Verify the Figma file against the measured styles". If Figma has changed since, ask your AI app to read the file again first. Otherwise it scores what it read last time.

## Find drift

Drift is any difference between your code and Figma. To look for it, run `/storysync-diff <figma-file-key>` in Claude Code (`/storysync:storysync-diff` with the plugin), or say "Diff Figma against code (file key `<key>`)" in Cursor or Codex. It compares token values and each component's variant properties, and changes nothing. To check styling too, such as a recolored label, also ask whether the sets still look like the code. The differences are listed like this:

```text
+ missing from Figma     in code, not in Figma
- missing from code      in Figma, not in code
~ value mismatch         both exist, values differ
```

To check it in CI, commit what a push saves: `.storysync/snaps/` and `.storysync/figma-readback.json`. Then run `npx storysync verify --strict-measured`, which exits 1 when they disagree.

That check compares only those two files; it doesn't open Storybook or Figma. When your code changes, run `npx storysync snap --storybook http://localhost:6006 --variants all` with Storybook running, and commit what it writes. The check then fails until you push to Figma again. The readback holds only the components of the last push, so this works when one push covers everything in the snap.

The [GitHub Action](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#github-action) catches tokens and components that changed in code since the baseline file you last committed.

## What a push costs

Every Figma call passes through your AI app's context, so a push uses a lot of tokens (the kind AI models count, not design tokens). They count toward your AI app's plan or bill. Plan on roughly 100k per component, plus about 100k per push for setup and checking:

| Components | Plan on about |
|---|---|
| 10 | 1.1M tokens |
| 30 | 3.1M tokens |
| 60 | 6.1M tokens, split across sessions |

Simple components use less. Big variant grids use 2 to 3 times more. You see an [estimate](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#storysync-figma) for your push before any component is built. To spend less, push a few at a time, in separate sessions, by naming them: "Push only Button and Input to Figma".

Figma has said that writing this way is free during its beta and [will become a paid feature](https://help.figma.com/hc/en-us/articles/32132100833559-Guide-to-the-Figma-MCP-server), so check its current terms before a big push.

## Write stories that measure well

Storysync measures what your stories render, and warns when it sees one of these problems. See [how snap measures](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#how-snap-measures).

- **Pass args through.** A story that ignores its args renders the same thing for every variant.
- **Mark the component's root** with its own `data-slot` (`switch` for `Switch`), as shadcn/ui does, so the right element is measured.
- **Give variants content that fits.** A text label spills out of an icon-size button. Give that size its own story, or name one with `--stories`.
- **Let overlays open.** Pass an `open` or `defaultOpen` prop through the story of a dialog, popover or tooltip.

## What Figma can't do

These limits are Figma's own. The [reference](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#figmas-limits) says what Storysync does about each.

- **Fonts.** A push can use only the fonts Figma's plugin environment has, mostly Google Fonts. Any other is drawn in a stand-in at the measured weight, and the build names it.
- **Clipping.** A frame clips both axes or neither.
- **Blend modes.** A blend mode can't change between Light and Dark.
- **Proof.** Figma doesn't sign what it sends back. A checksum catches a response your AI app garbled, but not one faked on purpose.
- **Text sizes.** Text that sizes itself is rounded to whole pixels.
- **Call size.** Each call is limited in size, so a push is split into many.

## License

MIT
