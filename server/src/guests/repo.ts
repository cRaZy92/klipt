import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { clipGuestTags, clipTags, clips, invites, tagGuests, users } from '../db/schema.js';
import { activeInvite } from '../admin/queries.js';

/** The longest name a guest can have. */
export const GUEST_NAME_MAX = 40;

/** A guest's name as stored: trimmed, inner whitespace collapsed; null when empty or too long. */
export function cleanGuestName(name: string): string | null {
  // Control characters out, so a name can't break a line or an HTML attribute's look.
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length >= 1 && clean.length <= GUEST_NAME_MAX ? clean : null;
}

export const guestKey = (name: string) => name.toLowerCase();

export class InvalidGuestNameError extends Error {
  constructor(public guestName: string) {
    super(`Names of people not on Klipt are 1-${GUEST_NAME_MAX} characters.`);
  }
}

/** `names` cleaned, duplicates (any case) dropped, in their first spelling. Throws InvalidGuestNameError. */
export function cleanGuestNames(names: string[]): string[] {
  const out = new Map<string, string>();
  for (const raw of names) {
    const name = cleanGuestName(raw);
    if (!name) throw new InvalidGuestNameError(raw);
    if (!out.has(guestKey(name))) out.set(guestKey(name), name);
  }
  return [...out.values()];
}

type Tx = Pick<Db, 'select' | 'insert' | 'delete' | 'update'>;

/**
 * Replaces the people not on Klipt tagged in `clipId` (a clip of `ownerId`) with `names` (already
 * cleaned). A name the owner used before is the same guest; a new one is made.
 */
export async function setGuestTags(tx: Tx, ownerId: string, clipId: string, names: string[]): Promise<void> {
  // One change to the owner's guests at a time: another clip's change may delete a guest (no
  // longer in any clip) just as this one tags a clip with it, or both may tag the same clip.
  await tx.select({ id: users.id }).from(users).where(eq(users.id, ownerId)).for('no key update');
  await tx.delete(clipGuestTags).where(eq(clipGuestTags.clipId, clipId));
  if (names.length > 0) {
    await tx
      .insert(tagGuests)
      .values(names.map((name) => ({ ownerId, name, nameKey: guestKey(name) })))
      .onConflictDoNothing();
    const rows = await tx
      .select({ id: tagGuests.id })
      .from(tagGuests)
      .where(and(eq(tagGuests.ownerId, ownerId), inArray(tagGuests.nameKey, names.map(guestKey))));
    if (rows.length > 0) await tx.insert(clipGuestTags).values(rows.map((r) => ({ clipId, guestId: r.id })));
  }
  await pruneGuests(tx, ownerId);
}

/** Drops the owner's guests who are in no clip any more and have no invite link waiting for them. */
export async function pruneGuests(tx: Pick<Db, 'delete'>, ownerId: string): Promise<void> {
  await tx
    .delete(tagGuests)
    .where(
      and(
        eq(tagGuests.ownerId, ownerId),
        sql`not exists (select 1 from ${clipGuestTags} where ${clipGuestTags.guestId} = ${tagGuests.id})`,
        sql`not exists (select 1 from ${invites} where ${invites.guestId} = ${tagGuests.id} and ${activeInvite()})`,
      ),
    );
}

export interface GuestRow {
  id: string;
  name: string;
  /** Clips they're tagged in. */
  clips: number;
  /** The code of a working invite link made for them, if any. */
  inviteCode: string | null;
  inviteExpiresAt: Date | null;
}

/** The people not on Klipt `ownerId` tagged (in a clip, or with an invite link waiting), by name. */
export async function listGuests(db: Db, ownerId: string): Promise<GuestRow[]> {
  const rows = await db
    .select({
      id: tagGuests.id,
      name: tagGuests.name,
      clips: sql<number>`(select count(*) from ${clipGuestTags} where ${clipGuestTags.guestId} = ${tagGuests.id})::int`,
      invite: sql<{ code: string; expiresAt: string } | null>`(select json_build_object('code', i.code, 'expiresAt', i.expires_at) from ${invites} i
        where i.guest_id = ${tagGuests.id} and i.used_by is null and i.revoked_at is null and i.expires_at > now()
        order by i.created_at desc limit 1)`,
    })
    .from(tagGuests)
    // One whose clips are all gone stays out of sight (and is the same guest if tagged again).
    .where(
      and(
        eq(tagGuests.ownerId, ownerId),
        sql`(exists (select 1 from ${clipGuestTags} where ${clipGuestTags.guestId} = ${tagGuests.id})
          or exists (select 1 from ${invites} where ${invites.guestId} = ${tagGuests.id} and ${activeInvite()}))`,
      ),
    )
    .orderBy(tagGuests.nameKey);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    clips: Number(r.clips),
    inviteCode: r.invite?.code ?? null,
    inviteExpiresAt: r.invite ? new Date(r.invite.expiresAt) : null,
  }));
}

/** `ownerId`'s guest `guestId`, or null. */
export async function getGuest(db: Pick<Db, 'select'>, ownerId: string, guestId: string) {
  const [row] = await db.select().from(tagGuests).where(and(eq(tagGuests.id, guestId), eq(tagGuests.ownerId, ownerId)));
  return row ?? null;
}

/**
 * Turns every tag of guest `guestId` into a tag of `userId` (already in a clip: nothing doubles)
 * and removes the guest. Returns the clips that changed. The caller checks `userId` may be tagged.
 */
export async function linkGuest(tx: Tx, guestId: string, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ clipId: clipGuestTags.clipId })
    .from(clipGuestTags)
    .innerJoin(clips, eq(clips.id, clipGuestTags.clipId))
    // Never a tag of someone in their own clip.
    .where(and(eq(clipGuestTags.guestId, guestId), sql`${clips.userId} <> ${userId}::uuid`));
  const clipIds = rows.map((r) => r.clipId);
  if (clipIds.length > 0) await tx.insert(clipTags).values(clipIds.map((clipId) => ({ clipId, userId }))).onConflictDoNothing();
  await tx.delete(tagGuests).where(eq(tagGuests.id, guestId));
  return clipIds;
}

/** Renames a guest. False when the owner has another guest by that name. */
export async function renameGuest(db: Db, ownerId: string, guestId: string, name: string): Promise<boolean> {
  const [clash] = await db
    .select({ id: tagGuests.id })
    .from(tagGuests)
    .where(and(eq(tagGuests.ownerId, ownerId), eq(tagGuests.nameKey, guestKey(name)), sql`${tagGuests.id} <> ${guestId}::uuid`));
  if (clash) return false;
  await db.update(tagGuests).set({ name, nameKey: guestKey(name) }).where(and(eq(tagGuests.id, guestId), eq(tagGuests.ownerId, ownerId)));
  return true;
}

/** The invite link of `code` was made for a guest: their id, while that guest still exists. */
export async function guestOfInvite(db: Pick<Db, 'select'>, code: string): Promise<{ id: string; name: string; clips: number } | null> {
  const [row] = await db
    .select({
      id: tagGuests.id,
      name: tagGuests.name,
      clips: sql<number>`(select count(*) from ${clipGuestTags} where ${clipGuestTags.guestId} = ${tagGuests.id})::int`,
    })
    .from(invites)
    .innerJoin(tagGuests, eq(tagGuests.id, invites.guestId))
    .where(eq(invites.code, code));
  return row ? { ...row, clips: Number(row.clips) } : null;
}
