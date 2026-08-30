import type { ResponseCache } from "./cache";
import type { HostLimiter } from "./ratelimit";

/**
 * One HTTP request, done properly.
 *
 * "Properly" means four things that are easy to leave out and painful to add
 * later: a timeout, a retry policy that knows which failures are worth
 * retrying, obedience to Retry-After, and a cache check before any of it.
 */

export type FetchOptions = {
  userAgent: string;
  timeoutMs: number;
  maxRetries: number;
  cache: ResponseCache | null;
  limiter: HostLimiter;
};

export type FetchResult = {
  url: string;
  status: number;
  body: string;
  fromCache: boolean;
};

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Which failures deserve another attempt.
 *
 * 429 and 5xx are the server saying "not now", so trying again is reasonable.
 * A 404 or a 403 will be a 404 or a 403 forever, and retrying them wastes the
 * budget and annoys the host.
 */
const isRetryableStatus = (status: number) => status === 429 || status === 408 || status >= 500;

/**
 * Retry-After arrives either as seconds or as an HTTP date. Both are legal and
 * servers use both, so both are handled.
 */
export function parseRetryAfter(header: string | null, now = Date.now()): number | null {
  if (!header) return null;

  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;

  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, (date - now) / 1000);

  return null;
}

/** Exponential backoff with jitter, so parallel workers do not resynchronise. */
const backoffMs = (attempt: number) => 500 * 2 ** attempt + Math.random() * 300;

export async function politeFetch(url: string, opts: FetchOptions): Promise<FetchResult> {
  const cached = await opts.cache?.get(url);
  if (cached) {
    return { url, status: cached.status, body: cached.body, fromCache: true };
  }

  const host = new URL(url).host;
  let lastError: unknown;

  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    // Wait for our turn before every attempt, including retries. A retry that
    // jumps the queue is exactly the behaviour rate limiting exists to stop.
    await opts.limiter.acquire(host);

    try {
      const res = await fetch(url, {
        redirect: "follow",
        headers: {
          "user-agent": opts.userAgent,
          accept: "text/html,application/xhtml+xml",
          "accept-language": "en",
        },
        signal: AbortSignal.timeout(opts.timeoutMs),
      });

      if (res.ok) {
        const body = await res.text();
        await opts.cache?.set({ url, status: res.status, body, fetchedAt: new Date().toISOString() });
        return { url, status: res.status, body, fromCache: false };
      }

      const retryable = isRetryableStatus(res.status);
      if (!retryable || attempt === opts.maxRetries) {
        throw new HttpError(`HTTP ${res.status} for ${url}`, res.status, retryable);
      }

      // The server said how long to wait. Believe it, and slow this host down
      // for every later request too, not just this retry.
      const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
      if (retryAfter !== null) {
        opts.limiter.setDelay(host, retryAfter);
        await sleep(retryAfter * 1000);
      } else {
        await sleep(backoffMs(attempt));
      }
      lastError = new HttpError(`HTTP ${res.status}`, res.status, true);
    } catch (err) {
      if (err instanceof HttpError && !err.retryable) throw err;
      lastError = err;
      if (attempt === opts.maxRetries) break;
      await sleep(backoffMs(attempt));
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
