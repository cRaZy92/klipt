/**
 * GIFs made in the app's editor, kept as reactions to reuse (Discord's GIF favourites). A GIF is
 * its owner's alone: listed only to them, never in a feed. Its file is public at
 * `/media/<id>.gif` (the id is the secret, as for clips), so a bare link pasted into Discord shows
 * just the moving picture, and a favourite (which stores only the URL) keeps working.
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { gifs } from '../db/schema.js';
import { requireUser } from '../auth/plugin.js';
import { newClipId } from '../clips/ids.js';
import { probeGif } from '../clips/media.js';
import { addNotice } from '../users/notices.js';

/** The biggest GIF the app may send. The app aims far lower (Discord loads big GIFs slowly). */
export const MAX_GIF_BYTES = 15 * 1024 * 1024;
/** The longest GIF kept, with some room over the app's 10 s for rounding. */
export const MAX_GIF_MS = 11_000;
/**
 * The longest side a GIF may have. The app makes them at most 480 px; a tiny file can claim a
 * huge picture, and every frame of it would take hundreds of MB to show.
 */
export const MAX_GIF_SIDE = 2048;
/** A name `/media/` serves as a GIF: `<id>.gif`. Group 1 is the id. */
export const GIF_FILE = /^([A-Za-z0-9_-]{12})\.gif$/;

type GifRow = typeof gifs.$inferSelect;

export interface Gif {
  id: string;
  title: string;
  /** The link to paste: the picture itself. */
  url: string;
  width: number;
  height: number;
  durationMs: number;
  sizeBytes: number;
  createdAt: string;
}

export function gifsDir(dataDir: string): string {
  return join(dataDir, 'gifs');
}

export function toGif(row: GifRow, baseUrl: string): Gif {
  return {
    id: row.id,
    title: row.title,
    url: `${baseUrl}/media/${row.id}.gif`,
    width: row.width,
    height: row.height,
    durationMs: row.durationMs,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Removes a GIF's row and file. */
export async function removeGif(app: FastifyInstance, row: Pick<GifRow, 'id'>): Promise<void> {
  await app.db.delete(gifs).where(eq(gifs.id, row.id));
  await rm(join(gifsDir(app.config.dataDir), `${row.id}.gif`), { force: true });
}

/** Serves `/media/<id>.gif` (called by the `/media/` route for names matching GIF_FILE). */
export function sendGif(app: FastifyInstance, reply: FastifyReply, file: string): FastifyReply {
  // A GIF's picture never changes under its name.
  reply.header('cache-control', 'public, max-age=31536000, immutable');
  return reply.sendFile(file, gifsDir(app.config.dataDir), { cacheControl: false });
}

const titleQuery = z.object({ title: z.string().trim().min(1).max(200).optional() });
const idParam = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{12}$/) });

export async function gifRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;
  const dir = gifsDir(config.dataDir);
  await mkdir(dir, { recursive: true });

  app.addContentTypeParser('image/gif', { parseAs: 'buffer', bodyLimit: MAX_GIF_BYTES }, (_req, body, done) => done(null, body));

  // A new GIF: its bytes as the body (`image/gif`), its name as `?title=`.
  app.post('/api/gifs', { preHandler: requireUser, bodyLimit: MAX_GIF_BYTES }, async (req, reply) => {
    const q = titleQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: 'invalid_request' });
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) return reply.code(400).send({ error: 'invalid_request' });
    const body = req.body;
    if (!(await app.disk.roomFor(body.length))) {
      return reply.code(507).send({ error: 'disk_full', message: 'The server is out of space.' });
    }
    const id = newClipId();
    const tmp = join(dir, `.${id}.gif.tmp`);
    try {
      await writeFile(tmp, body);
      const info = await probeGif(tmp);
      if (!info) return reply.code(422).send({ error: 'not_a_gif', message: "That file isn't a GIF." });
      if (info.width > MAX_GIF_SIDE || info.height > MAX_GIF_SIDE) {
        return reply.code(422).send({ error: 'gif_too_big', message: `A GIF can be at most ${MAX_GIF_SIDE} pixels wide and high.` });
      }
      if (info.durationMs > MAX_GIF_MS) {
        return reply.code(422).send({ error: 'gif_too_long', message: 'A GIF can be at most 10 seconds long.' });
      }
      await rename(tmp, join(dir, `${id}.gif`));
      const [row] = await db
        .insert(gifs)
        .values({
          id,
          userId: req.user!.id,
          title: q.data.title ?? 'GIF',
          width: info.width,
          height: info.height,
          durationMs: info.durationMs,
          sizeBytes: body.length,
        })
        .returning();
      return reply.code(201).send(toGif(row!, config.baseUrl));
    } finally {
      await rm(tmp, { force: true });
    }
  });

  // Your GIFs, newest first.
  app.get('/api/gifs', { preHandler: requireUser }, async (req) => {
    const rows = await db.select().from(gifs).where(eq(gifs.userId, req.user!.id)).orderBy(desc(gifs.createdAt), desc(gifs.id));
    return rows.map((r) => toGif(r, config.baseUrl));
  });

  // The owner deletes a GIF, or an admin deletes anyone's (the owner is told, as for clips).
  app.delete('/api/gifs/:id', { preHandler: requireUser }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    const user = req.user!;
    const mine = eq(gifs.userId, user.id);
    const [row] = await db.select().from(gifs).where(user.isAdmin ? eq(gifs.id, p.data.id) : and(eq(gifs.id, p.data.id), mine));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    await removeGif(app, row);
    if (row.userId !== user.id) {
      // A clip notice, so apps that don't know GIFs show it too.
      await addNotice(db, { userId: row.userId, kind: 'clip_deleted', clipTitle: `GIF: ${row.title}` });
    }
    return reply.code(204).send();
  });
}
