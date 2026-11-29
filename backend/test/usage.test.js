// Real AI spend has to be readable per day, without recording who asked or what.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startFakeUpstash, closeServer, freshServer } = require("./helpers");

// Stand in for the Anthropic API; the fake Upstash goes through the real node-fetch.
const fetchPath = require.resolve("node-fetch");
const realFetch = require(fetchPath);
let providerDown = false;
require.cache[fetchPath].exports = (url, opts) => {
  if (!String(url).startsWith("https://api.anthropic.com/")) return realFetch(url, opts);
  if (providerDown) {
    return Promise.resolve({ ok: false, status: 529, json: async () => ({ error: { message: "overloaded" } }) });
  }
  return Promise.resolve({ ok: true, json: async () => ({
    content: [{ type: "text", text: "ok" }], usage: { input_tokens: 120, output_tokens: 30 },
  }) });
};

// Runs fn against a fresh server and returns every console line it produced.
async function withServer(fn, upstashOptions) {
  const upstash = await startFakeUpstash(upstashOptions);
  const { app } = freshServer({
    VERCEL: "1", SOMM_TOKEN: "t", ANTHROPIC_API_KEY: "fake-key", GROQ_API_KEY: undefined,
    KV_REST_API_URL: upstash.url, KV_REST_API_TOKEN: "x",
  });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const post = (model) => fetch(`http://127.0.0.1:${server.address().port}/api/ai`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-somm-token": "t" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
  const lines = [];
  const { log, warn, error } = console;
  console.log = console.warn = console.error = (...args) => lines.push(args.join(" "));
  try { await fn({ post, upstash }); }
  finally {
    Object.assign(console, { log, warn, error });
    providerDown = false;
    await closeServer(server);
    await closeServer(upstash.server);
  }
  return lines;
}

test("answered calls add up to daily token totals per model; failed ones are not counted", async () => {
  const lines = await withServer(async ({ post, upstash }) => {
    await post("claude-sonnet-5");
    await post("claude-sonnet-5");
    await post("claude-opus-4-8");
    providerDown = true;
    assert.equal((await post("claude-opus-4-8")).status, 500);
    const key = `somm:usage:${new Date().toISOString().slice(0, 10)}`;
    assert.deepEqual([...upstash.hashes.keys()], [key]);
    assert.deepEqual(upstash.hashes.get(key), {
      "claude-sonnet-5:calls": 2, "claude-sonnet-5:in": 240, "claude-sonnet-5:out": 60,
      "claude-opus-4-8:calls": 1, "claude-opus-4-8:in": 120, "claude-opus-4-8:out": 30,
    });
    assert.equal(upstash.ttls.get(key), 90 * 86400);
  });
  assert.deepEqual(lines.filter((l) => l.startsWith("ai usage")), [
    "ai usage model=claude-sonnet-5 in=120 out=30 day_calls=1 day_in=120 day_out=30",
    "ai usage model=claude-sonnet-5 in=120 out=30 day_calls=2 day_in=240 day_out=60",
    "ai usage model=claude-opus-4-8 in=120 out=30 day_calls=1 day_in=120 day_out=30",
  ]);
});

test("a reply still goes out when its usage cannot be recorded", async () => {
  const lines = await withServer(async ({ post }) => {
    const res = await post("claude-opus-4-8");
    assert.equal(res.status, 200);
    assert.equal((await res.json()).text, "ok");
  }, { failHash: true });
  assert.ok(lines.some((l) => l.startsWith("usage record failed")));
  assert.ok(lines.includes("ai usage model=claude-opus-4-8 in=120 out=30"));
});
