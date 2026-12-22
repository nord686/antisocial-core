// Quota/limit ledger + self-provisioning needs queue. Lives in the private state repo (no secrets).
import { appendText, readJson, readText, writeJson, writeText } from './fsutil.mjs';

const LIMITS_LOG = 'remote/infra/limits.jsonl';
const LIMITS_SUM = 'remote/infra/limits.json';
const NEEDS_FILE = 'remote/infra/provision.json';
const MAX_LOG_CHARS = 60_000;

// Record one limit/quota/rotation event (safe for logs: no secrets).
export function recordLimit({ provider, model, ref, status, error, kind = 'quota', action = '' } = {}) {
  try {
    const e = {
      at: new Date().toISOString(),
      provider: String(provider || '?').slice(0, 60),
      ...(model ? { model: String(model).slice(0, 90) } : {}),
      ...(ref ? { ref: String(ref).slice(0, 80) } : {}),
      status: status || null,
      kind: String(kind || 'quota').slice(0, 30),
      error: String(error || '').slice(0, 220),
      ...(action ? { action: String(action).slice(0, 60) } : {}),
    };
    appendText(LIMITS_LOG, JSON.stringify(e) + '\n');
    const raw = readText(LIMITS_LOG, 0);
    if (raw.length > MAX_LOG_CHARS) {
      writeText(LIMITS_LOG, raw.trim().split('\n').filter(Boolean).slice(-220).join('\n') + '\n');
    }
    const sum = readJson(LIMITS_SUM, null) || { total: 0, byProvider: {} };
    sum.total = (sum.total || 0) + 1;
    sum.at = e.at;
    sum.byProvider = sum.byProvider || {};
    const bp = sum.byProvider[e.provider] || { count: 0 };
    bp.count = (bp.count || 0) + 1;
    bp.lastAt = e.at;
    bp.lastStatus = e.status;
    bp.lastKind = e.kind;
    bp.lastModel = e.model || '';
    bp.lastError = e.error;
    if (action) bp.lastAction = action;
    sum.byProvider[e.provider] = bp;
    writeJson(LIMITS_SUM, sum);
    return e;
  } catch { return null; }
}

export function limitsBrief() {
  const sum = readJson(LIMITS_SUM, null);
  if (!sum) return { total: 0, at: null, byProvider: {}, recent: [] };
  const tail = readText(LIMITS_LOG, 6000).trim().split('\n').slice(-5).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return { total: sum.total || 0, at: sum.at || null, byProvider: sum.byProvider || {}, recent: tail };
}

export function loadNeeds() {
  const d = readJson(NEEDS_FILE, null);
  return d && Array.isArray(d.needs) ? d.needs : [];
}
export function saveNeeds(needs) {
  writeJson(NEEDS_FILE, { v: 1, at: new Date().toISOString(), needs: needs.slice(-50) });
}
// Add a provisioning need (key/account/provider/infra) unless already open for the same kind+target.
export function enqueueNeed({ kind = 'key', target, reason = '', hint = '' } = {}) {
  try {
    const t = String(target || '').trim().slice(0, 60);
    if (!t) return null;
    const needs = loadNeeds();
    const open = needs.find((n) => n.status !== 'done' && n.kind === kind && n.target === t);
    if (open) {
      open.reason = String(reason || open.reason || '').slice(0, 240);
      if (hint) open.hint = String(hint).slice(0, 240);
      open.updatedAt = new Date().toISOString();
      saveNeeds(needs);
      return open;
    }
    const n = {
      id: `${kind}-${t}-${Date.now().toString(36)}`,
      kind, target: t,
      reason: String(reason || '').slice(0, 240),
      ...(hint ? { hint: String(hint).slice(0, 240) } : {}),
      status: 'open',
      createdAt: new Date().toISOString(),
    };
    needs.push(n);
    saveNeeds(needs);
    return n;
  } catch { return null; }
}
export function resolveNeeds(kind, target) {
  try {
    const needs = loadNeeds();
    let n = 0;
    for (const x of needs) {
      if (x.status !== 'done' && x.kind === kind && x.target === target) { x.status = 'done'; x.resolvedAt = new Date().toISOString(); n++; }
    }
    if (n) saveNeeds(needs);
    return n;
  } catch { return 0; }
}
export function needsPrompt({ max = 8 } = {}) {
  const open = loadNeeds().filter((n) => n.status !== 'done');
  if (!open.length) return '';
  return open.slice(0, max).map((n) => `- [${n.kind}] ${n.target}: ${n.reason || 'нужно расширение'}${n.hint ? ' (' + n.hint + ')' : ''}`).join('\n');
}
