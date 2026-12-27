// The editor's layout preferences, kept on this PC: whether its advanced features show, and how
// much of the editor's height the timeline may take (the divider between it and the preview).

const ADVANCED_KEY = "klipt.editorAdvanced";
const SHARE_KEY = "klipt.editorTimelineShare";
const HINTS_KEY = "klipt.editorHints";

/** How much of the editor's height the timeline takes at most, until the divider is dragged. */
export const DEFAULT_TIMELINE_SHARE = 0.42;
export const MIN_TIMELINE_SHARE = 0.2;
export const MAX_TIMELINE_SHARE = 0.75;
/** The preview never gets smaller than this (px), however many tracks the clip has. */
export const MIN_STAGE_PX = 200;
/** The timeline never gets smaller than this (px): the controls and a lane or two. */
export const MIN_TIMELINE_PX = 170;

export function clampShare(share: number): number {
  if (!Number.isFinite(share)) return DEFAULT_TIMELINE_SHARE;
  return Math.min(MAX_TIMELINE_SHARE, Math.max(MIN_TIMELINE_SHARE, share));
}

/**
 * The timeline's maximum height (px) in an editor `heightPx` tall at `share`: what is left above
 * it (`chromePx`: the header and gaps) keeps MIN_STAGE_PX for the preview, and it never goes
 * below MIN_TIMELINE_PX. Its lanes scroll when they don't fit.
 */
export function timelineMaxPx(heightPx: number, share: number, chromePx = 90): number {
  if (!(heightPx > 0)) return 10_000;
  const wanted = heightPx * clampShare(share);
  const room = heightPx - chromePx - MIN_STAGE_PX;
  return Math.round(Math.max(MIN_TIMELINE_PX, Math.min(wanted, room)));
}

/** The advanced features (zoom, subtitles, blur, input display, parts of a track): off at first. */
export function loadAdvanced(): boolean {
  try {
    return localStorage.getItem(ADVANCED_KEY) === "1";
  } catch {
    return false;
  }
}

/** What a clip's edits use of the advanced features (the rest are trim, split and volume). */
export interface AdvancedEdits {
  zoomRanges?: unknown[] | null;
  blurRanges?: unknown[] | null;
  subtitles?: unknown[] | null;
  audioRanges?: unknown[] | null;
  inputDisplay?: { on: boolean } | null;
  blurVideo?: boolean | null;
  effects?: unknown[] | null;
}

/** The clip already uses an advanced feature: the editor opens with them shown. */
export function usesAdvanced(c: AdvancedEdits): boolean {
  return (
    (c.zoomRanges?.length ?? 0) > 0 ||
    (c.blurRanges?.length ?? 0) > 0 ||
    (c.subtitles?.length ?? 0) > 0 ||
    (c.audioRanges?.length ?? 0) > 0 ||
    c.inputDisplay?.on === true ||
    (c.effects?.length ?? 0) > 0 ||
    c.blurVideo === true
  );
}

export function saveAdvanced(on: boolean): void {
  try {
    localStorage.setItem(ADVANCED_KEY, on ? "1" : "0");
  } catch {
    // Storage blocked: the switch is back off next time.
  }
}

export function loadTimelineShare(): number {
  try {
    const saved = localStorage.getItem(SHARE_KEY);
    return saved === null ? DEFAULT_TIMELINE_SHARE : clampShare(Number(saved));
  } catch {
    return DEFAULT_TIMELINE_SHARE;
  }
}

export function saveTimelineShare(share: number): void {
  try {
    localStorage.setItem(SHARE_KEY, String(clampShare(share)));
  } catch {
    // Storage blocked: the divider is back at its default next time.
  }
}

/** Whether the keyboard shortcuts show under the timeline: hidden at first. */
export function loadHints(): boolean {
  try {
    return localStorage.getItem(HINTS_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveHints(on: boolean): void {
  try {
    localStorage.setItem(HINTS_KEY, on ? "1" : "0");
  } catch {
    // Storage blocked: the shortcuts are hidden again next time.
  }
}
