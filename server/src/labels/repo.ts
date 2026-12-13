/** A user's own labels and which of their clips carry them. Private to the owner. */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { lockClip } from '../clips/repo.js';
import type { Label, LabelColor } from '@klipt/shared';
import type { Db } from '../db/client.js';
import { clipLabels, labels } from '../db/schema.js';

type LabelRow = typeof labels.$inferSelect;

export const toLabel = (row: LabelRow): Label => ({ id: row.id, name: row.name, color: row.color as LabelColor });

/** Your labels, oldest first. */
export async function listLabels(db: Db, userId: string): Promise<Label[]> {
  const rows = await db.select().from(labels).where(eq(labels.userId, userId)).orderBy(asc(labels.createdAt), asc(labels.id));
  return rows.map(toLabel);
}

/** Makes label `id` or renames/recolours it. Null when the id is someone else's. */
export async function saveLabel(db: Db, userId: string, id: string, name: string, color: LabelColor): Promise<Label | null> {
  const [row] = await db
    .insert(labels)
    .values({ id, userId, name, color })
    .onConflictDoUpdate({ target: labels.id, set: { name, color }, setWhere: eq(labels.userId, userId) })
    .returning();
  return row ? toLabel(row) : null;
}

/** Deletes your label `id` (its clips lose it by cascade); fine when it's already gone. */
export async function deleteLabel(db: Db, userId: string, id: string): Promise<void> {
  await db.delete(labels).where(and(eq(labels.id, id), eq(labels.userId, userId)));
}

/** Replaces the labels on clip `clipId` (yours) with `ids`; ids that aren't your labels are ignored. */
export async function setClipLabels(db: Db, userId: string, clipId: string, ids: string[]): Promise<void> {
  const wanted = [...new Set(ids)];
  const own = wanted.length
    ? (await db.select({ id: labels.id }).from(labels).where(and(eq(labels.userId, userId), inArray(labels.id, wanted)))).map((r) => r.id)
    : [];
  await db.transaction(async (tx) => {
    await lockClip(tx, clipId);
    await tx.delete(clipLabels).where(eq(clipLabels.clipId, clipId));
    if (own.length) await tx.insert(clipLabels).values(own.map((labelId) => ({ clipId, labelId })));
  });
}
