// The editor's input display: the same sizes, clamping and timing as the export
// (src-tauri/src/inputs/layout.rs and ass.rs), so the preview shows what uploads show.
import type { InputDisplay, InputLayout, KeyBox, Press } from "./api";

/** A held key's colour: fixed, like the export's (ass.rs), so the preview matches the upload
 * whatever accent the user picked. Unheld keys are see-through dark with a light outline. */
export const LIT_COLOUR = "#7c5cff";
export const DARK_FILL = "rgba(0, 0, 0, 0.62)";
export const DARK_EDGE = "rgba(255, 255, 255, 0.69)";

/** Where a new display starts: bottom left, medium. */
export const DEFAULT_DISPLAY: InputDisplay = { on: true, x: 0.15, y: 0.8, size: "m", offsetMs: 0 };
export const NUDGE_STEP_MS = 10;
export const MAX_OFFSET_MS = 500;

/** One key unit in pixels on a frame `frameH` tall. */
export function keyPx(size: InputDisplay["size"], frameH: number): number {
  return { s: 0.025, m: 0.035, l: 0.05 }[size] * frameH;
}

/** The display's centre moved so all of it stays inside the frame (centred when it's bigger). */
export function clampDisplay(d: InputDisplay, layout: InputLayout, frame: { width: number; height: number }): { x: number; y: number } {
  const unit = keyPx(d.size, frame.height);
  const clamp = (c: number, half: number, size: number) => {
    if (size <= 0) return 0.5;
    const lo = half / size;
    const hi = 1 - half / size;
    return lo > hi ? 0.5 : Math.min(hi, Math.max(lo, c));
  };
  return { x: clamp(d.x, (layout.width * unit) / 2, frame.width), y: clamp(d.y, (layout.height * unit) / 2, frame.height) };
}

/** The keys held at `ms` (ms into the file), with the presses moved by `offsetMs`. */
export function litAt(presses: Press[], ms: number, offsetMs: number): Set<string> {
  const lit = new Set<string>();
  for (const p of presses) {
    if (ms >= p.startMs + offsetMs && ms < p.endMs + offsetMs) lit.add(p.key);
  }
  return lit;
}

/** The display with its presses moved `steps` × 10 ms later (negative: earlier), up to ±500 ms. */
export function nudge(d: InputDisplay, steps: number): InputDisplay {
  const offsetMs = Math.max(-MAX_OFFSET_MS, Math.min(MAX_OFFSET_MS, d.offsetMs + steps * NUDGE_STEP_MS));
  return { ...d, offsetMs };
}

/** An arrow's triangle in a 1 × 1 box, as SVG points (the same as the export's). */
export function arrowPoints(arrow: NonNullable<KeyBox["arrow"]>): string {
  const pts = {
    up: [[0.5, 0.3], [0.72, 0.68], [0.28, 0.68]],
    down: [[0.5, 0.7], [0.28, 0.32], [0.72, 0.32]],
    left: [[0.3, 0.5], [0.68, 0.28], [0.68, 0.72]],
    right: [[0.7, 0.5], [0.32, 0.28], [0.32, 0.72]],
  }[arrow];
  return pts.map(([x, y]) => `${x},${y}`).join(" ");
}

/** Noto Sans Bold's Windows line height (usWinAscent + usWinDescent) in em: libass sizes \fs by it
 * (like VSFilter), CSS's font-size is the em. Measured: preview and export letters match. */
const LINE_HEIGHT_EM = 1.519;

/** A label's CSS font size in px, smaller for long names so it fits: the export's size (ass.rs). */
export function labelPx(label: string, unit: number, boxWidthPx: number): number {
  const chars = Math.max(1, [...label].length);
  return Math.max(1, Math.min(unit * 0.45, (boxWidthPx * 0.85) / (chars * 0.62))) / LINE_HEIGHT_EM;
}

/** A box's corners as CSS `border-radius` for a key `unit` px wide (the export draws the same). */
export function cornerRadius(radii: KeyBox["radii"], unit: number): string {
  return radii.map((r) => `${Math.round(r * unit * 100) / 100}px`).join(" ");
}
