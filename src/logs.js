'use strict';

const fs = require('fs/promises');
const path = require('path');
const { isInside, normalizeRelative } = require('./safe-path');
const { PanelError } = require('./errors');

const DEFAULT_RETENTION_DAYS = 180;
const DAY_MS = 86400000;
const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LOG_FILE_RE = /\.(log|txt)$/i;

async function resolveMaybeReal(target) {
  const abs = path.resolve(target);
  try {
    return await fs.realpath(abs);
  } catch {
    return abs;
  }
}

function groupFiles(files) {
  const server = files.filter((file) => file.root === 'server' || file.root === 'console');
  const sourcemod = files.filter((file) => file.root === 'sourcemod');
  server.sort((a, b) => b.mtime - a.mtime);
  sourcemod.sort((a, b) => b.mtime - a.mtime);
  return { server, sourcemod };
}

function createLogs({
  paths,
  retentionDays = DEFAULT_RETENTION_DAYS,
  audit = null,
  dataDir = null,
  panelRoot = null,
  quiet = false,
  now = () => Date.now(),
}) {
  const roots = {
    server: paths.serverLogs,
    sourcemod: paths.sourcemodLogs,
  };
  const safeDataDir = dataDir || paths.dataDir || null;
  const safePanelRoot = panelRoot || paths.panelRoot || null;
  let retentionTimer = null;

  async function writeAudit(ok, detail) {
    if (!audit) return;
    try {
      await audit.write({
        user: 'system',
        ip: 'local',
        action: 'logs.purge',
        ok,
        detail,
      });
    } catch (err) {
      if (!quiet) console.error(`稽核寫入失敗：${err.message || err}`);
    }
  }

  async function list() {
    const files = [];
    for (const [root, dir] of Object.entries(roots)) {
      if (!dir) continue;
      let names;
      try {
        names = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      for (const ent of names) {
        if (ent.isSymbolicLink() || !ent.isFile()) continue;
        if (!LOG_FILE_RE.test(ent.name) || ent.name.startsWith('.')) continue;
        const abs = path.join(dir, ent.name);
        if (!isInside(dir, abs)) continue;
        try {
          const st = await fs.lstat(abs);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          files.push({ root, name: ent.name, size: st.size, mtime: Math.round(st.mtimeMs) });
        } catch {
          // Skip unreadable logs.
        }
      }
    }
    if (paths.consoleLog) {
      try {
        const st = await fs.lstat(paths.consoleLog);
        if (!st.isSymbolicLink() && st.isFile()) {
          files.push({
            root: 'console',
            name: path.basename(paths.consoleLog),
            size: st.size,
            mtime: Math.round(st.mtimeMs),
          });
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    files.sort((a, b) => b.mtime - a.mtime);
    return files;
  }

  async function listGrouped() {
    const files = await list();
    return { files, groups: groupFiles(files) };
  }

  async function resolve(root, name) {
    if (root === 'console') {
      if (!paths.consoleLog) throw new PanelError('找不到日誌。', 'NOT_FOUND', 404);
      const base = path.basename(paths.consoleLog);
      if (name !== base) throw new PanelError('找不到日誌。', 'NOT_FOUND', 404);
      return paths.consoleLog;
    }
    const dir = roots[root];
    if (!dir) throw new PanelError('找不到日誌。', 'NOT_FOUND', 404);
    const parts = normalizeRelative(name);
    if (parts.length !== 1 || !LOG_FILE_RE.test(parts[0])) {
      throw new PanelError('找不到日誌。', 'NOT_FOUND', 404);
    }
    const abs = path.join(dir, parts[0]);
    if (!isInside(dir, abs)) throw new PanelError('路徑不在允許的目錄內。', 'PATH_ESCAPE', 400);
    return abs;
  }

  async function tail(root, name, lines) {
    const abs = await resolve(root, name);
    const count = Math.min(Math.max(Number(lines) || 200, 1), 1000);
    const fh = await fs.open(abs, 'r');
    try {
      const st = await fh.stat();
      const len = Math.min(Number(st.size), 256 * 1024);
      const buf = Buffer.alloc(len);
      if (len > 0) await fh.read(buf, 0, len, Number(st.size) - len);
      let text = buf.toString('utf8');
      if (Number(st.size) > len) {
        const nl = text.indexOf('\n');
        if (nl !== -1) text = text.slice(nl + 1);
      }
      const all = text.split(/\r?\n/);
      return {
        root,
        name,
        size: Number(st.size),
        mtime: Math.round(st.mtimeMs),
        text: all.slice(-count).join('\n'),
      };
    } finally {
      await fh.close();
    }
  }

  async function purgeExpired(options = {}) {
    const days = options.retentionDays != null ? options.retentionDays : retentionDays;
    if (!Number.isInteger(days) || days <= 0) {
      return { deleted: [], failed: [], skipped: true };
    }
    const nowMs = typeof options.now === 'number'
      ? options.now
      : (typeof options.now === 'function' ? options.now() : (typeof now === 'function' ? now() : Date.now()));
    const cutoffMs = nowMs - days * DAY_MS;
    const deleted = [];
    const failed = [];
    const safeDataResolved = safeDataDir ? path.resolve(safeDataDir) : null;
    const safePanelResolved = safePanelRoot ? path.resolve(safePanelRoot) : null;
    const safeDataReal = safeDataResolved ? await resolveMaybeReal(safeDataResolved) : null;
    const safePanelReal = safePanelResolved ? await resolveMaybeReal(safePanelResolved) : null;

    for (const [root, dir] of Object.entries(roots)) {
      if (!dir) continue;
      const resolvedDir = path.resolve(dir);
      if (safeDataResolved && isInside(safeDataResolved, resolvedDir)) continue;
      if (safePanelResolved && isInside(safePanelResolved, resolvedDir)) continue;
      let dirStat;
      try {
        dirStat = await fs.lstat(resolvedDir);
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const dirReal = await resolveMaybeReal(resolvedDir);
      if (safeDataReal && isInside(safeDataReal, dirReal)) continue;
      if (safePanelReal && isInside(safePanelReal, dirReal)) continue;

      let entries;
      try {
        entries = await fs.readdir(dirReal, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      for (const ent of entries) {
        if (!LOG_FILE_RE.test(ent.name) || ent.name.startsWith('.')) continue;
        const abs = path.resolve(dirReal, ent.name);
        if (!isInside(dirReal, abs)) continue;
        let st;
        try {
          st = await fs.lstat(abs);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (!(st.mtimeMs < cutoffMs)) continue;
        const detail = {
          root,
          name: ent.name,
          size: st.size,
          mtime: Math.round(st.mtimeMs),
        };
        try {
          await fs.unlink(abs);
          deleted.push(detail);
          await writeAudit(true, detail);
        } catch (err) {
          failed.push({ ...detail, error: err.code || err.message });
          await writeAudit(false, { ...detail, error: err.code || 'UNLINK' });
        }
      }
    }
    return { deleted, failed, skipped: false };
  }

  function stopRetention() {
    if (retentionTimer) {
      clearInterval(retentionTimer);
      retentionTimer = null;
    }
  }

  function startRetention() {
    stopRetention();
    if (!Number.isInteger(retentionDays) || retentionDays <= 0) return null;
    const run = () => {
      purgeExpired().catch((err) => {
        if (!quiet) console.error(`自動清除日誌失敗：${err.message || err}`);
      });
    };
    run();
    retentionTimer = setInterval(run, PURGE_INTERVAL_MS);
    if (typeof retentionTimer.unref === 'function') retentionTimer.unref();
    return retentionTimer;
  }

  return {
    list,
    listGrouped,
    tail,
    purgeExpired,
    startRetention,
    stopRetention,
    retentionDays,
  };
}

module.exports = { createLogs, groupFiles, DEFAULT_RETENTION_DAYS };
