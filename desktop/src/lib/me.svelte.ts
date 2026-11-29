// Who is logged in, for components far from App (the player's menu, a profile's buttons).
// App keeps it up to date; null while logged out.

export const me = $state<{ username: string; isAdmin: boolean } | { username: null; isAdmin: false }>({ username: null, isAdmin: false });

export function setMe(account: { username: string; isAdmin: boolean } | null): void {
  me.username = account?.username ?? null;
  me.isAdmin = account?.isAdmin ?? false;
}

/** Whether `username` is you (usernames ignore case). */
export function isMe(username: string | null | undefined): boolean {
  return !!me.username && !!username && me.username.toLowerCase() === username.toLowerCase();
}
