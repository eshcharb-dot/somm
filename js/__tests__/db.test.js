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
