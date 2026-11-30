// The picture quality of an exported copy. Only the video changes: the sound is the same in all.

export type ExportQuality = "original" | "high" | "normal" | "low";

export const EXPORT_QUALITIES: { value: ExportQuality; label: string; detail: string }[] = [
  { value: "original", label: "Original", detail: "The picture as recorded, not re-encoded unless your edits need it. Biggest file." },
  { value: "high", label: "High", detail: "Up to 1440p at the clip's frame rate. Looks almost the same, noticeably smaller." },
  { value: "normal", label: "Normal", detail: "Up to 1080p, 60 fps. Good for sharing, a fraction of the size." },
  { value: "low", label: "Low", detail: "720p, 30 fps. Small enough for chat apps with tight upload limits." },
];

const KEY = "klipt.exportQuality";

/** The quality picked last time (just a convenience: missing storage gives Original). */
export function loadExportQuality(): ExportQuality {
  try {
    const saved = localStorage.getItem(KEY);
    return EXPORT_QUALITIES.some((q) => q.value === saved) ? (saved as ExportQuality) : "original";
  } catch {
    return "original";
  }
}

export function saveExportQuality(quality: ExportQuality): void {
  try {
    localStorage.setItem(KEY, quality);
  } catch {
    // Storage blocked: the next export starts at Original.
  }
}
