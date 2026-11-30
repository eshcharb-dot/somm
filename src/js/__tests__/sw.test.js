"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Runs sw.js against a fake cache storage and fires "activate"; returns the cache names left.
async function activate(existing) {
  const source = fs.readFileSync(path.join(__dirname, "..", "..", "sw.js"), "utf8");
  const handlers = {};
  const names = new Set(existing);
  vm.runInNewContext(source, {
    self: {
      addEventListener: (type, fn) => { handlers[type] = fn; },
      clients: { claim() {} },
    },
    caches: {
      keys: async () => [...names],
      delete: async (name) => names.delete(name),
    },
  });
  let done;
  handlers.activate({ waitUntil: (p) => { done = p; } });
  await done;
  return [...names].sort();
}

test("activate drops older Somm caches and keeps the current one", async () => {
  const left = await activate(["somm-v1", "somm-0123abc", "somm-__BUILD_ID__"]);
  assert.deepEqual(left, ["somm-__BUILD_ID__"]);
});

test("activate leaves caches of other sites on the same origin alone", async () => {
  const left = await activate(["other-site-v2", "workbox-precache", "somm-v1", "somm-__BUILD_ID__"]);
  assert.deepEqual(left, ["other-site-v2", "somm-__BUILD_ID__", "workbox-precache"]);
});
