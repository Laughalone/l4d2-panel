'use strict';

const fs = require('fs/promises');
const path = require('path');
const { isInside } = require('../safe-path');
const { hashFile } = require('./checksum');
const { parseVersion } = require('./version');
const { updateError } = require('./download');

const SKIP_DIRS = new Set(['node_modules', 'data', 'certs', '.git']);
const SKIP_FILES = new Set(['config.json', '.env']);
const MANAGED_DIRS = new Set(['src', 'public', 'scripts', 'test', '.github']);

function shouldSkipRel(rel) {
  const parts = String(rel || '').split(/[\\/]/).filter((part) => part.length > 0);
  if (parts.length === 0) return true;
  if (parts.some((part) => SKIP_DIRS.has(part))) return true;
  const base = parts[parts.length - 1].toLowerCase();
  if (SKIP_FILES.has(parts[parts.length - 1]) || SKIP_FILES.has(base)) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.pfx') || base.endsWith('.p12')) return true;
  return false;
}

function isManagedRel(rel) {
  const top = String(rel).split('/')[0];
  return MANAGED_DIRS.has(top);
}

function assertParts(rel) {
  const parts = String(rel).split('/');
  if (parts.length === 0 || parts.some((part) => !part || part === '.' || part === '..')) {
    throw updateError('更新路徑不合法。', 'UPDATE_PATH', 400);
  }
  return parts;
}

async function assertNoSymlink(root, parts) {
  let current = path.resolve(root);
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    if (!isInside(root, current)) throw updateError('更新路徑超出目錄。', 'UPDATE_PATH', 400);
    let st;
    try {
      st = await fs.lstat(current);
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    if (st.isSymbolicLink()) throw updateError(`拒絕符號連結：${parts.slice(0, i + 1).join('/')}`, 'UPDATE_LINK', 400);
  }
}

async function listFiles(root) {
  const files = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        if (shouldSkipRel(rel)) continue;
        throw updateError(`拒絕符號連結：${rel}`, 'UPDATE_LINK', 400);
      }
      if (entry.isDirectory()) {
        if (shouldSkipRel(rel)) continue;
        await walk(abs);
        continue;
      }
      if (!entry.isFile() || shouldSkipRel(rel)) continue;
      files.push(rel);
    }
  }
  await walk(root);
  files.sort();
  return files;
}

async function copyRel(fromRoot, toRoot, rel) {
  const parts = assertParts(rel);
  if (shouldSkipRel(rel)) return;
  const from = path.resolve(fromRoot, ...parts);
  const to = path.resolve(toRoot, ...parts);
  if (!isInside(fromRoot, from) || !isInside(toRoot, to)) {
    throw updateError('更新路徑超出目錄。', 'UPDATE_PATH', 400);
  }
  await assertNoSymlink(fromRoot, parts);
  await assertNoSymlink(toRoot, parts.slice(0, -1));
  const destStat = await fs.lstat(to).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (destStat && destStat.isSymbolicLink()) throw updateError('拒絕寫入符號連結。', 'UPDATE_LINK', 400);
  await fs.mkdir(path.dirname(to), { recursive: true });
  let last;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.copyFile(from, to);
      return;
    } catch (err) {
      last = err;
      if (err.code !== 'EBUSY' && err.code !== 'EPERM') throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  throw last;
}

async function removeRel(root, rel) {
  const parts = assertParts(rel);
  if (!isManagedRel(rel) || shouldSkipRel(rel)) return;
  const target = path.resolve(root, ...parts);
  if (!isInside(root, target)) throw updateError('更新路徑超出目錄。', 'UPDATE_PATH', 400);
  await assertNoSymlink(root, parts);
  await fs.rm(target, { force: true });
}

async function syncTree(fromRoot, toRoot) {
  const sourceFiles = await listFiles(fromRoot);
  const sourceSet = new Set(sourceFiles);
  for (const rel of sourceFiles) await copyRel(fromRoot, toRoot, rel);
  const destFiles = await listFiles(toRoot);
  for (const rel of destFiles) {
    if (isManagedRel(rel) && !sourceSet.has(rel)) await removeRel(toRoot, rel);
  }
  return sourceFiles;
}

async function backupTree(panelRoot, backupDir) {
  await fs.rm(backupDir, { recursive: true, force: true });
  await fs.mkdir(backupDir, { recursive: true });
  const files = await listFiles(panelRoot);
  for (const rel of files) await copyRel(panelRoot, backupDir, rel);
  return files;
}

async function readStagedVersion(stagingDir) {
  let pkg;
  try {
    pkg = JSON.parse(await fs.readFile(path.join(stagingDir, 'package.json'), 'utf8'));
  } catch {
    throw updateError('更新包缺少 package.json。', 'UPDATE_PACKAGE', 400);
  }
  const parsed = parseVersion(pkg && typeof pkg.version === 'string' ? pkg.version : '');
  if (!parsed) throw updateError('更新包的版本號不合法。', 'UPDATE_PACKAGE', 400);
  try {
    await fs.access(path.join(stagingDir, 'src', 'index.js'));
  } catch {
    throw updateError('更新包缺少 src/index.js。', 'UPDATE_PACKAGE', 400);
  }
  return parsed.raw;
}

function dependencySignature(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const clone = JSON.parse(JSON.stringify(data));
  delete clone.version;
  if (clone.packages && typeof clone.packages === 'object' && clone.packages['']) {
    delete clone.packages[''].version;
  }
  return JSON.stringify(clone);
}

async function readText(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function lockfileChanged(installRoot, stagingRoot) {
  const current = await readText(path.join(installRoot, 'package-lock.json'));
  const next = await readText(path.join(stagingRoot, 'package-lock.json'));
  if (current == null && next == null) return false;
  if (current == null || next == null) return true;
  const left = dependencySignature(current);
  const right = dependencySignature(next);
  if (left == null || right == null) return current !== next;
  return left !== right;
}

function backupStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function pruneBackups(parent, keep) {
  const limit = Number.isInteger(keep) ? keep : 3;
  let names;
  try {
    names = await fs.readdir(parent);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const dirs = [];
  for (const name of names) {
    if (!/^[0-9]{8}T[0-9]{6}Z-/.test(name)) continue;
    const abs = path.join(parent, name);
    const st = await fs.lstat(abs).catch(() => null);
    if (st && st.isDirectory() && !st.isSymbolicLink()) dirs.push(name);
  }
  dirs.sort();
  const stale = dirs.slice(0, Math.max(0, dirs.length - Math.max(1, limit)));
  for (const name of stale) await fs.rm(path.join(parent, name), { recursive: true, force: true });
  return stale;
}

function parseBackupAt(name) {
  const m = /^([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z-/.exec(String(name || ''));
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
}

async function findLatestBackup(parent, currentVersion = '') {
  let names;
  try {
    names = await fs.readdir(parent);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const dirs = [];
  for (const name of names) {
    if (!/^[0-9]{8}T[0-9]{6}Z-/.test(name)) continue;
    const abs = path.join(parent, name);
    const st = await fs.lstat(abs).catch(() => null);
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      dirs.push({ name, abs, st });
    }
  }
  dirs.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  for (const item of dirs) {
    let ver;
    try {
      ver = await readStagedVersion(item.abs);
    } catch {
      continue;
    }
    if (currentVersion && ver === currentVersion) continue;
    return {
      name: item.name,
      dir: item.abs,
      version: ver,
      at: parseBackupAt(item.name) || item.st.mtime.toISOString(),
    };
  }
  return null;
}

module.exports = {
  shouldSkipRel,
  isManagedRel,
  listFiles,
  syncTree,
  backupTree,
  lockfileChanged,
  backupStamp,
  pruneBackups,
  readStagedVersion,
  findLatestBackup,
};
