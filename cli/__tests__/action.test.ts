// Runs the drift-check action's Detect drift and Detect token drift scripts
// as its runner does: the `node << 'SCRIPT'` body from action/action.yml on
// node's stdin, in a working directory holding what Map components and
// Extract tokens write, with GITHUB_OUTPUT set and the step's env.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../version.js";
import { makeTempDir } from "./temp.js";

const ACTION = fileURLToPath(new URL("../../../action/action.yml", import.meta.url));

// The action prints its baseline commands with the storysync it builds,
// package.json's version, which run() passes as the step does.
// Regex-escape a literal, backslashes included.
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const AT_VERSION = escapeRe(`storysync@${VERSION}`);

// The heredoc of the step with this name. The run: block is indented eight
// spaces in the file, which YAML strips.
function script(step: string): string {
  const yml = readFileSync(ACTION, "utf8");
  const at = yml.indexOf(`    - name: ${step}\n`);
  assert.notEqual(at, -1, `action.yml has no step named ${step}`);
  const open = "node << 'SCRIPT'\n";
  const start = yml.indexOf(open, at) + open.length;
  const end = yml.indexOf("\n        SCRIPT\n", start);
  return yml.slice(start, end).split("\n").map((line) => line.replace(/^ {8}/, "")).join("\n");
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  outputs: Record<string, string>;
  report: string | null;
}

function run(step: string, report: string, files: Record<string, string>, env: Record<string, string>): Run {
  const dir = makeTempDir("storysync-action-");
  mkdirSync(join(dir, ".storysync"));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  const outputFile = join(dir, "github-output");
  writeFileSync(outputFile, "");
  const r = spawnSync(process.execPath, [], {
    cwd: dir,
    input: script(step),
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: outputFile, GITHUB_ACTION_PATH: dirname(ACTION), WORKING_DIRECTORY: ".", STORYSYNC_VERSION: VERSION, ...env },
  });
  const outputs: Record<string, string> = {};
  for (const m of readFileSync(outputFile, "utf8").matchAll(/^(\w+)<<STORYSYNC_EOF\n([\s\S]*?)\nSTORYSYNC_EOF$/gm)) outputs[m[1]] = m[2];
  let body: string | null = null;
  try {
    body = readFileSync(join(dir, report), "utf8");
  } catch {}
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, outputs, report: body };
}

// --- Detect drift ---

interface Component {
  name: string;
  title?: string;
  category?: string;
  variantProperties: { name: string; type: string; values: string[]; defaultValue: string }[];
  combinations: number;
  capped: boolean;
  error: null;
}

function component(title: string, props: number): Component {
  const parts = title.split("/");
  return {
    name: parts[parts.length - 1],
    title,
    category: parts.slice(0, -1).join("/") || undefined,
    variantProperties: Array.from({ length: props }, (_, i) => ({ name: `p${i}`, type: "VARIANT", values: ["a", "b"], defaultValue: "a" })),
    combinations: 2 ** props,
    capped: false,
    error: null,
  };
}

function mapJson(components: Component[]): string {
  const totalCombinations = components.reduce((sum, c) => sum + c.combinations, 0);
  return JSON.stringify({ components, summary: { total: components.length, mapped: components.length, failed: 0, capped: 0, totalCombinations } });
}

function detectDrift(baseline: string, current: Component[]): Run {
  return run("Detect drift", "storysync-drift.md", { ".storysync/baseline.json": baseline, "storysync-current.json": mapJson(current) }, {
    BASELINE_PATH: ".storysync/baseline.json",
    STORYBOOK_URL: "http://localhost:6006",
    COMPONENTS: "",
  });
}

const formsButton = withId(component("Forms/Button", 3));
const frozen = withId(component("Forms/Frozen", 1));
const navButton = withId(component("Nav/Button", 1));

test("action Detect drift: two components named Button are told apart", () => {
  // Keyed on the name, the last Button stood for both: an unchanged library
  // was drift on every run, which no new baseline could fix.
  const both = mapJson([formsButton, frozen, navButton]);
  const unchanged = detectDrift(both, [formsButton, frozen, navButton]);
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(unchanged.outputs.result, "false", unchanged.stdout);
  assert.match(unchanged.stdout, /No drift detected/);
  assert.doesNotMatch(unchanged.stdout, /::warning::/);

  // Storybook can list them in another order.
  const reordered = detectDrift(both, [navButton, frozen, formsButton]);
  assert.equal(reordered.outputs.result, "false", reordered.stdout);

  // With one of them gone, the other one used to stand in for it.
  const removed = detectDrift(both, [frozen, navButton]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(removed.outputs.result, "true", removed.stdout);
  assert.match(removed.report ?? "", /### Removed\n- \*\*Forms\/Button\*\*\n/);
  assert.doesNotMatch(removed.report ?? "", /### Changed|Nav\/Button/);

  // And a new one was reported as a change to the old one.
  const added = detectDrift(mapJson([formsButton, frozen]), [formsButton, frozen, navButton]);
  assert.equal(added.outputs.result, "true", added.stdout);
  assert.match(added.report ?? "", /### Added\n- \*\*Nav\/Button\*\* \(2 combinations\)\n/);
  assert.doesNotMatch(added.report ?? "", /### Changed|### Removed/);

  // A component with no variant properties is one combination, as map says.
  const single = detectDrift(mapJson([formsButton]), [formsButton, withId(component("Forms/Frozen", 0))]);
  assert.match(single.report ?? "", /### Added\n- \*\*Forms\/Frozen\*\* \(1 combination\)\n/);
});

test("action Detect drift: a changed component is reported under its title, one with no title under its ID, and one from an old baseline under its name", () => {
  const changed = detectDrift(mapJson([formsButton, navButton]), [formsButton, withId(component("Nav/Button", 2))]);
  assert.equal(changed.outputs.result, "true", changed.stdout);
  assert.match(changed.report ?? "", /### Changed\n- \*\*Nav\/Button\*\*: 1 → 2 props, 2 → 4 combinations\n\n/);

  const { title: _title, category: _category, ...untitled } = component("Button", 1);
  const grown = { ...untitled, variantProperties: component("Button", 2).variantProperties, combinations: 4 };
  const r = detectDrift(mapJson([withId(untitled, "button")]), [withId(grown, "button")]);
  assert.equal(r.outputs.result, "true", r.stdout);
  assert.match(r.report ?? "", /### Changed\n- \*\*button\*\*: 1 → 2 props, 2 → 4 combinations\n/);
  assert.doesNotMatch(r.report ?? "", /### Added|### Removed/);

  // A baseline from before IDs: its untitled component matched by name.
  const old = detectDrift(mapJson([untitled]), [grown]);
  assert.match(old.report ?? "", /### Changed\n- \*\*Button\*\*: 1 → 2 props, 2 → 4 combinations\n/);
  assert.doesNotMatch(old.report ?? "", /### Added|### Removed/);
});

test("action Detect drift: a baseline that is not map --json output fails with the command to recreate it", () => {
  // The first is what the printed command writes with Storybook down: under
  // --json, map's error goes to stdout, into the baseline.
  const notBaselines = [
    JSON.stringify({ error: "Error: Failed to connect to Storybook MCP at http://localhost:6006: fetch failed" }),
    JSON.stringify({ components: [] }),
    JSON.stringify({ summary: { total: 0 } }),
    JSON.stringify({ components: [{}], summary: { total: 1 } }),
    JSON.stringify([]),
    "null",
    "",
    "{",
  ];
  for (const baseline of notBaselines) {
    const r = detectDrift(baseline, [formsButton]);
    assert.equal(r.status, 1, `${baseline}: ${r.stdout}${r.stderr}`);
    assert.doesNotMatch(r.stderr, /TypeError|SyntaxError/, baseline);
    const errors = r.stdout.split("\n").filter((line) => line.startsWith("::error::"));
    assert.equal(errors.length, 1, `${baseline}: ${r.stdout}`);
    assert.match(errors[0], /^::error::The baseline at \.storysync\/baseline\.json \(relative to the repository root\) is not map --json output/);
    assert.ok(
      errors[0].includes(`Recreate it by running this in the repository root with Storybook running, then commit it: mkdir -p -- .storysync && npx storysync@${VERSION} map --storybook http://localhost:6006 --json > .storysync/baseline.json`),
      errors[0],
    );
    assert.equal(r.outputs.result, undefined, baseline);
    assert.equal(r.report, null, baseline);
  }

  const r = detectDrift(notBaselines[0], [formsButton]);
  assert.match(r.stdout, /is not map --json output \(it holds an error: Failed to connect to Storybook MCP at http:\/\/localhost:6006: fetch failed\)\. Recreate/);
});

/** `c` as map --json writes it now: with its Storybook ID, from the title as Storybook makes one. */
function withId(c: Component, id = (c.title ?? c.name).toLowerCase().replace(/[^a-z0-9]+/g, "-")): Component & { id: string } {
  return { id, ...c };
}

/**
 * The workflow commands a runner reads from a step's log, as it does: each
 * line starting, after its indentation, with ::, except those between
 * ::stop-commands::<token> and ::<token>::.
 */
function workflowCommands(stdout: string): string[] {
  const commands: string[] = [];
  let stopped: string | null = null;
  for (const line of stdout.split(/\r?\n/).map((l) => l.trimStart())) {
    if (stopped) {
      if (line === `::${stopped}::`) stopped = null;
      continue;
    }
    const stop = /^::stop-commands::(.+)$/.exec(line);
    if (stop) stopped = stop[1];
    else if (line.startsWith("::")) commands.push(line);
  }
  return commands;
}

test("action Detect drift: a title with a line of :: in it is logged in the report, not run as a workflow command", () => {
  // A story file's title is the PR's to write, and a line of the report
  // starting with :: was read as a command to the runner.
  const forged = withId(component("Forms/Button\n::error::forged", 1), "forms-forged");
  const r = detectDrift(mapJson([formsButton]), [formsButton, forged]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\n::error::forged\*\*/);
  assert.deepEqual(workflowCommands(r.stdout).filter((c) => c.includes("forged")), []);
  // Two reports' tokens aren't the same, so none can be guessed from another.
  const again = detectDrift(mapJson([formsButton]), [formsButton, forged]);
  const token = (out: string) => /::stop-commands::(.+)/.exec(out)?.[1];
  assert.ok(token(r.stdout) && token(again.stdout) && token(r.stdout) !== token(again.stdout));
});

test("action Detect drift: two components of one name and no title are told apart by their IDs", () => {
  // A shadcn registry's Sonner stories document Toaster, under both
  // ui/base/Sonner and ui/radix/Sonner. Keyed by title, then name, both were
  // "Toaster": the check failed on every baseline map --json wrote, and its
  // advice, to write the baseline again, wrote the same one.
  const { title: _t1, category: _c1, ...toaster } = component("Toaster", 1);
  const base = withId(toaster, "ui-base-sonner");
  const radix = withId(toaster, "ui-radix-sonner");
  const both = mapJson([base, radix]);
  const unchanged = detectDrift(both, [base, radix]);
  assert.equal(unchanged.status, 0, unchanged.stdout + unchanged.stderr);
  assert.equal(unchanged.outputs.result, "false", unchanged.stdout);
  assert.doesNotMatch(unchanged.stdout, /::warning::|::error::/);

  const grown = { ...radix, variantProperties: component("x", 2).variantProperties, combinations: 4 };
  const changed = detectDrift(both, [base, grown]);
  assert.equal(changed.outputs.result, "true", changed.stdout);
  assert.match(changed.report ?? "", /### Changed\n- \*\*ui-radix-sonner\*\*: 1 → 2 props, 2 → 4 combinations\n\n/);
  assert.doesNotMatch(changed.report ?? "", /### Added|### Removed|ui-base-sonner/);
});

test("action Detect drift: a baseline from before IDs is matched by title, with a warning to recreate it", () => {
  // storysync 0.3.0 wrote no IDs, and titles rebuilt from them: "UI Base/
  // Button" for Storybook's ui/base/Button. Matched by title as written,
  // every component was removed and added again.
  const old = [component("UI Base/Button", 2), component("UI Radix/Button", 1), component("Forms/Frozen", 1)];
  const now = [
    withId(component("ui/base/Button", 2)),
    withId(component("ui/radix/Button", 1)),
    withId(component("Forms/Frozen", 1)),
  ];
  const r = detectDrift(mapJson(old), now);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.outputs.result, "false", r.stdout);
  const warnings = r.stdout.split("\n").filter((line) => line.startsWith("::warning::"));
  assert.equal(warnings.length, 1, r.stdout);
  assert.match(warnings[0], /^::warning::The baseline at \.storysync\/baseline\.json \(relative to the repository root\) was written before map --json recorded each component's Storybook ID, so its components were matched by title\. Recreate it by running this in the repository root/);

  // A real change still shows, under the new title.
  const changed = detectDrift(mapJson(old), [withId(component("ui/base/Button", 3)), now[1], now[2]]);
  assert.equal(changed.outputs.result, "true", changed.stdout);
  assert.match(changed.report ?? "", /### Changed\n- \*\*ui\/base\/Button\*\*: 2 → 3 props, 4 → 8 combinations\n\n/);
  assert.doesNotMatch(changed.report ?? "", /### Added|### Removed/);

  // The untitled components of one name such a baseline holds can't be
  // matched: they are reported as removed and added, never paired by guess.
  // map --json now gives them Storybook's titles, but the name is still
  // Toaster, the story's component, on both.
  const { title: _t, category: _c, ...toaster } = component("Toaster", 1);
  const sonners = ["ui/base/Sonner", "ui/radix/Sonner"].map((title) => ({ ...withId(component(title, 1)), name: "Toaster" }));
  const untitled = detectDrift(mapJson([toaster, toaster]), sonners);
  assert.equal(untitled.status, 0, untitled.stdout + untitled.stderr);
  assert.equal(untitled.outputs.result, "true", untitled.stdout);
  assert.equal(untitled.report?.match(/^### Added\n((?:- .*\n)*)/m)?.[1], "- **ui/base/Sonner** (2 combinations)\n- **ui/radix/Sonner** (2 combinations)\n");
  assert.equal(untitled.report?.match(/^### Removed\n((?:- .*\n)*)/m)?.[1], "- **Toaster**\n- **Toaster**\n");
  assert.doesNotMatch(untitled.report ?? "", /### Changed/);
  assert.match(untitled.stdout, /::warning::The baseline at .* was written before map --json recorded/);

  // Nor is one untitled Toaster paired with either of two.
  const one = detectDrift(mapJson([toaster]), sonners);
  assert.equal(one.report?.match(/^### Added\n((?:- .*\n)*)/m)?.[1], "- **ui/base/Sonner** (2 combinations)\n- **ui/radix/Sonner** (2 combinations)\n");
  assert.equal(one.report?.match(/^### Removed\n((?:- .*\n)*)/m)?.[1], "- **Toaster**\n");
  assert.doesNotMatch(one.report ?? "", /### Changed/);

  // Nor either of two with the one left.
  const left = detectDrift(mapJson([toaster, toaster]), sonners.slice(0, 1));
  assert.equal(left.report?.match(/^### Added\n((?:- .*\n)*)/m)?.[1], "- **ui/base/Sonner** (2 combinations)\n");
  assert.equal(left.report?.match(/^### Removed\n((?:- .*\n)*)/m)?.[1], "- **Toaster**\n- **Toaster**\n");

  // But the one untitled Toaster is the one Toaster now.
  const single = detectDrift(mapJson([toaster]), sonners.slice(0, 1));
  assert.equal(single.outputs.result, "false", single.stdout);

  // A component 0.3.0 would have titled, its ID ending in its name, is not
  // the untitled one of its name: that one's gone, and Forms/Button is new.
  const { title: _t2, category: _c2, ...loose } = component("Button", 1);
  const misattributed = detectDrift(mapJson([loose, component("Nav/Button", 1)]), [withId(component("Forms/Button", 3)), navButton]);
  assert.equal(misattributed.report?.match(/^### Added\n((?:- .*\n)*)/m)?.[1], "- **Forms/Button** (8 combinations)\n");
  assert.equal(misattributed.report?.match(/^### Removed\n((?:- .*\n)*)/m)?.[1], "- **Button**\n");
  assert.doesNotMatch(misattributed.report ?? "", /### Changed/);
});

test("action Detect drift: with IDs on both sides, a title is compared as its letters and digits", () => {
  const button = withId(component("ui/base/Button", 1));
  // Storybook's index unread, so the title was rebuilt: the same component.
  const rebuilt = detectDrift(mapJson([button]), [{ ...button, title: "UI Base/Button", category: "UI Base" }]);
  assert.equal(rebuilt.outputs.result, "false", rebuilt.stdout);

  // Moved to another folder under the same ID: a change, said as one.
  const moved = detectDrift(mapJson([button]), [{ ...button, title: "ui/legacy/Button", category: "ui/legacy" }]);
  assert.equal(moved.outputs.result, "true", moved.stdout);
  assert.match(moved.report ?? "", /### Changed\n- \*\*ui\/legacy\/Button\*\*: 1 → 1 props, 2 → 2 combinations, was ui\/base\/Button\n/);

  // A new ID is another component, whatever its name: not paired by guess.
  const renamed = detectDrift(mapJson([button]), [withId(component("ui/core/Button", 1))]);
  assert.match(renamed.report ?? "", /### Added\n- \*\*ui\/core\/Button\*\* \(2 combinations\)\n\n### Removed\n- \*\*ui\/base\/Button\*\*\n/);
  assert.doesNotMatch(renamed.report ?? "", /### Changed/);
});

test("action Detect drift: a change the counts don't show says what it was", () => {
  // A 0.3.0 baseline lists values as the type declares them, where map now
  // puts the default first: "1 → 1 props, 3 → 3 combinations" said nothing.
  const size = (values: string[], defaultValue: string, extra: object = {}) =>
    withId({ ...component("ui/Button", 0), variantProperties: [{ name: "size", type: "VARIANT", values, defaultValue, ...extra }], combinations: values.length });
  const reordered = detectDrift(mapJson([size(["sm", "md", "lg"], "md")]), [size(["md", "sm", "lg"], "md")]);
  assert.equal(reordered.outputs.result, "true", reordered.stdout);
  assert.match(reordered.report ?? "", /### Changed\n- \*\*ui\/Button\*\*: 1 → 1 props, 3 → 3 combinations \(size's values reordered\)\n\n/);

  const defaulted = detectDrift(mapJson([size(["md", "sm", "lg"], "md")]), [size(["sm", "md", "lg"], "sm", { defaultAssumed: true })]);
  assert.match(defaulted.report ?? "", /3 → 3 combinations \(size's values reordered; size's default md → sm; size's default is now assumed, since the docs give none\)\n/);

  const swapped = detectDrift(mapJson([size(["sm", "md"], "sm")]), [size(["sm", "xl"], "sm")]);
  assert.match(swapped.report ?? "", /2 → 2 combinations \(size adds xl; size drops md\)\n/);

  // Where the counts differ they say it, as before.
  const grown = detectDrift(mapJson([size(["sm", "md"], "sm")]), [size(["sm", "md", "lg"], "sm")]);
  assert.match(grown.report ?? "", /: 1 → 1 props, 2 → 3 combinations\n/);
});

test("action Detect drift: a prop map leaves out is a change to its properties, said with why, and its record alone is none", () => {
  // The snap the push was measured into left out p2 (behavior only).
  const before = withId(component("ui/Drawer", 3));
  const after = { ...withId(component("ui/Drawer", 2)), excludedProps: [{ name: "p2", reason: "no-op" }] };
  const r = detectDrift(mapJson([before]), [after]);
  assert.equal(r.outputs.result, "true", r.stdout);
  assert.match(r.report ?? "", /### Changed\n- \*\*ui\/Drawer\*\*: 3 → 2 props, 8 → 4 combinations \(p2 left out \(every value measured the same\)\)\n/);
  // A baseline written with the same exclusions, or before they were recorded, is no drift.
  assert.equal(detectDrift(mapJson([after]), [after]).outputs.result, "false");
  assert.equal(detectDrift(mapJson([withId(component("ui/Drawer", 2))]), [after]).outputs.result, "false");
});

test("action Detect drift: says once when map couldn't see the stories' argTypes, and where to point it", () => {
  const current = JSON.stringify({ ...JSON.parse(mapJson([formsButton])), props: { snap: null, argTypesUnseen: ["forms-button"] } });
  const r = run("Detect drift", "storysync-drift.md", { ".storysync/baseline.json": mapJson([formsButton]), "storysync-current.json": current }, {
    BASELINE_PATH: ".storysync/baseline.json", STORYBOOK_URL: "http://localhost:6006", COMPONENTS: "", SNAP_DIR: ".storysync/snaps",
  });
  assert.equal(r.outputs.result, "false", r.stdout);
  assert.match(r.stdout, /::notice::storysync map couldn't see the argTypes of 1 component \(forms-button\): there is no snap at \.storysync\/snaps\/styles\.json\. Commit the snap the push was measured into, or point snap_dir at it\./);
});

test("action Detect drift: two components with one key, on either side, fail rather than one hiding the other", () => {
  // A baseline with IDs that repeats one, as only a hand edit could.
  const button = withId(component("Forms/Button", 1));
  const old = detectDrift(mapJson([button, { ...button, title: "Nav/Button" }]), [button]);
  assert.equal(old.status, 1, old.stdout + old.stderr);
  const oldErrors = old.stdout.split("\n").filter((line) => line.startsWith("::error::"));
  assert.equal(oldErrors.length, 1, old.stdout);
  assert.match(oldErrors[0], /^::error::The baseline at \.storysync\/baseline\.json \(relative to the repository root\) has more than one component keyed "forms-button", so they can't be told apart\. Recreate it by /);
  assert.equal(old.outputs.result, undefined);

  // Current map output with two untitled Buttons and no IDs, as no map
  // --json writes any more.
  const { title: _t1, category: _c1, ...untitled } = component("Button", 1);
  const cur = detectDrift(mapJson([untitled]), [untitled, untitled]);
  assert.equal(cur.status, 1, cur.stdout + cur.stderr);
  assert.match(cur.stdout, /::error::storysync map returned more than one component keyed "Button", so their drift can't be checked\./);
  assert.equal(cur.outputs.result, undefined);
  assert.equal(cur.report, null);
});

/** The run: block of a step that runs a shell script, as its runner gets it. */
function shellStep(step: string): string {
  const yml = readFileSync(ACTION, "utf8");
  const at = yml.indexOf(`    - name: ${step}\n`);
  assert.notEqual(at, -1, `action.yml has no step named ${step}`);
  const open = "      run: |\n";
  const lines = yml.slice(yml.indexOf(open, at) + open.length).split("\n");
  const end = lines.findIndex((line) => line.trim() && !line.startsWith("        "));
  return lines.slice(0, end).map((line) => line.replace(/^ {8}/, "")).join("\n");
}

test("action Create or update issue: files only the reports this run's drift steps wrote", () => {
  // With the issue step run after a failed step, Detect drift can have been
  // skipped, after Map components failed, and a report an earlier run of the
  // action in this job left would be filed as this run's.
  const dir = makeTempDir("storysync-action-");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(dir, "storysync-token-drift.md"), "## Token drift\n");
  writeFileSync(join(dir, "storysync-drift.md"), "## Stale component drift\n");
  const file = (componentDrift: string) => {
    const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", shellStep("Create or update issue")], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_ACTION_PATH: dirname(ACTION), TOKEN_DRIFT: "true", COMPONENT_DRIFT: componentDrift },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return readFileSync(join(dir, "storysync-combined-drift.md"), "utf8");
  };
  assert.equal(file(""), "## Token drift\n\n");
  assert.equal(file("true"), "## Token drift\n## Stale component drift\n");
});

const hasJq = spawnSync("jq", ["--version"]).status === 0;

test("action Create or update issue: each project has its own issue, and an earlier release's is kept", { skip: !hasJq && "jq is not installed" }, () => {
  // Found by its label alone, the first project's issue had its report
  // replaced by the next one's.
  const root = makeTempDir("storysync-action-");
  mkdirSync(join(root, "bin"));
  // gh, on issues in a file: list applies --jq to each open one's number,
  // title and body, newest first, as gh does.
  writeFileSync(join(root, "bin", "gh"), `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const [noun, verb, ...args] = process.argv.slice(2);
if (noun !== "issue") process.exit(0);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const issues = JSON.parse(readFileSync(process.env.ISSUES, "utf8"));
if (verb === "list") {
  const r = spawnSync("jq", ["-r", flag("--jq")], { input: JSON.stringify([...issues].reverse()), encoding: "utf8" });
  process.stderr.write(r.stderr);
  process.stdout.write(r.stdout.replace(/^null$/m, "")); // As gh prints null.
  process.exit(r.status);
}
const file = flag("--body-file");
const body = readFileSync(file === "-" ? 0 : file, "utf8");
if (verb === "create") issues.push({ number: issues.length + 1, title: flag("--title"), body });
else Object.assign(issues[Number(args[0]) - 1], { body }, flag("--title") ? { title: flag("--title") } : {});
writeFileSync(process.env.ISSUES, JSON.stringify(issues));
`, { mode: 0o755 });
  const store = join(root, "issues.json");
  type Issue = { title: string; body: string };
  const issues = () => JSON.parse(readFileSync(store, "utf8")) as Issue[];
  const start = (...open: Issue[]) => writeFileSync(store, JSON.stringify(open.map((issue, i) => ({ number: i + 1, ...issue }))));
  const file = (workingDirectory: string, report: string) => {
    const cwd = join(root, workingDirectory);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "storysync-drift.md"), `${report}\n`);
    const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", shellStep("Create or update issue")], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, ISSUES: store, GITHUB_ACTION_PATH: dirname(ACTION),
        WORKING_DIRECTORY: workingDirectory, TOKEN_DRIFT: "", COMPONENT_DRIFT: "true",
      },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  const shown = () => issues().map(({ title, body }) => [title, body.match(/\S+ drift$/m)?.[0]]);

  start();
  file("packages/a", "a-Button drift");
  file("packages/b", "b-Button drift");
  file("./packages/a/", "a-Card drift");
  file(".", "root drift");
  file("packages/b", "b-Card drift");
  assert.deepEqual(shown(), [
    ["storysync: drift detected in packages/a", "a-Card drift"],
    ["storysync: drift detected in packages/b", "b-Card drift"],
    ["storysync: drift detected", "root drift"],
  ]);
  assert.match(issues()[0].body, /^Project: `packages\/a`$/m);

  // Renamed by someone, it is still the project's, and keeps its name.
  start({ ...issues()[0], title: "Button is out of date" }, issues()[2]);
  file("packages/a", "a-Input drift");
  assert.deepEqual(shown(), [["Button is out of date", "a-Input drift"], ["storysync: drift detected", "root drift"]]);

  // An earlier release's issue names no project: the first to drift takes
  // it over, the only one there is in most repositories.
  const legacy = { title: "storysync: drift detected", body: "old drift\n" };
  start(legacy);
  file(".", "root drift");
  assert.deepEqual(shown(), [["storysync: drift detected", "root drift"]]);
  start(legacy);
  file("packages/a", "a-Button drift");
  file(".", "root drift");
  assert.deepEqual(shown(), [["storysync: drift detected in packages/a", "a-Button drift"], ["storysync: drift detected", "root drift"]]);

  // Renamed since, it is known by how each release's report starts, and
  // keeps its name. An issue someone labeled themselves is left alone, one
  // whose heading only starts as a report's does included.
  for (const heading of ["## Token drift", "## Storybook to Figma drift detected"]) {
    const own = { title: "Watch for drift", body: `${heading} policy\n\nour-own drift\n` };
    // GitHub's editor saves CRLF line endings.
    for (const eol of ["\n", "\r\n"]) {
      start(own, { title: "Button is out of date", body: `${heading}\n\nold drift\n`.replaceAll("\n", eol) });
      file("packages/a", "a-Button drift");
      file(".", "root drift");
      assert.deepEqual(shown(), [
        ["Watch for drift", "our-own drift"], ["Button is out of date", "a-Button drift"], ["storysync: drift detected", "root drift"],
      ], heading);
    }
  }

  // A directory's name is only ever text, to the shell, jq and the issue.
  start();
  const odd = `it's "$(touch pwned)" --> \\(1)`;
  file(odd, "odd drift");
  file(odd, "odd-again drift");
  assert.deepEqual(shown(), [[`storysync: drift detected in ${odd}`, "odd-again drift"]]);
  assert.equal(existsSync(join(root, odd, "pwned")), false);
  assert.doesNotMatch(issues()[0].body.split("\n").at(-2) ?? "", /-->.*-->/);
});

test("action: an issue is still filed for drift found before a step that failed", () => {
  // Detect drift fails on a baseline that isn't map --json output. Without a
  // status function, the issue step was skipped with it, and the token drift
  // found before never reached an issue.
  const yml = readFileSync(ACTION, "utf8");
  const step = yml.slice(yml.indexOf("    - name: Create or update issue\n"));
  const condition = step.match(/^ {6}if: (.+)$/m)?.[1] ?? "";
  assert.match(condition, /!cancelled\(\)|always\(\)/, condition);
  assert.match(condition, /steps\.token-drift\.outputs\.result == 'true'/);
});

// --- Detect token drift ---

interface Collection {
  category: string;
  tokens: { name: string; value: string }[];
}

function tokensJson(collections: Collection[]): string {
  return JSON.stringify({ version: 1, source: "theme", sourcePath: "src/theme.ts", collections, warnings: [] });
}

function detectTokenDrift(baseline: string, current: Collection[]): Run {
  return run("Detect token drift", "storysync-token-drift.md", { ".storysync/tokens-baseline.json": baseline, "storysync-tokens-current.json": tokensJson(current) }, {
    TOKEN_BASELINE_PATH: ".storysync/tokens-baseline.json",
    TOKEN_SOURCE: "auto",
  });
}

// A theme file's fontSizes and fontWeights are both typography.
const colors = { category: "colors", tokens: [{ name: "primary", value: "#0000ff" }] };
const fontSizes = { category: "typography", tokens: [{ name: "sm", value: "14px" }, { name: "md", value: "16px" }] };
const fontWeights = { category: "typography", tokens: [{ name: "regular", value: "400" }, { name: "bold", value: "700" }] };

test("action Detect token drift: every collection of a category is compared, not only the last", () => {
  const baseline = tokensJson([colors, fontSizes, fontWeights]);
  const unchanged = detectTokenDrift(baseline, [colors, fontSizes, fontWeights]);
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(unchanged.outputs.result, "false", unchanged.stdout);

  // fontSizes was hidden behind fontWeights on both sides.
  const resized = { category: "typography", tokens: [{ name: "sm", value: "99px" }, { name: "md", value: "16px" }] };
  const changed = detectTokenDrift(baseline, [colors, resized, fontWeights]);
  assert.equal(changed.outputs.result, "true", changed.stdout);
  assert.match(changed.report ?? "", /### Changed collections\n- \*\*typography\*\*: 0 added, 1 changed\n/);
  assert.doesNotMatch(changed.report ?? "", /### Removed tokens|### New collections/);

  // With fontWeights gone, sm and md were reported as added.
  const dropped = detectTokenDrift(baseline, [colors, fontSizes]);
  assert.equal(dropped.outputs.result, "true", dropped.stdout);
  assert.match(dropped.report ?? "", /### Removed tokens\n- \*\*typography\*\*: 2 token\(s\) removed\n/);
  assert.doesNotMatch(dropped.report ?? "", /### Changed collections|### New collections/);

  // Moved from one collection of the category to another is no change.
  const merged = detectTokenDrift(baseline, [colors, { category: "typography", tokens: [...fontSizes.tokens, ...fontWeights.tokens] }]);
  assert.equal(merged.outputs.result, "false", merged.stdout);
});

test("action Detect token drift: a radius DEFAULT that repeats a step is no drift, as in tokens --check", () => {
  // A baseline from before extraction left it out holds one. The action
  // compared tokens with its own code, and failed CI on "1 token(s) removed".
  const lg = { name: "lg", value: "10px" };
  const old = (value: string) => tokensJson([{ category: "radius", tokens: [{ name: "DEFAULT", value }, lg] }]);
  const current = [{ category: "radius", tokens: [lg] }];
  const repeated = detectTokenDrift(old("10px"), current);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(repeated.outputs.result, "false", repeated.stdout);

  // One with a value of its own is a token that's gone.
  const own = detectTokenDrift(old("12px"), current);
  assert.match(own.report ?? "", /### Removed tokens\n- \*\*radius\*\*: 1 token\(s\) removed\n/);
});

test("action Detect token drift: the report tells new collections from changed ones, in the extraction's order", () => {
  const dark = (value: string, bg: string) => ({ category: "colors", tokens: [{ name: "background", value, dark: { value: bg } }] });
  const json = (collections: unknown[]) => JSON.stringify({ source: "css", sourcePath: "app/globals.css", modes: ["Light", "Dark"], collections, warnings: [] });
  const radius = { category: "radius", tokens: [{ name: "lg", value: "10px" }] };
  // Typography only gains a token and colors only changes one, in both
  // themes: listed as the extraction has them, not additions first.
  const r = run("Detect token drift", "storysync-token-drift.md", {
    ".storysync/tokens-baseline.json": json([{ category: "typography", tokens: [fontSizes.tokens[0]] }, dark("#ffffff", "#0a0a0a")]),
    "storysync-tokens-current.json": json([dark("#fafafa", "#000000"), radius, fontSizes]),
  }, { TOKEN_BASELINE_PATH: ".storysync/tokens-baseline.json", TOKEN_SOURCE: "auto" });
  assert.equal(r.outputs.result, "true", r.stdout + r.stderr);
  assert.equal(r.report, "## Token drift\n\n### New collections\n- **radius** (1 tokens)\n\n### Changed collections\n- **colors**: 0 added, 1 changed, 1 changed in the dark theme\n- **typography**: 1 added, 0 changed\n\n");
});

test("action Detect token drift: a category with a line of :: in it is logged in the report, not run as a workflow command", () => {
  const forged = { category: "colors\n::error::forged", tokens: [{ name: "x", value: "#000000" }] };
  const r = detectTokenDrift(tokensJson([colors]), [colors, forged]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\n::error::forged\*\*/);
  assert.deepEqual(workflowCommands(r.stdout).filter((c) => c.includes("forged")), []);
});

test("action Detect token drift: a token baseline that is not tokens --json output fails with the command to recreate it", () => {
  const notBaselines = [
    JSON.stringify({ error: "Error: Could not read src/theme.ts" }),
    JSON.stringify({ drift: false }),
    JSON.stringify({ collections: [{ category: "colors" }] }),
    JSON.stringify({ collections: [{ category: "colors", tokens: [{ name: "primary" }] }] }),
    "null",
    "",
  ];
  for (const baseline of notBaselines) {
    const r = detectTokenDrift(baseline, [colors]);
    assert.equal(r.status, 1, `${baseline}: ${r.stdout}${r.stderr}`);
    assert.doesNotMatch(r.stderr, /TypeError|SyntaxError/, baseline);
    const errors = r.stdout.split("\n").filter((line) => line.startsWith("::error::"));
    assert.equal(errors.length, 1, `${baseline}: ${r.stdout}`);
    assert.match(errors[0], /^::error::The token baseline at \.storysync\/tokens-baseline\.json \(relative to the repository root\) is not tokens --json output/);
    assert.ok(
      errors[0].includes(`Recreate it by running this in the repository root, then commit it: mkdir -p -- .storysync && npx storysync@${VERSION} tokens --json > .storysync/tokens-baseline.json`),
      errors[0],
    );
    assert.equal(r.outputs.result, undefined, baseline);
    assert.equal(r.report, null, baseline);
  }

  const r = detectTokenDrift(notBaselines[0], [colors]);
  assert.match(r.stdout, /is not tokens --json output \(it holds an error: Could not read src\/theme\.ts\)\. Recreate/);
});

test("action Detect token drift: tokens' warnings are logged, and listed in the report, when tokens were found too", () => {
  // They reached the report only when no tokens were found, so an
  // uncategorized radius or an unresolved var() was never seen in CI.
  const warned = (collections: Collection[]) => JSON.stringify({ source: "css", sourcePath: "app/globals.css", collections, warnings: ["Unresolved: typography font/sans = var(--font-sans) (--font-sans is set only in terms of itself)"] });
  const baseline = tokensJson([colors]);
  const files = (current: Collection[]) => ({ ".storysync/tokens-baseline.json": baseline, "storysync-tokens-current.json": warned(current) });
  const env = { TOKEN_BASELINE_PATH: ".storysync/tokens-baseline.json", TOKEN_SOURCE: "auto" };

  const clean = run("Detect token drift", "storysync-token-drift.md", files([colors]), env);
  assert.equal(clean.outputs.result, "false", clean.stdout);
  assert.match(clean.stdout, /^storysync tokens: Unresolved: typography font\/sans = var\(--font-sans\)/m);

  const drifted = run("Detect token drift", "storysync-token-drift.md", files([colors, fontSizes]), env);
  assert.equal(drifted.outputs.result, "true", drifted.stdout);
  assert.match(drifted.report ?? "", /### Warnings\n- Unresolved: typography font\/sans = var\(--font-sans\) \(--font-sans is set only in terms of itself\)\n/);
});

test("action Detect token drift: drift that only adds tokens says a newer storysync may read more", () => {
  // A 0.3.0 baseline of shadcn/ui v4 lists no radius, which this storysync
  // reads; only the CLI said why, so the Action's fail_on_drift went red
  // with "If they're intended".
  const baseline = tokensJson([colors]);
  const upgraded = detectTokenDrift(baseline, [colors, fontSizes]);
  assert.equal(upgraded.outputs.result, "true", upgraded.stdout);
  assert.match(upgraded.outputs.error ?? "", /Detect token drift lists the changes\. If the tokens are new, or this storysync reads tokens the one that wrote the baseline didn't, update the baseline by running this in /);
  assert.match(upgraded.report ?? "", new RegExp(String.raw`\nEvery change is an added token\. If the tokens are new, or this storysync reads tokens the one that wrote the baseline didn't, update the baseline by running this in .*` + AT_VERSION));

  // Added to a collection the baseline has counts too.
  const grown = detectTokenDrift(tokensJson([colors, { category: "typography", tokens: [fontSizes.tokens[0]] }]), [colors, fontSizes]);
  assert.match(grown.outputs.error ?? "", /If the tokens are new, or this storysync reads/);

  // A changed or removed token is no upgrade.
  for (const current of [[colors, { category: "typography", tokens: [{ name: "sm", value: "99px" }, fontSizes.tokens[1]] }], []]) {
    const r = detectTokenDrift(tokensJson([colors, fontSizes]), current);
    assert.equal(r.outputs.result, "true", r.stdout);
    assert.match(r.outputs.error ?? "", /Detect token drift lists the changes\. If they're intended, update the baseline by/);
    assert.doesNotMatch(r.report ?? "", /Every change is an added token/);
  }
});

test("action Detect token drift: a warning is one line in the log, and the report lists twenty", () => {
  // A multi-line CSS value put raw newlines in the log, where a line
  // starting :: is a workflow command, and an issue body holds 65,536
  // characters.
  const warnings = [
    "Resolved CSS variable references from app/globals.css",
    "Uncategorized: --ease-out: cubic-bezier(\n::warning::0.2, 0, 0, 1\n  )",
    ...Array.from({ length: 24 }, (_, i) => `Uncategorized: --z-${i}: ${i}`),
  ];
  const current = JSON.stringify({ source: "css", sourcePath: "app/globals.css", collections: [colors, fontSizes], warnings });
  const r = run("Detect token drift", "storysync-token-drift.md", { ".storysync/tokens-baseline.json": tokensJson([colors]), "storysync-tokens-current.json": current }, {
    TOKEN_BASELINE_PATH: ".storysync/tokens-baseline.json",
    TOKEN_SOURCE: "auto",
  });
  assert.equal(r.outputs.result, "true", r.stdout);
  assert.match(r.stdout, /^storysync tokens: Uncategorized: --ease-out: cubic-bezier\( ::warning::0\.2, 0, 0, 1 \)$/m);
  assert.doesNotMatch(r.stdout, /^::warning::0\.2/m);
  assert.match(r.stdout, /^storysync tokens: Resolved CSS variable references from app\/globals\.css$/m);
  assert.match(r.stdout, /^storysync tokens: Uncategorized: --z-23: 23$/m);

  const listed = (r.report ?? "").split("### Warnings\n")[1] ?? "";
  assert.doesNotMatch(listed, /Resolved CSS variable references/);
  assert.equal(listed.split("\n").filter((line) => line.startsWith("- Uncategorized: ")).length, 20);
  assert.match(listed, /^- and 5 more, in the Detect token drift log$/m);
});

// --- Both ---

test("action: the command a missing baseline prints makes a directory whose name starts with a dash", () => {
  // Without `--`, mkdir read "-x" as its options and failed, so the command
  // never wrote the baseline.
  const steps: { step: string; report: string; path: string; files: Record<string, string>; env: Record<string, string> }[] = [
    { step: "Detect drift", report: "storysync-drift.md", path: "-x/baseline.json", files: { "storysync-current.json": mapJson([formsButton]) }, env: { BASELINE_PATH: "-x/baseline.json", STORYBOOK_URL: "http://localhost:6006", COMPONENTS: "" } },
    { step: "Detect token drift", report: "storysync-token-drift.md", path: "-x/tokens.json", files: { "storysync-tokens-current.json": tokensJson([colors]) }, env: { TOKEN_BASELINE_PATH: "-x/tokens.json", TOKEN_SOURCE: "auto" } },
  ];
  for (const { step, report, path, files, env } of steps) {
    const r = run(step, report, files, env);
    assert.equal(r.outputs.result, "new", r.stdout);
    const command = r.stdout.match(/then commit it: (.+?) \(the action's/)?.[1];
    assert.match(command ?? "", new RegExp(`^mkdir -p -- -x && npx ${AT_VERSION} `), r.stdout);

    // Run as printed, with an npx that echoes what it was asked to run.
    const dir = makeTempDir("storysync-action-");
    const created = spawnSync("sh", ["-c", `npx() { echo "$*"; }; ${command}`], { cwd: dir, encoding: "utf8" });
    assert.equal(created.status, 0, created.stderr);
    assert.match(readFileSync(join(dir, path), "utf8"), new RegExp(`^${AT_VERSION} (map|tokens) .*--json\n$`));
  }
});

// --- Dark values in Detect token drift ---

test("action Detect token drift: a changed dark value is drift against a baseline that has modes, and an earlier one's says it went unchecked", () => {
  // Compared on value alone, a dark theme that changed passed CI.
  const dark = (bg: string) => ({ category: "colors", tokens: [{ name: "background", value: "#ffffff", dark: { value: bg } }, { name: "muted", value: "#f5f5f5" }] });
  const withModes = (collections: unknown[]) => JSON.stringify({ source: "css", sourcePath: "app/globals.css", modes: ["Light", "Dark"], collections, warnings: [] });
  const files = (baseline: string, current: unknown[]) => ({ ".storysync/tokens-baseline.json": baseline, "storysync-tokens-current.json": withModes(current) });
  const env = { TOKEN_BASELINE_PATH: ".storysync/tokens-baseline.json", TOKEN_SOURCE: "auto" };

  const same = run("Detect token drift", "storysync-token-drift.md", files(withModes([dark("#0a0a0a")]), [dark("#0a0a0a")]), env);
  assert.equal(same.outputs.result, "false", same.stdout);

  const changed = run("Detect token drift", "storysync-token-drift.md", files(withModes([dark("#0a0a0a")]), [dark("#000000")]), env);
  assert.equal(changed.outputs.result, "true", changed.stdout);
  assert.match(changed.report ?? "", /### Changed collections\n- \*\*colors\*\*: 0 added, 0 changed, 1 changed in the dark theme\n/);
  assert.match(changed.outputs.error ?? "", /If they're intended/);

  // Written by a storysync that didn't read the dark theme: no modes, no dark values.
  const old = JSON.stringify({ source: "css", sourcePath: "app/globals.css", collections: [{ category: "colors", tokens: [{ name: "background", value: "#ffffff" }, { name: "muted", value: "#f5f5f5" }] }], warnings: [] });
  const unchecked = run("Detect token drift", "storysync-token-drift.md", files(old, [dark("#000000")]), env);
  assert.equal(unchecked.outputs.result, "false", unchecked.stdout);
  assert.match(unchecked.stdout, /^::notice::The token baseline at \.storysync\/tokens-baseline\.json \(relative to the repository root\) was written by a storysync that didn't read the dark theme, so the tokens' dark values weren't compared\. Recreate it by running this in the repository root/m);

  // A dark value without one is no baseline.
  const broken = run("Detect token drift", "storysync-token-drift.md", files(withModes([{ category: "colors", tokens: [{ name: "background", value: "#ffffff", dark: {} }] }]), [dark("#000000")]), env);
  assert.equal(broken.status, 1, broken.stdout);
  assert.match(broken.stdout, /::error::The token baseline at .* is not tokens --json output/);
});

// --- Package manager, Setup Bun and Map components ---

/** Runs a shell step's script in `dir`, with GITHUB_OUTPUT set, returning its outputs. */
function runShell(step: string, dir: string, env: Record<string, string>): Run {
  const outputFile = join(dir, "github-output");
  writeFileSync(outputFile, "");
  // By its path: PATH can be one of binWith's, which has no bash.
  const bash = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
  const r = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "-c", shellStep(step)], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: outputFile, GITHUB_WORKSPACE: dir, ...env },
  });
  const outputs: Record<string, string> = {};
  for (const line of readFileSync(outputFile, "utf8").split("\n")) {
    const m = /^(\w+)=(.*)$/.exec(line);
    if (m) outputs[m[1]] = m[2];
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, outputs, report: null };
}

/** A PATH of node and, given a script, a `bun` that runs it: no other bun. */
function binWith(dir: string, bun?: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "node"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  if (bun) writeFileSync(join(bin, "bun"), `#!/bin/sh\n${bun}\n`, { mode: 0o755 });
  for (const tool of ["dirname", "cat"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (found) writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${found} "$@"\n`, { mode: 0o755 });
  }
  return bin;
}

test("action Find the package manager: a bun project on a runner without bun gets Setup Bun, at the version packageManager names", () => {
  // It failed the job, telling the user to add setup-bun themselves.
  const dir = makeTempDir("storysync-action-");
  writeFileSync(join(dir, "bun.lock"), "{}");
  const find = (packageManager: string | null, bun?: string) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify(packageManager ? { packageManager } : {}));
    rmSync(join(dir, "bin"), { recursive: true, force: true });
    return runShell("Find the package manager", dir, { PATH: binWith(dir, bun), INSTALL_COMMAND: "" });
  };
  const pinned = find("bun@1.2.21+sha512.abc");
  assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
  assert.deepEqual(pinned.outputs, { manager: "bun", dir: realpathSync(dir), setup_bun: "true", bun_version: "1.2.21" });
  assert.equal(find(null).outputs.bun_version, "latest");
  // A bun that runs is used as it is.
  const installed = find(null, "echo 1.2.0");
  assert.deepEqual([installed.outputs.manager, installed.outputs.setup_bun], ["bun", undefined]);
  // A shim that answers but fails is no bun.
  assert.equal(find(null, "exit 1").outputs.setup_bun, "true");

  const yml = readFileSync(ACTION, "utf8");
  const setup = yml.slice(yml.indexOf("    - name: Setup Bun\n"), yml.indexOf("    - name: Install project dependencies\n"));
  assert.ok(yml.indexOf("    - name: Find the package manager\n") < yml.indexOf("    - name: Setup Bun\n"));
  assert.match(setup, /^ {6}if: steps\.package-manager\.outputs\.setup_bun == 'true'$/m);
  assert.match(setup, /^ {6}uses: oven-sh\/setup-bun@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m);
  assert.match(setup, /bun-version: \$\{\{ steps\.package-manager\.outputs\.bun_version \}\}/);
});

test("action Install project dependencies: installs with the package manager found, where its lockfile is", () => {
  const dir = makeTempDir("storysync-action-");
  const project = join(dir, "packages", "ui");
  mkdirSync(project, { recursive: true });
  const r = runShell("Install project dependencies", project, {
    PATH: binWith(dir, `echo "bun $* in $(pwd)" > ${JSON.stringify(join(dir, "ran"))}`),
    INSTALL_COMMAND: "",
    MANAGER: "bun",
    MANAGER_DIR: dir,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(dir, "ran"), "utf8"), `bun install --frozen-lockfile in ${dir}\n`);
});

test("action Map components: passes exclude_props and request_timeout to map, with a progress line per component, and the baseline command leaves the same props out", () => {
  const dir = makeTempDir("storysync-action-");
  const cli = join(dir, "dist", "cli");
  mkdirSync(cli, { recursive: true });
  mkdirSync(join(dir, "action"));
  writeFileSync(join(cli, "index.js"), `require("fs").writeFileSync(${JSON.stringify(join(dir, "args.json"))}, JSON.stringify({ args: process.argv.slice(2), progress: process.env.STORYSYNC_PROGRESS })); console.log("{}");\n`);
  const map = (env: Record<string, string>) => {
    const r = runShell("Map components", dir, { GITHUB_ACTION_PATH: join(dir, "action"), STORYBOOK_URL: "http://localhost:6006", COMPONENTS: "", EXCLUDE_PROPS: "", REQUEST_TIMEOUT: "", SNAP_DIR: "", ...env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(readFileSync(join(dir, "args.json"), "utf8")) as { args: string[] };
  };
  assert.deepEqual(map({}).args, ["map", "--storybook", "http://localhost:6006", "--json", "--no-snap"]);
  assert.deepEqual(map({ EXCLUDE_PROPS: "asChild,className", REQUEST_TIMEOUT: "900000", SNAP_DIR: ".storysync/snaps" }).args,
    ["map", "--storybook", "http://localhost:6006", "--json", "--exclude-props", "asChild,className", "--request-timeout", "900000", "--snap", ".storysync/snaps"]);

  const yml = readFileSync(ACTION, "utf8");
  const step = yml.slice(yml.indexOf("    - name: Map components\n"), yml.indexOf("    - name: Stop Storybook\n"));
  assert.match(step, /^ {8}STORYSYNC_PROGRESS: "1"$/m);
  assert.match(step, /^ {8}EXCLUDE_PROPS: \$\{\{ inputs\.exclude_props \}\}$/m);
  assert.match(step, /^ {8}REQUEST_TIMEOUT: \$\{\{ inputs\.request_timeout \}\}$/m);

  // Mapped without the props, the baseline has to be too.
  const r = run("Detect drift", "storysync-drift.md", { "storysync-current.json": mapJson([formsButton]) }, {
    BASELINE_PATH: ".storysync/baseline.json", STORYBOOK_URL: "http://localhost:6006", COMPONENTS: "", EXCLUDE_PROPS: "asChild,className",
  });
  assert.match(r.stdout, new RegExp(`then commit it: mkdir -p -- \\.storysync && npx ${AT_VERSION} map --storybook http://localhost:6006 --exclude-props asChild,className --json > \\.storysync/baseline\\.json`));
});

test("action Extract tokens and Map components: a CLI that fails fails the step, with its --json error as one ::error:: line", () => {
  const dir = makeTempDir("storysync-action-");
  const cli = join(dir, "dist", "cli");
  mkdirSync(cli, { recursive: true });
  mkdirSync(join(dir, "action"));
  copyFileSync(join(dirname(ACTION), "report.cjs"), join(dir, "action", "report.cjs"));
  const env = { GITHUB_ACTION_PATH: join(dir, "action"), TOKEN_SOURCE: "auto", STORYBOOK_URL: "http://localhost:6006", COMPONENTS: "", EXCLUDE_PROPS: "", REQUEST_TIMEOUT: "", SNAP_DIR: "" };
  for (const [step, command] of [["Extract tokens", "tokens"], ["Map components", "map"]]) {
    const fail = (stdout: string) => {
      writeFileSync(join(cli, "index.js"), `process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = 3;\n`);
      const r = runShell(step, dir, env);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(readFileSync(join(dir, "github-output"), "utf8"), "");
      return r.stdout;
    };
    assert.equal(fail(JSON.stringify({ error: "Error: 100% broken\r\n::warning::forged" })), `::error::storysync ${command} failed: 100%25 broken%0D%0A::warning::forged\n`);
    assert.equal(fail("not JSON\n"), `::error::storysync ${command} failed: not JSON\n`);
    assert.equal(fail(""), `::error::storysync ${command} failed. Its output is above.\n`);
  }
});
