// Somm — app shell: onboarding, tabs, chat, scan, profile.
"use strict";

const CHAT_KEY = "somm.chat.v1";
const LAST_SCANS_KEY = "somm.lastScans.v1";
const LAST_SCANS_MAX = 5;

const state = {
  profile: SommProfile.loadProfile(),
  settings: SommProfile.loadSettings(),
  tab: "tonight",
  chatMode: "chat",          // tonight | store | restaurant | chat
  chat: [],                  // [{role:"user"|"assistant", text, dataUrl?, cards?}]
  quizStep: 0,
  quizAnswers: [],
  pendingImage: null,        // {b64, mediaType, dataUrl, scanMode}
  busy: false,
  typingEl: null,            // the typing-dots bubble while a reply is pending, so re-renders keep it
  pendingQuestion: null,     // the question awaiting a reply; a new one may not be saved yet
  retryingId: null,          // the error bubble being retried; another copy may still have it saved
  scanAbortToken: 0,         // bumped whenever the user backs out of an in-flight scan (see
                              // runScanAnalysis/closeScanResultScreen) so a late-arriving
                              // result doesn't reopen a screen the user already left.
  scanLoadingTimer: null,    // interval id for the rotating sr-loading-sub reassurance text —
                              // see showScanResultScreen's loading branch.
};

const $ = (sel, el) => (el || document).querySelector(sel);
const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._timer);
  // longer messages stay up long enough to be read
  t._timer = setTimeout(() => t.classList.remove("show"), Math.max(2600, msg.length * 70));
}

// A saved list from storage, without any entry the screens couldn't draw.
function storedList(key, isValid) {
  try {
    const list = JSON.parse(localStorage.getItem(key));
    return Array.isArray(list) ? list.filter((i) => i && isValid(i)) : [];
  } catch (e) { return []; }
}
function loadChat() {
  state.chat = storedList(CHAT_KEY, (m) => typeof m.role === "string").map((m) => {
    const msg = { ...m, text: typeof m.text === "string" ? m.text : "", cards: undefined };
    if (!Array.isArray(m.cards)) return msg;
    // Ratings are stored by card position, so they move up with the cards if one is dropped.
    const kept = m.cards.map((c, i) => ({ card: SommAI.normalizeWineCard(c), done: m.rated && m.rated[i] }))
      .filter((k) => k.card);
    msg.cards = kept.map((k) => k.card);
    msg.rated = {};
    kept.forEach((k, i) => { if (k.done) msg.rated[i] = k.done; });
    return msg;
  });
}
function saveChat() {
  // Persist without heavy image data beyond the last 2 photos. Retry metadata (retryText/
  // retryImage) is intentionally dropped — it's only meaningful for the live in-memory
  // session; reloading the page loses the retry affordance, which is fine since the failed
  // request is stale by then anyway.
  const slim = state.chat.slice(-40).map((m, i, arr) => {
    const { retry, retryText, retryImage, ...rest } = m;
    if (m.dataUrl && i < arr.length - 4) return { ...rest, dataUrl: null };
    return rest;
  });
  try {
    localStorage.setItem(CHAT_KEY, JSON.stringify(slim));
  } catch (e) {
    // QuotaExceededError — strip ALL dataUrls except the two most recent, then retry once.
    // If it still fails, swallow silently so the chat UI always renders.
    try {
      const stripped = slim.map((m, i, arr) => {
        if (m.dataUrl && i < arr.length - 2) return { ...m, dataUrl: null };
        return m;
      });
      localStorage.setItem(CHAT_KEY, JSON.stringify(stripped));
    } catch (_) { /* storage full — UI still works, persistence skipped */ }
  }
}

// ============================== BOOT ==============================
// Catch-all visibility net for anything not already logged at its call site (see
// SommDB.logError call sites in scan/chat error handling above) — e.g. render-time
// exceptions in an onclick handler. Fire-and-forget, never blocks or alters behavior.
window.addEventListener("error", (e) => {
  SommDB.logError("client", "window.onerror", e.error || e.message);
});
window.addEventListener("unhandledrejection", (e) => {
  SommDB.logError("client", "unhandledrejection", e.reason);
});

document.addEventListener("DOMContentLoaded", async () => {
  // Delayed so it replaces the "Saved" toast of the action that failed to save.
  SommProfile.onSaveFailed(() => setTimeout(() => toast(
    "Couldn't save on this device (storage full or blocked). This change may be gone next time you open Somm."), 0));
  loadChat();
  restoreAfterUpdate();
  SommAI.initFxRates(); // non-blocking — rates cached for prompt injection
  window.addEventListener("online", () => SommAI.initFxRates());
  // Ratings made without a connection are sent once there is one again.
  SommDB.flushRatings();
  window.addEventListener("online", () => SommDB.flushRatings());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") SommDB.flushRatings();
  });
  if (!state.profile.onboarded) {
    showOnboarding();
  } else {
    showMain();
  }
  bindGlobal();
  bindBackButton();
  bindOtherCopies();
  bindAppUpdates();
});

// ============================== OTHER OPEN COPIES ==============================
// A browser tab and the installed app share storage but not memory. Take in what the other copy
// saves, or the next save here would write over its ratings, budget and chat.
function bindOtherCopies() {
  window.addEventListener("storage", (e) => {
    // Erased in the other copy: start over, so nothing held here gets written back.
    if (e.key === null || (e.key === PROFILE_KEY && e.newValue === null)) return location.reload();
    if (e.key === PROFILE_KEY) {
      const { name, ageConfirmed } = state.profile;
      state.profile = SommProfile.loadProfile();
      lastRating = null; // undoing now could also undo what the other copy changed
      if (!$("#screen-onboarding").hidden) {
        // Keep what was just entered here; redrawing would lose the quiz step.
        state.profile.name = name || state.profile.name;
        state.profile.ageConfirmed = ageConfirmed || state.profile.ageConfirmed;
        return;
      }
    } else if (e.key === SETTINGS_KEY) {
      state.settings = SommProfile.loadSettings();
    } else if (e.key === CHAT_KEY) {
      // "Tap to retry" lives only in memory (see saveChat): carry it over to the reloaded chat.
      const retries = new Map(state.chat.filter((m) => m.retry).map((m) => [m.id, m]));
      loadChat();
      state.chat = state.chat.map((m) => retries.get(m.id) || m);
      if (state.retryingId) state.chat = state.chat.filter((m) => m.id !== state.retryingId);
      // Keep a question still waiting for its reply, unless the other copy's save already has it.
      // Merging now means a save made here before the reply lands doesn't undo the other copy's.
      const q = state.pendingQuestion;
      if (q && !state.chat.some((m) => m.id === q.id)) state.chat.push(q);
    } else if (e.key !== LAST_SCANS_KEY) {
      return;
    }
    if (!$("#screen-main").hidden) switchTab(state.tab, true);
  });
}

// ============================== APP UPDATES ==============================
// The service worker serves the page from its cache, so the first open after a deploy runs the
// old version even once the new worker has taken over. Reload if the user hasn't done anything
// yet; otherwise offer a button, so typed text or a pending reply is never thrown away.
const AUTO_RELOAD_KEY = "somm.autoReloadAt";
const RESUME_KEY = "somm.resumeAfterUpdate";

// The reload onto a new version should come back to the tab and chat mode that were open, with
// any text typed but not yet sent.
function reloadForUpdate() {
  try {
    sessionStorage.setItem(RESUME_KEY, JSON.stringify({
      tab: state.tab, chatMode: state.chatMode,
      chatText: $("#chat-input").value, dishText: $("#tonight-food").value,
    }));
  } catch (e) { /* full or blocked: update anyway */ }
  location.reload();
}

// Read once: any later reload starts on the usual tab.
function restoreAfterUpdate() {
  try {
    const saved = sessionStorage.getItem(RESUME_KEY);
    if (!saved) return;
    sessionStorage.removeItem(RESUME_KEY);
    const { tab, chatMode, chatText, dishText } = JSON.parse(saved);
    if ($$(".nav-btn").some((b) => b.dataset.tab === tab)) state.tab = tab;
    if ($$(".mode-chip").some((c) => c.dataset.mode === chatMode)) state.chatMode = chatMode;
    // "" also covers a state saved by the previous version, which had no text fields.
    $("#chat-input").value = chatText || "";
    $("#tonight-food").value = dishText || "";
  } catch (e) { /* unreadable or blocked: start as usual */ }
}

function bindAppUpdates() {
  if (!("serviceWorker" in navigator)) return;
  const sw = navigator.serviceWorker;
  let controlled = !!sw.controller;
  let touched = false;
  ["pointerdown", "keydown", "input"].forEach((type) =>
    window.addEventListener(type, () => { touched = true; }, { capture: true, passive: true }));

  sw.addEventListener("controllerchange", async () => {
    // On a first visit the worker claims a page that is already current.
    if (!controlled) { controlled = true; return; }
    await SommDB.flushRatings(); // don't cut off a send halfway, which would repeat it
    // At most one automatic reload a minute, in case the server flips between two versions.
    let auto = false;
    try {
      const recent = Date.now() - Number(sessionStorage.getItem(AUTO_RELOAD_KEY)) < 60000;
      if (!touched && !recent) {
        sessionStorage.setItem(AUTO_RELOAD_KEY, String(Date.now()));
        auto = true;
      }
    } catch (e) { /* without the once-a-minute guard, leave it to the user */ }
    if (!auto) { $("#update-bar").hidden = false; return; }
    reloadForUpdate();
  });
  $("#update-now").addEventListener("click", () => { if (!veraIsBusy()) reloadForUpdate(); });
  $("#update-later").addEventListener("click", () => { $("#update-bar").hidden = true; });

  sw.register("/somm/sw.js").then((reg) => {
    // An installed app can stay open for days: look for a new version whenever it comes back.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") reg.update().catch(() => {});
    });
  }).catch((e) => console.warn("service worker:", e.message));
}

// ============================== ANDROID BACK BUTTON ==============================
// switchTab()/showScanResultScreen() toggle plain hidden flags with no History
// API integration, which on Android means the hardware/gesture back button exits the installed
// PWA entirely instead of closing an overlay or stepping back a tab. We push a history entry
// whenever an overlay opens (or a tab changes), and a single popstate listener below closes
// whatever's on top instead of letting the back gesture fall through to the browser/OS.
function bindBackButton() {
  window.addEventListener("popstate", () => {
    const st = history.state;
    if (!$("#src-modal").hidden && !(st && st.sommOverlay === "src")) {
      hideScanSourceChooser();
      return;
    }
    if (!$("#dlg-modal").hidden && !(st && st.sommOverlay === "dlg")) {
      hideDlg();
      const resolve = dlgResolve;
      dlgResolve = null;
      if (resolve) resolve(false);
      return;
    }
    if (!$("#screen-scan-result").hidden && !(st && st.sommOverlay === "scanresult")) {
      hideScanResultScreen();
      return;
    }
    if (st && st.sommTab && st.sommTab !== state.tab) {
      switchTab(st.sommTab, true);
      return;
    }
    // Closing an overlay with its own button replaces our pushed entry, leaving two identical
    // entries in a row. Landing on one that matches what's already on screen would make the back
    // press look ignored, so step past it.
    const resultOpen = !$("#screen-scan-result").hidden;
    if (st && (resultOpen ? st.sommOverlay === "scanresult" : st.sommTab === state.tab)) {
      history.back();
    }
  });
}

function bindGlobal() {
  $$(".nav-btn").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.tab)));
  $("#chat-form").addEventListener("submit", onChatSubmit);
  $("#scan-input").addEventListener("change", onScanFile);
  $("#scan-input-camera").addEventListener("change", onScanFile);
  $("#tonight-form").addEventListener("submit", onTonightSubmit);
  $("#btn-surprise").addEventListener("click", () => runTonight("surprise me", true));
  $("#btn-store-picks").addEventListener("click", runStorePicks);
  bindKeyboardHandler();
}

function bindKeyboardHandler() {
  // On Android, the software keyboard shrinks visualViewport but not window.
  // We use this to push the chat form above the keyboard.
  if (!window.visualViewport) return;
  const chatForm = $("#chat-form");
  const chatScroll = $("#chat-scroll");

  function onViewportResize() {
    if (state.tab !== "vera") return;
    const keyboardH = window.innerHeight - window.visualViewport.height - window.visualViewport.offsetTop;
    if (keyboardH > 100) {
      // Keyboard is open — lift form above it
      chatForm.style.paddingBottom = keyboardH + "px";
      setTimeout(() => scrollChat(), 50);
    } else {
      chatForm.style.paddingBottom = "";
    }
  }

  window.visualViewport.addEventListener("resize", onViewportResize);
  window.visualViewport.addEventListener("scroll", onViewportResize);
}

// ============================== ONBOARDING ==============================
function showOnboarding() {
  $("#screen-onboarding").hidden = false;
  $("#screen-main").hidden = true;
  state.quizStep = -1;
  state.quizAnswers = [];
  renderQuizStep();
}

function renderQuizStep() {
  const wrap = $("#quiz");
  const QUIZ = SOMM_DATA.QUIZ;

  if (state.quizStep === -1) {
    wrap.innerHTML = `
      <div class="onb-hero">
        <div class="onb-logo">Somm<span class="accent">.</span></div>
        <p class="onb-tag">Wine recs built around your palate</p>
        <div class="vera-intro">
          <div class="vera-avatar">V</div>
          <div class="vera-bubble">Hi, I'm <strong>Vera</strong> — your personal sommelier. A few quick questions and I'll start recommending wines that actually fit <em>your</em> taste — not just the crowd favourites. No wine knowledge needed.</div>
        </div>
        <!-- Prefilled for "Redo onboarding" returners — the field is optional, so without the
             prefill a returning user who skips it silently loses their name (and Vera stops
             greeting them by it), despite the redo-confirm promising their data is kept. Same
             logic pre-checks the age gate they already confirmed once. -->
        <input id="onb-name" class="input" type="text" placeholder="What should I call you? (optional)" maxlength="24" autocomplete="given-name" value="${esc(state.profile.name || "")}" />
        <label class="onb-agegate">
          <input type="checkbox" id="onb-agegate" ${state.profile.ageConfirmed ? "checked" : ""}>
          <span>I confirm I'm of legal drinking age in my country</span>
        </label>
        <button class="btn btn-primary btn-block" id="onb-start" ${state.profile.ageConfirmed ? "" : "disabled"}>Let's go</button>
        <p class="onb-legal"><a href="privacy.html" target="_blank" rel="noopener noreferrer">Privacy &amp; Terms</a></p>
      </div>`;
    $("#onb-agegate").addEventListener("change", (e) => {
      $("#onb-start").disabled = !e.target.checked;
    });
    $("#onb-start").addEventListener("click", () => {
      // Belt-and-suspenders: the button is disabled until checked, but don't rely on that
      // alone — Somm's entire purpose is alcohol recommendations, so this confirmation must
      // actually be recorded before onboarding proceeds.
      if (!$("#onb-agegate").checked) return;
      state.profile.name = $("#onb-name").value.trim();
      state.profile.ageConfirmed = true;
      state.quizStep = 0;
      renderQuizStep();
    });
    return;
  }

  if (state.quizStep >= QUIZ.length) { finishOnboarding(); return; }

  const q = QUIZ[state.quizStep];
  const dots = QUIZ.map((_, i) =>
    `<span class="dot ${i < state.quizStep ? "done" : i === state.quizStep ? "now" : ""}"></span>`).join("");

  wrap.innerHTML = `
    <div class="quiz-step">
      <div class="dots">${dots}</div>
      <h2 class="quiz-q">${esc(q.q)}</h2>
      <p class="quiz-sub">${esc(q.sub || "")}</p>
      <div class="quiz-opts">
        ${q.options.map((o, i) => `<button class="opt" data-i="${i}" aria-pressed="false">${esc(o.label)}</button>`).join("")}
      </div>
      ${q.multi ? `<button class="btn btn-primary btn-block" id="quiz-next" disabled>Continue</button>` : ""}
      ${state.quizStep > 0 ? `<button class="btn-ghost" id="quiz-back">← Back</button>` : ""}
    </div>`;

  // Seed from any previously-recorded answer for this step so tapping Back to an
  // already-answered multi-select question shows prior selections instead of blank —
  // otherwise users are forced to redo their picks blind every time they go back.
  const picked = new Set();
  if (q.multi) {
    const prevAnswer = state.quizAnswers[state.quizStep];
    if (Array.isArray(prevAnswer)) {
      q.options.forEach((o, i) => {
        if (prevAnswer.includes(o.fx)) picked.add(i);
      });
    }
  }
  $$(".opt", wrap).forEach((btn, i) => {
    if (picked.has(i)) { btn.classList.add("sel"); btn.setAttribute("aria-pressed", "true"); }
  });
  if (q.multi) $("#quiz-next").disabled = picked.size === 0;
  $$(".opt", wrap).forEach((btn) => btn.addEventListener("click", () => {
    const i = Number(btn.dataset.i);
    if (q.multi) {
      const isNone = !q.options[i].fx || !Object.keys(q.options[i].fx).length;
      if (isNone) {
        picked.clear();
        $$(".opt", wrap).forEach((b) => { b.classList.remove("sel"); b.setAttribute("aria-pressed", "false"); });
      } else {
        // deselect the "none" option if it was picked
        q.options.forEach((o, j) => {
          if (!o.fx || !Object.keys(o.fx).length) {
            picked.delete(j);
            const b = $$(".opt", wrap)[j];
            b.classList.remove("sel"); b.setAttribute("aria-pressed", "false");
          }
        });
      }
      if (picked.has(i)) { picked.delete(i); btn.classList.remove("sel"); btn.setAttribute("aria-pressed", "false"); }
      else { picked.add(i); btn.classList.add("sel"); btn.setAttribute("aria-pressed", "true"); }
      $("#quiz-next").disabled = picked.size === 0;
    } else {
      state.quizAnswers[state.quizStep] = q.options[i].fx;
      state.quizStep++;
      renderQuizStep();
    }
  }));
  if (q.multi) $("#quiz-next").addEventListener("click", () => {
    state.quizAnswers[state.quizStep] = Array.from(picked).map((i) => q.options[i].fx);
    state.quizStep++;
    renderQuizStep();
  });
  const back = $("#quiz-back");
  if (back) back.addEventListener("click", () => { state.quizStep--; renderQuizStep(); });
}

function finishOnboarding() {
  const name = state.profile.name;
  // Also the "Redo onboarding" path: what the ratings taught has to survive it, as that
  // dialog promises — see retakeQuiz.
  state.profile = SommProfile.retakeQuiz(state.profile, state.quizAnswers);
  SommProfile.saveProfile(state.profile);
  // An Undo from before would put the old palate back, and Tonight's cards were picked for it.
  lastRating = null;
  $("#tonight-results").innerHTML = "";

  const wrap = $("#quiz");
  const p = state.profile;
  const topType = SommProfile.TYPE_KEYS.slice().sort((a, b) => p.types[b] - p.types[a])[0];
  const recs = SommProfile.recommend(p, { n: 3 });
  wrap.innerHTML = `
    <div class="onb-hero">
      <div class="vera-intro">
        <div class="vera-avatar">V</div>
        <div class="vera-bubble">Got it${name ? ", " + esc(name) : ""}. Early read: you lean
        <strong>${esc(SommProfile.TYPE_LABELS[topType])}</strong>, ${p.dims.tannin > .55 ? "you can handle structure" : "smooth over grippy"},
        ${p.dims.sweet > .4 ? "with a soft spot for a touch of sweetness" : "and you like it dry"}.
        I'll sharpen this every time you rate a wine. Here's where I'd start:</div>
      </div>
      <div id="onb-recs"></div>
      <button class="btn btn-primary btn-block" id="onb-done">Open the app</button>
    </div>`;
  const recWrap = $("#onb-recs");
  recs.forEach(({ wine, score }) => recWrap.appendChild(wineCardEl(localCard(wine, score), "onboarding")));
  $("#onb-done").addEventListener("click", showMain);
}

// ============================== MAIN SHELL ==============================
function showMain() {
  $("#screen-onboarding").hidden = true;
  $("#screen-main").hidden = false;
  switchTab(state.tab || "tonight");
  // Tag the entry we start on, so backing out of the first tab switch returns here.
  history.replaceState({ sommTab: state.tab }, "");
}

// fromPopstate is true when this call is a reaction to the back button (see bindBackButton) —
// in that case the browser already moved the history pointer, so we must not push another entry.
function switchTab(tab, fromPopstate) {
  const changed = state.tab !== tab;
  state.tab = tab;
  $$(".nav-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
    if (b.dataset.tab === tab) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  $$(".tab").forEach((t) => { t.hidden = t.id !== "tab-" + tab; });
  if (tab === "you") renderYou();
  if (tab === "vera") { renderChat(); $("#chat-scroll").scrollTop = $("#chat-scroll").scrollHeight; }
  if (tab === "tonight") renderTonightGreeting();
  if (tab === "scan") renderScanRecent();
  if (changed && !fromPopstate) history.pushState({ sommTab: tab }, "");
}

// ============================== WINE CARDS ==============================
function localCard(wine) {
  // Convert EUR-based price endpoints to the user's display currency.
  const cur = SommAI.displayCurrency(state.settings.currency);
  const p0 = SommAI.convertFromEUR(wine.price[0], cur);
  const p1 = SommAI.convertFromEUR(wine.price[1], cur);
  return {
    name: wine.name, region: wine.region, grape: wine.grape, type: wine.type,
    price: `${cur}${p0}–${p1}`,
    match: SommProfile.matchPct(state.profile, wine),
    why: wine.desc, attrs: wine.attrs, _local: true,
  };
}

// Match percentages (whether computed locally by matchPct or estimated by the AI in scan/chat
// cards) are always a fit ESTIMATE against the user's profile, never a verified/guaranteed
// score — this makes that visible at the badge itself instead of relying on a caption users can
// miss, and spells it out even more plainly while the profile barely has any rating history to
// back it up (same "warming up" threshold used on the You tab's confidence ring).
function matchBadgeText(pct) {
  if (pct == null) return "";
  const p = esc(String(pct));
  const conf = SommProfile.confidencePct(state.profile);
  return conf < 40 ? `${p}% estimated match` : `~${p}% match`;
}

// Short mono tag for the card head's right slot — where this recommendation came from.
const CONTEXT_TAGS = { "tonight": "Tonight", "store list": "Store", "onboarding": "First pour" };
function contextTag(context) {
  if (!context) return "";
  if (CONTEXT_TAGS[context]) return CONTEXT_TAGS[context];
  if (String(context).startsWith("vera")) return "Vera";
  return String(context);
}

// Measurement-rail attribute scales (Body/Tannin/Fruit/Acidity) — the Atelier card's
// "spec sheet" element. Rendered only when the card carries a full attrs vector (local
// catalog cards always do; Vera's chat cards and scan picks usually do per the wine-card
// protocol, and gracefully omit otherwise).
function scalesHtml(attrs) {
  if (!attrs) return "";
  const rows = [["body", "Body"], ["tannin", "Tannin"], ["fruit", "Fruit"], ["acid", "Acidity"]]
    .filter(([k]) => typeof attrs[k] === "number");
  if (rows.length < 4) return "";
  return `<div class="scales">${rows.map(([k, label]) => {
    const v = Math.max(.05, Math.min(.95, attrs[k]));
    const word = attrs[k] >= .66 ? "High" : attrs[k] >= .33 ? "Med" : "Low";
    return `<div class="scale"><div class="scale-lab"><span>${label}</span><b>${word}</b></div>
      <div class="rail"><i></i><i></i><i></i><b style="left:${(v * 100).toFixed(0)}%"></b></div></div>`;
  }).join("")}</div>`;
}

// `memo` ({get, set}) remembers a card's rating for cards that get rebuilt — see msgEl.
function wineCardEl(card, context, memo) {
  const el = document.createElement("div");
  el.className = "wine-card";
  const conf = SommProfile.confidencePct(state.profile);
  // Same honesty split as the old badge: while the profile has little rating history,
  // say so at the number itself instead of implying precision.
  const cap = conf < 40 ? "Estimated match — profile warming up" : "Estimated match — your palate";
  const headLeft = [SommProfile.TYPE_LABELS[card.type] || card.type || "Wine", card.region].filter(Boolean).join(" — ");
  const sub = [card.grape, card.price ? `${card.price} · est.` : null].filter(Boolean).join(" · ");
  el.innerHTML = `
    <span class="wc-cm"></span>
    <div class="wc-inner">
      <div class="wc-head">
        <span class="microlabel">${esc(headLeft)}</span>
        <span class="microlabel ctx">${esc(contextTag(context))}</span>
      </div>
      <div class="wc-center">
        <div class="wc-name">${esc(card.name)}</div>
        ${sub ? `<div class="wc-sub num">${esc(sub)}</div>` : ""}
        ${card.match != null ? `
        <div class="rule-orn" aria-hidden="true"><span>◆</span></div>
        <div class="wc-match-big num" title="Estimated fit vs your taste profile — not a guarantee">${esc(String(Number(card.match) || 0))}<sup>%</sup></div>
        <div class="wc-cap">${esc(cap)}</div>` : ""}
      </div>
      ${card.why ? `<div class="wc-why">${esc(card.why)}</div>` : ""}
      ${card.pairing ? `<div class="wc-pair">🍽 ${esc(card.pairing)}</div>` : ""}
      <a class="wc-buy" href="https://www.wine-searcher.com/find/${encodeURIComponent(card.name)}" target="_blank" rel="noopener noreferrer" aria-label="Find online: ${esc(card.name)}">Find online →</a>
      ${scalesHtml(card.attrs)}
      <div class="wc-actions">${RATE_BUTTONS_HTML}</div>
    </div>`;
  bindRateButtons(el, {
    name: card.name, region: card.region, grape: card.grape, type: card.type,
    attrs: card.attrs, price: card.price,
  }, context, memo);
  return el;
}

const RATE_BUTTONS_HTML = `
      <button class="rate" data-r="love">♥ Loved it</button>
      <button class="rate" data-r="ok">Fine</button>
      <button class="rate" data-r="no">Not for me</button>`;

// Shared by wineCardEl and srPickCard. Rating trains the profile IMMEDIATELY
// (learnFromRating), so a mis-tap — or rating a wine the vision scan misidentified — would
// otherwise permanently teach Vera the wrong palate. Undo rolls the learned taste back and
// re-arms the buttons. Only the newest rating can be undone: rolling back an older one would
// also throw away everything rated since. Undo is not kept across reloads. Server-side: undo
// withdraws a rating that is still waiting to be sent; one already sent stays there.
let ratedSeq = 0; // unique ids tying each Undo button to its confirmation text
let lastRating = null; // { ts, before, queuedId }
// What learnFromRating changes. Name, budget etc. may have been edited since: leave them.
const LEARNED_KEYS = ["dims", "types", "grapes", "regions", "ratingCount", "history"];
// A rating's ts is also its history entry's. A retaken quiz clears lastRating.
const canUndo = (ts) => !!lastRating && lastRating.ts === ts &&
  !!state.profile.history[0] && state.profile.history[0].ts === ts;

function bindRateButtons(el, wine, context, memo) {
  // Every card has the same three buttons, so the group says which wine they rate.
  const group = $(".wc-actions", el);
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Rate " + (wine.name || "this wine"));
  // This card's rating, if the palate still holds it.
  const savedRating = () => {
    const saved = memo && memo.get();
    return saved && state.profile.history.some((h) => h.ts === saved.ts) ? saved : null;
  };
  const saved = savedRating();
  if (saved) return showRated(el, wine, context, saved, memo);
  $$(".rate", el).forEach((btn) => btn.addEventListener("click", () => {
    // The other open copy may have rated it since these buttons were drawn.
    const elsewhere = savedRating();
    if (elsewhere) {
      showRated(el, wine, context, elsewhere, memo);
      const note = $(".rated", el);
      note.setAttribute("tabindex", "-1");
      note.focus({ preventScroll: true });
      return toast("Already rated in your other window");
    }
    const rating = btn.dataset.r;
    const before = JSON.stringify(state.profile);
    SommProfile.learnFromRating(state.profile, wine, rating, context);
    const queuedId = SommDB.saveRating(wine, rating, context);
    SommDB.saveProfile(state.profile, state.settings);
    const done = { rating, ts: state.profile.history[0].ts };
    lastRating = { ts: done.ts, before, queuedId };
    if (memo) memo.set(done);
    $$(".rated-undo").forEach((b) => b.remove());
    showRated(el, wine, context, done, memo);
    // The tapped button is gone: move focus to Undo, which also reads the confirmation out.
    $(".rated-undo", el).focus({ preventScroll: true });
  }));
}

function showRated(el, wine, context, { rating, ts }, memo) {
  const actions = $(".wc-actions", el);
  const noteId = "rated-" + (++ratedSeq);
  actions.innerHTML = `<span class="rated" id="${noteId}">${
    rating === "love" ? "Noted — more like this ♥" : rating === "ok" ? "Noted." : "Got it — steering away."
  } <em>(profile ${SommProfile.confidencePct(state.profile)}%)</em></span>${
    canUndo(ts) ? `<button type="button" class="btn-ghost rated-undo" aria-describedby="${noteId}">Undo</button>` : ""
  }`;
  const undo = $(".rated-undo", actions);
  if (undo) undo.addEventListener("click", () => {
    if (!canUndo(ts)) { undo.remove(); return toast("That rating can't be undone any more"); }
    const before = JSON.parse(lastRating.before);
    LEARNED_KEYS.forEach((k) => { state.profile[k] = before[k]; });
    SommProfile.saveProfile(state.profile);
    SommDB.cancelRating(lastRating.queuedId);
    SommDB.saveProfile(state.profile, state.settings);
    lastRating = null;
    if (memo) memo.set(null);
    actions.innerHTML = RATE_BUTTONS_HTML;
    bindRateButtons(el, wine, context, memo);
    $(`.rate[data-r="${rating}"]`, el).focus({ preventScroll: true });
    toast("Rating undone");
  });
}

// ============================== TONIGHT ==============================
function renderTonightGreeting() {
  const p = state.profile;
  const h = new Date().getHours();
  const part = h < 12 ? "morning" : h < 18 ? "afternoon" : "evening";
  // The question matches the time of day — "what's on the table tonight?" read oddly at
  // 9 AM next to "Good morning" (the meal being planned is dinner, but the phrasing
  // shouldn't fight the greeting).
  const q = h < 12 ? "What's cooking later?" : h < 18 ? "What's for dinner tonight?" : "What's on the table tonight?";
  $("#tonight-greet").textContent =
    `Good ${part}${p.name ? ", " + p.name : ""}. ${q}`;

  // Daily pour: keep the screen alive before the first search.
  const wrap = $("#tonight-results");
  if (!wrap.childElementCount) {
    const pool = SOMM_DATA.WINES.filter((w) => SommProfile.wineAllowed(p, w));
    if (pool.length) {
      const day = Math.floor(Date.now() / 86400000);
      // Rotate across a wide slice of the ranked pool, not just the top handful — narrowing
      // to a small top-N means daily-active users cycle back to the same wines within a
      // week or two even though the underlying pool is much bigger. 21 gives a 3-week cycle
      // (or the whole pool, if it's smaller) while still favoring better matches over the
      // long tail.
      const ranked = pool.map((w) => ({ w, m: SommProfile.matchPct(p, w) }))
        .sort((a, b) => b.m - a.m).slice(0, Math.min(21, pool.length));
      const pick = ranked[day % ranked.length].w;
      const intro = document.createElement("div");
      intro.className = "vera-line";
      intro.innerHTML = `<div class="vera-avatar sm">V</div><div class="vera-bubble">Today's pour, if you're not cooking anything in particular:</div>`;
      wrap.appendChild(intro);
      wrap.appendChild(wineCardEl(localCard(pick), "daily pour"));
    }
  }
}

function onTonightSubmit(e) {
  e.preventDefault();
  const text = $("#tonight-food").value.trim();
  if (!text) return;
  runTonight(text, false);
}

function runTonight(text, surprise) {
  const wrap = $("#tonight-results");
  const tags = surprise ? [] : SommProfile.extractFoodTags(text);
  const recs = SommProfile.recommend(state.profile, {
    n: 3, foodTags: tags, budget: state.profile.budget.store,
    fxRates: SommAI.getFxRates(), currency: state.settings.currency,
  });
  wrap.innerHTML = "";

  const intro = document.createElement("div");
  intro.className = "vera-line";
  intro.innerHTML = `<div class="vera-avatar sm">V</div><div class="vera-bubble">${
    surprise ? "Off the cuff — three I'd open for you tonight:" :
    tags.length ? `For <strong>${esc(text)}</strong> — here's what I'd pour:` :
    `I don't recognize the dish, so I matched these to your palate. For sharper pairing, ask me in chat:`}</div>`;
  wrap.appendChild(intro);

  recs.forEach(({ wine, score }) => wrap.appendChild(wineCardEl(localCard(wine, score), "tonight: " + text)));

  const ask = document.createElement("button");
  ask.className = "btn btn-outline btn-block";
  ask.textContent = "Ask Vera to go deeper →";
  ask.addEventListener("click", () => {
    if (veraIsBusy()) return switchTab("vera"); // show the reply that's still coming
    state.chatMode = "tonight";
    switchTab("vera");
    sendToVera(surprise ? "Surprise me — what should I open tonight?" : `Tonight I'm having: ${text}. What should I open, and why?`);
  });
  wrap.appendChild(ask);
}

function runStorePicks() {
  const wrap = $("#tonight-results");
  wrap.innerHTML = "";
  const recs = SommProfile.recommend(state.profile, {
    n: 3, budget: state.profile.budget.store,
    fxRates: SommAI.getFxRates(), currency: state.settings.currency,
  });
  // budget.store holds EUR reference values — convert before pairing with the user's currency
  // symbol. Raw numbers next to "₪" showed an Israeli user "₪12–25" for a €12–25 band (~4x off).
  const cur = SommAI.displayCurrency(state.settings.currency);
  const bLo = SommAI.convertFromEUR(state.profile.budget.store[0], cur);
  const bHi = SommAI.convertFromEUR(state.profile.budget.store[1], cur);
  const intro = document.createElement("div");
  intro.className = "vera-line";
  intro.innerHTML = `<div class="vera-avatar sm">V</div><div class="vera-bubble">Your shopping shortlist — styles to grab in your budget (${cur}${bLo}–${bHi}):</div>`;
  wrap.appendChild(intro);
  recs.forEach(({ wine, score }) => wrap.appendChild(wineCardEl(localCard(wine, score), "store list")));

  const ask = document.createElement("button");
  ask.className = "btn btn-outline btn-block";
  ask.textContent = "Ask Vera to go deeper →";
  ask.addEventListener("click", () => {
    if (veraIsBusy()) return switchTab("vera"); // show the reply that's still coming
    state.chatMode = "store";
    switchTab("vera");
    sendToVera(`Shopping list — my budget is ${cur}${bLo}–${bHi}. Which of these styles should I prioritise and why?`);
  });
  wrap.appendChild(ask);
}

// ============================== SCAN ==============================
function scanWith(mode) {
  state.pendingScanMode = mode;
  openScanSourceChooser();
}

// ---- Scan source chooser (camera vs gallery) ----
// capture="environment" jumps straight to the camera on phones but hides the gallery; omitting
// it (the state since commit 381331a) does the reverse on many Android browsers — the picker
// opens with no camera path at all, which killed the flagship in-aisle/at-table use case.
// Only offering BOTH explicitly covers every browser: two hidden inputs (one per source, see
// index.html) behind this lightweight on-brand chooser. Same overlay/card/history-stack
// patterns as dlg-modal so the Android back gesture closes it instead of exiting the PWA.
let srcPrevFocus = null;

function openScanSourceChooser() {
  const modal = $("#src-modal");
  srcPrevFocus = document.activeElement;
  modal.hidden = false;
  history.pushState({ sommOverlay: "src" }, "");
  $("#src-camera").focus();
}

// Raw hide — used by the popstate handler (browser already moved past our pushed entry) and by
// closeScanSourceChooser(). Mirrors hideDlg()'s focus-restore behavior.
function hideScanSourceChooser() {
  const modal = $("#src-modal");
  if (modal.hidden) return;
  modal.hidden = true;
  if (srcPrevFocus && typeof srcPrevFocus.focus === "function") srcPrevFocus.focus();
  srcPrevFocus = null;
}

// UI-triggered close (Cancel, backdrop, Escape, or picking a source).
function closeScanSourceChooser() {
  if ($("#src-modal").hidden) return;
  hideScanSourceChooser();
  if (history.state && history.state.sommOverlay === "src") {
    history.replaceState({ sommTab: state.tab }, "");
  }
}

async function onScanFile(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const img = await SommAI.prepareImage(file);
    const mode = state.pendingScanMode || "bottle";
    img.scanMode = mode;
    await runScanAnalysis(img, mode);
  } catch (err) {
    toast(err.message || "Couldn't process that photo");
  }
}

async function runScanAnalysis(img, mode) {
  // Snapshot the abort token for this run — if the user backs out of the loading screen before
  // this resolves (see the loading-screen back button below), state.scanAbortToken changes and
  // we drop the result on the floor instead of yanking them back into a screen they left.
  const myToken = ++state.scanAbortToken;
  showScanResultScreen(img, mode, null); // loading state immediately
  try {
    await SommAI.ensureFxRates(); // waits only when there are no rates at all
    const system = SommAI.buildScanSystemPrompt(state.profile, mode, state.settings.currency);
    const userText = {
      bottle: "Analyze this bottle for me.",
      shelf: "Analyze this wine shelf and recommend the best bottles for my taste.",
      list: "Analyze this wine list — what should I order and what's the best value?",
      menu: "Analyze this menu and suggest what wine styles to pair with the dishes.",
    }[mode] || "Analyze this photo.";
    const messages = [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: img.mediaType, data: img.b64 } },
        { type: "text", text: userText },
      ],
    }];
    const res = await SommAI.callAI({
      // 3500, not 2000: a 5-pick shelf scan with all the verbose per-pick fields can exceed
      // 2000 output tokens, truncating the JSON mid-stream — the closing tag never arrived,
      // parse failed, and the user got an error blaming their photo after a 20s wait.
      // Backend hard-caps at 4096 regardless.
      messages, system, provider: "claude", model: "claude-opus-4-8", maxTokens: 3500,
    });
    const result = SommAI.parseScanResult(res.text);
    if (!result) {
      // Distinguish "response was cut off" (our budget, not their photo) from a genuine
      // can't-structure failure — blaming the user's photo for a truncation is a trust hit.
      throw new Error(res.stopReason === "max_tokens"
        ? "That photo had a lot going on and Vera ran out of room. Try a tighter shot with fewer bottles in frame."
        : "Vera couldn't structure the analysis. Try a clearer photo or use chat.");
    }
    if (myToken !== state.scanAbortToken) return; // user backed out — let it resolve quietly
    // a result with nothing to pick isn't worth pushing a useful one out of "Recent scans"
    const scanTs = result.picks.length ? saveLastScan(img, mode, result) : null;
    showScanResultScreen(img, mode, result, scanTs);
  } catch (err) {
    SommDB.logError("client", `scan:${mode}`, err);
    if (myToken !== state.scanAbortToken) return;
    // ai.js's timeout copy says "tap to try again" — accurate in chat (the bubble is tappable),
    // misleading here where the retry affordance is a real button on the error screen instead.
    const msg = (err.message || "Analysis failed — try again.").replace(/\s*—\s*tap to try again\.?$/i, ".");
    showScanResultScreen(img, mode, { error: msg });
  }
}

// Mode-specific rotation of reassurance sub-lines for the scan loading screen — same idea as
// requestVeraReply's THINKING_MSGS for chat, but scan's Opus vision call routinely runs 10-25s
// (vs. chat's near-instant-then-typing), so this keeps rotating on an interval the whole wait
// instead of swapping in once. First line doubles as the immediate (0s) sub-line so there's no
// flash of "Analyzing…" before it.
const SCAN_LOADING_MSGS = {
  bottle: [
    "Reading the label, checking your profile fit…",
    "Cross-referencing the vintage and region…",
    "Comparing to what you've loved before…",
    "Almost there — double-checking the details…",
  ],
  shelf: [
    "Scanning bottles, matching to your palate…",
    "Weighing each bottle against your taste…",
    "Narrowing down the best picks on the shelf…",
    "Almost there — ranking your top matches…",
  ],
  list: [
    "Finding the best value picks for you…",
    "Comparing prices against what's actually good…",
    "Matching the list to your palate…",
    "Almost there — picking the standouts…",
  ],
  menu: [
    "Planning your perfect pairing…",
    "Reading the dishes, thinking through pairings…",
    "Matching wine styles to your meal…",
    "Almost there — finalizing pairings…",
  ],
};

function loadLastScans() {
  // normalized on the way out too: scans saved by older builds may be badly shaped
  return storedList(LAST_SCANS_KEY, (s) => !!s.result)
    .map((s) => ({ ...s, result: SommAI.normalizeScanResult(s.result) }))
    .filter((s) => s.result);
}

// Persist completed (non-error) scan results so closing the scan-result screen or backgrounding
// the PWA doesn't silently discard the picks and shelf-position wayfinding — exactly the moment
// a user standing in a store aisle wants to recheck what Vera recommended, without re-shooting
// the photo. Mirrors saveChat's slimming pattern: only the most recent couple of entries keep
// their full image, the rest drop it, so this can't blow the localStorage quota.
function saveLastScan(img, mode, result) {
  const entry = { mode, result, dataUrl: img.dataUrl, ts: Date.now() };
  writeLastScans([entry, ...loadLastScans()].slice(0, LAST_SCANS_MAX));
  return entry.ts;
}

function writeLastScans(list) {
  const slim = list.map((s, i) => (i < 2 ? s : { ...s, dataUrl: null }));
  try {
    localStorage.setItem(LAST_SCANS_KEY, JSON.stringify(slim));
  } catch (e) {
    // QuotaExceededError — keep only the newest entry's image, then retry once. If it still
    // fails, swallow silently so the scan UI still works, same fallback shape as saveChat.
    try {
      const stripped = slim.map((s, i) => (i === 0 ? s : { ...s, dataUrl: null }));
      localStorage.setItem(LAST_SCANS_KEY, JSON.stringify(stripped));
    } catch (_) { /* storage full — persistence skipped, UI still works */ }
  }
}

// A pick's rating is kept on its saved scan, so re-opening it from "Recent scans" doesn't offer
// the buttons again (and teach the palate the same wine twice). Same memo shape as chat cards.
function scanRatingMemo(scanTs, i) {
  const find = (list) => list.find((s) => s.ts === scanTs);
  return {
    get: () => {
      const scan = find(loadLastScans());
      return scan && scan.rated && scan.rated[i];
    },
    set: (done) => {
      const list = loadLastScans();
      const scan = find(list);
      if (!scan) return;
      scan.rated = { ...scan.rated, [i]: done };
      writeLastScans(list);
    },
  };
}

const SCAN_MODE_ICON = { bottle: "🍾", shelf: "🛒", list: "📜", menu: "🍽️" };
const SCAN_MODE_LABEL = { bottle: "Bottle", shelf: "Shelf Scan", list: "Wine List", menu: "Food Menu" };

// "Return to your last scan" strip on the Scan tab's ready screen — lets a user re-open Vera's
// picks (and shelf-position wayfinding) from a recent scan without re-shooting the photo, e.g.
// after accidentally backing out or backgrounding the PWA mid-aisle.
function renderScanRecent() {
  const wrap = $("#scan-recent");
  if (!wrap) return;
  const scans = loadLastScans();
  if (!scans.length) { wrap.innerHTML = ""; return; }
  wrap.innerHTML = `
    <p class="scan-recent-head">Recent scans</p>
    <div class="scan-recent-list">
      ${scans.map((s, i) => `
        <button class="scan-recent-item" data-i="${i}">
          ${s.dataUrl ? `<img src="${s.dataUrl}" alt="">` : `<span class="scan-recent-ico">${SCAN_MODE_ICON[s.mode] || "🍷"}</span>`}
          <span class="scan-recent-meta">
            <strong>${esc(SCAN_MODE_LABEL[s.mode] || "Scan")}</strong>
            <span>${esc(new Date(s.ts).toLocaleDateString(undefined, { month: "short", day: "numeric" }))}</span>
          </span>
        </button>`).join("")}
    </div>`;
  $$(".scan-recent-item", wrap).forEach((btn) => btn.addEventListener("click", () => {
    const s = scans[Number(btn.dataset.i)];
    showScanResultScreen({ dataUrl: s.dataUrl || "" }, s.mode, s.result, s.ts);
  }));
}

let srPrevFocus = null; // element to return focus to when the result screen closes

// The result screen is re-rendered in place, which destroys whatever was focused inside it.
// Moving focus to the new content keeps keyboard users on the screen and gets the outcome read out.
function focusScanResult(el) {
  if (el !== $("#screen-scan-result")) el.setAttribute("tabindex", "-1");
  el.focus({ preventScroll: true });
}

function showScanResultScreen(img, mode, result, scanTs) {
  const screen = $("#screen-scan-result");
  const modeLabel = { bottle: "Bottle", shelf: "Shelf Scan", list: "Wine List", menu: "Food Menu" }[mode] || "Scan";
  // This screen is re-rendered in place across loading -> result/error, so only push a history
  // entry on the transition INTO the screen, not on every re-render — otherwise each loading ->
  // result swap would stack a redundant entry.
  const wasHidden = screen.hidden;
  if (wasHidden) srPrevFocus = document.activeElement;
  screen.hidden = false;
  $("#screen-main").inert = true; // keeps Tab and screen readers off the page underneath
  if (wasHidden) history.pushState({ sommOverlay: "scanresult" }, "");

  // Any previous loading rotation is no longer relevant once we re-render (whether that's a
  // fresh loading state, a result, or an error) — avoid leaking an interval that keeps firing
  // against a screen that's moved on.
  if (state.scanLoadingTimer) {
    clearInterval(state.scanLoadingTimer);
    state.scanLoadingTimer = null;
  }

  if (!result) {
    const loadMsgs = SCAN_LOADING_MSGS[mode] || ["Analyzing…"];
    screen.innerHTML = `
      <div class="sr-loading">
        <div class="sr-topbar">
          <button class="sr-back" id="sr-back">← Back</button>
          <span class="sr-mode-tag">${esc(modeLabel)}</span>
        </div>
        <img src="${img.dataUrl}" class="sr-photo" alt="Scanning">
        <div class="sr-loading-msg">
          <div class="vera-avatar">V</div>
          <div>
            <div class="sr-loading-title">Vera is looking…</div>
            <div class="sr-loading-sub" id="sr-loading-sub">${esc(loadMsgs[0])}</div>
          </div>
        </div>
        <div class="sr-spinner"></div>
      </div>`;
    // Rotate the reassurance line every 4s so a long wait (Opus vision routinely takes 10-25s)
    // doesn't read as a hung spinner — same reassurance pattern as chat's THINKING_MSGS, just
    // kept going for as long as the loading screen is up instead of swapping in once.
    let loadIdx = 0;
    state.scanLoadingTimer = setInterval(() => {
      loadIdx = (loadIdx + 1) % loadMsgs.length;
      const sub = $("#sr-loading-sub");
      if (sub) sub.textContent = loadMsgs[loadIdx];
    }, 4000);
    // Scanned the wrong thing? Bail without waiting out the analysis (up to 90s, see ai.js). The in-flight
    // fetch itself isn't aborted (no AbortController plumbed through SommAI.callAI), but
    // runScanAnalysis checks scanAbortToken before acting on the result, so it resolves
    // quietly in the background instead of yanking the user back into this screen.
    $("#sr-back").addEventListener("click", closeScanResultScreen);
    focusScanResult(screen);
    return;
  }

  if (result.error) {
    screen.innerHTML = `
      <div class="sr-wrap">
        <div class="sr-topbar">
          <button class="sr-back" id="sr-back">← Back</button>
          <span class="sr-mode-tag">${esc(modeLabel)}</span>
        </div>
        <img src="${img.dataUrl}" class="sr-photo" alt="">
        <div class="sr-body">
          <div class="sr-error">
            <div class="vera-avatar">V</div>
            <div>
              <p>${esc(result.error)}</p>
              ${img.b64 ? `<button class="btn btn-primary" style="margin-top:10px" id="sr-retry">Try again</button>` : ""}
              <button class="btn btn-outline" style="margin-top:10px" id="sr-chat-fb">Try in chat instead →</button>
              <button class="btn btn-ghost" style="margin-top:10px" id="sr-feedback-fb">Something off? Tell Vera</button>
            </div>
          </div>
        </div>
      </div>`;
    $("#sr-back").addEventListener("click", closeScanResultScreen);
    // Retry with the SAME photo — the whole point of scan mode is not re-shooting while standing
    // in an aisle. Only offered when the full image is still in memory (img.b64; entries
    // re-opened from "Recent scans" only keep a display dataUrl) and when the error isn't a
    // budget wall, where retrying would just hit the same wall.
    const retryBtn = $("#sr-retry");
    if (retryBtn) retryBtn.addEventListener("click", () => runScanAnalysis(img, mode));
    $("#sr-chat-fb").addEventListener("click", () => openScanInChat(img, mode));
    $("#sr-feedback-fb").addEventListener("click", async () => {
      const msg = await sommPrompt("What went wrong? (a couple of words is plenty)",
        { placeholder: "e.g. wrong vintage, bad match…", value: SommDB.getDraft("scan") });
      if (!msg) return;
      const fbResult = await SommDB.saveFeedback(msg, `scan-error:${mode}`, "scan");
      toast(fbResult.ok ? "Thanks — got it ✓" : "Couldn't send that. Your note is saved: tap “Something off?” to try again.");
    });
    focusScanResult($(".sr-error p", screen));
    return;
  }

  const picks = result.picks || [];
  const picksHeading = { bottle: "The verdict", menu: "Wine pairings", list: "Best picks", shelf: "Grab these" }[mode] || "Your picks";

  screen.innerHTML = `
    <div class="sr-wrap">
      <div class="sr-topbar">
        <button class="sr-back" id="sr-back">← Back</button>
        <span class="sr-mode-tag">${esc(modeLabel)}</span>
      </div>
      ${img.dataUrl ? `<img src="${img.dataUrl}" class="sr-photo" alt="Your scan">` : ""}
      <div class="sr-body">
        <div class="sr-summary">
          <div class="vera-avatar sm">V</div>
          <div class="vera-bubble">${esc(result.summary || "Here's what I found.")}</div>
        </div>
        ${picks.length ? `<h3 class="sr-picks-head">${esc(picksHeading)}</h3>` : ""}
        <div id="sr-picks-list"></div>
        ${!picks.length && img.b64 ? `<button class="btn btn-primary btn-block" style="margin-bottom:10px" id="sr-retry">Try again</button>` : ""}
        <button class="btn btn-outline btn-block" id="sr-chat-cta">Ask Vera for more →</button>
      </div>
    </div>`;

  const picksWrap = $("#sr-picks-list");
  picks.forEach((pick, i) => picksWrap.appendChild(srPickCard(pick, mode, scanRatingMemo(scanTs, i))));

  $("#sr-back").addEventListener("click", closeScanResultScreen);
  const retryEmpty = $("#sr-retry");
  if (retryEmpty) retryEmpty.addEventListener("click", () => runScanAnalysis(img, mode));
  $("#sr-chat-cta").addEventListener("click", () => openScanInChat(img, mode, picks[0]));
  focusScanResult($(".sr-summary", screen));
}

function srPickCard(pick, context, memo) {
  const el = document.createElement("div");
  // Same proof-frame as wineCardEl — one card language app-wide (crop marks, hairlines,
  // mono annotations); scan picks just carry extra rows (position, price verdict).
  el.className = "wine-card";
  const pvLower = (pick.price_verdict || "").toLowerCase();
  const priceClass = pvLower.includes("great") ? "sr-price-great" : pvLower.includes("overpriced") ? "sr-price-bad" : "sr-price-ok";
  const rank = Number(pick.rank) || 0;
  const headLeft = [
    rank ? `Pick ${String(rank).padStart(2, "0")}` : null,
    [SommProfile.TYPE_LABELS[pick.type] || pick.type, pick.region].filter(Boolean).join(" — "),
  ].filter(Boolean).join(" · ");
  const sub = [pick.grape, pick.vintage, pick.label_price].filter(Boolean).join(" · ");

  el.innerHTML = `
    <span class="wc-cm"></span>
    <div class="wc-inner">
      <div class="wc-head">
        <span class="microlabel">${esc(headLeft)}</span>
        <span class="microlabel" style="color: var(--claret); flex: 0 0 auto;" title="Estimated fit vs your taste profile — not a guarantee">${matchBadgeText(pick.match)}</span>
      </div>
      <div class="wc-center" style="padding-bottom: 6px;">
        <div class="wc-name" style="font-size: 1.25rem;">${esc(pick.name)}</div>
        ${sub ? `<div class="wc-sub num">${esc(sub)}</div>` : ""}
      </div>
      ${pick.shelf_position ? `<div class="sr-position"><span class="pos-label num">${esc(pick.shelf_position)}</span></div>` : ""}
      ${pick.match_reason ? `<div class="sr-why">✓ ${esc(pick.match_reason)}</div>` : ""}
      ${pick.price_verdict ? `<div class="sr-price-row"><span class="sr-price ${priceClass}" title="AI estimate from training knowledge — not a live price lookup">Est.: ${esc(pick.price_verdict)}</span><span class="sr-price-caveat" title="AI estimate from training knowledge — not a live price lookup">not a live price check</span></div>` : ""}
      ${pick.market_price_note ? `<div class="sr-market-note" title="AI estimate from training knowledge — not a live price lookup">Est. — ${esc(pick.market_price_note)}</div>` : ""}
      ${pick.pairing ? `<div class="wc-pair">🍽 ${esc(pick.pairing)}</div>` : ""}
      <a class="wc-buy" href="https://www.wine-searcher.com/find/${encodeURIComponent(pick.name)}" target="_blank" rel="noopener noreferrer" aria-label="Find online: ${esc(pick.name)}">Find online →</a>
      <div class="wc-actions">${RATE_BUTTONS_HTML}</div>
    </div>`;

  bindRateButtons(el, { name: pick.name, region: pick.region, grape: pick.grape, type: pick.type, attrs: pick.attrs, price: pick.label_price }, context, memo);
  return el;
}

function hideScanResultScreen() {
  state.scanAbortToken++; // invalidate any scan still in flight — see runScanAnalysis. Bumped
                           // here (not just in closeScanResultScreen) so this also covers the
                           // Android hardware/gesture back button, which calls this directly.
  if (state.scanLoadingTimer) {
    clearInterval(state.scanLoadingTimer);
    state.scanLoadingTimer = null;
  }
  $("#screen-scan-result").hidden = true;
  $("#screen-main").inert = false;
  // fromPopstate=true here too — this is just restoring the tab underneath the overlay, not a
  // real navigation, so it must not push another history entry (see switchTab/bindBackButton).
  switchTab("scan", true);
  // A "Recent scans" button is rebuilt by switchTab, so fall back to the first scan tile.
  const back = srPrevFocus && srPrevFocus.isConnected && srPrevFocus !== document.body ? srPrevFocus : $(".scan-tile");
  back.focus({ preventScroll: true });
  srPrevFocus = null;
}

// UI-triggered close (back button in the screen, "try in chat" fallback, etc.) — as opposed to
// hideScanResultScreen(), which is also called directly by the popstate handler once the
// browser has already moved past the pushed "scanresult" history entry. Here we still own that
// entry, so we replace it (not push a new one) to keep the stack from growing on repeated opens.
function closeScanResultScreen() {
  if ($("#screen-scan-result").hidden) return;
  hideScanResultScreen(); // also bumps scanAbortToken — see its comment
  if (history.state && history.state.sommOverlay === "scanresult") {
    history.replaceState({ sommTab: state.tab }, "");
  }
}

function openScanInChat(img, mode, topPick) {
  if (veraIsBusy()) return; // stay on the result so it isn't lost
  closeScanResultScreen();
  const image = SommAI.imageForChat(img, mode);
  state.pendingImage = image;
  state.chatMode = { bottle: "store", shelf: "store", list: "restaurant", menu: "restaurant" }[mode] || "chat";
  switchTab("vera");
  const msg = topPick
    ? `Let's go deeper on ${topPick.name} — what else should I know?`
    : { bottle: "Here's a bottle — what is it, and is it for me?", shelf: "Here's the shelf. What should I grab?", list: "Here's the wine list. What should I order?", menu: "Here's the menu. What wine do I pair?" }[mode];
  // The generic openers ("Here's the shelf") make no sense once the photo is gone.
  if (image || topPick) sendToVera(msg, image);
}

// ============================== VERA CHAT ==============================
function chatStarters() {
  const cur = SommAI.displayCurrency(state.settings.currency);
  const under = Math.round(SommAI.convertFromEUR(20, cur) / 5) * 5; // about €20
  const p = state.profile;
  const prefersRed = (p.types.red || 0) >= (p.types.white || 0);
  return prefersRed ? [
    "What should I open with pasta tonight?",
    `Find me a Malbec under ${cur}${under}`,
    "Surprise me — I trust you",
    "What red pairs with lamb?",
  ] : [
    "What should I open with fish tonight?",
    `Find me a crisp white under ${cur}${under}`,
    "Surprise me — I trust you",
    "What white pairs with seafood?",
  ];
}

function renderChat() {
  const wrap = $("#chat-scroll");
  wrap.innerHTML = "";
  if (!state.chat.length) {
    const hello = document.createElement("div");
    hello.className = "msg assistant";
    hello.innerHTML = `<div class="vera-avatar sm">V</div><div class="bubble">Hey${state.profile.name ? " " + esc(state.profile.name) : ""}. Ask me anything about wine — what to open, what to buy, what to order. Or snap a photo from the Scan tab.</div>`;
    wrap.appendChild(hello);

    // Conversation starter chips — profile-aware (red vs white skew)
    const starters = document.createElement("div");
    starters.className = "chat-starters";
    chatStarters().forEach((prompt) => {
      const btn = document.createElement("button");
      btn.className = "chat-starter-btn";
      btn.textContent = prompt;
      btn.addEventListener("click", () => {
        starters.remove();
        sendToVera(prompt);
      });
      starters.appendChild(btn);
    });
    wrap.appendChild(starters);
  }
  state.chat.forEach((m) => wrap.appendChild(msgEl(m)));
  if (state.typingEl) wrap.appendChild(state.typingEl);
  // mode chips
  $$(".mode-chip").forEach((c) => {
    const isActive = c.dataset.mode === state.chatMode;
    c.classList.toggle("active", isActive);
    c.setAttribute("aria-pressed", String(isActive));
    c.onclick = () => {
      if (state.chatMode === c.dataset.mode) return;
      state.chatMode = c.dataset.mode;
      // The chips silently changed Vera's framing with zero acknowledgment — first-time users
      // couldn't tell anything happened and ignored one of the app's better features.
      toast(MODE_CHANGE_NOTE[state.chatMode] || "Mode changed");
      renderChat();
      scrollChat();
    };
  });
}

const MODE_CHANGE_NOTE = {
  tonight: "Home mode — pairing what's on tonight's table",
  store: "Store mode — shelf picks in your budget",
  restaurant: "Restaurant mode — list navigation & value calls",
  chat: "Anything goes — ask away",
};

// Feeds the visually-hidden #chat-live region (see index.html) so screen readers hear ONLY the
// newest reply — aria-live on #chat-scroll itself made every renderChat() rebuild re-announce
// the entire conversation.
function announceForScreenReader(text) {
  const live = $("#chat-live");
  if (live) live.textContent = String(text || "").slice(0, 400);
}

function msgEl(m) {
  const el = document.createElement("div");
  el.className = "msg " + m.role;
  const inner = document.createElement("div");
  inner.className = "bubble";
  if (m.dataUrl) {
    const im = document.createElement("img");
    im.src = m.dataUrl;
    im.className = "msg-photo";
    im.alt = "Your photo";
    inner.appendChild(im);
  }
  if (m.text) {
    const t = document.createElement("div");
    t.innerHTML = esc(m.text).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>");
    inner.appendChild(t);
  }
  if (m.role === "assistant") {
    const av = document.createElement("div");
    av.className = "vera-avatar sm";
    av.textContent = "V";
    el.appendChild(av);
  }
  el.appendChild(inner);
  if (m.retry) {
    // Timed-out and unsent requests get a real retry affordance instead of a dead-end error bubble —
    // tapping it resends the exact request that failed (see retryVeraMessage).
    el.classList.add("msg-retry");
    // A real button for keyboard and screen readers; the whole bubble stays tappable.
    const again = document.createElement("button");
    again.type = "button";
    again.className = "retry-btn";
    again.innerHTML = `<span aria-hidden="true">↻</span> Tap to retry`;
    inner.appendChild(again);
    inner.addEventListener("click", (e) => {
      retryVeraMessage(m);
      // Keyboard activation (detail 0) just removed the focused button: stay in the chat.
      if (e.detail === 0 && !inner.isConnected) $("#chat-scroll").focus({ preventScroll: true });
    });
  }
  if (m.cards && m.cards.length) {
    const cardWrap = document.createElement("div");
    cardWrap.className = "msg-cards";
    // Kept on the message, not the card: cards are sent back to the model as they are.
    m.cards.forEach((c, i) => cardWrap.appendChild(wineCardEl(c, "vera/" + state.chatMode, {
      get: () => m.rated && m.rated[i],
      set: (done) => { m.rated = { ...m.rated, [i]: done }; saveChat(); },
    })));
    el.appendChild(cardWrap);
  }
  return el;
}

// One reply at a time: anything that would start a second request checks this first.
function veraIsBusy() {
  if (state.busy) toast("Vera's still answering — try again in a moment");
  return state.busy;
}

function onChatSubmit(e) {
  e.preventDefault();
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text || state.busy) return;
  input.value = "";
  sendToVera(text);
}

// Re-sends the exact request behind a failed reply — removes the dead error
// bubble and re-runs the request with the same text/image, without duplicating the user's
// original message bubble (it's already in state.chat from the first attempt).
function retryVeraMessage(failedMsg) {
  if (veraIsBusy()) return;
  const idx = state.chat.indexOf(failedMsg);
  if (idx !== -1) state.chat.splice(idx, 1);
  state.retryingId = failedMsg.id;
  renderChat();
  // Retrying an older failure must send the chat as it stood then, ending on that question.
  requestVeraReply(failedMsg.retryText, failedMsg.retryImage, idx === -1 ? undefined : idx);
}

async function sendToVera(text, image) {
  if (state.busy) return;
  // the id lets a chat reloaded from another copy's save be checked for this question
  const userMsg = { id: Date.now() + Math.random(), role: "user", text, dataUrl: image ? image.dataUrl : null };
  state.chat.push(userMsg);
  SommDB.saveMessage("user", text, state.chatMode);
  renderChat();
  scrollChat();
  await requestVeraReply(text, image);
}

// Does the actual AI call + typing indicator + error handling. Split out from sendToVera so
// retryVeraMessage can re-run just this part without re-pushing the user's message.
async function requestVeraReply(text, image, upTo) {
  // Capture BEFORE disabling the input below — refocusing unconditionally in `finally`
  // re-opened the software keyboard over the reply the user is about to read, even when the
  // message came from a starter chip or scan handoff where they never touched the keyboard.
  const inputWasFocused = document.activeElement === $("#chat-input");
  const mode = state.chatMode; // the user may switch chips before the reply lands
  const asked = state.chat[(upTo === undefined ? state.chat.length : upTo) - 1];
  state.pendingQuestion = asked && asked.id ? asked : null;
  const typing = document.createElement("div");
  typing.className = "msg assistant typing";
  typing.innerHTML = `<div class="vera-avatar sm">V</div><div class="bubble"><span class="tdot"></span><span class="tdot"></span><span class="tdot"></span></div>`;
  $("#chat-scroll").appendChild(typing);
  state.typingEl = typing;
  scrollChat();
  state.busy = true;
  $("#chat-input").disabled = true;
  $("#chat-form").querySelector("button[type=submit]").disabled = true;

  // After 4 s, show a reassuring note so users don't think it's broken.
  const THINKING_MSGS = [
    "Checking your palate profile…",
    "Almost there — Vera thinks carefully…",
    "Pulling from the cellar…",
  ];
  let thinkIdx = 0;
  const thinkTimer = setTimeout(() => {
    const bubble = typing.querySelector(".bubble");
    if (bubble) {
      bubble.innerHTML = `<span class="tdot"></span><span class="tdot"></span><span class="tdot"></span> <span class="typing-note">${esc(THINKING_MSGS[thinkIdx])}</span>`;
      thinkIdx = (thinkIdx + 1) % THINKING_MSGS.length;
    }
  }, 4000);

  try {
    const apiMessages = SommAI.historyForModel(
      state.chat.slice(0, upTo), image, image ? scanModeNote(image.scanMode) : "");

    const system = SommAI.buildSystemPrompt(state.profile, mode, state.settings.currency);
    // Vision needs Opus; plain-text chat turns run on the cheaper Sonnet tier — same
    // approach for both abuse-cost control and everyday margin, since most chat turns
    // never touch an image. See backend/server.js for the matching per-day token budget.
    const res = await SommAI.callAI({
      messages: apiMessages,
      system,
      provider: "claude",
      model: image ? "claude-opus-4-8" : "claude-sonnet-5",
      maxTokens: 1500,
    });
    const parsed = SommAI.parseWineCards(res.text);
    const { cards } = parsed;
    // A reply that was nothing but a cut-off card would otherwise render as an empty bubble.
    const prose = parsed.prose || (cards.length ? "" : "I got cut off mid-pour — ask me again?");
    state.chat.push({ role: "assistant", text: prose, cards });
    SommDB.saveMessage("assistant", prose, mode, cards);
    announceForScreenReader(prose);
  } catch (err) {
    // "Tap to retry" for timeouts and dropped connections (flagged in ai.js). Rate and budget
    // limits get none: resending straight away would just hit the same wall.
    const canRetry = !!err.retryable;
    SommDB.logError("client", `chat:${mode}`, err);
    state.chat.push({
      id: Date.now() + Math.random(),
      role: "assistant",
      text: `⚠️ ${err.message}`,
      retry: canRetry ? true : null,
      retryText: canRetry ? text : null,
      retryImage: canRetry ? image : null,
    });
    announceForScreenReader(err.message);
  } finally {
    clearTimeout(thinkTimer);
    $("#chat-input").disabled = false;
    $("#chat-form").querySelector("button[type=submit]").disabled = false;
    if (inputWasFocused) $("#chat-input").focus();
    state.busy = false;
    state.typingEl = null;
    // If another copy's turns landed in between, put the question back next to its reply.
    const q = state.pendingQuestion;
    const at = q ? state.chat.findIndex((m) => m.id === q.id) : -1;
    if (at !== -1) state.chat.splice(-1, 0, ...state.chat.splice(at, 1));
    state.pendingQuestion = null;
    state.retryingId = null;
    saveChat();
    renderChat();
    scrollChat();
  }
}

function scanModeNote(mode) {
  return {
    bottle: "[The user snapped a single BOTTLE photo.]",
    shelf: "[The user snapped a STORE SHELF photo.]",
    list: "[The user snapped a RESTAURANT WINE LIST photo.]",
    menu: "[The user snapped a FOOD MENU photo.]",
  }[mode] || "";
}

function scrollChat() {
  const s = $("#chat-scroll");
  s.scrollTop = s.scrollHeight;
}

// ============================== YOU (profile + settings) ==============================
// The journal says the rating in words too: the coloured dot alone told some users nothing.
const RATING_WORDS = { love: "Loved", ok: "Fine", no: "Not for me" };

function renderYou() {
  const p = state.profile;
  const cur = SommAI.displayCurrency(state.settings.currency);
  const wrap = $("#you-content");
  const conf = SommProfile.confidencePct(p);
  const dimBars = SommProfile.DIM_KEYS.map((k) => `
    <div class="bar-row">
      <span class="bar-label">${SommProfile.DIM_LABELS[k]}</span>
      <div class="bar"><div class="bar-fill" style="width:${Math.round(p.dims[k] * 100)}%"></div></div>
      <span class="bar-val">${p.dims[k] < .33 ? "Low" : p.dims[k] < .66 ? "Med" : "High"}</span>
    </div>`).join("");

  const typeChips = SommProfile.TYPE_KEYS.map((t) => {
    const off = p.nos.includes(t);
    return `<span class="type-chip ${off ? "off" : ""}" style="--w:${p.types[t]}">${SommProfile.TYPE_LABELS[t]} ${off ? `<span aria-hidden="true">✕</span><span class="visually-hidden">excluded</span>` : Math.round(p.types[t] * 100) + "%"}</span>`;
  }).join("");

  const lovedGrapes = Object.entries(p.grapes).filter(([, v]) => v >= 1).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const journal = p.history.slice(0, 25).map((h) => `
    <div class="j-row">
      <span class="j-dot ${h.rating}"></span>
      <div class="j-main">
        <div class="j-name">${esc(h.name)}</div>
        <div class="j-meta">${esc([RATING_WORDS[h.rating], h.grape, h.region].filter(Boolean).join(" · "))}</div>
      </div>
      <span class="j-date">${new Date(h.ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>
    </div>`).join("");

  const authSection = `<p class="privacy-note">No account needed. Your chat and taste profile are saved on this device; what Vera needs to answer is sent with each question. Ratings you send are stored under a random ID and can be deleted below. Feedback and automatic error reports are kept.</p>`;

  wrap.innerHTML = authSection + `
    <div class="you-head">
      <div class="you-conf-ring" style="--pct:${conf}">
        <span class="you-conf-num">${conf}%</span>
      </div>
      <div>
        <h2>${esc(p.name || "Your palate")}</h2>
        <p class="muted">${p.ratingCount} wines rated · profile ${conf < 40 ? "warming up" : conf < 70 ? "taking shape" : "sharp"}</p>
      </div>
    </div>

    <section class="panel">
      <h3>Palate</h3>
      ${dimBars}
      <div class="type-chips">${typeChips}</div>
      ${lovedGrapes.length ? `<p class="muted">Loves: ${lovedGrapes.map(([g]) => esc(g.replace(/_/g, " "))).join(", ")}</p>` : ""}
      ${p.nos.length ? `<p class="muted">Hard nos: ${p.nos.map(esc).join(", ")}</p>` : ""}
    </section>

    <section class="panel">
      <h3>Budget <span class="muted">(per bottle, in ${esc(cur)})</span></h3>
      ${cur === state.settings.currency ? "" : `<p class="muted small">No ${esc(state.settings.currency)} exchange rate yet, so these are in euros. Go online, then reopen this tab.</p>`}
      <div class="budget-row"><label id="b-store-label">Store</label>
        <input type="number" id="b-store-min" value="${SommAI.convertFromEUR(p.budget.store[0], cur)}" min="1" aria-label="Store budget minimum" aria-describedby="b-store-label"> –
        <input type="number" id="b-store-max" value="${SommAI.convertFromEUR(p.budget.store[1], cur)}" min="1" aria-label="Store budget maximum" aria-describedby="b-store-label">
      </div>
      <div class="budget-row"><label id="b-rest-label">Restaurant</label>
        <input type="number" id="b-rest-min" value="${SommAI.convertFromEUR(p.budget.restaurant[0], cur)}" min="1" aria-label="Restaurant budget minimum" aria-describedby="b-rest-label"> –
        <input type="number" id="b-rest-max" value="${SommAI.convertFromEUR(p.budget.restaurant[1], cur)}" min="1" aria-label="Restaurant budget maximum" aria-describedby="b-rest-label">
      </div>
      <button class="btn btn-outline" id="b-save">Save budget</button>
    </section>

    <section class="panel">
      <h3>Journal</h3>
      ${journal || `<p class="muted">No wines rated yet. Every rating makes me smarter about you.</p>`}
    </section>

    <section class="panel">
      <h3>Settings</h3>
      <label class="field-label">Currency</label>
      <select id="set-currency" class="input" aria-label="Currency">
        ${[["€", "Euro"], ["$", "US Dollar"], ["£", "British Pound"], ["₪", "Israeli Shekel"]]
          .map(([c, name]) => `<option value="${c}" ${state.settings.currency === c ? "selected" : ""}>${c} ${name}</option>`).join("")}
      </select>
      <button class="btn btn-primary" id="set-save">Save settings</button>
      <p class="muted small" style="margin-top: 12px;">✓ Vera AI powered by Claude (via secure backend)</p>
      <p class="muted small">No API keys needed — just chat and scan. All requests are private.</p>
      <p class="muted small">Free during beta — we'll tell you before anything changes.</p>
    </section>

    <section class="panel">
      <h3>Something off?</h3>
      <p class="muted small">Beta bug, bad rec, missing feature — tell us and we'll see it.</p>
      <button class="btn btn-outline" id="you-feedback-btn" aria-controls="you-feedback-form">Tell Vera →</button>
      <div id="you-feedback-form" hidden style="margin-top: 10px;">
        <textarea id="you-feedback-text" class="input" aria-label="Your feedback" rows="3" maxlength="2000" placeholder="What happened, or what would make this better?"></textarea>
        <button class="btn btn-primary" id="you-feedback-send" style="margin-top: 8px;">Send feedback</button>
      </div>
    </section>

    <section class="panel danger-zone">
      <button class="btn-ghost" id="p-export">Export profile</button>
      <button class="btn-ghost" id="p-redo">Redo onboarding</button>
      <button class="btn-ghost danger" id="p-delete-cloud">Delete my server data</button>
      <button class="btn-ghost danger" id="p-reset">Reset everything</button>
      <a class="btn-ghost" href="privacy.html" target="_blank" rel="noopener noreferrer" style="display:block">Privacy &amp; Terms</a>
    </section>`;

  $("#b-save").addEventListener("click", () => {
    // Inputs are edited in the currency they were rendered in (`cur`, labeled above); the engine
    // and quiz bands are EUR reference values, so convert back on save. Also silently swap
    // inverted ranges (min > max) rather than saving a band no wine can match.
    const band = (id, stored, defaults) => {
      const boxes = [$(`#b-${id}-min`), $(`#b-${id}-max`)];
      // An untouched box keeps its stored value: converting the rounded figure back would drift.
      const [a, b] = boxes.map((el, i) => el.value === el.defaultValue ? stored[i]
        : SommAI.convertToEUR(Number(el.value), cur) || defaults[i]);
      const out = a > b ? [b, a] : [a, b];
      boxes.forEach((el, i) => { el.value = el.defaultValue = String(SommAI.convertFromEUR(out[i], cur)); });
      return out;
    };
    p.budget.store = band("store", p.budget.store, [1, 25]);
    p.budget.restaurant = band("rest", p.budget.restaurant, [1, 65]);
    SommProfile.saveProfile(p);
    toast("Budget saved");
  });
  $("#set-save").addEventListener("click", () => {
    state.settings.currency = $("#set-currency").value;
    SommProfile.saveSettings(state.settings);
    renderYou(); // the budget panel follows the new currency
    toast("Settings saved");
  });
  // This tab is rebuilt on every visit, so an unsent note comes back from its draft.
  const fbText = $("#you-feedback-text");
  fbText.value = SommDB.getDraft("you");
  const showForm = (show) => {
    $("#you-feedback-form").hidden = !show;
    $("#you-feedback-btn").setAttribute("aria-expanded", String(show));
  };
  showForm(!!fbText.value);
  fbText.addEventListener("input", () => SommDB.setDraft("you", fbText.value));
  $("#you-feedback-btn").addEventListener("click", () => {
    const show = $("#you-feedback-form").hidden;
    showForm(show);
    if (show) $("#you-feedback-text").focus();
  });
  $("#you-feedback-send").addEventListener("click", async () => {
    const text = $("#you-feedback-text").value.trim();
    if (!text) return;
    const btn = $("#you-feedback-send");
    btn.disabled = true;
    btn.textContent = "Sending…";
    const result = await SommDB.saveFeedback(text, "you-tab", "you");
    btn.disabled = false;
    btn.textContent = "Send feedback";
    if (result.ok) {
      // Look the form up again: the tab may have been rebuilt while this was sending.
      if (!SommDB.getDraft("you")) {
        $("#you-feedback-text").value = "";
        $("#you-feedback-form").hidden = true;
        $("#you-feedback-btn").setAttribute("aria-expanded", "false");
      }
      toast("Thanks — got it ✓");
    } else {
      toast("Couldn't send that. Your note is saved, so you can try again later.");
    }
  });
  $("#p-export").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify({ profile: p, settings: state.settings }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "somm-profile.json";
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $("#p-redo").addEventListener("click", async () => {
    if (await sommConfirm("Redo the onboarding quiz? This resets your quiz-based taste dimensions and budget — your journal, ratings and everything Vera has learned from them are kept.", { confirmLabel: "Redo quiz" })) {
      state.profile.onboarded = false;
      showOnboarding();
    }
  });
  $("#p-reset").addEventListener("click", async () => {
    if (await sommConfirm("Erase profile, journal, chat and settings on this device?", { confirmLabel: "Erase everything", danger: true })) {
      clearAllLocalData();
      location.reload();
    }
  });

  const deleteBtn = $("#p-delete-cloud");
  if (deleteBtn) deleteBtn.addEventListener("click", async () => {
    const ok = await sommConfirm("Permanently delete the ratings this device has sent to our servers? Any still waiting to be sent are discarded. Your local profile and chat are not affected.", { confirmLabel: "Delete", danger: true });
    if (!ok) return;
    deleteBtn.disabled = true;
    deleteBtn.textContent = "Deleting…";
    const result = await SommDB.deleteMyData();
    deleteBtn.disabled = false;
    deleteBtn.textContent = "Delete my server data";
    toast(result.ok ? "Server data deleted ✓" : "Couldn't delete: " + (result.error || "unknown error"));
  });
}

// Both destructive flows above must clear EVERY somm.* key, not just profile/chat/settings —
// LAST_SCANS_KEY holds actual photo dataUrls, and leaving those behind after "Erase everything"
// contradicts both the reset promise and the Scan tab's "photos are not stored" copy.
// Enumerating localStorage (rather than listing keys) means a future somm.* key can't be
// forgotten here again.
function clearAllLocalData() {
  const doomed = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith("somm.")) doomed.push(k);
  }
  doomed.forEach((k) => localStorage.removeItem(k));
}

// ============================== GENERIC DIALOG ==============================
// On-brand replacement for window.confirm()/window.prompt() — the rest of the app (auth modal,
// You-tab feedback) uses custom-styled components with a focus trap, so a sudden unstyled OS
// dialog (no app branding, especially jarring in an installed PWA) read as an unfinished
// corner. Single reusable dialog backing both sommConfirm() and sommPrompt() below.
let dlgPrevFocus = null; // element to return focus to when the dialog closes
let dlgResolve = null;   // resolves the promise returned by sommConfirm/sommPrompt

function openDlg({ message, isPrompt, placeholder, value, confirmLabel, cancelLabel, danger }) {
  return new Promise((resolve) => {
    dlgResolve = resolve;
    const modal = $("#dlg-modal");
    dlgPrevFocus = document.activeElement;
    $("#dlg-message").textContent = message;
    const input = $("#dlg-input");
    $("#dlg-input-wrap").hidden = !isPrompt;
    input.value = value || "";
    input.placeholder = placeholder || "";
    const confirmBtn = $("#dlg-confirm");
    confirmBtn.textContent = confirmLabel || (isPrompt ? "Send" : "OK");
    confirmBtn.classList.toggle("danger", !!danger);
    $("#dlg-cancel").textContent = cancelLabel || "Cancel";
    modal.hidden = false;
    history.pushState({ sommOverlay: "dlg" }, "");
    (isPrompt ? input : confirmBtn).focus();
  });
}

// Raw hide — used both by popstate (browser already moved past our pushed entry) and by
// closeDlg() below. Restores focus on close.
function hideDlg() {
  const modal = $("#dlg-modal");
  if (modal.hidden) return;
  modal.hidden = true;
  if (dlgPrevFocus && typeof dlgPrevFocus.focus === "function") dlgPrevFocus.focus();
  dlgPrevFocus = null;
}

// UI-triggered close (Cancel, backdrop, Escape, OK/Send). `result` is `false`/`null` for a
// cancel, or `true`/the trimmed input string for a confirm — resolves whichever promise
// sommConfirm/sommPrompt handed back to the caller.
function closeDlg(result) {
  if ($("#dlg-modal").hidden) return;
  hideDlg();
  if (history.state && history.state.sommOverlay === "dlg") {
    // The dialog can be opened ON TOP of the scan-result error screen (the "Something off?
    // Tell Vera" fallback) — if that screen is still open underneath, the replaced entry must
    // stay tagged as the scan-result overlay, so back still closes it in one step.
    const under = $("#screen-scan-result").hidden ? { sommTab: state.tab } : { sommOverlay: "scanresult" };
    history.replaceState(under, "");
  }
  const resolve = dlgResolve;
  dlgResolve = null;
  if (resolve) resolve(result);
}

// Promise<boolean> — replacement for `confirm(message)`.
function sommConfirm(message, opts) {
  return openDlg({ message, isPrompt: false, ...opts });
}

// Promise<string|null> — replacement for `prompt(message)`. Resolves the trimmed input string
// on submit, or null on cancel/Escape/backdrop (never an empty string — same as openDlg's
// "empty submit does nothing" guard on the confirm button).
function sommPrompt(message, opts) {
  return openDlg({ message, isPrompt: true, ...opts }).then((v) => (v === false ? null : v));
}

document.addEventListener("DOMContentLoaded", () => {
  // Scan source chooser — closing BEFORE .click() matters: some Android browsers suppress the
  // file/camera picker if a modal grabs focus at the same moment it opens.
  $("#src-camera").addEventListener("click", () => { closeScanSourceChooser(); $("#scan-input-camera").click(); });
  $("#src-gallery").addEventListener("click", () => { closeScanSourceChooser(); $("#scan-input").click(); });
  $("#src-cancel").addEventListener("click", () => closeScanSourceChooser());
  $("#src-close").addEventListener("click", () => closeScanSourceChooser());
  // Must stay registered before the two dialog key handlers: they close their dialog on Escape,
  // and this one would then see it hidden and close the result screen with the same key press.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !$("#src-modal").hidden || !$("#dlg-modal").hidden) return;
    closeScanResultScreen();
  });
  document.addEventListener("keydown", (e) => {
    if ($("#src-modal").hidden) return;
    if (e.key === "Escape") { closeScanSourceChooser(); return; }
    if (e.key !== "Tab") return;
    const focusable = focusableEls($("#src-modal .dlg-card"));
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  $("#dlg-cancel").addEventListener("click", () => closeDlg(false));
  $("#dlg-close").addEventListener("click", () => closeDlg(false));
  $("#dlg-confirm").addEventListener("click", () => {
    const isPrompt = !$("#dlg-input-wrap").hidden;
    if (isPrompt) {
      const val = $("#dlg-input").value.trim();
      if (!val) return; // same as native prompt() — empty submit does nothing
      closeDlg(val);
    } else {
      closeDlg(true);
    }
  });
  document.addEventListener("keydown", (e) => {
    if ($("#dlg-modal").hidden) return;
    if (e.key === "Escape") { closeDlg(false); return; }
    if (e.key !== "Tab") return;
    // Scoped under #dlg-modal — a bare $(".dlg-card") would grab #src-modal's card instead,
    // since that modal shares the class and appears earlier in the DOM.
    const focusable = focusableEls($("#dlg-modal .dlg-card"));
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
});

// ============================== FOCUS HELPERS ==============================
// Focusable elements within container, in DOM/tab order — used by the dialog focus traps.
function focusableEls(container) {
  return $$('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', container)
    .filter((el) => !el.hidden && el.offsetParent !== null);
}

