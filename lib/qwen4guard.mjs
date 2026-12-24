// Autonomous guard for the main local model (Qwen4-35B-A3B on Lightning Studio).
// If Qwen4 stops answering, the core keeps working on the reserve models and in the meantime:
//  1. probes the Studio nodes;
//  2. calls the Studio proxy's secret /repair endpoint (restarts watchdog / Qwen4 / re-downloads shards);
//  3. if ALL local nodes stay unreachable for QWEN4_RESTART_AFTER_MS, restarts the Lightning Studio.
// Once Qwen4 is healthy again, localEntries() places it first and the core returns to it automatically.
import { appendText } from './fsutil.mjs';
import { probeLocalNodes } from './localnodes.mjs';
import { lightningRepair } from './lightning.mjs';

const TICK_MS = Math.max(30000, Number(process.env.QWEN4_GUARD_TICK_MS || 120000));
const REPAIR_EVERY_MS = Math.max(60000, Number(process.env.QWEN4_REPAIR_EVERY_MS || 300000));
const REPAIR_GRACE_MS = Math.max(5000, Number(process.env.QWEN4_REPAIR_GRACE_MS || 20000));
const RESTART_AFTER_MS = Math.max(120000, Number(process.env.QWEN4_RESTART_AFTER_MS || 600000));
const RESTART_COOLDOWN_MS = Math.max(300000, Number(process.env.QWEN4_RESTART_COOLDOWN_MS || 1800000));
const LOG_PATH = 'remote/infra/qwen4-guard.jsonl';

let timer = null;
let running = false;
let started = false;
let downSince = 0;
let lastRepairAt = 0;
let lastRestartAt = 0;
let restarts = 0;
let lastRepair = null;
let lastRestart = null;
let lastEvent = null;
let state = { provider: null, model: null, label: null, ready: false, otherReady: 0, total: 0 };

function findQwenNode(nodes) {
  return nodes.find((n) => /qwen4/i.test(`${n.model || ''} ${n.label || ''}`))
    || nodes.find((n) => /\/r\/[^/]+$/.test(String(n.url || '')))
    || nodes[nodes.length - 1] || null;
}
function studioBase(nodes, node) {
  for (const n of [node, ...(nodes || [])]) {
    const m = String((n && n.url) || '').match(/^(https?:\/\/[^/]+\/r\/[^/]+)/);
    if (m) return m[1];
  }
  return '';
}
function logEvent(ev) {
  try { appendText(LOG_PATH, JSON.stringify(ev) + '\n'); } catch {}
}
async function requestRepair(base, reason) {
  if (!base) return { ok: false, error: 'no studio base url' };
  try {
    const r = await fetch(base + '/repair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason, source: 'antisocial-core' }),
      signal: AbortSignal.timeout(45000),
    });
    const txt = await r.text();
    let j = null; try { j = JSON.parse(txt); } catch {}
    return j || { ok: r.ok, status: r.status, raw: txt.slice(0, 240) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

export async function qwen4GuardTick({ force = true, forceRepair = false } = {}) {
  if (running) return qwen4GuardStatus();
  running = true;
  try {
    const st = await probeLocalNodes({ force });
    const node = findQwenNode(st.nodes || []);
    const otherReady = (st.nodes || []).filter((n) => n !== node && n.ok && n.ready).length;
    const ready = !!(node && node.ok && node.ready);
    const now = Date.now();
    state = { provider: node && node.provider || null, model: node && node.model || null, label: node && node.label || null, ready, otherReady, total: (st.nodes || []).length };
    if (ready) {
      if (downSince) {
        lastEvent = { at: new Date().toISOString(), type: 'restored', afterMs: now - downSince, otherReady };
        logEvent(lastEvent);
      }
      downSince = 0;
      return qwen4GuardStatus();
    }
    if (!downSince) downSince = now;
    const downMs = now - downSince;
    const base = studioBase(st.nodes || [], node);
    const repairDue = forceRepair || (now - lastRepairAt >= REPAIR_EVERY_MS);
    if (downMs >= REPAIR_GRACE_MS && repairDue) {
      lastRepairAt = now;
      const rep = await requestRepair(base, 'qwen4-not-ready');
      lastRepair = { at: new Date().toISOString(), base: base || null, ...rep };
      logEvent({ at: lastRepair.at, type: 'repair', downMs, otherReady, repair: lastRepair });
      lastEvent = lastRepair;
    }
    // Only escalate to a Studio restart when no local node answers at all (reserve lane is dead too).
    if (otherReady === 0 && downMs >= RESTART_AFTER_MS && (forceRepair || now - lastRestartAt >= RESTART_COOLDOWN_MS)) {
      lastRestartAt = now;
      const rr = await lightningRepair({ reason: 'all-local-nodes-down' });
      restarts++;
      lastRestart = { at: new Date().toISOString(), downMs, ...rr };
      lastEvent = { ...lastRestart, type: 'studio-restart' };
      logEvent(lastEvent);
    }
  } catch (e) {
    console.error('qwen4 guard error', String((e && e.message) || e).slice(0, 200));
  } finally {
    running = false;
  }
  return qwen4GuardStatus();
}

export function qwen4GuardStatus() {
  return {
    enabled: true,
    started,
    tickMs: TICK_MS,
    repairEveryMs: REPAIR_EVERY_MS,
    restartAfterMs: RESTART_AFTER_MS,
    ...state,
    downSince: downSince ? new Date(downSince).toISOString() : null,
    lastRepair,
    lastRestart,
    restarts,
    lastEvent,
  };
}

export function startQwen4Guard() {
  if (timer) return;
  started = true;
  timer = setInterval(() => { qwen4GuardTick().catch(() => {}); }, TICK_MS);
  if (timer.unref) timer.unref();
  const t = setTimeout(() => { qwen4GuardTick().catch(() => {}); }, 15000);
  if (t.unref) t.unref();
}
