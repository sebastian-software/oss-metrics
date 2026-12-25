/**
 * Collects the public metrics of every Sebastian Software project from bounded
 * upstream sources and merges them into one small JSON
 * document. Ownership is implicit: each source is queried by owner (GitHub
 * organization, crates.io user, npm maintainer), so nothing someone else
 * published under a similar name can appear.
 *
 * Pure on purpose: it takes `fetch` as a parameter, so it runs unchanged in the
 * Bunny edge runtime and in `node --test`.
 */

import { collectRybbit, type ProjectUsage, type RybbitSourceConfig } from "./rybbit.ts";
import { type CrateDownloads, type Downloads30Days, downloadsWindow, parseCrateDownloads } from "./crate-downloads.ts";

export type Config = {
  /** GitHub organization whose projects are listed. */
  githubOrg: string;
  /**
   * The opt-in topic: only repositories carrying it are projects. Keeps
   * infrastructure (`.github`, `homebrew-tap`) and dormant experiments out
   * without a list in code. `scripts/tag-active-repos.ts` applies it.
   */
  githubTopic: string;
  /** The blocker topic: a repository carrying it is never listed, even with `githubTopic`. */
  githubExcludeTopic: string;
  /** Optional token: raises GitHub's limit from 60 to 5,000 requests an hour. */
  githubToken?: string;
  /** Repository of the organization that holds the agent skills, read for the `skills` section. */
  skillsRepo: string;
  /** Numeric crates.io user id whose crates are listed (swernerx: 385008). */
  cratesUserId: string;
  /** The daily file with every crate's 30-day downloads, from `scripts/collect-crate-downloads.ts`. */
  crateDownloadsUrl: string;
  /** npm maintainer whose packages are listed. */
  npmMaintainer: string;
  /** Sent upstream: crates.io asks API clients to identify themselves. */
  userAgent: string;
  /** Optional private analytics configuration; never serialized into public metrics. */
  rybbit?: RybbitSourceConfig;
};

/**
 * A repository's latest release, as GitHub marks it "Latest" (no drafts, no
 * prereleases). `version` is the semver inside the tag: `v0.3.0` and
 * `ferrolex-v0.4.0` both give the plain version.
 */
export type ReleaseMetrics = { tag: string; version: string; publishedAt: string };
/** `pushedAt` is the repository's last push, from which sites derive activity. */
export type RepoMetrics = { stars: number; forks: number; language: string | null; coreLanguage?: string; pushedAt: string; release?: ReleaseMetrics };
/** One agent skill: the number of focused references it routes to. */
export type SkillMetrics = { references: number };
export type SkillsMetrics = {
  skills: Record<string, SkillMetrics>;
  instructionPacks: number;
};
/** `repo` names the organization repository the package links to, when it does. */
export type CrateMetrics = {
  version: string;
  downloads: number;
  recentDownloads: number;
  downloads30Days: Downloads30Days;
  publishedAt: string;
  repo?: string;
};
export type PackageMetrics = {
  version: string;
  monthlyDownloads: number;
  publishedAt: string;
  repo?: string;
  /** Present only when npm keywords explicitly identify a native Node.js binding. */
  nodeBinding?: true;
};
/** `skipped`: an optional source has no credentials or runtime configuration. */
export type SourceStatus = "error" | "ok" | "skipped";

export type Metrics = {
  schema: 1;
  generatedAt: string;
  sources: {
    github: SourceStatus;
    releases: SourceStatus;
    crates: SourceStatus;
    npm: SourceStatus;
    skills: SourceStatus;
    rybbit: SourceStatus;
  };
  github: Record<string, RepoMetrics>;
  crates: Record<string, CrateMetrics>;
  npm: Record<string, PackageMetrics>;
  skills: SkillsMetrics;
  usage: Record<string, ProjectUsage>;
};

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Upper bounds on pagination, so one request never exceeds the edge's subrequest budget. */
const MAX_PAGES = { github: 5, crates: 5 };
/** One budget per source, shared by all of its headers, body reads, and pages. */
const SOURCE_BUDGET_MS = 10_000;
/** crates.io allows one API request per second; the rest is reserve. */
export const CRATES_IO_INTERVAL_MS = 1100;

function beforeAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); },
    );
    if (signal.aborted) { signal.removeEventListener("abort", abort); abort(); }
  });
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  if (!response.body) throw new Error("Upstream answered without a body");
  const reader = response.body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  let content = "";
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await beforeAbort(reader.read(), signal);
      signal.throwIfAborted();
      if (part.done) break;
      content += decoder.decode(part.value, { stream: true });
    }
    return JSON.parse(content + decoder.decode());
  } finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Per-platform binaries of a native package (`@palamedes/cli-linux-x64-gnu`):
 * implementation details of the package that depends on them, not projects.
 */
const PLATFORM_BINARY = /(?:^|[/-])(?:android|darwin|freebsd|linux|wasm32|win32)(?:-|$)/u;
const NODE_BINDING_KEYWORDS = new Set(["napi", "napi-rs", "node-api", "n-api"]);
/** Maintainer-declared core language takes precedence over GitHub's byte counts in consumers. */
const CORE_LANGUAGES: Record<string, string> = {
  "oss-language-rust": "Rust",
  "oss-language-typescript": "TypeScript",
  "oss-language-javascript": "JavaScript",
  "oss-language-c": "C",
  "oss-language-cpp": "C++",
  "oss-language-python": "Python",
  "oss-language-go": "Go",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function text(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function count(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" ? value : undefined;
}

/** "https://github.com/sebastian-software/ferroni.git" → "ferroni", for the configured org only. */
export function repoOf(url: unknown, org: string): string | undefined {
  if (typeof url !== "string") return undefined;
  const escaped = org.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  const match = new RegExp(String.raw`github\.com[/:]${escaped}/([^/#?]+?)(?:\.git)?(?:[/#?]|$)`, "iu").exec(url);
  return match?.[1];
}

export async function getJson(
  fetchImpl: Fetch,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  init: RequestInit = {},
): Promise<{ body: unknown; next?: string }> {
  signal.throwIfAborted();
  const pending = fetchImpl(url, { ...init, signal, headers: { accept: "application/json", ...headers } })
    .then((response) => {
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {});
        signal.throwIfAborted();
      }
      return response;
    });
  const response = await beforeAbort(pending, signal);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`${url} answered ${response.status}`);
  }
  // GitHub paginates with a Link header; crates.io carries the next page in the body.
  const next = /<([^>]+)>;\s*rel="next"/u.exec(response.headers.get("link") ?? "")?.[1];
  return { body: await readJson(response, signal), next };
}

export async function collectGithub(fetchImpl: Fetch, config: Config) {
  const signal = AbortSignal.timeout(SOURCE_BUDGET_MS);
  const headers: Record<string, string> = { "user-agent": config.userAgent };
  if (config.githubToken) headers.authorization = `Bearer ${config.githubToken}`;
  const repos: Record<string, RepoMetrics> = {};
  let url: string | undefined =
    `https://api.github.com/orgs/${encodeURIComponent(config.githubOrg)}/repos?type=public&per_page=100`;
  for (let page = 0; url !== undefined && page < MAX_PAGES.github; page += 1) {
    const { body, next }: { body: unknown; next?: string } = await getJson(fetchImpl, url, headers, signal);
    for (const repo of Array.isArray(body) ? (body as unknown[]) : []) {
      if (!isRecord(repo) || repo.archived === true || repo.fork === true) continue;
      const topics = Array.isArray(repo.topics) ? repo.topics : [];
      if (!topics.includes(config.githubTopic) || topics.includes(config.githubExcludeTopic)) continue;
      const name = text(repo, "name");
      const stars = count(repo, "stargazers_count");
      const forks = count(repo, "forks_count");
      const pushedAt = text(repo, "pushed_at");
      if (name && stars !== undefined && forks !== undefined && pushedAt) {
        const languages = topics.flatMap((topic: unknown) => typeof topic === "string" && Object.hasOwn(CORE_LANGUAGES, topic) ? [CORE_LANGUAGES[topic]] : []);
        repos[name] = { stars, forks, language: text(repo, "language") ?? null,
          ...(languages.length === 1 ? { coreLanguage: languages[0] } : {}), pushedAt };
      }
    }
    url = next;
  }
  return repos;
}

/** "ferrolex-v0.4.0" → "0.4.0"; undefined when the tag carries no semver. */
export function versionOfTag(tag: string): string | undefined {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(tag)?.[1];
}

const RELEASES_QUERY = `query($org: String!, $cursor: String) {
  organization(login: $org) {
    repositories(first: 100, after: $cursor, privacy: PUBLIC) {
      pageInfo { hasNextPage endCursor }
      nodes { name latestRelease { tagName publishedAt } }
    }
  }
}`;

/**
 * The latest release of every public repository of the organization, in one
 * GraphQL request per 100 repositories. GitHub's GraphQL API needs a token, so
 * without one this source is skipped rather than failed. A release is the only
 * version a repository that publishes to no registry has (a Git-only tool).
 */
export async function collectReleases(fetchImpl: Fetch, config: Config) {
  const signal = AbortSignal.timeout(SOURCE_BUDGET_MS);
  const releases: Record<string, ReleaseMetrics> = {};
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES.github; page += 1) {
    const { body } = await getJson(fetchImpl, "https://api.github.com/graphql", {
      authorization: `Bearer ${config.githubToken}`,
      "content-type": "application/json",
      "user-agent": config.userAgent,
    }, signal, {
      method: "POST",
      body: JSON.stringify({ query: RELEASES_QUERY, variables: { org: config.githubOrg, cursor } }),
    });
    const repositories = releasesPage(body);
    for (const node of repositories.nodes) addRelease(releases, node);
    if (!repositories.hasNextPage) break;
    cursor = repositories.endCursor;
  }
  return releases;
}

function releasesPage(body: unknown) {
  const data = isRecord(body) && isRecord(body.data) ? body.data : undefined;
  if (data === undefined) throw new Error("GitHub GraphQL answered without data");
  const organization = isRecord(data.organization) ? data.organization : {};
  const repositories = isRecord(organization.repositories) ? organization.repositories : {};
  const pageInfo = isRecord(repositories.pageInfo) ? repositories.pageInfo : {};
  return {
    nodes: Array.isArray(repositories.nodes) ? (repositories.nodes as unknown[]) : [],
    hasNextPage: pageInfo.hasNextPage === true,
    endCursor: typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null,
  };
}

function addRelease(releases: Record<string, ReleaseMetrics>, node: unknown) {
  if (!isRecord(node) || !isRecord(node.latestRelease)) return;
  const name = text(node, "name");
  const tag = text(node.latestRelease, "tagName");
  const publishedAt = text(node.latestRelease, "publishedAt");
  const version = tag === undefined ? undefined : versionOfTag(tag);
  if (name && tag && version && publishedAt) releases[name] = { tag, version, publishedAt };
}

/** Every crate of the configured owner, as crates.io lists it. */
export async function listCrates(
  fetchImpl: Fetch,
  config: Pick<Config, "cratesUserId" | "userAgent">,
  signal: AbortSignal,
): Promise<Record<string, unknown>[]> {
  const crates: Record<string, unknown>[] = [];
  for (let page = 1; page <= MAX_PAGES.crates; page += 1) {
    if (page > 1) await beforeAbort(new Promise((resolve) => setTimeout(resolve, CRATES_IO_INTERVAL_MS)), signal);
    const url = `https://crates.io/api/v1/crates?user_id=${encodeURIComponent(config.cratesUserId)}&per_page=100&page=${page}`;
    const { body } = await getJson(fetchImpl, url, { "user-agent": config.userAgent }, signal);
    if (!isRecord(body) || !Array.isArray(body.crates)) throw new Error("crates.io answered without a list of crates");
    const list = body.crates as unknown[];
    crates.push(...list.filter(isRecord));
    if (list.length < 100) break;
  }
  return crates;
}

export async function collectCrates(fetchImpl: Fetch, config: Config, now: Date = new Date()) {
  const signal = AbortSignal.timeout(SOURCE_BUDGET_MS);
  const [list, daily] = await Promise.all([
    listCrates(fetchImpl, config, signal),
    // Without the daily file, versions and lifetime totals are still correct.
    collectCrateDownloads(fetchImpl, config, signal, now).catch(() => undefined),
  ]);
  const crates: Record<string, CrateMetrics> = {};
  for (const crate of list) {
    const id = text(crate, "id");
    const version = text(crate, "max_stable_version") ?? text(crate, "max_version");
    const downloads = count(crate, "downloads");
    const recentDownloads = count(crate, "recent_downloads") ?? 0;
    const publishedAt = text(crate, "updated_at");
    const repo = repoOf(crate.repository, config.githubOrg);
    if (id && version && downloads !== undefined && publishedAt) {
      const downloads30Days = daily === undefined
        ? downloadsWindow(now)
        : { start: daily.start, end: daily.end, count: dailyCount(daily, id, text(crate, "created_at")) };
      crates[id] = { version, downloads, recentDownloads, downloads30Days, publishedAt, ...(repo ? { repo } : {}) };
    }
  }
  return crates;
}

async function collectCrateDownloads(
  fetchImpl: Fetch,
  config: Config,
  signal: AbortSignal,
  now: Date,
): Promise<CrateDownloads> {
  const { body } = await getJson(fetchImpl, config.crateDownloadsUrl, { "user-agent": config.userAgent }, signal);
  return parseCrateDownloads(body, now);
}

/** A crate that is younger than the window had no downloads in it. Other missing counts stay unknown. */
function dailyCount(daily: CrateDownloads, id: string, createdAt: string | undefined): number | null {
  if (Object.hasOwn(daily.counts, id)) return daily.counts[id];
  return createdAt !== undefined && Date.parse(createdAt) >= Date.parse(daily.end) ? 0 : null;
}

export async function collectNpm(fetchImpl: Fetch, config: Config) {
  const signal = AbortSignal.timeout(SOURCE_BUDGET_MS);
  // The search API answers every package of a maintainer, scoped ones included,
  // with its version and monthly downloads — one request instead of one per package.
  const url = `https://registry.npmjs.org/-/v1/search?text=maintainer:${encodeURIComponent(config.npmMaintainer)}&size=250`;
  const { body } = await getJson(fetchImpl, url, { "user-agent": config.userAgent }, signal);
  const packages: Record<string, PackageMetrics> = {};
  const objects = isRecord(body) && Array.isArray(body.objects) ? (body.objects as unknown[]) : [];
  for (const entry of objects) {
    if (!isRecord(entry) || !isRecord(entry.package)) continue;
    const name = text(entry.package, "name");
    const version = text(entry.package, "version");
    const monthlyDownloads = isRecord(entry.downloads) ? count(entry.downloads, "monthly") : 0;
    const publishedAt = text(entry.package, "date");
    const links = isRecord(entry.package.links) ? entry.package.links : {};
    const repo = repoOf(links.repository, config.githubOrg);
    const nodeBinding = Array.isArray(entry.package.keywords) && entry.package.keywords.some(
      (keyword: unknown) => typeof keyword === "string" && NODE_BINDING_KEYWORDS.has(keyword.trim().toLowerCase()),
    );
    if (name && version && publishedAt && !PLATFORM_BINARY.test(name)) {
      packages[name] = {
        version,
        monthlyDownloads: monthlyDownloads ?? 0,
        publishedAt,
        ...(repo ? { repo } : {}),
        ...(nodeBinding ? { nodeBinding: true as const } : {}),
      };
    }
  }
  return packages;
}

const SKILL_FILE = /^skills\/([^/]+)\/SKILL\.md$/u;
const SKILL_REFERENCE = /^skills\/([^/]+)\/references\/[^/]+\.md$/u;
const INSTRUCTION_PACK = /^instructions\/[^/]+\.md$/u;

/**
 * Counts the skills, their references, and the instruction packs of the skills
 * repository from one recursive tree request on its default branch. Sites show
 * these counts instead of maintaining them by hand.
 */
export async function collectSkills(fetchImpl: Fetch, config: Config): Promise<SkillsMetrics> {
  const signal = AbortSignal.timeout(SOURCE_BUDGET_MS);
  const headers: Record<string, string> = { "user-agent": config.userAgent };
  if (config.githubToken) headers.authorization = `Bearer ${config.githubToken}`;
  const repo = `${encodeURIComponent(config.githubOrg)}/${encodeURIComponent(config.skillsRepo)}`;
  const { body } = await getJson(fetchImpl, `https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`, headers, signal);
  if (!isRecord(body) || !Array.isArray(body.tree)) throw new Error("GitHub answered without a tree");
  if (body.truncated === true) throw new Error("The skills tree is too large for one request");
  const paths = (body.tree as unknown[]).flatMap((entry) => {
    const path = isRecord(entry) && entry.type === "blob" ? text(entry, "path") : undefined;
    return path === undefined ? [] : [path];
  });
  const skills: Record<string, SkillMetrics> = {};
  for (const path of paths) {
    const name = SKILL_FILE.exec(path)?.[1];
    if (name !== undefined) skills[name] = { references: 0 };
  }
  for (const path of paths) {
    const skill = skills[SKILL_REFERENCE.exec(path)?.[1] ?? ""];
    if (skill !== undefined) skill.references += 1;
  }
  return { skills, instructionPacks: paths.filter((path) => INSTRUCTION_PACK.test(path)).length };
}

/**
 * Collects all sources in parallel. A source that fails is reported as
 * `"error"` with an empty map; the others still answer.
 */
export async function collectMetrics(
  fetchImpl: Fetch,
  config: Config,
  now: Date = new Date(),
): Promise<Metrics> {
  const [github, releases, crates, npm, skills, rybbit] = await Promise.allSettled([
    collectGithub(fetchImpl, config),
    config.githubToken ? collectReleases(fetchImpl, config) : Promise.resolve(null),
    collectCrates(fetchImpl, config, now),
    collectNpm(fetchImpl, config),
    collectSkills(fetchImpl, config),
    collectRybbit(fetchImpl, config.rybbit, now),
  ]);
  const repos = github.status === "fulfilled" ? github.value : {};
  // Releases join the listed repositories only: the topic filter decides what a project is.
  if (releases.status === "fulfilled" && releases.value !== null) {
    for (const [name, repo] of Object.entries(repos)) {
      const release = releases.value[name];
      if (release !== undefined) repo.release = release;
    }
  }
  return {
    schema: 1,
    generatedAt: `${now.toISOString().slice(0, 19)}Z`,
    sources: {
      github: github.status === "fulfilled" ? "ok" : "error",
      releases: releaseStatus(releases),
      crates: crates.status === "fulfilled" ? "ok" : "error",
      npm: npm.status === "fulfilled" ? "ok" : "error",
      skills: skills.status === "fulfilled" ? "ok" : "error",
      rybbit: rybbit.status === "rejected" ? "error" : rybbit.value === null ? "skipped" : "ok",
    },
    github: repos,
    crates: crates.status === "fulfilled" ? crates.value : {},
    npm: npm.status === "fulfilled" ? npm.value : {},
    skills: skills.status === "fulfilled" ? skills.value : { skills: {}, instructionPacks: 0 },
    usage: rybbit.status === "fulfilled" && rybbit.value !== null ? rybbit.value : {},
  };
}

function releaseStatus(result: PromiseSettledResult<Record<string, ReleaseMetrics> | null>): SourceStatus {
  if (result.status === "rejected") return "error";
  return result.value === null ? "skipped" : "ok";
}

// Budget for two shared caches (shield and edge) and a browser. Even
// if each starts its own TTL, leave five minutes for collection and transit.
export function metricsResponse(metrics: Metrics, now = Date.now()): Response {
  // A skipped source (no token for releases) is configuration, not a failure.
  const states = Object.values(metrics.sources).filter((state) => state !== "skipped");
  const allFailed = states.every((state) => state === "error");
  const partial = states.includes("error") || Object.values(metrics.crates).some((crate) => crate.downloads30Days.count === null);
  const age = Math.max(0, Math.ceil((now - Date.parse(metrics.generatedAt)) / 1000));
  const remaining = 3600 - age;
  const shared = Math.min(partial ? 300 : 1500, Math.floor((remaining - 1) / 2));
  const browser = Math.min(partial ? 60 : 300, remaining - 2 * shared);
  const cacheControl = !allFailed && shared > 0
    ? `public, max-age=${browser}, s-maxage=${shared}, must-revalidate`
    : "no-store";
  return new Response(JSON.stringify(metrics), {
    status: allFailed ? 502 : 200,
    headers: {
      "access-control-allow-origin": "*",
      "cache-control": cacheControl,
      "content-type": "application/json; charset=utf-8",
    },
  });
}
