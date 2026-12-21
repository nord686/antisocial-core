import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { config } from './config.mjs';
import { kvGet } from './workerapi.mjs';

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-background-networking',
  '--no-first-run',
  '--mute-audio',
  '--disable-software-rasterizer',
  '--disable-features=Translate',
];

const SITE_COOKIES = {
  instagram: ['instagram.com'],
  gmail: ['google.com'],
  google: ['google.com'],
  flickr: ['flickr.com'],
  pinterest: ['pinterest.com'],
  reddit: ['reddit.com'],
  substack: ['substack.com'],
  threads: ['threads.com', 'threads.net'],
  behance: ['behance.net'],
};

function cookieDir() {
  const dir = path.join(config.secretsDir, 'cookies');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function cookieFile(domain) {
  return path.join(cookieDir(), domain.replace(/[^a-z0-9.-]/gi, '_') + '.json');
}

export function saveCookieFile(domain, raw) {
  const file = cookieFile(domain);
  fs.writeFileSync(file, typeof raw === 'string' ? raw : JSON.stringify(raw), { mode: 0o600 });
  return file;
}

export async function loadCookies(domain) {
  const file = cookieFile(domain);
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!raw) {
    const fromKv = await kvGet('cookie:' + domain);
    if (fromKv) {
      try { raw = JSON.parse(fromKv); saveCookieFile(domain, fromKv); } catch {}
    }
  }
  if (!raw) return [];
  return normalizeCookies(raw);
}

function normalizeCookies(raw) {
  let arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.cookies) ? raw.cookies : []);
  const out = [];
  for (const c of arr) {
    if (!c || !c.name || c.value === undefined || c.value === null) continue;
    const domain = c.domain || c.host || '';
    if (!domain) continue;
    let expires = c.expires ?? c.expirationDate ?? -1;
    if (c.session) expires = -1;
    if (typeof expires !== 'number' || Number.isNaN(expires)) expires = -1;
    if (expires > 1e12) expires = Math.floor(expires / 1000); // ms -> s
    const ck = {
      name: String(c.name),
      value: String(c.value),
      domain: String(domain),
      path: c.path || '/',
      expires: expires > 0 ? Math.floor(expires) : -1,
      httpOnly: !!c.httpOnly,
      secure: c.secure === undefined ? true : !!c.secure,
    };
    if (c.sameSite) {
      const s = String(c.sameSite).toLowerCase();
      if (s === 'strict') ck.sameSite = 'Strict';
      else if (s === 'none' || s === 'no_restriction') ck.sameSite = 'None';
      else ck.sameSite = 'Lax';
    }
    if (ck.sameSite === 'None' && !ck.secure) ck.secure = true;
    out.push(ck);
  }
  return out;
}

export async function withBrowser(fn) {
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
  try {
    return await fn(browser);
  } finally {
    try { await browser.close(); } catch {}
  }
}

async function newPage(browser, { site, locale = 'en-US' } = {}) {
  const cookies = [];
  if (site) {
    for (const d of SITE_COOKIES[site] || []) {
      cookies.push(...(await loadCookies(d)));
    }
  }
  const context = await browser.newContext({
    locale,
    timezoneId: config.tz,
    viewport: { width: 1366, height: 900 },
    cookies,
    userAgent: process.env.BROWSER_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  await context.addInitScript(() => {
    try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}
  });
  const page = await context.newPage();
  return { context, page, cookieCount: cookies.length };
}

export async function fetchPage(browser, url, { maxChars = 7000, timeout = 45000, waitMs = 1500 } = {}) {
  const { context, page } = await newPage(browser);
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    if (waitMs) await page.waitForTimeout(waitMs);
    const finalUrl = page.url();
    const title = await page.title().catch(() => '');
    const text = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    return {
      ok: true,
      status: resp ? resp.status() : null,
      url: finalUrl,
      title,
      text: String(text || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, maxChars),
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 300) };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function searchWeb(browser, query, limit = 6) {
  const { context, page } = await newPage(browser, { locale: 'en-US' });
  try {
    await page.goto('https://www.bing.com/search?q=' + encodeURIComponent(query) + '&setlang=en&cc=US', {
      waitUntil: 'domcontentloaded', timeout: 45000,
    });
    await page.waitForTimeout(1800);
    const results = await page.evaluate(() => {
      const out = [];
      for (const li of document.querySelectorAll('#b_results > li.b_algo')) {
        const a = li.querySelector('h2 a');
        if (!a) continue;
        const sn = li.querySelector('.b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4, .b_snippet');
        out.push({
          title: (a.innerText || '').trim(),
          url: a.href,
          snippet: sn ? (sn.innerText || '').trim() : '',
        });
      }
      return out;
    });
    return { ok: true, query, results: results.slice(0, limit) };
  } catch (e) {
    return { ok: false, query, error: String(e.message || e).slice(0, 300), results: [] };
  } finally {
    await context.close().catch(() => {});
  }
}

function looksLoggedOut(url, text) {
  const u = String(url || '').toLowerCase();
  const t = String(text || '').toLowerCase();
  if (u.includes('accounts.google.com') || u.includes('/login') || u.includes('/challenge')) return true;
  return /(?:sign in|giriş yap|войти|log in|login to continue|confirm you.re human|verify it.s you)/.test(t);
}

export async function scanGmail(browser) {
  const { context, page, cookieCount } = await newPage(browser, { site: 'gmail' });
  try {
    const resp = await page.goto('https://mail.google.com/mail/u/0/#inbox', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(9000);
    const url = page.url();
    const title = await page.title().catch(() => '');
    let text = '';
    try {
      text = await page.evaluate(() => {
        const main = document.querySelector('div[role="main"]');
        return (main || document.body) ? (main || document.body).innerText : '';
      });
    } catch {}
    text = String(text || '').replace(/\n{3,}/g, '\n\n').trim();
    const loggedOut = looksLoggedOut(url, text.slice(0, 2000)) || cookieCount === 0;
    return { ok: !loggedOut, loggedOut, status: resp ? resp.status() : null, url, title, cookieCount, text: text.slice(0, 9000) };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 300), cookieCount };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function scanInstagram(browser, { light = false } = {}) {
  const { context, page, cookieCount } = await newPage(browser, { site: 'instagram' });
  try {
    const parts = [];
    const pages = light ? [['home', 'https://www.instagram.com/']] : [
      ['home', 'https://www.instagram.com/'],
      ['activity', 'https://www.instagram.com/accounts/activity/'],
      ['direct', 'https://www.instagram.com/direct/inbox/'],
    ];
    let loggedOut = false;
    let challenge = false;
    for (const [name, url] of pages) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 50000 });
        await page.waitForTimeout(5000);
        const finalUrl = page.url();
        const text = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
        const clean = String(text || '').replace(/\n{3,}/g, '\n\n').trim();
        if (looksLoggedOut(finalUrl, clean.slice(0, 1500))) { loggedOut = true; break; }
        if (/challenge|checkpoint|suspend|restrict/i.test(finalUrl) || /(?:we.ve detected|unusual activity|confirm your identity|try again later)/i.test(clean.slice(0, 1500))) {
          challenge = true;
        }
        parts.push(`## ${name} (${finalUrl})\n${clean.slice(0, name === 'home' ? 3000 : 4000)}`);
        if (challenge) break;
      } catch (e) {
        parts.push(`## ${name}\nERROR ${String(e.message || e).slice(0, 200)}`);
      }
    }
    return {
      ok: !loggedOut && !challenge,
      loggedOut,
      challenge,
      cookieCount,
      url: page.url(),
      text: parts.join('\n\n').slice(0, 10000),
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 300), cookieCount };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function sendGmail(browser, { to, subject, body }) {
  if (!to || !subject || !body) return { ok: false, error: 'to, subject and body are required' };
  const { context, page, cookieCount } = await newPage(browser, { site: 'gmail' });
  try {
    await page.goto('https://mail.google.com/mail/u/0/#inbox?compose=new', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(7000);
    if (looksLoggedOut(page.url(), '')) return { ok: false, error: 'gmail_logged_out', cookieCount };
    const toField = page.locator('textarea[name="to"], input[type="email"][aria-label*="Recipients"]').first();
    await toField.waitFor({ state: 'visible', timeout: 20000 });
    await toField.fill(to);
    await page.waitForTimeout(800);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(800);
    const subj = page.locator('input[name="subjectbox"]').first();
    await subj.fill(subject);
    await page.waitForTimeout(500);
    const bodyField = page.locator('div[role="textbox"][aria-label*="Message Body"], div[role="textbox"][g_editable="true"]').first();
    await bodyField.waitFor({ state: 'visible', timeout: 10000 });
    await bodyField.click();
    await bodyField.fill(body);
    await page.waitForTimeout(700);
    const send = page.locator('div[role="button"][data-tooltip*="Send"], div[role="button"][aria-label*="Send"]').first();
    await send.click({ timeout: 10000 });
    await page.waitForTimeout(3500);
    const text = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    const sent = /message sent|сообщение отправлено|mesaj gönderildi/i.test(text) || !(await page.locator('div[role="dialog"]').count());
    return { ok: sent, sent, cookieCount, note: sent ? 'compose closed / sent confirmation' : 'send not confirmed' };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 300), cookieCount };
  } finally {
    await context.close().catch(() => {});
  }
}
