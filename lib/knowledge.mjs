// Long-term hybrid knowledge base (lexical BM25-ish + embedding chain: Cloudflare Workers AI →
// Gemini free embeddings → local hashed embedding that never hits a quota).
// Runs inside the existing process; persists compactly in the state repo.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';
import { WS, exists, readText, readJson, writeText, writeJson } from './fsutil.mjs';
import * as keypool from './keypool.mjs';
import { recordLimit, enqueueNeed } from './limits.mjs';

const DIR = 'remote/learning/knowledge';
const CHUNKS_PATH = `${DIR}/chunks.json`;
const VECTORS_PATH = `${DIR}/vectors.json`;
const META_PATH = `${DIR}/meta.json`;
const EMBED_STATE_PATH = `${DIR}/embed-state.json`;
const CF_EMBED_MODEL = '@cf/google/embeddinggemma-300m';
const GEMINI_EMBED_MODEL = 'gemini-embedding-001';
const LOCAL_EMBED_MODEL = 'local-hash-v1';
const DIMS = 768;
const MAX_CHUNKS = 240;
const CHUNK_CHARS = 620;
const MAX_EMBED_CHARS = 1200;

function sha(s) { return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 14); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function walkRel(dir, acc = []) {
  try {
    const abs = path.join(WS, dir);
    if (!fs.existsSync(abs)) return acc;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walkRel(rel, acc);
      else if (e.isFile() && /\.(md|txt|jsonl)$/i.test(e.name)) acc.push(rel);
    }
  } catch {}
  return acc;
}

function readSource(rel) {
  try {
    const abs = path.join(WS, rel);
    if (!fs.existsSync(abs)) return '';
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > 2_000_000) return '';
    return fs.readFileSync(abs, 'utf8');
  } catch { return ''; }
}

// Split a document into sentence-ish chunks with a small overlap.
function chunkText(text, source, maxChunks) {
  const clean = String(text || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  if (!clean) return [];
  const out = [];
  let i = 0;
  while (i < clean.length && out.length < maxChunks) {
    let end = Math.min(clean.length, i + CHUNK_CHARS);
    if (end < clean.length) {
      const slice = clean.slice(i, end);
      const cut = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '));
      if (cut > CHUNK_CHARS * 0.45) end = i + cut + 1;
    }
    const body = clean.slice(i, end).trim();
    if (body.length >= 60) out.push({ src: source, text: body });
    if (end >= clean.length) break;
    i = Math.max(end - 70, i + 1);
  }
  return out;
}

function gatherSources() {
  const docs = [
    { rel: 'skills/core-self/SKILL.md', cap: 30, weight: 1 },
    { rel: 'remote/learning/lessons.md', cap: 40, weight: 1 },
    { rel: 'remote/learning/journal.md', cap: 28, weight: 1, tail: 14000 },
    { rel: 'remote/learning/audit-failures.md', cap: 10, weight: 1 },
    { rel: 'remote/learning/motivation.md', cap: 3, weight: 1 },
    { rel: 'remote/learning/evolution.md', cap: 10, weight: 1, tail: 5000 },
    { rel: 'remote/learning/capabilities.md', cap: 12, weight: 1, tail: 4000 },
    { rel: 'remote/learning/immunities.md', cap: 14, weight: 1, tail: 6000 },
    { rel: 'remote/memory/shared.md', cap: 36, weight: 1 },
    { rel: 'remote/memory/core-memory.md', cap: 24, weight: 1 },
    { rel: 'remote/learning/handoff.md', cap: 6, weight: 1 },
    { rel: 'remote/learning/journal-digest.md', cap: 10, weight: 1 },
    { rel: 'remote/learning/experiments.md', cap: 10, weight: 1 },
    { rel: 'mission.md', cap: 12, weight: 1 },
    { rel: 'skills/street-photo-smm/SKILL.md', cap: 55, weight: 1, even: true },
  ];
  for (const rel of walkRel('remote/learning/knowledge/notes')) docs.push({ rel, cap: 12, weight: 1 });
  for (const rel of walkRel('remote/learning/skills').sort()) docs.push({ rel, cap: 20, weight: 1 });
  for (const rel of walkRel('remote/learning/archive').sort().slice(-4)) docs.push({ rel, cap: 6, weight: 1 });
  const research = walkRel('remote/research').sort().slice(-10);
  for (const rel of research) docs.push({ rel, cap: 4, weight: 1 });
  const chunks = [];
  for (const d of docs) {
    let t = readSource(d.rel);
    if (!t) continue;
    if (d.tail) t = t.slice(-d.tail);
    let cs = chunkText(t, d.rel, 100000);
    if (d.even && cs.length > d.cap) {
      // Spread the sample across the whole skill instead of only the beginning.
      const step = cs.length / d.cap;
      cs = Array.from({ length: d.cap }, (_, k) => cs[Math.floor(k * step)]);
    } else if (cs.length > d.cap) {
      cs = cs.slice(0, d.cap);
    }
    for (const c of cs) chunks.push(c);
  }
  return chunks.slice(0, MAX_CHUNKS);
}

function quantize(vec) {
  let max = 0;
  for (const v of vec) max = Math.max(max, Math.abs(v));
  if (!max) return { s: 1, b: '' };
  const scale = max / 127;
  const buf = Buffer.alloc(vec.length);
  for (let i = 0; i < vec.length; i++) buf.writeInt8(Math.max(-127, Math.min(127, Math.round(vec[i] / scale))), i);
  return { s: scale, b: buf.toString('base64') };
}

const decoded = new Map();
function dequantize(entry) {
  if (!entry || !entry.b) return null;
  const key = entry.b.slice(0, 32) + ':' + entry.s;
  if (decoded.has(key)) return decoded.get(key);
  const buf = Buffer.from(entry.b, 'base64');
  const out = new Float32Array(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = buf.readInt8(i) * entry.s;
  if (decoded.size > 700) decoded.clear();
  decoded.set(key, out);
  return out;
}

function embedModelLabel(pid) {
  if (pid === 'cloudflare') return `cloudflare:${CF_EMBED_MODEL}`;
  if (pid === 'gemini') return `gemini:${GEMINI_EMBED_MODEL}`;
  return `local:${LOCAL_EMBED_MODEL}`;
}
function embedState() { return readJson(EMBED_STATE_PATH, null) || { backoff: {} }; }
function embedBlocked(pid) {
  if (pid === 'local') return false;
  const until = Date.parse(((embedState().backoff || {})[pid]) || 0);
  return Number.isFinite(until) && until > Date.now();
}
function setEmbedBackoff(pid, ms, reason) {
  if (pid === 'local') return;
  try {
    const st = embedState();
    st.backoff = st.backoff || {};
    st.backoff[pid] = new Date(Date.now() + ms).toISOString();
    st.reason = { ...(st.reason || {}), [pid]: String(reason || '').slice(0, 180) };
    st.at = new Date().toISOString();
    writeJson(EMBED_STATE_PATH, st);
  } catch {}
  recordLimit({ provider: pid, model: embedModelLabel(pid).split(':')[1], status: null, error: reason, kind: 'embed-quota', action: 'embed-fallback' });
  if (ms >= 15 * 60_000) {
    enqueueNeed({ kind: 'key', target: pid, reason: `эмбеддинги ${pid}: ${String(reason || '').slice(0, 120)}`, hint: 'добавь ещё один бесплатный ключ/аккаунт через provision add_key' });
  }
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

// Zero-quota local embedding: signed feature hashing over words, word bigrams and char trigrams.
function localEmbedText(text) {
  const v = new Float32Array(DIMS);
  const add = (feat, w) => {
    const h = fnv1a(feat);
    const idx = h % DIMS;
    v[idx] += ((h & 0x100) ? 1 : -1) * w;
  };
  const words = tokenize(String(text || '').toLowerCase());
  for (const w of words) {
    add('w:' + w, 1.3);
    if (w.length >= 5) for (let i = 0; i + 3 <= w.length && i < 12; i++) add('t:' + w.slice(i, i + 3), 0.35);
  }
  for (let i = 0; i + 1 < words.length; i++) add('b:' + words[i] + '_' + words[i + 1], 0.6);
  let norm = 0;
  for (let i = 0; i < DIMS; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  const out = new Array(DIMS);
  for (let i = 0; i < DIMS; i++) out[i] = v[i] / norm;
  return out;
}

async function geminiEmbedBatch(cred, batch) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBED_MODEL}:batchEmbedContents?key=${cred.key}`;
  const body = {
    requests: batch.map((text) => ({
      model: `models/${GEMINI_EMBED_MODEL}`,
      content: { parts: [{ text }] },
      taskType: 'RETRIEVAL_DOCUMENT',
      outputDimensionality: DIMS,
    })),
  };
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) return { ok: false, status: r.status, error: String((j && j.error && j.error.message) || `HTTP ${r.status}`).slice(0, 220) };
  const embs = (j && j.embeddings) || [];
  if (!Array.isArray(embs) || embs.length !== batch.length) return { ok: false, status: r.status, error: 'gemini embeddings shape mismatch' };
  return { ok: true, vectors: embs.map((e) => (e && Array.isArray(e.values) ? e.values : [])) };
}

async function geminiEmbed(texts) {
  const creds = keypool.keysBalanced('gemini');
  if (!creds.length) return { ok: false, status: 0, error: 'gemini key is not set' };
  let lastErr = '', lastStatus = 0;
  for (const cred of creds) {
    const vectors = [];
    let okAll = true;
    for (let i = 0; i < texts.length && okAll; i += 16) {
      const batch = texts.slice(i, i + 16);
      let res;
      try { res = await geminiEmbedBatch(cred, batch); }
      catch (e) { res = { ok: false, status: 0, error: 'network: ' + String((e && e.message) || e) }; }
      if (!res.ok) { okAll = false; lastErr = res.error; lastStatus = res.status || 0; break; }
      vectors.push(...res.vectors);
    }
    if (okAll) { keypool.markUse(cred.id); return { ok: true, vectors, credId: cred.id }; }
  }
  return { ok: false, status: lastStatus, error: lastErr || 'gemini embed failed' };
}

async function cfEmbedCred(cred, texts) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${cred.accountId}/ai/run/${CF_EMBED_MODEL}`;
  const vectors = [];
  const BATCH = 12;
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    let ok = false, lastErr = '', lastStatus = 0;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({ text: batch }),
        signal: AbortSignal.timeout(45000),
      });
      let j = null; try { j = await r.json(); } catch {}
      const data = j && j.result && Array.isArray(j.result.data) ? j.result.data : null;
      if (r.ok && data && data.length === batch.length) {
        for (const v of data) vectors.push(Array.isArray(v) ? v : []);
        ok = true; break;
      }
      lastStatus = r.status || 0;
      lastErr = (j && j.errors && j.errors[0] && j.errors[0].message) || `HTTP ${r.status}`;
      if (attempt === 1) await sleep(1200);
    }
    if (!ok) return { ok: false, status: lastStatus, error: String(lastErr).slice(0, 220) };
  }
  return { ok: true, vectors };
}

async function cfEmbed(texts) {
  const creds = keypool.keysBalanced('cloudflare');
  if (!creds.length) return { ok: false, status: 0, error: 'cloudflare token/account not set' };
  let lastErr = '', lastStatus = 0;
  for (const cred of creds) {
    let res;
    try { res = await cfEmbedCred(cred, texts); }
    catch (e) { return { ok: false, status: 0, error: 'network: ' + String((e && e.message) || e).slice(0, 180) }; }
    if (res.ok) { keypool.markUse(cred.id); return { ok: true, vectors: res.vectors, credId: cred.id }; }
    lastErr = res.error; lastStatus = res.status || 0;
    // Try the next account only for quota/auth failures; other faults are provider-wide.
    if (!(lastStatus === 401 || lastStatus === 403 || lastStatus === 429 || /quota|neurons|allocation|rate|too many/i.test(lastErr))) break;
  }
  return { ok: false, status: lastStatus, error: lastErr || 'cloudflare embed failed' };
}

async function localEmbed(texts) {
  return { ok: true, vectors: texts.map((t) => localEmbedText(t)), credId: 'local' };
}

const EMBEDDERS = { cloudflare: cfEmbed, gemini: geminiEmbed, local: localEmbed };

async function embedWith(pid, texts) {
  const fn = EMBEDDERS[pid];
  if (!fn) return { ok: false, error: `unknown embed provider ${pid}` };
  let res;
  try { res = await fn(texts); }
  catch (e) { res = { ok: false, status: 0, error: String((e && e.message) || e).slice(0, 200) }; }
  if (!res.ok && pid !== 'local') {
    const err = String(res.error || 'embed failed');
    const ms = /daily|per day|allocation|neurons|quota/i.test(err) ? 6 * 3600_000 : (res.status === 429 ? 15 * 60_000 : 5 * 60_000);
    setEmbedBackoff(pid, ms, `${res.status || ''} ${err}`.trim());
  }
  return res;
}

export async function embedTexts(texts) {
  const list = (Array.isArray(texts) ? texts : []).map((t) => String(t || '').slice(0, MAX_EMBED_CHARS));
  if (!list.length) return { ok: true, vectors: [], provider: 'local' };
  const order = (config.embedProviders && config.embedProviders.length ? config.embedProviders : ['cloudflare', 'gemini', 'local']).filter((p) => EMBEDDERS[p]);
  if (!order.includes('local')) order.push('local');
  let lastErr = null;
  for (const pid of order) {
    if (pid !== 'local' && embedBlocked(pid)) continue;
    const res = await embedWith(pid, list);
    if (res.ok) return { ok: true, vectors: res.vectors, provider: pid, model: embedModelLabel(pid), dims: DIMS };
    lastErr = res.error || 'embed failed';
  }
  return { ok: false, error: String(lastErr || 'no embed provider').slice(0, 200), vectors: [] };
}

export async function buildKnowledgeIndex({ force = false } = {}) {
  const fresh = gatherSources();
  const byId = new Map();
  for (const c of fresh) {
    const id = sha(c.src + '\n' + c.text);
    if (!byId.has(id)) byId.set(id, { id, src: c.src, text: c.text });
  }
  const chunks = [...byId.values()].slice(0, MAX_CHUNKS);
  const srcHashes = chunks.map((c) => c.id).join(',');
  const hashNow = sha(srcHashes);
  const oldHashFile = `${DIR}/.hash`;
  const oldHash = exists(oldHashFile) ? readText(oldHashFile, 200).trim() : '';
  const oldMeta = readJson(META_PATH, null) || {};
  const order = (config.embedProviders && config.embedProviders.length ? config.embedProviders : ['cloudflare', 'gemini', 'local']).filter((p) => EMBEDDERS[p]);
  if (!order.includes('local')) order.push('local');
  let lastErr = null;

  for (const pid of order) {
    if (pid !== 'local' && embedBlocked(pid)) continue;
    if (pid === 'cloudflare' && !keypool.has('cloudflare')) continue;
    if (pid === 'gemini' && !keypool.has('gemini')) continue;
    const modelLabel = embedModelLabel(pid);
    const oldVec = readJson(VECTORS_PATH, null) || {};
    const sameSet = oldHash === hashNow && oldMeta.model === modelLabel;
    let vecs = {};
    if (!force && sameSet && oldVec.model === modelLabel) vecs = { ...(oldVec.vecs || {}) };
    const missing = chunks.filter((c) => !vecs[c.id]);
    // Fast path: nothing changed and all vectors already stored — avoid rewriting files/git blobs.
    if (!force && sameSet && !missing.length && chunks.length === Number(oldMeta.chunks || 0)) {
      return { ok: true, unchanged: true, ...oldMeta };
    }
    let embedError = null;
    if (missing.length) {
      const res = await embedWith(pid, missing.map((c) => `${c.src}: ${c.text}`));
      if (res.ok) {
        missing.forEach((c, i) => {
          const v = res.vectors[i];
          if (Array.isArray(v) && v.length) vecs[c.id] = quantize(v);
        });
      } else {
        embedError = String(res.error || 'embed error').slice(0, 200);
        lastErr = embedError;
        continue; // try next provider in the chain (local always succeeds)
      }
    }
    // Keep vectors only for live chunks.
    const cleanVecs = {};
    for (const c of chunks) if (vecs[c.id]) cleanVecs[c.id] = vecs[c.id];

    const now = new Date().toISOString();
    const sources = {};
    for (const c of chunks) sources[c.src] = (sources[c.src] || 0) + 1;
    writeJson(CHUNKS_PATH, { v: 1, at: now, chunks: chunks.map((c) => ({ id: c.id, src: c.src, text: c.text })) });
    writeJson(VECTORS_PATH, { v: 1, at: now, model: modelLabel, provider: pid, dims: DIMS, vecs: cleanVecs });
    writeText(oldHashFile, hashNow);
    const meta = {
      at: now, model: modelLabel, provider: pid, dims: DIMS, chunks: chunks.length,
      vectors: Object.keys(cleanVecs).length, sources,
      embedded: missing.length,
      reused: chunks.length - missing.length,
      bytes: { chunks: readText(CHUNKS_PATH, 0).length, vectors: readText(VECTORS_PATH, 0).length },
    };
    writeJson(META_PATH, meta);
    return { ok: true, ...meta };
  }
  return { ok: false, error: lastErr || 'no embed provider available' };
}

function tokenize(s) {
  const STOP = new Set(['и', 'в', 'во', 'не', 'что', 'он', 'на', 'я', 'с', 'со', 'как', 'а', 'то', 'все', 'она', 'так', 'его', 'но', 'да', 'ты', 'к', 'у', 'же', 'вы', 'за', 'бы', 'по', 'только', 'ее', 'мне', 'было', 'вот', 'от', 'меня', 'еще', 'нет', 'о', 'из', 'ему', 'теперь', 'когда', 'даже', 'ну', 'вдруг', 'ли', 'если', 'уже', 'или', 'ни', 'быть', 'был', 'него', 'до', 'вас', 'нибудь', 'опять', 'уж', 'вам', 'ведь', 'там', 'потом', 'себя', 'ничего', 'ей', 'может', 'они', 'тут', 'где', 'есть', 'надо', 'ней', 'для', 'мы', 'тебя', 'их', 'чем', 'была', 'сам', 'чтоб', 'без', 'будто', 'чего', 'раз', 'тоже', 'себе', 'под', 'будет', 'ж', 'тогда', 'кто', 'этот', 'того', 'потому', 'этого', 'какой', 'совсем', 'ним', 'здесь', 'этом', 'один', 'почти', 'мой', 'тем', 'чтобы', 'нее', 'сейчас', 'были', 'куда', 'зачем', 'всех', 'никогда', 'можно', 'при', 'наконец', 'два', 'об', 'другой', 'хоть', 'после', 'над', 'больше', 'тот', 'через', 'эти', 'нас', 'про', 'всего', 'них', 'какая', 'много', 'разве', 'эту', 'моя', 'впрочем', 'хорошо', 'свою', 'этой', 'перед', 'иногда', 'лучше', 'чуть', 'том', 'нельзя', 'такой', 'им', 'более', 'всегда', 'конечно', 'всю', 'между', 'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are', 'be', 'with', 'as', 'at', 'by', 'it', 'this', 'that', 'what', 'how', 'do', 'does', 'not']);
  const out = [];
  for (const m of String(s || '').toLowerCase().matchAll(/[a-zа-яё0-9]{3,}/gi)) {
    const w = m[0];
    if (STOP.has(w)) continue;
    // crude Russian stemming: strip common endings for lexical matching
    out.push(w.length > 5 && /[а-яё]/.test(w) ? w.replace(/(ами|ями|ого|его|ому|ему|ыми|ими|ой|ей|ая|яя|ое|ее|ые|ие|ов|ев|ам|ям|ом|ем|ах|ях|ую|юю|а|я|о|е|ы|и|у|ю|ь)$/, '') : w);
  }
  return out;
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export async function searchKnowledge(query, { k = 5, lexicalOnly = false, minScore = 0.05 } = {}) {
  const data = readJson(CHUNKS_PATH, null);
  const chunks = data && Array.isArray(data.chunks) ? data.chunks : [];
  if (!chunks.length) return { ok: true, results: [], reason: 'knowledge index is empty' };
  const vecStore = readJson(VECTORS_PATH, null);
  const vecs = (vecStore && vecStore.vecs) || {};
  const qTokens = tokenize(query);
  const qSet = new Set(qTokens);
  const metaNow = readJson(META_PATH, null) || {};
  const activeProvider = metaNow.provider || (String(metaNow.model || '').startsWith('gemini:') ? 'gemini' : String(metaNow.model || '').startsWith('local:') ? 'local' : 'cloudflare');
  let qVec = null;
  let semanticUsed = false;
  if (!lexicalOnly && qTokens.length) {
    const usable = !!EMBEDDERS[activeProvider] && (activeProvider === 'local' || !embedBlocked(activeProvider));
    if (usable) {
      const er = await embedWith(activeProvider, [String(query).slice(0, MAX_EMBED_CHARS)]);
      if (er.ok && er.vectors[0] && er.vectors[0].length) { qVec = er.vectors[0]; semanticUsed = true; }
    }
  }
  const docTokens = chunks.map((c) => tokenize(c.text));
  const df = new Map();
  for (const ts of docTokens) for (const w of new Set(ts)) df.set(w, (df.get(w) || 0) + 1);
  const N = chunks.length;
  const idf = (w) => Math.log(1 + (N - (df.get(w) || 0) + 0.5) / ((df.get(w) || 0) + 0.5));
  const results = [];
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const ts = docTokens[i];
    let lex = 0;
    if (qTokens.length && ts.length) {
      const tf = new Map();
      for (const w of ts) tf.set(w, (tf.get(w) || 0) + 1);
      for (const q of qSet) {
        const f = tf.get(q) || 0;
        if (f) lex += idf(q) * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * ts.length / 80));
      }
      // phrase bonus for exact bigrams from the query
      const ql = String(query).toLowerCase();
      if (ql.length > 12 && c.text.toLowerCase().includes(ql.slice(0, 40))) lex += 3;
      lex = lex / (1 + Math.sqrt(qSet.size) * 0.35);
    }
    let sem = 0;
    const v = qVec && vecs[c.id] ? dequantize(vecs[c.id]) : null;
    if (v) sem = Math.max(0, cosine(qVec, v));
    const score = semanticUsed && qVec ? 0.68 * sem + 0.32 * Math.min(1, lex / 4) : Math.min(1, lex / 8);
    if (score >= minScore) results.push({ src: c.src, text: c.text, score: Math.round(score * 1000) / 1000, lexical: Math.round(Math.min(1, lex / 8) * 1000) / 1000, semantic: Math.round(sem * 1000) / 1000 });
  }
  results.sort((a, b) => b.score - a.score);
  return { ok: true, semantic: semanticUsed, tokens: qTokens.length, results: results.slice(0, k) };
}

export function knowledgeBrief() {
  const meta = readJson(META_PATH, null);
  if (!meta) return { chunks: 0, vectors: 0, ready: false, provider: null };
  return { at: meta.at, chunks: meta.chunks, vectors: meta.vectors, sources: meta.sources || {}, model: meta.model, provider: meta.provider || null, dims: meta.dims, embedError: meta.embedError || null, ready: meta.vectors > 0 };
}
