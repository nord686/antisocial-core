import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { config } from './config.mjs';
import { kvGet, kvPut } from './workerapi.mjs';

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
  '--disable-features=Translate,AutomationControlled',
  '--disable-blink-features=AutomationControlled',
  '--renderer-process-limit=2',
  '--disable-background-timer-throttling',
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
  medium: ['medium.com'],
  cara: ['cara.app'],
  youtube: ['youtube.com', 'google.com'],
  '500px': ['500px.com'],
  x: ['x.com', 'twitter.com'],
  linkedin: ['linkedin.com'],
  facebook: ['facebook.com'],
  saatchi: ['saatchiart.com', 'saatchiart.com'],
  generic: [],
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

export function storageFile(site) {
  return path.join(config.secretsDir, 'state-' + String(site).replace(/[^a-z0-9.-]/gi, '_') + '.json');
}

export async function loadStorageState(site) {
  if (!site) return null;
  try { return JSON.parse(fs.readFileSync(storageFile(site), 'utf8')); } catch {}
  try {
    const v = await kvGet('state:' + site);
    if (v) {
      fs.writeFileSync(storageFile(site), v, { mode: 0o600 });
      try { return JSON.parse(v); } catch {}
    }
  } catch {}
  return null;
}

export async function persistStorageState(context, site) {
  try {
    const st = await context.storageState();
    const json = JSON.stringify(st);
    fs.writeFileSync(storageFile(site), json, { mode: 0o600 });
    let kv = false;
    try { kv = !!(await kvPut('state:' + site, json)); } catch {}
    return { ok: true, bytes: json.length, origins: (st.origins || []).length, cookies: (st.cookies || []).length, kv };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  }
}

export async function clearSiteState(site) {
  if (!site) return;
  try { fs.rmSync(storageFile(site), { force: true }); } catch {}
  try { await kvPut('state:' + site, ''); } catch {}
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

let browserChain = Promise.resolve();
let assetMode = 'block';

export function withBrowser(fn, opts = {}) {
  const run = browserChain.then(() => runBrowser(fn, opts));
  browserChain = run.then(() => {}, () => {});
  return run;
}

async function runBrowser(fn, { assets = 'block' } = {}) {
  assetMode = assets;
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
  try {
    return await fn(browser);
  } finally {
    assetMode = 'block';
    try { await browser.close(); } catch {}
    try { if (typeof global.gc === 'function') global.gc(); } catch {}
  }
}

let persistent = null;
export async function persistentStart({ site = 'generic', assets = 'allow', userAgent = '' } = {}) {
  await persistentClose(false);
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
  const prev = assetMode;
  assetMode = assets === 'allow' ? 'allow' : 'block';
  let context, page, cookieCount = 0;
  try {
    const r = await newPage(browser, { site, userAgent });
    context = r.context; page = r.page; cookieCount = r.cookieCount;
  } finally { assetMode = prev; }
  persistent = { browser, context, page, site, cookieCount };
  return { ok: true, site, cookieCount };
}
export function persistentGet() { return persistent; }
export async function persistentClose(persist = true) {
  if (!persistent) return { ok: true, closed: false };
  const ps = persistent; persistent = null;
  if (persist && ps.site) { try { await persistStorageState(ps.context, ps.site); } catch {} }
  try { await ps.context.close(); } catch {}
  try { await ps.browser.close(); } catch {}
  try { if (typeof global.gc === 'function') global.gc(); } catch {}
  return { ok: true, closed: true };
}

export async function newPage(browser, { site, locale = 'en-US', userAgent = '' } = {}) {
  const cookies = [];
  if (site) {
    for (const d of SITE_COOKIES[site] || []) {
      cookies.push(...(await loadCookies(d)));
    }
  }
  const storageState = site ? await loadStorageState(site) : null;
  const opts = {
    locale,
    timezoneId: config.tz,
    viewport: { width: 1024, height: 768 },
    userAgent: userAgent || process.env.BROWSER_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  };
  if (storageState && Array.isArray(storageState.origins)) opts.storageState = storageState;
  else opts.cookies = cookies;
  const context = await browser.newContext(opts);
  if (storageState && cookies.length && !(Array.isArray(storageState.cookies) && storageState.cookies.length)) {
    try { await context.addCookies(cookies.map(({ partitionKey, ...c }) => c)); } catch {}
  }
  await context.addInitScript(() => {
    try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}
  });
  const mode = assetMode;
  if (mode === 'block') {
    try {
      await context.route('**/*', (route) => {
        const rt = route.request().resourceType();
        if (rt === 'image' || rt === 'media' || rt === 'font') return route.abort().catch(() => {});
        return route.continue().catch(() => {});
      });
    } catch {}
  }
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
    await page.waitForTimeout(300);
    await page.keyboard.insertText(body).catch(() => {});
    await page.waitForTimeout(700);
    let enteredBody = '';
    try { enteredBody = (await bodyField.innerText()).trim(); } catch {}
    if (!enteredBody) {
      await page.evaluate((text) => {
        const el = document.activeElement;
        if (el && el.isContentEditable) { el.focus(); document.execCommand('insertText', false, text); }
      }, body).catch(() => {});
      await page.waitForTimeout(600);
      try { enteredBody = (await bodyField.innerText()).trim(); } catch {}
    }
    if (!enteredBody || enteredBody.length < Math.min(20, String(body).trim().length)) {
      return { ok: false, error: 'gmail_body_empty_abort', cookieCount, bodyLen: enteredBody.length };
    }
    const send = page.locator('div[role="button"][data-tooltip*="Send"], div[role="button"][aria-label*="Send"]').first();
    await send.click({ timeout: 10000 });
    await page.waitForTimeout(3500);
    const text = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    const sent = /message sent|сообщение отправлено|mesaj gönderildi/i.test(text) || !(await page.locator('div[role="dialog"]').count());
    return { ok: sent, sent, cookieCount, bodyLen: enteredBody.length, note: sent ? 'compose closed / sent confirmation' : 'send not confirmed' };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 300), cookieCount };
  } finally {
    await context.close().catch(() => {});
  }
}


// Diagnostics: try a search engine and return the first visible external links.
export async function searchDebug(browser, engine, query) {
  const q = encodeURIComponent(query);
  const map = {
    bing: `https://www.bing.com/search?q=${q}&setlang=en&cc=US&mkt=en-US`,
    'bing-html': `https://www.bing.com/search?q=${q}&format=rss&setlang=en&cc=US`,
    'ddg-lite': `https://lite.duckduckgo.com/lite/?q=${q}`,
    'ddg-html': `https://html.duckduckgo.com/html/?q=${q}`,
    brave: `https://search.brave.com/search?q=${q}`,
    startpage: `https://www.startpage.com/sp/search?query=${q}`,
    google: `https://www.google.com/search?q=${q}&hl=en&num=10`,
    yandex: `https://yandex.com/search/?text=${q}&lr=10393`,
    mojeek: `https://www.mojeek.com/search?q=${q}`,
    ecosia: `https://www.ecosia.org/search?q=${q}`,
    qwant: `https://www.qwant.com/?q=${q}&t=web`,
    searx: `https://searx.be/search?q=${q}`,
  };
  const url = map[engine];
  if (!url) return { ok: false, error: 'unknown engine' };
  const { context, page } = await newPage(browser, { locale: 'en-US' });
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(engine.startsWith('bing') ? 2500 : 5000);
    const title = await page.title().catch(() => '');
    const bodyText = await page.evaluate(() => document.body ? document.body.innerText.slice(0, 500) : '').catch(() => '');
    const links = await page.evaluate(() => {
      const out = [];
      for (const a of document.querySelectorAll('a[href]')) {
        const h = a.href || '';
        const t = (a.innerText || '').replace(/\s+/g, ' ').trim();
        if (!/^https?:\/\//.test(h) || t.length < 8 || t.length > 260) continue;
        out.push({ title: t, url: h });
      }
      return out;
    });
    const blocked = /(captcha|challenge|unusual traffic|verify|access denied)/i.test(title + ' ' + bodyText);
    const external = links.filter((l) => !/^https?:\/\/[^/]*(bing|microsoft|msn|duckduckgo|brave|startpage|google|yandex|mojeek|ecosia|qwant|searx|linkedin|youtube|facebook|twitter|x\.com)\./i.test(l.url));
    return { ok: !blocked, engine, status: resp ? resp.status() : null, title, blocked, bodyText: bodyText.slice(0, 200), count: external.length, results: external.slice(0, 10) };
  } catch (e) {
    return { ok: false, engine, error: String(e.message || e).slice(0, 200) };
  } finally {
    await context.close().catch(() => {});
  }
}
