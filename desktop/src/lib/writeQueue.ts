/**
 * Writes that run one at a time, in the order they were asked for, and reads that wait for the
 * writes before them. The core runs each command on a thread of its own, so two sent right after
 * each other may finish in either order. With nothing being written, both start at once.
 */
export function writeQueue() {
  let pending = 0;
  let last: Promise<unknown> = Promise.resolve();
  const after = <T>(run: () => Promise<T>): Promise<T> => (pending ? last.then(run) : run());
  return {
    write<T>(run: () => Promise<T>): Promise<T> {
      const written = after(run);
      pending++;
      // A failed write is its caller's to report; the next one goes on.
      last = written.catch(() => {}).then(() => pending--);
      return written;
    },
    after,
  };
}
