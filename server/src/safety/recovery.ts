import { createHash, randomInt } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { recoveryCodes } from '../db/schema.js';

/** How many codes a set has. */
export const RECOVERY_CODES = 8;
// No 0/o, 1/l/i: codes get copied by hand.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** A code as typed, without dashes, spaces or case; null when it can't be one. */
export function normalizeCode(raw: string): string | null {
  const code = raw.toLowerCase().replace(/[\s-]/g, '');
  return /^[a-z0-9]{10}$/.test(code) ? code : null;
}

const hashCode = (code: string) => createHash('sha256').update(`klipt-recovery:${code}`).digest('hex');

/** "abcde-fghjk": ten characters from ALPHABET, about 50 bits. */
function newCode(): string {
  const chars = Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]!);
  return `${chars.slice(0, 5).join('')}-${chars.slice(5).join('')}`;
}

/** Replaces `userId`'s recovery codes with a new set and returns it (shown once, stored hashed). */
export async function makeRecoveryCodes(db: Pick<Db, 'delete' | 'insert'>, userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODES }, newCode);
  await db.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
  await db.insert(recoveryCodes).values(codes.map((c) => ({ userId, codeHash: hashCode(normalizeCode(c)!) })));
  return codes;
}

/** Unused codes `userId` has left. */
export async function recoveryCodesLeft(db: Db, userId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(recoveryCodes)
    .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)));
  return Number(row?.n ?? 0);
}

/** Uses up one of `userId`'s codes; false when `raw` isn't one of their unused codes. */
export async function useRecoveryCode(db: Pick<Db, 'update'>, userId: string, raw: string): Promise<boolean> {
  const code = normalizeCode(raw);
  if (!code) return false;
  const used = await db
    .update(recoveryCodes)
    .set({ usedAt: new Date() })
    .where(and(eq(recoveryCodes.userId, userId), eq(recoveryCodes.codeHash, hashCode(code)), isNull(recoveryCodes.usedAt)))
    .returning({ userId: recoveryCodes.userId });
  return used.length > 0;
}
