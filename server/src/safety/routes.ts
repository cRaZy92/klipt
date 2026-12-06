import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { BlockList, Me, RecoveryCodes } from '@klipt/shared';
import { authRateLimit, requireUser, setSessionCookie } from '../auth/plugin.js';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { createSession } from '../auth/sessions.js';
import { MIN_PASSWORD } from '../auth/routes.js';
import { sessions, users } from '../db/schema.js';
import { getClip, mayOpenHidden } from '../clips/repo.js';
import { meOf, toUserRef } from '../users/ref.js';
import { blockUser, listBlocked, unblockUser } from './blocks.js';
import { addReport } from './moderation.js';
import { makeRecoveryCodes, recoveryCodesLeft, useRecoveryCode } from './recovery.js';

const USERNAME = /^[A-Za-z0-9_]{1,64}$/;
const reportBody = z
  .object({
    clipId: z.string().regex(/^[A-Za-z0-9_-]{12}$/).optional(),
    username: z.string().regex(USERNAME).optional(),
    reason: z.enum(['spam', 'sexual', 'violent', 'hateful', 'other']),
    message: z.string().trim().max(1000).optional(),
    /** Logged out: how the admin can answer them (an email address, usually). */
    contact: z.string().trim().max(200).optional(),
  })
  .refine((b) => !!b.clipId !== !!b.username);
const passwordBody = z.object({ password: z.string().min(1).max(1024) });
const recoveryBody = z.object({
  username: z.string().min(1).max(100),
  code: z.string().min(1).max(100),
  newPassword: z.string().max(1024),
  /** `desktop`: the app gets a token for the new login instead of a cookie. */
  client: z.enum(['web', 'desktop']).optional(),
  deviceName: z.string().trim().max(100).optional(),
});

/** Reports, blocking and recovery codes: what lets strangers share a server safely. */
export async function safetyRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;

  /** The active user called `name` (any case). */
  async function userNamed(name: string) {
    if (!USERNAME.test(name)) return null;
    const [row] = await db
      .select({ id: users.id, username: users.username })
      .from(users)
      .where(and(eq(users.usernameKey, name.toLowerCase()), isNull(users.disabledAt)));
    return row ?? null;
  }

  // Anyone may report a clip, logged out too (the Digital Services Act wants illegal content
  // reportable by anybody); profiles need a login.
  app.post(
    '/api/reports',
    { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } },
    async (req, reply) => {
      const parsed = reportBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
      const { clipId, username, reason } = parsed.data;
      if (!req.user && !clipId) return reply.code(401).send({ error: 'unauthorized' });
      let subjectId: string;
      if (clipId) {
        const found = await getClip(db, clipId);
        if (!found || !mayOpenHidden(found.clip, req.user)) return reply.code(404).send({ error: 'not_found' });
        subjectId = found.clip.userId;
      } else {
        const user = await userNamed(username!);
        if (!user) return reply.code(404).send({ error: 'unknown_user', message: `No user called ${username}.` });
        subjectId = user.id;
      }
      if (subjectId === req.user?.id) return reply.code(400).send({ error: 'self', message: "You can't report yourself." });
      await addReport(db, {
        reporterId: req.user?.id ?? null,
        reporterContact: req.user ? null : parsed.data.contact || null,
        subjectId,
        clipId: clipId ?? null,
        reason,
        message: parsed.data.message || null,
      });
      req.log.info({ reason }, 'report received');
      return reply.code(201).send({ ok: true });
    },
  );

  app.get('/api/blocks', { preHandler: requireUser }, async (req): Promise<BlockList> =>
    (await listBlocked(db, req.user!.id)).map((u) => toUserRef(u, config.baseUrl)),
  );

  app.post('/api/blocks/:username', { preHandler: requireUser }, async (req, reply) => {
    const { username } = req.params as { username: string };
    const other = await userNamed(username);
    if (!other) return reply.code(404).send({ error: 'unknown_user', message: `No user called ${username}.` });
    if (other.id === req.user!.id) return reply.code(400).send({ error: 'self', message: "You can't block yourself." });
    await blockUser(db, req.user!.id, other.id);
    return reply.code(204).send();
  });

  app.delete('/api/blocks/:username', { preHandler: requireUser }, async (req, reply) => {
    const { username } = req.params as { username: string };
    if (!USERNAME.test(username)) return reply.code(204).send();
    // A disabled user can still be unblocked.
    const [other] = await db.select({ id: users.id }).from(users).where(eq(users.usernameKey, username.toLowerCase()));
    if (other) await unblockUser(db, req.user!.id, other.id);
    return reply.code(204).send();
  });

  app.get('/api/me/recovery-codes', { preHandler: requireUser }, async (req) => ({ left: await recoveryCodesLeft(db, req.user!.id) }));

  // A new set needs the password: someone at an unlocked PC shouldn't get a way back in.
  app.post('/api/me/recovery-codes', { preHandler: requireUser, config: { rateLimit: authRateLimit } }, async (req, reply) => {
    const parsed = passwordBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const [user] = await db.select().from(users).where(eq(users.id, req.user!.id));
    if (!user || !(await verifyPassword(user.passwordHash, parsed.data.password))) {
      return reply.code(400).send({ error: 'wrong_password' });
    }
    const body: RecoveryCodes = { codes: await db.transaction((tx) => makeRecoveryCodes(tx, user.id)) };
    return body;
  });

  // Forgot the password: a recovery code sets a new one, signs out everywhere and logs this browser in.
  app.post('/api/password-recovery', { config: { rateLimit: authRateLimit } }, async (req, reply) => {
    const parsed = recoveryBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const { username, code, newPassword } = parsed.data;
    if (newPassword.length < MIN_PASSWORD) return reply.code(400).send({ error: 'weak_password' });
    const [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.usernameKey, username.toLowerCase()), isNull(users.disabledAt)));
    const passwordHash = await hashPassword(newPassword);
    const ok =
      !!user &&
      (await db.transaction(async (tx) => {
        if (!(await useRecoveryCode(tx, user.id, code))) return false;
        await tx.update(users).set({ passwordHash }).where(eq(users.id, user.id));
        await tx.delete(sessions).where(eq(sessions.userId, user.id));
        return true;
      }));
    if (!ok) return reply.code(400).send({ error: 'invalid_recovery' });
    const codesLeft = await recoveryCodesLeft(db, user!.id);
    const me: Me = (await meOf(db, user!.id, config.baseUrl))!;
    if (parsed.data.client === 'desktop') {
      const { token } = await createSession(db, user!.id, 'desktop', parsed.data.deviceName);
      return { token, me, codesLeft };
    }
    const { token } = await createSession(db, user!.id, 'web', 'Web');
    setSessionCookie(reply, token, config);
    return { ...me, codesLeft };
  });
}
