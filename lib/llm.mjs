import { config } from './config.mjs';

const modelBackoff = new Map();
let lastError = '';

function geminiChain() {
  return [...new Set([config.geminiModel, 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'].filter(Boolean))];
}

function extractJson(text) {
  if (!text) return null;
  let t = text.trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(t); } catch {}
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(t.slice(first, last + 1)); } catch {}
  }
  return null;
}

async function geminiJson(model, system, user, { maxTokens = 4096, temperature = 0.4, schema = null } = {}) {
  if (!config.geminiKey) return { ok: false, error: 'GEMINI_API_KEY is not set' };
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { temperature, maxOutputTokens: maxTokens, responseMimeType: 'application/json', ...(schema ? { responseSchema: schema } : {}) },
  };
  let r;
  try {
    r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${config.geminiKey}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    );
  } catch (e) {
    return { ok: false, error: `network: ${e.message}` };
  }
  let j = null;
  try { j = await r.json(); } catch {}
  if (!r.ok) {
    return { ok: false, status: r.status, error: (j && j.error && j.error.message) || `HTTP ${r.status}` };
  }
  const text = (j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || [])
    .map((p) => p.text || '').join('');
  const data = extractJson(text);
  if (!data) return { ok: false, error: 'unparseable JSON from Gemini', raw: text.slice(0, 400), status: r.status };
  return { ok: true, data, provider: 'gemini', model, usage: j.usageMetadata || null };
}

async function groqJson(system, user, { maxTokens = 4096, temperature = 0.4 } = {}) {
  if (!config.groqKey) return { ok: false, error: 'GROQ_API_KEY is not set' };
  const body = {
    model: config.groqModel,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    temperature,
    max_tokens: maxTokens,
    response_format: { type: 'json_object' },
  };
  let r;
  try {
    r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.groqKey}` },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, error: `network: ${e.message}` };
  }
  let j = null;
  try { j = await r.json(); } catch {}
  if (!r.ok) {
    return { ok: false, status: r.status, error: (j && j.error && (j.error.message || JSON.stringify(j.error))) || `HTTP ${r.status}` };
  }
  const text = (j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  const data = extractJson(text);
  if (!data) return { ok: false, error: 'unparseable JSON from Groq', raw: text.slice(0, 400) };
  return { ok: true, data, provider: 'groq', usage: j.usage || null };
}

export async function generateJson({ system, user, maxTokens = 4096, temperature = 0.4, schema = null }) {
  let lastErr = '';
  let lastStatus = null;
  let skipped = false;
  for (const model of geminiChain()) {
    if ((modelBackoff.get(model) || 0) > Date.now()) { skipped = true; continue; }
    const res = await geminiJson(model, system, user, { maxTokens, temperature, schema });
    if (res.ok) { lastError = ''; return res; }
    lastErr = res.error || lastErr;
    lastStatus = res.status || null;
    if (res.status === 429 || /quota|rate limit|exceeded/i.test(res.error || '')) {
      modelBackoff.set(model, Date.now() + (model.includes('lite') ? 45_000 : 120_000));
    } else if (res.status >= 500 || !res.status) {
      modelBackoff.set(model, Date.now() + 60_000);
    } else if (res.status === 404) {
      modelBackoff.set(model, Date.now() + 3_600_000);
    } else {
      // 400 etc. is a request-shape problem; do not burn other models on it
      lastError = lastErr;
      return res;
    }
  }
  if (config.groqKey) {
    const g = await groqJson(system, user, { maxTokens, temperature });
    if (g.ok) { lastError = ''; return { ...g, fallbackFrom: lastErr || (skipped ? 'gemini backoff' : ''), fallbackStatus: lastStatus }; }
    lastErr = `${lastErr || 'gemini unavailable'}; groq: ${g.error}`;
  }
  lastError = lastErr || (skipped ? 'all gemini models in backoff' : 'no llm available');
  return { ok: false, error: lastError, status: lastStatus };
}

export function llmStatus() {
  const backoff = {};
  for (const [m, until] of modelBackoff) if (until > Date.now()) backoff[m] = new Date(until).toISOString();
  return { backoff, chain: geminiChain(), lastError };
}
