/**
 * Runs the collector against the real upstreams and prints the document's
 * shape and size — a check before deploying, not part of the test suite.
 *
 *   pnpm smoke            (set GITHUB_TOKEN to use the higher GitHub limit)
 */
import { gzipSync } from "node:zlib";

import { collectMetrics, metricsResponse } from "../src/collect.ts";
import { CRATE_DOWNLOADS_URL } from "../src/crate-downloads.ts";

const start = performance.now();
const metrics = await collectMetrics(fetch, {
  githubOrg: "sebastian-software",
  githubTopic: "oss-project",
  githubExcludeTopic: "oss-exclude",
  githubToken: process.env.GITHUB_TOKEN,
  skillsRepo: process.env.SKILLS_REPO ?? "skills.sebastian-software.com",
  cratesUserId: "385008",
  crateDownloadsUrl: process.env.CRATE_DOWNLOADS_URL ?? CRATE_DOWNLOADS_URL,
  npmMaintainer: "swernerx",
  userAgent: "oss-metrics smoke (https://github.com/sebastian-software/oss-metrics)",
  rybbit: { settings: process.env.RYBBIT_CONFIG, apiKey: process.env.RYBBIT_API_KEY },
});
console.log("seconds", ((performance.now() - start) / 1000).toFixed(1));
const text = JSON.stringify(metrics);
const response = metricsResponse(metrics);
console.log("sources", metrics.sources);
console.log("repos", Object.keys(metrics.github).length, "crates", Object.keys(metrics.crates).length, "npm", Object.keys(metrics.npm).length);
console.log("crates without a 30-day count", Object.values(metrics.crates).filter((crate) => crate.downloads30Days.count === null).length);
console.log("bytes", text.length, "gzip", gzipSync(text).length);
console.log("status", response.status, "cache-control", response.headers.get("cache-control"));
