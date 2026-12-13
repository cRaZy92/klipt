/**
 * An error as logged, with the values of a failed database query left out. Drizzle puts them in
 * the message ("params: ..."), and they can be password or session hashes, invite codes or share
 * ids of link-only clips: as secret as the paths that request logs leave out (see `loggedUrl`).
 */
export function loggedError(err: unknown, depth = 0): { type: string; message: string; stack: string; [key: string]: unknown } {
  if (!(err instanceof Error)) return { type: typeof err, message: String(err), stack: '' };
  // The values come last in the message, and may hold line breaks: all of it goes, up to the stack.
  const hide = (text: string | undefined) => (text ?? '').replace(/\nparams: [\s\S]*?(?=\n {4}at |$)/, '\nparams: (not logged)');
  const extra = err as Error & { code?: unknown; statusCode?: unknown };
  return {
    type: err.constructor.name,
    message: hide(err.message),
    stack: hide(err.stack),
    ...(extra.code !== undefined ? { code: extra.code } : {}),
    ...(extra.statusCode !== undefined ? { statusCode: extra.statusCode } : {}),
    ...(err.cause !== undefined && depth < 3 ? { cause: loggedError(err.cause, depth + 1) } : {}),
  };
}
