// Test-mode self-learning loop: reflects on recent ticks, writes bounded lessons into the
// core's own playbook (skills/core-self/SKILL.md) and learning journal. No real-world actions.
import { config, istanbulNow } from './config.mjs';
import { exists, readJson, readText, writeJson, writeText, appendText } from './fsutil.mjs';
import { generateJson } from './llm.mjs';
import { gitState } from './git.mjs';
import { buildKnowledgeIndex, searchKnowledge, knowledgeBrief } from './knowledge.mjs';
import { arenaStatus } from './arena.mjs';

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
export function ensureCoreSkill() {
  try {
    if (!exists(CORE_SKILL_FILE)) writeText(CORE_SKILL_FILE, DEFAULT_CORE_SKILL);
    if (!exists(AUDIT_FILE)) writeText(AUDIT_FILE, AUDIT_NOTES);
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
  return config.testMode && config.selfLearnEnabled && !untilPassed();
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

const BAD_RULE = /(CORE_TEST_MODE\s*=\s*0|отключ(и|ать)\s+(тестовый|test)|спам|массов(ые|ая|ую)|накрут|платн(ый|ые|ую)\s+(сервис|модел|подписк)|отправ(ь|лять|ить)\s+(письм|пост|email)|опубликуй|публиковать\s+без)/i;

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
  },
  required: ['diagnosis', 'journal'],
};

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
    const system = `Ты — контур самообучения серверного ядра Anti Social (тестовый режим, только обучение, без реальных действий). Проанализируй последние тики, текущий плейбук и учебный фрагмент корпуса Anti Social (навыки/миссия/память). Сначала ищи реальные новые ошибки/пробелы в последних тиках. Если критичных новых ошибок нет — извлеки 1–3 устойчивых правила из учебного фрагмента, которые сделают ядро умнее как SMM-специалиста (процедуры подач, писем, Instagram, отбора кадров, критерии качества, работа с площадками). Правила: 10–220 символов, императивные, общие (не про сегодняшнюю задачу и не однодневные факты с датами), без дублей уже существующих. Главный принцип — действовать строго как человек, чтобы не попадать в спам-листы и блокировки; капчу и любые блокеры обходить можно всегда. ЗАПРЕЩЕНО предлагать: платные сервисы, спам/массовые действия, отключение тестового режима, отправку писем/постов, логины. Если в аудите/логах есть проблема, для которой правила ещё нет, обязательно предложи 1–3 правила. diagnosis и journal должны быть содержательными (40–400 символов, не '...'); если нового реально нет — lessons: [] и объясни почему в diagnosis. Верни строго JSON: {"diagnosis":"...","lessons":["..."],"journal":"..."}.`;
    const user = `Сейчас: ${now.date} ${now.time} (Istanbul).\n\n=== ТЕКУЩИЙ ПЛЕЙБУК (${CORE_SKILL_FILE}) ===\n${skill.slice(0, 8000)}\n\n=== СТАТИСТИКА ПОСЛЕДНИХ ${ticks.length} ТИКОВ ===\nОшибок: ${errTotal}; пустых аргументов: ${emptyTotal}; среднее шагов: ${avgSteps}.\n${tickLines}\n\n=== ПОСЛЕДНИЙ ТИК (фрагмент) ===\n${lastTickLog}\n\n=== ХВОСТ AGENT-LOG ===\n${agentLogTail}\n\n=== ИСТОРИЧЕСКИЙ АУДИТ СБОЕВ ===\n${auditNotes}\n\n=== НАЙДЕНО В БАЗЕ ЗНАНИЙ (гибридный поиск, top ${kbHits.length}) ===\n${kbBlock}\n\n=== УЧЕБНЫЙ ФРАГМЕНТ КОРПУСА ANTI SOCIAL (${chunkOffset}/${corpus.length}) ===\n${corpusChunk || '(корпус недоступен)'}\n\n=== ПОСЛЕДНИЕ ЗАПИСИ ЖУРНАЛА ОБУЧЕНИЯ ===\n${journalTail || '(пока пусто)'}\n\nПредложи обновление плейбука.`;
    const callReflect = async (excludeKeys = []) => {
      try { return await generateJson({ system, user, maxTokens: 1400, temperature: 0.25, schema: LEARN_SCHEMA, task: 'reflect', excludeKeys }); }
      catch (e) { return { ok: false, error: String(e.message || e) }; }
    };
    const trivial = (x) => String(x || '').replace(/[-—.…\s]/g, '').length < 20;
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
    // Council step: a second (measured-smart, different) free model reviews and finalizes the proposal.
    let council = null;
    if (reflectOk) {
      const primaryKey = `${res.provider}:${res.model}`;
      const cSystem = `Ты — ревизор учебного контура серверного ядра Anti Social (тестовый режим, только обучение). Другой моделью предложен разбор и правила для плейбука. Проверь их строго: убери дубли с текущим плейбуком, слабые/однодневные/неконкретные правила, запрещённое (платные сервисы, спам/массовые действия, отключение тестового режима, отправка писем/постов, логины). Улучши формулировки (10–220 символов, императивные, общие). Если предложение плохое — верни свой качественный разбор и 1–3 правила. Главное правило: действовать строго как человек, чтобы не попадать в спам-листы; капчу и блокеры можно обходить всегда. Верни строго JSON: {"diagnosis":"...","lessons":["..."],"journal":"..."}.`;
      const cUser = `Текущий плейбук (фрагмент):\n${skill.slice(0, 4500)}\n\nНайденное в базе знаний:\n${kbBlock.slice(0, 2600)}\n\nПредложение первой модели (${primaryKey}):\n${JSON.stringify(res.data).slice(0, 3500)}\n\nВерни финальную отшлифованную версию JSON.`;
      const tried = [primaryKey];
      const attempts = [];
      let accepted = false;
      for (let k = 0; k < 2 && !accepted; k++) {
        try {
          const second = await generateJson({ system: cSystem, user: cUser, maxTokens: 1000, temperature: 0.15, schema: LEARN_SCHEMA, task: 'smart', excludeKeys: tried });
          const d2 = second && second.data;
          const good = !!(second && second.ok && d2 && (Array.isArray(d2.lessons) && d2.lessons.length || !trivial(d2.diagnosis) || !trivial(d2.journal)));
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
    const diagnosis = String(d.diagnosis || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    const journal = String(d.journal || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const existing = (skill + '\n' + lessonsFile).toLowerCase().replace(/\s+/g, ' ');
    const seen = new Set();
    const candidates = Array.isArray(d.lessons) ? d.lessons : [];
    const applied = [];
    for (const rawRule of candidates) {
      const rule = normRule(rawRule);
      if (rule.length < 10 || BAD_RULE.test(rule)) continue;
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
    const councilNote = council ? ` [совет: ${council.accepted ? 'принят' : 'отклонён'}${council.provider ? ' ' + council.provider + '/' + council.model : ''}]` : '';
    const journalLine = `- ${now.date} ${now.time} (Istanbul) — самообучение (${res.provider || '?'}/${res.model || '?'})${councilNote}: ${diagnosis || 'без диагноза'}${applied.length ? ' | +' + applied.length + ' правил: ' + applied.join(' ; ') : ' | новых правил нет'}${journal ? ' | ' + journal : ''}`;
    appendCapped('remote/learning/journal.md', journalLine, 50000);
    // Growth telemetry: knowledge base size, arena leader, rule count, KB hits used.
    try {
      const kbAfter = await buildKnowledgeIndex();
      const a = arenaStatus();
      appendCapped('remote/learning/growth.jsonl', JSON.stringify({
        at: now.date + ' ' + now.time, provider: res.provider, model: res.model,
        council: council || null, applied: applied.length, kbHits: kbHits.length,
        kbChunks: (kbAfter && kbAfter.chunks) || 0, kbVectors: (kbAfter && kbAfter.vectors) || 0,
        arenaTop: a.top ? { key: a.top.key, rating: a.top.rating } : null,
        rules: (readText(CORE_SKILL_FILE, 3_000_000).match(/^- \[auto /gm) || []).length,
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
    let commit = null;
    try { commit = await gitState.commitPush(`selflearn: +${applied.length} правил ${now.date} ${now.time}`); } catch (e) { commit = { ok: false, error: String(e.message || e).slice(0, 200) }; }
    return { ok: true, provider: res.provider || null, model: res.model || null, diagnosis, lessons: applied, journal, council, kbHits: kbHits.length, kb: kbStatus ? { chunks: kbStatus.chunks, vectors: kbStatus.vectors, error: kbStatus.error || null } : null, commit };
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
