import { config, istanbulNow } from './config.mjs';
import { WS, appendText, editFile, exists, listFiles, readJson, readText, writeJson, writeText } from './fsutil.mjs';
import { generateJson } from './llm.mjs';
import { withBrowser, searchWeb, fetchPage, scanGmail, scanInstagram, sendGmail } from './browser.mjs';
import { deploySite, indexNow } from './site.mjs';
import { mailConfigured, mailInbox, mailSend, mailSearch, mailThread } from './mail.mjs';
import { igProfile, igNotifications, igInbox, igDmReply, igDmSend, igFollow, igLike, igComment } from './instagram.mjs';

export const KNOWN_SOURCES = [
  'https://www.lensculture.com/photo-competitions',
  'https://site.picter.com',
  'https://www.worldphoto.org/sony-world-photography-awards',
  'https://www.worldpressphoto.org/contest',
  'https://www.booooooom.com/photo-award-submission',
  'https://35awards.com/en',
  'https://www.aspf.gr/competition',
  'https://photoville.nyc/open-air-submissions',
  'https://monovisionsawards.com/',
  'https://www.fstopmagazine.com/submissions.html',
];

export function slugify(s, fallback = 'item') {
  const t = String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return t || fallback;
}

function nowStamp() {
  const t = istanbulNow();
  return `${t.date} ${t.time}`;
}

export async function executeResearch(action, state) {
  const queries = Array.isArray(action.queries) ? action.queries.filter(Boolean).slice(0, 2) : [];
  const directUrls = Array.isArray(action.urls) ? action.urls.filter((u) => /^https?:\/\//i.test(String(u))).slice(0, 4) : [];
  const focus = String(action.focus || action.note || '').slice(0, 300);
  if (!queries.length && !directUrls.length) return { ok: false, action: 'research', summary: 'нет запросов и URL источников' };
  const searchResults = [];
  const pages = [];
  if (queries.length) {
    for (const q of queries) {
      const r = await withBrowser((browser) => searchWeb(browser, String(q), 6));
      searchResults.push(r);
    }
  }
  const urls = directUrls.map((u) => ({ title: '', url: u, snippet: '' }));
  for (const r of searchResults) {
    for (const item of r.results || []) {
      if (!/^https?:\/\//i.test(item.url)) continue;
      if (/\.(pdf|jpg|jpeg|png|gif|zip|mp4|mov|webp)(\?|$)/i.test(item.url)) continue;
      if (urls.some((u) => u.url === item.url)) continue;
      urls.push(item);
    }
  }
  if (!urls.length) {
    // Search engines are often blocked from a datacenter IP: fall back to known opportunity pages.
    for (const u of KNOWN_SOURCES.slice(0, 3)) urls.push({ title: '', url: u, snippet: '' });
  }
  for (const item of urls.slice(0, directUrls.length ? 4 : 3)) {
    const p = await withBrowser((browser) => fetchPage(browser, item.url, { maxChars: 5000, timeout: 40000, waitMs: 1500 }));
    pages.push({ title: item.title, url: item.url, snippet: item.snippet, ...p });
  }

  const searchBlock = searchResults.map((r) =>
    `Запрос: ${r.query}\n` + (r.results || []).map((x, i) => `${i + 1}. ${x.title} — ${x.url}\n   ${x.snippet}`).join('\n')
  ).join('\n\n');
  const pageBlock = pages.map((p) =>
    `URL: ${p.url}\nЗаголовок: ${p.title || ''}\n${p.ok ? (p.text || '').slice(0, 3200) : 'ОШИБКА: ' + (p.error || '')}`
  ).join('\n\n---\n\n');

  const extract = await generateJson({
    system: `Ты — аналитик SMM-контура Anti Social (фотограф Andy Moro, @street.camera.action, iPhone-only ч/б стрит-фото). Извлекай ТОЛЬКО подтверждённые факты из предоставленных страниц. Никогда не выдумывай названия, ссылки, дедлайны, стоимость. Если данных нет — пустой массив. Различай бесплатно/платно. Отбирай только то, что реально подходит Andy (уличная/ч-б фотография, люди/свет/животные, iPhone). Верни JSON: {"summary":"2-4 предложения", "items":[{"title":"","organizer":"","deadline":"YYYY-MM-DD или не указан","fee":"бесплатно|платно: сумма|не указано","requirements":"кратко","why":"почему подходит","url":"","confidence":"high|medium|low"}], "rejected":[{"title":"","reason":""}], "next":"что проверить/сделать дальше"}`,
    user: `Сегодня: ${nowStamp()} (Europe/Istanbul). Фокус: ${focus || 'поиск возможностей'}\n\nРЕЗУЛЬТАТЫ ПОИСКА:\n${searchBlock.slice(0, 9000)}\n\nСТРАНИЦЫ:\n${pageBlock.slice(0, 16000)}`,
    maxTokens: 2200,
    temperature: 0.2,
  });

  const t = istanbulNow();
  const file = `remote/research/${t.date}-${slugify(queries[0], 'research')}.md`;
  let body;
  let summary;
  if (extract.ok) {
    const d = extract.data || {};
    summary = String(d.summary || 'исследование выполнено').slice(0, 500);
    body = [
      `# Исследование: ${focus || queries.join('; ')}`,
      ``,
      `Дата: ${nowStamp()} (Europe/Istanbul)${queries.length ? ' · запросы: ' + queries.join(' | ') : ''}${directUrls.length ? ' · источники: ' + directUrls.join(', ') : ''}`,
      ``,
      `## Вывод`,
      summary,
      ``,
      `## Найденные возможности`,
      ...(Array.isArray(d.items) && d.items.length ? d.items.map((it) =>
        `- **${it.title || '—'}** — ${it.organizer || '—'} · дедлайн: ${it.deadline || 'не указан'} · ${it.fee || 'не указано'} · ${it.url || ''}\n  - требования: ${it.requirements || '—'}\n  - почему подходит: ${it.why || '—'} (уверенность: ${it.confidence || '—'})`
      ) : ['- не найдено подтверждённых бесплатных возможностей']),
      ``,
      ...(Array.isArray(d.rejected) && d.rejected.length ? ['## Отклонено', ...d.rejected.map((r) => `- ${r.title || '—'}: ${r.reason || '—'}`), ``] : []),
      `## Дальше`,
      String(d.next || '—'),
      ``,
      `## Источники`,
      ...searchResults.flatMap((r) => (r.results || []).map((x) => `- ${x.title} — ${x.url}`)),
      ...pages.map((p) => `- ${p.title || p.url} — ${p.url}`),
      ``,
    ].join('\n');
  } else {
    summary = `исследование сохранено (LLM-разбор недоступен: ${extract.error || 'ошибка'})`;
    body = `# Исследование: ${focus || queries.join('; ')}\n\nДата: ${nowStamp()}\n\n## Поиск\n${searchBlock}\n\n## Страницы\n${pageBlock}\n`;
  }
  writeText(file, body);
  return { ok: true, action: 'research', summary, file, llm: extract.ok ? extract.provider : null, items: extract.ok && extract.data && Array.isArray(extract.data.items) ? extract.data.items.slice(0, 3) : [] };
}

export async function executeDraft(action) {
  const kind = String(action.kind || 'other').slice(0, 30);
  const title = String(action.title || 'Черновик').slice(0, 160);
  const content = String(action.content || '').trim();
  if (content.length < 20) return { ok: false, action: 'draft', summary: 'пустой черновик' };
  const t = istanbulNow();
  let name = String(action.file || '').replace(/[\\/]+/g, '-').replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!/\.md$/i.test(name)) name = slugify(title) + '.md';
  const file = `remote/drafts/${t.date}-${name}`;
  writeText(file, `---\nkind: ${kind}\ntitle: ${title}\ncreated: ${nowStamp()} (Europe/Istanbul)\nstatus: draft\n---\n\n${content}\n`);
  return { ok: true, action: 'draft', summary: `черновик «${title}» (${kind}) → ${file}`, file };
}

export async function executeBrowserScan(action, state = {}) {
  const site = String(action.site || '').toLowerCase();
  const focus = String(action.focus || '').slice(0, 200);
  if (!['gmail', 'instagram'].includes(site)) return { ok: false, action: 'browser_scan', summary: `неизвестный site: ${site}` };
  if (site === 'gmail' && mailConfigured()) return executeGmailScan(action, state);
  const scan = await withBrowser(async (browser) => (site === 'gmail' ? scanGmail(browser) : scanInstagram(browser)));
  const t = istanbulNow();
  const stamp = `${t.date}_${t.time.replace(':', '')}`;
  const rawFile = `remote/inbox/${site}-${stamp}.md`;
  writeText(rawFile, `# ${site} scan ${nowStamp()} (Europe/Istanbul)\n\n- ok: ${scan.ok}\n- loggedOut: ${scan.loggedOut || false}\n- challenge: ${scan.challenge || false}\n- url: ${scan.url || ''}\n- cookies: ${scan.cookieCount || 0}\n- error: ${scan.error || ''}\n\n${scan.text || ''}\n`);
  if (!scan.ok) {
    return { ok: false, action: 'browser_scan', summary: `${site}: ${scan.loggedOut ? 'сессия не активна (нужно обновить cookies)' : scan.challenge ? 'сигнал безопасности — остановлено' : (scan.error || 'не удалось прочитать')}`, file: rawFile };
  }
  const digest = await generateJson({
    system: `Ты — Anti Social, аккуратный ассистент фотографа Andy Moro (@street.camera.action). Проанализируй снимок входящих (${site}) и верни JSON. Не выдумывай. Игнорируй фишинговые/подозрительные сообщения (верификация, «подтвердите аккаунт», ссылки от неизвестных) — отметь их как spam. Верни: {"summary":"кратко: что нового/важного","needsReply":[{"from":"","topic":"","why":"","suggestedReply":"1-3 предложения"}],"leads":[{"name":"","detail":"","potential":"high|medium|low"}],"opportunities":["..."],"warnings":["..."]}`,
    user: `Дата: ${nowStamp()} (Europe/Istanbul). Фокус: ${focus || 'все входящие'}\n\nТекст страницы (снимок ${site}):\n${(scan.text || '').slice(0, 8500)}`,
    maxTokens: 1800,
    temperature: 0.2,
  });
  let summary = `${site}: входящие прочитаны`;
  let digestFile = null;
  if (digest.ok) {
    const d = digest.data || {};
    summary = `${site}: ${String(d.summary || 'входящие прочитаны').slice(0, 400)}`;
    digestFile = `remote/inbox/${site}-${stamp}-digest.md`;
    writeText(digestFile, [
      `# Дайджест ${site} — ${nowStamp()} (Europe/Istanbul)`,
      ``,
      `## Итог`,
      String(d.summary || '—'),
      ``,
      `## Требуют ответа`,
      ...(Array.isArray(d.needsReply) && d.needsReply.length ? d.needsReply.map((r) => `- **${r.from || '—'}** — ${r.topic || ''}\n  - почему: ${r.why || '—'}\n  - предлагаемый ответ: ${r.suggestedReply || '—'}`) : ['- нет']),
      ``,
      `## Лиды`,
      ...(Array.isArray(d.leads) && d.leads.length ? d.leads.map((l) => `- ${l.name || '—'}: ${l.detail || '—'} (${l.potential || '—'})`) : ['- нет']),
      ``,
      `## Возможности`,
      ...(Array.isArray(d.opportunities) && d.opportunities.length ? d.opportunities.map((o) => `- ${o}`) : ['- нет']),
      ``,
      `## Предупреждения`,
      ...(Array.isArray(d.warnings) && d.warnings.length ? d.warnings.map((w) => `- ${w}`) : ['- нет']),
      ``,
      `Сырой снимок: ${rawFile}`,
      ``,
    ].join('\n'));
  }
  return { ok: true, action: 'browser_scan', summary, file: digestFile || rawFile };
}

export async function executeGmailSend(action, state) {
  if (!config.allowGmailSend) return { ok: false, action: 'gmail_send', summary: 'отправка писем отключена конфигурацией' };
  const to = String(action.to || '').trim();
  const subject = String(action.subject || '').trim();
  const body = String(action.body || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { ok: false, action: 'gmail_send', summary: 'некорректный адрес: укажи to, subject и body (≥30 символов)' };
  if (!subject || body.length < 30) return { ok: false, action: 'gmail_send', summary: 'пустое письмо: обязательны поля to, subject и body (≥30 символов)' };
  const t = istanbulNow();
  const sends = (state.gmailSends && state.gmailSends.date === t.date) ? state.gmailSends.count || 0 : 0;
  if (sends >= config.maxGmailSendsPerDay) return { ok: false, action: 'gmail_send', summary: `дневной лимит писем (${config.maxGmailSendsPerDay})` };
  if (!mailConfigured()) return { ok: false, action: 'gmail_send', summary: 'почтовый мост не настроен' };
  const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const ledger = Array.isArray(state.mailLedger) ? state.mailLedger : [];
  const key = `${norm(to)}|${norm(subject)}|${norm(body).slice(0, 240)}`;
  const recent = ledger.find((e) => e.key === key && Date.now() - Date.parse(e.at) < 12 * 3600 * 1000);
  if (recent) return { ok: false, action: 'gmail_send', summary: `похожее письмо уже отправлено ${recent.at} (${recent.to}); не дублирую` };
  const res = await mailSend({ to, subject, body, html: action.html ? String(action.html) : undefined });
  if (res.ok) {
    state.mailLedger = [...ledger.filter((e) => Date.now() - Date.parse(e.at) < 48 * 3600 * 1000), { key, to, subject: subject.slice(0, 160), at: new Date().toISOString() }].slice(-100);
    state.gmailSends = { date: t.date, count: sends + 1 };
    writeText(`remote/outbox/sent-${t.date}-${slugify(subject, 'mail')}.md`, `# Отправленное письмо\n\n- Кому: ${to}\n- Тема: ${subject}\n- Когда: ${nowStamp()} (Europe/Istanbul)\n- Через: mail bridge (Apps Script)\n\n---\n\n${body}\n`);
    return { ok: true, action: 'gmail_send', summary: `письмо отправлено: ${to} — «${subject}»`, to };
  }
  return { ok: false, action: 'gmail_send', summary: `отправка не удалась: ${String(res.error || 'не подтверждено').slice(0, 200)}` };
}

export async function executeGmailScan(action, state) {
  if (!mailConfigured()) return { ok: false, action: 'gmail_scan', summary: 'почтовый мост не настроен' };
  const query = String(action.query || 'is:unread in:inbox').slice(0, 200);
  const max = Math.min(Number(action.max) || 10, 20);
  const r = action.threadId ? await mailThread({ id: String(action.threadId) }) : await mailSearch({ query, max });
  if (!r.ok) return { ok: false, action: 'gmail_scan', summary: `gmail: ${String(r.error || 'ошибка чтения').slice(0, 200)}` };
  const items = r.items || (r.messages ? [{ id: r.id, subject: r.subject, from: (r.messages[0] || {}).from, date: (r.messages[0] || {}).date, unread: r.unread, body: (r.messages || []).map((m) => m.body).join('\n---\n') }] : []);
  const t = istanbulNow();
  const stamp = `${t.date}_${t.time.replace(':', '')}`;
  const rawFile = `remote/inbox/gmail-${stamp}.md`;
  const block = items.map((m, i) => `## ${i + 1}. ${m.subject || '(без темы)'}\n- от: ${m.from || ''}\n- дата: ${m.date || ''}\n- непрочитано: ${m.unread ? 'да' : 'нет'}\n\n${String(m.body || '').slice(0, 2500)}`).join('\n\n---\n\n');
  writeText(rawFile, `# Gmail scan ${nowStamp()} (Europe/Istanbul)\n\n- query: ${action.threadId ? 'thread ' + action.threadId : query}\n- найдено: ${items.length}\n\n${block}\n`);
  if (!items.length) return { ok: true, action: 'gmail_scan', summary: `${action.threadId ? 'письмо' : 'gmail'}: новых писем нет (${query})`, file: rawFile };

  const digest = await generateJson({
    system: `Ты — Anti Social, аккуратный ассистент фотографа Andy Moro (@street.camera.action). Проанализируй входящие (Gmail) и верни JSON. Не выдумывай. Фишинговые/подозрительные сообщения («верификация Meta», «подтвердите аккаунт», просьбы кода/пароля, ссылки от неизвестных) — отметь как spam/warnings и НЕ отвечай на них. Верни: {"summary":"кратко: что нового/важного","needsReply":[{"from":"","subject":"","topic":"","why":"","suggestedReply":"1-3 предложения"}],"leads":[{"name":"","detail":"","potential":"high|medium|low"}],"opportunities":["..."],"warnings":["..."]}`,
    user: `Дата: ${nowStamp()} (Europe/Istanbul). Фокус: ${String(action.focus || 'входящие').slice(0, 200)}\n\nПисьма:\n${block.slice(0, 9000)}`,
    maxTokens: 1800,
    temperature: 0.2,
  });
  let summary = `gmail: прочитано писем — ${items.length}`;
  let digestFile = null;
  if (digest.ok) {
    const d = digest.data || {};
    summary = `gmail: ${String(d.summary || 'письма прочитаны').slice(0, 400)}`;
    digestFile = `remote/inbox/gmail-${stamp}-digest.md`;
    writeText(digestFile, [
      `# Дайджест Gmail — ${nowStamp()} (Europe/Istanbul)`, ``,
      `## Итог`, String(d.summary || '—'), ``,
      `## Требуют ответа`,
      ...(Array.isArray(d.needsReply) && d.needsReply.length ? d.needsReply.map((x) => `- **${x.from || '—'}** — ${x.subject || ''}: ${x.topic || ''}\n  - почему: ${x.why || '—'}\n  - предлагаемый ответ: ${x.suggestedReply || '—'}`) : ['- нет']), ``,
      `## Лиды`,
      ...(Array.isArray(d.leads) && d.leads.length ? d.leads.map((x) => `- ${x.name || '—'}: ${x.detail || '—'} (${x.potential || '—'})`) : ['- нет']), ``,
      `## Возможности`,
      ...(Array.isArray(d.opportunities) && d.opportunities.length ? d.opportunities.map((x) => `- ${x}`) : ['- нет']), ``,
      `## Предупреждения`,
      ...(Array.isArray(d.warnings) && d.warnings.length ? d.warnings.map((x) => `- ${x}`) : ['- нет']), ``,
      `Сырой снимок: ${rawFile}`, ``,
    ].join('\n'));
  }
  state.gmailSeen = [...new Set([...(state.gmailSeen || []), ...items.map((m) => m.id).filter(Boolean)])].slice(-80);
  return { ok: true, action: 'gmail_scan', summary, file: digestFile || rawFile, count: items.length };
}

export async function executeSiteEdit(action) {
  const edits = Array.isArray(action.edits) ? action.edits.slice(0, 10) : [];
  if (!edits.length) return { ok: false, action: 'site_edit', summary: 'нет правок' };
  const changed = [];
  for (const ed of edits) {
    const file = String(ed.file || '').replace(/^\.?\//, '');
    if (!/^site\/[A-Za-z0-9._/-]+\.(html|xml|txt|json|css)$/i.test(file) || file.includes('..')) {
      return { ok: false, action: 'site_edit', summary: `недопустимый файл: ${file}` };
    }
    const find = String(ed.find || '');
    const replace = String(ed.replace || '');
    if (find.length < 8) return { ok: false, action: 'site_edit', summary: 'слишком короткий фрагмент поиска' };
    if (!exists(file)) return { ok: false, action: 'site_edit', summary: `файл не найден: ${file}` };
    try {
      editFile(file, find, replace);
      changed.push(file);
    } catch (e) {
      return { ok: false, action: 'site_edit', summary: `ошибка правки ${file}: ${String(e.message || e).slice(0, 160)}` };
    }
  }
  let deploy = null;
  let idx = null;
  if (action.deploy !== false) {
    deploy = await deploySite();
    if (deploy.ok) idx = await indexNow(changed.map((f) => '/' + f.replace(/^site\//, '')));
  }
  const files = [...new Set(changed)].map((f) => f.replace(/^site\//, ''));
  const summary = `сайт обновлён: ${files.join(', ')}; деплой: ${deploy ? (deploy.ok ? 'OK' : 'ошибка: ' + (deploy.error || deploy.live?.status || 'не подтверждён')) : 'не запускался'}${idx ? (idx.ok ? '; IndexNow OK' : '; IndexNow ' + idx.status) : ''}`;
  return { ok: !deploy || deploy.ok, action: 'site_edit', summary, files };
}

export async function executeHandoff(action) {
  const title = String(action.title || 'Задача для устройства').slice(0, 160);
  const steps = Array.isArray(action.steps) ? action.steps.map((x) => String(x)).filter(Boolean) : (action.steps ? [String(action.steps)] : []);
  if (!steps.length) return { ok: false, action: 'handoff', summary: 'пустая задача' };
  const priority = String(action.priority || 'normal').toLowerCase() === 'high' ? 'HIGH' : 'normal';
  const now = istanbulNow();
  const block = `\n## [${priority}] ${title} — ${now.date} ${now.time} (Istanbul)\n${steps.map((s) => `- [ ] ${s}`).join('\n')}\n`;
  appendText('remote/device-queue.md', block);
  return { ok: true, action: 'handoff', summary: `задача для устройства: «${title}» (${steps.length} шаг.)`, file: 'remote/device-queue.md' };
}

export async function executeReport(action) {
  const title = String(action.title || 'Отчёт').slice(0, 160);
  const content = String(action.content || '').trim();
  if (content.length < 20) return { ok: false, action: 'report', summary: 'пустой отчёт' };
  const t = istanbulNow();
  const file = `remote/report.md`;
  writeText(file, `# ${title}\n\n_Обновлено: ${nowStamp()} (Europe/Istanbul, off-device контур)_\n\n${content}\n`);
  return { ok: true, action: 'report', summary: `отчёт для Энди обновлён: «${title}»`, file };
}

const IG_LIMITS = { like: 30, comment: 6, follow: 15, dm: 12, dm_new: 8 };

function igQuota(state, kind) {
  const t = istanbulNow();
  if (!state.igQuota || state.igQuota.date !== t.date) state.igQuota = { date: t.date, count: {} };
  const n = state.igQuota.count[kind] || 0;
  const limit = IG_LIMITS[kind] || 10;
  return { ok: n < limit, n, limit };
}

function igBump(state, kind) {
  const t = istanbulNow();
  if (!state.igQuota || state.igQuota.date !== t.date) state.igQuota = { date: t.date, count: {} };
  state.igQuota.count[kind] = (state.igQuota.count[kind] || 0) + 1;
}

export async function executeIgScan(action, state) {
  const scan = await withBrowser(async (b) => ({
    profile: await igProfile(b),
    notifications: await igNotifications(b, { limit: 2000 }),
    inbox: await igInbox(b, { maxUnread: Math.min(Number(action.max) || 3, 4), waitMs: 9000 }),
  }));
  const prof = (scan.profile && scan.profile.ok) ? scan.profile : null;
  const notif = (scan.notifications && scan.notifications.ok) ? scan.notifications.text : '';
  const inbox = scan.inbox || {};
  const threadsBlock = (inbox.threads || []).map((t, i) => `## Диалог ${i + 1}: ${t.label || ''}\n${t.error ? 'ОШИБКА: ' + t.error : String(t.text || '').slice(0, 2600)}`).join('\n\n---\n\n');
  const raw = [
    `# Instagram scan ${nowStamp()} (Europe/Istanbul)`, ``,
    `## Профиль`, prof ? `${prof.counts?.posts || '?'} posts · ${prof.counts?.followers || '?'} followers · ${prof.counts?.following || '?'} following\n${String(prof.header || '').slice(0, 500)}` : 'не прочитан', ``,
    `## Уведомления`, String(notif || '').slice(0, 1800) || '—', ``,
    `## Direct (список)`, (inbox.list || []).join('\n') || '—', ``,
    `## Непрочитанные диалоги`, threadsBlock || '—', ``,
  ].join('\n');
  const t = istanbulNow();
  const stamp = `${t.date}_${t.time.replace(':', '')}`;
  const rawFile = `remote/inbox/ig-${stamp}.md`;
  writeText(rawFile, raw);
  const digest = await generateJson({
    system: `Ты — Anti Social, автономный SMM-помощник фотографа Andy Moro (@street.camera.action, iPhone-only ч/б стрит-фото, Light & Company). Проанализируй скан Instagram (профиль, уведомления, Direct) и верни JSON. Не выдумывай факты и имена. Правила: отвечать на входящие DM по делу и на языке собеседника, коротко, живо, без шаблонов и спама; отвечать на комментарии/ответы, которые этого требуют; не публиковать посты (это делает только Энди); при подозрительных ссылках/просьбах кода/пароля — предупредить. Верни: {"summary":"2-4 предложения: что нового/важного","dm_reply":[{"to":"имя/username диалога","from":"","message":"суть входящего","suggestedReply":"готовый короткий ответ","priority":"high|medium|low"}],"follow_back":["username"],"comment_replies":[{"to":"username","note":"что ответить и где"}],"notable":["..."],"warnings":["..."]}`,
    user: `Дата: ${nowStamp()} (Europe/Istanbul). Фокус: ${String(action.focus || 'Instagram: Direct, уведомления').slice(0, 200)}\n\nRAW SCAN:\n${raw.slice(0, 11000)}`,
    maxTokens: 2200,
    temperature: 0.3,
  });
  let summary = `IG: профиль ${prof ? `${prof.counts?.followers} подписчиков` : 'н/д'}, уведомления и Direct прочитаны`;
  let digestFile = null;
  if (digest.ok) {
    const d = digest.data || {};
    summary = `IG: ${String(d.summary || 'скан выполнен').slice(0, 420)}`;
    digestFile = `remote/inbox/ig-${stamp}-digest.md`;
    writeText(digestFile, [
      `# Дайджест Instagram — ${nowStamp()} (Europe/Istanbul)`, ``,
      `## Итог`, String(d.summary || '—'), ``,
      `## Ответы в Direct`,
      ...(Array.isArray(d.dm_reply) && d.dm_reply.length ? d.dm_reply.map((x) => `- **${x.to || '—'}** (${x.priority || '—'}) — ${String(x.message || '').slice(0, 200)}\n  - ответ: ${x.suggestedReply || '—'}`) : ['- нет']), ``,
      `## Взаимность (follow back)`, ...(Array.isArray(d.follow_back) && d.follow_back.length ? d.follow_back.map((x) => `- ${x}`) : ['- нет']), ``,
      `## Ответить в комментариях`, ...(Array.isArray(d.comment_replies) && d.comment_replies.length ? d.comment_replies.map((x) => `- ${x.to || '—'}: ${x.note || ''}`) : ['- нет']), ``,
      `## Важное`, ...(Array.isArray(d.notable) && d.notable.length ? d.notable.map((x) => `- ${x}`) : ['- нет']), ``,
      `## Предупреждения`, ...(Array.isArray(d.warnings) && d.warnings.length ? d.warnings.map((x) => `- ${x}`) : ['- нет']), ``,
      `Сырой скан: ${rawFile}`, ``,
    ].join('\n'));
  }
  state.igLastScanAt = new Date().toISOString();
  return { ok: true, action: 'ig_scan', summary, file: digestFile || rawFile };
}

export async function executeIgDmReply(action, state) {
  const to = String(action.to || '').trim();
  const text = String(action.text || action.body || '').trim();
  if (!to || text.length < 2 || text.length > 900) return { ok: false, action: 'ig_dm_reply', summary: 'нужны to и text (2–900 символов)' };
  const q = igQuota(state, 'dm');
  if (!q.ok) return { ok: false, action: 'ig_dm_reply', summary: `дневной лимит IG DM-ответов (${q.limit})` };
  const res = await withBrowser((b) => igDmReply(b, { to, text }));
  if (res.ok) {
    igBump(state, 'dm');
    const t = istanbulNow();
    writeText(`remote/outbox/ig-dm-${t.date}-${slugify(to + '-' + text.slice(0, 20), 'dm')}.md`, `# IG DM → ${to}\n- Когда: ${nowStamp()} (Europe/Istanbul)\n- Ответ: ${text}\n`);
    return { ok: true, action: 'ig_dm_reply', summary: `IG DM → ${to}: ${text.slice(0, 110)}` };
  }
  return { ok: false, action: 'ig_dm_reply', summary: `IG DM не отправлено (${to}): ${String(res.error || 'не подтверждено').slice(0, 180)}` };
}

export async function executeIgDmSend(action, state) {
  const to = String(action.username || action.to || '').replace(/^@/, '').trim();
  const text = String(action.text || action.body || '').trim();
  if (!to || text.length < 10 || text.length > 1000) return { ok: false, action: 'ig_dm_send', summary: 'нужны username и text (10–1000 символов)' };
  const q = igQuota(state, 'dm_new');
  if (!q.ok) return { ok: false, action: 'ig_dm_send', summary: `дневной лимит новых IG DM (${q.limit})` };
  const res = await withBrowser((b) => igDmSend(b, { to, text }));
  if (res.ok) {
    igBump(state, 'dm_new');
    const t = istanbulNow();
    writeText(`remote/outbox/ig-newdm-${t.date}-${slugify(to, 'dm')}.md`, `# IG новый DM → @${to}\n- Когда: ${nowStamp()} (Europe/Istanbul)\n- Текст: ${text}\n`);
    return { ok: true, action: 'ig_dm_send', summary: `IG новый DM → @${to}: ${text.slice(0, 100)}` };
  }
  return { ok: false, action: 'ig_dm_send', summary: `IG новый DM не отправлен (@${to}): ${String(res.error || 'не подтверждено').slice(0, 180)}` };
}

export async function executeIgFollow(action, state) {
  const username = String(action.username || action.to || '').replace(/^@/, '').trim();
  if (!/^[A-Za-z0-9._]{2,40}$/.test(username)) return { ok: false, action: 'ig_follow', summary: 'нужен username' };
  const q = igQuota(state, 'follow');
  if (!q.ok) return { ok: false, action: 'ig_follow', summary: `дневной лимит подписок (${q.limit})` };
  const res = await withBrowser((b) => igFollow(b, { username }));
  if (res.ok) {
    igBump(state, 'follow');
    writeText(`remote/outbox/ig-follow-${istanbulNow().date}-${slugify(username, 'u')}.md`, `# IG подписка @${username}\n- Когда: ${nowStamp()} (Europe/Istanbul)\n${res.already ? '- уже была подписка' : '- подписка оформлена'}\n`);
    return { ok: true, action: 'ig_follow', summary: `IG подписка @${username}${res.already ? ' (уже была)' : ''}` };
  }
  return { ok: false, action: 'ig_follow', summary: `IG подписка не удалась (@${username}): ${String(res.error || 'не подтверждено').slice(0, 160)}` };
}

export async function executeIgLike(action, state) {
  const url = String(action.url || '').trim();
  if (!/^https:\/\/(www\.)?instagram\.com\/(p|reel)\/[A-Za-z0-9_-]+/i.test(url)) return { ok: false, action: 'ig_like', summary: 'нужен url поста Instagram (/p/ или /reel/)' };
  const q = igQuota(state, 'like');
  if (!q.ok) return { ok: false, action: 'ig_like', summary: `дневной лимит лайков (${q.limit})` };
  const res = await withBrowser((b) => igLike(b, { url }));
  if (res.ok) {
    igBump(state, 'like');
    return { ok: true, action: 'ig_like', summary: `IG лайк: ${url}${res.already ? ' (уже был)' : ''}` };
  }
  return { ok: false, action: 'ig_like', summary: `IG лайк не удался: ${String(res.error || 'не подтверждено').slice(0, 160)}` };
}

export async function executeIgComment(action, state) {
  const url = String(action.url || '').trim();
  const text = String(action.text || action.body || '').trim();
  if (!/^https:\/\/(www\.)?instagram\.com\/(p|reel)\/[A-Za-z0-9_-]+/i.test(url)) return { ok: false, action: 'ig_comment', summary: 'нужен url поста Instagram' };
  if (text.length < 12 || text.length > 400) return { ok: false, action: 'ig_comment', summary: 'комментарий должен быть 12–400 символов' };
  if (/https?:\/\/|www\./i.test(text)) return { ok: false, action: 'ig_comment', summary: 'ссылки в комментариях запрещены (спам-риск)' };
  const q = igQuota(state, 'comment');
  if (!q.ok) return { ok: false, action: 'ig_comment', summary: `дневной лимит комментариев (${q.limit})` };
  const res = await withBrowser((b) => igComment(b, { url, text }));
  if (res.ok) {
    igBump(state, 'comment');
    const t = istanbulNow();
    writeText(`remote/outbox/ig-comment-${t.date}-${slugify(text.slice(0, 24), 'c')}.md`, `# IG комментарий\n- К посту: ${url}\n- Когда: ${nowStamp()} (Europe/Istanbul)\n- Текст: ${text}\n`);
    return { ok: true, action: 'ig_comment', summary: `IG комментарий (${url.slice(-20)}): ${text.slice(0, 100)}` };
  }
  return { ok: false, action: 'ig_comment', summary: `IG комментарий не отправлен: ${String(res.error || 'не подтверждено').slice(0, 160)}` };
}

export async function executeAction(action, state) {
  const type = String((action && action.action) || '').toLowerCase();
  switch (type) {
    case 'research': return executeResearch(action, state);
    case 'draft': return executeDraft(action);
    case 'browser_scan': return executeBrowserScan(action, state);
    case 'gmail_send': return executeGmailSend(action, state);
    case 'gmail_scan': return executeGmailScan(action, state);
    case 'ig_scan': return executeIgScan(action, state);
    case 'ig_dm_reply': return executeIgDmReply(action, state);
    case 'ig_dm_send': return executeIgDmSend(action, state);
    case 'ig_follow': return executeIgFollow(action, state);
    case 'ig_like': return executeIgLike(action, state);
    case 'ig_comment': return executeIgComment(action, state);
    case 'site_edit': return executeSiteEdit(action);
    case 'handoff': return executeHandoff(action);
    case 'report': return executeReport(action);
    case 'noop': return { ok: true, action: 'noop', summary: String(action.reason || 'нет действий').slice(0, 300) };
    default: return { ok: false, action: type || 'unknown', summary: `неизвестное действие: ${type}` };
  }
}

export function listDrafts() {
  return {
    drafts: listFiles('remote/drafts', { max: 15 }),
    research: listFiles('remote/research', { max: 15 }),
    inbox: listFiles('remote/inbox', { max: 10, exts: /-digest\.md$/i }),
  };
}
