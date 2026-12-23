// Multi-account / multi-key pools for free LLM providers (quota rotation) + pluggable extra free providers.
// Sources: existing env vars (single or comma-separated lists), *_API_KEYS env lists, and Cloudflare KV
// (keys:<provider>, providers:extra) so the core can register newly created free accounts without redeploy.
import crypto from 'node:crypto';
import { kvGet, kvPutDetailed } from './workerapi.mjs';

export const KNOWN_PROVIDERS = ['gemini', 'groq', 'cerebras', 'openrouter', 'cohere', 'cloudflare', 'github'];
const pools = new Map();   // provider -> cred[]
let extras = [];           // [{name, baseUrl, models, note, addedAt, free}]
let loadedAt = 0;
let loading = null;
let lastError = null;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const idFor = (provider, material) => `${provider}#${sha(material).slice(0, 8)}`;
const splitList = (v) => String(v || '').split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);

function envSingle(name) {
  return String(process.env[name] || '').trim();
}
function envListPair(plural, singular) {
  const a = splitList(process.env[plural]);
  if (a.length) return a;
  return splitList(envSingle(singular));
}

function envCreds(provider) {
  const out = [];
  const add = (key, labelExtra = '') => {
    key = String(key || '').trim();
    if (!key || out.some((c) => c.key === key)) return;
    const id = idFor(provider, key);
    out.push({ id, provider, key, label: `${provider}:${labelExtra}${id.slice(id.indexOf('#') + 1)}`, source: 'env' });
  };
  if (provider === 'cloudflare') {
    const tokens = envListPair('CF_WORKERS_AI_TOKENS', 'CF_WORKERS_AI_TOKEN');
    const accounts = envListPair('CF_ACCOUNT_IDS', 'CF_ACCOUNT_ID');
    tokens.forEach((tok, i) => {
      const accountId = accounts[i] || accounts[0] || '';
      if (!accountId) return;
      const id = idFor(provider, `${tok}|${accountId}`);
      if (out.some((c) => c.id === id)) return;
      out.push({ id, provider, key: tok, accountId, label: `cf:${id.slice(id.indexOf('#') + 1)}`, source: 'env' });
    });
    return out;
  }
  if (provider === 'github') {
    // GitHub Models free tier uses the existing GitHub token (models:read); no new account needed.
    for (const k of splitList(process.env.GITHUB_MODELS_TOKENS || process.env.GITHUB_MODELS_TOKEN || '')) add(k);
    for (const k of splitList(process.env.GITHUB_TOKEN || '')) add(k);
    return out;
  }
  const names = {
    gemini: ['GEMINI_API_KEYS', 'GEMINI_API_KEY'],
    groq: ['GROQ_API_KEYS', 'GROQ_API_KEY'],
    cerebras: ['CEREBRAS_API_KEYS', 'CEREBRAS_API_KEY'],
    openrouter: ['OPENROUTER_API_KEYS', 'OPENROUTER_API_KEY'],
    cohere: ['COHERE_API_KEYS', 'COHERE_API_KEY'],
  };
  const pair = names[provider];
  if (!pair) return out;
  for (const k of envListPair(pair[0], pair[1])) add(k);
  return out;
}

function parseKvEntries(raw, provider) {
  const out = [];
  if (!raw) return out;
  let j = null;
  try { j = JSON.parse(raw); } catch { return out; }
  const list = Array.isArray(j) ? j : (Array.isArray(j && j.keys) ? j.keys : []);
  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') {
      if (provider === 'cloudflare') continue; // needs accountId
      const id = idFor(provider, item);
      out.push({ id, provider, key: item, label: `${provider}:kv:${id.slice(id.indexOf('#') + 1)}`, source: 'kv' });
      continue;
    }
    if (typeof item !== 'object') continue;
    if (provider === 'cloudflare') {
      const key = String(item.token || item.key || '').trim();
      const accountId = String(item.accountId || item.account || '').trim();
      if (!key || !accountId) continue;
      const id = idFor(provider, `${key}|${accountId}`);
      out.push({ id, provider, key, accountId, label: String(item.label || `cf:${id.slice(id.indexOf('#') + 1)}`), source: 'kv' });
    } else {
      const key = String(item.key || item.token || '').trim();
      if (!key) continue;
      const id = idFor(provider, key);
      out.push({ id, provider, key, label: String(item.label || `${provider}:kv:${id.slice(id.indexOf('#') + 1)}`), source: 'kv' });
    }
  }
  return out;
}

function parseExtraProviders(raw) {
  if (!raw) return [];
  let j = null; try { j = JSON.parse(raw); } catch { return []; }
  const list = Array.isArray(j) ? j : (Array.isArray(j && j.providers) ? j.providers : []);
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const name = String(p.name || '').trim().toLowerCase();
    const baseUrl = String(p.baseUrl || '').trim();
    const models = Array.isArray(p.models) ? p.models.map((m) => String(m || '').trim()).filter(Boolean).slice(0, 60) : [];
    if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(name) || !/^https:\/\//i.test(baseUrl) || !models.length) continue;
    if (KNOWN_PROVIDERS.includes(name)) continue;
    out.push({ name, baseUrl, models, free: p.free === true, note: String(p.note || '').slice(0, 200), addedAt: p.addedAt || null });
  }
  return out;
}

function mergePools(kvByProvider, kvExtras) {
  const next = new Map();
  for (const p of KNOWN_PROVIDERS) {
    const list = [...envCreds(p)];
    for (const c of kvByProvider.get(p) || []) {
      if (!list.some((x) => x.id === c.id)) list.push(c);
    }
    next.set(p, list);
  }
  for (const ex of kvExtras) {
    const list = [...(kvByProvider.get(ex.name) || [])];
    // extra provider credentials come from KV only
    next.set(ex.name, list);
  }
  // drop extras that disappeared
  for (const p of [...pools.keys()]) if (!next.has(p)) pools.delete(p);
  for (const [p, list] of next) pools.set(p, list);
  extras = kvExtras;
  loadedAt = Date.now();
}

export async function refreshKeyPools({ force = false, maxAgeMs = 5 * 60_000 } = {}) {
  if (!force && Date.now() - loadedAt < maxAgeMs) return brief();
  if (loading) return loading;
  loading = (async () => {
    try {
      const entries = new Map();
      for (const p of KNOWN_PROVIDERS) {
        try { entries.set(p, parseKvEntries(await kvGet('keys:' + p), p)); } catch { entries.set(p, []); }
      }
      let kvExtras = [];
      try { kvExtras = parseExtraProviders(await kvGet('providers:extra')); } catch {}
      // Extra providers' credentials (best-effort; no keys => provider simply absent from chain).
      for (const ex of kvExtras) {
        try { entries.set(ex.name, parseKvEntries(await kvGet('keys:' + ex.name), ex.name)); } catch { entries.set(ex.name, []); }
      }
      mergePools(entries, kvExtras);
      lastError = null;
    } catch (e) {
      lastError = String((e && e.message) || e).slice(0, 200);
    }
    return brief();
  })().finally(() => { loading = null; });
  return loading;
}

export function keysOf(provider) {
  const list = pools.get(provider) || [];
  return list.filter((c) => c && c.key && (provider !== 'cloudflare' || c.accountId));
}
// LRU-balanced credential order: least recently used free key is tried first, so load spreads
// across all free accounts and one key's quota is not burned before the others are touched.
const lastUse = new Map();
export function markUse(id) { if (id) lastUse.set(String(id), Date.now()); }
export function keysBalanced(provider) {
  return keysOf(provider)
    .map((c, i) => ({ c, i, t: lastUse.get(c.id) || 0 }))
    .sort((a, b) => (a.t - b.t) || (a.i - b.i))
    .map((x) => x.c);
}
export function keysInfo(provider) {
  return keysBalanced(provider).map((c) => ({ id: c.id, source: c.source, lastUse: lastUse.get(c.id) || null }));
}
export function has(provider) { return keysOf(provider).length > 0; }
export function extraProviders() { return extras.filter((e) => e.free === true); }
export function getExtraProvider(name) { return extras.find((e) => e.name === name && e.free === true) || null; }

export function brief() {
  const poolsCount = {};
  for (const p of KNOWN_PROVIDERS) poolsCount[p] = keysOf(p).length;
  for (const ex of extras) poolsCount[ex.name] = keysOf(ex.name).length;
  return {
    loadedAt: loadedAt ? new Date(loadedAt).toISOString() : null,
    error: lastError,
    pools: poolsCount,
    extras: extras.map((e) => ({ name: e.name, baseUrl: e.baseUrl, models: e.models.length, free: e.free, note: e.note })),
  };
}

export function findCredential(provider, key, accountId = '') {
  return keysOf(provider).find((c) => c.key === key && (provider !== 'cloudflare' || c.accountId === accountId)) || null;
}

// Persist a validated credential into KV so it survives restarts and joins the pool immediately.
export async function addCredential(provider, { key, accountId = '', label = '' } = {}) {
  provider = String(provider || '').trim().toLowerCase();
  key = String(key || '').trim();
  accountId = String(accountId || '').trim();
  if (!key) return { ok: false, error: 'empty key' };
  if (!KNOWN_PROVIDERS.includes(provider) && !extras.some((e) => e.name === provider)) {
    return { ok: false, error: `unknown provider ${provider} (сначала provision add_provider)` };
  }
  if (provider === 'cloudflare' && !accountId) return { ok: false, error: 'cloudflare: нужен accountId' };
  const material = provider === 'cloudflare' ? `${key}|${accountId}` : key;
  const id = idFor(provider, material);
  if (findCredential(provider, key, accountId)) return { ok: true, already: true, id, provider };
  const kvKey = 'keys:' + provider;
  let existing = [];
  try {
    const raw = await kvGet(kvKey);
    if (raw) { const j = JSON.parse(raw); existing = Array.isArray(j) ? j : (Array.isArray(j && j.keys) ? j.keys : []); }
  } catch { existing = []; }
  if (!Array.isArray(existing)) existing = [];
  const entry = provider === 'cloudflare'
    ? { token: key, accountId, label: label || id.slice(id.indexOf('#') + 1), addedAt: new Date().toISOString(), source: 'provision' }
    : { key, label: label || id.slice(id.indexOf('#') + 1), addedAt: new Date().toISOString(), source: 'provision' };
  existing.push(entry);
  const put = await kvPutDetailed(kvKey, JSON.stringify(existing));
  if (!put.ok) return { ok: false, error: `KV write failed: ${put.error || put.status}` };
  await refreshKeyPools({ force: true });
  return { ok: true, id, provider, poolSize: keysOf(provider).length };
}

// Register an extra free OpenAI-compatible provider (models + base URL) in KV; keys go to keys:<name>.
export async function addExtraProvider({ name, baseUrl, models, note = '', free = false } = {}) {
  name = String(name || '').trim().toLowerCase();
  baseUrl = String(baseUrl || '').trim();
  const list = Array.isArray(models) ? models.map((m) => String(m || '').trim()).filter(Boolean) : [];
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(name)) return { ok: false, error: 'name: 2-32 символа [a-z0-9_-]' };
  if (KNOWN_PROVIDERS.includes(name)) return { ok: false, error: 'это имя уже занято известным провайдером' };
  if (!/^https:\/\//i.test(baseUrl)) return { ok: false, error: 'baseUrl должен быть https:// (полный URL .../chat/completions)' };
  if (!list.length) return { ok: false, error: 'нужен непустой список models' };
  if (free !== true) return { ok: false, error: 'разрешены только бесплатные провайдеры: укажи free:true и модели бесплатного тарифа' };
  let existing = [];
  try {
    const raw = await kvGet('providers:extra');
    if (raw) { const j = JSON.parse(raw); existing = Array.isArray(j) ? j : (Array.isArray(j && j.providers) ? j.providers : []); }
  } catch { existing = []; }
  if (!Array.isArray(existing)) existing = [];
  existing = existing.filter((p) => p && p.name !== name);
  existing.push({ name, baseUrl, models: list.slice(0, 60), free: true, note: String(note || '').slice(0, 200), addedAt: new Date().toISOString() });
  const put = await kvPutDetailed('providers:extra', JSON.stringify(existing));
  if (!put.ok) return { ok: false, error: `KV write failed: ${put.error || put.status}` };
  await refreshKeyPools({ force: true });
  return { ok: true, provider: name, models: list.length };
}
