// Tool layer for the off-device Anti Social agent (mirrors the tools Anti Social uses on the device).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config, istanbulNow } from './config.mjs';
import { WS, exists, readText, writeText, editFile, appendText } from './fsutil.mjs';
import { withBrowser, searchWeb, fetchPage } from './browser.mjs';
import { mailInbox, mailSearch, mailThread, mailConfigured } from './mail.mjs';
import { executeAction } from './actions.mjs';
import { deploySite, indexNow } from './site.mjs';
import { webRun } from './webtool.mjs';
import { loginFlickr, loginPinterest } from './login.mjs';
import { substackProfile, substackDrafts, substackCreateDraft, substackPublishDraft, substackDeleteDraft, substackNote } from './substack.mjs';
import { redditMe, redditInbox, redditSubmit, redditComment } from './reddit.mjs';
import { searchKnowledge } from './knowledge.mjs';
import { provisionAction, provisionBriefText } from './provision.mjs';
import { recallMemory, skillsBrief, readSkill } from './metalearn.mjs';

const execFileP = promisify(execFile);

const BLOCKED = /^(\.git|\.secrets|\.remote|\.dsh|node_modules|\.env)(\/|$)|(^|\/)\.git(\/|$)/i;
const TEXT_EXT = /\.(md|txt|json|jsonl|csv|tsv|html|htm|xml|yml|yaml|js|mjs|cjs|css|sh|py|log|mdx|svg)$/i;

export const TOOL_NAMES = [
  'read_file', 'list_files', 'grep', 'write_file', 'edit_file', 'bash',
  'remember', 'web_search', 'web_fetch', 'http_fetch', 'github',
  'mail_scan', 'mail_thread', 'mail_send',
  'ig_scan', 'ig_dm_reply', 'ig_dm_send', 'ig_follow', 'ig_like', 'ig_comment',
  'research', 'draft', 'handoff', 'report', 'site_edit', 'deploy_site', 'browser', 'relogin',
  'substack', 'reddit', 'self_edit', 'knowledge_search', 'knowledge_add', 'provision',
  'recall', 'skill_list', 'skill_read',
];

export const TOOL_HELP = `
- read_file {path, offset?, limit?} — прочитать текстовый файл репо состояния (нумерация строк; по умолчанию 120 строк). Для больших файлов (mission.md, skills/street-photo-smm/SKILL.md, next_action.md, ig_log.md) читай нужные диапазоны/грепом, не весь файл.
- list_files {dir?, pattern?} — список файлов (рекурсивно до 3 уровней; pattern — regex по пути).
- grep {pattern, path?, max?} — поиск по файлам репо (regex, без учёта регистра): "файл:строка: текст".
- write_file {path, content} — записать/перезаписать файл (Не трогай .git/.secrets и remote/state.json).
- edit_file {path, old, new, all?} — точечная замена точного фрагмента (old должен встречаться один раз, если all не true).
- bash {command, timeoutMs?} — shell в папке репо (git, curl, node, sed, jq...; без секретов в окружении; таймаут 30 с).
- remember {text} — добавить факт в общую память (remote/memory/shared.md), до 500 символов.
- web_search {query, max?} — поиск в вебе.
- web_fetch {url} — открыть страницу (текст до 4500 символов).
- http_fetch {url, method?, headers?, body?} — HTTP-запрос напрямую (формы/API; JSON или строка).
- github {method, path, body?} — GitHub REST API (path от api.github.com, напр. "repos/nord686/antisocial-state/contents/README.md?ref=main").
- mail_scan {query?, max?} — Gmail: поиск/список писем (query в формате Gmail, по умолчанию "is:unread in:inbox"), вернёт письма с телами.
- mail_thread {id} — Gmail: всё письмо/тред по id.
- mail_send {to, subject, body} — отправить письмо с street.camera.action@gmail.com (лимит 40/день; только реальные персонализированные ответы/питчи).
- ig_scan {max?} — Instagram: профиль, уведомления, Direct и непрочитанные диалоги → дайджест (suggestedReply внутри). Файл в remote/inbox/.
- ig_dm_reply {to, text} — ответ в существующем диалоге Direct (to — имя/username из дайджеста).
- ig_dm_send {username, text} — новый Direct по точному username.
- ig_follow {username} — подписаться.
- ig_like {url} — лайк поста (полная ссылка /p/… или /reel/…).
- ig_comment {url, text} — короткий осмысленный комментарий (12–400 симв., без ссылок).
- research {query, urls?, focus?} — исследование: веб-поиск + разбор → карточка возможностей в remote/research/.
- draft {kind, title, content, file?} — сохранить черновик в remote/drafts/.
- handoff {title, steps, priority?} — задача устройству (только если с сервера реально нельзя: Cloudflare/капча/403, оплата, личные данные/телефон Энди, публикация IG; НЕ для того, что можно сделать через browser).
- report {title, content} — отчёт Энди в remote/report.md (сделано / нужно от него).
- site_edit {edits:[{file, find, replace}], deploy?} — правки site/ + деплой на Surge (+IndexNow).
- deploy_site {} — просто передеплоить site/ (если менял файлы руками).
- browser {site, actions:[...], textLimit?, waitMs?, userAgent?} — серверный браузер (как browser на устройстве): несколько действий за вызов в одной сессии сайта; сессия (cookies+localStorage) сохраняется в KV. ВАЖНО: actions — массив объектов, напр. args: {"site":"generic","actions":[{"action":"goto","url":"https://..."}]}; не передавай url/action верхним уровнем. site: substack, reddit, behance, medium, cara, youtube, 500px, flickr, pinterest, x, linkedin, generic. Действия: {action:"goto", url, waitMs?, waitFor?}, {action:"click", selector?|text?}, {action:"type", selector?|label?, text, enter?}, {action:"press", key}, {action:"wait", ms}, {action:"wait_for", selector|text}, {action:"upload", selector?, files:[путь в репо]}, {action:"select", selector, value|label}, {action:"eval", script}, {action:"scroll", y}, {action:"back"}, {action:"reload"}. Возвращает последний снимок страницы (текст, кнопки, поля, ссылки) + результаты действий. Перед логином/отправкой формы — смотри снимок; капчу и блокеры можно обходить всегда, человекоподобно (паузы, повтор, другой вход).
- relogin {site} — серверный повторный вход по сохранённому паролю: site="flickr" или "pinterest". Если для Instagram 2FA нужен код Энди — handoff.
- provision {action, ...} — своя инфраструктура и квоты (в т.ч. в тестовом режиме): status | add_key {provider, key, accountId?} — проверить и добавить бесплатный ключ (ротация квот; KV) | add_provider {name, baseUrl, models, free:true} — подключить новый бесплатный OpenAI-совместимый провайдер | save_account {service, email, password?, note?} — сохранить созданный аккаунт (пароль в KV, не в репо) | queue {kind, target, reason} | resolve {kind, target} | browser {url?, actions?} — браузер для входа/регистрации только на allowlist бесплатных провайдеров (Cloudflare, Render, OpenRouter, Groq, Cerebras, Cohere, AI Studio, GitHub, HuggingFace, Mistral, Together, DeepInfra, SambaNova, NVIDIA). Ключи/пароли НИКОГДА не пиши в файлы репо — только через provision.
- substack {action, ...} — Substack через внутренний API (сессия в KV): profile; drafts {limit}; create_draft {title, subtitle?, body, type?}; publish {draft_id?|title+subtitle?+body, send?:true} (send=true рассылает подписчикам — только для готового планового поста); note {text} — заметка Notes; delete_draft {draft_id}.
- reddit {action, ...} — Reddit через API (сессия в KV; HTML-сайт с сервера заблокирован, API работает): me; inbox {limit?} (ответы/упоминания); submit {subreddit, title, text?|url?, kind?}; comment {url?|thing_id?, text} (ответ на пост/комментарий).
- knowledge_search {query, k?} — гибридный поиск по базе знаний ядра (учебник, авто-уроки, журнал, память, исследования): релевантные фрагменты с источниками. Используй перед тематической задачей/планом.
- knowledge_add {title, text} — сохранить проверенное знание в базу (remote/learning/knowledge/notes), чтобы оно находилось поиском и учитывалось самообучением.
- recall {query, k?} — вспомнить релевантные факты из структурированной памяти ядра и общей памяти (поиск по темам/записям, как память бота).
- skill_list {} — каталог навыков ядра (название, описание, путь).
- skill_read {name} — прочитать навык целиком по имени из каталога (прогрессивная загрузка: читай только нужный).
- self_edit {file, content} — только в тестовом режиме: дописать свой урок в учебный файл (skills/core-self/SKILL.md, remote/learning/lessons.md, remote/learning/journal.md, remote/learning/code-proposals.md, remote/learning/experiments.md). Только добавление, без перезаписи; ≤2000 символов.
- done (tool="done", result="...") — завершить тик: итог 1–3 предложения.
`;

function cleanRel(p) {
  const rel = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!rel || rel.includes('..') || rel.includes('\0')) throw new Error('bad path');
  return rel;
}

function assertReadable(rel) {
  if (BLOCKED.test(rel)) throw new Error('path blocked');
  const abs = path.resolve(WS, rel);
  if (!abs.startsWith(path.resolve(WS) + path.sep) && abs !== path.resolve(WS)) throw new Error('path escapes');
  return abs;
}

function assertWritable(rel) {
  if (BLOCKED.test(rel)) throw new Error('path blocked');
  if (rel === 'remote/state.json' || rel === 'remote/agent-log.md' || rel === 'remote/device-heartbeat.json') throw new Error('protected file');
  return cleanRel(rel);
}

function walkFiles(dirRel, { maxDepth = 3, maxFiles = 600 } = {}) {
  const out = [];
  const start = dirRel ? path.resolve(WS, dirRel) : path.resolve(WS);
  const baseDepth = start.split(path.sep).length;
  const stack = [start];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      if (e.name === 'node_modules') continue;
      const abs = path.join(dir, e.name);
      const rel = path.relative(WS, abs).replace(/\\/g, '/');
      if (BLOCKED.test(rel)) continue;
      if (e.isDirectory()) {
        if (abs.split(path.sep).length - baseDepth < maxDepth) stack.push(abs);
      } else if (e.isFile()) {
        out.push(rel);
        if (out.length >= maxFiles) break;
      }
    }
  }
  return out.sort();
}

async function toolReadFile(args) {
  const rel = cleanRel(args.path);
  const abs = assertReadable(rel);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return `файл не найден: ${rel}`;
  const st = fs.statSync(abs);
  if (st.size > 3_000_000) return `файл слишком большой (${st.size} Б): ${rel}; используй grep`;
  const full = fs.readFileSync(abs, 'utf8');
  const lines = full.split('\n');
  const offset = Math.max(1, Number(args.offset) || 1);
  const limit = Math.max(1, Math.min(Number(args.limit) || 120, 400));
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  let out = slice.map((l, i) => `${offset + i}: ${l.length > 400 ? l.slice(0, 400) + '…' : l}`).join('\n');
  if (out.length > 9000) out = out.slice(0, 9000) + '\n…[обрезано; читай меньшим limit/offset]';
  const more = offset - 1 + limit < lines.length ? `\n…[строк всего ${lines.length}; продолжение с offset=${offset + limit}]` : `\n[конец файла: ${lines.length} строк]`;
  return out + more;
}

async function toolListFiles(args) {
  const dir = args.dir ? cleanRel(args.dir).replace(/\/$/, '') : '';
  const pattern = args.pattern ? new RegExp(String(args.pattern), 'i') : null;
  let files = walkFiles(dir, { maxDepth: 3, maxFiles: 700 });
  if (pattern) files = files.filter((f) => pattern.test(f));
  const lim = files.slice(0, 80);
  return (lim.join('\n') || '(пусто)') + (files.length > lim.length ? `\n…[всего ${files.length}, показаны первые ${lim.length}]` : '') + '\n[папка репо: /app/state — файлы относительно неё]';
}

async function toolGrep(args) {
  if (!String(args.pattern || '').trim()) return 'нужен аргумент pattern (регулярное выражение)'; 
  const re = new RegExp(String(args.pattern || ''), 'i');
  const scope = args.path ? cleanRel(args.path) : '';
  const max = Math.max(1, Math.min(Number(args.max) || 40, 60));
  const files = scope && fs.existsSync(path.resolve(WS, scope)) && fs.statSync(path.resolve(WS, scope)).isFile()
    ? [scope] : walkFiles(scope, { maxDepth: 4, maxFiles: 1500 });
  const out = [];
  for (const rel of files) {
    let st; try { st = fs.statSync(path.resolve(WS, rel)); } catch { continue; }
    if (st.size > 2_500_000) continue;
    if (!TEXT_EXT.test(rel) && !/^(mission\.md|next_action\.md|ig_log\.md)$/i.test(rel)) continue;
    let t = ''; try { t = fs.readFileSync(path.resolve(WS, rel), 'utf8'); } catch { continue; }
    const lines = t.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        out.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 260)}`);
        if (out.length >= max) break;
      }
    }
    if (out.length >= max) break;
  }
  return out.join('\n') || `ничего не найдено по /${args.pattern}/`;
}

async function toolWriteFile(args) {
  const rel = assertWritable(cleanRel(args.path));
  const content = String(args.content ?? '');
  if (content.length > 400_000) return 'слишком большой файл (>400k символов)';
  writeText(rel, content);
  return `записано: ${rel} (${content.length} симв.)`;
}

async function toolEditFile(args) {
  const rel = cleanRel(args.path);
  assertWritable(rel);
  if (!exists(rel)) return `файл не найден: ${rel}`;
  const old = String(args.old ?? '');
  if (old.length < 2) return 'old слишком короткий';
  try {
    editFile(rel, old, String(args.new ?? ''), { allowMultiple: !!args.all });
    return `исправлено: ${rel}`;
  } catch (e) {
    return 'ошибка edit_file: ' + String(e.message || e).slice(0, 200);
  }
}

async function toolBash(args) {
  const command = String(args.command || '');
  if (!command.trim()) return 'пустая команда';
  const timeout = Math.max(1000, Math.min(Number(args.timeoutMs) || 30000, 60000));
  try {
    const { stdout, stderr } = await execFileP('bash', ['-c', command], {
      cwd: WS,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: '/tmp',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        TZ: 'Europe/Istanbul',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'nord686',
        GIT_AUTHOR_EMAIL: 'nord686@users.noreply.github.com',
        GIT_COMMITTER_NAME: 'nord686',
        GIT_COMMITTER_EMAIL: 'nord686@users.noreply.github.com',
      },
    });
    let out = String(stdout || '') + (stderr ? '\n[stderr]\n' + String(stderr) : '');
    if (out.length > 3800) out = out.slice(0, 3800) + '\n…[обрезано]';
    return `exit 0\n${out.trim() || '(без вывода)'}`;
  } catch (e) {
    let out = `exit ${e.code ?? 'error'}\n` + String(e.stdout || '') + (e.stderr ? '\n[stderr]\n' + String(e.stderr) : '') + (e.killed ? '\n[таймаут]' : '');
    if (out.length > 3800) out = out.slice(0, 3800) + '\n…[обрезано]';
    return out.trim();
  }
}

async function toolRemember(args) {
  const text = String(args.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (text.length < 8) return 'слишком коротко';
  const current = readText('remote/memory/shared.md', 3_000_000);
  if (current.slice(-12000).includes(text)) return 'уже есть в памяти — запись не дублирую';
  const t = istanbulNow();
  appendText('remote/memory/shared.md', `\n- [core ${t.date} ${t.time}] ${text}\n`);
  return 'запомнено (remote/memory/shared.md)';
}

async function toolBrowser(args) {
  const site = String(args.site || 'generic');
  const actions = Array.isArray(args.actions) ? args.actions : [];
  if (!actions.length) return 'нужен непустой массив actions (например [{"action":"goto","url":"..."},{"action":"click","text":"..."}])';
  const out = await webRun({ site, actions, textLimit: args.textLimit, waitMs: args.waitMs, userAgent: args.userAgent || args.ua || undefined });
  const last = out.results[out.results.length - 1] || {};
  const sm = out.snapshot || {};
  const lines = [];
  lines.push(`site=${site} cookieCount=${out.cookieCount} persist=${JSON.stringify(out.persisted || null)}`);
  for (const r of out.results) lines.push('• ' + JSON.stringify(r).slice(0, 420));
  lines.push(`— страница: ${sm.url || last.url || ''} | ${sm.title || ''}`);
  if (sm.text) lines.push('TEXT: ' + String(sm.text).slice(0, Number(args.textLimit) || 1700));
  if (sm.buttons && sm.buttons.length) lines.push('BUTTONS: ' + sm.buttons.join(' | ').slice(0, 700));
  if (sm.links && sm.links.length) lines.push('LINKS: ' + sm.links.map((l) => `${l.t} → ${l.h}`).join(' | ').slice(0, 900));
  if (sm.inputs && sm.inputs.length) lines.push('INPUTS: ' + sm.inputs.map((i) => `${i.tag}${i.type ? '[' + i.type + ']' : ''} name=${i.name} aria=${i.aria} ph=${i.ph} id=${i.id}${i.checked !== undefined ? ' checked=' + i.checked : ''}`).join(' | ').slice(0, 700));
  if (sm.textLen > String(sm.text || '').length) lines.push(`(текст обрезан: всего ${sm.textLen} симв.)`);
  return lines.join('\n').slice(0, 9000);
}

async function toolRelogin(args) {
  const site = String(args.site || '').toLowerCase();
  if (!['flickr', 'pinterest'].includes(site)) return 'relogin поддерживает flickr и pinterest (Instagram требует 2FA-код — handoff)';
  const r = await withBrowser(async (b) => site === 'flickr'
    ? loginFlickr(b, { email: process.env.FLICKR_EMAIL || '', password: process.env.FLICKR_PASSWORD || '' })
    : loginPinterest(b, { email: process.env.PINTEREST_EMAIL || '', password: process.env.PINTEREST_PASSWORD || '' }));
  return `relogin ${site}: loggedIn=${!!r.loggedIn} cookies=${r.cookies || 0} verify=${JSON.stringify(r.verify || null)} error=${r.error || ''}`;
}

async function toolSubstack(args) {
  const action = String(args.action || args.what || '').toLowerCase();
  let r;
  if (action === 'profile') r = await substackProfile();
  else if (action === 'drafts') r = await substackDrafts({ limit: args.limit });
  else if (action === 'create_draft' || action === 'draft') r = await substackCreateDraft({ title: args.title, subtitle: args.subtitle, body: args.body || args.content, type: args.type });
  else if (action === 'publish') r = await substackPublishDraft({ draft_id: args.draft_id || args.id, title: args.title, subtitle: args.subtitle, body: args.body || args.content, send: args.send !== false, share_automatically: !!args.share_automatically });
  else if (action === 'note') r = await substackNote({ text: args.text || args.body });
  else if (action === 'delete_draft') r = await substackDeleteDraft({ draft_id: args.draft_id || args.id });
  else return 'substack: неизвестное action (profile, drafts, create_draft, publish, note, delete_draft)';
  return (r && r.ok ? 'OK ' : 'FAIL ') + JSON.stringify(r).slice(0, 1600);
}

async function toolReddit(args) {
  const action = String(args.action || args.what || '').toLowerCase();
  let r;
  if (action === 'me') r = await redditMe();
  else if (action === 'inbox') r = await redditInbox({ limit: args.limit });
  else if (action === 'submit' || action === 'post') r = await redditSubmit({ subreddit: args.subreddit || args.sr, title: args.title, text: args.text, url: args.url, kind: args.kind });
  else if (action === 'comment' || action === 'reply') r = await redditComment({ url: args.url, thing_id: args.thing_id, text: args.text });
  else return 'reddit: неизвестное action (me, inbox, submit, comment)';
  if (r && r.ok && action === 'me') { const safe = { ...r }; delete safe.modhash; return 'OK ' + JSON.stringify(safe).slice(0, 1200); }
  return (r && r.ok ? 'OK ' : 'FAIL ') + JSON.stringify(r).slice(0, 2200);
}

const SELF_EDIT_FILES = new Set([
  'skills/core-self/SKILL.md',
  'remote/learning/lessons.md',
  'remote/learning/journal.md',
  'remote/learning/code-proposals.md',
  'remote/learning/experiments.md',
]);

async function toolSelfEdit(args, opts = {}) {
  if (!opts.testMode) return 'self_edit доступен только в тестовом режиме';
  const rel = cleanRel(args.file);
  if (!SELF_EDIT_FILES.has(rel)) return `self_edit: разрешены только ${[...SELF_EDIT_FILES].join(', ')}`;
  const raw = String(args.content ?? '').replace(/\r/g, '').trim();
  if (raw.length < 8) return 'self_edit: слишком коротко (минимум 8 символов)';
  const content = raw.slice(0, 2000);
  const existing = readText(rel, 3_000_000);
  const max = rel === 'skills/core-self/SKILL.md' ? 16000 : 30000;
  if (existing.length + content.length + 8 > max) return `self_edit: файл ${rel} достиг лимита ${max} символов`;
  const t = istanbulNow();
  const entry = rel === 'skills/core-self/SKILL.md' ? `- [self ${t.date} ${t.time}] ${content.replace(/\s+/g, ' ')}` : `- [${t.date} ${t.time}] ${content}`;
  appendText(rel, `\n${entry}\n`);
  return `дописано в ${rel} (${content.length} симв.)`;
}

const REQUIRED_ARGS = {
  read_file: ['path'],
  grep: ['pattern'],
  write_file: ['path', 'content'],
  edit_file: ['path', 'old'],
  remember: ['text'],
  mail_send: ['to', 'subject', 'body'],
  mail_thread: ['id'],
  web_search: ['query'],
  web_fetch: ['url'],
  http_fetch: ['url'],
  research: ['query'],
  ig_dm_reply: ['to', 'text'],
  ig_dm_send: ['username', 'text'],
  ig_follow: ['username'],
  ig_like: ['url'],
  ig_comment: ['url', 'text'],
  browser: ['actions'],
  relogin: ['site'],
  substack: ['action'],
  reddit: ['action'],
  site_edit: ['edits'],
  draft: ['title', 'content'],
  report: ['title', 'content'],
  handoff: ['title'],
  self_edit: ['file', 'content'],
  knowledge_search: ['query'],
  knowledge_add: ['title', 'text'],
  provision: ['action'],
  recall: ['query'],
  skill_read: ['name'],
};

export async function runTool(name, args, state, opts = {}) {
  let a = (args && typeof args === 'object') ? args : {};
  // Some models put browser shorthand fields at top level or send the action array directly.
  if (name === 'browser') {
    if (Array.isArray(a)) a = { site: 'generic', actions: a };
    else if (!Array.isArray(a.actions)) {
      if (typeof a.url === 'string' && a.url) a = { ...a, actions: [{ action: typeof a.action === 'string' ? a.action : 'goto', url: a.url, ...(a.waitMs ? { waitMs: a.waitMs } : {}) }] };
      else if (typeof a.action === 'string' && a.action) { const { action, ...rest } = a; a = { ...rest, actions: [{ action, ...rest }] }; }
    }
    if (!a.site) a = { ...a, site: 'generic' };
  }
  const req = REQUIRED_ARGS[name];
  if (req) {
    const empty = (v) => v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
    const missing = req.filter((k) => empty(a[k]));
    if (missing.length) return `ОШИБКА: ${name} требует поля ${req.join(', ')}; не хватает: ${missing.join(', ')}. Заполни args и повтори.`;
    if (name === 'mail_send' && String(a.body).trim().length < 30) return 'ОШИБКА: mail_send: тело письма должно быть не короче 30 символов.';
  }
  try {
    switch (name) {
      case 'read_file': return await toolReadFile(a);
      case 'list_files': return await toolListFiles(a);
      case 'grep': return await toolGrep(a);
      case 'write_file': return await toolWriteFile(a);
      case 'edit_file': return await toolEditFile(a);
      case 'bash': return await toolBash(a);
      case 'remember': return await toolRemember(a);
      case 'knowledge_search': {
        const r = await searchKnowledge(String(a.query || ''), { k: Math.min(Math.max(Number(a.k) || 4, 1), 8) });
        if (!r.results || !r.results.length) return 'в базе знаний ничего не найдено' + (r.reason ? ': ' + r.reason : '');
        return r.results.map((x, i) => `[${i + 1}] ${x.src} (score ${x.score}${x.semantic ? ', sem ' + x.semantic : ''})\n${x.text}`).join('\n\n');
      }
      case 'recall': {
        const r = recallMemory(String(a.query || ''), { k: Math.min(Math.max(Number(a.k) || 6, 1), 10) });
        return r.length ? r.map((x, i) => `${i + 1}. [${x.src}${x.topic ? ' · ' + x.topic : ''}] (${x.score}) ${x.text}`).join('\n') : 'в памяти ничего не найдено по запросу';
      }
      case 'skill_list': return skillsBrief({ maxChars: 4000 });
      case 'skill_read': {
        const r = readSkill(String(a.name || ''));
        return r.ok ? `# ${r.name} — ${r.desc}\n${r.text}` : r.error;
      }
      case 'knowledge_add': {
        const title = String(a.title || '').replace(/[^a-zA-Zа-яА-ЯёЁ0-9 _-]/g, '').trim().slice(0, 60) || 'note';
        const ts = istanbulNow();
        const text = String(a.text || '').trim().slice(0, 4000);
        if (text.length < 20) return 'knowledge_add: слишком коротко';
        const rel = `remote/learning/knowledge/notes/${ts.date.replace(/-/g, '')}-${Date.now().toString(36)}-${title.toLowerCase().replace(/\s+/g, '-')}.md`;
        writeText(rel, `# ${title}\n\n_Добавлено ядром ${ts.date} ${ts.time} (Istanbul)._\n\n${text}\n`);
        return `сохранено в базу знаний: ${rel} (индекс обновится при следующем самообучении)`;
      }
      case 'web_search': {
        const r = await withBrowser((b) => searchWeb(b, String(a.query || ''), Math.min(Number(a.max) || 5, 8)));
        const items = r.results || [];
        return items.length ? items.map((x, i) => `${i + 1}. ${x.title || '—'} — ${x.url}\n   ${String(x.snippet || '').replace(/\s+/g, ' ').slice(0, 220)}`).join('\n') : ('ничего не найдено' + (r.error ? ': ' + r.error : ''));
      }
      case 'web_fetch': {
        const url = String(a.url || '');
        if (!/^https?:\/\//i.test(url)) return 'некорректный url';
        const p = await withBrowser((b) => fetchPage(b, url, { maxChars: 4500, timeout: 40000, waitMs: 1500 }));
        if (!p.ok) return `ошибка загрузки: ${String(p.error || '').slice(0, 200)}`;
        return `URL: ${p.url || url}\nЗаголовок: ${p.title || ''}\n${String(p.text || '').slice(0, 4300)}`;
      }
      case 'http_fetch': {
        const url = String(a.url || '');
        if (!/^https?:\/\//i.test(url)) return 'некорректный url';
        const method = String(a.method || 'GET').toUpperCase();
        const headers = (a.headers && typeof a.headers === 'object') ? a.headers : {};
        let body;
        if (a.body !== undefined) body = typeof a.body === 'string' ? a.body : JSON.stringify(a.body);
        const res = await fetch(url, { method, headers, body, redirect: 'follow', signal: AbortSignal.timeout(25000) });
        let text = await res.text();
        if (text.length > 3200) text = text.slice(0, 3200) + '\n…[обрезано]';
        return `HTTP ${res.status} ${res.statusText}\n${text}`;
      }
      case 'github': {
        if (!config.githubToken) return 'GITHUB_TOKEN не задан';
        const p = String(a.path || '').replace(/^\/+/, '');
        if (!p) return 'нужен path';
        const method = String(a.method || 'GET').toUpperCase();
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return 'метод не поддержан';
        const headers = { authorization: `Bearer ${config.githubToken}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
        let body;
        if (a.body !== undefined && method !== 'GET') {
          headers['content-type'] = 'application/json';
          body = typeof a.body === 'string' ? a.body : JSON.stringify(a.body);
        }
        const res = await fetch('https://api.github.com/' + p, { method, headers, body, signal: AbortSignal.timeout(30000) });
        let text = await res.text();
        if (text.length > 2800) text = text.slice(0, 2800) + '\n…[обрезано]';
        return `HTTP ${res.status}\n${text}`;
      }
      case 'mail_scan': {
        if (!mailConfigured()) return 'почтовый мост не настроен';
        const query = String(a.query || 'is:unread in:inbox').slice(0, 200);
        const max = Math.max(1, Math.min(Number(a.max) || 10, 15));
        const includeSeen = !!a.includeSeen;
        const r = await mailSearch({ query, max });
        if (!r.ok) return `ошибка: ${String(r.error || 'не прочитано').slice(0, 200)}`;
        const items = r.items || [];
        if (!items.length) return `писем нет (${query})`;
        const seenArr = Array.isArray(state && state.gmailSeen) ? state.gmailSeen : [];
        const seen = new Set(seenArr);
        const fresh = items.filter((m) => m.id && !seen.has(m.id));
        const hidden = items.length - fresh.length;
        if (!includeSeen && !fresh.length) return `новых писем нет (${query}); уже виденных: ${items.length}. При необходимости: mail_scan includeSeen:true или mail_thread по id.`;
        const shown = includeSeen ? items : fresh;
        if (!opts.testMode && !opts.dryRun && !includeSeen && fresh.length && state) {
          state.gmailSeen = [...new Set([...seenArr, ...fresh.map((m) => m.id)])].slice(-200);
        }
        const out = shown.map((m, i) => `[${i + 1}] id=${m.id || '—'} | от: ${m.from || '—'} | ${m.date || ''} | ${m.unread ? 'UNREAD' : 'read'} | ${m.subject || '(без темы)'}\n${String(m.body || m.snippet || '').replace(/\s+/g, ' ').slice(0, 800)}`).join('\n---\n');
        return out + (!includeSeen && hidden ? `\n…[скрыто ${hidden} уже виденных; includeSeen:true или mail_thread]` : '') + (opts.testMode || opts.dryRun ? '\n(тестовый режим: список виденных не меняется)' : '');
      }
      case 'mail_thread': {
        if (!mailConfigured()) return 'почтовый мост не настроен';
        const r = await mailThread({ id: String(a.id || '') });
        if (!r.ok) return `ошибка: ${String(r.error || 'не прочитано').slice(0, 200)}`;
        return JSON.stringify(r).slice(0, 5500);
      }
      case 'mail_send': {
        const r = await executeAction({ action: 'gmail_send', to: a.to, subject: a.subject, body: a.body }, state);
        return (r.ok ? 'OK: ' : 'ОШИБКА: ') + (r.summary || '');
      }
      case 'ig_scan': {
        const r = await executeAction({ action: 'ig_scan', max: a.max || 3, focus: a.focus }, state);
        return (r.ok ? 'OK: ' : 'ОШИБКА: ') + (r.summary || '') + (r.file ? `\nфайл: ${r.file}` : '') + (r.file ? '\n(прочитай дайджест: read_file этого файла — там suggestedReply)' : '');
      }
      case 'ig_dm_reply': return await execAct({ action: 'ig_dm_reply', to: a.to, text: a.text }, state);
      case 'ig_dm_send': return await execAct({ action: 'ig_dm_send', username: a.username || a.to, text: a.text }, state);
      case 'ig_follow': return await execAct({ action: 'ig_follow', username: a.username || a.to }, state);
      case 'ig_like': return await execAct({ action: 'ig_like', url: a.url }, state);
      case 'ig_comment': return await execAct({ action: 'ig_comment', url: a.url, text: a.text }, state);
      case 'research': return await execAct({ action: 'research', queries: [String(a.query || a.focus || '')].filter(Boolean), urls: Array.isArray(a.urls) ? a.urls : [], focus: a.focus || a.query || '' }, state);
      case 'draft': return await execAct({ action: 'draft', kind: a.kind || 'other', title: a.title || 'Черновик', content: a.content || '', file: a.file }, state);
      case 'handoff': return await execAct({ action: 'handoff', title: a.title || 'Задача', steps: a.steps || a.step || [], priority: a.priority || 'normal' }, state);
      case 'report': return await execAct({ action: 'report', title: a.title || 'Отчёт', content: a.content || '' }, state);
      case 'site_edit': return await execAct({ action: 'site_edit', edits: Array.isArray(a.edits) ? a.edits : [], deploy: a.deploy !== false }, state);
      case 'browser': return await toolBrowser(a, { dryRun: state && state._dryRun });
      case 'relogin': return await toolRelogin(a);
      case 'substack': return await toolSubstack(a);
      case 'reddit': return await toolReddit(a);
      case 'self_edit': return await toolSelfEdit(a, opts);
      case 'provision': {
        const r = await provisionAction(a);
        if (r && typeof r.summary === 'string') return r.summary;
        return JSON.stringify(r).slice(0, 3200);
      }
      case 'deploy_site': {
        const dep = await deploySite();
        const idx = dep.ok ? await indexNow(['/']) : null;
        return `деплой: ${dep.ok ? 'OK' : 'ошибка: ' + String(dep.error || dep.live?.status || 'не подтверждён')}` + (idx ? `; IndexNow: ${idx.ok ? 'OK' : 'ошибка'}` : '');
      }
      default: return `неизвестный инструмент: ${name}`;
    }
  } catch (e) {
    return `ошибка инструмента ${name}: ${String(e && e.message || e).slice(0, 300)}`;
  }
}

async function execAct(action, state) {
  const r = await executeAction(action, state);
  return (r.ok ? 'OK: ' : 'ОШИБКА: ') + String(r.summary || '') + (r.file ? `\nфайл: ${r.file}` : '');
}
