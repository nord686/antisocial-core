// Diagnostics: which login-bound sites accept the exported cookies from the server, and outbound port reachability.
import net from 'node:net';
import { withBrowser, newPage } from './browser.mjs';

const SITES = {
  instagram: { domains: ['instagram.com'], url: 'https://www.instagram.com/', okText: /(messages|notifications|create|explore)/i, loginText: /(log in|sign up|sign in|login|create new account)/i },
  gmail: { domains: ['google.com'], url: 'https://mail.google.com/mail/u/0/#inbox', okText: /(inbox|compose)/i, loginText: /(sign in|to continue to gmail)/i },
  flickr: { domains: ['flickr.com'], url: 'https://www.flickr.com/me', okText: /(you|photostream|faves|albums)/i, loginText: /(sign in|log in|join flickr)/i },
  pinterest: { domains: ['pinterest.com'], url: 'https://www.pinterest.com/', okText: /(home|pins|boards)/i, loginText: /(log in|sign up|sign in)/i },
  reddit: { domains: ['reddit.com'], url: 'https://www.reddit.com/', okText: /(create post|log out|my profile)/i, loginText: /(log in|sign up)/i },
  substack: { domains: ['substack.com'], url: 'https://substack.com/home', okText: /(inbox|write|dashboard|notes)/i, loginText: /(sign in|log in|start writing)/i },
  behance: { domains: ['behance.net'], url: 'https://www.behance.net/', okText: /(your projects|log out|profile)/i, loginText: /(sign in|log in|sign up)/i },
  threads: { domains: ['threads.com', 'threads.net'], url: 'https://www.threads.com/', okText: /(threads|followers|create)/i, loginText: /(log in|sign in|join threads)/i },
};

function tcp(host, port, timeout = 8000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.createConnection({ host, port });
    let done = false;
    const finish = (ok, err) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve({ host, port, ok, ms: Date.now() - t0, err: err ? String(err).slice(0, 120) : undefined }); };
    s.setTimeout(timeout, () => finish(false, 'timeout'));
    s.once('connect', () => finish(true));
    s.once('error', (e) => finish(false, e.code || e.message));
  });
}

export async function probeNet() {
  const tests = [
    ['smtp.gmail.com', 465], ['smtp.gmail.com', 587], ['imap.gmail.com', 993],
    ['smtp.mail.me.com', 587], ['api.github.com', 443],
  ];
  const out = [];
  for (const [h, p] of tests) out.push(await tcp(h, p));
  return out;
}

async function checkOne(browser, site, useCookies) {
  const cfg = SITES[site];
  const { context, page, cookieCount } = await newPage(browser, { site });
  const cookies = new Array(cookieCount || 0);
  try {
    const resp = await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(7000);
    const url = page.url();
    const title = await page.title().catch(() => '');
    const text = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    const clean = String(text || '').replace(/\n{3,}/g, '\n\n').trim();
    const loginWall = cfg.loginText.test(clean.slice(0, 600)) || /\/login|accounts\.google\.com|auth/i.test(url);
    return {
      ok: !loginWall, site, useCookies, status: resp ? resp.status() : null, url, title, cookieCount,
      textLen: clean.length, loginWall,
      snippet: clean.slice(0, 400),
    };
  } catch (e) {
    return { ok: false, site, useCookies, error: String(e.message || e).slice(0, 250), snippet: '', cookieCount };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function probeSites({ cookies = true, sites = Object.keys(SITES) } = {}) {
  const results = [];
  await withBrowser(async (browser) => {
    for (const site of sites) {
      if (!SITES[site]) continue;
      results.push(await checkOne(browser, site, cookies));
    }
  });
  return results;
}

export async function probeGoogleLogin() {
  // Does Google show a login form or an automation block? Uses the real account email only.
  const email = process.env.GMAIL_ACCOUNT || 'street.camera.action@gmail.com';
  let out = null;
  await withBrowser(async (browser) => {
    const context = await browser.newContext({ locale: 'en-US', timezoneId: 'Europe/Istanbul', viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto('https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmail.google.com&hl=en', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(3000);
      const firstTitle = await page.title();
      const firstText = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
      const input = page.locator('input[type="email"], input[name="identifier"], input[type="text"]').first();
      let afterEmail = '';
      let afterTitle = '';
      let afterUrl = page.url();
      if (await input.count()) {
        await input.fill(email);
        await page.keyboard.press('Enter');
        await page.waitForTimeout(5000);
        afterUrl = page.url();
        afterTitle = await page.title().catch(() => '');
        afterEmail = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
      }
      out = {
        firstTitle, firstSnippet: String(firstText).replace(/\n{3,}/g, '\n').slice(0, 500),
        afterUrl, afterTitle, afterSnippet: String(afterEmail).replace(/\n{3,}/g, '\n').slice(0, 900),
        hasPasswordField: await page.locator('input[type="password"]').count(),
        blocked: /(not secure|can't sign you in|couldn't sign you in|browser or app may not be secure)/i.test(String(firstText) + String(afterEmail)),
      };
    } catch (e) {
      out = { error: String(e.message || e).slice(0, 300) };
    } finally {
      await context.close().catch(() => {});
    }
  });
  return out;
}

export async function probeBrowserEnv() {
  // Basic environment signals a site would see from the server's Chromium.
  let out = null;
  await withBrowser(async (browser) => {
    const context = await browser.newContext({ locale: 'en-US', timezoneId: 'Europe/Istanbul', viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto('https://httpbin.org/ip', { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {});
      await page.waitForTimeout(1200);
      const ipText = (await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '')).slice(0, 200);
      const js = await page.evaluate(() => ({
        ua: navigator.userAgent, lang: navigator.language, langs: navigator.languages,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone, webdriver: navigator.webdriver,
        plugins: navigator.plugins ? navigator.plugins.length : -1, hw: navigator.hardwareConcurrency, mem: navigator.deviceMemory,
        screen: `${screen.width}x${screen.height}`, dpr: devicePixelRatio,
      })).catch(() => null);
      out = { ip: ipText, js };
    } catch (e) { out = { error: String(e.message || e).slice(0, 300) }; }
    finally { await context.close().catch(() => {}); }
  });
  return out;
}

export async function probeUrls({ site = 'instagram', urls = [], waitMs = 6000, textLimit = 1400 } = {}) {
  return withBrowser(async (browser) => {
    const out = [];
    for (const url of (urls || []).slice(0, 6)) {
      const { context, page } = await newPage(browser, { site });
      try {
        const resp = await page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForTimeout(waitMs);
        const info = await page.evaluate((lim) => {
          const txt = (document.body && document.body.innerText || '').replace(/\n{2,}/g, '\n').trim();
          const links = [...document.querySelectorAll('a[href]')].slice(0, 120)
            .map((a) => ({ t: (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60), h: (a.getAttribute('href') || '').slice(0, 120) }))
            .filter((l) => l.t || l.h).slice(0, 35);
          const buttons = [...document.querySelectorAll('button, div[role="button"], input[type="submit"]')].slice(0, 60)
            .map((b) => (b.innerText || b.getAttribute('aria-label') || b.value || '').replace(/\s+/g, ' ').trim().slice(0, 50)).filter(Boolean).slice(0, 30);
          const inputs = [...document.querySelectorAll('input, textarea, [contenteditable="true"]')].slice(0, 20)
            .map((i) => ({ tag: i.tagName, type: i.getAttribute('type'), name: i.getAttribute('name'), aria: (i.getAttribute('aria-label') || '').slice(0, 60), ph: (i.getAttribute('placeholder') || '').slice(0, 60) }));
          const ariaLikes = [...document.querySelectorAll('[aria-label]')].filter((el) => /like|unlike/i.test(el.getAttribute('aria-label') || '')).slice(0, 10)
            .map((el) => ({ tag: el.tagName, aria: el.getAttribute('aria-label'), role: el.getAttribute('role'), parent: el.parentElement ? el.parentElement.tagName + '/' + (el.parentElement.getAttribute('role') || '') : '' }));
          const postLinks = [...new Set([...document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')].map((a) => { const m = (a.getAttribute('href') || '').match(/\/(?:p|reel)\/([A-Za-z0-9_-]+)/); return m ? m[1] : null; }).filter(Boolean))].slice(0, 8);
          return { url: location.href, title: document.title, text: txt.slice(0, lim), textLen: txt.length, links, buttons, inputs, ariaLikes, postLinks };
        }, textLimit);
        out.push({ status: resp ? resp.status() : null, ...info });
      } catch (e) {
        out.push({ url, error: String(e.message || e).slice(0, 200) });
      } finally {
        await context.close().catch(() => {});
      }
    }
    return out;
  });
}
