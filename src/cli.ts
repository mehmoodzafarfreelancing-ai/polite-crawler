import { appendFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { crawl } from "./crawler";

/**
 * CLI wrapper.
 *
 *   npm run crawl -- <url> [--max=40] [--depth=2] [--rps=1] [--out=file.jsonl]
 *                        [--concurrency=2] [--no-cache]
 *
 * Output is JSONL, one page per line, because it streams. A crawl interrupted
 * halfway still leaves you a readable file, which a single big JSON array
 * would not.
 */

const args = process.argv.slice(2);
const seed = args.find((a) => !a.startsWith("--"));

if (!seed) {
  console.error(
    [
      "",
      "  usage: npm run crawl -- <url> [options]",
      "",
      "    --max=N           stop after N pages          (default 25)",
      "    --depth=N         follow links N levels deep  (default 2)",
      "    --rps=N           requests per second, per host (default 1)",
      "    --concurrency=N   parallel workers            (default 2)",
      "    --out=FILE        write JSONL here            (default stdout summary only)",
      "    --no-cache        skip the on-disk cache",
      "",
    ].join("\n"),
  );
  process.exit(1);
}

const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const num = (name: string, fallback: number) => {
  const v = flag(name);
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const out = flag("out");
if (out) {
  await mkdir(path.dirname(out), { recursive: true });
  await rm(out, { force: true });
}

console.log(`\n  crawling ${seed}\n`);

// Identify honestly and leave a way to be contacted. A crawler that disguises
// itself as a browser is telling the site owner it expects to be unwelcome.
const USER_AGENT =
  process.env["CRAWLER_UA"] ??
  "politebot/0.1 (+https://github.com/mehmoodzafarfreelancing-ai/polite-crawler)";

const stats = await crawl({
  seeds: [seed],
  userAgent: USER_AGENT,
  maxPages: num("max", 25),
  maxDepth: num("depth", 2),
  concurrency: num("concurrency", 2),
  requestsPerSecond: num("rps", 1),
  timeoutMs: num("timeout", 20_000),
  maxRetries: num("retries", 3),
  cacheDir: args.includes("--no-cache") ? null : ".cache",

  onPage: async (page) => {
    const mark = page.fromCache ? "cache" : " net ";
    console.log(`  [${mark}] d${page.depth} ${page.title.slice(0, 58) || page.url}`);
    if (out) {
      await appendFile(
        out,
        `${JSON.stringify({
          url: page.url,
          title: page.title,
          depth: page.depth,
          text: page.text.slice(0, 4000),
          links: page.links.length,
        })}\n`,
        "utf8",
      );
    }
  },

  onError: (url, err) => console.warn(`  [ fail] ${url}: ${String(err).slice(0, 100)}`),
});

console.log(
  [
    "",
    `  fetched            ${stats.fetched}`,
    `  served from cache  ${stats.fromCache}`,
    `  blocked by robots  ${stats.skippedByRobots}`,
    `  errors             ${stats.errors}`,
    `  duration           ${(stats.durationMs / 1000).toFixed(1)}s`,
    out ? `  written to         ${out}` : "",
    "",
  ]
    .filter(Boolean)
    .join("\n"),
);
