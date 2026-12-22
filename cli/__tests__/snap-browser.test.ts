// Tests for the browser-bound module that need no browser: the Page is a
// stand-in, and playwright-core is never loaded.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Page } from "playwright-core";
import { fakePreview, inPage } from "./preview-standin.js";
import { compactArgTypes } from "../snap-args.js";
import type { FakeArgType } from "./preview-standin.js";
import {
  captureStory, browserInstallCommand, storybookErrorInPage, storyReadySelector, storyArgsInPage, applyStoryArgsInPage,
  captureTree, captureTreeInPage, drawingElementInPage, readStoryTreeInPage, thumbnailInPage, textFontStacksInPage, standInFontsInPage, standInsLoadedInPage, standInsMeasured,
  storiesOwnInPage, readStoriesOwn, atRestInPage, endAnimationsInPage, fontsLoadingInPage, triggerOpenInPage, storyRenderedInPage, uncoverInPage, unfadeInPage, aloneInPage, inkInPage, RENDERED_GRACE_MS,
} from "../snap-browser.js";
import type { OpenMemory } from "../snap-browser.js";
import { SVG_DROPPED_TAGS, SVG_GEOMETRY, SVG_GROUP_PROPERTIES, SVG_PAINT_PROPERTIES, SVG_SHAPE_TAGS, THUMBNAIL_ENCODING, imageAssetId, rawPaint, serializeSvg } from "../snap-assets.js";
import { RAW_TREE_LIMITS, TEXT_TREE_PROPERTIES, TREE_PROPERTY_DEFAULTS } from "../snap-tree.js";
import type { RawTreeElement, RawTreePseudo, RawTreeText } from "../snap-tree.js";
import { NON_RENDERED_TAGS, OVERLAY_SELECTOR, WRAPPER_PROPERTIES } from "../snap-normalize.js";
import { inFakePage } from "./dom-standin.js";
import { standInFamilies } from "../fonts.js";
import type { FakeElementSpec } from "./dom-standin.js";
import { overlayPage } from "./overlay-standin.js";

/** Listening for requests, which captureStory does to wait for images. */
const LISTENS = { on: () => {}, off: () => {} };

/** A page whose navigation fails with `err`. */
function failingPage(err: unknown): Page {
  return { ...LISTENS, goto: async () => { throw err; } } as unknown as Page;
}

/**
 * A page that loads, shows Storybook's error display from the `errorFrom`th
 * look at it on (never, by default), and whose wait for the story either
 * ends or times out. Every wait is recorded.
 */
function storyPage(opts: { errorFrom?: number; appears: boolean }) {
  const waits: { selector: string; timeout: number | undefined }[] = [];
  let looks = 0;
  const page = {
    ...LISTENS,
    goto: async () => null,
    evaluate: async (fn: unknown) => {
      if (fn !== storybookErrorInPage) throw new Error("the stand-in only shows Storybook's error display");
      looks++;
      return opts.errorFrom != null && looks >= opts.errorFrom ? "SB_PREVIEW_API_0002 (ImplicitActionsDuringRendering)" : null;
    },
    waitForSelector: async (selector: string, options?: { timeout?: number }) => {
      waits.push({ selector, timeout: options?.timeout });
      if (!opts.appears) throw new TimeoutError(`page.waitForSelector: Timeout ${options?.timeout}ms exceeded.`);
      return null;
    },
  };
  return { page: page as unknown as Page, waits };
}

const OPTS = { timeoutMs: 1000, screenshot: false };

/**
 * A story that loads and is measured through --selector, whose element has
 * `box` and whose screenshot is `shoot`'s. Each screenshot's options are
 * recorded.
 */
function measuredPage(box: { x: number; y: number; width: number; height: number }, shoot: () => Promise<Buffer>) {
  const shots: { timeout?: number }[] = [];
  let described = false;
  const target = {
    // The element's description, then its font stack, which the stand-in can't probe.
    evaluate: async () => {
      if (described) return null;
      described = true;
      return { tag: "div", slot: null, role: null };
    },
    evaluateHandle: async () => ({ asElement: () => null, dispose: async () => {} }),
    boundingBox: async () => box,
    screenshot: async (options: { timeout?: number }) => {
      shots.push(options);
      return shoot();
    },
  };
  const page = {
    ...LISTENS,
    goto: async () => null,
    waitForSelector: async () => null,
    $: async () => target,
    // Storybook's error display, settling and images: nothing to report.
    // The computed styles: none to speak of.
    evaluate: async (fn: unknown, arg?: unknown) => (fn === storybookErrorInPage ? null : arg ? {} : false),
  };
  return { page: page as unknown as Page, shots };
}

const SHOT = { ...OPTS, screenshot: true, selector: "#storybook-root > div" };

/** Playwright's TimeoutError, which sets its own name. */
class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

test("captureStory: a navigation that times out is a timeout", async () => {
  const result = await captureStory(failingPage(new TimeoutError("page.goto: Timeout 1500ms exceeded.\nCall log: ...")), "http://localhost:6006/iframe.html?id=forms-button--default", OPTS);
  assert.equal(result.status, "timeout");
  assert.equal(result.error, "page.goto: Timeout 1500ms exceeded.");
});

test("captureStory: a refused connection is a render error, even when the URL says timeout", async () => {
  // Playwright's message carries the URL, and a story id or an arg value can
  // hold the word: neither makes a refused connection a timeout.
  for (const url of [
    "http://localhost:6598/iframe.html?id=forms-button--default&viewMode=story&args=status%3Aidle",
    "http://localhost:6598/iframe.html?id=forms-button--default&viewMode=story&args=status%3Atimeout",
    "http://localhost:6598/iframe.html?id=feedback-session-timeout--default&viewMode=story",
  ]) {
    const result = await captureStory(failingPage(new Error(`page.goto: net::ERR_CONNECTION_REFUSED at ${url}`)), url, OPTS);
    assert.equal(result.status, "render_error", url);
    assert.equal(result.error, `page.goto: net::ERR_CONNECTION_REFUSED at ${url}`);
  }
});

test("captureStory: a thrown non-Error is a render error", async () => {
  const result = await captureStory(failingPage("timed out"), "http://localhost:6006/iframe.html?id=x", OPTS);
  assert.equal(result.status, "render_error");
  assert.equal(result.error, "timed out");
});

test("browserInstallCommand: names the playwright release matching the installed playwright-core", () => {
  // playwright@latest installs the browser build the newest release launches,
  // which an older playwright-core can't find.
  const require = createRequire(import.meta.url);
  const { version } = JSON.parse(readFileSync(require.resolve("playwright-core/package.json"), "utf8")) as { version: string };
  assert.match(version, /^\d+\.\d+\.\d+/);
  assert.equal(browserInstallCommand(), `npx playwright@${version} install chromium`);
});

test("captureStory: a story whose error Storybook paints after load is a render error, not a missing element", async () => {
  // ResizablePanelGroup throws as it renders: Storybook shows its error after
  // the load event, and snap, which looked once, reported no root element.
  const { page } = storyPage({ errorFrom: 2, appears: false });
  const result = await captureStory(page, "http://localhost:6006/iframe.html?id=ui-base-resizablepanelgroup--default", OPTS);
  assert.equal(result.status, "render_error");
  assert.match(result.error!, /ImplicitActionsDuringRendering/);
});

test("captureStory: the wait for the story ends on Storybook's error display", async () => {
  const { page, waits } = storyPage({ errorFrom: 2, appears: true });
  const result = await captureStory(page, "http://localhost:6006/iframe.html?id=x--default", OPTS);
  assert.equal(result.status, "render_error");
  assert.match(waits[0].selector, /body\.sb-show-errordisplay/);
});

test("captureStory: a story that never renders costs one --timeout, not one per root", async () => {
  // It waited for #storybook-root, then for #root, which no Storybook from 7
  // on has, each for the whole timeout.
  const { page, waits } = storyPage({ appears: false });
  const result = await captureStory(page, "http://localhost:6006/iframe.html?id=x--default", OPTS);
  assert.equal(result.status, "element_not_found");
  // What was waited for, which a root holding only a <noscript> doesn't have.
  assert.equal(result.error, "nothing that draws rendered under #storybook-root or #root");
  assert.deepEqual(waits.map((w) => w.timeout), [OPTS.timeoutMs]);
  const selected = await captureStory(storyPage({ appears: false }).page, "http://localhost:6006/iframe.html?id=x--default", { ...OPTS, selector: ".card" });
  assert.equal(selected.error, "no element matched .card");
});

test("captureStory: a story Storybook has rendered that draws nothing waits RENDERED_GRACE_MS, not the whole --timeout", async () => {
  // coder's ConfirmDialog held closed renders nothing, and each of 23 such variants waited 10 seconds.
  const page = {
    ...LISTENS,
    goto: async () => null,
    $: async () => null,
    evaluate: async (fn: unknown, arg?: unknown) => (fn === storyRenderedInPage ? arg === "x--default" : null),
    waitForSelector: (_selector: string, options?: { timeout?: number }) =>
      new Promise((_resolve, reject) => setTimeout(() => reject(new TimeoutError("page.waitForSelector: Timeout")), options?.timeout)),
  };
  const started = Date.now();
  const result = await captureStory(page as unknown as Page, "http://localhost:6006/iframe.html?id=x--default", { ...OPTS, timeoutMs: 8000 });
  assert.equal(result.status, "element_not_found");
  const took = Date.now() - started;
  assert.ok(took >= RENDERED_GRACE_MS && took < 4000, `took ${took}ms`);
});

test("storyReadySelector: waits for an element that can draw, the component's slots, or an error, in one selector", () => {
  const selector = storyReadySelector(["input-otp"]);
  // input-otp's <noscript> comes first, and must not end the wait.
  assert.match(selector, /#storybook-root > :not\(noscript, script, style, template/);
  assert.match(selector, /#root > :not\(noscript/);
  // Content only in a portal, as an open dialog's, ends it too.
  assert.match(selector, /\[data-slot="input-otp"\], \[data-slot="input-otp-content"\]/);
  // So does an open overlay's content, as a story that renders only an open dialog shows.
  assert.ok(selector.includes(`, ${OVERLAY_SELECTOR}, `));
  // A select's listbox included, which snap opens a select's field to show.
  assert.match(OVERLAY_SELECTOR, /\[role="dialog"\], \[role="alertdialog"\], \[role="tooltip"\], \[role="menu"\], \[role="listbox"\], \[data-slot\$="-content"\]/);
  assert.match(selector, /body\.sb-show-errordisplay, body\.sb-show-preparingstory-error$/);
  // A slot already ending in -content is not doubled.
  const tooltip = storyReadySelector(["tooltip-content", "tooltip"]);
  assert.match(tooltip, /\[data-slot="tooltip-content"\], \[data-slot="tooltip"\], \[role="dialog"\]/);
  assert.doesNotMatch(tooltip, /content-content/);
});

test("captureStory: a navigation that times out may be tried again", async () => {
  const result = await captureStory(failingPage(new TimeoutError("page.goto: Timeout 1000ms exceeded.")), "http://localhost:6006/iframe.html?id=x", OPTS);
  assert.equal(result.retryable, true);
  const refused = await captureStory(failingPage(new Error("net::ERR_CONNECTION_REFUSED")), "http://localhost:6006/iframe.html?id=x", OPTS);
  assert.equal(refused.retryable, false);
});

test("captureStory: a screenshot waits no longer than --timeout, and timing out is not worth a retry", async () => {
  // It took Playwright's own 30 seconds whatever --timeout said, and snap
  // then tried the variant again for 30 more.
  const { page, shots } = measuredPage({ x: 0, y: 0, width: 40, height: 20 }, async () => {
    throw new TimeoutError("elementHandle.screenshot: Timeout 1000ms exceeded.");
  });
  const result = await captureStory(page, "http://localhost:6006/iframe.html?id=x", SHOT);
  assert.equal(result.status, "timeout");
  assert.equal(result.retryable, false);
  assert.deepEqual(shots.map((s) => s.timeout), [SHOT.timeoutMs]);
});

test("captureStory: an element with no width or height is measured without a screenshot", async () => {
  // Playwright waits for it to be visible, which it never is: a closed
  // Collapsible's content, measured 1264x0, timed out instead.
  for (const box of [{ x: 0, y: 0, width: 1264, height: 0 }, { x: 0, y: 0, width: 0, height: 18 }]) {
    const { page, shots } = measuredPage(box, async () => { throw new Error("screenshot taken"); });
    const result = await captureStory(page, "http://localhost:6006/iframe.html?id=x", SHOT);
    assert.equal(result.status, "ok", result.error ?? "");
    assert.equal(result.screenshot, null);
    assert.deepEqual(result.boundingBox, box);
    assert.equal(shots.length, 0);
  }
  const { page } = measuredPage({ x: 0, y: 0, width: 40, height: 20 }, async () => Buffer.from("png"));
  const drawn = await captureStory(page, "http://localhost:6006/iframe.html?id=x", SHOT);
  assert.equal(drawn.status, "ok", drawn.error ?? "");
  assert.equal(drawn.screenshot?.toString(), "png");
});

// --- Args ---------------------------------------------------------------------
//
// Storybook's preview is stood in for by preview-standin.ts.

const BADGE_TYPES: Record<string, FakeArgType> = {
  variant: { options: ["default", "secondary"], type: { name: "enum" }, control: { type: "select" } },
  size: { options: ["sm", "lg"], if: { arg: "variant", neq: "link" }, type: { name: "enum" } },
  children: { type: { name: "string" }, control: { type: "text" } },
};

test("storyArgsInPage: reads the marks of an arg that changes no look, and the story's own value of each", async () => {
  const fake = fakePreview({
    argTypes: {
      open: { type: { name: "boolean" }, control: { type: "boolean" }, table: { disable: true } },
      onOpenChange: { type: { name: "function" }, action: "onOpenChange", table: { category: "events" } },
      loop: { type: { name: "boolean" }, control: false },
    },
    initial: { open: false, onOpenChange: () => {}, loop: true },
    url: {},
  });
  const snapshot = await inPage(fake.preview, () => storyArgsInPage({ storyId: fake.storyId, waitMs: 100 }));
  assert.ok(snapshot && "argTypes" in snapshot);
  assert.deepEqual(compactArgTypes(snapshot.argTypes), {
    loop: { type: "boolean", control: false, initial: true },
    onOpenChange: { type: "function", category: "events", action: true },
    open: { type: "boolean", control: "boolean", hidden: true, initial: false },
  });
});

test("storyArgsInPage: reads what the store holds, what the story is given, and its argTypes", async () => {
  const fake = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default", size: "sm", children: "Badge" }, url: { variant: "ghost", size: "lg" } });
  const snapshot = await inPage(fake.preview, () => storyArgsInPage({ storyId: fake.storyId, waitMs: 100 }));
  assert.deepEqual(snapshot, {
    fileName: "./badge.stories.tsx",
    argTypes: {
      variant: { type: "enum", control: "select", options: ["default", "secondary"], if: undefined, mapping: undefined, hidden: undefined, category: undefined, action: undefined, initial: "default" },
      size: { type: "enum", control: undefined, options: ["sm", "lg"], if: { arg: "variant", neq: "link" }, mapping: undefined, hidden: undefined, category: undefined, action: undefined, initial: "sm" },
      children: { type: "string", control: "text", options: undefined, if: undefined, mapping: undefined, hidden: undefined, category: undefined, action: undefined, initial: "Badge" },
    },
    // ghost was dropped, as Storybook drops a value outside the options.
    stored: { variant: "default", size: "lg", children: "Badge" },
    rendered: { variant: "default", size: "lg", children: "Badge" },
    globals: { theme: "light" },
  });
  // A hidden arg is in the store and not given to the story.
  const link = fakePreview({ argTypes: { ...BADGE_TYPES, variant: { options: ["default", "link"] } }, initial: { variant: "default", size: "sm" }, url: { variant: "link", size: "lg" } });
  const hidden = await inPage(link.preview, () => storyArgsInPage({ storyId: link.storyId, waitMs: 100 }));
  assert.deepEqual(hidden && "rendered" in hidden ? [hidden.stored, hidden.rendered] : hidden, [{ variant: "link", size: "lg" }, { variant: "link" }]);
  // Without a preview there is nothing to read, said as such.
  assert.deepEqual(await inPage(undefined, () => storyArgsInPage({ storyId: "x", waitMs: 0 })), { error: "the page has no window.__STORYBOOK_PREVIEW__" });
});

test("storyArgsInPage: a mapped arg is read by the value asked for, and one aimed at another target as given", async () => {
  // Storybook gives the story `icon` mapped, and `label` in argsByTarget,
  // not in args: both were given, as the URL asked.
  const argTypes: Record<string, FakeArgType> = {
    icon: { options: ["star", "heart"], mapping: { star: "★", heart: "♥" }, type: { name: "enum" } },
    label: { type: { name: "string" }, target: "wrapper" },
  };
  const fake = fakePreview({ argTypes, initial: { icon: "heart" }, url: { icon: "star", label: "Hi" } });
  const snapshot = await inPage(fake.preview, () => storyArgsInPage({ storyId: fake.storyId, waitMs: 100 }));
  assert.deepEqual(snapshot && "rendered" in snapshot ? snapshot.rendered : snapshot, { icon: "star", label: "Hi" });
  assert.equal(snapshot && "argTypes" in snapshot ? snapshot.argTypes.icon.mapping : snapshot, true);
  // Its mapping is read too, for judging an if as Storybook does.
  assert.deepEqual(snapshot && "mappings" in snapshot ? snapshot.mappings : snapshot, { icon: { star: "★", heart: "♥" } });
});

test("applyStoryArgsInPage: waits for the render, lifts the if, updates, then remounts", async () => {
  const fake = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default", size: "sm" }, url: { variant: "link", size: "lg" }, phase: "afterEach" });
  // The first render is still running its afterEach, as Storybook's a11y
  // addon's does for seconds: a remount now would reload the page.
  setTimeout(() => { fake.render.phase = "finished"; }, 30);
  const result = await inPage(fake.preview, () =>
    applyStoryArgsInPage({ storyId: fake.storyId, updates: { variant: "link", size: "lg" }, lift: ["size"], waitMs: 2000 }));
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(fake.events, ["updateStoryArgs@finished", "storyArgsUpdated@finished", "forceRemount@finished", "storyRendered@completed"]);
  assert.equal(fake.story.argTypes.size.if, undefined);
  const snapshot = await inPage(fake.preview, () => storyArgsInPage({ storyId: fake.storyId, waitMs: 100 }));
  assert.deepEqual(snapshot && "rendered" in snapshot ? snapshot.rendered : snapshot, { variant: "link", size: "lg" });
});

test("applyStoryArgsInPage: returns once the remount has finished, its afterEach included, and not before", async () => {
  // An addon's afterEach, as the a11y addon's, runs after storyRendered:
  // measured then, the story could still change under it.
  const slow = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default" }, url: {}, afterEachMs: 40 });
  const result = await inPage(slow.preview, () =>
    applyStoryArgsInPage({ storyId: slow.storyId, updates: { variant: "ghost" }, lift: [], waitMs: 2000 }));
  assert.deepEqual([result, slow.render.phase], [{ ok: true }, "finished"]);
  // One that never finishes within the time allowed is an error.
  const stuck = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default" }, url: {}, afterEachMs: Infinity });
  assert.deepEqual(await inPage(stuck.preview, () =>
    applyStoryArgsInPage({ storyId: stuck.storyId, updates: { variant: "ghost" }, lift: [], waitMs: 200 })),
  { error: "the story was still rendering with them" });
});

test("applyStoryArgsInPage: a Storybook 7 render ends at completed, or played after a play function", async () => {
  for (const sb7 of ["completed", "played"] as const) {
    const fake = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default" }, url: {}, sb7 });
    const result = await inPage(fake.preview, () =>
      applyStoryArgsInPage({ storyId: fake.storyId, updates: { variant: "ghost" }, lift: [], waitMs: 2000 }));
    assert.deepEqual(result, { ok: true }, sb7);
    assert.equal(fake.stored.variant, "ghost");
  }
});

test("applyStoryArgsInPage: a preview that never confirms is an error, not a wait forever", async () => {
  const fake = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default" }, url: {}, silent: true });
  const result = await inPage(fake.preview, () =>
    applyStoryArgsInPage({ storyId: fake.storyId, updates: { variant: "ghost" }, lift: [], waitMs: 50 }));
  assert.deepEqual(result, { error: "Storybook didn't confirm the args" });
  const busy = fakePreview({ argTypes: BADGE_TYPES, initial: {}, url: {}, phase: "rendering" });
  assert.deepEqual(await inPage(busy.preview, () => applyStoryArgsInPage({ storyId: busy.storyId, updates: {}, lift: [], waitMs: 50 })),
    { error: "the story was still rendering" });
});

/**
 * A story page measured through --selector, whose Storybook preview is
 * `preview`: the page functions run against it, and every other look at
 * the page finds nothing to report but the error Storybook shows in
 * `shown`. `warnings` are logged as it loads.
 */
function previewPage(preview: unknown, warnings: string[] = [], shown: { error: string | null } = { error: null }) {
  const { page } = measuredPage({ x: 0, y: 0, width: 40, height: 20 }, async () => Buffer.from("png"));
  const consoleListeners: ((message: { text(): string }) => void)[] = [];
  const stand = page as unknown as Record<string, unknown>;
  const evaluate = stand.evaluate as (fn: unknown, arg?: unknown) => Promise<unknown>;
  stand.on = (event: string, listener: (message: { text(): string }) => void) => { if (event === "console") consoleListeners.push(listener); };
  stand.goto = async () => {
    for (const text of warnings) for (const listener of consoleListeners) listener({ text: () => text });
    return null;
  };
  stand.evaluate = async (fn: unknown, arg?: unknown) =>
    fn === storyArgsInPage || fn === applyStoryArgsInPage
      ? inPage(preview, () => (fn as (a: unknown) => Promise<unknown>)(arg))
      : fn === storybookErrorInPage ? shown.error : evaluate(fn, arg);
  return page;
}

const STORY_OPTS = (args: Record<string, string>) => ({ ...SHOT, story: { id: "ui-base-badge--default", args } });

test("captureStory: a value the URL didn't apply is applied through the preview and measured, saying so", async () => {
  const fake = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default", size: "sm" }, url: { size: "lg" } });
  const result = await captureStory(previewPage(fake.preview), "http://localhost:6006/iframe.html?id=x", STORY_OPTS({ variant: "ghost", size: "lg" }));
  assert.equal(result.status, "ok", result.error ?? "");
  assert.equal(result.args?.appliedVia, "preview");
  assert.deepEqual(result.args?.rejected, [{ name: "variant", value: "ghost", reasons: ["not-in-options"], options: ["default", "secondary"] }]);
  assert.deepEqual(result.args?.unapplied, []);
  assert.equal(fake.stored.variant, "ghost");
  assert.equal(result.args?.storyFile, "./badge.stories.tsx");
  // A story given everything asked for is measured as it is.
  const plain = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default" }, url: { variant: "secondary" } });
  const taken = await captureStory(previewPage(plain.preview), "http://localhost:6006/iframe.html?id=x", STORY_OPTS({ variant: "secondary" }));
  assert.equal(taken.status, "ok");
  assert.deepEqual([taken.args?.rejected, taken.args?.appliedVia, plain.events], [[], undefined, []]);
});

test("captureStory: an if on a mapped arg is judged as Storybook judges it, so a value it gave isn't set again", async () => {
  const argTypes: Record<string, FakeArgType> = {
    tone: { options: ["a", "b"], mapping: { a: "loud", b: "quiet" }, type: { name: "enum" } },
    size: { options: ["sm", "lg"], if: { arg: "tone", eq: "loud" }, type: { name: "enum" } },
  };
  const fake = fakePreview({ argTypes, initial: { tone: "b", size: "sm" }, url: { tone: "a", size: "lg" } });
  const result = await captureStory(previewPage(fake.preview), "http://localhost:6006/iframe.html?id=x", STORY_OPTS({ tone: "a", size: "lg" }));
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual([result.args?.rejected, result.args?.appliedVia, fake.events], [[], undefined, []]);
});

test("captureStory: a number-like value is set through the preview as the story's options type it", async () => {
  // The URL gives cols the number 2, which options of strings don't list.
  const strings = fakePreview({ argTypes: { cols: { options: ["1", "2"], type: { name: "enum" } } }, initial: { cols: "1" }, url: { cols: 2 } });
  const result = await captureStory(previewPage(strings.preview), "http://localhost:6006/iframe.html?id=x", STORY_OPTS({ cols: "2" }));
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual([result.args?.appliedVia, result.args?.rejected.map((r) => r.reasons)], ["preview", [["number-in-url"]]]);
  assert.equal(strings.stored.cols, "2");
  // A value numeric options leave out goes as a number, as the component takes it.
  const numbers = fakePreview({ argTypes: { size: { options: [1, 2, 3], type: { name: "enum" } } }, initial: { size: 1 }, url: { size: 4 } });
  const four = await captureStory(previewPage(numbers.preview), "http://localhost:6006/iframe.html?id=x", STORY_OPTS({ size: "4" }));
  assert.equal(four.status, "ok", four.error ?? "");
  assert.equal(numbers.stored.size, 4);
});

test("captureStory: a value left out of the URL is set through the preview, or rejected unread without a preview", async () => {
  const argTypes: Record<string, FakeArgType> = { tone: { options: ["plain", "Nav/Primary"], type: { name: "enum" } } };
  const opts = { ...SHOT, story: { id: "ui-base-badge--default", args: { tone: "Nav/Primary" }, notInUrl: ["tone"] } };
  const fake = fakePreview({ argTypes, initial: { tone: "plain" }, url: {} });
  const result = await captureStory(previewPage(fake.preview), "http://localhost:6006/iframe.html?id=x", opts);
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual([result.args?.appliedVia, result.args?.rejected.map((r) => r.reasons)], ["preview", [["url-unsafe"]]]);
  assert.equal(fake.stored.tone, "Nav/Primary");
  // With no preview to read, it is known not to have been given.
  const unread = await captureStory(previewPage(undefined), "http://localhost:6006/iframe.html?id=x", opts);
  assert.equal(unread.status, "arg_rejected");
  assert.deepEqual(unread.args?.unapplied.map((r) => [r.name, r.reasons]), [["tone", ["url-unsafe"]]]);
});

test("captureStory: a value the preview won't apply either is arg_rejected, not the default measured as it", async () => {
  const fake = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default" }, url: {}, silent: true });
  const result = await captureStory(previewPage(fake.preview), "http://localhost:6006/iframe.html?id=x", { ...STORY_OPTS({ variant: "ghost" }), timeoutMs: 50 });
  assert.equal(result.status, "arg_rejected");
  assert.equal(result.raw, null);
  assert.equal(result.screenshot, null);
  assert.equal(result.error, "Storybook didn't give the story variant=ghost (not-in-options); through Storybook's preview, Storybook didn't confirm the args, so this variant was not measured");
  assert.deepEqual(result.args?.unapplied.map((r) => r.value), ["ghost"]);
});

test("captureStory: a story that throws on a value set through the preview is a render error, saying how it was set", async () => {
  const fake = fakePreview({ argTypes: BADGE_TYPES, initial: { variant: "default" }, url: {}, remountThrows: true });
  const result = await captureStory(previewPage(fake.preview, [], fake.shown), "http://localhost:6006/iframe.html?id=x", STORY_OPTS({ variant: "ghost" }));
  assert.equal(result.status, "render_error");
  assert.equal(result.error, "TypeError: Cannot read properties of undefined (after snap set variant=ghost through Storybook's preview)");
  assert.equal(result.raw, null);
  assert.equal(result.args?.appliedVia, "preview");
});

test("captureStory: with no preview to read, Storybook's warning still rejects the value it names", async () => {
  const warning = "Received illegal value for 'variant'. Supported options: 'default', 'secondary'";
  const rejected = await captureStory(previewPage(undefined, [warning]), "http://localhost:6006/iframe.html?id=x", STORY_OPTS({ variant: "ghost" }));
  assert.equal(rejected.status, "arg_rejected");
  assert.deepEqual([rejected.args?.checked, rejected.args?.error], [false, "the page has no window.__STORYBOOK_PREVIEW__"]);
  // Without one, it is measured, and the check recorded as not made.
  const unchecked = await captureStory(previewPage(undefined), "http://localhost:6006/iframe.html?id=x", STORY_OPTS({ variant: "ghost" }));
  assert.equal(unchecked.status, "ok");
  assert.deepEqual([unchecked.args?.checked, unchecked.args?.rejected], [false, []]);
});

// --- Element trees ---

/** An element's evaluateHandle for what is drawn otherwise only while its picture is taken, where that is nothing. */
const AS_IT_IS = async () => ({ evaluate: async () => {}, dispose: async () => {} });

test("captureTree: what only a picture can keep is a screenshot of its element, and an image whose bytes can't be had too", async () => {
  // A 4 by 2 PNG's header is all the screenshot needs to be.
  const png = Buffer.from("89504e470d0a1a0a0000000d494844520000000400000002080600000000", "hex");
  const shot: number[][] = [];
  const element = (path: number[]) => ({
    // The video, third, has no box to take a picture of by the time it is taken.
    boundingBox: async () => (path[0] === 2 ? null : { x: 0, y: 0, width: 2, height: 1 }),
    isVisible: async () => true,
    evaluateHandle: AS_IT_IS,
    screenshot: async () => { shot.push(path); return png; },
    dispose: async () => {},
  });
  const capture = {
    root: {
      k: "e", tag: "div", box: [0, 0, 20, 10], cs: {}, path: [],
      kids: [
        { k: "e", tag: "canvas", box: [0, 0, 2, 1], cs: {}, kids: [], path: [0] },
        { k: "e", tag: "img", box: [2, 0, 2, 1], cs: {}, kids: [], path: [1], img: { src: "https://example.test/private.png", natural: [10, 5] } },
        { k: "e", tag: "video", box: [4, 0, 2, 1], cs: {}, kids: [], path: [2] },
      ],
    },
    fonts: {},
  };
  const target = {
    evaluate: async (fn: unknown) => { assert.equal(fn, captureTreeInPage); return capture; },
    evaluateHandle: async (_fn: unknown, path: number[]) => ({ asElement: () => element(path), dispose: async () => {} }),
  };
  const page = {
    context: () => ({ request: { get: async () => { throw new Error("401"); } } }),
    evaluate: async () => { throw new Error("TypeError: Failed to fetch"); },
  };
  const tree = await captureTree(page as unknown as Page, target as never, null, 1000);
  const id = imageAssetId(png, "raster:0,0,4,2");
  assert.deepEqual(tree.nodes.slice(1).map((n) => [n.k, n.t, n.raster, n.img]), [["canvas", "I", 1, id], ["img", "I", 1, id], ["video", "F", undefined, undefined]]);
  // Nothing to keep a picture of: a frame its size, saying so.
  assert.equal(tree.nodes[3].approx, "raster-unavailable");
  assert.deepEqual(shot, [[1], [0]]);
  assert.deepEqual(Object.keys(tree.images), [id]);
  assert.equal(tree.images[id].raster, true);
  assert.deepEqual(tree.images[id].natural, [4, 2]);
});

test("captureTree: an image's bytes from the page's own response, its id from them and its crop", async () => {
  const bytes = Buffer.from("ffd8ffe000104a464946", "hex");
  const capture = {
    root: {
      k: "e", tag: "span", box: [0, 0, 32, 32], cs: {}, path: [],
      kids: [{ k: "e", tag: "img", box: [0, 0, 32, 32], cs: { "object-fit": "cover" }, kids: [], path: [0], img: { src: "https://example.test/a.jpg", natural: [460, 460] } }],
    },
    fonts: {},
  };
  const target = { evaluate: async () => capture };
  const responses = { body: (url: string) => (url === "https://example.test/a.jpg" ? Promise.resolve(bytes) : undefined), stop: () => {} };
  const tree = await captureTree({} as Page, target as never, responses, 1000);
  const id = imageAssetId(bytes, "0,0,460,460");
  assert.equal(tree.nodes[1].img, id);
  assert.deepEqual({ ...tree.images[id], bytes: undefined }, { bytes: undefined, mime: "image/jpeg", natural: [460, 460], crop: { src: [0, 0, 460, 460], dst: [0, 0, 1, 1], key: "0,0,460,460" }, box: [32, 32] });
});

test("captureTree: an image a srcset picked is cropped by its file's own pixels, or as the page reports it where they can't be read", async () => {
  const bytes = Buffer.from("ffd8ffe000104a464946", "hex");
  const capture = {
    root: {
      k: "e", tag: "span", box: [0, 0, 40, 40], cs: {}, path: [],
      kids: [{ k: "e", tag: "img", box: [0, 0, 40, 40], cs: {}, kids: [], path: [0], img: { src: "https://example.test/a@2x.jpg", natural: [40, 40], picked: true } }],
    },
    fonts: {},
  };
  const target = { evaluate: async () => capture };
  const responses = { body: () => Promise.resolve(bytes), stop: () => {} };
  const [tree, undecoded] = [
    await captureTree({ evaluate: async () => [80, 80] } as unknown as Page, target as never, responses, 1000),
    await captureTree({} as Page, target as never, responses, 1000),
  ];
  const image = tree.images[imageAssetId(bytes, "0,0,80,80")];
  assert.deepEqual([image.natural, image.crop.src], [[80, 80], [0, 0, 80, 80]]);
  assert.deepEqual(Object.values(undecoded.images).map((i) => i.crop.src), [[0, 0, 40, 40]]);
});

test("captureTree: an image whose position can't be read is a screenshot of it, not a guess", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d494844520000000400000002080600000000", "hex");
  const capture = {
    root: {
      k: "e", tag: "span", box: [0, 0, 32, 32], cs: {}, path: [],
      kids: [{ k: "e", tag: "img", box: [0, 0, 32, 32], cs: { "object-position": "min(10px, 5%) 0px" }, kids: [], path: [0], img: { src: "https://example.test/a.jpg", natural: [460, 460] } }],
    },
    fonts: {},
  };
  const target = {
    evaluate: async () => capture,
    evaluateHandle: async () => ({
      asElement: () => ({ boundingBox: async () => ({ x: 0, y: 0, width: 4, height: 2 }), isVisible: async () => true, evaluateHandle: AS_IT_IS, screenshot: async () => png, dispose: async () => {} }),
      dispose: async () => {},
    }),
  };
  const tree = await captureTree({} as Page, target as never, { body: () => Promise.resolve(Buffer.from("ffd8ffe000104a464946", "hex")), stop: () => {} }, 1000);
  assert.deepEqual([tree.nodes[1].raster, tree.nodes[1].img], [1, imageAssetId(png, "raster:0,0,4,2")]);
});

test("captureTree: the text a date input draws itself is the part of the input's screenshot its content box covers", async () => {
  // 100x20 at a scale of 2, on a page that puts the input half a pixel off the grid: 101 CSS px across.
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000ca000000280806000000", "hex");
  const text = Buffer.from("89504e470d0a1a0a0000000d49484452000000b4000000280806000000", "hex");
  const cut: unknown[] = [];
  const page = {
    evaluate: async (fn: unknown, args: Parameters<typeof thumbnailInPage>[0]) => {
      assert.equal(fn, thumbnailInPage);
      cut.push(args.src, args.size, args.encoding.opaque);
      return { mime: "image/png", base64: text.toString("base64") };
    },
  };
  const capture = {
    root: {
      k: "e", tag: "input", box: [0, 0, 100, 20], cs: { "padding-left": "10px" }, path: [], kids: [], text: {},
      input: { type: "date", value: "2026-01-15", placeholder: "", advance: 70, drawn: true },
    },
    fonts: {},
  };
  const target = {
    evaluate: async () => capture,
    evaluateHandle: async () => ({
      asElement: () => ({
        boundingBox: async () => ({ x: 8.5, y: 4, width: 100, height: 20 }), isVisible: async () => true, screenshot: async () => png, dispose: async () => {},
        // Nothing fades it, or lies over it.
        evaluateHandle: async (fn: unknown) => { assert.ok(fn === unfadeInPage || fn === uncoverInPage); return AS_IT_IS(); },
      }),
      dispose: async () => {},
    }),
  };
  const tree = await captureTree(page as unknown as Page, target as never, null, 1000);
  const value = tree.nodes[1];
  assert.deepEqual([value.k, value.t, value.raster, value.box], ["#value", "I", 1, [10, 0, 90, 20]]);
  assert.deepEqual(cut, [[21, 0, 180, 40], [180, 40], "image/png"]);
  assert.equal(value.img, imageAssetId(text, "raster:0,0,180,40"));
});

test("captureTree: no picture is asked for of an element that is hidden, which Playwright waits for until --timeout", async () => {
  // A closed panel left on the page, as MUI's Collapse leaves one, holding a date input and a checkbox.
  const capture = {
    root: {
      k: "e", tag: "div", box: [0, 0, 100, 40], cs: { visibility: "hidden" }, path: [],
      kids: [
        { k: "e", tag: "input", box: [0, 0, 100, 20], cs: { visibility: "hidden" }, path: [0], kids: [], text: {}, input: { type: "date", value: "2026-01-15", placeholder: "", advance: 70, drawn: true } },
        { k: "e", tag: "input", box: [0, 20, 13, 13], cs: { visibility: "hidden", appearance: "auto" }, path: [1], kids: [], text: {}, input: { type: "checkbox", value: "on", placeholder: "", advance: 0 } },
      ],
    },
    fonts: {},
  };
  const asked: string[] = [];
  const target = {
    evaluate: async () => capture,
    evaluateHandle: async (_fn: unknown, path: number[]) => ({
      asElement: () => ({
        boundingBox: async () => ({ x: 0, y: 20 * path[0], width: 100, height: 20 }),
        isVisible: async () => false,
        screenshot: async () => { asked.push(`screenshot ${path}`); throw new TimeoutError("elementHandle.screenshot: Timeout 1000ms exceeded."); },
        dispose: async () => { asked.push(`dispose ${path}`); },
      }),
      dispose: async () => {},
    }),
  };
  const tree = await captureTree({} as Page, target as never, null, 1000);
  assert.deepEqual(asked, ["dispose 0", "dispose 1"]);
  // A frame its size, hidden as the input is, as when a picture can't be had.
  assert.deepEqual(tree.nodes.filter((n) => n.approx).map((n) => [n.k, n.t, n.vis, n.approx]), [["input/#value", "F", 0, "raster-unavailable"], ["input:2", "F", 0, "raster-unavailable"]]);
});

/**
 * An element as unfadeInPage finds it: an inline style over what a rule
 * gives, both by property, and a transition of its opacity, which `ran`
 * records where it isn't off as the opacity changes between two looks.
 */
class FadedElement {
  assignedSlot = null;
  inline = new Map<string, [value: string, priority: string]>();
  ran: string[] = [];
  private looked?: string;
  constructor(public parentElement: FadedElement | null, private readonly rule: Record<string, string> = {}, public text: string | null = null) {
    this.setAttribute("style", text);
  }
  get parentNode() { return this.parentElement; }
  getAttribute() { return this.text; }
  setAttribute(_name: string, text: string | null) {
    this.text = text;
    this.inline = new Map((text ?? "").split(";").filter(Boolean).map((d) => [d.split(":")[0].trim(), [d.split(":")[1].trim(), ""]]));
  }
  removeAttribute() { this.setAttribute("style", null); }
  /** As getComputedStyle gives it, which draws it as it is now. */
  computed(name: string): string {
    const value = (of: string) => (this.inline.get(of) ?? [this.rule[of]])[0];
    const opacity = value("opacity") ?? "1";
    if (this.looked !== undefined && this.looked !== opacity && value("transition-property") !== "none") this.ran.push(`${this.looked} to ${opacity}`);
    this.looked = opacity;
    return name === "opacity" ? opacity : value(name) ?? { filter: "none", "mix-blend-mode": "normal" }[name] ?? "";
  }
  get style() {
    const el = this;
    return {
      getPropertyValue: (name: string) => el.inline.get(name)?.[0] ?? "",
      getPropertyPriority: (name: string) => el.inline.get(name)?.[1] ?? "",
      setProperty(name: string, value: string, priority: string) {
        if (value) el.inline.set(name, [value, priority]);
        else el.inline.delete(name);
        el.text = this.cssText;
      },
      get cssText() { return [...el.inline].map(([name, [value, priority]]) => `${name}: ${value}${priority && ` !${priority}`};`).join(" "); },
    };
  }
}

test("captureTree: a date input's text, a checkbox and a background only a screenshot can keep are pictured without the fade their layers have, which is put back, even where the picture fails", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000c8000000280806000000", "hex");
  const scope = globalThis as Record<string, unknown>;
  const saved = scope.getComputedStyle;
  scope.getComputedStyle = (el: FadedElement) => {
    // As a browser does, for what is around the element too.
    for (let at: FadedElement | null = el; at; at = at.parentElement) at.computed("opacity");
    return { getPropertyValue: (name: string) => el.computed(name), get opacity() { return el.computed("opacity"); } };
  };
  const capture = {
    root: {
      k: "e", tag: "div", box: [0, 0, 100, 33], cs: {}, path: [],
      kids: [
        { k: "e", tag: "input", box: [0, 0, 100, 20], cs: { opacity: "0.5" }, path: [0], kids: [], text: {}, input: { type: "date", value: "2026-01-15", placeholder: "", advance: 70, drawn: true } },
        { k: "e", tag: "input", box: [0, 20, 13, 13], cs: { appearance: "auto", opacity: "0.5" }, path: [1], kids: [], text: {}, input: { type: "checkbox", value: "on", placeholder: "", advance: 0 } },
        // Its size is 0 across, which is no part of the image to keep.
        { k: "e", tag: "div", box: [0, 40, 100, 20], cs: { opacity: "0.5", "background-image": 'url("https://example.test/a.png")', "background-repeat": "no-repeat", "background-size": "0px 100%" }, path: [2], kids: [] },
      ],
    },
    fonts: {},
  };
  try {
    for (const fails of [false, true]) {
      // Around the story's root too: a fade no layer has, which the picture would be paler than its frame for.
      const page = new FadedElement(null, { filter: "blur(2px)" });
      const root = new FadedElement(page, {}, "color:red");
      // Faded by a class, as shadcn's disabled:opacity-50 with transition-all, and inline, as it was written.
      const input = new FadedElement(new FadedElement(root, { opacity: "0.5" }), { "mix-blend-mode": "multiply" }, "opacity:.5");
      const [checkbox, box] = [new FadedElement(root, { opacity: "0.5" }), new FadedElement(root, { opacity: "0.5" })];
      const chains = [[input, input.parentElement!, root, page], [checkbox, root, page], [box, root, page]];
      const seen: string[][] = [];
      const target = {
        evaluate: async () => capture,
        evaluateHandle: async (_fn: unknown, [index]: number[]) => ({
          asElement: () => ({
            boundingBox: async () => ({ x: 0, y: 20 * index, width: 100, height: 20 }),
            isVisible: async () => true,
            evaluateHandle: async (fn: (el: Element) => () => void) => {
              if (fn !== unfadeInPage) return AS_IT_IS();
              const handed = fn(chains[index][0] as unknown as Element);
              return { evaluate: async (call: (handed: () => void) => void) => call(handed), dispose: async () => {} };
            },
            screenshot: async (options: object) => {
              // Playwright, to hide a caret, rewrites the style of every input on the page.
              assert.deepEqual(options, { type: "png", timeout: 1000, ...(index ? {} : { caret: "initial" }) });
              seen[index] = chains[index].map((at) => ["opacity", "filter", "mix-blend-mode"].map((name) => at.computed(name)).join(" "));
              if (fails) throw new TimeoutError("elementHandle.screenshot: Timeout 1000ms exceeded.");
              return png;
            },
            dispose: async () => {},
          }),
          dispose: async () => {},
        }),
      };
      const drawn = { evaluate: async (_fn: unknown, arg: unknown) => (typeof arg === "string" ? [40, 40] : { mime: "image/png", base64: png.toString("base64") }) };
      const tree = await captureTree(drawn as unknown as Page, target as never, { body: () => Promise.resolve(png), stop: () => {} }, 1000);
      const raster = fails ? undefined : 1;
      assert.deepEqual(tree.nodes.slice(1).map((n) => [n.k, n.op, n.raster]), [["input", 0.5, undefined], ["input/#value", undefined, raster], ["input:2", 0.5, raster], ["div", 0.5, raster]]);
      // A filter that does nothing in place of one: what is fixed in it stays placed by it.
      assert.deepEqual(seen, chains.map((chain) => chain.map((at) => (at === page ? "1 opacity(1) normal" : "1 none normal"))));
      const all = [...chains[0], checkbox, box];
      assert.deepEqual(all.map((at) => at.text), ["opacity:.5", null, "color:red", null, null, null]);
      assert.deepEqual(all.map((at) => at.computed("opacity")), [".5", "0.5", "1", "1", "0.5", "0.5"]);
      assert.deepEqual(all.flatMap((at) => at.ran), []);
    }
  } finally {
    scope.getComputedStyle = saved;
  }
});

test("unfadeInPage: puts back its own styles alone, where the page has set one since", () => {
  const scope = globalThis as Record<string, unknown>;
  const saved = scope.getComputedStyle;
  scope.getComputedStyle = (el: FadedElement) => ({ getPropertyValue: (name: string) => el.computed(name) });
  try {
    // A script fading it in, frame by frame, done by the time the picture is taken.
    const el = new FadedElement(null, {}, "opacity:0.4;color:red");
    const put = unfadeInPage(el as unknown as Element);
    el.style.setProperty("opacity", "1", "");
    put();
    assert.equal(el.text, "opacity: 1; color: red;");
  } finally {
    scope.getComputedStyle = saved;
  }
});

/** An element as uncoverInPage finds it on a DrawnPage: where it is drawn, and what an animation clips away of it, "" for all of it. */
class DrawnElement {
  assignedSlot = null;
  style = null;
  clipped = new Set<string>();
  constructor(private readonly page: DrawnPage, private readonly boxes: number[][], readonly parentElement: DrawnElement | null = null) {}
  get parentNode() { return this.parentElement; }
  getRootNode() { return this.page; }
  scrollIntoView() {}
  getClientRects() { return this.boxes.map(([left, top, right, bottom]) => ({ left, top, right, bottom })); }
  getBoundingClientRect() {
    const side = (i: number, of: typeof Math.min) => of(...this.boxes.map((box) => box[i]));
    return { left: side(0, Math.min), top: side(1, Math.min), right: side(2, Math.max), bottom: side(3, Math.max) };
  }
  contains(other: DrawnElement | null): boolean { return other !== null && (other === this || this.contains(other.parentElement)); }
  animate(frames: { clipPath: string[] }, { pseudoElement = "" }: { pseudoElement?: string }) {
    assert.deepEqual(frames.clipPath, ["inset(100%)", "inset(100%)"]);
    this.page.refuses?.(this);
    this.clipped.add(pseudoElement);
    return { pause: () => {}, cancel: () => this.clipped.delete(pseudoElement) };
  }
}

/** A page's elements and pseudo-elements from the top down, each found at a point as Chromium finds it: a pseudo-element as its element, and one `through` which the pointer goes only with a style that stops that. */
class DrawnPage {
  adoptedStyleSheets: object[] = [{}];
  refuses?: (el: DrawnElement) => void;
  layers: { name: string; el: DrawnElement; pseudo?: string; through?: true }[] = [];
  querySelectorAll() { return [...new Set(this.layers.filter((layer) => !layer.pseudo).map((layer) => layer.el))].reverse(); }
  drawn() { return this.layers.filter(({ el, pseudo }) => !el.clipped.has("") && !(pseudo && el.clipped.has(pseudo))); }
  elementsFromPoint(x: number, y: number) {
    const at = this.drawn().filter(({ el, through }) => !(through && this.adoptedStyleSheets.length === 1)
      && el.getClientRects().some((box) => x >= box.left && x < box.right && y >= box.top && y < box.bottom));
    return at.map((layer) => layer.el).filter((el, i, all) => el !== all[i - 1]);
  }
}

test("captureTree: what lies over an element is not in a picture of it, what is under it is, and all is put back, even where the picture fails", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000c8000000280806000000", "hex");
  const scope = globalThis as Record<string, unknown>;
  const names = ["getComputedStyle", "CSSStyleSheet", "innerWidth", "innerHeight"];
  const saved = names.map((name) => scope[name]);
  scope.getComputedStyle = () => ({ getPropertyValue: (name: string) => ({ opacity: "1", filter: "none" })[name] ?? "normal" });
  scope.CSSStyleSheet = class { replaceSync() {} };
  [scope.innerWidth, scope.innerHeight] = [300, 200];
  const input = { k: "e", tag: "input", box: [0, 0, 100, 20], cs: {}, path: [0], kids: [], text: {}, input: { type: "date", value: "2026-01-15", placeholder: "", advance: 70, drawn: true } };
  try {
    for (const fails of ["", "the picture", "hiding the icon"]) {
      const page = new DrawnPage();
      const all = [0, 0, 300, 100];
      const form = new DrawnElement(page, [all]);
      // A note that wraps, from the field's right end to under its start.
      const [note, spinner, tint, icon, field, panel] = [[[150, 0, 300, 20], [0, 20, 60, 40]], [all], [all], [[180, 12, 196, 28]], [[20, 10, 200, 40]], [all]].map((boxes) => new DrawnElement(page, boxes, form));
      page.layers = [
        { name: "note", el: note }, { name: "tint", el: tint, through: true }, { name: "spinner", el: spinner }, { name: "form::after", el: form, pseudo: "::after" }, { name: "icon", el: icon, through: true },
        { name: "field", el: field, through: true }, { name: "form::before", el: form, pseudo: "::before" }, { name: "panel", el: panel }, { name: "form", el: form },
      ];
      if (fails === "hiding the icon") page.refuses = (el) => { if (el === icon) throw new TypeError("animate is not a function"); };
      const before = page.drawn().map((layer) => layer.name);
      let seen: string[] = [];
      const element = {
        boundingBox: async () => ({ x: 20, y: 10, width: 100, height: 20 }),
        isVisible: async () => true,
        evaluateHandle: async (fn: (el: Element) => () => void) => {
          const handed = fn(field as unknown as Element);
          return { evaluate: async (call: (handed: () => void) => void) => call(handed), dispose: async () => {} };
        },
        screenshot: async () => {
          seen = page.drawn().map((layer) => layer.name);
          if (fails === "the picture") throw new TimeoutError("elementHandle.screenshot: Timeout 1000ms exceeded.");
          return png;
        },
        dispose: async () => {},
      };
      const target = {
        evaluate: async () => ({ root: { k: "e", tag: "form", box: [0, 0, 300, 100], cs: {}, path: [], kids: [input] }, fonts: {} }),
        evaluateHandle: async () => ({ asElement: () => element, dispose: async () => {} }),
      };
      const tree = await captureTree({ evaluate: async () => ({ mime: "image/png", base64: png.toString("base64") }) } as unknown as Page, target as never, null, 1000);
      // What is still over it when one can't be hidden stays in the picture, which is better than none.
      assert.deepEqual(seen, [...(fails === "hiding the icon" ? ["note", "icon"] : []), "field", "form::before", "panel", "form"], fails);
      assert.equal(tree.nodes[2].raster, fails === "the picture" ? undefined : 1);
      assert.deepEqual([page.drawn().map((layer) => layer.name), page.adoptedStyleSheets.length], [before, 1], fails);
    }
  } finally {
    names.forEach((name, i) => { scope[name] = saved[i]; });
  }
});

test("captureTree: what is drawn in a control is a picture of it alone, and all is put back, even where the picture fails", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d494844520000001c0000001c0806000000", "hex");
  const input = (path: number[], cs: Record<string, string> = {}, size?: [number, number]) => ({
    k: "e", tag: "input", box: [20, 30, 120, 6], cs: { appearance: "none", "background-color": "rgb(221, 221, 221)", ...cs }, path, kids: [], text: {}, parts: true,
    input: { type: "range", value: "50", placeholder: "", advance: 14 }, ...(size ? { size } : {}),
  });
  const capture = async (kids: object[], found: object | null, { fails = false, box = { x: 20.5, y: 30, width: 120, height: 6 } as object | null } = {}) => {
    const did: string[] = [];
    const [clips, frames]: object[][] = [[], []];
    const elementAt = (path: number[]) => ({
      boundingBox: async () => box,
      evaluate: async (fn: unknown) => {
        did.push(String(fn).includes("scrollIntoViewIfNeeded") ? "scroll" : "inside");
        return [1, 1, 118, 4];
      },
      evaluateHandle: async (fn: unknown, { unscaled, still = "" }: { unscaled?: boolean; still?: string } = {}) => {
        const what = fn === unfadeInPage ? "unfade" : fn === aloneInPage && (unscaled ? "alone, unscaled" : "alone");
        assert.ok(what);
        for (const part of ["", "::before", "::-webkit-slider-thumb"]) assert.equal(still.includes(`*${part} { transition: none !important; }`), fn === aloneInPage, part);
        did.push(what);
        return { evaluate: async () => { did.push(`undo ${what}`); }, dispose: async () => {} };
      },
      dispose: async () => { did.push(`done ${path}`); },
    });
    const page = {
      evaluate: async (fn: unknown, { url, width, frame }: { url?: string; width?: number; frame?: object } = {}) => {
        if (fn !== inkInPage) return [150, 800];
        assert.deepEqual([url, width], ["data:image/png;base64,c2hvdA==", 150]);
        frames.push(frame!);
        return found;
      },
      screenshot: async ({ clip, omitBackground, caret }: { clip: object; omitBackground: boolean; caret: string }) => {
        assert.deepEqual([omitBackground, caret], [true, "initial"]);
        did.push("picture");
        clips.push(clip);
        if (fails) throw new TimeoutError("page.screenshot: Timeout 1000ms exceeded.");
        return Buffer.from("shot");
      },
    };
    const target = {
      evaluate: async () => ({ root: { k: "e", tag: "div", box: [0, 0, 300, 100], cs: {}, path: [], kids }, fonts: {} }),
      evaluateHandle: async (_: unknown, path: number[]) => { did.push(`find ${path}`); return { asElement: () => elementAt(path), dispose: async () => {} }; },
    };
    const { nodes, images } = await captureTree(page as unknown as Page, target as never, null, 1000);
    return { did: did.join(", "), clips, frames, nodes: nodes.slice(1), images: Object.values(images).map((image) => image.bytes) };
  };
  // Cut off by the window's right edge: a 14px thumb, 10px above it and 49px across, as at 20.5 it is drawn at 21.
  const found = { box: [70, 20, 14, 14], base64: png.toString("base64") };
  const looked = "alone, unfade, scroll, picture, undo unfade, undo alone";
  const slider = await capture([input([0])], found);
  assert.equal(slider.did, `find 0, ${looked}, done 0`);
  assert.deepEqual([slider.clips, slider.frames], [[{ x: 0, y: 0, width: 150, height: 68 }], [null]]);
  assert.deepEqual(slider.nodes[1], { k: "input/#value", t: "I", el: "#value", box: [49, -10, 14, 14], abs: 1, raster: 1, img: imageAssetId(png, "raster:0,0,28,28") });
  assert.deepEqual(slider.images, [png]);
  // With a ring of its own, which a thumb's soft shadow past it would cost it, as Figma draws one only on a frame that clips.
  const ringed = await capture([input([0], { "box-shadow": "rgb(0, 0, 0) 0px 0px 0px 2px" })], found);
  assert.deepEqual([ringed.did, ringed.frames], [slider.did.replace("picture", "inside, picture"), [[22, 31, 118, 4]]]);
  assert.deepEqual((await capture([input([0], { "box-shadow": "rgb(0, 0, 0) 0px 1px 2px 0px" })], found)).frames, [null]);
  // Scaled by itself, it is looked at without that. By what is around it too, as here by a half more, the picture is as large as its own size makes it.
  const scaled = await capture([input([0], { scale: "0.5" }, [80, 4])], found);
  assert.equal(scaled.did, `find 0, ${looked.replaceAll("alone", "alone, unscaled")}, done 0`);
  assert.deepEqual(scaled.nodes[1].box, [32.67, -6.67, 9.33, 9.33]);
  // All are found before the first is looked at, which can scroll a list to other rows.
  const wrapped = { k: "e", tag: "span", box: [0, 0, 300, 50], cs: { "background-color": "rgb(0, 0, 0)" }, path: [1], kids: [input([1, 0])] };
  assert.equal((await capture([input([0]), wrapped], found)).did, `find 0, find 1,0, ${looked}, done 0, ${looked}, done 1,0`);
  // Nothing is drawn in it, or it is off the page.
  for (const box of [{ x: 20.5, y: 30, width: 120, height: 6 }, { x: -9999, y: 0, width: 120, height: 20 }]) {
    const { nodes } = await capture([input([0])], null, { box });
    assert.deepEqual(nodes.map((node) => [node.k, node.approx]), [["input", undefined]]);
  }
  // Its frame says where no picture could be had.
  for (const how of [{ fails: true }, { box: null }]) {
    const { did, nodes } = await capture([input([0])], found, how);
    assert.equal(did, `find 0, ${how.fails ? looked : looked.replace("picture, ", "")}, done 0`);
    assert.deepEqual(nodes.map((node) => [node.k, node.approx]), [["input", "raster-unavailable"]]);
  }
  // Turned, it holds none, and isn't looked at.
  assert.deepEqual((await capture([input([0], { rotate: "90deg" }, [120, 6])], found)).did, "");
  // Nor is one past where the tree is cut, as in a long table with a switch in each row. The last one before that is.
  const rows = await capture(Array.from({ length: 450 }, (_, i) => input([i])), found);
  assert.deepEqual([rows.did.match(/picture/g)!.length, rows.nodes.filter((node) => node.raster).length], [399, 399]);
});

test("aloneInPage: draws a control's parts alone, in a shadow root too, and puts back what it changed", () => {
  const scope = globalThis as Record<string, unknown>;
  const saved = { CSSStyleSheet: scope.CSSStyleSheet, getComputedStyle: scope.getComputedStyle, document: scope.document };
  const theirs = { css: "a {}" };
  const still = "* { transition: none; }";
  const alone = (tagName: string, style: Record<string, string>, unscaled = false) => {
    scope.CSSStyleSheet = class { css = ""; replaceSync(css: string) { this.css = css; } };
    scope.getComputedStyle = () => ({
      color: "rgb(1, 2, 3)", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", ...style,
      getPropertyValue: (name: string) => style[name] ?? (name === "-webkit-text-fill-color" ? "rgb(1, 2, 3)" : "0px"),
    });
    const [page, shadow] = [{ adoptedStyleSheets: [theirs] }, { adoptedStyleSheets: [] as { css: string }[] }];
    const node = (root: object, up: object) => {
      const at = { attributes: {} as Record<string, string>, scrollLeft: 0, scrollTop: 40, getRootNode: () => root, ...up };
      return Object.assign(at, {
        setAttribute: (name: string, value: string) => { at.attributes[name] = value; }, removeAttribute: (name: string) => { delete at.attributes[name]; },
        scrollTo: ({ left, top }: { left: number; top: number }) => { [at.scrollLeft, at.scrollTop] = [left, top]; },
      });
    };
    const list = node(page, { parentElement: null, parentNode: null });
    const host = node(page, { parentElement: list });
    const el = node(shadow, { tagName, parentElement: null, parentNode: { host } });
    const put = aloneInPage(el as unknown as Element, { unscaled, still });
    const name = "data-storysync-alone";
    assert.deepEqual([list, host, el].map((at) => at.attributes[name]), ["around", "around", "own"]);
    const [, sheet] = page.adoptedStyleSheets;
    assert.deepEqual(shadow.adoptedStyleSheets, [sheet]);
    const [first, ...rules] = sheet.css.split("\n");
    assert.equal(first, still);
    // All it hid is back, with nothing fading, before its styles go.
    const drawn: object[] = [];
    scope.document = { documentElement: { getBoundingClientRect: () => { drawn.push([sheet.css, page.adoptedStyleSheets.includes(sheet), shadow.adoptedStyleSheets.includes(sheet)]); } } };
    // Scrolled to it, and a style of the page's own put after.
    list.scrollTop = 90;
    page.adoptedStyleSheets.push(theirs);
    put();
    assert.deepEqual([[list, host, el].map((at) => at.attributes), list.scrollTop, page.adoptedStyleSheets, shadow.adoptedStyleSheets], [[{}, {}, {}], 40, [theirs, theirs], []]);
    assert.deepEqual(drawn, [[still, true, true]]);
    return rules.map((rule) => rule.replaceAll(" !important", "").replaceAll(`[${name}="own"]`, "OWN").replaceAll(`[${name}="around"]`, "AROUND").replaceAll(`[${name}]`, "EITHER"));
  };
  try {
    const bare = "background: none; border-color: transparent; border-image: none; box-shadow: none; outline: none;";
    const others = [
      ":not(EITHER), AROUND::before, AROUND::after, OWN:not(input)::before, OWN:not(input)::after, ::backdrop { opacity: 0; }",
      ":not(OWN, :focus-within) { visibility: hidden; }",
      `AROUND:focus-within { -webkit-text-fill-color: transparent; ${bare} }`,
      "AROUND { scroll-behavior: auto; }",
      ":root, body { background: none; }",
    ];
    for (const [name, value] of [["backgroundColor", "rgb(0, 0, 0)"], ["backgroundImage", "linear-gradient(red, red)"], ["border-left-width", "1px"]]) {
      assert.deepEqual(alone("INPUT", { [name]: value }), [...others, `OWN { visibility: visible; -webkit-text-fill-color: currentcolor; ${bare} }`], name);
    }
    // The browser's own bar, which it wouldn't draw were its background set.
    assert.equal(alone("PROGRESS", {}).at(-1), "OWN { visibility: visible; -webkit-text-fill-color: currentcolor; box-shadow: none; outline: none; }");
    assert.equal(alone("INPUT", { "-webkit-text-fill-color": "rgb(9, 9, 9)" }, true).at(-1), "OWN { visibility: visible; -webkit-text-fill-color: rgb(9, 9, 9); box-shadow: none; outline: none; transform: none; rotate: none; scale: none; }");
  } finally {
    Object.assign(scope, saved);
  }
});

/** What inkInPage finds in a picture, drawn as rows of letters, "." where it is see-through and "s" where a shadow is faint: the picture it cuts. */
async function ink(picture: string[], width: number, frame: [number, number, number, number] | null = null) {
  const scope = globalThis as Record<string, unknown>;
  const saved = { Image: scope.Image, document: scope.document };
  scope.Image = class {
    src = "";
    async decode() { assert.equal(this.src, "a picture"); }
    naturalWidth = picture[0].length;
    naturalHeight = picture.length;
  };
  scope.document = {
    createElement: () => {
      const canvas = { width: 0, height: 0, getContext: () => ctx, toDataURL: () => `data:image/png;base64,${rows.join("/")}` };
      let rows: string[] = [];
      const ctx = {
        drawImage: (_: object, left: number, top: number) => { rows = picture.slice(-top, canvas.height - top).map((row) => row.slice(-left, canvas.width - left)); },
        getImageData: () => ({ data: rows.join("").split("").flatMap((letter) => [0, 0, 0, letter === "." ? 0 : letter === "s" ? 63 : 64]) }),
      };
      return canvas;
    },
  };
  try {
    return await inkInPage({ url: "a picture", width, frame });
  } finally {
    Object.assign(scope, saved);
  }
}

test("inkInPage: a picture cut to what isn't see-through in it, or none", async () => {
  assert.deepEqual(await ink([".......", "...TT..", "..T.T..", "....T.."], 7), { box: [2, 1, 3, 3], base64: ".TT/T.T/..T" });
  // Of a screen with two pixels a px.
  assert.deepEqual(await ink(["..T.", "...."], 2), { box: [1, 0, 0.5, 0.5], base64: "T" });
  assert.equal(await ink(["..", ".."], 2), null);
});

test("inkInPage: a soft shadow that passes the frame is cut to it, and not a thumb that does", async () => {
  const shadow = [".....", ".sTs.", ".sss.", "..s.."];
  assert.deepEqual(await ink(shadow, 5), { box: [1, 1, 3, 3], base64: "sTs/sss/.s." });
  assert.deepEqual(await ink(shadow, 5, [1, 0, 2, 2]), { box: [1, 1, 2, 1], base64: "sT" });
  // Only whole pixels are in it.
  assert.deepEqual(await ink(shadow, 5, [0.5, 0, 3, 3.9]), { box: [1, 1, 2, 2], base64: "sT/ss" });
  assert.deepEqual(await ink(shadow, 5, [3, 0, 2, 4]), { box: [1, 1, 3, 3], base64: "sTs/sss/.s." });
  // All that is drawn is a shadow outside it.
  assert.equal(await ink(["s..", "..."], 3, [1, 0, 2, 2]), null);
});

test("captureTree: an image whose bytes throw as they are read is a screenshot of it, not a variant that failed", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d494844520000000400000002080600000000", "hex");
  const capture = {
    root: {
      k: "e", tag: "span", box: [0, 0, 32, 32], cs: {}, path: [],
      kids: [{ k: "e", tag: "img", box: [0, 0, 32, 32], cs: {}, kids: [], path: [0], img: { src: "https://example.test/a.jpg", natural: [460, 460] } }],
    },
    fonts: {},
  };
  const target = {
    evaluate: async () => capture,
    evaluateHandle: async () => ({
      asElement: () => ({ boundingBox: async () => ({ x: 0, y: 0, width: 4, height: 2 }), isVisible: async () => true, evaluateHandle: AS_IT_IS, screenshot: async () => png, dispose: async () => {} }),
      dispose: async () => {},
    }),
  };
  const responses = { body: () => { throw new Error("the response went away"); }, stop: () => {} };
  const tree = await captureTree({} as Page, target as never, responses, 1000);
  assert.deepEqual([tree.nodes[1].t, tree.nodes[1].raster, tree.nodes[1].img], ["I", 1, imageAssetId(png, "raster:0,0,4,2")]);
});

test("captureStory: with a tree, a variant whose tree can't be read is not measured, rather than built as its base", async () => {
  // The variant would otherwise have no treeDelta, which reads as the base's tree.
  const { page } = measuredPage({ x: 0, y: 0, width: 10, height: 10 }, async () => Buffer.from("png"));
  const result = await captureStory(page, "http://localhost:6006/iframe.html?id=x--y", { ...OPTS, selector: "#storybook-root > div", tree: "tree" });
  assert.equal(result.status, "render_error");
  assert.match(result.error!, /element tree/);
});

/** A StoryNode as readStoryTreeInPage reads one: `tag` with `slot`, drawn, holding `children`. */
function storyNode(tag: string, slot: string | null, children: object[] = []) {
  return {
    tag, slot, role: null, hasPopup: null, expanded: null, controls: null, state: null, open: false, dir: null, orientation: null, label: null,
    position: "static", rendered: true, styles: {}, children,
  };
}

test("captureStory: with a tree, a root that draws nothing gives way to the nearest one that does, its images' bytes from the page's own responses", async () => {
  // The Toaster's own element draws nothing and holds nothing that does;
  // the element around it draws. Its photo answered from another URL,
  // which the <img> doesn't name.
  const bytes = Buffer.from("ffd8ffe000104a464946", "hex");
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const capture = {
    root: {
      k: "e", tag: "div", box: [0, 0, 64, 64], cs: { "background-color": "rgb(250, 250, 250)" }, path: [],
      kids: [{ k: "e", tag: "img", box: [16, 16, 32, 32], cs: { "object-fit": "cover" }, kids: [], path: [0], img: { src: "https://example.test/photo", natural: [460, 460] } }],
    },
    fonts: {},
  };
  let described = false;
  const around = {
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (fn === captureTreeInPage) return capture;
      // Whether it is the element it climbed from; then its description; then its font stack.
      if (arg !== undefined) return false;
      if (described) return null;
      described = true;
      return { tag: "div", slot: "toaster-viewport", role: null };
    },
    evaluateHandle: async () => ({ asElement: () => null, dispose: async () => {} }),
    boundingBox: async () => ({ x: 0, y: 0, width: 64, height: 64 }),
  };
  const own = {
    evaluateHandle: async (fn: unknown) => {
      assert.equal(fn, drawingElementInPage);
      return { asElement: () => around, dispose: async () => {} };
    },
  };
  const container = {
    evaluate: async (_fn: unknown, arg: unknown) => (Array.isArray(arg) ? true : storyNode("div", null, [storyNode("section", "toaster")])),
    evaluateHandle: async () => ({ asElement: () => own, dispose: async () => {} }),
  };
  const response = {
    status: () => 200,
    body: async () => bytes,
    request: () => ({
      resourceType: () => "image",
      url: () => "https://avatars.example.test/u/1",
      redirectedFrom: () => ({ url: () => "https://example.test/photo", redirectedFrom: () => null }),
    }),
  };
  const page = {
    on: (event: string, fn: (payload: unknown) => void) => listeners.set(event, (listeners.get(event) ?? new Set()).add(fn)),
    off: (event: string, fn: (payload: unknown) => void) => listeners.get(event)?.delete(fn),
    goto: async () => {
      for (const fn of listeners.get("response") ?? []) fn(response);
      return null;
    },
    waitForSelector: async () => null,
    $: async (selector: string) => (selector === "#storybook-root" ? container : null),
    evaluateHandle: async () => ({ evaluate: async () => [], dispose: async () => {} }),
    // Nothing else reaches the photo: not a request of snap's own, nor a fetch in the page.
    context: () => ({ request: { get: async () => { throw new Error("offline"); } } }),
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (fn === storybookErrorInPage) return null;
      if (typeof arg === "string") throw new Error("TypeError: Failed to fetch");
      return Array.isArray(arg) && Array.isArray(arg[1]) ? {} : null;
    },
  };
  const result = await captureStory(page as unknown as Page, "http://localhost:6006/iframe.html?id=ui-toaster--default", {
    ...OPTS, component: { name: "Toaster", title: "ui/Toaster" }, tree: "tree",
  });
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual([result.climbedFrom, result.element], ['section[data-slot="toaster"]', 'div[data-slot="toaster-viewport"]']);
  assert.equal(result.tree!.nodes[1].img, imageAssetId(bytes, "0,0,460,460"));
  // Listening only while it captured.
  assert.equal(listeners.get("response")?.size, 0);
});

test("captureStory: a story that renders only an open dialog, into a portal, measures the dialog and says it came from one", async () => {
  // coder's ConfirmDialog: Radix's Dialog, open with no trigger, renders
  // nothing under the story's root; its content, role=dialog, is a child of
  // the body. It was element_not_found in every variant.
  const capture = {
    root: { k: "e", tag: "div", box: [0, 0, 512, 180], cs: { "background-color": "rgb(255, 255, 255)", position: "fixed" }, path: [], kids: [], role: "dialog" },
    fonts: {},
  };
  const dialog = {
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (fn === captureTreeInPage) return capture;
      // Whether it is the element it climbed from: it is, as it draws.
      if (arg !== undefined) return true;
      return null;
    },
    evaluateHandle: async () => ({ asElement: () => dialog, dispose: async () => {} }),
    boundingBox: async () => ({ x: 384, y: 270, width: 512, height: 180 }),
  };
  let found: unknown = null;
  const portals = {
    // Radix's backdrop first, which is no overlay content, then the dialog.
    evaluate: async () => [
      { tag: "div", slot: null, role: null, id: null, rendered: true, overlay: false },
      { tag: "div", slot: null, role: "dialog", id: "radix-r1", rendered: true, overlay: true },
    ],
    evaluateHandle: async (_fn: unknown, index: unknown) => ({ asElement: () => (index === 1 ? dialog : null), dispose: async () => {} }),
    dispose: async () => {},
  };
  const container = {
    // Holds nothing: Radix put the dialog in the body.
    evaluate: async (_fn: unknown, arg: unknown) => (Array.isArray(arg) ? false : storyNode("div", null, [])),
  };
  const page = {
    ...LISTENS,
    goto: async () => null,
    waitForSelector: async (selector: string) => {
      assert.ok(selector.includes('[role="dialog"]'), "the wait ends on the open dialog");
      return null;
    },
    $: async (selector: string) => (selector === "#storybook-root" ? container : null),
    evaluateHandle: async (_fn: unknown, arg: unknown) => {
      found = arg;
      return portals;
    },
    evaluate: async (fn: unknown) => (fn === storybookErrorInPage ? null : {}),
  };
  const result = await captureStory(page as unknown as Page, "http://localhost:6006/iframe.html?id=components-dialog-confirmdialog--example", {
    ...OPTS, component: { name: "ConfirmDialog", title: "components/Dialog/ConfirmDialog" }, tree: "tree",
  });
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual([result.element, result.matchedSelector, result.portal], ['div[role="dialog"]', 'portal div[role="dialog"]', true]);
  assert.deepEqual(found, { container, slots: ["confirm-dialog", "confirm-dialog-content"], overlay: OVERLAY_SELECTOR });
  assert.deepEqual(result.tree!.nodes.map((n) => n.k), [""]);
});

test("readStoryTreeInPage: reads each element's own text, outline, and the ::before and ::after that have content", () => {
  // An icon font draws its glyph with ::before alone: the story's root
  // holds no text and paints nothing else, yet it shows.
  const read = inFakePage({
    tag: "div", rect: [0, 0, 100, 40], attrs: { id: "storybook-root" },
    kids: [
      { tag: "span", rect: [0, 0, 24, 24], before: { content: '"★"', display: "inline-block" } },
      { tag: "div", rect: [0, 30, 40, 10], attrs: { id: "menu-1" }, style: { "outline-style": "solid", "outline-width": "2px", "outline-color": "rgb(255, 0, 0)" }, after: { content: "none" }, kids: [{ text: "  ", rects: [] }] },
    ],
  }, (el) => readStoryTreeInPage(el, { props: WRAPPER_PROPERTIES, maxDepth: 12, maxNodes: 600 }));
  const [glyph, ring] = read.children;
  // Its id, which an open trigger's aria-controls may name, inline.
  assert.deepEqual([glyph.id, ring.id], [null, "menu-1"]);
  assert.deepEqual([glyph.text, glyph.pseudos?.map((p) => [p.content, p.styles.display])], [false, [['"★"', "inline-block"]]]);
  assert.deepEqual([ring.text, ring.pseudos, ring.styles["outline-style"], ring.styles["outline-width"]], [false, undefined, "solid", "2px"]);
  assert.equal(read.pseudos, undefined);
});

// --- captureTreeInPage, in a stand-in page ---

/** captureTreeInPage's arguments, as captureTree passes them. */
const TREE_ARGS: Parameters<typeof captureTreeInPage>[1] = {
  mode: "tree", defaults: { ...TREE_PROPERTY_DEFAULTS }, textProperties: TEXT_TREE_PROPERTIES, ...RAW_TREE_LIMITS,
  svgShapes: SVG_SHAPE_TAGS, svgGeometry: SVG_GEOMETRY, svgPaint: SVG_PAINT_PROPERTIES, svgGroup: SVG_GROUP_PROPERTIES, svgDropped: SVG_DROPPED_TAGS, nonRendered: NON_RENDERED_TAGS,
};

const readTree = (root: FakeElementSpec, args: Partial<typeof TREE_ARGS> = {}, moves: Parameters<typeof inFakePage>[2] = []) =>
  inFakePage(root, (el) => captureTreeInPage(el, { ...TREE_ARGS, ...args }), moves);

test("captureTreeInPage: sends only what differs from a default, and nothing a property doesn't apply to", () => {
  const raw = readTree({
    tag: "div", rect: [0, 0, 100, 40],
    style: { display: "flex", "border-top-width": "1px", "border-top-style": "solid", "border-top-color": "rgb(229, 229, 229)", "border-left-color": "rgb(1, 2, 3)", "background-size": "cover", "object-fit": "cover", appearance: "button", "box-sizing": "border-box" },
  });
  assert.deepEqual(raw.root.cs, { display: "flex", "border-top-width": "1px", "border-top-color": "rgb(229, 229, 229)" });
});

test("captureTreeInPage: reads what makes an element hold the fixed and absolute elements in it, a translate as a transform", () => {
  // Base UI's Slider thumb: `translate`, not `transform`, holds its `fixed` input.
  const holds = { translate: "-50% -50%", rotate: "5deg", scale: "1.1", perspective: "100px", "offset-path": 'path("M 0 0")', "will-change": "transform", contain: "paint", "content-visibility": "auto", "transform-style": "preserve-3d" };
  assert.deepEqual(readTree({ tag: "div", rect: [0, 0, 16, 16], style: { ...holds, "box-sizing": "border-box" } }).root.cs, holds);
});

test("captureTreeInPage: for an overlay's content, reads what is around it, innermost first, which places it", () => {
  // Radix's popper wrapper around a tooltip's content, in a portal holder.
  const page = {
    tag: "div", rect: [0, 0, 1280, 720] as [number, number, number, number], style: { "z-index": "50", "box-sizing": "border-box" },
    kids: [{ tag: "div", rect: [590, 300, 100, 28] as [number, number, number, number], style: { position: "fixed", transform: "matrix(1, 0, 0, 1, 590, 300)", "box-sizing": "border-box" },
      kids: [{ tag: "div", rect: [590, 300, 100, 28] as [number, number, number, number], attrs: { "data-slot": "tooltip-content" } }] }],
  };
  const content = (root: Element) => root.children[0].children[0];
  const read = inFakePage(page, (el) => captureTreeInPage(el, { ...TREE_ARGS, around: true }), [], content);
  assert.deepEqual(read.around, [{ position: "fixed", transform: "matrix(1, 0, 0, 1, 590, 300)" }, { "z-index": "50" }]);
  // Not for any other root.
  assert.equal(inFakePage(page, (el) => captureTreeInPage(el, TREE_ARGS), [], content).around, undefined);
});

test("captureTreeInPage: reads the class evidence around the root, innermost first, for the color a text inherits", () => {
  // A story's wrapper colors its text, outside the component's root.
  const page = {
    tag: "div", rect: [0, 0, 400, 100] as [number, number, number, number], attrs: { class: "p-4 text-muted-foreground hover:text-primary" },
    kids: [{ tag: "div", rect: [0, 0, 400, 100] as [number, number, number, number], attrs: { class: "flex gap-2" },
      kids: [{ tag: "div", rect: [0, 0, 100, 20] as [number, number, number, number], attrs: { "data-slot": "card", class: "bg-card" } }] }],
  };
  const content = (root: Element) => root.children[0].children[0];
  const read = inFakePage(page, (el) => captureTreeInPage(el, TREE_ARGS), [], content);
  assert.deepEqual(read.outer, [[], ["text-muted-foreground", "hover:text-primary"]]);
  // None around it has any: none.
  assert.equal(readTree({ tag: "div", rect: [0, 0, 10, 10], attrs: { class: "bg-card" } }).outer, undefined);
});

test("captureTreeInPage: leaves out an unprefixed text-* class the page found sets no color, a project's font size", () => {
  // A v4 theme's --text-body: a size, which a text inherits its color past.
  const page = {
    tag: "div", rect: [0, 0, 400, 100] as [number, number, number, number], attrs: { class: "text-card-foreground text-body" },
    kids: [{ tag: "p", rect: [0, 0, 400, 20] as [number, number, number, number], attrs: { class: "text-body md:text-body hover:text-primary text-[14px] text-[#0a0a0a] bg-card" } }],
  };
  const colors = { "text-card-foreground": "rgb(10, 10, 10)", "text-primary": "rgb(23, 23, 23)", "text-[#0a0a0a]": "rgb(10, 10, 10)" };
  const content = (root: Element) => root.children[0];
  const read = inFakePage(page, (el) => captureTreeInPage(el, TREE_ARGS), [], content, colors);
  assert.deepEqual(read.root.cls, ["md:text-body", "hover:text-primary", "text-[#0a0a0a]", "bg-card"]);
  assert.deepEqual(read.outer, [["text-card-foreground"]]);
  // Where the page can't tell, every one stays, as before.
  const unprobed = inFakePage(page, (el) => captureTreeInPage(el, TREE_ARGS), [], content);
  assert.deepEqual(unprobed.root.cls, ["text-body", "md:text-body", "hover:text-primary", "text-[14px]", "text-[#0a0a0a]", "bg-card"]);
});

test("captureTreeInPage: keeps a pseudo-element's blend classes, so a blend that changes in Dark can be named", () => {
  // Avatar's ring: after:mix-blend-darken, dark:after:mix-blend-lighten.
  const page = {
    tag: "span", rect: [0, 0, 32, 32] as [number, number, number, number],
    attrs: { class: "relative flex after:absolute after:rounded-full after:border after:border-border after:mix-blend-darken dark:after:mix-blend-lighten" },
  };
  const read = inFakePage(page, (el) => captureTreeInPage(el, TREE_ARGS), [], (root: Element) => root);
  assert.deepEqual(read.root.cls, ["after:rounded-full", "after:border-border", "after:mix-blend-darken", "dark:after:mix-blend-lighten"]);
});

test("captureTreeInPage: an element a rotate or scale of its own turns gives its own size, an svg its CSS size", () => {
  const read = readTree({
    tag: "span", rect: [0, 0, 10, 10], style: { "box-sizing": "border-box" },
    kids: [
      { tag: "svg", rect: [-2.07, -9.07, 14.14, 14.14], style: { rotate: "45deg", width: "10px", height: "10px", "box-sizing": "border-box" } },
      { tag: "div", rect: [0, 0, 15, 15], offset: [10, 10], style: { scale: "1.5", "box-sizing": "border-box" } },
      { tag: "div", rect: [0, 0, 10, 10], style: { rotate: "0deg", "box-sizing": "border-box" } },
    ],
  });
  assert.deepEqual(read.root.kids.map((k) => (k as RawTreeElement).size), [[10, 10], [10, 10], undefined]);
});

test("captureTreeInPage: a pseudo-element that draws, though its color's last channel is 0, and none that is transparent", () => {
  // rgb(255, 165, 0) is orange: read as transparent, its ::after went missing.
  const raw = readTree({
    tag: "div", rect: [0, 0, 100, 40], style: { position: "relative", "border-left-width": "2px" },
    before: { content: '""', position: "absolute", "background-color": "rgba(0, 0, 0, 0)" },
    after: { content: '""', position: "absolute", "background-color": "rgb(255, 165, 0)", left: "4px", top: "6px", width: "10px", height: "12px", "box-sizing": "border-box" },
  });
  assert.deepEqual(raw.root.kids.map((k) => (k as RawTreePseudo).which), ["after"]);
  const after = raw.root.kids[0] as RawTreePseudo;
  // In its parent's padding box: inside the 2px border.
  assert.deepEqual([after.how, after.box, after.unanchored], ["abs", [6, 6, 10, 12], undefined]);
  const loose = readTree({ tag: "div", rect: [0, 0, 100, 40], after: { content: '""', position: "absolute", "background-color": "oklch(0.5 0.1 30 / 0.5)" } });
  assert.equal((loose.root.kids[0] as RawTreePseudo).unanchored, true);
  assert.equal(readTree({ tag: "div", rect: [0, 0, 1, 1], after: { content: '""', "background-color": "oklab(0 0 0 / 0)" } }).root.kids.length, 0);
});

test("captureTreeInPage: an absolute pseudo-element is where its transform moves it", () => {
  // after:left-1/2 after:w-2.5 after:-translate-x-1/2 in a 40px box draws at 15, not 20.
  const at = (transform: string) => {
    const raw = readTree({
      tag: "div", rect: [0, 0, 40, 10], style: { position: "relative" },
      after: { content: '""', position: "absolute", "background-color": "rgb(255, 0, 0)", left: "20px", top: "0px", width: "10px", height: "10px", "box-sizing": "border-box", transform },
    });
    const after = raw.root.kids[0] as RawTreePseudo;
    return [after.box, after.cs.transform];
  };
  assert.deepEqual(at("matrix(1, 0, 0, 1, -5, 0)"), [[15, 0, 10, 10], "matrix(1, 0, 0, 1, -5, 0)"]);
  assert.deepEqual(at("matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -5, 2, 0, 1)"), [[15, 2, 10, 10], "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -5, 2, 0, 1)"]);
  // Turned about its middle: where its insets put it, its transform kept for snap-tree.ts.
  assert.deepEqual(at("matrix(0, 1, -1, 0, 0, 0)"), [[20, 0, 10, 10], "matrix(0, 1, -1, 0, 0, 0)"]);
});

test("captureTreeInPage: a pseudo-element in the flow is measured on a stand-in, which is gone after, and says when it moved a sibling", () => {
  const sibling: FakeElementSpec = { tag: "b", rect: [10, 0, 20, 20] };
  const root: FakeElementSpec = {
    tag: "p", rect: [0, 0, 100, 20], kids: [sibling],
    before: { content: '"→"', display: "inline-block", "background-color": "rgb(255, 0, 0)", standIn: "[0,2,10,16]" },
  };
  const raw = readTree(root, {}, [[sibling, [12, 0, 20, 20]]]);
  const before = raw.root.kids[0] as RawTreePseudo;
  assert.deepEqual([before.how, before.box, before.content, before.moved], ["flow", [0, 2, 10, 16], "→", true]);
  assert.equal(before.text?.["font-family"], "Times");
  assert.equal(inFakePage(root, (el) => { captureTreeInPage(el, TREE_ARGS); return (el as unknown as { outerHTML: string }).outerHTML; }), "<p><b></b></p>");
});

test("captureTreeInPage: display: contents gives its children to its parent; what isn't drawn isn't read", () => {
  const raw = readTree({
    tag: "div", rect: [0, 0, 100, 40],
    kids: [
      { tag: "span", rect: [0, 0, 0, 0], style: { display: "contents", color: "rgb(255, 0, 0)" }, kids: [{ text: "red", rects: [[0, 0, 20, 20]] }, { tag: "i", rect: [20, 0, 10, 20] }] },
      { tag: "div", rect: [0, 0, 10, 10], style: { display: "none" } },
      { tag: "div", rect: [0, 0, 10, 10], style: { opacity: "0" } },
      { tag: "style", rect: [0, 0, 0, 0] },
      { text: "  ", rects: [] },
    ],
  });
  assert.deepEqual(raw.root.kids.map((k) => (k.k === "e" ? k.tag : k.k === "t" ? k.text : k.k)), ["red", "i"]);
  // The run is drawn in the contents element's style; the element's path,
  // by element children, goes through it.
  assert.equal((raw.root.kids[0] as RawTreeText).style?.color, "rgb(255, 0, 0)");
  assert.deepEqual((raw.root.kids[1] as RawTreeElement).path, [0, 0]);
});

test("captureTreeInPage: stops reading at its limits, saying where", () => {
  const kids = Array.from({ length: 5 }, (_, i): FakeElementSpec => ({ tag: "div", rect: [0, i, 1, 1] }));
  const raw = readTree({ tag: "div", rect: [0, 0, 1, 5], kids }, { maxElements: 3 });
  assert.deepEqual(raw.root.kids.map((k) => k.k), ["e", "e", "cut"]);
  const deep = readTree({ tag: "div", rect: [0, 0, 1, 1], kids: [{ tag: "div", rect: [0, 0, 1, 1], kids: [{ tag: "div", rect: [0, 0, 1, 1] }] }] }, { maxDepth: 1 });
  assert.deepEqual((deep.root.kids[0] as RawTreeElement).kids, [{ k: "cut" }]);
});

test("captureTreeInPage: an SVG as structure and computed paint, its painted shapes' boxes, or its size when too big", () => {
  const path: FakeElementSpec = { tag: "path", svg: true, attrs: { d: "M0 0h4", class: "x" }, rect: [12, 12, 8, 0], style: { stroke: "currentcolor", color: "rgb(10, 10, 10)", fill: "none" } };
  const hidden: FakeElementSpec = { tag: "path", svg: true, attrs: { d: "M1 1" }, rect: [10, 10, 1, 1], style: { fill: "none" } };
  const group: FakeElementSpec = { tag: "g", svg: true, attrs: { transform: "translate(1 1)" }, rect: [0, 0, 0, 0], style: { opacity: "0.3" } };
  const svg: FakeElementSpec = {
    tag: "svg", svg: true, attrs: { viewBox: "0 0 24 24", class: "lucide lucide-x size-4", width: "24" }, rect: [10, 10, 16, 16],
    kids: [{ tag: "title", svg: true, rect: [0, 0, 0, 0] }, path, hidden, { tag: "defs", svg: true, rect: [0, 0, 0, 0] }, group],
  };
  const raw = readTree({ tag: "button", rect: [0, 0, 36, 36], kids: [svg] });
  const icon = raw.root.kids[0] as RawTreeElement;
  assert.equal(icon.lucide, "lucide-x");
  assert.deepEqual(icon.svg!.attrs, { viewBox: "0 0 24 24" });
  assert.deepEqual(icon.svg!.kids!.map((k) => [k.tag, k.raw === undefined]), [["path", true], ["path", true], ["defs", false], ["g", true]]);
  // A group's own opacity and effects, which its shapes' computed style can't show.
  assert.deepEqual(icon.svg!.kids![3], { tag: "g", attrs: { transform: "translate(1 1)" }, paint: { opacity: "0.3", "clip-path": "none", mask: "none", filter: "none" }, kids: [] });
  assert.equal(icon.svg!.kids![0].paint!.stroke, "rgb(10, 10, 10)");
  // Only what paints, relative to the svg's box.
  assert.deepEqual(icon.shapes, [[2, 2, 8, 0]]);
  const big = readTree({ tag: "div", rect: [0, 0, 36, 36], kids: [svg] }, { maxSvgElements: 2 });
  assert.equal((big.root.kids[0] as RawTreeElement).svgElements, 5);
});

test("captureTreeInPage: an SVG's hidden groups and shapes are left out, but not what a hidden group defines", () => {
  const path = (d: string, style: Record<string, string> = {}, attrs: Record<string, string> = {}): FakeElementSpec => ({ tag: "path", svg: true, attrs: { d, ...attrs }, rect: [0, 0, 4, 4], style });
  const group = (style: Record<string, string>, kids: FakeElementSpec[], attrs: Record<string, string> = {}): FakeElementSpec => ({ tag: "g", svg: true, attrs, rect: [0, 0, 0, 0], style, kids });
  const text: FakeElementSpec = { tag: "text", svg: true, rect: [0, 0, 4, 4], kids: [{ text: "x", rects: [] }] };
  const gradient: FakeElementSpec = { tag: "linearGradient", svg: true, attrs: { id: "b" }, rect: [0, 0, 0, 0] };
  const read = (kids: FakeElementSpec[], style: Record<string, string> = {}) =>
    readTree({ tag: "div", rect: [0, 0, 24, 24], kids: [{ tag: "svg", svg: true, attrs: { viewBox: "0 0 24 24" }, rect: [0, 0, 24, 24], style, kids }] }).root.kids[0] as RawTreeElement;
  const icon = read([
    group({ display: "none" }, [path("M0 0"), text, group({}, [path("M1 1")]), gradient]),
    path("M2 2", { visibility: "hidden" }),
    { ...text, style: { visibility: "hidden" } },
    { tag: "use", svg: true, attrs: { href: "#z" }, rect: [0, 0, 0, 0], style: { display: "none" } },
    // Hidden itself, with a shape in it that shows; and one with none, which leaves no empty group.
    group({ visibility: "hidden" }, [path("M3 3"), path("M4 4", { visibility: "hidden" })]),
    group({ visibility: "hidden", opacity: "0.5" }, [path("M5 5", { visibility: "hidden" })]),
  ]);
  assert.equal(serializeSvg(icon.svg!, [0, 0, 24, 24]).markup,
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><lineargradient id="b"></lineargradient><path d="M3 3"/></svg>');
  assert.equal(icon.shapes!.length, 1);
  // An icon hidden whole is `vis: 0` on its node, and keeps its shapes.
  assert.equal(read([path("M0 0", { visibility: "hidden" })], { visibility: "hidden" }).svg!.kids!.length, 1);
});

/** An SVG element that sets `own` itself, and in the page computes to that and to `style`. */
const svgEl = (tag: string, attrs: Record<string, string> = {}, own: Record<string, string> = {}, kids: FakeElementSpec[] = [], style: Record<string, string> = {}): FakeElementSpec =>
  ({ tag, svg: true, attrs, rect: [0, 0, 4, 4], own, style: { ...style, ...own }, kids });
/** A 24px icon holding `kids`, as snap stores it, once the page is seen to be as it was. */
const readIcon = (kids: FakeElementSpec[], args: Partial<typeof TREE_ARGS> = {}) =>
  inFakePage({ tag: "div", rect: [0, 0, 24, 24], kids: [svgEl("svg", {}, {}, kids)] }, (div) => {
    const page = div.outerHTML;
    const icon = captureTreeInPage(div, { ...TREE_ARGS, ...args }).root.kids[0] as RawTreeElement;
    assert.equal(div.outerHTML, page);
    const { markup, flags } = icon.svg ? serializeSvg(icon.svg, [0, 0, 24, 24]) : { markup: "", flags: [] };
    return { drawn: markup.replace(/^<svg xmlns="[^"]*" width="24" height="24"|<\/svg>$/g, ""), flags, shapes: icon.shapes, svgElements: icon.svgElements };
  });

test("captureTreeInPage: a <use> of a hidden shape is kept as the shape it draws, in the shape's own paint and else the <use>'s", () => {
  const [red, blue] = ["rgb(255, 0, 0)", "rgb(0, 0, 255)"];
  for (const hides of [{ display: "none" }, { visibility: "hidden" }] as Record<string, string>[]) {
    // What of the group's style each shape in it computes to.
    const from = "visibility" in hides ? hides : {};
    const read = (shape: FakeElementSpec, use: Record<string, string> = {}, attrs: Record<string, string> = {}) =>
      readIcon([svgEl("g", {}, hides, [shape, svgEl("path", { d: "M1 1" }, {}, [], from)]), svgEl("use", { href: "#a", ...attrs }, use)]);
    const path = (own: Record<string, string>, attrs = {}, around = {}) => svgEl("path", { id: "a", d: "M0 0", ...attrs }, own, [], { ...from, ...around });
    // Paint by a class, which the file doesn't have, or by currentColor.
    assert.deepEqual(read(path({ fill: red }, { class: "red" })), { drawn: ' fill="#ff0000"><path d="M0 0"/>', flags: [], shapes: [[0, 0, 4, 4]], svgElements: undefined });
    assert.equal(read(path({ fill: "currentcolor" }, {}, { color: red }), { color: blue }).drawn, ' fill="#0000ff"><path d="M0 0"/>');
    // The group's paint isn't the copy's: it has the <use>'s, a stroke's width and caps too.
    assert.equal(read(path({}, {}, { fill: red, "stroke-width": "9px" }), { fill: "none", stroke: blue, "stroke-width": "2px", "stroke-linecap": "round" }).drawn,
      ' fill="none" stroke="#0000ff" stroke-width="2" stroke-linecap="round"><path d="M0 0"/>');
    // Where the <use> puts it, faded as it is.
    assert.equal(read(path({ fill: red }), { transform: "matrix(2, 0, 0, 2, 0, 0)", opacity: "0.5" }, { x: "3", y: "6" }).drawn,
      ' fill="#ff0000"><g transform="matrix(2 0 0 2 6 12)" opacity="0.5"><path d="M0 0"/></g>');
    // Hidden itself, or by the <use>: nothing.
    assert.equal(read(path({ visibility: "hidden" })).drawn, ">");
    assert.equal(read(path({ fill: red }), { visibility: "hidden" }).drawn, ">");
    // A clip path's <use> stays one, so what it names is there for it as written, and is not drawn.
    const clip = [svgEl("clipPath", { id: "c" }, {}, [svgEl("use", { href: "#a" })])];
    assert.deepEqual(readIcon([svgEl("g", {}, hides, [path({}), svgEl("path", { d: "M1 1" }, {}, [], from)]), ...clip]),
      { drawn: '><defs><path id="a" d="M0 0"></path></defs><clippath id="c"><use href="#a"></use></clippath>', flags: ["defs", "clipPath"], shapes: [], svgElements: undefined });
  }
});

test("captureTreeInPage: a <use> of a shape that shows, of a group or of another <use> is kept as what it draws too, and one of a definition as written", () => {
  const [red, blue] = ["rgb(255, 0, 0)", "rgb(0, 0, 255)"];
  const use = (id: string, attrs: Record<string, string> = {}, own: Record<string, string> = {}) => svgEl("use", { href: `#${id}`, ...attrs }, own);
  // Its id isn't kept either, so three dots were one.
  const dots = readIcon([svgEl("circle", { id: "a", r: "2" }, { fill: red }), use("a", { x: "8" }), use("a", { x: "16" })]);
  assert.equal(dots.drawn, ' fill="#ff0000"><circle r="2"/><g transform="matrix(1 0 0 1 8 0)"><circle r="2"/></g><g transform="matrix(1 0 0 1 16 0)"><circle r="2"/></g>');
  assert.equal(dots.shapes!.length, 3);
  // A group's shapes, but for one it hides; and a <use> in it, whose shape has the first <use>'s paint through it.
  const group = svgEl("g", { id: "b" }, {}, [svgEl("path", { d: "M1 1" }, { fill: red }), svgEl("path", { d: "M2 2" }, { display: "none" }), use("a", { y: "5" })]);
  assert.equal(readIcon([svgEl("g", {}, { display: "none" }, [svgEl("path", { id: "a", d: "M0 0" }), group]), use("b", {}, { fill: blue })]).drawn,
    '><path d="M1 1" fill="#ff0000"/><g transform="matrix(1 0 0 1 0 5)"><path d="M0 0" fill="#0000ff"/></g>');
  // One that holds the <use>, or is that <use>'s by way of another, which the browser doesn't draw.
  assert.equal(readIcon([svgEl("g", { id: "a" }, {}, [svgEl("path", { d: "M0 0" }), use("a", { x: "5" })])]).drawn, '><path d="M0 0"/>');
  assert.equal(readIcon([svgEl("g", {}, { display: "none" }, [svgEl("g", { id: "a" }, {}, [use("b")]), svgEl("g", { id: "b" }, {}, [use("a")])]), use("a")]).drawn, ">");
  // Ten of ten of ten: a picture instead, as an icon too big for its markup is.
  const tens = ["a", "b", "c"].map((id, i, ids) => svgEl("g", { id }, {}, i ? Array.from({ length: 10 }, () => use(ids[i - 1])) : [svgEl("path", { d: "M0 0" })]));
  assert.ok(readIcon([svgEl("g", {}, { display: "none" }, tens), use("c")], { maxSvgElements: 100 }).svgElements! > 100);
  // A symbol, a definition and a sprite elsewhere on the page: as they were.
  const kept = [svgEl("symbol", { id: "a" }, {}, [svgEl("path", { d: "M0 0" })]), svgEl("defs", {}, {}, [svgEl("path", { id: "b", d: "M1 1" })])];
  assert.equal(readIcon([...kept, use("a"), use("b"), use("z")]).drawn,
    '><symbol id="a"><path d="M0 0"></path></symbol><defs><path id="b" d="M1 1"></path></defs>' + ["a", "b", "z"].map((id) => `<use href="#${id}" fill="#000000" stroke="none"></use>`).join(""));
});

test("captureTreeInPage: a text takes the underline or line-through of an element around it, as far as the browser draws it", () => {
  const span = (style: Record<string, string>, attrs = {}): FakeElementSpec => ({ tag: "span", attrs, rect: [0, 0, 20, 20], style, kids: [{ text: "x", rects: [[0, 0, 20, 20]] }] });
  const read = (outer: Record<string, string>, inner: Record<string, string>) =>
    ((readTree({ tag: "p", rect: [0, 0, 20, 20], style: outer, kids: [span(inner)] }).root.kids[0]) as RawTreeElement).text!["text-decoration-line"];
  const underline = { "text-decoration-line": "underline" };
  assert.equal(read(underline, {}), "underline");
  // The element's own box may be any: what matters is the text's way up to it.
  assert.equal(read({ ...underline, display: "inline-flex" }, {}), "underline");
  assert.equal(read({ "text-decoration-line": "line-through" }, { "text-decoration-line": "overline" }), "line-through");
  assert.equal(read(underline, { "text-decoration-line": "line-through" }), "line-through");
  for (const box of [{ display: "inline-block" }, { display: "inline-flex" }, { display: "-webkit-inline-box" }, { float: "left" }, { position: "absolute" }, { position: "fixed" }] as Record<string, string>[]) {
    assert.equal(read(underline, box), "none", JSON.stringify(box));
  }
  // An underline drawn in no color, until a hover say; and one on an element with no box.
  assert.equal(read({ ...underline, "text-decoration-color": "rgba(0, 0, 0, 0)" }, {}), "none");
  assert.equal(read({ ...underline, display: "contents" }, {}), "none");
  // From outside the root too, and to a pseudo-element's text from its host.
  const link: FakeElementSpec = { tag: "a", rect: [0, 0, 20, 20], style: underline, kids: [{ ...span({}), after: { content: '"→"', position: "relative", display: "inline" } }] };
  const raw = inFakePage(link, (el) => captureTreeInPage(el, TREE_ARGS), [], (el) => el.children[0]).root;
  assert.equal(raw.text!["text-decoration-line"], "underline");
  assert.equal((raw.kids[1] as RawTreePseudo).text!["text-decoration-line"], "underline");
});

test("captureTreeInPage: says which images a srcset or a <picture> picked", () => {
  const image = (attrs: Record<string, string> = {}): FakeElementSpec => ({ tag: "img", attrs: { src: "a.png", ...attrs }, rect: [0, 0, 40, 40], natural: [40, 40] });
  const raw = readTree({ tag: "div", rect: [0, 0, 120, 40], kids: [image(), image({ srcset: "b.png 2x" }), { tag: "picture", rect: [0, 0, 40, 40], kids: [image()] }] });
  const [plain, srcset, picture] = raw.root.kids as RawTreeElement[];
  assert.deepEqual([plain, srcset, picture.kids[0] as RawTreeElement].map((k) => k.img!.picked), [undefined, true, true]);
});

test("captureTreeInPage: says which inputs draw a text of the browser's own", () => {
  const input = (attrs: Record<string, string>): FakeElementSpec => ({ tag: "input", attrs, rect: [0, 0, 100, 20] });
  const raw = readTree({ tag: "div", rect: [0, 0, 300, 40], kids: [input({ type: "date" }), input({ type: "submit" }), input({ type: "submit", value: "" }), input({ type: "text" })] });
  assert.deepEqual((raw.root.kids as RawTreeElement[]).map((k) => k.input!.drawn), [true, true, undefined, undefined]);
});

test("captureTreeInPage: says what a script still animates, as it may only be on its way in, and not what is held as its animation leaves it", () => {
  const dot = (animated: FakeElementSpec["animated"], more: Partial<FakeElementSpec> = {}): FakeElementSpec => ({ tag: "i", rect: [5, 5, 0, 0], offset: [10, 10], style: { transform: "matrix(0, 0, 0, 0, 0, 0)" }, animated, ...more });
  const icon = { tag: "svg", svg: true, style: { transform: "matrix(0, 0, 0, 0, 0, 0)", width: "10px", height: "10px" } };
  const read = readTree({ tag: "div", rect: [0, 0, 20, 20], kids: [dot(true), dot(false), dot(true, icon), dot(false, icon)] })!.root.kids as RawTreeElement[];
  assert.deepEqual(read.map((el) => el.cs["animation-fill-mode"]), ["both", undefined, "both", undefined]);

  // Its own `forwards` says the same of one that never ends, but one that ended at no size stays there.
  const style = { transform: "matrix(0, 0, 0, 0, 0, 0)", "animation-fill-mode": "forwards" };
  const after = (held?: string) => ({ content: '""', position: "absolute", left: "0px", top: "0px", width: "8px", height: "8px", "background-color": "rgb(0, 0, 0)", ...style, ...(held && { held }) });
  const host = (held?: string): FakeElementSpec => ({ tag: "b", rect: [0, 0, 20, 20], after: after(held) });
  // Nor does one that another animation brings in for good, as a dot that fades in and then bounces.
  const bounces = { ...style, "animation-iteration-count": "1, infinite" };
  const ended = readTree({ tag: "div", rect: [0, 0, 20, 20], kids: [dot("held", { style }), dot(false, { style }), dot("held", { style: bounces }), host("yes"), { ...host(), kids: [host("yes")] }] })!.root.kids as RawTreeElement[];
  const fills = ended.map((el) => (el.tag === "b" ? el.kids.at(-1) as RawTreePseudo : el).cs["animation-fill-mode"]);
  assert.deepEqual(fills, ["none", "forwards", "both", undefined, "forwards"]);
});

test("captureTreeInPage: says which controls may draw something in them a page can't read: a restyled one's parts, its mark, and a progress bar", () => {
  const input = (type: string, more: Partial<FakeElementSpec> = {}): FakeElementSpec => ({ tag: "input", attrs: { type }, rect: [0, 0, 100, 20], style: { appearance: "none" }, ...more });
  const bar = (tag: string, position?: number, appearance = "auto"): FakeElementSpec => ({ tag, rect: [0, 0, 100, 8], position, style: { appearance } });
  const read = (kids: FakeElementSpec[]) => (readTree({ tag: "div", rect: [0, 0, 300, 40], kids }).root.kids as RawTreeElement[]).map((k) => k.parts ?? false);
  const mark = { content: '""' };
  assert.deepEqual(read([input("file"), input("range"), input("color"), input("checkbox", { before: mark }), input("radio", { after: mark })]), [true, true, true, true, true]);
  // As the browser draws it, it is a picture of all of it; with no mark, or as a text field, all of it is read.
  assert.deepEqual(read([input("range", { style: {} }), input("checkbox", { before: mark, style: {} }), input("checkbox"), input("text", { before: mark })]), [false, false, false, false]);
  // The browser's own bar for one that doesn't say how far it is moves.
  assert.deepEqual(read([bar("progress", 0.5), bar("progress", -1), bar("progress", -1, "none"), bar("meter")]), [true, false, true, true]);
  // Behind what holds it, as a label's background is over the input it opens.
  assert.deepEqual(read(["-1", "1"].map((z) => input("file", { style: { appearance: "none", "z-index": z } }))), [false, true]);
});

test("captureTreeInPage: an input in an inert form, or behind an open modal dialog, is no picture of the browser's own text, as what lies over it couldn't be left out of one: a date input keeps its value", () => {
  const kids = ["date", "submit"].map((type): FakeElementSpec => ({ tag: "input", attrs: { type }, value: type === "date" ? "2026-01-15" : "", rect: [0, 0, 100, 20] }));
  const read = (...parts: FakeElementSpec[]) => readTree({ tag: "div", rect: [0, 0, 300, 40], kids: parts }).root.kids
    .map((part) => ((part as RawTreeElement).kids as RawTreeElement[]).map((k) => [k.input!.drawn, k.input!.value]));
  const part = (tag: string, more: Partial<FakeElementSpec> = {}): FakeElementSpec => ({ tag, rect: [0, 0, 300, 40], kids, ...more });
  const [asText, asPicture] = [[[undefined, "2026-01-15"], [undefined, ""]], [[true, "2026-01-15"], [true, ""]]];
  assert.deepEqual(read(part("form", { attrs: { inert: "" } })), [asText]);
  assert.deepEqual(read(part("form"), part("dialog", { modal: true })), [asText, asPicture]);
  assert.deepEqual(read(part("form"), part("dialog")), [asPicture, asPicture]);
});

test("captureTreeInPage: an input with a text of the browser's own says the scale it is drawn at, and one that is turned keeps its value instead", () => {
  const read = (rect: [number, number], offset: [number, number] = [200, 36]) => {
    const raw = readTree({ tag: "div", rect: [0, 0, 300, 300], kids: [{ tag: "input", attrs: { type: "date" }, value: "2026-01-15", rect: [0, 0, ...rect], offset }] });
    const { drawn, scale, value } = (raw.root.kids[0] as RawTreeElement).input!;
    return [drawn, scale, value];
  };
  // At its own size, which offsetWidth and offsetHeight give in whole pixels, up or down.
  assert.deepEqual(read([200.9, 35.1]), [true, undefined, "2026-01-15"]);
  assert.deepEqual(read([160, 28.8]), [true, 0.8, "2026-01-15"]);
  // Turned 5 degrees or a quarter, or scaled one way only: a slice of it would be no upright text.
  for (const rect of [[202.38, 53.29], [36, 200], [200, 25.2]] as [number, number][]) assert.deepEqual(read(rect), [undefined, undefined, "2026-01-15"], String(rect));
});

test("drawingElementInPage: an input whose text is the browser's own draws, though it has no value or placeholder", () => {
  const story = (attrs: Record<string, string>): FakeElementSpec => ({ tag: "div", rect: [0, 0, 100, 20], attrs: { id: "storybook-root" }, kids: [{ tag: "div", rect: [0, 0, 100, 20], style: { "background-color": "rgb(255, 0, 0)" }, kids: [{ tag: "input", attrs, rect: [0, 0, 100, 20] }] }] });
  const found = (attrs: Record<string, string>) => inFakePage(story(attrs), (root) => drawingElementInPage(root.children[0].children[0], ["#storybook-root"]).tagName);
  assert.deepEqual([{ type: "date" }, { type: "reset" }, { type: "reset", value: "" }, { type: "text" }].map((a) => found(a as Record<string, string>)), ["INPUT", "INPUT", "DIV", "DIV"]);
});

test("drawingElementInPage: a progress bar and a meter draw, and a file input that isn't kept out of sight for its label to open", () => {
  const drawn = (part: Partial<FakeElementSpec>) => {
    const story: FakeElementSpec = { tag: "div", rect: [0, 0, 100, 20], attrs: { id: "storybook-root" }, kids: [{ tag: "div", rect: [0, 0, 100, 20], style: { "background-color": "rgb(255, 0, 0)" }, kids: [{ tag: "input", rect: [0, 0, 100, 20], ...part }] }] };
    return inFakePage(story, (root) => drawingElementInPage(root.children[0].children[0], ["#storybook-root"]) === root.children[0].children[0]);
  };
  const file = { attrs: { type: "file" } };
  assert.deepEqual([{ tag: "progress" }, { tag: "meter" }, file].map(drawn), [true, true, true]);
  const unseen: Partial<FakeElementSpec>[] = [{ rect: [0, 0, 1, 1] }, { rect: [-9999, 0, 250, 20] }, { style: { visibility: "hidden" } }, { style: { "z-index": "-1" } }, { style: { opacity: "0" } }];
  for (const how of unseen) assert.equal(drawn({ ...file, ...how }), false, JSON.stringify(how));
});

test("captureTreeInPage: an SVG shape's CSS transform about its origin, which its attributes don't say, as a matrix", () => {
  // A spinner: eight bars at one place, each turned by a style's rotate about the icon's center.
  const bar = (deg: number): FakeElementSpec => {
    const r = (deg * Math.PI) / 180;
    const [c, s] = [Math.cos(r), Math.sin(r)];
    return { tag: "rect", svg: true, attrs: { x: "10.9", y: "2", width: "2", height: "5.5", rx: "1" }, rect: [10, 10, 2, 6], style: { transform: `matrix(${c}, ${s}, ${-s}, ${c}, 0, 0)`, "transform-origin": "12px 12px" } };
  };
  const svg: FakeElementSpec = { tag: "svg", svg: true, attrs: { viewBox: "0 0 24 24" }, rect: [0, 0, 24, 24], kids: [bar(0), bar(90), bar(45)] };
  const icon = readTree({ tag: "div", rect: [0, 0, 24, 24], kids: [svg] }).root.kids[0] as RawTreeElement;
  const transforms = icon.svg!.kids!.map((k) => k.attrs.transform);
  // None where it draws as its attributes say; else turned about (12, 12).
  assert.deepEqual(transforms, [undefined, "matrix(0 1 -1 0 24 0)", "matrix(0.7071 0.7071 -0.7071 0.7071 12 -4.9706)"]);
  const { markup } = serializeSvg(icon.svg!, [0, 0, 24, 24]);
  assert.match(markup, /<rect x="10\.9" y="2" width="2" height="5\.5" rx="1" transform="matrix\(0 1 -1 0 24 0\)"\/>/);
});

test("captureTreeInPage: a percentage in an SVG shape's CSS translate is of its viewport's viewBox, not pixels", () => {
  const shape = (translate: string): FakeElementSpec => ({ tag: "rect", svg: true, attrs: { width: "2", height: "2" }, rect: [0, 0, 2, 2], style: { translate } });
  const svg: FakeElementSpec = { tag: "svg", svg: true, attrs: { viewBox: "0 0 24 12" }, rect: [0, 0, 48, 24], kids: [shape("50% 0px"), shape("1px 25%")] };
  const icon = readTree({ tag: "div", rect: [0, 0, 48, 24], kids: [svg] }).root.kids[0] as RawTreeElement;
  assert.deepEqual(icon.svg!.kids!.map((k) => k.attrs.transform), ["matrix(1 0 0 1 12 0)", "matrix(1 0 0 1 1 3)"]);
});

test("captureTreeInPage: a <text> kept as written draws in its CSS paint, which serializeSvg writes as hex", () => {
  // A chart tick: fill="#666" as written, drawn in a fill-muted-foreground rule that applies.
  const tick: FakeElementSpec = {
    tag: "text", svg: true, attrs: { x: "4", y: "10", fill: "#666", class: "fill-muted-foreground" }, rect: [0, 0, 20, 10],
    style: { fill: "oklch(0.556 0 0)", stroke: "none" },
    kids: [{ tag: "tspan", svg: true, attrs: { x: "4" }, rect: [0, 0, 20, 10], style: { fill: "oklch(0.556 0 0)", stroke: "none" }, kids: [{ text: "Jan", rects: [[0, 0, 20, 10]] }] }],
  };
  const svg: FakeElementSpec = { tag: "svg", svg: true, attrs: { viewBox: "0 0 40 20" }, rect: [0, 0, 40, 20], kids: [tick] };
  const chart = readTree({ tag: "div", rect: [0, 0, 40, 20], kids: [svg] }).root.kids[0] as RawTreeElement;
  const raw = chart.svg!.kids![0].raw!;
  assert.equal(raw, '<text x="4" y="10" fill="oklch(0.556 0 0)" class="fill-muted-foreground" stroke="none"><tspan x="4">Jan</tspan></text>');
  const { markup } = serializeSvg(chart.svg!, [0, 0, 40, 20]);
  assert.match(markup, /<text x="4" y="10" fill="#737373" class="fill-muted-foreground" stroke="none">/);
  assert.equal(rawPaint('<text fill="rgba(255, 0, 0, 0.5)"/>'), '<text fill="#ff0000" fill-opacity="0.5"/>');
});

test("captureTreeInPage: an input's value or placeholder, with how wide it draws; an image's source", () => {
  const raw = readTree({
    tag: "div", rect: [0, 0, 300, 40],
    kids: [
      { tag: "input", attrs: { placeholder: "Email" }, rect: [0, 0, 200, 36], placeholderColor: "rgb(115, 115, 115)" },
      { tag: "img", attrs: { src: "https://example.test/a.png" }, rect: [200, 0, 40, 40], natural: [80, 80], style: { "object-fit": "cover" } },
    ],
  });
  const [input, img] = raw.root.kids as RawTreeElement[];
  assert.deepEqual(input.input, { type: "text", value: "", placeholder: "Email", advance: 35, placeholderColor: "rgb(115, 115, 115)" });
  // A select: its chosen option's label, its options not walked, its appearance read.
  const chosen = readTree({
    tag: "div", rect: [0, 0, 300, 40],
    kids: [{ tag: "select", rect: [0, 0, 120, 36], kids: [{ tag: "option", rect: [0, 0, 0, 0], kids: [{ text: "Apple", rects: [] }] }, { tag: "option", attrs: { selected: "" }, rect: [0, 0, 0, 0], kids: [{ text: "Banana", rects: [] }] }] }],
  });
  const select = chosen.root.kids[0] as RawTreeElement;
  assert.deepEqual([select.input, select.kids, select.cs.appearance], [{ type: "select", value: "Banana", placeholder: "", advance: 42 }, [], "auto"]);
  assert.equal(input.text?.color, "rgb(0, 0, 0)");
  assert.deepEqual(img.img, { src: "https://example.test/a.png", natural: [80, 80] });
  assert.deepEqual(img.cs, { "box-sizing": "content-box", "object-fit": "cover" });
});

/**
 * thumbnailInPage run against a stand-in canvas whose pixels are `pixels`
 * (RGBA, row by row), recording what it drew and how it encoded it.
 */
async function drawThumbnail(pixels: number[], args: Omit<Parameters<typeof thumbnailInPage>[0], "encoding">) {
  const scope = globalThis as Record<string, unknown>;
  const saved = { Image: scope.Image, document: scope.document };
  const drawn: number[][] = [];
  const encoded: unknown[][] = [];
  scope.Image = class { src = ""; async decode() {} };
  scope.document = {
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({ drawImage: (...a: unknown[]) => drawn.push(a.slice(1) as number[]), getImageData: () => ({ data: Uint8ClampedArray.from(pixels) }) }),
      toDataURL: (mime: string, quality: number) => { encoded.push([mime, quality]); return `data:${mime};base64,AAAA`; },
    }),
  };
  try {
    return { result: await thumbnailInPage({ ...args, encoding: THUMBNAIL_ENCODING }), drawn, encoded };
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete scope[k];
      else scope[k] = v;
    }
  }
}

test("thumbnailInPage: what the box shows, drawn at the thumbnail's size, a JPEG where it is opaque and a PNG where it isn't", async () => {
  const args = { url: "data:image/png;base64,AAAA", src: [0, 0, 400, 200] as [number, number, number, number], dst: [0, 0.25, 1, 0.5] as [number, number, number, number], size: [64, 64] as [number, number] };
  const opaque = await drawThumbnail([10, 20, 30, 255, 40, 50, 60, 255], args);
  assert.deepEqual(opaque.drawn, [[0, 0, 400, 200, 0, 16, 64, 32]]);
  assert.deepEqual([opaque.result, opaque.encoded], [{ mime: "image/jpeg", base64: "AAAA" }, [["image/jpeg", 0.85]]]);
  // A letterboxed contain leaves pixels clear: a JPEG would turn them black.
  const clear = await drawThumbnail([10, 20, 30, 255, 0, 0, 0, 0], args);
  assert.deepEqual([clear.result.mime, clear.encoded[0][0]], ["image/png", "image/png"]);
});

test("drawingElementInPage: an element that draws nothing, holding nothing that does, gives way to the nearest one around it that draws", () => {
  const empty: FakeElementSpec = { tag: "section", rect: [0, 0, 0, 0] };
  const story: FakeElementSpec = {
    tag: "div", attrs: { id: "storybook-root" }, rect: [0, 0, 300, 100],
    kids: [{ tag: "div", rect: [0, 0, 300, 100], style: { "background-color": "rgb(250, 250, 250)" }, kids: [{ tag: "div", rect: [0, 0, 300, 100], kids: [empty] }] }],
  };
  const pick = (target: (root: Element) => Element) =>
    inFakePage(story, (el) => (drawingElementInPage(el, ["#storybook-root", "#root"]) as unknown as { tagName: string; spec: FakeElementSpec }).spec, [], target);
  const deepest = (root: Element) => (root as unknown as { children: Element[] }).children[0].children[0].children[0];
  // Past the wrapper that draws nothing too, to the one with a fill.
  assert.equal(pick(deepest), story.kids![0]);
  // One that draws stays.
  const drawing = (root: Element) => (root as unknown as { children: Element[] }).children[0];
  assert.equal(pick(drawing), story.kids![0]);
  // Nothing around it draws: it stays, never past the story's root.
  const bare: FakeElementSpec = { tag: "div", attrs: { id: "storybook-root" }, rect: [0, 0, 1, 1], kids: [{ tag: "span", rect: [0, 0, 0, 0] }] };
  const span = inFakePage(bare, (el) => (drawingElementInPage(el, ["#storybook-root"]) as unknown as { spec: FakeElementSpec }).spec, [], (root) => (root as unknown as { children: Element[] }).children[0]);
  assert.equal(span, bare.kids![0]);
});

// --- Stand-in fonts --------------------------------------------------------------

const SANS = 'ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji"';
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';
/** A story whose root inherits Tailwind's sans stack, a code sample its mono one, and a heading Geist. */
const STACKS: FakeElementSpec = {
  tag: "html", rect: [0, 0, 1280, 720], style: { "font-family": SANS }, kids: [
    { tag: "body", rect: [0, 0, 1280, 720], style: { "font-family": SANS }, kids: [
      { tag: "code", rect: [0, 0, 80, 20], style: { "font-family": MONO } },
      { tag: "h1", rect: [0, 20, 80, 20], style: { "font-family": "Geist, sans-serif" } },
    ] },
  ],
};

const SERIF = "ui-serif, Georgia, serif";
/**
 * A story's page: html and body in Chrome's default Times, holding no text
 * of their own; Storybook's error display, hidden while the story shows;
 * and the story, its button in Tailwind's sans stack, a code sample in its
 * mono one, a heading in Geist, a field in a serif and a bullet a ::before
 * draws in a rounded face.
 */
const TEXT_PAGE: FakeElementSpec = {
  tag: "html", rect: [0, 0, 1280, 720], kids: [
    { tag: "body", rect: [0, 0, 1280, 720], kids: [
      { tag: "div", attrs: { class: "sb-errordisplay sb-wrapper" }, rect: [0, 0, 0, 0], style: { "font-family": '"Nunito Sans", -apple-system, sans-serif' }, kids: [{ text: "No Preview", rects: [] }] },
      { tag: "div", attrs: { id: "storybook-root" }, rect: [0, 0, 1280, 140], style: { "font-family": SANS }, kids: [
        { tag: "button", rect: [0, 0, 80, 20], style: { "font-family": SANS }, kids: [{ text: "Save", rects: [[8, 2, 30, 16]] }] },
        { tag: "code", rect: [0, 20, 80, 20], style: { "font-family": MONO }, kids: [{ text: "pnpm i", rects: [[0, 22, 40, 16]] }] },
        { tag: "h1", rect: [0, 40, 80, 20], style: { "font-family": "Geist, sans-serif" }, kids: [{ text: "Title", rects: [[0, 42, 40, 16]] }] },
        // Whitespace between tags is no text.
        { tag: "div", rect: [0, 60, 80, 20], style: { "font-family": "Arial" }, kids: [{ text: "\n  ", rects: [[0, 60, 4, 16]] }] },
        { tag: "input", rect: [0, 80, 80, 20], style: { "font-family": SERIF }, value: "Ada" },
        { tag: "li", rect: [0, 100, 80, 20], style: { "font-family": SANS }, before: { content: '"•"', "font-family": "ui-rounded, sans-serif" } },
        // An empty ::before draws nothing.
        { tag: "i", rect: [0, 120, 80, 20], before: { content: '""', "font-family": "fantasy" } },
      ] },
    ] },
  ],
};

test("textFontStacksInPage: the stack of each text the page draws, once, in document order; none of a page's that draws no text", () => {
  assert.deepEqual(inFakePage(TEXT_PAGE, (el) => textFontStacksInPage(el)), [SANS, MONO, "Geist, sans-serif", SERIF, "ui-rounded, sans-serif"]);
});

test("standInsLoadedInPage: loads only the faces snap added, and waits for them no longer than it is given", { timeout: 10_000 }, async () => {
  const loads: string[] = [];
  const face = (family: string, settles: boolean) => ({
    family, load: () => { loads.push(family); return settles ? Promise.resolve() : new Promise(() => {}); },
  });
  const scope = globalThis as Record<string, unknown>;
  const saved = { document: scope.document, requestAnimationFrame: scope.requestAnimationFrame };
  scope.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  try {
    // A face the project declares and nothing draws in is not fetched.
    scope.document = { fonts: [face('"storysync Inter"', true), face("Geist", true), face("storysync Roboto Mono", true)] };
    await standInsLoadedInPage({ prefix: "storysync ", ms: 100 });
    assert.deepEqual(loads, ['"storysync Inter"', "storysync Roboto Mono"]);
    // One that never loads holds the capture only as long as it is given.
    scope.document = { fonts: [face("storysync Inter", false)] };
    const started = Date.now();
    await standInsLoadedInPage({ prefix: "storysync ", ms: 50 });
    assert.ok(Date.now() - started < 2000, `waited ${Date.now() - started}ms`);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete scope[k];
      else scope[k] = v;
    }
  }
});

test("captureStory: sends only the stand-ins the story's text needs, none for a story in the project's own font, and waits for them within the image wait", async () => {
  for (const [stacks, want] of [
    [["Geist, sans-serif"], []],
    [[SANS, "Geist, sans-serif"], ["Inter"]],
    [[MONO, SANS], ["Inter", "Roboto Mono"]],
  ] as const) {
    const { page } = measuredPage({ x: 0, y: 0, width: 10, height: 10 }, async () => Buffer.from(""));
    const stand = page as unknown as { evaluate: (fn: unknown, arg?: unknown) => Promise<unknown> };
    const evaluate = stand.evaluate;
    const sent: [unknown, unknown][] = [];
    stand.evaluate = async (fn, arg) => {
      if (fn === textFontStacksInPage) return stacks;
      if (fn === standInFontsInPage || fn === standInsLoadedInPage) {
        sent.push([fn, arg]);
        return 1;
      }
      return evaluate(fn, arg);
    };
    const result = await captureStory(page, "http://localhost:6006/iframe.html?id=x--default", { ...OPTS, timeoutMs: 60_000, selector: "#storybook-root > div" });
    assert.equal(result.status, "ok", result.error ?? "");
    if (!want.length) {
      assert.deepEqual(sent, [], stacks.join(" | "));
      continue;
    }
    const [[drawFn, drawArg], [waitFn, waitArg]] = sent;
    assert.equal(drawFn, standInFontsInPage);
    const { faces } = drawArg as { faces: { family: string }[] };
    // Inter's two families, its Latin faces and its other scripts (fonts.ts), and Roboto Mono's one.
    assert.deepEqual([...new Set(faces.map((f) => f.family))].sort(), want.flatMap((s) => standInFamilies(s)).sort());
    assert.equal(waitFn, standInsLoadedInPage);
    assert.deepEqual(waitArg, { prefix: "storysync ", ms: 5000 });
  }
});

test("standInFontsInPage: an element on a stack Figma sets in a stand-in gets the stand-in ahead of it, inline and important", () => {
  const stacks = { [SANS]: `"storysync Inter", ${SANS}`, [MONO]: `"storysync Roboto Mono", ${MONO}` };
  const set = inFakePage(STACKS, (el) => {
    const changed = standInFontsInPage({ stacks, faces: [] }, el);
    const all: { tagName: string; style: { values: Record<string, string> } }[] = [];
    const walk = (n: unknown) => {
      const e = n as { tagName: string; style: { values: Record<string, string> }; children: unknown[] };
      all.push(e);
      e.children.forEach(walk);
    };
    walk(el);
    return { changed, fonts: all.map((e) => [e.tagName, e.style.values["font-family"] ?? null]) };
  });
  // The page reads each element after those before it change: in a browser
  // body would inherit html's new stack and be left alone; here it declares its own.
  assert.equal(set.changed, 3);
  assert.deepEqual(set.fonts, [
    ["HTML", `"storysync Inter", ${SANS}`], ["BODY", `"storysync Inter", ${SANS}`],
    ["CODE", `"storysync Roboto Mono", ${MONO}`], ["H1", null],
  ]);
});

test("standInsMeasured: each family the capture drew in a stand-in, asked and drawn, from its fonts and its tree's texts", () => {
  const probe = { families: ["storysync Inter", "ui-sans-serif", "system-ui"], applied: [true, false, null] as (boolean | null)[] };
  const nodes = [
    { k: "", t: "F", el: "div", box: [0, 0, 1, 1] },
    { k: "a", t: "T", el: "#text", box: [0, 0, 1, 1], tx: { c: "x", f: "Roboto Mono", fs: "Menlo", sz: 12, wt: 400, col: null, lh: "normal", n: 1, ink: [0, 0, 1, 1] } },
    { k: "b", t: "T", el: "#text", box: [0, 0, 1, 1], tx: { c: "y", f: "Geist", sz: 12, wt: 400, col: null, lh: "normal", n: 1, ink: [0, 0, 1, 1] } },
  ] as never;
  assert.deepEqual(standInsMeasured({ root: probe, text: probe }, { nodes }), [["Menlo", "Roboto Mono"], ["system-ui", "Inter"]]);
  assert.deepEqual(standInsMeasured({ root: null, text: { families: ["Geist"], applied: [true] } }), []);
});

// --- Each story's own annotations (snap-stories.ts) -------------------------------

test("storiesOwnInPage: each story's own args, plain, and whether it has a render, decorators or a play function of its own", async () => {
  const fake = fakePreview({
    argTypes: {}, initial: {}, url: {},
    csf: {
      "ui-base-button--icon": { args: { size: "icon", children: { type: "svg" }, onClick: () => {}, gone: undefined }, render: () => null, decorators: [() => null] },
      "ui-base-button--played": { args: {}, decorators: [], play: () => {} },
    },
  });
  const read = await inPage(fake.preview, () => storiesOwnInPage({ storyIds: ["ui-base-button--icon", "ui-base-button--played"] }));
  assert.deepEqual(read, [
    { id: "ui-base-button--icon", args: { size: "icon", children: { $type: "object" }, onClick: { $type: "function" } }, render: true, decorators: true },
    { id: "ui-base-button--played", args: {}, play: true },
  ]);
  assert.deepEqual(await inPage(fake.preview, () => storiesOwnInPage({ storyIds: ["ui-base-button--small"] })), { error: "Storybook's preview has no story ui-base-button--small in its file" });
  // A CSF2 story, `Template.bind({})`, which Storybook normalizes to its userStoryFn and no render: drawn by a function of its own.
  const csf2 = fakePreview({ argTypes: {}, initial: {}, url: {}, csf: { "ui-base-button--icon": { args: { size: "icon" }, userStoryFn: () => null } } });
  assert.deepEqual(await inPage(csf2.preview, () => storiesOwnInPage({ storyIds: ["ui-base-button--icon"] })), [{ id: "ui-base-button--icon", args: { size: "icon" }, render: true }]);
  // A preview that can't load a story's file.
  const old = fakePreview({ argTypes: {}, initial: {}, url: {} });
  assert.deepEqual(await inPage(old.preview, () => storiesOwnInPage({ storyIds: ["x"] })), { error: "Storybook's preview can't load a story's file (loadCSFFileByStoryId)" });
});

test("readStoriesOwn: the stories as the page read them, in the order asked; anything else is no reading", async () => {
  const page = (value: unknown) => ({ evaluate: async () => { if (value instanceof Error) throw value; return value; } }) as unknown as Page;
  const ids = ["a--default", "a--icon"];
  const stories = [{ id: "a--default", args: {} }, { id: "a--icon", args: { size: "icon" } }];
  assert.deepEqual(await readStoriesOwn(page(stories), ids), { stories });
  assert.deepEqual(await readStoriesOwn(page({ error: "no preview" }), ids), { error: "no preview" });
  for (const wrong of [{}, null, [stories[0]], [...stories].reverse(), [{ id: "a--default" }, stories[1]]]) {
    assert.deepEqual(await readStoriesOwn(page(wrong), ids), { error: "Storybook's preview returned nothing snap can read" }, JSON.stringify(wrong));
  }
  assert.deepEqual(await readStoriesOwn(page(new Error("Execution context was destroyed\nmore")), ids), { error: "Execution context was destroyed" });
});

// --- Overlays opened before they are measured ---

const DIALOG = { name: "Dialog", title: "ui/radix/Dialog" };
const DIALOG_TRIGGER = { slot: "dialog-trigger", hasPopup: "dialog", expanded: "false", state: "closed" };
const OVERLAY_OPTS = { ...OPTS, component: DIALOG, openWaitMs: 40 };
const URL_OF = "http://localhost:6006/iframe.html?id=ui-radix-dialog--default";

test("captureStory: a story with a closed dialog trigger has it clicked open, its content measured in its portal, and closed again after", async () => {
  const { page, done, open } = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"] });
  const result = await captureStory(page, URL_OF, OVERLAY_OPTS);
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual([result.element, result.portal, result.notes], ['div[data-slot="dialog-content"]', true, []]);
  assert.deepEqual(result.opened, { via: "click", trigger: 'button[data-slot="dialog-trigger"]' });
  assert.deepEqual(result.boundingBox, { x: 416, y: 275, width: 448, height: 170 });
  // Opened, the pointer moved off it, settled before it was measured, then
  // closed: Escape, the mouse off the page, focus dropped.
  assert.deepEqual(done, ["click", "mouse -1,-1", "settled", "Escape", "mouse -1,-1", "blur"]);
  assert.equal(open(), false);
});

test("captureStory: the tree of an overlay's content is read with what is around it, which places it; a trigger's is not", async () => {
  const opened = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"] });
  assert.equal((await captureStory(opened.page, URL_OF, { ...OVERLAY_OPTS, tree: "tree" })).status, "ok");
  assert.deepEqual(opened.treeArgs.map((a) => a.around), [true]);
  const shut = overlayPage({ marks: DIALOG_TRIGGER, opensOn: [] });
  assert.equal((await captureStory(shut.page, URL_OF, { ...OVERLAY_OPTS, tree: "tree" })).status, "ok");
  assert.deepEqual(shut.treeArgs.map((a) => a.around), [undefined]);
});

test("captureStory: a tooltip's trigger is hovered over first, a context menu's right-clicked", async () => {
  const tooltip = overlayPage({ marks: { slot: "tooltip-trigger", state: "closed" }, opensOn: ["hover"], content: { slot: "tooltip-content", role: "tooltip" } });
  const hovered = await captureStory(tooltip.page, URL_OF, { ...OVERLAY_OPTS, component: { name: "TooltipContent", title: "ui/radix/Tooltip" } });
  assert.deepEqual([hovered.element, hovered.opened], ['div[data-slot="tooltip-content"]', { via: "hover", trigger: 'button[data-slot="tooltip-trigger"]' }]);
  // The pointer stays on the trigger while it is measured: moved off, it would close.
  assert.deepEqual(tooltip.done.slice(0, 3), ["hover", "settled", "Escape"]);

  const menu = overlayPage({ marks: { slot: "context-menu-trigger", state: "closed" }, opensOn: ["contextmenu"], content: { slot: "context-menu-content", role: "menu" } });
  const right = await captureStory(menu.page, URL_OF, { ...OVERLAY_OPTS, component: { name: "ContextMenu", title: "ui/radix/ContextMenu" } });
  assert.deepEqual(right.opened, { via: "contextmenu", trigger: 'button[data-slot="context-menu-trigger"]' });
  assert.equal(menu.done[0], "contextmenu");
});

test("captureStory: an overlay with an open arg is opened by setting it through Storybook's preview, and the arg reset after", async () => {
  const argTypes = { open: { type: { name: "boolean" }, control: { type: "boolean" } } };
  const { page, done, open, stored } = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["arg"], argTypes });
  const result = await captureStory(page, URL_OF, { ...OVERLAY_OPTS, story: { id: "ui-radix-dialog--default", args: {} } });
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual(result.opened, { via: "arg", arg: "open", trigger: 'button[data-slot="dialog-trigger"]' });
  // The trigger was never touched, and the arg is the story's own again.
  assert.deepEqual(done, ["set open=true", "mouse -1,-1", "settled", "reset open", "Escape", "mouse -1,-1", "blur"]);
  assert.equal(open(), false);
  assert.equal(Object.hasOwn(stored(), "open"), false);

  // The component's documented props say so too, without an argType.
  const documented = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["arg"] });
  const viaProps = await captureStory(documented.page, URL_OF, {
    ...OVERLAY_OPTS, component: { ...DIALOG, props: ["defaultOpen", "modal"] }, story: { id: "ui-radix-dialog--default", args: {} },
  });
  assert.deepEqual(viaProps.opened, { via: "arg", arg: "defaultOpen", trigger: 'button[data-slot="dialog-trigger"]' });
  assert.equal(documented.done[0], "set defaultOpen=true");

  // A variant that sets defaultOpen itself keeps its value: the arg isn't
  // touched, and the trigger is clicked, as a user opens it.
  const own = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"], argTypes: { defaultOpen: argTypes.open } });
  const kept = await captureStory(own.page, `${URL_OF}&args=defaultOpen:!false`, { ...OVERLAY_OPTS, story: { id: "ui-radix-dialog--default", args: { defaultOpen: "false" } } });
  assert.equal(own.done.some((d) => d.startsWith("set ") || d.startsWith("reset ")), false);
  assert.equal(kept.opened?.via, "click");

  // One that sets open to false holds it closed: nothing is tried, and the note says so.
  const held = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"], argTypes });
  const shut = await captureStory(held.page, `${URL_OF}&args=open:!false`, { ...OVERLAY_OPTS, story: { id: "ui-radix-dialog--default", args: { open: "false" } } });
  assert.deepEqual([shut.element, shut.opened, held.done], ['button[data-slot="dialog-trigger"]', undefined, []]);
  assert.deepEqual(shut.notes, [{ kind: "closed-trigger", element: 'button[data-slot="dialog-trigger"]', reason: "the variant sets its open arg to false, which holds it closed" }]);
});

test("captureStory: when the open arg opens nothing, it is reset and the trigger is clicked", async () => {
  // The story doesn't pass `open` on to the overlay: setting it opens nothing.
  const { page, done, stored } = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"], argTypes: { open: { type: { name: "boolean" } } } });
  const result = await captureStory(page, URL_OF, { ...OVERLAY_OPTS, story: { id: "ui-radix-dialog--default", args: {} } });
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual(result.opened, { via: "click", trigger: 'button[data-slot="dialog-trigger"]' });
  assert.deepEqual(done, ["set open=true", "reset open", "click", "mouse -1,-1", "settled", "Escape", "mouse -1,-1", "blur"]);
  assert.equal(Object.hasOwn(stored(), "open"), false);
});

test("captureStory: once a click opens a select's listbox, the pointer moves off it before it is measured, so no item is hovered over", async () => {
  // Radix's item-aligned listbox opens under the pointer, which stayed where
  // the click left it: its first item was measured hovered and highlighted.
  const field = { role: "combobox", expanded: "false", state: "closed", slot: "select-trigger" };
  const select = overlayPage({ marks: field, opensOn: ["click"], content: { slot: "select-content", role: "listbox" } });
  const result = await captureStory(select.page, URL_OF, { ...OVERLAY_OPTS, component: { name: "Select", title: "ui/radix/Select" } });
  assert.equal(result.opened?.via, "click");
  assert.deepEqual(select.done.slice(0, 3), ["click", "mouse -1,-1", "settled"]);
  // A context menu, opened at the pointer, too.
  const menu = overlayPage({ marks: { slot: "context-menu-trigger", state: "closed" }, opensOn: ["contextmenu"], content: { slot: "context-menu-content", role: "menu" } });
  await captureStory(menu.page, URL_OF, { ...OVERLAY_OPTS, component: { name: "ContextMenu", title: "ui/radix/ContextMenu" } });
  assert.deepEqual(menu.done.slice(0, 3), ["contextmenu", "mouse -1,-1", "settled"]);
});

test("captureStory: content a click opened that closes as the pointer leaves is opened by hovering over its trigger instead", async () => {
  // Opens while the pointer is on its trigger, which a click puts it on.
  const { page, done } = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click", "hover"], closesOnLeave: true });
  const result = await captureStory(page, URL_OF, OVERLAY_OPTS);
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual(result.opened, { via: "hover", trigger: 'button[data-slot="dialog-trigger"]' });
  assert.deepEqual(done.slice(0, 7), ["click", "mouse -1,-1", "settled", "Escape", "mouse -1,-1", "blur", "hover"]);
  // Where nothing keeps it open, the note says so.
  const restless = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"], closesOnLeave: true });
  const shut = await captureStory(restless.page, URL_OF, OVERLAY_OPTS);
  assert.equal(shut.notes[0].kind === "closed-trigger" && shut.notes[0].reason,
    "clicking it opened it, but it closed again as the pointer left; hovering over it, focusing it and right-clicking it opened nothing within 40ms each");
});

/** What dismiss does after a way that opened nothing, so the next starts from the story as it rendered. */
const UNDONE = ["Escape", "mouse -1,-1", "blur"];

test("captureStory: a trigger nothing opens is measured as it is, after every way was tried and undone, and the note says why", async () => {
  const { page, done } = overlayPage({ marks: DIALOG_TRIGGER, opensOn: [] });
  const result = await captureStory(page, URL_OF, OVERLAY_OPTS);
  assert.equal(result.status, "ok", result.error ?? "");
  assert.equal(result.element, 'button[data-slot="dialog-trigger"]');
  assert.equal(result.opened, undefined);
  assert.equal(result.portal, undefined);
  assert.deepEqual(result.notes, [{
    kind: "closed-trigger", element: 'button[data-slot="dialog-trigger"]',
    reason: "clicking it, hovering over it, focusing it and right-clicking it opened nothing within 40ms each",
  }]);
  // Then brought to rest again, as an arg set and reset mounts a story that is not.
  assert.deepEqual(done, ["click", ...UNDONE, "hover", ...UNDONE, "focus", ...UNDONE, "contextmenu", ...UNDONE, "settled"]);
});

test("captureStory: the note says when a trigger opened but showed nothing outside the story's root, or a way failed", async () => {
  const nowhere = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"], where: "nowhere" });
  const result = await captureStory(nowhere.page, URL_OF, OVERLAY_OPTS);
  assert.equal(result.notes[0].kind === "closed-trigger" && result.notes[0].reason,
    "clicking it opened it, but snap found nothing it opened to measure; " +
    "hovering over it, focusing it and right-clicking it opened nothing within 40ms each");

  // A click Playwright couldn't make is undone too, and the next way opens it.
  const covered = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["hover"], clickThrows: "elementHandle.click: Timeout 40ms exceeded.\nCall log: ..." });
  const hovered = await captureStory(covered.page, URL_OF, OVERLAY_OPTS);
  assert.deepEqual(hovered.opened, { via: "hover", trigger: 'button[data-slot="dialog-trigger"]' });
  assert.deepEqual(covered.done.slice(0, 5), ["click", ...UNDONE, "hover"]);
});

test("captureStory: an overlay that opens inline, beside its trigger, is measured where its trigger's aria-controls names it", async () => {
  // Headless UI's menu renders its items beside its button, in no portal.
  const { page, done, open } = overlayPage({ marks: { hasPopup: "menu", expanded: "false" }, opensOn: ["click"], where: "inline", content: { slot: null, role: "menu" } });
  const result = await captureStory(page, URL_OF, { ...OVERLAY_OPTS, component: { name: "Menu", title: "Headless/Menu" } });
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual([result.element, result.portal, result.notes], ['div[role="menu"]', undefined, []]);
  assert.deepEqual(result.opened, { via: "click", trigger: "button" });
  assert.deepEqual(done, ["click", "mouse -1,-1", "settled", "Escape", "mouse -1,-1", "blur"]);
  assert.equal(open(), false);
});

test("captureStory: a way that leaves the trigger open, with nothing to measure, which Escape doesn't close, has the story mounted again", async () => {
  // Opens on a click into something snap can't find, and ignores Escape.
  const stuck = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"], where: "nowhere", escapeIgnored: true });
  const result = await captureStory(stuck.page, URL_OF, OVERLAY_OPTS);
  assert.equal(result.status, "ok", result.error ?? "");
  // Measured closed, as it rendered, with the trigger's note and why.
  assert.deepEqual([result.element, result.opened], ['button[data-slot="dialog-trigger"]', undefined]);
  assert.deepEqual(result.notes, [{
    kind: "closed-trigger", element: 'button[data-slot="dialog-trigger"]',
    reason: "clicking it opened it, but snap found nothing it opened to measure; hovering over it, focusing it and right-clicking it opened nothing within 40ms each",
  }]);
  assert.deepEqual(stuck.done.slice(0, 6), ["click", ...UNDONE, "remount", "hover"]);
  assert.equal(stuck.open(), false);

  // One a remount doesn't close either is measured as it is, with the note
  // of the trigger as it was found, and no other way is tried.
  const open = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"], where: "nowhere", staysOpen: true });
  const kept = await captureStory(open.page, URL_OF, OVERLAY_OPTS);
  assert.equal(kept.status, "ok", kept.error ?? "");
  assert.equal(kept.opened, undefined);
  assert.deepEqual(kept.notes, [{
    kind: "closed-trigger", element: 'button[data-slot="dialog-trigger"]',
    reason: "clicking it opened it, but snap found nothing it opened to measure; it stayed open, though snap mounted the story again",
  }]);
  assert.deepEqual(open.done, ["click", ...UNDONE, "remount", "settled"]);
});

test("captureStory: with --no-open-overlays, a closed trigger is measured untouched, and the note says snap was told so", async () => {
  const { page, done } = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"] });
  const result = await captureStory(page, URL_OF, { ...OVERLAY_OPTS, openOverlays: false });
  assert.equal(result.element, 'button[data-slot="dialog-trigger"]');
  assert.deepEqual(result.notes, [{ kind: "closed-trigger", element: 'button[data-slot="dialog-trigger"]', reason: "it was run with --no-open-overlays" }]);
  assert.deepEqual(done, []);
});

test("captureStory: a select's field is clicked open and its listbox measured; one that opens nothing is measured as the field, with no note but why", async () => {
  const field = { role: "combobox", expanded: "false", state: "closed", slot: "select-trigger" };
  const select = overlayPage({ marks: field, opensOn: ["click"], content: { slot: "select-content", role: "listbox" } });
  const opened = await captureStory(select.page, URL_OF, { ...OVERLAY_OPTS, tree: "tree", component: { name: "Select", title: "ui/radix/Select" } });
  // The field and the listbox it opened, as one root around both: Figma gets the field too.
  assert.deepEqual([opened.element, opened.opened], ['button[data-slot="select-trigger"] + div[data-slot="select-content"]', { via: "click", trigger: 'button[data-slot="select-trigger"]' }]);
  assert.deepEqual(opened.boundingBox, { x: 416, y: 200, width: 448, height: 245 });
  assert.deepEqual(opened.tree?.nodes.map((n) => n.k), ["", "button", "div"]);
  assert.ok(select.done.includes("probe removed"));

  const shut = overlayPage({ marks: field, opensOn: [] });
  const asIs = await captureStory(shut.page, URL_OF, { ...OVERLAY_OPTS, component: { name: "Select", title: "ui/radix/Select" } });
  assert.deepEqual([asIs.element, asIs.notes, asIs.opened], ['button[data-slot="select-trigger"]', [], undefined]);
  // Which runSnap notes where it opened other variants.
  assert.deepEqual(asIs.unopened, { element: 'button[data-slot="select-trigger"]', reason: "clicking it opened nothing within 40ms" });
  assert.equal(opened.unopened, undefined);
  // Clicked, and nothing else: closed, the field is the component.
  assert.deepEqual(shut.done, ["click", ...UNDONE, "settled"]);
});

test("captureStory: a later variant of a story tries the way that opened an earlier one alone, and where none did, only the first way again", async () => {
  const memory: OpenMemory = new Map();
  const opts = { ...OVERLAY_OPTS, openMemory: memory, story: { id: "ui-radix-dialog--default", args: {} } };
  // A tooltip-like trigger whose marks say click, which hovering opens.
  const first = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["hover"] });
  assert.equal((await captureStory(first.page, URL_OF, opts)).opened?.via, "hover");
  assert.deepEqual(first.done.slice(0, 5), ["click", ...UNDONE, "hover"]);
  assert.deepEqual(memory.get("ui-radix-dialog--default"), { worked: "hover" });
  const second = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["hover"] });
  assert.equal((await captureStory(second.page, URL_OF, opts)).opened?.via, "hover");
  assert.equal(second.done[0], "hover");
  // A variant it doesn't open, a disabled one, isn't tried every other way.
  const disabled = overlayPage({ marks: DIALOG_TRIGGER, opensOn: [] });
  const shut = await captureStory(disabled.page, URL_OF, opts);
  assert.deepEqual(disabled.done, ["hover", ...UNDONE, "settled"]);
  assert.equal(shut.notes[0].kind === "closed-trigger" && shut.notes[0].reason,
    "hovering over it opened nothing within 40ms; snap tried no other way, as hovering over it opened an earlier variant");

  // Where every way failed, a later variant tries the first again, and says what the first found.
  memory.clear();
  const none = overlayPage({ marks: DIALOG_TRIGGER, opensOn: [] });
  const all = await captureStory(none.page, URL_OF, opts);
  const again = overlayPage({ marks: DIALOG_TRIGGER, opensOn: [] });
  const later = await captureStory(again.page, URL_OF, opts);
  assert.deepEqual(again.done, ["click", ...UNDONE, "settled"]);
  assert.deepEqual(later.notes, all.notes);
  // Where the first way opens it this time, it is remembered as the way.
  const opens = overlayPage({ marks: DIALOG_TRIGGER, opensOn: ["click"] });
  assert.equal((await captureStory(opens.page, URL_OF, opts)).opened?.via, "click");
  assert.deepEqual(memory.get("ui-radix-dialog--default"), { worked: "click" });
});

test("triggerOpenInPage: ARIA's, Radix's and Base UI's marks of an open trigger", () => {
  const el = (attrs: Record<string, string>) => ({
    getAttribute: (name: string) => attrs[name] ?? null,
    hasAttribute: (name: string) => name in attrs,
  }) as unknown as Element;
  assert.equal(triggerOpenInPage(el({ "aria-expanded": "true" })), true);
  assert.equal(triggerOpenInPage(el({ "data-state": "open" })), true);
  assert.equal(triggerOpenInPage(el({ "data-state": "delayed-open" })), true);
  assert.equal(triggerOpenInPage(el({ "data-popup-open": "" })), true);
  assert.equal(triggerOpenInPage(el({ "aria-expanded": "false", "data-state": "closed" })), false);
  assert.equal(triggerOpenInPage(el({})), false);
});

/** A page for endAnimationsInPage: each element by name, with its computed style (`box` is where it is), how many it holds, and its animations, each with the style it ends in. Read afresh, so a test may change it. */
function animatedPage(specs: Record<string, {
  style?: Record<string, string>; pseudo?: string; holds?: number;
  animations?: { to: Record<string, string>; ends?: number; playState?: string; timeline?: object | null; important?: boolean }[];
}>) {
  type Effect = { target: object; pseudoElement: string | null; to: Record<string, string>; getComputedTiming: () => object };
  class Css {
    constructor(readonly effect: Effect, readonly playState: string, readonly timeline: object | null, readonly important: boolean) {}
    cancel() { canceled.add(this); }
  }
  class Copy {
    id = "";
    constructor(readonly effect: Effect) {}
    finish() { held.add(this); }
    cancel() { held.delete(this); }
  }
  const [held, canceled, made] = [new Set<Copy>(), new Set<Css>(), new Map<string, Css>()];
  const [adopted, heard, clock] = [[] as { disabled: boolean }[], {} as Record<string, (event: object) => void>, {}];
  const elements: Record<string, object> = Object.fromEntries(Object.keys(specs).map((name) => [name, {
    children: { length: specs[name].holds ?? 0 },
    getBoundingClientRect() {
      const [left, top, width, height] = styleOf(this).box.split(" ").map(Number);
      return { left, top, right: left + width, bottom: top + height };
    },
  }]));
  const nameOf = (el: object) => Object.keys(specs).find((name) => elements[name] === el)!;
  const styleOf = (el: object, pseudo: string | null = null): Record<string, string> => {
    const ends = [...held].filter(({ effect }) => effect.target === el && effect.pseudoElement === (pseudo || null)).map(({ effect }) => effect.to);
    const { style, animations = [] } = specs[nameOf(el)];
    return Object.assign({
      display: "block", visibility: "visible", opacity: "1", width: "100px", height: "20px", transform: "none", scale: "none", strokeDasharray: "none", strokeDashoffset: "0px", overflow: "visible",
      animationName: animations.some((a) => a.important) ? "its-own" : "none", box: "0 0 100 20",
    }, style, ...ends);
  };
  const animations = () => Object.keys(specs).flatMap((name) => (specs[name].animations ?? []).map(({ to, ends = 500, playState = "running", timeline = clock, important = false }, i) => {
    const effect = { target: elements[name], pseudoElement: specs[name].pseudo ?? null, to, getComputedTiming: () => ({ endTime: ends }) };
    if (!made.has(name + i)) made.set(name + i, new Css(effect, playState, timeline, important));
    return made.get(name + i)!;
  })).filter((a) => !canceled.has(a));
  const scope: Record<string, unknown> = {
    CSSAnimation: Css, Animation: Copy, KeyframeEffect: function (of: Effect) { return of; }, CSSStyleSheet: class { disabled = false; replaceSync() {} },
    DOMMatrix: class { a = 1; b = 0; c = 0; d = 1; constructor(css: string) { if (css === "scaleX(0)") this.a = 0; } },
    getComputedStyle: styleOf, innerWidth: 1280, innerHeight: 720,
    window: { addEventListener: (type: string, listener: (event: object) => void) => { heard[type] = listener; } },
    document: {
      timeline: clock, adoptedStyleSheets: adopted,
      // What a style stops is no animation, unless it is set !important; what is held still is.
      getAnimations: () => [...animations().filter((a) => a.important || !adopted.some((sheet) => !sheet.disabled)), ...held],
    },
  };
  const run = <T>(fn: () => T): T => {
    const page = globalThis as Record<string, unknown>;
    const saved = Object.keys(scope).map((name) => [name, page[name]] as const);
    Object.assign(page, scope);
    try {
      return fn();
    } finally {
      for (const [name, value] of saved) value === undefined ? delete page[name] : page[name] = value;
    }
  };
  return {
    adopted, canceled,
    end: () => {
      run(() => endAnimationsInPage({ css: "", soonMs: 2000 }));
      return Object.fromEntries(Object.keys(specs).map((name) => [name, styleOf(elements[name], specs[name].pseudo)]));
    },
    /** Whether the page hears that an animation started or ended, or, not trusted, that its own script says so. */
    hears: (type: string, name: string, isTrusted = true) => {
      let told = true;
      run(() => heard[type]({ isTrusted, target: elements[name], pseudoElement: "", stopImmediatePropagation: () => { told = false; } }));
      return told;
    },
  };
}

test("endAnimationsInPage: what an animation fades in is held as it ends, and what repeats, is paused or isn't timed is as if it never ran", () => {
  const animations = [{ to: { opacity: "1" } }];
  const style = { opacity: "0" };
  const page = animatedPage({
    card: { style, animations },
    // Its second ends over its first.
    both: { style, animations: [...animations, { to: { opacity: "0.5" } }] },
    after: { pseudo: "::after", style, animations },
    late: { style, animations: [{ ...animations[0], ends: 3000 }] },
    spinner: { style, animations: [{ ...animations[0], ends: Infinity }] },
    paused: { style, animations: [{ ...animations[0], playState: "paused" }] },
    // Moved by scrolling, or by nothing.
    scrolled: { style, animations: [{ ...animations[0], timeline: {} }] },
    untimed: { style, animations: [{ ...animations[0], timeline: null }] },
  });
  assert.deepEqual(Object.values(page.end()).map((css) => css.opacity), ["1", "0.5", "1", "1", "0", "0", "0", "0"]);
  assert.deepEqual(page.adopted.map((sheet) => sheet.disabled), [false]);
});

test("endAnimationsInPage: what hides what it is on isn't held, nor what takes long on what shows without it, as a toast's countdown does", () => {
  type Spec = Parameters<typeof animatedPage>[0][string];
  const held = (to: Record<string, string>, ends: number, { animations = [], ...spec }: Spec = {}) =>
    animatedPage({ bar: { ...spec, animations: [...animations, { to: { ...to, color: "red" }, ends }] } }).end().bar.color === "red";
  // Each way to hide it, the last two by sliding it out of the window.
  const ways: Record<string, string>[] = [
    { display: "none" }, { visibility: "hidden" }, { opacity: "0" }, { opacity: "0.001" }, { width: "0px" }, { height: "0px" }, { transform: "scaleX(0)" }, { scale: "0 1" }, { box: "-100 0 100 20" }, { box: "0 720 100 20" },
  ];
  for (const to of ways) assert.deepEqual([held(to, 300), held(to, 5000)], [false, false], JSON.stringify(to));
  assert.equal(held({ strokeDashoffset: "138px" }, 300, { style: { strokeDasharray: "138px, 138px" } }), false);
  // Nor on what is hidden all along.
  assert.deepEqual([300, 5000].map((ends) => held({ visibility: "hidden" }, ends, { style: { opacity: "0" } })), [false, false]);
  // One of no size shows what sticks out of it.
  assert.deepEqual([1, 0].map((holds) => held({ height: "20px" }, 5000, { style: { height: "0px" }, holds })), [false, true]);
  // One that changes what shows is held where it is soon over.
  assert.deepEqual([held({}, 300), held({}, 5000)], [true, false]);
  // What one brings in late is held with all that comes with it, less one that hides it again.
  const late = { style: { opacity: "0" }, animations: [{ to: { opacity: "1" }, ends: 3000 }] };
  assert.deepEqual([held({}, 3500, late), held({ opacity: "0" }, 6000, late)], [true, false]);
});

test("endAnimationsInPage: the page isn't told of an end snap brought about, and a second run holds what has come since and lets go of what went", () => {
  const animations = [{ to: { opacity: "1" } }];
  const style = { opacity: "0" };
  const specs: Parameters<typeof animatedPage>[0] = { card: { style, animations }, late: { style } };
  const page = animatedPage(specs);
  const shown = () => Object.values(page.end()).map((css) => css.opacity);
  assert.deepEqual(shown(), ["1", "0"]);
  assert.deepEqual(["animationstart", "animationend"].map((type) => page.hears(type, "card")), [false, false]);
  assert.equal(page.hears("animationend", "card", false), true);
  specs.late.animations = animations;
  delete specs.card.animations;
  // Even where the page has put its own styles in place of snap's.
  page.adopted.length = 0;
  assert.deepEqual(shown(), ["0", "1"]);
  assert.equal(page.adopted.length, 1);
});

test("endAnimationsInPage: one set !important, which no style stops, is stopped where it repeats, and runs to its end, which the page hears of, where it has one", () => {
  const important = true;
  const page = animatedPage({ spinner: { animations: [{ to: {}, ends: Infinity, important }] }, card: { style: { opacity: "0" }, animations: [{ to: { opacity: "1" }, important }] } });
  assert.equal(page.end().card.opacity, "0");
  assert.equal(page.end().card.opacity, "0");
  assert.deepEqual([...page.canceled].map((a) => a.effect.getComputedTiming()), [{ endTime: Infinity }]);
  assert.equal(page.hears("animationend", "card"), true);
});

/** Runs `fn` with a `document` whose text is set in `faces`, and frames a millisecond apart. */
async function withFonts<T>(faces: { family: string; status: string }[], fn: () => Promise<T>, status = () => (faces.some((face) => face.status === "loading") ? "loading" : "loaded")): Promise<T> {
  const scope = globalThis as Record<string, unknown>;
  const saved = [scope.document, scope.requestAnimationFrame];
  const fonts = faces.map((face) => Object.assign(face, { style: "normal", weight: "400", unicodeRange: "U+0-10FFFF" }));
  scope.document = { fonts: Object.defineProperty(fonts, "status", { get: status }) };
  scope.requestAnimationFrame = (cb: () => void) => { setTimeout(cb, 1); };
  try {
    return await fn();
  } finally {
    [scope.document, scope.requestAnimationFrame] = saved;
  }
}

test("fontsLoadingInPage: waits for the page's fonts, each no longer than it is given", async () => {
  const face = (family: string, status = "loading") => ({ family, status });
  const NEVER = "Never normal 400 U+0-10FFFF";
  // One that comes, and one the page is laid out in only a while after.
  const slow = face("Slow");
  setTimeout(() => { slow.status = "loaded"; }, 20);
  assert.deepEqual(await withFonts([slow], () => fontsLoadingInPage({ ms: 10_000, shares: {} })), []);
  let laidOut = false;
  setTimeout(() => { laidOut = true; }, 20);
  assert.deepEqual(await withFonts([face("Slow", "loaded")], () => fontsLoadingInPage({ ms: 10_000, shares: {} }), () => (laidOut ? "loaded" : "loading")), []);
  assert.ok(laidOut);
  // Nor is it waited for without end where the page no longer lists what it waits for.
  assert.deepEqual(await withFonts([], () => fontsLoadingInPage({ ms: 20, shares: {} }), () => "loading"), [""]);

  const timed = async (faces: { family: string; status: string }[], ms: number, shares: Record<string, number>) => {
    const started = performance.now();
    const loading = await withFonts(faces, () => fontsLoadingInPage({ ms, shares }));
    return { loading, took: performance.now() - started };
  };
  const first = await timed([face("Never")], 40, {});
  assert.deepEqual([first.loading, first.took >= 40], [[NEVER], true]);
  // One that has hung before is waited for less, though not where another still loads.
  const again = await timed([face("Never")], 60_000, { [NEVER]: 0.0005 });
  assert.deepEqual([again.loading, again.took < 5000], [[NEVER], true]);
  assert.ok((await timed([face("Never"), face("Slow")], 40, { [NEVER]: 0.001 })).took >= 40);
});

test("captureStory: a font that never loads is waited for within --timeout, less each time, and no picture waits for it", async () => {
  // Every variant in that font waited for as long as snap ran.
  const NO_WAIT = "PW_TEST_SCREENSHOT_NO_FONTS_READY";
  const saved = process.env[NO_WAIT];
  delete process.env[NO_WAIT];
  try {
    const seen: unknown[] = [];
    for (const status of ["loaded", "loading", "loading", "loading"]) {
      const { page } = measuredPage({ x: 0, y: 0, width: 40, height: 20 }, async () => {
        seen.push(process.env[NO_WAIT]);
        return Buffer.from("png");
      });
      const stand = page as unknown as { evaluate: (fn: unknown, arg?: unknown) => Promise<unknown> };
      const evaluate = stand.evaluate;
      // What waits for fonts runs as it would in the page.
      stand.evaluate = async (fn, arg) => {
        if (fn !== fontsLoadingInPage) return evaluate(fn, arg);
        const { ms, shares } = arg as { ms: number; shares: Record<string, number> };
        seen.push(ms * (shares["Hangs normal 400 U+0-10FFFF"] ?? 1));
        return fontsLoadingInPage({ ms, shares });
      };
      const result = await withFonts([{ family: "Hangs", status }], () => captureStory(page, "http://localhost:6006/iframe.html?id=x", { ...SHOT, timeoutMs: 100 }));
      assert.equal(result.status, "ok");
    }
    assert.deepEqual(seen, [100, undefined, 100, "1", 50, "1", 25, "1"]);
  } finally {
    if (saved === undefined) delete process.env[NO_WAIT];
    else process.env[NO_WAIT] = saved;
  }
});

test("captureStory: a font first asked for once an image has loaded is waited for", async () => {
  // As for the name in a card that is a skeleton until its photo is there,
  // or an avatar's letters: they were measured in the fallback font.
  const font = { family: "Late", status: "unloaded" };
  const seen: string[] = [];
  const { page } = measuredPage({ x: 0, y: 0, width: 40, height: 20 }, async () => {
    seen.push(font.status);
    return Buffer.from("png");
  });
  const listeners = new Map<string, (request: unknown) => void>();
  const stand = page as unknown as { evaluate: (fn: unknown, arg?: unknown) => Promise<unknown> };
  const evaluate = stand.evaluate;
  const photo = { resourceType: () => "image" };
  Object.assign(stand, {
    on: (event: string, fn: (request: unknown) => void) => listeners.set(event, fn),
    goto: async () => {
      listeners.get("request")!(photo);
      setTimeout(() => {
        font.status = "loading";
        listeners.get("requestfinished")!(photo);
        setTimeout(() => { font.status = "loaded"; }, 100);
      }, 30);
      return null;
    },
    evaluate: async (fn: unknown, arg?: unknown) => (fn === fontsLoadingInPage ? fontsLoadingInPage(arg as { ms: number; shares: Record<string, number> }) : evaluate(fn, arg)),
  });
  const result = await withFonts([font], () => captureStory(page, "http://localhost:6006/iframe.html?id=x", SHOT));
  assert.equal(result.status, "ok", result.error ?? "");
  assert.deepEqual(seen, ["loaded"]);
});

test("atRestInPage: waits out the animations that end, not one that repeats forever, then for markup, boxes and canvases that stay as they are, and says whether they did all along", async () => {
  const scope = globalThis as unknown as { requestAnimationFrame?: (cb: () => void) => void };
  scope.requestAnimationFrame = (cb) => { setTimeout(cb, 1); };
  const now = Date.now;
  const box = { x: 0, y: 0, width: 1, height: 1 };
  const page = (more: object) => Object.defineProperties({ outerHTML: "<b></b>", getAnimations: () => [], getBoundingClientRect: () => box, querySelectorAll: () => [] }, Object.getOwnPropertyDescriptors(more)) as unknown as Element;
  try {
    // As a story that sets the date to stand still leaves it.
    Date.now = () => 0;
    const running = (endTime: number) => ({ playState: "running", effect: { getComputedTiming: () => ({ endTime }) } });
    const [finite, forever] = [running(150), running(Infinity)];
    setTimeout(() => { finite.playState = "finished"; }, 30);
    // A box that moves twice as it is placed, then stays, and a number that counts up after it, every second frame.
    let reads = 0;
    const counts = page({
      get outerHTML() { return `<b>${Math.min(reads >> 1, 4)}</b>`; },
      getAnimations: () => [finite, forever],
      getBoundingClientRect: () => ({ ...box, x: reads++ < 3 ? reads : 3 }),
    });
    assert.equal(await atRestInPage({ ms: 2000, frames: 3 }, counts), false);
    assert.equal(finite.playState, "finished", "the animation that ends was waited for");
    assert.ok(reads >= 8, "it was still counting");
    assert.equal(await atRestInPage({ ms: 2000, frames: 3 }, counts), true);

    // A chart that draws its bars on a canvas, beside one that can't be read.
    let drawn = 0;
    const canvas = (toDataURL: () => string) => ({ tagName: "CANVAS", getBoundingClientRect: () => box, toDataURL });
    const chart = page({ querySelectorAll: () => [canvas(() => String(Math.min(++drawn, 8))), canvas(() => { throw new Error("tainted"); })] });
    assert.equal(await atRestInPage({ ms: 2000, frames: 3 }, chart), false);
    assert.ok(drawn >= 8, "it was still drawing");

    // One that never stays put is given up on once the time runs out.
    let x = 0;
    assert.equal(await atRestInPage({ ms: 60, frames: 3 }, page({ getBoundingClientRect: () => ({ ...box, x: x++ }) })), false);
  } finally {
    Date.now = now;
    delete scope.requestAnimationFrame;
  }
});

test("storybookErrorInPage: an implicit action error names the args Storybook wants a spy for, from its stack", () => {
  // As shadcn's ResizablePanelGroup story shows it in plain Storybook, without snap.
  const scope = globalThis as Record<string, unknown>;
  const saved = scope.document;
  const nodes: Record<string, { textContent: string }> = {
    "#error-message, .sb-errordisplay_code, #error-stack": { textContent: "We detected that you use an implicit action arg while rendering of your story.  " },
    "#error-stack": { textContent: "Please provide an explicit spy to your args like this:\n  import { fn } from 'storybook/test';\n  ... \n  args: {\n   onLayoutChanged: fn()\n  }\n" },
  };
  scope.document = { body: { classList: { contains: (c: string) => c === "sb-show-errordisplay" }, innerText: "" }, querySelector: (selector: string) => nodes[selector] ?? null };
  try {
    assert.equal(storybookErrorInPage(), "We detected that you use an implicit action arg while rendering of your story. (implicit action: onLayoutChanged)");
  } finally {
    scope.document = saved;
  }
});

test("captureTreeInPage: a select's open field and its listbox, in a portal, read as one root around both that draws nothing", () => {
  const field: FakeElementSpec = { tag: "button", attrs: { role: "combobox" }, rect: [16, 16, 180, 36], style: { "background-color": "rgb(255, 255, 255)" }, kids: [{ text: "Apple", rects: [[28, 26, 40, 16]] }] };
  const listbox: FakeElementSpec = { tag: "div", attrs: { role: "listbox" }, rect: [16, 56, 180, 120], style: { "background-color": "rgb(250, 250, 250)" } };
  const body: FakeElementSpec = {
    tag: "body", rect: [0, 0, 1280, 720],
    kids: [{ tag: "div", attrs: { id: "storybook-root" }, rect: [0, 0, 1280, 68], kids: [field] }, { tag: "div", rect: [0, 0, 0, 0], style: { position: "fixed" }, kids: [listbox] }],
  };
  const raw = inFakePage(body, (el) => captureTreeInPage(el, { ...TREE_ARGS, focus: [el.children[0].children[0], el.children[1].children[0]] }));
  assert.deepEqual(raw.root.box, [0, 0, 180, 160]);
  assert.deepEqual(raw.root.cs, {});
  const [button, list] = raw.root.kids as RawTreeElement[];
  assert.deepEqual([button.tag, button.path, button.box], ["button", [0, 0], [0, 0, 180, 36]]);
  assert.deepEqual([list.role, list.path, list.box], ["listbox", [1, 0], [0, 40, 180, 120]]);
  assert.equal(raw.around, undefined);
});

test("captureTreeInPage: follows the custom properties behind a color a rule or an inline style gives, as Sonner's toast takes the Toaster's", () => {
  // shadcn/ui's Toaster sets `--normal-bg: var(--popover)` inline; Sonner's
  // sheet paints the toast and its action button with them.
  const decl = (o: Record<string, string>) => Object.assign(Object.keys(o), { getPropertyValue: (n: string) => o[n] ?? "" });
  const rule = (selectorText: string, style: Record<string, string>) => ({ selectorText, style: decl(style) });
  const sheets = [{ cssRules: [
    rule(":root", { "--popover": "oklch(1 0 0)", "--popover-foreground": "oklch(0.145 0 0)", "--tw-shadow": "0 0 #0000" }),
    rule("body", { color: "var(--foreground)" }),
    rule("[data-sonner-toast]", { background: "var(--normal-bg)", border: "1px solid var(--normal-border)", color: "var(--normal-text)" }),
    rule("[data-sonner-toast] [data-button]", { background: "var(--normal-text)", color: "var(--normal-bg)" }),
    { name: "utilities", cssRules: [rule(".bg-popover", { "background-color": "var(--color-popover)" }), rule(".hover\\:text-primary:hover", { color: "var(--color-primary)" })] },
  ] }];
  const answers: Record<string, (attrs: Record<string, string>) => boolean> = {
    ":root": () => false,
    "[data-sonner-toast]": (a) => "data-sonner-toast" in a,
    "[data-sonner-toast] [data-button]": (a) => "data-button" in a,
  };
  const scope = globalThis as Record<string, unknown>;
  let proto: Record<string, unknown> | undefined;
  try {
    const raw = inFakePage({
      tag: "ol", rect: [0, 0, 360, 60], attrs: { "data-sonner-toaster": "" },
      kids: [{ tag: "li", rect: [0, 0, 360, 60], attrs: { "data-sonner-toast": "" }, kids: [
        { tag: "div", rect: [16, 16, 200, 20], attrs: {} },
        { tag: "button", rect: [280, 16, 60, 24], attrs: { "data-button": "" } },
        { tag: "p", rect: [16, 36, 200, 20], attrs: { class: "text-muted-foreground" } },
      ] }],
    }, (el) => {
      (document as unknown as { styleSheets: unknown }).styleSheets = sheets;
      proto = (scope.HTMLElement as { prototype: Record<string, unknown> }).prototype;
      proto.matches = function (this: { attrs: Record<string, string> }, sel: string) {
        if (!answers[sel]) throw new Error(`unexpected selector ${sel}`);
        return answers[sel](this.attrs);
      };
      (el as unknown as { style: { setProperty(n: string, v: string): void } }).style.setProperty("--normal-bg", "var(--popover)");
      (el as unknown as { style: { setProperty(n: string, v: string): void } }).style.setProperty("--normal-text", "var(--popover-foreground)");
      return captureTreeInPage(el, TREE_ARGS);
    }, [], undefined, { "text-muted-foreground": "rgb(115, 115, 115)" });
    const toast = raw.root.kids[0] as RawTreeElement;
    assert.equal(raw.root.vars, undefined);
    assert.deepEqual(toast.vars, ["bg-normal-bg", "bg-popover", "border-normal-border", "text-normal-text", "text-popover-foreground"]);
    const [title, button, own] = toast.kids as RawTreeElement[];
    // The title inherits the toast's; a class that colors a text stops the walk.
    assert.deepEqual(title.vars, ["text-normal-text", "text-popover-foreground"]);
    assert.deepEqual(button.vars, ["bg-normal-text", "bg-popover-foreground", "text-normal-bg", "text-popover"]);
    assert.equal(own.vars, undefined);
  } finally {
    if (proto) delete proto.matches;
  }
});

test("captureTreeInPage: counts only the declaration the cascade picks, and pairs a rule's literal color with the dark theme's", () => {
  const decl = (o: Record<string, string>) => Object.assign(Object.keys(o), { getPropertyValue: (n: string) => o[n] ?? "", getPropertyPriority: () => "" });
  const rule = (selectorText: string, style: Record<string, string>, cssRules?: unknown[]) => ({ selectorText, style: decl(style), ...(cssRules ? { cssRules } : {}) });
  const sheets = [{ cssRules: [
    rule(":root", { "--popover": "#ffffff", "--card": "#ffffff", "--fg": "#0a0a0a" }),
    // The more specific rule wins whatever the order.
    rule(".wrap .b", { background: "var(--card)" }),
    rule(".b", { background: "var(--popover)" }),
    // A media query that doesn't apply now.
    rule(".a", { background: "var(--popover)" }),
    { media: { mediaText: "(min-width: 99999px)" }, cssRules: [rule(".a", { background: "var(--card)" })] },
    // A text takes the nearest rule's color, a literal one too.
    rule(".c", { color: "var(--fg)" }),
    rule(".c .desc", { color: "#3f3f3f" }),
    rule(".c .inh", { color: "inherit" }),
    // A nested rule's & is its parent.
    rule(".zz", {}, [rule("&:is(.dark *)", { background: "var(--card)" })]),
    // A utility class's rule, later and as specific, wins: class evidence.
    rule(".e", { background: "var(--popover)" }),
    { name: "utilities", cssRules: [rule(".f", { background: "var(--card)" })] },
    rule("[data-f]", { background: "var(--popover)" }),
    rule(".bg-card", { "background-color": "var(--card)" }),
    // Sonner's description, and its dark theme's.
    rule("[data-sonner-toast] [data-description]", { color: "#3f3f3f" }),
    rule('[data-sonner-toaster][data-sonner-theme="dark"] [data-description]', { color: "hsl(0, 0%, 91%)" }),
  ] }];
  type Fake = { attrs: Record<string, string>; parentElement: Fake | null };
  const has = (el: Fake, c: string) => (el.attrs.class ?? "").split(" ").includes(c);
  const up = (el: Fake, test: (a: Fake) => boolean) => { for (let a = el.parentElement; a; a = a.parentElement) if (test(a)) return true; return false; };
  const answers: Record<string, (el: Fake) => boolean> = {
    ":root": () => false,
    ".wrap .b": (el) => has(el, "b") && up(el, (a) => has(a, "wrap")),
    ".b": (el) => has(el, "b"),
    ".a": (el) => has(el, "a"),
    ".c": (el) => has(el, "c"),
    ".c .desc": (el) => has(el, "desc") && up(el, (a) => has(a, "c")),
    ".c .inh": (el) => has(el, "inh") && up(el, (a) => has(a, "c")),
    ":is(.zz):is(.dark *)": () => false,
    ":is(.zz):is(:is(*) *)": (el) => has(el, "zz"),
    ".e": (el) => has(el, "e"),
    ".f": (el) => has(el, "f"),
    "[data-f]": (el) => "data-f" in el.attrs,
    ".bg-card": (el) => has(el, "bg-card"),
    "[data-sonner-toast] [data-description]": (el) => "data-description" in el.attrs && up(el, (a) => "data-sonner-toast" in a.attrs),
    '[data-sonner-toaster][data-sonner-theme="dark"] [data-description]': () => false,
    '[data-sonner-toaster]:is(*) [data-description]': (el) => "data-description" in el.attrs && up(el, (a) => "data-sonner-toaster" in a.attrs),
  };
  const scope = globalThis as Record<string, unknown>;
  let proto: Record<string, unknown> | undefined;
  const hadMedia = scope.matchMedia;
  try {
    scope.matchMedia = (q: string) => ({ matches: !q.includes("99999") });
    const box = (attrs: Record<string, string>, kids: FakeElementSpec[] = []): FakeElementSpec => ({ tag: "div", rect: [0, 0, 100, 20], attrs, kids });
    const raw = inFakePage(box({}, [
      box({ class: "wrap" }, [box({ class: "b" })]),
      box({ class: "a" }),
      box({ class: "c" }, [{ tag: "p", rect: [0, 0, 100, 20], attrs: { class: "desc" } }, { tag: "p", rect: [0, 20, 100, 20], attrs: { class: "inh" } }]),
      box({ class: "zz" }),
      box({ class: "e bg-card" }),
      box({ class: "f", "data-f": "" }),
      box({ "data-sonner-toaster": "", "data-sonner-theme": "light" }, [box({ "data-sonner-toast": "" }, [box({ "data-description": "" })])]),
      box({ class: "plain" }),
    ]), (el) => {
      (document as unknown as { styleSheets: unknown }).styleSheets = sheets;
      proto = (scope.HTMLElement as { prototype: Record<string, unknown> }).prototype;
      proto.matches = function (this: Fake, sel: string) {
        if (!answers[sel]) throw new Error(`unexpected selector ${sel}`);
        return answers[sel](this);
      };
      return captureTreeInPage(el, TREE_ARGS);
    });
    const kids = raw.root.kids as RawTreeElement[];
    const vars = (k: RawTreeElement) => k.vars;
    assert.deepEqual(vars((kids[0].kids as RawTreeElement[])[0]), ["bg-card"]);
    assert.deepEqual(vars(kids[1]), ["bg-popover"]);
    assert.deepEqual(vars((kids[2].kids as RawTreeElement[])[0]), ["text-[#3f3f3f]"]);
    // `color: inherit` hands the walk on to its parent's rule.
    assert.deepEqual(vars((kids[2].kids as RawTreeElement[])[1]), ["text-fg"]);
    // The nested rule matches .zz in the dark theme alone, and nothing else.
    assert.equal(vars(kids[3]), undefined);
    assert.equal(vars(kids[7]), undefined);
    assert.equal(vars(kids[4]), undefined);
    // An unlayered rule wins over a layered one, though as specific.
    assert.deepEqual(vars(kids[5]), ["bg-popover"]);
    const description = (((kids[6].kids as RawTreeElement[])[0]).kids as RawTreeElement[])[0];
    assert.deepEqual(vars(description), ["dark:text-[hsl(0,_0%,_91%)]", "text-[#3f3f3f]"]);
  } finally {
    if (proto) delete proto.matches;
    scope.matchMedia = hadMedia;
  }
});

test("captureTreeInPage: says which of an element's dark: classes with a state apply to it, by the page's own style sheets", () => {
  // shadcn/ui's Tabs: its data-active variant is [data-state="active"] or [data-active], which only the sheets say.
  const cls = "dark:text-muted-foreground dark:data-active:text-foreground dark:hover:text-foreground dark:in-focus:bg-x dark:data-active:bg-input/30";
  const rule = (selectorText: string) => ({ selectorText, style: {} });
  const sheets = [{ cssRules: [{ name: "utilities", cssRules: [
    rule(".dark\\:text-muted-foreground:is(.dark *)"),
    rule('.dark\\:data-active\\:text-foreground:is(.dark *):where([data-state="active"]), .dark\\:data-active\\:text-foreground:is(.dark *):where([data-active]:not([data-active="false"]))'),
    { media: { mediaText: "(hover: hover)" }, conditionText: "(hover: hover)", cssRules: [rule(".dark\\:hover\\:text-foreground:is(.dark *):hover")] },
    // Tailwind's /30 nests an @supports for color-mix, which changes only the value.
    { ...rule('.dark\\:data-active\\:bg-input\\/30:is(.dark *):where([data-state="active"])'), cssRules: [{ conditionText: "(color: color-mix(in lab, red, red))", cssRules: [] }] },
  ] }] }];
  const answers: Record<string, (attrs: Record<string, string>) => boolean> = {
    '*:where([data-state="active"])': (a) => a["data-state"] === "active",
    '*:where([data-active]:not([data-active="false"]))': (a) => "data-active" in a && a["data-active"] !== "false",
    "*:hover": () => false,
  };
  const scope = globalThis as Record<string, unknown>;
  const saved = { CSS: scope.CSS, matchMedia: scope.matchMedia };
  scope.CSS = { escape: (t: string) => t.replace(/[:[\]=/.()!\\]/g, "\\$&"), supports: () => true };
  scope.matchMedia = () => ({ matches: true });
  let proto: Record<string, unknown> | undefined;
  try {
    const raw = inFakePage({
      tag: "div", rect: [0, 0, 200, 40],
      kids: [
        { tag: "button", rect: [0, 0, 80, 30], attrs: { class: cls, "data-state": "active" } },
        { tag: "button", rect: [80, 0, 80, 30], attrs: { class: cls, "data-state": "inactive" } },
      ],
    }, (el) => {
      (document as unknown as { styleSheets: unknown }).styleSheets = sheets;
      proto = (scope.HTMLElement as { prototype: Record<string, unknown> }).prototype;
      proto.matches = function (this: { attrs: Record<string, string> }, sel: string) {
        if (!answers[sel]) throw new Error(`unexpected selector ${sel}`);
        return answers[sel](this.attrs);
      };
      return captureTreeInPage(el, TREE_ARGS);
    });
    // No rule says what in-focus means here: left out, for figma code to treat as either.
    assert.deepEqual(raw.root.kids.map((k) => (k as RawTreeElement).states), [
      { "dark:data-active:text-foreground": true, "dark:hover:text-foreground": false, "dark:data-active:bg-input/30": true },
      { "dark:data-active:text-foreground": false, "dark:hover:text-foreground": false, "dark:data-active:bg-input/30": false },
    ]);
    assert.equal(raw.root.states, undefined);
  } finally {
    Object.assign(scope, saved);
    if (proto) delete proto.matches;
  }
});
