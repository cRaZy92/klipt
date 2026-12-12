import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { UserNotice } from '@klipt/shared';
import type { Db } from '../db/client.js';
import {
  albumClips,
  albums,
  clipFavorites,
  clipLabels,
  clipReactions,
  labels,
  clips,
  clipGuestTags,
  clipTags,
  clipViews,
  feedback,
  gifs,
  friendships,
  invites,
  moderationItems,
  sessions,
  uploads,
  userAchievements,
  userBlocks,
  userNotices,
  users,
  tagGuests,
} from '../db/schema.js';
import { authRateLimit, requireUser, SESSION_COOKIE } from '../auth/plugin.js';
import { verifyPassword } from '../auth/passwords.js';
import { removeClip } from '../clips/routes.js';
import { gifsDir, removeGif, toGif } from '../gifs/routes.js';
import { mediaFileName } from '../clips/files.js';
import { removeTusFiles } from '../uploads/tus.js';
import { avatarUrl } from './ref.js';
import { listNotices } from './notices.js';
import { zipSize, zipStream, type ZipEntry } from './zip.js';

const deleteBody = z.object({ password: z.string().min(1).max(1024) });

/**
 * Deletes a user and everything that is theirs: clips and GIFs (with their files), picture, unfinished
 * uploads, and through the database's cascades sessions, friendships, albums, favorites, views,
 * tags, achievements, feedback, notices and referral links. Reports they sent stay, without them.
 */
export async function deleteAccount(app: FastifyInstance, userId: string): Promise<void> {
  const { db, config } = app;
  // Clips friends sent through their drop links stay (their Discord links keep working): the oldest
  // active admin takes them over. With no other admin, they go with the account.
  const [heir] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.isAdmin, true), isNull(users.disabledAt), ne(users.id, userId)))
    .orderBy(users.createdAt)
    .limit(1);
  if (heir) await db.update(clips).set({ userId: heir.id, dropLinkId: null }).where(and(eq(clips.userId, userId), eq(clips.visitor, true)));
  const own = await db.select().from(clips).where(eq(clips.userId, userId));
  // One at a time: each stops its compression and removes its files.
  for (const clip of own) await removeClip(app, clip);
  for (const gif of await db.select({ id: gifs.id }).from(gifs).where(eq(gifs.userId, userId))) await removeGif(app, gif);
  const pending = await db.select({ id: uploads.id }).from(uploads).where(eq(uploads.userId, userId));
  await db.delete(users).where(eq(users.id, userId));
  await Promise.all([
    rm(join(config.dataDir, 'avatars', `${userId}.jpg`), { force: true }),
    ...pending.map((u) => removeTusFiles(config.dataDir, u.id)),
  ]);
}

/** Whether `userId` is the only admin who isn't disabled: deleting them would leave nobody to run the server. */
export async function isLastAdmin(db: Db, userId: string): Promise<boolean> {
  const [me] = await db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, userId));
  if (!me?.isAdmin) return false;
  const others = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.isAdmin, true), isNull(users.disabledAt), ne(users.id, userId)))
    .limit(1);
  return others.length === 0;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** Everything Klipt stores about a user, as one JSON document (GDPR access and portability). */
export async function exportAccount(db: Db, userId: string, baseUrl: string): Promise<Record<string, unknown> | null> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) return null;
  const nameOf = async (ids: string[]) => {
    const map = new Map<string, string>();
    for (const id of new Set(ids)) {
      const [u] = await db.select({ username: users.username }).from(users).where(eq(users.id, id));
      map.set(id, u?.username ?? '(deleted account)');
    }
    return map;
  };

  const [
    mySessions,
    myFriendships,
    myClips,
    views,
    tags,
    favorites,
    myAlbums,
    blocks,
    achievements,
    myFeedback,
    reports,
    links,
    notices,
    myGifs,
    myLabels,
    myReactions,
    myGuests,
  ] = await Promise.all([
    db.select().from(sessions).where(eq(sessions.userId, userId)),
    db.select().from(friendships).where(or(eq(friendships.userA, userId), eq(friendships.userB, userId))),
    db.select().from(clips).where(eq(clips.userId, userId)),
    db.select().from(clipViews).where(eq(clipViews.userId, userId)),
    db.select().from(clipTags).where(eq(clipTags.userId, userId)),
    db.select().from(clipFavorites).where(eq(clipFavorites.userId, userId)),
    db.select().from(albums).where(eq(albums.userId, userId)),
    db.select().from(userBlocks).where(eq(userBlocks.blockerId, userId)),
    db.select().from(userAchievements).where(eq(userAchievements.userId, userId)),
    db.select().from(feedback).where(eq(feedback.userId, userId)),
    db.select().from(moderationItems).where(and(eq(moderationItems.kind, 'report'), eq(moderationItems.reporterId, userId))),
    db.select().from(invites).where(eq(invites.createdBy, userId)),
    db.select().from(userNotices).where(eq(userNotices.userId, userId)),
    db.select().from(gifs).where(eq(gifs.userId, userId)),
    db.select().from(labels).where(eq(labels.userId, userId)),
    db.select().from(clipReactions).where(eq(clipReactions.userId, userId)),
    db.select().from(tagGuests).where(eq(tagGuests.ownerId, userId)),
  ]);
  const guestIds = myGuests.map((g) => g.id);
  const guestTags = guestIds.length ? await db.select().from(clipGuestTags).where(inArray(clipGuestTags.guestId, guestIds)) : [];
  const labelIds = myLabels.map((l) => l.id);
  const onClips = labelIds.length ? await db.select().from(clipLabels).where(inArray(clipLabels.labelId, labelIds)) : [];
  const albumIds = myAlbums.map((a) => a.id);
  const inAlbums = albumIds.length ? await db.select().from(albumClips).where(inArray(albumClips.albumId, albumIds)) : [];
  const names = await nameOf([
    ...myFriendships.map((f) => (f.userA === userId ? f.userB : f.userA)),
    ...blocks.map((b) => b.blockedId),
    ...reports.map((r) => r.subjectId),
    ...links.flatMap((l) => (l.usedBy ? [l.usedBy] : [])),
  ]);

  return {
    about:
      'Everything this Klipt server stores about your account. Clip, picture and thumbnail files are linked by URL; ' +
      'passwords, recovery codes and sign-in tokens are stored only as one-way hashes and are not included.',
    exportedAt: new Date().toISOString(),
    server: baseUrl,
    account: {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      isAdmin: user.isAdmin,
      createdAt: iso(user.createdAt),
      termsAcceptedAt: iso(user.termsAcceptedAt),
      profileVisibility: user.profileVisibility,
      showFavorites: user.showFavorites,
      pictureUrl: avatarUrl(user, baseUrl),
      looks: user.looks,
      appActivity: user.activity,
    },
    signedInDevices: mySessions.map((s) => ({
      kind: s.kind,
      label: s.label,
      createdAt: iso(s.createdAt),
      lastUsedAt: iso(s.lastUsedAt),
      expiresAt: iso(s.expiresAt),
      appVersion: s.appVersion,
      os: s.os,
      gpu: s.gpu,
    })),
    friends: myFriendships.map((f) => ({
      username: names.get(f.userA === userId ? f.userB : f.userA),
      status: f.status,
      askedByYou: f.requestedBy === userId,
      createdAt: iso(f.createdAt),
      acceptedAt: iso(f.acceptedAt),
    })),
    clips: myClips.map((c) => ({
      id: c.id,
      title: c.title,
      kind: c.kind,
      game: c.gameName,
      visibility: c.visibility,
      durationMs: c.durationMs,
      width: c.width,
      height: c.height,
      sizeBytes: c.sizeBytes,
      recordedAt: iso(c.recordedAt),
      uploadedAt: iso(c.createdAt),
      hiddenByAdminAt: iso(c.hiddenAt),
      pageUrl: `${baseUrl}/c/${c.id}`,
      fileUrl: `${baseUrl}/media/${mediaFileName(c)}`,
      thumbnailUrl: c.kind === 'clip' ? `${baseUrl}/media/${c.id}.jpg` : null,
    })),
    gifs: myGifs.map((g) => {
      const { id, title, url, width, height, durationMs, sizeBytes, createdAt } = toGif(g, baseUrl);
      return { id, title, fileUrl: url, width, height, durationMs, sizeBytes, madeAt: createdAt };
    }),
    clipsYouWatched: views.map((v) => ({ clipId: v.clipId, watchedAt: iso(v.viewedAt) })),
    clipsYouAreTaggedIn: tags.map((t) => t.clipId),
    peopleNotOnKliptYouTagged: myGuests.map((g) => ({
      name: g.name,
      createdAt: iso(g.createdAt),
      clipIds: guestTags.filter((t) => t.guestId === g.id).map((t) => t.clipId),
    })),
    favorites: favorites.map((f) => ({ clipId: f.clipId, starredAt: iso(f.createdAt) })),
    reactions: myReactions.map((r) => ({ clipId: r.clipId, emoji: r.emoji, createdAt: iso(r.createdAt) })),
    labels: myLabels.map((l) => ({
      id: l.id,
      name: l.name,
      color: l.color,
      createdAt: iso(l.createdAt),
      clipIds: onClips.filter((x) => x.labelId === l.id).map((x) => x.clipId),
    })),
    albums: myAlbums.map((a) => ({
      id: a.id,
      title: a.title,
      createdAt: iso(a.createdAt),
      updatedAt: iso(a.updatedAt),
      clipIds: inAlbums.filter((x) => x.albumId === a.id).sort((x, y) => x.position - y.position).map((x) => x.clipId),
    })),
    blocked: blocks.map((b) => ({ username: names.get(b.blockedId), at: iso(b.createdAt) })),
    achievements: achievements.map((a) => ({ id: a.achievementId, earnedAt: iso(a.earnedAt) })),
    feedbackYouSent: myFeedback.map((f) => ({
      kind: f.kind,
      message: f.message,
      source: f.source,
      system: f.system,
      logs: f.logs,
      createdAt: iso(f.createdAt),
      resolvedAt: iso(f.resolvedAt),
    })),
    reportsYouSent: reports.map((r) => ({
      about: names.get(r.subjectId),
      clipId: r.clipId,
      reason: r.reason,
      message: r.message,
      createdAt: iso(r.createdAt),
      resolution: r.resolution,
    })),
    referralLinks: links.map((l) => ({
      createdAt: iso(l.createdAt),
      expiresAt: iso(l.expiresAt),
      usedBy: l.usedBy ? names.get(l.usedBy) : null,
      usedAt: iso(l.usedAt),
      revokedAt: iso(l.revokedAt),
    })),
    noticesFromAdmins: notices.map((n) => ({ kind: n.kind, clipTitle: n.clipTitle, reason: n.reason, at: iso(n.createdAt) })),
  };
}

/** Characters Windows, macOS or Linux won't take in a file name. */
const UNSAFE_NAME = /[\u0000-\u001f\u007f/\\:*?"<>|]/g;

/**
 * The files of everything a user uploaded, in folders: Clips/, Screenshots/ and GIFs/, oldest
 * first, each named "<date> <title>.<ext>" (a number added when two would clash). Files missing on
 * disk are left out.
 */
export async function clipArchiveEntries(db: Db, dataDir: string, userId: string): Promise<ZipEntry[]> {
  const [ownClips, ownGifs] = await Promise.all([
    // Not clips in the trash: they're on their way out (the JSON export still lists them).
    db.select().from(clips).where(and(eq(clips.userId, userId), eq(clips.visitor, false), isNull(clips.deletedAt))),
    db.select().from(gifs).where(eq(gifs.userId, userId)),
  ]);
  const items = [
    ...ownClips.map((c) => ({
      id: c.id,
      folder: c.kind === 'screenshot' ? 'Screenshots' : 'Clips',
      title: c.title,
      ext: c.kind === 'screenshot' ? 'png' : 'mp4',
      path: join(dataDir, 'clips', mediaFileName(c)),
      when: c.recordedAt ?? c.createdAt,
    })),
    ...ownGifs.map((g) => ({ id: g.id, folder: 'GIFs', title: g.title, ext: 'gif', path: join(gifsDir(dataDir), `${g.id}.gif`), when: g.createdAt })),
  ];
  const order = ['Clips', 'Screenshots', 'GIFs'];
  items.sort((a, b) => order.indexOf(a.folder) - order.indexOf(b.folder) || a.when.getTime() - b.when.getTime() || a.id.localeCompare(b.id));
  const taken = new Set<string>();
  const entries: ZipEntry[] = [];
  for (const item of items) {
    const info = await stat(item.path).catch(() => null);
    if (!info?.isFile()) continue;
    const day = item.when.toISOString().slice(0, 10);
    const title = item.title.replace(UNSAFE_NAME, '_').replace(/[. ]+$/, '').trim().slice(0, 100) || 'Untitled';
    const base = `${item.folder}/${day} ${title}`;
    let name = `${base}.${item.ext}`;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n}).${item.ext}`;
    taken.add(name.toLowerCase());
    entries.push({ name, path: item.path, size: info.size, modified: item.when });
  }
  return entries;
}

/** Zips being downloaded per user: a few at a time, so one account can't tie up the disk. */
const zipping = new Map<string, number>();
const MAX_ZIPS_PER_USER = 2;

export async function accountRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;

  // Deletes your account for good. Takes your password again; the last admin can't (nobody would be left to run the server).
  app.delete('/api/me', { preHandler: requireUser, config: { rateLimit: authRateLimit } }, async (req, reply) => {
    const parsed = deleteBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const [user] = await db.select().from(users).where(eq(users.id, req.user!.id));
    if (!user || !(await verifyPassword(user.passwordHash, parsed.data.password))) {
      return reply.code(400).send({ error: 'wrong_password' });
    }
    if (await isLastAdmin(db, user.id)) return reply.code(409).send({ error: 'last_admin' });
    await deleteAccount(app, user.id);
    reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.secureCookies });
    return reply.code(204).send();
  });

  // A copy of your data, as a JSON file.
  app.get('/api/me/export', { preHandler: requireUser }, async (req, reply) => {
    const data = await exportAccount(db, req.user!.id, config.baseUrl);
    if (!data) return reply.code(404).send({ error: 'not_found' });
    const name = `klipt-${req.user!.username}-${new Date().toISOString().slice(0, 10)}.json`;
    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="${name}"`)
      .header('cache-control', 'private, no-store')
      .send(JSON.stringify(data, null, 2));
  });

  // Every clip, screenshot and GIF you uploaded, as one zip (a backup, or to take them elsewhere).
  app.get('/api/me/clips.zip', { preHandler: requireUser }, async (req, reply) => {
    const userId = req.user!.id;
    const running = zipping.get(userId) ?? 0;
    if (running >= MAX_ZIPS_PER_USER) {
      return reply.code(429).send({ error: 'busy', message: 'Your clips are already downloading. Wait for that to finish.' });
    }
    const entries = await clipArchiveEntries(db, config.dataDir, userId);
    if (!entries.length) return reply.code(404).send({ error: 'no_clips', message: "You haven't uploaded any clips yet." });
    zipping.set(userId, running + 1);
    const done = () => {
      const left = (zipping.get(userId) ?? 1) - 1;
      if (left > 0) zipping.set(userId, left);
      else zipping.delete(userId);
    };
    const stream = zipStream(entries);
    let released = false;
    const release = () => {
      if (!released) (released = true), done();
    };
    stream.once('close', release);
    stream.once('error', (err) => {
      release();
      req.log.warn({ err }, 'clips zip stopped');
    });
    const name = `klipt-${req.user!.username}-clips-${new Date().toISOString().slice(0, 10)}.zip`;
    return reply
      .header('content-type', 'application/zip')
      .header('content-length', String(zipSize(entries)))
      .header('content-disposition', `attachment; filename="${name}"`)
      .header('cache-control', 'private, no-store')
      .send(stream);
  });

  // What admins did about your clips or account, and why. Listing marks them seen.
  app.get('/api/me/notices', { preHandler: requireUser }, async (req): Promise<UserNotice[]> => listNotices(db, req.user!.id));
}
