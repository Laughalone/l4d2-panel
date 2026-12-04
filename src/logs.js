'use strict';

const fs = require('fs/promises');
const path = require('path');
const { isInside, normalizeRelative } = require('./safe-path');
const { PanelError } = require('./errors');

function createLogs({ paths }) {
  const roots = {
    sourcemod: paths.sourcemodLogs,
    server: paths.serverLogs,
  };

  async function list() {
    const files = [];
    for (const [root, dir] of Object.entries(roots)) {
      let names;
      try {
        names = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      for (const ent of names) {
        if (ent.isSymbolicLink() || !ent.isFile()) continue;
        if (!/\.(log|txt)$/i.test(ent.name) || ent.name.startsWith('.')) continue;
        const abs = path.join(dir, ent.name);
        if (!isInside(dir, abs)) continue;
        try {
          const st = await fs.stat(abs);
          files.push({ root, name: ent.name, size: st.size, mtime: Math.round(st.mtimeMs) });
        } catch {
          // Skip unreadable logs.
        }
      }
    }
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
    files.sort((a, b) => b.mtime - a.mtime);
    return files;
  }

  async function resolve(root, name) {
    if (root === 'console') {
      const base = path.basename(paths.consoleLog);
      if (name !== base) throw new PanelError('找不到日誌。', 'NOT_FOUND', 404);
      return paths.consoleLog;
    }
    const dir = roots[root];
    if (!dir) throw new PanelError('找不到日誌。', 'NOT_FOUND', 404);
    const parts = normalizeRelative(name);
    if (parts.length !== 1 || !/\.(log|txt)$/i.test(parts[0])) {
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

  return { list, tail };
}

module.exports = { createLogs };
