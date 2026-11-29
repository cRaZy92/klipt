import { isNotNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { clips } from '../db/schema.js';

/**
 * The ids of clips an admin hid, kept in memory so `/media/` can refuse them without asking the
 * database on every range request.
 */
export class HiddenClips {
  private ids = new Set<string>();

  async load(db: Db): Promise<void> {
    const rows = await db.select({ id: clips.id }).from(clips).where(isNotNull(clips.hiddenAt));
    this.ids = new Set(rows.map((r) => r.id));
  }

  has(clipId: string): boolean {
    return this.ids.has(clipId);
  }

  set(clipId: string, hidden: boolean): void {
    if (hidden) this.ids.add(clipId);
    else this.ids.delete(clipId);
  }
}
