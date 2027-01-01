---
name: storysync
description: Sync Storybook components and design tokens from code to Figma, measuring each variant's rendered styles rather than inferring them. Use when pushing a component library to Figma, scoring what landed against what rendered, or auditing drift between code and a Figma file.
---

# Storysync: Storybook to Figma

Read components from Storybook MCP and recreate them in Figma MCP as a visually accurate component library, with design token foundations.

## Requirements

- Storybook dev server running with `@storybook/addon-mcp` (Vite-based Storybook 10.1+, Node 22+)
- Storybook MCP: `codex mcp add storybook --url http://localhost:6006/mcp`
- Figma MCP: the Figma plugin (**Plugins** in the ChatGPT desktop app, which Figma's setup guide calls the Codex app, or `/plugins` in the CLI), or `codex mcp add figma --url https://mcp.figma.com/mcp`, which signs in to Figma as it adds the server (`codex mcp login figma` signs in again later)
- Figma Full seat (a Dev seat can write only to files in the user's drafts)
- storysync 0.4.0 or later, run as `npx storysync`: 0.3.0 has no token `px`, component `id`, `--exclude-props` or `--merge`, and 0.2.0 and earlier have no `snap` or `verify`
- If storysync says Storybook has no MCP endpoint (`answered HTTP 404`, with ``Run `storysync init`, then restart Storybook``), ask the user to run `npx storysync init`, which asks before each change it makes, and then to restart Storybook. If its install fails, it prints the command to run by hand after `Run manually:`: pass that line on rather than retrying.
- The CLI's own `storysync diff` can't sign in to Figma, so against `https://mcp.figma.com/mcp` it fails with HTTP 401 by design. Audit with the Audit section below instead, through your client's `use_figma`, and don't retry it.

## Codex's sandbox

Codex runs shell commands in a sandbox with network access off by default. `list`, `map`, `inspect`, and `snap` connect to Storybook on `localhost`, and `snap` also launches a browser, so inside the sandbox they fail before reading anything, as does `npx` when it has to download storysync. Ask to run them outside the sandbox and let the user approve it. A connection error from inside the sandbox says nothing about whether Storybook is running, and it is never a reason to read styles from source instead: re-run the command with approval. If approvals are turned off, stop and tell the user these commands need network access rather than working around it. `tokens`, `figma code`, `figma next` and `verify` only read and write files, so once storysync is installed they run inside it. `figma upload` posts pictures to the upload URLs Figma's `upload_assets` hands out, so it needs network access too.

Codex can also stop a shell command at a timeout well short of a long storysync run. Give each storysync command a longer timeout where your shell tool takes one (`timeout_ms`, a minute or two), since even `list` can take ten seconds on a large library, and run `snap` in the background as Components step 3 says.

Codex also stops waiting for an MCP tool after `tool_timeout_sec`. If a `use_figma` call times out in Codex rather than failing with Figma's `Script exceeded time limit`, read the canvas before retrying, since the call may have changed it, and split the work into smaller calls: a collection's variables across calls (Tokens step 3), and for components `figma code` run again with `--max-nodes 200` (Components step 5). If it still times out, tell the user they can raise `tool_timeout_sec`. If they added Figma with `codex mcp add figma`, it goes in the `[mcp_servers.figma]` table that command wrote to `~/.codex/config.toml`. Figma's plugin has no such setting, but Codex uses a `[mcp_servers.figma]` table in place of the plugin's own `figma` server, so a plugin user can add one with `codex mcp add figma --url https://mcp.figma.com/mcp` and set it there.

