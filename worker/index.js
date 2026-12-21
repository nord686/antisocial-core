// Cloudflare Worker for Anti Social off-device core: keep-alive, 5-minute tick dispatch, heartbeat + KV.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const auth = request.headers.get('authorization') || '';
    const isCore = auth === `Bearer ${env.CORE_KEY}`;
    if (url.pathname === '/health') return Response.json({ ok: true, service: 'antisocial-autopilot' });
    if (url.pathname === '/heartbeat') {
      if (request.method === 'POST') {
        if (request.headers.get('x-sync-key') !== env.SYNC_KEY) return new Response('forbidden', { status: 403 });
        await env.KV.put('heartbeat', String(Date.now()), { expirationTtl: 7200 });
        return Response.json({ ok: true });
      }
      if (!isCore) return new Response('forbidden', { status: 403 });
      const ts = await env.KV.get('heartbeat');
      return Response.json({ ts: ts ? Number(ts) : null });
    }
    if (url.pathname.startsWith('/kv/')) {
      if (!isCore) return new Response('forbidden', { status: 403 });
      const key = decodeURIComponent(url.pathname.slice(4));
      if (!key || key.length > 200) return new Response('bad key', { status: 400 });
      if (request.method === 'PUT') {
        const body = await request.text();
        if (body.length > 2 * 1024 * 1024) return new Response('too large', { status: 413 });
        await env.KV.put(key, body);
        return Response.json({ ok: true, key });
      }
      if (request.method === 'GET') {
        const v = await env.KV.get(key);
        if (v === null) return new Response('not found', { status: 404 });
        return new Response(v, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      if (request.method === 'DELETE') { await env.KV.delete(key); return Response.json({ ok: true }); }
    }
    if (url.pathname === '/status') {
      if (!isCore) return new Response('forbidden', { status: 403 });
      const hb = await env.KV.get('heartbeat');
      const last = await env.KV.get('lastCron');
      const dispatch = await env.KV.get('lastTickDispatch');
      return Response.json({
        heartbeat: hb ? Number(hb) : null,
        lastCron: last ? Number(last) : null,
        lastTickDispatch: dispatch || null,
      });
    }
    return new Response('not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    if (!env.CORE_URL) return;
    const now = Date.now();
    await env.KV.put('lastCron', String(now), { expirationTtl: 86400 * 7 });
    try {
      const r = await fetch(env.CORE_URL + '/tick', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.CORE_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'cron', force: false }),
        signal: AbortSignal.timeout(28000),
      });
      await env.KV.put('lastTickDispatch', `${now}:${r.status}`, { expirationTtl: 86400 * 7 });
    } catch (e) {
      await env.KV.put('lastTickDispatch', `${now}:err:${String(e && e.message || e).slice(0, 160)}`, { expirationTtl: 86400 * 7 });
    }
  },
};
