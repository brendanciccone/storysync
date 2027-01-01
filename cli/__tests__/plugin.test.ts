// plugin/, the Claude Code plugin, which scripts/build-plugin.mjs writes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Compiled to dist/cli/__tests__/, so the repo is three levels up.
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
// Only .md files, as build-plugin.mjs reads: macOS leaves a .DS_Store in folders.
const commandsIn = (dir: string) => readdirSync(join(ROOT, dir)).filter((name) => name.endsWith(".md")).sort();
const INSTRUCTIONS = ["plugin/skills/storysync/SKILL.md", ...commandsIn("plugin/commands").map((name) => `plugin/commands/${name}`)];

test("the plugin is up to date with the skill, the commands and package.json", () => {
  const { status, stderr } = spawnSync(process.execPath, [join(ROOT, "scripts", "build-plugin.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(status, 0, stderr);
});

test("the plugin has every command and no other", () => {
  assert.deepEqual(commandsIn("plugin/commands"), commandsIn("commands"));
});

test("the marketplace lists the plugin under its own name and description", () => {
  const { plugins } = JSON.parse(read(".claude-plugin/marketplace.json")) as { plugins: { name: string; source: string; description: string }[] };
  assert.equal(plugins.length, 1);
  const { name, description } = JSON.parse(read(join(plugins[0].source, ".claude-plugin", "plugin.json"))) as { name: string; description: string };
  assert.equal(plugins[0].name, name);
  assert.equal(plugins[0].description, description);
});

test("the plugin's listing names its own icon, docs and privacy section", () => {
  const plugin = JSON.parse(read("plugin/.claude-plugin/plugin.json")) as Record<"icon" | "repository" | "documentationUrl" | "privacyPolicyUrl", string>;
  assert.ok(existsSync(join(ROOT, "plugin", plugin.icon)), plugin.icon);
  const main = `${plugin.repository}/blob/main/`;
  for (const url of [plugin.documentationUrl, plugin.privacyPolicyUrl]) {
    assert.ok(url.startsWith(main), url);
    const [path, heading] = url.slice(main.length).split("#");
    assert.ok(existsSync(join(ROOT, path)), url);
    if (heading) assert.match(read(path), new RegExp(`^## ${heading}$`, "im"), url);
  }
});

test("the plugin never has npx download code, and points only into its own folder", () => {
  // Anthropic's directory can't check code a plugin fetches as it runs, and
  // the project's .claude/ has the skill only where `setup` put it.
  for (const path of INSTRUCTIONS) {
    const text = read(path);
    assert.doesNotMatch(text, /npx (?!--no-install )(?:-\S+ )*storysync/, path);
    assert.doesNotMatch(text, /\.claude\/skills\//, path);
    assert.doesNotMatch(text, /(?<![\w/:])\/storysync-(?:push|diff)\b/, `${path} names a command without the plugin's prefix`);
    for (const [, file] of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^`\s]+)/g)) {
      assert.ok(existsSync(join(ROOT, "plugin", file)), `${path} points at ${file}, which the plugin doesn't have`);
    }
  }
});
