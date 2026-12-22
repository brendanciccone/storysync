// `storysync setup` — drops the skill file, slash commands, and MCP config hints into a project.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";

export type Client = "claude" | "cursor" | "codex";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function findPackageRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "package.json")) && existsSync(join(dir, "skills"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

const PACKAGE_ROOT = findPackageRoot(__dirname);

interface SetupResult {
  written: string[];
  skipped: string[];
  notes: string[];
}

/** Writes what `read` returns to `dest`, unless it exists and `force` is off, and records which in `result`. */
function install(result: SetupResult, projectPath: string, dest: string, force: boolean, read: () => string): void {
  const path = relative(projectPath, dest);
  if (existsSync(dest) && !force) {
    result.skipped.push(path);
    return;
  }
  const text = read();
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, text);
  result.written.push(path);
}

const readSkill = (file: string) => readFileSync(join(PACKAGE_ROOT, "skills", file), "utf8");

/**
 * Claude Code loads a skill from `skills/<name>/SKILL.md`, not a flat
 * `skills/<name>.md`, and requires YAML frontmatter with a name and
 * description, which claude-code.md opens with. Written as a bare file the
 * skill is silently never loaded — `setup` reports success, the slash commands
 * still work because commands do accept flat files, and the plain-English
 * trigger does nothing at all.
 */
function setupClaude(result: SetupResult, projectPath: string, force: boolean): void {
  const skillsDest = join(projectPath, ".claude", "skills", "storysync", "SKILL.md");
  const legacySkillPath = join(projectPath, ".claude", "skills", "storysync.md");
  const commandsSrcDir = join(PACKAGE_ROOT, "commands");
  const commandsDestDir = join(projectPath, ".claude", "commands");

  install(result, projectPath, skillsDest, force, () => readSkill("claude-code.md"));

  if (existsSync(commandsSrcDir)) {
    for (const file of readdirSync(commandsSrcDir)) {
      if (!file.endsWith(".md")) continue;
      install(result, projectPath, join(commandsDestDir, file), force, () => readFileSync(join(commandsSrcDir, file), "utf8"));
    }
  }

  // Commands kept from an earlier setup still send the agent to the old flat
  // skill path. Without --force they are skipped, so say so — otherwise the
  // skill is updated but the command that points at it is not.
  // Only a file can be one: a storysync/ folder is a namespace of the
  // project's own commands, and a link may lead nowhere.
  const staleCommands = existsSync(commandsDestDir)
    ? readdirSync(commandsDestDir).filter((file) => {
        if (!file.startsWith("storysync") || !file.endsWith(".md")) return false;
        try {
          return readFileSync(join(commandsDestDir, file), "utf8").includes(".claude/skills/storysync.md");
        } catch {
          return false;
        }
      })
    : [];
  if (staleCommands.length) {
    result.notes.push(
      `${staleCommands.join(", ")} still point at .claude/skills/storysync.md. Re-run with --force to update them.`,
    );
  }
  // Earlier versions wrote the flat path, which never loaded. Only suggest
  // removing it once nothing points at it any more.
  if (existsSync(legacySkillPath)) {
    result.notes.push(
      staleCommands.length
        ? `Then remove ${relative(projectPath, legacySkillPath)}: it predates the skill directory layout and is never loaded.`
        : `Remove ${relative(projectPath, legacySkillPath)}: it predates the skill directory layout and is never loaded.`,
    );
  }

  result.notes.push(
    "Add Storybook MCP:  claude mcp add --transport http storybook http://localhost:6006/mcp",
    "Add Figma plugin:    claude plugin install figma@claude-plugins-official",
    "Then in Claude Code: /storysync-push <figma-file-key>",
  );
}

/**
 * Cursor reads project rules only as `.mdc` files under `.cursor/rules`; a
 * plain `.md` there is ignored. The rule's frontmatter has a description and
 * `alwaysApply: false` with no globs, which makes it "Apply Intelligently":
 * the agent pulls it in when a request matches the description.
 */
function setupCursor(result: SetupResult, projectPath: string, force: boolean): void {
  const ruleDest = join(projectPath, ".cursor", "rules", "storysync.mdc");

  install(result, projectPath, ruleDest, force, () => readSkill("cursor.mdc"));

  // Cursor also loads skills from .agents/skills and .claude/skills, so a copy
  // setup wrote for Codex or Claude Code reaches Cursor's agent too, with that
  // editor's setup instructions. Say so rather than removing it: the other
  // editor may still use it.
  for (const [dir, editor] of [[".agents", "Codex"], [".claude", "Claude Code"]] as const) {
    const skill = join(projectPath, dir, "skills", "storysync");
    if (existsSync(skill)) {
      result.notes.push(`Cursor also loads ${relative(projectPath, skill)}, the ${editor} copy of this skill; its setup lines are for ${editor}, not Cursor.`);
    }
  }

  result.notes.push(
    "Add Storybook MCP to .cursor/mcp.json:",
    "  { \"mcpServers\": { \"storybook\": { \"url\": \"http://localhost:6006/mcp\" } } }",
    "Add Figma: in Cursor's Agent chat, run /add-plugin figma and sign in when prompted",
    "Then in Agent chat say: \"Push my Storybook to Figma (file key: <key>)\"",
  );
}

/** How the copy an earlier setup wrote into AGENTS.md begins. */
const LEGACY_CODEX_HEADING = "# storysync — Storybook to Figma";

/**
 * The Codex skill: its own frontmatter and client setup, then the Claude
 * skill's procedure from "## Tokens" down. One copy of the procedure, since
 * the Codex one drifted when it was kept by hand.
 */
export function codexSkill(): string {
  const claude = readSkill("claude-code.md");
  const procedure = claude.indexOf("\n## Tokens\n");
  if (procedure < 0) throw new Error('skills/claude-code.md has no "## Tokens" section, where the Codex skill takes its procedure from');
  return readSkill("codex-head.md") + claude.slice(procedure + 1);
}

/**
 * Codex loads a skill from `.agents/skills/<name>/SKILL.md`, which carries its
 * own frontmatter. Earlier versions wrote the procedure to AGENTS.md instead,
 * which is the project's own instructions file: most projects that use Codex
 * already have one, so setup skipped it and the procedure never arrived, and
 * --force replaced the project's instructions with storysync's.
 */
function setupCodex(result: SetupResult, projectPath: string, force: boolean): void {
  const skillDest = join(projectPath, ".agents", "skills", "storysync", "SKILL.md");
  const agentsPath = join(projectPath, "AGENTS.md");

  install(result, projectPath, skillDest, force, codexSkill);

  // AGENTS.md is loaded into every Codex session, so an old copy keeps
  // competing with the skill. It may hold the project's own instructions too,
  // so say what to remove rather than touching it.
  if (existsSync(agentsPath) && readFileSync(agentsPath, "utf8").startsWith(LEGACY_CODEX_HEADING)) {
    result.notes.push(
      `Remove the storysync instructions from ${relative(projectPath, agentsPath)}. An earlier setup wrote them there, and Codex now loads them from ${relative(projectPath, skillDest)}.`,
    );
  }

  result.notes.push(
    "Add Storybook MCP:  codex mcp add storybook --url http://localhost:6006/mcp",
    "Add Figma MCP:      codex mcp add figma --url https://mcp.figma.com/mcp   (or the Figma plugin, from /plugins)",
    "Approve npx storysync when Codex asks to run it outside the sandbox: it needs Storybook on localhost and a browser",
    "Then say: \"Push my Storybook to Figma (file key: <key>)\", or $storysync to name the skill",
  );
}

export function runSetup(client: Client, projectInput: string, force: boolean): void {
  const projectPath = resolve(projectInput);
  // Checked, since writing the files would make a mistyped one.
  if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
    console.error(chalk.red(`\nNo directory at ${projectPath}. Check --project.`));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.bold(`\nstorysync setup: ${client}`));
  console.log(chalk.dim(`Project: ${projectPath}\n`));

  const result: SetupResult = { written: [], skipped: [], notes: [] };
  let failure: unknown;
  try {
    if (client === "claude") setupClaude(result, projectPath, force);
    else if (client === "cursor") setupCursor(result, projectPath, force);
    else setupCodex(result, projectPath, force);
  } catch (err) {
    // Said below the files already written, which stay.
    failure = err;
  }

  for (const f of result.written) console.log(`  ${chalk.green("✔")} wrote ${f}`);
  for (const f of result.skipped) console.log(`  ${chalk.dim("•")} ${chalk.dim(f)} ${chalk.dim("(exists, use --force to overwrite)")}`);

  if (failure) {
    console.error(chalk.red(`\n${failure instanceof Error ? failure.message : String(failure)}`));
    process.exitCode = 1;
    return;
  }

  if (result.notes.length) {
    console.log(`\n${chalk.bold("Next steps:")}`);
    for (const n of result.notes) console.log(`  ${chalk.dim(n)}`);
  }

  console.log("");
}
