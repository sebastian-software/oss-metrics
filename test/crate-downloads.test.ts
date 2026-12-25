import assert from "node:assert/strict";
import { test } from "node:test";
import { collectAllCrateDownloads } from "../scripts/collect-crate-downloads.ts";
import { collectCrates, collectMetrics, type Config, type Metrics, metricsResponse } from "../src/collect.ts";
import { downloadsWindow, parseCrateDownloads, sumCrateDownloads } from "../src/crate-downloads.ts";

const now = new Date("2026-10-19T13:20:00Z");
const config: Config = {
  githubOrg: "sebastian-software", githubTopic: "oss-project", githubExcludeTopic: "oss-exclude",
  cratesUserId: "385008", crateDownloadsUrl: "https://pages.example/crate-downloads.json", npmMaintainer: "swernerx", skillsRepo: "skills", userAgent: "oss-metrics test",
};
const json = (body: unknown) => new Response(JSON.stringify(body));
const metadata = (id: string) => ({ id, max_stable_version: "1.0.0", downloads: 500, recent_downloads: 400, updated_at: now.toISOString() });
const daily = { version_downloads: [{ version: 1, date: "2026-10-18", downloads: 7 }], meta: { extra_downloads: [] } };

test("a rolling 30-day window ends before the current partial UTC day", () => {
  const window = downloadsWindow(now);
  assert.deepEqual(window, { start: "2026-09-19T00:00:00.000Z", end: "2026-10-19T00:00:00.000Z", count: null });
  assert.equal(sumCrateDownloads({
    version_downloads: [
      { version: 1, date: "2026-09-18", downloads: 999 },
      { version: 1, date: "2026-09-19", downloads: 2 },
      { version: 2, date: "2026-10-18", downloads: 3 },
      { version: 3, date: "2026-10-18", downloads: 5 },
      { version: 3, date: "2026-10-19", downloads: 999 },
    ],
    meta: { extra_downloads: [{ date: "2026-10-18", downloads: 11 }] },
  }, window), 21, "older versions are included without counting today or older history");
});

test("empty valid series is zero, while absent or malformed series never becomes zero", () => {
  const window = downloadsWindow(now);
  assert.equal(sumCrateDownloads({ version_downloads: [], meta: { extra_downloads: [] } }, window), 0);
  for (const body of [{}, { version_downloads: [], meta: {} },
    { ...daily, version_downloads: [{ date: "2026-02-30", downloads: 1 }] },
    { ...daily, version_downloads: [{ date: "2026-10-18", downloads: -1 }] },
    { ...daily, version_downloads: [{ date: "2026-10-18", downloads: 0.5 }] },
    { ...daily, version_downloads: [{ date: "2026-10-18", downloads: Number.MAX_SAFE_INTEGER }, { date: "2026-10-18", downloads: 1 }] },
  ]) assert.throws(() => sumCrateDownloads(body, window));
});

const file = { schema: 1, start: "2026-09-19T00:00:00.000Z", end: "2026-10-19T00:00:00.000Z", counts: { one: 7, two: 0 } };

/** The upstreams of one collection. Every other source answers without entries. */
function upstream(crates: unknown[], daily: () => Response) {
  const calls: string[] = [];
  return {
    calls,
    fetchImpl: async (url: string) => {
      calls.push(url);
      if (url === config.crateDownloadsUrl) return daily();
      if (url.startsWith("https://crates.io/")) return json({ crates });
      if (url.includes("/git/trees/")) return json({ tree: [], truncated: false });
      if (url.includes("registry.npmjs.org")) return json({ objects: [] });
      return json([]);
    },
  };
}
const cacheControl = (metrics: Metrics) => metricsResponse(metrics, now.getTime()).headers.get("cache-control");

test("all crates get their count from one daily file", async () => {
  const { calls, fetchImpl } = upstream([metadata("one"), metadata("two")], () => json(file));
  const metrics = await collectMetrics(fetchImpl, config, now);
  assert.deepEqual(metrics.crates.one.downloads30Days, { start: file.start, end: file.end, count: 7 });
  assert.equal(metrics.crates.two.downloads30Days.count, 0);
  assert.equal(calls.filter((url) => url.startsWith("https://crates.io/")).length, 1);
  assert.equal(cacheControl(metrics), "public, max-age=300, s-maxage=1500, must-revalidate");
});

test("counts keep the window of the file, also after midnight", async () => {
  const { fetchImpl } = upstream([metadata("one")], () => json(file));
  const crates = await collectCrates(fetchImpl, config, new Date("2026-10-20T00:05:00Z"));
  assert.deepEqual(crates.one.downloads30Days, { start: file.start, end: file.end, count: 7 });
});

test("a crate that is missing in the file has no downloads only if it is younger than the window", async () => {
  const { fetchImpl } = upstream([
    { ...metadata("new"), created_at: "2026-10-19T00:00:00Z" },
    { ...metadata("old"), created_at: "2026-10-18T23:59:59Z" },
    metadata("unknown"),
    { ...metadata("constructor"), created_at: "2026-10-18T00:00:00Z" },
  ], () => json(file));
  const metrics = await collectMetrics(fetchImpl, config, now);
  assert.equal(metrics.crates.new.downloads30Days.count, 0);
  for (const name of ["old", "unknown", "constructor"]) assert.equal(metrics.crates[name].downloads30Days.count, null, name);
  assert.equal(cacheControl(metrics), "public, max-age=60, s-maxage=300, must-revalidate");
});

test("without a valid file, the source stays available with unknown counts and a shorter cache", async () => {
  for (const daily of [
    () => new Response("not found", { status: 404 }),
    () => { throw new Error("offline"); },
    () => new Response("{"),
    () => json([]),
    () => json({ ...file, schema: 2 }),
    () => json({ ...file, counts: undefined }),
    () => json({ ...file, counts: { one: -1 } }),
    () => json({ ...file, counts: { one: 7, two: "3" } }),
    () => json({ ...file, start: "2026-09-18T00:00:00.000Z" }),
    () => json({ ...file, end: "2026-10-19T12:00:00.000Z" }),
    () => json({ ...file, end: "soon" }),
    () => json({ ...file, counts: [7] }),
  ]) {
    const metrics = await collectMetrics(upstream([metadata("one")], daily).fetchImpl, config, now);
    assert.equal(metrics.sources.crates, "ok");
    assert.equal(metrics.crates.one.downloads, 500);
    assert.deepEqual(metrics.crates.one.downloads30Days, { start: file.start, end: file.end, count: null });
    assert.equal(cacheControl(metrics), "public, max-age=60, s-maxage=300, must-revalidate");
  }
});

test("the daily file needs counts and a window of the last seven days", () => {
  assert.deepEqual(parseCrateDownloads(file, now), file);
  for (const counts of [[], [7], {}, null]) assert.throws(() => parseCrateDownloads({ ...file, counts }, now), /Invalid daily/u);
  assert.deepEqual(parseCrateDownloads(file, new Date("2026-10-26T23:59:59Z")), file);
  for (const other of ["2026-10-27T00:00:00Z", "2026-10-18T23:59:59Z"]) {
    assert.throws(() => parseCrateDownloads(file, new Date(other)), /end at 2026-10-19/u);
  }
});

test("an outdated file gives unknown counts, also for crates that are younger than it", async () => {
  const later = new Date("2026-12-19T13:20:00Z");
  const { fetchImpl } = upstream([metadata("one"), { ...metadata("new"), created_at: "2026-11-01T00:00:00Z" }], () => json(file));
  const metrics = await collectMetrics(fetchImpl, config, later);
  for (const name of ["one", "new"]) assert.deepEqual(metrics.crates[name].downloads30Days, downloadsWindow(later), name);
});

/** Answers the list and the downloads of each crate; `answer` can replace an answer. */
function registry(answer: (url: string, attempt: number) => Response | undefined = () => undefined) {
  const attempts = new Map<string, number>();
  const pauses: number[] = [];
  const events: string[] = [];
  return {
    attempts,
    pauses,
    events,
    collect: () => collectAllCrateDownloads(async (url) => {
      const attempt = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, attempt);
      events.push(url.replace("https://crates.io/api/v1/crates", ""));
      return answer(url, attempt) ?? json(url.includes("?user_id=") ? { crates: [metadata("one"), metadata("two")] } : daily);
    }, now, async (milliseconds) => { pauses.push(milliseconds); events.push(`pause ${milliseconds}`); }),
  };
}

test("the daily job asks for every crate with a pause before each request", async () => {
  const { collect, events } = registry();
  const result = await collect();
  assert.deepEqual(result, { ...file, counts: { one: 7, two: 7 } });
  assert.deepEqual(parseCrateDownloads(JSON.parse(JSON.stringify(result)), now), result, "the edge script accepts the file");
  assert.deepEqual(events, [
    "?user_id=385008&per_page=100&page=1", "pause 1100", "/one/downloads", "pause 1100", "/two/downloads",
  ]);
});

test("the daily job repeats failed requests and never publishes gaps", async () => {
  const limited = (url: string) => url.includes("/two/") ? new Response("limited", { status: 429 }) : undefined;
  const once = registry((url, attempt) => attempt === 1 ? limited(url) : undefined);
  assert.deepEqual((await once.collect()).counts, { one: 7, two: 7 });
  assert.deepEqual(once.pauses, [1100, 1100, 10_000, 1100]);

  const always = registry(limited);
  await assert.rejects(always.collect(), /answered 429/u);
  assert.equal(always.attempts.get("https://crates.io/api/v1/crates/two/downloads"), 3);
  await assert.rejects(registry((url) => url.includes("?user_id=") ? json({ crates: [] }) : undefined).collect(), /no crates/u);
  await assert.rejects(registry((url) => url.includes("?user_id=") ? json({}) : undefined).collect(), /without a list/u);
});
