// A game's round icon comes from the Klipt server's /game-icon (Steam's icon, else Discord's).

/** The icon's URL, or null without a server (logged out) or a game: show the coloured dot then. */
export function gameIconUrl(server: string | null, name: string | null, steamAppId: number | null): string | null {
  if (!server || !name) return null;
  const q = new URLSearchParams();
  if (steamAppId !== null) q.set("steam", String(steamAppId));
  q.set("name", name);
  return `${server.replace(/\/+$/, "")}/game-icon?${q}`;
}

/** Icons that failed to load this session, so a chip or card shows its dot straight away. */
export const failedIcons = new Set<string>();
