'use strict';

const fs = require('fs/promises');
const path = require('path');
const { assertPluginFileName, isInside } = require('./safe-path');
const { PanelError } = require('./errors');

function toGameRel(gameDir, abs) {
  const rel = path.relative(gameDir, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new PanelError('路徑超出遊戲目錄。', 'PATH_ESCAPE', 400);
  }
  return rel.split(path.sep).join('/');
}

async function existsFile(file) {
  try {
    const st = await fs.lstat(file);
    return st.isFile() && !st.isSymbolicLink();
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function listSmx(dir) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return { missing: true, files: [] };
    throw err;
  }
  const files = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.smx')) continue;
    try {
      assertPluginFileName(name, '.smx');
    } catch {
      continue;
    }
    const abs = path.join(dir, name);
    if (!isInside(dir, abs)) continue;
    try {
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      files.push({ name, size: st.size, mtime: Math.round(st.mtimeMs) });
    } catch {
      // Skip unreadable entries.
    }
  }
  return { missing: false, files };
}

async function walkSp(dir, baseRel, out, depth) {
  if (depth > 8 || out.length > 5000) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    if (ent.name.startsWith('.') || ent.name.startsWith('-')) continue;
    if (ent.name.toLowerCase() === 'include') continue;
    const rel = baseRel ? `${baseRel}/${ent.name}` : ent.name;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      await walkSp(abs, rel, out, depth + 1);
      continue;
    }
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.sp')) continue;
    try {
      const st = await fs.stat(abs);
      out.push({
        name: ent.name,
        rel,
        size: st.size,
        mtime: Math.round(st.mtimeMs),
      });
    } catch {
      // Skip unreadable sources.
    }
  }
}

async function moveReplace(src, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  if (await existsFile(dest)) await fs.rm(dest);
  try {
    await fs.rename(src, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fs.copyFile(src, dest);
    await fs.unlink(src);
  }
}

function createPlugins({ paths }) {
  const { gameDir, plugins, pluginsDisabled, scripting, stagingDir: staging } = paths;

  function located(name) {
    const enabledAbs = path.join(plugins, name);
    const disabledAbs = path.join(pluginsDisabled, name);
    if (!isInside(plugins, enabledAbs) || !isInside(pluginsDisabled, disabledAbs)) {
      throw new PanelError('插件路徑不合法。', 'PATH_ESCAPE', 400);
    }
    return { enabledAbs, disabledAbs };
  }

  async function list() {
    const warnings = [];
    const enabled = await listSmx(plugins);
    const disabled = await listSmx(pluginsDisabled);
    if (enabled.missing) warnings.push('找不到 plugins 目錄。');
    const sources = [];
    try {
      const st = await fs.stat(scripting);
      if (!st.isDirectory()) warnings.push('scripting 路徑不是目錄。');
      else await walkSp(scripting, '', sources, 0);
    } catch (err) {
      if (err.code === 'ENOENT') warnings.push('找不到 scripting 目錄，無法列出 .sp。');
      else throw err;
    }

    let stagedNames = [];
    try {
      stagedNames = await fs.readdir(staging);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const staged = new Map();
    for (const name of stagedNames) {
      if (!name.toLowerCase().endsWith('.smx')) continue;
      try {
        const st = await fs.lstat(path.join(staging, name));
        if (st.isSymbolicLink() || !st.isFile()) continue;
        staged.set(name.toLowerCase(), { name, size: st.size, mtime: Math.round(st.mtimeMs) });
      } catch {
        // Ignore unreadable staged files.
      }
    }

    const byBase = new Map();
    const ensure = (base) => {
      if (!byBase.has(base)) {
        byBase.set(base, {
          id: base,
          base,
          sourceRel: null,
          sourceName: null,
          sourceMtime: null,
          binaryName: `${base}.smx`,
          binaryWhere: 'missing',
          binaryMtime: null,
          binarySize: null,
          stagedName: null,
          stagedMtime: null,
          stagedSize: null,
          stale: false,
          uncompiled: false,
          pendingDeploy: false,
          basenameConflict: false,
        });
      }
      return byBase.get(base);
    };

    for (const file of enabled.files) {
      const base = file.name.replace(/\.smx$/i, '').toLowerCase();
      const row = ensure(base);
      row.binaryName = file.name;
      row.binaryWhere = 'enabled';
      row.binaryMtime = file.mtime;
      row.binarySize = file.size;
      row.id = `bin:${file.name}`;
    }
    for (const file of disabled.files) {
      const base = file.name.replace(/\.smx$/i, '').toLowerCase();
      const row = ensure(base);
      if (row.binaryWhere === 'enabled') row.binaryWhere = 'both';
      else {
        row.binaryName = file.name;
        row.binaryWhere = 'disabled';
        row.binaryMtime = file.mtime;
        row.binarySize = file.size;
        row.id = `dis:${file.name}`;
      }
    }

    const sourceCount = new Map();
    for (const src of sources) {
      const base = src.name.replace(/\.sp$/i, '').toLowerCase();
      sourceCount.set(base, (sourceCount.get(base) || 0) + 1);
    }

    const items = [];
    const used = new Set();
    for (const src of sources) {
      const baseKey = src.name.replace(/\.sp$/i, '').toLowerCase();
      const row = { ...ensure(baseKey) };
      row.id = `src:${src.rel}`;
      row.sourceRel = src.rel;
      row.sourceName = src.name;
      row.sourceMtime = src.mtime;
      row.basenameConflict = sourceCount.get(baseKey) > 1;
      const stage = staged.get(`${baseKey}.smx`);
      if (stage) {
        row.stagedName = stage.name;
        row.stagedMtime = stage.mtime;
        row.stagedSize = stage.size;
      }
      row.uncompiled = row.binaryWhere === 'missing';
      row.stale = row.binaryMtime != null && src.mtime > row.binaryMtime + 1000;
      row.pendingDeploy = row.stagedMtime != null && (row.binaryMtime == null || row.stagedMtime > row.binaryMtime + 1000);
      items.push(row);
      used.add(baseKey);
    }
    for (const [baseKey, row] of byBase) {
      if (used.has(baseKey)) continue;
      const stage = staged.get(row.binaryName.toLowerCase());
      if (stage) {
        row.stagedName = stage.name;
        row.stagedMtime = stage.mtime;
        row.stagedSize = stage.size;
        row.pendingDeploy = row.binaryMtime == null || stage.mtime > row.binaryMtime + 1000;
      }
      items.push(row);
    }
    items.sort((a, b) => (a.sourceRel || a.binaryName).localeCompare(b.sourceRel || b.binaryName, 'en'));
    return { items, warnings };
  }

  async function deploy({ name, user, backups }) {
    const fileName = assertPluginFileName(name, '.smx');
    const stagedAbs = path.join(staging, fileName);
    if (!isInside(staging, stagedAbs)) throw new PanelError('暫存路徑不合法。', 'PATH_ESCAPE', 400);
    let stagedStat;
    try {
      stagedStat = await fs.lstat(stagedAbs);
    } catch (err) {
      if (err.code === 'ENOENT') throw new PanelError('尚未編譯這個插件，找不到暫存的 .smx。', 'NOT_FOUND', 404);
      throw err;
    }
    if (stagedStat.isSymbolicLink() || !stagedStat.isFile() || stagedStat.size === 0) {
      throw new PanelError('暫存的 .smx 不可用。', 'NOT_FOUND', 400);
    }
    const dest = path.join(plugins, fileName);
    if (!isInside(plugins, dest)) throw new PanelError('插件路徑不合法。', 'PATH_ESCAPE', 400);
    await fs.mkdir(plugins, { recursive: true });
    let backup = null;
    if (await existsFile(dest)) {
      backup = await backups.add({
        kind: 'plugin-deploy',
        gameRel: toGameRel(gameDir, dest),
        user,
        sourceAbs: dest,
      });
    }
    await fs.copyFile(stagedAbs, dest);
    const disabledAlso = await existsFile(path.join(pluginsDisabled, fileName));
    return { backup, gameRel: toGameRel(gameDir, dest), disabledAlso };
  }

  async function setEnabled({ name, enabled, user, backups }) {
    const fileName = assertPluginFileName(name, '.smx');
    const { enabledAbs, disabledAbs } = located(fileName);
    const from = enabled ? disabledAbs : enabledAbs;
    const to = enabled ? enabledAbs : disabledAbs;
    let fromStat;
    try {
      fromStat = await fs.lstat(from);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new PanelError(enabled ? '停用資料夾中沒有這個插件。' : 'plugins 中沒有這個插件。', 'NOT_FOUND', 404);
      }
      throw err;
    }
    if (fromStat.isSymbolicLink() || !fromStat.isFile()) {
      throw new PanelError('只處理一般檔案，不處理連結。', 'SYMLINK', 400);
    }
    if (await existsFile(to)) {
      throw new PanelError('啟用與停用資料夾都有同名檔，請先整理後再切換。', 'CONFLICT', 409);
    }
    const backup = await backups.add({
      kind: enabled ? 'plugin-enable' : 'plugin-disable',
      gameRel: toGameRel(gameDir, from),
      user,
      sourceAbs: from,
    });
    await moveReplace(from, to);
    return { backup, gameRel: toGameRel(gameDir, to), fileName };
  }

  async function rollback({ backupAbs, gameRel, user, backups }) {
    const dest = path.resolve(gameDir, ...gameRel.split('/'));
    let backup = null;
    if (await existsFile(dest)) {
      backup = await backups.add({ kind: 'pre-rollback', gameRel, user, sourceAbs: dest });
    } else {
      await fs.mkdir(path.dirname(dest), { recursive: true });
    }
    await fs.copyFile(backupAbs, dest);
    return { backup, gameRel };
  }

  return { list, deploy, setEnabled, rollback };
}

module.exports = { createPlugins };
