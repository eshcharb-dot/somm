# PR-002 — AI Sommelier · Status
_Maintained by the Conductor. Agents update this every cycle._

**Goal:** "Somm" PWA (live at https://eshcharb-dot.github.io/somm/) with Vera the AI sommelière is validated by real phone use, with feedback folded back into Vera's prompts and UX, and backend AI costs kept under control.
**Phase:** Post-build polish / awaiting real-device user test (12+ polish rounds done; latest commit "Match the Tonight greeting's question to the time of day")   **Tracker status:** Review

## Today's Goals
_Set by the Conductor 2026-11-27 07:00._
- Off day by plan: no health check today (next Sat 11-28 after 09:00). Day 12 without the Android re-test.
- On relayed re-test feedback: triage via docs/FEEDBACK-TRIAGE.md, fix the top 1-2 items, run tests, push, verify live once.
- Every other cycle reads DECISIONS.md only and exits with no log line. No re-test by Sun 11-29 = the Conductor proposes Paused.

## Next Steps
- [ ] Photo input robustness: run large, HEIC and non-image files through prepareImage; the error must say what to do.
- [ ] Offline pass (stubbed, no paid calls): what chat, scan and rating show with no network, and recovery once back online.
- [x] (2026-11-29) Chat while a reply is pending (reproduced headless with a stubbed AI: dots lost on tab/mode switch, "go deeper" / "for more" reached 4 parallel requests, replies saved under the later mode): dots now survive re-renders, one request at a time with a "still answering" toast (scan result stays open), reply saved under the asking mode. Tests 38/38, CI + Pages green, 705598f live and checked on Pages in a fresh browser profile. Not tried on a real phone.
- [x] (2026-11-29) Android Back button: the first press after a tab switch did nothing, and each overlay closed by its own button left another dead press (reproduced headless). Now tagged start entry + duplicate entries skipped; tests 38/38, CI + Pages green, ec228c7 live, 7-scenario back walk passes locally and on the live site. Not tried on a real phone.
- [x] (2026-11-29) Wine ratings were never reaching the backend since the 11-08 storage switch (client sent "loved/fine/skip", API needs 1-5: reproduced 400s); now sends 5/3/1. Recent scan -> "Ask Vera for more" no longer sends an empty photo block (rebuilt from the saved image, else text only). Tests 38/38 frontend, CI + Pages green, 2126b37 live: real rating POSTs 200, test ratings deleted, AI stubbed. Earlier server ratings are not recoverable from here (on-device profiles were unaffected).
- [x] (2026-11-29) Backend limiter robustness: Upstash error replies now give 503 + log (not "daily limit hit"), and counters without a TTL get one on the next hit. Backend tests 34/34, frontend 38/38, CI + Vercel deploy green, fbcdbe6 live (/version), smoke 4/4; live rating + delete 200, 6th delete in a minute 429, 200 again after 65s; no error/warning logs returned.
- [x] (2026-11-29) Backend `npm audit fix`: proxy-addr 2.0.8, body-parser 2.4.0, qs 6.17.1 (lockfile only); 0 vulnerabilities, tests 38/38, CI green, Vercel deploy 058621b success, live smoke 4/4.
- [x] (2026-11-29) Length caps on text fields (chat, feedback, dialog 2000; tonight dish 200): tests 27/27, 50k-char paste capped in headless browser, pushed 690b4c5, deploy + CI green, live index.html/app.js match source.
- [x] (2026-11-29) deploy-backend.yml is now manual-only (no new failed run on push); README + DEPLOYMENT.md match the real deploy path (Vercel Git integration, KV_* vars, Claude via proxy, no own key). 2602d84.
- [x] (2026-11-29) /api/ai 500s now return a generic message, detail only in logs: backend tests 39/39 + frontend 27/27, CI green, de4966e live, smoke 4/4, invalid-role request returns the generic text.
- [x] (2026-11-29) Photo requests (scan + chat with image) now wait 90s instead of 30s (text stays 30s; Vercel function limit 300s). Latency not timed (no paid test scans); tests 29/29, CI green, dc42aa2 live on Pages, ai.js/app.js match source.
- [x] (2026-11-29) Removed dead Supabase paths (error_reports logging, JWT verify, REQUIRE_AUTH_FOR_VISION gate, authToken); errors log to console only; daily-limit message no longer says "sign in"; docs/.env.example/CI comment updated. Daily budget unchanged (100k/IP). Tests 30/30 backend + 29/29 frontend, CI green, 7017012 live (backend /version + Pages ai.js), smoke 4/4. Unused SUPABASE_* env vars remain on Vercel (harmless, not removed).
- [x] (2026-11-29) Sonnet 5 thinks by default when `thinking` is omitted (platform.claude.com/docs/en/build-with-claude/thinking) and it counts against max_tokens: backend now sends thinking disabled for claude-sonnet-5 (text chat; Opus unchanged); "(or Groq)" dropped from privacy.html. Tests 31/31 + 29/29, CI green, 6522632 live (backend /version), live privacy page checked, smoke 4/4. Chat quality/latency before vs after not compared.
- [x] (2026-11-29) A reply cut off mid wine card no longer shows raw `<wine>{...`: unclosed tail hidden; a reply with nothing left says it got cut off. Tests 31/31, CI + Pages green, c1bd8ab checked on the live site with a stubbed AI reply (both cases, no page errors).
- [x] (2026-11-29) Follow-ups now work: earlier wine cards go back to the model as the original <wine> blocks (full JSON rather than a name list, so Vera has no new shorthand to imitate; adds some input tokens). 7910286.
- [x] (2026-11-29) Error bubbles are no longer sent to the model, and retrying an older failure sends history up to that question. Frontend tests 35/35, CI + Pages green, live ai.js/app.js match source, stubbed-AI browser check on live passed (no paid calls; real reply quality not compared).
- [x] (2026-11-29) sw.js precache now fetches with cache: "reload". Reproduced first on a local max-age=600 server (new cache held the old css), fixed run holds the new one; tests 35/35, CI + Pages green, 38b3c53 live: new cache with 11 files, no page errors.
- [ ] Health check Mon 11-30 or later (Scheduled Health Check runs, Pages 200), only if PR-002 stays active.
- [x] (2026-11-29) Closed AI budget bypasses on prod: negative maxTokens credited the budget, maxTokens:1 was near-free, any model and ~10MB prompts accepted. Now: output clamp, 1500 min charge, model allowlist, 40k-char / 2-image input caps (owner daily budgets unchanged). Tests 38/38 + 27/27, CI green, live 4479c20 verified, smoke 4/4. Note: every push to main auto-deploys the backend (Vercel Git integration).
- [x] (2026-11-18) Scheduled Health Check: 10/10 runs green since re-enable (last 2026-11-18 03:24Z); Pages 200.
- [x] (2026-11-17) docs/ANDROID-RETEST.md written: link + 5 changes + before/after paths + 3-line reply template. Conductor to relay to owner.
- [x] (2026-11-15) Android UI pass 1: fixed Vera tab double-padding/ragged right edge + page scroll, 44px tap targets (chips, starters, budget inputs, Find online), min 11px mono labels; 360x800 & 412x915 show 0 h-scroll, 0 small targets; tests 27/27; pushed (Pages auto-deploys). Screenshots in ~/.dev-browser/tmp/android/{before,after}-*.png; capture script output/android-capture.js.
- [x] (2026-11-15) Live Pages verified: HTTP 200, live css/app.css byte-identical to pushed src. Owner re-test + before/after screenshots (~/.dev-browser/tmp/android/{before,after}-*.png) to be relayed by owner/Conductor.
- [x] (2026-11-15) Android UI pass 2: onboarding/quiz/scan-result at 360/412/360@200% font: fixed card scales + head overflow at large fonts, 44px age-gate and privacy link; 0 h-scroll; tests 28/28; pushed. Screenshots ~/.dev-browser/tmp/android/p2{before,after}-*.png; script output/android-capture2.js.
- [x] (2026-11-15) Live Pages verified to serve pass 2 (css byte-identical, deploy success). Owner link https://eshcharb-dot.github.io/somm/ + screenshots ~/.dev-browser/tmp/android/{p2before,p2after}-*.png ready for Conductor to relay.
- [x] (2026-11-15) Android pass 3: Tonight/Scan/You at 360/412/360@200%: only defect was You-tab budget row overflowing 7px at 200% font; fixed (flex-wrap). 0 h-scroll, 0 small targets everywhere; tests pass. Screenshots ~/.dev-browser/tmp/android/p3{before,after}-*.png; script output/android-capture3.js.
- [x] (2026-11-15) Live Pages serves pass 3 css (deploy success, diff identical). Conductor to relay https://eshcharb-dot.github.io/somm/ + screenshots ~/.dev-browser/tmp/android/{p3before,p3after}-*.png to owner for re-test.
- [ ] Await owner Android re-test feedback; triage via docs/FEEDBACK-TRIAGE.md.
- [x] (done 2026-11-29, due 11-28) Health check: 9 runs from 11-26 13:46Z to 11-29 03:34Z all success; Pages 200.
- [x] (2026-11-26) Health check: 6 runs from 11-24 05:14Z to 11-26 03:59Z all success; Pages 200.
- [ ] (Conductor, due Sun 2026-11-29: no re-test so far) Propose setting PR-002 to Paused until the owner tests. If it stays active, next health check Mon 11-30.
- [x] (2026-11-15) Audited PWA Android basics: viewport-fit=cover, 10 safe-area rules, theme-color, standalone manifest, maskable icon all present; nothing to fix.
- [x] (2026-11-16) Dark/reduced-motion check 360/412: app is light-only (no dark theme; 0 h-scroll in dark emulation); added <meta color-scheme=light> to stop Chrome forced-dark, reduced-motion now stops typing dots + slows spinner; tests 27/27; pushed 69e9764, live verified. Screenshots ~/.dev-browser/tmp/android/p4-*; script output/android-capture4.js.
- [x] (closed by Q-PR002-008 = a) Read prod KV feedback: not needed, the owner relays feedback.
- [x] (2026-11-13) docs/FEEDBACK-TRIAGE.md written: feedback type -> ai.js section / file -> re-test command (frontend tests 27/27).
- [x] (2026-11-10) Precise one-question check (sentence-final ? in prose only, --samples=N); live 3x/mode: tonight [1,1,1], store [2,1,1], restaurant [1,0,1], chat [3,1,2]. Store fails 1/3, restaurant 0/3 -> below the 2-of-3 bar, prompt FROZEN until owner phone test (chat mode 2/3 over, not in scope; revisit in triage).
- [x] (2026-11-10) scheduled-health-check already targets the current alias; GitHub auto-disabled it (disabled_inactivity), cannot dispatch. Re-enabling = hourly real /api/ai call (small spend) -> Q-PR002-007.
- [x] (2026-11-10) Forwardable 3-line friend invite added at top of docs/USER-TEST.md; stale owner note on feedback storage fixed.
- [x] Root-caused `deploy-backend.yml` CI failure (2026-11-07): fresh workflow_dispatch run 42354062954 fails at `vercel pull` — repo secrets VERCEL_TOKEN/VERCEL_ORG_ID/VERCEL_PROJECT_ID are empty/missing (`gh secret list` is empty). Needs owner: Q-PR002-005.
- [x] (2026-11-07) Branch-only prototype `proto/no-upstash-fallback` (commit fb41b87, not pushed/deployed): opt-in env ALLOW_DEGRADED_LIMITER=1 lets serverless use per-instance in-memory limiter with daily budgets x0.25; default stays fail-closed. 24/24 backend tests pass. Added as option (b) to Q-PR002-003.
- [x] (resolved 2026-11-07 by owner session; KV_* live, smoke 4/4; stale UPSTASH_* env vars removed 2026-11-08) restore prod /api/ai (503 "Rate limiting temporarily unavailable") — check Upstash env vars on Vercel project `backend` and why `deploy-backend.yml` fails on every push since 2026-07-03 (logs expired; re-run workflow or use `vercel logs` CLI); re-run smoke test after fix. Also scheduled-health-check last ran 2026-09-03 (stale?)
- [x] Browser suites run 2026-11-06: pairing-test OK; browser-test OK after fixing stale steps (age-gate checkbox, removed #set-key). Note: tests need a clean localStorage (dev-browser profile persists) and `--timeout 200`
- [x] Fix stale docs (done 2026-11-06): `docs/PRODUCT.md` still describes user-supplied key in Settings, direct-from-browser Claude calls and model `claude-opus-4-8`; README says "no backend" in Architecture but the backend proxy exists. Align both with the current backend-proxy architecture and the actual model in `backend/server.js`
- [x] Reviewed Vera's prompt vs persona (aligned: short texts, one question, no snobbery, <=120 words, max 3 cards); added `output/prompt-test.js` (offline: 39 checks across 4 modes pass; `--live` runs sample chats once /api/ai is restored). Note: `output/` is gitignored, so the script is local only
- [x] Drafted `docs/USER-TEST.md` (script + feedback template). End-to-end feedback check NOT done: Supabase project `somm` is INACTIVE (paused), see Q-PR002-004
- [x] (2026-11-08) Q-PR002-001 answered (b): rewrote docs/USER-TEST.md as a 5-min, 6-step phone test.
- [x] (2026-11-08) Q-PR002-006 approved (b): audited Supabase usage and wrote docs/STORAGE-PLAN.md (key schema, endpoints, client migration)
- [x] (2026-11-08) Implemented backend POST /api/rating, /api/feedback, DELETE /api/me (KV, size caps, rate limits) + backend/test/storage.test.js; 31/31 tests pass. NOT yet deployed.
- [x] (2026-11-08) Deployed backend via Vercel CLI (prod, alias backend-nu-ashen-76); smoke-test.js 4/4 and manual /api/rating, /api/feedback, DELETE /api/me OK on prod KV (one 'smoke test, ignore' feedback entry left in KV)
- [x] (2026-11-08) Client switched: new js/device.js (device ID + SommAuth guest shim), db.js -> backend endpoints (verified against prod from node: feedback/rating/delete ok), sign-in UI entry points removed, supabase script dropped, SW list updated. Committed locally, NOT pushed yet.
- [x] (2026-11-08) Browser-verified client (clear localStorage first; browser-test.js passes, only file:// CORS/SW console noise) and pushed c341c57 to Pages. TODO: re-check on live https URL once Pages rebuilds
- [x] (2026-11-08) Cleaned dead auth code (modal HTML/JS, sign-in nudge, supabase refs), rewrote privacy.html for anonymous device-ID storage; browser-test passes. Left: unused .auth-* CSS, backend verifySupabaseUser (harmless).
- [x] (2026-11-08) Live Pages re-checked via HTTP: index/device.js/db.js/privacy 200, no supabase refs, db.js uses backend endpoints, CORS preflight 204. Full in-browser console check not done.
- [x] (2026-11-08) Live in-browser check of Pages: no page errors; found FX API api.frankfurter.app now 301s without CORS (live rates silently failing) -> switched to api.frankfurter.dev/v1, pushed 0bd5a30.
- [x] (2026-11-08) Removed unused .auth-*/.google-btn CSS from app.css (braces balanced), pushed 537bfb5.
- [ ] Run the phone test on a real device with the live app (needs owner)
- [x] (2026-11-08) Live prompt-test showed 2-question replies in ~2/3 store runs; tightened ai.js rule to "at most ONE question per reply" (pushed 1cbeba1). Live samples still noisy (heuristic counts any ?): re-sample after owner test.
- [ ] (in progress, Android UI feedback 2026-11-15) Triage test feedback into prompt/UX fixes and iterate on Vera prompts (after owner feedback)

## Blockers
- Real-device user test and feedback require the owner (no agent access to a phone).

## Open Questions
- [x] Q-PR002-006 (normal): Supabase replacement for auth/ratings/feedback. Options: (a) Neon Postgres via Vercel Marketplace + own simple auth endpoints in backend, (b) Upstash Redis only (ratings/feedback as keys, anonymous device IDs, drop accounts). Recovering old data needs a temporary restore, which you vetoed — OK to skip recovery? Recommend (b) + skip recovery for a small beta; (a) if accounts matter.
- [x] Q-PR002-001 (normal): Who runs the phone test and when? Options: (a) owner tests alone with the script in docs/USER-TEST.md, (b) owner plus 2-3 friends/wine-casual users. Recommendation: (b), as the app targets people with no wine knowledge. Also note: AI is free for all users via the backend proxy — OK to keep the current daily budget/rate limits during testing?
- [x] (superseded by Q-PR002-003, 2026-11-07) Q-PR002-002 (urgent): Live Somm AI (chat/scan) returns 503 — Upstash Redis creds likely missing/expired on Vercel project `backend`, and Deploy Backend CI fails. Can you re-issue UPSTASH_REDIS_REST_URL/TOKEN (free tier fine) and set them in Vercel, or approve me doing it? Recommend: you re-issue and paste into Vercel env, then I redeploy and re-run the smoke test.

- [x] Q-PR002-003 (urgent): Root cause of /api/ai 503 found via Vercel CLI: env vars exist but Upstash host stable-peacock-69238.upstash.io no longer resolves (NXDOMAIN) — the free DB was deleted (inactivity). Can you create a new free Upstash Redis DB (console.upstash.com) and give me the REST URL + token? I then set them on Vercel `backend`, redeploy, re-run smoke test. Recommend: yes. **Option (b)** if you don't want to create a DB: I deploy branch `proto/no-upstash-fallback` with ALLOW_DEGRADED_LIMITER=1 — per-instance in-memory limits, NOT a global cap; worst-case spend = concurrent instances x (25k tokens/IP/day anon, 37.5k/user), so a distributed abuser could exceed the intended cap; fine for a small beta, weak against abuse. Reply "a" (new Upstash) or "b" (degraded).

- [x] Q-PR002-004 (urgent): Supabase project `somm` (lnrkstvkbpgjfjdwfgik) is INACTIVE/paused, so auth, ratings and in-app feedback are down for real users. OK for me to restore it (free tier, no cost expected)? Recommend: yes.

- [x] Q-PR002-005 (normal): Deploy Backend CI fails because GitHub repo secrets VERCEL_TOKEN / VERCEL_ORG_ID / VERCEL_PROJECT_ID are not set. Options: (a) you create a Vercel token (vercel.com/account/tokens) and I set all three via `gh secret set`; (b) skip CI deploy and keep deploying manually via Vercel CLI. Recommend (b) for now — low value until Q-PR002-003 is resolved.

- [x] Q-PR002-007 (low): Scheduled Health Check was auto-disabled by GitHub (inactivity); re-enabling runs hourly incl. one real /api/ai call (a few hundred tokens/hr). Options: (a) leave disabled until after the beta, (b) re-enable via `gh workflow enable` during the beta. Recommend (a) — smoke-test.js can be run by hand.
- [x] Q-PR002-008 (low): Agents can't read prod KV feedback (Vercel sensitive env vars pull empty). Options: (a) you relay feedback after the phone test, (b) I add a token-guarded read-only GET /api/admin/feedback using SOMM_TOKEN and deploy. Recommend (a) until real testers exist.
- [ ] Q-PR002-009 (normal): Somm AI has no spend cap across all users and the app token is public (worst case after today's fix is roughly $15/day per IP at Opus list price). Options: (a) you set a monthly spend limit on the Anthropic key in the console and glance at past usage for abuse, (b) I add a global daily request cap in code (e.g. 500/day), (c) both. Recommend (c); reply a, b or c.

## Run Log
- 2026-11-29 20:36 — Pending Vera replies keep their typing dots and block a second parallel request; tests 38/38, 705598f live and verified headless.
- 2026-11-29 20:25 — Fixed dead Android Back presses after tab switches and closed overlays; tests 38/38, ec228c7 live and verified headless; queued 3 new agent steps.
- 2026-11-29 20:05 — Verified the limiter robustness fix (fbcdbe6) live and closed it: tests 34/34 + 38/38, smoke 4/4, live rate limit and expiry behave.
- 2026-11-29 13:22 — Fixed ratings being rejected by the backend and the broken chat handoff from recent scans; tests 38/38, 2126b37 live and verified.
- 2026-11-29 13:18 — Service worker precache no longer picks up stale files from the browser HTTP cache; reproduced and verified locally, tests 35/35, 38b3c53 live on Pages.
- 2026-11-29 13:12 — Chat history now includes earlier wine cards and skips error bubbles; tests 35/35, 7910286 live, checked on Pages with a stubbed AI.
- 2026-11-29 13:05 — Cut-off wine cards no longer show raw JSON in chat; tests 31/31, c1bd8ab live, checked on Pages with a stubbed reply.
- 2026-11-29 12:30 — Turned Sonnet 5 thinking off for text chat (was on by default) and dropped Groq from the privacy page; tests 31/31 + 29/29, 6522632 live, smoke 4/4.
- 2026-11-29 12:27 — Removed dead Supabase auth/error-report code and the "sign in" limit message; tests 30/30 + 29/29, 7017012 live, smoke 4/4.
- 2026-11-29 12:23 — Photo AI requests get a 90s client timeout (was 30s); tests 29/29, dc42aa2 live and verified; real scan latency not measured.