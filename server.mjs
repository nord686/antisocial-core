// Anti Social off-device core — probe stage.
// A tiny HTTP service whose purpose is to verify that a free Render instance
// (0.1 CPU / 512 MB) can host Node + a headless Chromium at all, and to measure
// real memory use under load before the autonomous loop is wired in.
import http from 'node:http';
import os from 'node:os';
import { chromium } from 'playwright';

const startedAt = Date.now();

function mem() {
  const m = process.memoryUsage();
  return {
    rssMB: Math.round(m.rss / 1048576),
    heapUsedMB: Math.round(m.heapUsed / 1048576),
    externalMB: Math.round(m.external / 1048576),
    systemFreeMB: Math.round(os.freemem() / 1048576),
    systemTotalMB: Math.round(os.totalmem() / 1048576),
  };
}

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function probePage(url, opts = {}) {
  const t0 = Date.now();
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
        '--no-first-run',
        '--single-process',
        '--no-zygote',
      ],
    });
    const context = await browser.newContext({
      locale: 'tr-TR',
      timezoneId: 'Europe/Istanbul',
      viewport: { width: 1366, height: 900 },
      userAgent: opts.userAgent,
    });
    const page = await context.newPage();
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: opts.timeout || 45000 });
    const title = await page.title();
    const text = await page.evaluate(() => document.body ? document.body.innerText.slice(0, 300) : '');
    return {
      ok: true,
      url,
      status: resp ? resp.status() : null,
      title,
      textSample: text,
      ms: Date.now() - t0,
      mem: mem(),
    };
  } catch (e) {
    return { ok: false, url, error: String(e && e.message || e).slice(0, 500), ms: Date.now() - t0, mem: mem() };
  } finally {
    try { if (browser) await browser.close(); } catch {}
  }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/health') {
      return json(res, 200, { ok: true, service: 'antisocial-core', stage: 'probe', uptimeSec: Math.round((Date.now() - startedAt) / 1000), mem: mem() });
    }
    if (u.pathname === '/probe') {
      const target = u.searchParams.get('url') || 'https://example.com/';
      const result = await probePage(target);
      return json(res, result.ok ? 200 : 500, result);
    }
    if (u.pathname === '/') {
      return json(res, 200, { ok: true, service: 'antisocial-core', endpoints: ['/health', '/probe?url='] });
    }
    return json(res, 404, { ok: false, error: 'not_found' });
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e && e.message || e) });
  }
});

const port = Number(process.env.PORT || 10000);
server.listen(port, '0.0.0.0', () => {
  console.log(`antisocial-core probe listening on ${port}`);
});
