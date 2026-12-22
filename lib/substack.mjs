// Substack via the internal web API using the session cookie synced from the device.
// Verified from Render: GET /api/v1/user/profile/self returns Andy Moro / andymorostreet.
import { loadCookies } from './browser.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const SUBSTACK_PUB = 'andymorostreet';

async function cookieHeader() {
  const cks = await loadCookies('substack.com');
  if (!cks.length) return '';
  return cks.map((c) => `${c.name}=${c.value}`).join('; ');
}

async function sfetch(url, { method = 'GET', body, timeoutMs = 30000 } = {}) {
  const cookie = await cookieHeader();
  if (!cookie) return { ok: false, status: 0, error: 'нет cookies Substack в KV' };
  const headers = { cookie, 'user-agent': UA, accept: 'application/json', origin: 'https://substack.com', referer: 'https://substack.com/' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  try {
    const r = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    let data = null; try { data = JSON.parse(text); } catch {}
    return { ok: r.ok, status: r.status, data, text: text.slice(0, 800) };
  } catch (e) {
    return { ok: false, status: 0, error: String(e.message || e).slice(0, 240) };
  }
}

export async function substackProfile() {
  const r = await sfetch('https://substack.com/api/v1/user/profile/self');
  if (!r.ok) return r;
  const p = r.data || {};
  const pubs = (p.publicationUsers || []).map((pu) => ({ id: pu.id, publicationUserId: pu.id, user_id: pu.user_id, role: pu.role, is_primary: pu.is_primary, publication: { id: pu.publication && pu.publication.id, name: pu.publication && pu.publication.name, subdomain: pu.publication && pu.publication.subdomain } }));
  return { ok: true, status: r.status, id: p.id, name: p.name, handle: p.handle, bio: p.bio, publicationUsers: pubs };
}

async function bylines() {
  const p = await substackProfile();
  if (!p.ok) return { ok: false, error: p.error || `profile HTTP ${p.status}` };
  const pu = (p.publicationUsers || []).find((x) => x.is_primary) || (p.publicationUsers || [])[0];
  if (!p.id || !pu) return { ok: false, error: 'не найден профиль/публикация Substack' };
  return { ok: true, userId: p.id, pu };
}

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function textToHtml(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  if (/<[a-z][\s\S]*>/i.test(t)) return t;
  return t.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('\n');
}

export async function substackDrafts({ limit = 10 } = {}) {
  const r = await sfetch(`https://${SUBSTACK_PUB}.substack.com/api/v1/drafts?limit=${Math.min(Math.max(Number(limit) || 10, 1), 30)}`);
  if (!r.ok) return r;
  const d = Array.isArray(r.data) ? r.data : (r.data && (r.data.drafts || r.data.posts || r.data.items)) || [];
  return { ok: true, status: r.status, drafts: d.slice(0, 20).map((x) => ({ id: x.id, title: x.draft_title || x.title, subtitle: x.draft_subtitle || x.subtitle, updated: x.draft_updated_at || x.updated_at || x.updated, is_published: x.is_published })) };
}

export async function substackCreateDraft({ title, subtitle = '', body = '', type = 'newsletter' } = {}) {
  const b = await bylines();
  if (!b.ok) return b;
  const r = await sfetch(`https://${SUBSTACK_PUB}.substack.com/api/v1/drafts`, {
    method: 'POST',
    body: {
      draft_title: String(title || '').slice(0, 300),
      draft_subtitle: String(subtitle || '').slice(0, 400),
      draft_body: textToHtml(body),
      type,
      draft_bylines: [{ id: b.userId, publicationUserId: b.pu.publicationUserId }],
    },
  });
  if (!r.ok) return r;
  const d = r.data || {};
  return { ok: true, status: r.status, id: d.id, title: d.draft_title || title, slug: d.slug || null, url: d.canonical_url || null };
}

export async function substackPublishDraft({ draft_id, title, subtitle = '', body = '', send = true, share_automatically = false } = {}) {
  let id = draft_id ? Number(draft_id) : null;
  if (!id) {
    const c = await substackCreateDraft({ title, subtitle, body });
    if (!c.ok) return c;
    id = c.id;
  }
  if (!id) return { ok: false, error: 'нет id черновика' };
  const r = await sfetch(`https://${SUBSTACK_PUB}.substack.com/api/v1/drafts/${id}/publish`, { method: 'PUT', body: { send: !!send, share_automatically: !!share_automatically } });
  if (!r.ok) return r;
  const d = r.data || {};
  return { ok: true, status: r.status, draft_id: id, id: d.id || d.post && d.post.id, slug: d.slug || (d.post && d.post.slug) || null, url: d.canonical_url || d.post && d.post.canonical_url || (d.slug ? `https://${SUBSTACK_PUB}.substack.com/p/${d.slug}` : null), send: !!send, raw: Object.keys(d).slice(0, 12) };
}

export async function substackDeleteDraft({ draft_id } = {}) {
  const id = Number(draft_id);
  if (!id) return { ok: false, error: 'нужен draft_id' };
  const r = await sfetch(`https://${SUBSTACK_PUB}.substack.com/api/v1/drafts/${id}`, { method: 'DELETE' });
  return r.ok ? { ok: true, status: r.status, deleted: id } : r;
}

function noteDoc(text) {
  const paras = String(text || '').split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  const content = (paras.length ? paras : ['']).map((p) => ({ type: 'paragraph', content: p ? [{ type: 'text', text: p.slice(0, 4000) }] : [] }));
  return { type: 'doc', attrs: { schemaVersion: 'v1', title: null }, content };
}

export async function substackNote({ text } = {}) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, error: 'пустой текст заметки' };
  if (t.length > 8000) return { ok: false, error: 'слишком длинная заметка (>8000)' };
  const r = await sfetch('https://substack.com/api/v1/comment/feed', { method: 'POST', body: { bodyJson: noteDoc(t), replyMinimumRole: 'everyone' } });
  if (!r.ok) return r;
  const d = r.data || {};
  return { ok: true, status: r.status, id: d.id || d.comment && d.comment.id || null, keys: Object.keys(d).slice(0, 10) };
}
