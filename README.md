# polite-crawler

A small web crawler that does the boring-hard parts properly: robots.txt,
per-host rate limiting, retries that honour `Retry-After`, an on-disk cache, and
URL normalisation.

No dependencies. About 600 lines. Node 22+.

```bash
npm install
npm run demo     # crawls books.toscrape.com, a site built for this
```

```
  fetched            40
  served from cache  0
  blocked by robots  0
  errors             0
  duration           40.7s
```

Run it again:

```
  fetched            40
  served from cache  40
  duration           1.1s
```

40.7 seconds to 1.1 seconds, and zero requests to their server the second time.
That cache is 60 lines and it is the highest-value code in the repo.

## Why this exists

Writing a loop that downloads pages takes ten minutes. Writing one that a site
owner would not block takes a bit longer, and that difference is the whole
project. Five things separate the two.

### 1. robots.txt, with the matching rule people get wrong

The longest matching path wins, not the first one. So:

```
Disallow: /search
Allow:    /search/help
```

means "stay out of search, except the help page". A parser that returns on
first match reads that backwards and quietly crawls pages it was told to skip.
`src/robots.ts` implements longest-match, the `*` and `$` wildcards, named
user-agent groups beating the `*` group, and `Crawl-delay`.

A missing robots.txt means everything is allowed. A 500, or a network failure,
means we genuinely do not know, and the safe reading of "do not know" is to stay
out.

### 2. Rate limiting per host, not globally

Politeness is a property of the server you are talking to. Crawling ten sites at
one request per second each is fine. Hitting one site with ten requests a second
is not, and a global limiter cannot tell those apart.

It is a token bucket rather than a fixed sleep, so an idle crawler may spend a
small burst and then settles to the steady rate. Faster, and closer to how a
person browses.

### 3. Retries that know which failures are worth retrying

429, 408 and 5xx mean "not now", so trying again is reasonable. A 404 or a 403
will still be a 404 or a 403 in ten seconds, and retrying them wastes the budget
and annoys the host.

When a server sends `Retry-After`, that value is obeyed, and the host is slowed
down for the rest of the crawl rather than just for that one retry. The header
arrives as either a seconds count or an HTTP date. Both are legal, both are used
in the wild, and both are handled.

Backoff is exponential with jitter, so parallel workers do not resynchronise and
hit the server in waves.

### 4. An on-disk response cache

Without it, every time you fix a parsing bug and re-run you re-download the whole
site. Slow for you, rude to them.

It also makes development honest. You debug your parser against the exact bytes
that broke it, not against whatever the site happens to serve this minute. Writes
go through a temp file and a rename, so a crash mid-write cannot leave a
half-written file that the next run reads as valid.

### 5. URL normalisation

`/a`, `/a/`, `/a#top` and `?b=2&a=1` are all the same page. Without collapsing
them, a crawler re-fetches the same page under a dozen spellings and the page
budget disappears into duplicates.

## Usage

```bash
npm run crawl -- https://example.org/ --max=40 --depth=2 --rps=1 --out=out/pages.jsonl
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--max=N` | 25 | Stop after N pages. A crawler without a cap will find infinity. |
| `--depth=N` | 2 | Follow links N levels from the seed. |
| `--rps=N` | 1 | Requests per second, per host. |
| `--concurrency=N` | 2 | Parallel workers. Politeness comes from the limiter, not from this. |
| `--out=FILE` | none | Write JSONL, one page per line. |
| `--no-cache` | off | Skip the cache. |

Output is JSONL because it streams. A crawl interrupted halfway still leaves a
readable file, which one big JSON array would not.

As a library:

```ts
import { crawl } from "./src/crawler";

await crawl({
  seeds: ["https://example.org/"],
  userAgent: "mybot/1.0 (+https://example.org/bot)",
  maxPages: 100,
  maxDepth: 3,
  concurrency: 4,
  requestsPerSecond: 2,
  timeoutMs: 20_000,
  maxRetries: 3,
  cacheDir: ".cache",
  shouldFollow: (url, seed) => url.origin === seed.origin && url.pathname.startsWith("/docs"),
  onPage: (page) => console.log(page.title),
});
```

## Tests

```bash
npm test        # 21 tests
npm run typecheck
```

The robots tests are the ones worth reading. They cover the longest-match rule,
named groups beating the wildcard, empty `Disallow` meaning "allow everything",
consecutive `User-agent` lines sharing one block, and both wildcards. The token
bucket is tested with an injected clock, so the timing assertions are exact and
the suite finishes in milliseconds.

## Deliberately not included

- **No JavaScript rendering.** That needs a real browser, which is a different
  tool with different costs. Reach for Playwright when a site needs it.
- **No parser.** `htmlToText` and `extractLinks` are regex, because the goal here
  is crawl mechanics. Swap in cheerio if you need real DOM queries.
- **No distributed frontier.** One process, one in-memory queue. Redis is the
  answer past a single machine, and the interface would not change.

## On the user agent

It identifies itself and links back to the repo. A crawler that disguises itself
as Chrome is telling the site owner it expects to be unwelcome. Set `CRAWLER_UA`
to change it.
