'use strict';

const fs = require('fs/promises');
const path = require('path');
const { createMutex } = require('./mutex');

// 系統紀錄分類依據（依實際寫入 audit.write 的 user 欄位判斷，不以 action 名稱猜測）：
// 1. 本專案所有背景／自動作業（src/autostart.js 的 server.autostart、
//    src/server-runtime.js 的 server.crash-restart、src/logs.js 的 logs.purge、
//    src/tls.js 的 duckdns.update 與自動續簽 tls.issue、src/update/service.js 的自動 update.check、
//    src/update/engine.js 缺省 user）皆明確寫入 user: 'system'（大小寫不分）。
// 2. 同一個 action 可能同時由系統或真人觸發（例如自動續簽 vs 手動申請 tls.issue、
//    自動檢查 vs 手動檢查 update.check），因此只能依 user 欄位區分。
// 3. 缺少或空白 user 會由 audit.write 補成 'unknown'（或舊版日誌留空）；實際程式路徑中，
//    僅未登入的 POST /api/login 送出空白帳號（login.fail／login.lock）或手動流程缺省 user
//    （tls.js／update/service.js 的 manual: true）會落成 'unknown'，並非系統背景作業，
//    故不歸類為 system，保留在真人使用者操作分頁以利稽核登入失敗等紀錄。
const SYSTEM_AUDIT_USERS = new Set(['system']);
const AUDIT_SCOPES = new Set(['all', 'user', 'system']);

function isSystemAuditUser(user) {
  return typeof user === 'string' && SYSTEM_AUDIT_USERS.has(user.trim().toLowerCase());
}

function isSystemAuditEntry(entry) {
  return isSystemAuditUser(entry?.user);
}

function normalizeAuditScope(scope, fallback = 'all') {
  const key = typeof scope === 'string' ? scope.trim().toLowerCase() : '';
  return AUDIT_SCOPES.has(key) ? key : fallback;
}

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

  async function query({ limit = 200, user = '', action = '', scope = 'all' } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const activeScope = normalizeAuditScope(scope, 'all');
    const rows = await readRows();

    let userCount = 0;
    let systemCount = 0;
    const scopedRows = [];
    for (const row of rows) {
      const isSys = isSystemAuditEntry(row);
      if (isSys) systemCount += 1;
      else userCount += 1;
      if (activeScope === 'all' || (activeScope === 'system' ? isSys : !isSys)) {
        scopedRows.push(row);
      }
    }

    const userMap = new Map();
    for (const row of scopedRows) {
      const actor = typeof row?.user === 'string' ? row.user.trim() : '';
      if (!actor) continue;
      const key = actor.toLowerCase();
      if (!userMap.has(key)) userMap.set(key, actor);
    }
    const users = [...userMap.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

    const userFilter = typeof user === 'string' ? user.trim().toLowerCase() : '';
    const actionFilter = typeof action === 'string' ? action.trim() : '';
    let filtered = scopedRows;
    if (userFilter) {
      filtered = filtered.filter((row) => typeof row?.user === 'string' && row.user.trim().toLowerCase() === userFilter);
    }
    if (actionFilter) {
      filtered = filtered.filter((row) => typeof row?.action === 'string' && row.action.startsWith(actionFilter));
    }
    return {
      scope: activeScope,
      entries: filtered.slice(-cap).reverse(),
      users,
      counts: {
        user: userCount,
        system: systemCount,
      },
    };
  }

  async function read(limit = 200) {
    const { entries } = await query({ limit, scope: 'all' });
    return entries;
  }

  return { write, read, query };
}

module.exports = {
  createAudit,
  isSystemAuditUser,
  isSystemAuditEntry,
  normalizeAuditScope,
};
