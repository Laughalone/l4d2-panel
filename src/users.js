'use strict';

const fs = require('fs/promises');
const { atomicWrite } = require('./atomic');
const { createMutex } = require('./mutex');
const {
  hashPassword,
  verifyPassword,
  assertPasswordPolicy,
  assertUsername,
  assertNewUsername,
  generatePassword,
} = require('./password');
const { PanelError } = require('./errors');

function normalizeRole(role) {
  if (!role || role === 'admin') return 'owner';
  return role;
}

function publicView(user) {
  return {
    username: user.username,
    role: normalizeRole(user.role),
    createdAt: user.createdAt ?? null,
    lastLoginAt: user.lastLoginAt ?? null,
    mustChangePassword: Boolean(user.mustChangePassword),
  };
}

function normalizeLoaded(parsed) {
  let changed = false;
  for (const user of parsed.users) {
    if (!user || typeof user !== 'object') continue;
    if (!user.role || user.role === 'admin') {
      user.role = 'owner';
      changed = true;
    }
    if (user.createdAt === undefined) user.createdAt = null;
    if (user.updatedAt === undefined) user.updatedAt = null;
    if (user.lastLoginAt === undefined) user.lastLoginAt = null;
    if (typeof user.mustChangePassword !== 'boolean') {
      user.mustChangePassword = Boolean(user.mustChangePassword);
    }
  }
  return changed;
}

function createUserStore(file) {
  const exclusive = createMutex();
  let data = { users: [] };
  let stamp = null;

  async function fileStamp() {
    try {
      const st = await fs.stat(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if (err.code === 'ENOENT') return 'missing';
      throw err;
    }
  }

  async function save() {
    await atomicWrite(file, `${JSON.stringify(data, null, 2)}\n`);
    stamp = await fileStamp();
  }

  // Pick up changes made by other processes (for example `npm run set-password`) so a
  // running panel never overwrites them with stale in-memory data. Call inside the mutex.
  async function sync() {
    const now = await fileStamp();
    if (now === stamp) return;
    if (now === 'missing') {
      data = { users: [] };
      stamp = now;
      return;
    }
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      if (parsed && Array.isArray(parsed.users)) {
        normalizeLoaded(parsed);
        data = parsed;
      }
    } catch {
      // Keep the last good in-memory copy when the file is unreadable or half-written.
    }
    stamp = now;
  }

  function load() {
    return exclusive(async () => {
      try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!parsed || !Array.isArray(parsed.users)) {
          throw new PanelError('users.json 格式不正確。', 'USERS', 500);
        }
        const changed = normalizeLoaded(parsed);
        data = parsed;
        if (changed) {
          await save();
        } else {
          stamp = await fileStamp();
        }
      } catch (err) {
        if (err.code === 'ENOENT') {
          data = { users: [] };
          stamp = 'missing';
          return;
        }
        if (err instanceof PanelError) throw err;
        if (err instanceof SyntaxError) {
          throw new PanelError('users.json 無法解析，請先修正或刪除該檔後重設密碼。', 'USERS', 500);
        }
        throw err;
      }
    });
  }

  function find(username) {
    if (typeof username !== 'string' || !username) return null;
    const key = username.toLowerCase();
    return data.users.find((user) => user.username.toLowerCase() === key) || null;
  }

  function list() {
    return exclusive(async () => {
      await sync();
      return data.users.map(publicView);
    });
  }

  function get(username) {
    return exclusive(async () => {
      await sync();
      const user = find(username);
      if (!user) return null;
      return {
        username: user.username,
        role: normalizeRole(user.role),
        mustChangePassword: Boolean(user.mustChangePassword),
      };
    });
  }

  function setPassword(username, password) {
    return exclusive(async () => {
      await sync();
      const existing = find(username);
      if (existing) {
        assertUsername(username);
      } else {
        assertNewUsername(username);
      }
      assertPasswordPolicy(password, username);
      const passwordHash = await hashPassword(password);
      const now = new Date().toISOString();
      if (existing) {
        existing.passwordHash = passwordHash;
        existing.role = normalizeRole(existing.role);
        existing.updatedAt = now;
        existing.mustChangePassword = false;
        if (existing.createdAt === undefined) existing.createdAt = null;
        if (existing.lastLoginAt === undefined) existing.lastLoginAt = null;
      } else {
        data.users.push({
          username,
          passwordHash,
          role: 'owner',
          createdAt: now,
          updatedAt: now,
          lastLoginAt: null,
          mustChangePassword: false,
        });
      }
      await save();
      return {
        username: existing ? existing.username : username,
        role: existing ? existing.role : 'owner',
      };
    });
  }

  async function verify(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string') return null;
    if (!username || username.length > 32 || password.length < 1 || password.length > 200) return null;
    const snapshot = await exclusive(async () => {
      await sync();
      const user = find(username);
      if (!user) return null;
      return {
        username: user.username,
        passwordHash: user.passwordHash,
        role: normalizeRole(user.role),
        mustChangePassword: Boolean(user.mustChangePassword),
      };
    });
    if (!snapshot) {
      await hashPassword(password);
      return null;
    }
    const ok = await verifyPassword(password, snapshot.passwordHash);
    return ok
      ? {
        username: snapshot.username,
        role: snapshot.role,
        mustChangePassword: snapshot.mustChangePassword,
      }
      : null;
  }

  function createOperator({ username, createdBy }) {
    assertNewUsername(username);
    return exclusive(async () => {
      await sync();
      if (find(username)) {
        throw new PanelError('帳號已存在。', 'USER_EXISTS', 409);
      }
      const password = generatePassword();
      const passwordHash = await hashPassword(password);
      const now = new Date().toISOString();
      const record = {
        username,
        passwordHash,
        role: 'operator',
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null,
        mustChangePassword: true,
      };
      if (typeof createdBy === 'string' && createdBy.trim()) {
        record.createdBy = createdBy.trim();
      }
      data.users.push(record);
      await save();
      return {
        ...publicView(record),
        password,
      };
    });
  }

  function deleteUser(username) {
    assertUsername(username);
    return exclusive(async () => {
      await sync();
      const key = username.toLowerCase();
      const index = data.users.findIndex((user) => user.username.toLowerCase() === key);
      if (index === -1) {
        throw new PanelError('找不到此帳號。', 'NOT_FOUND', 404);
      }
      const user = data.users[index];
      if (normalizeRole(user.role) !== 'operator') {
        throw new PanelError('無法刪除擁有者帳號。', 'OWNER_PROTECTED', 403);
      }
      data.users.splice(index, 1);
      await save();
      return { username: user.username, role: user.role };
    });
  }

  function resetOperatorPassword(username) {
    assertUsername(username);
    return exclusive(async () => {
      await sync();
      const user = find(username);
      if (!user) {
        throw new PanelError('找不到此帳號。', 'NOT_FOUND', 404);
      }
      if (normalizeRole(user.role) !== 'operator') {
        throw new PanelError('無法從介面重設擁有者密碼。', 'OWNER_PROTECTED', 403);
      }
      const password = generatePassword();
      const passwordHash = await hashPassword(password);
      user.passwordHash = passwordHash;
      user.mustChangePassword = true;
      user.updatedAt = new Date().toISOString();
      await save();
      return { username: user.username, password };
    });
  }

  function changeOwnPassword(username, currentPassword, newPassword) {
    return exclusive(async () => {
      await sync();
      const user = find(username);
      if (!user) {
        throw new PanelError('找不到此帳號。', 'NOT_FOUND', 404);
      }
      const ok = typeof currentPassword === 'string' && await verifyPassword(currentPassword, user.passwordHash);
      if (!ok) {
        throw new PanelError('目前密碼錯誤。', 'BAD_PASSWORD', 401);
      }
      assertPasswordPolicy(newPassword, user.username);
      if (newPassword === currentPassword) {
        throw new PanelError('新密碼不可與目前密碼相同。', 'PASSWORD_POLICY', 400);
      }
      const wasForced = Boolean(user.mustChangePassword);
      user.passwordHash = await hashPassword(newPassword);
      user.mustChangePassword = false;
      user.updatedAt = new Date().toISOString();
      await save();
      return { username: user.username, wasForced };
    });
  }

  function touchLogin(username) {
    return exclusive(async () => {
      await sync();
      const user = find(username);
      if (!user) return null;
      user.lastLoginAt = new Date().toISOString();
      await save();
      return user.lastLoginAt;
    });
  }

  function hasUsers() {
    return data.users.length > 0;
  }

  return {
    load,
    list,
    get,
    setPassword,
    verify,
    createOperator,
    deleteUser,
    resetOperatorPassword,
    changeOwnPassword,
    touchLogin,
    hasUsers,
  };
}

module.exports = { createUserStore };
