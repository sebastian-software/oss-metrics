/**
 * Writes the 30-day downloads of every crate into one file, which GitHub Pages serves and
 * the edge script reads. crates.io has no request for all crates and allows one request per
 * second, so this takes longer than anyone wants to wait for a metrics document. The counts
 * only change once a day anyway.
 *
 *   node scripts/collect-crate-downloads.ts dist/site/v1/crate-downloads.json
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { CRATES_IO_INTERVAL_MS, getJson, listCrates } from "../src/collect.ts";
import { type CrateDownloads, downloadsWindow, sumCrateDownloads } from "../src/crate-downloads.ts";

const ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 10_000;
const config = {
  cratesUserId: process.env.CRATES_USER_ID ?? "385008",
  userAgent: "oss-metrics (https://github.com/sebastian-software/oss-metrics)",
};

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Collects all counts, or fails: the last published file with its older window is better
 * than a new one with gaps.
 */
export async function collectAllCrateDownloads(
  fetchImpl: Fetch,
  now: Date = new Date(),
  pause: (milliseconds: number) => Promise<unknown> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<CrateDownloads> {
  const window = downloadsWindow(now);
  const patiently = async <T>(request: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await request();
      } catch (error) {
        if (attempt === ATTEMPTS) throw error;
        await pause(attempt * 10_000);
      }
    }
  };
  const crates = await patiently(() => listCrates(fetchImpl, config, AbortSignal.timeout(REQUEST_TIMEOUT_MS)));
  if (crates.length === 0) throw new Error("crates.io lists no crates");
  const counts: Record<string, number> = {};
  for (const { id } of crates) {
    if (typeof id !== "string") throw new Error("crates.io lists a crate without a name");
    const url = `https://crates.io/api/v1/crates/${encodeURIComponent(id)}/downloads`;
    counts[id] = await patiently(async () => {
      await pause(CRATES_IO_INTERVAL_MS);
      const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const { body } = await getJson(fetchImpl, url, { "user-agent": config.userAgent }, signal);
      return sumCrateDownloads(body, window);
    });
  }
  return { schema: 1, start: window.start, end: window.end, counts };
}

if (import.meta.main) {
  const path = process.argv[2];
  if (path === undefined) throw new Error("usage: node scripts/collect-crate-downloads.ts <file>");
  const downloads = await collectAllCrateDownloads(fetch);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(downloads));
  console.log(`${path}: ${Object.keys(downloads.counts).length} crates until ${downloads.end}`);
}
