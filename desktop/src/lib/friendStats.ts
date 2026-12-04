// What the Friends screen says about each friend, worked out from the Feed's newest clips (no
// extra server call): how many they shared this week, when they last shared, and their usual game.

const WEEK_MS = 7 * 86_400_000;

export interface FriendActivity {
  /** Clips shared in the last 7 days. */
  week: number;
  /** Their newest clip (ms), or null when none is among the clips looked at. */
  lastAt: number | null;
  /** The game most of their clips are from. */
  game: { name: string; steamAppId: number | null } | null;
}

export interface Activity {
  /** By lowercase username. */
  byUser: Map<string, FriendActivity>;
  /** Clips friends shared in the last 7 days. */
  weekClips: number;
  /** Who shared the most this week; null in a quiet week. */
  mostActive: { username: string; week: number } | null;
}

interface ClipLike {
  owner: { username: string };
  createdAt: string;
  gameName: string | null;
  steamAppId: number | null;
}

/** `friends` (usernames): only their clips count; omitted, everyone's do. */
export function friendActivity(clips: readonly ClipLike[], now: number, friends?: readonly string[]): Activity {
  const only = friends ? new Set(friends.map((f) => f.toLowerCase())) : null;
  const games = new Map<string, Map<string, { name: string; steamAppId: number | null; n: number }>>();
  const byUser = new Map<string, FriendActivity>();
  let weekClips = 0;
  for (const c of clips) {
    const user = c.owner.username.toLowerCase();
    if (only && !only.has(user)) continue;
    const at = Date.parse(c.createdAt);
    const a = byUser.get(user) ?? { week: 0, lastAt: null, game: null };
    if (now - at < WEEK_MS) {
      a.week++;
      weekClips++;
    }
    if (a.lastAt === null || at > a.lastAt) a.lastAt = at;
    byUser.set(user, a);
    if (c.gameName) {
      const mine = games.get(user) ?? new Map();
      const g = mine.get(c.gameName) ?? { name: c.gameName, steamAppId: c.steamAppId, n: 0 };
      g.n++;
      mine.set(c.gameName, g);
      games.set(user, mine);
    }
  }
  let mostActive: Activity["mostActive"] = null;
  for (const [user, a] of byUser) {
    const top = [...(games.get(user)?.values() ?? [])].sort((x, y) => y.n - x.n)[0];
    a.game = top ? { name: top.name, steamAppId: top.steamAppId } : null;
    if (a.week > 0 && (!mostActive || a.week > mostActive.week)) mostActive = { username: user, week: a.week };
  }
  return { byUser, weekClips, mostActive };
}

export type FriendSort = "recent" | "name" | "clips";

/** `clipCounts`: each friend's total clips by lowercase username, where known. */
export function sortFriends<P extends { username: string; displayName?: string }>(
  people: readonly P[],
  sort: FriendSort,
  activity: Activity,
  clipCounts: ReadonlyMap<string, number>,
): P[] {
  const name = (p: P) => (p.displayName || p.username).toLocaleLowerCase();
  const byName = (a: P, b: P) => name(a).localeCompare(name(b));
  const key = (p: P) => p.username.toLowerCase();
  return [...people].sort((a, b) => {
    if (sort === "recent") {
      const d = (activity.byUser.get(key(b))?.lastAt ?? -1) - (activity.byUser.get(key(a))?.lastAt ?? -1);
      if (d !== 0) return d;
    } else if (sort === "clips") {
      const d = (clipCounts.get(key(b)) ?? -1) - (clipCounts.get(key(a)) ?? -1);
      if (d !== 0) return d;
    }
    return byName(a, b);
  });
}

/** Whole days an invite link has left, counting a started day; 0 when under a day is left. */
export function daysLeft(expiresAt: string, now: number): number {
  const left = Date.parse(expiresAt) - now;
  return left < 86_400_000 ? 0 : Math.ceil(left / 86_400_000);
}
