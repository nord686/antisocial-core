import { config } from './config.mjs';
import { readJson } from './fsutil.mjs';

const modelBackoff = new Map();
let lastError = '';
const PROVIDER_COOLDOWN = new Map();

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
  for (const [p, m] of order) add(p, m);
  // Keep any env-provided extras at the tail.
  for (const m of g) add('gemini', m);
  for (const m of c) add('cerebras', m);
  for (const m of cf) add('cloudflare', m);
  for (const m of co) add('cohere', m);
  for (const m of o) add('openrouter', m);
  for (const m of orDiscovered) add('openrouter', m);
  for (const m of q) add('groq', m);
  return entries.filter((e) => providerReady(e.provider));
}
function providerReady(p) {
  if (p === 'gemini') return !!config.geminiKey;
  if (p === 'cerebras') return !!config.cerebrasKey;
  if (p === 'openrouter') return !!config.openrouterKey;
  if (p === 'groq') return !!config.groqKey;
  if (p === 'cohere') return !!config.cohereKey;
  if (p === 'cloudflare') return !!(config.cfToken && config.cfAccountId);
  return false;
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

async function geminiJson(model, system, user, { maxTokens = 4096, temperature = 0.4, schema = null } = {}) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { temperature, maxOutputTokens: maxTokens, responseMimeType: 'application/json', ...(schema ? { responseSchema: schema } : {}) },
  };
  let r;
  try {
    r = await tfetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${config.geminiKey}`, {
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

async function openaiCompat(provider, model, system, user, { maxTokens = 4096, temperature = 0.4, schema = null } = {}) {
  const endpoints = {
    cerebras: { url: 'https://api.cerebras.ai/v1/chat/completions', key: config.cerebrasKey },
    groq: { url: 'https://api.groq.com/openai/v1/chat/completions', key: config.groqKey },
    openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions', key: config.openrouterKey },
  };
  const ep = endpoints[provider];
  if (!ep || !ep.key) return { ok: false, status: 0, error: `${provider} key is not set` };
  const mkBody = (withFormat) => ({
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    temperature,
    max_tokens: maxTokens,
    ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
  });
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${ep.key}` };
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
async function cohereJson(model, system, user, { maxTokens = 4096, temperature = 0.4 } = {}) {
  if (!config.cohereKey) return { ok: false, status: 0, error: 'cohere key is not set' };
  const body = {
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    max_tokens: maxTokens,
    temperature,
  };
  let r;
  try {
    r = await tfetch('https://api.cohere.com/v2/chat', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.cohereKey}` }, body: JSON.stringify(body),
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
async function cloudflareJson(model, system, user, { maxTokens = 4096, temperature = 0.4 } = {}) {
  if (!config.cfToken || !config.cfAccountId) return { ok: false, status: 0, error: 'cloudflare Workers AI token/account is not set' };
  const url = `https://api.cloudflare.com/client/v4/accounts/${config.cfAccountId}/ai/run/${model}`;
  const body = { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: maxTokens, temperature };
  let r;
  try {
    r = await tfetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.cfToken}` }, body: JSON.stringify(body) }, 45000);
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

async function callProvider(entry, system, user, opts = {}) {
  if (entry.provider === 'gemini') return geminiJson(entry.model, system, user, opts);
  if (entry.provider === 'cohere') return cohereJson(entry.model, system, user, opts);
  if (entry.provider === 'cloudflare') return cloudflareJson(entry.model, system, user, opts);
  return openaiCompat(entry.provider, entry.model, system, user, opts);
}

function backoffFor(provider, model, res) {
  const key = `${provider}:${model}`;
  const status = res.status || 0;
  const err = String(res.error || '');
  if (provider === 'cloudflare' && status === 403) {
    // Model is not on the Workers Free plan: drop just that model for a day, keep the provider usable.
    modelBackoff.set(key, Date.now() + 24 * 60 * 60_000);
    return;
  }
  if (provider === 'cohere' && status === 402) {
    modelBackoff.set(key, Date.now() + 24 * 60 * 60_000);
    return;
  }
  if (status === 401 || status === 402 || status === 403) {
    modelBackoff.set(key, Date.now() + (status === 403 ? 30 * 60_000 : 3_600_000));
    PROVIDER_COOLDOWN.set(provider, Date.now() + 30 * 60_000);
  } else if (status === 429 || /quota|rate limit|exceeded|too many/i.test(err)) {
    const ms = /per[- ]?day|daily|per day/i.test(err) ? 30 * 60_000 : /quota/i.test(err) ? 5 * 60_000 : 90_000;
    modelBackoff.set(key, Date.now() + ms);
  } else if (status >= 500 || status === 0) {
    modelBackoff.set(key, Date.now() + 60_000);
  } else if (status === 404) {
    modelBackoff.set(key, Date.now() + 3_600_000);
  } else if (status === 400 || status === 422) {
    modelBackoff.set(key, Date.now() + 10 * 60_000);
  } else {
    modelBackoff.set(key, Date.now() + 60_000);
  }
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

export async function callModelDirect(entry, { system, user, maxTokens = 700, temperature = 0, schema = null } = {}) {
  if (!entry || !providerReady(entry.provider)) return { ok: false, error: 'provider is not ready' };
  const t0 = Date.now();
  let res;
  try { res = await callProvider(entry, system, user, { maxTokens, temperature, schema }); }
  catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
  return { ...res, ms: Date.now() - t0, provider: entry.provider, model: entry.model };
}

export async function generateJson({ system, user, maxTokens = 4096, temperature = 0.4, schema = null, task = 'agent', excludeKeys = [] } = {}) {
  let lastErr = '';
  let lastStatus = null;
  let skipped = 0;
  const chain = orderChain(buildChain(task), task);
  const estPromptTokens = Math.ceil((String(system || '').length + String(user || '').length) / 2.3);
  const excluded = new Set(Array.isArray(excludeKeys) ? excludeKeys : []);
  for (const entry of chain) {
    if (excluded.has(entry.key)) { skipped++; continue; }
    if ((modelBackoff.get(entry.key) || 0) > Date.now()) { skipped++; continue; }
    if ((PROVIDER_COOLDOWN.get(entry.provider) || 0) > Date.now()) { skipped++; continue; }
    // Groq's free TPM cap (~8k) cannot fit the full agent context; don't waste a call on it.
    if (entry.provider === 'groq' && estPromptTokens + maxTokens > 6500) { skipped++; continue; }
    const res = await callProvider(entry, system, user, { maxTokens, temperature, schema });
    if (res.ok) {
      lastError = '';
      modelBackoff.delete(entry.key);
      return { ...res, fallbackFrom: lastErr || (skipped ? `${skipped} models in backoff` : '') };
    }
    lastErr = `${entry.key}: ${res.error || 'error'}`;
    lastStatus = res.status || null;
    backoffFor(entry.provider, entry.model, res);
  }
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
    const res = await callProvider(entry, system, user, { maxTokens: 700, temperature: 0 });
    out.push({ key: entry.key, ok: !!res.ok, status: res.status || null, ms: Date.now() - t0, error: res.ok ? undefined : String(res.error || '').slice(0, 200), data: res.ok ? res.data : undefined });
  }
  return out;
}

export function llmStatus() {
  const backoff = {};
  for (const [m, until] of modelBackoff) if (until > Date.now()) backoff[m] = new Date(until).toISOString();
  const chains = {};
  for (const t of ['agent', 'reflect', 'quick']) chains[t] = buildChain(t).map((e) => e.key);
  return { backoff, chain: buildChain('agent').map((e) => e.key), chains, lastError, catalog: catalogStatus(), providers: { gemini: !!config.geminiKey, cerebras: !!config.cerebrasKey, openrouter: !!config.openrouterKey, groq: !!config.groqKey, cohere: !!config.cohereKey, cloudflare: !!(config.cfToken && config.cfAccountId) } };
}
