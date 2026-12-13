import { createHash, randomBytes } from 'node:crypto';
import { and, count, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { DropKind, DropLink, DropLinkClip } from '@klipt/shared';
import type { Db } from '../db/client.js';
import { clips, dropLinks, dropUploads, users } from '../db/schema.js';
import { removeUpload } from '../uploads/tus.js';
import { thumbnailUrl } from '../clips/routes.js';

export type DropLinkRow = typeof dropLinks.$inferSelect;
export type DropUploadRow = typeof dropUploads.$inferSelect;

const HOUR_MS = 60 * 60 * 1000;
/** An upload that received nothing for this long gives its slot back. */
export const DROP_IDLE_MS = HOUR_MS;
export const MAX_OPEN_DROP_LINKS = 10;
export const MAX_DROP_CLIPS = 10;
export const SINGLE_TTL_MS = 7 * 24 * HOUR_MS;
export const MULTI_TTL_MS = 24 * HOUR_MS;
export const DROP_NOTE_MAX = 60;

export class TooManyDropLinksError extends Error {
  constructor() {
    super(`You can have ${MAX_OPEN_DROP_LINKS} open drop links at a time.`);
  }
}

/** A sender's token as stored. */
export const hashSender = (token: string): string => createHash('sha256').update(token).digest('hex');
/** What a sender's token looks like (the drop page makes 32 random bytes, base64url). */
export const SENDER_TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
export const DROP_CODE = /^[A-Za-z0-9_-]{22,64}$/;

export type DropLinkState = DropLink['state'];

/** `off` when turned off (or its maker is disabled), `used` once full, `expired` past its time. */
export function dropLinkState(link: DropLinkRow, now: Date, makerDisabled = false): DropLinkState {
  if (link.disabledAt || makerDisabled) return 'off';
  if (link.clipsReceived >= link.maxClips) return 'used';
  if (now >= link.expiresAt) return 'expired';
  return 'open';
}

/** Uploads still holding one of the link's slots: going, or being prepared. */
const holdsSlot = (now: Date) =>
  or(
    and(eq(dropUploads.state, 'uploading'), gt(dropUploads.lastActivityAt, new Date(now.getTime() - DROP_IDLE_MS))),
    inArray(dropUploads.state, ['storing', 'preparing', 'converting']),
  );

export async function createDropLink(
  db: Db,
  userId: string,
  opts: { kind: DropKind; maxClips?: number; note?: string | null },
  now = new Date(),
): Promise<DropLinkRow> {
  // Under a lock on the maker: requests sent at once would otherwise all pass the count.
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
    const open = await listDropLinkRows(tx, userId);
    if (open.filter((l) => dropLinkState(l, now) === 'open').length >= MAX_OPEN_DROP_LINKS) throw new TooManyDropLinksError();
    const single = opts.kind === 'single';
    const [row] = await tx
      .insert(dropLinks)
      .values({
        code: randomBytes(18).toString('base64url'),
        userId,
        note: opts.note?.trim() || null,
        kind: opts.kind,
        maxClips: single ? 1 : Math.min(Math.max(opts.maxClips ?? 2, 2), MAX_DROP_CLIPS),
        createdAt: now,
        expiresAt: new Date(now.getTime() + (single ? SINGLE_TTL_MS : MULTI_TTL_MS)),
      })
      .returning();
    return row!;
  });
}

export async function listDropLinkRows(db: Pick<Db, 'select'>, userId: string): Promise<DropLinkRow[]> {
  return db.select().from(dropLinks).where(eq(dropLinks.userId, userId)).orderBy(desc(dropLinks.createdAt));
}

export async function getDropLink(db: Db, id: string): Promise<DropLinkRow | null> {
  const [row] = await db.select().from(dropLinks).where(eq(dropLinks.id, id));
  return row ?? null;
}

/** A link and its maker by code, whatever its state; null for an unknown code. */
export async function findDropLink(
  db: Db,
  code: string,
): Promise<{ link: DropLinkRow; maker: { id: string; username: string; displayName: string; isAdmin: boolean; disabled: boolean } } | null> {
  if (!DROP_CODE.test(code)) return null;
  const [row] = await db
    .select({
      link: dropLinks,
      id: users.id,
      username: users.username,
      displayName: sql<string>`coalesce(nullif(${users.displayName}, ''), ${users.username})`,
      isAdmin: users.isAdmin,
      disabledAt: users.disabledAt,
    })
    .from(dropLinks)
    .innerJoin(users, eq(users.id, dropLinks.userId))
    .where(eq(dropLinks.code, code));
  if (!row) return null;
  return { link: row.link, maker: { id: row.id, username: row.username, displayName: row.displayName, isAdmin: row.isAdmin, disabled: !!row.disabledAt } };
}

/** Uploads holding a slot of the link now. */
export async function activeDropUploads(db: Db, linkId: string, now = new Date()): Promise<number> {
  const [row] = await db.select({ n: count() }).from(dropUploads).where(and(eq(dropUploads.dropLinkId, linkId), holdsSlot(now)));
  return Number(row?.n ?? 0);
}

/** Clips the link still takes, counting uploads that are going. */
export async function remainingSlots(db: Db, link: DropLinkRow, now = new Date()): Promise<number> {
  return Math.max(0, link.maxClips - link.clipsReceived - (await activeDropUploads(db, link.id, now)));
}

/**
 * Takes one of the link's slots for `uploadId`, or says there's none left. The link's row is
 * locked meanwhile, so parallel uploads can't take more slots than there are.
 */
export async function reserveDropSlot(db: Db, linkId: string, uploadId: string, senderHash: string, now = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [link] = await tx.select().from(dropLinks).where(eq(dropLinks.id, linkId)).for('update');
    if (!link || dropLinkState(link, now) !== 'open') return false;
    const [active] = await tx.select({ n: count() }).from(dropUploads).where(and(eq(dropUploads.dropLinkId, linkId), holdsSlot(now)));
    if (link.clipsReceived + Number(active?.n ?? 0) >= link.maxClips) return false;
    await tx.insert(dropUploads).values({ uploadId, dropLinkId: linkId, senderHash, createdAt: now, lastActivityAt: now });
    return true;
  });
}

/** The sender's upload through `linkId`, still receiving bytes (not idle past `DROP_IDLE_MS`). */
export async function liveDropUpload(db: Db, linkId: string, uploadId: string, senderHash: string, now = new Date()): Promise<DropUploadRow | null> {
  const [row] = await db
    .select()
    .from(dropUploads)
    .where(
      and(
        eq(dropUploads.uploadId, uploadId),
        eq(dropUploads.dropLinkId, linkId),
        eq(dropUploads.senderHash, senderHash),
        eq(dropUploads.state, 'uploading'),
        gt(dropUploads.lastActivityAt, new Date(now.getTime() - DROP_IDLE_MS)),
      ),
    );
  return row ?? null;
}

export async function touchDropUpload(db: Db, uploadId: string, now = new Date()): Promise<void> {
  await db.update(dropUploads).set({ lastActivityAt: now }).where(eq(dropUploads.uploadId, uploadId));
}

/**
 * Gives back slots of uploads idle past `DROP_IDLE_MS` (their files and upload rows go too) and
 * forgets failed uploads after a day.
 */
export async function cleanupIdleDropUploads(db: Db, dataDir: string, now: Date): Promise<number> {
  const idle = await db
    .delete(dropUploads)
    .where(and(eq(dropUploads.state, 'uploading'), lt(dropUploads.lastActivityAt, new Date(now.getTime() - DROP_IDLE_MS))))
    .returning({ uploadId: dropUploads.uploadId });
  for (const { uploadId } of idle) await removeUpload(db, dataDir, uploadId);
  await db.delete(dropUploads).where(and(eq(dropUploads.state, 'failed'), lt(dropUploads.createdAt, new Date(now.getTime() - 24 * HOUR_MS))));
  return idle.length;
}

export async function turnOffDropLink(db: Db, id: string, now = new Date()): Promise<void> {
  await db.update(dropLinks).set({ disabledAt: now }).where(and(eq(dropLinks.id, id), isNull(dropLinks.disabledAt)));
}

/** A user's drop links with the clips that came through each, newest first. */
export async function listDropLinks(db: Db, userId: string, baseUrl: string, now = new Date()): Promise<DropLink[]> {
  const links = await listDropLinkRows(db, userId);
  if (links.length === 0) return [];
  const rows = await db
    .select({ id: clips.id, title: clips.title, sizeBytes: clips.sizeBytes, createdAt: clips.createdAt, dropLinkId: clips.dropLinkId, mediaVersion: clips.mediaVersion, thumbVersion: clips.thumbVersion })
    .from(clips)
    .where(and(eq(clips.visitor, true), eq(clips.userId, userId), isNull(clips.deletedAt), inArray(clips.dropLinkId, links.map((l) => l.id))))
    .orderBy(desc(clips.createdAt));
  const byLink = new Map<string, DropLinkClip[]>();
  for (const r of rows) {
    const list = byLink.get(r.dropLinkId!) ?? [];
    list.push({
      id: r.id,
      title: r.title,
      shareUrl: `${baseUrl}/c/${r.id}`,
      thumbnailUrl: thumbnailUrl(r, baseUrl),
      sizeBytes: r.sizeBytes,
      createdAt: r.createdAt.toISOString(),
    });
    byLink.set(r.dropLinkId!, list);
  }
  return links.map((l) => toDropLink(l, baseUrl, now, byLink.get(l.id) ?? []));
}

export function toDropLink(l: DropLinkRow, baseUrl: string, now: Date, linkClips: DropLinkClip[] = []): DropLink {
  return {
    id: l.id,
    code: l.code,
    url: `${baseUrl}/d/${l.code}`,
    note: l.note,
    kind: l.kind,
    maxClips: l.maxClips,
    clipsReceived: l.clipsReceived,
    createdAt: l.createdAt.toISOString(),
    expiresAt: l.expiresAt.toISOString(),
    state: dropLinkState(l, now),
    clips: linkClips,
  };
}
