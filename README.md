# Anti Social — off-device core

Remote, always-on continuation of the **Anti Social** bot (Andy Moro / @street.camera.action, Light & Company) so the promotion loop keeps running when the owner's device is off or offline.

## Architecture

| Piece | Where | Role |
|---|---|---|
| **Render web service** `antisocial-core` | https://antisocial-core.onrender.com (Render free 512 MB, Frankfurt, Docker + Playwright Chromium) | Autonomous loop: research, drafts, handoff queue, site edits + Surge deploy, report, Gmail via bridge, Instagram UI actions, device heartbeat. |
| **Cloudflare Worker** `antisocial-autopilot` | https://antisocial-autopilot.nord686.workers.dev | Cron `*/5 * * * *` → wakes/pings Render core and POSTs `/tick`; KV stores device heartbeat, cookie/state backups. |
| **State repo** `nord686/antisocial-state` (private) | GitHub | Shared workspace (`mission.md`, `next_action.md`, `pipeline/`, `content/`, `site/`, `skills/` + `remote/` owned by core). Both device and core commit/push. |
| **Reserve vault** `nord686/antisocial-vault` (private, auto-provisioned) | GitHub | `lib/infra.mjs` uploads compact critical-state snapshots (US + KV); when state workspace grows past `INFRA_SHARD_MB` per shard, a new private vault repo (`antisocial-vault-2`, …) is created automatically. |
| **Cold standby Render** `antisocial-core-reserve` (free, autoDeploy off) | https://antisocial-core-reserve.onrender.com | Auto-provisioned sleeping copy with cloned env; wakes on its first HTTP request (e.g. `POST /tick` with `CORE_SECRET`). Uses free hours only while awake. |
| **Device** (Anti Social bot) | FishPocket app | Runs when online; still owns platforms without a server session (Substack, Behance, Reddit, 500px, form submissions) and posts on Instagram (owner-only rule). Calls `tools/remote_sync.sh` and reads `remote/`. |

### Modes

- **Device online** (heartbeat < 12 min old): core is in *shadow mode* — no LLM calls, no actions, only continues answering `/tick` (cheap) and keeps the Render instance warm.
- **Device offline** (> 12 min without heartbeat): core runs an autonomous tick every 20 min (day 07–23 Istanbul) / 60 min (night): one useful step chosen by the LLM from mission, `next_action.md`, recent log and skills.
- A manual `POST /tick {"force": true}` runs a tick regardless of mode.

## Autonomous channels (21.12.2026)

### Gmail (works without the device)
- **Mail bridge**: Google Apps Script web app inside Andy's Google account (`street.camera.action@gmail.com`), project "Untitled project" → env `MAIL_BRIDGE_URL`, `MAIL_BRIDGE_TOKEN`. Runs on Google's side (no IP/login binding, no password), free.
- Actions: `gmail_scan` (read unread/search/thread → digest in `remote/inbox/`), `gmail_send` (send from the Gmail address; `ALLOW_GMAIL_SEND=1`, `MAX_GMAIL_SENDS_PER_DAY=40`; copies to `remote/outbox/`).
- Script actions: `inbox`, `search`, `thread`, `markRead`, `send`; token-protected.

### Instagram (works without the device)
- Server-side login was performed once in the Render browser (username/password + 2FA code from Andy's authenticator; "Trust this device" checked). Password lives only in Render env (`INSTAGRAM_USERNAME`, `INSTAGRAM_PASSWORD`).
- Session = cookies + `storageState` (localStorage) saved to KV (`cookie:instagram.com`, `state:instagram`) and restored after every restart; verified to survive a Render redeploy.
- Actions (web UI only, human-like, one action per tick, keyword/length validated):
  - `ig_scan` — own profile counts + latest post shortcodes, notifications, Direct inbox; reads unread conversations; LLM digest with suggested replies → `remote/inbox/ig-*.md`.
  - `ig_dm_reply` — reply in an existing Direct thread (`to`, `text`).
  - `ig_dm_send` — new Direct message (`username`, `text`).
  - `ig_follow` — follow (`username`).
  - `ig_like` — like a post (`url`).
  - `ig_comment` — short meaningful comment (`url`, `text`, no links).
- Daily quotas enforced in code: like 30, comment 6, follow 15, DM replies 12, new DM 8.
- **Standing rules**: never publish posts/Reels/Stories (only Andy), never change profile/bio/password/security, never delete content; act strictly human-like to avoid spam lists/blocks; captcha and other blockers may be bypassed; on a platform daily limit pause and report.
- Interactive login control API: `POST /admin/login {what:"instagram"}` (async job, `maxWaitMs` up to 900000), `GET /admin/login/status`, `POST /admin/login/action {action:"click"|"code"|"autoEmail"|"stop", value}`.

### Flickr / Pinterest
- Fresh server logins with the saved credentials (`FLICKR_EMAIL/PASSWORD`, `PINTEREST_EMAIL/PASSWORD`) via `POST /admin/login {what:"flickr"|"pinterest"}` (async job, status as above). Sessions (cookies + storageState) persist in KV and survive restarts. Verified: Flickr profile `photos/205263526@N02`, Pinterest home feed.
- These sessions are established on the server because exports from the device are rejected from a datacenter IP.

### Threads
- Device cookies are accepted from the server (Threads not in active use per Andy's 21.12 instruction).

### Server browser (v3, 21.12.2026)
- A generic server-side browser tool now mirrors the device's `browser` skill: multi-action runs in a persistent per-site session (`cookies + localStorage` saved to KV), with goto/click/type/press/upload/select/eval/scroll/back/reload and page snapshots (text, buttons, inputs, links). The agent uses it for Substack, Reddit, Behance, 500px, Medium, Cara, YouTube, contest/application forms and any other web UI. Tool: `browser {site, actions:[...]}`; debug: `POST /admin/test {"what":"web_run","site":"...","actions":[...]}`.
- Verified reachable pages: Substack sign-in page and publication, 500px login form, Cara login. Server datacenter IP blocks observed: Reddit (network policy 403 on www and old), 500px (reCAPTCHA score below threshold), Medium/Cara/Behance (Cloudflare challenge/403), Behance (audio CAPTCHA). Those remain handoff unless a working session/login is supplied; the browser records exactly what blocked instead of bypassing.
- Still device-only: Instagram publishing (owner only by standing rule), payment/lersonal-data steps, 2FA/SMS challenges on new logins, and sites that block datacenter IPs listed above.

## Environment variables (Render)

Names only — values live in the Render dashboard / env API:

`GEMINI_API_KEY`, `GROQ_API_KEY`, `CEREBRAS_API_KEY`, `OPENROUTER_API_KEY`, `COHERE_API_KEY` (free trial workspace), `CF_WORKERS_AI_TOKEN` + `CF_ACCOUNT_ID` (Cloudflare Workers AI, Workers Free plan models only), `GITHUB_TOKEN`, `STATE_REPO`, `CORE_SECRET`, `SYNC_SECRET`, `WORKER_URL`, `WORKER_SECRET`, `SURGE_NETRC_B64`, `SURGE_DOMAIN`, `INDEXNOW_KEY`, `GEMINI_MODEL`, `GROQ_MODEL`, `MIN_INTERVAL_DAY`, `MIN_INTERVAL_NIGHT`, `DEVICE_FRESH_MINUTES`, `ALLOW_GMAIL_SEND`, `MAX_GMAIL_SENDS_PER_DAY`, `MAIL_BRIDGE_URL`, `MAIL_BRIDGE_TOKEN`, `INSTAGRAM_USERNAME`, `INSTAGRAM_PASSWORD`, `FLICKR_EMAIL`, `FLICKR_PASSWORD`, `PINTEREST_EMAIL`, `PINTEREST_PASSWORD`, `RENDER_API_TOKEN` (auto-provision cold standby), `VAULT_REPO` (default `antisocial-vault`), `RESERVE_SERVICE_NAME`, `INFRA_SHARD_MB` (default 350), `INFRA_EVERY_MIN` (default 360). Optional model overrides: `LLM_CHAIN`, `GEMINI_MODELS`, `CEREBRAS_MODELS`, `OPENROUTER_MODELS`, `GROQ_MODELS`, `CLOUDFLARE_MODELS`, `COHERE_MODELS`.

LLM usage is free-only. Chain (22.12.2026, 48 free slots): Gemini (`gemini-4-hydrogen`, `gemini-4-helium`, 3.1/3.5/3.7/3.8 Flash free tiers) → Cerebras free → Cloudflare Workers AI free-plan models (`@cf/openai/gpt-oss-120b`, `@cf/qwen/qwen3.8-27b`, `llama-3.3-70b`, `glm-4.7-flash`, Gemma 4, Mistral Small 3.1, Aya/Sea-Lion, Llama 3.1 8B) → Cohere trial (`command-a-reasoning-08-2025`, `command-a-03-2025`, `command-r-plus`, `command-r7b`, `aya-expanse`) → OpenRouter `:free` (curated + auto-discovery from the live `/models` catalog, refreshed every 6h) → Groq free. No paid providers/models; paid-plan blocks (Mistral 402, HuggingFace 402, Cloudflare non-free 403) are excluded/backed off.

## Memory notes (Render free 512 MB)

Playwright Chromium can OOM a 512 MB instance if run naively. The browser is memory-tuned:
- images / media / fonts are blocked per request (`context.route`), viewport 1024×768;
- browsers are serialized (one at a time) and GC runs after closing (`--expose-gc`);
- contexts load `storageState` (cookies + localStorage) and fall back to cookie files;
- long logins run as async jobs (`GET /admin/login/status`), not as blocking HTTP requests.

## Core HTTP API

- `GET /health` — liveness, memory, Istanbul time.
- `POST /tick` (`Authorization: Bearer CORE_SECRET`) — schedule a tick; `{"force":true}` bypasses shadow mode/interval; `?wait=1` runs synchronously.
- `GET /status` (auth) — LLM state, last result, deviceOnline, repo state.
- `POST /device/ping` (`x-sync-key: SYNC_SECRET`) — device heartbeat.
- `POST /secrets/cookies` (`x-sync-key`) — store exported browser cookies (KV-backed).
- `POST /admin/deploy` (auth) — deploy `site/` to Surge + verify.
- `POST /admin/login` (auth) — async login job for `flickr|pinterest|instagram`; `{"wait":true}` blocks.
- `GET /admin/login/status` (auth) — job snapshot/result (twofa, snapshot text, codeResult…).
- `POST /admin/login/action` (auth) — `click`, `code`, `autoEmail`, `stop` for interactive 2FA.
- `POST /admin/test` (auth) — diagnostics: `gmail`/`mail_ping`/`mail_inbox`/`mail_send`, `ig_scan`, `ig_profile`, `ig_notifications`, `ig_inbox`, `ig_dm_reply` (supports `dryRun`), `ig_dm_send` (dryRun), `ig_follow`, `ig_like`, `ig_comment`, `probe_sites`, `probe_env`, `probe_net`, `page_probe`, `live`, `llm`, `llm_probe`, `catalog`, `infra`, `reserve_wake`, `knowledge` (`{q}` — гибридный поиск + пересборка индекса), `arena` (`{models, tasks, reset}` — замер бесплатных моделей), `growth` (сводка роста: правила, база знаний, рейтинг моделей), `research`, `send`.

## Reserve infrastructure (22.12.2026)

- `lib/infra.mjs` runs inside the existing Render process (startup + 5-min check, work throttled to `INFRA_EVERY_MIN`). State: `remote/infra/status.json`, `remote/infra/vaults.json` (committed to the state repo).
- **Snapshots**: every run builds a compact gzip snapshot of critical text state (`remote/state.json`, learning journal/lessons, memory, skill, infra metadata; ≤ 1.8 MB base64) and writes `backup:core:latest` + `backup:core:YYYYMMDD` to the existing Worker KV, plus `snapshots/core-<ts>.json.gz.b64` to the active private vault repo (last 12 kept). On boot, if `remote/state.json` is missing, critical files are restored from KV.
- **Auto-growing storage**: if the state workspace exceeds `INFRA_SHARD_MB` × shard count (currently 350 MB/shard), a new private repo `antisocial-vault-N` is created via GitHub API and becomes active for new snapshots. No files are deleted; extra capacity is added on demand.
- **Cold standby**: `ensureReserve()` creates a Render free web service `antisocial-core-reserve` (same repo/branch, cloned env, `autoDeploy: no` so pushes don't consume free hours) once `RENDER_API_TOKEN` is set. It sleeps at zero hour cost until woken by an HTTP request (`POST {reserveUrl}/tick` with `CORE_SECRET`, exposed as `POST /admin/test {"what":"reserve_wake"}`). Render free workspace hours are shared (750 h/mo; main uses most), so automatic failover wake needs an external scheduler (Worker cron or GitHub Actions) with write access — currently the Worker script and workflow scope are not editable with existing tokens; wake is one API call.
- Cold standby stays current: each infra run syncs missing env keys from main to the reserve and triggers a reserve deploy when main has a newer build (no autoDeploy on push, so free hours are not spent while it sleeps).
- `GET /health` shows `infra` brief; `GET /status` shows full `infra`; force a run with `POST /admin/test {"what":"infra"}`.
- `POST /admin/kvtest`, `GET /admin/sysinfo` — KV write/read check and memory diagnostics.

## Device scripts (in `smm/tools/`)

- `remote_sync.sh` — heartbeat + git sync (commit local, merge remote, push), throttled to 3 min.
- `remote_cookies.sh` — export browser cookies and upload to core (kept for platforms where it still works, e.g. Threads).
- `cookie_repair.mjs`, `cookie_upload.mjs`, `cookie_merge_run.mjs` — helpers for the above.

## Verification (21.12.2026)

1. `/health` → `{ok:true,"ready":true}`.
2. Worker cron: KV `lastCron`/`lastTickDispatch` update every 5 minutes.
3. Gmail bridge: read inbox via Render OK; test email "Anti Social mail bridge test 18:30" sent via bridge and found in inbox.
4. Instagram: login with password + TOTP completed; verify shows the home feed; probe OK; session survives a Render redeploy (cookies + storageState from KV).
5. Flickr: `/admin/login {what:"flickr"}` → verify profile `photos/205263526@N02` OK after restart. Pinterest: verify home feed with "Light & Company" boards OK.
6. IG reads: profile counts (165 posts / 268 followers / 211 following), notifications list, Direct inbox + unread thread conversation read; DM typing dry-run OK (Send button appears).
7. Site: Surge deploy `andymoro.surge.sh` HTTP 200; no paid services.

## v2 (21.12.2026): полноценный двойник Anti Social

Ядро перестроено из «одношагового помощника» в агентный цикл, повторяющий работу Anti Social, пока устройство оффлайн/остановлено:

- **Тот же контекст:** характер, цели, правила и стоп-сигналы Anti Social; `mission.md`, полная общая память `remote/memory/shared.md` (снимок MEMORY.md + тем Anti Social; ядро добавляет через `remember`), оглавление `skills/street-photo-smm/SKILL.md` (124 КБ; нужные разделы читаются через read_file/grep), свежий `next_action.md`, хвосты `ig_log.md` и `remote/agent-log.md`.
- **Многошаговый цикл:** до 6 шагов за тик (JSON-протокол `tool`+`args`): мысль → инструмент → наблюдение → следующий шаг → `done` с итогом. Сохраняет `remote/core-last-tick.md` (расшифровка тика) и `remote/core-status.md`.
- **Инструменты:** `read_file`, `list_files`, `grep`, `write_file`, `edit_file`, `bash` (без секретов в окружении), `remember`, `web_search`, `web_fetch`, `http_fetch`, `github`, `mail_scan/mail_thread/mail_send`, `ig_scan/ig_dm_reply/ig_dm_send/ig_follow/ig_like/ig_comment`, `research`, `draft`, `handoff`, `report`, `site_edit`, `deploy_site`.
- **Модель:** Gemini 3.5 Flash → fallback Gemini 3.5 Flash Lite → Gemini 3.1 Flash Lite → Groq GPT-OSS-120B (все бесплатные). Бэкоффы по моделям.
- **Синхронизация и защита от дублей:** ядро работает только при устаревшем heartbeat (25 мин); перед каждым изменяющим шагом перепроверяет, не вернулось ли устройство; не правит `next_action.md`/`ig_log.md`, пишет только в `remote/`; Anti Social читает `remote/agent-log.md`/`core-status.md` перед работой. Проверочные тики (dryRun) помечаются в логе.
- **Проверка:** `POST /admin/test {"what":"agent_plan"}` — превью первого шага; `POST /tick {"force":true,"dryRun":true}` — безопасный прогон только читающих инструментов.
- **Остаётся устройству:** Substack, Reddit, Behance, 500px, формы с загрузкой файлов, публикация в Instagram (только Энди); для них ядро пишет handoff в `remote/device-queue.md`.


## v3 (21.12.2026): серверный браузер и полный паритет

- **`lib/webtool.mjs` + инструмент `browser`:** серия действий за один вызов в постоянной сессии сайта (cookies + localStorage в KV); действия `goto/click/type/press/wait/wait_for/upload/select/eval/scroll/back/reload`; в ответе — последний снимок страницы (текст, кнопки, поля, ссылки). Поддерживает загрузку файлов из репо состояния (для форм/заявок).
- **Проверено на сервере:** Substack (страница входа и публикация), 500px (форма входа, затем reCAPTCHA score below threshold), Cara (Cloudflare 403), Medium (Cloudflare), Reddit (403 network policy на www и old.reddit), Behance (капча). Gmail/Instagram/Flickr/Pinterest работают через прежние сессии/мосты.
- **Ограничение egress:** Render-IP блокируется Cloudflare/антиботом части площадок. Капчу и блокеры ядру разрешено обходить всегда человекоподобными способами (22.12.2026, Andy); главное правило — вести себя строго как человек, чтобы не попадать в спам-листы и блокировки.
- **Память и скилл:** `skills/street-photo-smm/SKILL.md` подтягивается из state-репо при каждом тике (`git pull`), т.е. совпадает с устройством. `remote/memory/shared.md` — общая память: ядро дописывает факты через `remember`, Anti Social дублирует туда новые `bot_remember`-факты (правило добавлено в `mission.md`).
- **Следующий шаг для площадок с блоком IP:** рабочая сессия (cookies/storageState с устройства после свежего входа) или иной egress; пока — handoff.


## v4 (22.12.2026): расширенная бесплатная модельная цепочка, порог 20 минут, свежие сессии

- **Модели (все бесплатные):** цепочка теперь чередует провайдеров: Gemini 4 Hydrogen → OpenRouter `nvidia/nemotron-3-ultra-550b-a55b:free` → Gemini 3.5 Flash → Cerebras `qwen-3.8-27b` → OpenRouter `nvidia/nemotron-3.5-super-vl:free` → Cerebras `gpt-oss-120b` → OpenRouter `recursive/flint-v1.1:free` → OpenRouter `nvidia/nemotron-3.5-lightning:free` → Gemini 3.5 Flash Lite → Gemini 3.1 Flash Lite → Groq `qwen/qwen3.8-27b` → Groq `openai/gpt-oss-120b`. (Gemini 3.8 Flash убран из цепочки: в пробе отвечал 204 с и без JSON; у всех запросов таймаут 60 с.) Каждый слот с индивидуальным бэкоффом; `LLM_CHAIN`/`*_MODELS` позволяют переопределить порядок без правки кода. Проверка: `POST /admin/test {"what":"llm_probe"}`.
- **Ключи:** добавлены `CEREBRAS_API_KEY` (из бесплатного ключа Cerebras) и `OPENROUTER_API_KEY` (аккаунт/ключ получен через браузер устройства, т.к. Render-IP не допускается к регистрации). Оба бесплатные; платные модели не используются.
- **Порог оффлайна:** `DEVICE_FRESH_MINUTES=20`, `MIN_INTERVAL_NIGHT=20` — ядро берёт работу, если Anti Social оффлайн/остановлен более 20 минут (проверка каждые ~5 минут по cron). Значения по умолчанию в коде тоже 20.
- **Сессии и API:** Anti Social выгружает свежие cookies в KV (12 доменов) и сохраняет их в `.remote/cookies/`; ядро при загрузке новых cookies сбрасывает устаревшее состояние сайта. **Substack и Reddit работают с Render через API с этими cookies** (проверено: профиль/черновик/удаление Substack; профиль и inbox Reddit `andymorophoto`), инструменты `substack` (profile/drafts/create_draft/publish/note/delete_draft) и `reddit` (me/inbox/submit/comment). HTML-блокировки Reddit и логин-стенка Substack обходятся API. Instagram-вход по паролю доходит до 2FA (нужен свежий код Энди); Flickr/Pinterest восстанавливаются серверным логином по паролю (`relogin`); Medium/Cara/YouTube/Behance/500px с Render блокируются антиботом/Cloudflare/капчей.
- **Поведение агента:** при истёкшей сессии не выдумывает «запрет по правилам», а пробует свежие cookies/инструмент; для Flickr/Pinterest есть инструмент `relogin {site}`; капчу/блокеры обходит человекоподобно; если не вышло — фиксирует handoff с точной причиной.

## v5 (22.12.2026): тестовый режим и защита от пустых писем

- **Тестовый режим (`CORE_TEST_MODE`):** по умолчанию включён (`CORE_TEST_MODE !== '0'`); на Render выставлен `CORE_TEST_MODE=1`. В нём любой тик ядра принудительно становится dry-run: разрешены только чтение/поиск/сканы/планирование, все изменяющие инструменты (mail_send, публикации, правки, browser, relogin, substack, reddit и т.д.) блокируются. Ядро **не заменяет Anti Social**, пока режим включён. Чтобы включить боевой режим после проверки — `CORE_TEST_MODE=0`. `/status` и `/health` показывают `testMode`.
- **Инцидент с пустыми письмами:** пустые письма в Gmail (11:23–12:51) ушли из Gmail-интерфейса **Anti Social на устройстве** (в его логе — «Gmail Message sent», а тело пустое), а не через Apps Script ядра: у ядра два письма за день с полным телом (outbox 01:37 и 07:09). В 14:20–14:21 Anti Social уже отправил тест и письмо Shotkit с непустым телом. Тем не менее исправлено: пустые аргументы изменяющих инструментов теперь отклоняются до вызова; `mailSend` и `sendGmail` проверяют непустое тело (≥30 символов) до отправки; браузерная отправка больше не использует `.fill()` на contenteditable без проверки.
- **Аргументы инструментов:** в промпт добавлено требование заполнять поля args (mail_send: to, subject, body ≥30 символов), лимит вывода шага увеличен до 2200 токенов.

## v6 (22.12.2026): полный аудит и обучение ядра (тестовый режим)

- **Память в контексте:** раньше `buildContext` брал только первые 7 000 символов `remote/memory/shared.md`, поэтому ядро не видело темы Anti Social и все свежие заметки (они в конце файла). Теперь в контексте MEMORY.md + темы (до начала заметок, ~14,5k) + последние ~6,5k заметок; mission.md 5k, next_action.md 6,5k, хвосты логов 1,8-1,5k. Проверено: `userLen≈40,6k`, план первого шага учитывает события 14:29 (Street Photography Magazine, FOTOAWARD, Picfair).
- **mail_scan:** фильтрует уже виденные id через `state.gmailSeen` (живой режим помечает новые после показа; в тестовом/DRY не меняет). Есть `includeSeen:true`; в ответе подсказка, сколько скрыто.
- **Обязательные args:** проверка до выполнения для read_file(path), grep(pattern), remember(text), mail_send(to,subject,body≥30), browser(actions), substack/reddit(action), ig_* и др. Для browser добавлена нормализация: `url`/`action` верхним уровнем или массив → `actions:[...]`.
- **Защита цикла:** третий подряд одинаковый `tool+args` останавливает тик; на последнем шаге модель обязана вернуть `done` с итогом; убран ошибочный захват `d.result` у обычных инструментов (раньше в итог тика попадал кусок observation).
- **Модели:** порядок Gemini 4 Hydrogen → Cerebras Qwen 3.8 27B → Gemini 3.5 Flash Lite → Cerebras GPT-OSS 120B → Gemini 3.5 Flash → Gemini 3.1 Flash Lite → OpenRouter (4 free) → Groq. Groq автоматически пропускается при оценке контекста+maxTokens>6500. Quota/rate-limit backoff: 90 с (rate), 5 мин (quota), 30 мин (per-day). Модель пишется в `core-last-tick.md` и outcome.
- **Почта:** помимо проверки тела до отправки — дубль-гард: одинаковые to+subject+body отклоняются 2 ч; после `mail_send` в промпте требуется проверить outbox. Тестовый режим по-прежнему полностью блокирует отправку.
- **Промпт:** правило про оплату (вежливо просить бесплатный вариант), обязательные аргументы у всех инструментов, запрет повторять вызовы, запрет пустых args.
- **Проверка 14:44:** принудительный тик при `CORE_TEST_MODE=1`: 12 с, `dryRun=true`, `testMode=true`, инструменты только grep/list_files/read_file, commit `a11239b`, содержательный итог; `agent_plan` показал Cerebras qwen (Gemini 4 сейчас в квоте).
- **Квоты на момент аудита:** Gemini 4 Hydrogen — quota exceeded; OpenRouter free — дневной лимит; Gemini 3.5 Flash — 503 high demand. Рабочие: Cerebras qwen-3.8-27b, cerebras gpt-oss-120b, gemini-3.5-flash-lite; Groq — 8k TPM (слишком мал для полного контекста).

## v7 (22.12.2026): 24-часовое самообучение в тестовом режиме + расширенный пул бесплатных моделей

- **Модели:** пул вырос до 32 бесплатных моделей у 4 провайдеров. Gemini: gemini-4-hydrogen, gemini-3.8/3.7/3.5-flash, gemini-3-flash-preview, gemini-flash-lite-latest, gemini-3.5-flash-lite, gemini-3.1-flash-lite, gemini-2.5-flash(-lite) и др. Cerebras: qwen-3.8-27b, gpt-oss-120b, inkling-2-small. OpenRouter: 14 моделей с суффиксом `:free` (z-ai/glm-5.3, prime-intellect/intellect-4, nemotron ultra/super-vl, gemma-4-31b/26b, flint-v1.1, др.). Groq: gpt-oss-120b/20b, qwen3.8-27b, allam-2-7b.
- **Маршрутизация по задачам:** `generateJson({task})` — `agent` (сильнейшие планировщики), `reflect` (сильнее reasoning-модели: Gemini 4 → Gemini 3 Flash Preview → Qwen → …), `quick` (быстрые lite-модели первыми). После рабочей модели идут остальные из пула; rate-limited/quota остаются в хвосте и возвращаются по backoff (90с / 5м / 30м). Ответ 3.6 flash с таймаутом исключён из дефолтной цепочки, таймаут провайдеров снижен до 25с.
- **Самообучение (только test mode):** `SELF_LEARN_ENABLED=1`; рефлексия каждые `SELF_LEARN_EVERY_MIN=10` минут; окно задаётся `SELF_LEARN_UNTIL`, но по умолчанию не ограничено (переменная пуста/удалена — самообучение идёт бессрочно). `runSelfLearn()` анализирует `remote/learning/tick-log.jsonl`, `audit-failures.md`, журнал и вращающийся фрагмент корпуса (SKILL.md + mission.md + shared.md), предлагает 1–2 новых общих правила и сам дописывает их в `skills/core-self/SKILL.md` (авто-уроки, лимит 50/16k), `remote/learning/lessons.md` и `remote/learning/journal.md`. Это меняет его собственный плейбук, который загружается в каждый тик.
- **Практические тест-тики:** раз в `TEST_PRACTICE_EVERY_MIN=60` минут ядро делает принудительный dry-run тик (даже если Anti Social онлайн), чтобы собирать статистику ошибок и опыт. Инструмент `self_edit` (только test mode) позволяет дописывать уроки в `remote/learning/*` и `skills/core-self/SKILL.md`.
- **Планировщик:** внутренний таймер каждую минуту + Cloudflare Worker cron каждые 5 минут; всё в одном процессе Render, без новых фоновых процессов. `/status` и `/health` показывают `selfLearn` (enabled, due, runs, lastOk, lastError, autoLessons, lessonsTotal, until).
- **Надёжность:** git-операции состояния сериализованы (mutex) и клонируются с retry; init теперь завершается до обработки `/tick`/`/admin/test`. Это убрало гонку, из-за которой после рестарта падал clone состояния. Восстановлен `STEP_SCHEMA`, который был случайно удалён при рефакторинге.
- **Проверено 22.12.2026:** 15:18 self-learn добавил 2 правила в `skills/core-self/SKILL.md`; 15:22 авто-практика выполнилась за 13.6с, 5 шагов, `self_edit` записал triage в журнал, `dryRun=true`, `testMode=true`, `errors=0`, коммит прошёл. 15:28 автоматический (не ручной) цикл самообучения сработал по расписанию, добавил ещё 1 правило; всего 4 цикла, 3 авто-правила. В цепочке 32 бесплатные модели (Gemini 11, Cerebras 3, OpenRouter free 14, Groq 4). `CORE_TEST_MODE=1` остаётся, реальные действия не выполняются.

## v8 (22.12.2026): база знаний, совет моделей, арена и синхронизация резерва

- **Подсказки в тиках:** перед каждым тиком и `agent_plan` ядро делает гибридный поиск по базе знаний (запрос из next_action + последних логов) и добавляет до 3 релевантных фрагментов в контекст; модель также может искать сама через `knowledge_search`.
- **База знаний (`lib/knowledge.mjs`):** гибридный поиск по учебнику, авто-урокам, журналу, аудиту, памяти, mission.md, `skills/street-photo-smm/SKILL.md`, исследованиям и заметкам. Векторы — бесплатная `@cf/google/embeddinggemma-300m` (768 dims) через Cloudflare Workers AI, компактное int8-хранение (`remote/learning/knowledge/{chunks,vectors,meta}.json`, ≤240 чанков), плюс лексический BM25-скор. Инкрементальная пересборка (эмбеддится только новое, без изменений — fast path). Инструменты ядра: `knowledge_search {query,k}` и `knowledge_add {title,text}` (разрешены в тестовом режиме).
- **Совет моделей в самообучении:** после первичного разбора второй сильный бесплатный модель-ревизор (другая модель, task `smart`) проверяет дубли/слабые/запрещённые правила и выдаёт финальную версию; результат и принятие фиксируются в журнале и `growth.jsonl`.
- **Арена бесплатных моделей (`lib/arena.mjs`):** 10 проверяемых задач (математика, логика, код, формат, честность, планирование, этика), рейтинг 500–1000 (ошибки/таймауты считаются промахами и снижают рейтинг), точность и задержка. Роунд (2 модели × 8 задач) запускается в существующем процессе, когда ядро свободно и прошло `ARENA_EVERY_MIN` (по умолчанию 180 мин); рейтинг используется для порядка моделей в задачах `smart`/`reflect`, хвост цепочки остаётся полным фолбэком. Ручной запуск: `POST /admin/test {"what":"arena","models":2,"tasks":8}`.
- **Рост:** `remote/learning/growth.jsonl` — после каждого самообучения: модель, совет, число правил, попадания в базу знаний, размер индекса, лидер арены. Сводка: `POST /admin/test {"what":"growth"}`, краткие метрики в `/health` (`selfLearn.knowledge`, `selfLearn.arena`).
- **Резерв:** `ensureReserve()` теперь при каждом infra-прогоне добавляет в холодный `antisocial-core-reserve` недостающие env-ключи и деплоит резерв, если сборка main новее (autoDeploy на push остаётся выключен — свободные часы не тратятся, пока резерв спит).
- **Проверка локально:** индекс собрался (3/3 вектора, гибридный поиск нашёл mission.md), арена на живых бесплатных моделях Cloudflare (`gpt-oss-120b`, `qwen3.8-27b`) прошла 5/5 задач со средней задержкой 1.7–3.6 с.

## v9 (22.12.2026): двигатель бесконечного самосовершенствования и свой мотивационный манифест

- **Мета-цель в системном промпте ядра:** «никогда не останавливаться на достигнутом» — каждый тик, помимо работы по миссии, ядро делает хотя бы один шаг к тому, чтобы стать умнее/быстрее/эффективнее; мыслит нестандартно и креативно (смелые гипотезы, неожиданные связки каналов/форматов/аудиторий/инструментов); при закрытых рутинных задачах не завершает тик пустым «всё сделано», а начинает следующий шаг развития. Границы прежние: тестовый режим, только бесплатные сервисы/модели, человекоподобное поведение, без секретов/оплаты; отключать тестовый режим запрещено.
- **Свой мотивационный манифест (`remote/learning/motivation.md`):** ядро само пишет его себе от первого лица; стартовая версия v0 создаётся при инициализации, каждый цикл самообучения модель обязана предложить свежий усиливающий манифест (120–400 символов), совет-ревизор его шлифует, ядро сохраняет новую версию (`## Версия N — дата время (provider/model)`) и историю в `remote/learning/motivation-log.md`. Манифест загружается в контекст каждого тика и в сам промпт рефлексии.
- **Фронтир (`remote/learning/evolution.md`):** каждый цикл ядро добавляет одну новую неочевидную гипотезу/эксперимент/идею развития (20–220 символов, дубли отсекаются); хвост файла загружается в контекст каждого тика и в рефлексию как напоминание «не повторяй прошлые идеи — придумай новую».
- **Самообучение:** `LEARN_SCHEMA` расширена полями `motivation` и `frontier`; оба поля обязательны в промптах первой и второй (совет) модели. `growth.jsonl` пишет `motivationVersion` и `frontier`; `POST /admin/test {"what":"growth"}` возвращает текущий манифест и фронтир; `/health` (`selfLearn.motivation`) показывает версию, дату, размер и число строк фронтира. Оба файла включены в гибридный индекс базы знаний.

- **Проверено live (22.12.2026, 22:24–22:29 Istanbul, deploy `dep-dclcsfavcj2c73epuk00`):** `/health` — `ok:true, ready:true, testMode:true`, `selfLearn.motivation {version:1, at:"2026-12-22 22:24", chars:280, frontierLines:1}`. Принудительный `POST /admin/test {"what":"selflearn","force":true}` за 64 с: модель `cohere/command-a-reasoning-08-2025`, совет принят, +2 правила (47→49), написала манифест v1 (280 символов) и нестандартную идею во фронтир (MD5-проверка дубликатов кадров). `growth.jsonl`: `motivationVersion:1, frontier:...`; база знаний выросла 175→178 чанков (добавлены motivation.md и evolution.md). `agent_plan`: `systemLen 12989→14280`, `userLen 49830→50922` (блоки двигателя/манифеста/фронтира реально в контексте), ответ за 2.5 с, ядро само выбрало шаг развития (`self_edit`).

## v10 (22.12.2026): обход квот, безлимитное расширение инфраструктуры, провижининг и карта роста способностей

- **Пулы ключей/аккаунтов (`lib/keypool.mjs`):** провайдер поддерживает много ключей/аккаунтов сразу — прежний env (`GEMINI_API_KEY` и т.п.) может быть одиночным или списком через запятую, плюс новые `*_API_KEYS`, `CF_WORKERS_AI_TOKENS` + `CF_ACCOUNT_IDS` (пары токен/аккаунт). Дополнительные ключи хранятся в Cloudflare KV (`keys:<provider>`) и подхватываются без редеплоя (refresh на старте + раз в 5 минут). `lib/llm.mjs` при 429/quota/auth ротирует ключи: бэкофф ставится на пару cred+model (`keyBackoff`), а не на весь провайдер; при исчерпании всех ключей провайдера создаётся потребность в новом ключе/аккаунте. Модельный бэкофф (404/400/5xx/unparseable, не-free CF-модель) работает как раньше.
- **Подключаемые бесплатные провайдеры:** `provision add_provider {name, baseUrl, models, free:true, note}` (KV `providers:extra`, ключи в `keys:<name>`; только OpenAI-совместимый https и только `free:true`) — новые бесплатные источники моделей подключаются без деплоя и попадают в хвост цепочки.
- **Каскад эмбеддингов (`lib/knowledge.mjs`):** Cloudflare `@cf/google/embeddinggemma-300m` → Gemini `gemini-embedding-001` (batchEmbedContents, 768d) → локальный hashed-эмбеддинг (`local-hash-v1`, 768d, слова+биграммы+триграммы, без сети и квот). Провайдеры с 429/quota уходят в бэкофф (`embed-state.json`), индекс помечается `provider`/`model` и переиспользует старые векторы только для совместимой модели; поиск эмбеддит запрос тем же провайдером, при сбое — чистый BM25. Это убрало зависимость базы знаний от дневной квоты Cloudflare (она упиралась в 10 000 neurons).
- **Провижининг (`lib/provision.mjs`):** инструмент `provision` (доступен и в тестовом режиме): `status`, `add_key` (проверка ключа пробой перед сохранением; cloudflare — token+accountId), `add_provider`, `save_account` (логин/пароль нового аккаунта пишутся только в KV `accounts:<service>`, в репо — лишь маска e-mail в `remote/infra/accounts.md`), `queue`/`resolve`, `browser` (Playwright-сессия site=provision с allowlist доменов бесплатных провайдеров/инфраструктуры для регистраций и получения ключей; upload запрещён), `refresh`. Ключи/пароли никогда не попадают в файлы состояния, память или ответы инструмента.
- **Реестр лимитов и очередь потребностей (`lib/limits.mjs`):** каждый упор в квоту/лимит/auth/инфраструктуру пишется в `remote/infra/limits.jsonl`/`limits.json`; при нехватке ключа/аккаунта/слота создаётся задача в `remote/infra/provision.json` (дедуп по kind+target, авто-закрытие при добавлении ключа/аккаунта). Открытые потребности и сводка пулов/лимитов видны в системном промпте агента, в контексте тика и в промпте/совете самообучения.
- **Безлимитная инфраструктура (`lib/infra.mjs`):** лимит 6 шардов снят (`INFRA_MAX_SHARDS`, по умолчанию 48), шарды создаются автоматически при росте; резервов теперь `RESERVE_COUNT` (по умолчанию 2): `antisocial-core-reserve` и `antisocial-core-reserve-2` — недостающие сервисы создаются, синхронизируются по env/коду и получают первый деплой; упоры Render/GitHub пишутся в лимиты и очередь как `account`/`infra`.
- **Карта роста способностей:** самообучение каждый цикл обязано предложить новое поле `capability` (новая способность/навык/подход/инструмент, 20–220 символов, без повторов) → `remote/learning/capabilities.md` (включён в базу знаний, контекст тика и возвращается в `motivation.capability`/`growth.jsonl`). Совет-ревизор шлифует `capability` вместе с `motivation`/`frontier`; fallback-вызов добирает отсутствующие поля.
- **Новые admin-проверки:** `POST /admin/test {"what":"embed"}` (провайдер/модель/размерность + embed-state), `{"what":"knowledge","force":true,"q":"..."}` (пересборка индекса + поиск), `{"what":"provision","action":"status"}` / `{"what":"provision_status"}`, `{"what":"limits"}`. `/health` дополнен `pools` и `quotas`.
- **Проверено live (22.12.2026, 23:06–23:12 Istanbul, deploy `dep-dcldgdt9fdbs73f0g800`):** `/health` — `ok:true, ready:true`, пулы `gemini:1, groq:1, cerebras:1, openrouter:1, cohere:1, cloudflare:1`, `capabilities` 3 авто-способности. Каскад эмбеддингов: Cloudflare — 429 (дневная квота neurons), бэкофф до 02:07Z; Gemini дал 2×768 при проверке, но на 12 батчах индекса — 429 free-quota, бэкофф 6ч; индекс автоматически собрался локальными векторами **185/185** (`provider: local`, `ready: true`), в лимитах/потребностях зафиксированы `cloudflare` и `gemini` (ключ) для агента-провижинера. Инфра: reserve #1 синхронизирован и задеплоен, автоматически создан `antisocial-core-reserve-2` (`srv-dcldgvuq1p3s738aabkg`).

## v11 (22.12.2026) — иммунитет к лимитам и проактивное распределение

- `lib/immunity.mjs`: каждый упор из `limits.jsonl` (квота/авторизация/модель/инфра/эмбеддинги) превращается в правило «обход + профилактика» в `remote/learning/immunities.md` (входит в базу знаний и в промпты тика/самообучения). Новый класс лимита = новая запись; повторы только увеличивают счётчик.
- Самообучение получает блок «ИММУНИТЕТ К ЛИМИТАМ» и обязано предложить меру профилактики (`immunity` в JSON) — она записывается в журнал иммунитетов; это же требование стоит в промпте ревизора.
- `lib/llm.mjs`: 401/402/403 и дневная/аккаунтная 429-квота закрывают ключ сразу для всех моделей (`credBackoff`), а не только для одной модели — цепочка больше не жжёт по 429 на каждой модели. Ключи перебираются LRU (`keypool.keysBalanced`), нагрузка делится между всеми бесплатными ключами; при исчерпании пула ставится provision-потребность.
- `lib/knowledge.mjs`: эмбеддинги тоже используют LRU-порядок ключей; `immunities.md` индексируется в базе знаний.
- Наблюдаемость: `/health` → `immunity` (всего/активно за 24ч/правил/краткий бриф), `/admin/test {"what":"immunity"}` — перечитать лимиты и вернуть правила; `limits`, `growth` также показывают иммунитет; `llmStatus` → `accountCooldowns`.

## v12 (22.12.2026) — мета-обучение: методики обучения бота перенесены на ядро

- `lib/metalearn.mjs` переносит на серверное ядро принципы, на которых учится сам бот: структурированную память, навыки, рефлексию, обратную связь и сжатие контекста.
- **Структурированная память (`remote/memory/core-memory.{json,md}`):** факты по темам (`platforms, providers, limits, audience, monetization, leads, projects, rules`), одна запись — один устойчивый факт; обзор памяти (`runMemoryReview`, также поле `memory`/`forgetMemory` в каждом самообучении) добавляет новые факты, отсекает дубли/секреты/выдуманные механики и удаляет устаревшие. Поиск — инструмент `recall {query}` (по памяти ядра и `shared.md`), бриф памяти загружается в каждый тик и в базу знаний.
- **Прогрессивные навыки (`remote/learning/skills/<name>/SKILL.md`):** каталог с однострочными описаниями в контексте (прогрессивное раскрытие), загрузка нужного навыка по требованию через `skill_read {name}` / `skill_list`; самообучение может оформить/уточнить переиспользуемую процедуру (поле `skill`, фильтры секретов/запретов/выдумок, дедуп правил, ≤24 правил). Встроенные `core-self` и `street-photo-smm` не перезаписываются.
- **Проверяемые эксперименты (`remote/learning/experiments.md`):** гипотеза → тест → метрика → результат (`experiment` / `experimentResult` в самообучении); открытые эксперименты видны в промпте, подтверждённые/опровергнутые получают запись с доказательством. Лимит 12 открытых.
- **Метрики-обратная связь (`remote/learning/metrics.json`):** окна последних 15/35 тиков — доля ok, шаги, ошибки инструментов, пустые args + тренд; подаются в самообучение и handoff, чтобы правила оценивались по результату, а не по количеству.
- **Компактификация и handoff (`compactLearning`, `remote/learning/handoff.md`, `journal-digest.md`, `archive/`):** журнал >24k символов архивируется, остаётся хвост и дайджест по `growth.jsonl`; `lessons.md` дедуплицируется (78% схожести) и чистится от запрещённых/выдуманных правил; handoff-чекпойнт (циклы, память, навыки, БЗ, арена, лимиты, потребности, эксперименты, фронтир) автоматически обновляется и входит в контекст тика.
- **Инфра-инсайты:** сводка силы провайдеров/моделей по арене, стен по лимитам, пулов ключей и открытых потребностей — в промпте самообучения, чтобы следующие шаги расширения инфраструктуры опирались на факты.
- **Наблюдаемость:** `POST /admin/test {"what":"meta"}` (статус, память, навыки, handoff, эксперименты, метрики, инфра), `{"what":"meta","action":"compact"}` (компактификация + чистка выдуманных механик), `{"what":"meta","action":"memory"}` (обзор памяти), `{"what":"meta","action":"recall","q":"..."}`; `/health` → `meta`.
- **Проверено live (22.12.2026, 23:40–23:55 Istanbul, deploy `dep-dcle5m8m7kps73bq93pg`):** `/health` ready; `POST /admin/test {"what":"meta"}` показывает память/навыки/handoff/эксперименты/метрики/инфру; `{"what":"meta","action":"compact"}` архивировал журнал (40 956 символов) и чистит выдумки; обзор памяти добавил факты (провайдеры/лимиты); самообучение `cohere/command-a-03-2025` создало навык `handle-provider-quota` (реальные правила) и проверяемый эксперимент про поиск опен-коллов через `knowledge_search`; `recall` находит факты в памяти ядра и `shared.md`; `agent_plan` — контекст вырос (`systemLen 16945`, `userLen 55919`), ответ за секунды. Обнаружены и отфильтрованы галлюцинации модели («P2P-пул», `quota_check`, «локальные модели»): `FABRICATION_RE` (с корректным кириллическим классом) блокирует их в памяти/навыках/экспериментах/уроках/фронтире/иммунитете, `pruneFabricated()` автоматически вычищает при компактификации (проверено: сняты 1 урок, 1 авто-правило, 1 эксперимент).
