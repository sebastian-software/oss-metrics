/** Public, bounded crates.io daily-download aggregation. */
export type Downloads30Days = { start: string; end: string; count: number | null };

/** The file that a scheduled job publishes, with one window for all crates. */
export type CrateDownloads = { schema: 1; start: string; end: string; counts: Record<string, number> };

/** Where GitHub Pages serves the daily file (`.github/workflows/pages.yml`). */
export const CRATE_DOWNLOADS_URL = "https://sebastian-software.github.io/oss-metrics/v1/crate-downloads.json";

const DAY_MS = 86_400_000;
/** Longer without a new file, and unknown counts are more honest than old ones. */
const MAX_AGE_MS = 7 * DAY_MS;

export function downloadsWindow(now: Date): Downloads30Days {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    start: new Date(end - 30 * DAY_MS).toISOString(),
    end: new Date(end).toISOString(),
    count: null,
  };
}

/** Includes the newest five versions and the disjoint older-version totals. */
export function sumCrateDownloads(body: unknown, window: Downloads30Days): number {
  if (typeof body !== "object" || body === null || !("version_downloads" in body) ||
    !Array.isArray(body.version_downloads) || !("meta" in body) ||
    typeof body.meta !== "object" || body.meta === null || !("extra_downloads" in body.meta) ||
    !Array.isArray(body.meta.extra_downloads)) throw new Error("Missing crate download series");
  let total = 0;
  for (const row of [...body.version_downloads, ...body.meta.extra_downloads] as unknown[]) {
    if (typeof row !== "object" || row === null || !("date" in row) ||
      typeof row.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(row.date) ||
      !Number.isFinite(Date.parse(row.date)) || new Date(row.date).toISOString().slice(0, 10) !== row.date ||
      !("downloads" in row) || typeof row.downloads !== "number" ||
      !Number.isSafeInteger(row.downloads) || row.downloads < 0) throw new Error("Invalid crate download observation");
    const day = `${row.date}T00:00:00.000Z`;
    if (day >= window.start && day < window.end) total += row.downloads;
    if (!Number.isSafeInteger(total)) throw new Error("Crate download count exceeds the integer limit");
  }
  return total;
}

/** Checks the daily file. One wrong count makes the whole file invalid, and so does an old window. */
export function parseCrateDownloads(body: unknown, now: Date): CrateDownloads {
  if (typeof body !== "object" || body === null || !("schema" in body) || body.schema !== 1 ||
    !("end" in body) || typeof body.end !== "string" || !("start" in body) ||
    !("counts" in body) || typeof body.counts !== "object" || body.counts === null ||
    Array.isArray(body.counts) || Object.keys(body.counts).length === 0) {
    throw new Error("Invalid daily crate downloads");
  }
  const { start, end } = downloadsWindow(new Date(body.end));
  if (body.start !== start || body.end !== end) throw new Error("Invalid window of the daily crate downloads");
  const age = Date.parse(downloadsWindow(now).end) - Date.parse(end);
  if (age < 0 || age > MAX_AGE_MS) throw new Error(`The daily crate downloads end at ${end}`);
  const counts: Record<string, number> = {};
  for (const [name, value] of Object.entries(body.counts)) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid count in the daily crate downloads");
    }
    counts[name] = value;
  }
  return { schema: 1, start, end, counts };
}
