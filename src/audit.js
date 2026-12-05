'use strict';

const fs = require('fs/promises');
const path = require('path');
const { createMutex } = require('./mutex');

function createAudit(file, { maxBytes = 8 * 1024 * 1024 } = {}) {
  const exclusive = createMutex();

  async function rotateIfNeeded() {
    let st;
    try {
      st = await fs.stat(file);
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    if (st.size < maxBytes) return;
    const rotated = `${file}.1`;
    await fs.rm(rotated, { force: true }).catch(() => {});
    await fs.rename(file, rotated);
  }

  function write(entry) {
    return exclusive(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await rotateIfNeeded();
      const raw = entry && typeof entry === 'object' ? entry : {};
      const user = typeof raw.user === 'string' && raw.user.trim() ? raw.user.trim() : 'unknown';
      const line = `${JSON.stringify({ ts: new Date().toISOString(), ...raw, user })}\n`;
      await fs.appendFile(file, line, 'utf8');
    });
  }

  async function readRows() {
    let text = '';
    try {
      const fh = await fs.open(file, 'r');
      try {
        const st = await fh.stat();
        const len = Math.min(st.size, 512 * 1024);
        const buf = Buffer.alloc(len);
        if (len) await fh.read(buf, 0, len, Math.max(0, st.size - len));
        text = buf.toString('utf8');
        if (st.size > len) {
          const nl = text.indexOf('\n');
          if (nl !== -1) text = text.slice(nl + 1);
        }
      } finally {
        await fh.close();
      }
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        // Ignore a torn final line.
      }
    }
    return rows;
  }

  async function query({ limit = 200, user = '', action = '' } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const rows = await readRows();
    const userMap = new Map();
    for (const row of rows) {
      const actor = typeof row?.user === 'string' ? row.user.trim() : '';
      if (!actor) continue;
      const key = actor.toLowerCase();
      if (!userMap.has(key)) userMap.set(key, actor);
    }
    const users = [...userMap.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

    const userFilter = typeof user === 'string' ? user.trim().toLowerCase() : '';
    const actionFilter = typeof action === 'string' ? action.trim() : '';
    let filtered = rows;
    if (userFilter) {
      filtered = filtered.filter((row) => typeof row?.user === 'string' && row.user.trim().toLowerCase() === userFilter);
    }
    if (actionFilter) {
      filtered = filtered.filter((row) => typeof row?.action === 'string' && row.action.startsWith(actionFilter));
    }
    return {
      entries: filtered.slice(-cap).reverse(),
      users,
    };
  }

  async function read(limit = 200) {
    const { entries } = await query({ limit });
    return entries;
  }

  return { write, read, query };
}

module.exports = { createAudit };
