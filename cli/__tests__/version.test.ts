import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../version.js";

test("VERSION matches package.json", () => {
  // Drifting these apart makes the CLI misreport itself to `--version`, to both
  // MCP handshakes, and in the `storysyncVersion` stamped into every snapshot —
  // so a committed styles.json would name a producer that never produced it.
  // Compiled to dist/cli/__tests__/, so the manifest is three levels up.
  const manifestPath = fileURLToPath(new URL("../../../package.json", import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string };
  assert.equal(VERSION, manifest.version);
});

test("package.json's engines name only what installing the package needs", () => {
  // Published with the package, so pnpm and npm check every field against
  // the user's own: a pnpm or npm version here is this repo's, and warns or,
  // under engine-strict, fails `pnpm add -g storysync` for a user on an
  // older one. Contributors get theirs from packageManager and CONTRIBUTING.
  const manifestPath = fileURLToPath(new URL("../../../package.json", import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { engines?: Record<string, string>; packageManager?: string };
  assert.deepEqual(Object.keys(manifest.engines ?? {}), ["node"]);
  assert.match(manifest.packageManager ?? "", /^pnpm@\d+\.\d+\.\d+$/);
});

test("every runtime dependency runs on the oldest Node package.json's engines promise", () => {
  // commander 15 asked for Node 22.12 while engines said 22, so npm would have
  // warned, or failed under engine-strict, for a user on 22.0 to 22.11.
  type Manifest = { version?: string; engines?: { node?: string }; dependencies?: Record<string, string> };
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Manifest;
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const parse = (version: string) => version.split(".").map(Number).concat(0, 0).slice(0, 3);
  const minimum = (range: string): number[] => {
    const m = /^>=\s*(\d+(?:\.\d+){0,2})$/.exec(range.trim());
    assert.ok(m, `"${range}" isn't a plain ">=" range: teach this test to read it`);
    return parse(m[1]);
  };
  const manifest = read(join(root, "package.json"));
  const [major, minor, patch] = minimum(manifest.engines?.node ?? "");
  // The packages those pull in are installed with them, so they count too.
  // Each is looked up from its dependent's real path, as Node does it, since
  // pnpm puts a package's own dependencies beside it and not in the root.
  const seen = new Set<string>();
  const visit = (dir: string, dependencies: Record<string, string> = {}) => {
    for (const name of Object.keys(dependencies)) {
      let from = dir;
      while (!existsSync(join(from, "node_modules", name, "package.json"))) {
        assert.notEqual(dirname(from), from, `${name}, which ${dir} depends on, isn't installed`);
        from = dirname(from);
      }
      const found = realpathSync(join(from, "node_modules", name));
      if (seen.has(found)) continue;
      seen.add(found);
      const { version, engines, dependencies: own } = read(join(found, "package.json"));
      if (engines?.node) {
        const fits = engines.node.split("||").some((range) => {
          const [a, b, c] = minimum(range);
          return a < major || (a === major && (b < minor || (b === minor && c <= patch)));
        });
        assert.ok(fits, `${name}@${version} needs Node ${engines.node}, but package.json promises ${manifest.engines?.node}`);
      }
      visit(found, own);
    }
  };
  visit(root, manifest.dependencies);
  assert.ok(seen.size > Object.keys(manifest.dependencies ?? {}).length, "no transitive dependency was checked");
});
