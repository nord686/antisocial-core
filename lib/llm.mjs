import { config } from './config.mjs';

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
const GEMINI_FLASH = [
  'gemini-4-hydrogen',
  'gemini-3-flash-preview',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
];
const CEREBRAS_FREE = ['qwen-3.8-27b', 'gpt-oss-120b', 'inkling-2-small'];
const GROQ_FREE = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'allam-2-7b'];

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
  // Task-specific combinations of the free model pool:
  // agent = strongest tool planner first; reflect = reasoning first; quick = fast/lite first.
  const gemPreferred = task === 'reflect' ? (g[0] || 'gemini-4-hydrogen') : (g[0] || 'gemini-4-hydrogen');
  const order = [];
  if (task === 'quick') {
    order.push(['gemini', 'gemini-flash-lite-latest'], ['gemini', 'gemini-3.5-flash-lite'], ['cerebras', c[2] || 'inkling-2-small'], ['cerebras', c[1] || 'gpt-oss-120b'], ['groq', q[2] || 'openai/gpt-oss-20b'], ['gemini', 'gemini-3-flash-preview']);
  }
  order.push(['gemini', gemPreferred]);
  if (task === 'reflect') {
    // Reasoning/reflection prefers the stronger flash preview before the fast 27B model.
    order.push(['gemini', 'gemini-3-flash-preview']);
    order.push(['cerebras', c[0]]);
    order.push(['gemini', 'gemini-flash-lite-latest']);
    order.push(['gemini', 'gemini-3.5-flash-lite']);
    order.push(['cerebras', c[1]]);
    order.push(['cerebras', c[2]]);
  } else {
    order.push(['cerebras', c[0]]);
    order.push(['gemini', 'gemini-3-flash-preview']);
    order.push(['gemini', 'gemini-flash-lite-latest']);
    order.push(['gemini', 'gemini-3.5-flash-lite']);
    order.push(['cerebras', c[1]]);
    order.push(['cerebras', c[2]]);
  }
  order.push(['gemini', 'gemini-3.8-flash']);
  order.push(['gemini', 'gemini-3.7-flash']);
  order.push(['gemini', 'gemini-3.5-flash']);
  order.push(['gemini', 'gemini-3.1-flash-lite']);
  order.push(['gemini', 'gemini-2.5-flash']);
  order.push(['gemini', 'gemini-2.5-flash-lite']);
  for (const m of o) order.push(['openrouter', m]);
  for (const m of q) order.push(['groq', m]);
  for (const [p, m] of order) add(p, m);
  // Keep any env-provided extras at the tail.
  for (const m of g) add('gemini', m);
  for (const m of c) add('cerebras', m);
  for (const m of o) add('openrouter', m);
  for (const m of q) add('groq', m);
  return entries.filter((e) => providerReady(e.provider));
}
function providerReady(p) {
  if (p === 'gemini') return !!config.geminiKey;
  if (p === 'cerebras') return !!config.cerebrasKey;
  if (p === 'openrouter') return !!config.openrouterKey;
  if (p === 'groq') return !!config.groqKey;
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

function backoffFor(provider, model, res) {
  const key = `${provider}:${model}`;
  const status = res.status || 0;
  const err = String(res.error || '');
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

export async function generateJson({ system, user, maxTokens = 4096, temperature = 0.4, schema = null, task = 'agent', excludeKeys = [] } = {}) {
  let lastErr = '';
  let lastStatus = null;
  let skipped = 0;
  const chain = buildChain(task);
  const estPromptTokens = Math.ceil((String(system || '').length + String(user || '').length) / 2.3);
  const excluded = new Set(Array.isArray(excludeKeys) ? excludeKeys : []);
  for (const entry of chain) {
    if (excluded.has(entry.key)) { skipped++; continue; }
    if ((modelBackoff.get(entry.key) || 0) > Date.now()) { skipped++; continue; }
    if ((PROVIDER_COOLDOWN.get(entry.provider) || 0) > Date.now()) { skipped++; continue; }
    // Groq's free TPM cap (~8k) cannot fit the full agent context; don't waste a call on it.
    if (entry.provider === 'groq' && estPromptTokens + maxTokens > 6500) { skipped++; continue; }
    const res = entry.provider === 'gemini'
      ? await geminiJson(entry.model, system, user, { maxTokens, temperature, schema })
      : await openaiCompat(entry.provider, entry.model, system, user, { maxTokens, temperature, schema });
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
    const res = entry.provider === 'gemini'
      ? await geminiJson(entry.model, system, user, { maxTokens: 500, temperature: 0, schema: null })
      : await openaiCompat(entry.provider, entry.model, system, user, { maxTokens: 500, temperature: 0 });
    out.push({ key: entry.key, ok: !!res.ok, status: res.status || null, ms: Date.now() - t0, error: res.ok ? undefined : String(res.error || '').slice(0, 200), data: res.ok ? res.data : undefined });
  }
  return out;
}

export function llmStatus() {
  const backoff = {};
  for (const [m, until] of modelBackoff) if (until > Date.now()) backoff[m] = new Date(until).toISOString();
  const chains = {};
  for (const t of ['agent', 'reflect', 'quick']) chains[t] = buildChain(t).map((e) => e.key);
  return { backoff, chain: buildChain('agent').map((e) => e.key), chains, lastError, providers: { gemini: !!config.geminiKey, cerebras: !!config.cerebrasKey, openrouter: !!config.openrouterKey, groq: !!config.groqKey } };
}
