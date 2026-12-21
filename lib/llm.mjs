import { config } from './config.mjs';

let backoffUntil = 0;
let lastError = '';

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

async function geminiJson(system, user, { maxTokens = 4096, temperature = 0.4, schema = null } = {}) {
  if (!config.geminiKey) return { ok: false, error: 'GEMINI_API_KEY is not set' };
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { temperature, maxOutputTokens: maxTokens, responseMimeType: 'application/json', ...(schema ? { responseSchema: schema } : {}) },
  };
  let r;
  try {
    r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiModel}:generateContent?key=${config.geminiKey}`,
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
  return { ok: true, data, provider: 'gemini', usage: j.usageMetadata || null };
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
  if (Date.now() < backoffUntil) {
    return { ok: false, error: `backoff until ${new Date(backoffUntil).toISOString()}`, backoff: true };
  }
  let res = await geminiJson(system, user, { maxTokens, temperature, schema });
  if (res.ok) { lastError = ''; return res; }
  lastError = res.error || '';
  if (res.status === 429 || /quota|rate/i.test(res.error || '')) {
    // Let Groq handle this call, and pause Gemini for a minute.
    backoffUntil = Date.now() + (res.status === 429 ? 90_000 : 30_000);
  }
  if (config.groqKey && (res.status === 429 || res.status >= 500 || !res.status || /quota|rate/i.test(res.error || ''))) {
    const g = await groqJson(system, user, { maxTokens, temperature });
    if (g.ok) { lastError = ''; return { ...g, fallbackFrom: res.error || '', fallbackStatus: res.status || null }; }
    lastError = `${lastError}; groq: ${g.error}`;
    return { ok: false, error: lastError };
  }
  return res;
}

export function llmStatus() {
  return { backoffUntil: backoffUntil ? new Date(backoffUntil).toISOString() : null, lastError };
}
