import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';
import { readJson } from './fsutil.mjs';

let memHeartbeat = 0;
const hbFile = path.join(config.secretsDir, 'heartbeat.json');

export function setHeartbeat(ts = Date.now()) {
  memHeartbeat = Math.max(memHeartbeat, ts);
  try {
    fs.mkdirSync(config.secretsDir, { recursive: true });
    fs.writeFileSync(hbFile, JSON.stringify({ ts }));
  } catch {}
  kvPut('heartbeat', String(ts)).catch(() => {});
  return memHeartbeat;
}

export async function workerFetch(path, { method = 'GET', body, headers = {} } = {}) {
  if (!config.workerUrl) throw new Error('WORKER_URL is not set');
  const r = await fetch(config.workerUrl + path, {
    method,
    headers: { authorization: `Bearer ${config.workerSecret}`, ...headers },
    body,
  });
  if (!r.ok) throw new Error(`worker ${path} -> HTTP ${r.status}`);
  return r;
}

export async function getHeartbeat() {
  let local = memHeartbeat;
  try {
    const j = JSON.parse(fs.readFileSync(hbFile, 'utf8'));
    if (j && j.ts) local = Math.max(local, Number(j.ts) || 0);
  } catch {}
  let fromWorker = 0;
  try {
    const r = await workerFetch('/heartbeat');
    const j = await r.json();
    if (j && j.ts) fromWorker = Number(j.ts) || 0;
  } catch {}
  const ts = Math.max(local, fromWorker) || null;
  return { ts, source: local >= fromWorker ? 'local' : 'worker' };
}

export async function deviceOnline() {
  const hb = await getHeartbeat();
  if (!hb.ts) return false;
  return Date.now() - hb.ts < config.deviceFreshMinutes * 60 * 1000;
}

export async function kvGet(key) {
  try {
    const r = await workerFetch('/kv/' + encodeURIComponent(key));
    if (r.status === 404) return null;
    return await r.text();
  } catch (e) {
    return null;
  }
}

export async function kvPutDetailed(key, value) {
  try {
    const r = await workerFetch('/kv/' + encodeURIComponent(key), {
      method: 'PUT',
      body: value,
      headers: { 'content-type': 'text/plain' },
    });
    const t = await r.text().catch(() => '');
    return { ok: true, status: r.status, text: String(t).slice(0, 160) };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 300) };
  }
}

export async function kvPut(key, value) {
  const r = await kvPutDetailed(key, value);
  return !!r.ok;
}
