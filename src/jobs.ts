import { waitUntil } from "@vercel/functions";

/**
 * Background work after a webhook has been acknowledged.
 * On Vercel, waitUntil keeps the function alive until the job finishes (elsewhere it's a no-op).
 * Jobs for the same key (one customer) run in order within an instance, so two quick texts
 * don't produce overlapping AI replies.
 */
export class Jobs {
  private chains = new Map<string, Promise<void>>();
  private inflight = new Set<Promise<void>>();
  private onError: (key: string, err: unknown) => void | Promise<void>;
  constructor(onError: (key: string, err: unknown) => void | Promise<void>) {
    this.onError = onError;
  }

  run(key: string, fn: () => Promise<void>): void {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn).catch((err) => this.onError(key, err)).catch(() => {});
    this.chains.set(key, next);
    this.inflight.add(next);
    waitUntil(next);
    next.finally(() => {
      this.inflight.delete(next);
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
  }

  /** Resolves when all queued work has finished (tests and graceful shutdown). */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }
}
