// Core-side client for self-hosted local model nodes (Lightning Studio via tunnel and Render LOCAL_ONLY=1).
// Local models are unlimited: no quotas, no API keys. Nodes are kept awake by a light internal probe.
const SECRET = process.env.CORE_SECRET || '';

function nodeUrls() {
  return [...envNodeUrls(), ...runtimeFallbackUrls];
}

let runtimeFallbackUrls = [];
// Extra local nodes injected at runtime (e.g. Render LOCAL_ONLY fallback nodes woken by renderfallback.mjs).
// They are NOT written to LOCAL_NODES env and disappear on restart.
export function setFallbackNodeUrls(urls = []) {
  const next = [...new Set((Array.isArray(urls) ? urls : []).map((u) => String(u || '').trim().replace(/\/+$/, '')).filter(Boolean))];
  runtimeFallbackUrls = next;
  if (!next.length) {
    const envN = envNodeUrls().length;
    for (const k of [...cache.keys()]) {
      const idx = Number(String(k).replace(/^local/, ''));
      if (idx > envN) { cache.delete(k); degradedUntil.delete(k); }
    }
  }
  return runtimeFallbackUrls.length;
}

export function envNodeUrls() {
  return String(process.env.LOCAL_NODES || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
}

export function fallbackNodeUrls() { return runtimeFallbackUrls; }

const cache = new Map(); // provider -> { ok, ready, model, label, phase, error, at, ms, url }
// Smart-first order for local models in the chain (Qwen4 main, Qwen3.8-27B first reserve, then small reserves).
const SMART_ORDER = ['qwen4-35b-a3b', 'qwen3.8-27b', 'qwen3.5-9b', 'qwen3-0.6b', 'qwen2.5-0.5b', 'qwen2.5-coder-0.5b', 'gemma-3-270m', 'lfm2-350m', 'smollm2-360m', 'smollm2-135m'];
export function isQwen4Model(model, label) {
  const s = `${model || ''} ${label || ''}`.toLowerCase();
  return /qwen4/.test(s) && /35b/.test(s);
}
export function smartRank(model) {
  const i = SMART_ORDER.findIndex((m) => String(model || '').toLowerCase().includes(m));
  return i < 0 ? 50 : i;
}
// Slow CPU-only nodes (e.g. local12 on Lightning) need a longer completion timeout and
// a smaller prompt/output budget; every other local node keeps the fast defaults.
function slowProviders() {
  return new Set(String(process.env.LOCAL_SLOW_NODES || 'local12').split(',').map((s) => s.trim()).filter(Boolean));
}
export const MODEL_SLOW_RE = /(?:^|[^0-9])(27b|32b|35b|70b|72b)(?:[^0-9]|$)/i;
export function isSlowProvider(provider) {
  if (slowProviders().has(String(provider || ''))) return true;
  const st = cache.get(provider);
  const model = st && st.model ? String(st.model) : '';
  if (isQwen4Model(model, st && st.label)) return false;
  return !!(st && model && MODEL_SLOW_RE.test(model));
}
const degradedUntil = new Map();
let started = false;
let probing = null;
let lastProbeAt = 0;
let lastProbe = { at: 0, nodes: [] };

function providerFor(index) { return 'local' + (index + 1); }

export function localNodeList() {
  return nodeUrls().map((url, i) => ({ provider: providerFor(i), url }));
}

async function probeOne(idx, url) {
  const provider = providerFor(idx);
  const t0 = Date.now();
  try {
    const r = await fetch(url + '/health', { signal: AbortSignal.timeout(Number(process.env.LOCAL_PROBE_TIMEOUT_MS || 45000)) });
    const j = await r.json().catch(() => ({}));
    const st = {
      provider, url, ms: Date.now() - t0, at: Date.now(),
      ok: !!r.ok && j.ok !== false,
      ready: !!j.ready,
      model: j.model || j.key || null,
      label: j.label || j.modelLabel || null,
      phase: j.phase || (j.ready ? 'ready' : 'starting'),
      error: j.error || null,
    };
    cache.set(provider, st);
    if (st.ok && st.ready) degradedUntil.delete(provider);
    return st;
  } catch (e) {
    const st = { provider, url, ms: Date.now() - t0, at: Date.now(), ok: false, ready: false, model: null, label: null, phase: 'offline', error: String(e.message || e).slice(0, 160) };
    cache.set(provider, st);
    return st;
  }
}

export async function probeLocalNodes({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - lastProbeAt < Number(process.env.LOCAL_PROBE_MIN_MS || 60_000) && cache.size) return localStatus();
  if (probing) return probing;
  lastProbeAt = now;
  const list = localNodeList();
  probing = (async () => {
    const nodes = await Promise.all(list.map((n, i) => probeOne(i, n.url)));
    lastProbe = { at: Date.now(), nodes };
    return localStatus();
  })();
  try { return await probing; } finally { probing = null; }
}

export function localBootstrap() {
  if (started || !nodeUrls().length) return;
  started = true;
  probeLocalNodes({ force: true }).catch(() => {});
  // Light keep-alive probe: keeps free Render nodes awake and refreshes readiness.
  const t = setInterval(() => {
    if (probing) return;
    probeLocalNodes({ force: true }).catch(() => {});
  }, Math.max(45_000, Number(process.env.LOCAL_PROBE_MIN_MS || 60_000)));
  if (t.unref) t.unref();
}

export function localStatus() {
  const nodes = localNodeList().map((n) => {
    const st = cache.get(n.provider) || { provider: n.provider, url: n.url, ok: false, ready: false, phase: 'unknown' };
    return { ...st };
  });
  return { at: lastProbe.at || 0, nodes, ready: nodes.filter((n) => n.ready).length };
}

export function localProviderReady(provider) {
  if ((degradedUntil.get(provider) || 0) > Date.now()) return false;
  const st = cache.get(provider);
  return !!(st && st.ok && st.ready);
}

// Entries added to the model chain (provider local1, local2, ...). Unlimited, no key needed.
export function localEntries() {
  const out = [];
  for (const n of localNodeList()) {
    if ((degradedUntil.get(n.provider) || 0) > Date.now()) continue;
    const st = cache.get(n.provider);
    if (!st || !st.ok || !st.ready) continue;
    const model = st.model || 'local-model';
    out.push({ provider: n.provider, model, key: `${n.provider}:${model}`, local: true });
  }
  // The smartest local model (Qwen4-35B-A3B) is the primary local model; smaller locals are reserve.
  out.sort((a, b) => smartRank(a.model) - smartRank(b.model));
  return out;
}

function fitPrompt(system, user, capOverride, { split = false, keepSystem = false } = {}) {
  const cap = Math.max(600, Number(capOverride || process.env.LOCAL_MAX_PROMPT_CHARS || 3600));
  let sys = String(system || '');
  let usr = String(user || '');
  if (sys.length + usr.length > cap) {
    // Qwen4 keeps the full system prompt (rules + JSON protocol); the context is trimmed instead.
    const sysCap = Math.min(sys.length, Math.max(300, keepSystem ? Math.floor(cap * 0.8) : Math.floor(cap * (split ? 0.62 : 0.55))));
    sys = sys.length > sysCap ? sys.slice(0, sysCap) : sys;
    const usrCap = Math.max(200, cap - sys.length);
    if (usr.length > usrCap) {
      if (split) {
        const headLen = Math.floor(usrCap * 0.42);
        const tailLen = Math.max(200, usrCap - headLen);
        usr = usr.slice(0, headLen) + '\n…[середина контекста опущена]…\n' + usr.slice(-tailLen);
      } else {
        usr = usr.slice(-usrCap);
      }
    }
  }
  return { system: sys, user: usr };
}

export async function localCall(provider, model, system, user, opts = {}) {
  if ((degradedUntil.get(provider) || 0) > Date.now()) return { ok: false, status: 0, error: `local node ${provider} upstream down (degraded)` };
  const st = cache.get(provider);
  if (!st || !st.ok) return { ok: false, status: 0, error: `local node ${provider} is offline` };
  if (!st.ready) return { ok: false, status: 503, error: `local node ${provider} not ready (${st.phase || 'starting'})` };
  const mname = String(model || st.model || '');
  const q4 = isQwen4Model(mname, st && st.label);
  const slow = !q4 && isSlowProvider(provider);
  const q38 = /qwen3\.8-27b/i.test(mname);
  const promptCap = q4 ? Number(process.env.LOCAL_QWEN4_PROMPT_CHARS || 24000) : (slow ? Number(process.env.LOCAL_SLOW_PROMPT_CHARS || 480) : null);
  const p = fitPrompt(system, user, promptCap, { split: q4, keepSystem: q4 });
  const maxTokCap = q4 ? Number(process.env.LOCAL_QWEN4_MAX_TOKENS || 500) : (q38 ? Number(process.env.LOCAL_Q38_MAX_TOKENS || 120) : (slow ? Number(process.env.LOCAL_SLOW_MAX_TOKENS || 40) : Number(process.env.LOCAL_MAX_TOKENS || 220)));
  const maxTokens = Math.max(24, Math.min(Number(opts.maxTokens) || maxTokCap, maxTokCap));
  const temperature = Number.isFinite(Number(opts.temperature)) ? Math.max(0, Math.min(1.2, Number(opts.temperature))) : 0.3;
  const sysSlice = q4 ? 31000 : (slow ? 800 : 1900);
  const body = {
    model: model || st.model || 'local',
    messages: [
      { role: 'system', content: (p.system + '\nОтвечай строго одним валидным JSON-объектом без Markdown и лишнего текста.').slice(0, sysSlice) },
      { role: 'user', content: p.user },
    ],
    max_tokens: maxTokens,
    temperature,
    stream: false,
  };
  if (/qwen3/i.test(mname)) body.chat_template_kwargs = { enable_thinking: false };
  const baseTimeout = Number(opts.timeoutMs || process.env.LOCAL_TIMEOUT_MS || 90000);
  const timeoutMs = q4 ? Math.max(baseTimeout, Number(process.env.LOCAL_QWEN4_TIMEOUT_MS || 900000)) : (slow ? Math.max(baseTimeout, Number(process.env.LOCAL_SLOW_TIMEOUT_MS || 600000)) : baseTimeout);
  const t0 = Date.now();
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal;
    const r = await fetch(st.url + '/local/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(SECRET ? { authorization: `Bearer ${SECRET}` } : {}) },
      body: JSON.stringify(body),
      signal,
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || (j && (j.ok === false || j.error))) {
      const msg = (j && (j.error && (j.error.message || j.error) || j.message || j.error)) || `HTTP ${r.status}`;
      const status = r.ok ? 502 : r.status;
      return { ok: false, status, error: `local ${provider}: ${String(msg).slice(0, 240)}`, ms: Date.now() - t0 };
    }
    const msg = j && j.choices && j.choices[0] && j.choices[0].message || {};
    const content = String(msg.content || msg.reasoning_content || '');
    return { ok: true, status: 200, content, usage: j && j.usage || null, timings: j && j.timings || null, provider, model: model || st.model, ms: Date.now() - t0 };
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/ECONNREFUSED|connection refused|failed to fetch|fetch failed/i.test(msg)) {
      degradedUntil.set(provider, Date.now() + 10 * 60_000);
      if (st) { st.ready = false; st.phase = 'upstream-down'; }
    }
    return { ok: false, status: 0, error: `local ${provider}: ${msg.slice(0, 200)}`, ms: Date.now() - t0 };
  }
}
