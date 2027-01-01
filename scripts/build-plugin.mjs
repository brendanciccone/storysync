// Writes plugin/, the Claude Code plugin, from the skill, the commands and
// package.json, so `storysync setup` and the plugin give the same procedure.
//
//   node scripts/build-plugin.mjs           write it
//   node scripts/build-plugin.mjs --check   fail if it is out of date
//
// It differs from what setup installs in four ways:
// - paths point into the plugin's own folder, not the project's .claude/;
// - commands run with `npx --no-install`, so the plugin never downloads code:
//   people install the `storysync` package themselves, as its README says;
// - the skill says what to do when that package is missing or older than the
//   plugin, since the two update separately;
// - commands are named as a plugin's are, `/storysync:storysync-diff`.
//
// plugin/README.md is written by hand, and plugin/.claude-plugin/icon.png is
// assets/logo.svg at 1024 px.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const pkg = JSON.parse(read("package.json"));

/** Replaces every `from`, and fails if there is none: the source has changed, so this script has to as well. */
function swap(text, from, to, path) {
  if (!text.includes(from)) throw new Error(`${path} no longer has "${from}": update scripts/build-plugin.mjs`);
  return text.replaceAll(from, to);
}

const local = (text, path) => swap(text, "npx storysync", "npx --no-install storysync", path);

function skill() {
  const path = "skills/claude-code.md";
  const line = read(path).split("\n").find((l) => /^- storysync \S+ or later, run as `npx storysync`/.test(l));
  if (!line) throw new Error(`${path} no longer says which storysync it needs: update scripts/build-plugin.mjs`);
  const missing = "- The `storysync` npm package is not part of this plugin. If npx says it is missing (`npx canceled due to missing packages`), ask the user to install it, in the project or globally, and go on once they have.";
  const older = `- This plugin is written for storysync ${pkg.version}, and updates separately from the package. Before the first command, run \`npx --no-install storysync --version\`. If it prints an older version, tell the user and suggest updating it (the plugin's README says how). If they would rather not, go on with any version the line above allows.`;
  return local(swap(read(path), line, `${line}\n${missing}\n${older}`, path), path);
}

const command = (file) => {
  const path = `commands/${file}`;
  const text = swap(read(path), ".claude/skills/storysync/SKILL.md", "${CLAUDE_PLUGIN_ROOT}/skills/storysync/SKILL.md", path);
  return local(text.replace(/(?<![\w/:])\/(?=storysync-(?:push|diff)\b)/g, `/${pkg.name}:`), path);
};

const repository = pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
const manifest = {
  name: pkg.name,
  displayName: "Storysync",
  version: pkg.version,
  description: "Measure your Storybook components in a real browser, build them in Figma with your design tokens, and score how closely the two match.",
  author: { name: pkg.author },
  homepage: pkg.homepage,
  repository,
  license: pkg.license,
  keywords: pkg.keywords,
  // What Claude's directory lists. Without these it takes the first links it
  // finds in the README, and showed Figma's privacy policy as the plugin's.
  icon: "./.claude-plugin/icon.png",
  documentationUrl: `${repository}/blob/main/docs/reference.md`,
  supportUrl: pkg.bugs.url,
  privacyPolicyUrl: `${repository}/blob/main/plugin/README.md#privacy`,
};

const files = {
  "plugin/.claude-plugin/plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
  "plugin/LICENSE": read("LICENSE"),
  "plugin/skills/storysync/SKILL.md": skill(),
};
for (const file of readdirSync(join(root, "commands")).filter((f) => f.endsWith(".md")).sort()) {
  files[`plugin/commands/${file}`] = command(file);
}

const stale = Object.entries(files).filter(([path, text]) => !existsSync(join(root, path)) || read(path) !== text).map(([path]) => path);
const built = "plugin/commands";
const removed = (existsSync(join(root, built)) ? readdirSync(join(root, built)) : []).filter((f) => f.endsWith(".md")).map((file) => `${built}/${file}`).filter((path) => !(path in files));
if (process.argv.includes("--check")) {
  if (stale.length || removed.length) {
    console.error(`Out of date: ${[...stale, ...removed].join(", ")}. Run \`pnpm build:plugin\`.`);
    process.exitCode = 1;
  }
} else {
  for (const path of stale) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), files[path]);
    console.log(`wrote ${path}`);
  }
  for (const path of removed) {
    rmSync(join(root, path));
    console.log(`removed ${path}, which commands/ no longer has`);
  }
}
