// Two open copies of the app (browser tab + installed app) share storage but not memory. These
// run app.js twice over one fake storage, with the screen stubbed out, and check that neither
// copy loses or doubles what the other saved.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadFiles } = require("./loadModule");

const CHAT = "somm.chat.v1";
const PROFILE = "somm.profile.v1";
const CARD = { name: "Test Red", type: "red", region: "Rioja", attrs: { body: 0.5 } };

function fakeElement() {
  const children = {};
  return {
    hidden: false, value: "", disabled: false, innerHTML: "", textContent: "",
    appendChild() {}, focus() {},
    querySelector: (sel) => (children[sel] = children[sel] || fakeElement()),
  };
}

// One storage, any number of open copies. As in a browser, a change is announced to every copy
// except the one that made it.
function makeDevice() {
  const store = new Map();
  const copies = [];
  const sentRatings = []; // what any copy queued for the server

  function open() {
    const copy = { reloads: 0 };
    const listeners = {};
    const announce = (key, newValue) => copies.filter((c) => c !== copy)
      .forEach((c) => c.hear({ key, newValue }));
    copy.hear = (event) => (listeners.storage || []).forEach((fn) => fn(event));

    const storage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); announce(k, String(v)); },
      removeItem: (k) => { if (store.delete(k)) announce(k, null); },
    };
    const page = fakeElement();
    const onReady = [];
    const { state, SommAI, SommProfile, sandbox: app } = loadFiles(
      ["data.js", "profile.js", "ai.js", "app.js"], {
        localStorage: storage,
        window: {
          location: { hostname: "test" },
          addEventListener: (type, fn) => (listeners[type] = listeners[type] || []).push(fn),
        },
        document: {
          addEventListener: (type, fn) => { if (type === "DOMContentLoaded") onReady.push(fn); },
          createElement: fakeElement, activeElement: null, querySelector: page.querySelector,
        },
        location: { reload: () => { copy.reloads++; } },
        SommDB: {
          saveMessage() {}, logError() {}, flushRatings() {}, saveProfile() {},
          saveRating: (wine) => { sentRatings.push(wine.name); },
        },
      });

    // Drawing and the rest of the start-up are not under test.
    const redrawn = [];
    app.renderChat = app.scrollChat = app.announceForScreenReader = app.toast = () => {};
    app.switchTab = (tab) => redrawn.push(tab);
    app.showOnboarding = app.showMain = app.restoreAfterUpdate = () => {};
    app.bindGlobal = app.bindBackButton = app.bindAppUpdates = () => {};
    SommAI.initFxRates = () => {};
    page.querySelector("#screen-onboarding").hidden = true;
    onReady[0](); // app.js's boot handler; the later one only wires up dialogs
    copies.push(copy);

    // An AI call stays pending until the test answers or drops it.
    const ai = {};
    SommAI.callAI = (request) => new Promise((resolve, reject) => {
      ai.sent = request.messages;
      ai.answer = (text) => resolve({ text });
      ai.drop = () => reject(Object.assign(new Error("dropped"), { retryable: true }));
    });

    return Object.assign(copy, {
      state, SommProfile, app, storage, page, ai, redrawn,
      // Sends a message. Call reply() or drop() once the other copy has done its part.
      ask(text) {
        const done = app.sendToVera(text);
        const { answer, drop } = ai;
        return {
          reply: (replyText) => { answer(replyText); return done; },
          drop: () => { drop(); return done; },
        };
      },
      // What tapping a rating button on a chat card saves (see msgEl).
      rateFirstCard() {
        state.chat[0].rated = { 0: { rating: "love", ts: 1 } };
        app.saveChat();
      },
      // As a string: arrays from the app's sandbox never deepEqual arrays made here.
      texts: () => state.chat.map((m) => m.text).join(" | "),
    });
  }

  return {
    open,
    sentRatings,
    set: (key, value) => store.set(key, JSON.stringify(value)),
    get: (key) => (store.has(key) ? JSON.parse(store.get(key)) : null),
  };
}

// Two copies opened on the same saved chat: one reply holding a wine card.
function twoCopies() {
  const device = makeDevice();
  device.set(CHAT, [{ role: "assistant", text: "card msg", cards: [CARD] }]);
  const a = device.open(), b = device.open();
  const saved = () => device.get(CHAT).map((m) => m.text).join(" | ");
  const rating = () => (device.get(CHAT)[0].rated || {})[0]?.rating;
  return { device, a, b, saved, rating };
}

const BOTH_TURNS = "card msg | fast q | fast reply | slow q | slow reply";

test("a message sent in one copy shows up in the other", async () => {
  const { a, b } = twoCopies();
  await b.ask("fast q").reply("fast reply");
  assert.equal(a.texts(), "card msg | fast q | fast reply");
});

test("chat in the other copy while a reply is pending is kept, question beside reply", async () => {
  const { a, b, saved } = twoCopies();
  const slow = a.ask("slow q");
  await b.ask("fast q").reply("fast reply");
  await b.ask("third q").reply("third reply");
  await slow.reply("slow reply");
  const want = "card msg | fast q | fast reply | third q | third reply | slow q | slow reply";
  assert.equal(saved(), want);
  assert.equal(a.texts(), want);
  assert.equal(b.texts(), want);
});

test("rating a card here after the other copy chatted keeps its turns", async () => {
  const { a, b, saved, rating } = twoCopies();
  const slow = a.ask("slow q");
  await b.ask("fast q").reply("fast reply");
  a.rateFirstCard();
  for (const turn of ["fast q", "fast reply", "slow q"]) assert.ok(saved().includes(turn), turn);
  await slow.reply("slow reply");
  assert.equal(saved(), BOTH_TURNS);
  assert.equal(rating(), "love");
});

test("a question saved by rating here is not doubled when the other copy then chats", async () => {
  const { a, b, saved, rating } = twoCopies();
  const slow = a.ask("slow q");
  a.rateFirstCard();
  await b.ask("fast q").reply("fast reply");
  await slow.reply("slow reply");
  assert.equal(saved(), BOTH_TURNS);
  assert.equal(rating(), "love");
});

test("a rating made in the other copy survives the pending reply", async () => {
  const { a, b, saved, rating } = twoCopies();
  const slow = a.ask("slow q");
  await b.ask("fast q").reply("fast reply");
  b.rateFirstCard();
  await slow.reply("slow reply");
  assert.equal(saved(), BOTH_TURNS);
  assert.equal(rating(), "love");
});

test("retrying after the other copy chatted sends the failed question last", async () => {
  const { a, b, saved } = twoCopies();
  const slow = a.ask("slow q");
  await b.ask("fast q").reply("fast reply");
  await slow.drop();
  assert.equal(saved(), "card msg | fast q | fast reply | slow q | ⚠️ dropped");

  a.app.retryVeraMessage(a.state.chat.at(-1));
  assert.equal(a.ai.sent.at(-1).role, "user");
  assert.match(JSON.stringify(a.ai.sent.at(-1)), /slow q/);
  a.ai.answer("slow reply");
  await new Promise(setImmediate);
  assert.equal(saved(), BOTH_TURNS);
});

test("a chat save from the other copy leaves tap to retry in place", async () => {
  const { a, b, saved } = twoCopies();
  await a.ask("slow q").drop();
  await b.ask("fast q").reply("fast reply");
  const failed = a.state.chat.find((m) => m.text === "⚠️ dropped");
  assert.equal(failed.retry, true);

  a.app.retryVeraMessage(failed);
  a.ai.answer("slow reply");
  await new Promise(setImmediate);
  assert.equal(saved(), "card msg | fast q | fast reply | slow q | slow reply");
});

test("an error being retried is not brought back by the other copy's save", async () => {
  const { a, b, saved } = twoCopies();
  await a.ask("slow q").drop();
  await b.ask("fast q").reply("fast reply");
  a.app.retryVeraMessage(a.state.chat.find((m) => m.text === "⚠️ dropped"));
  const { answer } = a.ai;
  await b.ask("third q").reply("third reply");
  answer("slow reply");
  await new Promise(setImmediate);
  const want = "card msg | fast q | fast reply | third q | third reply | slow q | slow reply";
  assert.equal(saved(), want);
  assert.equal(b.texts(), want);
});

test("a profile change in the other copy is not written over from here", () => {
  const { device, a, b } = twoCopies();
  b.state.profile.name = "Noa";
  b.SommProfile.saveProfile(b.state.profile);
  assert.equal(a.state.profile.name, "Noa");
  assert.equal(a.redrawn.length, 1);
  a.SommProfile.saveProfile(a.state.profile);
  assert.equal(device.get(PROFILE).name, "Noa");
});

test("what was just entered during onboarding is kept", () => {
  const { a, b } = twoCopies();
  a.page.querySelector("#screen-onboarding").hidden = false;
  a.state.profile.name = "Typed here";
  a.state.profile.ageConfirmed = true;
  b.SommProfile.saveProfile(b.state.profile);
  assert.equal(a.state.profile.name, "Typed here");
  assert.equal(a.state.profile.ageConfirmed, true);
  assert.equal(a.redrawn.length, 0);
});

test("a currency change in the other copy is taken in", () => {
  const { a, b } = twoCopies();
  b.SommProfile.saveSettings({ currency: "₪" });
  assert.equal(a.state.settings.currency, "₪");
});

test("erasing in the other copy restarts this one", () => {
  const { device, a, b } = twoCopies();
  b.SommProfile.saveProfile(b.state.profile);
  b.storage.removeItem(PROFILE);
  assert.equal(a.reloads, 1);
  assert.equal(device.get(PROFILE), null);
});

test("clearing all storage restarts this copy", () => {
  const { a } = twoCopies();
  a.hear({ key: null, newValue: null });
  assert.equal(a.reloads, 1);
});

test("changes to other storage keys are ignored", () => {
  const { a, b } = twoCopies();
  b.storage.setItem("other-site", "x");
  b.storage.setItem("somm.deviceId", "x");
  assert.equal(a.redrawn.length, 0);
  assert.equal(a.reloads, 0);
});

// A rating row as srPickCard draws it: tap(r) presses one of its three buttons, and is false
// once the buttons have been replaced by the confirmation.
function scanPickRow(copy, scanTs) {
  const handlers = {};
  const buttons = ["love", "ok", "no"].map((r) => ({
    dataset: { r }, addEventListener: (type, fn) => { handlers[r] = fn; },
  }));
  const actions = Object.assign(fakeElement(), { setAttribute() {} });
  const undo = Object.assign(fakeElement(), { addEventListener() {} });
  const note = Object.assign(fakeElement(), { setAttribute() {} });
  const parts = { ".wc-actions": actions, ".rated-undo": undo, ".rated": note };
  actions.querySelector = (sel) => parts[sel];
  const el = {
    querySelector: (sel) => parts[sel] || fakeElement(),
    querySelectorAll: () => buttons,
  };
  copy.app.document.querySelectorAll = () => [];
  copy.app.bindRateButtons(el, CARD, "shelf", copy.app.scanRatingMemo(scanTs, 0));
  return { tap: (r) => handlers[r](), shown: () => actions.innerHTML };
}

const SCANS = "somm.lastScans.v1";

test("a scan pick open in both copies is learned once", () => {
  const { device, a, b } = twoCopies();
  device.set(SCANS, [{ ts: 7, mode: "shelf", result: { picks: [CARD] } }]);
  const inA = scanPickRow(a, 7), inB = scanPickRow(b, 7); // both drawn before any rating
  inA.tap("love");
  inB.tap("no");
  assert.equal(device.get(PROFILE).ratingCount, 1);
  assert.equal(device.get(SCANS)[0].rated[0].rating, "love");
  assert.equal(device.sentRatings.length, 1);
  assert.match(inB.shown(), /more like this/);
});
