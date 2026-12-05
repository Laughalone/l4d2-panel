'use strict';

const fs = require('fs/promises');
const path = require('path');
const { assertPluginFileName, assertPluginRel, isInside } = require('./safe-path');
const { PanelError } = require('./errors');
const { createMetaCache, createSyncCache } = require('./plugin-meta');
const { listSourcemodCfgDir } = require('./plugin-cfg');

const MAX_LIST_META_LEN = 200;
const SKIP_PLUGIN_DIRS = new Set(['disabled', 'compiler_logs']);

function truncateListMeta(value) {
  if (value == null) return null;
  const s = String(value);
  return s.length > MAX_LIST_META_LEN ? s.slice(0, MAX_LIST_META_LEN) : s;
}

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

async function walkSmx(rootDir, curDir, baseRel, out, depth) {
  if (depth > 3 || out.length > 5000) return;
  let entries;
  try {
    entries = await fs.readdir(curDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    if (ent.name.startsWith('.') || ent.name.startsWith('-')) continue;
    const rel = baseRel ? `${baseRel}/${ent.name}` : ent.name;
    const abs = path.join(curDir, ent.name);
    if (!isInside(rootDir, abs)) continue;
    let st;
    try {
      st = await fs.lstat(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (!baseRel && SKIP_PLUGIN_DIRS.has(ent.name.toLowerCase())) continue;
      if (depth < 3) {
        await walkSmx(rootDir, abs, rel, out, depth + 1);
      }
      continue;
    }
    if (!st.isFile() || !ent.name.toLowerCase().endsWith('.smx')) continue;
    let checkedRel;
    try {
      checkedRel = assertPluginRel(rel);
    } catch {
      continue;
    }
    out.push({ name: checkedRel, size: st.size, mtime: Math.round(st.mtimeMs) });
  }
}

async function listSmx(dir) {
  try {
    const st = await fs.lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return { missing: true, files: [] };
  } catch (err) {
    if (err.code === 'ENOENT') return { missing: true, files: [] };
    throw err;
  }
  const files = [];
  await walkSmx(dir, dir, '', files, 1);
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
    const lower = ent.name.toLowerCase();
    if (ent.isDirectory() && (lower === 'include' || lower === 'compiled')) continue;
    const rel = baseRel ? `${baseRel}/${ent.name}` : ent.name;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      await walkSp(abs, rel, out, depth + 1);
      continue;
    }
    if (!ent.isFile() || !lower.endsWith('.sp')) continue;
    try {
      const st = await fs.stat(abs);
      out.push({
        name: ent.name,
        rel,
        abs,
        size: st.size,
        mtime: Math.round(st.mtimeMs),
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // Skip unreadable sources.
    }
  }
}

function sourceRank(src, baseLower) {
  const parts = src.rel.split('/');
  if (parts.length === 1) return 0;
  if (parts.length === 2 && parts[0].toLowerCase() === baseLower) return 1;
  return 2;
}

function matchSource(sources, pluginNameOrBase) {
  const baseName = path.posix.basename(String(pluginNameOrBase).replace(/\\/g, '/'));
  const baseLower = baseName.replace(/\.smx$/i, '').toLowerCase();
  const candidates = sources.filter(
    (src) => src.name.replace(/\.sp$/i, '').toLowerCase() === baseLower,
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const rankDiff = sourceRank(a, baseLower) - sourceRank(b, baseLower);
    if (rankDiff !== 0) return rankDiff;
    const lenDiff = a.rel.length - b.rel.length;
    if (lenDiff !== 0) return lenDiff;
    return a.rel.localeCompare(b.rel, 'en');
  });
  return candidates[0];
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

function createPlugins({ paths, metaCache: providedMetaCache, syncCache: providedSyncCache, maxEditBytes }) {
  const { gameDir, plugins, pluginsDisabled, scripting, stagingDir: staging } = paths;
  const metaCache = providedMetaCache || createMetaCache({ maxEntries: 512 });
  const syncCache = providedSyncCache || createSyncCache({ maxEntries: 512, maxBytes: maxEditBytes });

  function located(rel) {
    const parts = rel.split('/');
    const enabledAbs = path.join(plugins, ...parts);
    const disabledAbs = path.join(pluginsDisabled, ...parts);
    if (!isInside(plugins, enabledAbs) || !isInside(pluginsDisabled, disabledAbs)) {
      throw new PanelError('插件路徑不合法。', 'PATH_ESCAPE', 400);
    }
    return { enabledAbs, disabledAbs };
  }

  async function statRegularFile(file) {
    try {
      const st = await fs.lstat(file);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new PanelError('只處理一般檔案，不處理連結。', 'SYMLINK', 400);
      }
      return st;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async function statBinary(pluginName) {
    const rel = assertPluginRel(pluginName);
    const { enabledAbs, disabledAbs } = located(rel);
    const enStat = await statRegularFile(enabledAbs);
    const disStat = await statRegularFile(disabledAbs);
    if (enStat && disStat) {
      return { rel, where: 'both', size: enStat.size, mtime: Math.round(enStat.mtimeMs) };
    }
    if (enStat) {
      return { rel, where: 'enabled', size: enStat.size, mtime: Math.round(enStat.mtimeMs) };
    }
    if (disStat) {
      return { rel, where: 'disabled', size: disStat.size, mtime: Math.round(disStat.mtimeMs) };
    }
    throw new PanelError('找不到這個插件。', 'NOT_FOUND', 404);
  }

  async function collectSources(warnings) {
    const sources = [];
    try {
      const st = await fs.stat(scripting);
      if (!st.isDirectory()) {
        if (warnings) warnings.push('scripting 路徑不是目錄。');
      } else {
        await walkSp(scripting, '', sources, 0);
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        if (warnings) warnings.push('找不到 scripting 目錄，無法列出 .sp。');
      } else {
        throw err;
      }
    }
    return sources;
  }

  async function resolveSource(pluginName) {
    const rel = assertPluginRel(pluginName);
    const sources = await collectSources(null);
    const matched = matchSource(sources, rel);
    if (!matched) return null;
    return {
      plugin: rel,
      sourceRel: matched.rel,
      sourceName: matched.name,
      sourceMtime: matched.mtime,
      sourceSize: matched.size,
    };
  }

  async function list() {
    const warnings = [];
    const enabled = await listSmx(plugins);
    const disabled = await listSmx(pluginsDisabled);
    if (enabled.missing) warnings.push('找不到 plugins 目錄。');
    const sources = await collectSources(warnings);

    const byBase = new Map();
    for (const file of enabled.files) {
      const base = file.name.replace(/\.smx$/i, '').toLowerCase();
      byBase.set(base, {
        id: `bin:${file.name}`,
        base,
        binaryName: file.name,
        where: 'enabled',
        binaryMtime: file.mtime,
        binarySize: file.size,
      });
    }
    for (const file of disabled.files) {
      const base = file.name.replace(/\.smx$/i, '').toLowerCase();
      if (byBase.has(base)) {
        byBase.get(base).where = 'both';
      } else {
        byBase.set(base, {
          id: `dis:${file.name}`,
          base,
          binaryName: file.name,
          where: 'disabled',
          binaryMtime: file.mtime,
          binarySize: file.size,
        });
      }
    }

    const smCfgDir = await listSourcemodCfgDir(paths);
    const matchedRels = new Set();
    const items = [];
    for (const row of byBase.values()) {
      const matched = matchSource(sources, row.binaryName);
      let info = null;
      let infoResolved = null;
      let cfgSync = null;
      if (matched) {
        matchedRels.add(matched.rel);
        const parsed = await metaCache.getInfo(matched.abs, matched.mtimeMs, matched.size);
        if (parsed && parsed.found) {
          info = {
            name: truncateListMeta(parsed.name),
            author: truncateListMeta(parsed.author),
            version: truncateListMeta(parsed.version),
          };
          infoResolved = {
            name: Boolean(parsed.resolved?.name),
            author: Boolean(parsed.resolved?.author),
            version: Boolean(parsed.resolved?.version),
          };
        }
        cfgSync = await syncCache.getCfgSync({
          pluginRel: row.binaryName,
          source: matched,
          paths,
          smCfgDir,
        });
      }
      items.push({
        ...row,
        sourceRel: matched ? matched.rel : null,
        sourceName: matched ? matched.name : null,
        sourceMtime: matched ? matched.mtime : null,
        hasSource: Boolean(matched),
        info,
        infoResolved,
        cfgSync,
      });
    }

    const whereOrder = { enabled: 0, both: 1, disabled: 2 };
    items.sort((a, b) => {
      const diff = (whereOrder[a.where] ?? 9) - (whereOrder[b.where] ?? 9);
      if (diff !== 0) return diff;
      return a.binaryName.localeCompare(b.binaryName, 'en');
    });

    const unmatchedSources = sources
      .filter((src) => !matchedRels.has(src.rel))
      .map((src) => ({
        sourceRel: src.rel,
        sourceName: src.name,
        sourceMtime: src.mtime,
        size: src.size,
      }))
      .sort((a, b) => a.sourceRel.localeCompare(b.sourceRel, 'en'));

    return { items, unmatchedSources, warnings };
  }

  async function findStagedFile(destBaseName, stagedName) {
    if (stagedName) {
      const checked = assertPluginFileName(stagedName, '.smx');
      if (checked.toLowerCase() !== destBaseName.toLowerCase()) {
        throw new PanelError('暫存檔名與插件名稱不符。', 'PLUGIN', 400);
      }
      const abs = path.join(staging, checked);
      if (!isInside(staging, abs)) throw new PanelError('暫存路徑不合法。', 'PATH_ESCAPE', 400);
      return abs;
    }
    const exact = path.join(staging, destBaseName);
    if (!isInside(staging, exact)) throw new PanelError('暫存路徑不合法。', 'PATH_ESCAPE', 400);
    try {
      await fs.lstat(exact);
      return exact;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    let names;
    try {
      names = await fs.readdir(staging);
    } catch (err) {
      if (err.code === 'ENOENT') return exact;
      throw err;
    }
    const want = destBaseName.toLowerCase();
    const found = names.find((entry) => entry.toLowerCase() === want);
    if (!found) return exact;
    const matchedAbs = path.join(staging, found);
    if (!isInside(staging, matchedAbs)) throw new PanelError('暫存路徑不合法。', 'PATH_ESCAPE', 400);
    return matchedAbs;
  }

  async function deploy({ name, stagedName, user, backups }) {
    const rel = assertPluginRel(name);
    const baseFileName = path.posix.basename(rel);
    const stagedAbs = await findStagedFile(baseFileName, stagedName);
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
    const { enabledAbs: dest, disabledAbs } = located(rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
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
    const disabledAlso = await existsFile(disabledAbs);
    return { backup, gameRel: toGameRel(gameDir, dest), disabledAlso };
  }

  async function setEnabled({ name, enabled, user, backups }) {
    const rel = assertPluginRel(name);
    const { enabledAbs, disabledAbs } = located(rel);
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
    return { backup, gameRel: toGameRel(gameDir, to), fileName: rel };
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

  return { list, resolveSource, statBinary, deploy, setEnabled, rollback, metaCache, syncCache };
}

module.exports = { createPlugins, matchSource };
