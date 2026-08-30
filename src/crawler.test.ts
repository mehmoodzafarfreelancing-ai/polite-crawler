import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractLinks, extractTitle, htmlToText, normalise } from "./crawler";
import { parseRetryAfter } from "./fetcher";
import { TokenBucket } from "./ratelimit";
import { isAllowed, parseRobots } from "./robots";

describe("robots.txt parsing", () => {
  it("reads the group for our user-agent in preference to the wildcard", () => {
    const rules = parseRobots(
      ["User-agent: *", "Disallow: /", "", "User-agent: politebot", "Disallow: /private"].join("\n"),
      "politebot/1.0",
    );
    assert.deepEqual(rules.disallow, ["/private"]);
    assert.equal(isAllowed(rules, "/anything"), true);
    assert.equal(isAllowed(rules, "/private/x"), false);
  });

  it("falls back to the wildcard group when we are not named", () => {
    const rules = parseRobots(["User-agent: *", "Disallow: /admin"].join("\n"), "otherbot");
    assert.equal(isAllowed(rules, "/admin/users"), false);
    assert.equal(isAllowed(rules, "/public"), true);
  });

  it("lets the longest match win, not the first", () => {
    // The whole point of the Allow directive. A first-match parser gets this
    // exactly backwards and quietly crawls pages it was told to skip.
    const rules = parseRobots(
      ["User-agent: *", "Disallow: /search", "Allow: /search/help"].join("\n"),
      "bot",
    );
    assert.equal(isAllowed(rules, "/search/results"), false);
    assert.equal(isAllowed(rules, "/search/help"), true);
  });

  it("treats an empty Disallow as permission for everything", () => {
    const rules = parseRobots(["User-agent: *", "Disallow:"].join("\n"), "bot");
    assert.equal(isAllowed(rules, "/anything"), true);
  });

  it("shares one rule block across consecutive User-agent lines", () => {
    const rules = parseRobots(
      ["User-agent: a", "User-agent: b", "Disallow: /x"].join("\n"),
      "b",
    );
    assert.equal(isAllowed(rules, "/x"), false);
  });

  it("handles the * and $ wildcards", () => {
    const rules = parseRobots(
      ["User-agent: *", "Disallow: /*.pdf$", "Disallow: /a/*/b"].join("\n"),
      "bot",
    );
    assert.equal(isAllowed(rules, "/docs/report.pdf"), false);
    assert.equal(isAllowed(rules, "/docs/report.pdf.html"), true);
    assert.equal(isAllowed(rules, "/a/anything/b"), false);
  });

  it("ignores comments and collects sitemaps", () => {
    const rules = parseRobots(
      ["# hello", "Sitemap: https://e.org/sitemap.xml", "User-agent: *", "Disallow: /x # why"].join("\n"),
      "bot",
    );
    assert.deepEqual(rules.sitemaps, ["https://e.org/sitemap.xml"]);
    assert.equal(isAllowed(rules, "/x"), false);
  });

  it("reads Crawl-delay", () => {
    const rules = parseRobots(["User-agent: *", "Crawl-delay: 10"].join("\n"), "bot");
    assert.equal(rules.crawlDelay, 10);
  });
});

describe("TokenBucket", () => {
  it("allows a burst immediately, then makes you wait", () => {
    let now = 0;
    const bucket = new TokenBucket(1, 3, () => now);

    for (let i = 0; i < 3; i++) {
      assert.equal(bucket.msUntilReady(), 0, `burst token ${i + 1} should be free`);
      bucket.take();
    }
    assert.ok(bucket.msUntilReady() > 0, "fourth request must wait");
  });

  it("refills at the configured rate", () => {
    let now = 0;
    const bucket = new TokenBucket(2, 1, () => now);
    bucket.take();
    assert.ok(bucket.msUntilReady() > 0);

    now += 500; // 2/sec means one token every 500ms
    assert.equal(bucket.msUntilReady(), 0);
  });

  it("never banks more than the burst size while idle", () => {
    let now = 0;
    const bucket = new TokenBucket(1, 2, () => now);
    now += 60_000;

    bucket.take();
    bucket.take();
    assert.ok(bucket.msUntilReady() > 0, "an hour idle must not buy unlimited requests");
  });
});

describe("parseRetryAfter", () => {
  it("reads a plain seconds value", () => {
    assert.equal(parseRetryAfter("30"), 30);
  });

  it("reads an HTTP date", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    assert.equal(parseRetryAfter("Thu, 01 Jan 2026 00:00:30 GMT", now), 30);
  });

  it("never returns a negative wait for a date in the past", () => {
    const now = Date.parse("2026-01-01T00:01:00Z");
    assert.equal(parseRetryAfter("Thu, 01 Jan 2026 00:00:00 GMT", now), 0);
  });

  it("returns null for a missing or unparsable header", () => {
    assert.equal(parseRetryAfter(null), null);
    assert.equal(parseRetryAfter("soon"), null);
  });
});

describe("normalise", () => {
  it("collapses the spellings of one page into a single key", () => {
    const canonical = "https://e.org/a";
    assert.equal(normalise("https://e.org/a/"), canonical);
    assert.equal(normalise("https://e.org/a#top"), canonical);
  });

  it("sorts query parameters so order does not create duplicates", () => {
    assert.equal(normalise("https://e.org/a?b=2&a=1"), normalise("https://e.org/a?a=1&b=2"));
  });

  it("keeps genuinely different pages apart", () => {
    assert.notEqual(normalise("https://e.org/a?p=1"), normalise("https://e.org/a?p=2"));
  });
});

describe("html helpers", () => {
  it("drops head, scripts and styles from the text", () => {
    const html = "<html><head><title>T</title></head><body><p>keep</p><script>x</script></body></html>";
    assert.equal(htmlToText(html), "keep");
  });

  it("still reads the title out of the head", () => {
    assert.equal(extractTitle("<head><title>Books &amp; More</title></head>"), "Books & More");
  });

  it("resolves relative links and skips non-http schemes", () => {
    const links = extractLinks(
      '<a href="/p/1">1</a><a href="mailto:a@b.c">m</a><a href="tel:123">t</a>',
      "https://e.org/list",
    );
    assert.deepEqual(links, ["https://e.org/p/1"]);
  });
});
