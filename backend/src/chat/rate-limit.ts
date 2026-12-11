import { HttpError } from "../errors.js";

// An in-memory sliding window per user. One per app instance, so tests get a
// fresh one. A single process only: with several servers, each would allow
// its own `max`.
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  // Records one attempt. Throws 429 when the user is over the limit.
  hit(key: string, now = Date.now()) {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      const retryAfter = Math.ceil((recent[0]! + this.windowMs - now) / 1000);
      throw new HttpError(429, "Too many questions; try again in a minute", { retryAfterSeconds: retryAfter });
    }
    recent.push(now);
    this.hits.set(key, recent);
    // Drop users whose window has emptied, so the map doesn't grow forever.
    if (this.hits.size > 10_000) {
      for (const [k, ts] of this.hits) if (ts.every((t) => now - t >= this.windowMs)) this.hits.delete(k);
    }
  }
}
