/**
 * robots.txt: fetch, parse, and decide.
 *
 * This is the first thing a crawler should do and the thing most tutorials skip.
 * The rules below implement the parts of the standard that actually matter in
 * practice, and the important detail is the matching rule: the *longest*
 * matching path wins, not the first one. A site that writes
 *
 *   Disallow: /search
 *   Allow:    /search/help
 *
 * means "stay out of search, except the help page", and a first-match parser
 * gets that exactly backwards.
 */

export type RobotsRules = {
  /** Disallowed path prefixes for our user-agent. */
  disallow: string[];
  /** Allowed prefixes, which can carve exceptions out of a disallow. */
  allow: string[];
  /** Seconds the site asks us to wait between requests, if it says. */
  crawlDelay: number | null;
  sitemaps: string[];
};

const EMPTY: RobotsRules = { disallow: [], allow: [], crawlDelay: null, sitemaps: [] };

/**
 * Parse robots.txt, keeping only the group that applies to us.
 *
 * A named user-agent group beats the `*` group, so both are collected and the
 * specific one wins if present.
 */
export function parseRobots(text: string, userAgent: string): RobotsRules {
  const ua = userAgent.toLowerCase();
  const groups = new Map<string, RobotsRules>();
  const sitemaps: string[] = [];

  // Consecutive User-agent lines share one block of rules.
  let current: string[] = [];
  let expectingAgents = false;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split("#")[0]?.trim() ?? "";
    if (!line) continue;

    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === "sitemap") {
      sitemaps.push(value);
      continue;
    }

    if (field === "user-agent") {
      if (!expectingAgents) current = [];
      current.push(value.toLowerCase());
      expectingAgents = true;
      for (const agent of current) {
        if (!groups.has(agent)) groups.set(agent, { ...EMPTY, disallow: [], allow: [], sitemaps: [] });
      }
      continue;
    }

    expectingAgents = false;
    for (const agent of current) {
      const group = groups.get(agent);
      if (!group) continue;
      if (field === "disallow" && value) group.disallow.push(value);
      // An empty Disallow means "allow everything", so it is skipped above.
      else if (field === "allow" && value) group.allow.push(value);
      else if (field === "crawl-delay") {
        const n = Number(value);
        if (Number.isFinite(n) && n >= 0) group.crawlDelay = n;
      }
    }
  }

  // Prefer a group naming us, or one we are a prefix of. Fall back to "*".
  const specific = [...groups.entries()].find(([agent]) => agent !== "*" && ua.includes(agent));
  const chosen = specific?.[1] ?? groups.get("*") ?? EMPTY;

  return { ...chosen, sitemaps };
}

/** True when `rules` permit fetching `pathname`. Longest match wins. */
export function isAllowed(rules: RobotsRules, pathname: string): boolean {
  const longest = (patterns: string[]) =>
    patterns.filter((p) => matches(p, pathname)).reduce((best, p) => Math.max(best, p.length), -1);

  const deny = longest(rules.disallow);
  if (deny === -1) return true;

  // Ties go to Allow, which is what the spec says and what site owners expect.
  return longest(rules.allow) >= deny;
}

/** Prefix match with the two wildcards the standard defines: `*` and `$`. */
function matches(pattern: string, pathname: string): boolean {
  if (!pattern.includes("*") && !pattern.endsWith("$")) return pathname.startsWith(pattern);

  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\\\$$/, "$");
  return new RegExp(`^${escaped}`).test(pathname);
}

/**
 * Fetch and parse a host's robots.txt.
 *
 * A missing file (404) means everything is permitted. A server error means we
 * genuinely do not know, and the safe reading of "do not know" is to stay out.
 */
export async function fetchRobots(origin: string, userAgent: string): Promise<RobotsRules> {
  try {
    const res = await fetch(new URL("/robots.txt", origin), {
      headers: { "user-agent": userAgent },
      signal: AbortSignal.timeout(10_000),
    });

    if (res.status === 404) return EMPTY;
    if (!res.ok) return { ...EMPTY, disallow: ["/"] };

    return parseRobots(await res.text(), userAgent);
  } catch {
    // Network failure is also "we do not know". Stay out.
    return { ...EMPTY, disallow: ["/"] };
  }
}
