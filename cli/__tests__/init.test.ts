import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  detectPackageManager,
  choosePackageManager,
  isOnPath,
  howItEnded,
  findStorybookConfig,
  getStorybookVersion,
  isStorybookVersionOk,
  hasAddonMcpInPackageJson,
  hasAddonMcpInConfig,
  addAddonToConfig,
  getInstalledStorybookVersion,
  getInstalledAddonMcpVersion,
  addonMcpInstallSpec,
  addonMcpNeedsNewerStorybook,
  installCommand,
  refusesRootInstall,
} from "../init.js";
import { makeTempProject } from "./temp.js";

const makeProject = (files: Record<string, string>) => makeTempProject("storysync-init-test-", files);

test("detectPackageManager: pnpm-lock.yaml -> pnpm", () => {
  const dir = makeProject({ "pnpm-lock.yaml": "lockfileVersion: 9" });
  assert.equal(detectPackageManager(dir), "pnpm");
});

test("detectPackageManager: yarn.lock -> yarn", () => {
  const dir = makeProject({ "yarn.lock": "" });
  assert.equal(detectPackageManager(dir), "yarn");
});

test("detectPackageManager: no lockfile -> npm fallback", () => {
  const dir = makeProject({ "package.json": "{}" });
  assert.equal(detectPackageManager(dir), "npm");
});

test("detectPackageManager: bun.lock or bun.lockb -> bun", () => {
  for (const lockfile of ["bun.lock", "bun.lockb"]) {
    const dir = makeProject({ [lockfile]: "" });
    assert.equal(detectPackageManager(dir), "bun", lockfile);
  }
});

test("detectPackageManager: a workspace package uses the lockfile at the workspace root", () => {
  for (const [lockfile, pm] of [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"]] as const) {
    const dir = makeProject({
      [lockfile]: "",
      "packages/ui/package.json": JSON.stringify({ dependencies: { "@acme/tokens": "workspace:*" } }),
    });
    assert.equal(detectPackageManager(join(dir, "packages", "ui")), pm, lockfile);
  }
});

test("detectPackageManager: the nearest lockfile wins", () => {
  const dir = makeProject({
    "pnpm-lock.yaml": "",
    "app/package.json": "{}",
    "app/package-lock.json": "{}",
  });
  assert.equal(detectPackageManager(join(dir, "app")), "npm");
});

test("detectPackageManager: stops at the repository root", () => {
  // A stray lockfile above the repository, such as one in the home
  // directory, is not the project's.
  const dir = makeProject({
    "pnpm-lock.yaml": "",
    "repo/.git/HEAD": "ref: refs/heads/main\n",
    "repo/packages/ui/package.json": "{}",
  });
  assert.equal(detectPackageManager(join(dir, "repo", "packages", "ui")), "npm");
});

test("detectPackageManager: package.json's packageManager outranks a lockfile beside it", () => {
  // A stale lockfile from another package manager is often left behind.
  // packageManager says which one the project uses, for corepack and the
  // action alike.
  const dir = makeProject({
    "package.json": JSON.stringify({ packageManager: "bun@1.4.0" }),
    "package-lock.json": "{}",
  });
  assert.deepEqual(choosePackageManager(dir), { pm: "bun", reason: "package.json's packageManager field names bun@1.4.0" });
  assert.equal(detectPackageManager(dir), "bun");
});

test("detectPackageManager: packageManager is enough with no lockfile, and is read at the workspace root", () => {
  const dir = makeProject({
    "package.json": JSON.stringify({ private: true, packageManager: "pnpm@10.33.0+sha512.abc" }),
    "packages/ui/package.json": JSON.stringify({ name: "ui" }),
  });
  assert.equal(detectPackageManager(dir), "pnpm");
  assert.deepEqual(choosePackageManager(join(dir, "packages", "ui")), { pm: "pnpm", reason: "../../package.json's packageManager field names pnpm@10.33.0+sha512.abc" });
});

test("detectPackageManager: a packageManager it can't install with falls back to the lockfile", () => {
  for (const packageManager of ["deno@2.0.0", 7]) {
    const dir = makeProject({ "package.json": JSON.stringify({ packageManager }), "yarn.lock": "" });
    assert.deepEqual(choosePackageManager(dir), { pm: "yarn", reason: "the project has yarn.lock" }, String(packageManager));
  }
});

test("choosePackageManager: says which lockfile it went by, or that there was none", () => {
  const dir = makeProject({
    "bun.lock": "",
    "packages/ui/package.json": "{}",
    "other/.git/HEAD": "ref: refs/heads/main\n",
    "other/package.json": "{not json",
  });
  assert.deepEqual(choosePackageManager(join(dir, "packages", "ui")), { pm: "bun", reason: "the project has ../../bun.lock" });
  // An invalid package.json is init's to report, when it reads it.
  assert.deepEqual(choosePackageManager(join(dir, "other")), { pm: "npm", reason: "the project has no lockfile and no packageManager field" });
});

test("choosePackageManager: the nearest directory with either decides, so a project's own lockfile beats a packageManager above it", () => {
  // A project with its own lockfile installs there, even inside a repo
  // whose root declares another package manager.
  const dir = makeProject({
    "package.json": JSON.stringify({ private: true, packageManager: "yarn@4.5.0" }),
    "apps/docs/package.json": JSON.stringify({ name: "docs" }),
    "apps/docs/pnpm-lock.yaml": "",
  });
  assert.deepEqual(choosePackageManager(join(dir, "apps", "docs")), { pm: "pnpm", reason: "the project has pnpm-lock.yaml" });
});

test("howItEnded: an exit code, or the signal that stopped an install that has none", () => {
  assert.equal(howItEnded(Object.assign(new Error("Command failed: pnpm add -D x"), { status: 1, signal: null })), "exited with code 1");
  // Killed, execSync's error has no status: it was "exited with Error:
  // Command failed: ...".
  assert.equal(howItEnded(Object.assign(new Error("Command failed: pnpm add -D x"), { status: null, signal: "SIGINT" })), "was stopped by SIGINT");
  assert.equal(howItEnded(new Error("spawnSync /bin/sh ENOENT")), "couldn't run: spawnSync /bin/sh ENOENT");
});

test("isOnPath: finds a command in a directory on PATH, and only there", { skip: process.platform === "win32" }, () => {
  const dir = makeProject({ "bin/bun": "#!/bin/sh\n" });
  assert.equal(isOnPath("bun", { PATH: join(dir, "bin") }), true);
  assert.equal(isOnPath("bun", { PATH: dir }), false);
  // A directory of the name is not the command.
  assert.equal(isOnPath("bin", { PATH: dir }), false);
  assert.equal(isOnPath("bun", {}), false);
});

test("findStorybookConfig: prefers main.ts over main.js", () => {
  const dir = makeProject({
    ".storybook/main.ts": "export default {}",
    ".storybook/main.js": "module.exports = {}",
  });
  const found = findStorybookConfig(dir);
  assert.ok(found);
  assert.ok(found!.path.endsWith("main.ts"));
});

test("findStorybookConfig: returns null when no config exists", () => {
  const dir = makeProject({ "package.json": "{}" });
  assert.equal(findStorybookConfig(dir), null);
});

test("getStorybookVersion: reads from devDependencies", () => {
  const dir = makeProject({
    "package.json": JSON.stringify({ devDependencies: { storybook: "10.3.6" } }),
  });
  assert.equal(getStorybookVersion(dir), "10.3.6");
});

test("getStorybookVersion: null when not installed", () => {
  const dir = makeProject({ "package.json": JSON.stringify({ devDependencies: {} }) });
  assert.equal(getStorybookVersion(dir), null);
});

test("getStorybookVersion and hasAddonMcpInPackageJson: read a package.json that starts with a BOM", () => {
  // npm and pnpm read it; JSON.parse doesn't.
  const dir = makeProject({
    "package.json": "﻿" + JSON.stringify({ devDependencies: { storybook: "^10.6.0", "@storybook/addon-mcp": "10.6.0" } }),
  });
  assert.equal(getStorybookVersion(dir), "^10.6.0");
  assert.equal(hasAddonMcpInPackageJson(dir), true);
});

test("getStorybookVersion and hasAddonMcpInPackageJson: an invalid package.json is an error that names it", () => {
  for (const [content, problem] of [
    [`{"name":"app","devDependencies":{"storybook":"^10.6.0",}}`, /package\.json is not valid JSON: /],
    [`[]`, /package\.json is not a JSON object/],
    [`null`, /package\.json is not a JSON object/],
  ] as const) {
    const dir = makeProject({ "package.json": content });
    assert.throws(() => getStorybookVersion(dir), (err: Error) => problem.test(err.message) && err.message.includes(join(dir, "package.json")), content);
    assert.throws(() => hasAddonMcpInPackageJson(dir), problem, content);
  }
});

test("isStorybookVersionOk: 10.3.6 passes", () => {
  assert.equal(isStorybookVersionOk("10.3.6"), true);
});

test("isStorybookVersionOk: ^10.1.0 passes", () => {
  assert.equal(isStorybookVersionOk("^10.1.0"), true);
});

test("isStorybookVersionOk: 9.1.20 fails", () => {
  assert.equal(isStorybookVersionOk("9.1.20"), false);
});

test("isStorybookVersionOk: 10.0.0 fails (needs 10.1+)", () => {
  assert.equal(isStorybookVersionOk("10.0.0"), false);
});

test("isStorybookVersionOk: 11.0.0 passes", () => {
  assert.equal(isStorybookVersionOk("11.0.0"), true);
});

test("isStorybookVersionOk: null fails", () => {
  assert.equal(isStorybookVersionOk(null), false);
});

test("getStorybookVersion: falls back to @storybook/ framework package", () => {
  const dir = makeProject({
    "package.json": JSON.stringify({ devDependencies: { "@storybook/react-vite": "^10.3.0" } }),
  });
  assert.equal(getStorybookVersion(dir), "^10.3.0");
});

test("hasAddonMcpInPackageJson: detects in devDependencies", () => {
  const dir = makeProject({
    "package.json": JSON.stringify({ devDependencies: { "@storybook/addon-mcp": "^0.6.0" } }),
  });
  assert.equal(hasAddonMcpInPackageJson(dir), true);
});

test("hasAddonMcpInPackageJson: false when absent", () => {
  const dir = makeProject({ "package.json": JSON.stringify({ devDependencies: { typescript: "^5" } }) });
  assert.equal(hasAddonMcpInPackageJson(dir), false);
});

test("hasAddonMcpInConfig: detects bare string addon entry", () => {
  const config = `addons: ["@storybook/addon-a11y", "@storybook/addon-mcp"]`;
  assert.equal(hasAddonMcpInConfig(config), true);
});

test("hasAddonMcpInConfig: detects object form", () => {
  const config = `addons: [{ name: "@storybook/addon-mcp", options: {} }]`;
  assert.equal(hasAddonMcpInConfig(config), true);
});

test("hasAddonMcpInConfig: false when absent", () => {
  const config = `addons: ["@storybook/addon-a11y"]`;
  assert.equal(hasAddonMcpInConfig(config), false);
});

test("hasAddonMcpInConfig: an entry inside a comment is not registered", () => {
  assert.equal(hasAddonMcpInConfig(`addons: [\n  "@storybook/addon-docs",\n  // "@storybook/addon-mcp", // off until the upgrade\n]`), false);
  assert.equal(hasAddonMcpInConfig(`addons: [\n  "@storybook/addon-docs",\n  /* { name: "@storybook/addon-mcp" }, */\n]`), false);
  assert.equal(hasAddonMcpInConfig(`/*\n addons: ["@storybook/addon-mcp"],\n*/\naddons: []`), false);
});

test("hasAddonMcpInConfig: a string's // or slash-star doesn't hide the entry after it", () => {
  assert.equal(hasAddonMcpInConfig(`refs: { a: { url: "https://x.dev" } }, addons: ["@storybook/addon-mcp"]`), true);
  assert.equal(hasAddonMcpInConfig(`stories: ["../src/**/*.stories.tsx"], addons: ["@storybook/addon-mcp"]`), true);
  assert.equal(hasAddonMcpInConfig(`stories: ['../docs/**'], addons: ["@storybook/addon-mcp"] // the MCP server`), true);
  assert.equal(hasAddonMcpInConfig(`test: /https?:\\/\\//, addons: ["@storybook/addon-mcp"]`), true);
});

test("addAddonToConfig: inserts into the addons array that isn't commented out", () => {
  const line = `const config = {\n  // addons: ["@storybook/addon-essentials"],\n  addons: ["@storybook/addon-docs"],\n};`;
  const block = `const config = {\n  /* addons: [\n    "@storybook/addon-essentials",\n  ], */\n  addons: ["@storybook/addon-docs"],\n};`;
  for (const input of [line, block]) {
    const result = addAddonToConfig(input);
    assert.equal(result.ok, true);
    const entry = `\n    { name: "@storybook/addon-mcp", options: { toolsets: { docs: true } } },`;
    const live = input.lastIndexOf(`addons: [`) + `addons: [`.length;
    assert.equal(result.content, input.slice(0, live) + entry + input.slice(live));
    assert.equal(hasAddonMcpInConfig(result.content), true);
  }
});

test("addAddonToConfig: ok=false when the only addons array is commented out", () => {
  const input = `const config = {\n  // addons: ["@storybook/addon-essentials"],\n  framework: "@storybook/react-vite",\n};`;
  assert.deepEqual(addAddonToConfig(input), { content: input, ok: false });
});

test("addAddonToConfig: a glob or URL before the addons array doesn't throw the match off", () => {
  const input = `const config = {\n  stories: ["../src/**/*.stories.tsx"],\n  refs: { a: { url: "https://x.dev//a" } },\n  addons: [],\n};`;
  const result = addAddonToConfig(input);
  assert.equal(result.ok, true);
  assert.match(result.content, /\n  addons: \[\n    \{ name: "@storybook\/addon-mcp"/);
  assert.match(result.content, /stories: \["\.\.\/src\/\*\*\/\*\.stories\.tsx"\],\n  refs: \{ a: \{ url: "https:\/\/x\.dev\/\/a" \} \},\n/);
});

test("addAddonToConfig: inserts entry with toolsets.docs", () => {
  const input = `const config = {\n  addons: [\n    '@storybook/addon-a11y',\n  ],\n};`;
  const result = addAddonToConfig(input);
  assert.equal(result.ok, true);
  assert.match(result.content, /@storybook\/addon-mcp/);
  assert.match(result.content, /toolsets:\s*\{\s*docs:\s*true/);
});

test("addAddonToConfig: indents the entry as the file indents, tabs in a tab-indented file", () => {
  // coder/coder's .storybook/main.ts is indented with tabs, and init wrote
  // the entry with four spaces.
  const entry = `{ name: "@storybook/addon-mcp", options: { toolsets: { docs: true } } },`;
  const cases: [string, string, string][] = [
    // An entry a line: indented as the first one is.
    ["tabs, an entry a line", `const config = {\n\taddons: [\n\t\t"@storybook/addon-docs",\n\t],\n};`, `\n\taddons: [\n\t\t${entry}\n\t\t"@storybook/addon-docs",`],
    // On one line, or empty: a level deeper than the addons line.
    ["tabs, on one line", `const config = {\n\taddons: ["@storybook/addon-docs"],\n};`, `\n\taddons: [\n\t\t${entry}"@storybook/addon-docs"],`],
    ["tabs, empty over two lines", `export default {\n\tframework: "x",\n\taddons: [\n\t],\n};`, `\n\taddons: [\n\t\t${entry}\n\t],`],
    ["four spaces, an entry a line", `const config = {\n    addons: [\n        "a",\n    ],\n};`, `\n    addons: [\n        ${entry}\n        "a",`],
    ["four spaces, on one line", `const config = {\n    addons: [],\n};`, `\n    addons: [\n        ${entry}],`],
    ["CRLF line endings", `const config = {\r\n\taddons: [\r\n\t\t"a",\r\n\t],\r\n};`, `\r\n\taddons: [\r\n\t\t${entry}\r\n\t\t"a",`],
    // Comments say nothing of the code's indentation: a JSDoc block's
    // lines are indented a space, and a comment may be indented with tabs.
    ["two spaces, under a JSDoc block", `/**\n * Storybook config\n */\nconst config = {\n  addons: [],\n};`, `\n  addons: [\n    ${entry}],`],
    ["two spaces, beside a comment indented with tabs", `const config = {\n\t// the addons\n  addons: [],\n};`, `\n  addons: [\n    ${entry}],`],
    // A line aligned under an open bracket is no step.
    ["two spaces, with a line aligned at three", `const config = {\n  stories: ["a",\n   "b"],\n  framework: {\n    name: "x",\n  },\n  addons: [],\n};`, `\n  addons: [\n    ${entry}],`],
  ];
  for (const [name, input, expected] of cases) {
    const result = addAddonToConfig(input);
    assert.equal(result.ok, true, name);
    assert.ok(result.content.includes(expected), `${name}: ${JSON.stringify(result.content)}`);
  }
});

test("addAddonToConfig: finds the addons key quoted, as storybook init writes it", () => {
  // storybook init writes main.ts with its keys quoted, and init couldn't
  // find "addons": [ in it, so it asked the user to add the entry by hand.
  const generated = `const config: StorybookConfig = {\n  "stories": [\n    "../src/**/*.mdx"\n  ],\n  "addons": [\n    "@chromatic-com/storybook",\n    "@storybook/addon-docs"\n  ],\n  "framework": {\n    "name": "@storybook/react-vite",\n    "options": {}\n  }\n};`;
  const result = addAddonToConfig(generated);
  assert.equal(result.ok, true);
  assert.ok(result.content.includes(`\n  "addons": [\n    { name: "@storybook/addon-mcp", options: { toolsets: { docs: true } } },\n    "@chromatic-com/storybook",`), result.content);
  assert.equal(hasAddonMcpInConfig(result.content), true);
  assert.equal(addAddonToConfig(`const config = { 'addons': [] };`).ok, true, "single quotes");
  // Not a key that ends in addons.
  assert.equal(addAddonToConfig(`const config = { myaddons: [] };`).ok, false);
});

test("addAddonToConfig: returns ok=false when no addons array found", () => {
  const result = addAddonToConfig(`const config = { framework: '@storybook/nextjs-vite' };`);
  assert.equal(result.ok, false);
});

test("getInstalledStorybookVersion: reads the version from node_modules", () => {
  const dir = makeProject({
    "package.json": JSON.stringify({ devDependencies: { storybook: "^10.5.0" } }),
    "node_modules/storybook/package.json": JSON.stringify({ name: "storybook", version: "10.6.0" }),
  });
  assert.equal(getInstalledStorybookVersion(dir), "10.6.0");
});

test("getInstalledStorybookVersion: finds a workspace root's hoisted install", () => {
  const dir = makeProject({
    "node_modules/storybook/package.json": JSON.stringify({ name: "storybook", version: "10.5.5" }),
    "packages/ui/package.json": JSON.stringify({ devDependencies: { storybook: "^10.5.0" } }),
  });
  assert.equal(getInstalledStorybookVersion(join(dir, "packages", "ui")), "10.5.5");
});

test("getInstalledStorybookVersion: null before install", () => {
  const dir = makeProject({ "package.json": JSON.stringify({ devDependencies: { storybook: "^10.5.0" } }) });
  assert.equal(getInstalledStorybookVersion(dir), null);
});

// addon-mcp 10.6.0 peers on storybook ^10.6.0; 0.7.0 on any Storybook 10.
test("addonMcpInstallSpec: Storybook 10.6+ gets the addon version equal to its own", () => {
  assert.equal(addonMcpInstallSpec("10.6.0"), "@storybook/addon-mcp@10.6.0");
  assert.equal(addonMcpInstallSpec("10.6.3"), "@storybook/addon-mcp@10.6.3");
  assert.equal(addonMcpInstallSpec("11.0.0"), "@storybook/addon-mcp@11.0.0");
});

test("addonMcpInstallSpec: a declared range uses its lowest version", () => {
  // Anything newer than the floor could require a newer Storybook than the
  // range guarantees.
  assert.equal(addonMcpInstallSpec("^10.6.2"), "@storybook/addon-mcp@10.6.2");
  assert.equal(addonMcpInstallSpec("~10.7"), "@storybook/addon-mcp@10.7.0");
  assert.equal(addonMcpInstallSpec(">=10.6.0 <11"), "@storybook/addon-mcp@10.6.0");
});

test("addonMcpInstallSpec: keeps a prerelease tag", () => {
  assert.equal(addonMcpInstallSpec("10.7.0-beta.1"), "@storybook/addon-mcp@10.7.0-beta.1");
  assert.equal(addonMcpInstallSpec("10.6.0-beta.3"), "@storybook/addon-mcp@10.6.0-beta.3");
  assert.equal(addonMcpInstallSpec("10.6.0-alpha.4"), "@storybook/addon-mcp@10.6.0-alpha.4");
  assert.equal(addonMcpInstallSpec("11.0.0-alpha.1"), "@storybook/addon-mcp@11.0.0-alpha.1");
});

test("addonMcpInstallSpec: a 10.6 prerelease from before addon-mcp's first lockstep release gets 0.7", () => {
  // addon-mcp's first release in lockstep with Storybook was 10.6.0-alpha.4;
  // there is no @storybook/addon-mcp@10.6.0-alpha.0 to .3.
  for (const version of ["10.6.0-alpha.0", "10.6.0-alpha.3", "^10.6.0-alpha.2"]) {
    assert.equal(addonMcpInstallSpec(version), "@storybook/addon-mcp@^0.7.0", version);
  }
  // Numeric identifiers compare as numbers, not text.
  assert.equal(addonMcpInstallSpec("10.6.0-alpha.10"), "@storybook/addon-mcp@10.6.0-alpha.10");
});

test("addonMcpInstallSpec: Storybook before 10.6 gets addon-mcp 0.7", () => {
  assert.equal(addonMcpInstallSpec("10.5.5"), "@storybook/addon-mcp@^0.7.0");
  assert.equal(addonMcpInstallSpec("^10.1.0"), "@storybook/addon-mcp@^0.7.0");
  assert.equal(addonMcpInstallSpec("9.1.20"), "@storybook/addon-mcp@^0.7.0");
});

test("addonMcpInstallSpec: unpinned when the version can't be read", () => {
  assert.equal(addonMcpInstallSpec(null), "@storybook/addon-mcp");
  assert.equal(addonMcpInstallSpec("workspace:*"), "@storybook/addon-mcp");
});

test("installCommand: passes the spec to each package manager, quoting a range", () => {
  assert.equal(installCommand("pnpm", "@storybook/addon-mcp@10.6.0"), "pnpm add -D @storybook/addon-mcp@10.6.0");
  assert.equal(installCommand("pnpm", "@storybook/addon-mcp@10.6.0-beta.3"), "pnpm add -D @storybook/addon-mcp@10.6.0-beta.3");
  assert.equal(installCommand("pnpm", "@storybook/addon-mcp@^0.7.0"), `pnpm add -D "@storybook/addon-mcp@^0.7.0"`);
  assert.equal(installCommand("yarn", "@storybook/addon-mcp@^0.7.0"), `yarn add -D "@storybook/addon-mcp@^0.7.0"`);
  assert.equal(installCommand("npm", "@storybook/addon-mcp@^0.7.0"), `npm install -D "@storybook/addon-mcp@^0.7.0"`);
  assert.equal(installCommand("bun", "@storybook/addon-mcp@^0.7.0"), `bun add -d "@storybook/addon-mcp@^0.7.0"`);
});

test("installCommand: at a workspace root, passes pnpm and Yarn 1 the flag they refuse to add there without", () => {
  assert.equal(installCommand("pnpm", "@storybook/addon-mcp@^0.7.0", true), `pnpm add -D -w "@storybook/addon-mcp@^0.7.0"`);
  assert.equal(installCommand("yarn", "@storybook/addon-mcp@10.6.0", true), "yarn add -D -W @storybook/addon-mcp@10.6.0");
});

test("refusesRootInstall: a pnpm workspace's own root, or a Yarn 1 one's, and not Yarn Berry, which has no -W", () => {
  const yarn1 = "# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n\n";
  const berry = "# This file is generated by running \"yarn install\" inside your project.\n\n__metadata:\n  version: 8\n";
  const pkg = (fields: object) => JSON.stringify({ private: true, ...fields });

  const pnpm = makeProject({ "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n", "packages/ui/package.json": "{}" });
  assert.equal(refusesRootInstall("pnpm", pnpm), true);
  // In a package, -w would add to the root instead.
  assert.equal(refusesRootInstall("pnpm", join(pnpm, "packages", "ui")), false);
  assert.equal(refusesRootInstall("npm", pnpm), false);

  for (const [expected, files] of [
    [true, { "package.json": pkg({ workspaces: ["packages/*"] }), "yarn.lock": yarn1 }],
    [true, { "package.json": pkg({ workspaces: { packages: ["packages/*"] } }), "yarn.lock": yarn1 }],
    [true, { "package.json": pkg({ workspaces: ["packages/*"], packageManager: "yarn@1.22.22" }) }],
    [false, { "package.json": pkg({ workspaces: ["packages/*"] }), "yarn.lock": berry }],
    // A v1 lockfile left from before the move to Berry.
    [false, { "package.json": pkg({ workspaces: ["packages/*"], packageManager: "yarn@4.6.0" }), "yarn.lock": yarn1 }],
    [false, { "package.json": pkg({}), "yarn.lock": yarn1 }],
  ] as [boolean, Record<string, string>][]) {
    assert.equal(refusesRootInstall("yarn", makeProject(files)), expected, JSON.stringify(files));
  }
});

const hasZsh = spawnSync("zsh", ["-c", "true"]).status === 0;

test("installCommand: survives zsh with extendedglob, where an unquoted ^ is a glob", { skip: !hasZsh && "zsh is not installed" }, () => {
  // `pnpm` stands in for the package manager and prints what it was given.
  const run = (command: string) =>
    spawnSync("zsh", ["-f", "-c", `setopt extendedglob; pnpm() { print -rl -- "$@"; }; ${command}`], { encoding: "utf8" });
  const quoted = run(installCommand("pnpm", "@storybook/addon-mcp@^0.7.0"));
  assert.equal(quoted.status, 0, quoted.stderr);
  assert.equal(quoted.stdout, "add\n-D\n@storybook/addon-mcp@^0.7.0\n");
  // The failure the quotes prevent.
  assert.match(run("pnpm add -D @storybook/addon-mcp@^0.7.0").stderr, /no matches found/);
});

test("getInstalledAddonMcpVersion: reads the scoped package from node_modules", () => {
  const dir = makeProject({
    "node_modules/@storybook/addon-mcp/package.json": JSON.stringify({ name: "@storybook/addon-mcp", version: "10.6.0" }),
    "packages/ui/package.json": "{}",
  });
  assert.equal(getInstalledAddonMcpVersion(dir), "10.6.0");
  assert.equal(getInstalledAddonMcpVersion(join(dir, "packages", "ui")), "10.6.0");
});

test("addonMcpNeedsNewerStorybook: a lockstep addon-mcp newer than Storybook", () => {
  // Each lockstep release peers on Storybook at its own version or later.
  assert.equal(addonMcpNeedsNewerStorybook("10.6.0", "10.5.5"), true);
  assert.equal(addonMcpNeedsNewerStorybook("10.6.1", "10.6.0"), true);
  assert.equal(addonMcpNeedsNewerStorybook("10.6.0", "10.6.0-beta.3"), true);
  assert.equal(addonMcpNeedsNewerStorybook("10.6.0-alpha.4", "10.5.5"), true);
  assert.equal(addonMcpNeedsNewerStorybook("11.0.0-alpha.1", "10.6.0"), true);
});

test("addonMcpNeedsNewerStorybook: not for a matching or older addon, 0.7, or an unknown version", () => {
  assert.equal(addonMcpNeedsNewerStorybook("10.6.0", "10.6.0"), false);
  assert.equal(addonMcpNeedsNewerStorybook("10.6.0", "10.7.1"), false);
  assert.equal(addonMcpNeedsNewerStorybook("10.6.0-beta.3", "10.6.0"), false);
  assert.equal(addonMcpNeedsNewerStorybook("0.7.0", "10.5.5"), false);
  assert.equal(addonMcpNeedsNewerStorybook(null, "10.5.5"), false);
  assert.equal(addonMcpNeedsNewerStorybook("10.6.0", null), false);
});
