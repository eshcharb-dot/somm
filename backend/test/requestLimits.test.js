// What /api/ai lets a caller spend. The shared token ships in the public frontend bundle, so
// every field of the request body has to be treated as attacker-controlled.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { startFakeUpstash, closeServer, freshServer } = require("./helpers");

// Stand in for the Anthropic API: capture what the server forwards, let everything else
// (the fake Upstash) go through the real node-fetch.
const fetchPath = require.resolve("node-fetch");
const realFetch = require(fetchPath);
const forwarded = [];
let providerError = null; // set to make the fake Anthropic API fail
let providerReply = null; // set to a function to replace the fake Anthropic reply altogether
require.cache[fetchPath].exports = (url, opts) => {
  if (!String(url).startsWith("https://api.anthropic.com/")) return realFetch(url, opts);
  forwarded.push(JSON.parse(opts.body));
  if (providerReply) return providerReply();
  if (providerError) {
    return Promise.resolve({ ok: false, status: 400, json: async () => ({ error: { message: providerError } }) });
  }
  return Promise.resolve({ ok: true, json: async () => ({ content: [{ type: "text", text: "ok" }] }) });
};

async function withServer(fn) {
  const upstash = await startFakeUpstash();
  const { app } = freshServer({
    VERCEL: "1", SOMM_TOKEN: "t", ANTHROPIC_API_KEY: "fake-key", GROQ_API_KEY: undefined,
    KV_REST_API_URL: upstash.url, KV_REST_API_TOKEN: "x",
  });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/ai`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-somm-token": "t", ...headers },
    body: JSON.stringify(body),
  });
  const charged = () => [...upstash.counters]
    .filter(([k]) => k.startsWith("somm:daybudget:"))
    .reduce((sum, [, v]) => sum + v, 0);
  forwarded.length = 0;
  try { await fn({ post, charged, upstash }); }
  finally { await closeServer(server); await closeServer(upstash.server); }
}

const hello = [{ role: "user", content: "hi" }];
const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "aGk=" } };

test("a negative maxTokens cannot credit the daily budget", () => withServer(async ({ post, charged }) => {
  await post({ messages: hello, maxTokens: -1_000_000_000 });
  assert.equal(charged(), 1500);
  assert.equal(forwarded[0].max_tokens, 1500);
}));

test("tiny requests are charged a floor, so maxTokens:1 does not buy unlimited calls", () => withServer(async ({ post, charged }) => {
  await post({ messages: hello, maxTokens: 1 });
  assert.equal(charged(), 1500);
  assert.equal(forwarded[0].max_tokens, 1);
}));

test("maxTokens is a capped integer", () => withServer(async ({ post, charged }) => {
  await post({ messages: hello, maxTokens: 999999.7 });
  assert.equal(charged(), 4096);
  assert.equal(forwarded[0].max_tokens, 4096);
}));

test("only the app's own models are forwarded; anything else gets the default", () => withServer(async ({ post }) => {
  for (const model of ["claude-sonnet-5", "claude-opus-4-8", "some-pricier-model", undefined]) {
    await post({ messages: hello, model });
  }
  assert.deepEqual(forwarded.map((f) => f.model),
    ["claude-sonnet-5", "claude-opus-4-8", "claude-opus-4-8", "claude-opus-4-8"]);
}));

test("only the fields the app sends are forwarded (cache_control would raise the input price)", () => withServer(async ({ post }) => {
  const cache_control = { type: "ephemeral", ttl: "1h" };
  await post({ messages: [
    { role: "user", cache_control, content: [
      { ...image, cache_control, source: { ...image.source, cache_control } },
      { type: "text", text: "what is this?", cache_control },
    ] },
    { role: "assistant", content: "a red", cache_control },
  ] });
  assert.deepEqual(forwarded[0].messages, [
    { role: "user", content: [image, { type: "text", text: "what is this?" }] },
    { role: "assistant", content: "a red" },
  ]);
}));

test("oversized or unexpected input is rejected before it is charged or forwarded", () => withServer(async ({ post, charged }) => {
  const big = "x".repeat(40_001);
  const bad = [
    { messages: [] },
    { messages: [{ role: "user", content: big }] },
    { messages: [{ role: "user", content: [{ type: "text", text: big }] }] },
    { messages: hello, system: big },
    { messages: hello, system: [{ type: "text", text: "hi" }] },
    { messages: Array(21).fill(hello[0]) },
    { messages: [{ role: "user", content: [image, image, image] }] },
    { messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/a.jpg" } }] }] },
    { messages: [{ role: "user", content: [{ type: "document", source: {} }] }] },
    { messages: [{ role: "user", content: { text: big } }] },
    { messages: [null] },
  ];
  for (const body of bad) {
    const res = await post(body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 120));
  }
  assert.equal(charged(), 0);
  assert.equal(forwarded.length, 0);
}));

test("the app's largest real requests still pass: scan with photo, 12-turn chat", () => withServer(async ({ post }) => {
  const scan = await post({ system: "s".repeat(8000), maxTokens: 3500, model: "claude-opus-4-8",
    messages: [{ role: "user", content: [image, { type: "text", text: "Analyze this wine shelf." }] }] });
  assert.equal(scan.status, 200);
  const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "y".repeat(2000) }));
  const chat = await post({ system: "s".repeat(8000), maxTokens: 1500, model: "claude-sonnet-5", messages: turns });
  assert.equal(chat.status, 200);
}));

// Some characters cost more tokens than others, so the text is also capped in UTF-8 bytes.
test("text heavy in 3-byte characters is capped by bytes; two-byte scripts and emoji are not cut", () => withServer(async ({ post, charged }) => {
  const ask = (content, system) => post({ messages: [{ role: "user", content }], system });
  const cjk = "酒"; // 3 bytes, 1 character
  assert.equal((await ask(cjk.repeat(26_667))).status, 400); // 80,001 bytes
  assert.equal((await ask([{ type: "text", text: cjk.repeat(20_000) }], cjk.repeat(7000))).status, 400);
  assert.equal(charged(), 0);
  assert.equal((await ask(cjk.repeat(26_666))).status, 200);
  assert.equal((await ask("י".repeat(40_000))).status, 200); // Hebrew, 80,000 bytes
  assert.equal((await ask("🍷".repeat(20_000))).status, 200); // emoji, 80,000 bytes
}));

test("every model the frontend and smoke test ask for is on the allowlist", () => {
  const { ALLOWED_MODELS } = require("../server");
  const root = path.join(__dirname, "..", "..");
  const used = ["src/js/app.js", "backend/scripts/smoke-test.js"]
    .flatMap((f) => fs.readFileSync(path.join(root, f), "utf8").match(/claude-[a-z0-9-]+/g) || []);
  assert.ok(used.length >= 3);
  for (const m of used) assert.ok(ALLOWED_MODELS.includes(m), `${m} missing from ALLOWED_MODELS`);
});

test("a provider failure returns a generic 500, with the detail only in the logs", () => withServer(async ({ post }) => {
  providerError = "Your credit balance is too low to access the Anthropic API.";
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const res = await post({ messages: hello });
    assert.equal(res.status, 500);
    assert.doesNotMatch(await res.text(), /credit balance|Anthropic/i);
    assert.ok(logged.some((line) => line.includes("credit balance")));
  } finally {
    console.error = realError;
    providerError = null;
  }
}));

// Runs fn with the provider replaced by `reply`, and returns what the server logged.
async function whileProvider(reply, fn) {
  const logged = [];
  const { warn, error } = console;
  console.warn = console.error = (...args) => logged.push(args.join(" "));
  providerReply = reply;
  try { await fn(); }
  finally { providerReply = null; Object.assign(console, { warn, error }); }
  return logged;
}
const errorReply = (status) => async () => ({ ok: false, status, json: async () => ({ error: { message: "nope" } }) });

test("an outage with retries does not use up the daily budget", () => withServer(async ({ post, charged }) => {
  await post({ messages: hello });
  await whileProvider(errorReply(529), async () => {
    // 30 x 4096 is more than the whole day's 100,000
    for (let i = 0; i < 30; i++) assert.equal((await post({ messages: hello, maxTokens: 4096 })).status, 500);
  });
  assert.equal(charged(), 1500); // only the answered call
  assert.equal((await post({ messages: hello })).status, 200);
}));

test("provider-side error replies are not charged, even without a JSON body", () => withServer(async ({ post, charged }) => {
  const htmlPage = async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("<html>"); } });
  const logged = await whileProvider(htmlPage, () => post({ messages: hello }));
  assert.ok(logged.some((l) => l.includes("Claude API error 502")));
  for (const status of [401, 403, 429, 500, 504]) await whileProvider(errorReply(status), () => post({ messages: hello }));
  assert.equal(charged(), 0);
}));

test("failures the caller can provoke, or the provider may have billed, stay charged", () => withServer(async ({ post, charged }) => {
  const failures = [
    errorReply(400),
    errorReply(413),
    () => Promise.reject(new Error("socket hang up")),
    async () => ({ ok: true, json: async () => { throw new SyntaxError("cut off"); } }),
  ];
  for (const reply of failures) {
    await whileProvider(reply, async () => assert.equal((await post({ messages: hello })).status, 500));
  }
  assert.equal(charged(), failures.length * 1500);
}));

test("a refund that fails is logged and the caller still gets the generic error", () => withServer(async ({ post, upstash }) => {
  const loseStoreThenFail = async () => {
    upstash.server.closeAllConnections();
    await new Promise((r) => upstash.server.close(r));
    return errorReply(529)();
  };
  const logged = await whileProvider(loseStoreThenFail, async () => {
    const res = await post({ messages: hello });
    assert.equal(res.status, 500);
    assert.match((await res.json()).error, /Vera couldn't answer/);
  });
  assert.ok(logged.some((l) => l.startsWith("daily budget refund failed")));
}));

test("Sonnet 5 chat turns are sent with thinking off, so the whole token cap goes to the reply", () => withServer(async ({ post }) => {
  await post({ messages: hello, model: "claude-sonnet-5" });
  await post({ messages: hello, model: "claude-opus-4-8" });
  assert.deepEqual(forwarded[0].thinking, { type: "disabled" });
  assert.equal("thinking" in forwarded[1], false);
}));

// There are no accounts: the limit is per IP, and a Bearer header buys nothing.
test("an Authorization header does not give a caller a second daily budget", () => withServer(async ({ post }) => {
  let res;
  for (let i = 0; i < 25; i++) res = await post({ messages: hello, maxTokens: 4096 }); // 102,400 > 100,000
  assert.equal(res.status, 429);
  const { error } = await res.json();
  assert.match(error, /daily limit/);
  assert.doesNotMatch(error, /sign in/i); // nothing to sign in to
  const withBearer = await post({ messages: hello }, { authorization: "Bearer anything" });
  assert.equal(withBearer.status, 429);
}));
