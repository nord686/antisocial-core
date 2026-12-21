// Fresh logins on the server for sites whose device-exported sessions are bound to the device/IP.
// Credentials come from env (set on Render), never logged or returned.
import { newPage, saveCookieFile, persistStorageState } from './browser.mjs';
import { kvPut } from './workerapi.mjs';
import { mailConfigured, mailSearch } from './mail.mjs';

const DOMAINS = {
  instagram: ['instagram.com'],
  flickr: ['flickr.com'],
  pinterest: ['pinterest.com'],
  '500px': ['500px.com'],
  substack: ['substack.com'],
  reddit: ['reddit.com'],
  behance: ['behance.net'],
};

export async function persistContextCookies(context, site) {
  const all = await context.cookies();
  const saved = {};
  for (const base of DOMAINS[site] || [site]) {
    const list = all.filter((c) => {
      const d = String(c.domain || '').replace(/^\./, '');
      return d === base || d.endsWith('.' + base);
    });
    const json = JSON.stringify({ cookies: list });
    saveCookieFile(base, json);
    try { await kvPut('cookie:' + base, json); } catch {}
    saved[base] = list.length;
  }
  return saved;
}

export async function snap(page, chars = 700) {
  const url = page.url();
  const title = await page.title().catch(() => '');
  const text = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
  return { url: url.slice(0, 200), title: String(title).slice(0, 120), text: String(text).replace(/\n{3,}/g, '\n\n').trim().slice(0, chars) };
}

async function fillFirst(page, selectors, value) {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    try {
      if (await loc.count()) {
        await loc.waitFor({ state: 'visible', timeout: 4000 });
        await loc.fill(value);
        return sel;
      }
    } catch {}
  }
  return null;
}

async function clickFirst(page, selectors) {
  for (const sel of selectors) {
    try {
      const all = page.locator(sel);
      const n = await all.count();
      for (let i = 0; i < Math.min(n, 4); i++) {
        const loc = all.nth(i);
        if (await loc.isVisible().catch(() => false)) {
          await loc.click({ timeout: 5000 });
          return sel;
        }
      }
    } catch {}
  }
  return null;
}

async function clickByText(page, text) {
  const needle = String(text || '').trim().toLowerCase();
  if (!needle) return false;
  const sels = ['button', 'a', '[role="button"]', '[role="link"]', 'div[tabindex]'];
  for (const sel of sels) {
    try {
      const loc = page.locator(sel).filter({ hasText: new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') });
      const n = await loc.count();
      for (let i = 0; i < Math.min(n, 6); i++) {
        const l = loc.nth(i);
        if (await l.isVisible().catch(() => false)) {
          await l.click({ timeout: 5000 });
          return true;
        }
      }
    } catch {}
  }
  return false;
}

async function waitTextChange(page, prev, ms = 12000) {
  const t0 = Date.now();
  let last = prev || '';
  while (Date.now() - t0 < ms) {
    await page.waitForTimeout(1200);
    const url = page.url();
    const text = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    const clean = String(text || '').replace(/\n{3,}/g, '\n\n').trim();
    if (clean.length > 30 && (clean !== last)) return { url, text: clean };
    last = clean;
  }
  return null;
}

export async function verifySiteSession(browser, site) {
  const probes = { flickr: 'https://www.flickr.com/me', pinterest: 'https://www.pinterest.com/', instagram: 'https://www.instagram.com/', substack: 'https://substack.com/home', reddit: 'https://www.reddit.com/', '500px': 'https://500px.com/', behance: 'https://www.behance.net/' };
  const url = probes[site];
  if (!url) return { ok: false, error: 'no probe' };
  const { context, page, cookieCount } = await newPage(browser, { site });
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(6000);
    const final = page.url();
    const text = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    const loginWall = /\/login|identity\..*login|\/accounts\/login/i.test(final) || /(log in to flickr|log in to pinterest|log into instagram|sign in to|log in or sign up|log in|sign up|sign in)/i.test(String(text || '').slice(0, 500));
    return { ok: !loginWall, url: final.slice(0, 160), cookieCount, text: String(text || '').replace(/\s+/g, ' ').slice(0, 160) };
  } finally {
    await context.close().catch(() => {});
  }
}

async function cookieMeta(context) {
  const all = await context.cookies();
  return all.map((c) => `${c.name}@${c.domain}${c.path} exp=${c.expires}`);
}

export async function loginFlickr(browser, { email, password }) {
  const out = { site: 'flickr', steps: [] };
  const { context, page } = await newPage(browser, { site: 'flickr', locale: 'en-US' });
  try {
    await page.goto('https://identity.flickr.com/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3500);
    out.steps.push(await snap(page, 400));
    const emailSel = await fillFirst(page, ['input[type="email"]', 'input[name="email"]', 'input[id="email"]', 'input[type="text"]'], email);
    out.emailFilled = !!emailSel;
    if (emailSel) {
      await page.waitForTimeout(400);
      await clickFirst(page, ['button[type="submit"]', 'button:has-text("Next")', 'button:has-text("Continue")']);
      await page.waitForTimeout(4500);
      out.steps.push(await snap(page, 400));
      const pwSel = await fillFirst(page, ['input[type="password"]', 'input[name="password"]'], password);
      out.passwordFilled = !!pwSel;
      if (pwSel) {
        await page.waitForTimeout(300);
        out.signInClicked = await clickFirst(page, ['button:has-text("Sign in")', 'button[type="submit"]']);
        await page.waitForTimeout(5000);
        for (let k = 0; k < 4; k++) {
          const changed = await waitTextChange(page, out.steps[out.steps.length - 1]?.text || '', 9000);
          out.steps.push(await snap(page, 400));
          if (changed && k >= 1) break;
          if (/verification code|enter the code|check your email|we sent/i.test(changed?.text || '')) break;
        }
      }
    }
    const names = (await context.cookies()).map((c) => c.name);
    out.cookies = names.length;
    out.cookieNames = names;
    out.saved = await persistContextCookies(context, 'flickr');
    out.storage = await persistStorageState(context, 'flickr');
    await context.close().catch(() => {});
    out.verify = await verifySiteSession(browser, 'flickr');
    out.loggedIn = !!out.verify.ok;
  } catch (e) {
    out.error = String(e.message || e).slice(0, 300);
  } finally {
    await context.close().catch(() => {});
  }
  return out;
}

export async function loginPinterest(browser, { email, password }) {
  const out = { site: 'pinterest', steps: [] };
  const { context, page } = await newPage(browser, { site: 'pinterest', locale: 'en-US' });
  try {
    await page.goto('https://www.pinterest.com/login/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(4000);
    out.steps.push(await snap(page, 400));
    const emailSel = await fillFirst(page, ['input#email', 'input[name="id"]', 'input[name="email"]', 'input[type="email"]', 'input[type="text"]'], email);
    const pwSel = await fillFirst(page, ['input#password', 'input[name="password"]', 'input[type="password"]'], password);
    out.emailFilled = !!emailSel;
    out.passwordFilled = !!pwSel;
    if (emailSel && pwSel) {
      await page.waitForTimeout(300);
      out.loginClicked = await clickFirst(page, ['button[type="submit"]:has-text("Log in")', 'button:has-text("Log in")', 'button[type="submit"]']);
      for (let k = 0; k < 4; k++) {
        const changed = await waitTextChange(page, out.steps[out.steps.length - 1]?.text || '', 9000);
        out.steps.push(await snap(page, 500));
        if (changed && k >= 1) break;
      }
    }
    const names = (await context.cookies()).map((c) => c.name);
    out.cookies = names.length;
    out.cookieNames = names;
    out.saved = await persistContextCookies(context, 'pinterest');
    out.storage = await persistStorageState(context, 'pinterest');
    await context.close().catch(() => {});
    out.verify = await verifySiteSession(browser, 'pinterest');
    out.loggedIn = !!out.verify.ok;
  } catch (e) {
    out.error = String(e.message || e).slice(0, 300);
  } finally {
    await context.close().catch(() => {});
  }
  return out;
}

async function instagramCodeFromMail() {
  if (!mailConfigured()) return null;
  const r = await mailSearch({ query: 'from:instagram newer_than:1d', max: 5 });
  if (!r.ok || !Array.isArray(r.items)) return null;
  for (const m of r.items) {
    const body = String(m.body || '');
    const subject = String(m.subject || '');
    const hit = (body + ' ' + subject).match(/\b(\d{6})\b/);
    if (hit) return { code: hit[1], subject, from: m.from, date: m.date };
  }
  return null;
}

export async function loginInstagram(browser, { username, password, autoCode = true, maxWaitMs = 150000, control = {} }) {
  const out = { site: 'instagram', steps: [] };
  const { context, page } = await newPage(browser, { site: 'instagram', locale: 'en-US' });
  try {
    await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(6000);
    out.steps.push(await snap(page, 500));
    // cookie consent dialog
    await clickFirst(page, ['button:has-text("Allow all cookies")', 'button:has-text("Accept all")', 'button:has-text("Allow essential cookies")', 'button:has-text("Only allow essential cookies")']);
    await page.waitForTimeout(800);
    // if the login form isn't on the page, open the login view
    if (!(await page.locator('input[name="username"], input[name="email"], input[type="password"]').count().catch(() => 0))) {
      await clickFirst(page, ['a:has-text("Log in")', 'button:has-text("Log in")', 'a[href="/accounts/login/"]']);
      await page.waitForTimeout(4000);
    }
    out.steps.push(await snap(page, 300));
    const userSel = await fillFirst(page, ['input[name="username"]', 'input[name="email"]', 'input[aria-label*="username" i]', 'input[aria-label*="Mobile number" i]', 'input[aria-label*="email" i]', 'input[type="text"]'], username);
    const pwSel = await fillFirst(page, ['input[name="password"]', 'input[name="pass"]', 'input[type="password"]', 'input[aria-label*="password" i]'], password);
    out.formFilled = { user: !!userSel, pass: !!pwSel };
    try {
      const ul = await page.locator('input[name="email"], input[name="username"]').first().inputValue();
      const pl = await page.locator('input[name="pass"], input[name="password"]').first().inputValue();
      out.fieldLens = { user: ul.length, pass: pl.length };
    } catch {}
    out.steps.push(await snap(page, 300));
    if (userSel && pwSel) {
      await page.waitForTimeout(400);
      const btnSel = await clickFirst(page, ['input[type="submit"][value="Log in"]', 'input[type="submit"][value="Log In"]', 'button[type="submit"]:has-text("Log in")', 'button[type="submit"]:has-text("Log In")', 'button[type="submit"]', 'input[type="submit"]', 'button:has-text("Log in")']);
      out.submitClicked = !!btnSel;
      if (!btnSel) {
        try { await page.locator('input[name="pass"], input[name="password"], input[type="password"]').first().press('Enter'); out.submitClicked = 'enter'; } catch {}
      }
      await page.waitForTimeout(6000);
    }

    const deadline = Date.now() + maxWaitMs;
    let codeTries = 0;
    let lastText = '';
    while (Date.now() < deadline) {
      await page.waitForTimeout(2500);
      const url = page.url();
      const text = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
      const clean = String(text || '');
      if (clean !== lastText) { lastText = clean; if (out.steps.length < 12) out.steps.push({ url: url.slice(0, 160), text: clean.replace(/\s+/g, ' ').slice(0, 300) }); }
      control.snapshot = { url: url.slice(0, 300), text: clean.replace(/\s+/g, ' ').slice(0, 800), at: Date.now() };
      if (control.stop) { out.stopped = true; break; }
      const isTwoFa = /two_step_verification|two_factor|two-factor|two step/i.test(url) || /(authentication app|6-digit code|two-factor authentication|Two-step verification|Try another way)/i.test(clean.slice(0, 700));
      // manual click control works on any page
      if (control.click) {
        const txt = String(control.click); control.click = null;
        out.lastClick = { text: txt, ok: await clickByText(page, txt), at: Date.now() };
        await page.waitForTimeout(3500);
        continue;
      }
      if (isTwoFa) {
        if (!out.twofa) { out.twofa = true; out.twofaAt = new Date().toISOString(); out.steps.push(await snap(page, 500)); }
        if (control.code) {
          const code = String(control.code); control.code = null; control.codePending = false;
          let codeFilled = false;
          const preSel = await fillFirst(page, ['input[name="code"]', 'input[name="email"]', 'input[aria-label*="code" i]', 'input[autocomplete="one-time-code"]', 'input[inputmode="numeric"]'], code);
          if (preSel) codeFilled = true;
          if (!codeFilled) {
            try {
              const cand = page.locator('input:not([type="hidden"]):not([type="submit"]):not([type="checkbox"]):not([type="radio"]):not([type="button"])');
              const n = await cand.count();
              for (let z = 0; z < n; z++) {
                const l = cand.nth(z);
                if (await l.isVisible().catch(() => false) && await l.isEditable().catch(() => false)) {
                  await l.fill(code); codeFilled = true; break;
                }
              }
            } catch {}
          }
          if (codeFilled) {
            try {
              const cb = page.locator('input[type="checkbox"]').first();
              if (await cb.count() && await cb.isVisible().catch(() => false) && !(await cb.isChecked())) await cb.check({ timeout: 2500 }).catch(() => {});
            } catch {}
            await page.waitForTimeout(400);
            let okBtn = await clickFirst(page, ['button:has-text("Continue")', 'button:has-text("Submit")', 'button:has-text("Confirm")', 'button:has-text("Next")', 'button[type="submit"]', 'input[type="submit"][value="Continue"]']);
            if (!okBtn) okBtn = await clickByText(page, 'Continue');
            control.codeResult = { at: Date.now(), filled: true, preSel: preSel || null, button: okBtn || null };
            await page.waitForTimeout(6500);
            continue;
          } else {
            control.codeResult = { at: Date.now(), filled: false, error: 'no input field found' };
          }
        }
        if (control.autoEmail) {
          if (Date.now() - (out.lastEmailFetch || 0) > 8000) {
            out.lastEmailFetch = Date.now();
            const mc = await instagramCodeFromMail();
            if (mc && mc.code) { control.code = mc.code; out.emailCode = { from: mc.from, subject: mc.subject, date: mc.date }; }
          }
        }
        continue;
      }
      // success: cookies include sessionid and we're not on a login/challenge URL
      const names = (await context.cookies()).map((c) => c.name);
      const onAuthPage = /\/accounts\/login|\/challenge|\/checkpoint|\/accounts\/suspended/i.test(url);
      if (names.includes('sessionid') && !onAuthPage && !/Log into Instagram|Log in to Instagram/i.test(clean.slice(0, 600))) {
        out.loggedIn = true;
        break;
      }
      // "It was me" / suspicious login prompt
      if (/it was me|was this you|this was me|yes, it was me/i.test(clean.slice(0, 2000))) {
        await clickFirst(page, ['button:has-text("It was me")', 'button:has-text("Yes, it was me")', 'div[role="button"]:has-text("It was me")', 'a:has-text("It was me")']);
        out.itWasMe = true;
        await page.waitForTimeout(3500);
        continue;
      }
      // code input on page
      const codeInput = page.locator('input[name="email"], input[name="code"], input[aria-label*="code" i], input[autocomplete="one-time-code"], input[inputmode="numeric"]').first();
      if (await codeInput.count().catch(() => 0)) {
        if (codeTries < 4 && autoCode && Date.now() < deadline - 15000) {
          codeTries += 1;
          const mc = await instagramCodeFromMail();
          if (mc && mc.code) {
            out.codeUsed = { from: mc.from, date: mc.date, subject: mc.subject };
            await codeInput.fill(mc.code);
            await page.waitForTimeout(500);
            await clickFirst(page, ['button[type="submit"]', 'button:has-text("Next")', 'button:has-text("Continue")', 'button:has-text("Confirm")']);
            await page.waitForTimeout(5000);
            continue;
          }
          await page.waitForTimeout(6000);
          continue;
        }
      }
      // "Not now" dialogs after login
      for (const label of ['Not now', 'Not Now', 'Skip', 'Save info', 'Not Now.']) {
        const b = page.getByRole('button', { name: label, exact: false }).first();
        if (await b.count().catch(() => 0)) { try { await b.click({ timeout: 1500 }); } catch {} }
      }
      if (/confirm you.re human|confirm you're human|security check|captcha|we suspect|suspicious|verify it.s you|enter the code|check your email|help us confirm/i.test(clean.slice(0, 2500))) {
        out.challenge = clean.replace(/\s+/g, ' ').slice(0, 400);
      }
      if (await page.locator('input[name="password"]').count().catch(() => 0)) {
        // still on login; check for password error text
        if (/password.*incorrect|incorrect.*password|login information you entered is incorrect|information you entered is incorrect|couldn.t log you in|Sorry, your password|Find your account and log in/i.test(clean)) {
          out.badPassword = true;
          break;
        }
      }
      if (/\/accounts\/suspended/i.test(url)) { out.suspended = true; break; }
    }

    const finalSnap = await snap(page, 500);
    out.final = finalSnap;
    const names = (await context.cookies()).map((c) => c.name);
    out.cookies = names.length;
    out.cookieNames = names;
    out.saved = await persistContextCookies(context, 'instagram');
    out.storage = await persistStorageState(context, 'instagram');
    await context.close().catch(() => {});
    out.verify = await verifySiteSession(browser, 'instagram');
    out.loggedIn = !!out.verify.ok;
  } catch (e) {
    out.error = String(e.message || e).slice(0, 300);
  } finally {
    await context.close().catch(() => {});
  }
  return out;
}
