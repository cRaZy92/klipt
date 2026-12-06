import { describe, expect, it } from "vitest";
import { clampShare, DEFAULT_TIMELINE_SHARE, MIN_TIMELINE_PX, timelineMaxPx, usesAdvanced } from "./editorLayout";

describe("clampShare", () => {
  it("keeps the timeline's share between a fifth and three quarters", () => {
    expect(clampShare(0.05)).toBe(0.2);
    expect(clampShare(0.5)).toBe(0.5);
    expect(clampShare(0.9)).toBe(0.75);
    expect(clampShare(Number.NaN)).toBe(DEFAULT_TIMELINE_SHARE);
  });
});

describe("timelineMaxPx", () => {
  it("gives the timeline its share of the editor", () => {
    expect(timelineMaxPx(1000, 0.4)).toBe(400);
  });

  it("leaves the preview its minimum, and keeps the timeline usable", () => {
    // 600 − 90 (header) − 200 (preview) = 310 at most.
    expect(timelineMaxPx(600, 0.75)).toBe(310);
    expect(timelineMaxPx(300, 0.75)).toBe(MIN_TIMELINE_PX);
  });

  it("doesn't limit it before the editor is measured", () => {
    expect(timelineMaxPx(0, 0.4)).toBe(10_000);
  });
});

describe("usesAdvanced", () => {
  it("is off for a clip that is only trimmed, split and turned up or down", () => {
    expect(usesAdvanced({})).toBe(false);
    expect(usesAdvanced({ zoomRanges: [], blurRanges: [], subtitles: [], audioRanges: [], inputDisplay: null })).toBe(false);
    expect(usesAdvanced({ inputDisplay: { on: false }, blurVideo: false })).toBe(false);
  });

  it("is on when the clip has any advanced edit", () => {
    expect(usesAdvanced({ zoomRanges: [{}] })).toBe(true);
    expect(usesAdvanced({ blurRanges: [{}] })).toBe(true);
    expect(usesAdvanced({ subtitles: [{}] })).toBe(true);
    expect(usesAdvanced({ audioRanges: [{}] })).toBe(true);
    expect(usesAdvanced({ inputDisplay: { on: true } })).toBe(true);
    expect(usesAdvanced({ blurVideo: true })).toBe(true);
  });
});
