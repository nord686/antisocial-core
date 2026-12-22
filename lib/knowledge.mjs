// Long-term hybrid knowledge base (lexical BM25-ish + Cloudflare Workers AI free embeddings).
// Runs inside the existing process; persists compactly in the state repo.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';
import { WS, exists, readText, readJson, writeText, writeJson } from './fsutil.mjs';

const DIR = 'remote/learning/knowledge';
const CHUNKS_PATH = `${DIR}/chunks.json`;
const VECTORS_PATH = `${DIR}/vectors.json`;
const META_PATH = `${DIR}/meta.json`;
const EMBED_MODEL = '@cf/google/embeddinggemma-300m';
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
    { rel: 'remote/memory/shared.md', cap: 36, weight: 1 },
    { rel: 'mission.md', cap: 12, weight: 1 },
    { rel: 'skills/street-photo-smm/SKILL.md', cap: 55, weight: 1, even: true },
  ];
  for (const rel of walkRel('remote/learning/knowledge/notes')) docs.push({ rel, cap: 12, weight: 1 });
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

export async function embedTexts(texts) {
  const list = (Array.isArray(texts) ? texts : []).map((t) => String(t || '').slice(0, MAX_EMBED_CHARS));
  if (!list.length) return { ok: true, vectors: [] };
  if (!config.cfToken || !config.cfAccountId) return { ok: false, error: 'cloudflare token/account not set', vectors: [] };
  const url = `https://api.cloudflare.com/client/v4/accounts/${config.cfAccountId}/ai/run/${EMBED_MODEL}`;
  const vectors = [];
  const BATCH = 12;
  try {
    for (let i = 0; i < list.length; i += BATCH) {
      const batch = list.slice(i, i + BATCH);
      let lastErr = '';
      for (let attempt = 1; attempt <= 2; attempt++) {
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${config.cfToken}` },
          body: JSON.stringify({ text: batch }),
          signal: AbortSignal.timeout(45000),
        });
        let j = null; try { j = await r.json(); } catch {}
        const data = j && j.result && Array.isArray(j.result.data) ? j.result.data : null;
        if (r.ok && data && data.length === batch.length) {
          for (const v of data) vectors.push(Array.isArray(v) ? v : []);
          lastErr = '';
          break;
        }
        lastErr = (j && j.errors && j.errors[0] && j.errors[0].message) || `HTTP ${r.status}`;
        if (attempt === 1) await sleep(1200);
      }
      if (lastErr) return { ok: false, error: String(lastErr).slice(0, 200), vectors };
    }
    return { ok: true, vectors };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200), vectors };
  }
}

export async function buildKnowledgeIndex({ force = false } = {}) {
  const fresh = gatherSources();
  const byId = new Map();
  for (const c of fresh) {
    const id = sha(c.src + '\n' + c.text);
    if (!byId.has(id)) byId.set(id, { id, src: c.src, text: c.text });
  }
  const chunks = [...byId.values()].slice(0, MAX_CHUNKS);
  const oldVec = readJson(VECTORS_PATH, null) || {};
  const oldMeta = readJson(META_PATH, null) || {};
  const srcHashes = chunks.map((c) => c.id).join(',');
  const oldHashFile = `${DIR}/.hash`;
  const oldHash = exists(oldHashFile) ? readText(oldHashFile, 200).trim() : '';
  const sameSet = oldHash === sha(srcHashes) && oldMeta.model === EMBED_MODEL;

  let vecs = {};
  if (force || !sameSet || oldVec.model !== EMBED_MODEL) vecs = {};
  else vecs = { ...(oldVec.vecs || {}) };

  const missing = chunks.filter((c) => !vecs[c.id]);
  // Fast path: nothing changed and all vectors already stored — avoid rewriting files/git blobs.
  if (!force && sameSet && oldMeta.model === EMBED_MODEL && !missing.length && chunks.length === Number(oldMeta.chunks || 0)) {
    return { ok: true, unchanged: true, ...oldMeta };
  }
  let embedError = null;
  if (missing.length) {
    const res = await embedTexts(missing.map((c) => `${c.src}: ${c.text}`));
    if (res.ok) {
      missing.forEach((c, i) => {
        const v = res.vectors[i];
        if (Array.isArray(v) && v.length) vecs[c.id] = quantize(v);
      });
    } else embedError = res.error;
  }
  // Keep vectors only for live chunks.
  const liveIds = new Set(chunks.map((c) => c.id));
  const cleanVecs = {};
  for (const c of chunks) if (vecs[c.id]) cleanVecs[c.id] = vecs[c.id];

  const now = new Date().toISOString();
  const sources = {};
  for (const c of chunks) sources[c.src] = (sources[c.src] || 0) + 1;
  writeJson(CHUNKS_PATH, { v: 1, at: now, chunks: chunks.map((c) => ({ id: c.id, src: c.src, text: c.text })) });
  writeJson(VECTORS_PATH, { v: 1, at: now, model: EMBED_MODEL, dims: DIMS, vecs: cleanVecs });
  writeText(oldHashFile, sha(srcHashes));
  const meta = {
    at: now, model: EMBED_MODEL, dims: DIMS, chunks: chunks.length,
    vectors: Object.keys(cleanVecs).length, sources,
    embedded: missing.length - (embedError ? missing.length : 0),
    reused: chunks.length - missing.length,
    ...(embedError ? { embedError } : {}),
    bytes: { chunks: readText(CHUNKS_PATH, 0).length, vectors: readText(VECTORS_PATH, 0).length },
  };
  writeJson(META_PATH, meta);
  return { ok: true, ...meta, ...(embedError && !Object.keys(cleanVecs).length ? { error: embedError } : {}) };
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
  let qVec = null;
  let semanticUsed = false;
  if (!lexicalOnly && qTokens.length) {
    const er = await embedTexts([query]);
    if (er.ok && er.vectors[0] && er.vectors[0].length) { qVec = er.vectors[0]; semanticUsed = true; }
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
  if (!meta) return { chunks: 0, vectors: 0, ready: false };
  return { at: meta.at, chunks: meta.chunks, vectors: meta.vectors, sources: meta.sources || {}, model: meta.model, dims: meta.dims, embedError: meta.embedError || null, ready: meta.vectors > 0 };
}
