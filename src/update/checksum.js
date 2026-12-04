'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const { PanelError } = require('../errors');

function updateError(message, code = 'UPDATE', status = 400) {
  return new PanelError(message, code, status);
}

function parseChecksumFile(text, assetName) {
  if (typeof text !== 'string' || !text.trim()) {
    throw updateError('校驗檔是空的。', 'UPDATE_CHECKSUM');
  }
  if (typeof assetName !== 'string' || !assetName || assetName.includes('/') || assetName.includes('\\')) {
    throw updateError('更新包檔名不合法。', 'UPDATE_CHECKSUM');
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const hashes = [];
  for (const line of lines) {
    const match = /^([a-fA-F0-9]{64})(?:\s+\*?(\S+))?$/.exec(line);
    if (!match) continue;
    const file = match[2] || assetName;
    const base = file.replace(/\\/g, '/').split('/').pop();
    if (base === assetName) hashes.push(match[1].toLowerCase());
  }
  if (hashes.length !== 1) {
    throw updateError('校驗檔裡沒有這個更新包的唯一 SHA-256。', 'UPDATE_CHECKSUM');
  }
  return hashes[0];
}

function sameHash(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const left = Buffer.from(actual.toLowerCase());
  const right = Buffer.from(expected.toLowerCase());
  if (left.length !== right.length || left.length !== 64) return false;
  return crypto.timingSafeEqual(left, right);
}

async function hashFile(file) {
  try {
    const data = await fs.readFile(file);
    return crypto.createHash('sha256').update(data).digest('hex');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function verifyFileSha256(file, checksumText, assetName) {
  const expected = parseChecksumFile(checksumText, assetName);
  const actual = await hashFile(file);
  if (!actual || !sameHash(actual, expected)) {
    throw updateError('更新包的 SHA-256 不符，已拒絕安裝。', 'UPDATE_CHECKSUM');
  }
  return expected;
}

module.exports = {
  parseChecksumFile,
  sameHash,
  hashFile,
  verifyFileSha256,
};
