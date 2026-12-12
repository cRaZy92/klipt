/**
 * "My honest reaction": one emoji per person per clip. Anyone who can open the clip may react,
 * logged-out visitors too (keyed by the `klipt_rx` cookie); only the clip's owner sees who did.
 */
import { randomBytes } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { REACTION_EMOJIS, type ClipReactor, type ReactionEmoji } from '@klipt/shared';
import { requireUser } from '../auth/plugin.js';
import type { Db } from '../db/client.js';
import { clipReactions, clips, users } from '../db/schema.js';
import { blockedEitherWay } from '../safety/blocks.js';
import { toUserRef, userRefColumns } from '../users/ref.js';
import { getClip, mayOpenHidden } from './repo.js';

export const VISITOR_COOKIE = 'klipt_rx';
const VISITOR_ID = /^[0-9a-f]{32}$/;

/** The logged-out browser's reaction key, or null when it has none (or a forged one). */
export function visitorIdOf(req: FastifyRequest): string | null {
  const raw = req.cookies[VISITOR_COOKIE];
  return raw && VISITOR_ID.test(raw) ? raw : null;
}

type Reactor = { userId: string } | { visitorId: string };

/** Sets `reactor`'s reaction on `clipId`, replacing an earlier one; null takes it back. */
export async function setReaction(db: Db, clipId: string, reactor: Reactor, emoji: ReactionEmoji | null): Promise<void> {
  const mine =
    'userId' in reactor
      ? and(eq(clipReactions.clipId, clipId), eq(clipReactions.userId, reactor.userId))
      : and(eq(clipReactions.clipId, clipId), eq(clipReactions.visitorId, reactor.visitorId));
  if (emoji === null) {
    await db.delete(clipReactions).where(mine);
    return;
  }
  const target = 'userId' in reactor ? [clipReactions.clipId, clipReactions.userId] : [clipReactions.clipId, clipReactions.visitorId];
  await db
    .insert(clipReactions)
    .values({ clipId, ...reactor, emoji })
    .onConflictDoUpdate({ target, set: { emoji, createdAt: sql`now()` } });
}

/** Who reacted to `clipId` with what, in `REACTION_EMOJIS` order; users the owner blocked (either way) left out. */
export async function listReactors(db: Db, clipId: string, ownerId: string, baseUrl: string): Promise<ClipReactor[]> {
  const rows = await db
    .select({ emoji: clipReactions.emoji, user: userRefColumns, userId: clipReactions.userId })
    .from(clipReactions)
    .leftJoin(users, eq(users.id, clipReactions.userId))
    .where(and(eq(clipReactions.clipId, clipId), sql`(${clipReactions.userId} is null or not ${blockedEitherWay(ownerId, clipReactions.userId)})`))
    .orderBy(asc(clipReactions.createdAt));
  const out: ClipReactor[] = [];
  for (const emoji of REACTION_EMOJIS) {
    const mine = rows.filter((r) => r.emoji === emoji);
    if (mine.length === 0) continue;
    out.push({
      emoji,
      users: mine.filter((r) => r.userId !== null && r.user).map((r) => toUserRef(r.user!, baseUrl)),
      visitors: mine.filter((r) => r.userId === null).length,
    });
  }
  return out;
}

export async function reactionRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;
  const idParam = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{12}$/) });
  const body = z.object({ emoji: z.enum(REACTION_EMOJIS).nullable() }).strict();

  // Open to logged-out visitors (share links), so it's rate limited per address.
  app.put('/api/clips/:id/reaction', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    const b = body.safeParse(req.body);
    if (!p.success || !b.success) return reply.code(400).send({ error: 'invalid_request' });
    const found = await getClip(db, p.data.id);
    if (!found || !mayOpenHidden(found.clip, req.user)) return reply.code(404).send({ error: 'not_found' });
    if (req.user?.id === found.clip.userId) return reply.code(403).send({ error: 'own_clip' });
    let visitorId: string | null = null;
    if (!req.user) {
      visitorId = visitorIdOf(req);
      if (!visitorId) {
        visitorId = randomBytes(16).toString('hex');
        reply.setCookie(VISITOR_COOKIE, visitorId, {
          httpOnly: true,
          sameSite: 'lax',
          path: '/',
          secure: config.secureCookies,
          maxAge: 365 * 24 * 60 * 60,
        });
      }
    }
    await setReaction(db, found.clip.id, req.user ? { userId: req.user.id } : { visitorId: visitorId! }, b.data.emoji);
    const now = (await getClip(db, found.clip.id, req.user?.id, visitorId))!;
    return now.reactions;
  });

  app.get('/api/clips/:id/reactors', { preHandler: requireUser }, async (req, reply) => {
    const p = idParam.safeParse(req.params);
    const [clip] = p.success ? await db.select({ id: clips.id, userId: clips.userId }).from(clips).where(and(eq(clips.id, p.data.id), isNull(clips.deletedAt))) : [];
    if (!clip) return reply.code(404).send({ error: 'not_found' });
    if (clip.userId !== req.user!.id) return reply.code(403).send({ error: 'forbidden' });
    return listReactors(db, clip.id, clip.userId, config.baseUrl);
  });
}
