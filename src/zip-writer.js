'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { PanelError } = require('./errors');

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosTime = ((d.getHours() & 0x1f) << 11)
    | ((d.getMinutes() & 0x3f) << 5)
    | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9)
    | (((d.getMonth() + 1) & 0x0f) << 5)
    | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function sanitizeZipEntryName(rawName) {
  if (typeof rawName !== 'string' || rawName.length === 0 || rawName.length > 320) {
    throw new PanelError('壓縮檔內路徑不合法。', 'BACKUP_ZIP', 400);
  }
  if (rawName.includes('\0') || rawName.includes(':')) {
    throw new PanelError('壓縮檔內路徑包含不合法字元。', 'BACKUP_ZIP', 400);
  }
  const norm = rawName.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm || norm.startsWith('/') || norm.startsWith('//')) {
    throw new PanelError('壓縮檔內路徑不可為絕對路徑。', 'BACKUP_ZIP', 400);
  }
  const parts = norm.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw new PanelError('壓縮檔內路徑包含不合法區段。', 'BACKUP_ZIP', 400);
    }
  }
  return norm;
}

function writeChunk(ws, buf) {
  return new Promise((resolve, reject) => {
    const ok = ws.write(buf, (err) => {
      if (err) reject(err);
    });
    if (ok) resolve();
    else ws.once('drain', resolve);
  });
}

function closeStream(ws) {
  return new Promise((resolve, reject) => {
    ws.once('error', reject);
    ws.end(() => resolve());
  });
}

/**
 * Streams a list of entries into a standard ZIP file on disk.
 * Each entry: { name: string, buf?: Buffer, absPath?: string, mtime?: Date, storeOnly?: boolean }
 */
async function writeZipFile(destAbs, entries) {
  await fsp.mkdir(path.dirname(destAbs), { recursive: true });
  const tmpAbs = `${destAbs}.${process.pid}.${Date.now()}.tmp`;
  const ws = fs.createWriteStream(tmpAbs);
  let streamErr = null;
  ws.on('error', (err) => { streamErr = err; });

  const centralRecords = [];
  let offset = 0;

  try {
    for (const ent of entries) {
      if (streamErr) throw streamErr;
      const cleanName = sanitizeZipEntryName(ent.name);
      const nameBuf = Buffer.from(cleanName, 'utf8');
      const rawBuf = Buffer.isBuffer(ent.buf) ? ent.buf : await fsp.readFile(ent.absPath);
      const crc = crc32(rawBuf);
      const { dosTime, dosDate } = dosDateTime(ent.mtime);

      const useStore = Boolean(ent.storeOnly) || rawBuf.length < 64 || /\.(vpk|zip|gz|7z|png|jpg|webp|bz2)$/i.test(cleanName);
      let compBuf = rawBuf;
      let method = 0;
      if (!useStore) {
        const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
        if (deflated.length < rawBuf.length) {
          compBuf = deflated;
          method = 8;
        }
      }

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(LOCAL_SIG, 0);
      localHeader.writeUInt16LE(20, 4);
      localHeader.writeUInt16LE(UTF8_FLAG, 6);
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(compBuf.length, 18);
      localHeader.writeUInt32LE(rawBuf.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28);

      await writeChunk(ws, localHeader);
      await writeChunk(ws, nameBuf);
      if (compBuf.length > 0) await writeChunk(ws, compBuf);

      const central = Buffer.alloc(46);
      central.writeUInt32LE(CENTRAL_SIG, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(UTF8_FLAG, 8);
      central.writeUInt16LE(method, 10);
      central.writeUInt16LE(dosTime, 12);
      central.writeUInt16LE(dosDate, 14);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(compBuf.length, 20);
      central.writeUInt32LE(rawBuf.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt16LE(0, 30);
      central.writeUInt16LE(0, 32);
      central.writeUInt16LE(0, 34);
      central.writeUInt16LE(0, 36);
      central.writeUInt32LE(0, 38);
      central.writeUInt32LE(offset, 42);
      centralRecords.push(Buffer.concat([central, nameBuf]));

      offset += 30 + nameBuf.length + compBuf.length;
    }

    const centralStart = offset;
    let centralSize = 0;
    for (const rec of centralRecords) {
      await writeChunk(ws, rec);
      centralSize += rec.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(EOCD_SIG, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(centralRecords.length, 8);
    eocd.writeUInt16LE(centralRecords.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(centralStart, 16);
    eocd.writeUInt16LE(0, 20);
    await writeChunk(ws, eocd);
    await closeStream(ws);
    if (streamErr) throw streamErr;

    await fsp.rename(tmpAbs, destAbs);
    const stat = await fsp.stat(destAbs);
    return { size: stat.size, entries: centralRecords.length };
  } catch (err) {
    ws.destroy();
    await fsp.rm(tmpAbs, { force: true }).catch(() => {});
    throw err;
  }
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - (22 + 65535));
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen !== buf.length) continue;
    return i;
  }
  throw new PanelError('這不是有效的 .zip 備份檔。', 'BACKUP_ZIP', 400);
}

/**
 * Safely reads entries from a ZIP buffer (or file path).
 * Supports optional filter(name) to read only specific files (e.g. manifest.json).
 */
async function readZipEntries(zipSource, {
  filter = null,
  maxEntries = 15000,
  maxEntryBytes = 128 * 1024 * 1024,
  maxTotalBytes = 512 * 1024 * 1024,
  maxRatio = 150,
} = {}) {
  const buf = Buffer.isBuffer(zipSource) ? zipSource : await fsp.readFile(zipSource);
  if (buf.length < 22) throw new PanelError('壓縮檔內容不完整。', 'BACKUP_ZIP', 400);

  const eocdOff = findEocd(buf);
  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  const centralSize = buf.readUInt32LE(eocdOff + 12);
  const centralOff = buf.readUInt32LE(eocdOff + 16);
  if (totalEntries > maxEntries) {
    throw new PanelError(`備份檔項目數量超過上限（${maxEntries}）。`, 'BACKUP_ZIP', 400);
  }
  if (centralOff + centralSize > eocdOff) {
    throw new PanelError('壓縮檔目錄結構損壞。', 'BACKUP_ZIP', 400);
  }

  const out = [];
  let pos = centralOff;
  let totalOut = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (pos + 46 > centralOff + centralSize) {
      throw new PanelError('壓縮檔目錄資料截斷。', 'BACKUP_ZIP', 400);
    }
    if (buf.readUInt32LE(pos) !== CENTRAL_SIG) {
      throw new PanelError('壓縮檔目錄標頭無效。', 'BACKUP_ZIP', 400);
    }
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const extAttrs = buf.readUInt32LE(pos + 38);
    const localOff = buf.readUInt32LE(pos + 42);
    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    // Skip directory entries
    if (rawName.endsWith('/')) continue;
    // Reject symlinks (Unix mode 0120000 in upper 16 bits)
    const unixMode = (extAttrs >>> 16) & 0xf000;
    if (unixMode === 0xa000) {
      throw new PanelError('備份檔不可包含符號連結。', 'BACKUP_ZIP', 400);
    }

    const cleanName = sanitizeZipEntryName(rawName);
    if (filter && !filter(cleanName)) continue;

    if (uncompSize > maxEntryBytes) {
      throw new PanelError(`備份檔內單一檔案過大：${cleanName}`, 'BACKUP_ZIP', 413);
    }
    if (compSize > 0 && uncompSize / compSize > maxRatio && uncompSize > 1024 * 1024) {
      throw new PanelError(`備份檔壓縮比異常：${cleanName}`, 'BACKUP_ZIP', 400);
    }
    totalOut += uncompSize;
    if (totalOut > maxTotalBytes) {
      throw new PanelError('備份檔解壓總大小超過安全上限。', 'BACKUP_ZIP', 413);
    }

    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== LOCAL_SIG) {
      throw new PanelError('壓縮檔本地標頭損壞。', 'BACKUP_ZIP', 400);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) {
      throw new PanelError('壓縮檔資料區截斷。', 'BACKUP_ZIP', 400);
    }
    const slice = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = Buffer.from(slice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(slice, { maxOutputLength: maxEntryBytes });
    } else {
      throw new PanelError(`不支援的 ZIP 壓縮方式（method ${method}）。`, 'BACKUP_ZIP', 400);
    }
    if (data.length !== uncompSize || crc32(data) !== expectedCrc) {
      throw new PanelError(`備份檔校驗失敗（檔案損壞）：${cleanName}`, 'BACKUP_ZIP', 400);
    }
    out.push({ name: cleanName, data });
  }

  return out;
}

module.exports = {
  crc32,
  sanitizeZipEntryName,
  writeZipFile,
  readZipEntries,
};
