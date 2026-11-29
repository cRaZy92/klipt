import { MAX_ALBUM_CLIPS, type Album } from '@klipt/shared';
import type { AuthUser } from '../auth/sessions.js';
import type { Db } from '../db/client.js';
import { toClip } from '../clips/routes.js';
import { listFavoritesOf } from '../clips/repo.js';
import { toUserRef } from '../users/ref.js';
import { favoritesUrl, loadProfile } from '../users/profile.js';

/** The id the built-in Favorites album answers with (real albums have 12-character ids). */
export const FAVORITES_ID = 'favorites';

/**
 * `username`'s built-in Favorites album as `viewer` may see it: made by Klipt from what they
 * starred, so it can't be renamed, reordered or deleted. Null when there's no such user, the
 * profile isn't shown to the viewer in full, or they turned the album off.
 */
export async function favoritesAlbum(db: Db, viewer: AuthUser | null, username: string, baseUrl: string): Promise<Album | null> {
  const profile = await loadProfile(db, viewer, username);
  if (!profile?.favorites) return null;
  const list = await listFavoritesOf(db, viewer, profile.owner.id, MAX_ALBUM_CLIPS);
  const clips = list.items.map((c) => toClip(c, baseUrl));
  const changed = (list.lastStarredAt ?? profile.joinedAt).toISOString();
  return {
    id: FAVORITES_ID,
    builtIn: true,
    title: 'Favorites',
    owner: toUserRef(profile.owner, baseUrl),
    clipCount: clips.length,
    coverUrl: clips[0]?.thumbnailUrl ?? null,
    shareUrl: favoritesUrl(baseUrl, profile.owner.username),
    createdAt: profile.joinedAt.toISOString(),
    updatedAt: changed,
    clips,
  };
}
