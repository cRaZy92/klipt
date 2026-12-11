import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import type { DropInfo, DropLink, DropUploadStatus } from '@klipt/shared';
import { dropUploads } from '../db/schema.js';
import { dropUploadStatus, finalizeDropUpload, UploadIncompleteError } from './finalize.js';
import { requireUser } from '../auth/plugin.js';
import {
  createDropLink,
  DROP_NOTE_MAX,
  dropLinkState,
  findDropLink,
  hashSender,
  SENDER_TOKEN,
  getDropLink,
  listDropLinks,
  MAX_DROP_CLIPS,
  remainingSlots,
  toDropLink,
  TooManyDropLinksError,
  turnOffDropLink,
} from './repo.js';

/** Drop links: made by logged-in users, used by anyone with the link (see `uploads/tus.ts`). */
export async function dropRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;
  const note = z.string().max(DROP_NOTE_MAX).nullish();
  const createBody = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('single'), note }).strict(),
    z.object({ kind: z.literal('multi'), maxClips: z.number().int().min(2).max(MAX_DROP_CLIPS), note }).strict(),
  ]);
  const idParam = z.object({ id: z.string().uuid() });

  app.post('/api/drops', { preHandler: requireUser }, async (req, reply): Promise<DropLink | undefined> => {
    const body = createBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    try {
      const row = await createDropLink(db, req.user!.id, { kind: body.data.kind, maxClips: body.data.kind === 'multi' ? body.data.maxClips : 1, note: body.data.note });
      return reply.code(201).send(toDropLink(row, config.baseUrl, new Date()));
    } catch (err) {
      if (err instanceof TooManyDropLinksError) return reply.code(409).send({ error: 'too_many_drop_links', message: err.message });
      throw err;
    }
  });

  app.get('/api/drops', { preHandler: requireUser }, async (req): Promise<DropLink[]> => listDropLinks(db, req.user!.id, config.baseUrl));

  app.post('/api/drops/:id/off', { preHandler: requireUser }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    const link = p.success ? await getDropLink(db, p.data.id) : null;
    if (!link) return reply.code(404).send({ error: 'not_found' });
    if (link.userId !== req.user!.id && !req.user!.isAdmin) return reply.code(403).send({ error: 'forbidden' });
    await turnOffDropLink(db, link.id);
    return reply.code(204).send();
  });

  const senderOf = (headers: Record<string, unknown>): string | null => {
    const token = headers['x-klipt-drop-sender'];
    return typeof token === 'string' && SENDER_TOKEN.test(token) ? hashSender(token) : null;
  };
  /** The sender's upload through the link `code`, or null. */
  const senderUpload = async (code: string, uploadId: string, senderHash: string | null) => {
    const found = senderHash ? await findDropLink(db, code) : null;
    if (!found) return null;
    const [row] = await db
      .select()
      .from(dropUploads)
      .where(and(eq(dropUploads.uploadId, uploadId), eq(dropUploads.dropLinkId, found.link.id), eq(dropUploads.senderHash, senderHash!)));
    return row ?? null;
  };
  const finishBody = z.object({ uploadId: z.string().min(1).max(128), title: z.string().max(300).optional() });
  const codeParams = z.object({ code: z.string().max(64), uploadId: z.string().min(1).max(128) });

  // The sender finishes an upload: their clip, or how far it got.
  app.post('/api/drops/:code/clips', { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (req, reply): Promise<DropUploadStatus | undefined> => {
    const body = finishBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    const row = await senderUpload((req.params as { code: string }).code, body.data.uploadId, senderOf(req.headers));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const title = (body.data.title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Clip';
    try {
      return await dropUploadStatus(app, await finalizeDropUpload(app, row, title));
    } catch (err) {
      if (err instanceof UploadIncompleteError) return reply.code(409).send({ error: 'upload_incomplete' });
      throw err;
    }
  });

  app.get('/api/drops/:code/uploads/:uploadId', async (req, reply): Promise<DropUploadStatus | undefined> => {
    const p = codeParams.safeParse(req.params);
    const row = p.success ? await senderUpload(p.data.code, p.data.uploadId, senderOf(req.headers)) : null;
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return dropUploadStatus(app, row);
  });

  // What the drop page needs before an upload: open to anyone with the code.
  app.get('/api/drops/code/:code', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply): Promise<DropInfo | undefined> => {
    const found = await findDropLink(db, (req.params as { code: string }).code);
    if (!found) return reply.code(404).send({ error: 'not_found' });
    const now = new Date();
    const open = dropLinkState(found.link, now, found.maker.disabled) === 'open';
    return { makerName: found.maker.displayName, open, remaining: open ? await remainingSlots(db, found.link, now) : 0, maxClips: found.link.maxClips };
  });
}
