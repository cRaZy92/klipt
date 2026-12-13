// Recently deleted: what's in the trash on this PC and on the server, merged into one list (a clip
// deleted everywhere is one row). Pure logic, tested in trash.test.ts; views/Trash.svelte renders it.

import { errorMessage, type ClipView, type TrashedClip, type TrashedUpload } from "./api";
import { matchesSearch, type MediaKind } from "./myClips";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a clip stays in Recently deleted (the same on this PC and on the server). */
export const TRASH_DAYS_MS = 30 * DAY_MS;
/** At this many days left or fewer, "N days left" turns into a warning. */
export const WARN_DAYS = 3;

/** Which rows to show: everything, those on this PC, or those on the server. */
export type TrashPlace = "all" | "pc" | "server";

export interface TrashRow {
  key: string;
  title: string;
  gameName: string | null;
  kind: "clip" | "screenshot";
  durationMs: number | null;
  /** When it was deleted (the later of the two sides). */
  deletedAtMs: number;
  /** When it's removed for good (the earlier of the two sides). */
  purgeAtMs: number;
  local: TrashedClip | null;
  upload: TrashedUpload | null;
}

/** One row per clip: a PC row uploaded as one of `server` is one row with both. Newest first. */
export function mergeTrash(local: TrashedClip[], server: TrashedUpload[]): TrashRow[] {
  const byId = new Map(server.map((u) => [u.id, u]));
  const rows: TrashRow[] = local.map((c) => {
    const upload = c.serverClipId ? byId.get(c.serverClipId) ?? null : null;
    if (upload) byId.delete(upload.id);
    const localPurge = c.deletedAtMs + TRASH_DAYS_MS;
    return {
      key: `local:${c.id}`,
      title: c.title,
      gameName: c.gameName,
      kind: c.kind,
      durationMs: c.kind === "screenshot" ? null : c.durationMs,
      deletedAtMs: upload ? Math.max(c.deletedAtMs, Date.parse(upload.deletedAt)) : c.deletedAtMs,
      purgeAtMs: upload ? Math.min(localPurge, Date.parse(upload.purgeAt)) : localPurge,
      local: c,
      upload,
    };
  });
  for (const u of byId.values()) {
    rows.push({
      key: `server:${u.id}`,
      title: u.title,
      gameName: u.gameName,
      kind: u.kind ?? "clip",
      durationMs: u.kind === "screenshot" ? null : u.durationMs,
      deletedAtMs: Date.parse(u.deletedAt),
      purgeAtMs: Date.parse(u.purgeAt),
      local: null,
      upload: u,
    });
  }
  return rows.sort((a, b) => b.deletedAtMs - a.deletedAtMs || a.key.localeCompare(b.key));
}

/** The rows a place, media and search let through ("PC + server" rows count as both places). */
export function filterTrash(rows: TrashRow[], place: TrashPlace, media: MediaKind, search: string): TrashRow[] {
  return rows.filter(
    (r) =>
      (place === "all" || (place === "pc" ? r.local : r.upload)) &&
      (media === "all" || r.kind === media) &&
      matchesSearch([r.title, r.gameName], search),
  );
}

/** Whole days until `purgeAtMs` (rounded up, never below 0). */
export function daysLeft(purgeAtMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((purgeAtMs - nowMs) / DAY_MS));
}

/**
 * Brings a row back: the server copy first, then the file on this PC, so the restored clip finds its
 * upload again. One side failing doesn't stop the other.
 */
export async function restoreRow(
  row: TrashRow,
  api: { restoreUpload(id: string): Promise<unknown>; restoreClip(id: string): Promise<ClipView | unknown> },
): Promise<{ failed: ("server" | "pc")[]; error: string | null }> {
  const failed: ("server" | "pc")[] = [];
  let error: string | null = null;
  if (row.upload) {
    try {
      await api.restoreUpload(row.upload.id);
    } catch (e) {
      failed.push("server");
      error ??= errorMessage(e);
    }
  }
  if (row.local) {
    try {
      await api.restoreClip(row.local.id);
    } catch (e) {
      failed.push("pc");
      error ??= errorMessage(e);
    }
  }
  return { failed, error };
}

/**
 * Removes a row for good: the side `place` shows ("pc" or "server"), both under "all". Emptying the
 * PC side to free disk space mustn't kill the upload's link. Same failure handling as `restoreRow`.
 */
export async function forgetRow(
  row: TrashRow,
  api: { deleteUploadForever(id: string): Promise<unknown>; deleteClipForever(id: string): Promise<unknown> },
  place: TrashPlace = "all",
): Promise<{ failed: ("server" | "pc")[]; error: string | null }> {
  const failed: ("server" | "pc")[] = [];
  let error: string | null = null;
  for (const [side, run] of [
    ["server", row.upload && place !== "pc" ? () => api.deleteUploadForever(row.upload!.id) : null],
    ["pc", row.local && place !== "server" ? () => api.deleteClipForever(row.local!.id) : null],
  ] as const) {
    if (!run) continue;
    try {
      await run();
    } catch (e) {
      failed.push(side);
      error ??= errorMessage(e);
    }
  }
  return { failed, error };
}
