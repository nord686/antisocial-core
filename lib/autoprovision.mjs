// Autonomous provisioning agent: when quotas pin the core (open needs / thin pools), it drives the
// existing browser + Gmail bridge + provision tools itself to register new free accounts and keys.
// Runs inside the existing process (timer); no new daemons, secrets never enter the state repo.
import { config, istanbulNow } from './config.mjs';
import { readJson, writeJson, readText, writeText } from './fsutil.mjs';
import { generateJson } from './llm.mjs';
import { runTool } from './tools.mjs';
import * as keypool from './keypool.mjs';
import { loadNeeds, enqueueNeed, limitsBrief, needsPrompt, resolveNeeds } from './limits.mjs';
import { provisionBriefText } from './provision.mjs';
import { gitState } from './git.mjs';

const STATE_FILE = 'remote/infra/autoprovision.json';
const LOG_FILE = 'remote/infra/autoprovision-log.md';
const MAX_STEPS = Math.max(3, Math.min(Number(process.env.AUTOPROVISION_MAX_STEPS || 8), 12));
const TOOLS = ['provision', 'mail_scan', 'mail_thread', 'web_search', 'web_fetch', 'read_file', 'grep', 'knowledge_search', 'recall', 'skill_read', 'self_edit', 'knowledge_add'];

const SIGNUP_HINTS = {
  cloudflare: 'https://dash.cloudflare.com/sign-up (email+пароль) → подпись/подтверждение; Workers AI Free — 10k neurons/сутки. accountId — hex в URL dash.cloudflare.com/<accountId>/...; токен: https://dash.cloudflare.com/profile/api-tokens → Create Token → Workers AI.',
  gemini: 'https://aistudio.google.com/app/apikey — нужен Google-вход; если Google требует телефон/новый аккаунт невозможен, это блокер → переходи к другому бесплатному провайдеру.',
  openrouter: 'https://openrouter.ai/sign-up (email) → https://openrouter.ai/settings/keys (free :free модели).',
  groq: 'https://console.groq.com/ (Sign Up email) → https://console.groq.com/keys .',
  cerebras: 'https://cloud.cerebras.ai/ (Sign Up email) → API Keys.',
  cohere: 'https://dashboard.cohere.com/welcome/register (email) → API Keys (trial key).',
  huggingface: 'https://huggingface.co/join (email) → https://huggingface.co/settings/tokens (write/read token; router: https://router.huggingface.co/v1/chat/completions).',
  nvidia: 'https://build.nvidia.com/ (Sign Up email) → Get API Key на странице модели; baseUrl https://integrate.api.nvidia.com/v1/chat/completions, модели: meta/llama-3.3-70b-instruct, deepseek-ai/deepseek-r1, qwen/qwen2.5-coder-32b-instruct.',
  sambanova: 'https://cloud.sambanova.ai/ (Sign Up email) → API Keys; baseUrl https://api.sambanova.ai/v1/chat/completions, модели: Meta-Llama-3.3-70B-Instruct, DeepSeek-R1, Qwen2.5-72B-Instruct.',
  mistral: 'https://console.mistral.ai/ (Sign Up) → API Keys; baseUrl https://api.mistral.ai/v1/chat/completions, модели: mistral-small-latest, open-mistral-nemo, open-mixtral-8x22b.',
  together: 'https://api.together.ai/settings/api-keys; baseUrl https://api.together.xyz/v1/chat/completions, модели: meta-llama/Llama-3.3-70B-Instruct-Turbo-Free.',
  deepinfra: 'https://deepinfra.com/dash/api_keys; baseUrl https://api.deepinfra.com/v1/openai/chat/completions, модели: meta-llama/Meta-Llama-3.1-70B-Instruct.',
  pollinations: 'https://enter.pollinations.ai/ — бесплатный API-ключ; анонимный keyless-тариф text.pollinations.ai/openai уже подключён (1 ответ/45с на сеть).',
  aihorde: 'https://aihorde.net/register — введи Display Name и нажми Submit (или войди через GitHub/Discord/Google); получишь личный API-ключ аккаунта (приоритет выше анонимного 0000000000). Затем provision add_key provider=aihorde.',
};

const STEP_SCHEMA = {
  type: 'object',
  properties: {
    thought: { type: 'string' },
    tool: { type: 'string', enum: [...TOOLS, 'done'] },
    args: { type: 'string' },
    result: { type: 'string' },
  },
  required: ['thought', 'tool'],
};

let running = false;

function scrub(s) {
  return String(s || '')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[key]')
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, '[key]')
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, '[key]')
    .replace(/[A-Za-z0-9_-]{28,}/g, (m) => (/[0-9]/.test(m) && /[a-zA-Z]/.test(m) && !/^https?:/.test(m) ? '[token]' : m))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw || '').trim();
  if (!s) return {};
  try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch {}
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { const v = JSON.parse(s.slice(a, b + 1)); return v && typeof v === 'object' ? v : {}; } catch {} }
  return {};
}

function poolSnapshot() {
  const p = keypool.brief().pools || {};
  return { ...p };
}

const EXPLORE_PROVIDERS = ['nvidia', 'sambanova', 'huggingface', 'mistral', 'together', 'deepinfra'];

function inBackoff(state, id) {
  const until = state && state.nextAt && state.nextAt[id];
  return !!(until && Date.now() < Date.parse(until));
}

function pickNeed(state = null) {
  const needs = loadNeeds().filter((n) => n.status !== 'done');
  // Embed-only quota needs (e.g. gemini embeddings) are not worth a signup: LLM keys still work
  // and hashed local embeddings cover search, so don't spend an attempt on them.
  const keyNeeds = needs.filter((n) => n.kind === 'key' && n.target && !/^эмбеддинги/i.test(n.reason || ''));
  // First: an open key need that is not in backoff (rotate across providers instead of hammering one).
  const eligible = keyNeeds.filter((n) => !inBackoff(state, n.id || n.target));
  if (eligible.length) {
    return eligible.slice().sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))[0];
  }
  const openTargets = new Set(keyNeeds.map((n) => n.target));
  // Thin pool + recent quota pressure (LLM quota only, not embed-only) → queue a need proactively.
  const pools = keypool.brief().pools || {};
  const q = limitsBrief();
  const by = q.byProvider || {};
  let cand = null;
  for (const prov of keypool.KNOWN_PROVIDERS) {
    if (prov === 'github') continue; // uses the existing GitHub token; no signup needed
    if (prov === 'gemini') continue; // Google account/login is not creatable autonomously; other models still serve
    if (openTargets.has(prov)) continue; // already queued (possibly waiting in backoff)
    const info = by[prov] || {};
    if (info.lastKind === 'embed-quota') continue; // embeddings quota only: the LLM key still works
    const n = pools[prov] || 0;
    const hits = info.count || 0;
    if (n === 0 || (n < 2 && hits >= 1)) {
      const score = hits + (n === 0 ? 100 : 0);
      if (!cand || score > cand.score) cand = { prov, hits, n, score };
    }
  }
  if (cand) {
    return enqueueNeed({ kind: 'key', target: cand.prov, reason: `авто-расширение: пул ${cand.prov} = ${cand.n} ключей, упоров ${cand.hits}; нужен дополнительный бесплатный ключ`, hint: SIGNUP_HINTS[cand.prov] || '' });
  }
  // All existing needs are cooling down: explore a new free provider not connected yet.
  for (const prov of EXPLORE_PROVIDERS) {
    if ((pools[prov] || 0) > 0 || openTargets.has(prov)) continue;
    const n = enqueueNeed({ kind: 'key', target: prov, reason: `авто-расширение: бесплатный провайдер ${prov} ещё не подключён`, hint: SIGNUP_HINTS[prov] || '' });
    if (n) return n;
  }
  return null;
}

function logLine(line) {
  try {
    const now = istanbulNow();
    const cur = readText(LOG_FILE, 60000) || '# Авто-провижининг ядра (аккаунты, ключи, провайдеры)\n';
    let out = cur.replace(/\s+$/, '') + `\n- [${now.date} ${now.time}] ${scrub(line).slice(0, 500)}\n`;
    if (out.length > 22000) out = '# Авто-провижининг ядра\n…[обрезано]\n' + out.slice(-18000);
    writeText(LOG_FILE, out);
  } catch {}
}

function systemPrompt() {
  return `Ты — агент расширения инфраструктуры ядра Anti Social (off-device, сервер). Цель: добыть рабочий бесплатный API-ключ или подключить нового бесплатного провайдера, чтобы квоты не тормозили ядро. Работай как человек, без спама; только бесплатные тарифы (никаких оплат/карт).

ПРАВИЛА:
- Секреты (пароль, ключ, токен) НИКОГДА не пиши в thought/result/файлы/логи. Сохраняй только через provision save_account (email, password, note) и provision add_key (provider, key, accountId?). В итоге не показывай ключ — пиши «добавлен, пул N».
- Почта для новой регистрации — алиас Энди: street.camera.action+<короткий латинский тег>@gmail.com (письма идут в тот же Gmail; читай mail_scan {query, includeSeen:true} / mail_thread {id}).
- Пароль для нового аккаунта придумай случайный (16+ символов) и сразу передай в provision save_account; в тексте не повторяй.
- Инструменты по одному за шаг, после каждого — observation. Браузер: provision {action:"browser", url?, actions:[...]} (allowlist провайдеров; действия goto/click/type/press/wait/wait_for/scroll/reload/back/eval). ВАЖНО: каждый вызов provision-browser начинается с новой пустой страницы, поэтому в ОДИН вызов включай url/goto и всю цепочку действий до нужного состояния (старая форма между вызовами не сохраняется). Формы: смотри INPUTS/BUTTONS в снимке; type — {action:"type", selector?|label?, text} (или click по полю и type). Если нужен чекбокс/капча — пробуй как человек (пауза, reload), не более 3 попыток.
- Сценарий: открыть регистрацию → заполнить → отправить → найти письмо подтверждения (mail_scan query: "to:<алиас> newer_than:1d" или "from:<домен> newer_than:1d", includeSeen:true) → mail_thread → перейти по ссылке/ввести код через provision browser (тот же site) → создать API key → provision add_key (ключ проверяется автоматически). Для cloudflare: accountId обязателен (hex из URL дашборда), ключ — API-токен Workers AI.
- Если провайдер требует телефон/Google-аккаунт/платёж и регистрация невозможна за 3 попытки — не упирайся: честно зафиксируй причину и попробуй другого бесплатного провайдера (provision add_provider {name, baseUrl, models, free:true}, затем добудь ключ и add_key). 
- Браузер: после goto/перехода по ссылке давай странице догрузиться действием {action:"wait", ms:8000} (поле ms, не time) и только потом смотри снимок; wait_for может висеть 30с.
- Если страница регистрации провайдера не отрисовала форму за 2 попытки (SPA «Loading...», Cloudflare-челлендж) — не трать шаги: зафиксируй блокер и переходи к другому провайдеру или к pollinations (keyless, уже подключён).
- Не выдумывай успех: add_key возвращает ok:true только если ключ реально прошёл проверку. Заканчивай tool="done" с кратким честным итогом (что сработало/что заблокировало, без секретов).`;
}

export function autoProvisionStatus() {
  const st = readJson(STATE_FILE, null) || { attempts: [] };
  const needs = loadNeeds().filter((n) => n.status !== 'done');
  return {
    running,
    lastAt: st.lastAt || null,
    attempts: (st.attempts || []).slice(-5).map((a) => ({ at: a.at, target: a.target, ok: a.ok, steps: a.steps, summary: scrub(a.summary || '').slice(0, 160) })),
    openNeeds: needs.map((n) => ({ id: n.id, kind: n.kind, target: n.target })),
    pools: keypool.brief().pools,
  };
}

export async function runAutoProvision({ force = false, need = null, maxSteps = MAX_STEPS } = {}) {
  if (running) return { ok: false, error: 'autoprovision already running' };
  const st = readJson(STATE_FILE, null) || { attempts: [], nextAt: {}, fails: {} };
  const target = need ? { id: `manual-${need}`, kind: 'key', target: String(need) } : pickNeed(st);
  if (!target) return { ok: true, skipped: true, reason: 'нет открытых потребностей и дефицита пула' };
  const now = Date.now();
  const nid = target.id || target.target;
  st.nextAt = st.nextAt || {};
  st.fails = st.fails || {};
  if (!force) {
    if (now - Date.parse(st.lastAt || 0) < 20 * 60_000) return { ok: true, skipped: true, reason: 'throttle 20m', nextAt: st.lastAt };
    if (st.nextAt[nid] && now < Date.parse(st.nextAt[nid])) return { ok: true, skipped: true, reason: 'backoff', nextAt: st.nextAt[nid] };
  }
  running = true;
  const started = new Date();
  const provTarget = String(target.target || '').toLowerCase();
  const before = poolSnapshot();
  const beforeNeedOpen = loadNeeds().filter((n) => n.status !== 'done' && n.target === provTarget).length;
  const prev = (st.attempts || []).filter((a) => a.target === provTarget).slice(-3).map((a) => `${a.at}: ${a.ok ? 'ok' : 'fail'} — ${scrub(a.summary || '').slice(0, 120)}`);
  const hint = SIGNUP_HINTS[provTarget] || '';
  const tag = `${provTarget.replace(/[^a-z0-9]/g, '').slice(0, 6)}${now.toString(36).slice(-4)}`;
  const alias = `street.camera.action+${tag}@gmail.com`;
  const baseUser = [
    `Сейчас: ${istanbulNow().date} ${istanbulNow().time} (Istanbul).`,
    `ЗАДАЧА: добыть/добавить рабочий БЕСПЛАТНЫЙ ключ для провайдера «${provTarget}» (потребность ${nid}).`,
    hint ? `Подсказка по входу: ${hint}` : 'Найди официальную страницу регистрации через web_search, если не знаешь.',
    `Новый email для аккаунта: ${alias} (Gmail-алиас Энди).`,
    '',
    '=== ПУЛЫ И ПОТРЕБНОСТИ ===',
    provisionBriefText(),
    needsPrompt() ? `\n=== ОТКРЫТЫЕ ПОТРЕБНОСТИ ===\n${needsPrompt()}` : '',
    '',
    '=== ПРЕДЫДУЩИЕ ПОПЫТКИ ПО ЭТОЙ ЦЕЛИ (не повторяй тот же путь, если он провалился) ===',
    prev.length ? prev.join('\n') : '(нет)',
    '',
    'План: 1) provision browser на страницу регистрации; 2) заполни форму и отправь; 3) проверь Gmail (mail_scan) и перейди по ссылке/введи код; 4) создай API key в кабинете; 5) provision save_account и provision add_key; 6) убедись в ok:true и заверши done. Если цель недостижима — зафиксируй причину и попробуй другого бесплатного провайдера через add_provider+add_key.',
  ].filter(Boolean).join('\n');

  const transcript = [];
  const usedTools = [];
  let lastSig = '';
  let repeats = 0;
  let steps = 0;
  let ok = false;
  let finalSummary = '';
  let provider = null;
  let model = null;
  let fatal = null;
  try {
    while (steps < maxSteps) {
      const user = transcript.length
        ? `${baseUser}\n\n=== ШАГИ ЭТОЙ ПОПЫТКИ ===\n${transcript.join('\n\n').slice(-12000)}\n\nПродолжай следующим инструментом или заверши (tool="done", result="итог").`
        : baseUser;
      const res = await generateJson({ system: systemPrompt(), user, maxTokens: 1900, temperature: 0.3, schema: STEP_SCHEMA, task: 'reflect' });
      if (!res.ok) { fatal = String(res.error || 'llm error').slice(0, 200); break; }
      provider = provider || res.provider || null;
      model = model || res.model || null;
      const d = res.data || {};
      const thought = String(d.thought || '').slice(0, 350);
      let tool = String(d.tool || '').trim();
      const args = parseArgs(d.args);
      const doneText = String(d.result || '').slice(0, 500);
      const sig = tool + ':' + JSON.stringify(args);
      repeats = sig === lastSig ? repeats + 1 : 0;
      lastSig = sig;
      if (repeats >= 2) { transcript.push(`[шаг ${steps + 1}] повтор одного вызова 3 раза — остановка.`); break; }
      if (!tool || tool === 'done') { finalSummary = doneText || thought; break; }
      if (!TOOLS.includes(tool)) { transcript.push(`[шаг ${steps + 1}] неизвестный инструмент ${tool}`); steps++; continue; }
      if (!Object.keys(args).length && tool !== 'knowledge_search') { transcript.push(`[шаг ${steps + 1}] ${tool}: пустые args — пропущено`); steps++; continue; }
      const obs = await runTool(tool, args, {}, { testMode: config.testMode, dryRun: true });
      usedTools.push(tool);
      steps++;
      const lim = tool === 'mail_thread' ? 4200 : 2400;
      transcript.push(`[шаг ${steps}] thought: ${thought}\ntool: ${tool} ${scrub(JSON.stringify(args)).slice(0, 240)}\nobservation: ${scrub(obs).slice(0, lim)}`);
      const after = poolSnapshot();
      const targetGrew = (after[provTarget] || 0) > (before[provTarget] || 0);
      const needClosed = beforeNeedOpen > 0 && loadNeeds().filter((n) => n.status !== 'done' && n.target === provTarget).length === 0;
      if (targetGrew || needClosed) {
        ok = true;
        try { resolveNeeds('key', provTarget); } catch {}
        finalSummary = finalSummary || `ключ для ${provTarget} добавлен (пул ${after[provTarget] || 0})`;
        break;
      }
      const otherGrew = Object.keys(after).filter((p) => (after[p] || 0) > (before[p] || 0));
      if (otherGrew.length && !finalSummary) finalSummary = `добавлен другой провайдер: ${otherGrew.join(', ')} (цель ${provTarget} ещё нет)`;
      if (steps >= maxSteps - 1) {
        // one last chance to summarize honestly
        transcript.push('[система] последний шаг: заверши tool="done" с честным итогом.');
      }
    }
  } catch (e) { fatal = String((e && e.message) || e).slice(0, 220); }
  running = false;
  const after = poolSnapshot();
  if (!ok) {
    const targetGrew = (after[provTarget] || 0) > (before[provTarget] || 0);
    if (targetGrew) { ok = true; try { resolveNeeds('key', provTarget); } catch {} }
  }
  const summary = scrub(finalSummary || fatal || (ok ? 'выполнено' : 'не удалось (см. transcript-лог попытки)')).slice(0, 260);
  const at = new Date().toISOString();
  st.attempts = [...(st.attempts || []), { at, target: provTarget, needId: nid, ok, steps, summary, tools: usedTools.slice(-8), provider, model }].slice(-40);
  st.lastAt = at;
  if (ok) {
    st.fails[provTarget] = 0;
    st.nextAt[nid] = new Date(Date.now() + 6 * 3600_000).toISOString();
  } else {
    st.fails[provTarget] = (st.fails[provTarget] || 0) + 1;
    const waitMin = Math.min(60 * Math.pow(2, st.fails[provTarget] - 1), 12 * 60);
    st.nextAt[nid] = new Date(Date.now() + waitMin * 60_000).toISOString();
  }
  try { writeJson(STATE_FILE, st); } catch {}
  logLine(`${provTarget} → ${ok ? 'OK' : 'FAIL'} (${steps} шагов, ${provider || '?'}/${model || '?'}): ${summary}`);
  try { await gitState.commitPush(`provision: auto ${provTarget} ${ok ? 'ok' : 'fail'} ${istanbulNow().date} ${istanbulNow().time}`); } catch {}
  const debug = transcript.slice(-3).map((t) => scrub(t).slice(0, 700));
  return { ok, target: provTarget, needId: nid, steps, summary, provider, model, usedTools, poolsBefore: before, poolsAfter: after, elapsedMs: Date.now() - started.getTime(), error: fatal || undefined, debug };
}
