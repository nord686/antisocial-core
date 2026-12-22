import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

const execFileP = promisify(execFile);
const WS = config.workspaceDir;

function remoteUrl() {
  if (!config.githubToken) throw new Error('GITHUB_TOKEN is not set');
  return `https://x-access-token:${config.githubToken}@github.com/${config.stateRepo}.git`;
}

async function git(args, { allowFail = false, timeout = 120000 } = {}) {
  try {
    const { stdout, stderr } = await execFileP('git', args, {
      cwd: WS,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (e) {
    if (allowFail) return { ok: false, stdout: String(e.stdout || ''), stderr: String(e.stderr || e.message || '') };
    throw new Error(`git ${args[0]} failed: ${String(e.stderr || e.message || '').replace(config.githubToken || '__none__', '***').slice(0, 400)}`);
  }
}

export const gitState = {
  async isRepo() {
    if (!fs.existsSync(WS)) return false;
    const r = await git(['rev-parse', '--is-inside-work-tree'], { allowFail: true });
    return !!(r.ok && String(r.stdout).trim() === 'true');
  },

  async ensure() {
    if (!(await this.isRepo())) {
      fs.mkdirSync(path.dirname(WS), { recursive: true });
      // clone into a temporary sibling to avoid execFile cwd issues, then restore the repo metadata
      const tmp = WS + '.clone';
      fs.rmSync(tmp, { recursive: true, force: true });
      try {
        await execFileP('git', ['clone', '--depth', '1', remoteUrl(), tmp], {
          timeout: 180000,
          maxBuffer: 8 * 1024 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        });
      } catch (e) {
        throw new Error('git clone failed: ' + String(e.stderr || e.message || '').replace(config.githubToken || '__none__', '***').slice(0, 300));
      }
      if (!fs.existsSync(WS)) {
        fs.renameSync(tmp, WS);
      } else {
        // The state directory may be a mount/volume without .git. Keep local state files and restore .git
        // (plus any tracked files missing locally) from the fresh clone.
        fs.rmSync(path.join(WS, '.git'), { recursive: true, force: true });
        fs.renameSync(path.join(tmp, '.git'), path.join(WS, '.git'));
        const copyMissing = (src, dst) => {
          for (const name of fs.readdirSync(src)) {
            if (name === '.git') continue;
            const s = path.join(src, name), d = path.join(dst, name);
            if (fs.statSync(s).isDirectory()) {
              if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
              if (fs.statSync(d).isDirectory()) copyMissing(s, d);
            } else if (!fs.existsSync(d)) {
              fs.copyFileSync(s, d);
            }
          }
        };
        copyMissing(tmp, WS);
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    await git(['config', 'user.name', 'nord686'], { allowFail: true });
    await git(['config', 'user.email', 'nord686@users.noreply.github.com'], { allowFail: true });
    await git(['config', 'core.quotepath', 'false'], { allowFail: true });
    // origin must never contain a token
    await git(['remote', 'set-url', 'origin', `https://github.com/${config.stateRepo}.git`], { allowFail: true });
  },

  async pull() {
    await this.ensure();
    const r = await git(['pull', '--rebase', '--autostash', remoteUrl(), 'main'], { allowFail: true });
    if (!r.ok) {
      // Recover cleanly from a rare conflict: abort rebase, reset to remote, report.
      await git(['rebase', '--abort'], { allowFail: true });
      const f = await git(['fetch', remoteUrl(), 'main'], { allowFail: true });
      if (f.ok) await git(['reset', '--hard', 'FETCH_HEAD'], { allowFail: true });
      return { ok: false, error: (r.stderr || '').slice(0, 300) };
    }
    return { ok: true };
  },

  async commitPush(message) {
    await this.ensure();
    await git(['add', '-A']);
    const st = await git(['status', '--porcelain']);
    if (!st.stdout.trim()) return { ok: true, committed: false };
    await git(['commit', '-m', message.slice(0, 300)]);
    const p = await git(['pull', '--rebase', '--autostash', remoteUrl(), 'main'], { allowFail: true });
    if (!p.ok) {
      await git(['rebase', '--abort'], { allowFail: true });
      return { ok: false, committed: true, error: 'rebase failed; will retry push next tick' };
    }
    const push = await git(['push', remoteUrl(), 'main'], { allowFail: true });
    if (!push.ok) return { ok: false, committed: true, error: (push.stderr || '').slice(0, 300) };
    return { ok: true, committed: true };
  },

  async diag() {
    const dot = path.join(WS, '.git');
    const out = { ws: WS, exists: fs.existsSync(WS), dotGit: fs.existsSync(dot), entries: [], dotEntries: [], revParse: null, isRepo: await this.isRepo() };
    try { out.entries = fs.readdirSync(WS).slice(0, 30); } catch {}
    try { out.dotEntries = fs.readdirSync(dot).slice(0, 20); } catch {}
    try { const r = await execFileP('git', ['rev-parse', '--is-inside-work-tree'], { cwd: WS, timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); out.revParse = { ok: true, out: String(r.stdout).trim(), err: String(r.stderr).trim() }; } catch (e) { out.revParse = { ok: false, out: String(e.stdout || '').trim(), err: String(e.stderr || e.message || '').trim().slice(0, 300) }; }
    try { const r = await execFileP('git', ['status', '--porcelain'], { cwd: WS, timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); out.status = { ok: true, lines: String(r.stdout || '').split('\n').filter(Boolean).slice(0, 20) }; } catch (e) { out.status = { ok: false, err: String(e.stderr || e.message || '').trim().slice(0, 300) }; }
    return out;
  },

  async log() {
    const r = await git(['log', '-3', '--oneline'], { allowFail: true });
    return r.ok ? r.stdout.trim() : '';
  },
};
