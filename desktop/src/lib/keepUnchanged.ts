// Reloading a list gives all new objects, even for the entries that didn't change. Keeping the
// old object for those lets Svelte skip their cards: with a thousand clips, each reload (back
// from the editor, an upload finishing, the 15 s check while the server compresses one) redrew
// every card shown.

/** Whether two values hold the same data (plain JSON-like values: objects, arrays, primitives). */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((v, i) => sameData(v, other[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  const rb = b as Record<string, unknown>;
  const ra = a as Record<string, unknown>;
  return ka.every((k) => Object.hasOwn(rb, k) && sameData(ra[k], rb[k]));
}

/**
 * `next`, with each entry that holds the same data as the entry of the same key in `prev`
 * replaced by that one; `prev` itself when nothing changed at all.
 */
export function keepUnchanged<T>(prev: readonly T[] | null | undefined, next: T[], key: (item: T) => string): T[] {
  if (!prev || prev.length === 0) return next;
  const old = new Map(prev.map((item) => [key(item), item]));
  let changed = prev.length !== next.length;
  const kept = next.map((item, i) => {
    const before = old.get(key(item));
    if (before !== undefined && sameData(before, item)) {
      if (prev[i] !== before) changed = true;
      return before;
    }
    changed = true;
    return item;
  });
  return changed ? kept : (prev as T[]);
}
