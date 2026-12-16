'use strict';

const crypto = require('crypto');
const { PanelError } = require('./errors');

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function scrypt(password, salt, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, params.keylen, { N: params.N, r: params.r, p: params.p }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

async function hashPassword(password, params = SCRYPT) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, params);
  return ['scrypt', params.N, params.r, params.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

function parseHash(stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 1024 || N > 1048576 || r < 1 || r > 32 || p < 1 || p > 16) return null;
  const salt = Buffer.from(parts[4], 'base64url');
  const key = Buffer.from(parts[5], 'base64url');
  if (salt.length < 8 || key.length < 16) return null;
  return { N, r, p, keylen: key.length, salt, key };
}

async function verifyPassword(password, stored) {
  const parsed = parseHash(stored);
  if (!parsed) return false;
  const actual = await scrypt(password, parsed.salt, parsed);
  if (actual.length !== parsed.key.length) return false;
  return crypto.timingSafeEqual(actual, parsed.key);
}

const RESERVED_USERNAMES = Object.freeze(['system', 'unknown']);
const RESERVED_USERNAME_SET = new Set(RESERVED_USERNAMES);

function isReservedUsername(username) {
  return typeof username === 'string' && RESERVED_USERNAME_SET.has(username.trim().toLowerCase());
}

function assertNotReservedUsername(username) {
  if (isReservedUsername(username)) {
    throw new PanelError(
      `帳號名稱不可使用系統保留名稱（${RESERVED_USERNAMES.join('、')}）。`,
      'USERNAME',
      400,
    );
  }
}

function assertUsername(username) {
  if (typeof username !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(username)) {
    throw new PanelError('帳號只可使用英數、點、底線與減號，長度 1 到 32。', 'USERNAME', 400);
  }
}

function assertNewUsername(username) {
  assertNotReservedUsername(username);
  assertUsername(username);
}

function assertPasswordPolicy(password, username) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 200) {
    throw new PanelError('密碼長度需為 10 到 200 個字元。', 'PASSWORD_POLICY', 400);
  }
  if (username && password.toLowerCase() === String(username).toLowerCase()) {
    throw new PanelError('密碼不可與帳號相同。', 'PASSWORD_POLICY', 400);
  }
}

const GEN_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const GEN_LOWER = 'abcdefghijkmnopqrstuvwxyz';
const GEN_DIGITS = '23456789';
const GEN_ALL = GEN_UPPER + GEN_LOWER + GEN_DIGITS;

function generatePassword(length = 20) {
  const targetLen = Math.max(20, Number.isInteger(length) ? length : 20);
  const chars = [
    GEN_UPPER[crypto.randomInt(GEN_UPPER.length)],
    GEN_LOWER[crypto.randomInt(GEN_LOWER.length)],
    GEN_DIGITS[crypto.randomInt(GEN_DIGITS.length)],
  ];
  while (chars.length < targetLen) {
    chars.push(GEN_ALL[crypto.randomInt(GEN_ALL.length)]);
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  const password = chars.join('');
  assertPasswordPolicy(password);
  return password;
}

module.exports = {
  SCRYPT,
  RESERVED_USERNAMES,
  hashPassword,
  verifyPassword,
  isReservedUsername,
  assertNotReservedUsername,
  assertUsername,
  assertNewUsername,
  assertPasswordPolicy,
  generatePassword,
};
