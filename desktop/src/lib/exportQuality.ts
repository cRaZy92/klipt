// The picture quality of an exported copy. Only the video changes: the sound is the same in all.

import { t } from "./i18n.svelte";

export type ExportQuality = "original" | "high" | "normal" | "low";


const quality = (value: ExportQuality) => ({
  value,
  get label() {
    return t(`exportQuality.${value}` as const);
  },
  get detail() {
    return t(`exportQuality.${value}Detail` as const);
  },
});

/** Labels are getters, read in the current language where they're shown. */
export const EXPORT_QUALITIES: { value: ExportQuality; label: string; detail: string }[] = [
  quality("original"),
  quality("high"),
  quality("normal"),
  quality("low"),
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
