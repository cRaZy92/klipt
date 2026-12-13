import { isNotNull, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { clips } from '../db/schema.js';

/**
 * The ids of clips whose media nobody may get: hidden by an admin, or in their owner's Recently
 * deleted. Kept in memory so `/media/` can refuse them without asking the database on every range
 * request. The two reasons are kept apart: unhiding a clip that's in the trash keeps it blocked.
 */
export class HiddenClips {
  private hidden = new Set<string>();
  private trashed = new Set<string>();

  async load(db: Db): Promise<void> {
    const rows = await db
      .select({ id: clips.id, hiddenAt: clips.hiddenAt, deletedAt: clips.deletedAt })
      .from(clips)
      .where(or(isNotNull(clips.hiddenAt), isNotNull(clips.deletedAt)));
    this.hidden = new Set(rows.filter((r) => r.hiddenAt).map((r) => r.id));
    this.trashed = new Set(rows.filter((r) => r.deletedAt).map((r) => r.id));
  }

  has(clipId: string): boolean {
    return this.hidden.has(clipId) || this.trashed.has(clipId);
  }

  /** Hidden by an admin (nothing of it is served). */
  isHidden(clipId: string): boolean {
    return this.hidden.has(clipId);
  }

  set(clipId: string, hidden: boolean): void {
    if (hidden) this.hidden.add(clipId);
    else this.hidden.delete(clipId);
  }

  setTrashed(clipId: string, trashed: boolean): void {
    if (trashed) this.trashed.add(clipId);
    else this.trashed.delete(clipId);
  }
}
