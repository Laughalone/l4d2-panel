'use strict';

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { atomicWrite } = require('./atomic');
const { createMutex } = require('./mutex');
const { isInside } = require('./safe-path');
const { PanelError } = require('./errors');

function createBackups(dir) {
  const exclusive = createMutex();
  const manifestPath = path.join(dir, 'manifest.json');
  const filesDir = path.join(dir, 'files');
  let entries = [];

  async function load() {
    try {
      const parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      if (!Array.isArray(parsed)) throw new PanelError('備份清單損壞。', 'BACKUP', 500);
      entries = parsed;
    } catch (err) {
      if (err.code === 'ENOENT') {
        entries = [];
        return;
      }
      if (err instanceof PanelError) throw err;
      if (err instanceof SyntaxError) {
        throw new PanelError('備份清單損壞（data/backups/manifest.json）。請先修復再啟動，以免覆蓋檔案時沒有紀錄。', 'BACKUP', 500);
      }
      throw err;
    }
  }

  async function save() {
    await atomicWrite(manifestPath, `${JSON.stringify(entries, null, 2)}\n`);
  }

  function add({ kind, gameRel, user, sourceAbs }) {
    return exclusive(async () => {
      const base = path.basename(sourceAbs);
      if (!base || base !== path.basename(base) || base.includes('..')) {
        throw new PanelError('無法備份這個檔名。', 'BACKUP', 400);
      }
      let st;
      try {
        st = await fs.lstat(sourceAbs);
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
      if (st.isSymbolicLink() || !st.isFile()) throw new PanelError('只備份一般檔案。', 'BACKUP', 400);
      if (st.size > 20 * 1024 * 1024) throw new PanelError('檔案超過 20MB，拒絕備份。', 'BACKUP', 400);
      await fs.mkdir(filesDir, { recursive: true });
      const id = crypto.randomBytes(8).toString('hex');
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      const backupName = `${stamp}-${id}-${base}`;
      const dest = path.join(filesDir, backupName);
      if (!isInside(filesDir, dest)) throw new PanelError('備份路徑不合法。', 'BACKUP', 500);
      await fs.copyFile(sourceAbs, dest);
      const entry = {
        id,
        kind,
        gameRel: String(gameRel).replace(/\\/g, '/'),
        backupName,
        at: new Date().toISOString(),
        user: user || '',
        bytes: st.size,
      };
      entries.push(entry);
      await save();
      return entry;
    });
  }

  function list(predicate) {
    return entries.filter((entry) => (predicate ? predicate(entry) : true)).slice().reverse();
  }

  async function readFile(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id)) {
      throw new PanelError('找不到備份。', 'BACKUP_NOT_FOUND', 404);
    }
    const entry = entries.find((item) => item.id === id);
    if (!entry) throw new PanelError('找不到備份。', 'BACKUP_NOT_FOUND', 404);
    const abs = path.join(filesDir, entry.backupName);
    if (!isInside(filesDir, abs)) throw new PanelError('備份路徑不合法。', 'BACKUP', 500);
    const st = await fs.lstat(abs);
    if (st.isSymbolicLink() || !st.isFile()) throw new PanelError('備份檔不可用。', 'BACKUP', 500);
    return { entry, abs };
  }

  return { load, add, list, readFile };
}

module.exports = { createBackups };
