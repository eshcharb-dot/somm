// Somm AI Backend Proxy
// Receives AI requests from frontend, calls Claude (or Groq, if configured), returns responses
// Keeps API keys secure (never exposed to client)

// quiet: true is load-bearing, not cosmetic — dotenv v17 prints an "injected env" banner to
// STDOUT on every config() call. The test suite re-requires this module per scenario
// (test/helpers.js#freshServer), and those mid-test stdout writes intermittently corrupted
// node --test's child-process message stream on Linux CI ("Unable to deserialize cloned
// data") — the flaky failure previously misattributed to the Node version.
require("dotenv").config({ quiet: true });
const express = require("express");
const cors = require("cors");
const fetch = require("node-fetch");

const app = express();
// Vercel (and most PaaS) sit behind a reverse proxy — without this, req.ip resolves to the
// proxy's internal address instead of the client's, which silently breaks per-IP rate limiting.
app.set("trust proxy", 1);
app.use(cors({ origin: "https://eshcharb-dot.github.io" }));
app.use(express.json({ limit: "10mb" }));

const CLAUDE_KEY = process.env.ANTHROPIC_API_KEY;
const GROQ_KEY = process.env.GROQ_API_KEY;
const SOMM_TOKEN = process.env.SOMM_TOKEN;

if (!CLAUDE_KEY && !GROQ_KEY) {
  console.warn("⚠️ Warning: No API keys configured. Set ANTHROPIC_API_KEY or GROQ_API_KEY env vars.");
}
if (!SOMM_TOKEN) {
  console.error("SEVERE: SOMM_TOKEN is not set — /api/ai will reject ALL requests (fail closed) until it is configured.");
}

// Rate limiting + daily budget.
// NOTE: on Vercel serverless, this process is not a long-lived singleton — every cold start
// and every concurrent instance gets its own empty in-memory Map, so a bare in-memory limiter
// is NOT a real global cap there (each instance thinks it's the only one). Upstash Redis
// (durable, shared across instances) is therefore a HARD REQUIREMENT in a serverless
// deployment — see IS_SERVERLESS below. The in-memory fallback only runs on non-serverless
// hosts (e.g. `npm run dev` locally, or a long-lived container), where a single process really
// is the whole picture.
const IS_SERVERLESS = !!(process.env.VERCEL || process.env.NOW_REGION || process.env.AWS_LAMBDA_FUNCTION_NAME);
// KV_REST_API_* come from the Vercel Marketplace Upstash integration (somm-ratelimit, Nov 2026);
// UPSTASH_REDIS_REST_* are the older manually-set names, kept as a fallback.
const UPSTASH_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const HAS_DURABLE_STORE = !!(UPSTASH_URL && UPSTASH_TOKEN);

if (IS_SERVERLESS && !HAS_DURABLE_STORE) {
  console.error("SEVERE: running serverless without UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN — rate limiting and usage budgets cannot be enforced across instances, so /api/ai will refuse all requests (503) until Upstash is configured.");
}

const rateLimits = new Map(); // dev-only fallback
const dailyBudgets = new Map(); // dev-only fallback
const REQUESTS_PER_MINUTE = 100;
// Conservative daily token budget per IP (charged against the REQUESTED maxTokens, capped at
// 4096 per call below, so a single IP can't run up an unbounded bill even under sustained abuse).
// Bumped for the beta window: beta testers frequently cluster on one shared office/home/venue
// IP, so a per-IP cap sized for a single person (~26 replies/day) locks out an entire group
// after a handful of scans. 100k/IP (~65 replies) gives a shared network realistic daily
// headroom while still bounding worst-case cost.
const DAILY_TOKEN_BUDGET = 100_000; // ~65 default-sized (1500-token) replies/day per IP

// Periodically drop expired entries so the in-memory fallback doesn't grow unbounded on
// long-lived instances (e.g. `npm run dev` / non-serverless hosting).
setInterval(() => {
  const now = Date.now();
  for (const [id, limit] of rateLimits) {
    if (now > limit.resetAt) rateLimits.delete(id);
  }
}, 5 * 60 * 1000).unref?.();

// Adds `amount` to the counter at `key` and makes sure the key expires. Throws on any Upstash
// failure, including an error *reply*, so callers report "unavailable" rather than reading a
// missing count as a hit cap.
async function upstashIncrBy(key, amount, ttlSeconds) {
  const [incr, ttl] = await upstashPost("/multi-exec", [["INCRBY", key, String(amount)], ["TTL", key]]);
  if (!Number.isInteger(incr?.result)) throw new Error("Upstash returned no count");
  // -1 = no expiry: a new key, or one whose EXPIRE failed earlier (so every hit retries until it
  // sticks, and a per-minute counter can't stay over the cap forever).
  if (ttl?.result === -1) await upstashCmd(["EXPIRE", key, String(ttlSeconds)]);
  return incr.result;
}

function upstashIncr(key, ttlSeconds) { return upstashIncrBy(key, 1, ttlSeconds); }

// Returns { ok, reason }. reason "unavailable" means there's no durable store on a serverless
// deployment — the caller MUST treat this as a hard failure (503), not silently let the
// request through, or the whole limiter is decorative. reason "exceeded" means the real cap
// was hit.
async function checkRateLimit(id) {
  if (HAS_DURABLE_STORE) {
    try {
      const count = await upstashIncr(`somm:ratelimit:${id}`, 60);
      return { ok: count <= REQUESTS_PER_MINUTE, reason: "exceeded" };
    } catch (e) {
      console.warn("Upstash rate limit check failed:", e.message);
      if (IS_SERVERLESS) return { ok: false, reason: "unavailable" };
      // else fall through to in-memory (non-serverless host, Upstash hiccup)
    }
  } else if (IS_SERVERLESS) {
    return { ok: false, reason: "unavailable" };
  }
  // Local/dev fallback — in-memory, per-process only. Never reached on serverless without
  // Upstash (handled above).
  const now = Date.now();
  const limit = rateLimits.get(id) || { count: 0, resetAt: now + 60000 };
  if (now > limit.resetAt) {
    limit.count = 0;
    limit.resetAt = now + 60000;
  }
  limit.count++;
  rateLimits.set(id, limit);
  return { ok: limit.count <= REQUESTS_PER_MINUTE, reason: "exceeded" };
}

function todayKeyUTC() { return new Date().toISOString().slice(0, 10); }

// Same availability semantics as checkRateLimit — see its comment. A recorded charge comes with
// refund(), which takes it back from the same day's counter in the same store.
async function checkDailyBudget(id, tokens, cap) {
  const key = `somm:daybudget:${id}:${todayKeyUTC()}`;
  if (HAS_DURABLE_STORE) {
    try {
      // 26h TTL (not 24h) gives slack for the key to still be readable near UTC midnight
      // across instances/clock skew, without meaningfully extending the enforced window.
      const add = (n) => upstashIncrBy(key, n, 26 * 60 * 60);
      const total = await add(tokens);
      return { ok: total <= cap, reason: "exceeded", refund: () => add(-tokens) };
    } catch (e) {
      console.warn("Upstash daily budget check failed:", e.message);
      if (IS_SERVERLESS) return { ok: false, reason: "unavailable" };
    }
  } else if (IS_SERVERLESS) {
    return { ok: false, reason: "unavailable" };
  }
  const total = (dailyBudgets.get(key) || 0) + tokens;
  dailyBudgets.set(key, total);
  const refund = () => dailyBudgets.set(key, dailyBudgets.get(key) - tokens);
  return { ok: total <= cap, reason: "exceeded", refund };
}

// What the AI calls actually used, totalled per UTC day and model, so real spend (and abuse) can be
// read from the store (hash somm:usage:YYYY-MM-DD) or from the logs. Token counts only: no IP,
// device or text. Best effort, because the reply is already paid for: it never throws.
const USAGE_TTL_SECONDS = 90 * 86400;
async function recordUsage(model, usage) {
  const input = Number(usage?.input_tokens ?? usage?.prompt_tokens) || 0;
  const output = Number(usage?.output_tokens ?? usage?.completion_tokens) || 0;
  let totals = "";
  if (HAS_DURABLE_STORE) {
    const key = `somm:usage:${todayKeyUTC()}`;
    try {
      const [calls, dayIn, dayOut] = await upstashPost("/multi-exec", [
        ["HINCRBY", key, `${model}:calls`, "1"],
        ["HINCRBY", key, `${model}:in`, String(input)],
        ["HINCRBY", key, `${model}:out`, String(output)],
        ["EXPIRE", key, String(USAGE_TTL_SECONDS)],
      ]);
      totals = ` day_calls=${calls.result} day_in=${dayIn.result} day_out=${dayOut.result}`;
    } catch (e) {
      console.warn("usage record failed:", e.message);
    }
  }
  console.log(`ai usage model=${model} in=${input} out=${output}${totals}`);
}

// Request limits. SOMM_TOKEN ships in the public frontend bundle, so every body field is
// caller-controlled: without these, the daily budget (charged on maxTokens alone) can be
// credited with a negative value, sidestepped with maxTokens:1, or made meaningless by a huge
// prompt or a pricier model. The app's real requests sit well inside all of them.
const ALLOWED_MODELS = ["claude-opus-4-8", "claude-sonnet-5"]; // first entry is the default
const DEFAULT_MAX_TOKENS = 1500;
const MAX_OUTPUT_TOKENS = 4096;
const MIN_BUDGET_CHARGE = 1500; // the app never asks for less
const MAX_MESSAGES = 20; // the app sends at most 12
const MAX_TEXT_CHARS = 40_000; // system prompt + all message text
// The same text in UTF-8 bytes: CJK and many symbols take 3 per character and can cost more input
// tokens. 40k Latin or Hebrew letters still fit.
const MAX_TEXT_BYTES = 80_000;
const MAX_IMAGES = 2; // the app sends at most 1

// Returns an error string for a request the app would never send, otherwise null.
function checkAIInput(messages, system) {
  if (!messages.length || messages.length > MAX_MESSAGES) return "Invalid number of messages";
  if (system != null && typeof system !== "string") return "'system' must be a string";
  const texts = [system || ""];
  let images = 0;
  for (const m of messages) {
    const content = m && m.content;
    if (typeof content === "string") { texts.push(content); continue; }
    if (!Array.isArray(content)) return "Invalid message content";
    for (const block of content) {
      if (block && block.type === "text" && typeof block.text === "string") texts.push(block.text);
      else if (block && block.type === "image" && block.source && block.source.type === "base64") images++;
      else return "Unsupported content block";
    }
  }
  const total = (size) => texts.reduce((n, t) => n + size(t), 0);
  if (total((t) => t.length) > MAX_TEXT_CHARS || total((t) => Buffer.byteLength(t)) > MAX_TEXT_BYTES) {
    return "That message is too long — try a shorter one.";
  }
  if (images > MAX_IMAGES) return "Too many photos in one request";
  return null;
}

// Copies only the fields the app sends (call after checkAIInput). Anything else on a message or
// block is dropped: `cache_control`, for one, makes the input tokens cost up to twice as much.
function knownFields(messages) {
  return messages.map(({ role, content }) => ({
    role,
    content: typeof content === "string" ? content : content.map((b) => b.type === "text"
      ? { type: "text", text: b.text }
      : { type: "image", source: { type: "base64", media_type: b.source.media_type, data: b.source.data } }),
  }));
}

// POST /api/ai — main AI endpoint
// Body: { provider: "claude" | "groq", messages, system, model, maxTokens }
app.post("/api/ai", async (req, res) => {
  // Shared-secret check — fail CLOSED. A misconfigured deploy (SOMM_TOKEN unset) must reject
  // every request with a loud 503, not silently skip the check and become an open proxy.
  if (!SOMM_TOKEN) {
    return res.status(503).json({ error: "AI gateway misconfigured — contact the maintainer" });
  }
  if (req.headers["x-somm-token"] !== SOMM_TOKEN) {
    return res.status(403).json({ error: "Forbidden" });
  }

  const { provider = "claude", messages, system, model: requestedModel, maxTokens: requestedMaxTokens } = req.body || {};
  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: "Missing or invalid 'messages'" });
  }
  // Cap per-request token budget so no single call can generate a runaway bill.
  const wanted = Math.floor(Number(requestedMaxTokens));
  const maxTokens = wanted > 0 ? Math.min(wanted, MAX_OUTPUT_TOKENS) : DEFAULT_MAX_TOKENS;
  const model = ALLOWED_MODELS.includes(requestedModel) ? requestedModel : ALLOWED_MODELS[0];

  const identity = `ip:${req.ip || req.connection.remoteAddress}`;

  // Before rate limit/budget: a rejected request is never charged.
  const inputError = checkAIInput(messages, system);
  if (inputError) return res.status(400).json({ error: inputError });

  const rate = await checkRateLimit(identity);
  if (!rate.ok) {
    if (rate.reason === "unavailable") {
      // This failure mode takes down the app's core feature for every user (Upstash
      // outage/misconfig on a serverless deploy), so it has to show up in the logs.
      console.error("api/ai: rate limit check unavailable");
      return res.status(503).json({ error: "Rate limiting temporarily unavailable — try again shortly" });
    }
    return res.status(429).json({ error: "Rate limited (100 req/min per IP)" });
  }

  const budget = await checkDailyBudget(identity, Math.max(maxTokens, MIN_BUDGET_CHARGE), DAILY_TOKEN_BUDGET);
  if (!budget.ok) {
    if (budget.reason === "unavailable") {
      console.error("api/ai: daily budget check unavailable");
      return res.status(503).json({ error: "Usage check temporarily unavailable — try again shortly" });
    }
    // "limit", never "budget", in user-facing copy — "budget" already means the user's wine
    // budget everywhere in this app, and reusing it here read as "you've spent your wine
    // budget" to a beta tester (round-12 finding).
    return res.status(429).json({
      error: "This network has hit today's shared daily limit (it's per wifi/IP, not personal) — try again tomorrow.",
    });
  }

  try {
    let result;
    let usedModel = model;
    const forwarded = knownFields(messages);
    if (provider === "groq" && GROQ_KEY) {
      usedModel = "groq";
      result = await callGroq(forwarded, system, undefined, maxTokens); // Groq's own default model
    } else if (provider === "claude" && CLAUDE_KEY) {
      result = await callClaude(forwarded, system, model, maxTokens);
    } else if (CLAUDE_KEY) {
      result = await callClaude(forwarded, system, model, maxTokens);
    } else {
      return res.status(503).json({ error: "No AI provider configured on backend" });
    }
    await recordUsage(usedModel, result.usage);
    res.json(result);
  } catch (err) {
    console.error("AI error:", err.message);
    // An outage plus retries must not use up the network's day.
    if (isUnbilledFailure(err.status)) {
      try {
        await budget.refund();
      } catch (e) {
        console.warn("daily budget refund failed:", e.message);
      }
    }
    // Detail stays in the logs: provider error text can expose account state (credit balance,
    // key problems, model ids) to anyone holding the public client token.
    res.status(500).json({ error: "Vera couldn't answer just now — try again in a minute." });
  }
});

// Provider error replies that the caller didn't cause and that produced nothing to bill. Everything
// else stays charged: a 400 can be provoked by the request body, and after a dropped connection
// (no status) the provider may still have done the work.
function isUnbilledFailure(status) {
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

// Keeps the HTTP status, also when the error body isn't JSON (e.g. a gateway's HTML page).
async function providerError(name, res) {
  const body = await res.json().catch(() => null);
  return Object.assign(new Error(body?.error?.message || `${name} API error ${res.status}`), { status: res.status });
}

async function callClaude(messages, system, model, maxTokens) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": CLAUDE_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages,
      // Sonnet 5 thinks adaptively when this is omitted, and thinking tokens are billed and share
      // max_tokens with the reply, so short chat turns could come back cut off or empty.
      // Opus 4.8 is already off when omitted.
      ...(model === "claude-sonnet-5" && { thinking: { type: "disabled" } }),
    }),
  });

  if (!res.ok) throw await providerError("Claude", res);

  const data = await res.json();
  const text = (data.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  return { text, usage: data.usage, stopReason: data.stop_reason };
}

async function callGroq(messages, system, model, maxTokens) {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + GROQ_KEY,
    },
    body: JSON.stringify({
      model: model || "mixtral-8x7b-32768",
      max_tokens: maxTokens,
      messages: [{ role: "system", content: system }, ...messages],
      temperature: 1,
    }),
  });

  if (!res.ok) throw await providerError("Groq", res);

  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || "";
  return { text, usage: data.usage, stopReason: data.choices?.[0]?.finish_reason };
}

// ---- Anonymous ratings + feedback (Upstash Redis only; see docs/STORAGE-PLAN.md) ----
const DEVICE_ID_RE = /^[0-9a-f-]{36}$/;
const MAX_STORE_BODY_BYTES = 8 * 1024;

// path "" takes one command (reply: {result}), "/multi-exec" a list of them (reply: one
// {result} or {error} per command).
async function upstashPost(path, body) {
  const r = await fetch(`${UPSTASH_URL}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  const failed = [].concat(data).find((d) => d?.error);
  if (!r.ok || failed) throw new Error(failed?.error || `Upstash ${r.status}`);
  return data;
}

async function upstashCmd(args) { return (await upstashPost("", args)).result; }

function clip(v, n) { return typeof v === "string" ? v.slice(0, n) : ""; }

// Shared guard for the storage routes: durable store required, body size cap, valid device ID,
// per-IP/minute, per-IP/day and per-device/day limits (the device ID is caller-chosen, so only the IP
// limits bound a script that rotates it). Returns the deviceId, or null after sending a response.
async function guardStore(req, res, route, { perMinIp, perDayIp, perDayDevice }) {
  if (!HAS_DURABLE_STORE) { res.status(503).json({ error: "Storage temporarily unavailable" }); return null; }
  if (JSON.stringify(req.body || {}).length > MAX_STORE_BODY_BYTES) { res.status(413).json({ error: "Body too large" }); return null; }
  const deviceId = String(req.get("x-device-id") || "");
  if (!DEVICE_ID_RE.test(deviceId)) { res.status(400).json({ error: "Missing or invalid X-Device-Id" }); return null; }
  try {
    const ipCount = await upstashIncr(`somm:rl:${route}:${req.ip}`, 60);
    if (ipCount > perMinIp) { res.status(429).json({ error: "Too many requests" }); return null; }
    const ipDayCount = await upstashIncr(`somm:rlipd:${route}:${req.ip}:${todayKeyUTC()}`, 86400);
    if (ipDayCount > perDayIp) { res.status(429).json({ error: "Daily limit reached" }); return null; }
    const devCount = await upstashIncr(`somm:rld:${route}:${deviceId}:${todayKeyUTC()}`, 86400);
    if (devCount > perDayDevice) { res.status(429).json({ error: "Daily limit reached" }); return null; }
  } catch (e) {
    console.warn("store guard failed:", e.message);
    res.status(503).json({ error: "Storage temporarily unavailable" });
    return null;
  }
  return deviceId;
}

app.post("/api/rating", async (req, res) => {
  const deviceId = await guardStore(req, res, "rating", { perMinIp: 30, perDayIp: 1000, perDayDevice: 300 });
  if (!deviceId) return;
  const b = req.body || {};
  const w = b.wine && typeof b.wine === "object" ? b.wine : {};
  const rating = Number(b.rating);
  const name = clip(w.name, 200).trim();
  if (!name || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "wine.name and integer rating 1-5 required" });
  }
  const entry = {
    wine_name: name, type: clip(w.type, 50), region: clip(w.region, 200), grape: clip(w.grape, 200),
    price: clip(String(w.price == null ? "" : w.price), 50), rating, context: clip(b.context, 200), ts: Date.now(),
  };
  const key = `somm:rating:${deviceId}`;
  try {
    await upstashCmd(["LPUSH", key, JSON.stringify(entry)]);
    await upstashCmd(["LTRIM", key, "0", "499"]);
    await upstashCmd(["EXPIRE", key, String(180 * 86400)]);
    res.json({ ok: true });
  } catch (e) {
    console.warn("rating store failed:", e.message);
    res.status(503).json({ error: "Storage temporarily unavailable" });
  }
});

app.post("/api/feedback", async (req, res) => {
  const b0 = req.body || {};
  const isError = b0.kind === "error";
  const deviceId = await guardStore(req, res, isError ? "error" : "feedback", isError
    ? { perMinIp: 10, perDayIp: 40, perDayDevice: 10 }
    : { perMinIp: 5, perDayIp: 40, perDayDevice: 20 });
  if (!deviceId) return;
  const message = clip(b0.message, 2000).trim();
  if (!message) return res.status(400).json({ error: "message required" });
  const entry = {
    id: require("crypto").randomUUID(), deviceId, message, context: clip(b0.context, 100),
    url: clip(b0.url, 300), kind: isError ? "error" : "feedback", ts: Date.now(),
  };
  try {
    // Separate lists: automatic error reports must never push typed feedback out.
    const [key, last] = isError ? ["somm:errors", "499"] : ["somm:feedback", "1999"];
    await upstashCmd(["LPUSH", key, JSON.stringify(entry)]);
    await upstashCmd(["LTRIM", key, "0", last]);
    res.json({ ok: true });
  } catch (e) {
    console.warn("feedback store failed:", e.message);
    res.status(503).json({ error: "Storage temporarily unavailable" });
  }
});

app.delete("/api/me", async (req, res) => {
  const deviceId = await guardStore(req, res, "me", { perMinIp: 5, perDayIp: 100, perDayDevice: 20 });
  if (!deviceId) return;
  try {
    await upstashCmd(["DEL", `somm:rating:${deviceId}`]);
    res.json({ ok: true });
  } catch (e) {
    res.status(503).json({ error: "Storage temporarily unavailable" });
  }
});

// Health check
app.get("/health", (req, res) => res.json({ status: "ok", timestamp: new Date().toISOString() }));

// Deployed commit SHA — lets live-vs-repo drift be checked at a glance (round-9 note: the
// backend deploy pipeline has been broken before, so nothing in the repo alone can confirm what
// the live backend is actually running). VERCEL_GIT_COMMIT_SHA is populated automatically by
// Vercel at build time; GIT_COMMIT_SHA is a manual fallback for non-Vercel hosts. Both absent
// (e.g. local dev without either set) reports "unknown" rather than failing.
const DEPLOYED_SHA = process.env.VERCEL_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || "unknown";
app.get("/version", (req, res) => res.json({ sha: DEPLOYED_SHA, timestamp: new Date().toISOString() }));

// Start server — skipped when this file is `require()`d instead of run directly (e.g. by the
// test suite in test/), so tests can exercise `app` and the cost-control functions below
// without also binding a port / double-listening.
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`🍷 Somm AI backend running on port ${PORT}`);
    console.log(`Provider: ${CLAUDE_KEY ? "Claude" : GROQ_KEY ? "Groq" : "NONE (configure env vars)"}`);
  });
}

// The default export MUST be the Express app itself (a callable (req, res) handler) — Vercel's
// Node runtime detects and invokes it directly. Exporting a wrapper object here (even one that
// includes `app`) breaks production with "Can't detect way to handle request" — Vercel only
// looks for a function, not a property on some other shape.
//
// The test suite (test/*.test.js) needs the cost-control internals (checkRateLimit,
// checkDailyBudget) too, so they're attached as properties on the exported
// app function rather than wrapped in an object — `require("../server")` still returns a valid
// Express handler, while `require("../server").checkRateLimit` etc. remain accessible.
module.exports = app;
module.exports.checkRateLimit = checkRateLimit;
module.exports.checkDailyBudget = checkDailyBudget;
module.exports.REQUESTS_PER_MINUTE = REQUESTS_PER_MINUTE;
module.exports.ALLOWED_MODELS = ALLOWED_MODELS;
