import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

const execFileP = promisify(execFile);
const WS = config.workspaceDir;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// All state-repo mutations are serialized: init, ticks and self-learning can call concurrently.
let queue = Promise.resolve();
function exclusive(fn) {
  const p = queue.then(fn, fn);
  queue = p.then(() => {}, () => {});
  return p;
}

function remoteUrl() {
  if (!config.githubToken) throw new Error('GITHUB_TOKEN is not set');
  return `https://x-access-token:${config.githubToken}@github.com/${config.stateRepo}.git`;
}
function scrub(v) {
  return String(v || '').replace(config.githubToken || '__none__', '***').slice(0, 400);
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
    throw new Error(`git ${args[0]} failed: ${scrub(e.stderr || e.message)}`);
  }
}

async function isRepoUnlocked() {
  if (!fs.existsSync(WS)) return false;
  const r = await git(['rev-parse', '--is-inside-work-tree'], { allowFail: true, timeout: 20000 });
  return !!(r.ok && String(r.stdout).trim() === 'true');
}

async function cloneToTmp(tmp) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    fs.rmSync(tmp, { recursive: true, force: true });
    try {
      await execFileP('git', ['clone', '--depth', '1', remoteUrl(), tmp], {
        timeout: 120000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      return;
    } catch (e) {
      lastErr = e;
      fs.rmSync(tmp, { recursive: true, force: true });
      if (attempt < 2) await sleep(1500);
    }
  }
  throw new Error('git clone failed: ' + scrub(lastErr && (lastErr.stderr || lastErr.message)));
}

async function ensureUnlocked() {
  if (!(await isRepoUnlocked())) {
    fs.mkdirSync(path.dirname(WS), { recursive: true });
    const tmp = WS + '.clone';
    await cloneToTmp(tmp);
    if (!fs.existsSync(WS)) {
      fs.renameSync(tmp, WS);
    } else {
      // State directory may be a mount/volume without .git. Keep local files and restore .git
      // (plus any tracked files missing locally) from a fresh clone.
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
  await git(['remote', 'set-url', 'origin', `https://github.com/${config.stateRepo}.git`], { allowFail: true });
}

async function fetchMain() { return git(['fetch', remoteUrl(), 'main'], { allowFail: true }); }

// Abort any leftover in-progress rebase/merge from a crashed or conflicting sync.
async function clearStuckMerge() {
  try {
    const gd = path.join(WS, '.git');
    if (fs.existsSync(path.join(gd, 'rebase-merge')) || fs.existsSync(path.join(gd, 'rebase-apply'))) await git(['rebase', '--abort'], { allowFail: true });
    if (fs.existsSync(path.join(gd, 'MERGE_HEAD'))) await git(['merge', '--abort'], { allowFail: true });
  } catch {}
}

// Conflict markers must never be committed. Heal any tracked file containing them by taking the
// remote version (FETCH_HEAD); if the remote copy is itself broken, fall back to HEAD.
async function healConflictMarkers() {
  const st = await git(['status', '--porcelain'], { allowFail: true });
  if (!st.ok) return [];
  const files = String(st.stdout || '').split('\n').map((l) => l.slice(3).trim()).filter(Boolean);
  const hurt = [];
  for (const f of files) {
    try {
      const p = path.join(WS, f);
      if (!fs.existsSync(p) || fs.statSync(p).size > 2_000_000) continue;
      const body = fs.readFileSync(p, 'utf8');
      if (/^<<<<<<< /m.test(body) || /^>>>>>>> /m.test(body)) hurt.push(f);
    } catch {}
  }
  if (!hurt.length) return [];
  await fetchMain();
  for (const f of hurt) {
    await git(['checkout', 'FETCH_HEAD', '--', f], { allowFail: true });
    try {
      const body = fs.readFileSync(path.join(WS, f), 'utf8');
      if (/^<<<<<<< /m.test(body) || /^>>>>>>> /m.test(body)) await git(['checkout', 'HEAD', '--', f], { allowFail: true });
    } catch {}
  }
  return hurt;
}

// Remote is authoritative for conflicting hunks: merge with -X theirs so a concurrent state-repo
// write can never leave conflict markers in a shared JSON file.
async function mergeRemoteMain() {
  const r = await git(['pull', '--no-rebase', '--no-edit', '-X', 'theirs', remoteUrl(), 'main'], { allowFail: true });
  if (!r.ok) {
    await git(['merge', '--abort'], { allowFail: true });
    await git(['rebase', '--abort'], { allowFail: true });
  }
  return r;
}

async function pullUnlocked() {
  await ensureUnlocked();
  await clearStuckMerge();
  await healConflictMarkers();
  // Keep any uncommitted state (needs, limits, learning files) as a local commit before syncing,
  // so a failed/conflicted merge can never silently drop it.
  try {
    const st = await git(['status', '--porcelain'], { allowFail: true });
    if (st.ok && String(st.stdout || '').trim()) {
      await git(['add', '-A'], { allowFail: true });
      await git(['commit', '-m', `state: local snapshot before pull ${new Date().toISOString()}`], { allowFail: true });
    }
  } catch {}
  const r = await mergeRemoteMain();
  if (!r.ok) return { ok: false, error: 'merge failed; local state preserved: ' + scrub(r.stderr).slice(0, 240) };
  await healConflictMarkers();
  return { ok: true };
}

async function commitPushUnlocked(message) {
  await ensureUnlocked();
  await clearStuckMerge();
  await healConflictMarkers();
  await git(['add', '-A']);
  const st = await git(['status', '--porcelain']);
  if (!st.stdout.trim()) return { ok: true, committed: false };
  await git(['commit', '-m', String(message || 'remote update').slice(0, 300)]);
  const p = await mergeRemoteMain();
  if (!p.ok) return { ok: false, committed: true, error: 'merge failed; will retry push next tick' };
  await healConflictMarkers();
  const st2 = await git(['status', '--porcelain'], { allowFail: true });
  if (st2.ok && String(st2.stdout || '').trim()) {
    await git(['add', '-A'], { allowFail: true });
    await git(['commit', '-m', 'state: heal after merge'], { allowFail: true });
  }
  const push = await git(['push', remoteUrl(), 'main'], { allowFail: true });
  if (!push.ok) return { ok: false, committed: true, error: scrub(push.stderr).slice(0, 300) };
  return { ok: true, committed: true };
}

export const gitState = {
  async ensure() { return exclusive(ensureUnlocked); },
  async pull() { return exclusive(pullUnlocked); },
  async commitPush(message) { return exclusive(() => commitPushUnlocked(message)); },
  async diag() {
    return exclusive(async () => {
      const dot = path.join(WS, '.git');
      const out = { ws: WS, exists: fs.existsSync(WS), dotGit: fs.existsSync(dot), entries: [], dotEntries: [], revParse: null, isRepo: await isRepoUnlocked() };
      try { out.entries = fs.readdirSync(WS).slice(0, 30); } catch {}
      try { out.dotEntries = fs.readdirSync(dot).slice(0, 20); } catch {}
      try { const r = await execFileP('git', ['rev-parse', '--is-inside-work-tree'], { cwd: WS, timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); out.revParse = { ok: true, out: String(r.stdout).trim(), err: String(r.stderr).trim() }; } catch (e) { out.revParse = { ok: false, out: String(e.stdout || '').trim(), err: scrub(e.stderr || e.message).slice(0, 300) }; }
      try { const r = await execFileP('git', ['status', '--porcelain'], { cwd: WS, timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); out.status = { ok: true, lines: String(r.stdout || '').split('\n').filter(Boolean).slice(0, 20) }; } catch (e) { out.status = { ok: false, err: scrub(e.stderr || e.message).slice(0, 300) }; }
      return out;
    });
  },
  async log() {
    return exclusive(async () => {
      const r = await git(['log', '-3', '--oneline'], { allowFail: true });
      return r.ok ? r.stdout.trim() : '';
    });
  },
};
