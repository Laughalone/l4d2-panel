'use strict';

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const { PanelError } = require('./errors');
const { isInside } = require('./safe-path');
const { createMutex } = require('./mutex');
const { atomicWrite } = require('./atomic');
const { writeZipFile, readZipEntries } = require('./zip-writer');
const pkg = require('../package.json');

const BACKUP_ID_RE = /^l4d2-snapshot-[a-z0-9_-]{6,64}\.zip$/i;
const IMPORT_ID_RE = /^[a-f0-9]{20}$/;
const PORTABLE_PANEL_FILES = [
  'plugin-sources.json',
  'plugin-source-repos.json',
  'plugin-files.json',
  'workshop-maps.json',
];
const OPTIONAL_LAUNCH_FILE = 'launch.json';
const ROOT_TEXT_FILES = ['host.txt', 'motd.txt', 'mapcycle.txt', 'maplist.txt'];
const MAX_LOCAL_BACKUPS = 10;
const IMPORT_TTL_MS = 60 * 60 * 1000;

function formatStamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function inferWorkshopIdFromVpkName(fileName) {
  const m = /^(\d{6,15})\.vpk$/i.exec(String(fileName || '').trim());
  return m ? m[1] : '';
}

async function fileExistsRegular(absPath) {
  try {
    const st = await fsp.lstat(absPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

async function dirExistsRegular(absPath) {
  try {
    const st = await fsp.lstat(absPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

async function readJsonSafe(absPath) {
  try {
    return JSON.parse(await fsp.readFile(absPath, 'utf8'));
  } catch {
    return null;
  }
}

async function walkRegularFiles(rootAbs, relPrefix, { skipDirNames = new Set(), skipPredicate = null } = {}, out = []) {
  if (!(await dirExistsRegular(rootAbs))) return out;
  const entries = await fsp.readdir(rootAbs, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const abs = path.join(rootAbs, ent.name);
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (skipDirNames.has(ent.name.toLowerCase())) continue;
      await walkRegularFiles(abs, rel, { skipDirNames, skipPredicate }, out);
    } else if (ent.isFile()) {
      if (skipPredicate && skipPredicate(rel, ent.name)) continue;
      const st = await fsp.stat(abs);
      out.push({ abs, rel, size: st.size, mtime: st.mtime });
    }
  }
  return out;
}

function createServerBackupService({
  paths,
  launch,
  workshop,
  mapCatalog,
  audit,
  now,
  maxBackups = MAX_LOCAL_BACKUPS,
}) {
  const nowFn = now || (() => Date.now());
  const backupDir = path.join(paths.dataDir, 'server-backups');
  const importDir = path.join(backupDir, 'imports');
  const mutex = createMutex();
  const stagedImports = new Map();

  async function isServerRunning() {
    if (!launch || typeof launch.isRunning !== 'function') return false;
    try {
      const res = await launch.isRunning();
      return Boolean(res && res.running);
    } catch {
      return false;
    }
  }

  async function loadWorkshopMapIndex() {
    const mapFile = paths.workshopMapsFile || path.join(paths.dataDir, 'workshop-maps.json');
    const parsed = await readJsonSafe(mapFile);
    const byLowerFile = new Map();
    if (parsed && parsed.items && typeof parsed.items === 'object') {
      for (const [k, entry] of Object.entries(parsed.items)) {
        if (!entry || typeof entry.file !== 'string') continue;
        const pid = entry.publishedfileid != null ? String(entry.publishedfileid).trim() : '';
        if (!/^\d{1,20}$/.test(pid)) continue;
        byLowerFile.set(entry.file.trim().toLowerCase(), {
          publishedfileid: pid,
          title: typeof entry.title === 'string' ? entry.title : '',
          file: entry.file.trim(),
        });
        byLowerFile.set(k.toLowerCase(), {
          publishedfileid: pid,
          title: typeof entry.title === 'string' ? entry.title : '',
          file: entry.file.trim(),
        });
      }
    }
    return byLowerFile;
  }

  async function scanAddonsVpks(workshopMap) {
    const addonsDir = path.join(paths.gameDir, 'addons');
    const disabledDir = path.join(addonsDir, 'disabled');
    const workshopItems = [];
    const customVpks = [];
    const seenPid = new Set();

    async function scanDir(dirAbs, enabled) {
      if (!(await dirExistsRegular(dirAbs))) return;
      const entries = await fsp.readdir(dirAbs, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (ent.isSymbolicLink() || !ent.isFile() || !/\.vpk$/i.test(ent.name)) continue;
        const abs = path.join(dirAbs, ent.name);
        const st = await fsp.stat(abs);
        const mapped = workshopMap.get(ent.name.toLowerCase());
        const pid = (mapped && mapped.publishedfileid) || inferWorkshopIdFromVpkName(ent.name);
        if (pid) {
          if (!seenPid.has(`${pid}:${ent.name.toLowerCase()}`)) {
            seenPid.add(`${pid}:${ent.name.toLowerCase()}`);
            workshopItems.push({
              publishedfileid: pid,
              title: (mapped && mapped.title) || ent.name.replace(/\.vpk$/i, ''),
              file: ent.name,
              enabled,
              size: st.size,
            });
          }
        } else {
          const rel = enabled ? `addons/${ent.name}` : `addons/disabled/${ent.name}`;
          customVpks.push({ abs, rel, file: ent.name, enabled, size: st.size, mtime: st.mtime });
        }
      }
    }

    await scanDir(addonsDir, true);
    await scanDir(disabledDir, false);
    return { workshopItems, customVpks };
  }

  async function collectGameFiles({ includeCustomVpks = false } = {}) {
    const workshopMap = await loadWorkshopMapIndex();
    const { workshopItems, customVpks } = await scanAddonsVpks(workshopMap);
    const files = [];

    // 1. addons/ (all non-VPK folders & files such as sourcemod, metamod, stripper, .vdf, .dll)
    const addonsDir = path.join(paths.gameDir, 'addons');
    if (await dirExistsRegular(addonsDir)) {
      const topEntries = await fsp.readdir(addonsDir, { withFileTypes: true });
      topEntries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of topEntries) {
        if (ent.isSymbolicLink()) continue;
        const lower = ent.name.toLowerCase();
        const abs = path.join(addonsDir, ent.name);
        if (ent.isDirectory()) {
          if (lower === 'workshop' || lower === 'disabled') continue;
          const skipDirs = lower === 'sourcemod' ? new Set(['logs']) : new Set();
          await walkRegularFiles(abs, `addons/${ent.name}`, {
            skipDirNames: skipDirs,
            skipPredicate: (_rel, name) => /\.(log|bak)$/i.test(name),
          }, files);
        } else if (ent.isFile()) {
          if (/\.vpk$/i.test(ent.name)) continue;
          const st = await fsp.stat(abs);
          files.push({ abs, rel: `addons/${ent.name}`, size: st.size, mtime: st.mtime });
        }
      }
    }

    // 2. Optional non-workshop custom VPKs
    if (includeCustomVpks) {
      for (const v of customVpks) {
        files.push({ abs: v.abs, rel: v.rel, size: v.size, mtime: v.mtime });
      }
    }

    // 3. cfg/
    await walkRegularFiles(path.join(paths.gameDir, 'cfg'), 'cfg', {
      skipPredicate: (_rel, name) => /\.bak$/i.test(name),
    }, files);

    // 4. scripts/vscripts/ and ems/
    await walkRegularFiles(path.join(paths.gameDir, 'scripts', 'vscripts'), 'scripts/vscripts', {}, files);
    await walkRegularFiles(path.join(paths.gameDir, 'ems'), 'ems', {}, files);

    // 5. Root text files
    for (const name of ROOT_TEXT_FILES) {
      const abs = path.join(paths.gameDir, name);
      if (await fileExistsRegular(abs)) {
        const st = await fsp.stat(abs);
        files.push({ abs, rel: name, size: st.size, mtime: st.mtime });
      }
    }

    return {
      files,
      workshopItems,
      customVpks,
    };
  }

  async function estimate() {
    const workshopMap = await loadWorkshopMapIndex();
    const { workshopItems, customVpks } = await scanAddonsVpks(workshopMap);
    const customVpkBytes = customVpks.reduce((s, v) => s + v.size, 0);
    const workshopVpkBytes = workshopItems.reduce((s, v) => s + v.size, 0);
    const gameDirExists = await dirExistsRegular(paths.gameDir);
    return {
      gameDirExists,
      workshopCount: workshopItems.length,
      workshopVpkBytes,
      customVpkCount: customVpks.length,
      customVpkBytes,
      customVpks: customVpks.map((v) => ({ file: v.file, enabled: v.enabled, size: v.size })),
    };
  }

  async function readManifestFromZip(zipAbs) {
    const entries = await readZipEntries(zipAbs, {
      filter: (name) => name === 'manifest.json',
      maxEntryBytes: 4 * 1024 * 1024,
      maxTotalBytes: 4 * 1024 * 1024,
    });
    const mf = entries.find((e) => e.name === 'manifest.json');
    if (!mf) throw new PanelError('此 .zip 檔案缺少 manifest.json，不是有效的 L4D2 面板遷移備份檔。', 'BACKUP_INVALID', 400);
    let parsed;
    try {
      parsed = JSON.parse(mf.data.toString('utf8'));
    } catch {
      throw new PanelError('備份檔內的 manifest.json 格式損壞。', 'BACKUP_INVALID', 400);
    }
    if (!parsed || parsed.format !== 'l4d2-panel-snapshot') {
      throw new PanelError('此 .zip 檔案不是本面板建立的伺服器遷移備份。', 'BACKUP_INVALID', 400);
    }
    return parsed;
  }

  async function listBackups() {
    await fsp.mkdir(backupDir, { recursive: true });
    const entries = await fsp.readdir(backupDir, { withFileTypes: true });
    const items = [];
    for (const ent of entries) {
      if (!ent.isFile() || !BACKUP_ID_RE.test(ent.name)) continue;
      const abs = path.join(backupDir, ent.name);
      try {
        const st = await fsp.stat(abs);
        let manifest = null;
        try {
          manifest = await readManifestFromZip(abs);
        } catch {
          manifest = null;
        }
        items.push({
          id: ent.name,
          size: st.size,
          createdAt: (manifest && manifest.createdAt) || st.mtime.toISOString(),
          note: (manifest && manifest.note) || '',
          panelVersion: (manifest && manifest.panelVersion) || '',
          gameFileCount: (manifest && manifest.gameFileCount) || 0,
          panelDataFiles: (manifest && manifest.panelDataFiles) || [],
          workshopCount: Array.isArray(manifest && manifest.workshopItems) ? manifest.workshopItems.length : 0,
          customVpkCount: Array.isArray(manifest && manifest.includedCustomVpks) ? manifest.includedCustomVpks.length : 0,
          includesLaunch: Boolean(manifest && manifest.includesLaunch),
        });
      } catch {
        // Skip unreadable entries
      }
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const est = await estimate();
    return { items, estimate: est };
  }

  async function pruneOldBackups() {
    const entries = await fsp.readdir(backupDir, { withFileTypes: true });
    const zips = [];
    for (const ent of entries) {
      if (!ent.isFile() || !BACKUP_ID_RE.test(ent.name)) continue;
      const abs = path.join(backupDir, ent.name);
      const st = await fsp.stat(abs).catch(() => null);
      if (st) zips.push({ name: ent.name, abs, mtimeMs: st.mtimeMs });
    }
    zips.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of zips.slice(maxBackups)) {
      await fsp.rm(old.abs, { force: true }).catch(() => {});
    }
  }

  async function createBackup({ note = '', includeCustomVpks = false, includeLaunch = true, user = '' } = {}) {
    return mutex(async () => {
      if (!(await dirExistsRegular(paths.gameDir))) {
        throw new PanelError('找不到遊戲目錄（left4dead2），無法建立伺服器備份。', 'GAME_DIR_MISSING', 400);
      }
      await fsp.mkdir(backupDir, { recursive: true });
      const nowMs = nowFn();
      const createdAt = new Date(nowMs).toISOString();
      const cleanNote = String(note || '').trim().slice(0, 120);
      const { files, workshopItems, customVpks } = await collectGameFiles({ includeCustomVpks: Boolean(includeCustomVpks) });

      const zipEntries = [];
      for (const f of files) {
        zipEntries.push({ name: `game/${f.rel}`, absPath: f.abs, mtime: f.mtime });
      }

      const panelDataFiles = [];
      const panelCandidates = includeLaunch
        ? [...PORTABLE_PANEL_FILES, OPTIONAL_LAUNCH_FILE]
        : [...PORTABLE_PANEL_FILES];
      for (const fn of panelCandidates) {
        const abs = path.join(paths.dataDir, fn);
        if (await fileExistsRegular(abs)) {
          const st = await fsp.stat(abs);
          zipEntries.push({ name: `panel-data/${fn}`, absPath: abs, mtime: st.mtime });
          panelDataFiles.push(fn);
        }
      }

      const manifest = {
        format: 'l4d2-panel-snapshot',
        version: 1,
        panelVersion: pkg.version || '',
        createdAt,
        note: cleanNote,
        gameFileCount: files.length,
        panelDataFiles,
        includesLaunch: panelDataFiles.includes(OPTIONAL_LAUNCH_FILE),
        workshopItems: workshopItems.map((w) => ({
          publishedfileid: w.publishedfileid,
          title: w.title,
          file: w.file,
          enabled: w.enabled,
        })),
        includedCustomVpks: includeCustomVpks ? customVpks.map((v) => v.file) : [],
        skippedCustomVpks: includeCustomVpks ? [] : customVpks.map((v) => ({ file: v.file, size: v.size })),
      };

      zipEntries.unshift({
        name: 'manifest.json',
        buf: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
        mtime: new Date(nowMs),
      });

      const id = `l4d2-snapshot-${formatStamp(nowMs)}-${crypto.randomBytes(2).toString('hex')}.zip`;
      const destAbs = path.join(backupDir, id);
      const written = await writeZipFile(destAbs, zipEntries);
      await pruneOldBackups();

      if (audit) {
        await audit.write({
          user,
          action: 'server_backup.create',
          ok: true,
          detail: {
            id,
            size: written.size,
            gameFiles: files.length,
            workshopCount: workshopItems.length,
            includeCustomVpks: Boolean(includeCustomVpks),
          },
        });
      }

      return {
        id,
        size: written.size,
        createdAt,
        note: cleanNote,
        gameFileCount: files.length,
        panelDataFiles,
        workshopCount: workshopItems.length,
        customVpkCount: manifest.includedCustomVpks.length,
        includesLaunch: manifest.includesLaunch,
      };
    });
  }

  function resolveBackupPath(id) {
    if (typeof id !== 'string' || !BACKUP_ID_RE.test(id)) {
      throw new PanelError('備份檔名稱不合法。', 'BACKUP_ID', 400);
    }
    const abs = path.resolve(backupDir, id);
    if (!isInside(backupDir, abs)) {
      throw new PanelError('備份檔路徑不合法。', 'PATH_ESCAPE', 400);
    }
    return abs;
  }

  async function getBackupFile(id) {
    const abs = resolveBackupPath(id);
    if (!(await fileExistsRegular(abs))) {
      throw new PanelError('找不到指定的備份檔。', 'NOT_FOUND', 404);
    }
    return { id, abs };
  }

  async function deleteBackup(id, { user = '' } = {}) {
    return mutex(async () => {
      const abs = resolveBackupPath(id);
      if (!(await fileExistsRegular(abs))) {
        throw new PanelError('找不到指定的備份檔。', 'NOT_FOUND', 404);
      }
      await fsp.rm(abs, { force: true });
      if (audit) {
        await audit.write({
          user,
          action: 'server_backup.delete',
          ok: true,
          detail: { id },
        });
      }
      return { removed: true };
    });
  }

  async function cleanupExpiredImports() {
    const cutoff = nowFn() - IMPORT_TTL_MS;
    for (const [impId, rec] of stagedImports.entries()) {
      if (rec.createdAt < cutoff) {
        stagedImports.delete(impId);
        await fsp.rm(rec.abs, { force: true }).catch(() => {});
      }
    }
  }

  async function findMissingWorkshopItems(workshopItems) {
    if (!Array.isArray(workshopItems) || workshopItems.length === 0) return [];
    const addonsDir = path.join(paths.gameDir, 'addons');
    const disabledDir = path.join(addonsDir, 'disabled');
    const missing = [];
    for (const item of workshopItems) {
      if (!item || !item.publishedfileid || !item.file) continue;
      const inEnabled = await fileExistsRegular(path.join(addonsDir, item.file));
      const inDisabled = await fileExistsRegular(path.join(disabledDir, item.file));
      if (!inEnabled && !inDisabled) {
        missing.push(item);
      }
    }
    return missing;
  }

  async function inspectZipInternal(zipAbs, meta = {}) {
    const manifest = await readManifestFromZip(zipAbs);
    const st = await fsp.stat(zipAbs);
    const missingWorkshopItems = await findMissingWorkshopItems(manifest.workshopItems || []);
    const running = await isServerRunning();
    const gameDirExists = await dirExistsRegular(paths.gameDir);
    return {
      ...meta,
      size: st.size,
      manifest,
      missingWorkshopItems,
      serverRunning: running,
      gameDirExists,
    };
  }

  async function stageImportBuffer(zipBuf, { fileName = 'upload.zip' } = {}) {
    await cleanupExpiredImports();
    if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
      throw new PanelError('請上傳有效的 .zip 備份檔。', 'BACKUP_ZIP', 400);
    }
    await fsp.mkdir(importDir, { recursive: true });
    const importId = crypto.randomBytes(10).toString('hex');
    const abs = path.join(importDir, `${importId}.zip`);
    await fsp.writeFile(abs, zipBuf);
    try {
      const preview = await inspectZipInternal(abs, { importId, fileName: String(fileName || 'upload.zip') });
      stagedImports.set(importId, { importId, abs, createdAt: nowFn() });
      return preview;
    } catch (err) {
      await fsp.rm(abs, { force: true }).catch(() => {});
      throw err;
    }
  }

  async function inspectBackup({ id = '', importId = '' } = {}) {
    if (id) {
      const abs = resolveBackupPath(id);
      if (!(await fileExistsRegular(abs))) {
        throw new PanelError('找不到指定的備份檔。', 'NOT_FOUND', 404);
      }
      return inspectZipInternal(abs, { id });
    }
    if (importId && IMPORT_ID_RE.test(importId)) {
      const rec = stagedImports.get(importId);
      if (!rec || !(await fileExistsRegular(rec.abs))) {
        throw new PanelError('上傳的備份檔已過期，請重新上傳。', 'NOT_FOUND', 404);
      }
      return inspectZipInternal(rec.abs, { importId });
    }
    throw new PanelError('請指定要檢視的備份檔。', 'BACKUP_ID', 400);
  }

  async function restoreBackup({ id = '', importId = '', restoreLaunch = true, user = '' } = {}) {
    return mutex(async () => {
      if (await isServerRunning()) {
        throw new PanelError('伺服器正在運行中，請先停止伺服器後再還原備份。', 'SERVER_RUNNING', 409);
      }

      let zipAbs;
      let isImport = false;
      if (id) {
        zipAbs = resolveBackupPath(id);
        if (!(await fileExistsRegular(zipAbs))) {
          throw new PanelError('找不到指定的備份檔。', 'NOT_FOUND', 404);
        }
      } else if (importId && IMPORT_ID_RE.test(importId)) {
        const rec = stagedImports.get(importId);
        if (!rec || !(await fileExistsRegular(rec.abs))) {
          throw new PanelError('上傳的備份檔已過期，請重新上傳。', 'NOT_FOUND', 404);
        }
        zipAbs = rec.abs;
        isImport = true;
      } else {
        throw new PanelError('請指定要還原的備份檔。', 'BACKUP_ID', 400);
      }

      const manifest = await readManifestFromZip(zipAbs);
      const entries = await readZipEntries(zipAbs);

      await fsp.mkdir(paths.gameDir, { recursive: true });
      await fsp.mkdir(paths.dataDir, { recursive: true });

      const allowedPanelSet = new Set(
        restoreLaunch ? [...PORTABLE_PANEL_FILES, OPTIONAL_LAUNCH_FILE] : PORTABLE_PANEL_FILES,
      );

      let gameFilesRestored = 0;
      const panelFilesRestored = [];

      for (const ent of entries) {
        if (ent.name === 'manifest.json') continue;
        if (ent.name.startsWith('game/')) {
          const rel = ent.name.slice('game/'.length);
          const destAbs = path.resolve(paths.gameDir, ...rel.split('/'));
          if (!isInside(paths.gameDir, destAbs)) {
            throw new PanelError(`還原路徑超出遊戲目錄：${rel}`, 'PATH_ESCAPE', 400);
          }
          await fsp.mkdir(path.dirname(destAbs), { recursive: true });
          try {
            const st = await fsp.lstat(destAbs);
            if (st.isSymbolicLink() || st.isDirectory()) {
              throw new PanelError(`目標位置不是一般檔案：${rel}`, 'BACKUP_RESTORE', 400);
            }
          } catch (err) {
            if (err.code !== 'ENOENT') throw err;
          }
          await atomicWrite(destAbs, ent.data);
          gameFilesRestored += 1;
          continue;
        }
        if (ent.name.startsWith('panel-data/')) {
          const fn = ent.name.slice('panel-data/'.length);
          if (!allowedPanelSet.has(fn)) continue;
          const destAbs = path.resolve(paths.dataDir, fn);
          if (!isInside(paths.dataDir, destAbs)) continue;
          // Validate JSON before overwriting
          try {
            JSON.parse(ent.data.toString('utf8'));
          } catch {
            continue;
          }
          await atomicWrite(destAbs, ent.data);
          panelFilesRestored.push(fn);
        }
      }

      if (workshop && workshop.mapping && typeof workshop.mapping.load === 'function') {
        await workshop.mapping.load().catch(() => {});
      }
      if (mapCatalog && typeof mapCatalog.invalidate === 'function') {
        mapCatalog.invalidate();
      }
      if (isImport) {
        stagedImports.delete(importId);
        await fsp.rm(zipAbs, { force: true }).catch(() => {});
      }

      const missingWorkshopItems = await findMissingWorkshopItems(manifest.workshopItems || []);

      if (audit) {
        await audit.write({
          user,
          action: 'server_backup.restore',
          ok: true,
          detail: {
            source: id || `import:${importId}`,
            gameFilesRestored,
            panelFilesRestored,
            missingWorkshopCount: missingWorkshopItems.length,
          },
        });
      }

      return {
        ok: true,
        gameFilesRestored,
        panelFilesRestored,
        missingWorkshopItems,
      };
    });
  }

  return {
    estimate,
    listBackups,
    createBackup,
    getBackupFile,
    deleteBackup,
    stageImportBuffer,
    inspectBackup,
    restoreBackup,
  };
}

module.exports = {
  createServerBackupService,
  inferWorkshopIdFromVpkName,
};
