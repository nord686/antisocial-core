// Limit immunity: turns every quota/auth/model/infra wall the core hits into a durable rule
// (remedy + prevention) so the same class of limitation does not stop it again.
// Stored in the private state repo (no secrets); frozen into the knowledge base and prompts.
import { appendText, readJson, readText, writeJson, writeText } from './fsutil.mjs';
import { FABRICATION_RE } from './metalearn.mjs';

export const IMMUNITIES_FILE = 'remote/learning/immunities.md';
const STATE_FILE = 'remote/learning/immunities.json';
const LIMITS_LOG = 'remote/infra/limits.jsonl';
const HEADER = '# Иммунитет к лимитам и квотам\n\n> Каждый упор в лимит/квоту/блок превращается в правило: чем именно обходим и как делаем, чтобы этот класс ограничений больше не возникал. Загружается в каждый тик и в самообучение.\n';

const CATEGORIES = {
  'quota-daily': {
    title: 'дневная/аккаунтная квота провайдера',
    remedy: 'ключ уходит в общий cooldown до сброса суток; нагрузка сразу идёт на другие ключи/провайдеры (LRU-ротация), локальный fallback для эмбеддингов',
    prevention: 'держать в пуле ≥2 бесплатных ключа/аккаунта на провайдера, распределять вызовы LRU между всеми ключами, не ждать 429 для переключения; при исчерпании пула сразу ставить provision-потребность (новый бесплатный аккаунт/ключ)',
  },
  'quota-rate': {
    title: 'краткий rate-limit / 429',
    remedy: 'бэкофф на конкретный ключ+модель и сразу следующая модель/провайдер из цепочки',
    prevention: 'чередовать провайдеров и ключи LRU, держать в цепочке несколько независимых бесплатных провайдеров, кэшировать одинаковые запросы',
  },
  auth: {
    title: 'ключ отозван/невалиден (401/402/403)',
    remedy: 'ключ закрывается для всех моделей провайдера, цепочка сразу идёт дальше',
    prevention: 'проверять ключ пробой перед сохранением (provision add_key), хранить несколько бесплатных ключей, при отказе сразу создавать новый бесплатный аккаунт',
  },
  'model-not-free': {
    title: 'модель недоступна на бесплатном тарифе',
    remedy: 'модель удаляется из цепочки на 24 ч, остальные модели провайдера продолжают работать',
    prevention: 'подбирать только free-модели (free:true), обновлять каталог моделей, держать аналогичные бесплатные модели у других провайдеров',
  },
  'embed-quota': {
    title: 'квота эмбеддингов исчерпана',
    remedy: 'каскад cloudflare → gemini → локальные hashed-эмбеддинги (без квот и сети), провайдер в бэкоффе, поиск продолжается на BM25+локальных векторах',
    prevention: 'пересчитывать только изменившиеся чанки, хранить векторы между перезапусками, не собирать индекс без изменений, распределять батчи между ключами',
  },
  'infra-limit': {
    title: 'лимит инфраструктуры (Render/GitHub/шарды)',
    remedy: 'расширить инфраструктуру: новый бесплатный резерв/шард/репозиторий, задача уходит в очередь провижининга',
    prevention: 'следить за размером и числом шардов/резервов заранее, ротировать бэкапы, создавать новые бесплатные ресурсы до упора',
  },
  network: {
    title: 'сетевой сбой/5xx провайдера',
    remedy: 'короткий бэкофф модели и переход к следующему провайдеру цепочки',
    prevention: 'держать в цепочке разные независимые провайдеры, повторять запрос на следующем дне/модели',
  },
  other: {
    title: 'прочий лимит/блок',
    remedy: 'зафиксировать в иммунитете, переключиться на резервного провайдера/модель',
    prevention: 'держать резервный бесплатный путь для каждого критичного шага, разбирать новый вид лимита в ближайшем самообучении',
  },
};

function classify(e) {
  const err = String(e.error || '');
  const kind = String(e.kind || '');
  const status = Number(e.status || 0);
  if (kind === 'embed-quota') return 'embed-quota';
  if (kind === 'model-not-free') return 'model-not-free';
  if (kind === 'infra-limit' || ['render', 'infra', 'github', 'vault'].includes(String(e.provider || ''))) return 'infra-limit';
  if (status === 401 || status === 402 || status === 403 || kind === 'auth') return 'auth';
  if (/daily|per[- ]?day|free allocation|neurons|24h/i.test(err)) return 'quota-daily';
  if (status === 429 || /quota|rate limit|exceeded|too many|resource exhausted|credit/i.test(err)) return 'quota-rate';
  if (status >= 500 || status === 0 || /network|timeout|fetch failed/i.test(err)) return 'network';
  return 'other';
}

function readState() {
  const s = readJson(STATE_FILE, null);
  return s && Array.isArray(s.entries) ? s : { at: null, entries: [], rules: [] };
}

function readLimits() {
  const raw = readText(LIMITS_LOG, 400_000);
  return raw.trim().split('\n').slice(-500).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function appendMd(lines) {
  let cur = readText(IMMUNITIES_FILE, 60_000);
  // Drop stale dedupe marker line if present.
  cur = cur.split('\n').filter((l) => l.trim() !== '<!-- immunity-log -->').join('\n');
  if (!cur.trim()) cur = HEADER.trim();
  let out = cur.replace(/\s+$/, '') + '\n' + lines.join('\n') + '\n<!-- immunity-log -->';
  if (out.length > 18000) {
    const head = HEADER.length + 600;
    out = out.slice(0, head) + '\n…[старые записи свёрнуты]\n' + out.slice(-(17000 - head));
  }
  writeText(IMMUNITIES_FILE, out);
}

// Process limit ledger events into immunity entries. Idempotent: each provider+category is one
// durable immunity with hit count; only new classes append a line to the markdown.
export function learnFromLimits() {
  try {
    ensureImmunities();
    const st = readState();
    const byId = new Map(st.entries.map((e) => [e.id, e]));
    const seen = new Set(Array.isArray(st.seen) ? st.seen : []);
    const events = readLimits();
    const fresh = [];
    for (const ev of events) {
      const cat = classify(ev);
      const provider = String(ev.provider || '?').slice(0, 40);
      const id = `${provider}|${cat}`;
      const at = ev.at || new Date().toISOString();
      const evKey = `${at}|${provider}|${String(ev.model || '').slice(0, 60)}|${cat}|${String(ev.error || '').slice(0, 60)}`;
      if (seen.has(evKey)) continue;
      seen.add(evKey);
      let en = byId.get(id);
      if (!en) {
        const meta = CATEGORIES[cat] || CATEGORIES.other;
        en = {
          id, provider, category: cat, title: meta.title,
          remedy: meta.remedy, prevention: meta.prevention,
          hits: 0, firstAt: at, lastAt: at,
          lastModel: ev.model || '', lastStatus: ev.status || null,
          lastError: String(ev.error || '').slice(0, 200),
          source: 'auto',
        };
        st.entries.push(en);
        byId.set(id, en);
        fresh.push(en);
      }
      en.hits = (en.hits || 0) + 1;
      if (at > (en.lastAt || '')) en.lastAt = at;
      if (ev.model) en.lastModel = String(ev.model).slice(0, 90);
      if (ev.status) en.lastStatus = ev.status;
      if (ev.error) en.lastError = String(ev.error).slice(0, 200);
    }
    if (fresh.length) {
      appendMd(fresh.map((en) => `- [${en.lastAt.slice(0, 16).replace('T', ' ')}] ${en.provider} · ${en.title} — обход: ${en.remedy}; профилактика: ${en.prevention}`));
    }
    st.at = new Date().toISOString();
    writeJson(STATE_FILE, { at: st.at, entries: st.entries.slice(-120), rules: (st.rules || []).slice(-60), seen: [...seen].slice(-400) });
    return { ok: true, newEntries: fresh.length, total: st.entries.length };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

export function ensureImmunities() {
  try { if (!readText(IMMUNITIES_FILE, 60_000)) writeText(IMMUNITIES_FILE, HEADER.trim() + '\n\n<!-- immunity-log -->'); } catch {}
}

// Append a model-authored immunity rule from a self-learning cycle.
export function recordImmunityRule(text, { provider = '', model = '' } = {}) {
  const rule = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (rule.length < 12) return { ok: false, error: 'rule too short' };
  if (FABRICATION_RE.test(rule)) return { ok: false, error: 'fabricated mechanic rejected' };
  try {
    ensureImmunities();
    const st = readState();
    st.rules = st.rules || [];
    if (!st.rules.some((r) => r.toLowerCase() === rule.toLowerCase())) {
      st.rules.push(rule);
      st.at = new Date().toISOString();
      writeJson(STATE_FILE, { at: st.at, entries: st.entries.slice(-120), rules: st.rules.slice(-60), seen: st.seen || [] });
      appendMd([`- [${new Date().toISOString().slice(0, 16).replace('T', ' ')}] правило самообучения${provider ? ` (${provider}/${model || '?'})` : ''}: ${rule}`]);
    }
    return { ok: true, rule };
  } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 160) }; }
}

export function immunityStatus() {
  const st = readState();
  const now = Date.now();
  const active = st.entries.filter((e) => e.lastAt && now - Date.parse(e.lastAt) < 24 * 3600_000).length;
  return {
    total: st.entries.length,
    active24h: active,
    rules: (st.rules || []).length,
    at: st.at || null,
    entries: st.entries.slice(-12).map((e) => ({ id: e.id, provider: e.provider, category: e.category, hits: e.hits, lastAt: e.lastAt, prevention: e.prevention })),
  };
}

export function immunityBrief({ maxChars = 1300 } = {}) {
  const st = readState();
  const lines = [
    'ПРИНЦИПЫ ИММУНИТЕТА: любой 429/402/401 закрывает ключ для всех моделей до сброса; ключи перебираются LRU (нагрузка делится между всеми бесплатными аккаунтами); при исчерпании пула сразу создаётся потребность в новом ключе/аккаунте; эмбеддинги идут каскадом с локальным fallback без квот; каждый новый лимит → запись сюда + правило/способность в самообучении, чтобы этот класс ограничений не возникал снова.',
  ];
  const entries = (st.entries || []).slice(-8);
  if (entries.length) {
    lines.push('УЖЕ ИЗВЕСТНЫЕ ЛИМИТЫ И ИХ ОБХОД:');
    for (const e of entries) lines.push(`- ${e.provider} · ${e.title} (раз: ${e.hits}) — ${e.prevention}`);
  } else {
    lines.push('Зафиксированных лимитов пока нет — профилактика: держи несколько бесплатных ключей/провайдеров и распределяй нагрузку.');
  }
  const rules = (st.rules || []).slice(-4);
  if (rules.length) lines.push('ПРАВИЛА ПРОФИЛАКТИКИ (из самообучения): ' + rules.join(' | '));
  const out = lines.join('\n');
  return out.length > maxChars ? out.slice(0, maxChars - 1) + '…' : out;
}
