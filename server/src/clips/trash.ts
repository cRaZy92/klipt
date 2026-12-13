import { and, desc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Clip } from '@klipt/shared';
import { requireUser } from '../auth/plugin.js';
import { clips } from '../db/schema.js';
import { getClip, type ClipRow } from './repo.js';
import { removeClip, toClip } from './routes.js';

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

/** A clip in Recently deleted, as `GET /api/me/trash` lists it. */
export type TrashedClip = Clip & { deletedAt: string; purgeAt: string };

const ownTrash = (userId: string) => and(eq(clips.userId, userId), isNotNull(clips.deletedAt));

/** Your Recently deleted, the most recently deleted first. */
export async function listTrash(db: Db, userId: string, baseUrl: string): Promise<TrashedClip[]> {
  const ids = await db.select({ id: clips.id }).from(clips).where(ownTrash(userId)).orderBy(desc(clips.deletedAt), desc(clips.id));
  const found = await Promise.all(ids.map((r) => getClip(db, r.id, userId, null, { includeDeleted: true })));
  return found
    .filter((f) => f?.clip.deletedAt)
    .map((f) => ({ ...toClip(f!, baseUrl), deletedAt: f!.clip.deletedAt!.toISOString(), purgeAt: purgeAt(f!.clip.deletedAt!).toISOString() }));
}

/** How many clips are in your Recently deleted. */
export async function trashCount(db: Db, userId: string): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(clips).where(ownTrash(userId));
  return Number(row?.n ?? 0);
}

/** Whole days until `purge` (rounded up, never below 0): "N days left". */
export function daysLeft(purge: Date, now: Date): number {
  return Math.max(0, Math.ceil((purge.getTime() - now.getTime()) / DAY_MS));
}

/** Removes every clip deleted more than TRASH_DAYS before `now`, files included. Returns how many. */
export async function purgeTrash(app: FastifyInstance, now: Date): Promise<number> {
  const due = await app.db
    .select()
    .from(clips)
    .where(and(isNotNull(clips.deletedAt), lt(clips.deletedAt, new Date(now.getTime() - TRASH_DAYS * DAY_MS))));
  // One at a time: each removes its files.
  for (const clip of due) await removeClip(app, clip);
  return due.length;
}

/** Your Recently deleted: restore one, list them, empty it (deleting one forever is `DELETE /api/clips/:id?forever=1`). */
export async function trashRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;
  const idParam = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{12}$/) });

  app.get('/api/me/trash', { preHandler: requireUser }, async (req) => ({ items: await listTrash(db, req.user!.id, config.baseUrl) }));

  app.post('/api/clips/:id/restore', { preHandler: requireUser }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    const found = p.success ? await getClip(db, p.data.id, req.user!.id, null, { includeDeleted: true }) : null;
    if (!found || found.clip.userId !== req.user!.id || !found.clip.deletedAt) return reply.code(404).send({ error: 'not_found' });
    await restoreClip(app, found.clip);
    return toClip((await getClip(db, found.clip.id, req.user!.id))!, config.baseUrl);
  });

  app.delete('/api/me/trash', { preHandler: requireUser }, async (req) => {
    const rows = await db.select().from(clips).where(ownTrash(req.user!.id));
    for (const clip of rows) await removeClip(app, clip);
    return { removed: rows.length };
  });
}
