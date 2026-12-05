'use strict';

const fs = require('fs/promises');
const crypto = require('crypto');
const { atomicWrite } = require('./atomic');
const { createMutex } = require('./mutex');

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function createSessions({ file, ttlMs, now = () => Date.now() }) {
  const exclusive = createMutex();
  let sessions = {};

  async function load() {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      sessions = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) {
        sessions = {};
        return;
      }
      throw err;
    }
  }

  async function save() {
    await atomicWrite(file, JSON.stringify(sessions));
  }

  function create(username) {
    return exclusive(async () => {
      const token = crypto.randomBytes(32).toString('hex');
      const csrf = crypto.randomBytes(32).toString('hex');
      sessions[tokenHash(token)] = { username, csrf, exp: now() + ttlMs };
      await save();
      return { token, csrf, username };
    });
  }

  function get(token) {
    return exclusive(async () => {
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
      const key = tokenHash(token);
      const row = sessions[key];
      if (!row) return null;
      if (row.exp <= now()) {
        delete sessions[key];
        await save();
        return null;
      }
      return { username: row.username, csrf: row.csrf, exp: row.exp };
    });
  }

  function destroy(token) {
    return exclusive(async () => {
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return;
      delete sessions[tokenHash(token)];
      await save();
    });
  }

  function destroyAllFor(username, { exceptToken = null } = {}) {
    return exclusive(async () => {
      if (typeof username !== 'string' || !username) return 0;
      const key = username.toLowerCase();
      const keepHash = typeof exceptToken === 'string' && /^[a-f0-9]{64}$/.test(exceptToken)
        ? tokenHash(exceptToken)
        : null;
      let removed = 0;
      for (const [hash, row] of Object.entries(sessions)) {
        if (keepHash && hash === keepHash) continue;
        if (row && typeof row.username === 'string' && row.username.toLowerCase() === key) {
          delete sessions[hash];
          removed += 1;
        }
      }
      if (removed > 0) await save();
      return removed;
    });
  }

  return { load, create, get, destroy, destroyAllFor };
}

module.exports = { createSessions };
