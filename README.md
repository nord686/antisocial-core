# Anti Social — off-device core

Remote, always-on continuation of the **Anti Social** bot (Andy Moro / @street.camera.action, Light & Company) so the promotion loop keeps running when the owner's device is off or offline.

## Architecture

| Piece | Where | Role |
|---|---|---|
| **Render web service** `antisocial-core` | https://antisocial-core.onrender.com (Render free, Frankfurt, Docker + Playwright Chromium) | Autonomous loop: research, drafts, handoff queue, site edits + Surge deploy, report. Also checks device heartbeat. |
| **Cloudflare Worker** `antisocial-autopilot` | https://antisocial-autopilot.nord686.workers.dev | Cron `*/5 * * * *` → wakes/pings Render core and POSTs `/tick`; KV stores device heartbeat and cookie backups. |
| **State repo** `nord686/antisocial-state` (private) | GitHub | Shared workspace (`mission.md`, `next_action.md`, `pipeline/`, `content/`, `site/`, `skills/` + `remote/` owned by core). Both device and core commit/push to the same repo. |
| **Device** (iPad, Anti Social bot) | FishPocket app | Runs when online; owns login-bound actions (Instagram, Gmail, Flickr, Reddit, Substack, Behance). Calls `tools/remote_sync.sh` (heartbeat + git sync) and consumes `remote/device-queue.md` / `remote/drafts/`. |

### Modes

- **Device online** (heartbeat < 12 min old): core is in *shadow mode* — no LLM calls, no actions, only continues answering `/tick` (cheap) and keeps the Render instance warm.
- **Device offline** (> 12 min without heartbeat): core runs an autonomous tick every 20 min (day 07–23 Istanbul) / 60 min (night): one useful step chosen by the LLM from the mission, `next_action.md`, recent log and skills.
- A manual `POST /tick {"force": true}` runs a tick regardless of mode.

### Actions the core can take

- `research` — Bing search + reading top pages + strict LLM extraction of **verified free** opportunities (contests, open calls, galleries, media). Saves `remote/research/YYYY-MM-DD-*.md`. Never invents facts; paid opportunities are rejected.
- `draft` — ready-made drafts (pitches, emails, contest answers, captions, content plans, replies) → `remote/drafts/`.
- `handoff` — concrete tasks for the device in `remote/device-queue.md` (things that require the logged-in device).
- `site_edit` — exact search/replace edits in `site/*.html|xml|txt|css`, then Surge deploy and IndexNow ping; verifies the live page.
- `report` — summary for Andy in `remote/report.md`.
- `noop` — nothing useful right now.

### What stays on the device (verified, hard limitation)

Login-bound platforms (Instagram, Gmail, Flickr, Pinterest, Reddit, Substack, Behance) reject session cookies replayed from a datacenter IP: we exported the real browser cookies and tested Gmail and Instagram from the core — both showed a login wall even with all cookies and a realistic desktop User-Agent. The device also stays logged in (account not invalidated). Therefore the core never attempts those logins, never sends mail, never posts; it prepares drafts and queues explicit steps for the device. Content publication to Instagram is by the owner only (standing rule) in any case.

## Environment variables (Render)

Names only — values live in the Render dashboard / env API:

`GEMINI_API_KEY`, `GROQ_API_KEY`, `GITHUB_TOKEN`, `STATE_REPO`, `CORE_SECRET`, `SYNC_SECRET`, `WORKER_URL`, `WORKER_SECRET`, `SURGE_NETRC_B64`, `SURGE_DOMAIN`, `INDEXNOW_KEY`, `GEMINI_MODEL` (`gemini-3.5-flash-lite`), `GROQ_MODEL` (`openai/gpt-oss-120b`), `MIN_INTERVAL_DAY`, `MIN_INTERVAL_NIGHT`, `DEVICE_FRESH_MINUTES`, `ALLOW_GMAIL_SEND` (`0`).

Worker bindings: KV `KV` (namespace `antisocial-core`), secrets `CORE_KEY`, `SYNC_KEY`, plain `CORE_URL`.

LLM usage is free-only: Gemini 3.5 Flash Lite (free tier) with automatic fallback to Groq `openai/gpt-oss-120b` (free tier) when Gemini is overloaded. No paid providers or models are configured.

## Core HTTP API

- `GET /health` — liveness, memory, Istanbul time.
- `POST /tick` (`Authorization: Bearer CORE_SECRET`) — schedule a tick; `{"force":true}` bypasses shadow mode/interval; `?wait=1` runs synchronously (testing).
- `GET /status` (auth) — LLM state, last result, deviceOnline, repo state.
- `POST /device/ping` (`x-sync-key: SYNC_SECRET`) — device heartbeat.
- `POST /secrets/cookies` (`x-sync-key`) — store exported browser cookies (backed up to Worker KV); currently unused by the agent because platform logins are not accepted server-side.
- `POST /admin/deploy` (auth) — deploy `site/` to Surge + verify.
- `POST /admin/test` (auth) — `{"what":"gmail|instagram|send|live|llm|research"}` diagnostics.

## Device scripts (in `smm/tools/`)

- `remote_sync.sh` — heartbeat + git sync (commit local, merge remote, push), throttled to 3 min.
- `remote_cookies.sh` — export browser cookies and upload to core (kept for future; not needed while servers reject sessions).
- `cookie_repair.mjs`, `cookie_upload.mjs` — helpers for the above.

## Verification

1. `GET /health` → `{ok:true,"ready":true}`; `/status` shows `deviceOnline` and `lastResult`.
2. Worker cron: KV `lastCron`/`lastTickDispatch` update every 5 minutes (`...:202`).
3. Forced tick ran: `draft` action created `remote/drafts/2026-12-21-drafts-dm_walls_offer.md` and pushed a commit to the state repo.
4. Research: see `POST /admin/test {"what":"research"}` and `remote/research/`.
5. Surge: `POST /admin/deploy` returned `ok:true` and `https://andymoro.surge.sh/` answered HTTP 200.
6. No paid services: Render free plan, Cloudflare Workers free, GitHub free, Gemini/Groq free models. No additional background process on the device — only short scripts invoked by the bot.
