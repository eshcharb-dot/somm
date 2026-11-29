"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadFiles, makeLocalStorage } = require("./loadModule");

test("saveRating sends the integer 1-5 score the backend accepts", async () => {
  const bodies = [];
  const crypto = require("crypto").webcrypto;
  const { SommDB } = loadFiles(["data.js", "profile.js", "ai.js", "device.js", "db.js"], {
    self: { crypto }, crypto,
    fetch: async (url, opts) => { bodies.push(JSON.parse(opts.body)); return { ok: true }; },
  });
  for (const r of ["love", "ok", "no"]) SommDB.saveRating({ name: "Wine A" }, r, "vera");
  await SommDB.flushRatings();
  assert.deepEqual(bodies.map((b) => b.rating), [5, 3, 1]);
});

// A db.js instance with a switchable backend: `net.reply` is null while offline, else a status.
function setup(localStorage) {
  const net = { reply: 200, calls: [] };
  const crypto = require("crypto").webcrypto;
  const store = localStorage || makeLocalStorage();
  const { SommDB } = loadFiles(["data.js", "profile.js", "ai.js", "device.js", "db.js"], {
    self: { crypto }, crypto, localStorage: store, console: { ...console, warn() {} },
    fetch: async (url, opts) => {
      if (net.reply === null) throw new TypeError("Failed to fetch");
      net.calls.push(opts.method === "DELETE" ? "DELETE" : JSON.parse(opts.body).wine.name);
      return { ok: net.reply === 200, status: net.reply, json: async () => ({}) };
    },
  });
  const queued = () => JSON.parse(store.getItem("somm.unsentRatings") || "[]").map((i) => i.body.wine.name);
  const rate = (name) => SommDB.saveRating({ name }, "love", "vera");
  return { SommDB, net, store, queued, rate };
}

test("a rating made offline is kept and sent once, in order, when back online", async () => {
  const first = setup();
  first.net.reply = null;
  first.rate("A"); first.rate("B");
  await first.SommDB.flushRatings();
  assert.deepEqual(first.queued(), ["A", "B"]);

  // Next launch: a fresh instance over the same storage.
  const { SommDB, net, queued } = setup(first.store);
  await Promise.all([SommDB.flushRatings(), SommDB.flushRatings()]);
  assert.deepEqual(net.calls, ["A", "B"]);
  assert.deepEqual(queued(), []);
});

test("rate limits and server errors keep the rating; an invalid one is dropped", async () => {
  const { SommDB, net, queued, rate } = setup();
  for (const status of [429, 503, 500]) {
    net.reply = status;
    if (!queued().length) rate("A");
    await SommDB.flushRatings();
    assert.deepEqual(queued(), ["A"], `kept after ${status}`);
  }
  net.reply = 400;
  await SommDB.flushRatings();
  assert.deepEqual(queued(), []);
});

test("an undone rating that was never sent is not sent later", async () => {
  const { SommDB, net, rate } = setup();
  net.reply = null;
  const id = rate("A"); rate("B");
  SommDB.cancelRating(id);
  await SommDB.flushRatings();
  net.reply = 200;
  await SommDB.flushRatings();
  assert.deepEqual(net.calls, ["B"]);
});

test("delete my server data discards unsent ratings, even when the delete fails", async () => {
  const { SommDB, net, queued, rate } = setup();
  net.reply = null;
  rate("A");
  assert.equal((await SommDB.deleteMyData()).ok, false);
  assert.deepEqual(queued(), []);
  net.reply = 200;
  await SommDB.flushRatings();
  assert.deepEqual(net.calls, []);
});

test("delete waits for a send in progress, so no rating lands after it", async () => {
  const { SommDB, net, rate } = setup();
  rate("A"); rate("B");
  await new Promise((r) => setImmediate(r)); // let the first send start
  assert.equal((await SommDB.deleteMyData()).ok, true);
  await SommDB.flushRatings();
  assert.equal(net.calls.at(-1), "DELETE");
  assert.equal(net.calls.filter((c) => c === "DELETE").length, 1);
});

test("with storage that can't be written, a rating is still sent", async () => {
  const store = makeLocalStorage();
  store.setItem = () => { throw new Error("QuotaExceededError"); };
  const { SommDB, net, rate } = setup(store);
  rate("A");
  await SommDB.flushRatings();
  await SommDB.flushRatings();
  assert.deepEqual(net.calls, ["A"]);
});

test("unsent feedback is kept until the backend has it", async () => {
  const first = setup();
  first.net.reply = null;
  assert.equal((await first.SommDB.saveFeedback("  wrong vintage ", "scan-error:bottle", "scan")).ok, false);

  // Next launch: still there, then cleared once sent. Other drafts are separate.
  const { SommDB, net, store } = setup(first.store);
  assert.equal(SommDB.getDraft("scan"), "wrong vintage");
  assert.equal(SommDB.getDraft("you"), "");
  net.reply = 503;
  await SommDB.saveFeedback("wrong vintage", "scan-error:bottle", "scan");
  assert.equal(SommDB.getDraft("scan"), "wrong vintage");
  const bodies = [];
  const ok = setupFeedback(store, bodies);
  await ok.saveFeedback("wrong vintage", "scan-error:bottle", "scan");
  assert.deepEqual(bodies, ["wrong vintage"]);
  assert.equal(store.getItem("somm.feedbackDraft.scan"), null);
});

test("text typed while feedback is sending is not cleared", async () => {
  const store = makeLocalStorage();
  const SommDB = setupFeedback(store, []);
  const sending = SommDB.saveFeedback("first note", "you-tab", "you");
  SommDB.setDraft("you", "first note, and one more thing");
  await sending;
  assert.equal(SommDB.getDraft("you"), "first note, and one more thing");
});

function setupFeedback(localStorage, bodies) {
  const crypto = require("crypto").webcrypto;
  return loadFiles(["data.js", "profile.js", "ai.js", "device.js", "db.js"], {
    self: { crypto }, crypto, localStorage,
    fetch: async (url, opts) => { bodies.push(JSON.parse(opts.body).message); return { ok: true }; },
  }).SommDB;
}

test("a rate or daily limit refusal sends no error report; real failures still do", async () => {
  const crypto = require("crypto").webcrypto;
  const reports = [];
  let aiStatus = 429;
  const { SommAI, SommDB } = loadFiles(["data.js", "profile.js", "ai.js", "device.js", "db.js"], {
    self: { crypto }, crypto, AbortController, setTimeout, clearTimeout,
    fetch: async (url, opts) => {
      if (url.endsWith("/api/feedback")) { reports.push(JSON.parse(opts.body).context); return { ok: true }; }
      return { ok: false, status: aiStatus, json: async () => ({ error: "refused " + aiStatus }) };
    },
  });
  for (const status of [429, 503, 500]) {
    aiStatus = status;
    const err = await SommAI.callAI({ messages: [] }).then(() => null, (e) => e);
    assert.ok(err, `callAI rejects on ${status}`);
    await SommDB.logError("client", `chat:${status}`, err);
  }
  assert.deepEqual(reports, ["chat:503", "chat:500"]);
});

test("a repeating error is reported once per app session; distinct ones still are", async () => {
  const { SommDB, net, sent } = errorSetup();
  const boom = () => SommDB.logError("client", "window.onerror", new Error("boom"));
  await Promise.all([boom(), boom()]);
  await boom();
  await SommDB.logError("client", "unhandledrejection", new Error("boom"));
  await SommDB.logError("client", "window.onerror", new Error("bang"));
  assert.deepEqual(sent, ["window.onerror boom", "unhandledrejection boom", "window.onerror bang"]);

  // A report the server turned down for a limit isn't resent: that would only use up more of it.
  net.reply = 429;
  for (let i = 0; i < 3; i++) await SommDB.logError("client", "scan:bottle", new Error("limited"));
  assert.equal(sent.filter((s) => s === "scan:bottle limited").length, 1);
});

test("an error report that didn't get through is tried again the next time", async () => {
  const { SommDB, net, sent } = errorSetup();
  const boom = () => SommDB.logError("client", "window.onerror", new Error("boom"));
  for (const reply of [null, 503, 200, 200]) { net.reply = reply; await boom(); }
  assert.equal(sent.length, 2); // the 503 and the 200; offline never reached the server
});

// `net.reply` is null while offline, else the status; `sent` lists the reports that reached it.
function errorSetup() {
  const net = { reply: 200 };
  const sent = [];
  const crypto = require("crypto").webcrypto;
  const { SommDB } = loadFiles(["data.js", "profile.js", "ai.js", "device.js", "db.js"], {
    self: { crypto }, crypto,
    fetch: async (url, opts) => {
      if (net.reply === null) throw new TypeError("Failed to fetch");
      const b = JSON.parse(opts.body);
      sent.push(`${b.context} ${b.message.replace("[client] ", "")}`);
      return { ok: net.reply === 200, status: net.reply, json: async () => ({}) };
    },
  });
  return { SommDB, net, sent };
}
