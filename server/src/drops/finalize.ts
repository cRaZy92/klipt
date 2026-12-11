import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { DropUploadState, DropUploadStatus } from '@klipt/shared';
import { clips, dropLinks, dropUploads, users } from '../db/schema.js';
import { createEmbed, EMBED_THREADS, EMBED_VERSION, embedPlan } from '../clips/embed.js';
import { embedFileName } from '../clips/files.js';
import { newClipId } from '../clips/ids.js';
import { isPlayable, makeThumbnail, MediaError, probeImage, probeVideo, remuxFaststart, type VideoInfo } from '../clips/media.js';
import { addBigUpload } from '../safety/moderation.js';
import { isUploadComplete, removeUpload, tusFilePath } from '../uploads/tus.js';
import type { DropUploadRow } from './repo.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** Converts dropped videos that don't play as they are (see `drops/converter.ts`). */
    dropConverter?: { kick(): void; stop(): Promise<void>; idle(): Promise<void> };
  }
}

export const COULD_NOT_READ = "Klipt couldn't read this video. Try another file or export it as MP4.";
export const VIDEOS_ONLY = 'Drop links take videos only.';

/** Where a video waiting for conversion is kept (out of the tus folder, whose cleanup is daily). */
export const dropsDir = (dataDir: string) => join(dataDir, 'drops');
export const dropSourcePath = (dataDir: string, uploadId: string) => join(dropsDir(dataDir), `${uploadId}.src`);

export class UploadIncompleteError extends Error {}
/** The upload stopped being stored or converted meanwhile: its clip isn't kept. */
class UploadGoneError extends Error {}

/**
 * Stores a playable video as clip `id`: `<id>.mp4` (faststart), `<id>.jpg` (1 s in) and, for a
 * short one, its Discord copy now (a long one's is left to the embed backfill).
 */
export async function storeDropVideo(
  app: FastifyInstance,
  opts: { id: string; source: string; log: FastifyBaseLogger },
): Promise<{ info: VideoInfo; sizeBytes: number; embedMade: boolean; embedPending: boolean }> {
  const clipsDir = join(app.config.dataDir, 'clips');
  await mkdir(clipsDir, { recursive: true });
  const { id, source } = opts;
  const tmpVideo = join(clipsDir, `.${id}.mp4.tmp`);
  const tmpThumb = join(clipsDir, `.${id}.jpg.tmp`);
  try {
    const info = await probeVideo(source);
    await remuxFaststart(source, tmpVideo);
    await makeThumbnail(tmpVideo, tmpThumb, info.durationMs);
    const sizeBytes = (await stat(tmpVideo)).size;
    const plan = embedPlan(info);
    let embedMade = false;
    if (plan && !plan.background) {
      embedMade = await createEmbed({ clipsDir, clip: { id, ...info }, source: tmpVideo, threads: EMBED_THREADS, log: opts.log });
    }
    const embedPending = !!plan?.background && !!app.embedBackfill;
    await rename(tmpVideo, join(clipsDir, `${id}.mp4`));
    await rename(tmpThumb, join(clipsDir, `${id}.jpg`));
    return { info, sizeBytes, embedMade, embedPending };
  } catch (err) {
    await Promise.all([tmpVideo, tmpThumb, join(clipsDir, `${id}.mp4`), join(clipsDir, `${id}.jpg`), join(clipsDir, embedFileName(id))].map((p) => rm(p, { force: true })));
    throw err;
  }
}

/**
 * Makes the visitor clip for a drop upload, counts it on its link and marks the upload ready, in
 * one step. Null when the upload is gone meanwhile (its link or maker was deleted).
 */
export async function insertVisitorClip(
  app: FastifyInstance,
  upload: DropUploadRow,
  stored: { id: string; info: VideoInfo; sizeBytes: number; embedMade: boolean; embedPending: boolean; converted: boolean },
): Promise<typeof clips.$inferSelect | null> {
  const { db, config } = app;
  const now = new Date();
  const row = await db
    .transaction(async (tx) => {
    const [link] = await tx.select().from(dropLinks).where(eq(dropLinks.id, upload.dropLinkId)).for('update');
    if (!link) return null;
    const [inserted] = await tx
      .insert(clips)
      .values({
        id: stored.id,
        userId: link.userId,
        title: upload.title ?? 'Clip',
        visibility: 'link',
        visitor: true,
        dropLinkId: link.id,
        durationMs: stored.info.durationMs,
        width: stored.info.width,
        height: stored.info.height,
        sizeBytes: stored.sizeBytes,
        recordedAt: now,
        // A converted video is already at the server's settings; others compress like any upload.
        transcodeState: stored.converted || !config.transcode.enabled ? null : 'queued',
        embedVersion: stored.embedMade ? EMBED_VERSION : 0,
        embedPending: stored.embedPending,
      })
      .returning();
    await tx.update(dropLinks).set({ clipsReceived: sql`${dropLinks.clipsReceived} + 1` }).where(eq(dropLinks.id, link.id));
    // Only an upload still being stored or converted becomes ready (one that failed meanwhile gave its slot back).
    const marked = await tx
      .update(dropUploads)
      .set({ state: 'ready', clipId: stored.id, finishedAt: now })
      .where(and(eq(dropUploads.uploadId, upload.uploadId), inArray(dropUploads.state, ['storing', 'converting'])))
      .returning({ id: dropUploads.uploadId });
    if (marked.length === 0) throw new UploadGoneError();
    return inserted!;
  })
    .catch((err) => {
      if (err instanceof UploadGoneError) return null;
      throw err;
    });
  if (!row) return null;
  if (row.transcodeState === 'queued') app.transcoder.kick();
  if (stored.embedPending) app.embedBackfill?.kick();
  const [maker] = await db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, row.userId));
  if (maker && !maker.isAdmin && config.bigUploadBytes > 0 && row.sizeBytes >= config.bigUploadBytes) {
    await addBigUpload(db, { subjectId: row.userId, clipId: row.id, sizeBytes: row.sizeBytes }).catch((e) => app.log.error(e, 'big upload notice failed'));
  }
  return row;
}

/** A drop upload that went wrong: its slot is free again and its files go. */
export async function failDropUpload(app: FastifyInstance, uploadId: string, message: string): Promise<void> {
  await app.db.update(dropUploads).set({ state: 'failed', error: message, finishedAt: new Date() }).where(eq(dropUploads.uploadId, uploadId));
  await removeUpload(app.db, app.config.dataDir, uploadId).catch((e) => app.log.error(e, 'drop upload cleanup failed'));
  await rm(dropSourcePath(app.config.dataDir, uploadId), { force: true });
}

/**
 * Finishes an upload the sender sent all of: a playable video becomes its clip now, another one
 * waits for the converter. A repeated call answers how the first one went.
 */
export async function finalizeDropUpload(app: FastifyInstance, upload: DropUploadRow, title: string): Promise<DropUploadRow> {
  const { db, config } = app;
  if (upload.state !== 'uploading') return upload;
  if (!(await isUploadComplete(config.dataDir, upload.uploadId))) throw new UploadIncompleteError();
  const [claimed] = await db
    .update(dropUploads)
    .set({ state: 'storing', title })
    .where(and(eq(dropUploads.uploadId, upload.uploadId), eq(dropUploads.state, 'uploading')))
    .returning();
  if (!claimed) return (await reread(app, upload.uploadId)) ?? upload;
  const source = tusFilePath(config.dataDir, upload.uploadId);
  try {
    if (await probeImage(source)) {
      await failDropUpload(app, upload.uploadId, VIDEOS_ONLY);
    } else {
      const info = await probeVideo(source);
      if (isPlayable(info)) {
        const id = newClipId();
        const stored = await storeDropVideo(app, { id, source, log: app.log });
        if (!(await insertVisitorClip(app, claimed, { id, ...stored, converted: false }))) await removeStoredFiles(app, id);
        await removeUpload(db, config.dataDir, upload.uploadId);
      } else {
        await mkdir(dropsDir(config.dataDir), { recursive: true });
        await rename(source, dropSourcePath(config.dataDir, upload.uploadId));
        await removeUpload(db, config.dataDir, upload.uploadId);
        // Only now is it the converter's: its file is where the converter looks.
        await db.update(dropUploads).set({ state: 'preparing' }).where(and(eq(dropUploads.uploadId, upload.uploadId), eq(dropUploads.state, 'storing')));
        app.dropConverter?.kick();
      }
    }
  } catch (err) {
    if (!(err instanceof MediaError)) app.log.error({ err, uploadId: upload.uploadId }, 'finishing a drop upload failed');
    await failDropUpload(app, upload.uploadId, COULD_NOT_READ);
  }
  return (await reread(app, upload.uploadId)) ?? claimed;
}

/** A stored clip's files, when its row was never made. */
export async function removeStoredFiles(app: FastifyInstance, id: string): Promise<void> {
  const dir = join(app.config.dataDir, 'clips');
  await Promise.all([`${id}.mp4`, `${id}.jpg`, embedFileName(id)].map((f) => rm(join(dir, f), { force: true })));
}

async function reread(app: FastifyInstance, uploadId: string): Promise<DropUploadRow | null> {
  const [row] = await app.db.select().from(dropUploads).where(eq(dropUploads.uploadId, uploadId));
  return row ?? null;
}

/** What the sender is told: `converting` is part of `preparing`, and a clip whose Discord copy is still being made isn't ready yet. */
export async function dropUploadStatus(app: FastifyInstance, row: DropUploadRow): Promise<DropUploadStatus> {
  let state: DropUploadState = row.state === 'converting' || row.state === 'storing' ? 'preparing' : row.state;
  let shareUrl: string | null = null;
  if (row.clipId) {
    const [clip] = await app.db.select({ embedPending: clips.embedPending }).from(clips).where(eq(clips.id, row.clipId));
    if (!clip) return { uploadId: row.uploadId, state: 'failed', shareUrl: null, clipId: null, message: 'This clip was deleted.' };
    shareUrl = `${app.config.baseUrl}/c/${row.clipId}`;
    if (state === 'ready' && clip.embedPending) state = 'preparing';
  }
  return { uploadId: row.uploadId, state, shareUrl, clipId: row.clipId, message: row.state === 'failed' ? row.error : null };
}
