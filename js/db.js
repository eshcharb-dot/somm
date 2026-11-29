// Somm — storage layer. Anonymous calls to the backend (Upstash KV); ratings wait in
// localStorage until they get through. Chat and profile stay in localStorage only.
"use strict";

async function _api(method, path, body) {
  const base = SommAI.BACKEND_URL;
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", "x-device-id": SommDevice.id() },
    body: body ? JSON.stringify(body) : undefined,
    keepalive: true,
    // A request that never settles would hold up every rating queued behind it.
    signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
  });
  if (!res.ok) {
    let msg = "HTTP " + res.status;
    try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (e) { /* ignore */ }
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return res;
}

// The backend stores ratings as integers 1-5; the app's buttons say love / ok / no.
const RATING_SCORE = { love: 5, ok: 3, no: 1 };

// Unsent ratings, oldest first: [{ id, body }]. The "somm." prefix means "Erase everything"
// clears them too.
const QUEUE_KEY = "somm.unsentRatings";
const MAX_QUEUED = 100;
let _memQueue = null; // stands in only while localStorage can't be written

function _readQueue() {
  if (_memQueue) return _memQueue;
  try {
    const q = JSON.parse(localStorage.getItem(QUEUE_KEY));
    return Array.isArray(q) ? q.filter((i) => i && i.id && i.body) : [];
  } catch (e) { return []; }
}

function _writeQueue(q) {
  try {
    if (q.length) localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
    else localStorage.removeItem(QUEUE_KEY);
    _memQueue = null;
  } catch (e) { _memQueue = q; }
}

// Takes a rating out of the queue; no effect once it has been sent.
function cancelRating(id) { _writeQueue(_readQueue().filter((i) => i.id !== id)); }

// Sends and deletes run one at a time, so a rating can't be sent twice by overlapping flushes
// or land on the server after "Delete my server data".
let _chain = Promise.resolve();
function _serial(task) {
  const run = _chain.then(task);
  _chain = run.catch(() => {});
  return run;
}

async function _drainQueue() {
  let item;
  while ((item = _readQueue()[0])) {
    try { await _api("POST", "/api/rating", item.body); }
    catch (e) {
      console.warn("db.saveRating:", e.message);
      // Offline, rate limited or server trouble: keep it for later. Only a rating the backend
      // rejects as invalid is dropped, so it can't block the ones behind it.
      if (e.status !== 400 && e.status !== 413) return;
    }
    cancelRating(item.id);
  }
}

// Called after each rating, at startup and when the connection or the app comes back.
function flushRatings() { return _serial(_drainQueue); }

// Queues the rating and tries to send it. Returns its queue id, for cancelRating.
function saveRating(wine, rating, context) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const body = {
    wine: { name: wine.name, type: wine.type, region: wine.region, grape: wine.grape, price: wine.price },
    rating: RATING_SCORE[rating], context: context || "vera",
  };
  _writeQueue([..._readQueue(), { id, body }].slice(-MAX_QUEUED));
  flushRatings();
  return id;
}

// Permanently delete this device's server-side ratings, and discard any not yet sent (even if
// the delete itself fails: the user no longer wants them on the server).
function deleteMyData() {
  _writeQueue([]);
  return _serial(async () => {
    try { await _api("DELETE", "/api/me"); return { ok: true }; }
    catch (e) {
      console.warn("db.deleteMyData:", e.message);
      const offline = e.name === "TypeError" || e.name === "TimeoutError";
      return { ok: false, error: offline ? "check your connection and try again" : e.message };
    }
  });
}

// Reports sent (or being sent) since the app was opened. The backend only takes a few a day, so
// one failure repeating on every tap must not use them up and hide the others.
const _reported = new Set();

// Write-only error visibility; must never throw or block the UI.
async function logError(source, context, err) {
  if (err && err.expected) return;
  let key;
  try {
    const message = `[${source}] ${String((err && err.message) || err || "unknown error").slice(0, 1000)}`;
    key = JSON.stringify([context, message]);
    if (_reported.has(key)) return;
    _reported.add(key);
    await _api("POST", "/api/feedback", {
      kind: "error", message, context: context || null,
      url: typeof location !== "undefined" ? location.href : null,
    });
  } catch (e) {
    // Offline or server trouble: let the next occurrence try again. A refusal (4xx) would only
    // repeat. Never let error logging itself break the app.
    if (!e.status || e.status >= 500) _reported.delete(key);
  }
}

// Typed feedback is kept on this device until it gets through. `slot` is the form it was typed
// in: "scan" or "you". The "somm." prefix means "Erase everything" clears it too.
const DRAFT_PREFIX = "somm.feedbackDraft.";
const _memDrafts = {}; // stands in only while localStorage can't be written

function getDraft(slot) {
  if (slot in _memDrafts) return _memDrafts[slot];
  try { return localStorage.getItem(DRAFT_PREFIX + slot) || ""; } catch (e) { return ""; }
}

function setDraft(slot, text) {
  try {
    if (text) localStorage.setItem(DRAFT_PREFIX + slot, text);
    else localStorage.removeItem(DRAFT_PREFIX + slot);
    delete _memDrafts[slot];
  } catch (e) { _memDrafts[slot] = text; }
}

// User-initiated feedback ("something's off / here's an idea"). With a `slot`, the message stays
// in that draft until the backend has it.
async function saveFeedback(message, context, slot) {
  const trimmed = String(message || "").trim();
  if (!trimmed) return { ok: false, error: "Empty feedback" };
  if (slot) setDraft(slot, trimmed);
  try {
    await _api("POST", "/api/feedback", {
      kind: "feedback", message: trimmed.slice(0, 2000), context: context || null,
      url: typeof location !== "undefined" ? location.href : null,
    });
    // Anything typed while this was sending is a newer draft: leave it.
    if (slot && getDraft(slot).trim() === trimmed) setDraft(slot, "");
    return { ok: true };
  } catch (e) {
    console.warn("db.saveFeedback:", e.message);
    return { ok: false, error: e.message };
  }
}

// Profile/chat are local-only now; kept as no-ops so call sites stay harmless.
const SommDB = {
  saveRating, cancelRating, flushRatings, deleteMyData, logError, saveFeedback, getDraft, setDraft,
  saveMessage: async () => {}, saveProfile: async () => {},
  getProfile: async () => null, getCrowdFavorites: async () => [],
};
