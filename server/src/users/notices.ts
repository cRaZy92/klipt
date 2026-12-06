import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { ReportReason, UserNotice } from '@klipt/shared';
import type { Db } from '../db/client.js';
import { userNotices } from '../db/schema.js';

type NoticeKind = UserNotice['kind'];

/**
 * Tells a user what an admin did about their clip or account and why (the Digital Services Act's
 * "statement of reasons"). They see it on the website and in the app.
 */
export async function addNotice(
  db: Pick<Db, 'insert'>,
  n: { userId: string; kind: NoticeKind; clipId?: string | null; clipTitle?: string | null; reason?: ReportReason | null },
): Promise<void> {
  await db.insert(userNotices).values({
    userId: n.userId,
    kind: n.kind,
    clipId: n.kind === 'clip_deleted' ? null : (n.clipId ?? null),
    clipTitle: n.clipTitle ?? null,
    reason: n.reason ?? null,
  });
}

/**
 * How many notices the user hasn't seen, in a query over `users`. Names `"users"."id"` itself: a
 * column from a one-table select renders bare (`"id"`), which here would mean the notice's own id.
 */
export const unseenNoticesExpr = () =>
  sql<number>`(select count(*) from ${userNotices} un where un.user_id = ${sql.raw('"users"."id"')} and un.seen_at is null)::int`;

const LIST_LIMIT = 50;

/** A user's notices, newest first; listing them marks them seen. */
export async function listNotices(db: Db, userId: string): Promise<UserNotice[]> {
  const rows = await db
    .select()
    .from(userNotices)
    .where(eq(userNotices.userId, userId))
    .orderBy(desc(userNotices.createdAt))
    .limit(LIST_LIMIT);
  const unseen = rows.filter((r) => r.seenAt === null).map((r) => r.id);
  if (unseen.length) await db.update(userNotices).set({ seenAt: new Date() }).where(inArray(userNotices.id, unseen));
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    clipId: r.clipId,
    clipTitle: r.clipTitle,
    reason: r.reason,
    createdAt: r.createdAt.toISOString(),
    isNew: r.seenAt === null,
  }));
}

/** The reason of the latest "account disabled" notice (null when there's none or it gave none). */
export async function disabledReason(db: Db, userId: string): Promise<{ reason: ReportReason | null; at: Date } | null> {
  const [row] = await db
    .select({ reason: userNotices.reason, at: userNotices.createdAt })
    .from(userNotices)
    .where(and(eq(userNotices.userId, userId), eq(userNotices.kind, 'account_disabled')))
    .orderBy(desc(userNotices.createdAt))
    .limit(1);
  return row ?? null;
}

/** Words for a report reason, as the notices and the terms name the rule. */
export const REASON_WORDS: Record<ReportReason, string> = {
  spam: 'spam or scams',
  sexual: 'sexual content',
  violent: 'violent or graphic content',
  hateful: 'hate or harassment',
  other: 'breaking the rules in the terms',
};

/** One line saying what happened, for the website and the login refusal. */
export function noticeText(n: Pick<UserNotice, 'kind' | 'clipTitle' | 'reason'>): string {
  const why = n.reason ? ` for ${REASON_WORDS[n.reason]}` : ' for breaking the terms';
  const clip = n.clipTitle ? `“${n.clipTitle}”` : 'one of your clips';
  if (n.kind === 'clip_hidden') return `An admin hid ${clip}${why}. Only you and admins can see it now.`;
  if (n.kind === 'clip_deleted') return `An admin deleted ${clip}${why}.`;
  return `An admin disabled your account${why}.`;
}


