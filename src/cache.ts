import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * An on-disk response cache, keyed by URL.
 *
 * This is the highest-value 60 lines in the project. Without it, every time you
 * fix a parsing bug and re-run, you re-download the whole site. That is slow for
 * you and rude to them. With it, the second run is instant and costs the server
 * nothing.
 *
 * It also makes development honest. You are debugging your parser against the
 * exact bytes that broke it, not against whatever the site serves this minute.
 */

export type CachedResponse = {
  url: string;
  status: number;
  body: string;
  fetchedAt: string;
};

export class ResponseCache {
  constructor(
    private readonly dir: string,
    /** Entries older than this are refetched. Null means never expire. */
    private readonly maxAgeMs: number | null = 24 * 60 * 60 * 1000,
  ) {}

  private file(url: string): string {
    // Hashed because URLs contain characters that are illegal in filenames, and
    // because some are longer than the filesystem's limit.
    const key = createHash("sha256").update(url).digest("hex").slice(0, 32);
    return path.join(this.dir, `${key}.json`);
  }

  async get(url: string): Promise<CachedResponse | null> {
    try {
      const entry = JSON.parse(await readFile(this.file(url), "utf8")) as CachedResponse;
      if (this.maxAgeMs === null) return entry;

      const age = Date.now() - Date.parse(entry.fetchedAt);
      return age <= this.maxAgeMs ? entry : null;
    } catch {
      // Missing or corrupt entry is simply a miss.
      return null;
    }
  }

  async set(entry: CachedResponse): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.file(entry.url);
    // Write then rename, so a crash mid-write cannot leave a half-written file
    // that the next run would read as valid JSON.
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(entry), "utf8");
    await rename(tmp, target);
  }
}
