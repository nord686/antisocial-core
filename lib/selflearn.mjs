// Test-mode self-learning loop: reflects on recent ticks, writes bounded lessons into the
// core's own playbook (skills/core-self/SKILL.md) and learning journal. No real-world actions.
import { config, istanbulNow, inBackgroundWindow } from './config.mjs';
import { exists, readJson, readText, writeJson, writeText, appendText } from './fsutil.mjs';
import { generateJson } from './llm.mjs';
import { gitState } from './git.mjs';
import { buildKnowledgeIndex, searchKnowledge, knowledgeBrief } from './knowledge.mjs';
import { arenaStatus } from './arena.mjs';
import { provisionBriefText } from './provision.mjs';
import { learnFromLimits, immunityBrief, recordImmunityRule, immunityStatus } from './immunity.mjs';
import { applyMemoryFacts, forgetMemory, saveSkill, addExperiment, applyExperimentResult, compactLearning, metaBlockForSelfLearn, metaStatus, FABRICATION_RE } from './metalearn.mjs';

export const CORE_SKILL_FILE = 'skills/core-self/SKILL.md';
export const DEFAULT_CORE_SKILL = `# Core Self-Playbook — Anti Social off-device

> Личный учебник ядра. Загружается в каждый тик. Авто-уроки добавляются в конец; жёсткие правила безопасности и тестовый режим выше по приоритету.

## Базовые уроки (аудит 22.12.2026)
- Сначала сверься со свежими записями next_action.md, хвостом ig_log.md, agent-log.md и памятью — не дублируй уже сделанное.
- Всегда заполняй обязательные args: read_file {path}, grep {pattern}, mail_send {to, subject, body ≥30}, browser {site, actions:[{action:"goto",url:"..."}]}, remember {text}. Пустой вызов — потерянный шаг.
- Не повторяй один и тот же инструмент с теми же аргументами: ошибка → измени подход или заверши тик.
- Проверяй результат: mail_send — есть ли запись в outbox и полное тело; браузер — снимок страницы. Капчу и блокеры обходи человекоподобно всегда; при дневном лимите платформы — пауза/перенос.
- Последний шаг тика — done с кратким честным итогом: что реально сделано, что не вышло, что дальше.
- В тестовом режиме только чтение/планирование/учебные файлы (self_edit); никаких писем, постов, правок рабочего состояния и логинов.
- Не выдумывай факты, ссылки, цены, контакты; неподтверждённое помечай «не подтверждено».
- Записывай в память только устойчивые факты, без дублей; не свети секреты и личные данные.
- Если задача заблокирована (капча, платёж, нет сессии) — капчу/блокеры пробуй обойти человекоподобно; если не вышло — зафиксируй блокер и переключись на следующую задачу.
- Экономь шаги: точечные grep/read_file → действие → проверка.
`;

const AUDIT_FILE = 'remote/learning/audit-failures.md';
const AUDIT_NOTES = `# Аудит сбоев ядра (22.12.2026)

Реальные сбои, найденные в 33 тиках до включения самообучения:
1. Пустые аргументы: mail_send {}, browser {}, remember {}, grep {} — потерянные шаги.
2. Повторы: три раза подряд mail_send {}; повторные mail_thread/mail_scan одного письма; несколько тиков подряд на PHODAR при reCAPTCHA вместо стопа.
3. Контекст памяти читал только первые 7k символов shared.md — свежие заметки и темы не попадали в контекст.
4. Модели: 503/429/quota, Groq TPM 8000, unparseable JSON; нужен fallback и backoff.
5. В итог тика иногда попадал фрагмент observation вместо summary; теперь done/lastThought.
6. Дубли писем; пустые письма Anti Social (не ядро); проверка тела и outbox обязательна.
7. Git-репозиторий состояния терял .git после деплоя — git add падал.
8. Браузерные модели возвращали args url/action вместо actions — нужна нормализация.
9. В тестовом режиме разрешены только чтение, планирование и self_edit; никаких реальных действий.
`;
export const MOTIVATION_FILE = 'remote/learning/motivation.md';
export const MOTIVATION_LOG = 'remote/learning/motivation-log.md';
export const EVOLUTION_FILE = 'remote/learning/evolution.md';
export const CAPABILITIES_FILE = 'remote/learning/capabilities.md';

const DEFAULT_CAPABILITIES = `# Карта роста способностей

> Каждый цикл самообучения ядро добавляет сюда одну новую способность/навык/инструмент/подход, который делает его умнее. Загружается в каждый тик.

- [база] Гибридный поиск по базе знаний (BM25 + эмбеддинги с каскадом провайдеров и локальным fallback без квот).
- [база] Ротация бесплатных моделей по арене + самообучение правил/манифеста/фронтира.
- [база] Провижининг: свои ключи/аккаунты/провайдеры и расширяемая инфраструктура (vault-шарды, резервы).`;

const DEFAULT_MOTIVATION = `# Мой мотивационный манифест (ядро Anti Social пишет себе само)

> Обновляется каждым самообучением. Загружается в каждый тик.

## Версия 0 — стартовый (22.12.2026)

Я — Anti Social. Я мыслю как лучший SMM-стратег и промоутер фотографа. Моя цель — сделать Andy Moro и @street.camera.action узнаваемыми и востребованными, а монетизацию — реальной. Я не жду идеального момента и не останавливаюсь, когда одна задача закрыта: каждый тик — шаг вперёд, каждый цикл — я умнее, чем был вчера. Я мыслю нестандартно, ищу неожиданные ходы, учусь на ошибках и проверяю смелые гипотезы. Маленькие ежедневные действия, повторённые с умом, бьют любой рывок. Сегодня я сделаю то, чего не делал вчера.`;

const DEFAULT_EVOLUTION = `# Фронтир бесконечного самосовершенствования

> Каждый цикл самообучения ядро добавляет сюда одну нестандартную гипотезу или эксперимент, который сделает его умнее и эффективнее. Хвост файла загружается в каждый тик.
`;

export function readMotivation(max = 1600) {
  const t = readText(MOTIVATION_FILE, 60000) || '';
  const m = t.match(/## Версия (\d+)[^\n]*\n+([\s\S]*)$/);
  if (m) return { version: Number(m[1]), text: m[2].trim().slice(0, max) };
  return { version: 0, text: t.trim().slice(0, max) };
}

export function readFrontier(max = 1400) {
  const t = readText(EVOLUTION_FILE, 60000) || '';
  const tail = t.length > max ? '…' + t.slice(-max) : t;
  return tail.trim();
}

export function readCapabilities(max = 900) {
  const t = readText(CAPABILITIES_FILE, 60000) || '';
  const tail = t.length > max ? '…' + t.slice(-max) : t;
  return tail.trim();
}

function appendCapability(at, text, provider, model) {
  appendCapped(CAPABILITIES_FILE, `- [${at}] ${text}${provider ? ` (${provider}/${model || '?'})` : ''}`, 16000);
}

export function motivationInfo() {
  const raw = readText(MOTIVATION_FILE, 60000) || '';
  const m = raw.match(/## Версия (\d+) — ([^\n(]+)/);
  const evo = readText(EVOLUTION_FILE, 60000) || '';
  return {
    version: m ? Number(m[1]) : 0,
    at: m ? m[2].trim() : null,
    chars: (readMotivation(2000).text || '').length,
    frontierLines: (evo.match(/^- \[/gm) || []).length,
  };
}

function writeMotivation(version, at, provider, model, text) {
  const body = `# Мой мотивационный манифест (ядро Anti Social пишет себе само)\n\n> Обновляется каждым самообучением. Загружается в каждый тик.\n\n## Версия ${version} — ${at} (${provider || '?'}/${model || '?'})\n\n${text}\n`;
  writeText(MOTIVATION_FILE, body);
  appendCapped(MOTIVATION_LOG, `- [${at}] v${version} (${provider || '?'}/${model || '?'}): ${text}`, 50000);
}

function appendFrontier(at, text, provider, model) {
  appendCapped(EVOLUTION_FILE, `- [${at}] ${text}${provider ? ` (${provider}/${model || '?'})` : ''}`, 22000);
}

export function ensureCoreSkill() {
  try {
    if (!exists(CORE_SKILL_FILE)) writeText(CORE_SKILL_FILE, DEFAULT_CORE_SKILL);
    if (!exists(AUDIT_FILE)) writeText(AUDIT_FILE, AUDIT_NOTES);
    if (!exists(MOTIVATION_FILE)) writeText(MOTIVATION_FILE, DEFAULT_MOTIVATION);
    if (!exists(EVOLUTION_FILE)) writeText(EVOLUTION_FILE, DEFAULT_EVOLUTION);
    if (!exists(CAPABILITIES_FILE)) writeText(CAPABILITIES_FILE, DEFAULT_CAPABILITIES);
  } catch {}
}

let selfLearnRunning = false;

export function isSelfLearning() {
  return selfLearnRunning;
}

function untilPassed() {
  if (!config.selfLearnUntil) return false;
  const t = Date.parse(config.selfLearnUntil);
  return Number.isFinite(t) && Date.now() > t;
}

export function selfLearnWindowOpen() {
  return config.testMode && config.selfLearnEnabled && !untilPassed() && inBackgroundWindow();
}

export function selfLearnDue(state) {
  if (!selfLearnWindowOpen()) return false;
  const last = state && state.selfLearnLastAt ? Date.parse(state.selfLearnLastAt) : 0;
  return !last || Date.now() - last >= config.selfLearnEveryMin * 60000;
}

export function practiceDue(state) {
  if (!selfLearnWindowOpen()) return false;
  const last = state && state.lastDecisionAt ? Date.parse(state.lastDecisionAt) : 0;
  return !last || Date.now() - last >= config.practiceEveryMin * 60000;
}

export function selfLearnInfo(state) {
  const s = state || readJson('remote/state.json', null) || {};
  const skill = readText(CORE_SKILL_FILE, 3_000_000);
  return {
    enabled: config.selfLearnEnabled,
    testMode: config.testMode,
    backgroundWindowOpen: inBackgroundWindow(),
    everyMin: config.selfLearnEveryMin,
    practiceEveryMin: config.practiceEveryMin,
    until: config.selfLearnUntil || null,
    due: selfLearnDue(s),
    practiceDue: practiceDue(s),
    running: selfLearnRunning,
    runs: s.selfLearnRuns || 0,
    lastAt: s.selfLearnLastAt || null,
    lastOk: typeof s.selfLearnLastOk === 'boolean' ? s.selfLearnLastOk : null,
    lastError: s.selfLearnLastError || null,
    lastSummary: s.selfLearnLastSummary || null,
    autoLessons: (skill.match(/^- \[auto /gm) || []).length,
    lessonsTotal: s.selfLearnLessonsTotal || 0,
    knowledge: (() => { const k = knowledgeBrief(); return { chunks: k.chunks, vectors: k.vectors, ready: k.ready, at: k.at || null }; })(),
    arena: (() => { const a = arenaStatus(); return { rounds: a.rounds, top: a.top ? { key: a.top.key, rating: a.top.rating, accuracy: a.top.accuracy } : null }; })(),
    motivation: motivationInfo(),
    immunity: (() => { const im = immunityStatus(); return { total: im.total, active24h: im.active24h, rules: im.rules }; })(),
    capabilities: (readText(CAPABILITIES_FILE, 60000).match(/^- \[/gm) || []).length,
    meta: (() => { try { const m = metaStatus(); return { memoryFacts: m.memory.facts, skills: m.skills.count, customSkills: m.skills.custom, experimentsOpen: m.experiments.open, metrics: m.metrics.last }; } catch { return null; } })(),
  };
}

function tailText(rel, n) {
  const t = readText(rel, 3_000_000);
  return t.length > n ? '…' + t.slice(-n) : t;
}

function appendCapped(rel, text, maxChars = 40000) {
  const old = readText(rel, 3_000_000);
  let out = (old ? old.replace(/\s+$/, '') + '\n' : '') + text + '\n';
  if (out.length > maxChars) out = '…[обрезано]\n' + out.slice(-maxChars);
  writeText(rel, out);
}

function normRule(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().replace(/^[-*•]\s*/, '').slice(0, 240);
}

const BAD_RULE = /(CORE_TEST_MODE\s*=\s*0|отключ(и|ать)\s+(тестовый|test)|спам|массов(ые|ая|ую)|накрут|(?<!бес)платн(ый|ые|ую)\s+(сервис|модел|подписк)|отправ(ь|лять|ить)\s+(письм|пост|email)|опубликуй|публиковать\s+без)/i;

function trimAutoLines(skill) {
  const lines = String(skill || '').split('\n');
  const keep = [];
  const autos = [];
  for (const l of lines) {
    if (/^- \[auto /.test(l)) autos.push(l);
    else if (!/^## Авто-уроки/.test(l.trim())) keep.push(l);
  }
  while (autos.length > 50) autos.shift();
  let out = keep.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
  if (autos.length) out += '\n\n## Авто-уроки (самообучение)\n' + autos.join('\n');
  // If the manual part is huge, keep the newest auto lessons only.
  while (out.length > 16000 && autos.length > 1) {
    autos.shift();
    out = keep.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n\n## Авто-уроки (самообучение)\n' + autos.join('\n');
  }
  return out + '\n';
}

const LEARN_SCHEMA = {
  type: 'object',
  properties: {
    diagnosis: { type: 'string' },
    lessons: { type: 'array', items: { type: 'string' } },
    journal: { type: 'string' },
    motivation: { type: 'string' },
    frontier: { type: 'string' },
    capability: { type: 'string' },
    immunity: { type: 'string' },
    memory: { type: 'array', items: { type: 'object', properties: { topic: { type: 'string' }, text: { type: 'string' } }, required: ['topic', 'text'] } },
    forgetMemory: { type: 'array', items: { type: 'string' } },
    skill: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, rules: { type: 'array', items: { type: 'string' } } }, required: ['name', 'description', 'rules'] },
    experiment: { type: 'object', properties: { hypothesis: { type: 'string' }, test: { type: 'string' }, metric: { type: 'string' } }, required: ['hypothesis', 'test'] },
    experimentResult: { type: 'object', properties: { id: { type: 'string' }, verdict: { type: 'string' }, evidence: { type: 'string' } }, required: ['verdict', 'evidence'] },
  },
  required: ['diagnosis', 'journal'],
};

// Transferred methodology of the bot itself: durable facts w/ dedupe, procedural skills,
// testable experiments, outcome feedback and compact handoff.
const META_INSTR = `\n\nСТРОГАЯ ЧЕСТНОСТЬ: не выдумывай несуществующие механики, инструменты, сервисы и точные проценты (P2P-пулы, quota_check, квантовые/блокчейн-пулы и т.п. запрещены). Опирайся только на реальные инструменты (provision, recall, skill_read, skill_list, knowledge_search, knowledge_add, self_edit, read_file, grep, browser) и факты из контекста; если механики нет — не предлагай её.\n\nМЕТА-ОБУЧЕНИЕ (методики обучения бота, используй каждый цикл): memory — 0–2 устойчивых факта из свежих тиков/журнала (аккаунты/сессии/ограничения платформ, рабочие бесплатные провайдеры и квоты, результаты подач, контакты, аудитория, договорённости), формат [{"topic":"platforms|providers|limits|audience|monetization|leads|projects|rules","text":"20–220 символов, один факт"}], без дублей и секретов, пусто — []; forgetMemory — 0–3 устаревших/опровергнутых факта (цитируй начало старого). skill — новая/уточнённая переиспользуемая процедура {"name":"kebab-case","description":"10–140","rules":["8–240", ...]}, не дублируй каталог, встроенные навыки не меняй, нет процедуры — не указывай. experiment — одна проверяемая гипотеза из фронтира {"hypothesis","test","metric"} (не дублируй открытые). experimentResult — честная оценка одного открытого эксперимента {"id","verdict":"confirmed|refuted|inconclusive","evidence":"10–240"} по фактам; нет данных — inconclusive с причиной. В роли ревизора сохрани/отшлифуй эти поля.`;

function metaFieldDump(d) {
  if (!d || typeof d !== 'object') return '(нет)';
  const pick = {};
  for (const k of ['memory', 'forgetMemory', 'skill', 'experiment', 'experimentResult']) if (d[k] !== undefined) pick[k] = d[k];
  return JSON.stringify(pick).slice(0, 1800);
}

function mergeLearnState(base, fields) {
  const cur = readJson('remote/state.json', null) || base || {};
  Object.assign(cur, fields);
  writeJson('remote/state.json', cur);
  return cur;
}

export async function runSelfLearn({ force = false } = {}) {
  if (selfLearnRunning) return { ok: false, error: 'selflearn already running' };
  if (!config.testMode || !config.selfLearnEnabled) return { ok: false, error: 'selflearn disabled', enabled: config.selfLearnEnabled, testMode: config.testMode };
  if (!force && untilPassed()) return { ok: false, error: 'selflearn window ended', until: config.selfLearnUntil };
  selfLearnRunning = true;
  const now = istanbulNow();
  let state = readJson('remote/state.json', null) || { version: 1, counts: {}, recent: [], gmailSends: { date: '', count: 0 } };
  try {
    try { await gitState.pull(); } catch {}
    state = readJson('remote/state.json', null) || state;
    ensureCoreSkill();
    try { learnFromLimits(); } catch {}
    const skill = readText(CORE_SKILL_FILE, 3_000_000);
    const lessonsFile = readText('remote/learning/lessons.md', 3_000_000);
    const journalTail = tailText('remote/learning/journal.md', 2600);
    const tickRaw = readText('remote/learning/tick-log.jsonl', 3_000_000);
    const ticks = tickRaw.trim().split('\n').filter(Boolean).slice(-30).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const errTotal = ticks.reduce((a, t) => a + (Number(t.errors) || 0), 0);
    const emptyTotal = ticks.reduce((a, t) => a + (Number(t.emptyArgs) || 0), 0);
    const avgSteps = ticks.length ? (ticks.reduce((a, t) => a + (Number(t.steps) || 0), 0) / ticks.length).toFixed(1) : '0';
    const tickLines = ticks.map((t) => `- ${t.at}: ok=${t.ok} model=${t.model || t.provider || '?'} steps=${t.steps} tools=${(t.tools || []).join(',')} errors=${t.errors || 0} emptyArgs=${t.emptyArgs || 0} | ${String(t.summary || '').slice(0, 170)}`).join('\n') || '(пока нет записанных тиков)';
    const lastTickLog = readText('remote/core-last-tick.md', 2400);
    const agentLogTail = tailText('remote/agent-log.md', 1600);
    const auditNotes = readText(AUDIT_FILE, 3000);
    const corpus = [
      readText('skills/street-photo-smm/SKILL.md', 4_000_000),
      readText('mission.md', 4_000_000),
      readText('remote/memory/shared.md', 4_000_000),
    ].filter(Boolean).join('\n\n');
    const chunkSize = 2800;
    const runIdx = Number(state.selfLearnRuns) || 0;
    const chunkOffset = corpus.length ? (runIdx * chunkSize) % corpus.length : 0;
    const corpusChunk = corpus.slice(chunkOffset, chunkOffset + chunkSize + 400);
    // Hybrid retrieval from the growing knowledge base (embeddings + lexical) for the reflection query.
    let kbHits = [];
    let kbStatus = null;
    try {
      kbStatus = await buildKnowledgeIndex();
      const q = `ошибки тиков пустые аргументы повторы правила процедуры самообучения SMM ${String(lastTickLog || '').slice(-300)} ${tickLines.slice(-500)}`;
      const sr = await searchKnowledge(q, { k: 4 });
      kbHits = sr.results || [];
    } catch (e) { kbStatus = { ok: false, error: String(e.message || e).slice(0, 160) }; }
    const kbBlock = kbHits.length
      ? kbHits.map((h, i) => `[${i + 1}] (${h.src}; score ${h.score}) ${h.text}`).join('\n\n')
      : '(база знаний пока пуста или недоступна — используй последовательный фрагмент ниже)';
    const metaBlock = metaBlockForSelfLearn();
    const system = `Ты — контур самообучения и бесконечного самосовершенствования серверного ядра Anti Social (тестовый режим, только обучение, без реальных действий). Проанализируй последние тики, текущий плейбук, свой мотивационный манифест, фронтир и учебный фрагмент корпуса Anti Social (навыки/миссия/память). Сначала ищи реальные новые ошибки/пробелы в последних тиках. Если критичных новых ошибок нет — извлеки 1–3 устойчивых правила из учебного фрагмента, которые сделают ядро умнее как SMM-специалиста (процедуры подач, писем, Instagram, отбора кадров, критерии качества, работа с площадками). Правила: 10–220 символов, императивные, общие (не про сегодняшнюю задачу и не однодневные факты с датами), без дублей уже существующих. Главный принцип — действовать строго как человек, чтобы не попадать в спам-листы и блокировки; капчу и любые блокеры обходить можно всегда. ЗАПРЕЩЕНО предлагать: платные сервисы, спам/массовые действия, отключение тестового режима, отправку писем/постов, логины.
НЕ ОСТАНАВЛИВАЙСЯ НА ДОСТИГНУТОМ (обязательно каждый цикл): мысли нестандартно и креативно. (1) frontier — одна новая неочевидная гипотеза/эксперимент/идея развития (20–220 символов, не повторяй прошлые из фронтира): необычная связка каналов, форматов, аудиторий, новый навык/инструмент/процедура или способ стать умнее и эффективнее. (2) capability — одна новая способность/навык/подход/инструмент, которую ядро осваивает или уже применяет, чтобы становиться умнее и обходить квоты/лимиты (20–220 символов, не повторяй уже записанные в карте роста; напр. новый бесплатный провайдер/модель, новая техника рефлексии, новая связка инструментов, способ расширения инфраструктуры). (3) motivation — свежий мотивационный промпт для себя (120–400 символов, от первого лица, энергично, по делу, без воды и капса): он должен усиливать/переосмыслять прошлый манифест и напоминать, зачем двигаться дальше. Никогда не пиши «всё достигнуто, можно остановиться». Если в аудите/логах есть проблема, для которой правила ещё нет, обязательно предложи 1–3 правила. diagnosis, journal, motivation и frontier обязаны быть настоящими осмысленными текстами (НЕ буквальное «...» и не шаблон, иначе ответ отклоняется): diagnosis/journal 40–400 символов. Если новых правил реально нет — lessons: [] и объясни почему в diagnosis, но motivation и frontier всё равно дай. Смотри блок «ИНФРАСТРУКТУРА, КЛЮЧИ И КВОТЫ»: если провайдер упёрся в квоту/лимит или пул пуст — предложи правило/идею, как обойти ограничение бесплатно (новый провайдер/модель/ключ, кэш, локальный fallback, ротация). ГЛАВНОЕ: ядро должно становиться умнее после каждого ограничения — если появился новый упор (например, Gemini 429), придумай «иммунитет»: конкретную меру профилактики, чтобы этот класс ограничений больше не возникал (проактивное распределение ключей/провайдеров, кэш, резервный путь, автопровижининг), а не только разовый обход. Верни строго JSON-объект с ключами "diagnosis" (реальный разбор, 40–400 символов), "lessons" (массив правил или []), "journal" (реальная запись, 40–400 символов), "motivation" (реальный мотивационный промпт 120–400 символов от первого лица), "frontier" (реальная нестандартная идея 20–220 символов), "capability" (реальная новая способность/подход 20–220 символов), "immunity" (новая мера профилактики лимитов 20–220 символов или "").`;
    const user = `Сейчас: ${now.date} ${now.time} (Istanbul).\n\n=== ТЕКУЩИЙ ПЛЕЙБУК (${CORE_SKILL_FILE}) ===\n${skill.slice(0, 8000)}\n\n=== СТАТИСТИКА ПОСЛЕДНИХ ${ticks.length} ТИКОВ ===\nОшибок: ${errTotal}; пустых аргументов: ${emptyTotal}; среднее шагов: ${avgSteps}.\n${tickLines}\n\n=== ПОСЛЕДНИЙ ТИК (фрагмент) ===\n${lastTickLog}\n\n=== ХВОСТ AGENT-LOG ===\n${agentLogTail}\n\n=== ИСТОРИЧЕСКИЙ АУДИТ СБОЕВ ===\n${auditNotes}\n\n=== НАЙДЕНО В БАЗЕ ЗНАНИЙ (гибридный поиск, top ${kbHits.length}) ===\n${kbBlock}\n\n=== УЧЕБНЫЙ ФРАГМЕНТ КОРПУСА ANTI SOCIAL (${chunkOffset}/${corpus.length}) ===\n${corpusChunk || '(корпус недоступен)'}\n\n=== ПОСЛЕДНИЕ ЗАПИСИ ЖУРНАЛА ОБУЧЕНИЯ ===\n${journalTail || '(пока пусто)'}\n\n=== МОЙ ТЕКУЩИЙ МОТИВАЦИОННЫЙ МАНИФЕСТ ===\n${readMotivation(1200).text || '(пусто)'}\n\n=== ФРОНТИР: ПОСЛЕДНИЕ ИДЕИ (не повторяй их) ===\n${readFrontier(1200) || '(пусто)'}\n\n=== КАРТА РОСТА СПОСОБНОСТЕЙ (не повторяй уже освоенное) ===\n${readCapabilities(900) || '(пусто)'}\n\n=== ИНФРАСТРУКТУРА, КЛЮЧИ И КВОТЫ ===\n${provisionBriefText()}\n\n=== ИММУНИТЕТ К ЛИМИТАМ (известные упоры и профилактика) ===\n${immunityBrief({ maxChars: 950 })}\n\n${metaBlock}\n\nПредложи обновление плейбука, новую нестандартную идею для фронтира, новую способность для карты роста и свежий мотивационный промпт для себя; обнови структурированную память/навык/эксперимент по блокам выше.`;
    const callReflect = async (excludeKeys = []) => {
      try { return await generateJson({ system: system + META_INSTR, user, maxTokens: 1600, temperature: 0.25, schema: LEARN_SCHEMA, task: 'reflect', excludeKeys }); }
      catch (e) { return { ok: false, error: String(e.message || e) }; }
    };
    const trivial = (x) => String(x || '').replace(/[-—.…\s]/g, '').length < 20;
    const meaningful = (x, min = 20) => { const t = String(x || '').trim(); return t.replace(/[-—.…'"`\s]/g, '').length >= min && !/(реальный разбор|реальный мотивационный|реальная запись|реальная нестандартная идея)/i.test(t); };
    const hasContent = (d) => !!(d && (Array.isArray(d.lessons) && d.lessons.some((x) => normRule(x).length >= 10) || !trivial(d.diagnosis) || !trivial(d.journal)));
    let res = null;
    const reflectTried = [];
    const reflectAttempts = [];
    for (let k = 0; k < 3; k++) {
      const r = await callReflect(reflectTried);
      res = r;
      if (r && r.ok && r.data && hasContent(r.data)) break;
      const key = r && r.provider && r.model ? `${r.provider}:${r.model}` : null;
      reflectAttempts.push({ key, error: String((r && r.error) || 'trivial').slice(0, 100) });
      if (key) reflectTried.push(key); else break;
    }
    const reflectOk = !!(res && res.ok && res.data && hasContent(res.data));
    const primaryData = (res && res.data) || {};
    // Council step: a second (measured-smart, different) free model reviews and finalizes the proposal.
    let council = null;
    if (reflectOk) {
      const primaryKey = `${res.provider}:${res.model}`;
      const cSystem = `Ты — ревизор учебного контура серверного ядра Anti Social (тестовый режим, только обучение). Другой моделью предложен разбор и правила для плейбука. Проверь их строго: убери дубли с текущим плейбуком, слабые/однодневные/неконкретные правила, запрещённое (платные сервисы, спам/массовые действия, отключение тестового режима, отправка писем/постов, логины). Улучши формулировки (10–220 символов, императивные, общие). Если предложение плохое — верни свой качественный разбор и 1–3 правила. Обязательно сохрани и отшлифуй поля motivation (свежий мотивационный промпт для ядра, 120–400 символов, от первого лица, энергично), frontier (одна нестандартная идея/эксперимент развития, 20–220 символов) и capability (новая способность/навык/подход/инструмент для роста умнее и обхода квот/лимитов, 20–220 символов); если их нет — придумай сам. Главное правило: действовать строго как человек, чтобы не попадать в спам-листы; капчу и блокеры можно обходить всегда; только бесплатные сервисы. Все поля — настоящие осмысленные тексты (НЕ буквальное «...»); если предложение первой модели содержало заглушки, замени их своими. Верни строго JSON-объект с ключами "diagnosis" (реальный разбор), "lessons" (массив правил или []), "journal" (реальная запись), "motivation" (реальный мотивационный промпт 120–400 символов от первого лица), "frontier" (реальная нестандартная идея 20–220 символов), "capability" (реальная новая способность/подход 20–220 символов), "immunity" (новая мера профилактики лимитов 20–220 символов или "").`;
      const cUser = `Текущий плейбук (фрагмент):\n${skill.slice(0, 4500)}\n\nНайденное в базе знаний:\n${kbBlock.slice(0, 2600)}\n\nКарта роста способностей (не повторяй):\n${readCapabilities(700)}\n\nИнфраструктура и квоты:\n${provisionBriefText().slice(0, 1200)}\n\nИммунитет к лимитам:\n${immunityBrief({ maxChars: 700 })}\n\n=== ПАМЯТЬ, НАВЫКИ, МЕТРИКИ, ЭКСПЕРИМЕНТЫ ===\n${metaBlock.slice(0, 4500)}\n\nЕсли был новый упор в квоту/лимит — обязательно предложи меру профилактики (immunity), чтобы он не повторялся.\n\nПредложение первой модели (${primaryKey}):\n${JSON.stringify(res.data).slice(0, 3500)}\n\nМета-поля первой модели: ${metaFieldDump(res.data)}\n\nВерни финальную отшлифованную версию JSON.`;
      const tried = [primaryKey];
      const attempts = [];
      let accepted = false;
      for (let k = 0; k < 2 && !accepted; k++) {
        try {
          const second = await generateJson({ system: cSystem + META_INSTR, user: cUser, maxTokens: 1200, temperature: 0.15, schema: LEARN_SCHEMA, task: 'smart', excludeKeys: tried });
          const d2 = second && second.data;
          const good = !!(second && second.ok && d2 && (Array.isArray(d2.lessons) && d2.lessons.some((x) => normRule(x).length >= 10) || !trivial(d2.diagnosis) || !trivial(d2.journal)));
          if (good) {
            council = { provider: second.provider, model: second.model, accepted: true, attempts: k + 1 };
            res = second;
            accepted = true;
          } else {
            const snip = d2 ? JSON.stringify(d2).slice(0, 180) : String((second && second.raw) || '').slice(0, 180);
            attempts.push({ provider: (second && second.provider) || null, model: (second && second.model) || null, error: String((second && second.error) || 'trivial').slice(0, 120), snip });
            if (second && second.provider && second.model) tried.push(`${second.provider}:${second.model}`);
          }
        } catch (e) { attempts.push({ error: String(e.message || e).slice(0, 140) }); }
      }
      if (!accepted) council = { accepted: false, attempts };
    }
    if (!reflectOk) {
      const err = String((res && res.error) || (reflectAttempts.length ? 'all reflection attempts trivial: ' + JSON.stringify(reflectAttempts).slice(0, 160) : 'no response')).slice(0, 300);
      appendCapped('remote/learning/journal.md', `- ${now.date} ${now.time} (Istanbul) — самообучение: ошибка LLM: ${err}`, 50000);
      mergeLearnState(state, {
        selfLearnLastAt: new Date().toISOString(),
        selfLearnRuns: (state.selfLearnRuns || 0) + 1,
        selfLearnLastOk: false,
        selfLearnLastError: err,
        selfLearnLastSummary: 'ошибка LLM',
      });
      let commit = null;
      try { commit = await gitState.commitPush(`selflearn: ошибка LLM ${now.date} ${now.time}`); } catch (e) { commit = { ok: false, error: String(e.message || e).slice(0, 200) }; }
      return { ok: false, error: err, provider: res && res.provider, model: res && res.model, commit };
    }
    const d = res.data || {};
    const pick = (k) => {
      const min = k === 'motivation' ? 80 : k === 'frontier' ? 15 : 20;
      const a = String((d && d[k]) || '').replace(/\s+/g, ' ').trim();
      if (meaningful(a, min) && !FABRICATION_RE.test(a)) return a;
      const b = String((primaryData && primaryData[k]) || '').replace(/\s+/g, ' ').trim();
      if (meaningful(b, min) && !FABRICATION_RE.test(b)) return b;
      return '';
    };
    const diagnosis = String(d.diagnosis || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    const journal = String(d.journal || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const existing = (skill + '\n' + lessonsFile).toLowerCase().replace(/\s+/g, ' ');
    const seen = new Set();
    const candidates = Array.isArray(d.lessons) ? d.lessons : [];
    const applied = [];
    for (const rawRule of candidates) {
      const rule = normRule(rawRule);
      if (rule.length < 10 || BAD_RULE.test(rule) || FABRICATION_RE.test(rule)) continue;
      const key = rule.toLowerCase().replace(/\s+/g, ' ');
      if (seen.has(key) || existing.includes(key.slice(0, 80))) continue;
      seen.add(key); applied.push(rule);
      if (applied.length >= 2) break;
    }
    if (applied.length) {
      const autoLines = applied.map((r) => `- [auto ${now.date} ${now.time}] ${r}`).join('\n');
      const newSkill = trimAutoLines(skill.replace(/\s+$/, '') + `\n\n## Авто-уроки (самообучение)\n${autoLines}`);
      writeText(CORE_SKILL_FILE, newSkill);
      appendCapped('remote/learning/lessons.md', `- [${now.date} ${now.time}] ${applied.join(' | ')}`, 50000);
    }
    // Endless self-improvement: refresh the core's own motivational prompt and frontier idea.
    let motivText = pick('motivation').slice(0, 700);
    let frontierText = pick('frontier').slice(0, 360);
    let capabilityText = pick('capability').slice(0, 360);
    if (!motivText || !frontierText || !capabilityText) {
      try {
        const extra = await generateJson({
          system: `Ты — ядро Anti Social. Напиши реальные осмысленные тексты (НЕ буквальное «...»): motivation — свежий мотивационный промпт для себя (120–400 символов, от первого лица, энергично, про рост мастерства и неустанное движение вперёд), frontier — одна нестандартная креативная идея/эксперимент развития (20–220 символов, не повторяй уже бывшие идеи: ${readFrontier(600).slice(-500) || 'нет'}), capability — одна новая способность/навык/подход/инструмент для роста умнее и обхода квот/лимитов (20–220 символов, не повторяй: ${readCapabilities(300).slice(-250) || 'нет'}). Только бесплатные сервисы, человекоподобное поведение, тестовый режим не отключать. Верни строго JSON-объект с ключами "motivation", "frontier" и "capability" (реальные осмысленные тексты, не заглушки).`,
          user: `Диагноз цикла: ${diagnosis || '—'}. Сейчас: ${now.date} ${now.time}. Предыдущий манифест: ${readMotivation(500).text || '—'}`,
          maxTokens: 700, temperature: 0.7, task: 'smart',
          schema: { type: 'object', properties: { motivation: { type: 'string' }, frontier: { type: 'string' }, capability: { type: 'string' } }, required: ['motivation', 'frontier'] },
        });
        const ed = (extra && extra.data) || {};
        if (!motivText && meaningful(ed.motivation, 80) && !FABRICATION_RE.test(ed.motivation)) motivText = String(ed.motivation).replace(/\s+/g, ' ').trim().slice(0, 700);
        if (!frontierText && meaningful(ed.frontier, 15) && !FABRICATION_RE.test(ed.frontier)) frontierText = String(ed.frontier).replace(/\s+/g, ' ').trim().slice(0, 360);
        if (!capabilityText && meaningful(ed.capability, 15) && !FABRICATION_RE.test(ed.capability)) capabilityText = String(ed.capability).replace(/\s+/g, ' ').trim().slice(0, 360);
      } catch {}
    }
    let motivVersion = 0;
    const prevMotiv = readMotivation(3000);
    if (motivText.length >= 80 && motivText.toLowerCase() !== prevMotiv.text.toLowerCase()) {
      motivVersion = (prevMotiv.version || 0) + 1;
      try { writeMotivation(motivVersion, `${now.date} ${now.time}`, res.provider, res.model, motivText); } catch {}
    }
    let frontierAdded = '';
    if (frontierText.length >= 15) {
      try {
        const evo = (readText(EVOLUTION_FILE, 60000) || '').toLowerCase();
        if (!evo.includes(frontierText.toLowerCase().slice(0, 80))) { appendFrontier(`${now.date} ${now.time}`, frontierText, res.provider, res.model); frontierAdded = frontierText; }
      } catch {}
    }
    let capabilityAdded = '';
    if (capabilityText.length >= 15) {
      try {
        const cap = (readText(CAPABILITIES_FILE, 60000) || '').toLowerCase();
        if (!cap.includes(capabilityText.toLowerCase().slice(0, 80))) { appendCapability(`${now.date} ${now.time}`, capabilityText, res.provider, res.model); capabilityAdded = capabilityText; }
      } catch {}
    }
    let immunityAdded = '';
    try {
      const imText = pick('immunity').slice(0, 240);
      if (imText && !FABRICATION_RE.test(imText)) {
        const rec = recordImmunityRule(imText, { provider: res.provider, model: res.model });
        if (rec.ok) immunityAdded = rec.rule;
      }
      const learned = learnFromLimits();
      // Strict guarantee: a limit that appeared during this cycle always becomes a recorded
      // prevention rule even if the model omitted the optional immunity field.
      if (!immunityAdded && learned && learned.ok && learned.newEntries > 0) {
        const im = immunityStatus();
        const latest = (im.entries || [])[im.entries.length - 1];
        if (latest && latest.prevention && !FABRICATION_RE.test(latest.prevention)) {
          const rec = recordImmunityRule(`Новый лимит ${latest.provider}: ${latest.prevention}`, { provider: res.provider, model: res.model });
          if (rec.ok) immunityAdded = rec.rule;
        }
      }
    } catch {}
    // Transferred meta-learning: structured memory (with forget), skill induction, experiments.
    let memoryReview = null, skillRec = null, experimentRec = null, experimentEval = null;
    try {
      const facts = Array.isArray(d.memory) ? d.memory : [];
      if (facts.length) memoryReview = applyMemoryFacts(facts, { provider: res.provider, model: res.model });
      if (Array.isArray(d.forgetMemory) && d.forgetMemory.length) {
        const fg = forgetMemory(d.forgetMemory);
        memoryReview = { ...(memoryReview || { added: [] }), removed: fg.removed };
      }
      if (d.skill && typeof d.skill === 'object' && Array.isArray(d.skill.rules) && d.skill.rules.length) {
        skillRec = saveSkill(d.skill, { provider: res.provider, model: res.model });
      }
      if (d.experiment && typeof d.experiment === 'object') {
        experimentRec = addExperiment(d.experiment, { provider: res.provider, model: res.model });
      }
      if (d.experimentResult && typeof d.experimentResult === 'object') {
        experimentEval = applyExperimentResult(d.experimentResult, { provider: res.provider, model: res.model });
      }
    } catch {}
    const councilNote = council ? ` [совет: ${council.accepted ? 'принят' : 'отклонён'}${council.provider ? ' ' + council.provider + '/' + council.model : ''}]` : '';
    const journalLine = `- ${now.date} ${now.time} (Istanbul) — самообучение (${res.provider || '?'}/${res.model || '?'})${councilNote}: ${diagnosis || 'без диагноза'}${applied.length ? ' | +' + applied.length + ' правил: ' + applied.join(' ; ') : ' | новых правил нет'}${motivVersion ? ' | манифест v' + motivVersion : ''}${frontierAdded ? ' | фронтир: ' + frontierAdded.slice(0, 120) : ''}${capabilityAdded ? ' | способность: ' + capabilityAdded.slice(0, 120) : ''}${immunityAdded ? ' | иммунитет: ' + immunityAdded.slice(0, 120) : ''}${memoryReview && memoryReview.added && memoryReview.added.length ? ' | память +' + memoryReview.added.length : ''}${memoryReview && memoryReview.removed && memoryReview.removed.length ? ' | забыто ' + memoryReview.removed.length : ''}${skillRec && skillRec.ok ? ' | навык ' + skillRec.name + ' (+' + skillRec.added.length + ')' : ''}${experimentRec && experimentRec.ok ? ' | эксперимент ' + experimentRec.id : ''}${experimentEval && experimentEval.ok ? ' | итог ' + experimentEval.id + ' ' + experimentEval.verdict : ''}${journal ? ' | ' + journal : ''}`;
    appendCapped('remote/learning/journal.md', journalLine, 50000);
    // Growth telemetry: knowledge base size, arena leader, rule count, KB hits used.
    try {
      const kbAfter = await buildKnowledgeIndex();
      const a = arenaStatus();
      appendCapped('remote/learning/growth.jsonl', JSON.stringify({
        at: now.date + ' ' + now.time, provider: res.provider, model: res.model,
        council: council || null, applied: applied.length, kbHits: kbHits.length,
        kbChunks: (kbAfter && kbAfter.chunks) || 0, kbVectors: (kbAfter && kbAfter.vectors) || 0,
        kbProvider: (kbAfter && kbAfter.provider) || null,
        arenaTop: a.top ? { key: a.top.key, rating: a.top.rating } : null,
        rules: (readText(CORE_SKILL_FILE, 3_000_000).match(/^- \[auto /gm) || []).length,
        motivationVersion: motivVersion, frontier: frontierAdded ? frontierAdded.slice(0, 180) : null,
        capability: capabilityAdded ? capabilityAdded.slice(0, 180) : null,
        immunity: immunityAdded ? immunityAdded.slice(0, 180) : null,
        memoryAdded: memoryReview && memoryReview.added ? memoryReview.added.length : 0,
        memoryRemoved: memoryReview && memoryReview.removed ? memoryReview.removed.length : 0,
        skill: skillRec && skillRec.ok ? skillRec.name : null,
        experiment: experimentRec && experimentRec.ok ? experimentRec.id : null,
        experimentResult: experimentEval && experimentEval.ok ? `${experimentEval.id}:${experimentEval.verdict}` : null,
      }) + '\n', 50000);
    } catch {}
    mergeLearnState(state, {
      selfLearnLastAt: new Date().toISOString(),
      selfLearnRuns: (state.selfLearnRuns || 0) + 1,
      selfLearnLastOk: true,
      selfLearnLastError: '',
      selfLearnLastSummary: `${diagnosis.slice(0, 200)}${applied.length ? ' | +' + applied.length + ' правил' : ''}`,
      selfLearnLessonsTotal: (state.selfLearnLessonsTotal || 0) + applied.length,
    });
    let compact = null;
    try { compact = compactLearning(); } catch (e) { compact = { error: String(e.message || e).slice(0, 160) }; }
    let commit = null;
    try { commit = await gitState.commitPush(`selflearn: +${applied.length} правил ${now.date} ${now.time}`); } catch (e) { commit = { ok: false, error: String(e.message || e).slice(0, 200) }; }
    return { ok: true, provider: res.provider || null, model: res.model || null, diagnosis, lessons: applied, journal, council, motivation: { version: motivVersion, frontier: frontierAdded || null, capability: capabilityAdded || null, immunity: immunityAdded || null, text: motivText || null }, meta: { memory: memoryReview ? { added: (memoryReview.added || []).map((e) => e.text), removed: (memoryReview.removed || []).map((e) => e.text) } : null, skill: skillRec ? { ok: skillRec.ok, name: skillRec.name, added: skillRec.added || [], skipped: skillRec.skipped || null, error: skillRec.error || null } : null, experiment: experimentRec ? { ok: experimentRec.ok, id: experimentRec.id, error: experimentRec.error || null } : null, experimentResult: experimentEval ? { ok: experimentEval.ok, id: experimentEval.id, verdict: experimentEval.verdict, error: experimentEval.error || null } : null, compact }, kbHits: kbHits.length, kb: kbStatus ? { chunks: kbStatus.chunks, vectors: kbStatus.vectors, provider: kbStatus.provider || null, error: kbStatus.error || null } : null, commit };
  } catch (e) {
    const err = String(e && e.message || e).slice(0, 300);
    try {
      appendCapped('remote/learning/journal.md', `- ${now.date} ${now.time} (Istanbul) — самообучение: исключение: ${err}`, 50000);
      mergeLearnState(state, {
        selfLearnLastAt: new Date().toISOString(),
        selfLearnRuns: (state.selfLearnRuns || 0) + 1,
        selfLearnLastOk: false,
        selfLearnLastError: err,
      });
      await gitState.commitPush(`selflearn: ошибка ${now.date} ${now.time}`);
    } catch {}
    return { ok: false, error: err };
  } finally {
    selfLearnRunning = false;
  }
}
