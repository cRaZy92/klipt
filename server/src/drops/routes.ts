import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DropInfo, DropLink } from '@klipt/shared';
import { requireUser } from '../auth/plugin.js';
import {
  createDropLink,
  DROP_NOTE_MAX,
  dropLinkState,
  findDropLink,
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

  // What the drop page needs before an upload: open to anyone with the code.
  app.get('/api/drops/code/:code', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply): Promise<DropInfo | undefined> => {
    const found = await findDropLink(db, (req.params as { code: string }).code);
    if (!found) return reply.code(404).send({ error: 'not_found' });
    const now = new Date();
    const open = dropLinkState(found.link, now, found.maker.disabled) === 'open';
    return { makerName: found.maker.displayName, open, remaining: open ? await remainingSlots(db, found.link, now) : 0, maxClips: found.link.maxClips };
  });
}
