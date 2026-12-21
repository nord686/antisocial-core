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
  async ensure() {
    if (!fs.existsSync(WS) || !fs.existsSync(path.join(WS, '.git'))) {
      fs.mkdirSync(path.dirname(WS), { recursive: true });
      // clone into a temporary sibling to avoid execFile cwd issues, then move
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
      fs.rmSync(WS, { recursive: true, force: true });
      fs.renameSync(tmp, WS);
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

  async log() {
    const r = await git(['log', '-3', '--oneline'], { allowFail: true });
    return r.ok ? r.stdout.trim() : '';
  },
};
