// Generic browser automation for the off-device core (mirrors the device's `browser` CLI).
// Runs a short action script in one persistent per-site context; saves cookies+localStorage to KV.
import fs from 'node:fs';
import path from 'node:path';
import { withBrowser, newPage, persistStorageState, persistentStart, persistentGet, persistentClose } from './browser.mjs';
import { WS } from './fsutil.mjs';

const BLOCKED = /^(\.git|\.secrets|\.remote|\.dsh|node_modules|\.env)(\/|$)|(^|\/)\.git(\/|$)/i;

function resolveLocal(p) {
  const rel = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!rel || rel.includes('..') || rel.includes('\0')) throw new Error('bad path: ' + p);
  if (BLOCKED.test(rel)) throw new Error('path blocked: ' + rel);
  const abs = path.resolve(WS, rel);
  if (!abs.startsWith(path.resolve(WS) + path.sep)) throw new Error('path escapes: ' + rel);
  if (!fs.existsSync(abs)) throw new Error('file not found: ' + rel);
  return abs;
}

const normRe = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);

async function snap(page, { textLimit = 2200, links = 30, buttons = 30, inputs = 20 } = {}) {
  try {
    const info = await page.evaluate(({ textLimit, links, buttons, inputs }) => {
      const n = (s) => (s || '').replace(/\s+/g, ' ').trim();
      const txt = (document.body && document.body.innerText || '').replace(/\n{2,}/g, '\n').trim();
      const vis = (el) => {
        try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; } catch { return false; }
      };
      const a = [...document.querySelectorAll('a[href]')].filter(vis).map((x) => ({ t: n(x.innerText || x.getAttribute('aria-label')).slice(0, 70), h: (x.getAttribute('href') || '').slice(0, 140) })).filter((x) => x.t || x.h).slice(0, links);
      const b = [...document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')].filter(vis).map((x) => n(x.innerText || x.getAttribute('aria-label') || x.value).slice(0, 60)).filter(Boolean).slice(0, buttons);
      const i = [...document.querySelectorAll('input, textarea, select, [contenteditable="true"]')].filter(vis).slice(0, inputs).map((x) => ({ tag: x.tagName.toLowerCase(), type: x.getAttribute('type') || '', name: x.getAttribute('name') || '', id: (x.id || '').slice(0, 40), aria: n(x.getAttribute('aria-label')).slice(0, 50), ph: n(x.getAttribute('placeholder')).slice(0, 50), val: x.type === 'password' ? '' : n(x.value).slice(0, 60), checked: x.type === 'checkbox' || x.type === 'radio' ? !!x.checked : undefined }));
      return { url: location.href, title: document.title, text: txt.slice(0, textLimit), textLen: txt.length, links: a, buttons: b, inputs: i };
    }, { textLimit, links, buttons, inputs });
    return info;
  } catch (e) {
    return { error: String(e.message || e).slice(0, 200) };
  }
}

function waitAfter(page, ms) { return page.waitForTimeout(Math.max(0, Math.min(Number(ms) || 0, 20000))); }

async function doAction(page, action) {
  const act = String(action.action || action.type || '').toLowerCase();
  const out = { action: act };
  if (act === 'goto' || act === 'open') {
    const resp = await page.goto(String(action.url), { waitUntil: 'domcontentloaded', timeout: Number(action.timeoutMs) || 60000 });
    out.status = resp ? resp.status() : null;
    if (action.waitFor) {
      try {
        if (String(action.waitFor).startsWith('http') || /^[a-z]+=/i.test(String(action.waitFor))) await page.waitForURL(String(action.waitFor), { timeout: Number(action.timeoutMs) || 45000 }).catch(() => {});
        else await page.getByText(String(action.waitFor), { exact: false }).first().waitFor({ timeout: 12000 }).catch(() => {});
      } catch {}
    }
    await waitAfter(page, action.waitMs ?? 2500);
  } else if (act === 'click') {
    const selector = action.selector ? String(action.selector) : '';
    const text = action.text ? String(action.text) : '';
    let clicked = null;
    if (selector) {
      try {
        const loc = page.locator(selector).first();
        await loc.click({ timeout: Number(action.timeoutMs) || 12000 });
        clicked = { by: 'selector', selector };
      } catch (e1) {
        clicked = await page.evaluate((sel) => {
          try {
            const el = document.querySelector(sel);
            if (!el) return { by: 'js', ok: false };
            const t = el.closest('button,a,[role="button"],label,[tabindex]') || el;
            t.click(); return { by: 'js', ok: true, tag: t.tagName };
          } catch (e) { return { by: 'js', ok: false, error: String(e) }; }
        }, selector);
      }
    } else if (text) {
      // Trusted Playwright clicks first: many SPA forms ignore untrusted el.click().
      for (const mk of [
        () => page.getByRole('button', { name: String(text), exact: false }).first(),
        () => page.getByRole('link', { name: String(text), exact: false }).first(),
        () => page.getByText(String(text), { exact: false }).first(),
      ]) {
        try { await mk().click({ timeout: 5000 }); clicked = { by: 'pw', text }; break; } catch {}
      }
      if (!clicked) {
      const r = await page.evaluate((txt) => {
        const n = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const want = n(txt);
        const vis = (el) => { try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; } catch { return false; } };
        const cands = [...document.querySelectorAll('button,a,[role="button"],[role="link"],input[type="submit"],input[type="button"],label,[tabindex]')].filter(vis);
        let hit = cands.find((el) => { const t = n(el.innerText || el.getAttribute('aria-label') || el.value); return t === want; });
        if (!hit) hit = cands.find((el) => { const t = n(el.innerText || el.getAttribute('aria-label') || el.value); return t.includes(want); });
        if (!hit) return { ok: false };
        hit.click();
        return { ok: true, tag: hit.tagName, text: n(hit.innerText || hit.getAttribute('aria-label') || hit.value).slice(0, 80) };
      }, text).catch((e) => ({ ok: false, error: String(e.message || e).slice(0, 120) }));
      if (r.ok) clicked = { by: 'text', text, ...r };
      else {
        try {
          await page.getByText(text, { exact: false }).first().click({ timeout: 8000 });
          clicked = { by: 'pw-text', text };
        } catch (e) { clicked = { by: 'text', ok: false, error: String(e.message || e).slice(0, 140) }; }
      }
      }
    }
    out.clicked = clicked;
    await waitAfter(page, action.waitMs ?? 2500);
  } else if (act === 'type' || act === 'fill') {
    const text = String(action.text ?? action.value ?? '');
    const sel = action.selector ? String(action.selector) : '';
    let handle = null;
    if (sel) {
      handle = await page.locator(sel).first().elementHandle({ timeout: Number(action.timeoutMs) || 10000 }).catch(() => null);
    }
    if (!handle) {
      handle = await page.evaluateHandle(({ sel, label }) => {
        const n = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const vis = (el) => { try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; } catch { return false; } };
        const all = [...document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]), textarea, [contenteditable="true"]')].filter(vis);
        if (sel) { try { const q = document.querySelector(sel); if (q) return q; } catch {} }
        if (label) {
          const want = n(label);
          const exact = all.find((el) => { const s = n([el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.id, el.getAttribute('autocomplete')].filter(Boolean).join(' ')); return s === want || s.includes(want); });
          if (exact) return exact;
          const lab = [...document.querySelectorAll('label')].find((l) => n(l.innerText).includes(want));
          if (lab) { const forId = lab.getAttribute('for'); if (forId) { const q = document.getElementById(forId); if (q) return q; } const q = lab.querySelector('input,textarea,[contenteditable="true"]'); if (q) return q; }
        }
        const first = all.find((el) => el.getAttribute('type') !== 'password') || all[0];
        return first || null;
      }, { sel, label: action.label || action.aria || action.placeholder || '' });
      const el = handle.asElement ? handle.asElement() : null;
      if (!el) { handle = null; }
      else handle = el;
    }
    if (!handle) { out.typed = false; out.error = 'field not found'; }
    else {
      try { await handle.click({ timeout: 5000 }).catch(() => {}); await handle.fill(text, { timeout: 8000 }).catch(async () => { await handle.type(text, { delay: 30 }); }); out.typed = true; out.len = text.length; }
      catch (e) { out.typed = false; out.error = String(e.message || e).slice(0, 140); }
    }
    if (action.enter || action.submit) {
      await page.keyboard.press('Enter').catch(() => {});
      await waitAfter(page, action.waitMs ?? 3500);
    } else if (action.waitMs) await waitAfter(page, action.waitMs);
  } else if (act === 'press') {
    await page.keyboard.press(String(action.key || 'Enter'));
    await waitAfter(page, action.waitMs ?? 1500);
  } else if (act === 'wait') {
    await waitAfter(page, action.ms ?? 3000);
  } else if (act === 'wait_for') {
    if (action.selector) await page.locator(String(action.selector)).first().waitFor({ timeout: Number(action.timeoutMs) || 30000 }).then(() => { out.ok = true; }).catch((e) => { out.ok = false; out.error = String(e.message || e).slice(0, 120); });
    else if (action.text) await page.getByText(String(action.text), { exact: false }).first().waitFor({ timeout: Number(action.timeoutMs) || 30000 }).then(() => { out.ok = true; }).catch((e) => { out.ok = false; out.error = String(e.message || e).slice(0, 120); });
    await waitAfter(page, action.waitMs ?? 800);
  } else if (act === 'upload') {
    const files = (Array.isArray(action.files) ? action.files : [action.file]).filter(Boolean).map(resolveLocal);
    const sel = action.selector ? String(action.selector) : 'input[type=file]';
    const el = page.locator(sel).first();
    await el.setInputFiles(files);
    out.files = files.map((f) => path.relative(WS, f)).slice(0, 10);
    out.count = files.length;
    await waitAfter(page, action.waitMs ?? 2500);
  } else if (act === 'select') {
    const sel = String(action.selector || 'select');
    if (action.label) await page.locator(sel).first().selectOption({ label: String(action.label) });
    else await page.locator(sel).first().selectOption(String(action.value ?? ''));
    out.selected = action.label || action.value;
    await waitAfter(page, action.waitMs ?? 1000);
  } else if (act === 'eval' || act === 'js') {
    const r = await page.evaluate(String(action.script || action.code || '1')).catch((e) => ({ error: String(e.message || e).slice(0, 200) }));
    out.result = r === undefined ? null : r;
    await waitAfter(page, action.waitMs ?? 1200);
  } else if (act === 'back') {
    await page.goBack({ timeout: 30000 }).catch(() => {});
    await waitAfter(page, action.waitMs ?? 2000);
  } else if (act === 'scroll') {
    await page.evaluate((y) => window.scrollBy(0, y), Number(action.y) || 700);
    await waitAfter(page, action.waitMs ?? 1200);
  } else if (act === 'reload') {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await waitAfter(page, action.waitMs ?? 2500);
  } else if (act === 'shot') {
    const fullPage = action.fullPage !== false;
    const b64 = await page.screenshot({ fullPage, type: 'jpeg', quality: Number(action.quality) || 55 });
    out.b64 = b64.toString('base64');
    out.viewport = page.viewportSize();
    out.page = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight, vw: innerWidth, vh: innerHeight, sy: scrollY }));
  } else if (act === 'frames') {
    out.frames = page.frames().map((f, i) => ({ i, url: f.url().slice(0, 180), name: f.name() }));
    out.frameBoxes = [];
    for (const f of page.frames()) {
      try {
        const fe = await f.frameElement();
        const bb = fe ? await fe.boundingBox() : null;
        out.frameBoxes.push({ url: f.url().slice(0, 120), bb });
      } catch { out.frameBoxes.push({ url: f.url().slice(0, 120), bb: null }); }
    }
    if (action.eval) {
      out.frameResults = [];
      for (const f of page.frames()) {
        try {
          const r = await f.evaluate(String(action.eval));
          out.frameResults.push({ url: f.url().slice(0, 120), result: typeof r === 'string' ? r.slice(0, 4000) : r });
        } catch (e) { out.frameResults.push({ url: f.url().slice(0, 120), error: String(e.message || e).slice(0, 120) }); }
      }
    }
  } else if (act === 'mouse') {
    const pts = Array.isArray(action.points) ? action.points : [{ x: action.x, y: action.y }];
    out.clicked = [];
    for (const p of pts) {
      if (!p || p.x === undefined || p.y === undefined) continue;
      await page.mouse.click(Number(p.x), Number(p.y));
      await page.waitForTimeout(Number(action.gapMs) || 350);
      out.clicked.push({ x: Number(p.x), y: Number(p.y) });
    }
    await waitAfter(page, action.waitMs ?? 500);
  } else if (act === 'frame_click') {
    const fr = page.frames().find((f) => f.url().includes(String(action.frame || 'hcaptcha')));
    if (!fr) out.error = 'frame not found';
    else if (action.selector) {
      await fr.locator(String(action.selector)).first().click({ timeout: Number(action.timeoutMs) || 8000 });
      out.clicked = { selector: action.selector };
    } else if (action.text) {
      await fr.getByText(String(action.text), { exact: false }).first().click({ timeout: Number(action.timeoutMs) || 8000 });
      out.clicked = { text: action.text };
    } else {
      let bb = null;
      try { const fe = await fr.frameElement(); bb = fe ? await fe.boundingBox() : null; } catch {}
      if (!bb && action.bb) bb = action.bb;
      if (bb) {
        await page.mouse.click(bb.x + Number(action.x || 0), bb.y + Number(action.y || 0));
        out.clicked = { x: action.x, y: action.y, bb: { x: bb.x, y: bb.y, width: bb.width, height: bb.height } };
      } else out.error = 'frame bbox unavailable';
    }
    await waitAfter(page, action.waitMs ?? 1500);
  } else if (act === 'snapshot') {
    // no-op; snapshot returned below
  } else if (act === 'close') {
    out.closed = true;
  } else {
    out.error = 'unknown action: ' + act;
  }
  return out;
}

export async function webRun({ site = 'generic', actions = [], startUrl = '', textLimit = 2200, waitMs = 2500, persist = true, maxActions = 18, userAgent = '', assets = 'block' } = {}) {
  const list = Array.isArray(actions) ? actions.slice(0, maxActions) : [];
  if (startUrl && !list.some((a) => String(a.action || a.type || '').toLowerCase() === 'goto')) list.unshift({ action: 'goto', url: startUrl, waitMs });
  let persisted = null;
  const res = await withBrowser(async (browser) => {
    const { context, page, cookieCount } = await newPage(browser, { site: String(site || 'generic'), userAgent: userAgent || undefined });
    const results = [];
    let snapshot = null;
    try {
      for (const a of list) {
        try { results.push(await doAction(page, a)); }
        catch (e) { results.push({ action: String(a.action || a.type || ''), error: String(e.message || e).slice(0, 200) }); }
      }
      await page.waitForTimeout(400);
      snapshot = await snap(page, { textLimit: Math.max(600, Math.min(Number(textLimit) || 2200, 6000)) });
      if (persist) persisted = await persistStorageState(context, String(site || 'generic'));
    } finally {
      await context.close().catch(() => {});
    }
    return { ok: true, site, cookieCount, results, snapshot };
  }, { assets: assets === 'allow' ? 'allow' : 'block' });
  return { ...res, persisted };
}


// Persistent browser session: page stays open between admin calls (for captcha / multi-step forms).
export async function webSession({ op = 'start', site = 'generic', actions = [], textLimit = 1200, assets = 'allow' } = {}) {
  if (op === 'end') return await persistentClose(true);
  if (op === 'start') await persistentStart({ site, assets });
  const ps = persistentGet();
  if (!ps) return { ok: false, error: 'no active session' };
  const results = [];
  for (const a of (Array.isArray(actions) ? actions : []).slice(0, 24)) {
    try { results.push(await doAction(ps.page, a || {})); }
    catch (e) { results.push({ action: String((a && (a.action || a.type)) || ''), error: String(e.message || e).slice(0, 200) }); }
  }
  await ps.page.waitForTimeout(300);
  const snapshot = await snap(ps.page, { textLimit: Math.max(400, Math.min(Number(textLimit) || 1200, 6000)) });
  return { ok: true, session: true, results, snapshot };
}
