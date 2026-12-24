/** How long a background worker waits after a crash before it looks at its queue again. */
export const WORKER_RETRY_MS = 60_000;

/**
 * Wakes a background worker a while after it crashed. What stops one is nearly always the
 * database being away for a moment (a restart, an update): without this its queue stood still
 * until the next upload or server restart, and clips showed "Processing" all that time.
 */
export class WorkerRetry {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private wake: () => void,
    private delayMs = WORKER_RETRY_MS,
  ) {}

  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.wake();
    }, this.delayMs);
    this.timer.unref();
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
