// Autonomous Render local-model fallback. Runs inside the existing core process (no extra daemons).
// When the Lightning Studio local models stop answering, it wakes one suspended Render LOCAL_ONLY
// node (small free model), adds its URL to the runtime local-node list, and suspends it again as
// soon as the Studio locals recover. Guarded by the Render free workspace quota (750 instance
// hours / month): extra free services can exhaust it and Render then suspends ALL free services,
// including main.
import { config } from './config.mjs';
import { readJson, writeJson, appendText } from './fsutil.mjs';
import { localStatus, probeLocalNodes, setFallbackNodeUrls, envNodeUrls } from './localnodes.mjs';
import { gitState } from './git.mjs';

const API = 'https://api.render.com/v1';
const LEDGER_PATH = 'remote/infra/render-ledger.json';
const LOG_PATH = 'remote/infra/render-fallback-log.jsonl';

const CANDIDATES = [
  { name: 'antisocial-local-8', model: 'qwen3-0.6b', id: 'srv-dcm268qvcj2c73aclugg', url: 'https://antisocial-local-8.onrender.com' },
  { name: 'antisocial-local-9', model: 'qwen2.5-0.5b', id: 'srv-dcm27qc0916s73avv37g', url: 'https://antisocial-local-9.onrender.com' },
  { name: 'antisocial-local-10', model: 'qwen2.5-coder-0.5b', id: 'srv-dcm27rc0916s73avv560', url: 'https://antisocial-local-10.onrender.com' },
];
const EN = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
const T = {
  downReadyMax: EN('FALLBACK_DOWN_READY_MAX', 1),
  downChecks: EN('FALLBACK_DOWN_CHECKS', 2),
  recoverReadyMin: EN('FALLBACK_RECOVER_READY_MIN', 2),
  recoverChecks: EN('FALLBACK_RECOVER_CHECKS', 2),
  wakeTimeoutMs: EN('FALLBACK_WAKE_TIMEOUT_MS', 8 * 60_000),
  sessionMaxMs: EN('FALLBACK_SESSION_MAX_MS', 60 * 60_000),
  cooldownMs: EN('FALLBACK_COOLDOWN_MS', 10 * 60_000),
  hardCooldownMs: EN('FALLBACK_HARD_COOLDOWN_MS', 30 * 60_000),
  monthCapHours: EN('FALLBACK_MONTH_CAP_HOURS', 24),
  safetyHours: EN('FALLBACK_SAFETY_HOURS', 1),
  quotaHours: EN('RENDER_FREE_HOURS', 750),
  maxSessionsPerDay: EN('FALLBACK_MAX_SESSIONS_PER_DAY', 6),
  tickMs: EN('FALLBACK_TICK_MS', 60_000),
};

let ledger = null;
let timer = null;
let ticking = false;
let busyWake = false;
let state = {
  mode: 'idle', // idle | waking | active | cooldown
  down: 0, recover: 0, cooldownUntil: 0, cooldownReason: null,
  waking: null, active: null, candidateIdx: 0, lastError: null,
  wakeProbeAt: 0, fallbackDown: 0,
};
let lastProbeAt = 0;
let simulateDown = false;
let stateReady = false; // state repo (git) restored — never create/overwrite the ledger before that

const nowIso = (t = Date.now()) => new Date(t).toISOString();
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const dateKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
const monthKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 7);

function allowed() {
  return process.env.RENDER_FALLBACK !== '0' && !!config.renderToken;
}

function monthBounds(t = Date.now()) {
  const d = new Date(t);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { start, end };
}

function loadLedger() {
  if (!stateReady) return null;
  const m = monthKey();
  let l = readJson(LEDGER_PATH, null);
  if (!l || l.month !== m) {
    const { start } = monthBounds();
    // December 2026: main was created 21.12 14:06Z; before tracking started, the other Render
    // services (profit-engine 22h, 7 locals ~106h, 2 reserves ~74h) used ~202 instance hours.
    const dec = m === '2026-12';
    l = {
      month: m,
      mainSince: dec ? '2026-12-21T14:06:30.687Z' : new Date(start).toISOString(),
      otherBaseHours: dec ? 202 : 0,
      fallbackHours: 0,
      active: null,
      pendingSuspend: [],
      sessions: {},
      events: [],
    };
    ledger = l;
    persist(false);
  } else {
    ledger = l;
    if (!ledger.sessions) ledger.sessions = {};
    if (!ledger.pendingSuspend) ledger.pendingSuspend = [];
  }
  return ledger;
}

function persist(commit = false, message = '') {
  if (!ledger) return;
  try { writeJson(LEDGER_PATH, ledger); } catch {}
  if (commit) {
    (async () => { try { await gitState.commitPush(message || `fallback: ${state.mode}`); } catch {} })();
  }
}

function event(name, extra = {}) {
  const rec = { at: nowIso(), event: name, ...extra };
  try { appendText(LOG_PATH, JSON.stringify(rec) + '\n'); } catch {}
  if (ledger) {
    ledger.events = (ledger.events || []).concat([rec]).slice(-40);
  }
  return rec;
}

async function renderApi(method, path, body) {
  const token = config.renderToken;
  if (!token) throw new Error('RENDER_API_TOKEN missing');
  const r = await fetch(API + path, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { ok: r.ok, status: r.status, json: j, text: String(text || '').slice(0, 240) };
}

async function suspendService(svc) {
  if (!svc || !svc.id) return { ok: true, skipped: true };
  try {
    const r = await renderApi('POST', `/services/${svc.id}/suspend`);
    // 202 accepted; 400/409 usually mean it is already suspended/not resumable — treat as done.
    if (r.ok || r.status === 400 || r.status === 409) return { ok: true, status: r.status };
    return { ok: false, status: r.status, error: r.text };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 160) };
  }
}

async function probeNodeHealth(url) {
  try {
    const r = await fetch(String(url).replace(/\/+$/, '') + '/health', { signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => null);
    return { ok: r.ok && !!j && j.ok !== false, ready: !!(j && j.ready), phase: (j && j.phase) || null, model: (j && j.model) || null, error: (j && j.error) || null };
  } catch (e) {
    return { ok: false, ready: false, phase: 'unreachable', error: String((e && e.message) || e).slice(0, 120) };
  }
}

function budget(now = Date.now()) {
  if (!ledger) loadLedger();
  if (!ledger) return { month: monthKey(now), quotaHours: T.quotaHours, usedHours: null, fallbackHours: 0, headroomHours: null, monthCapHours: T.monthCapHours, availableHours: 0, pendingState: true, sessionsToday: 0, maxSessionsPerDay: T.maxSessionsPerDay };
  const { start, end } = monthBounds(now);
  const mainFrom = Math.max(start, Date.parse(ledger.mainSince || '') || start);
  const mainRunH = Math.max(0, Math.min(now, end) - mainFrom) / 3600e3;
  const active = ledger.active ? Math.max(0, now - Date.parse(ledger.active.startedAt)) / 3600e3 : 0;
  const fallbackH = (Number(ledger.fallbackHours) || 0) + active;
  const usedH = (Number(ledger.otherBaseHours) || 0) + mainRunH + fallbackH;
  const mainLeftH = Math.max(0, end - Math.max(now, mainFrom)) / 3600e3;
  const headroomH = T.quotaHours - usedH - mainLeftH - T.safetyHours;
  const capLeftH = T.monthCapHours - fallbackH;
  const availableH = Math.max(0, Math.min(headroomH, capLeftH));
  return {
    month: ledger.month,
    quotaHours: T.quotaHours,
    usedHours: r2(usedH),
    otherBaseHours: r2(ledger.otherBaseHours || 0),
    fallbackHours: r2(fallbackH),
    mainProjectedHours: r2(mainLeftH),
    headroomHours: r2(headroomH),
    monthCapHours: T.monthCapHours,
    availableHours: r2(availableH),
    sessionsToday: Number((ledger.sessions || {})[dateKey(now)] || 0),
    maxSessionsPerDay: T.maxSessionsPerDay,
  };
}

function lightningReadiness() {
  const env = new Set(envNodeUrls());
  const st = localStatus();
  const nodes = st.nodes.filter((n) => env.has(n.url));
  const ready = nodes.filter((n) => n.ok && n.ready).length;
  return { ready, total: nodes.length };
}

function fallbackCacheEntry(url) {
  const st = localStatus();
  return st.nodes.find((n) => n.url === url) || null;
}

function normActive(a) {
  if (!a) return null;
  return { ...a, startedAt: typeof a.startedAt === 'number' ? a.startedAt : (Date.parse(a.startedAt) || Date.now()) };
}

function hydrateFromLedger() {
  if (!ledger) loadLedger();
  if (ledger && ledger.active && !state.active && !state.waking) {
    state.active = normActive(ledger.active);
    state.mode = 'active';
    try { setFallbackNodeUrls([ledger.active.url]); } catch {}
  }
}

async function tryPendingSuspends() {
  if (!ledger || !Array.isArray(ledger.pendingSuspend) || !ledger.pendingSuspend.length) return;
  const rest = [];
  for (const svc of ledger.pendingSuspend) {
    const r = await suspendService(svc);
    if (!r.ok) rest.push(svc);
  }
  if (rest.length !== ledger.pendingSuspend.length) {
    ledger.pendingSuspend = rest;
    persist(rest.length === 0, rest.length ? undefined : 'fallback: pending suspend resolved');
  }
}

async function startWake(reason, now = Date.now()) {
  if (busyWake || state.mode === 'waking' || state.mode === 'active') return false;
  busyWake = true;
  const b = budget(now);
  if (b.availableHours < 0.5) {
    state.lastError = `budget: available ${b.availableHours}h`;
    busyWake = false;
    return false;
  }
  const c = CANDIDATES[state.candidateIdx] || CANDIDATES[0];
  const info = { name: c.name, model: c.model, id: c.id, url: c.url };
  // Count the attempt immediately (even a timed-out wake costs instance minutes).
  const dk = dateKey(now);
  if (b.sessionsToday >= T.maxSessionsPerDay) {
    state.lastError = `daily session cap ${T.maxSessionsPerDay}`;
    busyWake = false;
    return false;
  }
  ledger.sessions[dk] = Number(ledger.sessions[dk] || 0) + 1;
  try {
    const st = await renderApi('GET', `/services/${info.id}`);
    if (!st.ok) throw new Error(`get service HTTP ${st.status}`);
    const svc = (st.json && (st.json.service || st.json)) || {};
    let resumeStatus = null;
    if (svc.suspended === 'suspended') {
      const res = await renderApi('POST', `/services/${info.id}/resume`);
      if (!res.ok && res.status !== 409) throw new Error(`resume HTTP ${res.status} ${res.text}`);
      resumeStatus = res.status;
    }
    // If the service is already running/starting, just wait for its /health.
    busyWake = false;
    state.mode = 'waking';
    state.waking = { name: info.name, model: info.model, id: info.id, url: info.url, startedAt: now, deadline: now + T.wakeTimeoutMs, reason, resumeStatus };
    state.wakeProbeAt = 0;
    state.recover = 0;
    state.lastError = null;
    event('wake', { service: info.name, model: info.model, reason, availableHours: b.availableHours });
    persist(true, `fallback: wake ${info.name}`);
    return true;
  } catch (e) {
    state.lastError = String((e && e.message) || e).slice(0, 200);
    event('wake-error', { service: info.name, error: state.lastError });
    // Try the next candidate (or cool down if none left).
    state.candidateIdx++;
    if (state.candidateIdx >= CANDIDATES.length) {
      state.candidateIdx = 0;
      state.mode = 'cooldown';
      state.cooldownUntil = now + T.hardCooldownMs;
      state.cooldownReason = 'wake-error';
    }
    persist(true, 'fallback: wake error');
    return false;
  } finally {
    busyWake = false;
  }
}

async function activateWake(now = Date.now()) {
  const w = state.waking;
  if (!w) return;
  setFallbackNodeUrls([w.url]);
  try { await probeLocalNodes({ force: true }); } catch {}
  state.active = { name: w.name, model: w.model, id: w.id, url: w.url, startedAt: now, reason: w.reason };
  ledger.active = { name: w.name, model: w.model, id: w.id, url: w.url, startedAt: nowIso(now), reason: w.reason };
  state.mode = 'active';
  state.waking = null;
  state.recover = 0;
  state.down = 0;
  state.fallbackDown = 0;
  state.lastError = null;
  event('active', { service: w.name, model: w.model, wakeMs: now - w.startedAt });
  persist(true, `fallback: active ${w.name}`);
}

async function deactivate(reason, now = Date.now()) {
  const a = state.active || (ledger && ledger.active) || state.waking || null;
  if (ledger && ledger.active) {
    const started = typeof ledger.active.startedAt === 'number' ? ledger.active.startedAt : Date.parse(ledger.active.startedAt);
    if (Number.isFinite(started)) {
      ledger.fallbackHours = r4((Number(ledger.fallbackHours) || 0) + Math.max(0, now - started) / 3600e3);
    }
    const res = await suspendService(ledger.active);
    if (!res.ok) {
      ledger.pendingSuspend = (ledger.pendingSuspend || []).concat([ledger.active]);
      event('suspend-pending', { service: ledger.active.name, error: res.error || res.status || null });
    } else {
      event('suspend', { service: ledger.active.name, reason });
    }
    ledger.active = null;
  } else if (a) {
    const res = await suspendService(a);
    if (!res.ok) event('suspend-failed', { service: a.name, error: res.error || res.status || null });
  }
  try { setFallbackNodeUrls([]); } catch {}
  state.active = null;
  state.waking = null;
  state.down = 0;
  state.recover = 0;
  state.fallbackDown = 0;
  state.candidateIdx = 0;
  state.mode = 'cooldown';
  state.cooldownReason = reason;
  state.cooldownUntil = now + (reason === 'recovered' ? T.cooldownMs : T.hardCooldownMs);
  event('deactivate', { reason, service: a ? a.name : null });
  persist(true, `fallback: deactivate (${reason})`);
}

function fallbackPublic(status = {}) {
  return {
    enabled: allowed(),
    stateReady,
    mode: state.mode,
    cooldownUntil: state.mode === 'cooldown' ? nowIso(state.cooldownUntil) : null,
    cooldownReason: state.mode === 'cooldown' ? state.cooldownReason : null,
    candidate: state.waking ? { name: state.waking.name, model: state.waking.model, url: state.waking.url, since: nowIso(state.waking.startedAt) } : null,
    active: state.active ? (() => { const stMs = typeof state.active.startedAt === 'number' ? state.active.startedAt : (Date.parse(state.active.startedAt) || Date.now()); return { name: state.active.name, model: state.active.model, url: state.active.url, startedAt: nowIso(stMs), expiresAt: nowIso(stMs + T.sessionMaxMs) }; })() : (ledger && ledger.active ? { name: ledger.active.name, model: ledger.active.model, url: ledger.active.url, startedAt: ledger.active.startedAt } : null),
    downChecks: state.down,
    recoverChecks: state.recover,
    lastError: state.lastError,
    lastEvent: (ledger && ledger.events && ledger.events[ledger.events.length - 1]) || null,
    budget: ledger ? budget() : null,
    simulatedDown: simulateDown,
    thresholds: { downReadyMax: T.downReadyMax, downChecks: T.downChecks, recoverReadyMin: T.recoverReadyMin, recoverChecks: T.recoverChecks, wakeTimeoutMs: T.wakeTimeoutMs, sessionMaxMs: T.sessionMaxMs },
    candidates: CANDIDATES.map((c) => c.name),
    pendingSuspend: (ledger && ledger.pendingSuspend) || [],
    ...status,
  };
}

export function renderFallbackSimulate(on) {
  simulateDown = !!on;
  if (!simulateDown) { state.down = 0; }
  return { ok: true, ...renderFallbackStatus() };
}

export function renderFallbackStatus() {
  try { if (!ledger && stateReady) loadLedger(); } catch {}
  return fallbackPublic();
}

async function tick(now = Date.now()) {
  if (!allowed()) { state.mode = 'disabled'; return; }
  if (!stateReady) return;
  if (!ledger) loadLedger();
  hydrateFromLedger();
  if (!ledger) return;
  // Month rollover: reload ledger.
  if (ledger.month !== monthKey(now)) { loadLedger(); state.mode = 'idle'; state.active = null; state.waking = null; }
  await tryPendingSuspends();

  // Refresh probes when we care about exact local state (down counting / waking / active recovery).
  if (state.mode === 'waking' || state.mode === 'active' || state.down > 0 || state.recover > 0) {
    try { await probeLocalNodes({ force: true }); lastProbeAt = now; } catch {}
  }
  const { ready: realReady, total } = lightningReadiness();
  const ready = simulateDown ? 0 : realReady;
  const b = budget(now);

  if (state.mode === 'waking') {
    const w = state.waking;
    if (ready >= T.recoverReadyMin) state.recover++; else state.recover = 0;
    if (state.recover >= T.recoverChecks) {
      await deactivate('recovered-during-wake', now);
      return;
    }
    if (now - state.wakeProbeAt >= 15000) {
      state.wakeProbeAt = now;
      const h = await probeNodeHealth(w.url);
      if (h.ok && h.ready) { await activateWake(now); return; }
    }
    if (now > w.deadline) {
      state.lastError = `wake timeout ${w.name} (${Math.round((now - w.startedAt) / 1000)}s)`;
      event('wake-timeout', { service: w.name, timeoutMs: T.wakeTimeoutMs });
      const res = await suspendService(w);
      if (!res.ok) ledger.pendingSuspend = (ledger.pendingSuspend || []).concat([{ name: w.name, id: w.id }]);
      state.waking = null;
      state.candidateIdx++;
      state.recover = 0;
      if (state.candidateIdx < CANDIDATES.length && b.availableHours >= 0.5) {
        state.mode = 'idle';
        state.down = T.downChecks; // keep the trigger armed for the next candidate
        persist(true, 'fallback: wake timeout, next candidate');
      } else {
        state.candidateIdx = 0;
        state.mode = 'cooldown';
        state.cooldownReason = 'wake-timeout';
        state.cooldownUntil = now + T.hardCooldownMs;
        persist(true, 'fallback: wake timeout cooldown');
      }
      return;
    }
    return;
  }

  if (state.mode === 'active') {
    const a = state.active = normActive(state.active);
    if (ready >= T.recoverReadyMin) state.recover++; else state.recover = 0;
    if (state.recover >= T.recoverChecks) { await deactivate('recovered', now); return; }
    if (now - a.startedAt > T.sessionMaxMs) { await deactivate('session-ttl', now); return; }
    // The fallback node itself may die: count consecutive unhealthy checks, then switch candidate.
    const fe = fallbackCacheEntry(a.url);
    if (fe && !(fe.ok && fe.ready)) state.fallbackDown++; else state.fallbackDown = 0;
    if (state.fallbackDown >= 3) {
      const dead = { name: a.name, id: a.id };
      const res = await suspendService(dead);
      if (!res.ok) ledger.pendingSuspend = (ledger.pendingSuspend || []).concat([dead]);
      event('fallback-node-down', { service: a.name });
      // finalize hours, clear active
      const started = ledger.active ? (typeof ledger.active.startedAt === 'number' ? ledger.active.startedAt : Date.parse(ledger.active.startedAt)) : NaN;
      if (Number.isFinite(started)) ledger.fallbackHours = r4((Number(ledger.fallbackHours) || 0) + Math.max(0, now - started) / 3600e3);
      ledger.active = null;
      try { setFallbackNodeUrls([]); } catch {}
      state.active = null;
      state.fallbackDown = 0;
      state.candidateIdx++;
      if (state.candidateIdx >= CANDIDATES.length) state.candidateIdx = 0;
      state.mode = 'idle';
      state.down = T.downChecks; // next tick tries the next candidate if still down
      persist(true, 'fallback: node down');
    }
    return;
  }

  // idle / cooldown
  if (state.mode === 'cooldown' && now < state.cooldownUntil) return;
  if (state.mode === 'cooldown') state.mode = 'idle';
  if (ready <= T.downReadyMax) state.down++; else { state.down = 0; state.candidateIdx = 0; }
  if (state.down < T.downChecks) return;
  if (b.availableHours < 0.5) {
    state.lastError = `budget: available ${b.availableHours}h`;
    return;
  }
  if (b.sessionsToday >= T.maxSessionsPerDay) {
    state.lastError = `daily session cap ${T.maxSessionsPerDay}`;
    return;
  }
  await startWake(`local-ready ${ready}/${total}`, now);
}

export async function renderFallbackTick({ force = false } = {}) {
  if (ticking) return renderFallbackStatus();
  ticking = true;
  try {
    await tick(Date.now());
  } catch (e) {
    state.lastError = String((e && e.message) || e).slice(0, 200);
    event('tick-error', { error: state.lastError });
  } finally {
    ticking = false;
  }
  return renderFallbackStatus();
}

// Admin/test helper: force a wake of the next candidate even if locals look healthy.
export async function renderFallbackForceWake(reason = 'admin-test') {
  if (!allowed()) return { ok: false, error: 'fallback disabled or RENDER_API_TOKEN missing' };
  if (!ledger) loadLedger();
  state.mode = 'idle';
  state.cooldownUntil = 0;
  state.down = T.downChecks;
  const ok = await startWake(reason, Date.now());
  return { ok, ...renderFallbackStatus() };
}

// Admin/test helper: stop fallback now (suspend active/waking node and cool down).
export async function renderFallbackStop(reason = 'manual') {
  if (!ledger) loadLedger();
  await deactivate(reason, Date.now());
  return { ok: true, ...renderFallbackStatus() };
}

export function startRenderFallbackGuard() {
  if (timer) return;
  stateReady = true;
  try { loadLedger(); hydrateFromLedger(); } catch (e) { state.lastError = String((e && e.message) || e).slice(0, 160); }
  timer = setInterval(() => { renderFallbackTick().catch(() => {}); }, T.tickMs);
  if (timer.unref) timer.unref();
  setTimeout(() => { renderFallbackTick().catch(() => {}); }, 15000).unref?.();
}
