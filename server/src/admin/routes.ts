import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import type { AdminGif, AdminVisitorClip, AdminStats, AdminTranscodes, AdminUser, FeedbackItem, PasswordReset, QueueAction, QueueItem } from '@klipt/shared';
import type { Db } from '../db/client.js';
import { moderationItems } from '../db/schema.js';
import { getClip } from '../clips/repo.js';
import { removeClip } from '../clips/routes.js';
import { listQueue, resolveForClip, resolveForUser, resolveItem } from '../safety/moderation.js';
import { clips, feedback, invites, passwordResets, users } from '../db/schema.js';
import { getAdminStats, getTranscodes, listAdminGifs, listAdminUsers, listFeedback, listVisitorClips } from './queries.js';
import { requireAdmin } from '../auth/plugin.js';
import { revokeAllForUser } from '../auth/sessions.js';
import { addNotice } from '../users/notices.js';

const RESET_TTL_MS = 24 * 60 * 60 * 1000;
const resolveBody = z.object({ resolved: z.boolean() });
const patchBody = z.object({ disabled: z.boolean() });
const queueBody = z.object({ action: z.enum(['dismiss', 'reopen', 'hide', 'delete', 'disable']) });
const hideBody = z.object({ hidden: z.boolean() });
const CLIP_ID = /^[A-Za-z0-9_-]{12}$/;

/** Disables (signing them out everywhere) or enables a user; false when there's no such user. */
export async function setUserDisabled(db: Db, id: string, disabled: boolean): Promise<boolean> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(users)
      .set({ disabledAt: disabled ? new Date() : null })
      .where(eq(users.id, id))
      .returning({ id: users.id });
    if (updated.length === 0) return false;
    if (disabled) await revokeAllForUser(tx, id);
    return true;
  });
}

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;
  const opts = { preHandler: requireAdmin };
  app.get('/api/admin/users', opts, async (): Promise<AdminUser[]> => listAdminUsers(db, app.config.baseUrl));

  app.patch('/api/admin/users/:id', opts, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = patchBody.safeParse(req.body);
    if (!parsed.success || !z.uuid().safeParse(id).success) return reply.code(400).send({ error: 'invalid_request' });
    if (id === req.user!.id) return reply.code(400).send({ error: 'cannot_disable_self' });
    const [before] = await db.select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, id));
    if (!(await setUserDisabled(db, id, parsed.data.disabled))) return reply.code(404).send({ error: 'not_found' });
    if (parsed.data.disabled && !before?.disabledAt) await addNotice(db, { userId: id, kind: 'account_disabled' });
    return reply.code(204).send();
  });

  // A one-time link for a user who forgot their password (valid a day; a new one replaces it).
  app.post('/api/admin/users/:id/password-reset', opts, async (req, reply): Promise<PasswordReset | undefined> => {
    const { id } = req.params as { id: string };
    if (!z.uuid().safeParse(id).success) return reply.code(404).send({ error: 'not_found' });
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.id, id));
    if (!user) return reply.code(404).send({ error: 'not_found' });
    const code = nanoid(24);
    const expiresAt = new Date(Date.now() + RESET_TTL_MS);
    await db.transaction(async (tx) => {
      await tx.update(passwordResets).set({ usedAt: new Date() }).where(and(eq(passwordResets.userId, id), isNull(passwordResets.usedAt)));
      await tx.insert(passwordResets).values({ code, userId: id, createdBy: req.user!.id, expiresAt });
    });
    return { url: `${config.baseUrl}/reset/${code}`, expiresAt: expiresAt.toISOString() };
  });

  app.get('/api/admin/feedback', opts, async (): Promise<FeedbackItem[]> => listFeedback(db));

  // The log a report came with, as plain text (opened in a new tab or saved).
  app.get('/api/admin/feedback/:id/logs', opts, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!z.uuid().safeParse(id).success) return reply.code(404).send({ error: 'not_found' });
    const [row] = await db.select({ logs: feedback.logs, createdAt: feedback.createdAt }).from(feedback).where(eq(feedback.id, id));
    if (!row?.logs) return reply.code(404).send({ error: 'not_found' });
    const name = `klipt-log-${row.createdAt.toISOString().slice(0, 10)}-${id.slice(0, 8)}.txt`;
    return reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('content-disposition', `inline; filename="${name}"`)
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .send(row.logs);
  });

  app.patch('/api/admin/feedback/:id', opts, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = resolveBody.safeParse(req.body);
    if (!parsed.success || !z.uuid().safeParse(id).success) return reply.code(400).send({ error: 'invalid_request' });
    const res = await db
      .update(feedback)
      .set({ resolvedAt: parsed.data.resolved ? new Date() : null })
      .where(eq(feedback.id, id))
      .returning({ id: feedback.id });
    if (res.length === 0) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });

  app.delete('/api/admin/feedback/:id', opts, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!z.uuid().safeParse(id).success) return reply.code(404).send({ error: 'not_found' });
    const res = await db.delete(feedback).where(eq(feedback.id, id)).returning({ id: feedback.id });
    if (res.length === 0) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });

  // The queue: reports from users and big uploads, each with what can be done about it.
  app.get('/api/admin/queue', opts, async (): Promise<QueueItem[]> => listQueue(db, config.baseUrl));

  app.post('/api/admin/queue/:id', opts, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = queueBody.safeParse(req.body);
    if (!parsed.success || !z.uuid().safeParse(id).success) return reply.code(400).send({ error: 'invalid_request' });
    const [item] = await db.select().from(moderationItems).where(eq(moderationItems.id, id));
    if (!item) return reply.code(404).send({ error: 'not_found' });
    const action: QueueAction = parsed.data.action;
    if (action === 'dismiss' || action === 'reopen') {
      await resolveItem(db, id, action === 'dismiss' ? 'dismissed' : null);
      return reply.code(204).send();
    }
    if (action === 'disable') {
      if (item.subjectId === req.user!.id) return reply.code(400).send({ error: 'cannot_disable_self' });
      const [before] = await db.select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, item.subjectId));
      await setUserDisabled(db, item.subjectId, true);
      if (!before?.disabledAt) await addNotice(db, { userId: item.subjectId, kind: 'account_disabled', reason: item.reason });
      await resolveForUser(db, item.subjectId, 'disabled');
      return reply.code(204).send();
    }
    // A reported clip its owner put in the trash can still be hidden or deleted for good.
    const found = item.clipId ? await getClip(db, item.clipId, null, null, { includeDeleted: true }) : null;
    if (!found) return reply.code(404).send({ error: 'not_found', message: 'That clip is gone already.' });
    const notice = { userId: found.clip.userId, clipId: found.clip.id, clipTitle: found.clip.title, reason: item.reason };
    if (action === 'hide') {
      await db.update(clips).set({ hiddenAt: new Date() }).where(eq(clips.id, found.clip.id));
      app.hiddenClips.set(found.clip.id, true);
      await resolveForClip(db, found.clip.id, 'hidden');
      if (!found.clip.hiddenAt) await addNotice(db, { ...notice, kind: 'clip_hidden' });
    } else {
      // Resolved first: deleting the clip clears the items' link to it.
      await resolveForClip(db, found.clip.id, 'deleted');
      await removeClip(app, found.clip);
      if (found.clip.userId !== req.user!.id) await addNotice(db, { ...notice, kind: 'clip_deleted' });
    }
    return reply.code(204).send();
  });

  // Hides a clip from everyone but its owner, or shows it again.
  app.patch('/api/admin/clips/:id', opts, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = hideBody.safeParse(req.body);
    if (!parsed.success || !CLIP_ID.test(id)) return reply.code(400).send({ error: 'invalid_request' });
    const [before] = await db.select({ hiddenAt: clips.hiddenAt }).from(clips).where(eq(clips.id, id));
    const res = await db
      .update(clips)
      .set({ hiddenAt: parsed.data.hidden ? new Date() : null })
      .where(eq(clips.id, id))
      .returning({ id: clips.id, userId: clips.userId, title: clips.title });
    if (res.length === 0) return reply.code(404).send({ error: 'not_found' });
    app.hiddenClips.set(id, parsed.data.hidden);
    const row = res[0]!;
    if (parsed.data.hidden && !before?.hiddenAt && row.userId !== req.user!.id) {
      await addNotice(db, { userId: row.userId, kind: 'clip_hidden', clipId: id, clipTitle: row.title });
    }
    return reply.code(204).send();
  });

  app.get('/api/admin/stats', opts, async (): Promise<AdminStats> => getAdminStats(db, app.disk));
  app.get('/api/admin/visitor-clips', opts, async (): Promise<AdminVisitorClip[]> => listVisitorClips(db, app.config.baseUrl));
  app.get('/api/admin/gifs', opts, async (): Promise<AdminGif[]> => listAdminGifs(db, app.config.baseUrl));

  app.get('/api/admin/transcodes', opts, async (): Promise<AdminTranscodes> => getTranscodes(db, app.transcoder));

  // A failed compression goes back in the queue.
  app.post('/api/admin/transcodes/:id/retry', opts, async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await db
      .update(clips)
      .set({ transcodeState: 'queued', transcodeError: null, transcodeStartedAt: null, transcodeFinishedAt: null })
      .where(and(eq(clips.id, id), eq(clips.transcodeState, 'failed')))
      .returning({ id: clips.id });
    if (res.length === 0) return reply.code(404).send({ error: 'not_found' });
    app.transcoder.kick();
    return reply.code(204).send();
  });
}
