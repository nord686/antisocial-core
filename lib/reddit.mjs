// Reddit via the classic JSON/API endpoints using the session cookie synced from the device.
// Verified from Render: GET /api/v1/me.json and /message/inbox.json return 200 (HTML pages are IP-blocked, API is not).
import { loadCookies } from './browser.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function cookieHeader() {
  const cks = await loadCookies('reddit.com');
  if (!cks.length) return '';
  return cks.map((c) => `${c.name}=${c.value}`).join('; ');
}

async function rfetch(path, { method = 'GET', form, json, timeoutMs = 30000 } = {}) {
  const cookie = await cookieHeader();
  if (!cookie) return { ok: false, status: 0, error: 'нет cookies Reddit в KV' };
  const url = /^https?:\/\//.test(path) ? path : 'https://www.reddit.com' + path;
  const headers = { cookie, 'user-agent': UA, accept: 'application/json' };
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  try {
    const r = await fetch(url, { method, headers, body, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    let data = null; try { data = JSON.parse(text); } catch {}
    return { ok: r.ok, status: r.status, data, text: text.slice(0, 600) };
  } catch (e) {
    return { ok: false, status: 0, error: String(e.message || e).slice(0, 240) };
  }
}

export async function redditMe() {
  const r = await rfetch('/api/v1/me.json');
  if (!r.ok) return r;
  const d = (r.data && r.data.data) || {};
  return { ok: true, status: r.status, name: d.name, id: d.id, link_karma: d.link_karma, comment_karma: d.comment_karma, modhash: d.modhash || null, created_utc: d.created_utc };
}

export async function redditInbox({ limit = 20 } = {}) {
  const r = await rfetch(`/message/inbox.json?limit=${Math.min(Math.max(Number(limit) || 20, 1), 100)}`);
  if (!r.ok) return r;
  const d = (r.data && r.data.data) || {};
  const items = (d.children || []).map((c) => {
    const x = c.data || {};
    return { kind: c.kind, id: x.id, name: x.name, author: x.author, subreddit: x.subreddit, subject: x.subject || null, body: String(x.body || '').slice(0, 400), link_id: x.link_id || null, parent_id: x.parent_id || null, created_utc: x.created_utc, was_comment: x.was_comment || c.kind === 't1' };
  });
  return { ok: true, status: r.status, count: items.length, modhash: d.modhash || null, items };
}

function parseThing(fullnameOrUrl) {
  if (!fullnameOrUrl) return null;
  const s = String(fullnameOrUrl).trim();
  if (/^t[13]_[a-z0-9]+$/i.test(s)) return s;
  const m = s.match(/\/comments\/([a-z0-9]+)/i);
  if (m) return 't3_' + m[1];
  const m2 = s.match(/comment\/([a-z0-9]+)/i);
  if (m2) return 't1_' + m2[1];
  return null;
}

export async function redditSubmit({ subreddit, title, text = '', url = '', kind } = {}) {
  const sr = String(subreddit || '').replace(/^\/?r\//i, '').trim();
  if (!sr || !title) return { ok: false, error: 'нужны subreddit и title' };
  const me = await redditMe();
  if (!me.ok) return me;
  const k = kind || (url ? 'link' : 'self');
  const form = { api_type: 'json', kind: k, sr, title: String(title).slice(0, 300), uh: me.modhash || '', sendreplies: 'true' };
  if (k === 'link') form.url = String(url);
  else form.text = String(text || '');
  const r = await rfetch('/api/submit', { method: 'POST', form });
  if (!r.ok) return r;
  const j = r.data || {};
  const errors = (j.json && j.json.errors) || [];
  if (errors.length) return { ok: false, status: r.status, errors: errors.map((e) => e[1]).slice(0, 4) };
  const d = (j.json && j.json.data) || {};
  return { ok: true, status: r.status, id: d.id, name: d.name, url: d.url, subreddit: d.subreddit || sr, title: d.title || title, kind: k };
}

export async function redditComment({ url, thing_id, text } = {}) {
  const full = parseThing(thing_id || url);
  if (!full) return { ok: false, error: 'нужен url поста/комментария или thing_id (t3_.../t1_...)' };
  if (!text) return { ok: false, error: 'нужен текст комментария' };
  const me = await redditMe();
  if (!me.ok) return me;
  const r = await rfetch('/api/comment', { method: 'POST', form: { api_type: 'json', thing_id: full, text: String(text), uh: me.modhash || '' } });
  if (!r.ok) return r;
  const j = r.data || {};
  const errors = (j.json && j.json.errors) || [];
  if (errors.length) return { ok: false, status: r.status, errors: errors.map((e) => e[1]).slice(0, 4) };
  const d = (j.json && j.json.data) || {};
  const things = d.things || [];
  const x = (things[0] && things[0].data) || {};
  return { ok: true, status: r.status, id: x.id, name: x.name, parent_id: full };
}
