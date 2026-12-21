import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

export const WS = config.workspaceDir;

function toAbs(rel) {
  const clean = String(rel || '').replace(/^\/+/, '');
  const abs = path.resolve(WS, clean);
  if (!abs.startsWith(path.resolve(WS) + path.sep) && abs !== path.resolve(WS)) {
    throw new Error(`path escapes workspace: ${rel}`);
  }
  return abs;
}

export function exists(rel) {
  try { return fs.existsSync(toAbs(rel)); } catch { return false; }
}

export function readText(rel, maxChars = 20000) {
  try {
    const t = fs.readFileSync(toAbs(rel), 'utf8');
    return maxChars && t.length > maxChars ? t.slice(0, maxChars) + '\n…[обрезано]' : t;
  } catch { return ''; }
}

export function writeText(rel, content) {
  const abs = toAbs(rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return rel;
}

export function appendText(rel, content) {
  const abs = toAbs(rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.appendFileSync(abs, content, 'utf8');
  return rel;
}

export function listFiles(relDir, { max = 40, exts = /\.(md|txt|json|csv)$/i } = {}) {
  try {
    const dir = toAbs(relDir);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && exts.test(e.name))
      .map((e) => e.name)
      .sort()
      .slice(-max);
  } catch { return []; }
}

export function readJson(rel, fallback = null) {
  try { return JSON.parse(readText(rel, 0)); } catch { return fallback; }
}

export function writeJson(rel, obj) {
  return writeText(rel, JSON.stringify(obj, null, 2) + '\n');
}

export function editFile(rel, find, replace, { allowMultiple = false } = {}) {
  const abs = toAbs(rel);
  const text = fs.readFileSync(abs, 'utf8');
  const idx = text.indexOf(find);
  if (idx < 0) throw new Error(`fragment not found in ${rel}: ${find.slice(0, 60)}`);
  if (!allowMultiple && text.indexOf(find, idx + 1) >= 0) throw new Error(`fragment is not unique in ${rel}: ${find.slice(0, 60)}`);
  const out = allowMultiple ? text.split(find).join(replace) : text.slice(0, idx) + replace + text.slice(idx + find.length);
  fs.writeFileSync(abs, out, 'utf8');
  return rel;
}
