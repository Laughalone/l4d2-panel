'use strict';

const fs = require('fs/promises');
const { atomicWrite } = require('./atomic');
const { createMutex } = require('./mutex');
const { hashPassword, verifyPassword, assertPasswordPolicy, assertUsername } = require('./password');
const { PanelError } = require('./errors');

function createUserStore(file) {
  const exclusive = createMutex();
  let data = { users: [] };

  async function load() {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!parsed || !Array.isArray(parsed.users)) {
        throw new PanelError('users.json 格式不正確。', 'USERS', 500);
      }
      data = parsed;
    } catch (err) {
      if (err.code === 'ENOENT') {
        data = { users: [] };
        return;
      }
      if (err instanceof PanelError) throw err;
      if (err instanceof SyntaxError) {
        throw new PanelError('users.json 無法解析，請先修正或刪除該檔後重設密碼。', 'USERS', 500);
      }
      throw err;
    }
  }

  function find(username) {
    const key = username.toLowerCase();
    return data.users.find((user) => user.username.toLowerCase() === key) || null;
  }

  function setPassword(username, password) {
    assertUsername(username);
    assertPasswordPolicy(password, username);
    return exclusive(async () => {
      const passwordHash = await hashPassword(password);
      const existing = find(username);
      if (existing) {
        existing.passwordHash = passwordHash;
        existing.updatedAt = new Date().toISOString();
      } else {
        data.users.push({
          username,
          passwordHash,
          role: 'admin',
          updatedAt: new Date().toISOString(),
        });
      }
      await atomicWrite(file, `${JSON.stringify(data, null, 2)}\n`);
      return { username: existing ? existing.username : username };
    });
  }

  async function verify(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string') return null;
    if (!username || username.length > 32 || password.length < 1 || password.length > 200) return null;
    const user = find(username);
    if (!user) {
      await hashPassword(password);
      return null;
    }
    const ok = await verifyPassword(password, user.passwordHash);
    return ok ? { username: user.username, role: user.role || 'admin' } : null;
  }

  function hasUsers() {
    return data.users.length > 0;
  }

  return { load, setPassword, verify, hasUsers };
}

module.exports = { createUserStore };
