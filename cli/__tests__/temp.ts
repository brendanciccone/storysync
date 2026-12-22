// Temporary directories for the tests, removed when the test file's process
// ends, whether its tests passed or not. node --test runs each file in a
// process of its own, so a file removes only what it made.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const made = new Set<string>();

process.on("exit", () => {
  for (const dir of made) {
    // One that can't be removed must not keep the rest, or fail the run.
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* left in the temp folder */ }
  }
});

/** A new, empty temporary directory, its name starting with `prefix`. */
export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.add(dir);
  return dir;
}

/** A new temporary directory holding `files`, by their paths in it. */
export function makeTempProject(prefix: string, files: Record<string, string> = {}): string {
  const dir = makeTempDir(prefix);
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}
