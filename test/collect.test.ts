import assert from "node:assert/strict";
import { test } from "node:test";

import { collectGithub, collectMetrics, collectNpm, collectReleases, collectSkills, collectCrates, type Config, metricsResponse, repoOf, versionOfTag } from "../src/collect.ts";
import { downloadsWindow } from "../src/crate-downloads.ts";

const config: Config = {
  githubOrg: "sebastian-software",
  githubTopic: "oss-project",
  githubExcludeTopic: "oss-exclude",
  cratesUserId: "385008",
  crateDownloadsUrl: "https://pages.example/crate-downloads.json",
  npmMaintainer: "swernerx",
  skillsRepo: "skills.sebastian-software.com",
  userAgent: "oss-metrics test",
};

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...headers } });

/** A daily file that ends on the day of `now`. */
const crateDownloads = (now: Date) => () => {
  const { start, end } = downloadsWindow(now);
  return json({ schema: 1, start, end, counts: { ferroni: 640 } });
};

/** A fake upstream: one answer per source, recording every request it saw. */
function upstream(
  overrides: Partial<Record<"github" | "github2" | "releases" | "crates" | "crateDownloads" | "npm" | "skills", () => Response>> = {},
) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const answers = {
    github: () =>
      json(
        [
          {
            name: "ferroni",
            topics: ["managed-deps", "oss-project"],
            stargazers_count: 7,
            forks_count: 1,
            pushed_at: "2026-09-24T08:00:00Z",
            language: "Rust",
          },
          { name: "homebrew-tap", topics: [], stargazers_count: 0, forks_count: 0 },
          { name: "standards", topics: ["oss-project", "oss-exclude"], stargazers_count: 2, forks_count: 0 },
          {
            name: "old-thing",
            archived: true,
            topics: ["oss-project"],
            stargazers_count: 99,
            forks_count: 0,
            pushed_at: "2024-01-01T00:00:00Z",
          },
          { name: "a-fork", fork: true, topics: ["oss-project"], stargazers_count: 3, forks_count: 0 },
        ],
        { link: '<https://api.github.com/organizations/1/repos?page=2>; rel="next"' },
      ),
    github2: () =>
      json([
        { name: "ferromark", topics: ["oss-project"], stargazers_count: 8, forks_count: 0, pushed_at: "2026-09-23T08:00:00Z" },
      ]),
    skills: () =>
      json({
        truncated: false,
        tree: [
          { path: "skills/effective-web/SKILL.md", type: "blob" },
          { path: "skills/effective-web/references/forms.md", type: "blob" },
          { path: "skills/effective-web/references/print.md", type: "blob" },
          { path: "skills/effective-web/references", type: "tree" },
          { path: "skills/effective-writing/SKILL.md", type: "blob" },
          { path: "skills/effective-writing/evals/evals.json", type: "blob" },
          { path: "skills/leftover/.DS_Store", type: "blob" },
          { path: "instructions/request-and-completion.md", type: "blob" },
          { path: "instructions/evals/request.json", type: "blob" },
          { path: "README.md", type: "blob" },
        ],
      }),
    releases: () =>
      json({
        data: {
          organization: {
            repositories: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { name: "ferroni", latestRelease: { tagName: "v1.5.1", publishedAt: "2026-09-24T09:00:00Z" } },
                { name: "ferromark", latestRelease: { tagName: "nightly", publishedAt: "2026-09-24T09:00:00Z" } },
                { name: "homebrew-tap", latestRelease: { tagName: "v9.9.9", publishedAt: "2026-09-24T09:00:00Z" } },
                { name: "a-fork", latestRelease: null },
              ],
            },
          },
        },
      }),
    crates: () =>
      json({
        crates: [
          {
            id: "ferroni",
            max_stable_version: "1.4.2",
            max_version: "1.4.2",
            downloads: 1746,
            recent_downloads: 1300,
            updated_at: "2026-09-23T08:00:00Z",
            repository: "https://github.com/sebastian-software/ferroni",
          },
        ],
      }),
    npm: () =>
      json({
        objects: [
          {
            package: {
              name: "@palamedes/cli",
              version: "1.25.0",
              date: "2026-09-09T12:00:00Z",
              links: { repository: "git+https://github.com/sebastian-software/palamedes.git" },
            },
            downloads: { monthly: 120, weekly: 30 },
          },
          {
            package: { name: "@palamedes/cli-linux-x64-gnu", version: "1.25.0", date: "2026-09-09T12:00:00Z" },
            downloads: { monthly: 90 },
          },
          {
            package: {
              name: "ferromark",
              version: "2.1.1",
              date: "2026-09-23T09:00:00Z",
              links: { repository: "https://github.com/someone-else/ferromark" },
            },
            downloads: { monthly: 304 },
          },
        ],
      }),
    // Yesterday's file is still valid, also if a test runs at midnight.
    crateDownloads: crateDownloads(new Date(Date.now() - 86_400_000)),
    ...overrides,
  };
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    if (url === "https://api.github.com/graphql") return answers.releases();
    if (url.includes("page=2") && url.includes("github")) return answers.github2();
    if (url.includes("/git/trees/")) return answers.skills();
    if (url.startsWith("https://api.github.com/")) return answers.github();
    if (url === config.crateDownloadsUrl) return answers.crateDownloads();
    if (url.startsWith("https://crates.io/")) return answers.crates();
    if (url.startsWith("https://registry.npmjs.org/")) return answers.npm();
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetchImpl };
}

test("one document for the organization, including each crate's 30-day downloads", async () => {
  const now = new Date("2026-09-24T10:00:00.123Z");
  const { calls, fetchImpl } = upstream({ crateDownloads: crateDownloads(now) });
  const metrics = await collectMetrics(fetchImpl, config, now);

  assert.equal(metrics.generatedAt, "2026-09-24T10:00:00Z");
  assert.deepEqual(metrics.sources, { github: "ok", releases: "skipped", crates: "ok", npm: "ok", skills: "ok", rybbit: "skipped" });
  assert.deepEqual(metrics.usage, {});
  assert.deepEqual(
    Object.keys(metrics.github).sort(),
    ["ferromark", "ferroni"],
    "only opted-in repositories; blocked, archived and forks drop out even when tagged",
  );
  assert.deepEqual(metrics.github.ferroni, { stars: 7, forks: 1, language: "Rust", pushedAt: "2026-09-24T08:00:00Z" });
  assert.equal(metrics.github.ferromark.language, null, "unknown primary language is not inferred from packages");
  assert.deepEqual(metrics.crates.ferroni, {
    version: "1.4.2",
    downloads: 1746,
    recentDownloads: 1300,
    downloads30Days: { start: "2026-08-25T00:00:00.000Z", end: "2026-09-24T00:00:00.000Z", count: 640 },
    publishedAt: "2026-09-23T08:00:00Z",
    repo: "ferroni",
  });
  assert.deepEqual(metrics.npm["@palamedes/cli"], {
    version: "1.25.0",
    monthlyDownloads: 120,
    publishedAt: "2026-09-09T12:00:00Z",
    repo: "palamedes",
  });
  assert.equal(metrics.npm.ferromark?.repo, undefined, "a repository outside the org is not linked");
  assert.equal(metrics.npm["@palamedes/cli-linux-x64-gnu"], undefined, "platform binaries are not projects");
  assert.equal(calls.length, 6, "github (2 pages), skills tree, crates, daily crate downloads, npm");
  assert.ok(calls.every((call) => call.headers["user-agent"] === "oss-metrics test"), "every call identifies itself");
});

test("maintainers can declare the core language independently of GitHub's byte classification", async () => {
  const { fetchImpl } = upstream({ github: () => json([
    { name: "ferriki", topics: ["oss-project", "oss-language-rust"], language: "TypeScript",
      stargazers_count: 1, forks_count: 0, pushed_at: "2026-10-19T00:00:00Z" },
    { name: "ambiguous", topics: ["oss-project", "oss-language-rust", "oss-language-typescript"], language: "JavaScript",
      stargazers_count: 1, forks_count: 0, pushed_at: "2026-10-19T00:00:00Z" },
    { name: "ordinary", topics: ["oss-project", "toString"], language: null,
      stargazers_count: 1, forks_count: 0, pushed_at: "2026-10-19T00:00:00Z" },
  ]) });
  const projects = await collectGithub(fetchImpl, config);
  assert.equal(projects.ferriki.coreLanguage, "Rust");
  assert.equal(projects.ferriki.language, "TypeScript", "GitHub's original classification stays available");
  assert.equal(projects.ambiguous.coreLanguage, undefined, "conflicting declarations do not pick an arbitrary winner");
  assert.equal(projects.ordinary.coreLanguage, undefined);
});

test("native Node.js bindings require explicit npm metadata and exclude CLI launchers and platform artifacts", async () => {
  const cases = [
    { name: "@example/core-node", keywords: ["rust", "N-API"], binding: true },
    { name: "@example/core", keywords: ["napi-rs"], binding: true },
    { name: "native-example", keywords: ["node-api"], binding: true },
    { name: "get-example", keywords: ["rust", "native", "cli", "nodejs"], binding: undefined },
    { name: "plain-example", keywords: null, binding: undefined },
    { name: "bad-keyword-example", keywords: [42, {}, "bindings"], binding: undefined },
  ];
  const { calls, fetchImpl } = upstream({ npm: () => json({ objects: cases.map((item) => ({
    package: { name: item.name, keywords: item.keywords, version: "1.0.0", date: "2026-09-24T08:00:00Z",
      links: { repository: "https://github.com/sebastian-software/example" } }, downloads: { monthly: 100 },
  })) }) });
  const packages = await collectNpm(fetchImpl, config);
  for (const item of cases) {
    assert.equal(packages[item.name].nodeBinding, item.binding, item.name);
    assert.equal(packages[item.name].repo, "example");
  }
  assert.equal(calls.length, 1, "classification reuses the existing maintainer search without extra requests");
});

test("npm platform variants are excluded without removing the binding or ordinary packages", async () => {
  const names = ["@ferriki/core", "@ferriki/vite", "@ferriki/linux-x64-gnu", "@ferriki/darwin-arm64",
    "@ferriki/win32-arm64-msvc", "@palamedes/cli-linux-x64-gnu", "@turndown-node/linux-arm64-gnu", "plain-package"];
  const { fetchImpl } = upstream({ npm: () => json({ objects: names.map((name) => ({
    package: { name, version: "1.0.0", date: "2026-10-19T00:00:00Z", keywords: ["napi"] },
    downloads: { monthly: 100 },
  })) }) });
  assert.deepEqual(Object.keys(await collectNpm(fetchImpl, config)), ["@ferriki/core", "@ferriki/vite", "plain-package"]);
});

test("a token goes to GitHub only", async () => {
  const { calls, fetchImpl } = upstream();
  await collectMetrics(fetchImpl, { ...config, githubToken: "secret" });
  for (const call of calls) {
    const sentToken = call.headers.authorization === "Bearer secret";
    assert.equal(sentToken, call.url.startsWith("https://api.github.com/"), call.url);
  }
});

test("a failing source is reported, the others still answer, and the cache stays short", async () => {
  const { fetchImpl } = upstream({ crates: () => new Response("rate limited", { status: 429 }) });
  const metrics = await collectMetrics(fetchImpl, config);
  assert.equal(metrics.sources.crates, "error");
  assert.deepEqual(metrics.crates, {});
  assert.ok(Object.keys(metrics.npm).length > 0);

  const response = metricsResponse(metrics);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=300, must-revalidate");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});

test("analytics authentication failure preserves registry and GitHub data without exposing its configuration", async () => {
  const { fetchImpl } = upstream();
  const metrics = await collectMetrics(async (url, init) => url.startsWith("https://analytics.example.invalid")
    ? new Response("private upstream error", { status: 401 }) : fetchImpl(url, init), {
    ...config,
    rybbit: {
      apiKey: "private-test-key",
      settings: JSON.stringify({ endpoint: "https://analytics.example.invalid", siteId: "42", projects: ["palamedes"],
        availableFrom: "2026-09-01", retentionDays: 90 }),
    },
  }, new Date("2026-10-19T12:00:00Z"));
  assert.equal(metrics.sources.rybbit, "error");
  assert.equal(metrics.sources.github, "ok");
  assert.equal(metrics.sources.npm, "ok");
  assert.equal(metrics.github.ferroni.stars, 7);
  assert.deepEqual(metrics.usage, {});
  const response = metricsResponse(metrics, Date.parse(metrics.generatedAt));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=300, must-revalidate");
  assert.ok(!(await response.text()).includes("private-"));
});

test("nothing answered: a 502 that no cache keeps", async () => {
  const fetchImpl = async () => {
    throw new Error("offline");
  };
  const response = metricsResponse(await collectMetrics(fetchImpl, config));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("a healthy document is cached for 25 minutes per shared layer, five minutes in the browser", async () => {
  const { fetchImpl } = upstream();
  const response = metricsResponse(await collectMetrics(fetchImpl, config));
  assert.equal(response.headers.get("cache-control"), "public, max-age=300, s-maxage=1500, must-revalidate");
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
});

test("repository links resolve to the org's repositories only", () => {
  const org = "sebastian-software";
  assert.equal(repoOf("git+https://github.com/sebastian-software/palamedes.git", org), "palamedes");
  assert.equal(repoOf("https://github.com/sebastian-software/ferroni/tree/main/crates", org), "ferroni");
  assert.equal(repoOf("git@github.com:sebastian-software/mdtheme.git", org), "mdtheme");
  assert.equal(repoOf("https://github.com/sebastian-softwarex/ferroni", org), undefined);
  assert.equal(repoOf(undefined, org), undefined);
});

test("with a token, each listed repository carries its latest release, in one GraphQL request", async () => {
  const { calls, fetchImpl } = upstream();
  const metrics = await collectMetrics(fetchImpl, { ...config, githubToken: "secret" });
  assert.equal(metrics.sources.releases, "ok");
  assert.deepEqual(metrics.github.ferroni?.release, {
    tag: "v1.5.1",
    version: "1.5.1",
    publishedAt: "2026-09-24T09:00:00Z",
  });
  assert.equal(metrics.github.ferromark?.release, undefined, "a tag without semver is no version");
  assert.equal(metrics.github["homebrew-tap"], undefined, "releases never add a repository the topic left out");
  assert.equal(calls.filter((call) => call.url.endsWith("/graphql")).length, 1);
});

test("a failing release lookup is reported without costing the stars", async () => {
  const { fetchImpl } = upstream({ releases: () => new Response("bad credentials", { status: 401 }) });
  const metrics = await collectMetrics(fetchImpl, { ...config, githubToken: "wrong" });
  assert.equal(metrics.sources.releases, "error");
  assert.equal(metrics.sources.github, "ok");
  assert.equal(metrics.github.ferroni?.stars, 7);
  assert.equal(metricsResponse(metrics).headers.get("cache-control"), "public, max-age=60, s-maxage=300, must-revalidate");
});

test("release tags of every shape give their plain version", () => {
  assert.equal(versionOfTag("v0.3.0"), "0.3.0");
  assert.equal(versionOfTag("ferrolex-v0.4.0"), "0.4.0");
  assert.equal(versionOfTag("ferrugo-v0.5.0"), "0.5.0");
  assert.equal(versionOfTag("v2.0.0-rc.2"), "2.0.0-rc.2");
  assert.equal(versionOfTag("1.0.0"), "1.0.0");
  assert.equal(versionOfTag("nightly"), undefined);
});

test("skills are counted from one tree request on the skills repository", async () => {
  const { calls, fetchImpl } = upstream();
  const metrics = await collectMetrics(fetchImpl, config);
  assert.deepEqual(metrics.skills, {
    skills: { "effective-web": { references: 2 }, "effective-writing": { references: 0 } },
    instructionPacks: 1,
  });
  assert.equal(
    calls.filter((call) => call.url.includes("/repos/sebastian-software/skills.sebastian-software.com/git/trees/HEAD?recursive=1")).length,
    1,
  );
});

test("a truncated or failing skills tree is an error that costs nothing else", async () => {
  const { fetchImpl } = upstream({ skills: () => json({ truncated: true, tree: [] }) });
  const metrics = await collectMetrics(fetchImpl, config);
  assert.equal(metrics.sources.skills, "error");
  assert.deepEqual(metrics.skills, { skills: {}, instructionPacks: 0 });
  assert.equal(metrics.sources.github, "ok");
});


test("every core source aborts stalled headers and streamed bodies within one budget", async (t) => {
  const timeout = AbortSignal.timeout;
  let controller = new AbortController();
  const budgets: number[] = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    budgets.push(milliseconds);
    return milliseconds === 10_000 ? controller.signal : timeout(milliseconds);
  });
  for (const collect of [collectGithub, collectReleases, collectNpm, collectSkills]) {
    for (const phase of ["headers", "body"]) {
      controller = new AbortController();
      let cancelled = false;
      let calls = 0;
      const pending = collect(async (_url, init) => {
        calls += 1;
        assert.equal(init?.signal, controller.signal);
        if (phase === "headers") {
          queueMicrotask(() => controller.abort(new Error("source deadline")));
          // Even a transport that ignores cancellation must not hold the snapshot.
          return new Promise<Response>(() => {});
        }
        return new Response(new ReadableStream<Uint8Array>({
          start(stream) { stream.enqueue(new TextEncoder().encode("[")); },
          pull() { queueMicrotask(() => controller.abort(new Error("source deadline"))); },
          cancel() { cancelled = true; },
        }));
      }, config);
      await assert.rejects(pending, /source deadline/u);
      assert.equal(controller.signal.aborted, true);
      assert.equal(calls, 1);
      assert.equal(cancelled, phase === "body", `${collect.name} ${phase} cancellation`);
    }
  }
  assert.deepEqual(budgets, Array(8).fill(10_000));
});

test("GitHub REST and GraphQL pagination share the source deadline", async (t) => {
  const timeout = AbortSignal.timeout;
  let controller = new AbortController();
  let created = 0;
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    if (milliseconds !== 10_000) return timeout(milliseconds);
    created += 1;
    return controller.signal;
  });
  for (const collect of [collectGithub, collectReleases]) {
    controller = new AbortController();
    let calls = 0;
    await assert.rejects(collect(async (_url, init) => {
      assert.equal(init?.signal, controller.signal);
      calls += 1;
      if (calls === 1) return collect === collectGithub
        ? json([], { link: '<https://api.github.com/next>; rel="next"' })
        : json({ data: { organization: { repositories: {
          nodes: [], pageInfo: { hasNextPage: true, endCursor: "second" },
        } } } });
      queueMicrotask(() => controller.abort(new Error("shared deadline")));
      return new Promise<Response>(() => {});
    }, config), /shared deadline/u);
    assert.equal(calls, 2, "expiry prevents any further page");
  }
  assert.equal(created, 2, "one budget for each complete source, not each page");
});

test("a timed-out npm source preserves healthy release data and the short partial cache", async (t) => {
  const timeout = AbortSignal.timeout;
  const controllers = new Map<AbortSignal, AbortController>();
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    if (milliseconds !== 10_000) return timeout(milliseconds);
    const controller = new AbortController();
    controllers.set(controller.signal, controller);
    return controller.signal;
  });
  const healthy = upstream({ crates: () => json({ crates: [] }) });
  let stalled: AbortSignal | null | undefined;
  const metrics = await collectMetrics(async (url, init) => {
    if (!url.startsWith("https://registry.npmjs.org/")) return healthy.fetchImpl(url, init);
    stalled = init?.signal;
    const controller = controllers.get(stalled!);
    assert.ok(controller, "the npm source owns a deadline");
    queueMicrotask(() => controller.abort(new Error("npm deadline")));
    return new Promise<Response>(() => {});
  }, { ...config, githubToken: "test-token" });
  assert.equal(stalled?.aborted, true);
  assert.equal(metrics.sources.npm, "error");
  assert.equal(metrics.sources.github, "ok");
  assert.equal(metrics.sources.releases, "ok");
  assert.equal(metrics.sources.skills, "ok");
  assert.equal(metrics.github.ferroni?.release?.version, "1.5.1");
  assert.deepEqual(metrics.npm, {});
  const response = metricsResponse(metrics);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=300, must-revalidate");
});

test("the crate request budget also cancels stalled bodies", async (t) => {
  const timeout = AbortSignal.timeout;
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) =>
    milliseconds === 10_000 ? controller.signal : timeout(milliseconds),
  );
  const cancelled: string[] = [];
  await assert.rejects(collectCrates(async (url, init) => {
    assert.ok(init?.signal);
    return new Response(new ReadableStream<Uint8Array>({
      start(stream) { stream.enqueue(new TextEncoder().encode("{")); },
      pull() { queueMicrotask(() => controller.abort(new Error("crate deadline"))); },
      cancel() { cancelled.push(url); },
    }));
  }, config), /crate deadline/u);
  assert.equal(cancelled.length, 2, "the list of crates and the daily file");
});

test("the shield, edge and browser together cannot renew a snapshot past one hour", async () => {
  const { fetchImpl } = upstream();
  const metrics = await collectMetrics(fetchImpl, config);
  const generated = Date.parse(metrics.generatedAt);
  for (const age of [0, 301, 600, 2400, 3597, 3598, 3600, 86400]) {
    const policy = metricsResponse(metrics, generated + age * 1000).headers.get("cache-control")!;
    if (age >= 3598) {
      assert.equal(policy, "no-store");
      continue;
    }
    const match = /max-age=(\d+), s-maxage=(\d+), must-revalidate/.exec(policy);
    assert.ok(match);
    assert.ok(age + Number(match[1]) + 2 * Number(match[2]) <= 3600);
  }
});
