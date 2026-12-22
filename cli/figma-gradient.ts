// A CSS linear gradient as Figma can draw it: its angle, and its stops where
// and in the colors Figma needs them to paint what the browser does.
//
// The build (figma-map.ts) sets these stops and verify (verify-tree.ts)
// expects them, both from here, so a gradient built as this says is never
// drift.

import { splitTopLevel } from "./snap-normalize.js";

/** A stop: its position, 0-1 along the gradient's line, and its color, `#rrggbbaa`. */
export type GradientStop = [at: number, color: string];

export interface LinearGradient {
  /** CSS's angle in degrees, 0 up and 90 right, unrounded. */
  angle: number;
  /** The line's length in px, as CSS makes it: the box's extent along the angle. */
  length: number;
  /** At least two, in order, each within the line. */
  stops: GradientStop[];
}

/** Color spaces blended around the hue wheel, whose colors between two stops Figma's sRGB blend is nothing like. */
const HUE_SPACES = new Set(["hsl", "hwb", "lch", "oklch"]);

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa` as `#rrggbbaa`. */
function longHex(hex: string): string {
  const d = hex.slice(1);
  const full = d.length <= 4 ? [...d].map((c) => c + c).join("") : d;
  return `#${full.length === 6 ? `${full}ff` : full}`;
}

/** Degrees from a CSS angle, or null for something else. */
function angleOf(text: string): number | null {
  const m = /^(-?[\d.]+)(deg|turn|rad|grad)$/.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === "deg" ? n : m[2] === "turn" ? n * 360 : m[2] === "rad" ? (n * 180) / Math.PI : n * 0.9;
}

/** Degrees from a CSS `to <side or corner>` on a w by h box, or null for something else. */
function sideOf(text: string, w: number, h: number): number | null {
  const to = /^to\s+(.+)$/.exec(text);
  if (!to) return null;
  const words = to[1].split(/\s+/);
  const x = words.includes("left") ? -1 : words.includes("right") ? 1 : 0;
  const y = words.includes("top") ? -1 : words.includes("bottom") ? 1 : 0;
  if (!x || !y) return x > 0 ? 90 : x < 0 ? 270 : y < 0 ? 0 : 180;
  // Toward a corner: perpendicular to the diagonal through the other two.
  const a = (Math.atan2(h, w) * 180) / Math.PI;
  return y < 0 ? (x > 0 ? a : 360 - a) : x > 0 ? 180 - a : 180 + a;
}

/**
 * A CSS `linear-gradient(...)` of hex stops on a w by h box, or null when it
 * isn't one Figma can draw. `written` keeps each transparent stop as CSS
 * has it, as builds before resolveClear did.
 *
 * Chromium keeps the color space of a gradient between sRGB colors, `to
 * right in oklab` for Tailwind v4's `bg-linear-to-r`, and drops it for any
 * other's. Figma blends in sRGB alone, so either is blended there, but for
 * a space of hues, which goes unbuilt.
 */
export function linearGradientOf(layer: string, w: number, h: number, written = false): LinearGradient | null {
  const m = /^linear-gradient\((.*)\)$/i.exec(layer.trim());
  if (!m) return null;
  const args = splitTopLevel(m[1]).map((a) => a.trim());
  let first = (args[0] ?? "").toLowerCase();
  const space = /(?:^|\s+)in\s+([a-z\d-]+)(\s.*)?$/.exec(first);
  if (space) {
    // What follows a space is a hue method, `longer hue`.
    if (space[2] || HUE_SPACES.has(space[1])) return null;
    first = first.slice(0, space.index);
  }
  const given = angleOf(first) ?? sideOf(first, w, h);
  if (given !== null || (space && !first)) args.shift();
  const angle = given ?? 180;
  const rad = (angle * Math.PI) / 180;
  const length = Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad)) || 1;

  const stops: { at: number | null; color: string }[] = [];
  for (const arg of args) {
    const s = /^(#[\da-f]{3,8})((?:\s+-?[\d.]+(?:%|px)?){0,2})$/i.exec(arg);
    if (!s) return null;
    // A stop at two positions is two of its color.
    const positions = s[2].trim() ? s[2].trim().split(/\s+/) : [null];
    for (const p of positions) {
      const at = p === null ? null : p.endsWith("px") ? parseFloat(p) / length : parseFloat(p) / 100;
      stops.push({ at, color: longHex(s[1].toLowerCase()) });
    }
  }
  if (stops.length < 2) return null;
  const placed = within(place(stops));
  return { angle, length, stops: written ? placed : resolveClear(placed) };
}

/**
 * The stops at the positions CSS gives them: the first at 0 and the last at
 * 1 where they have none, each no earlier than the one before (`red 50%,
 * blue 0` is a hard edge at 50%), then those without one spread evenly
 * between their neighbors.
 */
function place(stops: { at: number | null; color: string }[]): GradientStop[] {
  const at = stops.map((s) => s.at);
  at[0] ??= 0;
  at[at.length - 1] ??= 1;
  let last = -Infinity;
  for (let i = 0; i < at.length; i++) if (at[i] !== null) last = at[i] = Math.max(at[i]!, last);
  for (let i = 1; i < at.length; i++) {
    if (at[i] !== null) continue;
    let j = i;
    while (at[j] === null) j++;
    const from = at[i - 1]!;
    for (let k = i; k < j; k++) at[k] = from + ((at[j]! - from) * (k - i + 1)) / (j - i + 1);
  }
  // Rounded before `within` asks which are past an end, so that px that
  // come to the line's length, but for a float's last digit, are at it.
  return stops.map((s, i) => [round3(at[i]!) || 0, s.color]);
}

/**
 * The stops from 0 to 1 alone, which are all Figma takes: where the
 * gradient runs past an end, that end gets the color the browser shows there.
 */
function within(stops: GradientStop[]): GradientStop[] {
  const inside = stops.filter(([at]) => at >= 0 && at <= 1);
  if (stops[0][0] < 0 && inside[0]?.[0] !== 0) inside.unshift([0, colorAt(stops, 0)]);
  if (stops[stops.length - 1][0] > 1 && inside[inside.length - 1]?.[0] !== 1) inside.push([1, colorAt(stops, 1)]);
  // Every other stop past the same end: one color, which Figma still takes two stops for.
  return inside.length === 1 ? [[0, inside[0][1]], [1, inside[0][1]]] : inside;
}

/** The color of `stops` at a position none of them is at, blended premultiplied by alpha, as the browser does. */
function colorAt(stops: GradientStop[], x: number): string {
  const next = stops.findIndex(([at]) => at > x);
  if (next <= 0) return stops[next < 0 ? stops.length - 1 : 0][1];
  const [[from, a], [to, b]] = [stops[next - 1], stops[next]];
  const t = (x - from) / (to - from);
  const bytes = (hex: string) => [1, 3, 5, 7].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [p, q] = [bytes(a), bytes(b)];
  const alpha = p[3] * (1 - t) + q[3] * t;
  const mix = p.map((c, i) => (i === 3 ? alpha : alpha && (c * p[3] * (1 - t) + q[i] * q[3] * t) / alpha));
  return `#${mix.map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The stops with each transparent one in its neighbor's color. The browser
 * blends colors premultiplied by alpha, so a transparent stop's own never
 * shows; Figma blends them as they are, so white to `transparent`,
 * #00000000, would fade through gray. Between two colors it is two stops
 * at one place, one for each fade; of several in a row, the first ends the
 * fade before them and the rest begin the one after.
 */
function resolveClear(stops: GradientStop[]): GradientStop[] {
  const clear = (s: GradientStop) => s[1].endsWith("00");
  const out: GradientStop[] = [];
  for (let i = 0; i < stops.length; i++) {
    if (!clear(stops[i])) {
      out.push(stops[i]);
      continue;
    }
    const before = i ? stops[i - 1] : undefined;
    let j = i;
    while (j < stops.length && clear(stops[j])) j++;
    const run = stops.slice(i, j);
    const after = stops[j];
    const as = (at: number, neighbor: GradientStop): GradientStop => [at, `${neighbor[1].slice(0, 7)}00`];
    if (!before && !after) return stops;
    if (before && after && run.length === 1 && before[1].slice(0, 7) !== after[1].slice(0, 7)) out.push(as(run[0][0], before), as(run[0][0], after));
    else run.forEach(([at], k) => out.push(as(at, before && (k === 0 || !after) ? before : after)));
    i = j - 1;
  }
  return out;
}
