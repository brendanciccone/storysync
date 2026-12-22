import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { extractTokens, detectTokenSource, compareTokens, hasDrift, readTokenBaseline, baselineCommand, parseTokenSource, tokenColorToHex, lengthToPx, resolveTailwindCssRefs, TOKEN_SOURCES, baseDefaults, withoutRepeatedDefault } from "../tokens.js";
import type { TokenBaseline, TokenExtractionResult } from "../tokens.js";
import { variablesFromTokens } from "../figma-tokens.js";
import { makeTempDir, makeTempProject } from "./temp.js";

const makeProject = (files: Record<string, string>) => makeTempProject("storysync-test-", files);

// --- --source ---

test("parseTokenSource: takes each source there is, and nothing for detection", () => {
  for (const source of TOKEN_SOURCES) assert.equal(parseTokenSource(source), source);
  assert.equal(parseTokenSource(undefined), undefined);
});

test("parseTokenSource: auto detects, as leaving it out does", () => {
  // auto is the drift-check action's token_source default, and its users
  // are told to pass token_source on to --source for their baseline.
  assert.equal(parseTokenSource("auto"), undefined);
});

test("parseTokenSource: an unknown source throws, naming the ones there are, rather than detecting one", () => {
  // extractTokens has no case for one and detects a source, so it passed as
  // a run on whatever the project had first. Matched as written, as the
  // sources are, so AUTO is not auto.
  for (const source of ["scss", "CSS", "AUTO", ""]) {
    assert.throws(
      () => parseTokenSource(source),
      { message: `--source must be "tailwind", "css" or "theme", received "${source}". Leave it out, or pass "auto", to detect the source.` },
      source,
    );
  }
});

// --- CSS extraction ---

test("CSS: captures last declaration without trailing semicolon", () => {
  const dir = makeProject({
    "styles.css": `:root { --color-primary: #3b82f6; --color-secondary: #ef4444 }`,
  });
  const result = extractTokens(dir, "css");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.ok(colors, "should have colors collection");
  const names = colors!.tokens.map((t) => t.name);
  assert.ok(names.includes("color/primary"), "should capture --color-primary");
  assert.ok(names.includes("color/secondary"), "should capture --color-secondary even without trailing semicolon");
});

test("CSS: resolves chained var() references", () => {
  const dir = makeProject({
    "styles.css": `:root {
      --base-blue: #3b82f6;
      --brand-blue: var(--base-blue);
      --color-primary: var(--brand-blue);
    }`,
  });
  const result = extractTokens(dir, "css");
  const colors = result.collections.find((c) => c.category === "colors");
  const primary = colors!.tokens.find((t) => t.name === "color/primary");
  assert.equal(primary?.value, "#3b82f6", "chained var() should resolve to final value");
});

test("CSS: var() with fallback uses fallback when reference is missing", () => {
  const dir = makeProject({
    "styles.css": `:root {
      --color-primary: var(--undefined-var, #ff0000);
    }`,
  });
  const result = extractTokens(dir, "css");
  const colors = result.collections.find((c) => c.category === "colors");
  const primary = colors!.tokens.find((t) => t.name === "color/primary");
  assert.equal(primary?.value, "#ff0000", "should fall back when var is undefined");
});

test("CSS: --text-* with rem value categorized as typography", () => {
  const dir = makeProject({
    "styles.css": `:root {
      --text-sm: 0.875rem;
      --text-lg: 1.125rem;
    }`,
  });
  const result = extractTokens(dir, "css");
  const typography = result.collections.find((c) => c.category === "typography");
  assert.ok(typography, "should have typography collection");
  const names = typography!.tokens.map((t) => t.name);
  assert.ok(names.includes("text/sm"), "--text-sm should be typography");
  assert.ok(names.includes("text/lg"), "--text-lg should be typography");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.equal(colors, undefined, "no color collection should be created");
});

test("CSS: --text-* with hex value categorized as colors", () => {
  const dir = makeProject({
    "styles.css": `:root {
      --text-primary: #000000;
      --text-secondary: #666666;
    }`,
  });
  const result = extractTokens(dir, "css");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.ok(colors, "should have colors collection");
  const names = colors!.tokens.map((t) => t.name);
  assert.ok(names.includes("text/primary"), "--text-primary should be color");
});

test("CSS: values in any CSS color function are colors, not uncategorized", () => {
  // Names that say nothing, so only the value can: oklch() always counted,
  // and lab(), lch(), oklab(), color() and hwb() were dropped with a warning,
  // out of reach of diff and tokens --check.
  const dir = makeProject({
    "styles.css": `:root {
      --brand: oklch(63.7% 0.237 25.331);
      --brand-lab: lab(50 40 59.5);
      --brand-lch: lch(50% 72 56);
      --brand-oklab: oklab(0.6 0.1 -0.1);
      --brand-p3: color(display-p3 1 0 0);
      --brand-hwb: hwb(120 20% 30%);
    }`,
  });
  const result = extractTokens(dir, "css");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.deepEqual(colors?.tokens.map((t) => t.name).sort(), [
    "brand", "brand/hwb", "brand/lab", "brand/lch", "brand/oklab", "brand/p3",
  ]);
  // Kept as written: --check compares against the source, diff converts.
  assert.equal(colors?.tokens.find((t) => t.name === "brand/p3")?.value, "color(display-p3 1 0 0)");
  assert.equal(result.warnings.filter((w) => w.startsWith("Uncategorized")).length, 0, result.warnings.join("\n"));
});

test("CSS: bare HSL channels with decimals are colors, as shadcn/ui writes them", () => {
  // Whole numbers only were read, so shadcn's sidebar colors were dropped
  // as uncategorized.
  const dir = makeProject({
    "styles.css": `:root {
      --sidebar-background: 0 0% 98%;
      --sidebar-primary: 240 5.9% 10%;
      --sidebar-ring: 217.2 91.2% 59.8% / 0.5;
    }`,
  });
  const result = extractTokens(dir, "css");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.deepEqual(colors?.tokens.map((t) => [t.name, t.value]), [
    ["sidebar/background", "0 0% 98%"],
    ["sidebar/primary", "240 5.9% 10%"],
    ["sidebar/ring", "217.2 91.2% 59.8% / 0.5"],
  ]);
  assert.deepEqual(result.warnings, []);
});

test("tokenColorToHex: reads bare HSL channels as hsl(), and anything colorToHex reads", () => {
  assert.equal(tokenColorToHex("0 0% 100%"), "#ffffff");
  assert.equal(tokenColorToHex(" 240 5.9% 10% "), "#18181b");
  assert.equal(tokenColorToHex("240 5.9% 10% / 50%"), "#18181b80");
  assert.equal(tokenColorToHex("oklch(63.7% 0.237 25.331)"), "#fb2c36");
  assert.equal(tokenColorToHex("#ABC"), "#aabbcc");
  for (const value of ["var(--background)", "currentColor", "0 0 100%", "1rem", ""]) {
    assert.equal(tokenColorToHex(value), null, value);
  }
});

test("CSS: cycle in var() references doesn't loop forever", () => {
  const dir = makeProject({
    "styles.css": `:root {
      --color-a: var(--color-b);
      --color-b: var(--color-a);
    }`,
  });
  const result = extractTokens(dir, "css");
  // Should complete without hanging — values may be the original var() string
  assert.ok(Array.isArray(result.collections));
});

test("CSS: standard prefixes categorized correctly", () => {
  const dir = makeProject({
    "styles.css": `:root {
      --color-primary: #3b82f6;
      --spacing-4: 1rem;
      --radius-md: 0.375rem;
      --shadow-sm: 0 1px 2px rgba(0,0,0,0.05);
      --font-size-base: 1rem;
    }`,
  });
  const result = extractTokens(dir, "css");
  const cats = new Set(result.collections.map((c) => c.category));
  assert.ok(cats.has("colors"));
  assert.ok(cats.has("spacing"));
  assert.ok(cats.has("radius"));
  assert.ok(cats.has("shadows"));
  assert.ok(cats.has("typography"));
});

// --- Tailwind extraction ---

test("Tailwind: extracts colors from theme.extend", () => {
  const dir = makeProject({
    "tailwind.config.js": `module.exports = {
      theme: {
        extend: {
          colors: {
            primary: { 500: '#3b82f6', 600: '#2563eb' },
            danger: '#ef4444'
          }
        }
      }
    }`,
  });
  const result = extractTokens(dir, "tailwind");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.ok(colors, "should have colors collection");
  const map = new Map(colors!.tokens.map((t) => [t.name, t.value]));
  assert.equal(map.get("primary/500"), "#3b82f6");
  assert.equal(map.get("primary/600"), "#2563eb");
  assert.equal(map.get("danger"), "#ef4444");
});

test("Tailwind: extracts spacing and borderRadius", () => {
  const dir = makeProject({
    "tailwind.config.js": `module.exports = {
      theme: {
        extend: {
          spacing: { 1: '0.25rem', 2: '0.5rem' },
          borderRadius: { sm: '0.125rem', md: '0.375rem' }
        }
      }
    }`,
  });
  const result = extractTokens(dir, "tailwind");
  const spacing = result.collections.find((c) => c.category === "spacing");
  const radius = result.collections.find((c) => c.category === "radius");
  assert.equal(spacing?.tokens.length, 2);
  assert.equal(radius?.tokens.length, 2);
});

test("Tailwind: skips theme() and require() dynamic calls but emits warning", () => {
  const dir = makeProject({
    "tailwind.config.js": `module.exports = {
      theme: {
        extend: {
          colors: {
            primary: theme('colors.blue.500'),
            secondary: '#ff0000'
          }
        }
      }
    }`,
  });
  const result = extractTokens(dir, "tailwind");
  const colors = result.collections.find((c) => c.category === "colors");
  const map = new Map(colors!.tokens.map((t) => [t.name, t.value]));
  assert.equal(map.has("primary"), false, "dynamic theme() call should be skipped");
  assert.equal(map.get("secondary"), "#ff0000");
  assert.ok(result.warnings.some((w) => w.includes("primary")), "should warn about skipped dynamic value");
});

test("Tailwind: a commented-out key is not a token, so a baseline of the config checks clean", () => {
  // `// primary` matched as a key: two primaries, and --check compared the
  // first with the baseline's last, drifting on an unchanged project.
  const dir = makeProject({
    "tailwind.config.js": `module.exports = {
      theme: {
        extend: {
          colors: {
            // primary: "#ff0000",
            primary: "#0000ff",
            secondary: "#00ff00",
          },
        },
      },
    }`,
  });
  const result = extractTokens(dir, "tailwind");
  assert.deepEqual(result.collections.map((c) => c.tokens.map((t) => [t.name, t.value])), [[["primary", "#0000ff"], ["secondary", "#00ff00"]]]);
  assert.equal(hasDrift(compareTokens(baselineOf(result), extractTokens(dir, "tailwind"))), false);
});

test("Tailwind: a commented-out block is not read in place of the real one, and strings keep their slashes", () => {
  const dir = makeProject({
    "tailwind.config.js": `module.exports = {
      content: ["./src/**/*.{js,ts}"],
      theme: {
        /* colors: { primary: "#111111" }, */
        extend: {
          colors: {
            /* brand: "#999999", */
            primary: "#0000ff", // the brand blue
            secondary: "#00ff00",
          },
          boxShadow: { glow: "0 0 4px url('https://x.test/a')" },
        },
      },
    }`,
  });
  const result = extractTokens(dir, "tailwind");
  const tokens = (category: string) => result.collections.find((c) => c.category === category)?.tokens.map((t) => [t.name, t.value]);
  assert.deepEqual(tokens("colors"), [["primary", "#0000ff"], ["secondary", "#00ff00"]]);
  assert.deepEqual(tokens("shadows"), [["glow", "0 0 4px url('https://x.test/a')"]]);
});

test("Theme file: a commented-out key is not a token", () => {
  const dir = makeProject({
    "src/theme.ts": `export const colors = {\n  // primary: "#ff0000",\n  primary: "#0000ff", /* accent: "#00ff00", */\n};\n`,
  });
  const result = extractTokens(dir, "theme");
  assert.deepEqual(result.collections.map((c) => c.tokens.map((t) => [t.name, t.value])), [[["primary", "#0000ff"]]]);
});

test("CSS: a commented-out custom property is not a token, and doesn't override the real one", () => {
  const dir = makeProject({
    "styles.css": `:root {
      /* --color-old: #ff0000; */
      --color-primary: #0000ff; /* was --color-primary: #ff0000; */
      --font-body: "Inter /* not a comment */", sans-serif;
    }`,
  });
  const result = extractTokens(dir, "css");
  assert.deepEqual(result.collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.value])]), [
    ["colors", [["color/primary", "#0000ff"]]],
    ["typography", [["font/body", `"Inter /* not a comment */", sans-serif`]]],
  ]);
});

// --- Tailwind + CSS var resolution (shadcn/ui pattern) ---

test("Tailwind: resolves hsl(var(--name)) refs against :root in globals.css", () => {
  const dir = makeProject({
    "tailwind.config.ts": `export default {
      theme: {
        extend: {
          colors: {
            background: 'hsl(var(--background))',
            foreground: 'hsl(var(--foreground))',
            primary: 'hsl(var(--primary))'
          }
        }
      }
    }`,
    "app/globals.css": `:root {
      --background: 0 0% 100%;
      --foreground: 222.2 84% 4.9%;
      --primary: 221.2 83.2% 53.3%;
    }`,
  });
  const result = extractTokens(dir, "tailwind");
  const colors = result.collections.find((c) => c.category === "colors");
  const map = new Map(colors!.tokens.map((t) => [t.name, t.value]));
  assert.equal(map.get("background"), "hsl(0 0% 100%)");
  assert.equal(map.get("foreground"), "hsl(222.2 84% 4.9%)");
  assert.equal(map.get("primary"), "hsl(221.2 83.2% 53.3%)");
  assert.ok(result.warnings.some((w) => w.includes("Resolved CSS variable")));
});

test("Tailwind: strips <alpha-value> placeholder", () => {
  const dir = makeProject({
    "tailwind.config.ts": `export default {
      theme: { extend: { colors: { background: 'hsl(var(--background) / <alpha-value>)' } } }
    }`,
    "app/globals.css": `:root { --background: 0 0% 100%; }`,
  });
  const result = extractTokens(dir, "tailwind");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.equal(colors!.tokens[0].value, "hsl(0 0% 100%)");
});

test("Tailwind: var() ref with no matching CSS uses fallback", () => {
  const dir = makeProject({
    "tailwind.config.ts": `export default {
      theme: { extend: { colors: { brand: 'hsl(var(--missing, 200 50% 50%))' } } }
    }`,
    "app/globals.css": `:root { --other: 0 0% 100%; }`,
  });
  const result = extractTokens(dir, "tailwind");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.equal(colors!.tokens[0].value, "hsl(200 50% 50%)");
});

test("Tailwind: nested CSS var refs resolve transitively", () => {
  const dir = makeProject({
    "tailwind.config.ts": `export default {
      theme: { extend: { colors: { brand: 'hsl(var(--brand))' } } }
    }`,
    "app/globals.css": `:root {
      --brand: var(--blue-500);
      --blue-500: 221 83% 53%;
    }`,
  });
  const result = extractTokens(dir, "tailwind");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.equal(colors!.tokens[0].value, "hsl(221 83% 53%)");
});

test("Tailwind: literal values pass through unchanged when no CSS file present", () => {
  const dir = makeProject({
    "tailwind.config.ts": `export default {
      theme: { extend: { colors: { primary: '#3b82f6' } } }
    }`,
  });
  const result = extractTokens(dir, "tailwind");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.equal(colors!.tokens[0].value, "#3b82f6");
  assert.ok(!result.warnings.some((w) => w.includes("Resolved CSS variable")));
});

test("Tailwind: var() with no match and no fallback stays as raw var()", () => {
  const dir = makeProject({
    "tailwind.config.ts": `export default {
      theme: { extend: { colors: { brand: 'hsl(var(--missing))' } } }
    }`,
    "app/globals.css": `:root { --other: 0 0% 100%; }`,
  });
  const result = extractTokens(dir, "tailwind");
  const colors = result.collections.find((c) => c.category === "colors");
  assert.equal(colors!.tokens[0].value, "hsl(var(--missing))");
});

// --- Source detection ---

test("detectTokenSource: finds tailwind config", () => {
  const dir = makeProject({
    "tailwind.config.ts": `export default { theme: { extend: { colors: { brand: "#ff0000" } } } }`,
  });
  const source = detectTokenSource(dir);
  assert.equal(source?.type, "tailwind");
});

test("detectTokenSource: finds CSS custom properties", () => {
  const dir = makeProject({
    "src/styles.css": `:root { --color-primary: #3b82f6; }`,
  });
  const source = detectTokenSource(dir);
  assert.equal(source?.type, "css");
});

test("detectTokenSource: a directory linked to from inside itself is walked once, not once a link at each depth", () => {
  // Ten links of src to itself were over 100,000 walks of it, each reading
  // its CSS again: 7 seconds to detect, 29 to extract.
  const dir = makeProject({ "src/styles.css": `:root { --color-primary: #3b82f6; }` });
  for (let i = 0; i < 10; i++) symlinkSync(".", join(dir, "src", `self${i}`));
  const started = Date.now();
  assert.equal(detectTokenSource(dir)?.type, "css");
  assert.ok(Date.now() - started < 1000, `${Date.now() - started}ms`);
});

test("detectTokenSource: a directory a deep link reaches first is still walked from its own place", () => {
  // src is walked before styles, and reaches styles/z through
  // src/a/b/c/link at depth 4, too deep for its files: skipped as seen
  // when styles was walked, the project's one stylesheet would be missed.
  const dir = makeProject({ "styles/z/one/two/three/four/vars.css": `:root { --color-primary: #3b82f6; }`, "src/a/b/c/.keep": "" });
  symlinkSync(join(dir, "styles", "z"), join(dir, "src", "a", "b", "c", "link"));
  assert.equal(detectTokenSource(dir)?.path, join(dir, "styles/z/one/two/three/four/vars.css"));
});

test("detectTokenSource: returns null when nothing found", () => {
  const dir = makeProject({ "README.md": "# nothing here" });
  assert.equal(detectTokenSource(dir), null);
});

// --- Tailwind v4 @theme ---

/** Every collection as [category, [[name, value], ...]], for one deepEqual. */
function tokenTable(result: ReturnType<typeof extractTokens>) {
  return result.collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.value])]);
}

test("Tailwind v4: a CSS-first project's @theme is its token source, read by namespace", () => {
  // Nothing but @theme: no config, no :root, so no token source was found.
  const dir = makeProject({
    "src/app.css": `@import "tailwindcss";

@theme {
  --color-brand-500: oklch(62.3% 0.214 259.815);
  --color-card-foreground: #0a0a0a;
  --spacing: 0.25rem;
  --spacing-18: 4.5rem;
  --radius-card: 0.75rem;
  --shadow-soft: 0 2px 8px rgb(0 0 0 / 0.1);
  --text-hero: 3.5rem;
  --text-hero--line-height: 1.1;
  --font-display: "Satoshi", sans-serif;
  --font-weight-heavy: 850;
  --leading-snug: 1.375;
  --tracking-tightest: -0.075em;
}`,
  });
  const detected = detectTokenSource(dir);
  assert.equal(detected?.type, "tailwind");
  assert.equal(detected?.path, join(dir, "src/app.css"));
  for (const result of [extractTokens(dir), extractTokens(dir, "tailwind")]) {
    assert.equal(result.source, "tailwind");
    assert.equal(result.sourcePath, join(dir, "src/app.css"));
    assert.deepEqual(tokenTable(result), [
      ["colors", [["brand/500", "oklch(62.3% 0.214 259.815)"], ["card/foreground", "#0a0a0a"]]],
      ["spacing", [["DEFAULT", "0.25rem"], ["18", "4.5rem"]]],
      ["typography", [
        ["text/hero", "3.5rem"],
        ["font/display", `"Satoshi", sans-serif`],
        ["font/weight/heavy", "850"],
        ["leading/snug", "1.375"],
        ["tracking/tightest", "-0.075em"],
      ]],
      ["radius", [["card", "0.75rem"]]],
      ["shadows", [["soft", "0 2px 8px rgb(0 0 0 / 0.1)"]]],
    ]);
    assert.equal(result.collections[0].tokens[0].hex, "#2b7fff");
    assert.deepEqual(result.warnings, []);
  }
});

test("Tailwind v4: var() resolves against the theme, :root and Tailwind's own theme", () => {
  // shadcn/ui's v4 globals.css: @theme inline points at :root, and a
  // project's theme can name Tailwind's default palette.
  const dir = makeProject({
    "app/globals.css": `@import "tailwindcss";
@custom-variant dark (&:is(.dark *));

@theme inline {
  --radius-sm: calc(var(--radius) - 4px);
  --radius-lg: var(--radius);
  --color-background: var(--background);
  --color-primary: var(--color-blue-500);
  --color-accent: var(--color-brand);
  --color-brand: #3b82f6;
  --color-link: var(--nowhere);
}

:root {
  --radius: 0.625rem;
  --background: oklch(1 0 0);
}

.dark {
  --background: oklch(0.145 0 0);
}`,
    "node_modules/tailwindcss/theme.css": `@theme default {
  --color-blue-500: oklch(62.3% 0.214 259.815);
  --font-sans: ui-sans-serif, system-ui, sans-serif;
}`,
  });
  // :root stays the detected source, so a project like this keeps the
  // tokens it had; --source tailwind reads its @theme.
  assert.equal(detectTokenSource(dir)?.type, "css");
  const result = extractTokens(dir, "tailwind");
  assert.deepEqual(tokenTable(result), [
    ["colors", [
      ["background", "oklch(1 0 0)"],
      ["primary", "oklch(62.3% 0.214 259.815)"],
      ["accent", "#3b82f6"],
      ["brand", "#3b82f6"],
      // Kept as written, as a Tailwind config's unresolved var() is.
      ["link", "var(--nowhere)"],
    ]],
    ["radius", [["sm", "calc(0.625rem - 4px)"], ["lg", "0.625rem"]]],
  ]);
  // Tailwind's defaults resolve references but aren't the project's tokens.
  assert.equal(result.collections.flatMap((c) => c.tokens).some((t) => t.name.includes("blue") || t.name.includes("sans")), false);
  // --source css reads :root's colors, not @theme's, and its radius with
  // the scale @theme builds from it.
  assert.deepEqual(tokenTable(extractTokens(dir, "css")), [
    ["colors", [["background", "oklch(1 0 0)"]]],
    // --radius is lg, so it isn't made a variable of its own as DEFAULT.
    ["radius", [["sm", "calc(0.625rem - 4px)"], ["lg", "0.625rem"]]],
  ]);
});

test("Tailwind v4: a dark theme that sets @theme's own variables gives them dark values", () => {
  // The usual way without shadcn/ui's `@theme inline`: @theme's light value
  // was put back over the dark one, so there was no Dark mode.
  const theme = `@theme { --color-bg: #ffffff; --color-panel: var(--color-bg); --color-ink: #111111; --spacing: 4px; }
@theme inline { --color-fixed: #333333; }`;
  const set = `--color-bg: #000000; --color-fixed: #444444; --color-extra: #555555;`;
  for (const dark of [
    `@layer base { .dark { ${set} } }`,
    `@media (prefers-color-scheme: dark) { :root { ${set} } }`,
    `:root { @variant dark { ${set} } }`,
  ]) {
    const result = extractTokens(makeProject({ "src/app.css": `${theme}\n${dark}` }));
    assert.deepEqual(result.modes, ["Light", "Dark"], dark);
    assert.deepEqual(result.collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.value, t.dark?.value])]), [
      ["colors", [
        ["bg", "#ffffff", "#000000"],
        ["panel", "#ffffff", "#000000"],
        ["ink", "#111111", undefined],
        // Tailwind writes an inline variable's value into the utilities, where .dark can't change it.
        ["fixed", "#333333", undefined],
      ]],
      ["spacing", [["DEFAULT", "4px", undefined]]],
    ], dark);
    assert.deepEqual(result.warnings, [], dark);
  }

  // A dark breakpoint's isn't the dark theme's default.
  const wide = makeProject({ "src/app.css": `${theme}\n@media (min-width: 48rem) { .dark { --color-bg: #000000; } }` });
  assert.deepEqual(extractTokens(wide).modes, ["Default"]);
});

test("Tailwind v4: initial removes a variable or a namespace, and nested rules and other namespaces aren't tokens", () => {
  const dir = makeProject({
    "src/theme.css": `@theme {
  --color-red-500: #ef4444;
  --color-old: #ff0000;
  --color-old: initial;
  --spacing-*: initial;
  --spacing-4: 1rem;
  --breakpoint-3xl: 120rem;
  --text-shadow-glow: 0 0 4px #ff0000;
  --animate-wiggle: wiggle 1s ease-in-out infinite;
  @keyframes wiggle {
    0%, 100% { transform: rotate(-3deg); }
    50% { --color-not-a-token: #000; }
  }
}
/* @theme { --color-commented: #123456; } */
@theme {
  --color-*: initial;
  --color-brand: #3b82f6;
}`,
  });
  const result = extractTokens(dir);
  assert.deepEqual(tokenTable(result), [
    ["colors", [["brand", "#3b82f6"]]],
    ["spacing", [["4", "1rem"]]],
  ]);
  assert.deepEqual(result.warnings, [
    "Uncategorized: --breakpoint-3xl: 120rem",
    "Uncategorized: --text-shadow-glow: 0 0 4px #ff0000",
    "Uncategorized: --animate-wiggle: wiggle 1s ease-in-out infinite",
  ]);
});

test("Tailwind v4: a tailwind.config still comes first, and an @theme only in a comment isn't one", () => {
  const dir = makeProject({
    "tailwind.config.js": `module.exports = { theme: { extend: { colors: { brand: "#ff0000" } } } }`,
    "src/app.css": `@theme { --color-brand: #0000ff; }`,
  });
  assert.equal(detectTokenSource(dir)?.path, join(dir, "tailwind.config.js"));
  assert.deepEqual(tokenTable(extractTokens(dir)), [["colors", [["brand", "#ff0000"]]]]);

  const commented = makeProject({ "src/app.css": `@import "tailwindcss";\n/* @theme { --color-brand: #0000ff; } */\n` });
  assert.equal(detectTokenSource(commented), null);
  assert.deepEqual(extractTokens(commented, "tailwind").warnings, ["No tailwind.config or CSS @theme block found"]);
});

// --- Color hex ---

test("hex: each color token carries its sRGB hex next to the value as written", () => {
  // figma.util.rgb() takes only hex, rgb(), hsl() and lab(), so the push
  // threw on an oklch() token or bare HSL channels; it sets colors from hex.
  const dir = makeProject({
    "styles.css": `:root {
      --brand: oklch(63.7% 0.237 25.331);
      --background: 0 0% 100%;
      --ring: oklch(63.7% 0.237 25.331 / 50%);
      --color-text: currentColor;
      --color-link: var(--nowhere);
      --spacing-4: 1rem;
    }`,
  });
  const result = extractTokens(dir, "css");
  assert.deepEqual(result.collections.map((c) => [c.category, c.tokens]), [
    ["colors", [
      { name: "brand", value: "oklch(63.7% 0.237 25.331)", hex: "#fb2c36" },
      { name: "background", value: "0 0% 100%", hex: "#ffffff" },
      { name: "ring", value: "oklch(63.7% 0.237 25.331 / 50%)", hex: "#fb2c3680" },
      // Nothing to convert: no hex, rather than a guess.
      { name: "color/text", value: "currentColor" },
      { name: "color/link", value: "var(--nowhere)" },
    ]],
    ["spacing", [{ name: "spacing/4", value: "1rem", px: 16 }]],
  ]);
});

test("hex: a Tailwind color resolved from :root carries the hex of what it resolved to", () => {
  const dir = makeProject({
    "tailwind.config.ts": `export default { theme: { extend: { colors: { background: "hsl(var(--background))", brand: { 500: "#3B82F6" } } } } }`,
    "app/globals.css": `:root { --background: 222.2 84% 4.9%; }`,
  });
  const colors = extractTokens(dir).collections.find((c) => c.category === "colors");
  assert.deepEqual(colors?.tokens.map((t) => [t.name, t.value, t.hex]), [
    ["background", "hsl(222.2 84% 4.9%)", "#020817"],
    ["brand/500", "#3B82F6", "#3b82f6"],
  ]);
});

test("hex: --check compares the value, so a baseline written before hex checks clean", () => {
  const dir = makeProject({ "styles.css": `:root { --brand: oklch(63.7% 0.237 25.331); }` });
  const current = extractTokens(dir);
  assert.equal(current.collections[0].tokens[0].hex, "#fb2c36");
  const old = baselineOf({ ...current, collections: current.collections.map((c) => ({ ...c, tokens: c.tokens.map(({ name, value }) => ({ name, value })) })) });
  assert.equal(hasDrift(compareTokens(old, current)), false);
  // And a hex that differs, as a later color conversion fix might make it, is not drift.
  const shifted = baselineOf({ ...current, collections: current.collections.map((c) => ({ ...c, tokens: c.tokens.map((t) => ({ ...t, hex: "#fb2c37" })) })) });
  assert.equal(hasDrift(compareTokens(shifted, current)), false);
});

test("hex: a color whose :root value holds a var() gets the hex of what it resolves to, its value kept as written", () => {
  // :root resolves a var() only when it is the whole value, so this one had
  // no hex, and diff compared `hsl(var(--brand))` with Figma's as text.
  const dir = makeProject({ "styles.css": `:root { --brand: 210 40% 50%; --ring: hsl(var(--brand) / 50%); }` });
  const colors = extractTokens(dir).collections.find((c) => c.category === "colors");
  assert.deepEqual(colors?.tokens.map((t) => [t.name, t.value, t.hex]), [
    ["brand", "210 40% 50%", tokenColorToHex("hsl(210 40% 50%)")],
    ["ring", "hsl(var(--brand) / 50%)", tokenColorToHex("hsl(210 40% 50% / 50%)")],
  ]);
});

// --- Bare scale names and shadcn/ui v4 ---

test("CSS: a bare --radius, --spacing or --shadow is its category's DEFAULT, not uncategorized", () => {
  // shadcn/ui's :root holds its one radius as the bare --radius. Reported
  // uncategorized, it reached neither the push nor --check, so a changed
  // radius passed. DEFAULT is what @theme's bare --spacing is named.
  const dir = makeProject({
    "styles.css": `:root {
      --radius: 0.5rem;
      --spacing: 0.25rem;
      --shadow: 0 1px 2px rgb(0 0 0 / 0.05);
      --radius-card: 0.75rem;
    }`,
  });
  const result = extractTokens(dir, "css");
  assert.deepEqual(tokenTable(result), [
    ["spacing", [["DEFAULT", "0.25rem"]]],
    ["radius", [["DEFAULT", "0.5rem"], ["radius/card", "0.75rem"]]],
    ["shadows", [["DEFAULT", "0 1px 2px rgb(0 0 0 / 0.05)"]]],
  ]);
  assert.deepEqual(result.warnings, []);
});

/** shadcn/ui's v4 globals.css, cut down: @theme inline points at :root. */
const SHADCN_V4_GLOBALS = `@import "tailwindcss";
@custom-variant dark (&:is(.dark *));

@theme inline {
  --color-background: var(--background);
  --color-primary: var(--primary);
  --font-sans: var(--font-sans);
  --font-mono: var(--font-geist-mono);
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);
  --animate-accordion-down: accordion-down 0.2s ease-out;
}

:root {
  --radius: 0.625rem;
  --primary: oklch(0.205 0 0);
  --background: oklch(1 0 0);
}

.dark {
  --background: oklch(0.145 0 0);
}
`;

test("CSS: shadcn/ui v4 gives :root's colors and radius, and the radius scale @theme builds from it, in px", () => {
  // Read through :root alone, there was no radius at all, and the bare
  // --radius alone would leave the push one radius to bind sm, md, lg and
  // xl to. @theme's colors point at :root's and aren't read twice; its
  // fonts don't resolve from any stylesheet, so a warning names them.
  const dir = makeProject({ "app/globals.css": SHADCN_V4_GLOBALS });
  assert.equal(detectTokenSource(dir)?.type, "css");
  const auto = extractTokens(dir);
  assert.deepEqual(extractTokens(dir, "css"), auto);
  assert.equal(auto.source, "css");
  assert.deepEqual(auto.collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.value, t.hex ?? t.px])]), [
    ["colors", [["primary", "oklch(0.205 0 0)", "#171717"], ["background", "oklch(1 0 0)", "#ffffff"]]],
    ["radius", [
      ["sm", "calc(0.625rem - 4px)", 6],
      ["md", "calc(0.625rem - 2px)", 8],
      ["lg", "0.625rem", 10],
      ["xl", "calc(0.625rem + 4px)", 14],
    ]],
  ]);
  // --source tailwind would find them unresolved too, so it isn't offered.
  assert.deepEqual(auto.warnings, [
    "Unresolved: not read from @theme, since a var() in them doesn't resolve: typography font/sans (--font-sans is set only in terms of itself), font/mono (--font-geist-mono isn't set in :root or @theme)",
  ]);
  // The .dark block's background is the token's dark value; primary,
  // which .dark leaves alone, has none.
  assert.deepEqual(auto.modes, ["Light", "Dark"]);
  assert.deepEqual(auto.collections[0].tokens.map((t) => [t.name, t.dark]), [
    ["primary", undefined],
    ["background", { value: "oklch(0.145 0 0)", hex: "#0a0a0a" }],
  ]);

  // A baseline from before lists the colors alone, so it sees the radius
  // as added once, and nothing changed or removed.
  const colorsOnly = baselineOf({ ...auto, collections: auto.collections.filter((c) => c.category === "colors") });
  const upgraded = compareTokens(colorsOnly, auto);
  assert.deepEqual(upgraded.added.map((a) => [a.category, a.tokens.map((t) => t.name)]), [["radius", ["sm", "md", "lg", "xl"]]]);
  assert.deepEqual([upgraded.removed, upgraded.changed], [[], []]);

  // A baseline from before holds the DEFAULT that repeats lg: it checks clean.
  const withDefault = (from: TokenExtractionResult, value: string, px: number) => ({
    ...from, collections: from.collections.map((c) => (c.category === "radius" ? { ...c, tokens: [{ name: "DEFAULT", value, px }, ...c.tokens] } : c)),
  });
  const before = baselineOf(withDefault(auto, "0.625rem", 10));
  assert.equal(hasDrift(compareTokens(before, auto)), false);

  // And a changed --radius is drift on every radius, that baseline's included.
  const baseline = baselineOf(auto);
  writeFileSync(join(dir, "app/globals.css"), SHADCN_V4_GLOBALS.replace("--radius: 0.625rem", "--radius: 0.5rem"));
  assert.deepEqual(compareTokens(before, extractTokens(dir)).changed.map((c) => c.token), ["sm", "md", "lg", "xl"]);
  assert.deepEqual(compareTokens(baseline, extractTokens(dir)).changed.map((c) => [c.token, c.to]), [
    ["sm", "calc(0.5rem - 4px)"],
    ["md", "calc(0.5rem - 2px)"],
    ["lg", "0.5rem"],
    ["xl", "calc(0.5rem + 4px)"],
  ]);
});

test("CSS: only @theme variables built from :root are read through it, and :root's own declaration wins", () => {
  const dir = makeProject({
    "src/app.css": `@theme {
  --radius-card: 0.75rem;
  --spacing: var(--space-unit);
  --radius-pill: var(--radius-card);
  --radius-xs: calc(var(--radius-sm) / 2);
  --radius-sm: calc(var(--radius) - 4px);
  --color-brand: #3b82f6;
  --shadow-soft: 0 2px 4px var(--shadow-color);
  --radius-md: var(--radius);
}`,
    "src/tokens.css": `:root {
  --space-unit: 4px;
  --radius: 8px;
  --radius-md: 6px;
  --shadow-color: rgb(0 0 0 / 0.1);
}`,
  });
  const result = extractTokens(dir, "css");
  assert.deepEqual(tokenTable(result), [
    ["colors", [["shadow/color", "rgb(0 0 0 / 0.1)"]]],
    // Through another @theme variable counts.
    ["spacing", [["space/unit", "4px"], ["DEFAULT", "4px"]]],
    ["radius", [["DEFAULT", "8px"], ["radius/md", "6px"], ["xs", "calc(calc(8px - 4px) / 2)"], ["sm", "calc(8px - 4px)"]]],
    ["shadows", [["soft", "0 2px 4px rgb(0 0 0 / 0.1)"]]],
  ]);
  assert.deepEqual(result.warnings, [
    "Not read from @theme, since they aren't built from :root's variables: radius card, pill; colors brand. Pass --source tailwind to read @theme instead",
  ]);
});

test("CSS: an @theme variable built from one both declare is worked out from :root's value", () => {
  // Tailwind puts @theme's --radius in its theme layer, which :root's
  // overrides, so rounded-sm renders 4px. @theme's 1rem gave sm 12px next to
  // a DEFAULT of 8.
  const dir = makeProject({
    "app/globals.css": `@theme {
  --radius: 1rem;
  --radius-sm: calc(var(--radius) - 4px);
}
:root { --radius: 0.5rem; }`,
  });
  const result = extractTokens(dir, "css");
  assert.deepEqual(result.collections.map((c) => [c.category, c.tokens]), [
    ["radius", [{ name: "DEFAULT", value: "0.5rem", px: 8 }, { name: "sm", value: "calc(0.5rem - 4px)", px: 4 }]],
  ]);
  assert.deepEqual(result.warnings, []);
});

test("CSS: a :root for the dark color scheme doesn't override the light one", () => {
  // create-next-app's globals.css. Read in order with the rest, its dark
  // :root won, and the light theme's tokens came out #0a0a0a on #ededed.
  const globals = `@import "tailwindcss";

:root {
  --background: #ffffff;
  --foreground: #171717;
}

@theme inline {
  --color-background: var(--background);
  --color-foreground: var(--foreground);
  --font-sans: var(--font-geist-sans);
  --font-mono: var(--font-geist-mono);
}

@media (prefers-color-scheme: dark) {
  :root {
    --background: #0a0a0a;
    --foreground: #ededed;
  }
}

@media not all and (prefers-color-scheme: dark) {
  :root { --foreground: #111111; }
}
`;
  const dir = makeProject({ "app/globals.css": globals });
  const light = [["colors", [["background", "#ffffff"], ["foreground", "#111111"]]]];
  assert.deepEqual(tokenTable(extractTokens(dir)), light);
  assert.deepEqual(tokenTable(extractTokens(dir, "tailwind")).slice(0, 1), light);
  assert.deepEqual(extractTokens(dir).warnings, [
    "Unresolved: not read from @theme, since a var() in them doesn't resolve: typography font/sans (--font-geist-sans isn't set in :root or @theme), font/mono (--font-geist-mono isn't set in :root or @theme)",
  ]);
  // The dark scheme's :root is the dark theme, through @theme's var()s
  // too; the `not` one is light, so it never reaches dark.
  const dark = [["background", "#0a0a0a"], ["foreground", "#ededed"]];
  for (const source of [undefined, "tailwind"] as const) {
    assert.deepEqual(extractTokens(dir, source).collections[0].tokens.map((t) => [t.name, t.dark?.hex]), dark, String(source));
  }

  // A Tailwind config resolves against the light :root too.
  const v3 = makeProject({
    "tailwind.config.ts": `export default { theme: { extend: { colors: { background: "hsl(var(--background))" } } } }`,
    "app/globals.css": `@layer base {
  :root { --background: 0 0% 100%; }
  @media screen and (prefers-color-scheme: dark) { :root { --background: 0 0% 4%; } }
}`,
  });
  assert.deepEqual(tokenTable(extractTokens(v3)), [["colors", [["background", "hsl(0 0% 100%)"]]]]);
  assert.deepEqual(extractTokens(v3).collections[0].tokens[0].dark, { value: "hsl(0 0% 4%)", hex: "#0a0a0a" });
});

test("CSS: Tailwind v4's `@variant dark` in :root gives dark values, and leaves the light ones", () => {
  // Listed as :root's own, after its light values, the dark ones won.
  const dir = makeProject({
    "src/app.css": `@custom-variant dark (&:where(.dark, .dark *));
:root { --bg: #ffffff; --ink: #111111; @variant dark { --bg: #000000; } }
@variant dark { :root { --ink: #eeeeee; } }`,
  });
  const result = extractTokens(dir);
  assert.deepEqual(result.modes, ["Light", "Dark"]);
  assert.deepEqual(result.collections[0].tokens.map((t) => [t.name, t.value, t.dark?.value]), [
    ["bg", "#ffffff", "#000000"], ["ink", "#111111", "#eeeeee"],
  ]);
});

test("CSS: a :root in a conditional @media sets only what no other :root does, whatever their order or file", () => {
  // The last breakpoint's spacing and the high-contrast palette won, being
  // later, so Figma's variables held them.
  const dir = makeProject({
    "src/a.css": `@media print { :root { --bg: #cccccc; --late: 1px; } }
:root { --bg: #ffffff; --space-gutter: 16px; @media (width >= 48rem) { --space-gutter: 24px; } @variant md { --space-gutter: 28px; } }
@media (min-width: 768px) { :root { --space-gutter: 32px; --space-wide: 64px; } }
@media (prefers-contrast: more) { :root { --bg: #ff0000; } .dark { --bg: #ff00ff; --ink: #ffff00; } }
.dark { --bg: #000000; }
@media not screen { :root { --bg: #dddddd; } }`,
    "src/b.css": `:root { --ink: #111111; }
@media (min-width: 768px) { :root { --bg: #00ff00; } :root, .dark { --space-gutter: 40px; } }`,
  });
  const result = extractTokens(dir);
  assert.deepEqual(result.collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.value, t.dark?.value])]), [
    ["colors", [["bg", "#ffffff", "#000000"], ["ink", "#111111", undefined]]],
    // Set nowhere else, a breakpoint's own is read.
    ["spacing", [["space/gutter", "16px", undefined], ["space/wide", "64px", undefined]]],
  ]);

  // One for every screen, or for the light scheme, is no condition.
  for (const query of ["screen", "all", "only screen", "print, screen", "(prefers-color-scheme: light)", "not all and (prefers-color-scheme: dark)", "not (prefers-color-scheme: dark)"]) {
    const plain = makeProject({ "src/app.css": `:root { --bg: #ffffff; }\n@media ${query} { :root { --bg: #eeeeee; } }` });
    assert.deepEqual(tokenTable(extractTokens(plain)), [["colors", [["bg", "#eeeeee"]]]], query);
  }
});

test("CSS: an at-rule that holds on any screen by default, as `@media not print` does, is no condition", () => {
  // Taken for one, its :root lost to the plain one, and a .dark in it set no dark theme.
  const dark = extractTokens(makeProject({ "src/app.css": ":root { --bg: #ffffff; }\n@media not print { .dark { --bg: #000000; } }" }));
  assert.deepEqual(dark.modes, ["Light", "Dark"]);
  assert.deepEqual(dark.collections[0].tokens.map((t) => [t.name, t.value, t.dark?.value]), [["bg", "#ffffff", "#000000"]]);

  const bg = (atRule: string) => {
    const dir = makeProject({ "src/app.css": `:root { --bg: #ffffff; }\n${atRule} { :root { --bg: #eeeeee; } }` });
    return extractTokens(dir).collections[0].tokens[0].value;
  };
  for (const atRule of [
    "@media not print", "@media NOT Print", "@media not speech", "@media print, not print",
    // `not` negates the whole query, so a screen of any width meets this one.
    "@media not print and (min-width: 768px)",
    // No preference is set, and no colors forced, until the user does.
    "@media (prefers-reduced-motion: no-preference)", "@media screen and (prefers-contrast: no-preference)", "@media (forced-colors: none)",
    "@media not (prefers-contrast: more)", "@media not all and (prefers-reduced-motion: reduce)", "@media not (forced-colors: active)",
    // Tailwind v4's names for the same, and for `@supports`, which is no condition either.
    "@variant not-print", "@variant motion-safe", "@variant not-contrast-more", "@variant not-forced-colors", "@variant supports-[color:lab(0_0_0)]",
  ]) assert.equal(bg(atRule), "#eeeeee", atRule);
  for (const atRule of [
    "@media print", "@media not screen", "@media not all", "@media not (min-width: 768px)", "@media not all and (min-width: 768px)",
    "@media (prefers-reduced-motion: no-preference) and (min-width: 768px)",
    "@media (prefers-contrast: more)", "@media (prefers-contrast)", "@media not (prefers-contrast: no-preference)",
    "@media (forced-colors: active)", "@media not (forced-colors: none)",
    "@variant print", "@variant motion-reduce", "@variant contrast-more", "@variant forced-colors", "@variant not-md",
  ]) assert.equal(bg(atRule), "#ffffff", atRule);
});

test("CSS: an @theme variable built from :root's gets the value the dark theme sets for it", () => {
  // Set in `.dark`, it counted as :root's own and was left out of the dark
  // theme, so the token had no dark value, and no warning said so.
  const css = `:root { --radius: 8px; --shadow-color: #aaaaaa; --font-geist: Geist; }
@theme { --shadow-card: 0 1px 2px var(--shadow-color); --radius-card: calc(var(--radius) + 2px); --radius-same: calc(var(--radius) + 1px); }
@theme inline { --radius-fixed: calc(var(--radius) + 4px); --font-sans: var(--font-geist); }`;
  const set = "--shadow-card: none; --radius-card: 0px; --radius-fixed: 0px; --font-sans: Other;";
  for (const dark of [`.dark { ${set} }`, `@media (prefers-color-scheme: dark) { :root { ${set} } }`]) {
    const result = extractTokens(makeProject({ "src/app.css": `${css}\n${dark}` }), "css");
    assert.deepEqual(result.collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.value, t.dark?.value])]), [
      ["colors", [["shadow/color", "#aaaaaa", undefined]]],
      ["typography", [["font/geist", "Geist", undefined], ["font/sans", "Geist", undefined]]],
      ["radius", [
        ["DEFAULT", "8px", undefined],
        ["card", "calc(8px + 2px)", "0px"],
        ["same", "calc(8px + 1px)", undefined],
        // Tailwind writes an inline variable's value into the utilities, where .dark can't change it.
        ["fixed", "calc(8px + 4px)", undefined],
      ]],
      ["shadows", [["card", "0 1px 2px #aaaaaa", "none"]]],
    ], dark);
    assert.deepEqual(result.warnings, [], dark);
  }
});

test("CSS: the warning naming what @theme declares beyond :root names a few of a palette, not all of it", () => {
  const steps = Array.from({ length: 10 }, (_, i) => (i + 1) * 100);
  const dir = makeProject({
    "app/globals.css": `@theme {\n${steps.map((n) => `  --color-brand-${n}: #3b82f6;`).join("\n")}\n}\n:root { --background: #ffffff; }`,
  });
  assert.deepEqual(extractTokens(dir).warnings, [
    "Not read from @theme, since they aren't built from :root's variables: colors brand/100, brand/200, brand/300, brand/400, brand/500, brand/600 and 4 more. Pass --source tailwind to read @theme instead",
  ]);
});

test("order: tokens are listed as their source declares them, @theme's in its order and :root's in its", () => {
  // shadcn/ui's v4 globals.css declares its @theme colors in the reverse
  // of :root's order; each source keeps its own.
  const dir = makeProject({
    "app/globals.css": `@theme inline {
  --color-card: var(--card);
  --color-background: var(--background);
}
:root {
  --background: #ffffff;
  --card: #000000;
}`,
  });
  assert.deepEqual(tokenTable(extractTokens(dir, "tailwind")), [["colors", [["card", "#000000"], ["background", "#ffffff"]]]]);
  assert.deepEqual(tokenTable(extractTokens(dir, "css")), [["colors", [["background", "#ffffff"], ["card", "#000000"]]]]);
});

// --- px ---

test("lengthToPx: px, rem at 16px and calc() over them, and nothing for a value with no fixed length", () => {
  const cases: [string, number | null][] = [
    ["4px", 4], ["0.625rem", 10], ["-0.5rem", -8], ["0", 0], ["9999px", 9999], ["1e3px", 1000], ["1PX", 1],
    ["calc(0.625rem - 4px)", 6], ["calc(0.625rem + 16px)", 26], ["calc(0.25rem * 4)", 16], ["calc(4 * 0.25rem)", 16],
    ["calc((1rem + 2px) * 2)", 36], ["calc(calc(1rem - 2px) / 2)", 7], ["calc(0px - 4px)", -4],
    ["calc( 1rem - 4px )", 12], ["calc(1rem - -4px)", 20], ["calc(2*4px)", 8], ["CALC(1REM / 2)", 8],
    // Rounded, so binary noise doesn't make a mismatch.
    ["0.1rem", 1.6],
    // Relative to the element, or no length at all.
    ["1em", null], ["-0.025em", null], ["50%", null], ["100vw", null], ["min(1rem, 4px)", null],
    ["700", null], ["1.375", null], ["ui-sans-serif, system-ui", null], ["auto", null], ["", null],
    // Not CSS: a length and a number don't add, lengths don't multiply, and nothing divides by a length or 0.
    ["calc(1rem + 2)", null], ["calc(1px * 2px)", null], ["calc(4px / 1px)", null], ["calc(4px / 0)", null],
    ["1rem / 1.5rem", null], ["1rem 2rem", null], ["calc(1rem", null], ["calc(1rem) + 2px", null],
    // Not CSS either, though it reads as sums: arithmetic outside calc(), + or
    // - with no space on each side, which CSS reads as one dimension or two
    // values, and a unitless 0 in calc(), which is a number there.
    ["1rem/2", null], ["(4px)", null], ["4px + 2px", null],
    ["calc(1rem-4px)", null], ["calc(4px+2px)", null], ["calc(1rem -4px)", null], ["calc(1rem- 4px)", null],
    ["calc(0 + 4px)", null], ["calc(0 - 4px)", null], ["calc(0)", null],
    ["var(--radius)", null], ["calc(var(--radius) - 4px)", null],
  ];
  for (const [value, px] of cases) assert.equal(lengthToPx(value), px, value);
});

test("px: radius, spacing and font-size tokens carry their px; weights, ratios, em, fonts, shadows and colors don't", () => {
  // The skill had the agent convert rem itself, and calc() not at all.
  const dir = makeProject({
    "src/app.css": `@theme {
  --spacing: 0.25rem;
  --radius-sm: calc(var(--radius-base) - 4px);
  --radius-base: 0.625rem;
  --text-sm: 0.875rem;
  --font-weight-bold: 700;
  --leading-snug: 1.375;
  --tracking-tight: -0.025em;
  --font-display: "Satoshi", sans-serif;
  --shadow-soft: 0 2px 8px rgb(0 0 0 / 0.1);
  --color-brand: #3b82f6;
}`,
  });
  assert.deepEqual(extractTokens(dir).collections.map((c) => [c.category, c.tokens]), [
    ["colors", [{ name: "brand", value: "#3b82f6", hex: "#3b82f6" }]],
    ["spacing", [{ name: "DEFAULT", value: "0.25rem", px: 4 }]],
    ["typography", [
      { name: "text/sm", value: "0.875rem", px: 14 },
      { name: "font/weight/bold", value: "700" },
      { name: "leading/snug", value: "1.375" },
      { name: "tracking/tight", value: "-0.025em" },
      { name: "font/display", value: `"Satoshi", sans-serif` },
    ]],
    ["radius", [{ name: "sm", value: "calc(0.625rem - 4px)", px: 6 }, { name: "base", value: "0.625rem", px: 10 }]],
    ["shadows", [{ name: "soft", value: "0 2px 8px rgb(0 0 0 / 0.1)" }]],
  ]);
});

test("px: a Tailwind config's radius built on :root's --radius, as shadcn/ui v3 writes it, carries px", () => {
  const dir = makeProject({
    "tailwind.config.ts": `export default { theme: { extend: { borderRadius: { lg: "var(--radius)", md: "calc(var(--radius) - 2px)", sm: "calc(var(--radius) - 4px)" } } } }`,
    "app/globals.css": `@layer base { :root { --background: 0 0% 100%; --radius: 0.5rem; } }`,
  });
  const radius = extractTokens(dir).collections.find((c) => c.category === "radius");
  assert.deepEqual(radius?.tokens.map((t) => [t.name, t.value, t.px]), [
    ["lg", "0.5rem", 8],
    ["md", "calc(0.5rem - 2px)", 6],
    ["sm", "calc(0.5rem - 4px)", 4],
  ]);
});

test("px: a :root value that holds a var() gets the px of what it resolves to, its value kept as written", () => {
  // --check compares the value, so resolving it would be drift on every
  // baseline that has it.
  const dir = makeProject({ "styles.css": `:root { --radius: 0.5rem; --radius-sm: calc(var(--radius) - 2px); }` });
  const radius = extractTokens(dir).collections.find((c) => c.category === "radius");
  assert.deepEqual(radius?.tokens, [
    { name: "DEFAULT", value: "0.5rem", px: 8 },
    { name: "radius/sm", value: "calc(var(--radius) - 2px)", px: 6 },
  ]);
});

test("px: --check compares the value, so a baseline written before px checks clean", () => {
  const dir = makeProject({ "src/app.css": `@theme { --radius-sm: calc(0.625rem - 4px); --spacing: 0.25rem; }` });
  const current = extractTokens(dir);
  assert.ok(current.collections.every((c) => c.tokens.every((t) => t.px !== undefined)));
  const old = baselineOf({ ...current, collections: current.collections.map((c) => ({ ...c, tokens: c.tokens.map(({ name, value }) => ({ name, value })) })) });
  assert.equal(hasDrift(compareTokens(old, current)), false);
  const shifted = baselineOf({ ...current, collections: current.collections.map((c) => ({ ...c, tokens: c.tokens.map((t) => ({ ...t, px: 99 })) })) });
  assert.equal(hasDrift(compareTokens(shifted, current)), false);
});

// --- Unresolved var() ---

test("unresolved: a token whose var() didn't resolve is named in a warning, saying why", () => {
  // shadcn/ui's @theme inline sets --font-sans to itself, and next/font sets
  // --font-geist-mono at runtime. Both were listed as ordinary tokens, and
  // the push took `var(--font-sans)` for a font family.
  const theme = makeProject({
    "app/globals.css": `@theme inline {
  --font-sans: var(--font-sans);
  --font-mono: var(--font-geist-mono);
  --radius-card: calc(var(--radius) + 2px);
  --color-brand: #3b82f6;
}`,
  });
  const result = extractTokens(theme);
  assert.deepEqual(result.warnings, [
    "Unresolved: typography font/sans = var(--font-sans) (--font-sans is set only in terms of itself)",
    "Unresolved: typography font/mono = var(--font-geist-mono) (--font-geist-mono isn't set in :root or @theme)",
    "Unresolved: radius card = calc(var(--radius) + 2px) (--radius isn't set in :root or @theme)",
  ]);
  // Kept as written, with no px to guess at.
  assert.deepEqual(result.collections.find((c) => c.category === "radius")?.tokens, [{ name: "card", value: "calc(var(--radius) + 2px)" }]);

  const config = makeProject({ "tailwind.config.ts": `export default { theme: { extend: { colors: { brand: "hsl(var(--brand))", plain: "#ffffff" } } } }` });
  assert.deepEqual(extractTokens(config).warnings, [
    "Unresolved: colors brand = hsl(var(--brand)) (--brand isn't set in :root)",
  ]);
});

test("unresolved: the warning tells a loop from a variable set only in terms of itself, and says where it looked", () => {
  // Read after resolution, a loop of two looked like each set to itself.
  const css = makeProject({
    "styles.css": `:root {
  --font-a: var(--font-b);
  --font-b: var(--font-a);
  --font-c: var(--font-c);
  --font-d: calc(var(--font-d) + 1px);
  --font-e: var(--font-runtime);
  --font-f: var(--font-unset, var(--font-runtime));
  --font-g: var(--font-unset, Inter);
}`,
  });
  assert.deepEqual(extractTokens(css, "css").warnings, [
    "Unresolved: typography font/a = var(--font-a) (--font-a is in a loop of var() references)",
    "Unresolved: typography font/b = var(--font-a) (--font-a is in a loop of var() references)",
    "Unresolved: typography font/c = var(--font-c) (--font-c is set only in terms of itself)",
    "Unresolved: typography font/d = calc(var(--font-d) + 1px) (--font-d is set in terms of itself)",
    "Unresolved: typography font/e = var(--font-runtime) (--font-runtime isn't set in :root)",
    // A fallback that doesn't resolve either: both are named.
    "Unresolved: typography font/f = var(--font-unset, var(--font-runtime)) (--font-unset isn't set in :root; --font-runtime isn't set in :root)",
  ]);

  // A theme file's tokens aren't resolved against any stylesheet.
  const theme = makeProject({ "src/theme.ts": `export const colors = { brand: "var(--brand)" };` });
  assert.deepEqual(extractTokens(theme, "theme").warnings, [
    "Unresolved: colors brand = var(--brand) (--brand isn't set in the theme file)",
  ]);
});

// --- :root in a selector list ---

/** As tokens --json writes it, which leaves out a Tailwind token's undefined group. */
function asJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test("Tailwind: :root's variables are read from a selector list such as `:root, .light` in @layer base, and a theme class's aren't", () => {
  // coder's index.css declares its palette as `:root, .light { ... }`, with
  // .dark and colorblind classes after it. Only a `:root {` was read, and
  // its one held a scroll setting, so none of its 55 colors had a hex.
  const dir = makeProject({
    "tailwind.config.js": `module.exports = {
  darkMode: ["selector"],
  theme: {
    extend: {
      fontSize: {
        tiny: ["0.6875rem", "1rem"],
        body: ["0.9375rem", { lineHeight: "1.4rem", fontWeight: "450" }],
      },
      borderRadius: { lg: "var(--corner)", md: "calc(var(--corner) - 3px)" },
      colors: {
        ink: { strong: "hsl(var(--ink-strong))", soft: "hsl(var(--ink-soft))" },
        paper: { base: "hsl(var(--paper-base))", raised: { top: "hsl(var(--paper-raised-top))" } },
        accent: "hsl(var(--accent))",
        scrim: "hsla(var(--scrim))",
      },
    },
  },
  plugins: [],
};`,
    "src/main.css": `@layer base {
  :root,
  .theme-day {
    --ink-strong: 220 20% 12%;
    --ink-soft: 220 10% 40%;
    --paper-base: 0 0% 100%;
    --paper-raised-top: 40 30% 97%;
    --link-blue: 210 90% 45%;
    --accent: var(--link-blue);
    --scrim: 220 20% 12% / 60%;
    --corner: 0.625rem;
  }
  .theme-night {
    --ink-strong: 0 0% 98%;
    --paper-base: 220 20% 8%;
  }
  .theme-day-deuteranopia {
    --link-blue: 30 90% 45%;
  }
}

@layer base {
  :root { scroll-behavior: smooth; }
}
`,
  });
  const result = extractTokens(dir);
  const hex = (v: string) => tokenColorToHex(v);
  assert.deepEqual(asJson(result.collections.map((c) => [c.category, c.tokens])), [
    ["colors", [
      { name: "ink/strong", value: "hsl(220 20% 12%)", group: "ink", hex: hex("hsl(220 20% 12%)") },
      { name: "ink/soft", value: "hsl(220 10% 40%)", group: "ink", hex: hex("hsl(220 10% 40%)") },
      { name: "paper/base", value: "hsl(0 0% 100%)", group: "paper", hex: "#ffffff" },
      { name: "paper/raised/top", value: "hsl(40 30% 97%)", group: "paper/raised", hex: hex("hsl(40 30% 97%)") },
      // A var() chain resolves to the default theme's value.
      { name: "accent", value: "hsl(210 90% 45%)", hex: hex("hsl(210 90% 45%)") },
      { name: "scrim", value: "hsla(220 20% 12% / 60%)", hex: hex("hsla(220 20% 12% / 60%)") },
    ]],
    ["radius", [{ name: "lg", value: "0.625rem", px: 10 }, { name: "md", value: "calc(0.625rem - 3px)", px: 7 }]],
    // Each size's tuple gives its line height and weight, as `--text-*--line-height` and the like would.
    ["typography", [
      { name: "tiny", value: "0.6875rem", px: 11 }, { name: "body", value: "0.9375rem", px: 15 },
      { name: "font/weight/body", value: "450" }, { name: "leading/tiny", value: "1rem", px: 16 }, { name: "leading/body", value: "1.4rem", px: 22.4 },
    ]],
  ]);
  assert.ok(!result.warnings.some((w) => w.startsWith("Unresolved:")), result.warnings.join("\n"));

  // CSS mode reads the same list, and not the theme classes.
  const css = new Map(extractTokens(dir, "css").collections.flatMap((c) => c.tokens.map((t) => [t.name, t.value])));
  assert.equal(css.get("ink/strong"), "220 20% 12%");
  assert.equal(css.get("paper/base"), "0 0% 100%");
  assert.equal(css.get("accent"), "210 90% 45%");
});

test("CSS: a rule counts when its selector list holds a bare :root, not when it scopes :root to a theme, nests in one, or is the dark scheme's", () => {
  // valbuild/val declares its palette under `:host, :root, *[data-mode="light"]`.
  const dir = makeProject({
    "src/theme.css": `:host, :root, *[data-mode="light"] {
  --color-surface: #fafafa;
  --color-text: #111111;
}
:root { --color-text: #222222; }
[data-mode="dark"]:root { --color-surface: #000001; }
:root[data-theme="dark"] { --color-surface: #000002; }
.dark, [data-mode="dark"] { --color-surface: #000003; }
:root {
  &.dark { --color-surface: #000004; }
  @media (prefers-color-scheme: dark) { --color-text: #000005; }
  @media (min-width: 40rem) { --color-accent: #3355ff; }
}
.quote::before { content: "}"; }
:root { --color-border: #dddddd; }
`,
  });
  assert.deepEqual(tokenTable(extractTokens(dir, "css")), [
    ["colors", [["color/surface", "#fafafa"], ["color/text", "#222222"], ["color/accent", "#3355ff"], ["color/border", "#dddddd"]]],
  ]);
});

test("CSS: html:root, *:root and :root:root are :root, as earlier versions read them, and html alone isn't", () => {
  const alone = makeProject({ "src/app.css": `html:root { --color-ink: #111111; --radius: 4px; }` });
  assert.deepEqual(detectTokenSource(alone), { type: "css", path: join(alone, "src", "app.css") });
  assert.deepEqual(tokenTable(extractTokens(alone)), [["colors", [["color/ink", "#111111"]]], ["radius", [["DEFAULT", "4px"]]]]);

  const mixed = makeProject({
    "src/app.css": `:root { --color-paper: #ffffff; }
HTML:root { --color-ink: #111111; }
html { --color-rule: #222222; }
*:root, .light { --color-link: #0000ee; }
:root:root { --color-mark: #ffff00; }`,
  });
  assert.deepEqual(tokenTable(extractTokens(mixed, "css")), [
    ["colors", [["color/paper", "#ffffff"], ["color/ink", "#111111"], ["color/link", "#0000ee"], ["color/mark", "#ffff00"]]],
  ]);
});

test("CSS: Tailwind v4's compiled :root, :host theme in a build is not the project's :root", () => {
  // A Storybook build, or Tailwind CLI output, holds Tailwind's default
  // theme in `@layer theme { :root, :host { } }`, in a folder storysync
  // walks: read as :root, Tailwind's red-500 and font-sans became tokens.
  const globals = `@import "tailwindcss";
:root { --radius: 0.625rem; --background: oklch(1 0 0); }
@theme inline { --color-background: var(--background); --radius-sm: calc(var(--radius) - 4px); }`;
  const compiled = `@layer properties;
@layer theme, base, components, utilities;
@layer theme {
  :root, :host {
    --font-sans: ui-sans-serif, system-ui, sans-serif;
    --color-red-500: oklch(63.7% 0.237 25.331);
    --spacing: 0.25rem;
    --text-sm: 0.875rem;
  }
}
@layer base {
  html, :host { line-height: 1.5; }
}
:root { --radius: 0.625rem; --background: oklch(1 0 0); }
@layer properties {
  @supports (-webkit-hyphens: none) {
    :root, :host { --glow: #ff00ff; }
    *, ::before, ::after { --tw-border-style: solid; }
  }
}`;
  const minified = compiled.replace(/\s*\n\s*/g, "").replace(/, /g, ",").replace(/ \{/g, "{");
  const plain = makeProject({ "app/globals.css": globals });
  const expected = extractTokens(plain);
  assert.deepEqual(tokenTable(expected), [
    ["colors", [["background", "oklch(1 0 0)"]]],
    ["radius", [["DEFAULT", "0.625rem"], ["sm", "calc(0.625rem - 4px)"]]],
  ]);
  for (const [path, css] of [["storybook-static/assets/iframe-abc.css", compiled], ["src/output.css", minified]]) {
    const built = makeProject({ "app/globals.css": globals, [path]: css });
    assert.deepEqual(tokenTable(extractTokens(built)), tokenTable(expected), path);
    assert.deepEqual(tokenTable(extractTokens(built, "css")), tokenTable(expected), path);
  }

  // A :root, :host list a project writes itself, outside those layers, is read.
  const own = makeProject({ "src/app.css": `:root, :host { --color-ink: #111111; }\n@layer theme { :root { --color-paper: #ffffff; } }` });
  assert.deepEqual(tokenTable(extractTokens(own)), [["colors", [["color/ink", "#111111"], ["color/paper", "#ffffff"]]]]);
});

test("CSS: a .min.css is read as earlier versions read it, without its selector lists, and a Storybook build not at all", () => {
  // A vendored kit is minified: its `:root, .light` lists are a package's
  // palette, which no earlier version read. A build bundles the
  // stylesheets of the packages a project imports, and its folder isn't
  // walked, so neither its lists nor its plain `:root` are read.
  const dir = makeProject({
    "src/app.css": `:root { --color-brand: #ff0000; }`,
    "storybook-static/assets/iframe-1.css": `:root, .light, .light-theme { --gray-1: #fcfcfc; }
.light, :root { --color-surface: #fafafa; }
:root { --color-brand: #ff0000; }`,
    "public/vendor/kit.min.css": `:root,[data-kit-theme=light]{--kit-blue:#0d6efd}:root{--color-line:#dddddd}`,
    "src/themes.css": `:root, .light { --color-ink: #111111; }`,
  });
  for (const source of [undefined, "css"] as const) {
    assert.deepEqual(tokenTable(extractTokens(dir, source)), [
      ["colors", [["color/brand", "#ff0000"], ["color/ink", "#111111"], ["color/line", "#dddddd"]]],
    ]);
  }
});

test("CSS: an escaped quote in a class name, or a bare backtick, hides no :root rule after it", () => {
  // Tailwind compiles `after:content-['']` to the class below. Its \\' was
  // read as the start of a string, which swallowed the rest of the file,
  // the comment included, so the file had no :root at all.
  const dir = makeProject({
    "src/app.css": `.after\\:content-\\[\\'\\'\\]::after { content: ''; }
.say\\"hi { color: red; }
/* Don't read this: :root { --color-old: #999999; } */
:root { --color-ink: #111111; --tick: \`; }
:root, .light { --color-paper: #ffffff; }
:root { --color-link: #0000ee; }
.odd\\{name, :root { --color-mark: #ffff00; }`,
  });
  assert.deepEqual(detectTokenSource(dir)?.type, "css");
  assert.deepEqual(tokenTable(extractTokens(dir)), [
    ["colors", [["color/ink", "#111111"], ["color/paper", "#ffffff"], ["color/link", "#0000ee"], ["color/mark", "#ffff00"]]],
  ]);
});

test("detectTokenSource: a stylesheet whose :root is only in a selector list is CSS, after @theme and a theme file", () => {
  // `.light, :root {` was read already, as it ends in `:root {`.
  const listed = `:root, .light { --color-brand: #ff0000; }`;
  const alone = makeProject({ "src/vars.css": listed });
  assert.deepEqual(detectTokenSource(alone), { type: "css", path: join(alone, "src", "vars.css") });
  assert.deepEqual(tokenTable(extractTokens(alone)), [["colors", [["color/brand", "#ff0000"]]]]);

  // storysync read no such list before, so a project with @theme or a theme
  // file keeps the source, and the baseline, it had.
  const v4 = makeProject({ "src/app.css": `@theme { --color-brand: #0000ff; }`, "src/vars.css": listed });
  assert.equal(detectTokenSource(v4)?.type, "tailwind");
  assert.deepEqual(tokenTable(extractTokens(v4)), [["colors", [["brand", "#0000ff"]]]]);
  const themed = makeProject({ "src/tokens.ts": `export const colors = { brand: "#00ff00" };`, "src/vars.css": listed });
  assert.equal(detectTokenSource(themed)?.type, "theme");
});

// --- var() fallbacks ---

test("resolveTailwindCssRefs: a fallback holding parentheses is read whole, leaving no stray )", () => {
  // quary's `--border: var(--vscode-input-border, hsl(...))` came out as
  // `#cecece)` once --vscode-input-border resolved, and had no hex.
  const vars = new Map([["--line", "#cccccc"], ["--thin", "1px"]]);
  assert.equal(resolveTailwindCssRefs("var(--line, hsl(0 0% 80%))", vars), "#cccccc");
  assert.equal(resolveTailwindCssRefs("var(--line, var(--thin))", vars), "#cccccc");
  assert.equal(resolveTailwindCssRefs("var(--missing, hsl(0 0% 80%))", vars), "hsl(0 0% 80%)");
  assert.equal(resolveTailwindCssRefs("var(--missing, var(--line))", vars), "#cccccc");
  assert.equal(resolveTailwindCssRefs("var(--missing, var(--gone, rgb(1 2 3)))", vars), "rgb(1 2 3)");
  assert.equal(resolveTailwindCssRefs("0 0 0 var(--thin, calc(1px + 1px)) var(--line)", vars), "0 0 0 1px #cccccc");
  assert.equal(resolveTailwindCssRefs("var(--missing)", vars), "var(--missing)");
});

test("resolveTailwindCssRefs: a variable that names itself several times stops growing short of any token's length", () => {
  // Each pass multiplied it by ten: 10^8 copies after eight, and the process ran out of memory.
  const loop = new Map([["--a", Array(10).fill("var(--a)").join(" ")]]);
  const started = Date.now();
  const value = resolveTailwindCssRefs("var(--a)", loop);
  assert.ok(Date.now() - started < 1000, `${Date.now() - started}ms`);
  assert.ok(value.length <= 10_000 && value.includes("var(--a)"), value.slice(0, 100));
  // Nor is one pass built whole past it: a thousand copies of a 1MB variable
  // were a string longer than Node allows, and threw.
  const big = new Map([["--big", "x".repeat(1_000_000)]]);
  const many = Array(1000).fill("var(--big)").join(" ");
  assert.equal(resolveTailwindCssRefs(many, big), many);
});

test("Tailwind: a var() with an empty fallback and nothing set stays as written, with its warning", () => {
  assert.equal(resolveTailwindCssRefs("var(--missing,)", new Map()), "var(--missing,)");
  assert.equal(resolveTailwindCssRefs("var(--missing, )", new Map()), "var(--missing, )");
  assert.equal(resolveTailwindCssRefs("var(--set,)", new Map([["--set", "#123456"]])), "#123456");
  const dir = makeProject({
    "tailwind.config.js": `module.exports = { theme: { extend: { colors: { haze: "var(--haze,)", ink: "var(--ink)" } } } }`,
    "src/app.css": `:root { --ink: #111111; }`,
  });
  const result = extractTokens(dir);
  assert.deepEqual(tokenTable(result), [["colors", [["haze", "var(--haze,)"], ["ink", "#111111"]]]]);
  assert.ok(result.warnings.includes("Unresolved: colors haze = var(--haze,) (--haze isn't set in :root)"), result.warnings.join("\n"));
});

test("Tailwind and CSS: a var() whose fallback holds parentheses resolves, so the color gets its hex", () => {
  const dir = makeProject({
    "tailwind.config.js": `module.exports = { theme: { extend: { colors: { edge: "var(--edge)" } } } }`,
    "src/app.css": `:root {
  --vendor-edge: #c0c0c0;
  --edge: var(--vendor-edge, hsl(0 0% 80%));
  --color-rule: var(--vendor-edge, rgb(0 0 0));
}`,
  });
  assert.deepEqual(asJson(extractTokens(dir).collections[0].tokens), [{ name: "edge", value: "#c0c0c0", hex: "#c0c0c0" }]);
  // CSS mode keeps a value with a var() as written, and gives its hex.
  const rule = extractTokens(dir, "css").collections[0].tokens.find((t) => t.name === "color/rule");
  assert.deepEqual(rule, { name: "color/rule", value: "var(--vendor-edge, rgb(0 0 0))", hex: "#c0c0c0" });
});

// --- Template literals ---

test("Tailwind: a template literal is read as a string, and one with ${...} is skipped with a warning naming the token", () => {
  // langflow and ever-teams write their radius scale in backticks, which
  // were kept in the value, so it had no px.
  const dir = makeProject({
    "tailwind.config.mjs": `const base = 4;
export default {
  theme: {
    extend: {
      borderRadius: { lg: \`var(--corner)\`, md: \`calc(var(--corner) - 2px)\`, xl: \`\${base * 3}px\` },
      fontSize: { lead: [\`1.125rem\`, { lineHeight: "1.6" }], huge: \`\${base}rem\` },
      colors: { brand: \`#0f62fe\`, tint: \`\${"#0f62fe"}33\` },
    },
  },
};`,
    "src/app.css": `:root { --corner: 0.75rem; }`,
  });
  const result = extractTokens(dir);
  assert.deepEqual(asJson(result.collections.map((c) => [c.category, c.tokens])), [
    ["colors", [{ name: "brand", value: "#0f62fe", hex: "#0f62fe" }]],
    ["radius", [{ name: "lg", value: "0.75rem", px: 12 }, { name: "md", value: "calc(0.75rem - 2px)", px: 10 }]],
    ["typography", [{ name: "lead", value: "1.125rem", px: 18 }, { name: "leading/lead", value: "1.6" }]],
  ]);
  for (const warning of [
    "Skipped dynamic value: colors tint = `${\"#0f62fe\"}33`",
    "Skipped dynamic value: borderRadius xl = `${base * 3}px`",
    "Skipped dynamic value: fontSize huge = `${base}rem`",
  ]) assert.ok(result.warnings.includes(warning), `${warning}\n${result.warnings.join("\n")}`);
});

// --- Tailwind config file names ---

test("detectTokenSource: finds tailwind.config.mts and .cts after every source earlier versions found, and names one passed over", () => {
  // edu-design-system's config is tailwind.config.mts, which wasn't found.
  const config = `export default { theme: { extend: { colors: { brand: "#ff0000" } } } }`;
  for (const name of ["tailwind.config.mts", "tailwind.config.cts"]) {
    const alone = makeProject({ [name]: config });
    assert.deepEqual(detectTokenSource(alone), { type: "tailwind", path: join(alone, name) });
    const result = extractTokens(alone);
    assert.deepEqual(tokenTable(result), [["colors", [["brand", "#ff0000"]]]]);
    assert.deepEqual(result.warnings, []);

    // A project that has a source an earlier version read keeps it, and
    // its baseline, and is told of the config. --source tailwind reads it.
    const earlier: [Record<string, string>, string, string][] = [
      [{ "src/app.css": `:root { --color-brand: #000000; }` }, "css", "src/app.css"],
      [{ "src/app.css": `@theme { --color-brand: #0000ff; }` }, "tailwind", "src/app.css"],
      [{ "src/tokens.ts": `export const colors = { brand: "#00ff00" };` }, "theme", "src/tokens.ts"],
    ];
    for (const [files, type, path] of earlier) {
      const dir = makeProject({ [name]: config, ...files });
      assert.deepEqual(detectTokenSource(dir), { type, path: join(dir, path) });
      assert.ok(extractTokens(dir).warnings.includes(
        `Read ${join(dir, path)}, as earlier versions of storysync did, rather than ${join(dir, name)}, which they didn't find. Pass --source tailwind to read the config`,
      ));
      assert.deepEqual(tokenTable(extractTokens(dir, "tailwind")), [["colors", [["brand", "#ff0000"]]]]);
    }

    // One ahead of a stylesheet no earlier version read.
    const listed = makeProject({ [name]: config, "src/app.css": `:root, .light { --color-brand: #000000; }` });
    assert.deepEqual(detectTokenSource(listed), { type: "tailwind", path: join(listed, name) });
  }

  const both = makeProject({
    "tailwind.config.mts": `export default { theme: { extend: { colors: { brand: "#ff0000" } } } }`,
    "tailwind.config.ts": `export default { theme: { extend: { colors: { brand: "#00ff00" } } } }`,
  });
  assert.equal(detectTokenSource(both)?.path, join(both, "tailwind.config.ts"));
  assert.equal(extractTokens(both, "tailwind").sourcePath, join(both, "tailwind.config.ts"));
});

// --- Presets, re-exports and wrappers ---

test("Tailwind: a preset in a relative file is read as the config is, and the config wins a name they share", () => {
  // sameera/quantum's config is only `presets: [require("./tailwind.preset.js")]`,
  // which read as no tokens at all.
  const dir = makeProject({
    "tailwind.config.js": `module.exports = {
  presets: [require("./config/brand-preset")],
  content: ["./src/**/*.tsx"],
  theme: { extend: { colors: { accent: "#ff5500" } } },
};`,
    "config/brand-preset.js": `module.exports = {
  theme: {
    extend: {
      colors: { accent: "#0055ff", surface: "hsl(var(--surface))" },
      borderRadius: { card: "var(--card-radius)" },
    },
  },
};`,
    "src/app.css": `:root { --surface: 0 0% 98%; --card-radius: 12px; }`,
  });
  const result = extractTokens(dir);
  assert.deepEqual(tokenTable(result), [
    ["colors", [["surface", "hsl(0 0% 98%)"], ["accent", "#ff5500"]]],
    ["radius", [["card", "12px"]]],
  ]);
  assert.ok(!result.warnings.some((w) => w.includes("statically") || w.includes("Unresolved")), result.warnings.join("\n"));
});

test("Tailwind: a config's theme key replaces a preset's, and every extend adds to it, as Tailwind merges them", () => {
  const preset = `module.exports = {
  theme: {
    colors: { canvas: "#aaaaaa", line: "#000000" },
    extend: { spacing: { gutter: "1rem" }, colors: { glow: "#ff00ff" } },
  },
};`;
  const cases: [string, string[][]][] = [
    // theme.colors replaces the preset's theme.colors, but its extend stays.
    [`theme: { colors: { ink: "#111111" } }`, [["ink", "#111111"], ["glow", "#ff00ff"]]],
    // theme.extend.colors adds to them, and wins a name.
    [`theme: { extend: { colors: { ink: "#111111", line: "#222222" } } }`, [["canvas", "#aaaaaa"], ["glow", "#ff00ff"], ["ink", "#111111"], ["line", "#222222"]]],
    // Both: the config's theme.colors, then each extend on top.
    [`theme: { colors: { ink: "#111111" }, extend: { colors: { mark: "#ffff00" } } }`, [["ink", "#111111"], ["glow", "#ff00ff"], ["mark", "#ffff00"]]],
  ];
  for (const [theme, colors] of cases) {
    const dir = makeProject({
      "tailwind.config.js": `module.exports = { presets: [require("./preset.js")], ${theme} };`,
      "preset.js": preset,
    });
    assert.deepEqual(tokenTable(extractTokens(dir)), [["colors", colors], ["spacing", [["gutter", "1rem"]]]], theme);
  }

  // A later preset's theme key replaces an earlier one's.
  const two = makeProject({
    "tailwind.config.js": `module.exports = { presets: [require("./preset.js"), require("./later.js")] };`,
    "preset.js": preset,
    "later.js": `module.exports = { theme: { colors: { paper: "#ffffff" } } };`,
  });
  assert.deepEqual(tokenTable(extractTokens(two)), [["colors", [["paper", "#ffffff"], ["glow", "#ff00ff"]]], ["spacing", [["gutter", "1rem"]]]]);
});

test("Tailwind: a preset declared above the config in its own file leaves the config's theme its own", () => {
  // JavaScript runs a preset declared in the file only above the config,
  // where its theme was the first in the file, read as the config's.
  const dir = makeProject({
    "tailwind.config.js": `const base = {
  theme: { extend: { colors: { canvas: "#aaaaaa", line: "#000000" } } },
};

module.exports = {
  presets: [base],
  content: [],
  theme: { extend: { colors: { ink: "#bbbbbb", line: "#111111" } } },
};`,
  });
  const result = extractTokens(dir);
  assert.deepEqual(tokenTable(result), [["colors", [["canvas", "#aaaaaa"], ["ink", "#bbbbbb"], ["line", "#111111"]]]]);
  assert.ok(!result.warnings.some((w) => w.includes("statically")), result.warnings.join("\n"));

  // Through a const, as a typed config is exported.
  const typed = makeProject({
    "tailwind.config.ts": `const base = { theme: { colors: { canvas: "#aaaaaa" } } };
const config: Config = { presets: [base], theme: { extend: { spacing: { gutter: "1rem" } } } };
export default config;`,
  });
  assert.deepEqual(tokenTable(extractTokens(typed)), [["colors", [["canvas", "#aaaaaa"]]], ["spacing", [["gutter", "1rem"]]]]);

  // With no theme of the config's own, the local preset's is the first in
  // the file, but it is still a preset: a later one's theme.colors wins.
  const ranked = makeProject({
    "tailwind.config.js": `const base = { theme: { colors: { canvas: "#aaaaaa" }, extend: { spacing: { gutter: "1rem" } } } };
module.exports = { presets: [base, require("./brand.js")], content: [] };`,
    "brand.js": `module.exports = { theme: { colors: { ink: "#111111" } } };`,
  });
  assert.deepEqual(tokenTable(extractTokens(ranked)), [["colors", [["ink", "#111111"]]], ["spacing", [["gutter", "1rem"]]]]);
});

test("Tailwind: a preset imported by name from a TypeScript file is that export, not another in the file", () => {
  const dir = makeProject({
    "tailwind.config.ts": `import type { Config } from "tailwindcss";
import { studioPreset } from "./src/theme/preset";

export default { presets: [studioPreset], content: [] } satisfies Config;`,
    "src/theme/preset.ts": `import type { Config } from "tailwindcss";

export const unrelated = { theme: { colors: { wrong: "#000000" } } };

export const studioPreset = {
  theme: { extend: { spacing: { gutter: "1.5rem" }, colors: { brand: { 500: "#7c3aed" } } } },
} satisfies Partial<Config>;`,
  });
  assert.deepEqual(asJson(extractTokens(dir).collections.map((c) => [c.category, c.tokens])), [
    ["colors", [{ name: "brand/500", value: "#7c3aed", group: "brand", hex: "#7c3aed" }]],
    ["spacing", [{ name: "gutter", value: "1.5rem", px: 24 }]],
  ]);
});

test("Tailwind: a preset storysync can't read is named in a warning, never read as silently empty", () => {
  // zenkigen's and medusa's presets are packages, and Sundsvall's is built
  // by preset(): each gave no tokens and no warning.
  const dir = makeProject({
    "tailwind.config.js": `import shared from "@acme/tailwind-config";
import makePreset from "./preset-factory";
const legacy = require("@acme/legacy-preset");

module.exports = {
  presets: [shared, makePreset({ dense: true }), legacy, require("./missing-preset")],
  content: [],
};`,
    "preset-factory.js": `export default function makePreset() { return { theme: {} }; }`,
  });
  const config = join(dir, "tailwind.config.js");
  {
    const result = extractTokens(dir);
    assert.deepEqual(result.collections, []);
    assert.deepEqual(result.warnings.filter((w) => w.startsWith(config)), [
      `${config} takes the preset shared, from the package @acme/tailwind-config, which storysync can't read statically, so the tokens it declares are missing`,
      `${config} takes the preset makePreset(), from ./preset-factory, built by a function call, which storysync can't read statically, so the tokens it declares are missing`,
      `${config} takes the preset legacy, from the package @acme/legacy-preset, which storysync can't read statically, so the tokens it declares are missing`,
      `${config} takes the preset require("./missing-preset"), but storysync can't find ./missing-preset, so the tokens it declares are missing`,
    ]);
  }

  // A preset's own presets are named, not followed.
  const nested = makeProject({
    "tailwind.config.cjs": `module.exports = { presets: [require("./base.cjs")] };`,
    "base.cjs": `module.exports = { presets: [require("./deeper.cjs")], theme: { extend: { colors: { brand: "#123456" } } } };`,
  });
  {
    const result = extractTokens(nested);
    assert.deepEqual(tokenTable(result), [["colors", [["brand", "#123456"]]]]);
    assert.ok(result.warnings.includes(`${join(nested, "base.cjs")} takes presets of its own, require("./deeper.cjs"), which storysync doesn't follow, so the tokens they declare are missing`), result.warnings.join("\n"));
  }
});

test("Tailwind: a config that re-exports another is read through it when it is relative, and a wrapper is named", () => {
  const relative = makeProject({
    "tailwind.config.js": `module.exports = require("./tailwind.base.cjs");`,
    "tailwind.base.cjs": `module.exports = { theme: { extend: { colors: { brand: "#123456" } } } };`,
  });
  assert.deepEqual(tokenTable(extractTokens(relative)), [["colors", [["brand", "#123456"]]]]);

  const cases: [Record<string, string>, (config: string) => string][] = [
    // snowball-tech's config is this one line.
    [{ "tailwind.config.ts": `export { default } from "@acme/design-tokens/tailwind";` },
      (config) => `${config} re-exports its config from @acme/design-tokens/tailwind, a package, which storysync can't read statically, so the tokens it declares are missing`],
    // The theme passed to a wrapper is read; what the wrapper adds isn't.
    [{ "tailwind.config.js": `module.exports = withBrand({ content: [], theme: { extend: { colors: { brand: "#123456" } } } });` },
      (config) => `${config} passes its config through withBrand(), which storysync can't read statically: the theme passed to it is read, but any tokens the function adds are missing`],
    [{ "tailwind.config.js": `const config = withBrand(base);\nmodule.exports = config;` },
      (config) => `${config} builds its config with withBrand(), which storysync can't read statically, so the tokens it adds are missing`],
    // A wrapper passed no theme gives every token.
    [{ "tailwind.config.js": `module.exports = withBrand({ content: [], plugins: [] });` },
      (config) => `${config} builds its config with withBrand(), which storysync can't read statically, so the tokens it adds are missing`],
    [{ "tailwind.config.js": `const config = require("@acme/ui/tailwind")("docs");\nconfig.content = [];\nmodule.exports = config;` },
      (config) => `${config} builds its config with require("@acme/ui/tailwind")(), which storysync can't read statically, so the tokens it adds are missing`],
  ];
  for (const [files, warning] of cases) {
    const dir = makeProject(files);
    const result = extractTokens(dir);
    const expected = warning(join(dir, Object.keys(files)[0]));
    assert.ok(result.warnings.includes(expected), `${expected}\n${result.warnings.join("\n")}`);
  }
});

test("Tailwind: a config spread in at the top of the exported one is read when relative, and named when not", () => {
  // A monorepo app's config is often its shared config spread in, with
  // its own content globs: that read as empty, and the warning blamed
  // Tailwind's default theme.
  const base = `module.exports = { theme: { extend: { colors: { brand: "#123456" } } } };`;
  const required = makeProject({
    "apps/web/tailwind.config.js": `module.exports = { ...require("../../packages/ui/tailwind.base.js"), content: ["./src/**/*.tsx"] };`,
    "packages/ui/tailwind.base.js": base,
  });
  {
    const result = extractTokens(join(required, "apps", "web"));
    assert.deepEqual(tokenTable(result), [["colors", [["brand", "#123456"]]]]);
    assert.ok(!result.warnings.some((w) => w.startsWith("Read no colors")), result.warnings.join("\n"));
  }

  const imported = makeProject({
    "tailwind.config.ts": `import base from "./tailwind.base";
export default { ...base, content: [] };`,
    "tailwind.base.ts": `export default { theme: { extend: { colors: { brand: "#123456" } } } };`,
  });
  assert.deepEqual(tokenTable(extractTokens(imported)), [["colors", [["brand", "#123456"]]]]);

  // A theme after the spread replaces the spread's, as in JavaScript.
  const replaced = makeProject({
    "tailwind.config.js": `const base = require("./tailwind.base.js");
module.exports = { ...base, theme: { extend: { colors: { ink: "#111111" } } } };`,
    "tailwind.base.js": base,
  });
  assert.deepEqual(tokenTable(extractTokens(replaced)), [["colors", [["ink", "#111111"]]]]);

  const packaged = makeProject({
    "tailwind.config.js": `const shared = require("@acme/tailwind-config");
module.exports = { ...shared, content: [] };`,
  });
  const config = join(packaged, "tailwind.config.js");
  {
    const result = extractTokens(packaged);
    assert.ok(result.warnings.includes(
      `${config} spreads in shared, from the package @acme/tailwind-config, which storysync can't read statically, so the tokens it declares are missing`,
    ), result.warnings.join("\n"));
    assert.ok(!result.warnings.some((w) => w.startsWith("Read no colors")), result.warnings.join("\n"));
  }
});

test("Tailwind: a preset built by a call, or required from a path worked out at run time, is named as such", () => {
  const dir = makeProject({
    "tailwind.config.js": `const path = require("path");
function makePreset() { return { theme: {} }; }
module.exports = {
  presets: [makePreset(), require(path.join(__dirname, "preset")), require(\`./\${"preset"}\`)],
  content: [],
};`,
  });
  const config = join(dir, "tailwind.config.js");
  assert.deepEqual(extractTokens(dir).warnings.filter((w) => w.startsWith(config)), [
    `${config} takes the preset makePreset(), built by a function call, which storysync can't read statically, so the tokens it declares are missing`,
    `${config} takes the preset require(path.join(__dirname, "preset")), whose path is worked out when the config runs, which storysync can't read statically, so the tokens it declares are missing`,
    `${config} takes the preset require(\`./\${"preset"}\`), whose path is worked out when the config runs, which storysync can't read statically, so the tokens it declares are missing`,
  ]);

  // The theme passed to a wrapper such as defineConfig() is read.
  const wrapped = makeProject({
    "tailwind.config.ts": `export default defineConfig({ theme: { extend: { colors: { brand: "#123456" } } } });`,
  });
  assert.deepEqual(tokenTable(extractTokens(wrapped)), [["colors", [["brand", "#123456"]]]]);
});

test("Tailwind: a config with no theme storysync reads says so, and a theme exported on its own is read", () => {
  const empty = makeProject({ "tailwind.config.js": `module.exports = { content: [], plugins: [require("some-palette-plugin")] };` });
  assert.ok(extractTokens(empty).warnings.includes(
    `Read no colors, spacing, borderRadius, fontFamily, fontSize, fontWeight, lineHeight, letterSpacing or boxShadow from the theme of ${join(empty, "tailwind.config.js")}. Tailwind's default theme isn't read, nor what a plugin adds`,
  ));

  // An ES module config can export its keys one by one.
  const named = makeProject({
    "tailwind.config.js": `export const content = ["./src/**/*.tsx"];
export const theme = { extend: { colors: { brand: "#0f62fe" } } };`,
  });
  assert.deepEqual(tokenTable(extractTokens(named)), [["colors", [["brand", "#0f62fe"]]]]);

  // edu-design-system's theme is `{ ...applyTailwindConfig(edsTokens) }`.
  const spread = makeProject({ "tailwind.config.ts": `export default { theme: { ...buildTheme(tokens) } };` });
  assert.ok(extractTokens(spread).warnings.includes(
    `The theme in ${join(spread, "tailwind.config.ts")} spreads in buildTheme(tokens), which storysync can't read statically, so the tokens it adds are missing`,
  ));
});

test("Tailwind: a daisyUI theme named mytheme, or a plugin's own theme option, above the config's theme isn't read as it", () => {
  // `mytheme: {` ends in `theme: {`, so daisyUI's was read as the config's
  // theme, and every token of the real one was lost.
  const theme = `theme: { extend: { colors: { brand: "#123456" } } }`;
  const daisyui = `daisyui: { themes: [{ mytheme: { primary: "#a991f7" } }] }`;
  for (const config of [
    `module.exports = { ${daisyui}, ${theme} };`,
    `module.exports = { ${daisyui}, "theme": { extend: { colors: { brand: "#123456" } } } };`,
    `module.exports = withBrand({ ${daisyui}, ${theme} });`,
    `module.exports = { plugins: [ui({ theme: { colors: { primary: "#a991f7" } } })], ${theme} };`,
  ]) {
    const dir = makeProject({ "tailwind.config.js": config });
    assert.deepEqual(tokenTable(extractTokens(dir)), [["colors", [["brand", "#123456"]]]], config);
  }
});

test("Tailwind: a key set in both theme and theme.extend is read from both, extend winning a name, as Tailwind merges them", () => {
  // Where extend had a key, theme's own was dropped, with no warning,
  // though the same theme over a preset was read whole.
  const dir = makeProject({
    "tailwind.config.js": `module.exports = { theme: {
  extend: {
    colors: { mark: "#ffff00", line: "#222222" },
    spacing: { gutter: "2rem" },
    borderRadius: { pill: "999px" },
    fontSize: { sm: "0.8rem", hero: ["4rem", { lineHeight: "1.1" }] },
    fontWeight: { heavy: "850" },
  },
  colors: { ink: "#111111", line: "#000000" },
  spacing: { a: "1px" },
  fontSize: { sm: ["0.875rem", "1.25rem"], base: ["1rem", "1.5rem"] },
  fontWeight: { base: "450" },
  boxShadow: { card: "0 1px 2px #000000" },
} };`,
  });
  const result = extractTokens(dir);
  assert.deepEqual(tokenTable(result), [
    ["colors", [["ink", "#111111"], ["mark", "#ffff00"], ["line", "#222222"]]],
    ["spacing", [["a", "1px"], ["gutter", "2rem"]]],
    ["radius", [["pill", "999px"]]],
    // extend's sm has no line height, and theme's isn't its.
    ["typography", [
      ["base", "1rem"], ["sm", "0.8rem"], ["hero", "4rem"],
      ["font/weight/base", "450"], ["font/weight/heavy", "850"],
      ["leading/base", "1.5rem"], ["leading/hero", "1.1"],
    ]],
    ["shadows", [["card", "0 1px 2px #000000"]]],
  ]);
  assert.deepEqual(result.warnings, []);

  // A value of theme's own that the text can't read is named, once.
  const dynamic = makeProject({
    "tailwind.config.js": "module.exports = { theme: { extend: { colors: { mark: `${m}` } }, colors: { ink: `${i}`, paper: '#ffffff' } } };",
  });
  const read = extractTokens(dynamic);
  assert.deepEqual(tokenTable(read), [["colors", [["paper", "#ffffff"]]]]);
  assert.deepEqual(read.warnings.filter((w) => w.startsWith("Skipped")).sort(), ["Skipped dynamic value: colors ink = `${i}`", "Skipped dynamic value: colors mark = `${m}`"]);

  // Another key's nested one of the same name is no theme key.
  const nested = makeProject({
    "tailwind.config.js": `module.exports = { theme: { brand: { colors: { no: "#000000" } }, extend: { colors: { mark: "#ffff00" } } } };`,
  });
  assert.deepEqual(tokenTable(extractTokens(nested)), [["colors", [["mark", "#ffff00"]]]]);
});

test("Tailwind: a value extend sets in another shape replaces theme's own, as Tailwind merges only an object with an object", () => {
  // `brand` was listed beside extend's `brand/500`, and the other way round.
  for (const [key, theme, extend, expected] of [
    ["colors", `brand: "#111111"`, `brand: { 500: "#333333" }`, { "brand/500": "#333333" }],
    ["colors", `brand: { 500: "#111111", 600: "#121212" }`, `brand: "#222222"`, { brand: "#222222" }],
    ["colors", `brand: { 500: "#111111" }`, `brand: { 600: "#222222" }`, { "brand/500": "#111111", "brand/600": "#222222" }],
    ["colors", `brand: { deep: { 1: "#111111" }, pale: "#eeeeee" }, brandish: "#444444"`, `brand: { deep: "#222222" }`, { "brand/pale": "#eeeeee", brandish: "#444444", "brand/deep": "#222222" }],
    ["borderRadius", `card: "4px"`, `card: { sm: "2px" }`, { "card/sm": "2px" }],
    // One the text can't read replaces it too, though a spread only adds to an object.
    ["colors", `brand: "#111111", ink: "#000000"`, `brand: tint(2)`, { ink: "#000000" }],
    ["colors", `brand: { 500: "#111111" }, ink: "#000000"`, "brand: `${tint}`", { ink: "#000000" }],
    ["colors", `brand: { 500: "#111111" }, ink: "#000000"`, `brand: { ...tints, 600: "#222222" }`, { "brand/500": "#111111", ink: "#000000", "brand/600": "#222222" }],
    ["colors", `brand: "#111111", ink: "#000000"`, `brand: { ...tints }`, { ink: "#000000" }],
    // A size's line height is part of it.
    ["fontSize", `sm: ["0.875rem", "1.25rem"], lg: ["1.125rem", "1.75rem"]`, `sm: "0.8rem"`, { lg: "1.125rem", sm: "0.8rem", "leading/lg": "1.75rem" }],
  ] as [string, string, string, Record<string, string>][]) {
    const read = (files: Record<string, string>) => Object.fromEntries(extractTokens(makeProject(files)).collections.flatMap((c) => c.tokens.map((t) => [t.name, t.value])));
    const own = `module.exports = { theme: { ${key}: { ${theme} }, extend: { ${key}: { ${extend} } } } };`;
    assert.deepEqual(read({ "tailwind.config.js": own }), expected, own);
    // The same over a preset's.
    for (const base of [`${key}: { ${theme} }`, `extend: { ${key}: { ${theme} } }`]) {
      const config = `module.exports = { presets: [require("./base.js")], theme: { extend: { ${key}: { ${extend} } } } };`;
      assert.deepEqual(read({ "tailwind.config.js": config, "base.js": `module.exports = { theme: { ${base} } };` }), expected, `${extend} over the preset's ${base}`);
    }
  }

  // A line height of its own isn't the size's to take along.
  const dir = makeProject({
    "tailwind.config.js": `module.exports = { presets: [require("./base.js")], theme: { extend: { fontSize: { sm: "0.8rem" } } } };`,
    "base.js": `module.exports = { theme: { extend: { fontSize: { sm: ["0.875rem", "1.25rem"] }, lineHeight: { sm: "1.2" }, fontFamily: { weight: "Inter" }, fontWeight: { sm: "450" } } } };`,
  });
  assert.deepEqual(tokenTable(extractTokens(dir)), [["typography", [["font/weight", "Inter"], ["font/weight/sm", "450"], ["leading/sm", "1.2"], ["sm", "0.8rem"]]]]);
});

test("Tailwind and theme files: a key nested in another isn't read for one of its name at the top", () => {
  // The first `colors: {` at any depth was read, so a plugin's above the
  // theme's own was listed in its place, and beside extend's too.
  const names = (path: string, text: string, others: Record<string, string> = {}) =>
    extractTokens(makeProject({ [path]: text, ...others })).collections.flatMap((c) => c.tokens.map((t) => t.name));
  const plugin = `typography: { DEFAULT: { css: { x: 1 }, colors: { no: "#000000" } } }`;
  const own = `colors: { ink: "#111111" }`;
  const mark = `colors: { mark: "#ffff00" }`;
  for (const [theme, expected] of [
    [`${plugin}, ${own}, extend: { ${mark} }`, ["ink", "mark"]],
    [`${plugin}, ${own}`, ["ink"]],
    [`${own}, extend: { ${plugin}, ${mark} }`, ["ink", "mark"]],
    [`${own}, extend: { ${plugin} }`, ["ink"]],
    [`${plugin}, "colors": { ink: "#111111" }, 'extend': { ${mark} }`, ["ink", "mark"]],
    [`screens: { extend: { colors: { no: "#000000" } } }, extend: { ${mark} }`, ["mark"]],
    // Written with no spaces.
    [`typography:{colors:{no:"#000000"}},colors:{ink:"#111111"},extend:{colors:{mark:"#ffff00"}}`, ["ink", "mark"]],
  ] as [string, string[]][]) {
    assert.deepEqual(names("tailwind.config.js", `module.exports = { theme: { ${theme} } };`), expected, theme);
    assert.deepEqual(names("tailwind.config.js", `module.exports = { presets: [require("./preset.js")] };`, { "preset.js": `module.exports = { theme: { ${theme} } };` }), expected, `preset ${theme}`);
  }
  assert.deepEqual(names("src/theme.ts", `export default { components: { button: { colors: { no: "#000000" } } }, ${own} };`), ["ink"]);

  // With none at the top, the first nested one is read, as it was.
  assert.deepEqual(names("src/theme.ts", `export default { light: { ${own} }, dark: { ${mark} } };`), ["ink"]);
  assert.deepEqual(names("tailwind.config.js", `module.exports = { theme: { extend: Object.assign({}, { ${mark} }) } };`), ["mark"]);
});

test("Tailwind: a value that names something else is resolved by running the config, or left out with a warning, never a token as its name", () => {
  // `primary: colors.indigo` was a color token whose value was the text
  // `colors.indigo`, and a shorthand key was dropped, both with no warning.
  const config = `const colors = require("./palette");
const brand = "#123456";
const accent = "#abcdef";
const _500 = "#6b7280";
module.exports = { content: [], theme: { extend: {
  colors: {
    primary: colors.indigo,
    danger: colors.red[500],
    brand: brand,
    accent,
    grey: { ...colors.grey, 900: "#1a1a1a", 500: _500 },
    ink: "#111111",
    mixed: "#" + colors.hex,
    ring: 'rgb(1 2 3)',
  },
  spacing: { none: 0, pull: -4, half: .5, tiny: 1e-3, wide: 1_000, gap: "1rem" },
  boxShadow: { layered: ["0 1px #000000", "0 2px #000000"], drawn: ["0 1px #000000", colors.shadow] },
  fontSize: { ...colors.sizes, hero: "4rem" },
} } };
`;
  const palette = `module.exports = { indigo: { 500: "#6366f1", 600: "#4f46e5" }, red: { 500: "#ef4444" }, grey: { 100: "#eeeeee" }, hex: "222222", shadow: "0 3px #000000", sizes: { body: "1rem" } };\n`;
  const literals = [
    ["spacing", [["none", "0"], ["pull", "-4"], ["half", ".5"], ["tiny", "1e-3"], ["wide", "1000"], ["gap", "1rem"]]],
    ["typography", [["hero", "4rem"]]],
    ["shadows", [["layered", `["0 1px #000000", "0 2px #000000"]`]]],
  ];
  // Not loadable: the literals are read, and each of the rest is named.
  const text = makeProject({ "tailwind.config.js": config, "palette.js": palette });
  {
    const result = extractTokens(text);
    assert.deepEqual(tokenTable(result), [
      ["colors", [["grey/900", "#1a1a1a"], ["ink", "#111111"], ["ring", "rgb(1 2 3)"]]],
      ...literals,
    ]);
    assert.deepEqual(result.warnings.filter((w) => w.startsWith("Skipped")).sort(), [
      "Skipped dynamic value: boxShadow drawn = [\"0 1px #000000\", colors.shadow]",
      "Skipped dynamic value: colors accent = accent",
      "Skipped dynamic value: colors brand = brand",
      "Skipped dynamic value: colors danger = colors.red[500]",
      "Skipped dynamic value: colors grey = ...colors.grey",
      "Skipped dynamic value: colors grey/500 = _500",
      "Skipped dynamic value: colors mixed = \"#\" + colors.hex",
      "Skipped dynamic value: colors primary = colors.indigo",
      "Skipped dynamic value: fontSize = ...colors.sizes",
    ]);
    assert.ok(result.warnings.some((w) => w.startsWith("Could not load ")), result.warnings.join("\n"));
  }

  // Loadable: every one has its value.
  const loaded = extractTokens(projectWithTailwind(config, { "palette.js": palette }));
  assert.match(loaded.warnings[0], /^Loaded .*tailwind\.config\.js as Tailwind does/);
  assert.equal(loaded.warnings.length, 1, loaded.warnings.join("\n"));
  assert.deepEqual(Object.fromEntries(loaded.collections.find((c) => c.category === "colors")!.tokens.map((t) => [t.name, t.value])), {
    "primary/500": "#6366f1", "primary/600": "#4f46e5", danger: "#ef4444", brand: "#123456", accent: "#abcdef",
    "grey/100": "#eeeeee", "grey/500": "#6b7280", "grey/900": "#1a1a1a", ink: "#111111", mixed: "#222222", ring: "rgb(1 2 3)",
  });
  assert.ok(loaded.collections.some((c) => c.tokens.some((t) => t.name === "body" && t.value === "1rem")));
});

test("Theme file: a value that names something else is left out with a warning, and a literal's text is kept as it was", () => {
  const dir = makeProject({
    "src/theme.ts": `const blue = "#0000ff";
export const colors = { primary: blue, link: palette.blue[500], blue, ink: "#111111", deep: 0x0000ff };
export const typography = { sm: ["0.875rem", { lineHeight: "1.25rem" }], base: 16, quote: 'it\\'s' };`,
  });
  const result = extractTokens(dir, "theme");
  assert.deepEqual(tokenTable(result), [
    ["colors", [["ink", "#111111"], ["deep", "0x0000ff"]]],
    ["typography", [["sm", `["0.875rem", { lineHeight: "1.25rem" }]`], ["base", "16"], ["quote", "it\\'s"]]],
  ]);
  assert.deepEqual([...result.warnings].sort(), [
    "Skipped dynamic value: colors blue = blue",
    "Skipped dynamic value: colors link = palette.blue[500]",
    "Skipped dynamic value: colors primary = blue",
  ]);
});

// --- Config warnings ---

test("Tailwind: a plugin's require() doesn't warn that values may be missing, and one elsewhere does", () => {
  // Every shadcn/ui v3 config, and coder's, requires its plugins, so the
  // warning was on nearly every config, where it pointed at nothing missing.
  const plugins = makeProject({
    "tailwind.config.js": `module.exports = {
  theme: { extend: { colors: { brand: "#123456" } } },
  plugins: [require("tailwindcss-animate"), require("@tailwindcss/typography")],
};`,
  });
  assert.deepEqual(extractTokens(plugins).warnings, []);

  const palette = makeProject({
    "tailwind.config.js": `const palette = require("./palette");
module.exports = { theme: { extend: { colors: { brand: "#123456" } } } };`,
  });
  assert.deepEqual(extractTokens(palette).warnings, ["Config uses require() - some values may not be extracted"]);
});

// --- Drift detection ---

const FIXED_TIMESTAMP = "2026-01-01T00:00:00.000Z";

test("drift: detects added and removed tokens", () => {
  const baseline: TokenBaseline = {
    version: 1,
    source: "tailwind",
    sourcePath: "/fake",
    collections: [{ category: "colors", tokens: [{ name: "old", value: "#000" }] }],
    generatedAt: FIXED_TIMESTAMP,
  };
  const current = {
    source: "tailwind" as const,
    sourcePath: "/fake",
    collections: [{ category: "colors" as const, tokens: [{ name: "new", value: "#fff" }] }],
    warnings: [],
  };
  const drift = compareTokens(baseline, current);
  assert.ok(hasDrift(drift));
  assert.ok(drift.added.some((a) => a.tokens.some((t) => t.name === "new")));
  assert.ok(drift.removed.some((r) => r.tokens.some((t) => t.name === "old")));
});

test("drift: detects changed values", () => {
  const baseline: TokenBaseline = {
    version: 1,
    source: "css",
    sourcePath: "/fake",
    collections: [{ category: "colors", tokens: [{ name: "primary", value: "#000" }] }],
    generatedAt: FIXED_TIMESTAMP,
  };
  const current = {
    source: "css" as const,
    sourcePath: "/fake",
    collections: [{ category: "colors" as const, tokens: [{ name: "primary", value: "#fff" }] }],
    warnings: [],
  };
  const drift = compareTokens(baseline, current);
  assert.ok(hasDrift(drift));
  assert.equal(drift.changed.length, 1);
  assert.equal(drift.changed[0].from, "#000");
  assert.equal(drift.changed[0].to, "#fff");
});

test("drift: identical tokens report no drift", () => {
  const collections = [{ category: "colors" as const, tokens: [{ name: "primary", value: "#000" }] }];
  const baseline: TokenBaseline = {
    version: 1,
    source: "css",
    sourcePath: "/fake",
    collections,
    generatedAt: FIXED_TIMESTAMP,
  };
  const drift = compareTokens(baseline, {
    source: "css" as const, sourcePath: "/fake", collections, warnings: [],
  });
  assert.equal(hasDrift(drift), false);
});

/** A baseline as `tokens --json` would write it for this extraction. */
function baselineOf(result: ReturnType<typeof extractTokens>): TokenBaseline {
  return { version: 1, source: result.source, sourcePath: result.sourcePath, modes: result.modes, collections: result.collections, generatedAt: FIXED_TIMESTAMP };
}

test("drift: a category a theme file splits across exports is compared whole", () => {
  // fontSizes and fontWeights are both typography collections. Keyed by
  // category, only the last was compared: a changed font size passed, and
  // dropping fontWeights reported the unchanged sizes as added.
  const theme = (sm: string, weights: boolean) =>
    `export const colors = { primary: "#0000ff" };\n` +
    `export const fontSizes = { sm: "${sm}", md: "16px" };\n` +
    (weights ? `export const fontWeights = { regular: "400", bold: "700" };\n` : "");
  const dir = makeProject({ "src/theme.ts": theme("14px", true) });
  const baseline = baselineOf(extractTokens(dir));
  assert.equal(baseline.collections.filter((c) => c.category === "typography").length, 2);

  writeFileSync(join(dir, "src/theme.ts"), theme("99px", true));
  assert.deepEqual(compareTokens(baseline, extractTokens(dir)), {
    added: [],
    removed: [],
    changed: [{ category: "typography", token: "sm", from: "14px", to: "99px" }],
  });

  writeFileSync(join(dir, "src/theme.ts"), theme("14px", false));
  const drift = compareTokens(baseline, extractTokens(dir));
  assert.deepEqual(drift.added, []);
  assert.deepEqual(drift.changed, []);
  assert.deepEqual(drift.removed.map((r) => r.tokens.map((t) => t.name)), [["regular", "bold"]]);
});

test("drift: a name listed twice compares once, the last of it winning on both sides", () => {
  // Every current entry was compared with the baseline's last, so a baseline
  // taken from the same extraction reported drift, and no new one could fix it.
  const collections = [{ category: "colors" as const, tokens: [{ name: "primary", value: "#ff0000" }, { name: "primary", value: "#0000ff" }] }];
  const current = { source: "tailwind" as const, sourcePath: "/fake", collections, warnings: [] };
  assert.equal(hasDrift(compareTokens(baselineOf(current), current)), false);
  const once = { ...current, collections: [{ category: "colors" as const, tokens: [{ name: "primary", value: "#0000ff" }] }] };
  assert.equal(hasDrift(compareTokens(baselineOf(current), once)), false);
});

// --- Baseline files ---

test("readTokenBaseline: returns null for a missing file, for the caller to report", () => {
  const dir = makeProject({});
  assert.equal(readTokenBaseline(join(dir, "nope.json")), null);
});

test("readTokenBaseline: reads the output of tokens --json", () => {
  const dir = makeProject({
    "baseline.json": JSON.stringify({ source: "css", sourcePath: "tokens.css", collections: [{ category: "colors", tokens: [] }], warnings: [], summary: {} }),
  });
  assert.equal(readTokenBaseline(join(dir, "baseline.json"))?.collections[0].category, "colors");
});

test("readTokenBaseline: rejects JSON that is not a baseline, such as a saved passing --check", () => {
  const dir = makeProject({ "check.json": `{"drift":false}`, "broken.json": "{" });
  assert.throws(() => readTokenBaseline(join(dir, "check.json")), /has no "collections", so it is not a baseline/);
  assert.throws(() => readTokenBaseline(join(dir, "broken.json")), /is not valid JSON/);
});

test("readTokenBaseline: rejects collections and tokens that are not what tokens --json writes", () => {
  const dir = makeProject({
    "empty-collection.json": `{"collections":[{}]}`,
    "no-tokens.json": `{"collections":[{"category":"colors"}]}`,
    "no-category.json": `{"collections":[{"tokens":[]}]}`,
    "null-collection.json": `{"collections":[null]}`,
    "unnamed-token.json": `{"collections":[{"category":"colors","tokens":[{"value":"#fff"}]}]}`,
    "numeric-value.json": `{"collections":[{"category":"spacing","tokens":[{"name":"4","value":4}]}]}`,
    "null-token.json": `{"collections":[{"category":"colors","tokens":[null]}]}`,
    "valueless-dark.json": `{"collections":[{"category":"colors","tokens":[{"name":"bg","value":"#fff","dark":{"hex":"#000"}}]}]}`,
  });
  for (const name of ["empty-collection", "no-tokens", "no-category", "null-collection"]) {
    assert.throws(() => readTokenBaseline(join(dir, `${name}.json`)), /has a collection without a "category" and a "tokens" list, so it is not a baseline$/, name);
  }
  assert.throws(() => readTokenBaseline(join(dir, "unnamed-token.json")), /has a colors token without a "name" and a "value", so it is not a baseline$/);
  assert.throws(() => readTokenBaseline(join(dir, "numeric-value.json")), /has a spacing token without a "name" and a "value"/);
  assert.throws(() => readTokenBaseline(join(dir, "null-token.json")), /has a colors token without/);
  // Compared as a string, a dark value without one crashed the check.
  assert.throws(() => readTokenBaseline(join(dir, "valueless-dark.json")), /has a colors token whose "dark" has no "value", so it is not a baseline$/);
});

test("readTokenBaseline: an empty collections list is a baseline", () => {
  const dir = makeProject({ "empty.json": `{"collections":[]}` });
  assert.deepEqual(readTokenBaseline(join(dir, "empty.json"))?.collections, []);
});

test("baselineCommand: creates the directory the redirect writes into", () => {
  assert.equal(
    baselineCommand(".storysync/tokens-baseline.json"),
    "mkdir -p -- .storysync && storysync tokens --json > .storysync/tokens-baseline.json",
  );
  assert.equal(baselineCommand("baseline.json"), "storysync tokens --json > baseline.json");
});

test("baselineCommand: repeats --project and --source so the baseline matches what --check extracts", () => {
  assert.equal(
    baselineCommand("b.json", { project: "packages/ui", source: "css" }),
    "storysync tokens --project packages/ui --source css --json > b.json",
  );
  assert.equal(baselineCommand("b.json", { project: "." }), "storysync tokens --json > b.json");
});

test("baselineCommand: ends mkdir's options, so a directory starting with a dash is made, not read as one", () => {
  assert.equal(
    baselineCommand("-p/tokens.json"),
    "mkdir -p -- -p && storysync tokens --json > -p/tokens.json",
  );
  assert.equal(
    baselineCommand("--help me/tokens.json"),
    "mkdir -p -- '--help me' && storysync tokens --json > '--help me/tokens.json'",
  );
});

test("baselineCommand: quotes paths the shell would split", () => {
  assert.equal(
    baselineCommand("my tokens/base's.json"),
    `mkdir -p -- 'my tokens' && storysync tokens --json > 'my tokens/base'\\''s.json'`,
  );
});

test("CSS: each token gets the dark theme's value, from every dark selector, a later one winning, and a light-only project has none", () => {
  // tokens read the light theme alone, and warned of the dark one, so the
  // push made one mode and an audit of shadcn/ui compared half its colors.
  const dir = makeProject({
    "app/globals.css": `@custom-variant dark (&:is(.dark *));
:root { --background: #ffffff; --foreground: #171717; --muted: #f5f5f5; --radius: 0.625rem; }
.dark { --background: #0a0a0a; --foreground: #ededed; }
[data-theme="dark"] { --background: #000000; --ring: #333333; }
.darker { --muted: #111111; }
.dark .card { --muted: #222222; }
:root { &.dark { --radius: 0.5rem; } }
@media (prefers-color-scheme: dark) { :root { --background: #0b0b0b; } }
`,
  });
  {
    const result = extractTokens(dir);
    assert.deepEqual(result.modes, ["Light", "Dark"]);
    assert.deepEqual(result.collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.dark])]), [
      ["colors", [
        ["background", { value: "#0b0b0b", hex: "#0b0b0b" }],
        ["foreground", { value: "#ededed", hex: "#ededed" }],
        // .darker is no dark theme, and .dark .card sets a card's.
        ["muted", undefined],
      ]],
      ["radius", [["DEFAULT", { value: "0.5rem", px: 8 }]]],
    ]);
    assert.equal(result.warnings.some((w) => /light theme/i.test(w)), false, result.warnings.join("\n"));
  }

  const light = makeProject({ "app/globals.css": `:root { --background: #ffffff; }\n.card { --inset: 4px; }\n` });
  {
    const result = extractTokens(light);
    // The one mode Tokens step 3 makes, named as the skill names it.
    assert.deepEqual(result.modes, ["Default"]);
    assert.equal(result.collections[0].tokens[0].dark, undefined);
    // A baseline an earlier build wrote names its one mode Light: it checks clean, its dark theme read.
    assert.equal(hasDrift(compareTokens(baselineOf({ ...result, modes: ["Light"] }), extractTokens(light))), false);
  }

  // A theme file holds no stylesheet's dark theme.
  const theme = makeProject({ "src/theme.ts": `export const colors = { primary: "#0000ff" };`, "src/app.css": `.dark { --primary: #ffffff; }` });
  {
    const result = extractTokens(theme, "theme");
    assert.deepEqual([result.modes, result.collections[0].tokens[0].dark], [["Default"], undefined]);
  }
});

test("CSS: a built Storybook's stylesheet, and Tailwind's own --tw- variables, are no dark theme", () => {
  // storybook build writes the stories' compiled CSS to storybook-static,
  // where a dark: utility sets --tw- variables under .dark: neither is the
  // project's dark theme.
  const dir = makeProject({
    "src/globals.css": `:root { --background: #ffffff; --ring: #999999; }\n.dark { --background: #0a0a0a; }\n`,
    "storybook-static/assets/iframe-abc123.css": `:root { --background: #ffffff; }\n.dark { --background: #010101; --ring: #333333; }\n.dark\\:shadow-xs:is(.dark *) { --tw-shadow: 0 1px 2px #0000000d; }\n`,
    "src/compiled.css": `:root { --tw-ring-offset-width: 0px; }\n.dark\\:ring:is(.dark *) { --tw-ring-color: #333333; --ring: #444444; }\n`,
    "out/_next/static/css/app.css": `.dark { --ring: #555555; }\n`,
    "coverage/lcov-report/base.css": `.dark { --ring: #666666; }\n`,
  });
  const result = extractTokens(dir);
  const colors = result.collections.find((c) => c.category === "colors");
  assert.deepEqual(colors?.tokens.map((t) => [t.name, t.dark?.hex]), [["background", "#0a0a0a"], ["ring", undefined]]);
  assert.equal(JSON.stringify(result).includes("storybook-static"), false, "the built bundle is read as a source");
});

test("Tailwind config: shadcn/ui v3's hsl(var()) colors get .dark's channels, and radius its --radius", () => {
  const dir = makeProject({
    "tailwind.config.js": `module.exports = { darkMode: ["class"], theme: { extend: {
  colors: { background: "hsl(var(--background))", primary: { DEFAULT: "hsl(var(--primary))", foreground: "hsl(var(--primary-foreground))" } },
  borderRadius: { lg: "var(--radius)", md: "calc(var(--radius) - 2px)" },
} } };`,
    "app/globals.css": `@tailwind base;
@layer base {
  :root { --background: 0 0% 100%; --primary: 240 5.9% 10%; --primary-foreground: 0 0% 98%; --radius: 0.5rem; }
  .dark { --background: 240 10% 3.9%; --primary: 0 0% 98%; --primary-foreground: 240 5.9% 10%; --radius: 0.75rem; }
}`,
  });
  const result = extractTokens(dir);
  assert.equal(result.source, "tailwind");
  assert.deepEqual(result.collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.hex ?? t.px, t.dark?.hex ?? t.dark?.px])]), [
    ["colors", [["background", "#ffffff", "#09090b"], ["primary/DEFAULT", "#18181b", "#fafafa"], ["primary/foreground", "#fafafa", "#18181b"]]],
    ["radius", [["lg", 8, 12], ["md", 6, 10]]],
  ]);
  assert.equal(result.collections[0].tokens[0].dark?.value, "hsl(240 10% 3.9%)");
});

test("drift: a dark value is compared against a baseline that read the dark theme, and an earlier one's is left alone", () => {
  const globals = (bg: string, darkBg: string, darkFg = "#ededed") =>
    `:root { --background: ${bg}; --foreground: #171717; }\n.dark { --background: ${darkBg}; --foreground: ${darkFg}; }\n`;
  const dir = makeProject({ "app/globals.css": globals("#ffffff", "#0a0a0a") });
  {
    const before = extractTokens(dir);
    const baseline = baselineOf(before);
    assert.equal(hasDrift(compareTokens(baseline, before)), false);

    // A changed dark value is drift on that token's dark theme alone.
    writeFileSync(join(dir, "app/globals.css"), globals("#ffffff", "#000000"));
    const darker = compareTokens(baseline, extractTokens(dir));
    assert.deepEqual(darker.changed, [{ category: "colors", token: "background", from: "#0a0a0a", to: "#000000", mode: "Dark" }]);

    // A dark value that goes, leaving the light one, changed to it.
    writeFileSync(join(dir, "app/globals.css"), globals("#ffffff", "#0a0a0a", "#171717"));
    assert.deepEqual(compareTokens(baseline, extractTokens(dir)).changed, [{ category: "colors", token: "foreground", from: "#ededed", to: "#171717", mode: "Dark" }]);

    // An earlier storysync's baseline has no dark values and no modes: it
    // still checks clean, saying the dark theme wasn't compared.
    const { modes: _modes, ...old } = baseline;
    const oldBaseline = { ...old, collections: before.collections.map((c) => ({ ...c, tokens: c.tokens.map(({ dark: _dark, ...t }) => t) })) };
    const fromOld = compareTokens(oldBaseline, extractTokens(dir));
    assert.deepEqual([hasDrift(fromOld), fromOld.darkNotChecked], [false, true]);
  }

  // A light value that changes, with no dark value on either side, changed once.
  const plain = makeProject({ "app/globals.css": `:root { --background: #ffffff; --muted: #eeeeee; }\n.dark { --background: #0a0a0a; }\n` });
  {
    const baseline = baselineOf(extractTokens(plain));
    writeFileSync(join(plain, "app/globals.css"), `:root { --background: #ffffff; --muted: #dddddd; }\n.dark { --background: #0a0a0a; }\n`);
    assert.deepEqual(compareTokens(baseline, extractTokens(plain)).changed, [{ category: "colors", token: "muted", from: "#eeeeee", to: "#dddddd" }]);
  }
});

// --- Base styles (figma code's evidence where no class names a token) ---

test("base styles: shadcn/ui's @layer base gives body's text-foreground and *'s border-border and outline-ring, with the rule", () => {
  const dir = makeProject({
    "app/globals.css": `@import "tailwindcss";
:root { --background: oklch(1 0 0); --foreground: oklch(0.145 0 0); --card-foreground: oklch(0.145 0 0); --border: oklch(0.922 0 0); --input: oklch(0.922 0 0); --ring: oklch(0.708 0 0); }
@layer base {
  * {
    @apply border-border outline-ring/50;
  }
  body {
    @apply bg-background text-foreground;
  }
}`,
  });
  assert.deepEqual(extractTokens(dir).defaults, [
    { property: "border-color", token: "border", from: "app/globals.css, @layer base: * { @apply border-border outline-ring/50 }" },
    { property: "outline-color", token: "ring", from: "app/globals.css, @layer base: * { @apply border-border outline-ring/50 }" },
    { property: "color", token: "foreground", from: "app/globals.css, @layer base: body { @apply bg-background text-foreground }" },
  ]);
});

test("base styles: the nearest selector's color wins, a value no token names ends one, and other rules don't count", () => {
  const names = ["foreground", "muted/foreground", "border", "input", "primary", "ring"];
  const dir = makeProject({
    "src/base.css": `body { color: hsl(var(--foreground)); border-color: var(--input); }
html { color: var(--muted-foreground); }
*, ::before, ::after { border-color: var(--color-border); outline-color: var(--ring); }
* { outline: 2px solid transparent; }
.dark body { color: var(--primary); }
@media (prefers-color-scheme: dark) { body { color: var(--primary); } }
@layer components { * { color: var(--primary); } }
body { @apply hover:text-primary; }
:root { --x: 1px; }`,
  });
  // body hands its color down nearer than html, whatever their order;
  // body's border-color is body's own; the outline shorthand resets it.
  assert.deepEqual(baseDefaults(dir, names), [
    { property: "color", token: "foreground", from: "src/base.css: body { color: hsl(var(--foreground)) }" },
    { property: "border-color", token: "border", from: "src/base.css: *, ::before, ::after { border-color: var(--color-border) }" },
  ]);
  // A later `color: red` on body ends what it set.
  writeFileSync(join(dir, "src/base.css"), "body { color: var(--foreground); }\nbody { color: red; }\n");
  assert.deepEqual(baseDefaults(dir, names), []);
});

test("base styles: stylesheets that set a default to different tokens leave it out; agreeing ones keep it", () => {
  const names = ["foreground", "card/foreground", "border"];
  const dir = makeProject({
    "app/globals.css": "@layer base { body { @apply text-foreground; } * { @apply border-border; } }",
    "src/other.css": "body { color: var(--card-foreground); } * { border-color: var(--border); }",
  });
  assert.deepEqual(baseDefaults(dir, names).map((d) => [d.property, d.token]), [["border-color", "border"]]);
});

test("radius: a DEFAULT that repeats a step in every mode is left out; one that differs is kept", () => {
  const radius = (tokens: TokenExtractionResult["collections"][number]["tokens"]) => [{ category: "radius" as const, tokens }];
  const names = (c: TokenExtractionResult["collections"]) => c.flatMap((x) => x.tokens.map((t) => t.name));
  assert.deepEqual(names(withoutRepeatedDefault(radius([{ name: "DEFAULT", value: "0.625rem", px: 10 }, { name: "lg", value: "0.625rem", px: 10 }]))), ["lg"]);
  // A baseline from before has no px: the value is worked out.
  assert.deepEqual(names(withoutRepeatedDefault(radius([{ name: "DEFAULT", value: "0.5rem" }, { name: "md", value: "8px" }]))), ["md"]);
  // A Tailwind config's own DEFAULT, the `rounded` step, stays.
  assert.deepEqual(names(withoutRepeatedDefault(radius([{ name: "DEFAULT", value: "0.25rem", px: 4 }, { name: "sm", value: "0.125rem", px: 2 }]))), ["DEFAULT", "sm"]);
  // So does one whose dark value differs.
  assert.deepEqual(names(withoutRepeatedDefault(radius([
    { name: "DEFAULT", value: "0.5rem", px: 8, dark: { value: "0.75rem", px: 12 } }, { name: "lg", value: "0.5rem", px: 8 },
  ]))), ["DEFAULT", "lg"]);
  // Spacing's DEFAULT is a step of its own.
  assert.deepEqual(names(withoutRepeatedDefault([{ category: "spacing", tokens: [{ name: "DEFAULT", value: "4px", px: 4 }, { name: "1", value: "4px", px: 4 }] }])), ["DEFAULT", "1"]);
});

test("Tailwind and theme files: a bracket inside a quoted string doesn't end the block it is in", () => {
  // Counted as the block's own, the brace lost every token after it.
  const spacing = `spacing: { "}": "1px", gap: "a}b]c", 4: "1rem" }`;
  const colors = `colors: { note: "}", brand: "#ff0000" }`;
  const named = `export const colors = { note: "}", brand: "#ff0000" };\nexport const spacing = { gap: "a}b]c", 4: "1rem" };`;
  for (const [file, content, source] of [
    ["tailwind.config.ts", `export default { theme: { extend: { ${colors}, ${spacing} } } }`, "tailwind"],
    ["src/theme.ts", named, "theme"],
    ["src/theme.ts", `export default { ${colors}, ${spacing} };`, "theme"],
  ] as const) {
    const dir = makeProject({ [file]: content });
    const read = extractTokens(dir, source).collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.value])]);
    assert.deepEqual(read, [
      ["colors", [["note", "}"], ["brand", "#ff0000"]]],
      ["spacing", [["gap", "a}b]c"], ["4", "1rem"]]],
    ], content);
  }
});

test("Tailwind: an apostrophe in a comment left after a quote-holding regex doesn't hide a block's end", () => {
  // stripComments takes the regex's quote for a string's start and leaves the
  // comment in. Its apostrophe then hid the closing brace, so spacing and
  // radius were read as colors, under wrong names and with no warning.
  const dir = makeProject({
    "tailwind.config.js": `const strip = (s) => s.replace(/"/g, "");
module.exports = { theme: { extend: {
  colors: {
    // the brand's red, a primary's
    brand: '#ff0000',
  },
  spacing: { gap: '4px' },
} } };`,
  });
  assert.deepEqual(
    extractTokens(dir, "tailwind").collections.map((c) => [c.category, c.tokens.map((t) => [t.name, t.value])]),
    [["colors", [["brand", "#ff0000"]]], ["spacing", [["gap", "4px"]]]],
  );
});

test("Theme files: a string continued on the next line ends where it closes, with Windows line endings too", () => {
  // The backslash skipped only the \r of a \r\n, and the \n ended the string.
  // Its closing quote then opened another, and spacing was read as a color.
  for (const nl of ["\n", "\r\n"]) {
    const dir = makeProject({ "src/theme.ts": `export const colors = { red: "#f\\${nl}00", ink: "#111" };${nl}export const spacing = { gap: "4px" };${nl}` });
    assert.deepEqual(
      extractTokens(dir, "theme").collections.map((c) => [c.category, c.tokens.map((t) => t.name)]),
      [["colors", ["red", "ink"]], ["spacing", ["gap"]]],
      JSON.stringify(nl),
    );
  }
});

test("Tailwind: a config's font families, weights, line heights and letter spacing are read as a CSS theme's, and push as Figma's family", () => {
  // coder's config: its fontFamily was skipped, with no warning, so the push
  // made no font family variable, and each size's line height and weight
  // went with it.
  const dir = makeProject({
    "tailwind.config.js": `module.exports = {
  theme: {
    extend: {
      fontFamily: {
        sans: \`"Geist Variable", system-ui, sans-serif\`,
        mono: ["Geist Mono Variable", "monospace"],
        display: [['"Cal Sans"', "sans-serif"], { fontFeatureSettings: '"ss01"' }],
      },
      fontSize: {
        "2xs": ["0.625rem", "0.875rem"],
        xs: ["0.75rem", { lineHeight: "1rem", fontWeight: "500", letterSpacing: "0.01em" }],
        base: "1rem",
      },
      fontWeight: { semi: 550 },
      lineHeight: { snug: "1.375" },
      letterSpacing: { tight: "-0.025em" },
    },
  },
};`,
  });
  const result = extractTokens(dir, "tailwind");
  assert.deepEqual(asJson(result.collections.find((c) => c.category === "typography")!.tokens), [
    { name: "2xs", value: "0.625rem", px: 10 },
    { name: "xs", value: "0.75rem", px: 12 },
    { name: "base", value: "1rem", px: 16 },
    { name: "font/sans", value: '"Geist Variable", system-ui, sans-serif' },
    { name: "font/mono", value: "Geist Mono Variable, monospace" },
    { name: "font/display", value: '"Cal Sans", sans-serif' },
    { name: "font/weight/semi", value: "550" },
    { name: "font/weight/xs", value: "500" },
    { name: "leading/snug", value: "1.375" },
    { name: "leading/2xs", value: "0.875rem", px: 14 },
    { name: "leading/xs", value: "1rem", px: 16 },
    { name: "tracking/tight", value: "-0.025em" },
    { name: "tracking/xs", value: "0.01em" },
  ]);
  assert.ok(!result.warnings.some((w) => /Skipped|Read no/.test(w)), result.warnings.join("\n"));
  // Pushed, a family is the one Figma has, not the stack, and each size's line height and weight a number.
  const typography = variablesFromTokens(result).collections.find((c) => c.category === "typography")!;
  const pushed = Object.fromEntries(typography.variables.map((v) => [v.name, [v.type, v.scopes.join(), v.light]]));
  assert.deepEqual(pushed["font/sans"], ["STRING", "FONT_FAMILY", "Geist"]);
  assert.deepEqual(pushed["font/mono"], ["STRING", "FONT_FAMILY", "Geist Mono"]);
  assert.deepEqual(pushed["font/display"], ["STRING", "FONT_FAMILY", "Cal Sans"]);
  assert.deepEqual(pushed["font/weight/xs"], ["FLOAT", "FONT_WEIGHT", 500]);
  assert.deepEqual(pushed["leading/xs"], ["FLOAT", "LINE_HEIGHT", 16]);
  assert.deepEqual(pushed.xs, ["FLOAT", "FONT_SIZE", 12]);
});

/**
 * A project whose tailwindcss is a stand-in for Tailwind 3's loadConfig
 * and resolveConfig, over a default theme of a few values a key: it merges
 * presets, plugins' configs and extend, and calls a key that is a function,
 * as Tailwind does.
 */
function projectWithTailwind(config: string, files: Record<string, string> = {}): string {
  const dir = makeTempDir("storysync-tw-load-");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write("package.json", JSON.stringify({ name: "app", private: true }));
  write("tailwind.config.js", config);
  write("node_modules/tailwindcss/package.json", JSON.stringify({ name: "tailwindcss", version: "3.4.0" }));
  write("node_modules/tailwindcss/loadConfig.js", "module.exports = (path) => require(path);\n");
  write("node_modules/tailwindcss/colors.js", `
const colors = { transparent: "transparent", black: "#000000", white: "#fff", gray: { 100: "#f3f4f6", 500: "#6b7280" }, sky: { 500: "#0ea5e9" } };
module.exports = { ...colors, get lightBlue() { return this.sky; } };
`);
  write("node_modules/tailwindcss/defaultTheme.js", `module.exports = {
  colors: ({ colors: { lightBlue, ...colors } }) => colors,
  spacing: { 1: "0.25rem", 2: "0.5rem", 4: "1rem" }, borderRadius: { sm: "0.125rem", lg: "0.5rem" },
  fontFamily: { sans: ["ui-sans-serif", "system-ui", "sans-serif"], serif: ["ui-serif", "serif"] },
  fontSize: { sm: ["0.875rem", { lineHeight: "1.25rem" }], base: ["1rem", { lineHeight: "1.5rem" }] },
  fontWeight: { medium: "500", bold: "700" }, lineHeight: { tight: "1.25", loose: "2" }, letterSpacing: { wide: "0.025em", wider: "0.05em" },
};
`);
  write("node_modules/tailwindcss/resolveConfig.js", `
const isObject = (value) => Object.prototype.toString.call(value) === "[object Object]";
const merge = (base, over) => {
  const merged = { ...base };
  for (const [key, value] of Object.entries(over)) merged[key] = isObject(merged[key]) && isObject(value) ? merge(merged[key], value) : value;
  return merged;
};
// The layers a config is made of, the one that wins last.
const layersOf = (given) => {
  const config = typeof given === "function" ? given() : given;
  const plugins = (config.plugins || []).map((plugin) => (plugin.__isOptionsFunction ? plugin() : plugin).config || {});
  return [...(config.presets || [{ presets: [], theme: require("./defaultTheme") }]).flatMap(layersOf), ...plugins, config].map((layer) => ({ theme: layer.theme || layer }));
};
module.exports = (config) => {
  const themes = layersOf(config).map(({ theme }) => theme);
  const own = Object.assign({}, ...themes.map(({ extend, ...theme }) => theme));
  const theme = (path) => path.split(".").slice(1).reduce((value, name) => value && value[name], valueOf(path.split(".")[0]));
  const call = (value) => (typeof value === "function" ? value({ theme, colors: require("./colors") }) : value);
  const valueOf = (key) => {
    const over = themes.map(({ extend }) => (extend || {})[key]).filter((value) => value !== undefined);
    return over.length ? [own[key], ...over].map(call).reduce((base, value) => merge(base || {}, value)) : call(own[key]);
  };
  const keys = Object.keys(Object.assign({}, own, ...themes.map(({ extend }) => extend)));
  return { theme: Object.fromEntries(keys.map((key) => [key, valueOf(key)])) };
};
`);
  for (const [path, text] of Object.entries(files)) write(path, text);
  return dir;
}

test("Tailwind: a config text can't read whole is loaded as Tailwind does, and its resolved theme read, less the defaults", () => {
  // A package's preset and a function's config were named in a warning,
  // and their tokens were missing, though Tailwind runs the config anyway.
  const dir = projectWithTailwind(
    `const withBrand = (config) => ({ ...config, presets: [require("@acme/preset")] });
module.exports = withBrand({ content: [], theme: { extend: { colors: { accent: "#abcdef" }, borderRadius: { pill: "999px" } } } });
`,
    { "node_modules/@acme/preset/index.js": `module.exports = { theme: { extend: { colors: { brand: { DEFAULT: "#123456", fg: "#fefefe" } } } } };\n` },
  );
  const result = extractTokens(dir, "tailwind");
  const names = result.collections.flatMap((c) => c.tokens.map((t) => `${c.category}:${t.name}=${t.value}`)).sort();
  assert.deepEqual(names, ["colors:accent=#abcdef", "colors:brand/DEFAULT=#123456", "colors:brand/fg=#fefefe", "radius:pill=999px"]);
  assert.match(result.warnings[0], /^Loaded .*tailwind\.config\.js as Tailwind does, by running it, since reading it as text left some of it unread/);
  assert.ok(!result.warnings.some((w) => /can't read statically/.test(w)), result.warnings.join("\n"));
});

test("Tailwind: a config loaded as Tailwind does gives its font families, weights, line heights and letter spacing, less the defaults", () => {
  const dir = projectWithTailwind(`const fonts = require("./fonts");
module.exports = { content: [], theme: { extend: {
  fontFamily: { sans: ["Geist Variable", ...fonts.fallback], mono: '"Geist Mono Variable", monospace' },
  fontSize: { xs: ["0.75rem", { lineHeight: "1rem", fontWeight: "500" }] },
  fontWeight: { medium: "500", semi: "550" },
  lineHeight: { tight: "1.25", roomy: "1.75" },
  letterSpacing: { wide: "0.025em", snug: "-0.01em" },
} } };
`, { "fonts.js": `module.exports = { fallback: ["system-ui", "sans-serif"] };\n` });
  const result = extractTokens(dir, "tailwind");
  assert.match(result.warnings[0], /^Loaded .*tailwind\.config\.js as Tailwind does/);
  const names = result.collections.flatMap((c) => c.tokens.map((t) => `${c.category}:${t.name}=${t.value}`)).sort();
  assert.deepEqual(names, [
    "typography:font/mono=\"Geist Mono Variable\", monospace",
    "typography:font/sans=Geist Variable, system-ui, sans-serif",
    // Its own, though Tailwind's default is the same: not serif, bold, loose or wider, which it doesn't set.
    "typography:font/weight/medium=500",
    "typography:font/weight/semi=550",
    "typography:font/weight/xs=500",
    "typography:leading/roomy=1.75",
    "typography:leading/tight=1.25",
    "typography:leading/xs=1rem",
    "typography:tracking/snug=-0.01em",
    "typography:tracking/wide=0.025em",
    "typography:xs=0.75rem",
  ]);
  const families = variablesFromTokens(result).collections.flatMap((c) => c.variables).filter((v) => v.type === "STRING");
  assert.deepEqual(families.map((v) => [v.name, v.light]), [["font/sans", "Geist"], ["font/mono", "Geist Mono"]]);
});

/** What a config that has to be run gives, with only the warning that it was. */
function runTokens(config: string, files: Record<string, string> = {}) {
  const palette = `module.exports = { indigo: { 500: "#6366f1" }, own: { white: "#fff", gray: { 500: "#6b7280" }, brand: "#123123" } };\n`;
  const result = extractTokens(projectWithTailwind(`const palette = require("./palette");\nconst tw = require("tailwindcss/colors");\nconst defaults = require("tailwindcss/defaultTheme");\n${config}\n`, { "palette.js": palette, ...files }), "tailwind");
  assert.match(result.warnings[0], /^Loaded /, config);
  assert.equal(result.warnings.length, 1, result.warnings.join("\n"));
  return tokenTable(result);
}

test("Tailwind: a run gives each value the config sets, though Tailwind's default is the same", () => {
  // One reference had the config run, and what came back lost its own white,
  // spacing 2 and radius sm, as values Tailwind's default theme has too.
  assert.deepEqual(runTokens(`module.exports = { content: [], theme: {
  colors: { primary: palette.indigo, white: "#fff", black: "#000000", ink: "#111111", transparent: "transparent" },
  spacing: { gutter: "20px", 4: "1rem", 2: "0.5rem", 1: "4px" },
  borderRadius: { pill: "999px", sm: "0.125rem" },
} };`), [
    ["colors", [["primary/500", "#6366f1"], ["white", "#fff"], ["black", "#000000"], ["ink", "#111111"], ["transparent", "transparent"]]],
    ["spacing", [["1", "4px"], ["2", "0.5rem"], ["4", "1rem"], ["gutter", "20px"]]],
    ["radius", [["pill", "999px"], ["sm", "0.125rem"]]],
  ]);

  // Over the defaults: a scale of Tailwind's on purpose is the project's, and
  // of one it changes a shade of, that shade, as the text gives it.
  assert.deepEqual(runTokens(`module.exports = { content: [], theme: { extend: {
  colors: { brand: { DEFAULT: "#123456", fg: "#fefefe" }, gray: tw.gray, sky: { 500: "#0ea5e9" }, white: "#fff", primary: palette.indigo },
  fontSize: { hero: "4rem", sm: ["0.875rem", { lineHeight: "1.25rem" }] },
} } };`), [
    ["colors", [
      ["brand/DEFAULT", "#123456"], ["brand/fg", "#fefefe"], ["gray/100", "#f3f4f6"], ["gray/500", "#6b7280"],
      ["sky/500", "#0ea5e9"], ["white", "#fff"], ["primary/500", "#6366f1"],
    ]],
    ["typography", [["hero", "4rem"], ["sm", "0.875rem"], ["leading/sm", "1.25rem"]]],
  ]);
  assert.deepEqual(runTokens(`module.exports = { content: [], theme: { extend: { colors: { gray: { 100: "#f0f0f0" }, primary: palette.indigo } } } };`), [
    ["colors", [["gray/100", "#f0f0f0"], ["primary/500", "#6366f1"]]],
  ]);
  assert.deepEqual(runTokens(`module.exports = { content: [], theme: { extend: { colors: { gray: { 900: "#111827", ...tw.gray } } } } };`), [
    ["colors", [["gray/100", "#f3f4f6"], ["gray/500", "#6b7280"], ["gray/900", "#111827"]]],
  ]);

  // However it comes to set them: from a const, another file or a function,
  // in a preset or a plugin, a package's included, the last to set one winning.
  const own = ["colors", [["white", "#fff"], ["gray/500", "#6b7280"], ["brand", "#123123"]]];
  assert.deepEqual(runTokens(`const mine = palette.own;\nmodule.exports = { content: [], theme: { colors: mine } };`), [own]);
  assert.deepEqual(runTokens(`module.exports = { content: [], theme: { extend: { colors: { ...palette.own } } } };`), [own]);
  assert.deepEqual(runTokens(`module.exports = { content: [], theme: { colors: ({ colors }) => ({ white: colors.white, lead: palette.own.brand }) } };`), [
    ["colors", [["white", "#fff"], ["lead", "#123123"]]],
  ]);
  assert.deepEqual(runTokens(`const plugin = () => ({ config: { theme: { extend: { colors: { plug: "#abcdef", white: "#fff", ink: "#222222" } } } } });
plugin.__isOptionsFunction = true;
module.exports = { content: [], presets: [require("@acme/preset")], plugins: [plugin, () => {}], theme: { extend: { colors: { ink: "#111111" } } } };`, {
    "node_modules/@acme/preset/index.js": `module.exports = () => ({ theme: { extend: { colors: { acme: "#0a0a0a", black: "#000000" }, spacing: { 2: "0.5rem", card: "12px" } } } });\n`,
  }), [
    ["colors", [["acme", "#0a0a0a"], ["black", "#000000"], ["plug", "#abcdef"], ["white", "#fff"], ["ink", "#111111"]]],
    ["spacing", [["2", "0.5rem"], ["card", "12px"]]],
  ]);

  // A value built on a default still is, and an ES module's namespace is a key's object.
  assert.deepEqual(runTokens(`const colors = Object.defineProperty({ ink: "#111111" }, Symbol.toStringTag, { value: "Module" });
module.exports = { content: [], theme: { colors, borderRadius: ({ theme }) => ({ card: theme("spacing.4") }) } };`), [
    ["colors", [["ink", "#111111"]]],
    ["radius", [["card", "1rem"]]],
  ]);
});

test("Tailwind: what a config spreads in of Tailwind's defaults is left out of a run, less what it changes or names", () => {
  // `...colors` gave only the scales' old names, lightBlue and the like.
  assert.deepEqual(runTokens(`module.exports = { content: [], theme: { colors: { ...tw, sky: { 500: "#0000ff" }, brand: palette.indigo }, spacing: { ...defaults.spacing, 4: "18px", gutter: "20px" } } };`), [
    ["colors", [["sky/500", "#0000ff"], ["brand/500", "#6366f1"]]],
    ["spacing", [["4", "18px"], ["gutter", "20px"]]],
  ]);
  assert.deepEqual(runTokens(`module.exports = { content: [], theme: { colors: { ...tw, white: "#fff", gray: tw.gray } } };`), [
    ["colors", [["white", "#fff"], ["gray/100", "#f3f4f6"], ["gray/500", "#6b7280"]]],
  ]);
  // `import * as colors` has them under `default` once more.
  for (const colors of ["...all, brand: palette.indigo", "...all, default: tw.gray, brand: palette.indigo"]) {
    assert.deepEqual(runTokens(`const all = { ...tw, default: tw };\nmodule.exports = { content: [], theme: { colors: { ${colors} } } };`), [
      ["colors", [...(colors.includes("gray") ? [["default/100", "#f3f4f6"], ["default/500", "#6b7280"]] : []), ["brand/500", "#6366f1"]]],
    ]);
  }
  // A whole scale the project writes out is no spread, nor is one of its own
  // that a const holds, though it shares a value with Tailwind's.
  assert.deepEqual(runTokens(`const steps = { 1: "0.25rem", 2: "10px", 4: "20px" };
module.exports = { content: [], theme: { fontWeight: { medium: "500", bold: "700" }, spacing: steps, extend: { colors: palette.indigo } } };`), [
    ["colors", [["500", "#6366f1"]]],
    ["spacing", [["1", "0.25rem"], ["2", "10px"], ["4", "20px"]]],
    ["typography", [["font/weight/medium", "500"], ["font/weight/bold", "700"]]],
  ]);
});

test("Tailwind: a run is read whatever the config prints, and gives a value of several lines, or with quotes in it, as it is", () => {
  assert.deepEqual(runTokens(`console.log("Building the theme");
process.stdout.write('{"theme":');
process.on("exit", () => console.log("Done"));
module.exports = { content: [], theme: { extend: { boxShadow: { card: \`0 1px 2px #000000,
    0 2px 4px #111111\` }, spacing: { full: 'calc(100% - "1px")' }, colors: { primary: palette.indigo } } } };`), [
    ["colors", [["primary/500", "#6366f1"]]],
    ["spacing", [["full", 'calc(100% - "1px")']]],
    ["shadows", [["card", "0 1px 2px #000000,\n    0 2px 4px #111111"]]],
  ]);
});

test("Tailwind: a number worked out is left out and named where it isn't run, or comes to NaN or infinity", () => {
  const config = `const unit = {};
module.exports = { content: [], theme: { extend: { spacing: { bad: unit.base * 4, far: 1 / 0, good: 4 * 2 } } } };`;
  const ran = extractTokens(projectWithTailwind(config), "tailwind");
  assert.deepEqual(tokenTable(ran), [["spacing", [["good", "8"]]]]);
  assert.deepEqual(ran.warnings.slice(1), ["Skipped dynamic value: spacing bad = null", "Skipped dynamic value: spacing far = null"]);
  const text = extractTokens(makeProject({ "tailwind.config.js": config }), "tailwind");
  assert.deepEqual(tokenTable(text), []);
  assert.deepEqual(text.warnings.filter((w) => w.startsWith("Skipped")), ["bad = unit.base * 4", "far = 1 / 0", "good = 4 * 2"].map((w) => `Skipped dynamic value: spacing ${w}`));
});

test("Tailwind: a theme key given by reference, a shorthand or a function is named, and read by running the config", () => {
  // `colors: palette` was left out with no warning, and the config never run.
  const files = { "tokens.js": `module.exports = { colors: { ink: "#111111" }, radii: { card: "9px" }, theme: { extend: { colors: { deep: "#222222" } } } };\n` };
  const head = `const { colors, radii, theme } = require("./tokens");\n`;
  const read = (config: string) => {
    const dir = projectWithTailwind(head + config, files);
    const ran = extractTokens(dir, "tailwind");
    assert.match(ran.warnings[0], /^Loaded /, config);
    assert.equal(ran.warnings.length, 1, ran.warnings.join("\n"));
    rmSync(join(dir, "node_modules"), { recursive: true });
    const text = extractTokens(dir, "tailwind");
    return { run: tokenTable(ran), text: tokenTable(text), warnings: text.warnings.filter((w) => /^Skipped|spreads in/.test(w)).map((w) => w.replace(dir, "")) };
  };
  assert.deepEqual(read(`module.exports = { content: [], theme: { extend: { colors, borderRadius: radii, spacing: { a: "3px" }, sidebar: { colors: { bad: "#f00000" } } } } };`), {
    run: [["colors", [["ink", "#111111"]]], ["spacing", [["a", "3px"]]], ["radius", [["card", "9px"]]]],
    text: [["spacing", [["a", "3px"]]]],
    warnings: ["Skipped dynamic value: colors = ...colors", "Skipped dynamic value: borderRadius = ...radii"],
  });
  assert.deepEqual(read(`module.exports = { content: [], theme: {
  colors: ({ colors: all }) => ({
    brand: "#123456", paper: all.white,
  }),
  fontWeight() { return { semi: "550" }; },
} };`), {
    run: [["colors", [["brand", "#123456"], ["paper", "#fff"]]], ["typography", [["font/weight/semi", "550"]]]],
    text: [],
    warnings: [
      `Skipped dynamic value: colors = ...({ colors: all }) => ({ brand: "#123456", paper: all.white, })`,
      `Skipped dynamic value: fontWeight = ...() { return { semi: "550" }; }`,
    ],
  });
  assert.deepEqual(read(`module.exports = { content: [], theme };`), {
    run: [["colors", [["deep", "#222222"]]]], text: [],
    warnings: ["The theme in /tailwind.config.js spreads in theme, which storysync can't read statically, so the tokens it adds are missing"],
  });
  assert.deepEqual(read(`module.exports = { content: [], theme: { colors: { ink: "#333333" }, extend: theme.extend } };`), {
    run: [["colors", [["ink", "#333333"], ["deep", "#222222"]]]], text: [["colors", [["ink", "#333333"]]]],
    warnings: ["The theme in /tailwind.config.js spreads in theme.extend, which storysync can't read statically, so the tokens it adds are missing"],
  });
});

test("Tailwind: a value that goes on after its first list or line is worked out, not read as that list or line", () => {
  const config = `module.exports = { theme: { extend: {
  boxShadow: { glow: ["0 0 10px", "#ffffff"].join(" "), card: "0 1px #000000"
    + ", 0 2px #111111", flat: "0 1px #222222" },
  fontFamily: { sans: ["Inter", "sans-serif"].join(", "), mono: ["Mono", "monospace"] as string[] },
} } };`;
  const result = extractTokens(makeProject({ "tailwind.config.ts": config }), "tailwind");
  assert.deepEqual(tokenTable(result), [
    ["typography", [["font/sans", "Inter, sans-serif"], ["font/mono", "Mono, monospace"]]],
    ["shadows", [["flat", "0 1px #222222"]]],
  ]);
  assert.deepEqual(result.warnings.filter((w) => w.startsWith("Skipped")), [
    `Skipped dynamic value: boxShadow glow = ["0 0 10px", "#ffffff"].join(" ")`,
    `Skipped dynamic value: boxShadow card = "0 1px #000000" + ", 0 2px #111111"`,
  ]);
});

test("Tailwind: a wrapped config's own theme is read, not that of a plugin above it", () => {
  const result = extractTokens(makeProject({ "tailwind.config.js": `module.exports = withX({
  plugins: [plugin(() => {}, { theme: { extend: { colors: { fromplug: "#0a0a0a" } } } })],
  theme: { extend: { colors: { brand: "#123456" } } },
});` }), "tailwind");
  assert.deepEqual(tokenTable(result), [["colors", [["brand", "#123456"]]]]);
});

test("Tailwind: a color that is a function is read as Tailwind calls it with no opacity, or named where that gives no color", () => {
  // Every withOpacity() color vanished once the config was run, and nothing named them.
  const css = ":root { --primary: 10 20 30; --accent: 40 50 60; --null-ink: 7 8 9; }";
  const helpers = `// As Tailwind 3's docs write it, and as projects shorten it.
const withOpacity = (name) => ({ opacityValue }) => opacityValue === undefined ? \`rgb(var(\${name}))\` : \`rgb(var(\${name}) / \${opacityValue})\`;
const needsOpacity = (name) => ({ opacityValue }) => \`rgb(var(\${name}) / \${opacityValue})\`;
`;
  const result = extractTokens(projectWithTailwind(`${helpers}const palette = {};
module.exports = { content: [], theme: { extend: {
  colors: {
    primary: withOpacity("--primary"),
    accent: { DEFAULT: withOpacity("--accent"), 500: needsOpacity("--accent") },
    muted: needsOpacity("--muted"),
    pale: withOpacity("--null-ink"),
    solid: ({ opacityValue = 1 }) => \`rgb(1 2 3 / \${opacityValue})\`,
    empty: ({ opacityValue }) => \`rgba(1, 2, 3, \${opacityValue ?? ""})\`,
    fixed: ({ opacityValue }) => \`rgb(1 2 3 / \${opacityValue.toFixed(2)})\`,
    none: () => {},
    typo: palette.indgo,
    ink: "#111111",
  },
  spacing: { gutter: () => "1.5rem" },
} } };
`, { "app.css": css }), "tailwind");
  assert.deepEqual(tokenTable(result), [
    ["colors", [["primary", "rgb(10 20 30)"], ["accent/DEFAULT", "rgb(40 50 60)"], ["pale", "rgb(7 8 9)"], ["solid", "rgb(1 2 3 / 1)"], ["ink", "#111111"]]],
    ["spacing", [["gutter", "1.5rem"]]],
  ]);
  assert.deepEqual(result.warnings.filter((w) => w.startsWith("Skipped")), [
    "Skipped dynamic value: colors accent/500 = a function, which without an opacity gives rgb(var(--accent) / undefined)",
    "Skipped dynamic value: colors muted = a function, which without an opacity gives rgb(var(--muted) / undefined)",
    "Skipped dynamic value: colors empty = a function, which without an opacity gives rgba(1, 2, 3, )",
    "Skipped dynamic value: colors fixed = a function, which without an opacity throws TypeError: Cannot read properties of undefined (reading 'toFixed')",
    "Skipped dynamic value: colors none = a function, which without an opacity gives undefined",
    "Skipped dynamic value: colors typo = undefined",
  ]);

  // Where every color is one, there are no tokens, and each is named.
  const all = extractTokens(projectWithTailwind(`${helpers}module.exports = { content: [], theme: { extend: { colors: { muted: needsOpacity("--muted") } } } };\n`), "tailwind");
  assert.deepEqual(all.collections, []);
  assert.ok(all.warnings.some((w) => w.startsWith("Skipped dynamic value: colors muted = ")), all.warnings.join("\n"));
});

test("Tailwind: a config text reads whole is never run", () => {
  const dir = projectWithTailwind(`module.exports = { content: [], theme: { extend: { colors: { accent: "#abcdef" } } } };\n`);
  // A loadConfig that would throw if called.
  writeFileSync(join(dir, "node_modules/tailwindcss/loadConfig.js"), "module.exports = () => { throw new Error('ran'); };\n");
  const result = extractTokens(dir, "tailwind");
  assert.deepEqual(result.collections.flatMap((c) => c.tokens.map((t) => t.name)), ["accent"]);
  assert.ok(!result.warnings.some((w) => /Loaded|as Tailwind does/.test(w)), result.warnings.join("\n"));
});

test("Tailwind: without the project's tailwindcss, or where its config throws, the text's warning stays, with why it couldn't be loaded", () => {
  const config = `const withBrand = (c) => c;\nmodule.exports = withBrand({ content: [], theme: { extend: { colors: { accent: "#abcdef" } } } });\n`;
  const dir = makeTempDir("storysync-tw-noload-");
  {
    writeFileSync(join(dir, "tailwind.config.js"), config);
    const result = extractTokens(dir, "tailwind");
    assert.ok(result.warnings.some((w) => /passes its config through withBrand\(\)/.test(w)));
    assert.ok(result.warnings.some((w) => /^Could not load .*tailwind\.config\.js as Tailwind does either: the project has no tailwindcss/.test(w)), result.warnings.join("\n"));
  }
  const broken = projectWithTailwind(config.replace("module.exports", "throw new Error(\"no env\");\nmodule.exports"));
  {
    const result = extractTokens(broken, "tailwind");
    assert.ok(result.warnings.some((w) => /^Could not load .* as Tailwind does either: Error: no env/.test(w)), result.warnings.join("\n"));
  }
});
