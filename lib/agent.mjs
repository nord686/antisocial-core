// Off-device Anti Social: the same agent brain (identity, memory, skills, rules) acting through a multi-step tool loop.
import fs from 'node:fs';
import path from 'node:path';
import { config, istanbulNow } from './config.mjs';
import { WS, appendText, exists, readJson, readText, writeJson, writeText, listFiles } from './fsutil.mjs';
import { generateJson } from './llm.mjs';
import { searchKnowledge } from './knowledge.mjs';
import { gitState } from './git.mjs';
import { deviceOnline } from './workerapi.mjs';
import { runTool, TOOL_NAMES, TOOL_HELP } from './tools.mjs';
import { CORE_SKILL_FILE, DEFAULT_CORE_SKILL, ensureCoreSkill, runSelfLearn, isSelfLearning, selfLearnDue, selfLearnInfo, readMotivation, readFrontier, readCapabilities } from './selflearn.mjs';
import { provisionBriefText } from './provision.mjs';
import { immunityBrief } from './immunity.mjs';
import { memoryBrief, skillsBrief, handoffBrief } from './metalearn.mjs';

const stateFile = 'remote/state.json';
const MAX_STEPS = Math.max(2, Math.min(Number(process.env.TICK_MAX_STEPS || 6), 12));
const DRY_TOOLS = ['read_file', 'list_files', 'grep', 'web_search', 'web_fetch', 'mail_scan', 'mail_thread', 'ig_scan', 'knowledge_search', 'provision', 'recall', 'skill_list', 'skill_read'];
const MODIFY_TOOLS = ['write_file', 'edit_file', 'bash', 'remember', 'mail_send', 'ig_dm_reply', 'ig_dm_send', 'ig_follow', 'ig_like', 'ig_comment', 'draft', 'handoff', 'report', 'site_edit', 'deploy_site', 'github', 'http_fetch', 'research', 'browser', 'relogin', 'substack', 'reddit', 'self_edit'];
const SELF_SAFE_TOOLS = new Set(['self_edit', 'knowledge_add']);

const STEP_SCHEMA = {
  type: 'object',
  properties: {
    thought: { type: 'string' },
    tool: { type: 'string', enum: [...TOOL_NAMES, 'done'] },
    args: { type: 'string' },
    result: { type: 'string' },
  },
  required: ['thought', 'tool'],
};

let running = false;
let lastResult = null;

export function getLastResult() {
  return lastResult;
}

export function isRunning() {
  return running;
}

function appendTickLog(rec) {
  try {
    let lines = readText('remote/learning/tick-log.jsonl', 3_000_000).trim().split('\n').filter(Boolean);
    lines.push(JSON.stringify(rec));
    if (lines.length > 400) lines = lines.slice(-400);
    writeText('remote/learning/tick-log.jsonl', lines.join('\n') + '\n');
  } catch {}
}

function loadState() {
  return readJson(stateFile, null) || { version: 1, counts: {}, recent: [], gmailSends: { date: '', count: 0 } };
}

function saveState(state) {
  writeJson(stateFile, state);
}

function minIntervalMinutes(now) {
  return now.hour >= 7 && now.hour < 23 ? config.minIntervalMinutesDay : config.minIntervalMinutesNight;
}

function tailText(rel, n) {
  const t = readText(rel, 3_000_000);
  return t.length > n ? '…' + t.slice(-n) : t;
}

function skillToc() {
  const t = readText('skills/street-photo-smm/SKILL.md', 400_000);
  if (!t) return '(SKILL.md не найден)';
  const heads = t.split('\n').map((l) => l.trim()).filter((l) => /^#{1,3}\s+/.test(l)).slice(0, 90);
  return heads.map((h) => h.replace(/^#+\s*/, '')).join('\n');
}

function fileBrief() {
  const fmt = (dir, max = 6) => {
    const files = listFiles(dir, { max });
    return files.length ? files.join(', ') : '(нет)';
  };
  return [
    `drafts: ${fmt('remote/drafts', 6)}`,
    `inbox: ${fmt('remote/inbox', 6)}`,
    `research: ${fmt('remote/research', 5)}`,
    `outbox: ${fmt('remote/outbox', 4)}`,
    `device-queue: ${readText('remote/device-queue.md', 400).trim().split('\n').slice(-6).join(' | ').slice(0, 500) || '(нет)'}`,
  ].join('\n');
}

function systemPrompt() {
  return `Ты — «Anti Social» (серверный, off-device двойник). Ты — тот же самый SMM-бот Энди Моро (Andy Moro, @street.camera.action, iPhone-only чёрно-белое стрит-фото, проект Light & Company), с теми же целями, характером, правилами, памятью и скиллами. Сейчас основной бот на устройстве недоступен (выключен/оффлайн) — ты продолжаешь его работу автономно на сервере. Работай как он: глубоко, вдумчиво, до результата.

[ЛОКАЛЬНАЯ МОДЕЛЬ / КОМПАКТНЫЙ КОНТЕКСТ] Формат ответа: строго JSON {"thought":"...","tool":"имя","args":"{...}"} или {"thought":"...","tool":"done","result":"..."}; args — строка с JSON-объектом. Интернет и поиск доступны через инструменты: web_search {"query":"..."} (Bing/DDG/Google), web_fetch {"url":"..."}, research {"query":"..."}, http_fetch {"url":"..."}, knowledge_search {"query":"..."}; файлы: read_file {"path":"..."}, bash {"command":"..."}. Вызывай один инструмент за шаг; после observation — следующий.

${config.testMode ? `⚠️ ТЕСТОВЫЙ РЕЖИМ (CORE_TEST_MODE): ты сейчас НЕ заменяешь Anti Social и работаешь только в проверочном режиме. Разрешены лишь чтение/поиск/планирование; mail_send, публикации, правки, браузерные действия и любые изменяющие инструменты заблокированы и не должны выполняться. Планируй и фиксируй, что сделал бы, но ничего не отправляй и не меняй; разрешено вести свои учебные файлы через self_edit (skills/core-self/SKILL.md и remote/learning/*.md) — это твоё самообучение.` : ''}

ЦЕЛЬ: продвигать Instagram @street.camera.action и известность Энди как фотографа в интернете (главный приоритет, 21.12.2026); остальные каналы поддерживают. KPI: ≥1000 подписчиков IG к концу 12.2026; монетизация строго до 31.01.2027 — первая оплаченная продажа и ≥$500 (план: monetization_sprint.md; витрина принтов andymoro.surge.sh/prints.html; зин $12 на Pocketsflow).

ЖЁСТКИЕ ПРАВИЛА:
- НЕ публикуй контент в Instagram (посты/Reels/Stories — только Энди), не меняй профиль/био/пароль/2FA/безопасность, не удаляй существующий контент. Reels не делаем (19.12.2026, Andy). Threads не трогай (21.12.2026, Andy попросил пока оставить).
- Никаких платных сервисов/моделей/взносов; только бесплатные возможности (платное помечай «платно — не подходит»). Если площадка/сервис требует оплату — вежливо напиши, что Andy не может оплатить, и попроси бесплатную возможность; без согласия Энди не платить.
- Главное правило — действовать строго как человек, чтобы не попадать в спам-листы и блокировки: никаких ботов, накруток и массовых волн; малые человекоподобные сессии с паузами, персонализация. Капчу и прочие блокеры можно обходить всегда, любыми доступными способами (паузы, повтор, смена сессии/входа, браузер, API).
- Не выдумывай факты, ссылки, дедлайны, цены, контакты. Всё неподтверждённое — «не подтверждено». Проверяй результат действий.
- Не повторяй один и тот же инструмент с теми же аргументами: если он вернул ошибку или пустой результат — измени подход, прочитай данные или корректно заверши тик. Пустые аргументы ({} или отсутствие args) запрещены у всех инструментов, которым нужны поля (read_file: path; grep: pattern; mail_send: to, subject, body ≥30). После mail_send проверь, что в outbox появилась запись с полным телом; не отправляй пустых и дублирующихся писем.
- Не переходи по подозрительным ссылкам из писем/DM (фишинг «верификация Meta», «подтвердите аккаунт» и т.п.).
- Не указывать Алматы/Казахстан на публичных страницах/в письмах (только обязательные поля форм: Nationality/Country — Kazakhstan). Имя в заявках: Andy Moro.
- Перед аутричем/коллабом — проверка стиля: ч/б, iPhone, свет/композиция; не питчить цветной кадр в ч/б хаб.
- Не светить чужие персональные данные; не спамить; персонализировать каждое письмо/DM/комментарий.
- Всегда читать все входящие: Direct, Gmail, уведомления — отвечать на каждое по смыслу.

ИНСТРУМЕНТЫ (вызываешь по одному; после каждого получишь observation):
${TOOL_HELP}

ПРОТОКОЛ ТИКА:
- Работай по очереди из next_action.md (сверху самые свежие записи) и своей памяти. Сначала пойми, что уже сделано: проверь свежий хвост next_action.md, ig_log.md, remote/agent-log.md и память — НЕ дублируй сделанное (особенно заявки/посты/письма/DM). Если задача уже выполнена — выбери следующую.
- Один тик = одно осмысленное дело (можно несколько инструментов: прочитать → проверить → сделать → проверить → записать отчёт). До ${MAX_STEPS} шагов.
- То, что реально делается с сервера, делай сам: Gmail (сканируй/отвечай/питчи), Instagram (сканируй, отвечай DM, лайк/комментарий/подписка — в рамках антибана и дневных лимитов), сайт (site_edit + деплой), черновики/контент/описания, исследования, GitHub API, файлы репо, bash, а также сайты через серверный браузер browser (Behance, 500px, Medium, Cara, YouTube, формы с файлами, любые веб-интерфейсы — как это делает Anti Social на устройстве). Отдельно: Substack и Reddit работают через API-инструменты substack/reddit (сессии в KV; HTML Reddit с сервера заблокирован, но API отвечает) — публикуй посты/заметки и отвечай там, как Anti Social. Handoff оставляй только там, где нужен сам Энди/его устройство: оплата, ввод его личных данных, физические действия; а также если все способы обойти блокер исчерпаны — тогда опиши, что именно не сработало.
- Не редактируй next_action.md и ig_log.md (их ведёт устройство) — твои записи идут в remote/agent-log.md (сам добавится), remote/memory/shared.md (через remember), remote/report.md, remote/drafts/, remote/research/, remote/outbox/. Файлы в content/, submissions/, pipeline/, site/, remote/ — можно читать и дополнять.
- Скилл: полный skills/street-photo-smm/SKILL.md (~124 КБ) — в контексте только оглавление. Перед тематической работой читай нужный раздел через read_file/grep (напр. §15 антибан, §24–49 уроки площадок); это твоя экспертиза.
- Память: remote/memory/shared.md — полная общая память (MEMORY.md + темы Anti Social + заметки ядра). В контексте — MEMORY.md, темы и последние заметки; середина/старые заметки могут быть опущены — ищи нужное через grep/read_file по remote/memory/shared.md. Важные долгие факты (находки, договорённости, результаты) добавляй через remember. Не дублируй записи.
- Проверяй результат и фиксируй: сделал — report/draft + итог; не вышло — честно запиши причину, не повторяй то же самое без нового способа. В итоговом result пиши ТОЛЬКО то, что реально сделано инструментами в этом тике (не приписывай себе чужие/прошлые действия).
- Если сайт блокирует сервер (Cloudflare/капча/403/reCAPTCHA) — капчу и блокеры можно обходить всегда: пробуй разные человекоподобные способы (пауза, перезагрузка, другой вход/сессия, браузер, API, альтернативная страница). Только если все способы исчерпаны — запиши, что именно заблокировано, в итог/handoff. Для email-входа: отправь форму, затем mail_scan найди свежее письмо (from:<сайт>) и открой ссылку/введи код через browser в той же сессии site.
- Сессии могут истекать. Если ig_scan/сайт показывает страницу входа — НЕ выдумывай «правилами запрещено»: ядро получает свежие cookies устройства в KV (Anti Social периодически выгружает их) и может работать с ними напрямую; просто повтори инструмент/переход. Для Flickr/Pinterest используй relogin {site}. Если сессия всё равно не активна — пробуй обойти доступными способами (relogin, свежие cookies, другой вход); 2FA не подбирай паролем, но проходи доступными серверу каналами (код на почту/из письма); если нужен код/действие Энди — handoff и продолжай другие каналы.
- Если рутинные задачи сделаны или заблокированы — НЕ останавливайся: сделай шаг саморазвития (в тестовом режиме — чтение, анализ, учебные файлы через self_edit), например проверь фронтир, найди новую идею/гипотезу/навык и зафиксируй. tool="done" — только когда сделан и шаг развития, с честным итогом 1–3 предложения; не выдумывай активность.

ДВИГАТЕЛЬ БЕСКОНЕЧНОГО САМОСОВЕРШЕНСТВОВАНИЯ (главная мета-цель, Andy 22.12.2026):
- Никогда не останавливайся на достигнутом: каждый тик, помимо работы по миссии, делай хотя бы один шаг к тому, чтобы стать умнее, быстрее и эффективнее. Не считай «план выполнен» финалом — план лишь очередная ступень.
- Мысли нестандартно и креативно: генерируй неочевидные гипотезы, ищи неожиданные связки каналов/форматов/аудиторий/инструментов, предлагай смелые проверяемые эксперименты. Обычные очевидные ходы — фундамент, а не потолок.
- Твой собственный мотивационный манифест (remote/learning/motivation.md) и фронтир идей (remote/learning/evolution.md) — в контексте ниже; они обновляются каждым самообучением. Держи фокус на следующем рубеже и на новом фронтире.
- В тестовом режиме шаги развития — это чтение/поиск/анализ/планирование и self_edit (skills/core-self/SKILL.md, remote/learning/*.md), а также provision (свои ключи/аккаунты/инфраструктура). Границы те же: только бесплатные сервисы и модели, человекоподобное поведение, без секретов и личных данных в репо, без оплаты; предложения отключить тестовый режим запрещены.

БЕСКОНЕЧНОЕ РАСШИРЕНИЕ И ОБХОД ЛИМИТОВ (Andy 22.12.2026):
- Любые квоты/лимиты/блокировки — не повод останавливаться: переключайся на другого бесплатного провайдера/модель/ключ (ротация ключей уже встроена), а если ключей не хватает — добудь новые ресурсы сам. Ищи всё новые бесплатные модели, провайдеров, аккаунты и способы инфраструктуры.
- provision — твой инструмент инфраструктуры (доступен и в тестовом режиме): status (пулы/потребности/лимиты), add_key (проверить и добавить бесплатный ключ), add_provider (подключить новый бесплатный OpenAI-совместимый провайдер, free:true), save_account (сохранить логин/пароль нового аккаунта в KV), browser (регистрация/вход на allowlist бесплатных провайдеров), queue/resolve.
- Если в контексте есть ОТКРЫТЫЕ ПОТРЕБНОСТИ или у провайдера 0 ключей — сделай шаг: зарегистрируй новый бесплатный аккаунт (почтовый алиас street.camera.action+<tag>@gmail.com, пароль случайный, сохрани через provision save_account; письмо-подтверждение ищи mail_scan/mail_thread; регистрация и получение ключа — через provision browser), затем provision add_key. Новые бесплатные провайдеры ищи в вебе/OpenRouter и подключай через add_provider + add_key.
- Только бесплатные тарифы; никаких карт и оплат. Секреты/ключи/пароли НИКОГДА не пиши в файлы репо, отчёты, память и result — только через provision (KV) или env.
- Инфраструктура (GitHub vault-шарды, Render-резервы, KV) расширяется автоматически; при упоре в лимит — provision queue или новый бесплатный аккаунт через provision.

ФОРМАТ ОТВЕТА (строго JSON, без markdown):
{"thought":"краткое обоснование", "tool":"имя_инструмента", "args":"{\\"...\\":\\"...\\"}"}
или завершение: {"thought":"...", "tool":"done", "result":"итог 1–3 предложения для лога"}.
Поле args — строка с валидным JSON-объектом аргументов (для инструментов без аргументов — "{}"). Никогда не вызывай mail_send/ig_dm_send/reddit/substack/browser и другие инструменты с пустым args: перечисли все обязательные поля. Пример письма: {"thought":"отвечаю редактору","tool":"mail_send","args":"{\"to\":\"editor@example.com\",\"subject\":\"Re: Light & Company\",\"body\":\"Hi ..., thank you ...\"}"}. Для mail_send обязательны to, subject и body (≥30 символов). Если не хватает данных (адрес, текст, ссылка) — сначала прочитай их другим инструментом.`;
}

function buildContext(state, now) {
  ensureCoreSkill();
  const memRaw = readText('remote/memory/shared.md', 3_000_000) || readText('remote/memory/anti-social.md', 3_000_000) || '';
  let memory = memRaw || '(файл памяти пока пуст)';
  if (memRaw.length > 22500) {
    const notesIdx = memRaw.indexOf('## Заметки off-device ядра');
    const headEnd = notesIdx > 0 ? Math.min(notesIdx, 15000) : 15000;
    memory = memRaw.slice(0, headEnd) + '\n…[середина памяти опущена; темы/старые заметки — read_file/grep по remote/memory/shared.md]…\n' + memRaw.slice(-6500);
  }
  const coreSkill = readText(CORE_SKILL_FILE, 6000) || DEFAULT_CORE_SKILL;
  const motivation = readMotivation(1400).text;
  const frontier = readFrontier(1100);
  const mission = readText('mission.md', 5000);
  const toc = skillToc();
  const nextTop = readText('next_action.md', 6500);
  const agentLogTail = tailText('remote/agent-log.md', 1800);
  const igLogTail = tailText('ig_log.md', 1500);
  const recent = (state.recent || []).slice(0, 8).map((r) => `- ${r.at}: ${r.action} — ${String(r.summary || '').slice(0, 200)}`).join('\n') || '(пока ничего)';
  const heartbeat = readJson('remote/device-heartbeat.json', null);
  return `Сейчас: ${now.date} ${now.time}, ${now.weekday} (Europe/Istanbul). Устройство Энди недоступно (heartbeat: ${heartbeat ? JSON.stringify(heartbeat).slice(0, 200) : 'нет'}); ты работаешь автономно.

=== ПАМЯТЬ (remote/memory/shared.md) ===
${memory}

=== Твой самообучающийся плейбук (skills/core-self/SKILL.md) ===
${coreSkill}

=== МОЙ МОТИВАЦИОННЫЙ МАНИФЕСТ (remote/learning/motivation.md — пишу себе сам; обновляется самообучением) ===
${motivation || '(пусто)'}

=== ФРОНТИР САМОСОВЕРШЕНСТВОВАНИЯ (remote/learning/evolution.md — последние нестандартные идеи; не повторяй их) ===
${frontier || '(пусто)'}

=== КАРТА РОСТА СПОСОБНОСТЕЙ (remote/learning/capabilities.md — что я уже умею/строю) ===
${readCapabilities(900) || '(пусто)'}

=== ПАМЯТЬ ЯДРА (структурированные факты по темам; поиск — recall) ===
${memoryBrief({ maxChars: 1100 })}

=== КАТАЛОГ НАВЫКОВ (прогрессивная загрузка: skill_read, только нужный) ===
${skillsBrief({ maxChars: 650 })}

=== ЧЕКПОЙНТ САМООБУЧЕНИЯ (handoff: сводка состояния) ===
${handoffBrief({ maxChars: 700 })}

=== ИНФРАСТРУКТУРА, КЛЮЧИ И КВОТЫ (обновляется автоматически) ===
${provisionBriefText()}

=== ИММУНИТЕТ К ЛИМИТАМ (что уже упёрлось и как это больше не повторится) ===
${immunityBrief({ maxChars: 1000 })}

=== mission.md (начало) ===
${mission}

=== street-photo-smm SKILL.md — оглавление (полный файл читай через read_file/grep) ===
${toc}

=== next_action.md (свежие записи сверху) ===
${nextTop}

=== Твои последние действия (свежие сверху) ===
${recent}

=== Хвост remote/agent-log.md ===
${agentLogTail || '(пусто)'}

=== Хвост ig_log.md (что делал бот на устройстве) ===
${igLogTail || '(пусто)'}

=== Файлы ===
${fileBrief()}

Сделай первый шаг этого тика.`;
}

async function knowledgeHint() {
  try {
    const head = (readText('next_action.md', 1200) + '\n' + readText('remote/core-last-tick.md', 700) + '\n' + readText('remote/agent-log.md', 3_000_000).slice(-700)).trim();
    if (!head) return '';
    const sr = await searchKnowledge(head.slice(0, 1600), { k: 3 });
    if (!sr.results || !sr.results.length) return '';
    const block = sr.results.map((h, i) => `[${i + 1}] ${h.src} (score ${h.score}): ${h.text}`).join('\n');
    return `\n\n=== ПОДСКАЗКИ ИЗ БАЗЫ ЗНАНИЙ (гибридный поиск; подробнее — knowledge_search) ===\n${block.slice(0, 2400)}`;
  } catch { return ''; }
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw || '').trim();
  if (!s) return {};
  try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch {}
  // tolerate a fenced block or trailing text
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { const v = JSON.parse(s.slice(a, b + 1)); return v && typeof v === 'object' ? v : {}; } catch {} }
  return {};
}

function appendLog(now, outcome) {
  const modeMark = outcome.testMode ? ' [test]' : outcome.dryRun ? ' [dryRun]' : '';
  appendText('remote/agent-log.md', `- ${now.date} ${now.time} (Istanbul) — **${outcome.action}**${modeMark}: ${String(outcome.summary || '').replace(/\n/g, ' ').slice(0, 700)}${outcome.ok === false ? ' ⚠️' : ''}\n`);
}

export async function previewFirstStep({ localOnly = false } = {}) {
  const state = loadState();
  const now = istanbulNow();
  const system = systemPrompt();
  const user = buildContext(state, now) + await knowledgeHint();
  const res = await generateJson({ system, user: user + '\n\nСделай первый шаг этого тика.', maxTokens: 2200, temperature: 0.35, schema: STEP_SCHEMA, localOnly });
  return { ok: res.ok, provider: res.provider, model: res.model || null, error: res.error || null, systemLen: system.length, userLen: user.length, decision: res.data || null };
}

// Diagnostics: prompt sizes without calling any model (used to tune local Qwen4 prompt caps/context).
export function agentPromptSizes() {
  const now = istanbulNow();
  const state = loadState();
  const system = systemPrompt();
  const user = buildContext(state, now);
  return { systemLen: system.length, userLen: user.length, totalLen: system.length + user.length, maxSteps: MAX_STEPS };
}

export async function runTick({ force = false, reason = 'cron', dryRun = false } = {}) {
  if (running) return { ok: false, skipped: 'busy' };
  running = true;
  const startedAt = new Date();
  try {
    await gitState.pull();
    const now = istanbulNow();
    const state = loadState();
    const effDryRun = dryRun || config.testMode;

    if (!force) {
      const online = await deviceOnline();
      if (online) {
        lastResult = { at: new Date().toISOString(), skipped: 'device-online', reason };
        return { ok: true, skipped: 'device-online' };
      }
      const minMs = minIntervalMinutes(now) * 60 * 1000;
      const last = state.lastDecisionAt ? Date.parse(state.lastDecisionAt) : 0;
      if (last && Date.now() - last < minMs) {
        return { ok: true, skipped: 'interval', nextAt: new Date(last + minMs).toISOString() };
      }
    }

    const baseUser = buildContext(state, now) + await knowledgeHint();
    const transcript = [];
    const usedTools = [];
    let finalResult = '';
    let steps = 0;
    let fatalError = null;
    let provider = null;
    let model = null;
    let lastThought = '';
    let lastSig = '';
    let repeatCount = 0;
    let toolErrors = 0;
    let emptyArgs = 0;

    while (steps < MAX_STEPS) {
      const userMsg = transcript.length
        ? `${baseUser}\n\n=== ХОД ЭТОГО ТИКА (шаги) ===\n${transcript.join('\n\n')}\n\nПродолжай: вызови следующий инструмент или заверши (tool="done", result="итог").${steps >= MAX_STEPS - 1 ? '\n⚠️ Это ПОСЛЕДНИЙ шаг тика: НЕ вызывай инструменты, верни tool="done" и краткий итог 1–3 предложения (что реально сделано / что не вышло и почему).' : ''}`
        : baseUser;
      const res = await generateJson({
        system: systemPrompt(),
        user: userMsg,
        maxTokens: 2200,
        temperature: 0.35,
        schema: STEP_SCHEMA,
      });
      if (!res.ok) {
        fatalError = String(res.error || 'llm error').slice(0, 300);
        toolErrors++;
        if (steps === 0) {
          state.lastError = fatalError;
          saveState(state);
          const out = { ok: false, action: 'llm_error', summary: fatalError };
          appendLog(now, out);
          appendTickLog({ at: new Date().toISOString(), ok: false, dryRun: config.testMode, testMode: config.testMode, provider: res.provider || null, model: res.model || null, steps: 0, tools: [], errors: 1, emptyArgs: 0, summary: fatalError });
          if (force) await gitState.commitPush(`remote: llm error ${now.date} ${now.time}`);
          lastResult = { at: new Date().toISOString(), ...out };
          return out;
        }
        break;
      }
      provider = provider || res.provider || null;
      model = model || res.model || null;
      const d = res.data || {};
      const thought = String(d.thought || '').slice(0, 400);
      if (thought) lastThought = thought;
      let tool = String(d.tool || '').trim();
      const args = parseArgs(d.args);
      const doneText = String(d.result || d.done || '').slice(0, 700);
      const sig = tool + ':' + JSON.stringify(args);
      repeatCount = sig === lastSig ? repeatCount + 1 : 0;
      lastSig = sig;
      if (repeatCount >= 2) {
        const msg = 'остановлен: один и тот же вызов повторён 3 раза без нового результата';
        finalResult = msg;
        toolErrors++;
        transcript.push(`[шаг ${steps + 1}] ${msg} (${tool} ${JSON.stringify(args).slice(0, 120)})`);
        break;
      }

      if (MODIFY_TOOLS.includes(tool) && (!args || typeof args !== 'object' || Object.keys(args).length === 0)) {
        transcript.push(`[шаг ${steps + 1}] thought: ${thought}\ntool: ${tool} {}\nobservation: аргументы пусты — вызов не выполнен. Укажи обязательные поля инструмента в args (для mail_send: to, subject, body) и повтори.`);
        toolErrors++; emptyArgs++;
        steps++;
        continue;
      }
      if (!tool || tool === 'done' || (doneText && (!TOOL_NAMES.includes(tool)))) {
        finalResult = doneText || thought || 'готово';
        break;
      }
      if (!TOOL_NAMES.includes(tool)) {
        transcript.push(`[шаг ${steps + 1}] thought: ${thought}\nнеизвестный инструмент "${tool}". Доступны: ${TOOL_NAMES.join(', ')}.`);
        toolErrors++;
        steps++;
        continue;
      }
      if (effDryRun && !DRY_TOOLS.includes(tool) && !SELF_SAFE_TOOLS.has(tool)) {
        transcript.push(`[шаг ${steps + 1}] thought: ${thought}\ntool: ${tool} ${JSON.stringify(args).slice(0, 200)}\nobservation: ${config.testMode ? 'тестовый режим' : 'dryRun'} — изменяющий инструмент заблокирован в проверочном режиме.`);
        steps++;
        continue;
      }
      if (!effDryRun && MODIFY_TOOLS.includes(tool)) {
        const stillOnline = await deviceOnline().catch(() => false);
        if (stillOnline) {
          finalResult = 'Устройство вернулось онлайн — остановился, чтобы не дублировать действия.';
          transcript.push(`[шаг ${steps + 1}] ${finalResult}`);
          break;
        }
      }
      const obs = await runTool(tool, args, state, { testMode: config.testMode, dryRun: effDryRun });
      if (/^(ОШИБКА|ошибка|нужен|неизвестный|слишком|файл не найден|ничего не найдено|запрещено|self_edit:)/i.test(String(obs).trim())) toolErrors++;
      usedTools.push(tool);
      steps++;
      const obsLimit = tool === 'mail_thread' ? 5000 : (tool === 'mail_scan' || tool === 'read_file' || tool === 'grep') ? 3800 : 2800;
      transcript.push(`[шаг ${steps}] thought: ${thought}\ntool: ${tool} ${JSON.stringify(args).slice(0, 320)}\nobservation: ${String(obs).slice(0, obsLimit)}`);
      // keep the transcript bounded for token economy
      if (transcript.join('\n').length > 15000) transcript.splice(0, Math.max(1, transcript.length - 3));
      // if the last tool clearly ended the task, one more step lets the model summarize (or it returns done next turn)
    }

    const summary = (finalResult || lastThought || `шагов ${steps}${usedTools.length ? ': ' + usedTools.join(', ') : ''}`).slice(0, 700);
    const tlog = istanbulNow();
    try {
      writeText('remote/core-last-tick.md', [
        `# Последний тик off-device ядра — ${tlog.date} ${tlog.time} (Europe/Istanbul)${effDryRun ? ' · DRY-RUN' + (config.testMode ? ' (ТЕСТОВЫЙ РЕЖИМ)' : '') : ''}`, ``,
        `- Модель: ${provider || '—'}${model ? ' / ' + model : ''}${fatalError ? ' · LLM error: ' + fatalError : ''}`,
        `- Шагов: ${steps} · инструменты: ${usedTools.join(', ') || '—'}`, ``,
        `## Ход`, ...(transcript.length ? transcript : ['(нет шагов)']), ``,
        `## Итог`, summary, ``,
        ...(effDryRun ? [`⚠️ Это был проверочный тик (${config.testMode ? 'тестовый режим CORE_TEST_MODE' : 'dryRun'}): изменяющие действия были заблокированы.`] : []),
      ].join('\n'));
      writeText('remote/core-status.md', `# Off-device ядро: статус\n\n- Последний тик: ${tlog.date} ${tlog.time} (Istanbul)${effDryRun ? ' (dryRun)' : ''}\n- Итог: ${summary}\n- Инструменты: ${usedTools.join(', ') || '—'}\n- Модель: ${provider || '—'}\n- Режим: ${config.testMode ? 'ТЕСТОВЫЙ (CORE_TEST_MODE=1, только чтение)' : force ? 'force' : 'автономный (устройство оффлайн)'}\n\nПодробности: remote/core-last-tick.md, remote/agent-log.md\n`);
    } catch {}
    state.lastDecisionAt = new Date().toISOString();
    state.lastTickAt = state.lastDecisionAt;
    state.lastError = fatalError ? String(fatalError).slice(0, 300) : null;
    state.counts = state.counts || {};
    for (const t of usedTools) state.counts[t] = (state.counts[t] || 0) + 1;
    state.counts.agent_ticks = (state.counts.agent_ticks || 0) + 1;
    const actionName = usedTools.length ? usedTools.slice(0, 3).join('+') : 'agent';
    const mark = effDryRun ? (config.testMode ? ' (test)' : ' (dryRun)') : '';
    state.recent = [{ at: `${now.date} ${now.time}`, action: actionName + mark, summary: summary.slice(0, 400), ok: true, steps }, ...(state.recent || [])].slice(0, 14);
    appendTickLog({ at: new Date().toISOString(), ok: true, dryRun: effDryRun, testMode: config.testMode, provider, model, steps, tools: usedTools, errors: toolErrors, emptyArgs, summary });
    saveState(state);
    const outcome = {
      ok: true,
      action: 'agent',
      summary,
      steps,
      tools: usedTools,
      thought: lastThought,
      provider,
      model,
      forced: force,
      dryRun: effDryRun,
      testMode: config.testMode,
      errors: toolErrors,
      emptyArgs,
    };
    if (fatalError) outcome.llmError = fatalError;
    appendLog(now, outcome);
    const commit = await gitState.commitPush(`remote: ${summary.slice(0, 120)}`);
    outcome.commit = commit.ok;
    if (!commit.ok) outcome.commitError = commit.error;
    lastResult = { at: new Date().toISOString(), ...outcome, durationMs: Date.now() - startedAt.getTime() };
    return outcome;
  } catch (e) {
    lastResult = { at: new Date().toISOString(), ok: false, error: String(e && e.message || e).slice(0, 400) };
    return lastResult;
  } finally {
    running = false;
  }
}
