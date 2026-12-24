// Lightning AI Studio auto-wake/keep-alive for the 27B local node (local12).
// Uses the human OAuth login JSON (LIGHTNING_LOGIN_JSON, base64) because the
// free private Studio cannot be controlled by a service-account key.
const PID = process.env.LIGHTNING_PROJECT_ID || '01mahktc65zdawx8zypnm9723p';
const SID = process.env.LIGHTNING_STUDIO_ID || '01maj9e9rwhm2p6r81ardhy9mj';
const ORIGIN = 'https://platform.lightning.ai';
const LOGIN_ENV = 'LIGHTNING_LOGIN_JSON';
const TICK_MS = Math.max(15000, Number(process.env.LIGHTNING_TICK_MS || 45000));

let login = null;
let timer = null;
let busy = false;
let state = {
  enabled: false, phase: null, lastOk: false, lastAction: null, lastError: null,
  lastTickAt: null, lastKeepAliveAt: null, lastStartAt: null, lastRestartAt: null,
  tokenExpiresAt: null, refreshExpiresAt: null, savedAt: null, setAt: null,
};

function b64encode(s) { return Buffer.from(s, 'utf8').toString('base64'); }
function decodeLogin(raw) {
  if (!raw) return null;
  let text = String(raw).trim();
  if (!text.startsWith('{')) {
    try { text = Buffer.from(text, 'base64').toString('utf8'); } catch { return null; }
  }
  try {
    const j = JSON.parse(text);
    if (!j || !j.refresh_token) return null;
    return {
      version: j.version || Math.random().toString(16).slice(2),
      url: j.url || ORIGIN, storage: 'file',
      access_expires_at: Number(j.access_expires_at || (Date.now() / 1000 + Number(j.expires_in || 0))),
      refresh_expires_at: Number(j.refresh_expires_at || 0),
      grant: j.grant || {},
      access_token: String(j.access_token || ''),
      refresh_token: String(j.refresh_token || ''),
    };
  } catch { return null; }
}
function isB64Json(raw) {
  try { return JSON.parse(Buffer.from(String(raw), 'base64').toString('utf8')).refresh_token != null; } catch { return false; }
}

async function saveLoginEnv() {
  try {
    const mod = await import('./infra.mjs');
    if (typeof mod.updateMainEnv !== 'function') return { ok: false, error: 'updateMainEnv unavailable' };
    const r = await mod.updateMainEnv(LOGIN_ENV, b64encode(JSON.stringify(login)), { deploy: false });
    state.savedAt = new Date().toISOString();
    return r;
  } catch (e) { return { ok: false, error: String(e?.message || e).slice(0, 160) }; }
}

export function decodeLightningLogin(raw) { return decodeLogin(raw); }

export function setLightningLogin(raw, { save = true } = {}) {
  const parsed = decodeLogin(raw);
  if (!parsed) return { ok: false, error: 'invalid LIGHTNING_LOGIN_JSON (need base64 or raw login JSON with refresh_token)' };
  login = parsed;
  state.enabled = true;
  state.lastError = null;
  state.setAt = new Date().toISOString();
  state.tokenExpiresAt = login.access_expires_at ? new Date(login.access_expires_at * 1000).toISOString() : null;
  state.refreshExpiresAt = login.refresh_expires_at ? new Date(login.refresh_expires_at * 1000).toISOString() : null;
  if (save) saveLoginEnv().catch(() => {});
  return { ok: true, refreshExpiresAt: login.refresh_expires_at ? new Date(login.refresh_expires_at * 1000).toISOString() : null };
}

export function lightningStatus() {
  return {
    ok: !!login, enabled: !!login, phase: state.phase, lastOk: state.lastOk,
    lastAction: state.lastAction, lastError: state.lastError,
    lastTickAt: state.lastTickAt, lastKeepAliveAt: state.lastKeepAliveAt, lastStartAt: state.lastStartAt,
    lastRestartAt: state.lastRestartAt,
    tokenExpiresAt: state.tokenExpiresAt, refreshExpiresAt: state.refreshExpiresAt,
    savedAt: state.savedAt, setAt: state.setAt, studioId: SID, projectId: PID,
    tickMs: TICK_MS,
  };
}

async function refreshLogin() {
  if (!login || !login.refresh_token) throw new Error('no refresh token');
  const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: login.refresh_token, client_id: 'lightning-cli' });
  const r = await fetch(ORIGIN + '/oidc/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form, signal: AbortSignal.timeout(25000) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  if (!r.ok || !j || !j.access_token) {
    const err = new Error(`refresh HTTP ${r.status} ${String(text).slice(0, 180)}`);
    err.authDead = /invalid_grant|access_denied/.test(text);
    throw err;
  }
  const now = Date.now() / 1000;
  login = {
    ...login,
    version: Math.random().toString(16).slice(2),
    access_expires_at: now + Number(j.expires_in || 3600),
    refresh_expires_at: j.refresh_expires_at ? Date.parse(j.refresh_expires_at) / 1000 : login.refresh_expires_at,
    access_token: String(j.access_token),
    refresh_token: String(j.refresh_token || login.refresh_token),
  };
  state.tokenExpiresAt = new Date(login.access_expires_at * 1000).toISOString();
  state.refreshExpiresAt = login.refresh_expires_at ? new Date(login.refresh_expires_at * 1000).toISOString() : null;
  await saveLoginEnv();
  return login.access_token;
}

async function accessToken({ force = false } = {}) {
  if (!login) throw new Error('lightning login not configured');
  if (!force && login.access_token && login.access_expires_at - 300 > Date.now() / 1000) return login.access_token;
  return refreshLogin();
}

async function api(method, path, body, { retry = true } = {}) {
  let token = await accessToken();
  const doCall = async (tk) => fetch(ORIGIN + path, {
    method,
    headers: { authorization: 'Bearer ' + tk, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  }).then(async (r) => ({ status: r.status, text: await r.text() })).catch((e) => ({ status: 0, text: String(e?.message || e) }));
  let r = await doCall(token);
  if (r.status === 401 && retry) {
    token = await accessToken({ force: true });
    r = await doCall(token);
  }
  return r;
}

export async function lightningTick({ force = false } = {}) {
  if (busy) return lightningStatus();
  if (!login) {
    state.enabled = false;
    state.lastTickAt = new Date().toISOString();
    return lightningStatus();
  }
  busy = true;
  try {
    state.enabled = true;
    state.lastTickAt = new Date().toISOString();
    if (login.refresh_expires_at && login.refresh_expires_at * 1000 < Date.now() - 60000) {
      state.lastError = 'refresh token expired; re-approve Lightning login';
    }
    const base = `/v1/projects/${PID}/cloudspaces/${SID}`;
    const cs = await api('GET', base + '/codestatus');
    if (cs.status !== 200) {
      state.lastOk = false;
      state.lastError = `codestatus HTTP ${cs.status} ${cs.text.slice(0, 140)}`;
      state.lastAction = 'codestatus';
      return lightningStatus();
    }
    let js = null; try { js = JSON.parse(cs.text); } catch {}
    const phase = js && js.inUse ? String(js.inUse.phase || 'RUNNING') : null;
    state.phase = phase || 'STOPPED';
    if (phase === 'CLOUD_SPACE_INSTANCE_STATE_RUNNING') {
      const ka = await api('POST', base + '/keep-alive', {});
      state.lastAction = 'keep-alive';
      if (ka.status === 200) {
        state.lastOk = true;
        state.lastError = null;
        state.lastKeepAliveAt = new Date().toISOString();
      } else {
        state.lastOk = false;
        state.lastError = `keep-alive HTTP ${ka.status} ${ka.text.slice(0, 140)}`;
      }
    } else if (!phase || phase === 'CLOUD_SPACE_INSTANCE_STATE_STOPPED' || phase === 'CLOUD_SPACE_INSTANCE_STATE_FAILED') {
      const sr = await api('POST', base + '/start', { compute_config: { name: 'cpu-4', spot: false } });
      const already = sr.status === 500 && /ALREADY_RUNNING|already has instances running/i.test(sr.text);
      state.lastAction = 'start';
      if (sr.status === 200 || already) {
        state.lastOk = true;
        state.lastError = null;
        state.lastStartAt = new Date().toISOString();
      } else {
        state.lastOk = false;
        state.lastError = `start HTTP ${sr.status} ${sr.text.slice(0, 160)}`;
      }
    } else {
      // PENDING / STOPPING: leave Lightning alone and try again next tick.
      state.lastOk = true;
      state.lastError = null;
      state.lastAction = 'wait-' + phase;
    }
  } catch (e) {
    state.lastOk = false;
    state.lastAction = state.lastAction || 'tick';
    state.lastError = String(e?.message || e).slice(0, 180);
  } finally { busy = false; }
  return lightningStatus();
}

let repairing = false;
// Hard recovery: restart a RUNNING Studio whose local nodes stopped answering (fresh bootstrap
// reinstalls models/tunnel/watchdog). Used by qwen4guard when all local nodes stay down.
export async function lightningRepair({ reason = 'guard' } = {}) {
  if (!login) return { ok: false, error: 'lightning login not configured' };
  if (repairing) return { ok: false, error: 'lightning repair already running' };
  repairing = true;
  const base = `/v1/projects/${PID}/cloudspaces/${SID}`;
  try {
    const cs = await api('GET', base + '/codestatus');
    let js = null; try { js = JSON.parse(cs.text); } catch {}
    const phase = js && js.inUse ? String(js.inUse.phase || '') : '';
    if (!phase || /STOPPED|FAILED/.test(phase)) {
      const sr = await api('POST', base + '/start', { compute_config: { name: 'cpu-4', spot: false } });
      const already = sr.status === 500 && /ALREADY_RUNNING|already has instances running/i.test(sr.text);
      state.lastAction = 'repair-start';
      state.lastOk = sr.status === 200 || already;
      state.lastError = state.lastOk ? null : `repair start HTTP ${sr.status} ${sr.text.slice(0, 120)}`;
      if (state.lastOk) state.lastStartAt = new Date().toISOString();
      return { ok: state.lastOk, action: 'start', phase, status: sr.status, error: state.lastError, reason };
    }
    state.lastAction = 'repair-stop';
    state.lastOk = true;
    const stop = await api('POST', base + '/stop', {});
    let stopped = false;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const s = await api('GET', base + '/codestatus');
      let sj = null; try { sj = JSON.parse(s.text); } catch {}
      const p = sj && sj.inUse ? String(sj.inUse.phase || '') : '';
      if (!p || /STOPPED|FAILED/.test(p)) { stopped = true; break; }
    }
    let sr = await api('POST', base + '/start', { compute_config: { name: 'cpu-4', spot: false } });
    let already = sr.status === 500 && /ALREADY_RUNNING|already has instances running/i.test(sr.text);
    if (sr.status !== 200 && !already) {
      await new Promise((r) => setTimeout(r, 8000));
      sr = await api('POST', base + '/start', { compute_config: { name: 'cpu-4', spot: false } });
      already = sr.status === 500 && /ALREADY_RUNNING|already has instances running/i.test(sr.text);
    }
    state.lastAction = 'repair-restart';
    state.lastOk = sr.status === 200 || already;
    state.lastError = state.lastOk ? null : `repair restart HTTP ${sr.status} ${sr.text.slice(0, 120)}`;
    state.lastRestartAt = new Date().toISOString();
    if (state.lastOk) state.lastStartAt = state.lastRestartAt;
    return { ok: state.lastOk, action: 'restart-studio', phase, stopStatus: stop.status, stopped, startStatus: sr.status, error: state.lastError, reason };
  } catch (e) {
    state.lastOk = false; state.lastAction = 'repair-error'; state.lastError = String(e?.message || e).slice(0, 180);
    return { ok: false, error: state.lastError, reason };
  } finally { repairing = false; }
}

export function startLightningGuard() {
  if (timer) return;
  try {
    const raw = process.env[LOGIN_ENV] || '';
    if (raw) setLightningLogin(raw, { save: false });
  } catch {}
  timer = setInterval(() => { lightningTick().catch(() => {}); }, TICK_MS);
  if (timer.unref) timer.unref();
  setTimeout(() => { lightningTick().catch(() => {}); }, 4000).unref?.();
}
