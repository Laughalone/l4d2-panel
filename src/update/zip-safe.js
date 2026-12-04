'use strict';

const fs = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { isInside } = require('../safe-path');
const { updateError } = require('./download');

const MAX_ENTRIES = 2000;
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 80 * 1024 * 1024;
const MAX_RATIO = 100;
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

function assertEntryName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 240) {
    throw updateError('壓縮檔路徑不合法。', 'UPDATE_ZIP');
  }
  if (name.includes('\0') || name.includes(':')) throw updateError('壓縮檔路徑不合法。', 'UPDATE_ZIP');
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.startsWith('//')) {
    throw updateError('壓縮檔路徑不合法。', 'UPDATE_ZIP');
  }
  const parts = normalized.split('/');
  if (parts.some((part) => part.length === 0)) throw updateError('壓縮檔路徑不合法。', 'UPDATE_ZIP');
  for (const part of parts) {
    if (part === '.' || part === '..') throw updateError('壓縮檔路徑不合法。', 'UPDATE_ZIP');
    if (part !== part.trim() || part.endsWith('.') || part.endsWith(' ')) {
      throw updateError('壓縮檔路徑不合法。', 'UPDATE_ZIP');
    }
  }
  return parts;
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - (22 + 65535));
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
    const commentLength = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLength !== buf.length) continue;
    return i;
  }
  throw updateError('這不是可用的 zip 檔。', 'UPDATE_ZIP');
}

function readEntries(buf) {
  if (buf.length < 22 || buf.length > MAX_TOTAL_BYTES) {
    throw updateError('更新包大小不合法。', 'UPDATE_ZIP');
  }
  const eocd = findEocd(buf);
  const entryCount = buf.readUInt16LE(eocd + 10);
  const centralSize = buf.readUInt32LE(eocd + 12);
  const centralOffset = buf.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) {
    throw updateError('不支援 ZIP64。', 'UPDATE_ZIP');
  }
  if (entryCount > MAX_ENTRIES) throw updateError('更新包檔案過多。', 'UPDATE_ZIP');
  if (centralOffset + centralSize > buf.length) throw updateError('zip 中央目錄損壞。', 'UPDATE_ZIP');
  const entries = [];
  let cursor = centralOffset;
  const centralEnd = centralOffset + centralSize;
  while (cursor + 46 <= centralEnd && entries.length < entryCount) {
    if (buf.readUInt32LE(cursor) !== CENTRAL_SIG) throw updateError('zip 中央目錄損壞。', 'UPDATE_ZIP');
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLength = buf.readUInt16LE(cursor + 28);
    const extraLength = buf.readUInt16LE(cursor + 30);
    const commentLength = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > centralEnd) throw updateError('zip 中央目錄損壞。', 'UPDATE_ZIP');
    const name = buf.toString('utf8', nameStart, nameEnd);
    entries.push({
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      externalAttr,
      localOffset,
      name,
    });
    cursor = nameEnd + extraLength + commentLength;
  }
  if (entries.length !== entryCount) throw updateError('zip 中央目錄損壞。', 'UPDATE_ZIP');
  return entries;
}

function entryMode(entry) {
  return (entry.externalAttr >>> 16) & 0xffff;
}

function isSymlink(entry) {
  return (entryMode(entry) & 0o170000) === 0o120000;
}

function isDirectory(entry) {
  return entry.name.endsWith('/') || (entryMode(entry) & 0o170000) === 0o040000;
}

function assertEntrySafe(entry) {
  if (entry.flags & 0x1) throw updateError('不支援加密的 zip。', 'UPDATE_ZIP');
  if (entry.flags & 0x40) throw updateError('不支援這個 zip 壓縮格式。', 'UPDATE_ZIP');
  if (entry.method !== 0 && entry.method !== 8) throw updateError('不支援這個 zip 壓縮方法。', 'UPDATE_ZIP');
  if (isSymlink(entry)) throw updateError('壓縮檔含有符號連結，已拒絕。', 'UPDATE_ZIP');
  if (entry.uncompressedSize > MAX_ENTRY_BYTES || entry.compressedSize > MAX_ENTRY_BYTES) {
    throw updateError('更新包裡有過大的檔案。', 'UPDATE_ZIP');
  }
  if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > MAX_RATIO) {
    throw updateError('更新包壓縮比異常，已拒絕。', 'UPDATE_ZIP');
  }
  if (!isDirectory(entry)) assertEntryName(entry.name);
  else assertEntryName(entry.name.slice(0, -1));
}

function localDataOffset(buf, entry) {
  const offset = entry.localOffset;
  if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== LOCAL_SIG) {
    throw updateError('zip 本地檔頭損壞。', 'UPDATE_ZIP');
  }
  const nameLength = buf.readUInt16LE(offset + 26);
  const extraLength = buf.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) throw updateError('zip 內容長度損壞。', 'UPDATE_ZIP');
  return { dataStart, dataEnd };
}

function inflateEntry(buf, entry) {
  const { dataStart, dataEnd } = localDataOffset(buf, entry);
  const compressed = buf.subarray(dataStart, dataEnd);
  let data;
  if (entry.method === 0) {
    if (compressed.length !== entry.uncompressedSize) throw updateError('zip 內容長度損壞。', 'UPDATE_ZIP');
    data = Buffer.from(compressed);
  } else {
    try {
      data = zlib.inflateRawSync(compressed, { maxOutputLength: entry.uncompressedSize });
    } catch {
      throw updateError('無法解壓縮更新包。', 'UPDATE_ZIP');
    }
  }
  if (data.length !== entry.uncompressedSize) throw updateError('zip 內容長度損壞。', 'UPDATE_ZIP');
  const crc = zlib.crc32(data) >>> 0;
  if (crc !== entry.crc) throw updateError('更新包的 CRC 不符。', 'UPDATE_ZIP');
  return data;
}

function listZipEntries(buf) {
  const entries = readEntries(buf);
  let total = 0;
  const listed = [];
  for (const entry of entries) {
    assertEntrySafe(entry);
    total += entry.uncompressedSize;
    if (total > MAX_TOTAL_BYTES) throw updateError('更新包解壓後過大。', 'UPDATE_ZIP');
    listed.push({
      name: entry.name.replace(/\\/g, '/'),
      directory: isDirectory(entry),
      bytes: entry.uncompressedSize,
    });
  }
  return listed;
}

async function extractZipSafe(buf, destRoot) {
  const entries = readEntries(buf);
  let total = 0;
  const files = [];
  await fs.mkdir(destRoot, { recursive: true });
  const rootReal = await fs.realpath(destRoot);
  for (const entry of entries) {
    assertEntrySafe(entry);
    total += entry.uncompressedSize;
    if (total > MAX_TOTAL_BYTES) throw updateError('更新包解壓後過大。', 'UPDATE_ZIP');
    const directory = isDirectory(entry);
    const parts = assertEntryName(directory ? entry.name.slice(0, -1) : entry.name);
    const target = path.resolve(rootReal, ...parts);
    if (!isInside(rootReal, target)) throw updateError('壓縮檔路徑超出目錄。', 'UPDATE_ZIP');
    if (directory) {
      await fs.mkdir(target, { recursive: true });
      continue;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    const data = inflateEntry(buf, entry);
    let existing;
    try {
      existing = await fs.lstat(target);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (existing && existing.isSymbolicLink()) throw updateError('拒絕寫入符號連結。', 'UPDATE_ZIP');
    await fs.writeFile(target, data);
    files.push(parts.join('/'));
  }
  return files;
}

module.exports = {
  listZipEntries,
  extractZipSafe,
  assertEntryName,
  MAX_ENTRY_BYTES,
  MAX_TOTAL_BYTES,
};
