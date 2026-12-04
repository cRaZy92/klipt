// Settings form helpers. `validateSettings` mirrors `Settings::validate` in `settings.rs`
// (same checks, order and messages); the core stays the authority and validates again on save.

import { t, type Key } from "./i18n.svelte";
import type { FieldError, InputCaptureStatus, Quality, Settings } from "./api";

export const BUFFER_SECONDS_MIN = 10;
export const BUFFER_SECONDS_MAX = 600;
export const BITRATE_KBPS_MIN = 2000;
export const BITRATE_KBPS_MAX = 80000;
export const FPS_CHOICES = [30, 60] as const;
export const CLEANUP_DAYS_MIN = 1;
export const CLEANUP_DAYS_MAX = 365;
export const EDITOR_CACHE_GB_MIN = 0.5;
export const EDITOR_CACHE_GB_MAX = 100;

/** The bitrate each quality preset stands for (`Quality::preset_kbps`). */
export const PRESET_KBPS: Record<Exclude<Quality, "custom">, number> = {
  low: 8000,
  medium: 14000,
  high: 20000,
};

/** The video bitrate the settings record with. */
export function bitrateKbps(s: Pick<Settings, "quality" | "customBitrateKbps">): number {
  return s.quality === "custom" ? s.customBitrateKbps : PRESET_KBPS[s.quality];
}

/** RAM the replay buffer needs: kbps × seconds / 8 → kB → MB, rounded. */
export function estimateRamMb(kbps: number, seconds: number): number {
  return Math.round((kbps * seconds) / 8 / 1000);
}

const inRange = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

export function validateSettings(s: Settings): FieldError[] {
  const errors: FieldError[] = [];
  const fail = (field: string, message: string) => errors.push({ field, message });
  if (s.bufferLocation === "disk") fail("bufferLocation", t("settings.err.disk"));
  if (!(FPS_CHOICES as readonly number[]).includes(s.fps)) fail("fps", t("settings.err.fps"));
  // Only Custom uses (and shows) the bitrate field; a stale value there must not block saving.
  if (s.quality === "custom" && !inRange(s.customBitrateKbps, BITRATE_KBPS_MIN, BITRATE_KBPS_MAX)) {
    fail("customBitrateKbps", t("settings.err.bitrate"));
  }
  if (!inRange(s.bufferSeconds, BUFFER_SECONDS_MIN, BUFFER_SECONDS_MAX)) {
    fail("bufferSeconds", t("settings.err.bufferSeconds"));
  }
  if (!s.hotkey.trim()) fail("hotkey", t("settings.err.hotkey"));
  if (s.screenshotHotkey && s.screenshotHotkey === s.hotkey) {
    fail("screenshotHotkey", t("settings.err.sameAsSave"));
  }
  if (s.recordHotkey && s.recordHotkey === s.hotkey) {
    fail("recordHotkey", t("settings.err.sameAsSave"));
  } else if (s.recordHotkey && s.recordHotkey === s.screenshotHotkey) {
    fail("recordHotkey", t("settings.err.sameAsScreenshot"));
  }
  if (!s.outputDir) fail("outputDir", t("settings.err.outputDir"));
  const badApp = (a: string) => !a.trim() || a.length > 64 || /[|:]/.test(a) || a.trim() !== a;
  if (s.voiceApps.length > 10 || s.voiceApps.some(badApp)) fail("voiceApps", t("settings.err.voiceApps"));
  if (!inRange(s.cleanupDays, CLEANUP_DAYS_MIN, CLEANUP_DAYS_MAX)) fail("cleanupDays", t("settings.err.cleanupDays"));
  if (s.cleanupEnabled && !(s.cleanupLocal || s.cleanupUploaded || s.cleanupFavorites)) {
    fail("cleanupKinds", t("settings.err.cleanupKinds"));
  }
  if (!(s.editorCacheGb >= EDITOR_CACHE_GB_MIN && s.editorCacheGb <= EDITOR_CACHE_GB_MAX)) {
    fail("editorCacheGb", t("settings.err.editorCache"));
  }
  return errors;
}

/** Errors about several settings at once, by the settings they're about. */
const ERROR_SOURCES: Record<string, (keyof Settings)[]> = {
  cleanupKinds: ["cleanupEnabled", "cleanupLocal", "cleanupUploaded", "cleanupFavorites"],
};

/** Whether the error on `field`, found in `then`, still shows in `draft`: it hides once its setting is edited. */
export function errorStillShowing(field: string, draft: Settings, then: Settings): boolean {
  const sources = ERROR_SOURCES[field] ?? [field as keyof Settings];
  return sources.every((key) => draft[key] === then[key]);
}

/** "discord, Vesktop," → ["discord", "Vesktop"]. */
export function parseAppList(text: string): string[] {
  return text
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
}

/** True when both hold the same values (for the unsaved-changes guard). */
export function sameSettings(a: Settings, b: Settings): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof Settings)[]);
  // Arrays (voice apps) compare by content.
  return [...keys].every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

/** The command that lets Klipt read the keyboard on Linux (then log out and back in). */
export const INPUT_GROUP_COMMAND = "sudo usermod -aG input $USER";

/** The line under the input display switch: what capture is doing, and on Linux without access
 * the command to run. None while the switch is off. */
export function inputCaptureLine(status: InputCaptureStatus): { key: Key; command: string | null } | null {
  switch (status) {
    case "working":
      return { key: "settings.recording.inputsWorking", command: null };
    case "waiting":
      return { key: "settings.recording.inputsWaiting", command: null };
    case "noAccess":
      return { key: "settings.recording.inputsNoAccess", command: INPUT_GROUP_COMMAND };
    default:
      return null;
  }
}
