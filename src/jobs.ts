/**
 * Background work after a webhook has been acknowledged.
 * Jobs for the same key (one customer) run in order, so two quick texts
 * can't produce two overlapping AI replies.
 */
export class Jobs {
  private chains = new Map<string, Promise<void>>();
  private inflight = new Set<Promise<void>>();
  private onError: (key: string, err: unknown) => void;
  constructor(onError: (key: string, err: unknown) => void) {
    this.onError = onError;
  }

  run(key: string, fn: () => Promise<void>): void {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn).catch((err) => this.onError(key, err));
    this.chains.set(key, next);
    this.inflight.add(next);
    next.finally(() => {
      this.inflight.delete(next);
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
  }

  /** Resolves when all queued work has finished (used by tests and graceful shutdown). */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }
}
