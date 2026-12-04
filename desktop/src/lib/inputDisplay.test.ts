import { describe, expect, it } from "vitest";
import { clampDisplay, cornerRadius, labelPx, DEFAULT_DISPLAY, keyPx, litAt, nudge } from "./inputDisplay";
import type { InputDisplay, InputLayout, Press } from "./api";

const layout: InputLayout = {
  keys: [
    { key: "W", label: "W", arrow: null, x: 0.75, y: 0, w: 0.9, h: 0.9, radii: [0, 0, 0, 0] },
    { key: "A", label: "A", arrow: null, x: 0, y: 1, w: 0.9, h: 0.9, radii: [0, 0, 0, 0] },
    { key: "D", label: "D", arrow: null, x: 2, y: 1, w: 0.9, h: 0.9, radii: [0, 0, 0, 0] },
  ],
  width: 2.9,
  height: 1.9,
};

describe("litAt", () => {
  const presses: Press[] = [{ key: "W", startMs: 1000, endMs: 1300 }];
  it("lights a key while it's held, moved by the nudge", () => {
    expect(litAt(presses, 1100, 0).has("W")).toBe(true);
    expect(litAt(presses, 1300, 0).has("W")).toBe(false);
    expect(litAt(presses, 1350, 100).has("W")).toBe(true);
    expect(litAt(presses, 1450, 100).has("W")).toBe(false);
    expect(litAt(presses, 950, -100).has("W")).toBe(true);
  });
});

describe("keyPx", () => {
  it("matches the export's sizes (src-tauri/src/inputs/layout.rs)", () => {
    expect(keyPx("s", 1000)).toBeCloseTo(25);
    expect(keyPx("m", 1000)).toBeCloseTo(35);
    expect(keyPx("l", 1000)).toBeCloseTo(50);
  });
});

describe("clampDisplay", () => {
  it("keeps L inside the frame", () => {
    const d: InputDisplay = { ...DEFAULT_DISPLAY, x: 0.99, y: 0.01, size: "l" };
    const { x, y } = clampDisplay(d, layout, { width: 1920, height: 1080 });
    const unit = keyPx("l", 1080);
    expect(x * 1920 + (layout.width * unit) / 2).toBeLessThanOrEqual(1920 + 1e-6);
    expect(y * 1080 - (layout.height * unit) / 2).toBeGreaterThanOrEqual(-1e-6);
    expect(clampDisplay({ ...d, x: 0.5, y: 0.5 }, layout, { width: 1920, height: 1080 })).toEqual({ x: 0.5, y: 0.5 });
  });
});

describe("cornerRadius", () => {
  it("turns the layout's radii into CSS, in pixels", () => {
    expect(cornerRadius([0.6, 0.08, 0.08, 0.25], 40)).toBe("24px 3.2px 3.2px 10px");
    expect(cornerRadius([0, 0, 0, 0], 40)).toBe("0px 0px 0px 0px");
  });
});

describe("labelPx", () => {
  it("is the export's text size: libass sizes by line height, CSS by em (Noto Sans Bold: 1.519 em)", () => {
    // ass.rs: min(unit × 0.45, box × 0.85 / (chars × 0.62)) as \fs.
    expect(labelPx("W", 40, 36)).toBeCloseTo(18 / 1.519, 2);
    expect(labelPx("LMB", 40, 40)).toBeCloseTo(Math.min(18, (40 * 0.85) / (3 * 0.62)) / 1.519, 2);
  });
});

describe("nudge", () => {
  it("moves 10 ms a step and stops at ±500", () => {
    expect(nudge(DEFAULT_DISPLAY, 1).offsetMs).toBe(10);
    expect(nudge({ ...DEFAULT_DISPLAY, offsetMs: 490 }, 3).offsetMs).toBe(500);
    expect(nudge({ ...DEFAULT_DISPLAY, offsetMs: -500 }, -1).offsetMs).toBe(-500);
  });
});
