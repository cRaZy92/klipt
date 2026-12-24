import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { dropUploads } from '../db/schema.js';
import { newClipId } from '../clips/ids.js';
import { probeVideo, transcodeH264 } from '../clips/media.js';
import { COULD_NOT_READ, dropsDir, dropSourcePath, failDropUpload, insertVisitorClip, removeStoredFiles, storeDropVideo } from './finalize.js';
import type { DropUploadRow } from './repo.js';
import { WorkerRetry } from '../workerRetry.js';

export interface DropConverterOptions {
  app: FastifyInstance;
  log: FastifyBaseLogger;
  crf: number;
  preset: string;
  threads: number;
  /** How long to wait before going on after a crash (ms). */
  crashRetryMs?: number;
}

/**
 * Converts dropped videos browsers can't play as they are (HEVC, VP9, MKV…) to H.264 + AAC, one
 * at a time, oldest first. It runs beside the compression queue and whether or not compression is
 * on, so a sender never waits behind it. The queue is `drop_uploads` in `preparing` with a file in
 * `<DATA_DIR>/drops`, so it survives restarts.
 */
export class DropConverter {
  private running: Promise<void> | null = null;
  private wanted = false;
  private stopped = false;
  private kill: (() => void) | null = null;

  /** The worker crashed: its job may still say `converting`, with nobody working on it. */
  private crashed = false;
  private retry: WorkerRetry;

  constructor(private opts: DropConverterOptions) {
    this.retry = new WorkerRetry(() => this.kick(), opts.crashRetryMs);
  }

  /** After a restart: a cut-off job goes back in the queue, an upload left without its file fails, stray files go. */
  async start(): Promise<void> {
    const { app } = this.opts;
    await this.requeueConverting();
    // A video being stored as it is when the server stopped: its request is gone, so it failed.
    for (const row of await app.db.select({ id: dropUploads.uploadId }).from(dropUploads).where(eq(dropUploads.state, 'storing'))) {
      await failDropUpload(app, row.id, 'The upload was cut off. Send it again.');
    }
    const waiting = await app.db.select().from(dropUploads).where(eq(dropUploads.state, 'preparing'));
    const files = new Set(await readdir(dropsDir(app.config.dataDir)).catch(() => [] as string[]));
    for (const row of waiting) {
      if (!files.has(`${row.uploadId}.src`)) await failDropUpload(app, row.uploadId, COULD_NOT_READ);
    }
    const known = new Set(waiting.map((r) => `${r.uploadId}.src`));
    for (const name of files) if (!known.has(name)) await rm(join(dropsDir(app.config.dataDir), name), { force: true });
    this.kick();
  }

  kick(): void {
    if (this.stopped) return;
    this.wanted = true;
    if (this.running) return;
    this.running = this.loop()
      .catch((err) => {
        this.opts.log.error({ err }, 'drop converter crashed');
        this.crashed = true;
        if (!this.stopped) this.retry.schedule();
      })
      .finally(() => {
        this.running = null;
        // Kicked just as the loop was ending: nobody has looked at that work yet.
        if (this.wanted) this.kick();
      });
  }

  /** Puts a cut-off job back in the queue. Only while no job is running: there's one worker. */
  private async requeueConverting(): Promise<void> {
    await this.opts.app.db.update(dropUploads).set({ state: 'preparing' }).where(eq(dropUploads.state, 'converting'));
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.kill?.();
    await this.running;
    this.retry.cancel();
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      this.wanted = false;
      if (this.crashed) {
        await this.requeueConverting();
        this.crashed = false;
      }
      const job = await this.claimNext();
      if (!job) {
        if (this.wanted) continue;
        return;
      }
      await this.process(job);
    }
  }

  private async claimNext(): Promise<DropUploadRow | null> {
    const { db } = this.opts.app;
    for (;;) {
      const [next] = await db.select({ id: dropUploads.uploadId }).from(dropUploads).where(eq(dropUploads.state, 'preparing')).orderBy(asc(dropUploads.createdAt)).limit(1);
      if (!next) return null;
      const [claimed] = await db
        .update(dropUploads)
        .set({ state: 'converting' })
        .where(and(eq(dropUploads.uploadId, next.id), inArray(dropUploads.state, ['preparing'])))
        .returning();
      if (claimed) return claimed;
    }
  }

  private async process(job: DropUploadRow): Promise<void> {
    const { app, log } = this.opts;
    const source = dropSourcePath(app.config.dataDir, job.uploadId);
    const tmp = join(dropsDir(app.config.dataDir), `${job.uploadId}.mp4.tmp`);
    try {
      const info = await probeVideo(source);
      await transcodeH264(source, tmp, {
        crf: this.opts.crf,
        preset: this.opts.preset,
        threads: this.opts.threads,
        durationMs: info.durationMs,
        audio: 'aac',
        onSpawn: (child) => (this.kill = () => child.kill('SIGKILL')),
      });
      this.kill = null;
      if (this.stopped) return;
      const id = newClipId();
      const stored = await storeDropVideo(app, { id, source: tmp, log });
      const clip = await insertVisitorClip(app, job, { id, ...stored, converted: true });
      // The link or its maker went meanwhile (or the upload failed): nothing to keep.
      if (!clip) await removeStoredFiles(app, id);
      await rm(source, { force: true });
      log.info({ uploadId: job.uploadId, clipId: id }, 'drop: converted');
    } catch (err) {
      this.kill = null;
      // Shutting down: the job is picked up again on the next start.
      if (this.stopped) return;
      log.warn({ err, uploadId: job.uploadId }, 'drop: conversion failed');
      await failDropUpload(app, job.uploadId, COULD_NOT_READ);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}
