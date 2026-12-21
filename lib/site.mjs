import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { config } from './config.mjs';

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');

export function initSurgeAuth() {
  if (!config.surgeNetrcB64) return false;
  try {
    const content = Buffer.from(config.surgeNetrcB64, 'base64').toString('utf8');
    const file = path.join(os.homedir(), '.netrc');
    fs.writeFileSync(file, content, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return true;
  } catch {
    return false;
  }
}

function surgeBin() {
  const candidates = [
    path.join(APP_DIR, 'node_modules', 'surge', 'bin', 'surge'),
    path.join(APP_DIR, 'node_modules', '.bin', 'surge'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

export async function deploySite({ timeout = 180000 } = {}) {
  const bin = surgeBin();
  if (!bin) return { ok: false, error: 'surge binary not found' };
  const siteDir = path.join(config.workspaceDir, 'site');
  if (!fs.existsSync(siteDir)) return { ok: false, error: 'site dir not found' };
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [bin, '.', config.surgeDomain], {
      cwd: siteDir,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, HOME: os.homedir() },
    });
    // Verify live page (surge output can be empty on success)
    const live = await verifyLive();
    return { ok: live.ok, stdout: String(stdout || '').slice(-600), stderr: String(stderr || '').slice(-600), live };
  } catch (e) {
    return { ok: false, error: String(e.stderr || e.message || '').slice(0, 500), live: await verifyLive() };
  }
}

export async function verifyLive(pathname = '/') {
  try {
    const url = `https://${config.surgeDomain}${pathname}?v=${Date.now()}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    return { ok: r.ok, status: r.status, url };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  }
}

export async function indexNow(urls) {
  try {
    const list = urls.map((u) => (u.startsWith('http') ? u : `https://${config.surgeDomain}${u.startsWith('/') ? '' : '/'}${u}`));
    const r = await fetch('https://api.indexnow.org/indexnow', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host: config.surgeDomain,
        key: config.indexNowKey,
        keyLocation: `https://${config.surgeDomain}/${config.indexNowKey}.txt`,
        urlList: list.slice(0, 100),
      }),
      signal: AbortSignal.timeout(20000),
    });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  }
}
