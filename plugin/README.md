# Storysync for Claude Code

Measure your Storybook components in a real browser, build them in Figma with your design tokens, and score how closely the two match.

This plugin gives Claude Code the Storysync skill and two commands. Storysync measures what your browser draws and writes the calls that build it in Figma, so Claude sends them rather than guessing styles from your code. It then reads Figma back and scores each element against what it measured. More in the [main README](https://github.com/brendanciccone/storysync#readme).

## Before you start

- **Claude Code, on the computer that runs your Storybook.** The plugin runs commands there and reads Storybook at a local address, so it can't work in a chat on claude.ai.
- **The `storysync` package.** The plugin runs it but never installs or updates it. Add it yourself, with Node.js 22 or later, and run this again when the plugin updates:

  ```bash
  npm install -g storysync@latest
  ```

- **Storybook,** 10.1 or later with a Vite-based framework, with its dev server running and `@storybook/addon-mcp` added. `storysync init`, run in your project, adds it.
- **A Chromium-based browser** such as Chrome, which measures the components.
- **Figma,** with a Full seat on a paid plan. A Dev seat can write [only to files in your drafts](https://help.figma.com/hc/en-us/articles/39252411778583-Figma-MCP-server-FAQs).

## Install

```
/plugin install storysync --marketplace brendanciccone/storysync
```

Then connect Storybook and Figma, in a terminal:

```bash
claude mcp add --transport http storybook http://localhost:6006/mcp
claude plugin install figma@claude-plugins-official
```

If you ran `storysync setup --client claude` in a project, it has its own copy of the skill and commands. Use that or the plugin, not both.

## Use

- `/storysync:storysync-push <figma-file-key>` pushes your tokens and components to a Figma file, then scores what landed. It shows an estimate and waits for your go-ahead before it builds components.
- `/storysync:storysync-diff <figma-file-key>` reports where code and Figma differ. It changes nothing in Figma.

The file key is the part of a Figma URL between `/design/` and the next `/`. A push updates variables and component sets that have the same names, so try the first one on an empty file or a copy.

## Examples

1. **Push a whole library:** `/storysync:storysync-push <figma-file-key>`
2. **Push a few components:** "Push only Button and Badge from my Storybook to Figma (file key `<key>`)"
3. **Look for drift:** `/storysync:storysync-diff <figma-file-key>`
4. **Check styling too:** "Diff Figma against code (file key `<key>`), and tell me whether the components still look like the code"

No Storybook to try it on? Use the [example project](https://github.com/brendanciccone/storysync/tree/main/examples/storybook-vite).

## What it runs and sends

- **On your computer:** the `storysync` command. It reads your project's token files and your running Storybook, opens a browser in the background to measure components, and writes its results to `.storysync/` in your project.
- **Only if you run it:** `storysync init` installs `@storybook/addon-mcp` with your package manager and adds it to your Storybook config. It asks before each.
- **To Figma:** your tokens, and your components' structure, text, styles, icons and image thumbnails. They go through your own Figma connection, or to upload addresses that Figma gives for the images.
- **Nowhere else.** Storysync has no account, server or tracking of its own. While it measures, the browser loads whatever your Storybook does, such as web fonts and images from other sites.

## Privacy

- **What the developer collects:** nothing. No data from your project reaches the developer of Storysync, so there is nothing to keep, share or sell.
- **What stays with you:** the results in `.storysync/`, until you delete them.
- **What others receive:** Figma gets what a push sends, under [Figma's privacy policy](https://www.figma.com/legal/privacy/). Claude reads your project and these results as it works, under [Anthropic's](https://www.anthropic.com/legal/privacy).

## Help

- **`npx canceled due to missing packages`:** the `storysync` package isn't installed. Run `npm install -g storysync@latest`.
- **`There's no MCP endpoint there`:** run `storysync init` in your project, then restart Storybook.
- **Claude has no `use_figma` tool:** type `/mcp` in Claude Code, pick Figma and sign in.

See [more fixes](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#troubleshooting), or [open an issue](https://github.com/brendanciccone/storysync/issues). Report a security problem [privately](https://github.com/brendanciccone/storysync/security).

## License

MIT
