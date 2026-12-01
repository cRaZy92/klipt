// Who is logged in, for components far from App (the player's menu, a profile's buttons), and
// their server (game icons come from it). App keeps it up to date; null while logged out.

export const me = $state<
  { username: string; isAdmin: boolean; server: string | null } | { username: null; isAdmin: false; server: null }
>({ username: null, isAdmin: false, server: null });

export function setMe(account: { username: string; isAdmin: boolean; serverUrl?: string } | null): void {
  me.username = account?.username ?? null;
  me.isAdmin = account?.isAdmin ?? false;
  me.server = account?.serverUrl ?? null;
}

/** Whether `username` is you (usernames ignore case). */
export function isMe(username: string | null | undefined): boolean {
  return !!me.username && !!username && me.username.toLowerCase() === username.toLowerCase();
}
