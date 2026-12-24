import { config } from './config.mjs';
import { readJson } from './fsutil.mjs';
import * as keypool from './keypool.mjs';
import { recordLimit, enqueueNeed } from './limits.mjs';
import { localEntries, localProviderReady, localCall, localStatus, localBootstrap, isSlowProvider, smartRank } from './localnodes.mjs';

const modelBackoff = new Map();
const keyBackoff = new Map();   // credential+model cooldown (per-model rate limits)
const credBackoff = new Map();  // credential-wide cooldown (account quota / revoked key)
let lastError = '';

function tfetch(url, opts = {}, ms = 25000) {
  return fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
}

function envList(name) {
  return String(process.env[name] || '').split(',').map((s) => s.trim()).filter(Boolean);
}

const OPENROUTER_FREE = [
  'particle-ai/particle-1:free',
  'openrouter/free',
  'z-ai/glm-5.3:free',
  'prime-intellect/intellect-4:free',
  '~z-ai/glm-latest:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'scaledown/toolcall:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'recursive/flint-v1.1:free',
  '~recursive/flint-latest:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'nvidia/nemotron-3.5-lightning:free',
  'scaledown/toolcall-fast:free',
  'liquid/lfm-3-1.7b:free',
];
// Free-plan models only (prices/limits come from each provider's free tier; no billed models here).
const GEMINI_FLASH = [
  'gemini-4-hydrogen',
  'gemini-4-helium',
  'gemini-3-flash-preview',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
];
const CEREBRAS_FREE = ['qwen-3.8-27b', 'gpt-oss-120b', 'inkling-2-small'];
const GROQ_FREE = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'allam-2-7b'];
// Cloudflare Workers AI models confirmed available on the Workers Free plan.
const CLOUDFLARE_FREE = [
  '@cf/openai/gpt-oss-120b',
  '@cf/qwen/qwen3.8-27b',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/zai-org/glm-4.7-flash',
  '@cf/aisingapore/gemma-sea-lion-v4-27b-it',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/qwen/qwen2.5-coder-32b-instruct',
  '@cf/meta/llama-3.1-8b-instruct',
];
// Cohere trial key workspace models (command family, no billed models).
// GitHub Models free tier (rate-limited per token; models:read scope on the GitHub token).
const GITHUB_FREE = [
  'openai/gpt-4o-mini',
  'openai/gpt-4.1-mini',
  'meta/llama-3.3-70b-instruct',
];
const COHERE_FREE = [
  'command-a-reasoning-08-2025',
  'command-a-03-2025',
  'command-r-plus-08-2024',
  'command-r7b-12-2024',
  'c4ai-aya-expanse-32b',
];

// New OpenRouter :free models discovered from the live catalog (auto-extends the pool).
let orDiscovered = [];
let orCheckedAt = 0;
let catalogInfo = { at: null, openrouterFree: [], discovered: [], error: null };

export async function refreshModelCatalog({ force = false } = {}) {
  if (!config.openrouterKey) return catalogInfo;
  if (!force && Date.now() - orCheckedAt < 6 * 3600_000) return catalogInfo;
  orCheckedAt = Date.now();
  try {
    const r = await tfetch('https://openrouter.ai/api/v1/models', {}, 20000);
    const j = await r.json();
    const list = Array.isArray(j && j.data) ? j.data : [];
    const ids = list
      .filter((m) => {
        const p = (m && m.pricing) || {};
        if (Number(p.prompt) !== 0 || Number(p.completion) !== 0) return false;
        const id = String((m && m.id) || '');
        if (!id.endsWith(':free')) return false;
        if (/lyria|audio|image|video|embed|rerank|whisper|tts|vision/i.test(id)) return false;
        const mod = ((m && m.architecture && m.architecture.modality) || (m && m.modality) || '').toLowerCase();
        if (mod && !/^text[+>]/.test(mod)) return false;
        if (/image|audio|video/.test(mod.split('->')[1] || '')) return false;
        return Number(m.context_length || 0) >= 32768;
      })
      .map((m) => m.id)
      .sort();
    orDiscovered = ids;
    catalogInfo = { at: new Date().toISOString(), openrouterFree: ids.length, discovered: ids.filter((id) => !OPENROUTER_FREE.includes(id)), error: null };
  } catch (e) {
    catalogInfo = { ...catalogInfo, at: new Date().toISOString(), error: String((e && e.message) || e).slice(0, 160) };
  }
  return catalogInfo;
}

export function catalogStatus() {
  return catalogInfo;
}

function buildChain(task = 'agent') {
  const entries = [];
  const seen = new Set();
  const add = (provider, model) => {
    if (!model) return;
    const key = `${provider}:${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ provider, model, key });
  };
  // Explicit chain override: LLM_CHAIN="gemini:gemini-4-hydrogen,cerebras:qwen-3.8-27b,..."
  const explicit = envList('LLM_CHAIN');
  if (explicit.length) {
    for (const item of explicit) {
      const i = item.indexOf(':');
      if (i > 0) add(item.slice(0, i), item.slice(i + 1));
    }
    return entries.filter((e) => providerReady(e.provider));
  }
  const env = (name, dflt) => { const v = envList(name); return v.length ? v : dflt; };
  const g = env('GEMINI_MODELS', GEMINI_FLASH);
  const c = env('CEREBRAS_MODELS', CEREBRAS_FREE);
  const o = env('OPENROUTER_MODELS', OPENROUTER_FREE);
  const q = env('GROQ_MODELS', GROQ_FREE);
  const cf = env('CLOUDFLARE_MODELS', CLOUDFLARE_FREE);
  const co = env('COHERE_MODELS', COHERE_FREE);
  const gh = env('GITHUB_MODELS', GITHUB_FREE);
  const gemPreferred = g[0] || 'gemini-4-hydrogen';
  const order = [];
  if (task === 'quick') {
    // Fast/free first for short helper calls; heavy reasoning models remain as fallbacks.
    order.push(
      ['gemini', 'gemini-flash-lite-latest'], ['gemini', 'gemini-3.5-flash-lite'],
      ['cloudflare', cf[3]], ['cloudflare', cf[9]], ['cerebras', c[2]], ['cohere', co[3]],
      ['groq', q[2]], ['gemini', 'gemini-3-flash-preview'],
    );
  }
  order.push(['gemini', gemPreferred]);
  order.push(['gemini', 'gemini-4-helium']);
  if (task === 'reflect') {
    order.push(['gemini', 'gemini-3-flash-preview']);
    order.push(['cohere', co[0]]);
    order.push(['cloudflare', cf[0]]);
    order.push(['cloudflare', cf[4]]);
    order.push(['cerebras', c[0]]);
    order.push(['gemini', 'gemini-flash-lite-latest']);
    order.push(['gemini', 'gemini-3.5-flash-lite']);
    order.push(['cloudflare', cf[1]]);
    order.push(['cohere', co[1]]);
    order.push(['cerebras', c[1]]);
    order.push(['cerebras', c[2]]);
  } else {
    order.push(['cerebras', c[0]]);
    order.push(['gemini', 'gemini-3-flash-preview']);
    order.push(['cloudflare', cf[0]]);
    order.push(['cloudflare', cf[1]]);
    order.push(['cohere', co[0]]);
    order.push(['gemini', 'gemini-flash-lite-latest']);
    order.push(['gemini', 'gemini-3.5-flash-lite']);
    order.push(['cloudflare', cf[4]]);
    order.push(['cohere', co[1]]);
    order.push(['cerebras', c[1]]);
    order.push(['cloudflare', cf[2]]);
  }
  order.push(
    ['gemini', 'gemini-3.8-flash'], ['gemini', 'gemini-3.7-flash'], ['gemini', 'gemini-3.5-flash'],
    ['gemini', 'gemini-3.1-flash-lite'], ['gemini', 'gemini-3.1-flash-lite-preview'],
    ['cloudflare', cf[5]], ['cloudflare', cf[6]], ['cloudflare', cf[7]],
    ['cerebras', c[2]], ['cloudflare', cf[8]], ['cohere', co[2]], ['cohere', co[3]], ['cohere', co[4]],
    ['cloudflare', cf[9]],
  );
  for (const m of o) order.push(['openrouter', m]);
  for (const m of orDiscovered) if (!o.includes(m)) order.push(['openrouter', m]);
  for (const m of q) order.push(['groq', m]);
  for (const m of gh) order.push(['github', m]);
  for (const [p, m] of order) add(p, m);
  // Keep any env-provided extras at the tail.
  for (const m of g) add('gemini', m);
  for (const m of c) add('cerebras', m);
  for (const m of cf) add('cloudflare', m);
  for (const m of co) add('cohere', m);
  for (const m of o) add('openrouter', m);
  for (const m of orDiscovered) add('openrouter', m);
  for (const m of q) add('groq', m);
  for (const m of gh) add('github', m);
  // Pluggable extra free OpenAI-compatible providers registered at runtime (KV providers:extra).
  for (const ex of keypool.extraProviders()) for (const m of ex.models) add(ex.name, m);
  // Self-hosted local models (llama.cpp nodes): unlimited, no quota — added to every chain.
  for (const e of localEntries()) add(e.provider, e.model);
  return entries.filter((e) => providerReady(e.provider));
}
function providerReady(p) {
  if (/^local\d+$/.test(String(p))) return localProviderReady(p);
  if (keypool.KNOWN_PROVIDERS.includes(p)) return keypool.has(p);
  const ex = keypool.getExtraProvider(p);
  return !!(ex && keypool.has(p));
}

function extractJson(text) {
  if (!text) return null;
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(t); } catch {}
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(t.slice(first, last + 1)); } catch {}
  }
  // Some reasoning models emit a final JSON block after prose; try each {...} block from the end.
  const starts = [];
  for (let i = 0; i < t.length; i++) if (t[i] === '{') starts.push(i);
  for (const st of starts.slice(-4)) {
    for (let en = t.length - 1; en > st; en--) {
      if (t[en] !== '}') continue;
      try { return JSON.parse(t.slice(st, en + 1)); } catch {}
      break;
    }
  }
  return null;
}

async function geminiJson(model, system, user, { maxTokens = 4096, temperature = 0.4, schema = null } = {}, cred = null) {
  const key = cred && cred.key;
  if (!key) return { ok: false, status: 0, error: 'gemini key is not set' };
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { temperature, maxOutputTokens: maxTokens, responseMimeType: 'application/json', ...(schema ? { responseSchema: schema } : {}) },
  };
  let r;
  try {
    r = await tfetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch (e) { return { ok: false, status: 0, error: `network: ${e.message}` }; }
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) return { ok: false, status: r.status, error: (j && j.error && j.error.message) || `HTTP ${r.status}` };
  const text = (j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || []).map((p) => p.text || '').join('');
  const data = extractJson(text);
  if (!data) return { ok: false, status: r.status, error: 'unparseable JSON from Gemini', raw: text.slice(0, 300) };
  return { ok: true, data, provider: 'gemini', model, usage: j.usageMetadata || null };
}

async function openaiCompat(provider, model, system, user, { maxTokens = 4096, temperature = 0.4, schema = null } = {}, cred = null) {
  const endpoints = {
    cerebras: { url: 'https://api.cerebras.ai/v1/chat/completions' },
    groq: { url: 'https://api.groq.com/openai/v1/chat/completions' },
    openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions' },
    github: { url: 'https://models.github.ai/inference/chat/completions' },
  };
  let ep = endpoints[provider];
  if (!ep) {
    const ex = keypool.getExtraProvider(provider);
    if (ex) ep = { url: ex.baseUrl };
  }
  const epKey = cred && cred.key;
  if (!ep || !epKey) return { ok: false, status: 0, error: `${provider} key is not set` };
  const mkBody = (withFormat) => ({
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    temperature,
    max_tokens: maxTokens,
    ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
  });
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${epKey}` };
  if (provider === 'openrouter') { headers['HTTP-Referer'] = 'https://andymoro.surge.sh'; headers['X-Title'] = 'Anti Social Core'; }
  const doFetch = async (withFormat) => {
    try {
      const r = await tfetch(ep.url, { method: 'POST', headers, body: JSON.stringify(mkBody(withFormat)) });
      let j = null; try { j = await r.json(); } catch {}
      return { r, j };
    } catch (e) { return { r: null, j: null, netErr: String(e.message || e) }; }
  };
  let { r, j, netErr } = await doFetch(true);
  if (netErr) return { ok: false, status: 0, error: `network: ${netErr}` };
  // Some models reject response_format; retry once without it.
  if (!r.ok && (r.status === 400 || r.status === 422) && /response_format|json_object|response format/i.test(JSON.stringify(j || ''))) {
    ({ r, j, netErr } = await doFetch(false));
    if (netErr) return { ok: false, status: 0, error: `network: ${netErr}` };
  }
  if (!r.ok) {
    const msg = (j && (j.error && (j.error.message || JSON.stringify(j.error)) || j.message)) || `HTTP ${r.status}`;
    return { ok: false, status: r.status, error: String(msg).slice(0, 400) };
  }
  const msg = j && j.choices && j.choices[0] && j.choices[0].message || {};
  const finish = j && j.choices && j.choices[0] ? j.choices[0].finish_reason : null;
  let content = msg.content || '';
  let data = extractJson(content);
  if (!data && (finish === 'length' || msg.reasoning)) {
    // Reasoning models sometimes put the JSON in reasoning or truncate content; try both.
    data = extractJson(msg.reasoning || '') || data;
  }
  if (!data) return { ok: false, status: r.status, error: `unparseable JSON from ${provider}${finish ? ' (' + finish + ')' : ''}`, raw: String(content || msg.reasoning || '').slice(0, 300) };
  return { ok: true, data, provider, model, usage: j.usage || null };
}

// Cohere v2/chat (trial free workspace models). Response content is an array of blocks.
async function cohereJson(model, system, user, { maxTokens = 4096, temperature = 0.4 } = {}, cred = null) {
  const key = cred && cred.key;
  if (!key) return { ok: false, status: 0, error: 'cohere key is not set' };
  const body = {
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    max_tokens: maxTokens,
    temperature,
  };
  let r;
  try {
    r = await tfetch('https://api.cohere.com/v2/chat', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body),
    }, 45000);
  } catch (e) { return { ok: false, status: 0, error: `network: ${e.message}` }; }
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) {
    const msg = (j && (j.message || (j.error && (j.error.message || JSON.stringify(j.error))))) || `HTTP ${r.status}`;
    return { ok: false, status: r.status, error: String(msg).slice(0, 400) };
  }
  const blocks = (j && j.message && Array.isArray(j.message.content)) ? j.message.content : [];
  const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
  const thought = blocks.filter((b) => b && (b.type === 'thinking' || b.thinking)).map((b) => b.thinking || b.text || '').join('\n');
  const data = extractJson(text) || (thought ? extractJson(thought) : null);
  if (!data) return { ok: false, status: r.status, error: `unparseable JSON from cohere (${(j && j.finish_reason) || 'no finish'})`, raw: String(text || thought || '').slice(0, 300) };
  return { ok: true, data, provider: 'cohere', model, usage: (j && j.usage) || null };
}

// Cloudflare Workers AI (Free plan models only; see CLOUDFLARE_FREE).
async function cloudflareJson(model, system, user, { maxTokens = 4096, temperature = 0.4 } = {}, cred = null) {
  const token = cred && cred.key;
  const accountId = cred && cred.accountId;
  if (!token || !accountId) return { ok: false, status: 0, error: 'cloudflare Workers AI token/account is not set' };
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
  const body = { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: maxTokens, temperature };
  let r;
  try {
    r = await tfetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) }, 45000);
  } catch (e) { return { ok: false, status: 0, error: `network: ${e.message}` }; }
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) {
    const msg = (j && j.errors && j.errors[0] && j.errors[0].message) || `HTTP ${r.status}`;
    return { ok: false, status: r.status, error: String(msg).slice(0, 400) };
  }
  const res = (j && j.result) || {};
  const choice = Array.isArray(res.choices) ? res.choices[0] : null;
  const msg = (choice && choice.message) || {};
  const finish = choice ? choice.finish_reason : null;
  let content = typeof res.response === 'string' ? res.response : (typeof msg.content === 'string' ? msg.content : '');
  const reasoning = msg.reasoning_content || msg.reasoning || '';
  let data = extractJson(content);
  if (!data && reasoning) data = extractJson(reasoning);
  if (!data && finish === 'length') data = extractJson(content) || extractJson(reasoning);
  if (!data) return { ok: false, status: r.status, error: `unparseable JSON from cloudflare${finish ? ' (' + finish + ')' : ''}`, raw: String(content || reasoning || '').slice(0, 300) };
  return { ok: true, data, provider: 'cloudflare', model, usage: res.usage || null };
}

// AI Horde (aihorde.net): free crowd-sourced inference, anonymous key "0000000000".
// Async job API: POST /generate/text/async -> poll /generate/text/status/<id>.
async function hordeJson(model, system, user, { maxTokens = 512, temperature = 0.4 } = {}, cred = null) {
  const key = (cred && cred.key) || '0000000000';
  const base = 'https://aihorde.net/api/v2';
  const clientAgent = 'antisocial-core:0.3.0:render';
  const maxLen = Math.max(64, Math.min(1024, Math.round(Number(maxTokens) || 512)));
  const prompt = `${system}\n\n${user}\n\nВерни только валидный JSON без пояснений и без Markdown.`;
  let r;
  try {
    r = await tfetch(`${base}/generate/text/async`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: key, 'Client-Agent': clientAgent, accept: 'application/json' },
      body: JSON.stringify({ prompt, params: { max_length: maxLen, max_context_length: 8192, temperature, top_p: 0.9, rep_pen: 1.05, stop_sequence: [] }, models: [model], n: 1, trusted_workers: false, slow_workers: true }),
    }, 25000);
  } catch (e) { return { ok: false, status: 0, error: `network: ${e.message}` }; }
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) {
    const msg = (j && (j.message || (j.error && (j.error.message || JSON.stringify(j.error))) || JSON.stringify(j))) || `HTTP ${r.status}`;
    return { ok: false, status: r.status, error: `aihorde: ${String(msg).slice(0, 300)}` };
  }
  const id = j && j.id;
  if (!id) return { ok: false, status: r.status, error: `aihorde: no job id`, raw: JSON.stringify(j || {}).slice(0, 200) };
  const deadline = Date.now() + 45000;
  let fault = '';
  while (Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 2500));
    let s;
    try {
      s = await tfetch(`${base}/generate/text/status/${id}`, { headers: { apikey: key, 'Client-Agent': clientAgent, accept: 'application/json' } }, 15000);
    } catch (e) { fault = String(e.message || e); continue; }
    let sj = null; try { sj = await s.json(); } catch {}
    if (!s.ok) { fault = `status HTTP ${s.status}`; continue; }
    if (sj && sj.faulted) { fault = String(sj.faulted); break; }
    const gen = sj && Array.isArray(sj.generations) && sj.generations[0];
    if (sj && sj.done && gen) {
      const content = String(gen.text || '');
      const data = extractJson(content);
      if (!data) return { ok: false, status: 200, error: 'unparseable JSON from aihorde', raw: content.slice(0, 300) };
      return { ok: true, data, provider: 'aihorde', model, usage: null };
    }
    if (sj && sj.is_possible === false) { fault = 'no worker for model'; break; }
  }
  return { ok: false, status: 503, error: `aihorde: ${fault || 'queue timeout'}` };
}

async function callProvider(entry, system, user, opts = {}, cred = null) {
  if (entry.provider === 'gemini') return geminiJson(entry.model, system, user, opts, cred);
  if (entry.provider === 'cohere') return cohereJson(entry.model, system, user, opts, cred);
  if (entry.provider === 'cloudflare') return cloudflareJson(entry.model, system, user, opts, cred);
  if (entry.provider === 'aihorde') return hordeJson(entry.model, system, user, opts, cred);
  return openaiCompat(entry.provider, entry.model, system, user, opts, cred);
}

function quotaMs(err) {
  if (/per[- ]?day|daily|per day/i.test(err)) return 6 * 3600_000;
  if (/quota|neurons|free allocation|resource exhausted|credit/i.test(err)) return 15 * 60_000;
  return 90_000;
}

// True when at least one model of the provider still has a live credential (no cooldown).
function providerHasAliveModel(provider, now) {
  const models = buildChain('agent').filter((e) => e.provider === provider).map((e) => e.model);
  if (!models.length) return false;
  const creds = keypool.keysOf(provider);
  if (!creds.length) return false;
  return models.some((m) => creds.some((c) =>
    (credBackoff.get(c.id) || 0) <= now &&
    (keyBackoff.get(`${c.id}:${m}`) || 0) <= now &&
    (modelBackoff.get(`${provider}:${m}`) || 0) <= now));
}

// Model-level faults (bad model id/output, 5xx) back off the model; quota/auth/429 faults back off only
// the offending credential so the pool rotates to the next account/key (quota bypass).
function backoffFor(provider, model, res, cred) {
  const key = `${provider}:${model}`;
  const status = res.status || 0;
  const err = String(res.error || '');
  const now = Date.now();
  const credId = cred && cred.id ? cred.id : provider;
  const kid = `${credId}:${model}`;
  if (status === 402 && /free limit reached|FREE_LIMIT|every \d+ seconds per network|per network/i.test(err)) {
    // Keyless free lane (e.g. Pollinations anonymous): short cooldown only; do not kill the credential.
    keyBackoff.set(kid, now + 55_000);
    return { scope: 'key', ms: 55_000 };
  }
  if (provider === 'aihorde' && (status === 429 || status === 503 || /timeout|no worker|queue/i.test(err))) {
    // Anonymous crowd queue: short cooldown for this model/key only.
    keyBackoff.set(kid, now + 120_000);
    return { scope: 'key', ms: 120_000 };
  }
  if (provider === 'cloudflare' && status === 403) {
    // Model is not on the Workers Free plan: drop just that model for a day, keep the provider usable.
    modelBackoff.set(key, now + 24 * 60 * 60_000);
    recordLimit({ provider, model, ref: credId, status, error: err, kind: 'model-not-free', action: 'drop-model' });
    return { scope: 'model' };
  }
  if (status === 401 || status === 402 || status === 403) {
    const ms = status === 403 ? 6 * 3600_000 : 24 * 3600_000;
    // Revoked/forbidden credential is dead for every model of the provider: skip it chain-wide.
    credBackoff.set(credId, now + ms);
    keyBackoff.set(kid, now + ms);
    recordLimit({ provider, model, ref: credId, status, error: err, kind: 'auth', action: 'rotate-key' });
    return { scope: 'key', ms };
  }
  if (status === 429 || /quota|rate limit|exceeded|too many|resource exhausted|free allocation|neurons/i.test(err)) {
    const ms = quotaMs(err);
    keyBackoff.set(kid, now + ms);
    // Gemini / AI Studio quotas are per model per project: a 429 on one model must NOT close the
    // whole credential — the other models of the same key keep working.
    // Other providers: daily/account-wide quota closes this credential for all its models.
    const modelScoped = provider === 'gemini';
    const accountWide = !modelScoped && (/daily|per[- ]?day|free allocation|neurons|credit|quota/i.test(err) || ms >= 15 * 60_000);
    if (accountWide) credBackoff.set(credId, now + ms);
    recordLimit({ provider, model, ref: credId, status, error: err, kind: 'quota', action: modelScoped ? 'rotate-model' : (accountWide ? 'rotate-key-account' : 'rotate-key') });
    if (accountWide) {
      const anyAlive = providerHasAliveModel(provider, now);
      if (!anyAlive) {
        enqueueNeed({
          kind: 'key', target: provider,
          reason: `квота/лимит на всех ключах ${provider} (${err.slice(0, 140)})`,
          hint: 'создай/добавь новый бесплатный аккаунт или ключ и зарегистрируй через provision add_key',
        });
      }
    }
    return { scope: 'key', ms };
  }
  if (/unparseable/i.test(err)) {
    modelBackoff.set(key, now + 90_000);
    return { scope: 'model' };
  }
  if (status === 404) {
    modelBackoff.set(key, now + 3_600_000);
    return { scope: 'model' };
  }
  if (status === 400 || status === 422) {
    modelBackoff.set(key, now + 10 * 60_000);
    return { scope: 'model' };
  }
  if (status >= 500 || status === 0) {
    modelBackoff.set(key, now + 60_000);
    return { scope: 'model' };
  }
  modelBackoff.set(key, now + 60_000);
  return { scope: 'model' };
}

// Try every healthy credential in the provider pool for one model entry.
async function callEntry(entry, system, user, opts = {}) {
  if (/^local\d+$/.test(String(entry.provider))) {
    const r = await localCall(entry.provider, entry.model, system, user, opts);
    if (!r.ok) {
      modelBackoff.set(entry.key, Date.now() + 30_000);
      return { ok: false, error: r.error || 'local error', status: r.status || 0 };
    }
    const data = extractJson(r.content || '');
    if (!data) {
      modelBackoff.set(entry.key, Date.now() + 45_000);
      return { ok: false, status: 200, error: `unparseable JSON from ${entry.provider}`, raw: String(r.content || '').slice(0, 200) };
    }
    modelBackoff.delete(entry.key);
    return { ok: true, data, provider: entry.provider, model: entry.model, usage: r.usage || null, credId: entry.provider, local: true, content: r.content || '' };
  }
  const creds = keypool.keysBalanced(entry.provider);
  if (!creds.length) return { ok: false, error: `no credentials for ${entry.provider}`, status: null, noCred: true };
  const force = opts && opts.force === true;
  let lastErr = '';
  let lastStatus = null;
  let attempted = 0;
  for (const cred of creds) {
    const kid = `${cred.id}:${entry.model}`;
    const nowTs = Date.now();
    if (!force && ((credBackoff.get(cred.id) || 0) > nowTs || (keyBackoff.get(kid) || 0) > nowTs)) {
      lastErr = lastErr || `${entry.key}: key in cooldown`; continue;
    }
    attempted++;
    keypool.markUse(cred.id);
    let res;
    try { res = await callProvider(entry, system, user, opts, cred); }
    catch (e) { res = { ok: false, status: 0, error: `network: ${String((e && e.message) || e).slice(0, 200)}` }; }
    if (res.ok) {
      keyBackoff.delete(kid);
      credBackoff.delete(cred.id);
      return { ...res, provider: res.provider || entry.provider, model: res.model || entry.model, entryKey: entry.key, credId: cred.id };
    }
    lastErr = `${entry.key}${creds.length > 1 ? ' [' + cred.id + ']' : ''}: ${String(res.error || 'error').slice(0, 240)}`;
    lastStatus = res.status || null;
    const b = backoffFor(entry.provider, entry.model, res, cred);
    if (b.scope === 'model') break;
  }
  if (!attempted && !lastErr) lastErr = `${entry.key}: all keys in cooldown`;
  return { ok: false, error: lastErr, status: lastStatus, skipped: attempted === 0 };
}

let arenaCache = { at: 0, ratings: {} };
function arenaRatings() {
  if (Date.now() - arenaCache.at < 60_000) return arenaCache.ratings;
  const st = readJson('remote/learning/models/arena.json', null);
  const r = {};
  if (st && st.models) for (const [k, v] of Object.entries(st.models)) if (v && v.rating) r[k] = Number(v.rating) || 0;
  arenaCache = { at: Date.now(), ratings: r };
  return r;
}

// Arena ratings let measured-smart models lead reflective/smart tasks while keeping
// the original chain order as tie-breaker and full fallback coverage.
function orderChain(chain, task) {
  if (!chain.length) return chain;
  if (task !== 'smart' && task !== 'reflect') return chain;
  const ratings = arenaRatings();
  const score = (e) => (ratings[e.key] !== undefined ? ratings[e.key] : 700);
  return chain.map((e, i) => ({ e, i })).sort((a, b) => (score(b.e) - score(a.e)) || (a.i - b.i)).map((x) => x.e);
}

export function chainEntries(task = 'agent') {
  return buildChain(task);
}

export async function callModelDirect(entry, { system, user, maxTokens = 700, temperature = 0, schema = null, force = false } = {}) {
  if (!entry || !providerReady(entry.provider)) return { ok: false, error: 'provider is not ready' };
  const t0 = Date.now();
  const res = await callEntry(entry, system, user, { maxTokens, temperature, schema, force });
  return { ...res, ms: Date.now() - t0, provider: entry.provider, model: entry.model };
}

export async function generateJson({ system, user, maxTokens = 4096, temperature = 0.4, schema = null, task = 'agent', excludeKeys = [], localOnly = false, pinLocal = '', remoteFirst = false, signal = null } = {}) {
  let lastErr = '';
  let lastStatus = null;
  let skipped = 0;
  const chain = orderChain(buildChain(task), task);
  const estPromptTokens = Math.ceil((String(system || '').length + String(user || '').length) / 2.3);
  const excluded = new Set(Array.isArray(excludeKeys) ? excludeKeys : []);
  // Local models: Qwen4-35B-A3B is the primary local model (first in localChain); smaller Lightning
  // locals are the reserve when it does not answer; Render fallback nodes (if woken) come last.
  const localChain = chain.filter((e) => /^local\d+$/.test(String(e.provider)) && !excluded.has(e.key)).sort((a, b) => smartRank(a.model) - smartRank(b.model));
  const fastLocalChain = localChain.filter((e) => !isSlowProvider(e.provider));
  const forceLocal = !!localOnly || process.env.FORCE_LOCAL_LLM === '1';
  // A slow CPU node (single llama slot) should not be occupied by a race it almost surely loses;
  // it stays in the chain as the primary local fallback.
  const raceLocal = !forceLocal && fastLocalChain.length > 0 && (task === 'quick' || (estPromptTokens <= 1400 && maxTokens <= 800));
  // Strict local-first: try the whole local lane (Qwen4-35B-A3B first) before the cloud chain on every call.
  // Enabled with LOCAL_FIRST_STRICT=1; cloud remains the reserve after locals fail.
  const strictLocalFirst = !forceLocal && process.env.LOCAL_FIRST_STRICT === '1';
  const tryRemote = async () => {
    if (forceLocal) return null;
    for (const entry of chain) {
      if (/^local\d+$/.test(String(entry.provider))) continue;
      if (excluded.has(entry.key)) { skipped++; continue; }
      if ((modelBackoff.get(entry.key) || 0) > Date.now()) { skipped++; continue; }
      // Groq's free TPM cap (~8k) cannot fit the full agent context; don't waste a call on it.
      if (entry.provider === 'groq' && estPromptTokens + maxTokens > 6500) { skipped++; continue; }
      const res = await callEntry(entry, system, user, { maxTokens, temperature, schema });
      if (res.ok) {
        lastError = '';
        modelBackoff.delete(entry.key);
        return { ok: true, data: res.data, provider: res.provider, model: res.model, usage: res.usage || null, credId: res.credId || null, fallbackFrom: lastErr || (skipped ? `${skipped} models in backoff` : '') };
      }
      if (res.skipped) { skipped++; if (!lastErr) lastErr = res.error || ''; continue; }
      lastErr = res.error || 'error';
      lastStatus = res.status || null;
    }
    return null;
  };
  const tryLocal = async (signal, list = localChain, tag = raceLocal ? 'race' : 'fallback') => {
    for (const entry of list) {
      if (signal?.aborted) break;
      if ((modelBackoff.get(entry.key) || 0) > Date.now()) { skipped++; continue; }
      const res = await callEntry(entry, system, user, { maxTokens, temperature, schema, ...(signal ? { signal } : {}) });
      if (res.ok) return { ok: true, data: res.data, provider: res.provider, model: res.model, usage: res.usage || null, credId: res.credId || null, local: true, parallel: tag };
    }
    return null;
  };
  // Helper calls (no tools) may prefer the free cloud chain: fast answers that never occupy
  // the single local Qwen4 slot. Falls through to the pinned local model if the cloud fails.
  if (remoteFirst) {
    const rem = await tryRemote();
    if (rem && rem.ok) return rem;
  }
  // Pinned local model (e.g. qwen4 for the core-model endpoint): try that model directly,
  // bypassing race/backoff degradation to tiny local reserves; fall back only to the cloud free chain.
  if (pinLocal) {
    const re = new RegExp(String(pinLocal), 'i');
    const pinned = localChain.filter((e) => re.test(`${e.model || ''} ${e.key || ''}`));
    for (const entry of pinned) {
      if (signal?.aborted) return { ok: false, error: 'aborted', aborted: true };
      const r = await localCall(entry.provider, entry.model, system, user, { maxTokens, temperature, schema, ...(signal ? { signal } : {}) });
      if (signal?.aborted) return { ok: false, error: 'aborted', aborted: true };
      if (!r || !r.ok) {
        lastErr = (r && r.error) || lastErr || `pinned local ${entry.key} failed`;
        lastStatus = (r && r.status) || lastStatus;
        continue;
      }
      let data = extractJson(r.content || '');
      if (!data || typeof data !== 'object') data = { content: String(r.content || '').trim() };
      else if (!('content' in data) && !('tool_calls' in data)) data = { content: JSON.stringify(data) };
      return { ok: true, data, provider: entry.provider, model: entry.model, usage: r.usage || null, credId: entry.provider, local: true, parallel: 'pinned', content: r.content || '' };
    }
    if (signal?.aborted) return { ok: false, error: 'aborted', aborted: true };
    const rem = await tryRemote();
    if (rem && rem.ok) return rem;
    return { ok: false, error: lastErr || 'pinned local model unavailable', status: lastStatus };
  }
  if (strictLocalFirst) {
    const locFirst = await tryLocal(undefined, localChain, 'local-first');
    if (locFirst && locFirst.ok) return locFirst;
  }
  if (raceLocal) {
    const ac = new AbortController();
    const remP = tryRemote().then((r) => ({ src: 'remote', r })).catch(() => ({ src: 'remote', r: null }));
    const locP = tryLocal(ac.signal, fastLocalChain, 'race').then((r) => ({ src: 'local', r })).catch(() => ({ src: 'local', r: null }));
    const first = await Promise.race([remP, locP]);
    if (first.r && first.r.ok) {
      // Free the local llama slot when the cloud model already answered.
      if (first.src === 'remote') ac.abort();
      return first.r;
    }
    const second = await (first.src === 'local' ? remP : locP);
    if (second.r && second.r.ok) {
      if (second.src === 'local') second.r.parallel = 'race-late';
      return second.r;
    }
    // Cloud and fast locals failed in the race: Qwen4-35B-A3B first, then the rest of the local reserve.
    const loc = await tryLocal(undefined, localChain, 'fallback');
    if (loc && loc.ok) return loc;
    lastError = lastErr || 'all models failed';
    return { ok: false, error: lastError, status: lastStatus };
  }
  const rem = await tryRemote();
  if (rem && rem.ok) return rem;
  const loc = await tryLocal();
  if (loc && loc.ok) return loc;
  lastError = lastErr || (skipped ? 'all models in backoff' : 'no llm available');
  return { ok: false, error: lastError, status: lastStatus };
}

export async function llmProbe() {
  const chain = buildChain();
  const out = [];
  const system = 'Ты — тестовый ассистент. Отвечай строго JSON.';
  const user = 'Верни JSON {"ok":true,"note":"pong"} без пояснений.';
  for (const entry of chain) {
    const t0 = Date.now();
    const res = await callEntry(entry, system, user, { maxTokens: 700, temperature: 0 });
    out.push({ key: entry.key, ok: !!res.ok, status: res.status || null, ms: Date.now() - t0, credId: res.credId || null, error: res.ok ? undefined : String(res.error || '').slice(0, 200), data: res.ok ? res.data : undefined });
  }
  return out;
}

// Validate a candidate credential before adding it to the pool (read-only probe, no key stored in logs).
const PROBE_MODELS = {
  gemini: 'gemini-3.5-flash-lite',
  github: 'openai/gpt-4o-mini',
  groq: 'openai/gpt-oss-20b',
  cerebras: 'qwen-3.8-27b',
  openrouter: 'openrouter/free',
  cohere: 'command-r7b-12-2024',
  cloudflare: '@cf/meta/llama-3.1-8b-instruct',
  aihorde: 'koboldcpp/gemma-4-31B-it-heretic',
};
export async function probeCredential(provider, cred) {
  provider = String(provider || '').trim().toLowerCase();
  const ex = keypool.getExtraProvider(provider);
  const model = PROBE_MODELS[provider] || (ex && ex.models && ex.models[0]);
  if (!model) return { ok: false, error: `no probe model for ${provider}` };
  const entry = { provider, model, key: `${provider}:${model}` };
  let res;
  try {
    res = await callProvider(entry, 'Отвечай строго JSON.', 'Верни JSON {"ok":true}.', { maxTokens: 48, temperature: 0 }, cred);
  } catch (e) {
    res = { ok: false, status: 0, error: String((e && e.message) || e).slice(0, 200) };
  }
  if (res.ok) return { ok: true, provider, model };
  return { ok: false, provider, model, status: res.status || null, error: String(res.error || 'probe failed').slice(0, 220) };
}

export function llmStatus() {
  const backoff = {};
  for (const [m, until] of modelBackoff) if (until > Date.now()) backoff[m] = new Date(until).toISOString();
  let keyCooldowns = 0;
  const now = Date.now();
  for (const [, until] of keyBackoff) if (until > now) keyCooldowns++;
  let accountCooldowns = 0;
  for (const [, until] of credBackoff) if (until > now) accountCooldowns++;
  const chains = {};
  for (const t of ['agent', 'reflect', 'quick']) chains[t] = buildChain(t).map((e) => e.key);
  return { backoff, keyCooldowns, accountCooldowns, chain: buildChain('agent').map((e) => e.key), chains, lastError, catalog: catalogStatus(), pools: keypool.brief(), local: localStatus(), providers: { gemini: keypool.has('gemini'), cerebras: keypool.has('cerebras'), openrouter: keypool.has('openrouter'), groq: keypool.has('groq'), cohere: keypool.has('cohere'), cloudflare: keypool.has('cloudflare'), github: keypool.has('github') } };
}
