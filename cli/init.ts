// `storysync init` — detect Storybook MCP setup gaps and offer to fix them.

import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve, relative } from "node:path";
import { execSync } from "node:child_process";
import { createInterface } from "node:readline";
import type { Interface } from "node:readline";
import chalk from "chalk";

export type PackageManager = "pnpm" | "yarn" | "bun" | "npm";

export interface StorybookConfigFile {
  path: string;
  content: string;
}

const MIN_STORYBOOK_MAJOR = 10;

// addon-mcp moved into the Storybook monorepo at 10.6 and now releases in
// lockstep with it: each version requires Storybook at or above its own
// (10.6.0 peers on `storybook@^10.6.0`) and imports Storybook internals that
// 10.5 does not ship. 0.7, the last release on its own numbering, accepts any
// Storybook 10. An unpinned install takes `latest`, which on a 10.5 project
// fails with ERESOLVE under npm — or, with `storybook@^10.5.0` in
// package.json, quietly upgrades storybook past its framework package.
//
// The first lockstep release was 10.6.0-alpha.4: Storybook's 10.6.0-alpha.0
// to alpha.3 have no addon-mcp of their own version, so they get 0.7 too.
const ADDON_MCP_FIRST_LOCKSTEP = "10.6.0-alpha.4";
const ADDON_MCP_PRE_LOCKSTEP_RANGE = "^0.7.0";

const LOCKFILES: [string, PackageManager][] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];

export interface PackageManagerChoice {
  pm: PackageManager;
  /** Why it was chosen, as said when it turns out not to be installed. */
  reason: string;
}

/** The package manager a package.json's `packageManager` field names, as corepack reads it. */
function declaredPackageManager(dir: string): { pm: PackageManager; declared: string } | null {
  try {
    const declared = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8").replace(/^\uFEFF/, "")) as { packageManager?: unknown }).packageManager;
    if (typeof declared !== "string") return null;
    const name = declared.split("@")[0];
    return name === "pnpm" || name === "yarn" || name === "bun" || name === "npm" ? { pm: name, declared } : null;
  } catch {
    // None, or one that doesn't parse, which init reports when it reads it.
    return null;
  }
}

/**
 * The package manager to install with, and why. Looks upward, as the action
 * does, since a package in a workspace has none of its own: npm run there
 * can't install a `workspace:` dependency, and otherwise writes a second
 * lockfile and node_modules beside the workspace's. The nearest directory
 * with either decides. In it, package.json's `packageManager` field wins, as
 * it does for corepack and the action: a stale lockfile from another
 * package manager is often left beside the real one. Stops at the
 * repository root, so a stray lockfile above it is not taken for the
 * project's. npm when there is neither.
 */
export function choosePackageManager(projectPath: string): PackageManagerChoice {
  const start = resolve(projectPath);
  const shown = (dir: string, name: string) => relative(start, join(dir, name)) || name;
  for (let dir = start; ; dir = dirname(dir)) {
    const declared = declaredPackageManager(dir);
    if (declared) {
      return { pm: declared.pm, reason: `${shown(dir, "package.json")}'s packageManager field names ${declared.declared}` };
    }
    const lockfile = LOCKFILES.find(([name]) => existsSync(join(dir, name)));
    if (lockfile) return { pm: lockfile[1], reason: `the project has ${shown(dir, lockfile[0])}` };
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) {
      return { pm: "npm", reason: "the project has no lockfile and no packageManager field" };
    }
  }
}

/** The package manager to install with; see choosePackageManager. */
export function detectPackageManager(projectPath: string): PackageManager {
  return choosePackageManager(projectPath).pm;
}

/**
 * Whether `command` is a file on PATH, as the shell running it would look
 * for it: with each of PATHEXT's extensions on Windows.
 */
export function isOnPath(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const extensions = process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")] : [""];
  return dirs.some((dir) => extensions.some((ext) => {
    try {
      return statSync(join(dir, command + ext)).isFile();
    } catch {
      return false;
    }
  }));
}

export function findStorybookConfig(projectPath: string): StorybookConfigFile | null {
  for (const name of ["main.ts", "main.js", "main.mts", "main.mjs"]) {
    const p = join(projectPath, ".storybook", name);
    if (existsSync(p)) return { path: p, content: readFileSync(p, "utf8") };
  }
  return null;
}

interface ProjectPackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: unknown;
}

/**
 * The project's package.json, or null when it has none. One that doesn't
 * parse is an error naming the file, which init reports and exits 1 on.
 * A leading BOM is dropped, as npm and pnpm drop it.
 */
function readProjectPackageJson(projectPath: string): ProjectPackageJson | null {
  const pkgPath = join(projectPath, "package.json");
  if (!existsSync(pkgPath)) return null;
  let pkg: unknown;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`${pkgPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error(`${pkgPath} is not a JSON object`);
  return pkg as ProjectPackageJson;
}

export function getStorybookVersion(projectPath: string): string | null {
  const pkg = readProjectPackageJson(projectPath);
  if (!pkg) return null;
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  if (deps["storybook"]) return deps["storybook"];
  const framework = Object.entries(deps).find(([name]) => name.startsWith("@storybook/"));
  return framework?.[1] ?? null;
}

/**
 * The version of a package installed for the project, read from node_modules.
 * Looks upward, the way Node resolves it, so a workspace package finds a
 * hoisted install. Null before the project has been installed.
 */
function getInstalledVersion(projectPath: string, name: string): string | null {
  let dir = resolve(projectPath);
  for (;;) {
    const pkgPath = join(dir, "node_modules", name, "package.json");
    if (existsSync(pkgPath)) {
      try {
        return (JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string }).version ?? null;
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The version of Storybook installed for the project; see getInstalledVersion. */
export function getInstalledStorybookVersion(projectPath: string): string | null {
  return getInstalledVersion(projectPath, "storybook");
}

/** The version of @storybook/addon-mcp installed for the project; see getInstalledVersion. */
export function getInstalledAddonMcpVersion(projectPath: string): string | null {
  return getInstalledVersion(projectPath, "@storybook/addon-mcp");
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  floor: string;
}

/**
 * Reads an installed version (`10.6.0`) or a declared range (`^10.6.0`) as the
 * lowest version it allows. Null for anything else (`latest`, `workspace:*`).
 */
function parseStorybookVersion(version: string | null): ParsedVersion | null {
  const m = version?.replace(/^[\^~>=<\s]*/, "").match(/^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: parseInt(m[1], 10),
    minor: parseInt(m[2], 10),
    patch: parseInt(m[3] ?? "0", 10),
    prerelease: m[4] ? m[4].split(".") : [],
    floor: `${m[1]}.${m[2]}.${m[3] ?? "0"}${m[4] ? `-${m[4]}` : ""}`,
  };
}

/** Orders two parsed versions by semver precedence: negative when `a` is older. */
function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (core) return core;
  // A release is newer than any of its prereleases (10.6.0 > 10.6.0-beta.3).
  if (!a.prerelease.length || !b.prerelease.length) return b.prerelease.length - a.prerelease.length;
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y);
    const order = numeric ? parseInt(x, 10) - parseInt(y, 10) : x < y ? -1 : x > y ? 1 : 0;
    if (order) return order;
  }
  return 0;
}

const FIRST_LOCKSTEP = parseStorybookVersion(ADDON_MCP_FIRST_LOCKSTEP)!;

export function isStorybookVersionOk(version: string | null): boolean {
  const v = parseStorybookVersion(version);
  if (!v) return false;
  return v.major > MIN_STORYBOOK_MAJOR || (v.major === MIN_STORYBOOK_MAJOR && v.minor >= 1);
}

/**
 * Whether `version` is declared but doesn't say if it is new enough: a tag or
 * protocol (`latest`, `catalog:`), or a major alone, since `^10` can be 10.0.
 * A major alone under 10 is too old whatever its minor.
 */
function isStorybookVersionUnknown(version: string | null): boolean {
  if (!version || parseStorybookVersion(version)) return false;
  const major = version.match(/^[\^~>=<\s]*(\d+)/)?.[1];
  return major === undefined || parseInt(major, 10) >= MIN_STORYBOOK_MAJOR;
}

/**
 * The `@storybook/addon-mcp` install spec that fits a project's Storybook
 * version: from 10.6 the addon's version equal to Storybook's, since a later
 * one would require a later Storybook; before that, 0.7. Unpinned when the
 * version is unknown.
 */
export function addonMcpInstallSpec(storybookVersion: string | null): string {
  const v = parseStorybookVersion(storybookVersion);
  if (!v) return "@storybook/addon-mcp";
  const lockstep = compareVersions(v, FIRST_LOCKSTEP) >= 0;
  return `@storybook/addon-mcp@${lockstep ? v.floor : ADDON_MCP_PRE_LOCKSTEP_RANGE}`;
}

/**
 * Whether an installed addon-mcp requires a newer Storybook than the project
 * has: a lockstep release (10.6 on) newer than Storybook, which it peers on
 * at its own version or later. Storybook fails to load its preset, so the
 * addon looks installed while nothing works. An older init installed it
 * unpinned, which put 10.6 on Storybook 10.5 projects.
 */
export function addonMcpNeedsNewerStorybook(addonVersion: string | null, storybookVersion: string | null): boolean {
  const addon = parseStorybookVersion(addonVersion);
  const storybook = parseStorybookVersion(storybookVersion);
  if (!addon || !storybook) return false;
  return compareVersions(addon, FIRST_LOCKSTEP) >= 0 && compareVersions(addon, storybook) > 0;
}

export function hasAddonMcpInPackageJson(projectPath: string): boolean {
  const pkg = readProjectPackageJson(projectPath);
  if (!pkg) return false;
  return Boolean(pkg.devDependencies?.["@storybook/addon-mcp"] || pkg.dependencies?.["@storybook/addon-mcp"]);
}

/**
 * `content` with each comment blanked out, newlines kept, so an offset in it
 * is an offset in `content`. Strings are copied as they are: a stories glob
 * holds a slash-star and a URL holds `//`. A backslash outside a string, as
 * in a regex like `/https?:\/\//`, escapes the character after it.
 */
function maskComments(content: string): string {
  let out = "";
  let i = 0;
  while (i < content.length) {
    const c = content[i];
    let end = i + 1;
    if (c === "/" && (content[i + 1] === "/" || content[i + 1] === "*")) {
      const line = content[i + 1] === "/";
      const close = line ? content.indexOf("\n", i) : content.indexOf("*/", i + 2);
      end = close < 0 ? content.length : line ? close : close + 2;
      out += content.slice(i, end).replace(/[^\n]/g, " ");
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      // Up to the closing quote. A '' or "" string can't span lines, so one
      // left open ends at the line's end.
      while (end < content.length && content[end] !== c && (c === "`" || content[end] !== "\n")) {
        end += content[end] === "\\" ? 2 : 1;
      }
      end++;
    } else if (c === "\\") {
      end++;
    }
    out += content.slice(i, end);
    i = end;
  }
  return out;
}

/** Whether addon-mcp is in the config, outside a comment. */
export function hasAddonMcpInConfig(content: string): boolean {
  return /["']@storybook\/addon-mcp["']/.test(maskComments(content));
}

/**
 * Adds addon-mcp at the start of the `addons` array. One commented out, often
 * left beside the real one, is passed over: written into, it uncomments the
 * line it lands on and breaks the file, or never loads. The key may be
 * quoted, as `storybook init` writes it (`"addons": [`), or not.
 */
export function addAddonToConfig(content: string): { content: string; ok: boolean } {
  const m = maskComments(content).match(/(?<![\w$])(["']?)addons\1\s*:\s*\[/);
  if (!m) return { content, ok: false };
  const insertAt = (m.index ?? 0) + m[0].length;
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const entry = `${newline}${entryIndent(content, m.index ?? 0, insertAt)}{ name: "@storybook/addon-mcp", options: { toolsets: { docs: true } } },`;
  return { content: content.slice(0, insertAt) + entry + content.slice(insertAt), ok: true };
}

/**
 * How to indent an entry of the `addons` array, in the file's own style: as
 * the array's first entry is, where it has one on a line of its own, and
 * otherwise a level deeper than the line `addons` is on. A level is a tab in
 * a file whose code is indented with tabs, and otherwise the file's own
 * step of spaces (see indentStep). A line indented with spaces in a file
 * indented with tabs reads as a mistake, and fails a linter that enforces
 * tabs. Comments are left out: a JSDoc block's ` * ` lines are indented a
 * space, and a comment may be indented with tabs in a file of spaces.
 */
function entryIndent(content: string, keyAt: number, insertAt: number): string {
  const next = /^[ \t]*\r?\n(?:[ \t]*\r?\n)*([ \t]*)(\S)/.exec(content.slice(insertAt));
  if (next && next[2] !== "]") return next[1];
  const lineStart = content.lastIndexOf("\n", keyAt - 1) + 1;
  const own = /^[ \t]*/.exec(content.slice(lineStart))?.[0] ?? "";
  const indents = [...maskComments(content).matchAll(/^([ \t]*)\S/gm)].map((line) => line[1]);
  if (indents.some((indent) => indent.startsWith("\t"))) return `${own}\t`;
  return own + " ".repeat(indentStep(indents.map((indent) => indent.length)));
}

/**
 * A file's step of spaces, from the depth of each line of its code in turn:
 * the rise from one line to the next that is most common, the smaller of
 * two as common, and 2 where no line is deeper than the one before. Not the
 * least depth, which a line aligned under an open bracket, three spaces in
 * a file of two, would set.
 */
function indentStep(depths: number[]): number {
  const rises = new Map<number, number>();
  for (let i = 1; i < depths.length; i++) {
    const rise = depths[i] - depths[i - 1];
    if (rise > 0) rises.set(rise, (rises.get(rise) ?? 0) + 1);
  }
  let step = 2;
  let most = 0;
  for (const [rise, count] of rises) {
    if (count > most || (count === most && rise < step)) {
      step = rise;
      most = count;
    }
  }
  return step;
}

// One reader of stdin for every prompt. A readline interface per prompt lost
// piped answers: given "n\ny\n", the first read both lines, took its answer
// and closed, and the second prompt was left waiting for input already gone,
// so init exited without registering the addon.
let answers: { rl: Interface; lines: AsyncIterableIterator<string> } | null = null;

async function confirm(message: string): Promise<boolean> {
  process.stdout.write(`${message} ${chalk.dim("[Y/n]")} `);
  if (!answers) {
    const rl = createInterface({ input: process.stdin, terminal: false });
    answers = { rl, lines: rl[Symbol.asyncIterator]() };
  }
  const next = await answers.lines.next();
  if (next.done) {
    // Input ended with no answer: nothing was agreed to.
    process.stdout.write("\n");
    return false;
  }
  const a = next.value.trim().toLowerCase();
  return a === "" || a === "y" || a === "yes";
}

/** Stops reading stdin, if a prompt started to, so the process can exit. */
function closeAnswers(): void {
  answers?.rl.close();
  answers = null;
}

/**
 * The command that installs `spec`, as run and as printed for running by
 * hand. A spec with a range in it is quoted: zsh with extendedglob reads
 * `^0.7.0` as a glob and fails with "no matches found". Double quotes, since
 * cmd.exe, which runs it on Windows, keeps single quotes as part of the name.
 * `atRoot` is for a workspace's root; see refusesRootInstall.
 */
export function installCommand(pm: PackageManager, spec: string, atRoot = false): string {
  const arg = /^[\w@/.:+-]+$/.test(spec) ? spec : `"${spec}"`;
  if (pm === "pnpm") return `pnpm add -D ${atRoot ? "-w " : ""}${arg}`;
  if (pm === "yarn") return `yarn add -D ${atRoot ? "-W " : ""}${arg}`;
  if (pm === "bun") return `bun add -d ${arg}`;
  return `npm install -D ${arg}`;
}

/**
 * Whether the project is itself the root of a workspace whose package
 * manager refuses to add a dependency there without being told to: pnpm
 * without -w, Yarn 1 without -W. Not a package in one, where -w would add to
 * the root instead, nor Yarn Berry, which has no -W. The packageManager
 * field says which Yarn runs, over a lockfile left from before a move.
 */
export function refusesRootInstall(pm: PackageManager, projectPath: string): boolean {
  if (pm === "pnpm") return existsSync(join(projectPath, "pnpm-workspace.yaml"));
  if (pm !== "yarn" || !readProjectPackageJson(projectPath)?.workspaces) return false;
  const version = declaredPackageManager(projectPath)?.declared.match(/^yarn@(\d+)/)?.[1];
  if (version) return version === "1";
  const lockfile = join(projectPath, "yarn.lock");
  return existsSync(lockfile) && readFileSync(lockfile, "utf8").includes("yarn lockfile v1");
}

/**
 * `command` as typed where init was run. From another directory it first
 * changes into the project, since the package manager and Storybook act on
 * the directory they run in: pasted as it was, `pnpm add` added to the
 * package.json there.
 */
function inProject(command: string, projectPath: string): string {
  // Real paths on both sides: the working directory is one (/private/var on
  // macOS), and a project named through a symlink would read as elsewhere.
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  let dir = relative(real(process.cwd()), real(projectPath));
  if (!dir) return command;
  if (dir.startsWith("-")) dir = `./${dir}`;
  // Quoted as installCommand quotes a spec, for cmd.exe as well as sh.
  return `cd ${/^[\w@/.:+\\-]+$/.test(dir) ? dir : `"${dir}"`} && ${command}`;
}

/**
 * How a command execSync ran ended, from its error: the exit code, or the
 * signal that stopped it, when it was killed and has no code. Said as
 * "exited with Error: Command failed: ..." before.
 */
export function howItEnded(err: unknown): string {
  const { status, signal } = (err ?? {}) as { status?: unknown; signal?: unknown };
  if (typeof status === "number") return `exited with code ${status}`;
  if (typeof signal === "string") return `was stopped by ${signal}`;
  return `couldn't run: ${err instanceof Error ? err.message : String(err)}`;
}

/**
 * Asks before installing `spec`. A failed install exits 1 in the end, and
 * says how to finish by hand: the command, and, when the package manager
 * isn't installed at all, which one that is and why init chose it. Only the
 * raw "Command failed" was printed, with no command to paste. PATH is looked
 * at rather than the exit code: sh exits 127 for a command it can't find,
 * but so does a package manager whose own shim can't, and cmd.exe exits 1.
 */
async function offerInstall(choice: PackageManagerChoice, spec: string, projectPath: string): Promise<"installed" | "skipped" | "failed"> {
  const { pm } = choice;
  const command = installCommand(pm, spec, refusesRootInstall(pm, projectPath));
  if (!(await confirm(`Install ${spec} via ${pm}?`))) {
    console.log(chalk.dim(`  Skipped. Run manually: ${inProject(command, projectPath)}`));
    return "skipped";
  }
  try {
    execSync(command, { cwd: projectPath, stdio: "inherit" });
    return "installed";
  } catch (err) {
    if (!isOnPath(pm)) {
      console.log(chalk.red(`Install failed: ${pm} isn't installed, or isn't on PATH. init chose ${pm} because ${choice.reason}.`));
      console.log(chalk.dim(`  Install ${pm}, or if the project uses another package manager, name it in package.json's packageManager field and run init again.`));
    } else {
      // The package manager's own output, above, says why.
      console.log(chalk.red(`Install failed: ${pm} ${howItEnded(err)}.`));
    }
    console.log(chalk.dim(`  Run manually: ${inProject(command, projectPath)}`));
    process.exitCode = 1;
    return "failed";
  }
}

function upgradeCommand(pm: PackageManager): string {
  if (pm === "pnpm") return "pnpm dlx storybook@latest upgrade";
  if (pm === "yarn") return "npx storybook@latest upgrade";
  if (pm === "bun") return "bunx storybook@latest upgrade";
  return "npx storybook@latest upgrade";
}

export async function runInit(projectInput: string): Promise<void> {
  try {
    await checkAndFix(projectInput);
  } catch (err) {
    // Said as the other commands say an error that ends them, not as a stack.
    console.error(chalk.red(`\n${err instanceof Error ? err.message : String(err)}`));
    process.exitCode = 1;
  } finally {
    closeAnswers();
  }
}

async function checkAndFix(projectInput: string): Promise<void> {
  const projectPath = resolve(projectInput);
  console.log(chalk.bold("\nstorysync init"));
  console.log(chalk.dim(`Project: ${projectPath}\n`));

  const config = findStorybookConfig(projectPath);
  if (!config) {
    console.log(chalk.red("✖ No Storybook config found at .storybook/main.ts"));
    console.log(chalk.dim(`  Initialize Storybook first: ${inProject("npx storybook init", projectPath)}`));
    process.exitCode = 1;
    return;
  }
  console.log(chalk.green("✔") + ` Found ${relative(projectPath, config.path)}`);

  const choice = choosePackageManager(projectPath);
  const { pm } = choice;

  // The installed version when there is one: `^10.5.0` in package.json may
  // well be 10.6 on disk, and the addon has to match what actually runs.
  const sbVersion = getInstalledStorybookVersion(projectPath) ?? getStorybookVersion(projectPath);
  const sbOk = isStorybookVersionOk(sbVersion);
  const sbUnknown = isStorybookVersionUnknown(sbVersion);
  const hasAddon = hasAddonMcpInPackageJson(projectPath);
  const addonVersion = hasAddon ? getInstalledAddonMcpVersion(projectPath) : null;
  // Installed, but a release for a newer Storybook, so it doesn't load.
  const addonTooNew = addonMcpNeedsNewerStorybook(addonVersion, sbVersion);
  const inConfig = hasAddonMcpInConfig(config.content);

  const addonMark = addonTooNew ? chalk.red("✖") : hasAddon ? chalk.green("✔") : chalk.yellow("✖");
  console.log(`${sbOk ? chalk.green("✔") : sbUnknown ? chalk.yellow("?") : chalk.red("✖")} Storybook 10.1+ ${chalk.dim(sbVersion ? `(found ${sbVersion})` : "(not found)")}`);
  console.log(`${addonMark} @storybook/addon-mcp installed${addonVersion ? ` ${chalk.dim(`(found ${addonVersion})`)}` : ""}`);
  console.log(`${inConfig ? chalk.green("✔") : chalk.yellow("✖")} addon-mcp registered in addons array`);
  console.log("");

  if (sbOk && hasAddon && !addonTooNew && inConfig) {
    console.log(chalk.green("Everything looks good. Restart Storybook if it's running."));
    return;
  }

  if (sbUnknown) {
    // Nothing is offered: the addon-mcp to install goes by the version.
    console.log(chalk.yellow(`Can't tell which version of Storybook this project uses: it isn't in node_modules, and package.json declares it as ${sbVersion}.`));
    console.log(chalk.dim("  Install the project's dependencies, then run init again."));
    console.log(chalk.dim("  With Yarn Plug'n'Play, which has no node_modules, declare storybook with its minor version, such as ^10.1.0."));
    process.exitCode = 1;
    return;
  }

  if (!sbOk) {
    console.log(chalk.red(`storysync requires Storybook 10.1+ for component sync (list, map, inspect, diff).`));
    console.log(chalk.red(`Token extraction (storysync tokens) works with any version.`));
    console.log(chalk.dim(`\n  Upgrade: ${inProject(upgradeCommand(pm), projectPath)}\n`));
    process.exitCode = 1;
  }

  let updatedContent = config.content;
  let configChanged = false;
  let installed = false;
  let installFailed = false;

  if (!hasAddon || addonTooNew) {
    const spec = addonMcpInstallSpec(sbVersion);
    if (addonTooNew) {
      console.log(chalk.red(
        `@storybook/addon-mcp ${addonVersion} needs Storybook ${addonVersion} or later, ` +
        `but this project has Storybook ${sbVersion}, so Storybook can't load the addon.`,
      ));
    }
    // A failed install still goes on to offer the registration, which
    // doesn't depend on it: the addon is registered by name, and Storybook
    // skips an addon it can't resolve until it is installed.
    const outcome = await offerInstall(choice, spec, projectPath);
    installed = outcome === "installed";
    installFailed = outcome === "failed";
    if (addonTooNew && !installed) {
      // Declined: the addon is left as it is, and it still doesn't load.
      console.log(chalk.dim(`  Or upgrade Storybook: ${inProject(upgradeCommand(pm), projectPath)}`));
      process.exitCode = 1;
    }
  }

  if (!inConfig) {
    const yes = await confirm(`Add @storybook/addon-mcp to .storybook/main config?`);
    if (yes) {
      const result = addAddonToConfig(updatedContent);
      if (result.ok) {
        updatedContent = result.content;
        configChanged = true;
      } else {
        console.log(chalk.yellow("  Couldn't locate `addons: [` in your config. Add this manually:"));
        console.log(chalk.dim(`    { name: "@storybook/addon-mcp", options: { toolsets: { docs: true } } }`));
      }
    }
  }

  if (configChanged) {
    writeFileSync(config.path, updatedContent);
    console.log(chalk.green(`\n✔ Updated ${relative(projectPath, config.path)}`));
  }

  if (installFailed) {
    console.log(chalk.dim("\nOnce the addon is installed, restart Storybook, then run:"));
    console.log(chalk.dim("  storysync list --storybook http://localhost:6006"));
  } else if (configChanged || installed) {
    console.log(chalk.dim("\nRestart Storybook to apply changes, then run:"));
    console.log(chalk.dim("  storysync list --storybook http://localhost:6006"));
  }
}
