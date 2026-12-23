// Self-hosted local LLM engine: downloads llama.cpp + a small GGUF and serves it on localhost.
// Runs either inside a LOCAL_ONLY=1 node service (dedicated local-model Render service) or as a
// child process of the core. No quotas, no API keys, no third-party inference calls.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { spawn, execFile } from 'node:child_process';

const RELEASE = process.env.LOCAL_LLAMA_RELEASE || 'b13654';
const BIN_URL = process.env.LOCAL_LLAMA_URL || `https://github.com/ggml-org/llama.cpp/releases/download/${RELEASE}/llama-${RELEASE}-bin-ubuntu-x64.tar.gz`;

export const LOCAL_MODELS = {
  'qwen3.8-27b': { repo: 'unsloth/Qwen3.8-27B-GGUF', file: 'Qwen3.8-27B-UD-IQ2_XS.gguf', sizeMB: 7813, label: 'Qwen3.8-27B-UD-IQ2_XS', family: 'qwen3' },
  'qwen3.5-9b': { repo: 'unsloth/Qwen3.5-9B-GGUF', file: 'Qwen3.5-9B-Q4_K_M.gguf', sizeMB: 5418, label: 'Qwen3.5-9B-Q4_K_M', family: 'qwen3' },
  'smollm2-135m': { repo: 'QuantFactory/SmolLM2-135M-Instruct-GGUF', file: 'SmolLM2-135M-Instruct.Q4_K_M.gguf', sizeMB: 105, label: 'SmolLM2-135M-Instruct', family: 'smollm2' },
  'smollm2-360m': { repo: 'QuantFactory/SmolLM2-360M-Instruct-GGUF', file: 'SmolLM2-360M-Instruct.Q4_K_M.gguf', sizeMB: 271, label: 'SmolLM2-360M-Instruct', family: 'smollm2' },
  'qwen2.5-0.5b': { repo: 'QuantFactory/Qwen2.5-0.5B-Instruct-GGUF', file: 'Qwen2.5-0.5B-Instruct.Q3_K_S.gguf', sizeMB: 338, label: 'Qwen2.5-0.5B-Instruct', family: 'qwen2' },
  'qwen2.5-coder-0.5b': { repo: 'unsloth/Qwen2.5-Coder-0.5B-Instruct-GGUF', file: 'Qwen2.5-Coder-0.5B-Instruct-Q2_K.gguf', sizeMB: 339, label: 'Qwen2.5-Coder-0.5B-Instruct', family: 'qwen2' },
  'qwen3-0.6b': { repo: 'unsloth/Qwen3-0.6B-GGUF', file: 'Qwen3-0.6B-Q2_K.gguf', sizeMB: 296, label: 'Qwen3-0.6B', family: 'qwen3' },
  'gemma-3-270m': { repo: 'ggml-org/gemma-3-270m-it-GGUF', file: 'gemma-3-270m-it-Q8_0.gguf', sizeMB: 292, label: 'Gemma-3-270M-IT', family: 'gemma3' },
  'lfm2-350m': { repo: 'LiquidAI/LFM2-350M-GGUF', file: 'LFM2-350M-Q4_K_M.gguf', sizeMB: 229, label: 'LFM2-350M', family: 'lfm2' },
};

let singleton = null;

function baseDir() {
  return process.env.LOCAL_LLM_DIR || path.join(os.tmpdir(), 'local-llm');
}
function modelUrl(key) {
  const m = LOCAL_MODELS[key];
  const base = process.env.LOCAL_HF_MIRROR || 'https://huggingface.co';
  return `${base}/${m.repo}/resolve/main/${m.file}`;
}

async function downloadFile(url, dest, minBytes = 0, label = '') {
  const tmp = dest + '.part';
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`download ${label || url.slice(0, 60)}: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length') || 0);
  if (total && minBytes && total < minBytes) throw new Error(`download ${label}: too small ${total}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  const size = fs.statSync(tmp).size;
  if (minBytes && size < minBytes) { fs.rmSync(tmp, { force: true }); throw new Error(`download ${label}: short ${size} < ${minBytes}`); }
  fs.renameSync(tmp, dest);
  return size;
}

function findFile(dir, name) {
  let out = null;
  const walk = (d) => {
    if (out) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === name) { out = p; return; }
    }
  };
  walk(dir);
  return out;
}

export function startLocalEngine({ model = process.env.LOCAL_MODEL || 'qwen3-0.6b', port = Number(process.env.LOCAL_PORT || 8081), ctx = Number(process.env.LOCAL_CTX || 1280), threads = Number(process.env.LOCAL_THREADS || 2) } = {}) {
  const dir = baseDir();
  const binDir = path.join(dir, 'bin');
  const modelsDir = path.join(dir, 'models');
  try { fs.mkdirSync(modelsDir, { recursive: true }); } catch {}
  const key = LOCAL_MODELS[model] ? model : 'smollm2-135m';
  const spec = LOCAL_MODELS[key];
  const state = {
    enabled: true, key, label: spec.label, model: key, port,
    phase: 'starting', ready: false, error: null, pid: null,
    binaryReady: false, modelBytes: 0, startedAt: new Date().toISOString(), readyAt: null,
    restarts: 0, lastError: null, logTail: '',
  };
  let child = null;
  let stopping = false;

  const log = (m) => { state.logTail = (state.logTail + '\n' + m).slice(-1500); };

  async function ensureBinary() {
    const existing = findFile(binDir, 'llama-server');
    if (existing) { state.binaryReady = true; return existing; }
    state.phase = 'downloading-llama';
    const tar = path.join(dir, `llama-${RELEASE}.tar.gz`);
    if (!fs.existsSync(tar) || fs.statSync(tar).size < 5 * 1024 * 1024) {
      const size = await downloadFile(BIN_URL, tar, 5 * 1024 * 1024, 'llama.cpp');
      log(`downloaded llama.cpp ${size} bytes`);
    }
    fs.mkdirSync(binDir, { recursive: true });
    await new Promise((resolve, reject) => {
      execFile('tar', ['-xzf', tar, '-C', binDir], { timeout: 120000 }, (err) => err ? reject(new Error('tar: ' + err.message)) : resolve());
    });
    const found = findFile(binDir, 'llama-server');
    if (!found) throw new Error('llama-server missing after extract');
    try { fs.chmodSync(found, 0o755); } catch {}
    state.binaryReady = true;
    return found;
  }

  async function ensureModel() {
    const dest = path.join(modelsDir, spec.file);
    const min = Math.floor(spec.sizeMB * 1024 * 1024 * 0.85);
    try { if (fs.existsSync(dest) && fs.statSync(dest).size >= min) { state.modelBytes = fs.statSync(dest).size; return dest; } } catch {}
    state.phase = 'downloading-model';
    const size = await downloadFile(modelUrl(key), dest, min, spec.file);
    state.modelBytes = size;
    log(`downloaded model ${spec.file} ${size} bytes`);
    return dest;
  }

  async function waitReady(ms = 240000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (!child || stopping) return false;
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(4000) });
        if (r.ok) {
          const j = await r.json().catch(() => ({}));
          if (j && j.status === 'ok') return true;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 1500));
    }
    return false;
  }

  let restartTimer = null;
  let launchGuard = false;
  function scheduleRestart(delay) {
    if (stopping || restartTimer || child) return;
    const d = Math.max(3000, Math.min(120000, delay || 8000));
    restartTimer = setTimeout(() => {
      restartTimer = null;
      launch().catch((e) => { state.error = String((e && e.message) || e).slice(0, 300); });
    }, d);
    if (restartTimer.unref) restartTimer.unref();
  }

  async function launch() {
    if (stopping || launchGuard || child) return;
    launchGuard = true;
    try {
      state.error = null;
      const bin = await ensureBinary();
      const modelPath = await ensureModel();
      if (stopping) return;
      state.phase = 'loading';
      const args = [
        '-m', modelPath, '--host', '127.0.0.1', '--port', String(port),
        '-c', String(ctx), '-t', String(threads), '--parallel', '1',
        '-b', String(Number(process.env.LOCAL_BATCH || 64)), '-ub', String(Number(process.env.LOCAL_UBATCH || 32)),
        '-ctk', String(process.env.LOCAL_KV_TYPE || 'q8_0'),
        '--no-warmup',
      ];
      const proc = spawn(bin, args, {
        cwd: path.dirname(bin),
        env: { ...process.env, LD_LIBRARY_PATH: path.dirname(bin) + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '') },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = proc;
      state.pid = proc.pid;
      state.ready = false;
      let loggedExit = false;
      const onData = (buf) => { log(String(buf).slice(0, 500)); };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', (e) => { log('spawn error ' + String(e.message || e).slice(0, 200)); });
      proc.on('exit', (code, sig) => {
        if (loggedExit) return; loggedExit = true;
        if (child === proc) child = null;
        state.ready = false; state.pid = null;
        log(`llama-server exit code=${code} sig=${sig}`);
        if (!stopping) {
          state.restarts++;
          state.phase = 'restarting';
          state.error = `exited ${code} ${sig || ''}`.trim();
          state.lastError = state.error;
          scheduleRestart(state.restarts <= 2 ? 6000 : Math.min(60000, 6000 * state.restarts));
        }
      });
      const ok = await waitReady();
      if (ok && child) {
        state.ready = true; state.phase = 'ready'; state.startedAt = new Date().toISOString(); state.readyAt = new Date().toISOString(); state.error = null;
        state.restarts = 0;
        log('model ready');
      } else if (!stopping) {
        state.ready = false;
        state.phase = 'restarting';
        state.error = state.error || 'model did not become ready in time';
        state.lastError = state.error;
        try { if (proc && proc.exitCode === null) proc.kill('SIGKILL'); } catch {}
      }
    } catch (e) {
      state.error = String((e && e.message) || e).slice(0, 400);
      state.lastError = state.error;
      state.ready = false;
      if (state.phase !== 'restarting') state.phase = 'error';
      if (!stopping) { state.restarts++; scheduleRestart(state.restarts <= 2 ? 8000 : Math.min(60000, 8000 * state.restarts)); }
    } finally {
      launchGuard = false;
    }
  }

  launch().catch((e) => { state.error = String((e && e.message) || e).slice(0, 300); });

  const handle = {
    state,
    status: () => ({ ...state, dir, modelLabel: spec.label }),
    stop: () => { stopping = true; try { if (child) child.kill('SIGTERM'); } catch {} },
  };
  singleton = handle;
  return handle;
}

export function ensureLocalEngine(opts = {}) {
  if (!singleton) startLocalEngine(opts);
  return singleton;
}
export function localEngineStatus() {
  return singleton ? singleton.status() : { enabled: false, ready: false, phase: 'off' };
}
