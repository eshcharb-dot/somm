"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadFiles } = require("./loadModule");

test("saveRating sends the integer 1-5 score the backend accepts", async () => {
  const bodies = [];
  const crypto = require("crypto").webcrypto;
  const { SommDB } = loadFiles(["data.js", "profile.js", "ai.js", "device.js", "db.js"], {
    self: { crypto }, crypto,
    fetch: async (url, opts) => { bodies.push(JSON.parse(opts.body)); return { ok: true }; },
  });
  for (const r of ["love", "ok", "no"]) await SommDB.saveRating({ name: "Wine A" }, r, "vera");
  assert.deepEqual(bodies.map((b) => b.rating), [5, 3, 1]);
});
