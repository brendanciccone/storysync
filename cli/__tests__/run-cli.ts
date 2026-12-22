// Runs the compiled CLI as a child process, for the tests that check what a
// user gets: its exit code and what it prints.

import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The compiled CLI's entry point. */
export const CLI = fileURLToPath(new URL("../index.js", import.meta.url));

/**
 * A port nothing answers on. One the system handed out and took back won't do:
 * the test files run at the same time, and another's server may get it next.
 * The system hands out none this low, and fetch tries it, unlike port 1.
 */
export const CLOSED_PORT = 4;

/** `text` without its color codes. */
export const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");

/** stdout and stderr as printed, and `out`, both together without color codes. */
export interface CliOutput { stdout: string; stderr: string; out: string }

export interface CliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Arguments for Node itself, before the CLI's path. */
  node?: string[];
  /** Milliseconds before the run is killed; 0 for never. */
  timeout?: number;
  maxBuffer?: number;
  /** The status of a run that ended without an exit code. */
  noCode?: number;
}

/**
 * Runs the CLI without blocking, for tests whose stand-in servers share this
 * process. The kill is a backstop under the 30s test timeouts: a CLI that
 * hangs (on a server that never answers, say) fails its test instead of
 * keeping the whole run alive.
 */
export function runCli(args: string[], { node = [], timeout = 25_000, noCode = -1, ...options }: CliOptions = {}): Promise<CliOutput & { status: number }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [...node, CLI, ...args], { ...options, encoding: "utf8", timeout, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      const code: unknown = err ? err.code : 0;
      resolve({ status: typeof code === "number" ? code : noCode, stdout, stderr, out: plain(`${stdout}${stderr}`) });
    });
  });
}

/** Runs the CLI and waits for it, answering its prompts with `input`. The status is null when a signal ended it. */
export function runCliSync(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}): CliOutput & { status: number | null } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { ...options, encoding: "utf8" });
  return { status, stdout, stderr, out: plain(`${stdout}${stderr}`) };
}
