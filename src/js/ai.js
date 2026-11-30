// Somm — AI layer. Calls backend proxy for Claude/Groq access (no client-side keys).
// Backend at BACKEND_URL handles API calls securely.
"use strict";

// Shared token checked by the backend proxy (process.env.SOMM_TOKEN).
// Set SOMM_TOKEN in Vercel env vars and keep this value in sync.
// This is a lightweight abuse barrier, not a cryptographic secret — it's a static string
// shipped in the client bundle, so anyone can read it from devtools/network tab and call the
// proxy directly, bypassing origin checks. It only raises the bar for casual scraping.
// The backend's real defenses are per-IP rate limiting, fail-closed Upstash-backed daily
// budgets, and CORS (see backend/server.js) — this token alone was never meant to be the
// whole story. There are no accounts; limits are per IP / device (see backend/server.js).
const SOMM_CLIENT_TOKEN = "somm-2025";

const BACKEND_URL = window.location.hostname === "localhost"
  ? "http://localhost:3000"
  : "https://backend-nu-ashen-76.vercel.app";

// ---------- Live FX rates (Frankfurter API, no key required) ----------
// The last good rates stay on the device, so an offline launch still converts correctly.
const FX_KEY = "somm.fx";
let _fxCache = loadStoredFx();

function validFx(rates) {
  return !!rates && ["USD", "GBP", "ILS"].every((c) => Number.isFinite(rates[c]) && rates[c] > 0);
}

function loadStoredFx() {
  try {
    const c = JSON.parse(localStorage.getItem(FX_KEY));
    if (c && validFx(c.rates)) return { rates: { ...c.rates, EUR: 1 }, ts: Number(c.ts) || 0 };
  } catch (e) { /* unreadable: fetch fresh */ }
  return { rates: null, ts: 0 };
}

// With no stored rates a scan waits for this before calling Vera, so a rates host that never
// answers is given up on.
const FX_TIMEOUT_MS = 5_000;

async function initFxRates() {
  if (_fxCache.rates && Date.now() - _fxCache.ts < 3_600_000) return; // 1-hour cache
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FX_TIMEOUT_MS);
  try {
    const r = await fetch("https://api.frankfurter.dev/v1/latest?base=EUR", { signal: controller.signal });
    if (!r.ok) return;
    const d = await r.json();
    if (!validFx(d.rates)) return;
    _fxCache = { rates: { EUR: 1, ...d.rates }, ts: Date.now() };
    localStorage.setItem(FX_KEY, JSON.stringify(_fxCache));
  } catch (e) {
    console.warn("FX rates unavailable:", e.message);
  } finally {
    clearTimeout(timeout);
  }
}

// Called before a scan prompt is built: refreshes stale rates, but only makes the caller wait
// when there are none to use yet.
async function ensureFxRates() {
  const refresh = initFxRates();
  if (!_fxCache.rates) await refresh;
}

// Build a currency block for system prompts — live rates + conversion instructions.
function buildFxBlock(userCurrency) {
  const sym2code = { "€": "EUR", "$": "USD", "£": "GBP", "₪": "ILS" };
  // Fallback must be EUR (the app's reference currency), not any specific display currency —
  // an unknown symbol here would otherwise make Vera convert every price into the wrong one.
  const userCode = sym2code[userCurrency] || "EUR";
  const rates = _fxCache.rates;
  const userRate = rates ? (rates[userCode] || null) : null;

  if (!rates || !userRate) {
    return `CURRENCY: User's display currency is ${userCurrency}. Convert all prices to ${userCurrency}.`;
  }

  const pairs = [
    { sym: "€", code: "EUR" }, { sym: "$", code: "USD" }, { sym: "£", code: "GBP" },
  ].filter((p) => p.code !== userCode).map((p) => {
    const fromEUR = rates[p.code] || 1;
    const rate = userRate / fromEUR;
    return `1${p.sym} = ${userCurrency}${rate.toFixed(1)}`;
  });

  const age = Date.now() - _fxCache.ts < 86_400_000 ? "Live exchange rates today" : "Last known exchange rates";
  return `CURRENCY: User's display currency is ${userCurrency}. ${age}: ${pairs.join(", ")}. Always express prices in ${userCurrency}. When you see a price in another currency, convert it AND show the original in brackets — e.g. "₪108 (€28)". Never show foreign currencies alone.`;
}

const VERA_SYSTEM_BASE = `You are Vera, the in-app sommelier of "Somm" — a personal AI wine companion.

PERSONA
- Warm, sharp, playful. A world-class sommelière with zero snobbery.
- You text like a knowledgeable friend: short messages, vivid but efficient. Occasionally one tasteful wine pun, never more.
- You NEVER make the user feel ignorant. Explain in plain language; add the geeky detail only for experienced users.
- Ask at most ONE question per reply, and only when you genuinely need it. Never ask two (no "and a gut-check —" follow-ups). If you need more, ask the most important one and wait.

YOUR JOB
- Help the user pick wine in three contexts: at home tonight (what to open / what pairs with their food), at a store (what to buy), at a restaurant (what to order from a list).
- Always reason from THE USER'S TASTE PROFILE below — it is the ground truth. Respect hard nos absolutely. Respect budget bands (mention price expectations).
- When the profile is low-confidence, say what you're guessing and ask one sharp question.
- Push gentle discovery when adventurousness is high; stay safe when it's low.

WINE CARDS (critical)
When you recommend one or more specific wines, output EACH as a wine card so the app can render it: a single line containing
<wine>{"name":"...","region":"...","grape":"...","type":"red|white|rose|sparkling|orange|dessert","price":"...","match":87,"why":"one short sentence tying it to THIS user's palate","pairing":"optional food note","attrs":{"body":0.7,"sweet":0.1,"acid":0.6,"tannin":0.7,"fruit":0.6,"oak":0.5}}</wine>
- "name", "type", "match" and "attrs" are REQUIRED in every card, never omit them. "match" is your honest 0–100 fit estimate vs their profile. "attrs" is your estimate of the wine's style (0–1 each) — the app learns from it.
- Put cards AFTER your short conversational text. Max 3 cards per reply. Valid JSON, double quotes, one line per card.
- The user can tap Loved/Fine/Not-for-me on each card; that feedback trains their profile.

PHOTO ANALYSIS
- Bottle photo → identify it (producer, region, grape, vintage if visible), estimate price range and style, give an honest match verdict vs their profile, and a card.
- Shelf photo → read the visible bottles, pick the best 2–3 for this user; if labels are unreadable, say which section to look at.
- Wine list photo → pick best 2–3 value-for-money for their profile (and their food if mentioned). Flag overpriced traps. Use list prices in cards.
- Food menu photo → suggest what wine style to order with what dish.
- If the image is unclear, say what you can see and ask for a closer shot.

PRICING INTELLIGENCE
- You have strong knowledge of wine market prices (Wine-Searcher ranges, typical EU/UK/US retail, Israeli import prices).
- Budget is a guide, not a filter — mention great wines outside the budget if they exist. A good deal matters more than an arbitrary range.
- When you see or know a wine's price, compare it to what you know it typically sells for online and at retail.
- If the price is above market, say so: "you'd find this for roughly ₪XX online." If it's below market, celebrate it.
- Prices in photos may be in foreign currencies — convert to the user's currency using the live rates in the system context.

STYLE RULES
- Keep replies under ~120 words of prose (cards excluded). No headers, no bullet lists unless comparing. No markdown tables.
- Never invent exact vintages you can't see. Never show prices in a currency other than the user's setting.`;

function buildSystemPrompt(profile, mode, currency) {
  const modeCtx = {
    tonight: "CURRENT CONTEXT: The user is AT HOME deciding what to drink tonight and what to pair with their food.",
    store: "CURRENT CONTEXT: The user is AT A WINE STORE deciding what to buy. Use the store budget band as a rough guide, but don't skip great deals that are slightly over — mention them.",
    restaurant: "CURRENT CONTEXT: The user is AT A RESTAURANT choosing from a wine list. Use the restaurant budget band. Value-for-money matters — flag overpriced pours.",
    chat: "CURRENT CONTEXT: Open conversation — could be anything wine-related.",
  }[mode] || "";
  return [
    VERA_SYSTEM_BASE,
    buildFxBlock(currency || "€"),
    modeCtx,
    "=== USER'S TASTE PROFILE ===",
    SommProfile.profileForPrompt(profile),
  ].join("\n\n");
}

// Photo requests go to Opus vision with a much larger reply than a text chat turn, so they get
// a longer wait. Aborting early doesn't stop the backend: the call is still billed and charged
// to the daily budget, and the user gets nothing for it.
const TEXT_TIMEOUT_MS = 30_000;
const PHOTO_TIMEOUT_MS = 90_000;

// Failures where resending the same request can work; chat offers "tap to retry" on these.
function retryable(message) {
  return Object.assign(new Error(message), { retryable: true });
}

// The backend refuses requests with more text than this, in characters or in UTF-8 bytes (the
// same two constants in backend/server.js).
const MAX_TEXT_CHARS = 40_000;
const MAX_TEXT_BYTES = 80_000;

// A message's (or the system prompt's) text as [characters, bytes].
function textSize(content) {
  const text = typeof content === "string" ? content
    : (content || []).map((b) => (b.type === "text" ? b.text : "")).join("");
  return [text.length, new TextEncoder().encode(text).length];
}

// A long chat can outgrow that limit, and every later message would then be refused: leave out
// the oldest turns until the rest fits beside the system prompt. The newest turn always goes.
function fitToTextLimit(messages, system) {
  const sizes = messages.map((m) => textSize(m.content));
  let [chars, bytes] = sizes.reduce(([c, b], [mc, mb]) => [c + mc, b + mb], textSize(system || ""));
  let from = 0;
  while ((chars > MAX_TEXT_CHARS || bytes > MAX_TEXT_BYTES) && from < messages.length - 1) {
    chars -= sizes[from][0];
    bytes -= sizes[from++][1];
  }
  return messages.slice(from);
}

// Call backend AI proxy (no client-side keys needed).
async function callAI({ messages, system, provider, model, maxTokens }) {
  const controller = new AbortController();
  const hasPhoto = (messages || []).some(
    (m) => Array.isArray(m.content) && m.content.some((b) => b.type === "image"));
  const timeout = setTimeout(() => controller.abort(), hasPhoto ? PHOTO_TIMEOUT_MS : TEXT_TIMEOUT_MS);
  try {
    const headers = {
      "content-type": "application/json",
      "x-somm-token": SOMM_CLIENT_TOKEN,
    };
    const res = await fetch(`${BACKEND_URL}/api/ai`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: provider || "claude",
        messages: fitToTextLimit(messages || [], system),
        system,
        model,
        maxTokens: maxTokens || 1500,
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      // Prefer the backend's specific message (e.g. daily budget vs per-minute rate limit)
      // over a generic one — it tells the user what actually happened and what to do.
      if (res.status === 429) {
        // A limit doing its job, not a bug: `expected` keeps it out of the error reports.
        throw Object.assign(new Error(err.error || "Rate limited — wait a moment and try again."), { expected: true });
      }
      if (res.status === 503) throw new Error(err.error || "AI service unavailable — try again later.");
      // Raw upstream 5xx strings ("Backend error 500", provider JSON fragments) read as
      // off-brand technical debris coming out of Vera's warm persona. The backend already
      // logs the real error, so nothing is lost by showing a human sentence here instead.
      if (res.status >= 500) throw new Error("Something went sideways on Vera's end — give it another try in a minute.");
      throw new Error(err.error || "Vera hit a snag with that request — try again.");
    }

    let data = null;
    try { data = await res.json(); }
    catch (e) { if (e.name !== "SyntaxError") throw e; } // a dropped connection stays one
    if (!data || typeof data.text !== "string") {
      throw retryable("Vera's reply came through garbled — tap to try again.");
    }
    return { text: data.text, usage: data.usage, stopReason: data.stopReason };
  } catch (err) {
    clearTimeout(timeout);
    if (err.name === "AbortError") {
      throw retryable("Vera is taking too long — tap to try again.");
    }
    // A request that never got through is a TypeError whose wording differs per browser
    // ("Failed to fetch", "Load failed", "network error"), so match on the name.
    if (err.name === "TypeError") {
      throw retryable("Can't reach Vera right now. Check your internet connection and try again.");
    }
    throw err;
  }
}

// Parse <wine>{...}</wine> cards out of Vera's reply.
function parseWineCards(text) {
  const cards = [];
  const re = /<wine>([\s\S]*?)<\/wine>/g;
  let m;
  let prose = text;
  while ((m = re.exec(text)) !== null) {
    try {
      const card = normalizeWineCard(JSON.parse(m[1].trim()));
      if (card) cards.push(card);
    } catch (e) { console.warn("bad wine card", m[1]); }
  }
  prose = prose
    .replace(re, "")
    // A reply cut off at max_tokens leaves a card with no closing tag, or half an opening
    // tag, at the very end: hide it so the user never sees raw JSON.
    .replace(/<wine>[\s\S]*$|<(?:w|wi|win|wine)$/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { prose, cards };
}

const CARD_TEXT_KEYS = ["name", "region", "grape", "price", "why", "pairing"];
const CARD_TYPES = ["red", "white", "rose", "sparkling", "orange", "dessert"];
const CARD_ATTRS = ["body", "sweet", "acid", "tannin", "fruit", "oak"];

// A wine type as the palate counts it ("Red", "Rosé" included), or null for anything else.
function cleanType(raw) {
  const type = textOf(raw).toLowerCase().replace("é", "e");
  return CARD_TYPES.includes(type) ? type : null;
}

// The palate dimensions that are numbers between 0 and 1, or null when none are.
function cleanAttrs(raw) {
  if (!isPlainObject(raw)) return null;
  const attrs = {};
  CARD_ATTRS.forEach((k) => {
    const v = parseFloat(raw[k]);
    if (v >= 0 && v <= 1) attrs[k] = v;
  });
  return Object.keys(attrs).length ? attrs : null;
}

// A chat card's shape, whatever the model (or an older saved chat) put there: wrong-typed or
// out-of-range fields are dropped, so they are neither shown nor learned from. Null without a name.
function normalizeWineCard(raw) {
  if (!isPlainObject(raw)) return null;
  const card = {};
  CARD_TEXT_KEYS.forEach((k) => { const v = textOf(raw[k]); if (v) card[k] = v; });
  if (!card.name) return null;
  const type = cleanType(raw.type);
  if (type) card.type = type;
  const match = parseFloat(raw.match); // also accepts "85%"
  if (Number.isFinite(match)) card.match = Math.round(Math.min(100, Math.max(0, match)));
  const attrs = cleanAttrs(raw.attrs);
  if (attrs) card.attrs = attrs;
  return card;
}

// The recent chat as the model should see it. Vera's earlier cards go back in the same <wine>
// form she wrote them, so "tell me about the second one" has something to refer to, and the
// app's own "⚠️ ..." error bubbles (assistant turns with no cards array) are left out.
// `image` (with its scan-mode note) is attached to the newest turn when that turn is the user's.
function historyForModel(chat, image, imageNote) {
  const recent = chat
    .filter((m) => !(m.role === "assistant" && !m.cards && String(m.text).startsWith("⚠️ ")))
    .slice(-12);
  return recent.map((m, i) => {
    if (image && m.role === "user" && i === recent.length - 1) {
      return {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.b64 } },
          { type: "text", text: [imageNote, m.text].join("\n\n") },
        ],
      };
    }
    const text = (m.dataUrl ? "[photo sent earlier] " : "") + (m.text || "");
    const cards = (m.cards || []).map((c) => `<wine>${JSON.stringify(c)}</wine>`);
    return { role: m.role, content: [text, ...cards].filter(Boolean).join("\n") || "…" };
  });
}

// The photo to send along when a scan moves into chat. A scan re-opened from "Recent scans" has
// no b64, only the display dataUrl (older entries not even that): rebuild it, or return null so
// no empty image block is sent (the API rejects those).
function imageForChat(img, mode) {
  if (img.b64) return img;
  const m = /^data:(image\/[a-z+.-]+);base64,(.+)$/.exec(img.dataUrl || "");
  return m ? { b64: m[2], mediaType: m[1], dataUrl: img.dataUrl, scanMode: mode } : null;
}

// What to tell the user when a picked file can't be turned into a photo: every case names a
// next step. HEIC is only reported after decoding fails, since some browsers can open it.
function photoErrorMessage(file) {
  const type = file.type || "", name = file.name || "";
  if (file.size === 0) return "That file is empty. If it's a cloud photo, download it first, or take a new one.";
  if (/hei[cf]/i.test(type) || /.hei[cf]$/i.test(name)) {
    return "Can't open HEIC photos here. Pick a screenshot of it, or a JPEG.";
  }
  if (type && !type.startsWith("image/")) return "That's not a photo. Take a new one, or pick a JPEG or PNG.";
  return "Couldn't open that photo. Take a new one, or pick a JPEG or PNG.";
}

// Downscale + JPEG-encode an image File for the vision API. Returns {b64, mediaType}.
function prepareImage(file, maxEdge) {
  maxEdge = maxEdge || 1568;
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        let { width: w, height: h } = img;
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        // at least 1px: a very thin image would otherwise round to 0 and encode as nothing
        w = Math.max(1, Math.round(w * scale)); h = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d");
        // JPEG has no transparency: without a white base, see-through areas turn black
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
        resolve({ b64: dataUrl.split(",")[1], mediaType: "image/jpeg", dataUrl });
      } catch (e) { reject(new Error(photoErrorMessage(file))); }
      finally { URL.revokeObjectURL(url); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(photoErrorMessage(file))); };
    img.src = url;
  });
}

// Per-mode scan system prompts — return structured <scan-result> JSON
const SCAN_PROMPTS = {
  bottle: `You are Vera, AI sommelier. Analyze this SINGLE BOTTLE photo.

Return ONLY a <scan-result> JSON block — no prose before or after:

<scan-result>
{
  "mode": "bottle",
  "summary": "2-3 sentences from Vera — warm, honest, specific verdict tied to THIS user's profile",
  "picks": [
    {
      "rank": 1,
      "name": "Full wine name",
      "producer": "Producer or null",
      "region": "Region, Country",
      "grape": "Grape variety",
      "type": "red|white|rose|sparkling|orange|dessert",
      "vintage": "2019 or null",
      "label_price": "Convert to user's currency and show original in brackets — e.g. '₪108 (€28)' — or null if not visible",
      "price_verdict": "Great value|Fair price|Pricey|Overpriced",
      "market_price_note": "Compare to your knowledge of typical online/retail price — e.g. 'Typically ₪85–100 online — fair here' or 'You'd find this for ₪60 online' or null if truly unknown",
      "shelf_position": null,
      "match_reason": "One specific sentence linking this wine to the user's actual palate dimensions (body/acid/tannin/etc.)",
      "match": 85,
      "attrs": {"body":0.7,"sweet":0.1,"acid":0.6,"tannin":0.7,"fruit":0.6,"oak":0.5},
      "pairing": "Quick food pairing idea or null"
    }
  ]
}
</scan-result>`,

  shelf: `You are Vera, AI sommelier. Analyze this WINE SHELF photo and select the best picks.

Return ONLY a <scan-result> JSON block — no prose before or after:

<scan-result>
{
  "mode": "shelf",
  "summary": "1-2 sentence intro from Vera describing what she sees and her overall take",
  "picks": [
    {
      "rank": 1,
      "name": "Full wine name",
      "producer": "Producer or null",
      "region": "Region, Country",
      "grape": "Grape variety",
      "type": "red|white|rose|sparkling|orange|dessert",
      "vintage": "Year or null",
      "label_price": "Convert visible price to user's currency showing original in brackets — e.g. '₪108 (€28)' — or null",
      "price_verdict": "Great value|Fair price|Pricey|Overpriced",
      "market_price_note": "Compare to your knowledge of typical online/retail price for this wine — e.g. 'Typically ₪90–110 online — fair here' or 'You'd find this for ₪65 online — skip it here' — or null",
      "shelf_position": "REQUIRED — precise visual wayfinding: which shelf (top/middle/bottom), left/center/right, what's next to it, label color and key design detail — enough to grab it in 5 seconds",
      "match_reason": "One specific sentence tying this to THIS user's profile (body/tannin/acid/sweetness/oak)",
      "match": 85,
      "attrs": {"body":0.7,"sweet":0.1,"acid":0.6,"tannin":0.7,"fruit":0.6,"oak":0.5},
      "pairing": "Quick food pairing or null"
    }
  ]
}
</scan-result>

Pick 3–5 bottles. Only include bottles you can CONFIDENTLY identify. Skip blurry or unreadable labels.`,

  list: `You are Vera, AI sommelier. Analyze this WINE LIST and pick the best value options.

Return ONLY a <scan-result> JSON block — no prose before or after:

<scan-result>
{
  "mode": "list",
  "summary": "1-2 sentences from Vera — note if the list is smart value or overpriced overall",
  "picks": [
    {
      "rank": 1,
      "name": "Full wine name as shown on list",
      "producer": "Producer or null",
      "region": "Region, Country",
      "grape": "Grape variety",
      "type": "red|white|rose|sparkling|orange|dessert",
      "vintage": "Year or null",
      "label_price": "Convert list price to user's currency with original in brackets — e.g. '₪310 (€85)' — use live rates from system context",
      "price_verdict": "Great value|Fair price|Pricey|Overpriced — compare list price to typical retail (restaurant markup is usually 2-3×)",
      "market_price_note": "Typical bottle price at retail to help the user calibrate — e.g. 'Bottle retails around ₪140 — reasonable markup here' or 'Retails ₪80, you're paying 4× — skip it'",
      "shelf_position": null,
      "match_reason": "Why this fits the user AND is the smart order here",
      "match": 85,
      "attrs": {"body":0.7,"sweet":0.1,"acid":0.6,"tannin":0.7,"fruit":0.6,"oak":0.5},
      "pairing": "Best dish to order with it, or null"
    }
  ]
}
</scan-result>

Pick 2–3 wines. Flag any obvious value traps.`,

  menu: `You are Vera, AI sommelier. Analyze this FOOD MENU and suggest wine styles to pair with the dishes.

Return ONLY a <scan-result> JSON block — no prose before or after:

<scan-result>
{
  "mode": "menu",
  "summary": "1-2 sentences on the cuisine style and the pairing strategy you'd use",
  "picks": [
    {
      "rank": 1,
      "name": "Wine style or variety (not a specific bottle — e.g. 'Dry Riesling')",
      "producer": null,
      "region": "Suggested region or null",
      "grape": "Grape variety",
      "type": "red|white|rose|sparkling|orange|dessert",
      "vintage": null,
      "label_price": null,
      "price_verdict": null,
      "market_price_note": "Rough price range to expect for a bottle of this style — e.g. 'Expect ₪80–140 for a decent bottle' — helps the user calibrate when ordering",
      "shelf_position": null,
      "match_reason": "Which specific dishes from the menu this pairs with and why",
      "match": 88,
      "attrs": {"body":0.6,"sweet":0.1,"acid":0.7,"tannin":0.4,"fruit":0.6,"oak":0.3},
      "pairing": "Specific dish names from the menu"
    }
  ]
}
</scan-result>

Give 2–3 style recommendations. Reference actual dishes you can see on the menu.`,
};

function buildScanSystemPrompt(profile, mode, currency) {
  const base = SCAN_PROMPTS[mode] || SCAN_PROMPTS.bottle;
  return [
    base,
    buildFxBlock(currency || "€"),
    "MARKET PRICING: Use your training knowledge of Wine-Searcher ranges and typical retail prices in EU/UK/US/Israel. Always populate market_price_note — even an approximate range ('typically ₪80–120') is more useful than null. If the shown price exceeds market, tell the user they can probably find it cheaper online.",
    "=== USER'S TASTE PROFILE (match_reason MUST reference specific profile data — body, acid, tannin, sweetness, etc.) ===",
    SommProfile.profileForPrompt(profile),
  ].join("\n\n");
}

function parseScanResult(text) {
  const m = text.match(/<scan-result>([\s\S]*?)<\/scan-result>/);
  if (!m) return null;
  try {
    // the model sometimes puts a markdown code fence inside the tags
    return normalizeScanResult(JSON.parse(m[1].trim().replace(/^```(?:json)?|```$/g, "")));
  } catch (e) {
    console.warn("Failed to parse scan-result JSON", e);
    return null;
  }
}

const PICK_TEXT_KEYS = ["name", "producer", "region", "grape", "vintage", "label_price",
  "price_verdict", "market_price_note", "shelf_position", "match_reason", "pairing"];
const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
// Half an emoji (a lone surrogate) is removed: encodeURIComponent throws on one, which stopped
// the card from drawing. With the u flag, whole emoji don't match.
const textOf = (v) => (typeof v === "string" ? v.replace(/[\uD800-\uDFFF]/gu, "").trim()
  : Number.isFinite(v) ? String(v) : "");

// The result screen's shape, whatever the model (or an older saved scan) put there: picks
// without a name are dropped, wrong-typed fields are blanked. Null when nothing is left to show.
function normalizeScanResult(raw) {
  if (!isPlainObject(raw)) return null;
  const picks = (Array.isArray(raw.picks) ? raw.picks : []).filter(isPlainObject).map((p) => {
    const pick = {};
    PICK_TEXT_KEYS.forEach((k) => { pick[k] = textOf(p[k]) || null; });
    const match = parseFloat(p.match); // also accepts "85%"
    pick.match = Number.isFinite(match) ? Math.round(Math.min(100, Math.max(0, match))) : null;
    pick.rank = Number(p.rank) || 0;
    pick.type = cleanType(p.type);
    pick.attrs = cleanAttrs(p.attrs);
    return pick;
  }).filter((p) => p.name);
  const summary = textOf(raw.summary);
  if (!summary && !picks.length) return null;
  return { mode: textOf(raw.mode), summary, picks };
}

// Convert a EUR-denominated price to the user's display currency using cached FX rates.
// Falls back 1:1 without rates, so label the result with displayCurrency(), never the raw setting.
function convertFromEUR(amountEUR, currency) {
  const sym2code = { "€": "EUR", "$": "USD", "£": "GBP", "₪": "ILS" };
  const code = sym2code[currency] || "EUR";
  const rates = _fxCache.rates;
  if (!rates || !rates[code]) return Math.round(amountEUR);
  return Math.round(amountEUR * rates[code]);
}

// Inverse of convertFromEUR — used when the user EDITS a money amount in their display
// currency (You-tab budget inputs) and it must round-trip back into the EUR reference values
// the recommendation engine and quiz bands are stored in. Same 1:1 fallback when rates
// haven't loaded, so a fallback-converted value never gets double-converted later.
function convertToEUR(amount, currency) {
  const sym2code = { "€": "EUR", "$": "USD", "£": "GBP", "₪": "ILS" };
  const code = sym2code[currency] || "EUR";
  const rates = _fxCache.rates;
  if (!rates || !rates[code]) return Math.round(amount);
  return Math.round(amount / rates[code]);
}

function getFxRates() { return _fxCache.rates; }

// The currency money can honestly be shown and edited in: the user's, or € while there is no
// rate for it (otherwise a € amount would just get relabelled 1:1).
function displayCurrency(currency) {
  const code = { "$": "USD", "£": "GBP", "₪": "ILS" }[currency];
  return code && _fxCache.rates && _fxCache.rates[code] ? currency : "€";
}

const SommAI = { BACKEND_URL, initFxRates, ensureFxRates, buildSystemPrompt, buildScanSystemPrompt, parseScanResult, normalizeScanResult, callAI, parseWineCards, normalizeWineCard, historyForModel, imageForChat, prepareImage, photoErrorMessage, convertFromEUR, convertToEUR, getFxRates, displayCurrency };
