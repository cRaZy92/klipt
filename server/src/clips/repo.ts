import { and, asc, count, desc, eq, gt, ilike, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { ClipReactions, GameCount, MyStorage } from '@klipt/shared';
import type { AuthUser } from '../auth/sessions.js';
import type { Db } from '../db/client.js';
import { clipFavorites, clipGuestTags, clipLabels, clipReactions, clipTags, clipViews, clips, gifs, labels, tagGuests, users } from '../db/schema.js';
import { displayNameOf, userRefColumns, type UserRefRow } from '../users/ref.js';
import { friendOf, friendsExpr, listFriendRows } from '../friends/repo.js';
import { blockedEitherWay, notBlockedBy } from '../safety/blocks.js';

export type ClipRow = typeof clips.$inferSelect;
export type Scope = 'feed' | 'mine' | 'user';
export interface ClipWithOwner {
  clip: ClipRow;
  owner: UserRefRow;
  /** Friends who watched it plus logged-out plays. */
  views: number;
  /** Friends in the clip, by username. */
  tagged: string[];
  /** Their display names, in the same order. */
  taggedNames: string[];
  /** People in the clip who aren't on Klipt, by name. */
  taggedGuests: string[];
  /** Starred by the viewer. */
  favorite: boolean;
  /** The owner's labels on it, oldest label first; only when the viewer is the owner. */
  labels?: string[] | null;
  /** "My honest reaction" counts and the viewer's own pick. */
  reactions?: ClipReactions;
}

export { displayNameOf };
const ownerExpr = userRefColumns;

/** The usernames tagged in a clip, alphabetically. */
const taggedExpr = sql<string[]>`coalesce((select array_agg(tu.username order by tu.username_key) from ${clipTags} ct join ${users} tu on tu.id = ct.user_id where ct.clip_id = ${clips.id}), '{}')`;
/** Their display names, in the same order. */
const taggedNamesExpr = sql<string[]>`coalesce((select array_agg(coalesce(nullif(tu.display_name, ''), tu.username) order by tu.username_key) from ${clipTags} ct join ${users} tu on tu.id = ct.user_id where ct.clip_id = ${clips.id}), '{}')`;

/** The names of the people not on Klipt tagged in a clip, alphabetically. */
const taggedGuestsExpr = sql<string[]>`coalesce((select array_agg(tg.name order by tg.name_key) from ${clipGuestTags} cg join ${tagGuests} tg on tg.id = cg.guest_id where cg.clip_id = ${clips.id}), '{}')`;

/** Whether `userId` starred the clip (false for a logged-out viewer). */
function favoriteExpr(userId: string | null | undefined): SQL<boolean> {
  if (!userId) return sql<boolean>`false`;
  return sql<boolean>`exists (select 1 from ${clipFavorites} cf where cf.clip_id = ${clips.id} and cf.user_id = ${userId})`;
}

/** The viewer's labels on a clip, oldest label first; null unless the viewer owns the clip. */
function labelsExpr(userId: string | null | undefined): SQL<string[] | null> {
  if (!userId) return sql<null>`null`;
  return sql<string[] | null>`case when ${clips.userId} = ${userId} then coalesce((select array_agg(l.id order by l.created_at, l.id) from ${clipLabels} cl join ${labels} l on l.id = cl.label_id where cl.clip_id = ${clips.id} and l.user_id = ${userId}), '{}') end`;
}

/**
 * A clip's reactions: counts per emoji (leaving out users its owner blocked, or who blocked the
 * owner, except the viewer themselves) and the reaction of `userId`, or of the logged-out browser `visitorId`.
 */
function reactionsExpr(userId: string | null | undefined, visitorId?: string | null): SQL<ClipReactions> {
  const mine = userId
    ? sql`(select cr.emoji from ${clipReactions} cr where cr.clip_id = ${clips.id} and cr.user_id = ${userId})`
    : visitorId
      ? sql`(select cr.emoji from ${clipReactions} cr where cr.clip_id = ${clips.id} and cr.visitor_id = ${visitorId})`
      : sql`null::text`;
  // Your own reaction always counts for you, so a block isn't given away by a missing +1.
  const self = userId ? sql`cr.user_id = ${userId}` : sql`false`;
  return sql<ClipReactions>`jsonb_build_object(
    'counts', coalesce((select jsonb_object_agg(r.emoji, r.n) from (
      select cr.emoji, count(*)::int as n from ${clipReactions} cr
      where cr.clip_id = ${clips.id} and (cr.user_id is null or ${self} or not ${blockedEitherWay(sql`${clips.userId}`, sql`cr.user_id`)})
      group by cr.emoji) r), '{}'::jsonb),
    'mine', ${mine})`;
}

/** Clips `username` is tagged in. */
function taggedIn(usernameKey: string): SQL {
  return sql`exists (select 1 from ${clipTags} ct join ${users} tu on tu.id = ct.user_id where ct.clip_id = ${clips.id} and tu.username_key = ${usernameKey})`;
}

/** A clip's view count: its logged-in viewers plus its logged-out plays. */
const viewsExpr = sql<number>`(${clips.anonViews} + (select count(*) from ${clipViews} where ${clipViews.clipId} = ${clips.id}))::int`;

/** When the clip was recorded, or uploaded when that's unknown: what "oldest first" goes by. */
const recordedExpr = sql<Date>`coalesce(${clips.recordedAt}, ${clips.createdAt})`;

export class InvalidCursorError extends Error {}

/** A list's order: newest first (the default), oldest first, or most viewed first. */
export const CLIP_SORTS = ['new', 'old', 'views'] as const;
export type ClipSort = (typeof CLIP_SORTS)[number];

/** Most viewed pages by position (views keep changing, so there's no stable key to resume from). */
function encodeOffset(offset: number): string {
  return Buffer.from(`#${offset}`).toString('base64url');
}

function decodeOffset(cursor: string): number {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const n = Number(raw.slice(1));
  if (!raw.startsWith('#') || !Number.isInteger(n) || n < 0 || n > 100_000) throw new InvalidCursorError('invalid cursor');
  return n;
}

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 60;

export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
}

export function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const sep = raw.indexOf('|');
  const iso = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  const createdAt = new Date(iso);
  if (sep < 0 || !id || Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== iso) {
    throw new InvalidCursorError('invalid cursor');
  }
  return { createdAt, id };
}

/**
 * Clips `viewerId` may find in lists: their own, Public ones, and Friends ones of their friends.
 * Logged out (null): Public ones. Link-only clips of others never (their link still opens them).
 */
export function canSee(viewerId: string | null): SQL {
  if (!viewerId) return eq(clips.visibility, 'public');
  return or(
    eq(clips.userId, viewerId),
    eq(clips.visibility, 'public'),
    and(eq(clips.visibility, 'friends'), friendOf(viewerId, clips.userId)),
  )!;
}

/**
 * What every list leaves out, whatever its scope: deleted clips (in their owner's trash), clips an
 * admin hid (except your own), and clips of anyone you blocked or who blocked you.
 */
export function safetyCondition(viewerId: string | null): SQL {
  // Visitor clips (sent through a drop link) are in no list at all: they're reached by their link.
  if (!viewerId) return and(eq(clips.visitor, false), isNull(clips.hiddenAt), isNull(clips.deletedAt))!;
  return and(eq(clips.visitor, false), isNull(clips.deletedAt), or(isNull(clips.hiddenAt), eq(clips.userId, viewerId)), notBlockedBy(viewerId, clips.userId))!;
}

/** Whether a clip came through a drop link: it can then only be renamed or deleted. */
export const isVisitorClip = (clip: Pick<ClipRow, 'visitor'>): boolean => clip.visitor;

/** Whether `viewer` may open a clip an admin hid: its owner and admins only. */
export function mayOpenHidden(clip: Pick<ClipRow, 'userId' | 'hiddenAt'>, viewer: Pick<AuthUser, 'id' | 'isAdmin'> | null | undefined): boolean {
  return clip.hiddenAt === null || (!!viewer && (viewer.id === clip.userId || viewer.isAdmin));
}

/**
 * Which clips a list shows.
 * - `feed`: your own clips and your friends' Friends and Public ones (no strangers' Public clips).
 * - `user` (a profile): the user's own clips you may see (all of them on your own profile) and,
 *   unless `ownOnly`, clips they're tagged in. A tagged-in clip counts only when the profile is
 *   yours, Public or a friend's, you may see the clip, and its uploader is the profile's friend.
 */
function scopeCondition(viewer: AuthUser | null, scope: Scope, username?: string, ownOnly = false): SQL {
  if (scope === 'mine') return viewer ? eq(clips.userId, viewer.id) : sql`false`;
  if (scope === 'feed') {
    if (!viewer) return sql`false`;
    // Yours and your friends' clips, never link-only ones (yours stay in My clips).
    return and(sql`${clips.visibility} <> 'link'`, or(eq(clips.userId, viewer.id), friendOf(viewer.id, clips.userId)))!;
  }
  const key = (username ?? '').toLowerCase();
  const isSelf = !!viewer && key === viewer.username.toLowerCase();
  const profileId = sql`(select pu.id from ${users} pu where pu.username_key = ${key})`;
  // By the clip's own column, so its index finds the profile's clips.
  const owner = sql`${clips.userId} = ${profileId}`;
  const own = isSelf ? owner : and(owner, canSee(viewer?.id ?? null))!;
  if (ownOnly) return own;
  const fullProfile = isSelf
    ? sql`true`
    : viewer
      ? or(sql`exists (select 1 from ${users} pu where pu.username_key = ${key} and pu.profile_visibility = 'public')`, friendsExpr(viewer.id, profileId))!
      : sql`exists (select 1 from ${users} pu where pu.username_key = ${key} and pu.profile_visibility = 'public')`;
  const tagged = and(fullProfile, taggedIn(key), canSee(viewer?.id ?? null), friendOf(profileId, clips.userId))!;
  // Everything `own` and `tagged` can match, found through indexes: without it, the "or" of the two
  // makes the database check every clip on the server.
  const candidates = sql`${clips.id} in (select c.id from ${clips} c where c.user_id = ${profileId}
    union all select ct.clip_id from ${clipTags} ct where ct.user_id = ${profileId})`;
  return and(candidates, or(own, tagged))!;
}

/**
 * Search: every word must appear (case-insensitive) in the title, the game or the uploader's name.
 * Blank text matches everything.
 */
export function searchCondition(text: string | undefined): SQL | undefined {
  const words = (text ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
  if (words.length === 0) return undefined;
  return and(
    ...words.map((word) => {
      const pattern = `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      return or(ilike(clips.title, pattern), ilike(clips.gameName, pattern), ilike(users.username, pattern), ilike(users.displayName, pattern));
    }),
  );
}

/** Clips with everything shown about them, as `viewerId` (or the logged-out browser `visitorId`) sees them. */
function selectClips(db: Db, viewerId?: string | null, visitorId?: string | null) {
  return db
    .select({ clip: clips, owner: ownerExpr, views: viewsExpr, tagged: taggedExpr, taggedNames: taggedNamesExpr, taggedGuests: taggedGuestsExpr, favorite: favoriteExpr(viewerId), labels: labelsExpr(viewerId), reactions: reactionsExpr(viewerId, visitorId) })
    .from(clips)
    .innerJoin(users, eq(users.id, clips.userId));
}

function toClipWithOwner(row: Awaited<ReturnType<typeof selectClips>>[number]): ClipWithOwner {
  return { ...row, views: Number(row.views), tagged: row.tagged ?? [], taggedNames: row.taggedNames ?? [], taggedGuests: row.taggedGuests ?? [], favorite: !!row.favorite };
}

export async function listClips(
  db: Db,
  viewer: AuthUser | null,
  q: {
    scope: Scope;
    username?: string;
    game?: string;
    search?: string;
    withMe?: boolean;
    kind?: 'clip' | 'screenshot';
    /** Only clips the viewer starred that they may still see (link-only ones included: starring needed the link). */
    favorites?: boolean;
    sort?: ClipSort;
    cursor?: string;
    limit?: number;
  },
): Promise<{ items: ClipWithOwner[]; nextCursor: string | null }> {
  const sort = q.sort ?? 'new';
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  const conds: (SQL | undefined)[] = [
    q.favorites
      ? and(
          favoriteExpr(viewer?.id),
          // Your own starred clips in My clips; anywhere else, every starred clip you may still see.
          q.scope === 'mine' ? scopeCondition(viewer, q.scope, q.username) : or(canSee(viewer?.id ?? null), eq(clips.visibility, 'link')),
        )
      : scopeCondition(viewer, q.scope, q.username),
  ];
  conds.push(safetyCondition(viewer?.id ?? null));
  if (q.game) conds.push(eq(clips.gameName, q.game));
  conds.push(searchCondition(q.search));
  if (q.withMe) conds.push(viewer ? taggedIn(viewer.username.toLowerCase()) : sql`false`);
  if (q.kind) conds.push(eq(clips.kind, q.kind));
  let offset = 0;
  if (q.cursor && sort === 'views') offset = decodeOffset(q.cursor);
  else if (q.cursor) {
    const c = decodeCursor(q.cursor);
    if (sort === 'old') {
      // Bound as text: a raw expression doesn't map a Date the way a column does.
      const at = sql`${c.createdAt.toISOString()}::timestamptz`;
      conds.push(or(sql`${recordedExpr} > ${at}`, and(sql`${recordedExpr} = ${at}`, gt(clips.id, c.id))));
    } else {
      conds.push(or(lt(clips.createdAt, c.createdAt), and(eq(clips.createdAt, c.createdAt), lt(clips.id, c.id))));
    }
  }
  const order =
    sort === 'old' ? [asc(recordedExpr), asc(clips.id)]
    : sort === 'views' ? [desc(viewsExpr), desc(clips.createdAt), desc(clips.id)]
    : [desc(clips.createdAt), desc(clips.id)];
  const rows = await selectClips(db, viewer?.id)
    .where(and(...conds))
    .orderBy(...order)
    .limit(limit + 1)
    .offset(offset);
  const items = rows.slice(0, limit).map(toClipWithOwner);
  const last = items[items.length - 1];
  const more = rows.length > limit && last;
  const nextCursor =
    !more ? null
    : sort === 'views' ? encodeOffset(offset + limit)
    : encodeCursor(sort === 'old' ? (last.clip.recordedAt ?? last.clip.createdAt) : last.clip.createdAt, last.clip.id);
  return { items, nextCursor };
}

export interface ProfileStats {
  clips: number;
  views: number;
  /** The clip with the most views; null when none has any. */
  top: { id: string; title: string; views: number } | null;
}

/** A profile's totals over the clips `viewer` may see there (feed clips, or all for your own). */
export async function getProfileStats(db: Db, viewer: AuthUser | null, username: string): Promise<ProfileStats> {
  const where = and(scopeCondition(viewer, 'user', username, true), safetyCondition(viewer?.id ?? null));
  const [totals] = await db
    .select({ clips: sql<number>`count(*)::int`, views: sql<number>`coalesce(sum(${viewsExpr}), 0)::int` })
    .from(clips)
    .innerJoin(users, eq(users.id, clips.userId))
    .where(where);
  const [top] = await db
    .select({ id: clips.id, title: clips.title, views: viewsExpr })
    .from(clips)
    .innerJoin(users, eq(users.id, clips.userId))
    .where(where)
    .orderBy(desc(viewsExpr), desc(clips.createdAt))
    .limit(1);
  return {
    clips: Number(totals!.clips),
    views: Number(totals!.views),
    top: top && Number(top.views) > 0 ? { id: top.id, title: top.title, views: Number(top.views) } : null,
  };
}

export async function listGames(
  db: Db,
  viewer: AuthUser | null,
  scope: Scope,
  username?: string,
): Promise<GameCount[]> {
  const rows = await db
    .select({
      gameName: clips.gameName,
      steamAppId: sql<number | null>`max(${clips.steamAppId})`,
      count: count(),
    })
    .from(clips)
    .innerJoin(users, eq(users.id, clips.userId))
    .where(and(scopeCondition(viewer, scope, username), safetyCondition(viewer?.id ?? null), sql`${clips.gameName} is not null`))
    .groupBy(clips.gameName)
    .orderBy(desc(count()), clips.gameName);
  return rows.map((r) => ({ gameName: r.gameName!, steamAppId: r.steamAppId ?? null, count: Number(r.count) }));
}

/** Your clips and GIFs on the server, and the bytes they take together. */
export async function getUserStorage(db: Db, userId: string): Promise<MyStorage> {
  const sizes = (table: typeof clips | typeof gifs, extra?: SQL) =>
    db
      // Clips in the trash still take space until they're removed for good, but aren't counted.
      .select({ n: table === clips ? sql<number>`(count(*) filter (where ${clips.deletedAt} is null))::int` : sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${table.sizeBytes}), 0)::float8` })
      .from(table)
      .where(and(eq(table.userId, userId), extra));
  const [[c], [v], [g]] = await Promise.all([sizes(clips, eq(clips.visitor, false)), sizes(clips, eq(clips.visitor, true)), sizes(gifs)]);
  return {
    clips: Number(c!.n),
    gifs: Number(g!.n),
    bytes: Number(c!.bytes) + Number(g!.bytes),
    visitorClips: Number(v!.n),
    visitorBytes: Number(v!.bytes),
  };
}

/**
 * Counts a play of `clipId`: a logged-in viewer once (never the owner), a logged-out one every
 * time. Returns the clip's owner and whether the play counted; null when the clip doesn't exist.
 */
export async function recordView(db: Db, clipId: string, viewerId: string | null): Promise<{ owner: string; counted: boolean } | null> {
  const [clip] = await db.select({ userId: clips.userId }).from(clips).where(and(eq(clips.id, clipId), isNull(clips.deletedAt)));
  if (!clip) return null;
  if (viewerId === null) {
    await db.update(clips).set({ anonViews: sql`${clips.anonViews} + 1` }).where(eq(clips.id, clipId));
    return { owner: clip.userId, counted: true };
  }
  if (viewerId === clip.userId) return { owner: clip.userId, counted: false };
  const added = await db.insert(clipViews).values({ clipId, userId: viewerId }).onConflictDoNothing().returning({ clipId: clipViews.clipId });
  return { owner: clip.userId, counted: added.length > 0 };
}

/** The friends who watched `clipId`, first viewer first. */
export async function listViewers(db: Db, clipId: string): Promise<(UserRefRow & { viewedAt: string })[]> {
  const rows = await db
    .select({ ...userRefColumns, viewedAt: clipViews.viewedAt })
    .from(clipViews)
    .innerJoin(users, eq(users.id, clipViews.userId))
    .where(eq(clipViews.clipId, clipId))
    .orderBy(clipViews.viewedAt, users.username);
  return rows.map((r) => ({ ...r, viewedAt: r.viewedAt.toISOString() }));
}

export class UnknownUserError extends Error {
  constructor(public username: string) {
    super(`No user called ${username}.`);
  }
}

/**
 * The user ids for tagging `names` in a clip of `ownerId`: case-insensitive, duplicates and the
 * owner dropped. Throws UnknownUserError for a name that isn't an active friend of the owner (the
 * same error as for no such user, so tagging can't tell who exists).
 */
export async function resolveTags(db: Db, ownerId: string, names: string[]): Promise<string[]> {
  const keys = [...new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean))];
  if (keys.length === 0) return [];
  const rows = await db
    .select({ id: users.id, key: users.usernameKey })
    .from(users)
    .where(and(inArray(users.usernameKey, keys), isNull(users.disabledAt), or(eq(users.id, ownerId), friendsExpr(ownerId, users.id))));
  const missing = keys.find((k) => !rows.some((r) => r.key === k));
  if (missing) throw new UnknownUserError(names.find((n) => n.trim().toLowerCase() === missing)!.trim());
  return rows.filter((r) => r.id !== ownerId).map((r) => r.id);
}

/**
 * Locks clip `clipId`'s row until the transaction `tx` ends. Changes that replace a clip's tags or
 * labels (delete all, insert the new ones) take it first: two at once would both insert the same
 * row and one would fail.
 */
export async function lockClip(tx: Pick<Db, 'select'>, clipId: string): Promise<void> {
  await tx.select({ id: clips.id }).from(clips).where(eq(clips.id, clipId)).for('no key update');
}

/** Replaces the friends tagged in `clipId`. Run in a transaction: it locks the clip (see [`lockClip`]). */
export async function setTags(db: Pick<Db, 'select' | 'delete' | 'insert'>, clipId: string, userIds: string[]): Promise<void> {
  await lockClip(db, clipId);
  await db.delete(clipTags).where(eq(clipTags.clipId, clipId));
  if (userIds.length > 0) await db.insert(clipTags).values(userIds.map((userId) => ({ clipId, userId })));
}

/** Your friends, for picking who to tag. */
export async function listFriendRefs(db: Db, userId: string): Promise<UserRefRow[]> {
  return (await listFriendRows(db, userId)).friends;
}

/**
 * A clip; `favorite` says whether `viewerId` starred it, `reactions.mine` what `viewerId` (or, logged
 * out, the browser `visitorId`) reacted with.
 */
export async function getClip(
  db: Db,
  id: string,
  viewerId?: string | null,
  visitorId?: string | null,
  opts: { includeDeleted?: boolean } = {},
): Promise<ClipWithOwner | null> {
  const [row] = await selectClips(db, viewerId, visitorId)
    // A clip in its owner's Recently deleted is gone, for its owner too (the trash list is their way in).
    .where(opts.includeDeleted ? eq(clips.id, id) : and(eq(clips.id, id), isNull(clips.deletedAt)));
  return row ? toClipWithOwner(row) : null;
}

/** Clips in `userId`'s Recently deleted, the most recently deleted first. */
export async function listDeletedClips(db: Db, userId: string): Promise<ClipWithOwner[]> {
  const rows = await selectClips(db, userId)
    .where(and(eq(clips.userId, userId), isNotNull(clips.deletedAt)))
    .orderBy(desc(clips.deletedAt), desc(clips.id));
  return rows.map(toClipWithOwner);
}

/** How many clips a share page offers to play next, at most. */
export const UP_NEXT_LIMIT = 20;

/**
 * What a share page offers when its video ends: other Public videos of the same uploader, those
 * of the same game first, each group in random order. The page plays the first one this browser
 * tab hasn't watched yet. Only Public ones, so the page never reveals a Friends or link-only clip
 * to whoever opened the link.
 */
export async function listUpNext(db: Db, current: Pick<ClipRow, 'id' | 'userId' | 'gameName'>, limit = UP_NEXT_LIMIT): Promise<ClipWithOwner[]> {
  const rows = await db
    .select({ clip: clips, owner: ownerExpr, views: viewsExpr })
    .from(clips)
    .innerJoin(users, eq(users.id, clips.userId))
    .where(
      and(
        eq(clips.userId, current.userId),
        sql`${clips.id} <> ${current.id}`,
        eq(clips.visibility, 'public'),
        eq(clips.kind, 'clip'),
        isNull(clips.hiddenAt),
        isNull(clips.deletedAt),
      ),
    )
    .orderBy(sql`(${clips.gameName} is not distinct from ${current.gameName}) desc`, sql`random()`)
    .limit(limit);
  return rows.map((row) => ({ ...row, views: Number(row.views), tagged: [], taggedNames: [], taggedGuests: [], favorite: false }));
}

/**
 * The clips `ownerId` starred that `viewer` may see, most recently starred first: their built-in
 * Favorites album. On your own, link-only clips you starred count too (starring needed the link).
 */
export async function listFavoritesOf(
  db: Db,
  viewer: AuthUser | null,
  ownerId: string,
  limit: number,
): Promise<{ items: ClipWithOwner[]; lastStarredAt: Date | null }> {
  const rows = await db
    .select({ clip: clips, owner: ownerExpr, views: viewsExpr, tagged: taggedExpr, taggedNames: taggedNamesExpr, taggedGuests: taggedGuestsExpr, favorite: favoriteExpr(viewer?.id), reactions: reactionsExpr(viewer?.id), starredAt: clipFavorites.createdAt })
    .from(clipFavorites)
    .innerJoin(clips, eq(clips.id, clipFavorites.clipId))
    .innerJoin(users, eq(users.id, clips.userId))
    .where(favoritesOfCondition(viewer, ownerId))
    .orderBy(desc(clipFavorites.createdAt), desc(clips.id))
    .limit(limit);
  return {
    items: rows.map(({ starredAt: _, ...r }) => ({ ...r, views: Number(r.views), tagged: r.tagged ?? [], taggedNames: r.taggedNames ?? [], taggedGuests: r.taggedGuests ?? [], favorite: !!r.favorite })),
    lastStarredAt: rows[0]?.starredAt ?? null,
  };
}

/** Which of `ownerId`'s stars `viewer` sees in their Favorites album (joined on clips and owners). */
function favoritesOfCondition(viewer: AuthUser | null, ownerId: string): SQL {
  const self = viewer?.id === ownerId;
  const visible = self ? or(canSee(ownerId), eq(clips.visibility, 'link'))! : canSee(viewer?.id ?? null);
  return and(eq(clipFavorites.userId, ownerId), visible, safetyCondition(viewer?.id ?? null), isNull(users.disabledAt))!;
}

/** How many clips `listFavoritesOf` would list (at most `limit`), and the newest one for the cover. */
export async function favoritesSummaryOf(
  db: Db,
  viewer: AuthUser | null,
  ownerId: string,
  limit: number,
): Promise<{ count: number; cover: Pick<ClipRow, 'id' | 'mediaVersion' | 'thumbVersion'> | null }> {
  const [row] = await db
    .select({ id: clips.id, mediaVersion: clips.mediaVersion, thumbVersion: clips.thumbVersion, count: sql<number>`count(*) over ()::int` })
    .from(clipFavorites)
    .innerJoin(clips, eq(clips.id, clipFavorites.clipId))
    .innerJoin(users, eq(users.id, clips.userId))
    .where(favoritesOfCondition(viewer, ownerId))
    .orderBy(desc(clipFavorites.createdAt), desc(clips.id))
    .limit(1);
  if (!row) return { count: 0, cover: null };
  const { count: n, ...cover } = row;
  return { count: Math.min(Number(n), limit), cover };
}

/** Stars or unstars `clipId` for `userId`. False when the clip doesn't exist. */
export async function setFavorite(db: Db, clipId: string, userId: string, favorite: boolean): Promise<boolean> {
  const [clip] = await db.select({ id: clips.id }).from(clips).where(and(eq(clips.id, clipId), isNull(clips.deletedAt)));
  if (!clip) return false;
  if (favorite) await db.insert(clipFavorites).values({ clipId, userId }).onConflictDoNothing();
  else await db.delete(clipFavorites).where(and(eq(clipFavorites.clipId, clipId), eq(clipFavorites.userId, userId)));
  return true;
}
