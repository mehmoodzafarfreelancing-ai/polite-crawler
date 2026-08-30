import { ResponseCache } from "./cache";
import { politeFetch, type FetchResult } from "./fetcher";
import { HostLimiter } from "./ratelimit";
import { fetchRobots, isAllowed, type RobotsRules } from "./robots";

/**
 * The crawl loop.
 *
 * A frontier of URLs to visit, a set of URLs already seen, and N workers pulling
 * from the frontier until it runs dry or the page budget is spent. Everything
 * interesting is in the details the loop delegates: robots, rate limiting,
 * retries and caching.
 */

export type CrawlOptions = {
  /** Where to start. */
  seeds: string[];
  /** Hard cap on pages fetched. A crawler without one will find infinity. */
  maxPages: number;
  /** How deep to follow links from the seeds. */
  maxDepth: number;
  /** Parallel workers. Politeness comes from the rate limiter, not from this. */
  concurrency: number;
  userAgent: string;
  requestsPerSecond: number;
  timeoutMs: number;
  maxRetries: number;
  cacheDir: string | null;
  /** Only follow links whose URL passes this. Defaults to same-origin. */
  shouldFollow?: (url: URL, seed: URL) => boolean;
  onPage?: (page: CrawledPage) => void | Promise<void>;
  onError?: (url: string, error: unknown) => void;
};

export type CrawledPage = {
  url: string;
  status: number;
  depth: number;
  title: string;
  text: string;
  links: string[];
  fromCache: boolean;
};

export type CrawlStats = {
  fetched: number;
  fromCache: number;
  skippedByRobots: number;
  errors: number;
  durationMs: number;
};

export async function crawl(opts: CrawlOptions): Promise<CrawlStats> {
  const started = Date.now();
  const limiter = new HostLimiter(opts.requestsPerSecond, Math.max(1, Math.ceil(opts.requestsPerSecond)));
  const cache = opts.cacheDir ? new ResponseCache(opts.cacheDir) : null;

  const robotsByOrigin = new Map<string, RobotsRules>();
  const seen = new Set<string>();
  const frontier: { url: string; depth: number }[] = [];

  const seedUrls = opts.seeds.map((s) => new URL(s));
  for (const seed of seedUrls) {
    const norm = normalise(seed.toString());
    if (!seen.has(norm)) {
      seen.add(norm);
      frontier.push({ url: norm, depth: 0 });
    }
  }

  const stats: CrawlStats = { fetched: 0, fromCache: 0, skippedByRobots: 0, errors: 0, durationMs: 0 };

  /** robots.txt is fetched once per origin, then reused for the whole crawl. */
  async function robotsFor(origin: string): Promise<RobotsRules> {
    let rules = robotsByOrigin.get(origin);
    if (!rules) {
      rules = await fetchRobots(origin, opts.userAgent);
      robotsByOrigin.set(origin, rules);
      // A site asking for a slower pace outranks our configured default.
      if (rules.crawlDelay !== null) limiter.setDelay(new URL(origin).host, rules.crawlDelay);
    }
    return rules;
  }

  const follow =
    opts.shouldFollow ??
    // Default: stay on the origin we were pointed at. A crawler that wanders
    // off-site is no longer doing the job you asked for.
    ((url: URL, seed: URL) => url.origin === seed.origin);

  async function worker(): Promise<void> {
    for (;;) {
      if (stats.fetched >= opts.maxPages) return;
      const next = frontier.shift();
      if (!next) return;

      const url = new URL(next.url);

      try {
        const rules = await robotsFor(url.origin);
        if (!isAllowed(rules, url.pathname)) {
          stats.skippedByRobots++;
          continue;
        }

        const res: FetchResult = await politeFetch(next.url, {
          userAgent: opts.userAgent,
          timeoutMs: opts.timeoutMs,
          maxRetries: opts.maxRetries,
          cache,
          limiter,
        });

        stats.fetched++;
        if (res.fromCache) stats.fromCache++;

        const links = extractLinks(res.body, next.url);
        const page: CrawledPage = {
          url: next.url,
          status: res.status,
          depth: next.depth,
          title: extractTitle(res.body),
          text: htmlToText(res.body),
          links,
          fromCache: res.fromCache,
        };
        await opts.onPage?.(page);

        if (next.depth >= opts.maxDepth) continue;

        const seed = seedUrls.find((s) => s.origin === url.origin) ?? seedUrls[0]!;
        for (const link of links) {
          const norm = normalise(link);
          if (seen.has(norm)) continue;
          let parsed: URL;
          try {
            parsed = new URL(norm);
          } catch {
            continue;
          }
          if (!follow(parsed, seed)) continue;
          seen.add(norm);
          frontier.push({ url: norm, depth: next.depth + 1 });
        }
      } catch (err) {
        stats.errors++;
        opts.onError?.(next.url, err);
      }
    }
  }

  // Workers race for the same frontier. The rate limiter, not the worker count,
  // is what keeps the crawl polite.
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));

  stats.durationMs = Date.now() - started;
  return stats;
}

/**
 * Canonical form of a URL, so `/a`, `/a/`, `/a#top` and `/a?` are one page.
 *
 * Without this a crawler re-fetches the same page under a dozen spellings and
 * the page budget disappears into duplicates.
 */
export function normalise(input: string): string {
  const url = new URL(input);
  url.hash = "";
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.slice(0, -1);
  }
  // Sort query params so ?a=1&b=2 and ?b=2&a=1 collapse to one entry.
  url.searchParams.sort();
  return url.toString();
}

const STRIP = /<(head|script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi;
const BLOCK = /<\/?(p|div|section|article|li|tr|h[1-6]|br|hr|table)\b[^>]*>/gi;
const TAG = /<[^>]+>/g;

const ENTITIES: Record<string, string> = {
  "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'",
};

function decode(s: string): string {
  return s
    .replace(/&[a-z]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? m)
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)));
}

export function htmlToText(html: string): string {
  return decode(html.replace(STRIP, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(BLOCK, "\n").replace(TAG, " "))
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

export function extractTitle(html: string): string {
  const raw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
  return decode(raw.replace(TAG, " ")).replace(/\s+/g, " ").trim();
}

export function extractLinks(html: string, baseUrl: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+)["']/gi)) {
    const href = m[1];
    if (!href || /^(mailto:|javascript:|tel:|#)/i.test(href)) continue;
    try {
      const abs = new URL(href, baseUrl);
      if (abs.protocol === "http:" || abs.protocol === "https:") out.add(abs.toString());
    } catch {
      // A malformed href on the page should not kill the crawl.
    }
  }
  return [...out];
}
