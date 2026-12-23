// Standalone lightweight entry for LOCAL_ONLY model nodes (no Playwright / state imports, minimal RAM).
import http from 'node:http';
import { startLocalEngine, localEngineStatus } from './lib/localengine.mjs';

const port = Number(process.env.PORT || 10000);
const secret = process.env.CORE_SECRET || '';
const model = process.env.LOCAL_MODEL || 'qwen3-0.6b';
const engine = startLocalEngine({
  model,
  port: Number(process.env.LOCAL_PORT || 8081),
  ctx: Number(process.env.LOCAL_CTX || 1280),
  threads: Number(process.env.LOCAL_THREADS || 2),
});

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/health' || u.pathname === '/local/info' || u.pathname === '/') {
      return json(res, 200, { ok: true, service: 'antisocial-local-model', mode: 'local-only', ...localEngineStatus() });
    }
    if (req.method === 'POST' && (u.pathname === '/local/v1/chat/completions' || u.pathname === '/v1/chat/completions')) {
      if (secret && req.headers.authorization !== `Bearer ${secret}`) return json(res, 401, { ok: false, error: 'unauthorized' });
      const bodyText = await readBody(req);
      const st = localEngineStatus();
      if (!st.ready) return json(res, 503, { ok: false, error: 'model_not_ready', phase: st.phase, model: st.model });
      let payload = {};
      try { payload = bodyText ? JSON.parse(bodyText) : {}; } catch { return json(res, 400, { ok: false, error: 'bad_json' }); }
      payload.stream = false;
      const r = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Number(process.env.LOCAL_REQUEST_TIMEOUT_MS || 180000)),
      });
      const text = await r.text();
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json; charset=utf-8' });
      return res.end(text);
    }
    return json(res, 404, { ok: false, error: 'not_found' });
  } catch (e) {
    console.error('local-node error', e.message);
    return json(res, 500, { ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
});
server.listen(port, '0.0.0.0', () => console.log(`antisocial local-only model node on ${port}: ${model}`));
void engine;
