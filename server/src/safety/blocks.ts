import { and, asc, eq, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Db } from '../db/client.js';
import { clipTags, clips, userBlocks, users } from '../db/schema.js';
import { removeFriend } from '../friends/repo.js';
import { userRefColumns, type UserRefRow } from '../users/ref.js';

const uuidOf = (v: string | SQL) => (typeof v === 'string' ? sql`${v}::uuid` : v);

/** Whether `a` blocked `b` or `b` blocked `a`. */
export function blockedEitherWay(a: string | SQL, b: AnyPgColumn | SQL | string): SQL<boolean> {
  const x = uuidOf(a);
  const y = typeof b === 'string' ? sql`${b}::uuid` : b;
  return sql<boolean>`exists (select 1 from ${userBlocks} ub where
    (ub.blocker_id = ${x} and ub.blocked_id = ${y}) or (ub.blocker_id = ${y} and ub.blocked_id = ${x}))`;
}

/** Like `not blockedEitherWay(user, col)` for filtering a list: the blocks are read once, not per row. */
export function notBlockedBy(user: string, col: AnyPgColumn): SQL<boolean> {
  return sql<boolean>`${col} <> all(array(
    select ub.blocked_id from ${userBlocks} ub where ub.blocker_id = ${user}::uuid
    union all select ub.blocker_id from ${userBlocks} ub where ub.blocked_id = ${user}::uuid))`;
}

export async function isBlockedEitherWay(db: Pick<Db, 'select'>, a: string, b: string): Promise<boolean> {
  const [row] = await db
    .select({ n: sql<number>`1` })
    .from(userBlocks)
    .where(or(and(eq(userBlocks.blockerId, a), eq(userBlocks.blockedId, b)), and(eq(userBlocks.blockerId, b), eq(userBlocks.blockedId, a))))
    .limit(1);
  return !!row;
}

export async function hasBlocked(db: Pick<Db, 'select'>, blockerId: string, blockedId: string): Promise<boolean> {
  const [row] = await db
    .select({ n: sql<number>`1` })
    .from(userBlocks)
    .where(and(eq(userBlocks.blockerId, blockerId), eq(userBlocks.blockedId, blockedId)))
    .limit(1);
  return !!row;
}

/**
 * `blockerId` blocks `blockedId`: their friendship (or request) ends, and the tags either of them
 * put the other in go. Blocking again changes nothing.
 */
export async function blockUser(db: Db, blockerId: string, blockedId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(userBlocks).values({ blockerId, blockedId }).onConflictDoNothing();
    await removeFriend(tx, blockerId, blockedId);
    for (const [owner, tagged] of [
      [blockedId, blockerId],
      [blockerId, blockedId],
    ] as const) {
      await tx
        .delete(clipTags)
        .where(and(eq(clipTags.userId, tagged), sql`${clipTags.clipId} in (select ${clips.id} from ${clips} where ${clips.userId} = ${owner})`));
    }
  });
}

export async function unblockUser(db: Db, blockerId: string, blockedId: string): Promise<void> {
  await db.delete(userBlocks).where(and(eq(userBlocks.blockerId, blockerId), eq(userBlocks.blockedId, blockedId)));
}

/** The people `userId` blocked, by username. */
export async function listBlocked(db: Db, userId: string): Promise<UserRefRow[]> {
  return db
    .select(userRefColumns)
    .from(userBlocks)
    .innerJoin(users, eq(users.id, userBlocks.blockedId))
    .where(eq(userBlocks.blockerId, userId))
    .orderBy(asc(users.usernameKey));
}
