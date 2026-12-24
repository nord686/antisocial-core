// Reserve infrastructure for the autonomous core. Runs inside the existing Node process.
//  - critical-state snapshots to Cloudflare KV (fast restore) and to an auto-provisioned private GitHub vault repo
//  - automatic storage sharding: a new private vault repo when the state workspace outgrows a shard's budget
//  - automatic cold-standby Render service (free plan, auto-deploy off to save free hours) recorded for failover
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { config, istanbulNow } from './config.mjs';
import { exists, readJson, writeJson, writeText } from './fsutil.mjs';
import { gitState } from './git.mjs';
import { kvGet, kvPutDetailed } from './workerapi.mjs';
import { recordLimit, enqueueNeed } from './limits.mjs';

const WS = config.workspaceDir;
const GH = 'https://api.github.com';
const VAULT_STATE_PATH = 'remote/infra/vaults.json';
const STATUS_PATH = 'remote/infra/status.json';
const SNAPSHOT_PREFERRED = [
  'remote/state.json', 'remote/infra/vaults.json', 'remote/infra/status.json',
  'mission.md', 'next_action.md', 'ig_log.md', 'remote/report.md', 'remote/agent-log.md',
  'remote/memory/shared.md', 'skills/core-self/SKILL.md',
  'remote/learning/lessons.md', 'remote/learning/journal.md', 'remote/learning/tick-log.jsonl',
];
const TEXT_EXT = /\.(md|txt|json|jsonl|csv|yml|yaml)$/i;
const MAX_RAW_BYTES = 6 * 1024 * 1024;
const MAX_FILE_BYTES = 400 * 1024;
const MAX_KV_B64 = 1_800_000;
const OWNER = String(config.stateRepo || 'nord686/antisocial-state').split('/')[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function owner() { return OWNER || 'nord686'; }

function walk(dir, rel = '', out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const abs = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(abs, r, out);
    else if (e.isFile()) {
      try { out.push({ rel: r, abs, size: fs.statSync(abs).size }); } catch {}
    }
  }
  return out;
}

function workspaceStats() {
  let worktreeBytes = 0, gitBytes = 0, files = 0;
  const root = fs.existsSync(WS) ? WS : null;
  if (!root) return { worktreeBytes: 0, gitBytes: 0, files: 0 };
  const dirs = [];
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (e.name === '.git') {
        for (const f of walk(path.join(root, '.git'))) gitBytes += f.size;
      } else if (e.isDirectory()) dirs.push(e.name);
      else if (e.isFile()) { try { worktreeBytes += fs.statSync(path.join(root, e.name)).size; files++; } catch {} }
    }
  } catch {}
  for (const d of dirs) {
    if (d === 'node_modules') continue;
    for (const f of walk(path.join(root, d), d)) { worktreeBytes += f.size; files++; }
  }
  return { worktreeBytes, gitBytes, files };
}

// Compact text snapshot of the critical state (small files only; media stays in the state repo).
function buildSnapshot() {
  const picked = new Map();
  let total = 0;
  const consider = (rel, size, abs, required = false) => {
    if (picked.has(rel)) return;
    if (size > MAX_FILE_BYTES) return;
    if (total + size > MAX_RAW_BYTES) return;
    if (!required && !TEXT_EXT.test(rel)) return;
    let buf;
    try { buf = fs.readFileSync(abs); } catch { return; }
    if (required || buf.includes(0)) {
      if (buf.includes(0)) return;
      if (buf.length > MAX_FILE_BYTES * 2) return;
    }
    picked.set(rel, buf);
    total += buf.length;
  };
  for (const rel of SNAPSHOT_PREFERRED) {
    try {
      const abs = path.join(WS, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) consider(rel, fs.statSync(abs).size, abs, true);
    } catch {}
  }
  for (const dir of ['remote', 'skills']) {
    for (const f of walk(path.join(WS, dir), dir)) {
      if (f.rel.startsWith('remote/infra/') && f.rel !== VAULT_STATE_PATH) continue;
      consider(f.rel, f.size, f.abs);
    }
  }
  const files = {};
  for (const [rel, buf] of picked) files[rel] = buf.toString('utf8');
  return { v: 1, at: new Date().toISOString(), files };
}

function encodeSnapshot(snap) {
  let files = { ...(snap.files || {}) };
  let payload = '';
  for (let i = 0; i < 12; i++) {
    const raw = JSON.stringify({ v: 1, at: snap.at, files });
    const b64 = zlib.gzipSync(Buffer.from(raw, 'utf8'), { level: 9 }).toString('base64');
    if (b64.length <= MAX_KV_B64) { payload = b64; break; }
    // Drop the largest non-preferred files until it fits the 2 MB KV value budget.
    const keys = Object.keys(files).sort((a, b) => files[b].length - files[a].length);
    const victim = keys.find((k) => !SNAPSHOT_PREFERRED.includes(k)) || keys[0];
    if (!victim) break;
    delete files[victim];
  }
  return { payload, compressedB64: payload, filesCount: Object.keys(files).length, rawBytes: Buffer.byteLength(JSON.stringify({ v: 1, at: snap.at, files })) };
}

// ---------- GitHub vault ----------
async function gh(method, urlPath, body, timeout = 30000) {
  const r = await fetch(GH + urlPath, {
    method,
    headers: {
      authorization: `Bearer ${config.githubToken}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': 'antisocial-core-infra',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { ok: r.ok, status: r.status, json, text: text.slice(0, 300) };
}

async function ensureVaultRepo(name) {
  const repo = `/repos/${owner()}/${name}`;
  let r = await gh('GET', repo);
  if (r.status === 404) {
    const c = await gh('POST', '/user/repos', { name, private: true, auto_init: true, description: 'Anti Social core reserve vault (auto-provisioned)' });
    if (!c.ok && c.status !== 422) throw new Error(`create vault ${name}: HTTP ${c.status} ${c.text.slice(0, 160)}`);
    for (let i = 0; i < 6; i++) {
      await sleep(1500);
      r = await gh('GET', repo);
      if (r.ok) break;
    }
  }
  if (!r.ok) throw new Error(`vault repo ${name}: HTTP ${r.status}`);
  return { name, full: `${owner()}/${name}`, private: !!r.json.private, url: r.json.html_url || `https://github.com/${owner()}/${name}`, created: !!r.json.created_at };
}

function loadVaults() {
  const st = readJson(VAULT_STATE_PATH, null) || {};
  const base = String(st.base || config.vaultRepo);
  const shards = Array.isArray(st.shards) ? st.shards : [];
  return { base, active: st.active || base, shards };
}
function saveVaults(st) { writeJson(VAULT_STATE_PATH, st); }

async function ensureVaultCapacity(worktreeBytes) {
  const st = loadVaults();
  const names = new Set(st.shards.map((s) => s.name));
  let added = 0;
  if (!names.has(st.base)) {
    const info = await ensureVaultRepo(st.base);
    st.shards.push({ name: st.base, url: info.url, createdAt: new Date().toISOString(), shard: 1 });
    names.add(st.base);
    st.active = st.base;
    added++;
  }
  const limitBytes = config.infraShardMB * 1024 * 1024;
  const maxShards = Math.max(1, Number(config.infraMaxShards || 48));
  while (worktreeBytes > limitBytes * st.shards.length && st.shards.length < maxShards) {
    const n = st.shards.length + 1;
    const name = `${st.base}-${n}`;
    const info = await ensureVaultRepo(name);
    st.shards.push({ name, url: info.url, createdAt: new Date().toISOString(), shard: n });
    st.active = name;
    added++;
  }
  if (!st.shards.some((s) => s.name === st.active)) st.active = st.shards[st.shards.length - 1].name;
  saveVaults(st);
  return { st, added };
}

async function uploadVaultSnapshot(st, encoded) {
  const repo = st.active;
  const dir = 'snapshots';
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const file = `${dir}/core-${stamp}.json.gz.b64`;
  const put = await gh('PUT', `/repos/${owner()}/${repo}/contents/${file}`, { message: `snapshot ${stamp}`, content: encoded.payload, branch: 'main' });
  if (!put.ok) return { ok: false, repo, error: `PUT ${put.status} ${put.text.slice(0, 160)}`, content: encoded.payload };
  // Rotate old snapshots (keep newest 12).
  let kept = [];
  const lst = await gh('GET', `/repos/${owner()}/${repo}/contents/${dir}?ref=main`);
  if (lst.ok && Array.isArray(lst.json)) kept = lst.json.filter((e) => e.type === 'file').sort((a, b) => String(b.name).localeCompare(String(a.name)));
  const removed = [];
  for (const e of kept.slice(12)) {
    const del = await gh('DELETE', `/repos/${owner()}/${repo}/contents/${e.path}`, { message: `rotate snapshot ${e.name}`, sha: e.sha, branch: 'main' });
    if (del.ok) removed.push(e.name);
  }
  return { ok: true, repo, file, url: `https://github.com/${owner()}/${repo}/blob/main/${file}`, removed: removed.length, kept: Math.min(kept.length, 12) + 1 };
}

// ---------- Cloudflare KV backup ----------
function kvKeyDay() { return 'backup:core:' + istanbulNow().date.replace(/-/g, ''); }

async function uploadKvBackup(encoded) {
  if (!config.workerUrl || !config.workerSecret) return { ok: false, error: 'worker not configured' };
  const at = new Date().toISOString();
  const latest = await kvPutDetailed('backup:core:latest', encoded.payload);
  const daily = await kvPutDetailed(kvKeyDay(), encoded.payload);
  return { ok: !!(latest.ok && daily.ok), at, bytes: encoded.payload.length, latestOk: latest.ok, dailyOk: daily.ok, error: latest.error || daily.error || null };
}

export async function restoreCriticalFromKv() {
  if (!config.workerUrl || !config.workerSecret) return { skipped: true, reason: 'worker not configured' };
  if (exists('remote/state.json')) return { skipped: true, reason: 'state present' };
  const payload = await kvGet('backup:core:latest');
  if (!payload) return { ok: false, error: 'no KV backup' };
  try {
    const snap = JSON.parse(zlib.gunzipSync(Buffer.from(payload, 'base64')).toString('utf8'));
    let restored = 0, kept = 0;
    for (const [rel, content] of Object.entries(snap.files || {})) {
      if (typeof content !== 'string') continue;
      if (exists(rel)) { kept++; continue; }
      writeText(rel, content);
      restored++;
    }
    const out = { ok: restored > 0, restored, kept, snapshotAt: snap.at, at: new Date().toISOString() };
    writeJson('remote/infra/restore.json', out);
    return out;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

// ---------- Render cold standby ----------
async function renderApi(method, p, body, timeout = 45000) {
  const r = await fetch('https://api.render.com/v1' + p, {
    method,
    headers: { authorization: `Bearer ${config.renderToken}`, accept: 'application/json', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { ok: r.ok, status: r.status, json, text: text.slice(0, 300) };
}
const norm = (x) => (x && x.service ? x.service : (x && x.envVar ? x.envVar : x));

// Update one env var of the main service. With deploy:false the current process
// keeps running; the new value is used on the next deploy/restart.
export async function updateMainEnv(key, value, { deploy = false } = {}) {
  if (!config.renderToken) return { ok: false, error: 'RENDER_API_TOKEN is not set' };
  if (!key) return { ok: false, error: 'no env key' };
  const listRes = await renderApi('GET', '/services?limit=100');
  if (!listRes.ok) return { ok: false, error: `list services HTTP ${listRes.status}` };
  const services = (Array.isArray(listRes.json) ? listRes.json : []).map(norm).filter(Boolean);
  const main = services.find((x) => x.name === 'antisocial-core') || services.find((x) => x.type === 'web_service' && /core/.test(x.name || ''));
  if (!main) return { ok: false, error: 'main service not found' };
  const mainId = main.id || (main.service && main.service.id) || main.serviceId;
  const put = await renderApi('PUT', `/services/${mainId}/env-vars/${encodeURIComponent(key)}`, { value: String(value) });
  if (!put.ok) return { ok: false, error: `env update HTTP ${put.status}`, detail: put.text.slice(0, 160) };
  let deployRes = null;
  if (deploy) deployRes = await renderApi('POST', `/services/${mainId}/deploys`, { clearCache: 'do_not_clear' });
  return { ok: true, key, deploy: deployRes ? deployRes.ok : null };
}


async function ensureReserve(reserveName = config.reserveName) {
  if (!config.renderToken) return { ok: false, skipped: true, error: 'RENDER_API_TOKEN is not set' };
  const lst = await renderApi('GET', '/services?limit=100');
  if (!lst.ok) return { ok: false, error: `list services HTTP ${lst.status} ${lst.text.slice(0, 140)}` };
  const services = (Array.isArray(lst.json) ? lst.json : []).map(norm);
  const existing = services.find((s) => s && s.name === reserveName);
  if (existing) {
    const d = existing.serviceDetails || {};
    const out = { ok: true, exists: true, id: existing.id, name: existing.name, url: d.url || null, plan: d.plan || null, autoDeploy: existing.autoDeploy || null, suspended: existing.suspended || null };
    // Keep the cold reserve actually ready: sync missing env keys and code fresh from main.
    try {
      const main = services.find((s) => s && s.name === 'antisocial-core') || services.find((s) => s && s.type === 'web_service' && !/reserve/i.test(s.name || ''));
      if (main && main.id) {
        const [me, re] = await Promise.all([
          renderApi('GET', `/services/${main.id}/env-vars?limit=100`),
          renderApi('GET', `/services/${existing.id}/env-vars?limit=100`),
        ]);
        if (me.ok && re.ok) {
          const mList = (Array.isArray(me.json) ? me.json : []).map(norm).filter((e) => e && e.key && e.value !== undefined);
          const rKeys = new Set((Array.isArray(re.json) ? re.json : []).map(norm).filter((e) => e && e.key).map((e) => e.key));
          let added = 0;
          for (const ev of mList) {
            if (rKeys.has(ev.key)) continue;
            const put = await renderApi('PUT', `/services/${existing.id}/env-vars/${encodeURIComponent(ev.key)}`, { value: ev.value });
            if (put.ok) added++;
          }
          out.envAdded = added;
        }
        const [md, rd] = await Promise.all([
          renderApi('GET', `/services/${main.id}/deploys?limit=1`),
          renderApi('GET', `/services/${existing.id}/deploys?limit=1`),
        ]);
        const firstDep = (resp) => {
          if (!resp.ok || !Array.isArray(resp.json) || !resp.json.length) return null;
          const raw = resp.json[0];
          return raw && raw.deploy ? raw.deploy : raw;
        };
        const mDep = firstDep(md), rDep = firstDep(rd);
        const mAt = mDep ? Date.parse(mDep.finishedAt || mDep.createdAt || 0) || 0 : 0;
        const rAt = rDep ? Date.parse(rDep.finishedAt || rDep.createdAt || 0) || 0 : 0;
        const rBusy = rDep && /build|queue|progress|update/i.test(String(rDep.status || ''));
        let deployed = false;
        if (!rBusy && mAt > rAt + 10_000) {
          const dep = await renderApi('POST', `/services/${existing.id}/deploys`, { clearCache: 'do_not_clear' });
          deployed = !!dep.ok;
        }
        out.sync = { mainDeployAt: mAt ? new Date(mAt).toISOString() : null, reserveDeployAt: rAt ? new Date(rAt).toISOString() : null, deployed };
      }
    } catch (e) { out.syncError = String((e && e.message) || e).slice(0, 180); }
    return out;
  }
  const main = services.find((s) => s && s.name === 'antisocial-core') || services.find((s) => s && s.type === 'web_service' && !/reserve/i.test(s.name || ''));
  if (!main) return { ok: false, error: 'main service not found in Render workspace' };
  const owners = await renderApi('GET', '/owners?limit=20');
  const own = (Array.isArray(owners.json) ? owners.json : []).map(norm).find((o) => o && (o.owner || o.id));
  const ownerId = owners.ok && own ? (own.owner ? own.owner.id : own.id) : main.ownerId;
  if (!ownerId) return { ok: false, error: 'ownerId not resolved' };
  const envsResp = await renderApi('GET', `/services/${main.id}/env-vars?limit=100`);
  const envVars = envsResp.ok && Array.isArray(envsResp.json)
    ? envsResp.json.map(norm).filter((e) => e && e.key && e.value !== undefined).map((e) => ({ key: e.key, value: e.value }))
    : [];
  const md = main.serviceDetails || {};
  const payload = {
    type: 'web_service',
    name: reserveName,
    ownerId,
    repo: main.repo,
    branch: main.branch || 'main',
    autoDeploy: 'no',
    ...(envVars.length ? { envVars } : {}),
    serviceDetails: {
      env: 'docker',
      plan: 'free',
      region: md.region || 'frankfurt',
      envSpecificDetails: md.envSpecificDetails || { dockerCommand: '', dockerContext: '.', dockerfilePath: './Dockerfile' },
      healthCheckPath: md.healthCheckPath || '/health',
      numInstances: 1,
    },
  };
  let created = await renderApi('POST', '/services', payload);
  if (!created.ok && envVars.length && created.status >= 400 && created.status < 500) {
    // Some API revisions reject envVars on create; create first, then set them one by one.
    const { envVars: _omit, ...rest } = payload;
    created = await renderApi('POST', '/services', rest);
    if (created.ok) {
      const svc = norm(created.json);
      for (const ev of envVars) {
        await renderApi('PUT', `/services/${svc.id}/env-vars/${encodeURIComponent(ev.key)}`, { value: ev.value });
      }
      await renderApi('POST', `/services/${svc.id}/deploys`, { clearCache: 'do_not_clear' }).catch(() => {});
    }
  }
  if (!created.ok) return { ok: false, error: `create service HTTP ${created.status} ${created.text.slice(0, 200)}`, autoDeploy: 'no' };
  const svc = norm(created.json || {});
  // Kick the first build so the new reserve is actually ready to wake.
  let deployed = false;
  try { const dep = await renderApi('POST', `/services/${svc.id}/deploys`, { clearCache: 'do_not_clear' }); deployed = !!dep.ok; } catch {}
  const d = svc.serviceDetails || {};
  return { ok: true, exists: false, id: svc.id, name: svc.name || reserveName, url: d.url || null, plan: d.plan || 'free', autoDeploy: svc.autoDeploy || 'no', envCount: envVars.length, deployed };
}

export async function wakeReserve() {
  const saved = readJson(STATUS_PATH, null) || {};
  let url = saved.reserve && saved.reserve.url;
  if (!url) {
    const r = await ensureReserve();
    url = r.url;
    if (!url) return { ok: false, error: r.error || 'reserve URL unknown' };
  }
  try {
    const r = await fetch(url + '/tick', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.coreSecret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ force: false, reason: 'reserve-wake' }),
      signal: AbortSignal.timeout(180000),
    });
    const text = await r.text().catch(() => '');
    return { ok: r.ok, status: r.status, url, body: text.slice(0, 300) };
  } catch (e) {
    return { ok: false, url, error: String((e && e.message) || e).slice(0, 200) };
  }
}

// ---------- maintenance loop ----------
let running = null;
let lastRunAt = 0;

export function infraStatus() { return readJson(STATUS_PATH, null); }

export function infraBrief() {
  const s = infraStatus();
  if (!s) return { provisioned: false };
  return {
    at: s.at, ok: s.ok, worktreeMB: s.worktreeMB, gitMB: s.gitMB,
    vault: s.vault || null, kvBackup: s.kvBackup ? { ok: s.kvBackup.ok, at: s.kvBackup.at, bytes: s.kvBackup.bytes } : null,
    reserve: s.reserve ? { name: s.reserve.name, url: s.reserve.url, plan: s.reserve.plan, exists: s.reserve.exists, ok: s.reserve.ok, error: s.reserve.error || null } : null,
    reserves: Array.isArray(s.reserves) ? s.reserves.map((r) => ({ name: r.name, url: r.url || null, ok: !!r.ok, exists: !!r.exists, error: r.error || null })) : undefined,
    error: s.error || null,
  };
}

async function doInfra(reason) {
  lastRunAt = Date.now();
  const at = new Date().toISOString();
  const stats = workspaceStats();
  let error = null;
  let vaults = null;
  let vaultUpload = null;
  let kvBackup = null;
  let reserve = null;
  let reserves = [];
  let filesCount = 0;
  let payloadBytes = 0;
  try {
    const snap = buildSnapshot();
    filesCount = Object.keys(snap.files).length;
    const encoded = encodeSnapshot(snap);
    payloadBytes = encoded.payload.length;
    vaults = await ensureVaultCapacity(stats.worktreeBytes);
    vaultUpload = await uploadVaultSnapshot(vaults.st, encoded);
    kvBackup = await uploadKvBackup(encoded);
    const reserveTarget = Math.max(0, Number(config.reserveTarget || 0));
    for (let i = 1; i <= reserveTarget; i++) {
      const rname = i === 1 ? config.reserveName : `${config.reserveName}-${i}`;
      let r;
      try { r = await ensureReserve(rname); }
      catch (e) { r = { ok: false, name: rname, exists: false, error: String((e && e.message) || e).slice(0, 200) }; }
      reserves.push(r);
      if (!r.ok) {
        recordLimit({ provider: 'render', model: rname, error: r.error || 'reserve failed', kind: 'infra-limit', action: 'provision' });
        enqueueNeed({ kind: 'account', target: 'render', reason: `резерв ${rname}: ${String(r.error || '').slice(0, 140)}`, hint: 'нужен новый бесплатный Render-аккаунт/слот или освободить лимит сервисов' });
      }
    }
    reserve = reserves[0] || null;
  } catch (e) {
    error = String((e && e.message) || e).slice(0, 300);
    if (!reserve && vaults && vaults.st) vaults = { st: vaults.st, added: vaults.added || 0 };
    if (/422|403|limit|rate|quota|too many/i.test(error)) {
      recordLimit({ provider: 'infra', error, kind: 'infra-limit', action: 'provision' });
      enqueueNeed({ kind: 'infra', target: 'vault-or-render', reason: error.slice(0, 160), hint: 'расширь инфраструктуру: новый бесплатный аккаунт/репозиторий/сервис' });
    }
  }
  const status = {
    at,
    ok: !error,
    reason: reason || 'timer',
    worktreeMB: Math.round(stats.worktreeBytes / 1048576 * 10) / 10,
    gitMB: Math.round(stats.gitBytes / 1048576 * 10) / 10,
    workspaceFiles: stats.files,
    snapshotFiles: filesCount,
    snapshotBytes: payloadBytes,
    shardLimitMB: config.infraShardMB,
    vault: vaults ? {
      active: vaults.st.active,
      base: vaults.st.base,
      shards: vaults.st.shards,
      upload: vaultUpload,
      newShards: vaults.added || 0,
    } : null,
    kvBackup,
    reserve: reserve || { ok: false, error: 'not attempted' },
    reserves,
    error,
  };
  writeJson(STATUS_PATH, status);
  try { await gitState.commitPush(`infra: ${reason || 'timer'} backup ${status.vault && status.vault.active || 'none'}${error ? ' (error)' : ''}`); } catch {}
  return status;
}

// ---------- autonomous local-model infrastructure (dedicated Render LOCAL_ONLY services) ----------
export async function localInfraEnsure({ target = Number(process.env.LOCAL_TARGET_NODES || 0), models = String(process.env.LOCAL_AUTO_MODELS || 'qwen3-0.6b,qwen2.5-0.5b,qwen2.5-coder-0.5b,gemma-3-270m,lfm2-350m,smollm2-360m,smollm2-135m').split(',').map((x) => x.trim()).filter(Boolean), prefix = 'antisocial-local-' } = {}) {
  if (!config.renderToken) return { ok: false, error: 'RENDER_API_TOKEN is not set' };
  const listRes = await renderApi('GET', '/services?limit=100');
  if (!listRes.ok) return { ok: false, error: `list services HTTP ${listRes.status}` };
  const services = (Array.isArray(listRes.json) ? listRes.json : []).map(norm).filter(Boolean);
  const main = services.find((x) => x.name === 'antisocial-core') || services.find((x) => x.type === 'web_service' && /core/.test(x.name || ''));
  if (!main) return { ok: false, error: 'main service not found' };
  const mainId = main.id || (main.service && main.service.id) || main.serviceId;
  const named = services.filter((x) => x.name && x.name.startsWith(prefix));
  const current = String(process.env.LOCAL_NODES || '').split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean);
  const curSet = new Set(current);
  for (const x of named) { const u = x.serviceDetails && x.serviceDetails.url; if (u) curSet.add(u.replace(/\/+$/, '')); }
  const knownCount = curSet.size;
  let envUpdated = false;
  const syncEnv = async (urls) => {
    const merged = [...new Set(urls.map((u) => String(u || '').replace(/\/+$/, '')).filter(Boolean))];
    if (!merged.length || merged.length === current.length && merged.every((u) => current.includes(u))) return false;
    const put = await renderApi('PUT', `/services/${mainId}/env-vars/LOCAL_NODES`, { value: merged.join(',') });
    if (put.ok) { await renderApi('POST', `/services/${mainId}/deploys`, { clearCache: 'do_not_clear' }).catch(() => {}); return true; }
    return false;
  };
  envUpdated = envUpdated || await syncEnv([...curSet]);
  const created = [];
  if (target > knownCount) {
    const owners = await renderApi('GET', '/owners?limit=20');
    const own = (Array.isArray(owners.json) ? owners.json : []).map(norm).find((o) => o && (o.owner || o.id));
    const ownerId = owners.ok && own ? (own.owner ? own.owner.id : own.id) : (main.ownerId || (main.service && main.service.ownerId));
    if (!ownerId) return { ok: false, error: 'ownerId not resolved', known: [...curSet], envUpdated };
    const md = main.serviceDetails || {};
    for (let i = knownCount; i < target; i++) {
      const name = `${prefix}${i + 1}`;
      const model = (models[i % models.length] || 'smollm2-360m');
      const envVars = [
        { key: 'LOCAL_ONLY', value: '1' }, { key: 'LOCAL_MODEL', value: model },
        { key: 'LOCAL_CTX', value: String(process.env.LOCAL_CTX || '1280') }, { key: 'LOCAL_THREADS', value: String(process.env.LOCAL_THREADS || '2') },
        ...(config.coreSecret ? [{ key: 'CORE_SECRET', value: config.coreSecret }] : []),
      ];
      const details = {
        env: 'docker', plan: 'free', region: md.region || 'frankfurt',
        envSpecificDetails: { dockerCommand: '', dockerContext: '.', dockerfilePath: process.env.LOCAL_DOCKERFILE || './Dockerfile.local' },
        healthCheckPath: '/health', numInstances: 1,
      };
      let cr = await renderApi('POST', '/services', { type: 'web_service', name, ownerId, repo: main.repo, branch: main.branch || 'main', autoDeploy: 'yes', envVars, serviceDetails: details });
      if (!cr.ok && cr.status >= 400 && cr.status < 500) {
        cr = await renderApi('POST', '/services', { type: 'web_service', name, ownerId, repo: main.repo, branch: main.branch || 'main', autoDeploy: 'yes', serviceDetails: details });
        if (cr.ok) {
          const svc0 = norm(cr.json || {});
          for (const ev of envVars) await renderApi('PUT', `/services/${svc0.id}/env-vars/${encodeURIComponent(ev.key)}`, { value: ev.value });
        }
      }
      if (!cr.ok) { created.push({ name, model, error: `HTTP ${cr.status} ${cr.text.slice(0, 120)}` }); continue; }
      const svc = norm(cr.json || {});
      await renderApi('POST', `/services/${svc.id}/deploys`, { clearCache: 'do_not_clear' }).catch(() => {});
      const url = svc.serviceDetails && svc.serviceDetails.url;
      if (url) curSet.add(url.replace(/\/+$/, ''));
      created.push({ id: svc.id, name, model, url: url || null });
    }
    envUpdated = envUpdated || await syncEnv([...curSet]);
  }
  return { ok: true, owned: named.map((x) => ({ name: x.name, id: x.id, url: x.serviceDetails && x.serviceDetails.url })), known: [...curSet], created, envUpdated };
}
export async function localNodesSet(urls = []) {
  const merged = [...new Set((Array.isArray(urls) ? urls : String(urls || '').split(',')).map((u) => String(u || '').trim().replace(/\/+$/, '')).filter((u) => /^https?:\/\//.test(u)))];
  if (!merged.length) return { ok: false, error: 'no valid urls' };
  const value = merged.join(',');
  // Apply at runtime immediately: no Render redeploy means no downtime and no extra instance-hours.
  process.env.LOCAL_NODES = value;
  let envUpdated = false, envError = null;
  if (config.renderToken) {
    try {
      const listRes = await renderApi('GET', '/services?limit=100');
      if (listRes.ok) {
        const services = (Array.isArray(listRes.json) ? listRes.json : []).map(norm).filter(Boolean);
        const main = services.find((x) => x.name === 'antisocial-core') || services.find((x) => x.type === 'web_service' && /core/.test(x.name || ''));
        const mainId = main && (main.id || (main.service && main.service.id) || main.serviceId);
        if (mainId) {
          const put = await renderApi('PUT', `/services/${mainId}/env-vars/LOCAL_NODES`, { value });
          envUpdated = put.ok;
          if (!put.ok) envError = `env update HTTP ${put.status}`;
        } else envError = 'main service not found';
      } else envError = `list services HTTP ${listRes.status}`;
    } catch (e) { envError = String((e && e.message) || e).slice(0, 160); }
  } else envError = 'RENDER_API_TOKEN is not set';
  try { const ln = await import('./localnodes.mjs'); ln.probeLocalNodes({ force: true }).catch(() => {}); } catch {}
  return { ok: true, urls: merged, runtime: true, envUpdated, envError, deploy: false };
}

export async function localInfraAuto() {
  // When local models are hosted on the Lightning Studio (trycloudflare URLs),
  // never recreate dedicated Render local services: Render's shared 750h/month
  // quota cannot hold main + several always-on nodes.
  if (/trycloudflare\.com/i.test(String(process.env.LOCAL_NODES || ''))) return null;
  const target = Number(process.env.LOCAL_TARGET_NODES || 0);
  if (!target) return null;
  return localInfraEnsure({ target });
}

export async function runInfraMaintenance({ force = false, reason = 'timer' } = {}) {
  if (running) return running;
  if (!force && Date.now() - lastRunAt < config.infraEveryMin * 60_000) {
    return { skipped: true, nextAt: new Date(lastRunAt + config.infraEveryMin * 60_000).toISOString(), status: infraBrief() };
  }
  running = (async () => {
    try { return await doInfra(reason); } finally { running = null; }
  })();
  return running;
}
