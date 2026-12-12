import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { AdminVisitorClip, AdminGif, AdminStats, AdminTranscodes, AdminUser, FeedbackItem, TranscodeJob } from '@klipt/shared';
import { transcodeCounts, type Transcoder } from '../clips/transcoder.js';
import type { Db } from '../db/client.js';
import type { DiskGuard } from '../disk.js';
import { clips, feedback, gifs, invites, sessions, users } from '../db/schema.js';
import { toGif } from '../gifs/routes.js';
import { thumbnailUrl } from '../clips/routes.js';
import { displayNameOf } from '../clips/repo.js';
import { avatarUrl } from '../users/ref.js';

/** An invite that is unused, not revoked and not expired. Single source of truth for invite validity. */
export const activeInvite = (now: Date = new Date()) =>
  and(isNull(invites.usedBy), isNull(invites.revokedAt), gt(invites.expiresAt, now))!;

export async function listAdminUsers(db: Db, baseUrl: string): Promise<AdminUser[]> {
  const rows = await db
    .select({
      id: users.id,
      username: users.username,
      displayName: displayNameOf(users),
      avatarVersion: users.avatarVersion,
      isAdmin: users.isAdmin,
      disabledAt: users.disabledAt,
      lastSeenAt: sql<string | null>`(select max(s.last_used_at) from ${sessions} s where s.user_id = ${users.id})`,
      app: sql<{ version: string | null; os: string | null; gpu: string | null; lastUsedAt: string } | null>`(
        select json_build_object('version', s.app_version, 'os', s.os, 'gpu', s.gpu, 'lastUsedAt', s.last_used_at)
        from ${sessions} s where s.user_id = ${users.id} and s.kind = 'desktop'
        order by (s.app_version is not null) desc, s.last_used_at desc limit 1)`,
      createdAt: users.createdAt,
      // Clips in the trash take space but aren't counted.
      clipCount: sql<number>`(count(${clips.id}) filter (where ${clips.deletedAt} is null))::int`,
      clipBytes: sql<number>`coalesce(sum(${clips.sizeBytes}), 0)::float8`,
      // Subqueries: joining GIFs too would count each clip once per GIF.
      gifCount: sql<number>`(select count(*) from ${gifs} g where g.user_id = ${users.id})::int`,
      gifBytes: sql<number>`(select coalesce(sum(g.size_bytes), 0) from ${gifs} g where g.user_id = ${users.id})::float8`,
    })
    .from(users)
    .leftJoin(clips, and(eq(clips.userId, users.id), eq(clips.visitor, false)))
    .groupBy(users.id)
    .orderBy(users.createdAt);
  return rows.map((u) => ({
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    avatarUrl: avatarUrl(u, baseUrl),
    lastSeenAt: u.lastSeenAt ? new Date(u.lastSeenAt).toISOString() : null,
    app: u.app ? { ...u.app, lastUsedAt: new Date(u.app.lastUsedAt).toISOString() } : null,
    isAdmin: u.isAdmin,
    disabled: u.disabledAt !== null,
    clipCount: u.clipCount,
    gifCount: Number(u.gifCount),
    storageBytes: Number(u.clipBytes) + Number(u.gifBytes),
    createdAt: u.createdAt.toISOString(),
  }));
}

export async function getAdminStats(db: Db, disk: DiskGuard): Promise<AdminStats> {
  const [u] = await db.select({ n: sql<number>`count(*)::int` }).from(users);
  const [c] = await db
    .select({ n: sql<number>`(count(*) filter (where ${clips.deletedAt} is null))::int`, bytes: sql<number>`coalesce(sum(${clips.sizeBytes}), 0)::float8` })
    .from(clips);
  const [g] = await db
    .select({ n: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${gifs.sizeBytes}), 0)::float8` })
    .from(gifs);
  const { freeBytes, low } = await disk.status();
  return { users: u!.n, clips: c!.n, gifs: g!.n, storageBytes: Number(c!.bytes) + Number(g!.bytes), freeBytes, diskLow: low };
}

const GIF_LIMIT = 60;

/** Everyone's GIFs, newest first, for the admin page (their links are public, so they're moderated). */
export async function listAdminGifs(db: Db, baseUrl: string): Promise<AdminGif[]> {
  const rows = await db
    .select({ gif: gifs, username: users.username, displayName: displayNameOf(users) })
    .from(gifs)
    .innerJoin(users, eq(users.id, gifs.userId))
    .orderBy(desc(gifs.createdAt), desc(gifs.id))
    .limit(GIF_LIMIT);
  return rows.map((r) => {
    const { id, title, url, width, height, sizeBytes, createdAt } = toGif(r.gif, baseUrl);
    return { id, title, url, width, height, sizeBytes, createdAt, owner: { username: r.username, displayName: r.displayName } };
  });
}

const ACTIVE_LIMIT = 50;
const RECENT_LIMIT = 30;

/** The compression queue for the admin page: what's running, what waits, what finished lately. */
export async function getTranscodes(db: Db, transcoder: Transcoder): Promise<AdminTranscodes> {
  const counts = await transcodeCounts(db);
  const job = {
    clipId: clips.id,
    title: clips.title,
    owner: users.username,
    state: clips.transcodeState,
    durationMs: clips.durationMs,
    sizeBytes: clips.sizeBytes,
    originalBytes: clips.originalBytes,
    error: clips.transcodeError,
    startedAt: clips.transcodeStartedAt,
    finishedAt: clips.transcodeFinishedAt,
  };
  const [active, recent] = await Promise.all([
    db
      .select(job)
      .from(clips)
      .innerJoin(users, eq(users.id, clips.userId))
      .where(and(inArray(clips.transcodeState, ['running', 'queued']), isNull(clips.deletedAt)))
      // The running one first, then the order the worker takes them (newest first).
      .orderBy(sql`${clips.transcodeState} = 'running' desc`, desc(clips.createdAt), desc(clips.id))
      .limit(ACTIVE_LIMIT),
    db
      .select(job)
      .from(clips)
      .innerJoin(users, eq(users.id, clips.userId))
      .where(inArray(clips.transcodeState, ['done', 'skipped', 'failed']))
      .orderBy(sql`${clips.transcodeFinishedAt} desc nulls last`, desc(clips.id))
      .limit(RECENT_LIMIT),
  ]);
  const current = transcoder.status();
  const toJob = (r: (typeof active)[number]): TranscodeJob => ({
    ...r,
    state: r.state!,
    startedAt: r.startedAt?.toISOString() ?? null,
    finishedAt: r.finishedAt?.toISOString() ?? null,
    progress: r.state === 'running' ? (current?.clipId === r.clipId ? current.progress : 0) : null,
  });
  const { savedBytes, ...stateCounts } = counts;
  return { enabled: transcoder.enabled, counts: stateCounts, savedBytes, active: active.map(toJob), recent: recent.map(toJob) };
}

export interface WeekActivity {
  /** Monday of the week, YYYY-MM-DD in Slovak time. */
  week: string;
  clips: number;
  bytes: number;
}

const ACTIVITY_WEEKS = 12;
const WEEK_EXPR = sql<string>`to_char(date_trunc('week', ${clips.createdAt} at time zone 'Europe/Bratislava'), 'YYYY-MM-DD')`;

/** Mondays (YYYY-MM-DD, Slovak time) of the last `n` weeks, oldest first, ending with this week. */
export function lastMondays(n: number, now = new Date()): string[] {
  const local = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bratislava', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const today = new Date(`${local}T00:00:00Z`);
  const monday = new Date(today.getTime() - ((today.getUTCDay() + 6) % 7) * 86400000);
  return Array.from({ length: n }, (_, i) => new Date(monday.getTime() - (n - 1 - i) * 7 * 86400000).toISOString().slice(0, 10));
}

/** Uploads per week for the admin chart: the last 12 weeks, empty weeks included. */
export async function getActivity(db: Db, now = new Date()): Promise<WeekActivity[]> {
  const weeks = lastMondays(ACTIVITY_WEEKS, now);
  const rows = await db
    .select({ week: WEEK_EXPR, clips: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${clips.sizeBytes}), 0)::float8` })
    .from(clips)
    // A day of slack on the cutoff; weeks outside the list are dropped below.
    .where(and(gt(clips.createdAt, new Date(Date.parse(`${weeks[0]}T00:00:00Z`) - 86400000)), isNull(clips.deletedAt)))
    .groupBy(WEEK_EXPR);
  const byWeek = new Map(rows.map((r) => [r.week, r]));
  return weeks.map((week) => ({ week, clips: Number(byWeek.get(week)?.clips ?? 0), bytes: Number(byWeek.get(week)?.bytes ?? 0) }));
}

export interface GameShare {
  /** null for the "Other games" row that folds in the rest. */
  gameName: string | null;
  clips: number;
}

const TOP_GAMES = 6;

/** Clips per game across the whole server: the top six, then the rest folded into one row. */
export async function getGameShares(db: Db): Promise<GameShare[]> {
  const rows = await db
    .select({ gameName: clips.gameName, clips: sql<number>`count(*)::int` })
    .from(clips)
    .where(and(sql`${clips.gameName} is not null`, isNull(clips.deletedAt)))
    .groupBy(clips.gameName)
    .orderBy(sql`count(*) desc`, clips.gameName);
  const top: GameShare[] = rows.slice(0, TOP_GAMES).map((r) => ({ gameName: r.gameName, clips: Number(r.clips) }));
  const rest = rows.slice(TOP_GAMES).reduce((n, r) => n + Number(r.clips), 0);
  return rest > 0 ? [...top, { gameName: null, clips: rest }] : top;
}

/** Problem reports and ideas, newest first (open ones before resolved ones). */
export async function listFeedback(db: Db, limit = 100): Promise<FeedbackItem[]> {
  const rows = await db
    .select({
      id: feedback.id,
      kind: feedback.kind,
      message: feedback.message,
      source: feedback.source,
      system: feedback.system,
      hasLogs: sql<boolean>`(${feedback.logs} is not null and ${feedback.logs} <> '')`,
      createdAt: feedback.createdAt,
      resolvedAt: feedback.resolvedAt,
      username: users.username,
      displayName: displayNameOf(users),
    })
    .from(feedback)
    .innerJoin(users, eq(users.id, feedback.userId))
    .orderBy(sql`${feedback.resolvedAt} is not null`, desc(feedback.createdAt))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    message: r.message,
    source: r.source,
    system: r.system ?? null,
    hasLogs: !!r.hasLogs,
    createdAt: r.createdAt.toISOString(),
    resolvedAt: r.resolvedAt?.toISOString() ?? null,
    user: { username: r.username, displayName: r.displayName },
  }));
}

const VISITOR_LIMIT = 200;

/** Clips sent through drop links, newest first, with whose link each came through. */
export async function listVisitorClips(db: Db, baseUrl: string): Promise<AdminVisitorClip[]> {
  const rows = await db
    .select({
      clip: clips,
      views: sql<number>`(${clips.anonViews} + (select count(*) from clip_views v where v.clip_id = ${clips.id}))::int`,
      makerUsername: sql<string | null>`(select u.username from ${users} u join drop_links d on d.user_id = u.id where d.id = ${clips.dropLinkId})`,
      makerName: sql<string | null>`(select coalesce(nullif(u.display_name, ''), u.username) from ${users} u join drop_links d on d.user_id = u.id where d.id = ${clips.dropLinkId})`,
    })
    .from(clips)
    .where(and(eq(clips.visitor, true), isNull(clips.deletedAt)))
    .orderBy(desc(clips.createdAt), desc(clips.id))
    .limit(VISITOR_LIMIT);
  return rows.map(({ clip, views, makerUsername, makerName }) => ({
    id: clip.id,
    title: clip.title,
    shareUrl: `${baseUrl}/c/${clip.id}`,
    thumbnailUrl: thumbnailUrl(clip, baseUrl),
    sizeBytes: clip.sizeBytes,
    views: Number(views),
    createdAt: clip.createdAt.toISOString(),
    hidden: clip.hiddenAt !== null,
    maker: makerUsername ? { username: makerUsername, displayName: makerName ?? makerUsername } : null,
    dropLinkId: clip.dropLinkId,
  }));
}
