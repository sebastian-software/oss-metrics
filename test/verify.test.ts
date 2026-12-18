import assert from "node:assert/strict";
import { test } from "node:test";
import { verify } from "../scripts/verify.ts";

test("verification retries a stale compressed hit and checks every encoding", async (t) => {
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = { "access-control-allow-origin": "*" };
    if (url.endsWith("/app-usage.json")) {
      return Response.json({ error: "not_enabled" }, { status: 404, headers: { ...headers, "cache-control": "no-store" } });
    }
    const encoding = new Headers(init.headers).get("accept-encoding")!;
    seen.push(encoding);
    const stale = encoding === "gzip" && seen.length === 3;
    return Response.json({
      schema: 1, sources: { github: "ok", releases: "ok" },
      generatedAt: new Date(Date.now() - (stale ? 3600000 : 0)).toISOString(),
    }, { headers: { ...headers, "cdn-cache": "HIT" } });
  });
  await verify("https://example.test");
  assert.deepEqual(seen, ["br", "identity", "gzip", "gzip"]);
});
