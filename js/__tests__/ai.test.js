"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadFiles, makeLocalStorage } = require("./loadModule");

// ai.js only needs `window.location.hostname` at load time (see loadModule's sandbox) — the
// parsers under test (parseWineCards, parseScanResult) touch nothing else browser-specific.
const { SommAI } = loadFiles(["data.js", "profile.js", "ai.js"]);

// ---------- historyForModel: what earlier chat turns look like to the model ----------

// Results come from the vm sandbox's realm; round-trip so deepStrictEqual compares plain data.
const history = (...args) => JSON.parse(JSON.stringify(SommAI.historyForModel(...args)));

test("historyForModel sends earlier cards back in parseable <wine> form, in order", () => {
  const cards = [{ name: "Wine A", type: "red", match: 80 }, { name: "Wine B", type: "white" }];
  const out = history([
    { role: "user", text: "red for tonight?" },
    { role: "assistant", text: "Two options:", cards },
    { role: "user", text: "tell me about the second one" },
  ]);
  assert.match(out[1].content, /^Two options:\s<wine>/);
  assert.deepEqual(JSON.parse(JSON.stringify(SommAI.parseWineCards(out[1].content).cards)), cards);
  assert.deepEqual(out[2], { role: "user", content: "tell me about the second one" });
});

test("historyForModel leaves out error bubbles but keeps real replies", () => {
  const out = history([
    { role: "user", text: "one" },
    { role: "assistant", text: "⚠️ Vera took too long — tap to try again." },
    { role: "user", text: "two" },
    { role: "assistant", text: "⚠️ Watch the markup on that list.", cards: [] },
    { role: "user", text: "three" },
  ]);
  assert.deepEqual(out.map((m) => m.content), ["one", "two", "⚠️ Watch the markup on that list.", "three"]);
});

test("historyForModel keeps the newest 12 turns after dropping errors", () => {
  const chat = Array.from({ length: 14 }, (_, i) => ({ role: "user", text: "q" + i }));
  chat.push({ role: "assistant", text: "⚠️ nope" });
  const out = history(chat);
  assert.equal(out.length, 12);
  assert.equal(out[0].content, "q2");
});

test("historyForModel attaches the image to the newest user turn only", () => {
  const out = history(
    [{ role: "user", text: "old", dataUrl: "data:x" }, { role: "user", text: "new", dataUrl: "data:y" }],
    { mediaType: "image/jpeg", b64: "AAA" }, "[note]");
  assert.equal(out[0].content, "[photo sent earlier] old");
  assert.equal(out[1].content[0].source.data, "AAA");
  assert.match(out[1].content[1].text, /^\[note\]\s{2}new$/);
});

// ---------- half an emoji in model text ----------

test("chat cards and scan picks lose lone surrogates and keep whole emoji", () => {
  const names = ["Rioja \ud83c", "Barolo \udf77", "\ud83c", "Rosso \ud83c\udf77"];
  const expected = ["Rioja", "Barolo", "Rosso \ud83c\udf77"];
  const chat = SommAI.parseWineCards(names.map((name) => `<wine>${JSON.stringify({ name })}</wine>`).join(""));
  const scan = SommAI.parseScanResult(
    `<scan-result>${JSON.stringify({ picks: names.map((name) => ({ name })) })}</scan-result>`);
  for (const list of [chat.cards, scan.picks]) {
    const got = Array.from(list, (c) => c.name);
    assert.deepEqual(got, expected);
    got.forEach((n) => encodeURIComponent(n));
  }
});

// ---------- parseWineCards: <wine>{...}</wine> tags embedded in chat prose ----------

test("parseWineCards extracts a single well-formed card and strips it from prose", () => {
  const text = `Here's a great pick for tonight.
<wine>{"name":"Chateau Test","region":"Bordeaux","grape":"Cabernet Sauvignon","type":"red","price":"€25","match":88,"why":"Bold and structured, matches your tannin preference.","attrs":{"body":0.8,"sweet":0.1,"acid":0.5,"tannin":0.8,"fruit":0.6,"oak":0.6}}</wine>
Enjoy!`;
  const { prose, cards } = SommAI.parseWineCards(text);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].name, "Chateau Test");
  assert.equal(cards[0].match, 88);
  assert.ok(!prose.includes("<wine>"));
  assert.ok(prose.includes("Here's a great pick"));
  assert.ok(prose.includes("Enjoy!"));
});

test("parseWineCards extracts multiple cards in order", () => {
  const text = [
    'Two options for you:',
    '<wine>{"name":"Wine A","type":"red","match":80,"attrs":{}}</wine>',
    '<wine>{"name":"Wine B","type":"white","match":75,"attrs":{}}</wine>',
  ].join("\n");
  const { cards } = SommAI.parseWineCards(text);
  assert.equal(cards.length, 2);
  assert.equal(cards[0].name, "Wine A");
  assert.equal(cards[1].name, "Wine B");
});

test("parseWineCards silently skips a malformed (non-JSON) card instead of throwing", () => {
  const text = 'Try this: <wine>{name: "Broken JSON", not valid}</wine> — sorry, my bad.';
  const { prose, cards } = SommAI.parseWineCards(text);
  assert.equal(cards.length, 0);
  // Malformed cards are still stripped from the displayed prose.
  assert.ok(!prose.includes("<wine>"));
});

test("parseWineCards drops a syntactically valid card that's missing a name", () => {
  const text = '<wine>{"type":"red","match":80,"attrs":{}}</wine>';
  const { cards } = SommAI.parseWineCards(text);
  assert.equal(cards.length, 0);
});

test("parseWineCards returns no cards and unmodified prose for plain text", () => {
  const text = "Just a normal reply with no wine cards in it.";
  const { prose, cards } = SommAI.parseWineCards(text);
  assert.equal(cards.length, 0);
  assert.equal(prose, text);
});

test("parseWineCards collapses excess blank lines left behind after stripping cards", () => {
  const text = 'Intro\n\n\n<wine>{"name":"W","type":"red","match":80,"attrs":{}}</wine>\n\n\nOutro';
  const { prose } = SommAI.parseWineCards(text);
  assert.ok(!prose.includes("\n\n\n"), "should collapse 3+ newlines down to at most 2");
});

test("parseWineCards hides a card cut off mid-JSON and keeps the complete ones", () => {
  const text = [
    "Two options for you:",
    '<wine>{"name":"Wine A","type":"red","match":80,"attrs":{}}</wine>',
    '<wine>{"name":"Wine B","type":"whi',
  ].join("\n");
  const { prose, cards } = SommAI.parseWineCards(text);
  assert.equal(cards.length, 1);
  assert.equal(prose, "Two options for you:");
});

test("parseWineCards hides a half-written closing or opening tag at the end", () => {
  assert.equal(SommAI.parseWineCards('Try this:\n<wine>{"name":"W"}</wi').prose, "Try this:");
  assert.equal(SommAI.parseWineCards("Try this:\n<win").prose, "Try this:");
  assert.equal(SommAI.parseWineCards("Keep it < €20").prose, "Keep it < €20");
});

// ---------- parseScanResult: <scan-result>{...}</scan-result> from the photo-scan flow ----------

test("parseScanResult extracts a valid scan-result JSON block", () => {
  const text = `<scan-result>
{"mode":"bottle","summary":"Solid choice.","picks":[{"rank":1,"name":"Test Wine","type":"red","match":90,"attrs":{"body":0.7}}]}
</scan-result>`;
  const result = SommAI.parseScanResult(text);
  assert.ok(result);
  assert.equal(result.mode, "bottle");
  assert.equal(result.picks.length, 1);
  assert.equal(result.picks[0].name, "Test Wine");
});

test("parseScanResult returns null when no <scan-result> tag is present", () => {
  assert.equal(SommAI.parseScanResult("Sorry, I couldn't read that label clearly."), null);
});

test("parseScanResult returns null (not a throw) for malformed JSON inside the tag", () => {
  const text = "<scan-result>{ this is not valid json }</scan-result>";
  assert.equal(SommAI.parseScanResult(text), null);
});

test("parseScanResult handles an empty picks array", () => {
  const text = '<scan-result>{"mode":"shelf","summary":"Couldn\'t make out any labels.","picks":[]}</scan-result>';
  const result = SommAI.parseScanResult(text);
  assert.ok(result);
  // Not deepEqual: JSON.parse runs inside the vm sandbox's own realm, so the resulting array
  // isn't reference-equal to a plain array literal in this file even when structurally equal.
  assert.equal(result.picks.length, 0);
});

test("parseScanResult only reads the first scan-result block if the model repeats itself", () => {
  const text = [
    '<scan-result>{"mode":"bottle","summary":"First","picks":[]}</scan-result>',
    '<scan-result>{"mode":"bottle","summary":"Second","picks":[]}</scan-result>',
  ].join("\n");
  const result = SommAI.parseScanResult(text);
  assert.equal(result.summary, "First");
});

// ---------- callAI: which failures offer a retry ----------

async function callError(fetch) {
  const { SommAI: ai } = loadFiles(["data.js", "profile.js", "ai.js"],
    { fetch, AbortController, setTimeout, clearTimeout });
  return ai.callAI({ messages: [{ role: "user", content: "hi" }] }).then(
    () => assert.fail("expected callAI to reject"), (e) => e);
}

test("callAI marks dropped connections and timeouts as retryable in every browser's wording", async () => {
  for (const message of ["Failed to fetch", "Load failed", "network error"]) {
    const err = await callError(async () => { throw new TypeError(message); });
    assert.match(err.message, /Can't reach Vera/);
    assert.equal(err.retryable, true);
  }
  const abort = await callError(async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); });
  assert.equal(abort.retryable, true);
});

test("callAI does not offer a retry on a limit reply", async () => {
  const err = await callError(async () => ({ ok: false, status: 429, json: async () => ({ error: "Daily limit hit" }) }));
  assert.equal(err.message, "Daily limit hit");
  assert.ok(!err.retryable);
});

// ---------- callAI: client-side abort timeout ----------

// Runs callAI against a stubbed fetch and returns the delay it armed its abort timer with.
async function abortDelayFor(messages) {
  const delays = [];
  const sandboxed = loadFiles(["data.js", "profile.js", "ai.js"], {
    AbortController,
    setTimeout: (_fn, ms) => delays.push(ms),
    clearTimeout: () => {},
    fetch: async () => ({ ok: true, json: async () => ({ text: "ok" }) }),
  });
  await sandboxed.SommAI.callAI({ messages });
  return delays[0];
}

test("callAI gives text-only requests 30s", async () => {
  assert.equal(await abortDelayFor([{ role: "user", content: "red or white?" }]), 30_000);
});

test("callAI gives photo requests 90s", async () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "x" } };
  const content = [image, { type: "text", text: "Analyze this bottle for me." }];
  assert.equal(await abortDelayFor([{ role: "user", content }]), 90_000);
});

// ---------- imageForChat: the photo that follows a scan into chat ----------

test("imageForChat passes a fresh scan photo through untouched", () => {
  const img = { b64: "AAA", mediaType: "image/jpeg", dataUrl: "data:image/jpeg;base64,AAA", scanMode: "shelf" };
  assert.equal(SommAI.imageForChat(img, "shelf"), img);
});

test("imageForChat rebuilds a recent scan's photo from its dataUrl, or sends none", () => {
  const out = SommAI.imageForChat({ dataUrl: "data:image/jpeg;base64,QUJD" }, "list");
  assert.deepEqual(JSON.parse(JSON.stringify(out)),
    { b64: "QUJD", mediaType: "image/jpeg", dataUrl: "data:image/jpeg;base64,QUJD", scanMode: "list" });
  assert.equal(SommAI.imageForChat({ dataUrl: "" }, "list"), null);
});

// ---------- photoErrorMessage: every rejected file gets a next step ----------

test("photoErrorMessage names the problem and what to do", () => {
  const msg = (type, name, size = 10) => SommAI.photoErrorMessage({ type, name, size });
  assert.match(msg("image/jpeg", "cloud.jpg", 0), /empty.*download/);
  assert.match(msg("image/heic", "IMG_1.heic"), /HEIC.*JPEG/);
  assert.match(msg("", "IMG_2.HEIF"), /HEIC.*JPEG/);
  assert.match(msg("application/pdf", "menu.pdf"), /not a photo.*JPEG or PNG/);
  assert.match(msg("image/jpeg", "broken.jpg"), /Couldn't open.*JPEG or PNG/);
});

// ---------- FX rates: remembered across launches, never faked ----------

const RATES = { USD: 1.1, GBP: 0.86, ILS: 4 };
const loadAI = (storage, fetch) => loadFiles(["data.js", "profile.js", "ai.js"], { localStorage: storage, ...(fetch ? { fetch } : {}) }).SommAI;

test("displayCurrency stays in euros until there is a rate for the user's currency", () => {
  const ai = loadAI(makeLocalStorage());
  assert.deepEqual(["€", "$", "£", "₪"].map(ai.displayCurrency), ["€", "€", "€", "€"]);
});

test("fetched FX rates are stored and used by the next launch with no network", async () => {
  const storage = makeLocalStorage();
  await loadAI(storage, async () => ({ ok: true, json: async () => ({ rates: RATES }) })).initFxRates();
  const offline = loadAI(storage);
  assert.equal(offline.displayCurrency("₪"), "₪");
  assert.equal(offline.convertFromEUR(12, "₪"), 48);
  assert.equal(offline.convertToEUR(100, "₪"), 25);
});

test("old stored rates still convert but are not described as today's; bad data is ignored", async () => {
  const storage = makeLocalStorage();
  storage.setItem("somm.fx", JSON.stringify({ rates: RATES, ts: 1 }));
  const ai = loadAI(storage);
  await ai.initFxRates(); // refresh fails (fetch rejects), stored rates survive
  const prompt = ai.buildSystemPrompt(loadFiles(["data.js", "profile.js"]).SommProfile.defaultProfile(), "chat", "₪");
  assert.match(prompt, /Last known exchange rates/);
  assert.equal(ai.convertFromEUR(10, "₪"), 40);
  for (const bad of ["not json", "null", JSON.stringify({ rates: { ILS: "4" } })]) {
    storage.setItem("somm.fx", bad);
    assert.equal(loadAI(storage).displayCurrency("₪"), "€");
  }
});

test("a rates response missing a currency does not replace good stored rates", async () => {
  const storage = makeLocalStorage();
  storage.setItem("somm.fx", JSON.stringify({ rates: RATES, ts: 1 }));
  const ai = loadAI(storage, async () => ({ ok: true, json: async () => ({}) }));
  await ai.initFxRates();
  assert.equal(ai.convertFromEUR(10, "₪"), 40);
});

test("a rates request that never answers is given up on, keeping the stored rates", async () => {
  const storage = makeLocalStorage();
  storage.setItem("somm.fx", JSON.stringify({ rates: RATES, ts: 1 }));
  let delay;
  const hang = (url, { signal } = {}) => new Promise((resolve, reject) => {
    if (signal) signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  const { SommAI: ai } = loadFiles(["data.js", "profile.js", "ai.js"], {
    localStorage: storage,
    fetch: hang,
    setTimeout: (fn, ms) => { delay = ms; return setTimeout(fn, 0); }, // fire at once
  });
  const outcome = await Promise.race([
    ai.initFxRates().then(() => "gave up"),
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500)),
  ]);
  assert.equal(outcome, "gave up");
  assert.equal(delay, 5000);
  assert.equal(ai.convertFromEUR(10, "₪"), 40);
});

test("a scan waits for exchange rates only when there are none stored", async () => {
  const pending = [];
  const slow = () => new Promise((resolve) => pending.push(resolve));
  const reply = { ok: true, json: async () => ({ rates: { ...RATES, ILS: 5 } }) };
  const settled = (p) => Promise.race([
    p.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
  ]);

  const storage = makeLocalStorage();
  storage.setItem("somm.fx", JSON.stringify({ rates: RATES, ts: 1 }));
  const stored = loadAI(storage, slow);
  const quick = stored.ensureFxRates();
  assert.equal(await settled(quick), true);
  assert.equal(stored.convertFromEUR(10, "₪"), 40);
  assert.equal(pending.length, 1); // the refresh still went out
  pending.shift()(reply);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(stored.convertFromEUR(10, "₪"), 50);

  const empty = loadAI(makeLocalStorage(), slow);
  const waiting = empty.ensureFxRates();
  assert.equal(await settled(waiting), false);
  pending.shift()(reply);
  await waiting;
  assert.equal(empty.convertFromEUR(10, "₪"), 50);
});

test("parseScanResult drops unusable picks and blanks wrong-typed fields", () => {
  const raw = { summary: { a: 1 }, picks: [null, "x", { type: "red" },
    { name: "Odd", vintage: 2019, price_verdict: ["x"], match: "85%", attrs: "bold", rank: "first" }] };
  const result = SommAI.parseScanResult(`<scan-result>${JSON.stringify(raw)}</scan-result>`);
  assert.equal(result.summary, "");
  assert.equal(result.picks.length, 1);
  const p = result.picks[0];
  assert.deepEqual([p.name, p.vintage, p.price_verdict, p.match, p.attrs, p.rank], ["Odd", "2019", null, 85, null, 0]);
});

test("parseScanResult cleans pick type and attrs the same way as chat cards", () => {
  const raw = { summary: "s", picks: [
    { name: "A", type: "Red", attrs: { body: 8, sweet: -3, acid: "0.9", tannin: "high", oak: 0.5, extra: 1 } },
    { name: "B", type: "Rosé", attrs: [1, 2] },
    { name: "C", type: "fortified blend", attrs: { body: 70 } },
  ] };
  const result = SommAI.parseScanResult(`<scan-result>${JSON.stringify(raw)}</scan-result>`);
  assert.deepEqual(JSON.parse(JSON.stringify(result.picks.map((p) => [p.type, p.attrs]))), [
    ["red", { acid: 0.9, oak: 0.5 }],
    ["rose", null],
    [null, null],
  ]);
});

test("parseScanResult keeps a summary when picks is not a list", () => {
  const result = SommAI.parseScanResult('<scan-result>{"summary":"s","picks":"none"}</scan-result>');
  assert.equal(result.summary, "s");
  assert.equal(result.picks.length, 0);
});

test("parseScanResult returns null when there is nothing to show", () => {
  for (const body of ["null", "[]", "{}", '"text"', '{"error":"x"}', '{"picks":[{"type":"red"}]}']) {
    assert.equal(SommAI.parseScanResult(`<scan-result>${body}</scan-result>`), null, body);
  }
});

test("parseScanResult accepts a code fence inside the tags", () => {
  const result = SommAI.parseScanResult('<scan-result>\n```json\n{"summary":"fenced","picks":[]}\n```\n</scan-result>');
  assert.equal(result.summary, "fenced");
});

test("callAI turns a garbled 200 reply into a retryable, readable error", async () => {
  const replies = [
    () => Promise.reject(new SyntaxError("Unexpected token <")),
    () => Promise.resolve(null),
    () => Promise.resolve({}),
    () => Promise.resolve({ text: 5 }),
  ];
  for (const json of replies) {
    const err = await callError(() => Promise.resolve({ ok: true, json }));
    assert.match(err.message, /garbled/);
    assert.equal(err.retryable, true);
  }
});

test("parseWineCards cleans wrong-typed card fields and drops cards without a usable name", () => {
  const card = (c) => `<wine>${JSON.stringify(c)}</wine>`;
  const { cards } = SommAI.parseWineCards([
    card({ name: " Rioja ", type: "Rosé", match: "85%", price: 12, why: { a: 1 }, region: ["x"],
      attrs: { body: "0.8", tannin: null, fruit: "lots", acid: 5, oak: 0 } }),
    card({ name: "Odd", type: "constructor", match: 140, attrs: "bold" }),
    card({ name: { en: "x" } }), card({ name: "   " }), card(null), card([1]),
  ].join(String.fromCharCode(10)));
  assert.deepEqual(JSON.parse(JSON.stringify(cards)), [
    { name: "Rioja", price: "12", type: "rose", match: 85, attrs: { body: 0.8, oak: 0 } },
    { name: "Odd", match: 100 },
  ]);
});

// ---------- callAI: staying under the backend's text limit ----------

const SERVER_JS = require("node:fs").readFileSync(
  require("node:path").join(__dirname, "../../../backend/server.js"), "utf8");
const BACKEND_TEXT_LIMIT = Number(/const MAX_TEXT_CHARS = ([\d_]+);/.exec(SERVER_JS)[1].replaceAll("_", ""));

// Runs callAI against a stubbed fetch and returns the request body it sent.
async function sentBody(request) {
  let body;
  const sandboxed = loadFiles(["data.js", "profile.js", "ai.js"], {
    fetch: async (_url, opts) => {
      body = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ text: "ok" }) };
    },
  });
  await sandboxed.SommAI.callAI(request);
  return body;
}

// 12 turns ending on the user's, each `size` characters and tagged with its position.
const longChat = (size) => Array.from({ length: 12 }, (_, i) => ({
  role: i % 2 ? "user" : "assistant", content: String(i).padEnd(size, "."),
}));
const turnNumbers = (messages) => messages.map((m) => parseInt(m.content, 10));

test("callAI sends a chat that fits the text limit unchanged", async () => {
  const messages = longChat(3000);
  const body = await sentBody({ messages, system: "s".repeat(BACKEND_TEXT_LIMIT - 36_000) });
  assert.deepEqual(body.messages, messages);
});

test("callAI drops only as many of the oldest turns as the text limit requires", async () => {
  const system = "s".repeat(5000);
  const body = await sentBody({ messages: longChat(4000), system });
  assert.deepEqual(turnNumbers(body.messages), [4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(body.system, system);
  const chars = body.system.length + body.messages.reduce((n, m) => n + m.content.length, 0);
  assert.ok(chars <= BACKEND_TEXT_LIMIT);
});

test("callAI also keeps a chat of 3-byte characters under the backend's byte limit", async () => {
  const limit = Number(/const MAX_TEXT_BYTES = ([\d_]+);/.exec(SERVER_JS)[1].replaceAll("_", ""));
  const system = "s".repeat(5000);
  const messages = longChat(3000).map((m) => ({ ...m, content: m.content.replaceAll(".", "酒") }));
  const body = await sentBody({ messages, system });
  const bytes = (s) => Buffer.byteLength(s);
  const sent = bytes(body.system) + body.messages.reduce((n, m) => n + bytes(m.content), 0);
  assert.ok(sent <= limit);
  assert.deepEqual(turnNumbers(body.messages), [4, 5, 6, 7, 8, 9, 10, 11]);
});

test("callAI counts the text beside a photo and always sends the newest turn", async () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "x".repeat(90_000) } };
  const newest = { role: "user", content: [image, { type: "text", text: "t".repeat(30_000) }] };
  const older = { role: "assistant", content: "o".repeat(20_000) };
  const body = await sentBody({ messages: [older, newest], system: "s".repeat(1000) });
  assert.deepEqual(body.messages, [newest]);
  const alone = await sentBody({ messages: [newest], system: "s".repeat(20_000) });
  assert.deepEqual(alone.messages, [newest]);
});
