import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { QueueItem, ReportReason } from '@klipt/shared';
import type { Db } from '../db/client.js';
import { clips, moderationItems, users } from '../db/schema.js';
import { displayNameOf } from '../users/ref.js';
import { thumbnailUrl } from '../clips/routes.js';

/**
 * Files a report. A reporter's second report of the same clip (or profile) while the first is
 * still open replaces it, so mashing the button doesn't flood the queue.
 */
export async function addReport(
  db: Db,
  r: { reporterId: string | null; reporterContact?: string | null; subjectId: string; clipId: string | null; reason: ReportReason; message: string | null },
): Promise<void> {
  // Logged-out reports can't be told apart: each is its own item.
  if (r.reporterId === null) {
    await db.insert(moderationItems).values({ kind: 'report', ...r, reporterId: null });
    return;
  }
  const same = and(
    eq(moderationItems.kind, 'report'),
    eq(moderationItems.reporterId, r.reporterId),
    eq(moderationItems.subjectId, r.subjectId),
    r.clipId ? eq(moderationItems.clipId, r.clipId) : isNull(moderationItems.clipId),
    isNull(moderationItems.resolvedAt),
  );
  const updated = await db
    .update(moderationItems)
    .set({ reason: r.reason, message: r.message, createdAt: new Date() })
    .where(same)
    .returning({ id: moderationItems.id });
  if (updated.length > 0) return;
  await db.insert(moderationItems).values({ kind: 'report', ...r });
}

export async function addBigUpload(db: Db, item: { subjectId: string; clipId: string; sizeBytes: number }): Promise<void> {
  await db.insert(moderationItems).values({ kind: 'big_upload', ...item });
}

const OPEN_LIMIT = 100;
const RESOLVED_LIMIT = 30;

/** The queue: open items newest first, then the latest resolved ones. */
export async function listQueue(db: Db, baseUrl: string): Promise<QueueItem[]> {
  const subject = alias(users, 'subject');
  const reporter = alias(users, 'reporter');
  const select = () =>
    db
      .select({
        item: moderationItems,
        subject: { id: subject.id, username: subject.username, displayName: displayNameOf(subject), disabledAt: subject.disabledAt },
        reporter: { username: reporter.username, displayName: displayNameOf(reporter) },
        clip: {
          id: clips.id,
          title: clips.title,
          mediaVersion: clips.mediaVersion,
          thumbVersion: clips.thumbVersion,
          hiddenAt: clips.hiddenAt,
          sizeBytes: clips.sizeBytes,
          kind: clips.kind,
        },
      })
      .from(moderationItems)
      .innerJoin(subject, eq(subject.id, moderationItems.subjectId))
      .leftJoin(reporter, eq(reporter.id, moderationItems.reporterId))
      .leftJoin(clips, eq(clips.id, moderationItems.clipId));
  const [open, resolved] = await Promise.all([
    select().where(isNull(moderationItems.resolvedAt)).orderBy(desc(moderationItems.createdAt)).limit(OPEN_LIMIT),
    select().where(isNotNull(moderationItems.resolvedAt)).orderBy(desc(moderationItems.resolvedAt)).limit(RESOLVED_LIMIT),
  ]);
  return [...open, ...resolved].map(({ item, subject: s, reporter: r, clip: c }) => ({
    id: item.id,
    kind: item.kind,
    createdAt: item.createdAt.toISOString(),
    resolvedAt: item.resolvedAt?.toISOString() ?? null,
    resolution: item.resolution,
    subject: { id: s.id, username: s.username, displayName: s.displayName, disabled: s.disabledAt !== null },
    clip:
      c && c.id
        ? { id: c.id, title: c.title, thumbnailUrl: thumbnailUrl(c, baseUrl), hidden: c.hiddenAt !== null, sizeBytes: c.sizeBytes, kind: c.kind }
        : null,
    reporter: r && r.username ? { username: r.username, displayName: r.displayName } : null,
    reporterContact: item.reporterContact,
    reason: item.reason,
    message: item.message,
    sizeBytes: item.sizeBytes,
  }));
}

type Resolution = NonNullable<QueueItem['resolution']>;

/** Marks one item resolved (or open again, with null). */
export async function resolveItem(db: Pick<Db, 'update'>, id: string, resolution: Resolution | null): Promise<boolean> {
  const res = await db
    .update(moderationItems)
    .set({ resolvedAt: resolution ? new Date() : null, resolution })
    .where(eq(moderationItems.id, id))
    .returning({ id: moderationItems.id });
  return res.length > 0;
}

/** Resolves every open item about `clipId` (hiding or deleting it settles them all). */
export async function resolveForClip(db: Pick<Db, 'update'>, clipId: string, resolution: Resolution): Promise<void> {
  await db
    .update(moderationItems)
    .set({ resolvedAt: new Date(), resolution })
    .where(and(eq(moderationItems.clipId, clipId), isNull(moderationItems.resolvedAt)));
}

/** Resolves every open item about `userId` (disabling them settles them all). */
export async function resolveForUser(db: Pick<Db, 'update'>, userId: string, resolution: Resolution): Promise<void> {
  await db
    .update(moderationItems)
    .set({ resolvedAt: new Date(), resolution })
    .where(and(eq(moderationItems.subjectId, userId), isNull(moderationItems.resolvedAt)));
}
