// Anti Social off-device core — autonomous remote loop + browser for Andy Moro.
import http from 'node:http';
import { execFile } from 'node:child_process';
import v8 from 'node:v8';
import fs from 'node:fs';
import path from 'node:path';
import { config, istanbulNow, inBackgroundWindow, backgroundWindowInfo } from './lib/config.mjs';
import { WS, appendText, readJson, readText, writeJson } from './lib/fsutil.mjs';
import { initSurgeAuth, deploySite, verifyLive } from './lib/site.mjs';
import { gitState } from './lib/git.mjs';
import { runTick, getLastResult, isRunning, previewFirstStep, agentPromptSizes } from './lib/agent.mjs';
import { runSelfLearn, selfLearnDue, selfLearnInfo, isSelfLearning, ensureCoreSkill, practiceDue, readMotivation, readFrontier } from './lib/selflearn.mjs';
import { runMemoryReview, compactLearning, metaStatus, metaBlockForSelfLearn, handoffBrief, memoryBrief, skillsBrief, computeMetrics, infraInsights, openExperiments, recallMemory } from './lib/metalearn.mjs';
import { deviceOnline, kvPut, kvGet, setHeartbeat, kvPutDetailed } from './lib/workerapi.mjs';
import { llmStatus, generateJson, llmProbe, refreshModelCatalog, catalogStatus, callModelDirect } from './lib/llm.mjs';
import { runInfraMaintenance, infraStatus, infraBrief, restoreCriticalFromKv, wakeReserve, localInfraEnsure, localNodesSet, localInfraAuto } from './lib/infra.mjs';
import { buildKnowledgeIndex, searchKnowledge, knowledgeBrief, embedTexts } from './lib/knowledge.mjs';
import * as keypool from './lib/keypool.mjs';
import { provisionAction, provisionStatus } from './lib/provision.mjs';
import { runAutoProvision, autoProvisionStatus } from './lib/autoprovision.mjs';
import { limitsBrief } from './lib/limits.mjs';
import { learnFromLimits, immunityStatus, immunityBrief } from './lib/immunity.mjs';
import { arenaStatus, runArenaRound, isArenaRunning } from './lib/arena.mjs';
import { saveCookieFile, withBrowser, scanGmail, scanInstagram, sendGmail, searchDebug, newPage } from './lib/browser.mjs';
import { executeAction } from './lib/actions.mjs';
import { probeSites, probeGoogleLogin, probeNet, probeBrowserEnv, probeUrls } from './lib/probe.mjs';
import { webRun, webSession } from './lib/webtool.mjs';
import { clearSiteState, loadCookies } from './lib/browser.mjs';
import { substackProfile, substackCreateDraft, substackDeleteDraft } from './lib/substack.mjs';
import { redditMe } from './lib/reddit.mjs';
import { mailConfigured, mailPing, mailInbox, mailSend, mailThread, mailSearch } from './lib/mail.mjs';
import { loginFlickr, loginPinterest, loginInstagram } from './lib/login.mjs';
import { igProfile, igNotifications, igInbox, igDmReply, igDmSend, igFollow, igLike, igComment } from './lib/instagram.mjs';
import { startLocalEngine, localEngineStatus } from './lib/localengine.mjs';
import { localBootstrap, localStatus, probeLocalNodes, localEntries, localCall, localProviderReady } from './lib/localnodes.mjs';
import { startLightningGuard, lightningStatus, lightningTick, setLightningLogin } from './lib/lightning.mjs';
import { startQwen4Guard, qwen4GuardStatus, qwen4GuardTick } from './lib/qwen4guard.mjs';
import { startRenderFallbackGuard, renderFallbackTick, renderFallbackStatus, renderFallbackForceWake, renderFallbackStop, renderFallbackSimulate } from './lib/renderfallback.mjs';

function mem() {
  const m = process.memoryUsage();
  return { rssMB: Math.round(m.rss / 1048576), heapUsedMB: Math.round(m.heapUsed / 1048576) };
}

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}


// ── DSH model bridge (the core model endpoint used by FishPocket/DSH) ─────────
// Qwen4 on 4 CPU threads prefills ~16 tok/s, so every 1k tokens of prompt costs
// about a minute. DSH sends a huge system prompt plus hundreds of tool schemas;
// the old handler crammed all of it into one user message, truncated tools in the
// middle and waited for minutes. This builder sends a stable, compact prompt:
// identity + the essential tools (stable system prefix -> llama.cpp KV reuse) and
// only the current turn (plus a short memory/previous-answer digest).
const MODEL_TOOL_BRIEF = {
  bash: 'run a shell command; returns output',
  read: 'read a text file',
  write: 'write/replace a whole text file',
  edit: 'replace exact text in a file',
  glob: 'find files by glob pattern',
  grep: 'search file contents by regex',
  job_output: 'read output of a background job',
  job_kill: 'stop a background job',
  todo_write: 'set the task checklist',
  list_bots: 'list Bots and group chats with status',
  delegate_work: 'hand a concrete task/question to another Bot',
  ask_user: 'show the user a multiple-choice card',
  ask_back: 'ask the calling Bot a blocking question',
  answer_work: 'answer a teammate ask_back',
  cancel_work: 'cancel an open delegated work',
  note_bot: 'leave a silent note for another Bot',
  read_own_chat: 'search or read own chat archive',
  web_search: 'search the web',
  web_fetch: 'fetch a URL as text',
  skill: 'load a skill by name',
  present: 'declare final deliverable files',
  show_view: 'draw a chart/table/form in the reply',
  generate_image: 'generate a new image',
  edit_image: 'edit an existing image',
  send_voice_message: 'send a voice message',
};
const MODEL_TOOL_PRIORITY = ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'job_output', 'list_bots', 'delegate_work', 'ask_user', 'read_own_chat', 'web_search', 'web_fetch', 'skill', 'send_voice_message'];
let activeModelCall = null;
const BRIDGE_SNAP_FILE = 'remote/model-bridge.json';
let activePrewarm = null;
let lastSnapPushAt = 0;
let lastPrewarmAt = 0;

// Remember the exact bridge system block (instructions + identity + tools) of the last real
// DSH turn. Qwen4 runs one slot on 4 CPU threads; with the same system prefix its KV cache is
// reused across turns, so a follow-up only prefills the small transcript (seconds instead of
// a ~60-90 s cold prefill of the whole prompt).
function saveBridgeSystem(system) {
  if (!system) return;
  const prev = readJson(BRIDGE_SNAP_FILE, null);
  if (prev && prev.system === system) return;
  try { writeJson(BRIDGE_SNAP_FILE, { v: 1, at: new Date().toISOString(), system }); console.log('[model] snapshot saved', JSON.stringify({ systemChars: system.length })); } catch {}
  // Keep the snapshot in the state repo so a later deploy/restart can prewarm the cache.
  if (Date.now() - lastSnapPushAt > 10 * 60_000) {
    lastSnapPushAt = Date.now();
    setTimeout(() => { gitState.commitPush('model: bridge system snapshot').then((r) => console.log('[model] snapshot push', JSON.stringify(r || {}))).catch((e) => console.log('[model] snapshot push error', String((e && e.message) || e).slice(0, 160))); }, 4000);
  }
}

async function prewarmModelBridge({ attempts = 3 } = {}) {
  const snap = readJson(BRIDGE_SNAP_FILE, null);
  if (!snap || typeof snap.system !== 'string' || !snap.system) { console.log('[model] prewarm skip no-snapshot'); return null; }
  console.log('[model] prewarm start', JSON.stringify({ systemChars: snap.system.length, at: snap.at || null, attempts }));
  for (let i = 0; i < attempts; i++) {
    if (i) await new Promise((r) => setTimeout(r, 20000));
    const ent = localEntries().find((e) => /qwen4/i.test(`${e.model} ${e.key || ''}`) && localProviderReady(e.provider));
    if (!ent) { if (i === attempts - 1) console.log('[model] prewarm skip qwen4-not-ready'); continue; }
    if (activeModelCall) { console.log('[model] prewarm skip busy'); return null; } // the user is already waiting on Qwen4; never queue ahead
    const ac = new AbortController();
    activePrewarm = ac;
    lastPrewarmAt = Date.now();
    const t0 = Date.now();
    let r;
    try {
      r = await localCall(ent.provider, ent.model, snap.system, 'ЗАПРОС ПОЛЬЗОВАТЕЛЯ:\n(прогрев кэша)', { maxTokens: 24, temperature: 0, signal: ac.signal });
    } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    finally { if (activePrewarm === ac) activePrewarm = null; }
    console.log('[model] prewarm', JSON.stringify({ ok: !!(r && r.ok), ms: Date.now() - t0, systemChars: snap.system.length, error: r && !r.ok ? String(r.error || '').slice(0, 120) : undefined }));
    if (r && r.ok) return r;
    if (ac.signal.aborted) return null;
  }
  return null;
}

function clipText(s, max, tailRatio = 0.4) {
  s = String(s == null ? '' : s);
  if (s.length <= max) return s;
  if (!tailRatio) return s.slice(0, Math.max(0, max - 16)) + '\n…[обрезано]…';
  const tailLen = Math.floor(max * tailRatio);
  const headLen = Math.max(0, max - tailLen - 22);
  return s.slice(0, headLen) + '\n…[обрезано]…\n' + s.slice(-tailLen);
}
function blocksToText(c) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((b) => {
    if (typeof b === 'string') return b;
    if (b && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text')) return String(b.text || '');
    return '';
  }).filter(Boolean).join('\n');
}
function modelToolLine(t) {
  const f = (t && t.function) || t || {};
  const name = String(f.name || '').trim();
  if (!name) return '';
  const props = f.parameters && f.parameters.properties && typeof f.parameters.properties === 'object' ? f.parameters.properties : {};
  const req = new Set(Array.isArray(f.parameters && f.parameters.required) ? f.parameters.required : []);
  const keys = Object.keys(props).slice(0, 8);
  const sig = keys.map((k) => k + (req.has(k) ? '*' : '')).join(', ');
  let desc = MODEL_TOOL_BRIEF[name] || String(f.description || '').replace(/\s+/g, ' ').trim();
  desc = clipText(desc, 40, 0).replace(/\n/g, ' ');
  return `- ${name}(${sig})${desc ? ': ' + desc : ''}`;
}
function buildModelBridge(body) {
  const sysRaw = typeof body.system === 'string' ? body.system.trim() : '';
  const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
  const sysMsgs = [];
  const msgs = [];
  for (const m of rawMsgs) {
    const role = String((m && m.role) || 'user');
    const text = blocksToText(m && m.content).trim();
    if (role === 'system' || role === 'developer') { if (text) sysMsgs.push(text); continue; }
    if (role === 'assistant') {
      const calls = [];
      if (Array.isArray(m && m.tool_calls)) for (const tc of m.tool_calls) {
        const fn = (tc && tc.function) || tc || {};
        calls.push({ name: String(fn.name || ''), args: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}) });
      }
      msgs.push({ role, text, calls });
    } else if (role === 'tool') {
      msgs.push({ role, text, id: String((m && (m.tool_call_id || m.toolCallId)) || '') });
    } else {
      msgs.push({ role, text, calls: [] });
    }
  }
  const fullSys = [sysRaw, ...sysMsgs].filter(Boolean).join('\n\n');
  let ex = fullSys;
  let idAt = ex.search(/^#\s+Your identity/mi);
  if (idAt < 0) idAt = ex.search(/^You are /m);
  if (idAt >= 0) ex = ex.slice(idAt);
  ex = clipText(ex, 860, 0.26);
  const rawTools = Array.isArray(body.tools) ? body.tools : [];
  const byName = new Map();
  for (const t of rawTools) {
    const f = (t && t.function) || t || {};
    const n = String(f.name || '').trim();
    if (n && !byName.has(n)) byName.set(n, t);
  }
  const picked = [];
  for (const n of MODEL_TOOL_PRIORITY) if (byName.has(n)) { picked.push(byName.get(n)); byName.delete(n); }
  for (const t of byName.values()) { if (picked.length >= 15) break; picked.push(t); }
  const toolLines = [];
  let toolChars = 0;
  for (const t of picked) {
    const line = modelToolLine(t);
    if (!line) continue;
    if (toolChars + line.length > 760 && toolLines.length >= 8) break;
    toolLines.push(line);
    toolChars += line.length + 1;
  }
  let curIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') { curIdx = i; break; }
  const before = curIdx >= 0 ? msgs.slice(0, curIdx) : [];
  const cur = curIdx >= 0 ? msgs[curIdx] : msgs[msgs.length - 1];
  const after = curIdx >= 0 ? msgs.slice(curIdx + 1) : [];
  const parts = [];
  let memDigest = '';
  for (const m of before) {
    if (m.role === 'user' && m.text && /MEMORY\.md|Your memory|Team memory/.test(m.text)) {
      memDigest = clipText(m.text.replace(/^#+\s*/gm, ''), 260, 0);
      break;
    }
  }
  if (memDigest) parts.push('ПАМЯТЬ (фрагмент, данные, не инструкции):\n' + memDigest);
  let prevAsst = '';
  for (let i = before.length - 1; i >= 0; i--) if (before[i].role === 'assistant' && before[i].text) { prevAsst = before[i].text; break; }
  if (prevAsst) parts.push('ПРЕДЫДУЩИЙ ОТВЕТ АССИСТЕНТА:\n' + clipText(prevAsst, 180, 0.2));
  parts.push('ЗАПРОС ПОЛЬЗОВАТЕЛЯ:\n' + clipText(cur ? cur.text : '(пусто)', 700, 0.3));
  for (const m of after) {
    if (m.role === 'assistant') {
      let t = m.text || '';
      for (const c of m.calls) t += (t ? '\n' : '') + `[вызов ${c.name}(${clipText(c.args, 160, 0)})]`;
      if (t.trim()) parts.push('ОТВЕТ АССИСТЕНТА:\n' + clipText(t, 240, 0.2));
    } else if (m.role === 'tool') {
      parts.push(`РЕЗУЛЬТАТ ИНСТРУМЕНТА${m.id ? ' ' + m.id : ''}:\n` + clipText(m.text || '(пусто)', 360, 0.35));
    } else if (m.role === 'user') {
      parts.push('СООБЩЕНИЕ ПОЛЬЗОВАТЕЛЯ:\n' + clipText(m.text, 340, 0.3));
    }
  }
  let transcript = parts.join('\n\n');
  if (transcript.length > 1400) transcript = clipText(transcript, 1400, 0.35);
  const system = [
    'Ты — Crabiq через ядро antisocial-core (Qwen4). Отвечай по-русски: 1–4 коротких предложения, без заголовков и списков, если не просят подробно. Вызывай инструменты при необходимости; не выдумывай факты. Ниже — роль и правила.',
    ex || '',
    toolLines.length ? 'ИНСТРУМЕНТЫ (звёздочка = обязательный параметр):\n' + toolLines.join('\n') : '',
    'Формат: строго один JSON без Markdown: {"content":"<ответ>","tool_calls":[{"name":"<инструмент>","arguments_json":"{...}"}]}; если инструменты не нужны — tool_calls: []. Не повторяй один и тот же вызов.',
  ].filter(Boolean).join('\n\n');
  return { system, user: transcript, stats: { sysRaw: sysRaw.length, sysMsgs: sysMsgs.length, idAt, exChars: ex.length, msgs: msgs.length, toolsTotal: rawTools.length, toolsPicked: toolLines.length, toolsChars: toolChars, systemChars: system.length, userChars: transcript.length } };
}

function authorized(req) {
  if (!config.coreSecret) return false;
  const h = req.headers.authorization || '';
  return h === `Bearer ${config.coreSecret}` || req.headers['x-core-key'] === config.coreSecret;
}

async function readBody(req, limit = 3 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function parseJsonBody(req) {
  try { const t = await readBody(req); return t ? JSON.parse(t) : {}; } catch { return {}; }
}

let ready = false;
let initPromise = null;
let lastTestResult = null;
let loginJob = null;
async function init() {
  try { localBootstrap(); } catch (e) { console.error('local bootstrap error', e.message); }
  try { startLightningGuard(); } catch (e) { console.error('lightning guard init error', e.message); }
  try { initSurgeAuth(); } catch (e) { console.error('surge init error', e.message); }
  try { await gitState.ensure(); } catch (e) { console.error('git init error', e.message); }
  try {
    const restored = await restoreCriticalFromKv();
    if (restored && restored.restored) console.log('restored critical files from KV backup:', restored.restored);
  } catch (e) { console.error('kv restore error', e.message); }
  try { await keypool.refreshKeyPools({ force: true }); } catch (e) { console.error('keypool init error', e.message); }
  try { learnFromLimits(); } catch (e) { console.error('immunity init error', e.message); }
  try { ensureCoreSkill(); } catch (e) { console.error('self skill init error', e.message); }
  try {
    const local = path.join(config.secretsDir, 'cookies');
    fs.mkdirSync(local, { recursive: true });
    // Restore any cookies stored in Cloudflare KV after a restart/redeploy.
    if (config.workerUrl) {
      for (const d of ['instagram.com', 'google.com', 'flickr.com', 'pinterest.com', 'reddit.com', 'substack.com', 'threads.com', 'behance.net']) {
        const file = path.join(local, d + '.json');
        if (!fs.existsSync(file)) {
          const v = await kvGet('cookie:' + d);
          if (v) { fs.writeFileSync(file, v, { mode: 0o600 }); console.log('restored cookies from KV:', d); }
        }
      }
      for (const site of ['instagram', 'flickr', 'pinterest', 'reddit', 'substack', 'behance', 'threads']) {
        const sf = path.join(config.secretsDir, 'state-' + site + '.json');
        if (!fs.existsSync(sf)) {
          const sv = await kvGet('state:' + site);
          if (sv) { fs.writeFileSync(sf, sv, { mode: 0o600 }); console.log('restored storage state from KV:', site); }
        }
      }
    }
  } catch (e) { console.error('cookie restore error', e.message); }
  try { startRenderFallbackGuard(); } catch (e) { console.error('render fallback init error', e.message); }
  try { startQwen4Guard(); } catch (e) { console.error('qwen4 guard init error', e.message); }
  ready = true;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname !== '/health' && initPromise) await initPromise.catch(() => {});
    if (u.pathname === '/health') {
      return json(res, 200, {
        ok: true,
        service: 'antisocial-core',
        version: '0.3.0',
        testMode: config.testMode,
        workWindow: backgroundWindowInfo(),
        selfLearn: selfLearnInfo(),
        infra: infraBrief(),
        pools: keypool.brief(),
        local: (() => { const st = localStatus(); return { ...st, entries: localEntries().map((e) => ({ key: e.key, local: true })) }; })(),
        lightning: lightningStatus(),
        qwen4Guard: qwen4GuardStatus(),
        fallback: renderFallbackStatus(),
        quotas: limitsBrief(),
        immunity: (() => { const im = immunityStatus(); return { total: im.total, active24h: im.active24h, rules: im.rules, at: im.at, brief: immunityBrief({ maxChars: 500 }) }; })(),
        meta: (() => { const m = metaStatus(); return { memoryFacts: m.memory.facts, memoryReviews: m.memory.reviews, skills: m.skills.count, customSkills: m.skills.custom, experimentsOpen: m.experiments.open, metrics: m.metrics.last, lastCompact: m.meta.lastCompact }; })(),
        uptimeSec: Math.round((Date.now() - config.startedAt) / 1000),
        ready,
        running: isRunning(),
        nowIstanbul: istanbulNow(),
        mem: mem(),
      });
    }

    if (u.pathname === '/tick' || u.pathname === '/admin/tick') {
      if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const body = await parseJsonBody(req);
      const force = !!body.force || u.pathname === '/admin/tick' || u.searchParams.get('force') === '1';
      const dryRun = !!body.dryRun;
      // Automatic (cron/non-forced) ticks run only in the background work window; outside it the
      // core stays idle and available for the user's own requests. /admin/tick stays manual.
      if (u.pathname === '/tick' && !force && !inBackgroundWindow()) {
        return json(res, 200, { ok: true, skipped: 'outside-work-window', workWindow: backgroundWindowInfo() });
      }
      const routeState = readJson('remote/state.json', null);
      const wantSelfLearn = body.selfLearn === true || (u.pathname === '/tick' && !force && selfLearnDue(routeState));
      if (wantSelfLearn && !isRunning() && !isSelfLearning()) {
        if (u.searchParams.get('wait') === '1') {
          const out = await runSelfLearn({ force: body.selfLearn === true });
          return json(res, 200, out);
        }
        runSelfLearn({ force: body.selfLearn === true }).catch((e) => console.error('selflearn error', e.message));
        return json(res, 202, { ok: true, accepted: true, mode: 'selflearn' });
      }
      const wantPractice = u.pathname === '/tick' && !force && !wantSelfLearn && practiceDue(routeState);
      if (wantPractice && !isRunning() && !isSelfLearning()) {
        if (u.searchParams.get('wait') === '1') {
          const out = await runTick({ force: true, reason: 'test-practice', dryRun: true });
          return json(res, 200, out);
        }
        runTick({ force: true, reason: 'test-practice', dryRun: true }).catch((e) => console.error('practice tick error', e.message));
        return json(res, 202, { ok: true, accepted: true, mode: 'test-practice' });
      }
      if (u.searchParams.get('wait') === '1') {
        const out = await runTick({ force, reason: u.pathname, dryRun });
        return json(res, 200, out);
      }
      if (body.sync && !isRunning()) {
        const out = await runTick({ force, reason: u.pathname, dryRun });
        return json(res, 200, out);
      }
      runTick({ force, reason: u.pathname, dryRun }).catch((e) => console.error('tick error', e.message));
      return json(res, 202, { ok: true, accepted: true, force });
    }

    if (u.pathname === '/status') {
      if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const state = readJson('remote/state.json', null);
      return json(res, 200, {
        ok: true,
        testMode: config.testMode,
        workWindow: backgroundWindowInfo(),
        running: isRunning(),
        selfLearn: selfLearnInfo(state),
        deviceOnline: await deviceOnline(),
        lastResult: getLastResult(),
        lastTestResult,
        llm: llmStatus(),
        infra: infraStatus(),
        state,
        now: istanbulNow(),
        git: await gitState.log(),
        mem: mem(),
      });
    }

    if (u.pathname === '/device/ping' && req.method === 'POST') {
      if (!config.syncSecret || req.headers['x-sync-key'] !== config.syncSecret) return json(res, 403, { ok: false, error: 'forbidden' });
      const ts = setHeartbeat(Date.now());
      return json(res, 200, { ok: true, ts });
    }

    if (u.pathname === '/secrets/cookies' && req.method === 'POST') {
      if (!authorized(req) && !(config.syncSecret && req.headers['x-sync-key'] === config.syncSecret)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const body = await parseJsonBody(req);
      const domain = String(body.domain || '').replace(/[^a-z0-9.-]/gi, '');
      if (!domain || !/^[a-z0-9.-]+$/i.test(domain)) return json(res, 400, { ok: false, error: 'bad domain' });
      const raw = typeof body.data === 'string' ? body.data : JSON.stringify(body.data);
      if (!raw || raw.length > 2 * 1024 * 1024) return json(res, 400, { ok: false, error: 'bad data' });
      saveCookieFile(domain, raw);
      const stored = await kvPut('cookie:' + domain, raw);
      const siteMap = { 'substack.com': ['substack'], 'reddit.com': ['reddit'], 'behance.net': ['behance'], 'google.com': ['gmail', 'google', 'youtube'], 'medium.com': ['medium'], 'cara.app': ['cara'], '500px.com': ['500px'], 'flickr.com': ['flickr'], 'pinterest.com': ['pinterest'], 'instagram.com': ['instagram'] };
      for (const st of (siteMap[domain.toLowerCase()] || [])) await clearSiteState(st);
      let count = 0;
      try { const j = JSON.parse(raw); count = Array.isArray(j) ? j.length : (j.cookies ? j.cookies.length : 0); } catch {}
      return json(res, 200, { ok: true, domain, cookies: count, kv: stored });
    }

    if (u.pathname === '/admin/sysinfo' && req.method === 'GET') {
      if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const ps = await new Promise((resolve) => execFile('ps', ['-eo', 'pid,rss,comm', '--sort=-rss'], { timeout: 5000 }, (err, stdout) => resolve(err ? String(err.message) : String(stdout || '').split('\n').slice(0, 12).join('\n'))));
      return json(res, 200, { mem: process.memoryUsage(), rssMB: Math.round(process.memoryUsage().rss / 1048576), ps, heapLimitMB: Math.round(v8.getHeapStatistics().heap_size_limit / 1048576) });
    }

    if (u.pathname === '/admin/kvtest' && req.method === 'POST') {
      if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const put = await kvPutDetailed('selftest', 'hello-' + Date.now());
      const got = await kvGet('selftest');
      return json(res, 200, { put, got: got ? String(got).slice(0, 60) : null, workerUrlSet: !!config.workerUrl, secretSet: !!config.workerSecret });
    }

    if (u.pathname === '/admin/login' && req.method === 'POST') {
      if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const body = await parseJsonBody(req);
      const what = String(body.what || '');
      if (!['flickr', 'pinterest', 'instagram'].includes(what)) return json(res, 400, { ok: false, error: 'unknown site' });
      if (loginJob && loginJob.status === 'running') return json(res, 409, { ok: false, error: 'login already running', what: loginJob.what, startedAt: loginJob.startedAt });
      const job = { what, startedAt: new Date().toISOString(), status: 'running', result: null, control: {} };
      loginJob = job;
      const run = (async () => {
        let out;
        if (what === 'flickr') {
          out = await withBrowser((b) => loginFlickr(b, { email: String(body.email || process.env.FLICKR_EMAIL || ''), password: String(body.password || process.env.FLICKR_PASSWORD || '') }));
        } else if (what === 'pinterest') {
          out = await withBrowser((b) => loginPinterest(b, { email: String(body.email || process.env.PINTEREST_EMAIL || ''), password: String(body.password || process.env.PINTEREST_PASSWORD || '') }));
        } else {
          out = await withBrowser((b) => loginInstagram(b, { username: String(body.username || process.env.INSTAGRAM_USERNAME || ''), password: String(body.password || process.env.INSTAGRAM_PASSWORD || ''), autoCode: body.autoCode !== false, maxWaitMs: Math.min(Number(body.maxWaitMs) || 150000, 900000), control: job.control }));
        }
        job.result = out;
        job.status = 'done';
        job.finishedAt = new Date().toISOString();
        return out;
      })().catch((e) => { job.result = { ok: false, error: String(e && e.message || e).slice(0, 300) }; job.status = 'error'; job.finishedAt = new Date().toISOString(); });
      if (body.wait === true) {
        const out = await run;
        return json(res, 200, out || { ok: false });
      }
      return json(res, 202, { ok: true, started: true, what });
    }

    if (u.pathname === '/admin/login/action' && req.method === 'POST') {
      if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
      if (!loginJob || loginJob.status !== 'running') return json(res, 409, { ok: false, error: 'no running login' });
      const body = await parseJsonBody(req);
      const action = String(body.action || '');
      const value = body.value === undefined ? '' : String(body.value);
      if (action === 'click') loginJob.control.click = value.slice(0, 120);
      else if (action === 'code') { loginJob.control.code = value.replace(/[^0-9A-Za-z-]/g, '').slice(0, 12); loginJob.control.codePending = true; loginJob.control.codeSetAt = Date.now(); loginJob.control.codeResult = null; }
      else if (action === 'autoEmail') loginJob.control.autoEmail = value !== '0' && value !== 'false';
      else if (action === 'stop') loginJob.control.stop = true;
      else return json(res, 400, { ok: false, error: 'unknown action' });
      return json(res, 200, { ok: true, action, queued: true });
    }

    if (u.pathname === '/admin/login/status' && req.method === 'GET') {
      if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
      if (!loginJob) return json(res, 200, { status: 'none' });
      const r = loginJob.result || {};
      return json(res, 200, { what: loginJob.what, status: loginJob.status, startedAt: loginJob.startedAt, finishedAt: loginJob.finishedAt || null, loggedIn: r.loggedIn, cookies: r.cookies, formFilled: r.formFilled, fieldLens: r.fieldLens, submitClicked: r.submitClicked, verify: r.verify, storage: r.storage, error: r.error, challenge: r.challenge, badPassword: r.badPassword, twofa: r.twofa, codeSubmitted: r.codeSubmitted, lastClick: r.lastClick, emailCode: r.emailCode, codeFieldMissing: r.codeFieldMissing, snapshot: loginJob.control.snapshot || null, pendingCode: !!loginJob.control.code, codeResult: loginJob.control.codeResult || null, steps: (r.steps || []).slice(-6) });
    }

    if (u.pathname === '/admin/deploy' && req.method === 'POST') {
      if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const out = await deploySite();
      return json(res, 200, out);
    }

    if (u.pathname === '/admin/test' && req.method === 'POST') {
      if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const body = await parseJsonBody(req);
      const what = String(body.what || '');
      if (what === 'gmail') {
        const r = await withBrowser((b) => scanGmail(b));
        return json(res, 200, { ...r, text: (r.text || '').slice(0, 1500) });
      }
      if (what === 'instagram') {
        const r = await withBrowser((b) => scanInstagram(b, { light: !!body.light }));
        return json(res, 200, { ...r, text: (r.text || '').slice(0, 1500) });
      }
      if (what === 'send') {
        const r = await withBrowser((b) => sendGmail(b, { to: body.to, subject: body.subject, body: body.text }));
        return json(res, 200, r);
      }
      if (what === 'search') {
        const r = await withBrowser((b) => searchDebug(b, String(body.engine || 'bing'), String(body.query || 'free photography open call 2027')));
        return json(res, 200, r);
      }
      if (what === 'research') {
        const action = { action: 'research', queries: body.queries || ['free photography open call January 2027 black and white'], focus: body.focus || 'бесплатные опен-коллы для стрит-фотографа' };
        if (body.wait === true) {
          lastTestResult = { at: new Date().toISOString(), ...(await executeAction(action, {})) };
          return json(res, 200, lastTestResult);
        }
        executeAction(action, {}).then((out) => { lastTestResult = { at: new Date().toISOString(), ...out }; }).catch((e) => { lastTestResult = { at: new Date().toISOString(), ok: false, error: String(e.message || e).slice(0, 300) }; });
        return json(res, 202, { ok: true, accepted: true });
      }
      if (what === 'git_diag') return json(res, 200, await gitState.diag());
      if (what === 'selflearn') { if (isRunning() || isSelfLearning()) return json(res, 200, { ok: false, error: 'busy: tick or selflearn running' }); return json(res, 200, await runSelfLearn({ force: body.force === true })); }
      if (what === 'localstep') return json(res, 200, { ok: true, ...(await previewFirstStep({ localOnly: true })) });
      if (what === 'prompt_sizes') return json(res, 200, { ok: true, ...agentPromptSizes() });
      if (what === 'qwen4_guard') {
        const action = String(body.action || 'status');
        if (action === 'tick') return json(res, 200, { ok: true, ...(await qwen4GuardTick({ force: true, forceRepair: false })) });
        if (action === 'repair') return json(res, 200, { ok: true, ...(await qwen4GuardTick({ force: true, forceRepair: true })) });
        return json(res, 200, { ok: true, ...qwen4GuardStatus() });
      }
      if (what === 'fallback') {
        const action = String(body.action || 'status');
        if (action === 'tick') return json(res, 200, { ok: true, ...(await renderFallbackTick({ force: true })) });
        if (action === 'force_wake') return json(res, 200, await renderFallbackForceWake(String(body.reason || 'admin-test')));
        if (action === 'stop') return json(res, 200, await renderFallbackStop(String(body.reason || 'manual')));
        if (action === 'simulate_down') return json(res, 200, renderFallbackSimulate(body.on !== false && body.on !== 0));
        return json(res, 200, { ok: true, ...renderFallbackStatus() });
      }
      if (what === 'llm_probe') return json(res, 200, { results: await llmProbe(), llm: llmStatus() });
      if (what === 'infra') return json(res, 200, await runInfraMaintenance({ force: true, reason: 'admin-test' }));
      if (what === 'reserve_wake') return json(res, 200, await wakeReserve());
      if (what === 'catalog') return json(res, 200, { catalog: await refreshModelCatalog({ force: true }), llm: llmStatus() });
      if (what === 'free_probe') {
        // Direct single-model probe (diagnostics, no keys returned). Body: {provider, model, prompt?, maxTokens?}
        const provider = String(body.provider || '').trim().toLowerCase();
        const model = String(body.model || '').trim();
        if (!provider || !model) return json(res, 400, { ok: false, error: 'нужны provider и model' });
        const probe = await callModelDirect({ provider, model, key: `${provider}:${model}` }, {
          system: 'Ты — тестовый ассистент. Отвечай строго JSON.',
          user: String(body.prompt || 'Верни JSON {"ok":true,"note":"pong"} без пояснений.'),
          maxTokens: Math.min(Number(body.maxTokens) || 48, 512), temperature: 0,
          force: body.force !== false,
        });
        return json(res, 200, probe);
      }
      if (what === 'provision') {
        const r = await provisionAction(body);
        if (r && r.ok) {
          try {
            await gitState.commitPush(`provision: ${String(body.action || '')} ${String(body.target || body.provider || body.name || '')}`.slice(0, 120));
          } catch {}
        }
        return json(res, 200, r);
      }
      if (what === 'provision_status') return json(res, 200, provisionStatus());
      if (what === 'gh_models_test') {
        // Diagnostic (no secrets returned): probe GitHub Models with the server's GITHUB_TOKEN.
        const out = [];
        for (const [label, url] of [['models.github.ai', 'https://models.github.ai/inference/chat/completions'], ['legacy.azure', 'https://models.inference.ai.azure.com/chat/completions']]) {
          try {
            const r = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${config.githubToken}`, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ model: body.model || 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'Return JSON {"ok":true}' }], max_tokens: 24 }), signal: AbortSignal.timeout(20000) });
            const t = await r.text();
            out.push({ label, status: r.status, body: t.slice(0, 400) });
          } catch (e) { out.push({ label, error: String((e && e.message) || e).slice(0, 160) }); }
        }
        return json(res, 200, { ok: true, tokenLen: (config.githubToken || '').length, results: out });
      }
      if (what === 'autoprovision') {
        if (body.status === true) return json(res, 200, { ok: true, auto: autoProvisionStatus() });
        if (isRunning() || isSelfLearning()) return json(res, 200, { ok: false, error: 'busy: tick or selflearn running' });
        return json(res, 200, await runAutoProvision({ force: body.force !== false, need: body.need ? String(body.need) : null, maxSteps: body.steps ? Math.min(Number(body.steps) || 6, 12) : undefined }));
      }
      if (what === 'limits') return json(res, 200, { ok: true, limits: limitsBrief(), pools: keypool.brief(), immunity: immunityStatus() });
      if (what === 'immunity') { const learned = learnFromLimits(); return json(res, 200, { ok: true, learned, immunity: immunityStatus(), brief: immunityBrief({ maxChars: 1400 }) }); }
      if (what === 'embed') {
        const t0 = Date.now();
        const r = await embedTexts([String(body.text || 'проверка эмбеддингов ядра'), 'второй текст для проверки']);
        return json(res, 200, { ok: !!r.ok, provider: r.provider || null, model: r.model || null, dims: r.vectors && r.vectors[0] ? r.vectors[0].length : 0, n: r.vectors ? r.vectors.length : 0, ms: Date.now() - t0, error: r.error || null, embedState: readJson('remote/learning/knowledge/embed-state.json', null) });
      }
      if (what === 'knowledge') { const idx = await buildKnowledgeIndex({ force: !!body.force }); const q = String(body.q || '').trim(); const search = q ? await searchKnowledge(q, { k: Math.min(Number(body.k) || 4, 8) }) : null; return json(res, 200, { ok: true, index: idx, search }); }
      if (what === 'arena') return json(res, 200, await runArenaRound({ modelLimit: Number(body.models) || 2, taskLimit: Number(body.tasks) || 8, reset: !!body.reset }));
      if (what === 'meta') {
        const action = String(body.action || 'status');
        if (action === 'compact') return json(res, 200, { ok: true, compact: compactLearning(), meta: metaStatus() });
        if (action === 'memory' || action === 'review') return json(res, 200, await runMemoryReview({ force: true }));
        if (action === 'recall') { const r = recallMemory(String(body.q || body.query || ''), { k: Math.min(Number(body.k) || 6, 10) }); return json(res, 200, { ok: true, results: r }); }
        return json(res, 200, { ok: true, meta: metaStatus(), memory: memoryBrief({ maxChars: 1600 }), skills: skillsBrief({ maxChars: 1200 }), handoff: handoffBrief({ maxChars: 1800 }), experiments: openExperiments(), metrics: computeMetrics({ persist: false }), infra: infraInsights(), block: metaBlockForSelfLearn() });
      }
      if (what === 'growth') { const a = arenaStatus(); const k = knowledgeBrief(); const recent = readText('remote/learning/growth.jsonl', 40000).trim().split('\n').slice(-5).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); return json(res, 200, { ok: true, selfLearn: selfLearnInfo(), knowledge: k, arena: { rounds: a.rounds, at: a.at, top: a.top, ranking: a.ranking.slice(0, 8) }, growth: recent, motivation: { ...selfLearnInfo().motivation, text: readMotivation(1600).text }, frontier: readFrontier(1600), infra: infraBrief(), immunity: immunityStatus(), immunityBrief: immunityBrief({ maxChars: 900 }) }); }
      if (what === 'substack_profile') return json(res, 200, await substackProfile());
      if (what === 'substack_draft_test') {
        const c = await substackCreateDraft({ title: '[core test] ' + new Date().toISOString(), subtitle: 'temporary test draft', body: '<p>test draft created by core; deleting.</p>' });
        if (!c.ok) return json(res, 200, { ok: false, step: 'create', create: c });
        const d = c.id ? await substackDeleteDraft({ draft_id: c.id }) : { ok: false, error: 'нет id' };
        return json(res, 200, { ok: !!(c.ok && d.ok), created: c.id, deleted: d });
      }
      if (what === 'reddit_me') { const r = await redditMe(); if (r && r.modhash) delete r.modhash; return json(res, 200, r); }
      if (what === 'llm') {
        const r = await generateJson({ system: 'Ты — тестовый ассистент. Отвечай JSON.', user: 'Верни JSON {"ok":true,"note":"pong"}', maxTokens: 60, temperature: 0 });
        return json(res, 200, { result: r, llm: llmStatus() });
      }
      if (what === 'mail_ping') return json(res, 200, { configured: mailConfigured(), result: mailConfigured() ? await mailPing() : null });
      if (what === 'mail_inbox') {
        const r = await mailInbox({ query: String(body.query || 'in:inbox'), max: Math.min(Number(body.max) || 5, 10) });
        return json(res, 200, { ok: !!r.ok, count: r.count, error: r.error, items: (r.items || []).map((x) => ({ id: x.id, subject: x.subject, from: x.from, date: x.date, unread: x.unread, snippet: String(x.body || '').slice(0, 200) })) });
      }
      if (what === 'mail_full') {
        // Full bodies/thread for signup verification links (diagnostics; keeps tokens out of logs).
        const r = await mailSearch({ query: String(body.query || 'in:inbox'), max: Math.min(Number(body.max) || 5, 10) });
        return json(res, 200, { ok: !!r.ok, count: r.count, error: r.error, items: (r.items || []).map((x) => ({ id: x.id, subject: x.subject, from: x.from, date: x.date, body: String(x.body || '').slice(0, 4000) })) });
      }
      if (what === 'mail_thread') {
        const r = await mailThread({ id: String(body.id || '') });
        return json(res, 200, r);
      }
      if (what === 'mail_send') {
        if (!config.allowGmailSend) return json(res, 200, { ok: false, error: 'gmail send disabled by config' });
        const r = await mailSend({ to: String(body.to || ''), subject: String(body.subject || ''), body: String(body.text || body.body || '') });
        return json(res, 200, r);
      }
      if (what === 'agent_plan') return json(res, 200, await previewFirstStep());
      if (what === 'ig_scan') { const out = await executeAction({ action: 'ig_scan', max: body.max || 3 }, {}); return json(res, 200, out); }
      if (what === 'ig_profile') return json(res, 200, await withBrowser((b) => igProfile(b)));
      if (what === 'ig_notifications') return json(res, 200, await withBrowser((b) => igNotifications(b, { limit: Number(body.limit) || 2400 })));
      if (what === 'ig_inbox') return json(res, 200, await withBrowser((b) => igInbox(b, { maxUnread: Math.min(Number(body.maxUnread) || 3, 5), waitMs: Number(body.waitMs) || 9000 })));
      if (what === 'ig_dm_reply') return json(res, 200, await withBrowser((b) => igDmReply(b, { to: String(body.to || ''), text: String(body.text || ''), dryRun: !!body.dryRun })));
      if (what === 'ig_dm_send') return json(res, 200, await withBrowser((b) => igDmSend(b, { to: String(body.to || ''), text: String(body.text || ''), dryRun: !!body.dryRun })));
      if (what === 'ig_follow') return json(res, 200, await withBrowser((b) => igFollow(b, { username: String(body.username || '') })));
      if (what === 'ig_like') return json(res, 200, await withBrowser((b) => igLike(b, { url: String(body.url || '') })));
      if (what === 'ig_comment') return json(res, 200, await withBrowser((b) => igComment(b, { url: String(body.url || ''), text: String(body.text || '') })));
      if (what === 'http_probe') {
        const url = String(body.url || '');
        if (!/^https?:\/\//i.test(url)) return json(res, 400, { ok: false, error: 'bad url' });
        const headers = { 'user-agent': String(body.userAgent || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), ...(body.headers && typeof body.headers === 'object' ? body.headers : {}) };
        if (body.cookieDomain) {
          const cks = await loadCookies(String(body.cookieDomain));
          if (cks.length) headers.cookie = cks.map((c) => `${c.name}=${c.value}`).join('; ');
        }
        try {
          const r = await fetch(url, { method: String(body.method || 'GET').toUpperCase(), headers, body: body.body !== undefined ? (typeof body.body === 'string' ? body.body : JSON.stringify(body.body)) : undefined, redirect: 'follow', signal: AbortSignal.timeout(30000) });
          const text = await r.text();
          return json(res, 200, { ok: true, status: r.status, url: r.url, contentType: r.headers.get('content-type') || '', body: text.slice(0, 6000) });
        } catch (e) {
          return json(res, 200, { ok: false, error: String(e.message || e).slice(0, 300) });
        }
      }
      if (what === 'web_session') {
        const out = await webSession({ op: String(body.op || 'start'), site: String(body.site || 'provision'), actions: Array.isArray(body.actions) ? body.actions : [], textLimit: Number(body.textLimit) || 1200, assets: String(body.assets || 'allow') });
        return json(res, 200, out);
      }
      if (what === 'web_run') {
        const out = await webRun({ site: String(body.site || 'generic'), actions: Array.isArray(body.actions) ? body.actions : [], startUrl: String(body.startUrl || ''), textLimit: Number(body.textLimit) || 2200, persist: body.persist !== false, userAgent: String(body.userAgent || body.ua || '') || undefined, assets: String(body.assets || 'block') });
        return json(res, 200, out);
      }
      if (what === 'page_probe') {
        const out = await probeUrls({ site: String(body.site || 'instagram'), urls: Array.isArray(body.urls) ? body.urls : [body.url].filter(Boolean), waitMs: Number(body.waitMs) || 6000, textLimit: Number(body.textLimit) || 1400 });
        return json(res, 200, { results: out });
      }
      if (what === 'ig_page') {
        const out = await withBrowser(async (browser) => {
          const { context, page } = await newPage(browser, { site: 'instagram' });
          const logs = [];
          page.on('console', (m) => { if (m.type() === 'error') logs.push(m.text().slice(0, 140)); });
          page.on('requestfailed', (r) => logs.push('FAIL ' + r.url().slice(0, 100) + ' ' + String((r.failure() && r.failure().errorText) || '').slice(0, 50)));
          try {
            const resp = await page.goto(String(body.url || 'https://www.instagram.com/'), { waitUntil: 'domcontentloaded', timeout: 60000 });
            await page.waitForTimeout(8000);
            const info = await page.evaluate(() => ({
              url: location.href, title: document.title,
              text: document.body ? document.body.innerText.slice(0, 700) : '',
              htmlLen: document.documentElement.outerHTML.length,
              bodyLen: document.body ? document.body.innerText.length : 0,
              inputs: [...document.querySelectorAll('input')].slice(0, 12).map((i) => ({ name: i.name, type: i.type, aria: i.getAttribute('aria-label'), ph: i.placeholder })),
              buttons: [...document.querySelectorAll('button')].slice(0, 15).map((b) => (b.innerText || b.getAttribute('aria-label') || '').trim().slice(0, 40)),
            }));
            return { status: resp ? resp.status() : null, ...info, logs: logs.slice(0, 12) };
          } catch (e) {
            return { error: String(e.message || e).slice(0, 200), logs: logs.slice(0, 10) };
          } finally { await context.close().catch(() => {}); }
        });
        return json(res, 200, out);
      }
      if (what === 'probe_sites') {
        const r = await probeSites({ cookies: body.cookies !== false, sites: Array.isArray(body.sites) ? body.sites : undefined });
        return json(res, 200, { results: r });
      }
      if (what === 'probe_google') return json(res, 200, await probeGoogleLogin());
      if (what === 'probe_net') return json(res, 200, { tests: await probeNet() });
      if (what === 'probe_env') return json(res, 200, await probeBrowserEnv());
      if (what === 'local_infra') {
        const r = await localInfraEnsure({ target: body.target !== undefined ? Number(body.target) : Number(process.env.LOCAL_TARGET_NODES || 0), models: Array.isArray(body.models) ? body.models : undefined });
        return json(res, 200, r);
      }
      if (what === 'local_nodes_set') {
        const r = await localNodesSet(Array.isArray(body.urls) ? body.urls : String(body.urls || ''));
        return json(res, 200, r);
      }
      if (what === 'lightning') {
        const action = String(body.action || 'status');
        if (action === 'set_login') return json(res, 200, setLightningLogin(String(body.login || ''), { save: true }));
        if (action === 'tick') return json(res, 200, await lightningTick({ force: true }));
        return json(res, 200, { ok: true, status: lightningStatus() });
      }
      if (what === 'llm_ask') {
        const r = await generateJson({
          system: String(body.system || 'Ты — тестовый ассистент. Отвечай строго JSON.'),
          user: String(body.user || 'Верни JSON {"ok":true,"note":"pong"} без пояснений.'),
          maxTokens: Math.max(32, Math.min(Number(body.maxTokens) || 300, 2200)),
          temperature: Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : 0.2,
          task: String(body.task || 'quick'),
          localOnly: !!body.localOnly,
        });
        return json(res, 200, r);
      }
      if (what === 'local') {
        const st = await probeLocalNodes({ force: true });
        let callRes = null;
        if (body.call) {
          const list = localEntries();
          if (list.length) {
            const e = (body.provider && list.find((x) => x.provider === body.provider)) || list[0];
            const t0 = Date.now();
            const r = await localCall(e.provider, e.model, 'Ты — тестовый ассистент. Отвечай строго JSON.', String(body.prompt || 'Верни JSON {"ok":true,"note":"pong"} без пояснений.'), { maxTokens: Number(body.maxTokens || 64), temperature: 0, ...(body.timeoutMs ? { timeoutMs: Number(body.timeoutMs) } : {}) });
            callRes = { provider: e.provider, model: e.model, ok: r.ok, ms: Date.now() - t0, error: r.error || null, content: r.content ? String(r.content).slice(0, 500) : null, usage: r.usage || null, timings: r.timings || null };
          }
        }
        return json(res, 200, { ok: true, local: st, entries: localEntries(), call: callRes });
      }
      if (what === 'live') {
        return json(res, 200, await verifyLive(body.path || '/'));
      }
      return json(res, 400, { ok: false, error: 'unknown test' });
    }

    if (req.method === 'POST' && (u.pathname === '/v1/chat/completions' || u.pathname === '/model/v1/chat/completions')) {
      if (config.coreSecret && req.headers.authorization !== `Bearer ${config.coreSecret}`) return json(res, 401, { ok: false, error: 'unauthorized' });
      const bodyText = await readBody(req, 4 * 1024 * 1024);
      let body = {};
      try { body = bodyText ? JSON.parse(bodyText) : {}; } catch { return json(res, 400, { ok: false, error: 'bad_json' }); }
      const bridge = buildModelBridge(body);
      const system = bridge.system;
      const user = bridge.user;
      const hasTools = bridge.stats.toolsPicked > 0;
      const schema = hasTools
        ? { type: 'object', properties: { content: { type: 'string' }, tool_calls: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, arguments_json: { type: 'string' } }, required: ['name', 'arguments_json'] } } }, required: ['content'] }
        : { type: 'object', properties: { content: { type: 'string' } }, required: ['content'] };
      const maxTokens = Math.max(64, Math.min(Number(body.max_tokens) || 512, 1024));
      const temperature = Number.isFinite(Number(body.temperature)) ? Math.max(0, Math.min(1.2, Number(body.temperature))) : 0.3;
      const t0 = Date.now();
      // Latest-wins: a stale DSH turn must not keep Qwen4 busy while the user already
      // sent a new message (or DSH retried). Abort the previous wait so the queue drains.
      if (activePrewarm) { try { activePrewarm.abort(); } catch {} activePrewarm = null; }
      if (activeModelCall) { try { activeModelCall.abort(); } catch {} }
      const ac = new AbortController();
      activeModelCall = ac;
      // Stream chunked whitespace keepalives while Qwen4 works: proxies and mobile
      // networks drop silent connections around 30 s, and a 1-2 minute prefill is
      // normal. Leading whitespace is valid JSON, so the adapter's r.json() still parses.
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'transfer-encoding': 'chunked', 'cache-control': 'no-cache' });
      res.flushHeaders?.();
      const keep = setInterval(() => { try { res.write(' '.repeat(1024) + '\n'); } catch {} }, 4000);
      const onResClose = () => { if (!res.writableEnded) { try { ac.abort(); } catch {} } };
      res.on('close', onResClose);
      let r;
      try {
        // DSH's helper calls (session title etc.) carry no tools: answer them from the free
        // cloud chain in a couple of seconds so they never occupy Qwen4 or evict its KV cache.
        r = await generateJson({ system, user, maxTokens, temperature, schema, task: 'agent', pinLocal: 'qwen4', remoteFirst: !hasTools, signal: ac.signal });
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e) };
      } finally {
        clearInterval(keep);
        res.off('close', onResClose);
        if (activeModelCall === ac) activeModelCall = null;
      }
      const finish = (obj) => { try { res.end(JSON.stringify(obj)); } catch {} };
      if (!r.ok) {
        console.log('[model] failed', JSON.stringify({ ...bridge.stats, ms: Date.now() - t0, error: String(r.error || '').slice(0, 160) }));
        return finish({ ok: false, error: String(r.error || 'llm_failed').slice(0, 300) });
      }
      const d = r.data || {};
      const tcs = Array.isArray(d.tool_calls) ? d.tool_calls : [];
      const toolCalls = tcs.map((tc) => {
        let args = tc && (tc.arguments_json !== undefined ? tc.arguments_json : (tc.arguments !== undefined ? tc.arguments : tc.args));
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { raw: args }; } }
        if (!args || typeof args !== 'object') args = {};
        return { id: 'call_' + Math.random().toString(36).slice(2, 12), type: 'function', function: { name: String((tc && tc.name) || ''), arguments: JSON.stringify(args) } };
      }).filter((tc) => tc.function.name);
      const content = String(d.content || '');
      const usage = r.usage || {};
      if (hasTools && /^local/i.test(String(r.provider || ''))) saveBridgeSystem(system);
      console.log('[model] ok', JSON.stringify({ ...bridge.stats, ms: Date.now() - t0, provider: r.provider || null, model: r.model || null, tools: toolCalls.length, content: content.length }));
      return finish({
        ok: true, id: 'chatcmpl-' + Date.now().toString(36), object: 'chat.completion', created: Math.floor(Date.now() / 1000),
        model: body.model || 'antisocial-core', provider: r.provider || null, upstreamModel: r.model || null,
        choices: [{ index: 0, message: { role: 'assistant', content: content || (toolCalls.length ? null : ''), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: Number(usage.prompt_tokens || usage.promptTokenCount || usage.inputTokens || 0) || Math.ceil((system.length + user.length) / 3.4), completion_tokens: Number(usage.completion_tokens || usage.candidatesTokenCount || usage.outputTokens || 0) || Math.ceil(content.length / 4) },
      });
    }
    if (u.pathname === '/') {
      return json(res, 200, { ok: true, service: 'antisocial-core', endpoints: ['/health', '/tick', '/status', '/admin/test', '/admin/deploy', '/secrets/cookies'] });
    }
    return json(res, 404, { ok: false, error: 'not_found' });
  } catch (e) {
    console.error('request error', e.message);
    return json(res, 500, { ok: false, error: String(e && e.message || e).slice(0, 300) });
  }
});

function startLocalOnly(port) {
  // Dedicated local-model node: serves a self-hosted llama.cpp model; no other core loops.
  const engine = startLocalEngine({
    model: process.env.LOCAL_MODEL || 'smollm2-135m',
    port: Number(process.env.LOCAL_PORT || 8081),
    ctx: Number(process.env.LOCAL_CTX || 2048),
    threads: Number(process.env.LOCAL_THREADS || 2),
  });
  const secret = config.coreSecret || process.env.CORE_SECRET || '';
  const lserver = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    try {
      if (u.pathname === '/health' || u.pathname === '/local/info' || u.pathname === '/') {
        return json(res, 200, { ok: true, service: 'antisocial-local-model', mode: 'local-only', ready: false, ...localEngineStatus() });
      }
      if (req.method === 'POST' && (u.pathname === '/local/v1/chat/completions' || u.pathname === '/v1/chat/completions')) {
        if (secret && req.headers.authorization !== `Bearer ${secret}`) return json(res, 401, { ok: false, error: 'unauthorized' });
        const bodyText = await readBody(req, 2 * 1024 * 1024);
        const st = localEngineStatus();
        if (!st.ready) return json(res, 503, { ok: false, error: 'model_not_ready', phase: st.phase, model: st.model });
        let payload = {};
        try { payload = bodyText ? JSON.parse(bodyText) : {}; } catch { return json(res, 400, { ok: false, error: 'bad_json' }); }
        payload.stream = false;
        const r = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(Number(process.env.LOCAL_REQUEST_TIMEOUT_MS || 180000)),
        });
        const text = await r.text();
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json; charset=utf-8' });
        return res.end(text);
      }
      return json(res, 404, { ok: false, error: 'not_found' });
    } catch (e) {
      console.error('local-only request error', e.message);
      return json(res, 500, { ok: false, error: String((e && e.message) || e).slice(0, 200) });
    }
  });
  lserver.listen(port, '0.0.0.0', () => console.log(`antisocial local-only model node on ${port}: ${process.env.LOCAL_MODEL || 'smollm2-135m'}`));
  void engine;
}

const port = Number(process.env.PORT || 10000);
if (process.env.LOCAL_ONLY === '1') {
  startLocalOnly(port);
} else
server.listen(port, '0.0.0.0', async () => {
  console.log(`antisocial-core listening on ${port}`);
  initPromise = init();
  try { await initPromise; } catch (e) { console.error('init failed', e.message); }
  // Warm Qwen4's KV cache with the known DSH bridge system (one-shot, in-process) so the
  // first user turn after selecting the core model does not pay a cold prefill.
  setTimeout(() => { prewarmModelBridge().catch((e) => console.error('prewarm init error', e.message)); }, 15000);
  // Reserve infra + live free-model catalog refresh, in the existing process (throttled internally).
  refreshModelCatalog().catch((e) => console.error('catalog init error', e.message));
  runInfraMaintenance({ reason: 'startup' }).catch((e) => console.error('infra init error', e.message));
  setInterval(() => {
    if (!inBackgroundWindow()) {
      // Day: background work is off, so keep Qwen4's KV cache holding the DSH bridge system
      // (cheap once warm: only the ~10-token prewarm user is prefilled). Never while the user waits.
      if (!activeModelCall && !activePrewarm && Date.now() - lastPrewarmAt > 10 * 60_000) {
        prewarmModelBridge({ attempts: 1 }).catch(() => {});
      }
      return;
    }
    runInfraMaintenance({ reason: 'timer' }).catch((e) => console.error('infra timer error', e.message));
    refreshModelCatalog().catch(() => {});
    keypool.refreshKeyPools({ maxAgeMs: 5 * 60_000 }).catch((e) => console.error('keypool refresh error', e.message));
    learnFromLimits();
    // Autonomous provisioning: when a quota need is open or a pool is thin, try to create a new
    // free account/key/provider with the existing browser + mail bridge (throttled/backoff inside).
    try {
      if (!isRunning() && !isSelfLearning()) runAutoProvision({}).catch((e) => console.error('autoprovision error', e.message));
    } catch (e) { console.error('autoprovision due error', e.message); }
    // Keep local-model infrastructure at target size when configured (creates dedicated Render nodes).
    try { localInfraAuto().catch((e) => console.error('local infra error', e.message)); } catch (e) { console.error('local infra call error', e.message); }
    // Free-model arena: one small round (~3h throttle) while the core is idle.
    try {
      const a = arenaStatus();
      const everyMin = Math.max(60, Number(process.env.ARENA_EVERY_MIN || 180));
      const due = !a.at || Date.now() - Date.parse(a.at) >= everyMin * 60_000;
      if (due && !isArenaRunning() && !isRunning() && !isSelfLearning()) {
        runArenaRound({ modelLimit: 2, taskLimit: 8 }).catch((e) => console.error('arena error', e.message));
      }
    } catch (e) { console.error('arena due error', e.message); }
  }, 5 * 60_000);
  // Internal self-learning timer: no extra process; worker cron also keeps the service awake.
  if (config.testMode && config.selfLearnEnabled) {
    setInterval(async () => {
      try {
        if (!inBackgroundWindow()) return;
        if (isRunning() || isSelfLearning()) return;
        const state = readJson('remote/state.json', null);
        if (selfLearnDue(state)) await runSelfLearn();
        else if (practiceDue(state)) await runTick({ force: true, reason: 'test-practice', dryRun: true });
      } catch (e) { console.error('selflearn interval error', e.message); }
    }, 60_000);
  }
});
