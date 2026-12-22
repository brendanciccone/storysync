<img src="assets/logo.png" alt="Storysync logo" width="88" height="88">

# Storysync

[![CI](https://github.com/brendanciccone/storysync/actions/workflows/ci.yml/badge.svg)](https://github.com/brendanciccone/storysync/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/storysync)](https://www.npmjs.com/package/storysync)

Sync your design system from code to Figma, and diff Figma back against code, using Storybook MCP and Figma MCP.

![Claude Code running /storysync-push and reporting 100% fidelity (174 of 174 properties), beside the pushed Button component set in Figma and the Button story in Storybook](assets/screenshot.webp)

Storysync reads your design tokens (colors, spacing, type) from a Tailwind config, CSS custom properties or theme files, and your components from Storybook. Your AI client then creates matching variables and component sets in Figma. Styling is measured in a real browser, not guessed, and Storysync never writes your code.

Why an AI client? Writing to Figma needs Figma's `use_figma` tool, which works only inside [supported clients](https://help.figma.com/hc/en-us/articles/32132100833559-Guide-to-the-Figma-MCP-server) such as Claude Code, Cursor and Codex. They reach it over MCP, a protocol that gives AI clients tools. So the Storysync command line measures your components and writes every Figma call, and a skill file (instructions for your client) has it send them. Storysync needs no Anthropic API key and makes no LLM calls of its own.

This page covers the common path. The [reference](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md) has every command and flag, how each step works, and [troubleshooting](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#troubleshooting).

## Requirements

**To measure components:**

- Storybook 10.1 or later with a Vite-based framework: `@storybook/react-vite`, `@storybook/nextjs-vite` or `@storybook/sveltekit`.
- Its dev server running (`storybook dev`), not a static build.
- Node.js 22 or later, and a Chromium-based browser such as Chrome.

**To write to Figma:** a supported AI client, and a Full seat on a paid Figma plan. Dev seats are [read-only](https://developers.figma.com/docs/figma-mcp-server/write-to-canvas). Figma also [limits calls](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/) by plan and seat.

**To read tokens only:** Node.js 22 or later. `storysync tokens` reads local files, so it needs no Storybook and no sign-in.

## Install

```bash
npm install -g storysync                # or: pnpm add -g storysync

cd your-project
npx storysync init                      # adds @storybook/addon-mcp to Storybook, if needed
npx storysync setup --client claude     # or: --client cursor, --client codex
```

`setup` writes the skill file, plus slash commands for Claude Code. It then prints the connection steps below.

No Storybook of your own? Try the [example project](https://github.com/brendanciccone/storysync/tree/main/examples/storybook-vite). It has one component that measures cleanly and one that is broken on purpose, so you can see the warning.

## Connect your AI client

Your client needs two MCP servers: Storybook's, which runs with your Storybook, and Figma's.

### Claude Code

```bash
claude mcp add --transport http storybook http://localhost:6006/mcp
claude plugin install figma@claude-plugins-official
```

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

A push copies your tokens and components into a Figma file. Start Storybook, then ask your client:

- **Claude Code:** `/storysync-push <figma-file-key>`
- **Any client:** "Push my Storybook to Figma (file key `<key>`)"

The file key is the part of a Figma URL between `/design/` and the next `/`. Your agent then works through these steps, and [asks you](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#what-the-agent-asks-you) when a choice is yours:

1. **Tokens.** It creates or updates Figma variables from your tokens. A dark theme becomes a Dark mode.
2. **Pick.** With more than about 20 components, it asks which to push.
3. **Measure.** `storysync snap` renders every variant in a browser and records what was drawn. This can take minutes.
4. **Estimate.** `storysync figma code` writes the Figma calls and prints what they will cost. The agent waits for your go-ahead.
5. **Build.** It sends each call to Figma unchanged. You get a page per Storybook category and a component set per component.
6. **Check.** `storysync verify` reads Figma back and scores it against the measurements.

## Check the result

A push ends with a score. This is a clean one for the example project, shortened:

```text
Fidelity: 100.0% of elements (26 of 26 verified), 100.0% of properties (338/338)
13 verified, 0 drifted, 0 missing from Figma, across 13 variants
```

An element is one layer, such as a button's box or its label. When Figma differs, a line names the variant, the layer, the property and both values:

```text
~ Forms/Button variant=primary, size=sm, disabled=false › #text: color measured #ffffff, Figma #ff00ff (node 1:2)
```

A **coverage** line lists what couldn't be scored. That never counts as a match. The comparison is of numbers, not pictures. See [how verify scores](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#how-verify-scores), and [test the score](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#test-the-score) once on your own file.

To score the last push again, say "Verify the Figma file against the measured styles". If Figma has changed since, ask your agent to send the read calls again first. Otherwise it scores the saved responses.

## Find drift

Drift is any difference between your code and Figma. To look for it, run `/storysync-diff <figma-file-key>` in Claude Code, or say "Diff Figma against code (file key `<key>`)" in any client. It compares token values and each component's variant properties, and changes nothing. It doesn't look at styling inside a component, such as a recolored label, unless you also ask whether the sets still look like the code:

```text
+ missing from Figma     in code, not in Figma
- missing from code      in Figma, not in code
~ value mismatch         both exist, values differ
```

To check it in CI, commit what a push saves: `.storysync/snaps/` and `.storysync/figma-readback.json`. Then run `npx storysync verify --strict-measured`, which exits 1 when they disagree.

That check compares only those two files; it doesn't open Storybook or Figma. When your code changes, commit a new `storysync snap --variants all`, and the check fails until you push again. The readback holds only the components of the last push, so this works when one push covers everything in the snap.

The [GitHub Action](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#github-action) catches tokens and components that changed in code since your last baseline.

## What a push costs

Every Figma call passes through your AI client's context, so a push uses a lot of tokens (the kind AI models count, not design tokens). Plan on roughly 100k per component, plus about 100k per push for setup and checking:

| Components | Plan on about |
|---|---|
| 10 | 1.1M tokens |
| 30 | 3.1M tokens |
| 60 | 6.1M tokens, split across sessions |

Simple components use less. Big variant grids use 2 to 3 times more. You see an [estimate](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#storysync-figma) for your push before any component is built. To spend less, push a few components at a time, in separate sessions.

Writing to Figma this way is free during Figma's beta, and [will become a paid feature](https://help.figma.com/hc/en-us/articles/32132100833559-Guide-to-the-Figma-MCP-server).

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
- **Proof of origin.** Figma signs nothing, so a checksum catches an altered response but not a forged one.
- **Text sizes.** Text that sizes itself is rounded to whole pixels.
- **Call size.** Each call is limited in size, so a push is split into many.

## License

MIT
