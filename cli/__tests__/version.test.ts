import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  const root = new URL("../../../", import.meta.url);
  const read = (path: string) =>
    JSON.parse(readFileSync(fileURLToPath(new URL(path, root)), "utf8")) as { engines?: { node?: string }; dependencies?: Record<string, string> };
  const parse = (version: string) => version.split(".").map(Number).concat(0, 0).slice(0, 3);
  const minimum = (range: string): number[] => {
    const m = /^>=\s*(\d+(?:\.\d+){0,2})$/.exec(range.trim());
    assert.ok(m, `"${range}" isn't a plain ">=" range: teach this test to read it`);
    return parse(m[1]);
  };
  const manifest = read("package.json");
  const [major, minor, patch] = minimum(manifest.engines?.node ?? "");
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const range = read(`node_modules/${name}/package.json`).engines?.node;
    if (!range) continue;
    const [a, b, c] = minimum(range);
    assert.ok(a < major || (a === major && (b < minor || (b === minor && c <= patch))), `${name} needs Node ${range}, but package.json promises ${manifest.engines?.node}`);
  }
});
