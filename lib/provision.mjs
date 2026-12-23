// Self-provisioning: register new free keys / accounts / extra free providers, and a scoped browser
// for signup/logins on free-tier provider dashboards. No paid services; secrets never go to the state repo.
import { appendText, readJson, readText, writeJson, writeText } from './fsutil.mjs';
import * as keypool from './keypool.mjs';
import { probeCredential, refreshModelCatalog } from './llm.mjs';
import { enqueueNeed, resolveNeeds, loadNeeds, limitsBrief, needsPrompt } from './limits.mjs';
import { kvGet, kvPutDetailed } from './workerapi.mjs';
import { webRun } from './webtool.mjs';

const LOG_FILE = 'remote/infra/provision-log.md';
const ACCOUNTS_FILE = 'remote/infra/accounts.md';
const HOSTS = [
  'cloudflare.com', 'render.com', 'openrouter.ai', 'groq.com', 'cerebras.ai', 'cohere.com',
  'aistudio.google.com', 'generativelanguage.googleapis.com', 'github.com', 'huggingface.co',
  'mistral.ai', 'together.ai', 'deepinfra.com', 'sambanova.ai', 'nvidia.com', 'pollinations.ai',
  'aihorde.net', 'hackclub.com', 'stytch.com',
];

function hostAllowed(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return HOSTS.some((d) => h === d || h.endsWith('.' + d));
  } catch { return false; }
}

function logLine(line) {
  try {
    const cur = readText(LOG_FILE, 40000) || '# Провижининг ядра (ключи, аккаунты, провайдеры)\n';
    let out = cur.replace(/\s+$/, '') + `\n- [${new Date().toISOString()}] ${String(line).replace(/\s+/g, ' ').slice(0, 400)}\n`;
    if (out.length > 26000) out = '# Провижининг ядра (ключи, аккаунты, провайдеры)\n…[обрезано]\n' + out.slice(-22000);
    writeText(LOG_FILE, out);
  } catch {}
}

export function listAccounts() {
  try {
    const t = readText(ACCOUNTS_FILE, 30000) || '';
    return t.split('\n').filter((l) => /^- \[/.test(l)).slice(-40);
  } catch { return []; }
}

async function saveAccount({ service, email, password = '', note = '', url = '' } = {}) {
  service = String(service || '').trim().toLowerCase();
  email = String(email || '').trim();
  if (!/^[a-z0-9._-]{2,40}$/.test(service)) return { ok: false, error: 'service: 2-40 символов [a-z0-9._-]' };
  if (!email) return { ok: false, error: 'нужен email аккаунта' };
  const now = new Date().toISOString();
  const entry = { service, email, ...(password ? { password: String(password) } : {}), ...(note ? { note: String(note).slice(0, 300) } : {}), ...(url ? { url: String(url).slice(0, 300) } : {}), addedAt: now };
  let existing = [];
  try {
    const raw = await kvGet('accounts:' + service);
    if (raw) { const j = JSON.parse(raw); existing = Array.isArray(j) ? j : [j]; }
  } catch { existing = []; }
  if (!Array.isArray(existing)) existing = [];
  existing = existing.filter((x) => x && x.email !== email);
  existing.push(entry);
  const put = await kvPutDetailed('accounts:' + service, JSON.stringify(existing));
  if (!put.ok) return { ok: false, error: `KV write failed: ${put.error || put.status}` };
  // State repo keeps only non-secret metadata (email masked, no password).
  try {
    const cur = readText(ACCOUNTS_FILE, 40000) || '# Аккаунты, созданные/используемые ядром (без паролей; пароли в KV)\n';
    const masked = email.replace(/^([^@]{1,2})[^@]*(@.*)$/, '$1***$2');
    let out = cur.replace(/\s+$/, '') + `\n- [${now.slice(0, 16).replace('T', ' ')}] ${service}: ${masked}${password ? ' (пароль в KV)' : ''}${note ? ' — ' + String(note).replace(/\s+/g, ' ').slice(0, 120) : ''}\n`;
    if (out.length > 20000) out = '# Аккаунты, созданные/используемые ядром\n…[обрезано]\n' + out.slice(-16000);
    writeText(ACCOUNTS_FILE, out);
  } catch {}
  resolveNeeds('account', service);
  logLine(`account saved: ${service} ${email.replace(/^([^@]{1,2})[^@]*(@.*)$/, '$1***$2')}`);
  return { ok: true, service, email: email.replace(/^([^@]{1,2})[^@]*(@.*)$/, '$1***$2'), hasPassword: !!password };
}

async function addKey({ provider, key, accountId = '', label = '' } = {}) {
  provider = String(provider || '').trim().toLowerCase();
  key = String(key || '').trim();
  accountId = String(accountId || '').trim();
  if (!provider || !key) return { ok: false, error: 'нужны provider и key' };
  if (!keypool.KNOWN_PROVIDERS.includes(provider) && !keypool.getExtraProvider(provider)) {
    return { ok: false, error: `неизвестный провайдер ${provider}; сначала add_provider с free:true` };
  }
  const cred = { id: `probe:${provider}`, provider, key, ...(accountId ? { accountId } : {}) };
  if (provider === 'cloudflare' && !accountId) return { ok: false, error: 'cloudflare требует key (токен) и accountId' };
  const probe = await probeCredential(provider, cred);
  if (!probe.ok) return { ok: false, error: `ключ не прошёл проверку: ${probe.error || 'probe failed'}`, status: probe.status || null };
  const added = await keypool.addCredential(provider, { key, accountId, label });
  if (!added.ok) return added;
  resolveNeeds('key', provider);
  logLine(`key added: ${provider} (${added.id}) pool=${added.poolSize}${added.already ? ' (already)' : ''}`);
  return { ok: true, provider, id: added.id, already: !!added.already, poolSize: added.poolSize };
}

async function addProvider({ name, baseUrl, models, note = '', free = false } = {}) {
  let list = models;
  if (typeof list === 'string') list = list.split(',').map((s) => s.trim()).filter(Boolean);
  const r = await keypool.addExtraProvider({ name, baseUrl, models: Array.isArray(list) ? list : [], note, free: free === true || free === 'true' });
  if (!r.ok) return r;
  refreshModelCatalog({ force: true }).catch(() => {});
  logLine(`extra provider added: ${name} (${r.models} models)`);
  return { ok: true, ...r, note: 'теперь добавь ключ: provision add_key provider=' + name };
}

async function provisionBrowser({ url, actions, textLimit } = {}) {
  let acts = Array.isArray(actions) ? actions.map((a) => (a && typeof a === 'object' ? { ...a } : a)) : [];
  if (url) {
    if (!hostAllowed(url)) return { ok: false, error: `домен вне allowlist провижининга: ${String(url).slice(0, 120)}` };
    const hasGoto = acts.some((a) => a && ['goto', 'open'].includes(String(a.action || a.type || '').toLowerCase()));
    if (!hasGoto) acts.unshift({ action: 'goto', url });
  }
  if (!acts.length) return { ok: false, error: 'нужен url или непустой массив actions' };
  acts = acts.slice(0, 18);
  for (const a of acts) {
    if (!a || typeof a !== 'object') return { ok: false, error: 'действие должно быть объектом' };
    const act = String(a.action || a.type || '').toLowerCase();
    if (act === 'upload') return { ok: false, error: 'upload запрещён в браузере провижининга' };
    if (act === 'goto' || act === 'open') {
      if (!hostAllowed(a.url)) return { ok: false, error: `goto вне allowlist провижининга: ${String(a.url || '').slice(0, 140)}` };
    }
  }
  try {
    const out = await webRun({ site: 'provision', actions: acts, textLimit: Math.min(Math.max(Number(textLimit) || 1800, 400), 4000) });
    const last = out.results[out.results.length - 1] || {};
    const sm = out.snapshot || {};
    const lines = [`provision-browser site=provision cookies=${out.cookieCount} persist=${!!out.persisted}`];
    for (const r of out.results) lines.push('• ' + JSON.stringify(r).slice(0, 380));
    lines.push(`— страница: ${sm.url || last.url || ''} | ${sm.title || ''}`);
    if (sm.text) lines.push('TEXT: ' + String(sm.text).slice(0, 1700));
    if (sm.buttons && sm.buttons.length) lines.push('BUTTONS: ' + sm.buttons.join(' | ').slice(0, 700));
    if (sm.inputs && sm.inputs.length) lines.push('INPUTS: ' + sm.inputs.map((i) => `${i.tag}${i.type ? '[' + i.type + ']' : ''} name=${i.name} aria=${i.aria} ph=${i.ph} id=${i.id}`).join(' | ').slice(0, 700));
    return { ok: true, summary: lines.join('\n').slice(0, 9000) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 240) };
  }
}

export function provisionStatus() {
  const pools = keypool.brief();
  const needs = loadNeeds().filter((n) => n.status !== 'done');
  const lim = limitsBrief();
  return {
    ok: true,
    at: new Date().toISOString(),
    pools: pools.pools,
    extras: pools.extras,
    keyPoolError: pools.error,
    needs: needs.map((n) => ({ id: n.id, kind: n.kind, target: n.target, reason: n.reason, createdAt: n.createdAt })),
    limits: { total: lim.total, at: lim.at, byProvider: lim.byProvider },
    accounts: listAccounts().length,
  };
}

export function provisionBriefText() {
  const b = keypool.brief();
  const parts = ['Пулы ключей: ' + Object.entries(b.pools || {}).map(([p, n]) => `${p}=${n}`).join(', ')];
  const needs = needsPrompt();
  if (needs) parts.push('ОТКРЫТЫЕ ПОТРЕБНОСТИ (provision):\n' + needs);
  else parts.push('Открытых потребностей провижининга нет.');
  const lim = limitsBrief();
  if (lim.total) parts.push(`Упоров в лимиты/квоты зафиксировано: ${lim.total}${lim.at ? `, последний ${lim.at}` : ''}.`);
  if (b.extras && b.extras.length) parts.push('Доп. бесплатные провайдеры: ' + b.extras.map((e) => `${e.name}(${e.models})`).join(', '));
  return parts.join('\n');
}

export async function provisionAction(args = {}) {
  const action = String(args.action || args.what || '').trim().toLowerCase();
  if (action === 'status') return { ok: true, ...provisionStatus() };
  if (action === 'add_key') return addKey(args);
  if (action === 'add_provider') return addProvider(args);
  if (action === 'save_account') return saveAccount(args);
  if (action === 'queue') {
    const n = enqueueNeed({ kind: String(args.kind || 'key'), target: args.target, reason: args.reason || '', hint: args.hint || '' });
    return n ? { ok: true, id: n.id, need: n } : { ok: false, error: 'не удалось поставить задачу (нужен target)' };
  }
  if (action === 'resolve') return { ok: true, resolved: resolveNeeds(String(args.kind || 'key'), String(args.target || '')) };
  if (action === 'browser') return provisionBrowser(args);
  if (action === 'refresh') { await keypool.refreshKeyPools({ force: true }); return { ok: true, ...provisionStatus() }; }
  return { ok: false, error: 'provision action: status|add_key|add_provider|save_account|queue|resolve|browser|refresh' };
}
