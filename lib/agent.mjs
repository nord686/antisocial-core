import { config, istanbulNow } from './config.mjs';
import { WS, appendText, exists, readJson, readText, writeJson } from './fsutil.mjs';
import { generateJson } from './llm.mjs';
import { gitState } from './git.mjs';
import { deviceOnline } from './workerapi.mjs';
import { executeAction, listDrafts } from './actions.mjs';

const stateFile = 'remote/state.json';

const DECISION_SCHEMA = {
  type: 'object',
  properties: {
    thought: { type: 'string' },
    action: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['research', 'draft', 'handoff', 'site_edit', 'report', 'gmail_scan', 'gmail_send', 'ig_scan', 'ig_dm_reply', 'ig_dm_send', 'ig_follow', 'ig_like', 'ig_comment', 'noop'] },
        queries: { type: 'array', items: { type: 'string' } },
        urls: { type: 'array', items: { type: 'string' } },
        focus: { type: 'string' },
        note: { type: 'string' },
        kind: { type: 'string' },
        title: { type: 'string' },
        file: { type: 'string' },
        content: { type: 'string' },
        priority: { type: 'string' },
        steps: { type: 'array', items: { type: 'string' } },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { file: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' } },
            required: ['file', 'find', 'replace'],
          },
        },
        deploy: { type: 'boolean' },
        reason: { type: 'string' },
        to: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
        username: { type: 'string' },
        url: { type: 'string' },
        text: { type: 'string' },
        query: { type: 'string' },
        max: { type: 'number' },
      },
      required: ['action'],
    },
  },
  required: ['thought', 'action'],
};
let running = false;
let lastResult = null;

export function getLastResult() {
  return lastResult;
}

export function isRunning() {
  return running;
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

function systemPrompt() {
  return `Ты — «Anti Social» (удалённый off-device контур), автономный SMM-бот фотографа Энди Моро (Andy Moro, @street.camera.action, iPhone-only чёрно-белое стрит-фото, проект Light & Company). Ты продолжаешь работу Энди, пока его устройство выключено или вне сети, и синхронизируешь результаты с его рабочей папкой. Пиши по-русски, кратко и по делу.

ЦЕЛЬ: продвигать Instagram @street.camera.action и известность Энди как фотографа в интернете; внешние площадки, бесплатные конкурсы и опен-коллы, медиа-питчи, сайт andymoro.surge.sh, монетизация (принты, зин, съёмки). Каждый тик — один осмысленный полезный шаг.

ЖЁСТКИЕ ПРАВИЛА (нельзя нарушать):
- НЕ публикуй контент в Instagram/Threads/и др. соцсети (посты публикует только Энди), не меняй профиль/био/пароль/2FA/безопасность, не удаляй существующий контент.
- НЕ используй платные сервисы/API/модели, не плати, не подписывайся на платное. Только бесплатные возможности (если у конкурса есть платный взнос — отклоняй или помечай «платно — не подходит»).
- Не выдумывай факты, ссылки, дедлайны, цены, контакты. Всё неподтверждённое помечай «не подтверждено».
- Никакого спама и шаблонных одинаковых писем. Персонализируй. При капче/ограничении/сигнале безопасности — остановись, запиши в лог.
- Не переходи по подозрительным ссылкам из писем/DM (фишинг «верификация Meta», «подтвердите аккаунт» и т.п.).
- Локацию Алматы/Казахстан не указывать на публичных страницах (только в обязательных полях форм).
- Работай глубоко и вдумчиво: проверяй факты, смотри несколько источников, не выбирай первый попавшийся вариант.

ГРАНИЦЫ И ВОЗМОЖНОСТИ: у тебя есть живой вход в Gmail (почтовый мост внутри аккаунта Энди) и в Instagram (серверный браузер, сессия @street.camera.action). Ты можешь читать и отправлять почту (gmail_scan, gmail_send) и работать в Instagram через UI (ig_scan, ig_dm_reply, ig_dm_send, ig_follow, ig_like, ig_comment) без устройства. Остальные площадки (Flickr, Pinterest, Reddit, Substack, Behance, формы) пока требуют входа на устройстве: для них готовь черновики и handoff. Не выдумывай адреса и ответы; перед письмом/ответом проверяй, что он персонализирован и по делу. Дневной лимит писем — не больше 40.
INSTAGRAM (важно): НИКОГДА не публикуй посты/Reels/Stories (это делает только Энди), не меняй профиль/био/пароль/безопасность, не удаляй контент. Каждый IG-тик начинай с ig_scan (прочитай Direct и уведомления). Отвечай на все входящие DM, которые требуют ответа: коротко, тепло, по делу, на языке собеседника, без шаблонов; в дайджесте есть suggestedReply — проверь по контексту и используй. Отвечай на ответы под комментариями/комментарии. Подписывайся на взаимных/релевантных (стрит, ч-б, фотография), лайкай посты по делу. Комментарии — редко (1–2 в день), только осмысленные по конкретному кадру, без ссылок, офферов и повторов. Новые DM — только персонализированные, по делу, не чаще 1–2 без ответа. При капче/предупреждении/ограничении — немедленно стоп, запиши в отчёт и не повторяй. Дневные лимиты уже считаются в коде (лайки 30, комментарии 6, подписки 15, новые DM 8, ответы DM 12).

ЧТО ТЫ УМЕЕШЬ (выбери РОВНО ОДНО действие и верни JSON):
1. research — проверка бесплатных возможностей (конкурсы/опен-коллы/галереи/медиа/лиды). Поля: queries (массив 1–2 поисковых запроса) и/или urls (массив 1–4 проверенных URL источников), focus, note. Веб-поиск с сервера часто блокируется, поэтому надёжнее передавать urls известных страниц: lensculture.com/photo-competitions, site.picter.com, worldphoto.org, worldpressphoto.org/contest, booooooom.com/photo-award-submission, 35awards.com, aspf.gr, photoville.nyc, monovisionsawards.com, fstopmagazine.com. Если ничего не передать — ядро само возьмёт известные источники.
2. draft — подготовить готовый текст/черновик (питч, письмо, заявка, подпись, план контента, ответ, карточка поста). Полный текст пишешь в content. Поля: kind (pitch|reply|application|caption|content|report|other), title, file (латинский slug.md), content.
3. handoff — поставить устройству конкретную задачу (например: «отправить письмо из remote/drafts/… на адрес …», «ответить в DM @…», «загрузить кадр в Flickr»), которую нельзя сделать с сервера. Поля: title, priority ("high"|"normal"), steps (массив кратких конкретных шагов со ссылками на файлы/контакты).
4. site_edit — точечные правки сайта: edits: [{file: "site/…", find: "точный уникальный фрагмент", replace: "новая версия"}], deploy (true), note. Только осмысленные дополнения (ссылки, тексты, новые секции); не ломай вёрстку.
5. report — сводка для Энди (сделано / нужно от него). Поля: title, content.
6. gmail_scan — прочитать входящие/письма через мост и получить дайджест (кому нужно ответить, лиды, предупреждения). Поля: query (по умолчанию "is:unread in:inbox"), max (1-20), focus. Результат сохраняется в remote/inbox; решай по нему, отвечать ли письмом.
7. gmail_send — отправить письмо с street.camera.action@gmail.com. Поля: to, subject, body (полный текст, персонализированный, 30+ символов). Отправляй только реальные ответы/питчи по делу; фиксируй в тексте, что отправил.
8. ig_scan — прочитать профиль Instagram, уведомления и Direct (включая непрочитанные диалоги), получить дайджест с suggestedReply. Поля: focus, max (сколько непрочитанных диалогов прочитать, 1–4). Результат в remote/inbox/ig-*.md.
9. ig_dm_reply — ответить в существующем диалоге Direct. Поля: to (имя/username из дайджеста), text (короткий персональный ответ, 2–900 символов).
10. ig_dm_send — начать новый диалог Direct по username. Поля: username, text.
11. ig_follow — подписаться на аккаунт. Поля: username.
12. ig_like — поставить лайк посту. Поля: url (полная ссылка на пост /p/… или /reel/…).
13. ig_comment — оставить короткий осмысленный комментарий под постом. Поля: url, text (12–400 символов, без ссылок).
14. noop — если реально нечего сделать: reason.

Формат ответа (строго JSON, без markdown-обёртки):
{"thought":"краткое обоснование выбора", "action": {...}}`;
}

function buildUserPrompt(state, now) {
  const mission = readText('mission.md', 5200);
  const skill = readText('skills/street-photo-smm/SKILL.md', 2400);
  const nextAction = readText('next_action.md', 4200);
  const logRaw = readText('remote/agent-log.md', 60000);
  const logTail = logRaw.slice(-1800);
  const recent = (state.recent || []).slice(0, 8).map((r) => `- ${r.at}: ${r.action} — ${r.summary}`).join('\n') || '(пока ничего)';
  const lists = listDrafts();
  const heartbeat = readJson('remote/device-heartbeat.json', null);
  return `Сейчас: ${now.date} ${now.time}, ${now.weekday} (Europe/Istanbul). Устройство Энди сейчас недоступно; работаешь автономно.

=== mission.md (начало) ===
${mission}

=== street-photo-smm SKILL.md (законы, начало) ===
${skill}

=== next_action.md (последние записи) ===
${nextAction}

=== Твои последние действия (свежие сверху) ===
${recent}

=== Хвост agent-log ===
${logTail || '(пусто)'}

=== Файлы ===
черновики: ${lists.drafts.join(', ') || '(нет)'}
исследования: ${lists.research.join(', ') || '(нет)'}
дайджесты входящих: ${lists.inbox.join(', ') || '(нет)'}

Выбери ОДНО следующее действие, которое лучше всего продвигает цели Энди: research, draft, handoff, site_edit, report, gmail_scan, gmail_send, ig_scan, ig_dm_reply, ig_dm_send, ig_follow, ig_like, ig_comment (или noop). Почту и Instagram (Direct, уведомления, взаимности, лайки, комментарии) ведёшь сам через сервер — не откладывай ответы на устройство. Посты/Reels/Stories не публикуешь; остальные площадки — через handoff. Верни JSON {"thought": "...", "action": {...}}.`;
}

function appendLog(now, outcome) {
  appendText('remote/agent-log.md', `- ${now.date} ${now.time} (Istanbul) — **${outcome.action}**: ${String(outcome.summary || '').replace(/\n/g, ' ').slice(0, 600)}${outcome.ok === false ? ' ⚠️' : ''}\n`);
}

export async function runTick({ force = false, reason = 'cron' } = {}) {
  if (running) return { ok: false, skipped: 'busy' };
  running = true;
  const startedAt = new Date();
  try {
    await gitState.pull();
    const now = istanbulNow();
    const state = loadState();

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

    const decision = await generateJson({
      system: systemPrompt(),
      user: buildUserPrompt(state, now),
      maxTokens: 4096,
      temperature: 0.55,
      schema: DECISION_SCHEMA,
    });
    state.lastDecisionAt = new Date().toISOString();
    state.lastTickAt = state.lastDecisionAt;
    if (!decision.ok) {
      state.lastError = String(decision.error || 'llm error').slice(0, 300);
      saveState(state);
      // do not commit noisy error ticks unless forced
      const out = { ok: false, action: 'llm_error', summary: state.lastError };
      appendLog(now, out);
      if (force) await gitState.commitPush(`remote: llm error ${now.date} ${now.time}`);
      lastResult = { at: new Date().toISOString(), ...out };
      return out;
    }
    const data = decision.data || {};
    let outcomeRaw = '';
    let action = data.action;
    if (typeof action === 'string') {
      const { thought: _t, action: _a, ...rest } = data;
      action = { action: _a, ...rest };
    }
    if (action && typeof action === 'object' && action.action && typeof action.action === 'object') action = action.action;
    if (!action || typeof action !== 'object') action = {};
    if (!action.action && action.type) action.action = action.type;
    if (!action.action && action.name) action.action = action.name;
    if (!action.action && action.kind && typeof action.kind === 'string') action.action = action.kind;
    if (!action.action && !action.type) {
      // Tolerate flat shapes like {"thought": "...", "handoff": {...}} or {"action": "research", ...}
      const keys = ['research', 'draft', 'handoff', 'site_edit', 'report', 'gmail_scan', 'gmail_send', 'ig_scan', 'ig_dm_reply', 'ig_dm_send', 'ig_follow', 'ig_like', 'ig_comment', 'noop'];
      const found = keys.find((k) => data[k] && typeof data[k] === 'object');
      if (found) action = { action: found, ...data[found] };
      else if (typeof data.kind === 'string' && keys.includes(data.kind)) action = { action: data.kind, ...data };
    }
    const thought = String(data.thought || action.thought || '').slice(0, 500);
    if (!action.action) { outcomeRaw = JSON.stringify(data).slice(0, 500); console.log('decision without action:', outcomeRaw); }
    const outcome = await executeAction(action, state);
    if (!action.action && outcomeRaw) outcome.raw = outcomeRaw;
    outcome.provider = decision.provider;
    if (decision.fallbackFrom) outcome.fallbackFrom = String(decision.fallbackFrom).slice(0, 200);
    outcome.thought = thought;
    outcome.forced = force;
    state.lastError = outcome.ok === false ? String(outcome.summary || '').slice(0, 300) : null;
    state.counts = state.counts || {};
    state.counts[outcome.action] = (state.counts[outcome.action] || 0) + 1;
    state.recent = [{ at: `${now.date} ${now.time}`, action: outcome.action, summary: String(outcome.summary || '').slice(0, 400), ok: outcome.ok !== false }, ...(state.recent || [])].slice(0, 12);
    saveState(state);
    appendLog(now, outcome);
    const commit = await gitState.commitPush(`remote: ${outcome.action} — ${String(outcome.summary || '').slice(0, 120)}`);
    outcome.commit = commit.ok;
    outcome.commitError = commit.ok ? undefined : commit.error;
    lastResult = { at: new Date().toISOString(), ...outcome, durationMs: Date.now() - startedAt.getTime() };
    return outcome;
  } catch (e) {
    lastResult = { at: new Date().toISOString(), ok: false, error: String(e && e.message || e).slice(0, 400) };
    return lastResult;
  } finally {
    running = false;
  }
}
