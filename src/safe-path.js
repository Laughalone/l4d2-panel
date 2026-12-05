'use strict';

const fs = require('fs/promises');
const path = require('path');
const { PanelError } = require('./errors');

const MAX_REL_LENGTH = 240;

function pathEscape(message = '路徑不在允許的目錄內。') {
  return new PanelError(message, 'PATH_ESCAPE', 400);
}

function stripTrailingSep(value) {
  if (value.length > path.sep.length && value.endsWith(path.sep)) return value.slice(0, -1);
  return value;
}

function isInside(root, target) {
  const base = stripTrailingSep(path.resolve(root));
  const child = stripTrailingSep(path.resolve(target));
  if (process.platform === 'win32') {
    const left = base.toLowerCase();
    const right = child.toLowerCase();
    return right === left || right.startsWith(`${left}\\`);
  }
  return child === base || child.startsWith(`${base}/`);
}

function assertSegment(seg) {
  if (typeof seg !== 'string' || seg.length === 0 || seg === '.' || seg === '..') throw pathEscape();
  if (seg.toLowerCase() === '.git') throw pathEscape();
  if (seg !== seg.trim() || seg.startsWith('.') || seg.startsWith('-')) throw pathEscape();
  if (/[<>:"|?*\u0000-\u001f]/.test(seg)) throw pathEscape();
  if (seg.endsWith('.') || seg.endsWith(' ')) throw pathEscape();
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(seg)) throw pathEscape();
  const lower = seg.toLowerCase();
  if (lower === 'desktop.ini' || lower === 'thumbs.db' || lower === 'node_modules') throw pathEscape();
}

function normalizeRelative(input) {
  if (typeof input !== 'string') throw pathEscape();
  if (input.length === 0 || input.length > MAX_REL_LENGTH) throw pathEscape();
  if (input.includes('\0') || input.includes('%')) throw pathEscape();
  const slashed = input.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) throw pathEscape();
  const parts = slashed.split('/');
  if (parts.some((part) => part.length === 0)) throw pathEscape();
  for (const part of parts) assertSegment(part);
  return parts;
}

async function resolveInside(rootAbs, relInput) {
  const parts = normalizeRelative(relInput);
  let rootReal;
  try {
    rootReal = await fs.realpath(rootAbs);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new PanelError('目錄不存在，請檢查 config.json 的路徑設定。', 'ROOT_MISSING', 404);
    }
    throw err;
  }
  const rootStat = await fs.stat(rootReal);
  if (!rootStat.isDirectory()) throw new PanelError('設定的路徑不是目錄。', 'ROOT_NOT_DIR', 400);

  let current = rootReal;
  for (let i = 0; i < parts.length; i += 1) {
    const next = path.resolve(current, parts[i]);
    if (path.basename(next) !== parts[i]) throw pathEscape();
    if (!isInside(rootReal, next)) throw pathEscape();
    let listed;
    try {
      listed = await fs.lstat(next);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      current = next;
      for (const rest of parts.slice(i + 1)) {
        current = path.resolve(current, rest);
        if (path.basename(current) !== rest) throw pathEscape();
        if (!isInside(rootReal, current)) throw pathEscape();
      }
      return { abs: current, rootReal, exists: false };
    }
    if (listed.isSymbolicLink()) throw pathEscape('不允許透過符號連結存取。');
    const real = await fs.realpath(next);
    if (!isInside(rootReal, real)) throw pathEscape('不允許透過符號連結存取。');
    const realRel = path.relative(rootReal, real).split(path.sep).filter(Boolean);
    if (realRel.some((seg) => seg.toLowerCase() === '.git')) throw pathEscape();
    current = real;
  }
  if (!isInside(rootReal, current)) throw pathEscape();
  return { abs: current, rootReal, exists: true };
}

function extensionOf(name) {
  const base = path.posix.basename(String(name).replace(/\\/g, '/'));
  const index = base.lastIndexOf('.');
  if (index <= 0) return '';
  return base.slice(index).toLowerCase();
}

function assertExtension(rel, allowed) {
  const ext = extensionOf(Array.isArray(rel) ? rel.join('/') : rel);
  if (!allowed.has(ext)) throw new PanelError('這個副檔名不允許編輯。', 'EXT_DENIED', 400);
}

function assertPluginFileName(name, ext) {
  if (typeof name !== 'string' || name.trim() !== name || name.includes('/') || name.includes('\\') || name.includes('\0') || /\s/.test(name)) {
    throw pathEscape('插件檔名不合法。');
  }
  if (!name.toLowerCase().endsWith(String(ext).toLowerCase())) throw pathEscape('插件檔名不合法。');
  assertSegment(name);
  return name;
}

const MAX_PLUGIN_REL_LENGTH = 160;
const FORBIDDEN_PLUGIN_ROOT_SEGMENTS = new Set(['disabled', 'compiler_logs']);

function assertPluginRel(name) {
  if (typeof name !== 'string') throw pathEscape('插件路徑不合法。');
  if (name.length === 0 || name.length > MAX_PLUGIN_REL_LENGTH) throw pathEscape('插件路徑不合法。');
  if (name.trim() !== name || name.includes('\\') || name.includes('\0') || name.includes('%') || name.includes(';')) {
    throw pathEscape('插件路徑不合法。');
  }
  if (/\s/.test(name)) throw pathEscape('插件路徑不合法。');
  if (name.startsWith('/') || name.endsWith('/') || /^[a-zA-Z]:/.test(name)) {
    throw pathEscape('插件路徑不合法。');
  }
  const parts = name.split('/');
  if (parts.length < 1 || parts.length > 3) throw pathEscape('插件路徑不合法。');
  if (parts.some((part) => part.length === 0)) throw pathEscape('插件路徑不合法。');
  for (const part of parts) assertSegment(part);
  if (FORBIDDEN_PLUGIN_ROOT_SEGMENTS.has(parts[0].toLowerCase())) {
    throw pathEscape('插件路徑不合法。');
  }
  const last = parts[parts.length - 1];
  if (!last.toLowerCase().endsWith('.smx') || last.length <= 4) {
    throw pathEscape('插件路徑不合法。');
  }
  return parts.join('/');
}

function assertSourceRel(rel) {
  const parts = normalizeRelative(rel);
  if (!parts[parts.length - 1].toLowerCase().endsWith('.sp')) {
    throw pathEscape('只能編譯 .sp 原始檔。');
  }
  return parts;
}

module.exports = {
  MAX_REL_LENGTH,
  isInside,
  normalizeRelative,
  resolveInside,
  extensionOf,
  assertExtension,
  assertPluginFileName,
  assertPluginRel,
  assertSourceRel,
  pathEscape,
};
