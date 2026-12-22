// Gmail bridge: Google Apps Script web app running inside Andy's Google account (no IP/login bound).
// Reads and sends mail over HTTPS; free; works when the device is off.
import { config } from './config.mjs';

export function mailConfigured() {
  return !!(config.mailBridgeUrl && config.mailBridgeToken);
}

export async function mailBridge(payload, timeoutMs = 120000) {
  if (!mailConfigured()) return { ok: false, error: 'mail bridge not configured' };
  try {
    const res = await fetch(config.mailBridgeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: config.mailBridgeToken, ...payload }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { ok: false, error: 'bad bridge response: ' + text.slice(0, 160) }; }
    return data;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 300) };
  }
}

export async function mailPing() {
  if (!mailConfigured()) return { ok: false, error: 'mail bridge not configured' };
  try {
    const url = config.mailBridgeUrl + (config.mailBridgeUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(config.mailBridgeToken);
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60000) });
    const t = await r.text();
    try { return JSON.parse(t); } catch { return { ok: false, error: 'bad response: ' + t.slice(0, 120) }; }
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 300) }; }
}

export async function mailInbox({ query = 'in:inbox', max = 10 } = {}) {
  return mailBridge({ action: 'inbox', query, max });
}

export async function mailSearch({ query, max = 10 } = {}) {
  return mailBridge({ action: 'search', query, max });
}

export async function mailThread({ id }) {
  return mailBridge({ action: 'thread', id });
}

export async function mailMarkRead({ id }) {
  return mailBridge({ action: 'markRead', id });
}

export async function mailSend({ to, subject, body, html }) {
  if (!String(to || '').trim() || !String(subject || '').trim() || String(body || '').trim().length < 30) {
    return { ok: false, error: 'mailSend: нужны to, subject и body (≥30 символов)' };
  }
  return mailBridge({ action: 'send', to, subject, body, html });
}
