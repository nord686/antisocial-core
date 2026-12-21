// Autonomous Instagram web-UI actions on the server browser (logged-in session, human-like, no publishing).
import { newPage, persistStorageState } from './browser.mjs';

const PROFILE = 'https://www.instagram.com/street.camera.action/';
const INBOX = 'https://www.instagram.com/direct/inbox/';
const NOTIF = 'https://www.instagram.com/notifications/';

function escapeRe(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function waitBody(page, needles, timeout = 45000) {
  try {
    await page.waitForFunction(
      (ns) => document.body && ns.some((n) => document.body.innerText.includes(n)),
      Array.isArray(needles) ? needles : [needles],
      { timeout }
    );
    return true;
  } catch { return false; }
}

async function readBody(page, limit = 4000) {
  const t = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
  return String(t || '').replace(/\n{2,}/g, '\n').trim().slice(0, limit);
}

async function saveState(context) {
  try { await persistStorageState(context, 'instagram'); } catch {}
}

function cleanFooter(text) {
  let t = String(text || '');
  const cut = t.search(/\nMeta\nAbout\nBlog|\nAbout\nBlog\nJobs|\nInstagram Lite\nMeta AI/);
  if (cut > 100) t = t.slice(0, cut);
  return t.trim();
}

export async function igProfile(browser) {
  const { context, page } = await newPage(browser, { site: 'instagram' });
  try {
    await page.goto(PROFILE, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitBody(page, ['posts', 'followers'], 50000);
    await page.waitForTimeout(3000);
    const body = await page.evaluate(() => (document.body ? document.body.innerText : ''));
    const num = (re) => { const m = String(body).match(re); return m ? m[1] : null; };
    const counts = {
      posts: num(/([\d.,KkMm]+)\s+posts\b/i),
      followers: num(/([\d.,KkMm]+)\s+followers\b/i),
      following: num(/([\d.,KkMm]+)\s+following\b/i),
    };
    const posts = await page.evaluate(() => [...new Set([...document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')]
      .map((a) => { const m = (a.getAttribute('href') || '').match(/\/(?:p|reel)\/([A-Za-z0-9_-]+)/); return m ? m[1] : null; })
      .filter(Boolean))].slice(0, 12));
    const header = cleanFooter(body).split(/\n10\n9\n8/)[0].slice(0, 600);
    await saveState(context);
    return { ok: true, counts, posts, header };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 250) };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function igNotifications(browser, { limit = 2400 } = {}) {
  const { context, page } = await newPage(browser, { site: 'instagram' });
  try {
    await page.goto(NOTIF, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitBody(page, ['started following you', 'liked your', 'Today', 'Notifications'], 50000);
    await page.waitForTimeout(3500);
    const text = cleanFooter(await readBody(page, limit));
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 250) };
  } finally {
    await context.close().catch(() => {});
  }
}

async function readInboxList(page) {
  return page.evaluate(() => {
    const out = [];
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    for (const el of document.querySelectorAll('div[role="button"], button')) {
      const t = norm(el.innerText);
      if (!t || t.length < 4 || t.length > 420) continue;
      if (/^(Primary|General|Requests|Send message|What's new|Your note|Note|Message\.\.\.)$/i.test(t)) continue;
      if (/(·|\bUnread\b|new messages?|You sent|You:|You shared|Replied|reacted)/i.test(t)) out.push(t);
    }
    return [...new Set(out)].slice(0, 30);
  });
}

async function openInbox(page) {
  await page.goto(INBOX, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await waitBody(page, ['Requests', 'Primary', 'Direct'], 50000);
  await page.waitForTimeout(3500);
}

export async function igInbox(browser, { maxUnread = 3, waitMs = 9000 } = {}) {
  const { context, page } = await newPage(browser, { site: 'instagram' });
  try {
    await openInbox(page);
    const list = await readInboxList(page);
    const unreadLabels = list.filter((t) => /(^|\s)Unread(\s|$)/i.test(t)).slice(0, maxUnread);
    const threads = [];
    for (const label of unreadLabels) {
      const name = label.split(/\s{2,}|·|\d+\s+new messages?|\bUnread\b/i)[0].replace(/\s+\d+m$|\s+\d+h$|\s+\d+d$/i, '').trim();
      let btn = page.locator('div[role="button"], button').filter({ hasText: label.slice(0, 80) }).first();
      if (!(await btn.count().catch(() => 0)) && name) btn = page.locator('div[role="button"], button').filter({ hasText: name }).first();
      try {
        if (!(await btn.count().catch(() => 0))) { threads.push({ label, error: 'button not found' }); continue; }
        await btn.click({ timeout: 8000 });
        await page.waitForTimeout(waitMs);
        // wait for message box or conversation
        try { await page.waitForSelector('div[contenteditable="true"]', { timeout: 20000 }); } catch {}
        await page.waitForTimeout(2500);
        const text = cleanFooter(await readBody(page, 6000));
        threads.push({ label, url: page.url().slice(0, 120), text });
        await openInbox(page);
      } catch (e) {
        threads.push({ label, error: String(e.message || e).slice(0, 160) });
        try { await openInbox(page); } catch {}
      }
    }
    const rawInbox = cleanFooter(await readBody(page, 1600));
    await saveState(context);
    return { ok: true, list, threads, rawInbox };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 250) };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function igDmReply(browser, { to, text, dryRun = false }) {
  const { context, page } = await newPage(browser, { site: 'instagram' });
  try {
    await openInbox(page);
    const list = await readInboxList(page);
    let label = list.find((t) => new RegExp(escapeRe(to), 'i').test(t));
    let btn = label ? page.locator('div[role="button"], button').filter({ hasText: label.slice(0, 80) }).first() : null;
    if (!btn || !(await btn.count().catch(() => 0))) {
      btn = page.locator('div[role="button"], button').filter({ hasText: new RegExp(escapeRe(to), 'i') }).first();
    }
    if (!(await btn.count().catch(() => 0))) return { ok: false, error: 'thread not found: ' + to };
    await btn.click({ timeout: 8000 });
    await page.waitForTimeout(8000);
    const box = page.locator('div[contenteditable="true"]').last();
    try { await box.waitFor({ state: 'visible', timeout: 20000 }); } catch { return { ok: false, error: 'message box not found', url: page.url().slice(0, 120) }; }
    await box.click();
    await page.waitForTimeout(400);
    await page.keyboard.type(String(text), { delay: 12 });
    await page.waitForTimeout(800);
    if (dryRun) {
      const sb = page.locator('button:has-text("Send"), div[role="button"]:has-text("Send")').filter({ hasText: /^Send$/i }).first();
      const typed = await box.innerText().catch(() => '');
      return { ok: true, dryRun: true, typedLen: String(typed || '').length, sendButton: (await sb.count().catch(() => 0)) > 0, thread: to };
    }
    let sent = false;
    const sendBtn = page.locator('button:has-text("Send"), div[role="button"]:has-text("Send")').filter({ hasText: /^Send$/i }).first();
    if (await sendBtn.count().catch(() => 0)) {
      await sendBtn.click().catch(() => {});
      sent = true;
    } else {
      await page.keyboard.press('Enter');
      sent = true;
    }
    await page.waitForTimeout(4500);
    const body = await readBody(page, 4000);
    const snippet = String(text).replace(/\s+/g, ' ').slice(0, 60);
    const verified = body.replace(/\s+/g, ' ').includes(snippet.split(' ').slice(0, 5).join(' '));
    await saveState(context);
    return { ok: verified, sent, verified, thread: to, url: page.url().slice(0, 120), tail: cleanFooter(body).slice(-500) };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 250) };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function igDmSend(browser, { to, text, dryRun = false }) {
  const user = String(to || '').replace(/^@/, '');
  const { context, page } = await newPage(browser, { site: 'instagram' });
  try {
    await openInbox(page);
    const compose = page.locator('button, div[role="button"]').filter({ hasText: /^(Send message|New message)$/i }).first();
    let opened = false;
    if (await compose.count().catch(() => 0)) { await compose.click().catch(() => {}); opened = true; }
    if (!opened) {
      const pencil = page.locator('[aria-label="New message"], [aria-label="Create new message"]').first();
      if (await pencil.count().catch(() => 0)) { await pencil.click().catch(() => {}); opened = true; }
    }
    if (!opened) return { ok: false, error: 'new-message dialog not opened' };
    await page.waitForTimeout(2500);
    const search = page.locator('input[name="searchInput"], input[placeholder="Search..."], input[placeholder="Search"]').last();
    if (!(await search.count().catch(() => 0))) return { ok: false, error: 'compose search not found' };
    await search.click();
    await page.keyboard.type(user, { delay: 25 });
    await page.waitForTimeout(5000);
    const picked = await page.evaluate((u) => {
      const esc = u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp('(^|\\s)' + esc + '($|\\s)', 'i');
      const all = [...document.querySelectorAll('div[role="button"], button, li, [role="option"], [role="listitem"]')]
        .filter((el) => { if (el.offsetParent === null || !el.innerText || el.innerText.length >= 200) return false; const t = el.innerText.replace(/\s+/g, ' ').trim(); return re.test(t); });
      if (!all.length) return { clicked: false, reason: 'no exact username match' };
      const el = all[all.length - 1];
      el.click();
      return { clicked: true, tag: el.tagName, role: el.getAttribute('role'), text: el.innerText.replace(/\s+/g, ' ').slice(0, 90) };
    }, user);
    if (!picked.clicked) return { ok: false, error: (picked.reason || 'user row not found') + ': ' + user };
    await page.waitForTimeout(4500);
    const next = page.locator('button, div[role="button"]').filter({ hasText: /^(Chat|Next)$/i }).first();
    if (await next.count().catch(() => 0)) { await next.click().catch(() => {}); await page.waitForTimeout(4500); }
    const box = page.locator('div[contenteditable="true"]').last();
    try { await box.waitFor({ state: 'visible', timeout: 20000 }); } catch { return { ok: false, error: 'message box not found', url: page.url().slice(0, 140), picked }; }
    await box.click();
    await page.waitForTimeout(400);
    await page.keyboard.type(String(text), { delay: 12 });
    await page.waitForTimeout(600);
    if (dryRun) {
      const sb2 = page.locator('button:has-text("Send"), div[role="button"]:has-text("Send")').filter({ hasText: /^Send$/i }).first();
      const typed2 = await box.innerText().catch(() => '');
      return { ok: true, dryRun: true, typedLen: String(typed2 || '').length, sendButton: (await sb2.count().catch(() => 0)) > 0, thread: user, url: page.url().slice(0, 140), picked };
    }
    const sendBtn = page.locator('button:has-text("Send"), div[role="button"]:has-text("Send")').filter({ hasText: /^Send$/i }).first();
    if (await sendBtn.count().catch(() => 0)) await sendBtn.click().catch(() => {}); else await page.keyboard.press('Enter');
    await page.waitForTimeout(4500);
    const body = await readBody(page, 6000);
    const snippet = String(text).replace(/\s+/g, ' ').slice(0, 50);
    const verified = body.replace(/\s+/g, ' ').includes(snippet.split(' ').slice(0, 5).join(' '));
    await saveState(context);
    return { ok: verified, sent: true, verified, thread: user, url: page.url().slice(0, 140), picked, tail: cleanFooter(body).slice(-400) };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 250) };
  } finally {
    await context.close().catch(() => {});
  }
}

let lastFollow = null;
export async function igFollow(browser, { username }) {
  const user = String(username || '').replace(/^@/, '').trim();
  if (!user) return { ok: false, error: 'no username' };
  const { context, page } = await newPage(browser, { site: 'instagram' });
  try {
    await page.goto('https://www.instagram.com/' + encodeURIComponent(user) + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitBody(page, ['posts', 'followers'], 45000);
    await page.waitForTimeout(2500);
    const followBtn = page.locator('button, div[role="button"]').filter({ hasText: /^Follow$/ }).first();
    if (!(await followBtn.count().catch(() => 0))) {
      const following = await page.locator('button, div[role="button"]').filter({ hasText: /^(Following|Requested)$/ }).count().catch(() => 0);
      if (following) return { ok: true, already: true, username: user };
      return { ok: false, error: 'Follow button not found', username: user };
    }
    await followBtn.click({ timeout: 8000 });
    await page.waitForTimeout(2500);
    const body = await readBody(page, 500);
    const ok = /(Following|Requested)/i.test(body);
    await saveState(context);
    return { ok, username: user, after: body.replace(/\n/g, ' ').slice(0, 160) };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 250) };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function igLike(browser, { url }) {
  const { context, page } = await newPage(browser, { site: 'instagram' });
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitBody(page, ['Likes', 'likes', 'comments'], 45000);
    await page.waitForTimeout(3500);
    if (await page.locator('svg[aria-label="Unlike"]').count().catch(() => 0)) return { ok: true, already: true, url };
    const info = await page.evaluate(() => {
      const svgs = [...document.querySelectorAll('svg[aria-label="Like"]')].filter((sv) => { const r = sv.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      if (!svgs.length) return { clicked: false, reason: 'no visible Like svg' };
      const sv = svgs[0];
      const btn = sv.closest('[role="button"], button') || sv.parentElement || sv;
      btn.click();
      const r = sv.getBoundingClientRect();
      return { clicked: true, via: btn.tagName, role: btn.getAttribute('role') || null, x: Math.round(r.x), y: Math.round(r.y) };
    });
    if (!info.clicked) return { ok: false, error: info.reason || 'like click failed', url };
    await page.waitForTimeout(3500);
    let verified = await page.locator('svg[aria-label="Unlike"]').count().catch(() => 0);
    if (!verified) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(7000);
      verified = await page.locator('svg[aria-label="Unlike"]').count().catch(() => 0);
    }
    await saveState(context);
    return { ok: !!verified, verified: !!verified, click: info, url };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 250) };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function igComment(browser, { url, text }) {
  const { context, page } = await newPage(browser, { site: 'instagram' });
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitBody(page, ['comments', 'Comments', 'Add a comment'], 45000);
    await page.waitForTimeout(2500);
    const ta = page.locator('textarea[aria-label*="comment" i], textarea[placeholder*="comment" i]').first();
    try { await ta.waitFor({ state: 'visible', timeout: 20000 }); } catch { return { ok: false, error: 'comment field not found', url }; }
    await ta.click();
    await ta.fill(String(text));
    await page.waitForTimeout(900);
    const post = page.locator('button, div[role="button"]').filter({ hasText: /^Post$/ }).first();
    if (!(await post.count().catch(() => 0))) return { ok: false, error: 'Post button not found', url };
    await post.click();
    await page.waitForTimeout(4500);
    const body = (await readBody(page, 6000)).replace(/\s+/g, ' ');
    const snippet = String(text).replace(/\s+/g, ' ').slice(0, 40);
    const verified = body.includes(snippet.split(' ').slice(0, 4).join(' '));
    await saveState(context);
    return { ok: verified, verified, url };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 250) };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function igScanAll(browser, { maxUnread = 3, waitMs = 9000 } = {}) {
  const profile = await igProfile(browser);
  const notifications = await igNotifications(browser, { limit: 2000 });
  const inbox = await igInbox(browser, { maxUnread, waitMs });
  return { profile, notifications, inbox };
}
