import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { TagGuest } from '@klipt/shared';
import { requireUser } from '../auth/plugin.js';
import { touch } from '../achievements/engine.js';
import { tagGuests } from '../db/schema.js';
import { resolveTags, UnknownUserError } from '../clips/repo.js';
import { referralUrl } from '../referrals/routes.js';
import { cleanGuestName, getGuest, GUEST_NAME_MAX, linkGuest, listGuests, renameGuest } from './repo.js';

/** People you tagged by name who aren't on Klipt: list, rename, remove, and link to an account. */
export async function guestRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;
  const idParam = z.object({ id: z.string().uuid() });
  const renameBody = z.object({ name: z.string().max(200) }).strict();
  const linkBody = z.object({ username: z.string().min(1).max(64) }).strict();

  app.get('/api/guests', { preHandler: requireUser }, async (req): Promise<TagGuest[]> =>
    (await listGuests(db, req.user!.id)).map((g) => ({
      id: g.id,
      name: g.name,
      clips: g.clips,
      invite:
        g.inviteCode && g.inviteExpiresAt
          ? { code: g.inviteCode, url: referralUrl(config.baseUrl, g.inviteCode), expiresAt: g.inviteExpiresAt.toISOString(), guestName: g.name }
          : null,
    })),
  );

  app.patch('/api/guests/:id', { preHandler: requireUser }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    const body = renameBody.safeParse(req.body ?? {});
    if (!p.success || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const name = cleanGuestName(body.data.name);
    if (!name) return reply.code(400).send({ error: 'invalid_guest_name', message: `Names are 1-${GUEST_NAME_MAX} characters.` });
    const guest = await getGuest(db, req.user!.id, p.data.id);
    if (!guest) return reply.code(404).send({ error: 'not_found' });
    if (!(await renameGuest(db, req.user!.id, guest.id, name))) {
      return reply.code(409).send({ error: 'guest_name_taken', message: `You already tagged someone called ${name}.` });
    }
    return { id: guest.id, name };
  });

  // Takes the name off every clip it's in.
  app.delete('/api/guests/:id', { preHandler: requireUser }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'invalid_request' });
    const guest = await getGuest(db, req.user!.id, p.data.id);
    if (!guest) return reply.code(404).send({ error: 'not_found' });
    await db.delete(tagGuests).where(eq(tagGuests.id, guest.id));
    return reply.code(204).send();
  });

  // They joined: every clip they're tagged in by name tags their account instead.
  app.post('/api/guests/:id/link', { preHandler: requireUser }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    const body = linkBody.safeParse(req.body ?? {});
    if (!p.success || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const guest = await getGuest(db, req.user!.id, p.data.id);
    if (!guest) return reply.code(404).send({ error: 'not_found' });
    // Only friends can be tagged, the same as tagging them in a clip directly.
    let ids: string[];
    try {
      ids = await resolveTags(db, req.user!.id, [body.data.username]);
    } catch (err) {
      if (err instanceof UnknownUserError) return reply.code(400).send({ error: 'unknown_user', message: err.message });
      throw err;
    }
    if (ids.length === 0) return reply.code(400).send({ error: 'self', message: "You can't link someone to yourself." });
    const userId = ids[0]!;
    const changed = await db.transaction((tx) => linkGuest(tx, guest.id, userId));
    await touch(app, [req.user!.id, userId]);
    return { clips: changed.length };
  });
}
