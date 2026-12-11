/** Your own labels for sorting your clips in the app. Nobody else ever sees them. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LABEL_COLORS, MAX_CLIP_LABELS, MAX_LABEL_NAME } from '@klipt/shared';
import { requireUser } from '../auth/plugin.js';
import { getClip, isVisitorClip } from '../clips/repo.js';
import { visitorRefused } from '../clips/routes.js';
import { deleteLabel, listLabels, saveLabel, setClipLabels } from './repo.js';

const labelId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export async function labelRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;
  const idParam = z.object({ id: labelId });
  const clipParam = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{12}$/) });
  const labelBody = z.object({ name: z.string().trim().min(1).max(MAX_LABEL_NAME), color: z.enum(LABEL_COLORS) }).strict();
  const clipBody = z.object({ labels: z.array(labelId).max(MAX_CLIP_LABELS) }).strict();

  app.get('/api/labels', { preHandler: requireUser }, async (req) => listLabels(db, req.user!.id));

  app.put('/api/labels/:id', { preHandler: requireUser }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    const b = labelBody.safeParse(req.body);
    if (!p.success || !b.success) return reply.code(400).send({ error: 'invalid_request' });
    const saved = await saveLabel(db, req.user!.id, p.data.id, b.data.name, b.data.color);
    if (!saved) return reply.code(404).send({ error: 'not_found' });
    return saved;
  });

  app.delete('/api/labels/:id', { preHandler: requireUser }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'invalid_request' });
    await deleteLabel(db, req.user!.id, p.data.id);
    return reply.code(204).send();
  });

  app.put('/api/clips/:id/labels', { preHandler: requireUser }, async (req, reply) => {
    const p = clipParam.safeParse(req.params);
    const found = p.success ? await getClip(db, p.data.id, req.user!.id) : null;
    if (!found) return reply.code(404).send({ error: 'not_found' });
    if (found.clip.userId !== req.user!.id) return reply.code(403).send({ error: 'forbidden' });
    if (isVisitorClip(found.clip)) return visitorRefused(reply);
    const b = clipBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid_request' });
    await setClipLabels(db, req.user!.id, found.clip.id, b.data.labels);
    return reply.code(204).send();
  });
}
