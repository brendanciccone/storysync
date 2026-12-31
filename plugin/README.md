# Storysync for Claude Code

Sync your design system from code to Figma, then check that the two still match.

This plugin gives Claude Code the Storysync skill and two commands. They read your design tokens and your Storybook components, create matching variables and component sets in Figma, and score the result against what your browser drew. More in the [main README](https://github.com/brendanciccone/storysync#readme).

## Before you start

- **Claude Code, on the computer that runs your Storybook.** The plugin runs commands there and reads Storybook at a local address, so it can't work in a chat on claude.ai.
- **The `storysync` package.** The plugin runs it but never installs or updates it. Add it yourself, with Node.js 22 or later, and run this again when the plugin updates:

  ```bash
  npm install -g storysync@latest
  ```

- **Storybook,** 10.1 or later with a Vite-based framework, with its dev server running and `@storybook/addon-mcp` added. `storysync init`, run in your project, adds it.
- **A Chromium-based browser** such as Chrome, which measures the components.
- **Figma,** with a Full seat on a paid plan.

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

## What it runs and sends

- **On your computer:** the `storysync` command. It reads your project's token files and your running Storybook, opens a browser in the background to measure components, and writes its results to `.storysync/` in your project.
- **Only if you run it:** `storysync init` installs `@storybook/addon-mcp` with your package manager and adds it to your Storybook config. It asks before each.
- **To Figma:** your tokens, and your components' structure, text, styles, icons and image thumbnails. They go through your own Figma connection, or to upload addresses that Figma gives for the images.
- **Nowhere else.** Storysync has no account, server or tracking of its own.

## License

MIT
