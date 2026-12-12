import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { clips } from '../db/schema.js';
import type { ClipRow } from './repo.js';

/** How long a deleted clip stays in its owner's Recently deleted before it's removed for good. */
export const TRASH_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** When a clip deleted at `deletedAt` is removed for good. */
export function purgeAt(deletedAt: Date): Date {
  return new Date(deletedAt.getTime() + TRASH_DAYS * DAY_MS);
}

/**
 * Moves a clip to its owner's Recently deleted: gone for everyone at once (lists, pages, media),
 * files and related rows kept so Restore brings it back as it was. A compression in progress stops
 * and waits in the queue. Already in the trash: nothing changes.
 */
export async function trashClip(app: FastifyInstance, clip: ClipRow): Promise<void> {
  await app.db.update(clips).set({ deletedAt: new Date() }).where(and(eq(clips.id, clip.id), isNull(clips.deletedAt)));
  app.hiddenClips.setTrashed(clip.id, true);
  app.transcoder.cancel(clip.id);
  await app.db.update(clips).set({ transcodeState: 'queued', transcodeStartedAt: null }).where(and(eq(clips.id, clip.id), eq(clips.transcodeState, 'running')));
}

/** Brings a clip back from Recently deleted, with the same link; a cut-off compression resumes. */
export async function restoreClip(app: FastifyInstance, clip: ClipRow): Promise<void> {
  await app.db.update(clips).set({ deletedAt: null }).where(eq(clips.id, clip.id));
  app.hiddenClips.setTrashed(clip.id, false);
  app.transcoder.kick();
}
