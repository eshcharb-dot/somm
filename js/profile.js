// Somm — taste profile engine. Pure functions + localStorage persistence.
// The profile is the product: everything else reads from it.
"use strict";

const PROFILE_KEY = "somm.profile.v1";
const SETTINGS_KEY = "somm.settings.v1";

const DIM_KEYS = ["body", "sweet", "acid", "tannin", "fruit", "oak"];
const TYPE_KEYS = ["red", "white", "rose", "sparkling", "orange", "dessert"];

const DIM_LABELS = {
  body: "Body", sweet: "Sweetness", acid: "Acidity",
  tannin: "Tannin", fruit: "Fruitiness", oak: "Oak",
};
const TYPE_LABELS = {
  red: "Red", white: "White", rose: "Rosé",
  sparkling: "Sparkling", orange: "Orange", dessert: "Dessert",
};

function clamp01(x) { return Math.max(0, Math.min(1, x)); }

function defaultProfile() {
  return {
    version: 1,
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    onboarded: false,
    ageConfirmed: false,   // one-time "I'm of legal drinking age" checkbox on onboarding
    name: "",
    experience: "casual",
    dims: { body: .5, sweet: .25, acid: .55, tannin: .45, fruit: .55, oak: .35 },
    types: { red: .5, white: .5, rose: .35, sparkling: .35, orange: .15, dessert: .15 },
    adventure: .4,
    budget: { store: [12, 25], restaurant: [30, 65] },
    nos: [],            // ["sweet","oak","red","white","sparkling"]
    grapes: {},         // grape -> cumulative score
    regions: {},        // region -> cumulative score
    ratingCount: 0,
    history: [],        // [{ts, name, region, grape, type, attrs, rating, context, note}]
  };
}

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const numbersIn = (v) => Object.fromEntries(
  Object.entries(isObject(v) ? v : {}).filter(([, n]) => Number.isFinite(n)));

// Storage can hold anything: keep each field that has the right shape and use the default for
// the rest, so one bad value can't blank the app or cost the user the rest of the profile.
function repairProfile(raw) {
  const d = defaultProfile();
  if (!isObject(raw)) return d;
  const p = Object.assign(defaultProfile(), raw);
  p.dims = { ...d.dims, ...numbersIn(raw.dims) };
  p.types = { ...d.types, ...numbersIn(raw.types) };
  p.grapes = numbersIn(raw.grapes);
  p.regions = numbersIn(raw.regions);
  for (const k in d.budget) {
    const band = isObject(raw.budget) ? raw.budget[k] : null;
    const ok = Array.isArray(band) && band.length === 2 && band.every(Number.isFinite);
    p.budget = { ...p.budget, [k]: ok ? band : d.budget[k] };
  }
  p.nos = Array.isArray(raw.nos) ? raw.nos.filter((n) => typeof n === "string") : [];
  p.history = Array.isArray(raw.history) ? raw.history.filter(isObject) : [];
  for (const k of ["adventure", "ratingCount"]) if (!Number.isFinite(p[k])) p[k] = d[k];
  for (const k of ["name", "experience"]) if (typeof p[k] !== "string") p[k] = d[k];
  return p;
}

function loadProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (raw) return repairProfile(JSON.parse(raw));
  } catch (e) { console.warn("profile load failed", e); }
  return defaultProfile();
}

// Saved photos are by far the biggest thing Somm stores, so they go first when space runs out.
function dropSavedPhotos() {
  for (const key of ["somm.chat.v1", "somm.lastScans.v1"]) {
    try {
      const list = JSON.parse(localStorage.getItem(key));
      if (Array.isArray(list)) {
        localStorage.setItem(key, JSON.stringify(list.map((i) => i && { ...i, dataUrl: null })));
      }
    } catch (e) { /* leave this one as it is */ }
  }
}

let saveFailedHandler = () => {};
function onSaveFailed(fn) { saveFailedHandler = fn; }

// Never throws: a full or blocked storage must not stop onboarding, rating or settings.
function persist(key, value) {
  const json = JSON.stringify(value);
  try { localStorage.setItem(key, json); return true; } catch (e) { /* make room below */ }
  try {
    dropSavedPhotos();
    localStorage.setItem(key, json);
    return true;
  } catch (e) {
    console.warn("save failed", key, e.message);
    saveFailedHandler();
    return false;
  }
}

function saveProfile(p) {
  p.updated = new Date().toISOString();
  return persist(PROFILE_KEY, p);
}

// Best-effort locale -> currency-symbol guess, limited to the symbols the app actually
// supports (see SommAI.convertFromEUR's sym2code map). Falls back to € on any failure or
// unrecognized region, matching the app's original hardcoded default.
function guessCurrencySymbol() {
  try {
    const region = new Intl.Locale(navigator.language || "en-US").maximize().region;
    return { US: "$", GB: "£", IL: "₪" }[region] || "€";
  } catch (e) { return "€"; }
}

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    if (isObject(s) && typeof s.currency === "string") return s;
  } catch (e) { /* fall through */ }
  return { currency: guessCurrencySymbol() };
}

function saveSettings(s) { return persist(SETTINGS_KEY, s); }

// ---- Onboarding: apply quiz answers to a fresh profile ----
// What a hard no does to the palate numbers.
function applyNo(p, no) {
  if (no === "red" || no === "white" || no === "sparkling") p.types[no] = 0;
  if (no === "sweet") { p.types.dessert = 0; p.dims.sweet = Math.min(p.dims.sweet, .15); }
  if (no === "oak") p.dims.oak = Math.min(p.dims.oak, .2);
}

function buildProfileFromQuiz(answers) {
  const p = defaultProfile();
  for (const ans of answers) {
    const fxList = Array.isArray(ans) ? ans : [ans];
    for (const fx of fxList) {
      if (!fx) continue;
      if (fx.dims) for (const k in fx.dims) p.dims[k] = clamp01(p.dims[k] + fx.dims[k]);
      if (fx.types) for (const k in fx.types) p.types[k] = clamp01(p.types[k] + fx.types[k]);
      if (typeof fx.adventure === "number") p.adventure = clamp01(p.adventure + fx.adventure);
      if (fx.experience) p.experience = fx.experience;
      if (fx.budget) {
        p.budget.store = fx.budget.slice();
        p.budget.restaurant = [Math.round(fx.budget[0] * 2.5), Math.round(fx.budget[1] * 2.5)];
      }
      if (fx.no) {
        if (!p.nos.includes(fx.no)) p.nos.push(fx.no);
        applyNo(p, fx.no);
      }
    }
  }
  p.onboarded = true;
  return p;
}

// A retaken quiz is a new starting point, not a clean slate: the saved ratings are learned
// again on top of it, oldest first, then the new hard nos are applied. Name, journal, grapes
// and regions stay. Ratings older than the saved history no longer count towards the palate.
function retakeQuiz(p, answers) {
  const quiz = buildProfileFromQuiz(answers);
  const { experience, dims, types, adventure, budget, nos } = quiz;
  const next = { ...p, experience, dims, types, adventure, budget, nos, onboarded: true };
  const earlier = Math.max(0, p.ratingCount - p.history.length);
  p.history.slice().reverse().forEach((h, i) => learnPalate(next, h, h.rating, earlier + i));
  next.nos.forEach((no) => applyNo(next, no));
  return next;
}

// ---- Learning loop ----
// rating: "love" (+1) | "ok" (+0.25) | "no" (-1)
const RATING_VALUE = { love: 1, ok: 0.25, no: -1 };

// What one rating does to the palate numbers (dims and type affinity). `seen` is how many
// ratings came before it.
function learnPalate(p, wine, rating, seen) {
  const r = RATING_VALUE[rating] ?? 0;
  // Decaying learning rate: fast first impressions, stable veteran palate.
  const lr = 0.30 / (1 + seen * 0.08);

  if (wine.attrs) {
    for (const k of DIM_KEYS) {
      const a = wine.attrs[k];
      if (typeof a !== "number" || !(a >= 0 && a <= 1)) continue;
      if (r > 0) {
        p.dims[k] = clamp01(p.dims[k] + lr * r * (a - p.dims[k]));
      } else {
        // Disliked: push away from this wine's extremes only.
        const diff = a - p.dims[k];
        if (Math.abs(diff) > 0.15) p.dims[k] = clamp01(p.dims[k] - lr * 0.6 * diff);
      }
    }
  }
  if (TYPE_KEYS.includes(wine.type)) {
    p.types[wine.type] = clamp01(p.types[wine.type] + lr * r * 0.8);
  }
}

function learnFromRating(p, wine, rating, context) {
  const r = RATING_VALUE[rating] ?? 0;
  learnPalate(p, wine, rating, p.ratingCount);
  if (wine.grape) p.grapes[wine.grape] = (p.grapes[wine.grape] || 0) + r;
  if (wine.region) {
    const regionKey = String(wine.region).split(",")[0].trim();
    p.regions[regionKey] = (p.regions[regionKey] || 0) + r;
  }

  p.ratingCount += 1;
  p.history.unshift({
    ts: new Date().toISOString(),
    name: wine.name, region: wine.region || "", grape: wine.grape || "",
    type: wine.type || "", attrs: wine.attrs || null, price: wine.price || null,
    rating, context: context || "",
  });
  if (p.history.length > 200) p.history.length = 200;
  saveProfile(p);
  return p;
}

function confidencePct(p) {
  // Onboarding gives a base; each rating adds, saturating around 40 ratings.
  const base = p.onboarded ? 0.30 : 0;
  return Math.round(100 * clamp01(base + 0.70 * (1 - Math.exp(-p.ratingCount / 14))));
}

// ---- Local recommendation engine ----
function wineAllowed(p, w) {
  if (p.nos.includes(w.type)) return false;
  if (p.nos.includes("sweet") && w.attrs.sweet > 0.5) return false;
  if (p.nos.includes("oak") && w.attrs.oak > 0.6) return false;
  return true;
}

function paletteMatch(p, w) {
  // Weighted similarity between profile dims and wine attrs (0..1).
  const weights = { body: 1, sweet: 1.2, acid: .9, tannin: 1.1, fruit: .7, oak: .9 };
  let dist = 0, wsum = 0;
  for (const k of DIM_KEYS) {
    dist += weights[k] * Math.abs(p.dims[k] - w.attrs[k]);
    wsum += weights[k];
  }
  return 1 - dist / wsum;
}

function scoreWine(p, w, opts) {
  opts = opts || {};
  let score = paletteMatch(p, w) * 100;

  score += (p.types[w.type] ?? 0.3) * 22;
  if (w.grape && p.grapes[w.grape]) score += Math.max(-12, Math.min(12, p.grapes[w.grape] * 4));
  const regionKey = String(w.region || "").split(",")[0].trim();
  if (regionKey && p.regions[regionKey]) score += Math.max(-8, Math.min(8, p.regions[regionKey] * 3));

  // Budget fit (store band by default).
  // Both wine.price and quiz bands are EUR reference values — compare directly.
  const band = opts.budget || p.budget.store;
  const midEUR = (w.price[0] + w.price[1]) / 2;
  if (midEUR < band[0] * 0.6) score -= 6;
  else if (midEUR > band[1] * 1.4) score -= 25;
  else if (midEUR > band[1]) score -= 10;

  // Food pairing dominates when the user asked about food.
  if (opts.foodTags && opts.foodTags.length) {
    const hits = w.pairs.filter((t) => opts.foodTags.includes(t)).length;
    score += hits > 0 ? 24 + hits * 8 : -22;
  }

  // Adventure: novelty bonus for types/grapes the user hasn't rated
  const tried = p.history.some((h) => h.grape === w.grape);
  if (!tried) score += (p.adventure - 0.4) * 14;

  // Don't repeat a recent "no"
  const recentNo = p.history.slice(0, 20).some((h) => h.rating === "no" && h.name === w.name);
  if (recentNo) score -= 30;

  return score;
}

// Honest, displayable 0–100 fit independent of ranking boosts.
function matchPct(p, w) {
  const pct = paletteMatch(p, w) * 74 + (p.types[w.type] ?? 0.3) * 24;
  return Math.max(35, Math.min(98, Math.round(pct)));
}

function extractFoodTags(text) {
  const t = (text || "").toLowerCase();
  const tags = [];
  for (const tag in SOMM_DATA.FOOD_SYNONYMS) {
    if (SOMM_DATA.FOOD_SYNONYMS[tag].some((syn) => t.includes(syn))) tags.push(tag);
  }
  return tags;
}

function recommend(p, opts) {
  opts = opts || {};
  const pool = SOMM_DATA.WINES.filter((w) => wineAllowed(p, w));
  const scored = pool
    .map((w) => ({ wine: w, score: scoreWine(p, w, opts) }))
    .sort((a, b) => b.score - a.score);
  const n = opts.n || 3;
  // When the user asked about food, wines that actually pair come first —
  // palate-favorites only fill leftover slots.
  if (opts.foodTags && opts.foodTags.length) {
    const matches = scored.filter(({ wine }) => wine.pairs.some((t) => opts.foodTags.includes(t)));
    if (matches.length >= n) return matches.slice(0, n);
    const rest = scored.filter((s) => !matches.includes(s));
    return matches.concat(rest).slice(0, n);
  }
  return scored.slice(0, n);
}

// Profile summary string injected into Vera's system prompt.
function profileForPrompt(p) {
  const fav = (obj, min) => Object.entries(obj).filter(([, v]) => v >= (min ?? 1))
    .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k);
  const avoid = (obj) => Object.entries(obj).filter(([, v]) => v <= -1)
    .sort((a, b) => a[1] - b[1]).slice(0, 5).map(([k]) => k);
  const dimDesc = (k) => {
    const v = p.dims[k];
    return `${DIM_LABELS[k]}: ${v < 0.33 ? "low" : v < 0.66 ? "medium" : "high"} (${v.toFixed(2)})`;
  };
  const typePrefs = TYPE_KEYS.filter((t) => !p.nos.includes(t))
    .sort((a, b) => p.types[b] - p.types[a])
    .map((t) => `${TYPE_LABELS[t]} ${(p.types[t] * 100) | 0}%`).join(", ");
  const recent = p.history.slice(0, 8).map((h) =>
    `${h.name} (${h.region}) → ${h.rating === "love" ? "LOVED" : h.rating === "ok" ? "fine" : "DISLIKED"}`).join("; ");

  return [
    `Experience level: ${p.experience}. Profile confidence: ${confidencePct(p)}% (${p.ratingCount} wines rated).`,
    `Palate: ${DIM_KEYS.map(dimDesc).join(", ")}.`,
    `Type affinity: ${typePrefs}.`,
    `Adventurousness: ${p.adventure < 0.33 ? "low — prefers familiar wines" : p.adventure < 0.6 ? "moderate" : "high — loves discovering new things"}.`,
    // Explicitly EUR — these are the app's stored reference values. Unlabeled numbers here
    // made Vera read them in the user's display currency (a ₪ user's €12–25 became "₪12–25",
    // i.e. wines ~4x too cheap). The CURRENCY block in the system prompt gives Vera live FX
    // rates to convert with when speaking to the user.
    `Budget (EUR reference values — convert per the CURRENCY block when talking to the user): store €${p.budget.store[0]}–€${p.budget.store[1]}, restaurant €${p.budget.restaurant[0]}–€${p.budget.restaurant[1]} (per bottle).`,
    p.nos.length ? `HARD NOS (never recommend): ${p.nos.join(", ")}.` : "No hard restrictions.",
    fav(p.grapes).length ? `Loved grapes: ${fav(p.grapes).join(", ")}.` : "",
    avoid(p.grapes).length ? `Disliked grapes: ${avoid(p.grapes).join(", ")}.` : "",
    recent ? `Recent ratings: ${recent}.` : "No ratings yet — profile is from onboarding only.",
  ].filter(Boolean).join("\n");
}

const SommProfile = {
  DIM_KEYS, TYPE_KEYS, DIM_LABELS, TYPE_LABELS,
  loadProfile, saveProfile, loadSettings, saveSettings, onSaveFailed,
  defaultProfile, buildProfileFromQuiz, retakeQuiz, learnFromRating,
  confidencePct, recommend, extractFoodTags, profileForPrompt, wineAllowed, matchPct, scoreWine,
};
