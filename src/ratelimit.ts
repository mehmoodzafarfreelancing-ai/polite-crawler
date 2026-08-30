/**
 * Per-host rate limiting, as a token bucket.
 *
 * Why per host and not global: politeness is a property of the server you are
 * talking to. Crawling ten sites at one request per second each is fine.
 * Hitting one site with ten requests a second is not, and a global limiter
 * cannot tell those apart.
 *
 * Why a bucket and not a fixed sleep: a bucket allows a small burst after an
 * idle period, then settles to the steady rate. That is both faster and closer
 * to how a human browses, so it looks less like a machine.
 */

export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    /** Steady-state requests per second. */
    private readonly ratePerSecond: number,
    /** How many requests may be spent at once after idling. */
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = burst;
    this.lastRefill = now();
  }

  private refill(): void {
    const t = this.now();
    const elapsedSeconds = (t - this.lastRefill) / 1000;
    this.lastRefill = t;
    this.tokens = Math.min(this.burst, this.tokens + elapsedSeconds * this.ratePerSecond);
  }

  /** Milliseconds until a token is available. 0 means go now. */
  msUntilReady(): number {
    this.refill();
    if (this.tokens >= 1) return 0;
    return Math.ceil(((1 - this.tokens) / this.ratePerSecond) * 1000);
  }

  /** Spend a token. Call only after waiting for msUntilReady() to reach 0. */
  take(): void {
    this.refill();
    this.tokens -= 1;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Holds one bucket per host and hands out permission to make a request.
 *
 * `setDelay` exists because two things can override our default rate: a
 * `Crawl-delay` in robots.txt, and a `Retry-After` on a 429. Both are the
 * server telling us what it wants, and a crawler that ignores them gets
 * blocked, which is a correctness problem before it is a manners problem.
 */
export class HostLimiter {
  private buckets = new Map<string, TokenBucket>();

  constructor(
    private readonly defaultRate: number,
    private readonly burst: number,
  ) {}

  private bucket(host: string): TokenBucket {
    let b = this.buckets.get(host);
    if (!b) {
      b = new TokenBucket(this.defaultRate, this.burst);
      this.buckets.set(host, b);
    }
    return b;
  }

  /** Slow a single host down, without touching any other. */
  setDelay(host: string, seconds: number): void {
    if (seconds <= 0) return;
    this.buckets.set(host, new TokenBucket(1 / seconds, 1));
  }

  /** Resolves when it is this host's turn. */
  async acquire(host: string): Promise<void> {
    const bucket = this.bucket(host);
    for (;;) {
      const wait = bucket.msUntilReady();
      if (wait === 0) {
        bucket.take();
        return;
      }
      await sleep(wait);
    }
  }
}
