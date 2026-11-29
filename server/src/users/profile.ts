import { and, eq, isNull, sql } from 'drizzle-orm';
import { BANNERS, byRarity, MAX_ALBUM_CLIPS, type EarnedAchievement, type FriendState, type UserProfile } from '@klipt/shared';
import type { AuthUser } from '../auth/sessions.js';
import type { Db } from '../db/client.js';
import { users } from '../db/schema.js';
import { myAchievements } from '../achievements/engine.js';
import { favoritesSummaryOf, getProfileStats, type ProfileStats } from '../clips/repo.js';
import { thumbnailUrl } from '../clips/routes.js';
import { friendState } from '../friends/repo.js';
import { hasBlocked } from '../safety/blocks.js';
import { toUserRef, userRefColumns, type UserRefRow } from './ref.js';

export interface LoadedProfile {
  owner: UserRefRow;
  /** False: a Friends profile seen by someone who isn't a friend (or logged out), or a block either way. */
  full: boolean;
  /** The viewer blocked them. */
  blockedByMe: boolean;
  /** Their Favorites album as the viewer may see it; null when hidden (not `full`, or turned off). */
  favorites: Awaited<ReturnType<typeof favoritesSummaryOf>> | null;
  banner: string | null;
  stats: ProfileStats | null;
  /** Rarest first. */
  badges: EarnedAchievement[];
  friendState: FriendState | null;
  joinedAt: Date;
}

/**
 * A profile's head as `viewer` may see it; null for an unknown or disabled user. Anyone sees a
 * Public profile in full; a Friends profile shows strangers only the name and picture.
 */
export async function loadProfile(db: Db, viewer: AuthUser | null, username: string): Promise<LoadedProfile | null> {
  if (username.length > 64) return null;
  const [owner] = await db
    .select({
      ...userRefColumns,
      banner: sql<string | null>`${users.looks}->>'banner'`,
      profileVisibility: users.profileVisibility,
      showFavorites: users.showFavorites,
      joinedAt: users.createdAt,
    })
    .from(users)
    .where(and(eq(users.usernameKey, username.toLowerCase()), isNull(users.disabledAt)));
  if (!owner) return null;
  const state = viewer ? await friendState(db, viewer.id, owner.id) : null;
  const [blockedByMe, blockedMe] = viewer && viewer.id !== owner.id
    ? await Promise.all([hasBlocked(db, viewer.id, owner.id), hasBlocked(db, owner.id, viewer.id)])
    : [false, false];
  const full = !blockedByMe && !blockedMe && (owner.profileVisibility === 'public' || state === 'self' || state === 'friends');
  const [stats, achievements, favorites] = await Promise.all([
    full ? getProfileStats(db, viewer, owner.username) : null,
    full ? myAchievements(db, owner.id) : null,
    full && (owner.showFavorites || state === 'self') ? favoritesSummaryOf(db, viewer, owner.id, MAX_ALBUM_CLIPS) : null,
  ]);
  const { banner, profileVisibility: _, showFavorites: _s, joinedAt, ...ref } = owner;
  return {
    owner: ref,
    full,
    banner: full && BANNERS.some((b) => b.id === banner) ? banner : null,
    stats,
    badges: byRarity(achievements?.earned ?? []),
    friendState: state,
    joinedAt,
    blockedByMe,
    favorites,
  };
}

export function toUserProfile(p: LoadedProfile, baseUrl: string): UserProfile {
  return {
    user: toUserRef(p.owner, baseUrl),
    full: p.full,
    banner: p.banner,
    stats: p.stats,
    badges: p.badges.map(({ id, name, description, icon, earnedAt, rarity }) => ({ id, name, description, icon, earnedAt, rarity })),
    friendState: p.friendState,
    profileUrl: `${baseUrl}/u/${encodeURIComponent(p.owner.username)}`,
    joinedAt: p.joinedAt.toISOString(),
    blockedByMe: p.blockedByMe,
    favorites: p.favorites
      ? {
          count: p.favorites.count,
          coverUrl: p.favorites.cover ? thumbnailUrl(p.favorites.cover, baseUrl) : null,
          url: favoritesUrl(baseUrl, p.owner.username),
        }
      : null,
  };
}

/** The page of `username`'s built-in Favorites album. */
export const favoritesUrl = (baseUrl: string, username: string) => `${baseUrl}/u/${encodeURIComponent(username)}/favorites`;
