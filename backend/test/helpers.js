// Test helpers: a fake Upstash REST API (just enough of the real wire protocol for
// checkRateLimit/checkDailyBudget and the storage routes to work against), plus a way to re-`require()` server.js with a specific env — several of the
// module's key behaviors (IS_SERVERLESS, HAS_DURABLE_STORE) are computed once at require time
// from process.env, so each test scenario needs its own fresh module instance.
"use strict";

const http = require("http");

// Minimal fake Upstash REST API: POST / with one command array, or POST /multi-exec with a list
// of them, covering only the commands server.js sends. `failExpire` makes that many EXPIRE calls
// return an error reply.
function startFakeUpstash({ fail = false, errorReply = false, failExpire = 0, failHash = false } = {}) {
  const counters = new Map();
  const lists = new Map();
  const ttls = new Map();
  const hashes = new Map();
  const run = ([cmd, key, ...rest]) => {
    const list = lists.get(key) || [];
    if (cmd === "INCRBY") { counters.set(key, (counters.get(key) || 0) + Number(rest[0])); return { result: counters.get(key) }; }
    if (cmd === "TTL") return { result: !counters.has(key) ? -2 : ttls.has(key) ? ttls.get(key) : -1 };
    if (cmd === "EXPIRE") {
      if (failExpire > 0) { failExpire--; return { error: "ERR expire failed" }; }
      ttls.set(key, Number(rest[0]));
      return { result: 1 };
    }
    if (cmd === "HINCRBY") {
      if (failHash) return { error: "ERR hincrby failed" };
      const hash = hashes.get(key) || {};
      hash[rest[0]] = (hash[rest[0]] || 0) + Number(rest[1]);
      hashes.set(key, hash);
      return { result: hash[rest[0]] };
    }
    if (cmd === "LPUSH") { list.unshift(rest[0]); lists.set(key, list); return { result: list.length }; }
    if (cmd === "LTRIM") { lists.set(key, list.slice(Number(rest[0]), Number(rest[1]) + 1)); return { result: "OK" }; }
    if (cmd === "DEL") { lists.delete(key); return { result: 1 }; }
    return { error: `ERR unknown command ${cmd}` };
  };
  const server = http.createServer((req, res) => {
    if (errorReply) {
      // A reachable store that refuses the command (quota used up, bad token): valid JSON, no result.
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "ERR max requests limit exceeded" }));
      return;
    }
    if (fail) {
      // Simulate a real outage (connection reset), not just a non-2xx JSON error — server.js's
      // error replies are covered separately by `errorReply`. A destroyed socket makes the fetch()
      // call itself throw.
      //
      // A socket destroyed mid-request can still emit its own async 'error' event (e.g. ECONNRESET
      // racing the destroy() call) — with zero listeners, Node treats that as an uncaught exception
      // and crashes the whole test worker. This was intermittently corrupting node --test's binary
      // IPC stream in CI (Ubuntu/Node 20 only — timing-dependent, never reproduced on Windows/local),
      // surfacing as "Unable to deserialize cloned data" in a *different* test file entirely. A no-op
      // listener is the standard safe pattern for a deliberate destroy().
      req.socket.on("error", () => {});
      req.socket.destroy();
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      const reply = req.url === "/multi-exec" ? body.map(run) : run(body);
      res.writeHead(reply.error ? 400 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}`, counters, lists, ttls, hashes });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

// Re-requires server.js with only the given env vars overridden for the duration of the
// require (module-level consts like IS_SERVERLESS/HAS_DURABLE_STORE are computed once at
// require time) — restores the previous values for exactly those keys afterward so scenarios
// can't leak into each other or into the ambient environment.
function freshServer(envOverrides) {
  const serverPath = require.resolve("../server.js");
  const keys = Object.keys(envOverrides);
  const saved = {};
  keys.forEach((k) => { saved[k] = process.env[k]; });
  keys.forEach((k) => {
    if (envOverrides[k] === undefined) delete process.env[k];
    else process.env[k] = envOverrides[k];
  });
  delete require.cache[serverPath];
  const mod = require(serverPath);
  keys.forEach((k) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  });
  // server.js exports the Express app itself as module.exports (required by Vercel's Node
  // runtime — a wrapper object isn't detected as a valid handler), with the cost-control
  // internals attached as properties on it. Normalize to a plain object here so callers can
  // destructure { app, checkRateLimit, ... } without caring about that export shape.
  return {
    app: mod,
    checkRateLimit: mod.checkRateLimit,
    checkDailyBudget: mod.checkDailyBudget,
    REQUESTS_PER_MINUTE: mod.REQUESTS_PER_MINUTE,
  };
}

module.exports = { startFakeUpstash, closeServer, freshServer };
