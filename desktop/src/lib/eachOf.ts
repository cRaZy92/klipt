/** How many calls `eachOf` has going at once: quick, without flooding the server. */
const AT_ONCE = 6;

/**
 * Runs `run` for every item, a few at a time, and says which ones failed (with the first error).
 * One failing doesn't stop the others.
 */
export async function eachOf<T>(items: readonly T[], run: (item: T) => Promise<unknown>): Promise<{ failed: T[]; error: unknown }> {
  const failed: T[] = [];
  let error: unknown = null;
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await run(item);
      } catch (e) {
        if (failed.length === 0) error = e;
        failed.push(item);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, worker));
  return { failed, error };
}
