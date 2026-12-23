// Meta-learning layer: transfers the bot's own learning methodology to the core:
// structured thematic memory (facts, review, forget, recall), progressive-disclosure skill
// catalog with skill induction, handoff/checkpoint compaction, tick metrics feedback,
// testable experiment ledger and infrastructure insights. All state lives in the private repo.
import fs from 'node:fs';
import path from 'node:path';
import { WS, exists, readText, readJson, writeText, writeJson, appendText } from './fsutil.mjs';
import { istanbulNow, config } from './config.mjs';
import { generateJson } from './llm.mjs';
import { loadNeeds } from './limits.mjs';
import * as keypool from './keypool.mjs';

export const MEMORY_JSON = 'remote/memory/core-memory.json';
export const MEMORY_MD = 'remote/memory/core-memory.md';
export const MEMORY_LOG = 'remote/learning/memory-log.md';
export const SKILLS_DIR = 'remote/learning/skills';
export const SKILLS_LOG = 'remote/learning/skills-log.md';
export const LESSONS_FILE = 'remote/learning/lessons.md';
export const JOURNAL_FILE = 'remote/learning/journal.md';
export const ARCHIVE_DIR = 'remote/learning/archive';
export const JOURNAL_DIGEST = 'remote/learning/journal-digest.md';
export const HANDOFF_FILE = 'remote/learning/handoff.md';
export const METRICS_FILE = 'remote/learning/metrics.json';
export const EXPERIMENTS_FILE = 'remote/learning/experiments.md';
export const META_FILE = 'remote/learning/meta.json';

export const MEMORY_TOPICS = ['platforms', 'providers', 'limits', 'audience', 'monetization', 'leads', 'projects', 'rules'];
const MEMORY_PER_TOPIC = 24;
const MEMORY_MAX = 180;
const SKILL_RULE_MAX = 240;
const SKILL_RULES_CAP = 24;

const STOP = new Set(['и', 'в', 'во', 'не', 'что', 'на', 'с', 'со', 'как', 'а', 'то', 'все', 'она', 'так', 'его', 'но', 'да', 'к', 'у', 'же', 'вы', 'за', 'бы', 'по', 'только', 'ее', 'мне', 'было', 'вот', 'от', 'меня', 'еще', 'нет', 'о', 'из', 'ему', 'теперь', 'когда', 'даже', 'ну', 'вдруг', 'ли', 'если', 'уже', 'или', 'ни', 'быть', 'был', 'него', 'до', 'вас', 'опять', 'вам', 'ведь', 'там', 'потом', 'себя', 'ничего', 'ей', 'может', 'они', 'тут', 'где', 'есть', 'надо', 'ней', 'для', 'мы', 'тебя', 'их', 'чем', 'была', 'сам', 'чтоб', 'без', 'чего', 'раз', 'тоже', 'себе', 'под', 'будет', 'тогда', 'кто', 'этот', 'того', 'потому', 'этого', 'какой', 'совсем', 'ним', 'здесь', 'этом', 'один', 'почти', 'мой', 'тем', 'чтобы', 'нее', 'сейчас', 'были', 'куда', 'зачем', 'всех', 'никогда', 'можно', 'при', 'два', 'об', 'другой', 'хоть', 'после', 'над', 'больше', 'тот', 'через', 'эти', 'нас', 'про', 'всего', 'них', 'какая', 'много', 'эту', 'моя', 'хорошо', 'свою', 'этой', 'перед', 'иногда', 'лучше', 'чуть', 'том', 'нельзя', 'такой', 'им', 'более', 'всегда', 'конечно', 'всю', 'между', 'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'were', 'have', 'has', 'not', 'but', 'you', 'your', 'can', 'will', 'only', 'all']);

function tokens(s) {
  const out = [];
  for (const m of String(s || '').toLowerCase().matchAll(/[a-zа-яё0-9]{3,}/g)) {
    let w = m[0];
    if (STOP.has(w)) continue;
    if (/[а-яё]/.test(w) && w.length > 5) w = w.replace(/(ами|ями|ого|его|ому|ему|ыми|ими|ой|ей|ая|яя|ое|ее|ые|ие|ов|ев|ам|ям|ом|ем|ах|ях|ую|юю|а|я|о|е|ы|и|у|ю|ь)$/, '');
    out.push(w);
  }
  return out;
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[ё]/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
}

function jaccard(a, b) {
  const A = new Set(tokens(a));
  const B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

const SECRET_RE = /(AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{20,}|[A-Za-z0-9_-]{36,}|(?:парол[ья]|password|passwd)\s*[:=]\s*\S{4,})/i;
const BAD_RULE = /(CORE_TEST_MODE\s*=\s*0|отключ(и|ать)\s+(тестовый|test)|(?<!бес)платн(ый|ые|ую)\s+(сервис|модел|подпис|тариф)|купить|оплатить|спам|массов(ые|ая|ую)\s+(рассылк|действ|подписк|лайк)|накрут)/i;
// Fabricated mechanics/models that do not exist in the core: never store as memory/skill/experiment.
export const FABRICATION_RE = /(\bp2p\b|p2p[-_ ]|quota_check|квантов[а-яёa-z0-9]*|нейропул[а-яёa-z0-9]*|децентрализованн[а-яёa-z0-9]*\s+(сет|пул)[а-яёa-z0-9]*|автономн[а-яёa-z0-9]*\s+прокси-сет[а-яёa-z0-9]*|блокчейн[- ]пул[а-яёa-z0-9]*|локальн[а-яёa-z0-9]*\s+(модел|llm|нейросет)[а-яёa-z0-9]*|имитаци[а-яёa-z0-9]*\s+(квот|упор)[а-яёa-z0-9]*|симуляци[а-яёa-z0-9]*\s+(квот|упор)[а-яёa-z0-9]*|имитир[а-яёa-z0-9]*\s+(квот|упор)[а-яёa-z0-9]*|имитируй\s+квот[а-яёa-z0-9]*|(квот|упор)[а-яёa-z0-9]*\s+через\s+`?self_edit`?)/i;

function cleanLine(s, max) {
  return String(s || '').replace(/\s+/g, ' ').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

function readMeta() { return readJson(META_FILE, null) || { at: null, memoryReviews: 0, skillsWritten: 0, compacts: 0 }; }
function writeMeta(patch = {}) {
  const m = { ...readMeta(), ...patch, at: new Date().toISOString() };
  writeJson(META_FILE, m);
  return m;
}

// ---------- Structured thematic memory ----------
export function readMemory() {
  const d = readJson(MEMORY_JSON, null);
  return d && Array.isArray(d.entries) ? d : { at: null, entries: [] };
}

function renderMemory(store) {
  const byTopic = new Map();
  for (const e of store.entries) {
    if (!byTopic.has(e.topic)) byTopic.set(e.topic, []);
    byTopic.get(e.topic).push(e);
  }
  let out = '# Память ядра Anti Social (структурированная)\n\n> Факты по темам (как MEMORY.md + темы): одна запись — один устойчивый факт; устаревшее удаляется/заменяется обзором памяти. Загружается в тик, ищется через recall/read_file, индексируется в базе знаний.\n';
  for (const t of MEMORY_TOPICS) {
    const list = byTopic.get(t) || [];
    out += `\n## ${t}\n` + (list.length ? list.map((e) => `- [${e.id} · ${e.at}] ${e.text}`).join('\n') + '\n' : '(пусто)\n');
  }
  return out;
}

function logMemory(line) {
  let cur = readText(MEMORY_LOG, 60000) || '# Журнал обзора памяти ядра\n';
  let out = cur.replace(/\s+$/, '') + `\n- ${line}\n`;
  if (out.length > 24000) out = '# Журнал обзора памяти ядра\n…[обрезано]\n' + out.slice(-20000);
  writeText(MEMORY_LOG, out);
}

export function memoryStatus() {
  const s = readMemory();
  const topics = {};
  for (const e of s.entries) topics[e.topic] = (topics[e.topic] || 0) + 1;
  const m = readMeta();
  return { facts: s.entries.length, topics, at: s.at || null, lastReviewAt: m.lastMemoryReviewAt || null, reviews: m.memoryReviews || 0 };
}

export function applyMemoryFacts(facts, meta = {}) {
  const store = readMemory();
  const entries = store.entries.slice();
  const added = [], skipped = [];
  const now = istanbulNow();
  for (const f of Array.isArray(facts) ? facts : []) {
    const raw = f && typeof f === 'object' ? f : { text: String(f || '') };
    let topic = String(raw.topic || '').toLowerCase().trim();
    if (!MEMORY_TOPICS.includes(topic)) topic = 'projects';
    const text = cleanLine(raw.text, 240);
    if (text.length < 16) { skipped.push({ reason: 'short', text }); continue; }
    if (SECRET_RE.test(text)) { skipped.push({ reason: 'secret', text: text.slice(0, 60) }); continue; }
    if (BAD_RULE.test(text)) { skipped.push({ reason: 'bad', text: text.slice(0, 60) }); continue; }
    if (FABRICATION_RE.test(text)) { skipped.push({ reason: 'fabricated', text: text.slice(0, 60) }); continue; }
    const nt = norm(text);
    const dup = entries.some((e) => norm(e.text) === nt || norm(e.text).includes(nt) || nt.includes(norm(e.text)) || jaccard(e.text, text) >= 0.72);
    if (dup) { skipped.push({ reason: 'duplicate', text: text.slice(0, 60) }); continue; }
    const id = `f-${now.date.replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6)}`;
    const entry = { id, topic, text, at: `${now.date} ${now.time}`, ...(meta.provider ? { by: `${meta.provider}/${meta.model || '?'}` } : {}) };
    entries.push(entry);
    added.push(entry);
  }
  // caps per topic and total (oldest dropped)
  const trimmed = [];
  const byTopic = new Map();
  for (const e of entries) {
    if (!byTopic.has(e.topic)) byTopic.set(e.topic, []);
    const arr = byTopic.get(e.topic);
    arr.push(e);
    if (arr.length > MEMORY_PER_TOPIC) arr.shift();
    byTopic.set(e.topic, arr);
  }
  for (const t of MEMORY_TOPICS) trimmed.push(...(byTopic.get(t) || []));
  const finalEntries = trimmed.slice(-MEMORY_MAX);
  if (added.length) {
    const out = { at: new Date().toISOString(), entries: finalEntries };
    writeJson(MEMORY_JSON, out);
    writeText(MEMORY_MD, renderMemory(out));
    logMemory(`[${now.date} ${now.time}] +${added.length} факт(ов): ${added.map((e) => `(${e.topic}) ${e.text.slice(0, 90)}`).join(' ; ').slice(0, 700)}`);
    writeMeta({ memoryFacts: finalEntries.length, memoryUpdatedAt: out.at });
  }
  return { added, skipped, total: finalEntries.length };
}

export function forgetMemory(matches) {
  const store = readMemory();
  const before = store.entries.length;
  const removed = [];
  const normMatches = (Array.isArray(matches) ? matches : [matches]).map((x) => norm(x)).filter((x) => x.length >= 6);
  if (!normMatches.length) return { removed };
  const keep = [];
  for (const e of store.entries) {
    const ne = norm(e.text);
    const hit = normMatches.some((m) => ne === m || ne.includes(m) || m.includes(ne) || jaccard(e.text, m) >= 0.62);
    if (hit) removed.push(e); else keep.push(e);
  }
  if (removed.length) {
    const now = istanbulNow();
    const out = { at: new Date().toISOString(), entries: keep };
    writeJson(MEMORY_JSON, out);
    writeText(MEMORY_MD, renderMemory(out));
    logMemory(`[${now.date} ${now.time}] −${removed.length} устаревших факт(ов): ${removed.map((e) => e.text.slice(0, 80)).join(' ; ').slice(0, 600)}`);
    writeMeta({ memoryFacts: keep.length, memoryUpdatedAt: out.at });
  }
  return { removed, before, after: keep.length };
}

export function memoryBrief({ maxChars = 1300 } = {}) {
  const s = readMemory();
  if (!s.entries.length) return '(пусто — обзор памяти добавит факты из тиков)';
  const by = new Map();
  for (const e of s.entries) {
    if (!by.has(e.topic)) by.set(e.topic, []);
    by.get(e.topic).push(e.text);
  }
  const parts = [];
  for (const t of MEMORY_TOPICS) {
    const list = by.get(t) || [];
    if (!list.length) continue;
    parts.push(`- ${t} (${list.length}): ${list.slice(-2).join(' | ')}`);
  }
  let out = parts.join('\n');
  if (out.length > maxChars) out = out.slice(0, maxChars) + '\n…';
  return out;
}

export function recallMemory(query, { k = 6 } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const qTok = new Set(tokens(q));
  if (!qTok.size) return [];
  const items = [];
  const store = readMemory();
  for (const e of store.entries) items.push({ src: 'core-memory', topic: e.topic, text: `${e.text} (${e.id} · ${e.at})`, raw: e.text });
  const shared = readText('remote/memory/shared.md', 3_000_000) || '';
  let section = '';
  for (const line of shared.split('\n')) {
    if (/^##\s+/.test(line)) { section = line.replace(/^#+\s*/, '').slice(0, 60); continue; }
    if (!/^[-*]\s+/.test(line)) continue;
    const text = line.replace(/^[-*]\s+/, '').trim();
    if (text.length < 14) continue;
    items.push({ src: 'shared.md', topic: section || 'memory', text, raw: text });
  }
  const ql = norm(q);
  const scored = [];
  for (const it of items) {
    const toks = new Set(tokens(it.raw));
    let inter = 0;
    for (const w of qTok) if (toks.has(w)) inter++;
    if (!inter) continue;
    let score = inter / qTok.size;
    if (ql.length >= 8 && norm(it.raw).includes(ql)) score += 0.5;
    scored.push({ ...it, score: Math.round(score * 1000) / 1000 });
  }
  scored.sort((a, b) => b.score - a.score);
  const out = [];
  const seen = [];
  for (const s of scored) {
    if (seen.some((x) => jaccard(x, s.raw) >= 0.8)) continue;
    seen.push(s.raw);
    out.push(s);
    if (out.length >= k) break;
  }
  return out;
}

export async function runMemoryReview({ force = false } = {}) {
  const meta = readMeta();
  if (!force && meta.lastMemoryReviewAt && Date.now() - Date.parse(meta.lastMemoryReviewAt) < 5 * 60_000) {
    return { ok: true, skipped: 'recently reviewed', at: meta.lastMemoryReviewAt };
  }
  const ticks = (readText('remote/learning/tick-log.jsonl', 3_000_000) || '').trim().split('\n').slice(-12)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const journalTail = (readText(JOURNAL_FILE, 3_000_000) || '').slice(-2200);
  const agentTail = (readText('remote/agent-log.md', 3_000_000) || '').slice(-2200);
  const existing = memoryBrief({ maxChars: 1800 });
  const system = `Ты — обзор долговременной памяти серверного ядра Anti Social (SMM-ядро Энди Моро / @street.camera.action, тестовый режим). Как у бота после каждого хода: извлеки только УСТОЙЧИВЫЕ факты, которые пригодятся в будущих тиках (аккаунты/сессии/платформы и их ограничения, рабочие бесплатные провайдеры/модели и их квоты, договорённости, результаты подач, найденные контакты/лиды, поведение аудитории, надёжные процедуры). НЕ записывай: одноразовые мысли, общие банальности, планы, правила-инструкции (для них есть плейбук и навыки), секреты/пароли/ключи/токены, персональные данные.
Формат: facts — до 2 новых фактов, каждый {topic, text}, topic строго из: ${MEMORY_TOPICS.join(', ')}; text 20–220 символов, одна запись — один факт, по-русски, конкретно (кто/что/где/итог), без дат-однодневок. Если нового устойчивого факта нет — facts: [].
forget — до 3 строк, опровергнутых или устаревших по свежим данным (цитируй начало старого факта). Если всё актуально — []. Не записывай выдуманные механики и сервисы (P2P-пулы, quota_check и т.п.), догадки и общие пожелания.
Верни строго JSON {"facts":[{"topic":"...","text":"..."}],"forget":["..."]}.`;
  const user = `Сейчас: ${istanbulNow().date} ${istanbulNow().time}. Период: последние тики.

=== ТЕКУЩАЯ ПАМЯТЬ ЯДРА ===
${existing}

=== ПОСЛЕДНИЕ ТИКИ ===
${ticks.map((t) => `- ${t.at}: ok=${t.ok} tools=${(t.tools || []).join(',')} errors=${t.errors || 0} | ${String(t.summary || '').slice(0, 200)}`).join('\n') || '(нет)'}

=== ХВОСТ ЖУРНАЛА ОБУЧЕНИЯ ===
${journalTail || '(пусто)'}

=== ХВОСТ AGENT-LOG ===
${agentTail || '(пусто)'}`;
  let res;
  try {
    res = await generateJson({ system, user, maxTokens: 900, temperature: 0.2, task: 'reflect', schema: { type: 'object', properties: { facts: { type: 'array', items: { type: 'object', properties: { topic: { type: 'string', enum: MEMORY_TOPICS }, text: { type: 'string' } }, required: ['topic', 'text'] } }, forget: { type: 'array', items: { type: 'string' } } }, required: ['facts'] } });
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
  if (!res || !res.ok) return { ok: false, error: String((res && res.error) || 'llm error').slice(0, 200) };
  const d = res.data || {};
  const forgotten = forgetMemory(Array.isArray(d.forget) ? d.forget : []);
  const applied = applyMemoryFacts(Array.isArray(d.facts) ? d.facts : [], { provider: res.provider, model: res.model });
  const at = new Date().toISOString();
  writeMeta({ lastMemoryReviewAt: at, memoryReviews: (meta.memoryReviews || 0) + 1, memoryFacts: applied.total });
  return { ok: true, at, provider: res.provider, model: res.model, added: applied.added, skipped: applied.skipped, removed: forgotten.removed, total: applied.total };
}

// ---------- Progressive skill catalog & skill induction ----------
function parseSkill(rel) {
  const t = readText(rel, 100000) || '';
  if (!t) return null;
  const titleMatch = t.match(/^#\s+(.+)$/m);
  const descMatch = t.match(/^>\s*(.+)$/m);
  const rules = (t.match(/^- /gm) || []).length;
  return {
    title: titleMatch ? titleMatch[1].trim() : rel,
    desc: descMatch && !/^-{3,}$/.test(descMatch[1].trim()) ? descMatch[1].trim().slice(0, 180) : (t.replace(/^---[\s\S]*?---\s*/m, '').split('\n').find((l) => l.trim() && !/^[#>]/.test(l) && !/^-{3,}$/.test(l.trim())) || '').trim().slice(0, 180),
    lines: t.split('\n').length,
    chars: t.length,
    rules,
    path: rel,
  };
}

export function skillsCatalog() {
  const out = [];
  const builtins = [
    { name: 'core-self', path: 'skills/core-self/SKILL.md' },
    { name: 'street-photo-smm', path: 'skills/street-photo-smm/SKILL.md' },
  ];
  for (const b of builtins) {
    const p = parseSkill(b.path);
    if (p) out.push({ name: b.name, builtin: true, ...p });
  }
  try {
    const abs = path.join(WS, SKILLS_DIR);
    if (fs.existsSync(abs)) {
      for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const rel = `${SKILLS_DIR}/${d.name}/SKILL.md`;
        const p = parseSkill(rel);
        if (p) out.push({ name: d.name, builtin: false, ...p });
      }
    }
  } catch {}
  return out;
}

export function readSkill(name) {
  const slug = cleanLine(name, 40).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) return { ok: false, error: 'нужно имя навыка' };
  for (const s of skillsCatalog()) {
    if (s.name === slug) {
      const text = readText(s.path, 9000) || '';
      return { ok: true, name: s.name, path: s.path, desc: s.desc, text, truncated: text.length >= 9000 };
    }
  }
  return { ok: false, error: `навык ${slug} не найден; есть: ${skillsCatalog().map((s) => s.name).join(', ')}` };
}

export function skillsBrief({ maxChars = 900 } = {}) {
  const cat = skillsCatalog().map((s) => `- ${s.name}: ${s.desc.slice(0, 110)} [${s.path}]`);
  const out = cat.join('\n') || '(каталог пуст)';
  return out.length > maxChars ? out.slice(0, maxChars) + '\n…' : out;
}

function slugify(name) {
  const raw = String(name || '').trim().toLowerCase();
  let slug = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  if (!slug) {
    const map = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya' };
    slug = raw.split('').map((ch) => map[ch] ?? ch).join('').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  }
  return slug.length >= 3 ? slug : '';
}

// Same operational topic → merge into one canonical skill instead of spawning variants.
const QUOTA_TOPIC_RE = /(квот|ротац|батч|кэш|лимит|упор|нагрузк)/i;
const KEY_TOPIC_RE = /(ключ|провайдер|запрос)/i;
function sameSkillTopic(a, b) {
  return QUOTA_TOPIC_RE.test(a) && QUOTA_TOPIC_RE.test(b) && KEY_TOPIC_RE.test(a) && KEY_TOPIC_RE.test(b);
}

export function saveSkill(skill, meta = {}) {
  if (!skill || typeof skill !== 'object') return { ok: false, error: 'skill: нужен объект' };
  let name = slugify(skill.name);
  if (!name) return { ok: false, error: 'skill: нужно имя (латиница kebab-case)' };
  if (['core-self', 'street-photo-smm'].includes(name)) return { ok: false, error: 'skill: встроенный навык не перезаписывается' };
  const description = cleanLine(skill.description || skill.desc, 160);
  if (description.length < 10) return { ok: false, error: 'skill: нужно описание 10–160 символов' };
  if (SECRET_RE.test(description) || BAD_RULE.test(description) || FABRICATION_RE.test(description)) return { ok: false, error: 'skill: описание отклонено фильтром' };
  let rules = Array.isArray(skill.rules) ? skill.rules : (typeof skill.rules === 'string' ? skill.rules.split('\n') : []);
  rules = rules.map((r) => cleanLine(r, SKILL_RULE_MAX)).filter((r) => r.length >= 8);
  rules = rules.map((r) => r.replace(/^[-*]\s*/, '')).filter((r) => !SECRET_RE.test(r) && !BAD_RULE.test(r) && !FABRICATION_RE.test(r));
  // Merge into an existing near-duplicate skill instead of proliferating variants.
  let mergedInto = null;
  for (const other of skillsCatalog()) {
    if (other.builtin || other.name === name) continue;
    const oRaw = readText(other.path, 100000) || '';
    const oRules = (oRaw.match(/^- .+$/gm) || []).map((l) => l.replace(/^- /, ''));
    const ds = jaccard(other.desc, description);
    const covered = oRules.length ? rules.filter((r) => oRules.some((x) => norm(x) === norm(r) || jaccard(x, r) >= 0.6)).length / Math.max(1, rules.length) : 0;
    const same = sameSkillTopic(other.desc, description);
    if ((ds >= 0.4 || same || (covered >= 0.5 && ds >= 0.2)) && (!mergedInto || oRules.length > mergedInto.rules)) mergedInto = { name: other.name, score: ds, rules: oRules.length };
  }
  if (mergedInto) {
    name = mergedInto.name;
  } else {
    const customCount = skillsCatalog().filter((s) => !s.builtin).length;
    if (customCount >= 36) return { ok: false, error: 'skill: каталог переполнен (36) — уточняй существующие навыки' };
  }
  const rel = `${SKILLS_DIR}/${name}/SKILL.md`;
  const existing = readText(rel, 100000) || '';
  const existingRules = (existing.match(/^- .+$/gm) || []).map((l) => l.replace(/^- /, ''));
  const added = [];
  for (const r of rules) {
    if (existingRules.some((x) => norm(x) === norm(r) || jaccard(x, r) >= 0.78)) continue;
    if (added.some((x) => norm(x) === norm(r) || jaccard(x, r) >= 0.78)) continue;
    added.push(r);
  }
  if (existing && !added.length && norm(parseSkill(rel)?.desc || '') === norm(description)) return { ok: false, skipped: true, error: 'без изменений' };
  if (!existing && !added.length) return { ok: false, error: 'skill: нужны правила (8–240 символов)' };
  const now = istanbulNow();
  const all = [...existingRules, ...added].slice(-SKILL_RULES_CAP);
  const body = `# ${name}\n\n> ${description}\n\n_Навык ядра Anti Social; обновлён ${now.date} ${now.time} (самообучение${meta.provider ? ' · ' + meta.provider + '/' + (meta.model || '?') : ''}). Загружается по необходимости: skill_read/read_file._\n\n## Правила\n${all.length ? all.map((r) => `- ${r}`).join('\n') + '\n' : ''}`;
  writeText(rel, body);
  let log = readText(SKILLS_LOG, 40000) || '# Журнал навыков ядра\n';
  let out = log.replace(/\s+$/, '') + `\n- [${now.date} ${now.time}] ${existing ? 'обновлён' : 'создан'} навык ${name} (+${added.length} правил): ${description.slice(0, 120)}\n`;
  if (out.length > 20000) out = '# Журнал навыков ядра\n…[обрезано]\n' + out.slice(-16000);
  writeText(SKILLS_LOG, out);
  const m = writeMeta({ skillsWritten: (readMeta().skillsWritten || 0) + 1 });
  return { ok: true, name, merged: !!mergedInto, description, added, total: all.length, path: rel, version: m.skillsWritten };
}

// ---------- Tick metrics (feedback / reward signal) ----------
function tickStats(arr) {
  const n = arr.length;
  if (!n) return { n: 0, okRate: null, avgSteps: null, avgErrors: null, avgEmpty: null };
  const sum = (f) => arr.reduce((a, t) => a + (Number(t[f]) || 0), 0);
  const ok = arr.filter((t) => t.ok).length;
  return {
    n,
    okRate: Math.round((ok / n) * 100),
    avgSteps: Math.round((sum('steps') / n) * 100) / 100,
    avgErrors: Math.round((sum('errors') / n) * 100) / 100,
    avgEmpty: Math.round((sum('emptyArgs') / n) * 100) / 100,
  };
}

export function computeMetrics({ persist = true } = {}) {
  const raw = readText('remote/learning/tick-log.jsonl', 3_000_000) || '';
  const ticks = raw.trim().split('\n').slice(-80).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const last = tickStats(ticks.slice(-15));
  const prev = tickStats(ticks.slice(-35, -15));
  const delta = (a, b) => (a === null || b === null ? null : Math.round((a - b) * 100) / 100);
  const out = {
    at: new Date().toISOString(),
    total: ticks.length,
    last,
    prev,
    trend: { okRate: delta(last.okRate, prev.okRate), errors: delta(last.avgErrors, prev.avgErrors), emptyArgs: delta(last.avgEmpty, prev.avgEmpty), steps: delta(last.avgSteps, prev.avgSteps) },
  };
  if (persist) { try { writeJson(METRICS_FILE, out); } catch {} }
  return out;
}

export function metricsBrief() {
  const m = computeMetrics();
  if (!m.last.n) return '(тиков пока нет)';
  const t = m.trend;
  const d = (v, inv = false) => (v === null ? '' : ` (${v > 0 ? '+' : ''}${v}${inv ? (v < 0 ? ' ✓' : v > 0 ? ' ⚠' : '') : ''})`);
  return `Тиков всего ${m.total}; последние ${m.last.n}: ok ${m.last.okRate}%${d(t.okRate)}, шагов ${m.last.avgSteps}${d(t.steps)}, ошибок ${m.last.avgErrors}${d(t.errors, true)}, пустых args ${m.last.avgEmpty}${d(t.emptyArgs, true)}.`;
}

// ---------- Testable experiment ledger ----------
const VERDICTS = ['confirmed', 'refuted', 'inconclusive'];

function readExperiments() {
  return (readText(EXPERIMENTS_FILE, 200000) || '').trim();
}

export function openExperiments() {
  const out = [];
  for (const line of readExperiments().split('\n')) {
    const m = line.match(/^- \[open ([^\]]+)\] (\S+) (.+?)(?: \| тест: (.*?))?(?: \| метрика: ((?:(?! \| автор:).)*))?(?: \| автор: .*)?$/);
    if (m && !/\[result /.test(line)) out.push({ id: m[2], at: m[1], hypothesis: m[3].trim(), test: (m[4] || '').trim(), metric: (m[5] || '').trim() });
  }
  const resolved = new Set();
  for (const line of readExperiments().split('\n')) {
    const m = line.match(/^- \[result [^\]]+\] (\S+) (confirmed|refuted|inconclusive)\b/);
    if (m) resolved.add(m[1]);
  }
  return out.filter((e) => !resolved.has(e.id));
}

export function addExperiment(exp, meta = {}) {
  if (!exp || typeof exp !== 'object') return { ok: false, error: 'experiment: нужен объект' };
  const hypothesis = cleanLine(exp.hypothesis, 220);
  const test = cleanLine(exp.test, 220);
  const metric = cleanLine(exp.metric, 140);
  if (hypothesis.length < 15) return { ok: false, error: 'experiment: гипотеза 15–220 символов' };
  if (BAD_RULE.test(hypothesis) || SECRET_RE.test(hypothesis) || FABRICATION_RE.test(hypothesis) || FABRICATION_RE.test(test)) return { ok: false, error: 'experiment: отклонено фильтром (нет такой механики в ядре)' };
  const open = openExperiments();
  if (open.some((e) => jaccard(e.hypothesis, hypothesis) >= 0.68)) return { ok: false, skipped: true, error: 'эксперимент уже открыт' };
  const now = istanbulNow();
  const id = `exp-${now.date.replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6)}`;
  let cur = readExperiments() || '# Проверяемые эксперименты ядра\n\n> Гипотеза → тест → метрика → результат. Открытые проверяются в самообучении; подтверждённые становятся способностями/навыками, опровергнутые — уроком (не тратить на них ходы).\n';
  if (open.length >= 12) return { ok: false, error: 'experiment: уже 12 открытых — сначала оцени открытые (experimentResult)' };
  let out = cur.replace(/\s+$/, '') + `\n- [open ${now.date} ${now.time}] ${id} ${hypothesis}${test ? ` | тест: ${test}` : ''}${metric ? ` | метрика: ${metric}` : ''}${meta.provider ? ` | автор: ${meta.provider}/${meta.model || '?'}` : ''}\n`;
  if (out.length > 30000) out = '# Проверяемые эксперименты ядра\n…[обрезано]\n' + out.slice(-24000);
  writeText(EXPERIMENTS_FILE, out);
  return { ok: true, id, hypothesis };
}

export function applyExperimentResult(res, meta = {}) {
  if (!res || typeof res !== 'object') return { ok: false, error: 'experimentResult: нужен объект' };
  const verdict = String(res.verdict || '').toLowerCase();
  if (!VERDICTS.includes(verdict)) return { ok: false, error: `verdict: одно из ${VERDICTS.join(', ')}` };
  const evidence = cleanLine(res.evidence, 240);
  if (evidence.length < 10) return { ok: false, error: 'нужно evidence 10–240 символов' };
  if (SECRET_RE.test(evidence)) return { ok: false, error: 'evidence отклонено фильтром (секрет)' };
  if (verdict !== 'inconclusive') {
    if (config.testMode) return { ok: false, error: 'в тестовом режиме засчитывается только inconclusive: реальных данных для подтверждения/опровержения нет' };
    if (/имитац|имитир|симуляц|смоделир|виртуальн/i.test(evidence)) return { ok: false, error: 'confirmed/refuted требует реальных измерений, а не имитации' };
  }
  const open = openExperiments();
  if (!open.length) return { ok: false, skipped: true, error: 'нет открытых экспериментов' };
  let target = null;
  const rid = String(res.id || res.experiment || '').trim();
  if (rid) target = open.find((e) => e.id === rid);
  if (!target) {
    let best = 0;
    for (const e of open) {
      const s = Math.max(jaccard(e.hypothesis, rid || res.hypothesis || evidence), norm(e.hypothesis).includes(norm(rid || res.hypothesis || '')) && rid ? 1 : 0);
      if (s > best) { best = s; target = e; }
    }
    if (best < 0.3) target = null;
  }
  if (!target) return { ok: false, error: 'не найден открытый эксперимент по id/гипотезе' };
  const now = istanbulNow();
  const cur = readExperiments();
  const out = cur.replace(/\s+$/, '') + `\n- [result ${now.date} ${now.time}] ${target.id} ${verdict}: ${evidence}${meta.provider ? ` (${meta.provider}/${meta.model || '?'})` : ''}\n`;
  writeText(EXPERIMENTS_FILE, out);
  return { ok: true, id: target.id, verdict, hypothesis: target.hypothesis, evidence };
}

export function experimentsBrief({ maxChars = 900 } = {}) {
  const open = openExperiments();
  const raw = readExperiments();
  const results = raw.split('\n').filter((l) => /^- \[result /.test(l)).slice(-4);
  const parts = [];
  if (open.length) parts.push('Открытые:\n' + open.slice(-6).map((e) => `- [${e.id}] ${e.hypothesis}${e.test ? ` | тест: ${e.test}` : ''}${e.metric ? ` | метрика: ${e.metric}` : ''}`).join('\n'));
  if (results.length) parts.push('Последние результаты:\n' + results.map((l) => l.replace(/^- /, '').slice(0, 200)).join('\n'));
  if (!parts.length) return '(открытых экспериментов нет — предложи проверяемую гипотезу)';
  const out = parts.join('\n');
  return out.length > maxChars ? out.slice(0, maxChars) + '\n…' : out;
}

// ---------- Infrastructure insights ----------
export function infraInsights() {
  const lines = [];
  try {
    const a = readJson('remote/learning/models/arena.json', null);
    if (a && a.models) {
      const rows = Object.entries(a.models).map(([key, v]) => ({ key, provider: v.provider || key.split(':')[0], rating: v.rating || 0, accuracy: v.accuracy || 0, runs: v.runs || 0 }));
      rows.sort((x, y) => y.rating - x.rating);
      const byProv = {};
      for (const r of rows) {
        const p = byProv[r.provider] || { best: 0, n: 0 };
        p.best = Math.max(p.best, r.rating);
        p.n++;
        byProv[r.provider] = p;
      }
      lines.push('Арена (топ бесплатных моделей по точности): ' + (rows.slice(0, 5).map((r) => `${r.key} ${r.rating}/${Math.round(r.accuracy * 100)}%`).join(' · ') || 'нет данных'));
      lines.push('По провайдерам: ' + Object.entries(byProv).sort((x, y) => y[1].best - x[1].best).map(([p, v]) => `${p} лучший ${v.best} (${v.n} мод.)`).join(' · '));
    }
  } catch {}
  try {
    const lim = (readText('remote/infra/limits.jsonl', 300000) || '').trim().split('\n').slice(-200)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (lim.length) {
      const by = {};
      for (const e of lim) {
        const p = e.provider || '?';
        by[p] = by[p] || { n: 0, kinds: {} };
        by[p].n++;
        by[p].kinds[e.kind || 'other'] = (by[p].kinds[e.kind || 'other'] || 0) + 1;
      }
      lines.push('Стены по лимитам (последние ' + lim.length + '): ' + Object.entries(by).sort((x, y) => y[1].n - x[1].n).slice(0, 6).map(([p, v]) => `${p} ${v.n} (${Object.entries(v.kinds).map(([k, c]) => k + ' ' + c).join(', ')})`).join(' · '));
    }
  } catch {}
  try {
    const b = keypool.brief();
    const pools = Object.entries((b && b.pools) || {}).filter(([, n]) => Number(n) > 0);
    if (pools.length) lines.push('Пулы ключей: ' + pools.map(([p, n]) => `${p} ${n}`).join(', '));
    if (b && Array.isArray(b.extras) && b.extras.length) lines.push('Доп. бесплатные провайдеры: ' + b.extras.map((e) => `${e.name} (${e.models} мод.${e.free ? '' : ', не помечен free'})`).join(', '));
  } catch {}
  try {
    const needs = loadNeeds().filter((n) => n.status !== 'done');
    lines.push('Открытые потребности провижининга: ' + (needs.length ? needs.slice(-6).map((n) => `${n.kind} ${n.target}`).join(', ') : 'нет'));
  } catch {}
  return lines.join('\n') || '(нет данных по инфраструктуре)';
}

// ---------- Compaction / handoff checkpoint ----------
export function writeHandoff() {
  const meta = readMeta();
  const state = readJson('remote/state.json', null) || {};
  const kb = readJson('remote/learning/knowledge/meta.json', null) || {};
  const a = readJson('remote/learning/models/arena.json', null) || {};
  const mem = memoryStatus();
  const cat = skillsCatalog();
  const lessonsN = (readText(LESSONS_FILE, 3_000_000).match(/^- \[/gm) || []).length;
  const autoN = (readText('skills/core-self/SKILL.md', 3_000_000).match(/^- \[auto /gm) || []).length;
  const evoTail = (readText('remote/learning/evolution.md', 100000) || '').trim().split('\n').slice(-3).map((l) => l.replace(/^- /, '').slice(0, 180));
  const openExp = openExperiments();
  const needs = loadNeeds().filter((n) => n.status !== 'done');
  const limitSum = readJson('remote/infra/limits.json', null) || {};
  const arenaRows = Object.entries(a.models || {}).map(([k, v]) => ({ k, rating: v.rating || 0 })).sort((x, y) => y.rating - x.rating);
  const m = computeMetrics({ persist: false });
  const lines = [
    '# Handoff / чекпойнт самообучения ядра (авто)',
    '',
    `_Обновлён ${istanbulNow().date} ${istanbulNow().time} (Istanbul). Сжатая сводка для быстрого старта тика и самообучения; полная история — в journal-digest.md, archive/, lessons.md, knowledge/._`,
    '',
    `- Циклов самообучения: ${state.selfLearnRuns || 0}; последний: ${state.selfLearnLastAt || '—'} (${state.selfLearnLastOk === false ? 'ошибка' : 'ok'}); правил: auto ${autoN}, уроков ${lessonsN}`,
    `- Память ядра: ${mem.facts} фактов по ${Object.keys(mem.topics).length} темам; обзоров памяти: ${mem.reviews}`,
    `- Навыки: ${cat.map((s) => s.name).join(', ')}`,
    `- База знаний: ${kb.chunks || 0} чанков / ${kb.vectors || 0} векторов (${kb.provider || '—'}); ${kb.at || '—'}`,
    `- Арена: раундов ${a.rounds || 0}; топ ${arenaRows[0] ? `${arenaRows[0].k} ${arenaRows[0].rating}` : '—'}`,
    `- Лимиты: всего ${limitSum.total || 0} упоров; потребности: ${needs.length ? needs.slice(-5).map((n) => `${n.kind} ${n.target}`).join(', ') : 'нет'}`,
    `- Тики: ${m.last.n ? metricsBrief() : 'нет данных'}`,
  ];
  if (openExp.length) lines.push(`- Открытые эксперименты (${openExp.length}): ${openExp.slice(-4).map((e) => `${e.id}: ${e.hypothesis.slice(0, 90)}`).join(' | ')}`);
  if (evoTail.length) lines.push('- Последние идеи фронтира: ' + evoTail.map((l) => l.slice(0, 120)).join(' | '));
  if (meta.lastCompact) lines.push(`- Последняя компактификация: ${meta.lastCompact}`);
  const text = lines.join('\n') + '\n';
  writeText(HANDOFF_FILE, text);
  return text;
}

export function handoffBrief({ maxChars = 1100 } = {}) {
  let t = readText(HANDOFF_FILE, 20000) || '';
  if (!t) { try { t = writeHandoff(); } catch {} }
  const body = t.replace(/^# .*\n+/, '').trim();
  return body.length > maxChars ? body.slice(0, maxChars) + '\n…' : (body || '(чекпойнт пуст)');
}

export function compactLearning() {
  const now = istanbulNow();
  const stamp = now.date.replace(/-/g, '');
  const res = { at: new Date().toISOString(), journalArchived: false, lessonsBefore: 0, lessonsAfter: 0, removedLessons: 0 };
  try { res.pruned = pruneFabricated(); } catch {}
  // ---- journal compaction ----
  try {
    const journal = readText(JOURNAL_FILE, 3_000_000) || '';
    if (journal.length > 24000) {
      const keepChars = 9000;
      let cut = journal.length - keepChars;
      const nl = journal.indexOf('\n', cut);
      if (nl > 0) cut = nl + 1;
      const old = journal.slice(0, cut);
      const tail = journal.slice(cut);
      appendText(`${ARCHIVE_DIR}/journal-${stamp}.md`, `\n### Архив журнала (${now.date} ${now.time})\n\n${old}\n`);
      writeText(JOURNAL_FILE, `- [${now.date} ${now.time}] журнал компактифицирован: старые записи в ${ARCHIVE_DIR}/journal-${stamp}.md; сводка в ${JOURNAL_DIGEST}\n${tail}`);
      res.journalArchived = true;
      res.journalArchivedChars = old.length;
    }
    // digest from growth ledger (always refresh; compact)
    const growth = (readText('remote/learning/growth.jsonl', 3_000_000) || '').trim().split('\n').slice(-60)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const rows = growth.map((g) => {
      const bits = [`${g.at || '?'} (${g.provider || '?'}/${g.model || '?'})`];
      if (g.applied) bits.push(`+${g.applied} правил`);
      if (g.motivationVersion) bits.push(`манифест v${g.motivationVersion}`);
      if (g.frontier) bits.push(`фронтир: ${String(g.frontier).slice(0, 100)}`);
      if (g.capability) bits.push(`способность: ${String(g.capability).slice(0, 90)}`);
      if (g.immunity) bits.push(`иммунитет: ${String(g.immunity).slice(0, 90)}`);
      if (g.memoryAdded) bits.push(`память +${g.memoryAdded}`);
      if (g.skill) bits.push(`навык ${String(g.skill).slice(0, 60)}`);
      if (g.experiment) bits.push(`эксперимент ${String(g.experiment).slice(0, 70)}`);
      if (g.experimentResult) bits.push(`итог эксперимента ${String(g.experimentResult).slice(0, 70)}`);
      return '- ' + bits.join(' · ');
    });
    const archived = (() => { try { return fs.readdirSync(path.join(WS, ARCHIVE_DIR)).filter((f) => f.startsWith('journal-')).sort().slice(-8); } catch { return []; } })();
    const digest = `# Дайджест журнала обучения (авто)\n\n_Обновлён ${now.date} ${now.time}. Последние ${rows.length} циклов; полный журнал и архив — remote/learning/archive/, lessons.md, knowledge/._\n\n` + (rows.join('\n') || '(пока пусто)') + (archived.length ? `\n\nАрхивы журнала: ${archived.join(', ')}` : '') + '\n';
    writeText(JOURNAL_DIGEST, digest);
  } catch (e) { res.journalError = String(e.message || e).slice(0, 160); }
  // ---- lessons dedupe/compaction ----
  try {
    const raw = readText(LESSONS_FILE, 3_000_000) || '';
    const lines = raw.split('\n').filter((l) => /^- \[/.test(l));
    res.lessonsBefore = lines.length;
    const kept = [];
    for (const l of lines) {
      const body = l.replace(/^- \[[^\]]*\]\s*/, '');
      if (BAD_RULE.test(body)) { res.removedLessons++; continue; }
      if (kept.some((k) => jaccard(k.body, body) >= 0.78)) { res.removedLessons++; continue; }
      kept.push({ line: l, body });
    }
    let finalKept = kept.slice(-90);
    if (finalKept.length < kept.length) {
      res.removedLessons += kept.length - finalKept.length;
      finalKept = finalKept.slice(-90);
    }
    if (finalKept.length !== lines.length) {
      if (raw.length) appendText(`${ARCHIVE_DIR}/lessons-${stamp}.md`, `\n### Архив уроков до компактификации (${now.date} ${now.time})\n\n${raw}\n`);
      writeText(LESSONS_FILE, finalKept.map((k) => k.line).join('\n') + (finalKept.length ? '\n' : ''));
    }
    res.lessonsAfter = finalKept.length;
  } catch (e) { res.lessonsError = String(e.message || e).slice(0, 160); }
  try { writeHandoff(); } catch {}
  writeMeta({ lastCompact: new Date().toISOString(), compacts: (readMeta().compacts || 0) + 1 });
  return res;
}

function dedupeSkills() {
  const removed = [];
  let mergedRules = 0;
  const cat = skillsCatalog().filter((s) => !s.builtin);
  if (cat.length < 2) return { removed, mergedRules };
  const info = cat.map((s) => {
    const raw = readText(s.path, 100000) || '';
    const rules = (raw.match(/^- .+$/gm) || []).map((l) => l.replace(/^- /, ''));
    return { name: s.name, path: s.path, desc: s.desc, raw, rules };
  });
  const order = info.slice().sort((a, b) => b.rules.length - a.rules.length || a.name.localeCompare(b.name));
  const kept = [];
  for (const cur of order) {
    const parent = kept.find((k) => {
      if (jaccard(k.desc, cur.desc) >= 0.35 || sameSkillTopic(k.desc, cur.desc)) return true;
      const cov = cur.rules.filter((r) => k.rules.some((x) => norm(x) === norm(r) || jaccard(x, r) >= 0.65)).length / Math.max(1, cur.rules.length);
      return cur.rules.length > 0 && cov >= 0.45;
    });
    if (!parent) { kept.push(cur); continue; }
    for (const r of cur.rules) {
      if (r.length < 8 || r.length > SKILL_RULE_MAX) continue;
      if (SECRET_RE.test(r) || BAD_RULE.test(r) || FABRICATION_RE.test(r)) continue;
      if (parent.rules.some((x) => norm(x) === norm(r) || jaccard(x, r) >= 0.78)) continue;
      if (parent.rules.length >= SKILL_RULES_CAP) break;
      parent.rules.push(r); mergedRules++;
    }
    const header = parent.raw.split('## Правила')[0].replace(/\s+$/, '');
    writeText(parent.path, `${header}\n\n## Правила\n${parent.rules.map((r) => `- ${r}`).join('\n')}\n`);
    fs.rmSync(path.dirname(path.join(WS, cur.path)), { recursive: true, force: true });
    removed.push(cur.name);
  }
  return { removed, mergedRules };
}

export function pruneFabricated() {
  const now = istanbulNow();
  const res = { skillsRemoved: [], skillRulesRemoved: 0, memoryRemoved: 0, lessonsRemoved: 0, coreLinesRemoved: 0, capabilityLinesRemoved: 0, evolutionLinesRemoved: 0, experimentsRemoved: 0 };
  // memory
  try {
    const store = readMemory();
    const kept = store.entries.filter((e) => !FABRICATION_RE.test(e.text));
    if (kept.length !== store.entries.length) {
      res.memoryRemoved = store.entries.length - kept.length;
      const out = { at: new Date().toISOString(), entries: kept };
      writeJson(MEMORY_JSON, out);
      writeText(MEMORY_MD, renderMemory(out));
    }
  } catch {}
  // custom skills
  try {
    const abs = path.join(WS, SKILLS_DIR);
    if (fs.existsSync(abs)) {
      for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const rel = `${SKILLS_DIR}/${d.name}/SKILL.md`;
        const t = readText(rel, 100000) || '';
        if (!t) continue;
        const lines = t.split('\n');
        const desc = parseSkill(rel);
        if (desc && FABRICATION_RE.test(desc.desc)) {
          fs.rmSync(path.join(abs, d.name), { recursive: true, force: true });
          res.skillsRemoved.push(d.name);
          continue;
        }
        const rules = lines.filter((l) => /^- /.test(l));
        const badRules = rules.filter((l) => FABRICATION_RE.test(l));
        if (badRules.length) {
          res.skillRulesRemoved += badRules.length;
          // A skill built on fabricated mechanics is unreliable as a whole — drop it.
          fs.rmSync(path.join(abs, d.name), { recursive: true, force: true });
          res.skillsRemoved.push(d.name);
        }
      }
    }
  } catch {}
  try {
    const d = dedupeSkills();
    if (d.removed.length) { res.skillsRemoved.push(...d.removed); res.skillRulesMerged = d.mergedRules; }
  } catch {}
  // lessons
  try {
    const raw = readText(LESSONS_FILE, 3_000_000) || '';
    const lines = raw.split('\n').filter((l) => /^- \[/.test(l));
    const kept = lines.filter((l) => !FABRICATION_RE.test(l));
    if (kept.length !== lines.length) {
      res.lessonsRemoved = lines.length - kept.length;
      if (raw.length) appendText(`${ARCHIVE_DIR}/pruned-${now.date.replace(/-/g, '')}.md`, `\n### Удалённые выдуманные уроки (${now.date} ${now.time})\n\n${lines.filter((l) => FABRICATION_RE.test(l)).join('\n')}\n`);
      writeText(LESSONS_FILE, kept.join('\n') + (kept.length ? '\n' : ''));
    }
  } catch {}
  // core-self auto lines only (manual base rules stay)
  try {
    const core = 'skills/core-self/SKILL.md';
    const raw = readText(core, 100000) || '';
    if (raw) {
      const lines = raw.split('\n');
      const bad = (l) => /^- \[auto /.test(l) && FABRICATION_RE.test(l);
      const kept = lines.filter((l) => !bad(l));
      if (kept.length !== lines.length) {
        res.coreLinesRemoved = lines.length - kept.length;
        writeText(core, kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n');
      }
    }
  } catch {}
  // capabilities / evolution lines
  for (const [rel, key] of [['remote/learning/capabilities.md', 'capabilityLinesRemoved'], ['remote/learning/evolution.md', 'evolutionLinesRemoved']]) {
    try {
      const raw = readText(rel, 200000) || '';
      if (!raw) continue;
      const lines = raw.split('\n');
      const kept = lines.filter((l) => !(FABRICATION_RE.test(l) && /^- \[/.test(l)));
      if (kept.length !== lines.length) {
        res[key] = lines.length - kept.length;
        writeText(rel, kept.join('\n').replace(/\s+$/, '') + '\n');
      }
    } catch {}
  }
  // immunity rules with fabricated mechanics
  try {
    const mdRel = 'remote/learning/immunities.md';
    const raw = readText(mdRel, 200000) || '';
    if (raw) {
      const lines = raw.split('\n');
      const kept = lines.filter((l) => !(/^- /.test(l) && FABRICATION_RE.test(l)));
      if (kept.length !== lines.length) {
        res.immunityRulesRemoved = lines.length - kept.length;
        writeText(mdRel, kept.join('\n').replace(/\s+$/, '') + '\n');
      }
    }
    const jsRel = 'remote/learning/immunities.json';
    const st = readJson(jsRel, null);
    if (st) {
      let changed = false;
      const entries = (st.entries || []).filter((e) => {
        const bad = FABRICATION_RE.test(`${e.title || ''} ${e.remedy || ''} ${e.prevention || ''}`);
        if (bad) changed = true;
        return !bad;
      });
      const rules = (st.rules || []).filter((r) => {
        const bad = FABRICATION_RE.test(r);
        if (bad) changed = true;
        return !bad;
      });
      if (changed) {
        res.immunityRulesRemoved = (res.immunityRulesRemoved || 0) + ((st.rules || []).length - rules.length);
        writeJson(jsRel, { ...st, entries, rules, at: new Date().toISOString() });
      }
    }
  } catch {}
  // open experiments with fabricated mechanics
  try {
    const raw = readText(EXPERIMENTS_FILE, 200000) || '';
    if (raw) {
      const lines = raw.split('\n');
      const kept = lines.filter((l) => !(/^- \[open /.test(l) && FABRICATION_RE.test(l)));
      if (kept.length !== lines.length) {
        res.experimentsRemoved = lines.length - kept.length;
      }
      let invalidated = 0;
      const fixed = kept.map((l) => {
        const m = l.match(/^- \[result ([^\]]+)\] (\S+) (confirmed|refuted): (.*)$/);
        if (m && /имитац|имитир|симуляц|смоделир|виртуальн/i.test(m[4])) {
          invalidated++;
          return `- [result ${m[1]}] ${m[2]} inconclusive: [аннулировано: вывод по имитации без реальных данных] ${m[4]}`;
        }
        return l;
      });
      if (invalidated) res.experimentsInvalidated = invalidated;
      if (kept.length !== lines.length || invalidated) writeText(EXPERIMENTS_FILE, fixed.join('\n').replace(/\s+$/, '') + '\n');
    }
  } catch {}
  return res;
}

export function metaStatus() {
  const mem = memoryStatus();
  const cat = skillsCatalog();
  const m = computeMetrics({ persist: false });
  const open = openExperiments();
  return {
    at: new Date().toISOString(),
    memory: { facts: mem.facts, topics: Object.keys(mem.topics).length, lastReviewAt: mem.lastReviewAt, reviews: mem.reviews },
    skills: { count: cat.length, custom: cat.filter((s) => !s.builtin).map((s) => s.name), builtin: cat.filter((s) => s.builtin).map((s) => s.name) },
    experiments: { open: open.length },
    metrics: { totalTicks: m.total, last: m.last, trend: m.trend },
    meta: (() => { const x = readMeta(); return { skillsWritten: x.skillsWritten || 0, compacts: x.compacts || 0, memoryReviews: x.memoryReviews || 0, lastCompact: x.lastCompact || null }; })(),
    journal: { bytes: (readText(JOURNAL_FILE, 3_000_000) || '').length, digestBytes: (readText(JOURNAL_DIGEST, 200000) || '').length },
    handoffAt: (() => { try { return fs.statSync(path.join(WS, HANDOFF_FILE)).mtime.toISOString(); } catch { return null; } })(),
  };
}

export function metaBlockForSelfLearn() {
  return [
    `=== СТРУКТУРИРОВАННАЯ ПАМЯТЬ ЯДРА (темы; не дублируй; устаревшее — в forget) ===\n${memoryBrief({ maxChars: 1200 })}`,
    `=== КАТАЛОГ НАВЫКОВ (skill — только новая/уточнённая процедура; name kebab-case, description 10–140, rules 1–6) ===\n${skillsBrief({ maxChars: 900 })}`,
    `=== МЕТРИКИ ТИКОВ И ТРЕНД ===\n${metricsBrief()}`,
    `=== ОТКРЫТЫЕ ЭКСПЕРИМЕНТЫ (оцени ранее открытые в experimentResult с evidence; experiment — один новый проверяемый) ===\n${experimentsBrief({ maxChars: 800 })}`,
    `=== ИНФРА-ИНСАЙТЫ (сильные/слабые провайдеры, стены, пулы, потребности) ===\n${infraInsights()}`,
    `=== ЧЕКПОЙНТ САМООБУЧЕНИЯ (handoff) ===\n${handoffBrief({ maxChars: 900 })}`,
  ].join('\n\n');
}
