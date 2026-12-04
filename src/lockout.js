'use strict';

const fs = require('fs/promises');
const { atomicWrite } = require('./atomic');
const { createMutex } = require('./mutex');

function createLockout({
  file,
  maxFailures = 5,
  windowMs = 15 * 60 * 1000,
  lockoutMs = 15 * 60 * 1000,
  ipMaxFailures = 30,
  now = () => Date.now(),
}) {
  const exclusive = createMutex();
  let records = {};

  async function load() {
    if (!file) return;
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      records = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) {
        records = {};
        return;
      }
      throw err;
    }
  }

  async function save() {
    if (!file) return;
    await atomicWrite(file, JSON.stringify(records));
  }

  function userKey(username) {
    return `user:${String(username || '').toLowerCase()}`;
  }

  function ipKey(ip) {
    return `ip:${ip || ''}`;
  }

  function prune(rec, t) {
    rec.fails = (rec.fails || []).filter((ts) => t - ts < windowMs);
    if (rec.lockedUntil && rec.lockedUntil <= t) rec.lockedUntil = 0;
  }

  function lockedUntilFor(username, ip, t) {
    const times = [];
    for (const key of [userKey(username), ipKey(ip)]) {
      const rec = records[key];
      if (rec && rec.lockedUntil > t) times.push(rec.lockedUntil);
    }
    return times.length ? Math.max(...times) : 0;
  }

  function status(username, ip) {
    const t = now();
    const until = lockedUntilFor(username, ip, t);
    if (until > t) return { locked: true, retryAfterMs: until - t };
    return { locked: false, retryAfterMs: 0 };
  }

  function fail(username, ip) {
    return exclusive(async () => {
      const t = now();
      if (lockedUntilFor(username, ip, t) > t) return status(username, ip);
      const bump = (key, limit) => {
        if (!records[key]) records[key] = { fails: [], lockedUntil: 0 };
        const rec = records[key];
        prune(rec, t);
        rec.fails.push(t);
        if (rec.fails.length >= limit) rec.lockedUntil = t + lockoutMs;
      };
      bump(userKey(username), maxFailures);
      bump(ipKey(ip), ipMaxFailures);
      await save();
      return status(username, ip);
    });
  }

  function success(username, ip) {
    return exclusive(async () => {
      delete records[userKey(username)];
      delete records[ipKey(ip)];
      await save();
    });
  }

  return { load, status, fail, success };
}

module.exports = { createLockout };
