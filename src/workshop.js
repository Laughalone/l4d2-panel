'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { atomicWrite } = require('./atomic');
const { createMutex } = require('./mutex');
const { PanelError } = require('./errors');
const { isInside, pathEscape } = require('./safe-path');

const DEFAULT_STEAMCMD_PATH = '';
const L4D2_APP_ID = 550;
const VPK_MAGIC = 0x55aa1234;
const STEAM_API_URL = 'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/';
const STEAM_COLLECTION_API_URL = 'https://api.steampowered.com/ISteamRemoteStorage/GetCollectionDetails/v1/';
const STEAM_API_TIMEOUT_MS = 15000;
const STEAM_API_MAX_BYTES = 4 * 1024 * 1024;
const STEAM_API_BATCH_SIZE = 100;
const STEAMCMD_TIMEOUT_MS = 15 * 60 * 1000;
const FILE_URL_TIMEOUT_MS = 15 * 60 * 1000;
const FILE_URL_MAX_REDIRECTS = 5;
const FILE_URL_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_JOB_LOG_LINES = 200;
const MAX_ADDONINFO_TREE_BYTES = 8 * 1024 * 1024;
const MAX_ADDONINFO_TEXT_BYTES = 256 * 1024;

const SERVER_RUNNING_MSG = '伺服器執行中會鎖住載入中的 VPK，請先停止伺服器再操作。';
const FILE_LOCKED_MSG = '檔案目前被其他程式鎖定或權限不足，請確認伺服器已完全停止後再試。';

const ALLOWED_STEAM_IMAGE_HOSTS = new Set([
  'steamuserimages-a.akamaihd.net',
  'images.steamusercontent.com',
  'cdn.steamusercontent.com',
  'steamcdn-a.akamaihd.net',
  'shared.akamai.steamstatic.com',
  'shared.fastly.steamstatic.com',
]);
const PREVIEW_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PREVIEW_IMAGE_BYTES = 2 * 1024 * 1024;

function detectImageContentType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  return null;
}

function isAllowedSteamImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return ALLOWED_STEAM_IMAGE_HOSTS.has(host)
    || host.endsWith('.steamusercontent.com')
    || host.endsWith('.steamstatic.com');
}

const ALLOWED_STEAM_HOSTS_EXACT = new Set([
  'steamusercontent.com',
  'steamcontent.com',
  'cdn.akamai.steamstatic.com',
  'steamuserimages-a.akamaihd.net',
]);

const ALLOWED_STEAM_HOST_SUFFIXES = [
  '.steamusercontent.com',
  '.steamcontent.com',
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mapFileLockError(err) {
  if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
    return new PanelError(FILE_LOCKED_MSG, 'FILE_LOCKED', 409);
  }
  return err;
}

function parseWorkshopId(input) {
  let raw;
  if (typeof input === 'number' && Number.isSafeInteger(input) && input > 0) {
    raw = String(input);
  } else if (typeof input === 'string') {
    raw = input.trim();
  } else {
    throw new PanelError('工作坊網址或 ID 格式不正確，請輸入 Steam 工作坊網址或純數字 ID。', 'BAD_WORKSHOP_ID', 400);
  }
  if (!raw || raw.length > 2048) {
    throw new PanelError('工作坊網址或 ID 格式不正確，請輸入 Steam 工作坊網址或純數字 ID。', 'BAD_WORKSHOP_ID', 400);
  }
  if (/^\d{1,20}$/.test(raw)) {
    return raw;
  }
  const steamMatch = /^steam:\/\/url\/CommunityFilePage\/(\d{1,20})(?:[/?#].*)?$/i.exec(raw);
  if (steamMatch) {
    return steamMatch[1];
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new PanelError('工作坊網址或 ID 格式不正確，請輸入 Steam 工作坊網址或純數字 ID。', 'BAD_WORKSHOP_ID', 400);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new PanelError('工作坊網址或 ID 格式不正確，請輸入 Steam 工作坊網址或純數字 ID。', 'BAD_WORKSHOP_ID', 400);
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'steamcommunity.com' && host !== 'www.steamcommunity.com') {
    throw new PanelError('工作坊網址必須是 steamcommunity.com。', 'BAD_WORKSHOP_ID', 400);
  }
  if (!/^\/(sharedfiles|workshop)\/filedetails\/?$/i.test(url.pathname)) {
    throw new PanelError('工作坊網址必須是 filedetails 頁面。', 'BAD_WORKSHOP_ID', 400);
  }
  const id = (url.searchParams.get('id') || '').trim();
  if (!/^\d{1,20}$/.test(id)) {
    throw new PanelError('工作坊網址缺少有效的數字 id 參數。', 'BAD_WORKSHOP_ID', 400);
  }
  return id;
}

function isAllowedSteamFileUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  if (!host || host.endsWith('.')) return false;
  if (ALLOWED_STEAM_HOSTS_EXACT.has(host)) return true;
  return ALLOWED_STEAM_HOST_SUFFIXES.some((suffix) => host.length > suffix.length && host.endsWith(suffix));
}

function assertAllowedSteamFileUrl(rawUrl) {
  if (!isAllowedSteamFileUrl(rawUrl)) {
    throw new PanelError('備援下載網址不在允許的 Steam 網域清單內。', 'DISALLOWED_URL', 400);
  }
  return new URL(rawUrl.trim()).toString();
}

function assertVpkFileName(name) {
  if (typeof name !== 'string' || name.length <= 4 || name.length > 200) {
    throw pathEscape('VPK 檔名不合法。');
  }
  if (name.trim() !== name || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw pathEscape('VPK 檔名不可包含路徑或非法字元。');
  }
  if (name === '.' || name === '..' || name.startsWith('.') || name.startsWith('-')) {
    throw pathEscape('VPK 檔名不合法。');
  }
  if (/[<>:"|?*\u0000-\u001f]/.test(name)) {
    throw pathEscape('VPK 檔名含有不允許的字元。');
  }
  if (name.endsWith('.') || name.endsWith(' ')) {
    throw pathEscape('VPK 檔名不合法。');
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) {
    throw pathEscape('VPK 檔名不可為系統保留名稱。');
  }
  const lower = name.toLowerCase();
  if (!lower.endsWith('.vpk')) {
    throw pathEscape('檔名必須以 .vpk 結尾。');
  }
  if (lower.endsWith('.panel-tmp') || lower.endsWith('.panel-old')) {
    throw pathEscape('不可操作面板暫存檔。');
  }
  return name;
}

function inferWorkshopId(fileName) {
  if (typeof fileName !== 'string' || !fileName.toLowerCase().endsWith('.vpk')) return null;
  const base = fileName.slice(0, -4);
  if (/^\d{1,20}$/.test(base)) return base;
  return null;
}

function isVpkMagicBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf.readUInt32LE(0) === VPK_MAGIC;
}

async function verifyVpkMagic(filePath) {
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fh.read(buf, 0, 4, 0);
    return bytesRead === 4 && isVpkMagicBuffer(buf);
  } catch {
    return false;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function parseAddonInfoKv(text) {
  if (typeof text !== 'string' || !text) return null;
  const cleaned = text.replace(/^\uFEFF/, '');
  const fields = { title: null, version: null, author: null };
  const lines = cleaned.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line || line === '{' || line === '}') continue;
    const match = /^"?(addontitle|addonversion|addonauthor)"?\s+(?:"((?:[^"\\]|\\.)*)"|([^\s"]+))/i.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = (match[2] != null ? match[2].replace(/\\"/g, '"') : match[3] || '').trim();
    if (!val) continue;
    if (key === 'addontitle' && !fields.title) fields.title = val.slice(0, 200);
    else if (key === 'addonversion' && !fields.version) fields.version = val.slice(0, 64);
    else if (key === 'addonauthor' && !fields.author) fields.author = val.slice(0, 120);
  }
  if (!fields.title && !fields.version && !fields.author) return null;
  return fields;
}

function decodeAddonInfoBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  return buf.toString('utf8');
}

function readCString(buf, offset) {
  const zero = buf.indexOf(0, offset);
  if (zero === -1) return null;
  return { str: buf.toString('utf8', offset, zero), next: zero + 1 };
}

const MAX_MISSION_TEXT_BYTES = 256 * 1024;
const MAX_MISSION_FILES = 16;

function tokenizeKv(text) {
  const tokens = [];
  const src = String(text || '').replace(/^\uFEFF/, '');
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch <= ' ') {
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    if (ch === '{' || ch === '}') {
      tokens.push({ type: ch });
      i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let val = '';
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < src.length) {
          i += 1;
          if (src[i] === 'n') val += '\n';
          else if (src[i] === 't') val += '\t';
          else val += src[i];
        } else {
          val += src[i];
        }
        i += 1;
      }
      if (src[i] === '"') i += 1;
      tokens.push({ type: 'str', value: val });
      continue;
    }
    let start = i;
    while (i < src.length && src[i] > ' ' && src[i] !== '{' && src[i] !== '}' && src[i] !== '"') {
      if (src[i] === '/' && src[i + 1] === '/') break;
      i += 1;
    }
    tokens.push({ type: 'str', value: src.slice(start, i) });
  }
  return tokens;
}

function parseKvEntries(tokens, state) {
  const entries = [];
  while (state.idx < tokens.length) {
    const tok = tokens[state.idx];
    if (tok.type === '}') {
      state.idx += 1;
      break;
    }
    if (tok.type === '{') {
      state.idx += 1;
      parseKvEntries(tokens, state);
      continue;
    }
    const key = tok.value;
    state.idx += 1;
    if (state.idx >= tokens.length) break;
    const next = tokens[state.idx];
    if (next.type === '{') {
      state.idx += 1;
      entries.push({ key, children: parseKvEntries(tokens, state) });
    } else if (next.type === 'str') {
      state.idx += 1;
      entries.push({ key, value: next.value });
    }
  }
  return entries;
}

function extractMissionChapters(modeEntries) {
  const chapters = [];
  const seen = new Set();
  for (const item of modeEntries || []) {
    if (!item.children) continue;
    let mapCode = null;
    let displayName = null;
    for (const field of item.children) {
      if (typeof field.value !== 'string') continue;
      const k = field.key.toLowerCase();
      if (k === 'map' && !mapCode) mapCode = field.value.trim();
      else if (k === 'displayname' && !displayName) displayName = field.value.trim();
    }
    if (mapCode && /^[A-Za-z0-9_]{1,64}$/.test(mapCode)) {
      const lower = mapCode.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        chapters.push({
          map: mapCode,
          label: displayName ? displayName.slice(0, 200) : null,
        });
      }
    }
  }
  return chapters;
}

function parseMissionKv(text) {
  if (typeof text !== 'string' || !text) return null;
  const tokens = tokenizeKv(text);
  if (tokens.length === 0) return null;
  const rootEntries = parseKvEntries(tokens, { idx: 0 });
  const missionNode = rootEntries.find((e) => e.children && e.key.toLowerCase() === 'mission') || rootEntries.find((e) => e.children);
  const body = missionNode ? missionNode.children : rootEntries;

  let displayTitle = null;
  let fallbackName = null;
  let modesNode = null;
  for (const entry of body) {
    const k = entry.key.toLowerCase();
    if (typeof entry.value === 'string') {
      const val = entry.value.trim();
      if (k === 'displaytitle' && val && !displayTitle) displayTitle = val.slice(0, 200);
      else if (k === 'name' && val && !fallbackName) fallbackName = val.slice(0, 200);
    } else if (entry.children && k === 'modes' && !modesNode) {
      modesNode = entry.children;
    }
  }

  let chapters = [];
  const campaignSet = new Set();
  const survivalMaps = [];
  if (modesNode) {
    const coopNode = modesNode.find((m) => m.children && m.key.toLowerCase() === 'coop');
    const versusNode = modesNode.find((m) => m.children && m.key.toLowerCase() === 'versus');
    if (coopNode) chapters = extractMissionChapters(coopNode.children);
    if (chapters.length === 0 && versusNode) {
      chapters = extractMissionChapters(versusNode.children);
    }
    if (chapters.length === 0) {
      for (const m of modesNode) {
        if (!m.children || m.key.toLowerCase() === 'survival') continue;
        const found = extractMissionChapters(m.children);
        if (found.length > 0) {
          chapters = found;
          break;
        }
      }
    }
    for (const ch of chapters) campaignSet.add(ch.map.toLowerCase());
    if (versusNode) {
      for (const ch of extractMissionChapters(versusNode.children)) {
        campaignSet.add(ch.map.toLowerCase());
      }
    }
    const survivalNode = modesNode.find((m) => m.children && m.key.toLowerCase() === 'survival');
    if (survivalNode) {
      for (const ch of extractMissionChapters(survivalNode.children)) {
        const lower = ch.map.toLowerCase();
        if (!campaignSet.has(lower)) survivalMaps.push(lower);
      }
    }
  }

  const title = displayTitle || fallbackName || null;
  if (!title && chapters.length === 0 && survivalMaps.length === 0) return null;
  return { title, chapters, survivalMaps };
}

async function readVpkEntryBytes(fh, st, headerSize, treeSize, tree, pos, preloadBytes, archiveIndex, entryOffset, entryLength, maxBytes) {
  const totalLen = preloadBytes + (archiveIndex === 0x7fff ? entryLength : 0);
  if (totalLen <= 0 || totalLen > maxBytes) return null;
  const parts = [];
  if (preloadBytes > 0) {
    parts.push(tree.subarray(pos, pos + preloadBytes));
  }
  if (entryLength > 0 && archiveIndex === 0x7fff) {
    const dataPos = headerSize + treeSize + entryOffset;
    if (dataPos + entryLength <= st.size) {
      const bodyBuf = Buffer.alloc(entryLength);
      const r = await fh.read(bodyBuf, 0, entryLength, dataPos);
      if (r.bytesRead > 0) parts.push(bodyBuf.subarray(0, r.bytesRead));
    }
  }
  return parts.length > 0 ? Buffer.concat(parts) : null;
}

async function readVpkCatalogMeta(filePath) {
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const st = await fh.stat();
    if (st.size < 12) return null;
    const header = Buffer.alloc(Math.min(28, st.size));
    await fh.read(header, 0, header.length, 0);
    if (header.readUInt32LE(0) !== VPK_MAGIC) return null;
    const version = header.readUInt32LE(4);
    if (version !== 1 && version !== 2) return null;
    const headerSize = version === 1 ? 12 : 28;
    if (st.size < headerSize) return null;
    const treeSize = header.readUInt32LE(8);
    if (treeSize <= 0 || treeSize > MAX_ADDONINFO_TREE_BYTES || headerSize + treeSize > st.size) {
      return null;
    }
    const tree = Buffer.alloc(treeSize);
    const { bytesRead } = await fh.read(tree, 0, treeSize, headerSize);
    if (bytesRead < treeSize) return null;

    let addonInfo = null;
    const maps = [];
    const mapSeen = new Set();
    const missions = [];

    let pos = 0;
    while (pos < tree.length) {
      const extRes = readCString(tree, pos);
      if (!extRes) break;
      pos = extRes.next;
      if (extRes.str === '') break;
      const extLower = extRes.str.toLowerCase();

      while (pos < tree.length) {
        const dirRes = readCString(tree, pos);
        if (!dirRes) return { addonInfo, maps, missions };
        pos = dirRes.next;
        if (dirRes.str === '') break;
        const dirLower = dirRes.str.toLowerCase();
        const isRootDir = dirRes.str === ' ' || dirRes.str === '';

        while (pos < tree.length) {
          const nameRes = readCString(tree, pos);
          if (!nameRes) return { addonInfo, maps, missions };
          pos = nameRes.next;
          if (nameRes.str === '') break;
          if (pos + 18 > tree.length) return { addonInfo, maps, missions };

          const preloadBytes = tree.readUInt16LE(pos + 4);
          const archiveIndex = tree.readUInt16LE(pos + 6);
          const entryOffset = tree.readUInt32LE(pos + 8);
          const entryLength = tree.readUInt32LE(pos + 12);
          const terminator = tree.readUInt16LE(pos + 16);
          pos += 18;
          if (terminator !== 0xffff || pos + preloadBytes > tree.length) {
            return { addonInfo, maps, missions };
          }

          if (extLower === 'bsp' && dirLower === 'maps' && /^[A-Za-z0-9_]{1,64}$/.test(nameRes.str)) {
            const lower = nameRes.str.toLowerCase();
            if (!mapSeen.has(lower)) {
              mapSeen.add(lower);
              maps.push(nameRes.str);
            }
          } else if (extLower === 'txt' && isRootDir && nameRes.str.toLowerCase() === 'addoninfo' && !addonInfo) {
            const buf = await readVpkEntryBytes(
              fh, st, headerSize, treeSize, tree, pos,
              preloadBytes, archiveIndex, entryOffset, entryLength, MAX_ADDONINFO_TEXT_BYTES,
            );
            if (buf) addonInfo = parseAddonInfoKv(decodeAddonInfoBuffer(buf));
          } else if (extLower === 'txt' && dirLower === 'missions' && missions.length < MAX_MISSION_FILES) {
            const buf = await readVpkEntryBytes(
              fh, st, headerSize, treeSize, tree, pos,
              preloadBytes, archiveIndex, entryOffset, entryLength, MAX_MISSION_TEXT_BYTES,
            );
            if (buf) {
              const parsed = parseMissionKv(decodeAddonInfoBuffer(buf));
              if (parsed) missions.push(parsed);
            }
          }
          pos += preloadBytes;
        }
      }
    }
    return { addonInfo, maps, missions };
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function readVpkAddonInfo(filePath) {
  const meta = await readVpkCatalogMeta(filePath);
  return meta ? meta.addonInfo : null;
}

function createCatalogMetaCache({ maxEntries = 512 } = {}) {
  const cache = new Map();
  async function get(filePath, size, mtimeMs) {
    const key = filePath;
    const hit = cache.get(key);
    if (hit && hit.size === size && hit.mtimeMs === mtimeMs) {
      return hit.meta;
    }
    const meta = await readVpkCatalogMeta(filePath);
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
    cache.set(key, { size, mtimeMs, meta });
    return meta;
  }
  return { get, clear: () => cache.clear() };
}

function createAddonInfoCache(options) {
  const metaCache = createCatalogMetaCache(options);
  return {
    async get(filePath, size, mtimeMs) {
      const meta = await metaCache.get(filePath, size, mtimeMs);
      return meta ? meta.addonInfo : null;
    },
    clear: () => metaCache.clear(),
  };
}

function sanitizeLogLine(line) {
  let text = String(line == null ? '' : line);
  // Strip ANSI OSC and CSI escape sequences
  text = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  text = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  text = text.replace(/\x1b[@-Z\\-_]/g, '');
  // Strip remaining control characters except tab
  text = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  // Redact password/token-like values
  text = text.replace(
    /(\b(?:rcon_password|sv_password|password|passwd|steam_guard|token)\b)(\s*[=:]\s*|\s+)("[^"]*"|'[^']*'|\S+)/gi,
    '$1$2***',
  );
  text = text.replace(
    /(\+login\s+)(?!anonymous\b)(\S+)(\s+)(\S+)/gi,
    '$1$2$3***',
  );
  text = text.replace(/\s+$/g, '');
  if (text.length > 500) text = `${text.slice(0, 497)}...`;
  return text;
}

async function readResponseTextWithCap(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PanelError('Steam Web API 回應過大。', 'STEAM_API', 502);
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        throw new PanelError('Steam Web API 回應過大。', 'STEAM_API', 502);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  if (typeof res.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new PanelError('Steam Web API 回應過大。', 'STEAM_API', 502);
    }
    return text;
  }
  if (typeof res.json === 'function') {
    const obj = await res.json();
    const text = JSON.stringify(obj);
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new PanelError('Steam Web API 回應過大。', 'STEAM_API', 502);
    }
    return text;
  }
  throw new PanelError('無法讀取 Steam Web API 回應。', 'STEAM_API', 502);
}

function normalizeRawDetail(raw) {
  if (!isPlainObject(raw)) return null;
  const id = raw.publishedfileid != null ? String(raw.publishedfileid).trim() : '';
  return {
    result: Number(raw.result) || 0,
    publishedfileid: id,
    title: typeof raw.title === 'string' ? raw.title.trim() : '',
    timeUpdated: Number(raw.time_updated) || 0,
    timeCreated: Number(raw.time_created) || 0,
    fileSize: Number(raw.file_size) || 0,
    filename: typeof raw.filename === 'string' ? raw.filename.trim() : '',
    fileUrl: typeof raw.file_url === 'string' ? raw.file_url.trim() : '',
    previewUrl: typeof raw.preview_url === 'string' ? raw.preview_url.trim() : '',
    consumerAppId: Number(raw.consumer_app_id) || 0,
    creatorAppId: Number(raw.creator_app_id) || 0,
    banned: Boolean(raw.banned),
    visibility: Number(raw.visibility) || 0,
    fileType: raw.file_type != null ? Number(raw.file_type) : 0,
    hcontentFile: typeof raw.hcontent_file === 'string' ? raw.hcontent_file.trim() : '',
  };
}


async function fetchCollectionChildren(collectionId, { fetchImpl = global.fetch, timeoutMs = STEAM_API_TIMEOUT_MS } = {}) {
  const cid = String(collectionId || '').trim();
  if (!/^\d{1,20}$/.test(cid)) {
    throw new PanelError('請輸入有效的工作坊合集網址或 ID。', 'WORKSHOP_ID', 400);
  }
  const params = new URLSearchParams();
  params.set('collectioncount', '1');
  params.set('publishedfileids[0]', cid);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(STEAM_COLLECTION_API_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    throw new PanelError(`無法連線至 Steam 合集 API（${err.message || '網路錯誤'}）。`, 'STEAM_API', 502);
  }
  clearTimeout(timer);
  if (!res.ok) {
    throw new PanelError(`Steam 合集 API 回應失敗（HTTP ${res.status}）。`, 'STEAM_API', 502);
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new PanelError('Steam 合集 API 回傳格式無效。', 'STEAM_API', 502);
  }
  const list = data && data.response && Array.isArray(data.response.collectiondetails)
    ? data.response.collectiondetails
    : [];
  const col = list[0];
  if (!col || Number(col.result) !== 1 || !Array.isArray(col.children) || col.children.length === 0) {
    throw new PanelError('找不到公開的 Steam 工作坊合集，或該合集內沒有任何項目。', 'COLLECTION_EMPTY', 404);
  }
  const seen = new Set();
  const childIds = [];
  for (const ch of col.children) {
    const pid = ch && ch.publishedfileid != null ? String(ch.publishedfileid).trim() : '';
    if (!/^\d{1,20}$/.test(pid) || seen.has(pid)) continue;
    if (ch.filetype != null && Number(ch.filetype) !== 0) continue;
    seen.add(pid);
    childIds.push(pid);
    if (childIds.length >= 200) break;
  }
  if (childIds.length === 0) {
    throw new PanelError('此合集內沒有可下載的工作坊項目。', 'COLLECTION_EMPTY', 404);
  }
  return childIds;
}

function validateWorkshopDetail(detail) {
  if (!detail || detail.result !== 1) {
    throw new PanelError('找不到這個 Steam 工作坊項目（可能已下架、ID 錯誤或設為私人）。', 'WORKSHOP_NOT_FOUND', 404);
  }
  if (detail.consumerAppId !== L4D2_APP_ID) {
    throw new PanelError('此工作坊項目不是 Left 4 Dead 2（AppID 550）的內容。', 'NOT_L4D2', 400);
  }
  const isCollection = detail.fileType === 2;
  const hasFile = detail.fileSize > 0
    || Boolean(detail.filename)
    || Boolean(detail.fileUrl)
    || Boolean(detail.hcontentFile);
  if (isCollection || !hasFile) {
    throw new PanelError('暫不支援合集，請逐一輸入地圖網址。', 'COLLECTION_UNSUPPORTED', 400);
  }
  return detail;
}

async function fetchWorkshopDetails(ids, { fetchImpl = global.fetch, timeoutMs = STEAM_API_TIMEOUT_MS } = {}) {
  const unique = [];
  const seen = new Set();
  for (const rawId of ids || []) {
    const id = String(rawId || '').trim();
    if (!/^\d{1,20}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const byId = new Map();
  if (unique.length === 0) return byId;
  if (typeof fetchImpl !== 'function') {
    throw new PanelError('系統不支援 fetch，無法連線至 Steam Web API。', 'STEAM_API', 502);
  }

  for (let i = 0; i < unique.length; i += STEAM_API_BATCH_SIZE) {
    const chunk = unique.slice(i, i + STEAM_API_BATCH_SIZE);
    const params = new URLSearchParams();
    params.set('itemcount', String(chunk.length));
    chunk.forEach((id, idx) => {
      params.set(`publishedfileids[${idx}]`, id);
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(STEAM_API_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') {
        throw new PanelError('連線 Steam Web API 逾時，請稍後再試。', 'STEAM_API', 502);
      }
      throw new PanelError(`無法連線至 Steam Web API：${err.message || '網路錯誤'}`, 'STEAM_API', 502);
    }

    let text;
    try {
      if (!res || !res.ok) {
        const status = res ? res.status : 'unknown';
        throw new PanelError(`Steam Web API 回傳錯誤（HTTP ${status}）。`, 'STEAM_API', 502);
      }
      text = await readResponseTextWithCap(res, STEAM_API_MAX_BYTES);
    } catch (err) {
      if (err instanceof PanelError) throw err;
      if (err && err.name === 'AbortError') {
        throw new PanelError('讀取 Steam Web API 回應逾時，請稍後再試。', 'STEAM_API', 502);
      }
      throw new PanelError(`讀取 Steam Web API 失敗：${err.message || '未知錯誤'}`, 'STEAM_API', 502);
    } finally {
      clearTimeout(timer);
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PanelError('Steam Web API 回傳的 JSON 無法解析。', 'STEAM_API', 502);
    }
    const list = parsed?.response?.publishedfiledetails;
    if (!Array.isArray(list)) {
      throw new PanelError('Steam Web API 回傳格式不正確。', 'STEAM_API', 502);
    }
    for (const raw of list) {
      const normalized = normalizeRawDetail(raw);
      if (normalized && normalized.publishedfileid) {
        byId.set(normalized.publishedfileid, normalized);
      }
    }
  }
  return byId;
}

function computeManualLinkTimeUpdated(fileMtimeMs, remoteTimeUpdated) {
  const fileMtimeSec = Math.floor(Number(fileMtimeMs) / 1000);
  const remoteSec = Number(remoteTimeUpdated) || 0;
  if (remoteSec > 0 && fileMtimeSec >= remoteSec) {
    return remoteSec;
  }
  return fileMtimeSec;
}

function computeUpdateStatus({ inferred, timeUpdated, mtime }, remoteEntry) {
  if (!remoteEntry) return null;
  if (remoteEntry.removed) {
    return {
      available: false,
      removed: true,
      remoteTimeUpdated: null,
      checkedAt: remoteEntry.checkedAt,
    };
  }
  if (remoteEntry.consumerAppId && remoteEntry.consumerAppId !== L4D2_APP_ID) {
    return {
      available: false,
      removed: false,
      remoteTimeUpdated: remoteEntry.timeUpdated || null,
      checkedAt: remoteEntry.checkedAt,
    };
  }
  const baseline = inferred ? Math.floor(Number(mtime) / 1000) : (Number(timeUpdated) || 0);
  const remoteTime = Number(remoteEntry.timeUpdated) || 0;
  const available = remoteTime > 0 && remoteTime > baseline;
  return {
    available,
    removed: false,
    remoteTimeUpdated: remoteTime || null,
    checkedAt: remoteEntry.checkedAt,
  };
}

async function validateSteamcmdPath(rawPath, { platform = process.platform } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new PanelError('請輸入 steamcmd 路徑。', 'STEAMCMD_INVALID', 400);
  }
  if (/[\r\n\0]/.test(rawPath)) {
    throw new PanelError('steamcmd 路徑含有不允許的字元。', 'STEAMCMD_INVALID', 400);
  }
  const trimmed = rawPath.trim();
  if (!path.isAbsolute(trimmed)) {
    throw new PanelError('steamcmd 路徑必須是絕對路徑。', 'STEAMCMD_INVALID', 400);
  }
  const base = path.basename(trimmed).toLowerCase();
  const allowedBase = platform === 'win32'
    ? base === 'steamcmd.exe'
    : (base === 'steamcmd.exe' || base === 'steamcmd.sh');
  if (!allowedBase) {
    const expected = platform === 'win32' ? 'steamcmd.exe' : 'steamcmd.exe 或 steamcmd.sh';
    throw new PanelError(`steamcmd 檔名必須是 ${expected}。`, 'STEAMCMD_INVALID', 400);
  }
  let st;
  try {
    st = await fsp.lstat(trimmed);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new PanelError('找不到指定的 steamcmd 檔案。', 'STEAMCMD_NOT_FOUND', 400);
    }
    throw mapFileLockError(err);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new PanelError('指定的 steamcmd 路徑不是一般檔案。', 'STEAMCMD_INVALID', 400);
  }
  return path.resolve(trimmed);
}

function createWorkshopSettingsStore(file, { defaultSteamcmdPath = DEFAULT_STEAMCMD_PATH, platform = process.platform } = {}) {
  const exclusive = createMutex();
  let steamcmdPath = defaultSteamcmdPath;

  async function load() {
    try {
      const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (isPlainObject(parsed) && typeof parsed.steamcmdPath === 'string' && parsed.steamcmdPath.trim()) {
        steamcmdPath = parsed.steamcmdPath.trim();
      } else {
        steamcmdPath = defaultSteamcmdPath;
      }
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) {
        steamcmdPath = defaultSteamcmdPath;
        return { steamcmdPath };
      }
      throw err;
    }
    return { steamcmdPath };
  }

  async function checkExists(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
    try {
      const st = await fsp.lstat(targetPath);
      return st.isFile() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  }

  async function get() {
    const exists = await checkExists(steamcmdPath);
    return { path: steamcmdPath, exists };
  }

  function save(rawPath) {
    return exclusive(async () => {
      const validated = await validateSteamcmdPath(rawPath, { platform });
      await atomicWrite(file, `${JSON.stringify({ version: 1, steamcmdPath: validated }, null, 2)}\n`);
      steamcmdPath = validated;
      return { path: steamcmdPath, exists: true };
    });
  }

  function currentPath() {
    return steamcmdPath;
  }

  return { load, get, save, currentPath };
}

function createWorkshopMappingStore(file) {
  const exclusive = createMutex();
  let items = {};

  async function load() {
    try {
      const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (!isPlainObject(parsed) || !isPlainObject(parsed.items)) {
        items = {};
        return items;
      }
      const next = {};
      for (const [rawKey, entry] of Object.entries(parsed.items)) {
        if (!isPlainObject(entry) || typeof entry.file !== 'string' || !entry.file.trim()) continue;
        const pid = entry.publishedfileid != null ? String(entry.publishedfileid).trim() : '';
        if (!/^\d{1,20}$/.test(pid)) continue;
        const key = rawKey.toLowerCase();
        next[key] = {
          file: entry.file.trim(),
          publishedfileid: pid,
          title: typeof entry.title === 'string' ? entry.title : '',
          timeUpdated: Number(entry.timeUpdated) || 0,
          installedAt: typeof entry.installedAt === 'string' ? entry.installedAt : '',
          installedBy: typeof entry.installedBy === 'string' ? entry.installedBy : 'unknown',
          method: ['steamcmd', 'file_url', 'linked'].includes(entry.method) ? entry.method : 'linked',
          previewUrl: typeof entry.previewUrl === 'string' ? entry.previewUrl : '',
          pendingRestart: entry.pendingRestart === true,
        };
      }
      items = next;
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) {
        items = {};
        return items;
      }
      throw err;
    }
    return items;
  }

  async function persistLocked() {
    await atomicWrite(file, `${JSON.stringify({ version: 1, items }, null, 2)}\n`);
  }

  function get(fileName) {
    if (typeof fileName !== 'string') return null;
    const hit = items[fileName.toLowerCase()];
    return hit ? { ...hit } : null;
  }

  function getAll() {
    const copy = {};
    for (const [k, v] of Object.entries(items)) copy[k] = { ...v };
    return copy;
  }

  function findByPublishedId(publishedfileid) {
    const pid = String(publishedfileid || '').trim();
    for (const entry of Object.values(items)) {
      if (entry.publishedfileid === pid) return { ...entry };
    }
    return null;
  }

  function set(fileName, entry) {
    return exclusive(async () => {
      const key = fileName.toLowerCase();
      items[key] = {
        file: fileName,
        publishedfileid: String(entry.publishedfileid),
        title: typeof entry.title === 'string' ? entry.title : '',
        timeUpdated: Number(entry.timeUpdated) || 0,
        installedAt: entry.installedAt || new Date().toISOString(),
        installedBy: entry.installedBy || 'unknown',
        method: ['steamcmd', 'file_url', 'linked'].includes(entry.method) ? entry.method : 'linked',
        previewUrl: typeof entry.previewUrl === 'string' ? entry.previewUrl : '',
        pendingRestart: entry.pendingRestart === true,
      };
      await persistLocked();
      return { ...items[key] };
    });
  }

  function remove(fileName) {
    return exclusive(async () => {
      const key = fileName.toLowerCase();
      if (!(key in items)) return false;
      delete items[key];
      await persistLocked();
      return true;
    });
  }

  return { load, get, getAll, findByPublishedId, set, remove };
}

function killProcessTree(child, platform = process.platform) {
  if (!child || !child.pid) return;
  if (platform === 'win32') {
    try {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // ignore
  }
}

function defaultSteamcmdRunner({
  steamcmdPath,
  args,
  onLog = () => {},
  timeoutMs = STEAMCMD_TIMEOUT_MS,
  platform = process.platform,
}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(steamcmdPath, args, {
        cwd: path.dirname(steamcmdPath),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, exitCode: null, timedOut: false, sawErrorLine: false, errorMessage: err.message });
      return;
    }

    let settled = false;
    let timedOut = false;
    let sawErrorLine = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    const handleLine = (rawLine) => {
      const clean = sanitizeLogLine(rawLine);
      if (!clean) return;
      onLog(clean);
      if (/ERROR!|\bFailure\b/i.test(clean)) {
        sawErrorLine = true;
      }
    };

    const feedChunk = (chunk, isErr) => {
      const text = chunk.toString('utf8');
      if (isErr) {
        stderrBuf += text;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() || '';
        for (const l of lines) handleLine(l);
      } else {
        stdoutBuf += text;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || '';
        for (const l of lines) handleLine(l);
      }
    };

    if (child.stdout) child.stdout.on('data', (c) => feedChunk(c, false));
    if (child.stderr) child.stderr.on('data', (c) => feedChunk(c, true));

    const timer = setTimeout(() => {
      timedOut = true;
      onLog('steamcmd 執行逾時，正在中止程序…');
      killProcessTree(child, platform);
    }, timeoutMs);

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stdoutBuf) handleLine(stdoutBuf);
      if (stderrBuf) handleLine(stderrBuf);
      resolve(res);
    };

    child.once('error', (err) => {
      finish({ ok: false, exitCode: null, timedOut, sawErrorLine, errorMessage: err.message });
    });

    child.once('close', (code) => {
      const ok = !timedOut && code === 0 && !sawErrorLine;
      let errorMessage = null;
      if (timedOut) errorMessage = 'steamcmd 下載逾時。';
      else if (code !== 0) errorMessage = `steamcmd 結束代碼 ${code}。`;
      else if (sawErrorLine) errorMessage = 'steamcmd 回報下載失敗。';
      finish({ ok, exitCode: code, timedOut, sawErrorLine, errorMessage });
    });
  });
}

async function findDownloadedVpkInDir(contentDir) {
  let entries;
  try {
    entries = await fsp.readdir(contentDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let best = null;
  for (const ent of entries) {
    if (ent.isSymbolicLink() || ent.isDirectory()) continue;
    const abs = path.join(contentDir, ent.name);
    let st;
    try {
      st = await fsp.lstat(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size < 4) continue;
    if (!(await verifyVpkMagic(abs))) continue;
    if (!best || st.size > best.size) {
      best = { abs, size: st.size };
    }
  }
  return best;
}

async function downloadFromFileUrl({
  fileUrl,
  expectedSize = 0,
  destTmpPath,
  fetchImpl = global.fetch,
  maxRedirects = FILE_URL_MAX_REDIRECTS,
  maxBytes = FILE_URL_MAX_BYTES,
  timeoutMs = FILE_URL_TIMEOUT_MS,
  onLog = () => {},
}) {
  if (typeof fetchImpl !== 'function') {
    throw new PanelError('系統不支援 fetch，無法進行備援下載。', 'FALLBACK_FAILED', 502);
  }
  let currentUrl = assertAllowedSteamFileUrl(fileUrl);
  let res = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
      });
      if (res && res.status >= 300 && res.status < 400) {
        const location = typeof res.headers?.get === 'function'
          ? res.headers.get('location')
          : (res.headers?.location || res.headers?.Location || '');
        if (!location) {
          throw new PanelError('備援下載遇到無效的重導向。', 'FALLBACK_FAILED', 502);
        }
        if (hop === maxRedirects) {
          throw new PanelError('備援下載重導向次數過多。', 'FALLBACK_FAILED', 502);
        }
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = assertAllowedSteamFileUrl(nextUrl);
        continue;
      }
      break;
    }

    if (!res || !res.ok) {
      const status = res ? res.status : 'unknown';
      throw new PanelError(`備援下載失敗（HTTP ${status}）。`, 'FALLBACK_FAILED', 502);
    }

    const contentLengthHeader = typeof res.headers?.get === 'function'
      ? res.headers.get('content-length')
      : (res.headers?.['content-length'] || '');
    const declaredLen = Number(contentLengthHeader);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      throw new PanelError('備援下載檔案超過大小上限。', 'FILE_TOO_LARGE', 400);
    }

    await fsp.mkdir(path.dirname(destTmpPath), { recursive: true });
    let written = 0;

    if (res.body && typeof res.body.getReader === 'function') {
      const ws = fs.createWriteStream(destTmpPath);
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          written += buf.length;
          if (written > maxBytes) {
            await reader.cancel().catch(() => {});
            ws.destroy();
            throw new PanelError('備援下載檔案超過大小上限。', 'FILE_TOO_LARGE', 400);
          }
          if (!ws.write(buf)) {
            await new Promise((resolve, reject) => {
              ws.once('drain', resolve);
              ws.once('error', reject);
            });
          }
        }
        await new Promise((resolve, reject) => {
          ws.once('error', reject);
          ws.end(resolve);
        });
      } catch (err) {
        ws.destroy();
        throw err;
      } finally {
        reader.releaseLock();
      }
    } else if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      const ws = fs.createWriteStream(destTmpPath);
      try {
        for await (const chunk of res.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          written += buf.length;
          if (written > maxBytes) {
            ws.destroy();
            throw new PanelError('備援下載檔案超過大小上限。', 'FILE_TOO_LARGE', 400);
          }
          if (!ws.write(buf)) {
            await new Promise((resolve, reject) => {
              ws.once('drain', resolve);
              ws.once('error', reject);
            });
          }
        }
        await new Promise((resolve, reject) => {
          ws.once('error', reject);
          ws.end(resolve);
        });
      } catch (err) {
        ws.destroy();
        throw err;
      }
    } else if (typeof res.arrayBuffer === 'function') {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length > maxBytes) {
        throw new PanelError('備援下載檔案超過大小上限。', 'FILE_TOO_LARGE', 400);
      }
      written = buf.length;
      await fsp.writeFile(destTmpPath, buf);
    } else {
      throw new PanelError('無法讀取備援下載內容。', 'FALLBACK_FAILED', 502);
    }

    if (expectedSize > 0 && Math.abs(written - expectedSize) > expectedSize * 0.01) {
      throw new PanelError(
        `備援下載大小不符（收到 ${written} 位元組，預期約 ${expectedSize} 位元組）。`,
        'SIZE_MISMATCH',
        502,
      );
    }
    if (!(await verifyVpkMagic(destTmpPath))) {
      throw new PanelError('下載的檔案不是有效的 VPK 格式。', 'BAD_VPK', 400);
    }
    onLog(`備援下載完成（${written} 位元組）。`);
    return { size: written };
  } catch (err) {
    await fsp.rm(destTmpPath, { force: true }).catch(() => {});
    if (err instanceof PanelError) throw err;
    if (err && err.name === 'AbortError') {
      throw new PanelError('備援下載逾時。', 'FALLBACK_FAILED', 502);
    }
    throw new PanelError(`備援下載失敗：${err.message || '未知錯誤'}`, 'FALLBACK_FAILED', 502);
  } finally {
    clearTimeout(timer);
  }
}

async function listVpkDir(dir) {
  let entries;
  try {
    const st = await fsp.lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink() || ent.isDirectory()) continue;
    const lower = ent.name.toLowerCase();
    if (ent.name.startsWith('.') || !lower.endsWith('.vpk')) continue;
    if (lower.endsWith('.panel-tmp') || lower.endsWith('.panel-old')) continue;
    try {
      assertVpkFileName(ent.name);
    } catch {
      continue;
    }
    const abs = path.join(dir, ent.name);
    if (!isInside(dir, abs)) continue;
    let st;
    try {
      st = await fsp.lstat(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    out.push({
      file: ent.name,
      abs,
      size: st.size,
      mtime: Math.round(st.mtimeMs),
      mtimeMs: st.mtimeMs,
    });
  }
  return out;
}

function createWorkshopService({
  paths,
  launch,
  audit,
  mapCatalog,
  fetchImpl = global.fetch,
  steamcmdRunner = defaultSteamcmdRunner,
  defaultSteamcmdPath = DEFAULT_STEAMCMD_PATH,
  steamcmdTimeoutMs = STEAMCMD_TIMEOUT_MS,
  apiTimeoutMs = STEAM_API_TIMEOUT_MS,
  platform = process.platform,
}) {
  const addonsDir = paths.addons || path.join(paths.gameDir, 'addons');
  const addonsDisabledDir = paths.addonsDisabled || path.join(addonsDir, 'disabled');
  const settingsFile = paths.workshopSettingsFile || path.join(paths.dataDir, 'workshop.json');
  const mapsFile = paths.workshopMapsFile || path.join(paths.dataDir, 'workshop-maps.json');

  const settings = createWorkshopSettingsStore(settingsFile, { defaultSteamcmdPath, platform });
  const mapping = createWorkshopMappingStore(mapsFile);
  const catalogMetaCache = createCatalogMetaCache({ maxEntries: 512 });
  const addonInfoCache = {
    async get(filePath, size, mtimeMs) {
      const meta = await catalogMetaCache.get(filePath, size, mtimeMs);
      return meta ? meta.addonInfo : null;
    },
    clear: () => catalogMetaCache.clear(),
  };

  // In-memory check cache: publishedfileid -> { result, title, timeUpdated, previewUrl, consumerAppId, removed, checkedAt }
  const checkCache = new Map();
  const previewDir = path.join(paths.dataDir, 'workshop-previews');
  const previewInflight = new Map();
  let lastCheck = null;

  let currentJob = null;
  let currentJobPromise = null;

  async function load() {
    await settings.load();
    await mapping.load();
  }

  async function isServerRunning() {
    if (!launch || typeof launch.load !== 'function' || typeof launch.inspect !== 'function') {
      return false;
    }
    const cfg = await launch.load();
    const state = await launch.inspect(cfg);
    return Boolean(state && state.running);
  }

  async function assertServerStopped() {
    if (await isServerRunning()) {
      throw new PanelError(SERVER_RUNNING_MSG, 'SERVER_RUNNING', 409);
    }
  }

  function invalidateMapCache() {
    if (mapCatalog && typeof mapCatalog.invalidate === 'function') {
      mapCatalog.invalidate();
    }
  }

  function isJobActive() {
    return Boolean(currentJob && (currentJob.state === 'queued' || currentJob.state === 'running'));
  }

  function getJobSnapshot() {
    if (!currentJob) return null;
    return {
      id: currentJob.id,
      kind: currentJob.kind,
      publishedfileid: currentJob.publishedfileid,
      title: currentJob.title,
      state: currentJob.state,
      step: currentJob.step,
      log: currentJob.log.slice(),
      startedAt: currentJob.startedAt,
      finishedAt: currentJob.finishedAt,
      result: currentJob.result ? { ...currentJob.result } : null,
      error: currentJob.error,
      errorCode: currentJob.errorCode,
    };
  }

  function appendJobLog(job, rawLine) {
    const line = sanitizeLogLine(rawLine);
    if (!line) return;
    job.log.push(line);
    if (job.log.length > MAX_JOB_LOG_LINES) {
      job.log.splice(0, job.log.length - MAX_JOB_LOG_LINES);
    }
  }

  async function statVpkAt(dir, fileName) {
    const abs = path.join(dir, fileName);
    if (!isInside(dir, abs)) throw pathEscape('VPK 路徑不合法。');
    try {
      const st = await fsp.lstat(abs);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new PanelError('只處理一般檔案，不處理符號連結。', 'SYMLINK', 400);
      }
      return { abs, stat: st };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw mapFileLockError(err);
    }
  }

  async function locateVpk(fileName, preferEnabled = null) {
    const checked = assertVpkFileName(fileName);
    const en = await statVpkAt(addonsDir, checked);
    const dis = await statVpkAt(addonsDisabledDir, checked);
    if (preferEnabled === true) {
      if (!en) throw new PanelError('addons 資料夾中找不到這個 VPK。', 'NOT_FOUND', 404);
      return { file: checked, enabled: true, dir: addonsDir, abs: en.abs, stat: en.stat, hasOther: Boolean(dis) };
    }
    if (preferEnabled === false) {
      if (!dis) throw new PanelError('停用資料夾中找不到這個 VPK。', 'NOT_FOUND', 404);
      return { file: checked, enabled: false, dir: addonsDisabledDir, abs: dis.abs, stat: dis.stat, hasOther: Boolean(en) };
    }
    if (en) {
      return { file: checked, enabled: true, dir: addonsDir, abs: en.abs, stat: en.stat, hasOther: Boolean(dis) };
    }
    if (dis) {
      return { file: checked, enabled: false, dir: addonsDisabledDir, abs: dis.abs, stat: dis.stat, hasOther: false };
    }
    throw new PanelError('找不到這個 VPK 檔案。', 'NOT_FOUND', 404);
  }

  async function findExistingTargetForId(publishedfileid) {
    const mapped = mapping.findByPublishedId(publishedfileid);
    if (mapped) {
      try {
        const loc = await locateVpk(mapped.file);
        return { ...loc, mapped };
      } catch (err) {
        if (err.code !== 'NOT_FOUND') throw err;
      }
    }
    const defaultName = `${publishedfileid}.vpk`;
    try {
      const loc = await locateVpk(defaultName);
      return { ...loc, mapped: mapping.get(defaultName) };
    } catch (err) {
      if (err.code !== 'NOT_FOUND') throw err;
    }
    return null;
  }

  async function buildItemRow(entry, enabled) {
    const mapped = mapping.get(entry.file);
    const filenameId = inferWorkshopId(entry.file);
    const inferredId = mapped ? null : filenameId;
    const publishedfileid = mapped ? mapped.publishedfileid : inferredId;
    const inferred = !mapped && Boolean(inferredId);
    const cachedRemote = publishedfileid ? checkCache.get(publishedfileid) : null;
    const remoteReachable = Boolean(
      cachedRemote
      && !cachedRemote.removed
      && (!cachedRemote.consumerAppId || cachedRemote.consumerAppId === L4D2_APP_ID),
    );
    const hasFilenameId = Boolean(filenameId && (remoteReachable || (mapped && (!cachedRemote || remoteReachable))));
    const pendingRestart = Boolean(mapped && mapped.pendingRestart);
    const addonInfo = await addonInfoCache.get(entry.abs, entry.size, entry.mtimeMs);
    const workshopTitle = (mapped && mapped.title)
      || (cachedRemote && !cachedRemote.removed && cachedRemote.title)
      || null;
    const addonTitle = addonInfo?.title || null;
    const title = workshopTitle || addonTitle || null;
    const update = publishedfileid
      ? computeUpdateStatus(
        { inferred, timeUpdated: mapped ? mapped.timeUpdated : null, mtime: entry.mtime },
        cachedRemote,
      )
      : null;

    return {
      file: entry.file,
      enabled,
      disabled: !enabled,
      size: entry.size,
      mtime: entry.mtime,
      publishedfileid: publishedfileid || null,
      inferred,
      hasFilenameId,
      title,
      addonTitle,
      addonVersion: addonInfo?.version || null,
      addonAuthor: addonInfo?.author || null,
      previewUrl: (mapped && mapped.previewUrl) || (cachedRemote && cachedRemote.previewUrl) || null,
      timeUpdated: mapped ? mapped.timeUpdated : null,
      method: mapped ? mapped.method : null,
      pendingRestart,
      update,
    };
  }

  async function verifyUncachedFilenameIds(entries) {
    const uncached = [];
    const seen = new Set();
    for (const entry of entries) {
      if (mapping.get(entry.file)) continue;
      const fid = inferWorkshopId(entry.file);
      if (!fid || seen.has(fid) || checkCache.has(fid)) continue;
      seen.add(fid);
      uncached.push(fid);
    }
    if (uncached.length === 0) return;
    try {
      const detailsMap = await fetchWorkshopDetails(uncached, {
        fetchImpl,
        timeoutMs: Math.min(apiTimeoutMs || 15000, 5000),
      });
      const checkedAt = new Date().toISOString();
      for (const id of uncached) {
        const d = detailsMap.get(id);
        if (!d || d.result !== 1) {
          checkCache.set(id, {
            result: d ? d.result : 0,
            title: '',
            timeUpdated: 0,
            previewUrl: '',
            consumerAppId: 0,
            removed: true,
            checkedAt,
          });
        } else {
          const consumerAppId = Number(d.consumer_app_id) || 0;
          checkCache.set(id, {
            result: 1,
            title: typeof d.title === 'string' ? d.title.trim() : '',
            timeUpdated: Number(d.time_updated) || 0,
            previewUrl: typeof d.preview_url === 'string' ? d.preview_url.trim() : '',
            consumerAppId,
            removed: Boolean(consumerAppId && consumerAppId !== L4D2_APP_ID),
            checkedAt,
          });
        }
      }
    } catch {
      // Network unreachable: leave uncached so hasFilenameId stays false until verified
    }
  }

  async function listItems() {
    const [enabledFiles, disabledFiles] = await Promise.all([
      listVpkDir(addonsDir),
      listVpkDir(addonsDisabledDir),
    ]);
    await verifyUncachedFilenameIds([...enabledFiles, ...disabledFiles]);
    const rows = [];
    for (const f of enabledFiles) rows.push(await buildItemRow(f, true));
    for (const f of disabledFiles) rows.push(await buildItemRow(f, false));
    rows.sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.file.localeCompare(b.file, 'en', { sensitivity: 'base' });
    });
    return rows;
  }

  async function clearPendingRestartFlags() {
    const all = mapping.getAll();
    for (const entry of Object.values(all)) {
      if (entry.pendingRestart) {
        await mapping.set(entry.file, { ...entry, pendingRestart: false });
      }
    }
  }

  async function getState() {
    const serverRunning = await isServerRunning();
    if (!serverRunning) {
      // Once the server has been seen stopped, the next start will load every VPK in addons.
      await clearPendingRestartFlags().catch(() => {});
    }
    const [steamcmd, items] = await Promise.all([
      settings.get(),
      listItems(),
    ]);
    return {
      serverRunning,
      steamcmd,
      items,
      job: getJobSnapshot(),
      lastCheck,
    };
  }

  async function checkUpdates() {
    const items = await listItems();
    const ids = [];
    const seen = new Set();
    for (const item of items) {
      if (item.publishedfileid && !seen.has(item.publishedfileid)) {
        seen.add(item.publishedfileid);
        ids.push(item.publishedfileid);
      }
    }
    const checkedAt = new Date().toISOString();
    if (ids.length > 0) {
      const detailsMap = await fetchWorkshopDetails(ids, { fetchImpl, timeoutMs: apiTimeoutMs });
      for (const id of ids) {
        const d = detailsMap.get(id);
        if (!d || d.result !== 1) {
          checkCache.set(id, {
            result: d ? d.result : 0,
            title: '',
            timeUpdated: 0,
            previewUrl: '',
            consumerAppId: 0,
            removed: true,
            checkedAt,
          });
        } else {
          checkCache.set(id, {
            result: 1,
            title: d.title,
            timeUpdated: d.timeUpdated,
            previewUrl: d.previewUrl,
            consumerAppId: d.consumerAppId,
            removed: false,
            checkedAt,
          });
        }
      }
    }
    lastCheck = checkedAt;
    invalidateMapCache();
    const updatedItems = await listItems();
    const updatesAvailable = updatedItems.filter((item) => item.update && item.update.available).length;
    return {
      checkedAt,
      count: ids.length,
      updatesAvailable,
      items: updatedItems,
    };
  }

  async function executeSingleDownload({
    job,
    details,
    targetFile,
    targetDir,
    isUpdate,
    user,
  }) {
    const publishedfileid = details.publishedfileid;
    const tmpPath = path.join(targetDir, `.${targetFile}.panel-tmp`);
    const destPath = path.join(targetDir, targetFile);
    const oldPath = path.join(targetDir, `${targetFile}.panel-old`);

    let method = null;
    let steamcmdFailReason = null;

    await fsp.mkdir(targetDir, { recursive: true });
    await fsp.rm(tmpPath, { force: true }).catch(() => {});

    try {
      // Method A: steamcmd
      const steamcmdInfo = await settings.get();
      if (steamcmdInfo.exists) {
        job.step = '正在透過 steamcmd 下載工作坊地圖…';
        appendJobLog(job, `執行 steamcmd 下載項目 ${publishedfileid}…`);
        const args = [
          '+login', 'anonymous',
          '+workshop_download_item', String(L4D2_APP_ID), publishedfileid, 'validate',
          '+quit',
        ];
        const runRes = await steamcmdRunner({
          steamcmdPath: steamcmdInfo.path,
          args,
          publishedfileid,
          onLog: (line) => appendJobLog(job, line),
          timeoutMs: steamcmdTimeoutMs,
          platform,
        });
        if (runRes && runRes.ok) {
          const contentDir = path.join(
            path.dirname(steamcmdInfo.path),
            'steamapps', 'workshop', 'content', String(L4D2_APP_ID), publishedfileid,
          );
          const found = await findDownloadedVpkInDir(contentDir);
          if (found) {
            job.step = '正在驗證與複製 VPK 檔案…';
            await fsp.copyFile(found.abs, tmpPath);
            if (!(await verifyVpkMagic(tmpPath))) {
              await fsp.rm(tmpPath, { force: true }).catch(() => {});
              throw new PanelError('steamcmd 下載的檔案不是有效的 VPK 格式。', 'BAD_VPK', 400);
            }
            method = 'steamcmd';
            appendJobLog(job, `steamcmd 下載完成（${found.size} 位元組）。`);
          } else {
            steamcmdFailReason = 'steamcmd 下載目錄中找不到有效的 VPK 檔案。';
            appendJobLog(job, steamcmdFailReason);
          }
        } else {
          steamcmdFailReason = runRes?.errorMessage || 'steamcmd 下載失敗。';
          appendJobLog(job, `steamcmd 失敗：${steamcmdFailReason}`);
        }
      } else {
        steamcmdFailReason = '找不到已設定的 steamcmd 執行檔。';
        appendJobLog(job, steamcmdFailReason);
      }

      // Method B: file_url fallback
      if (!method) {
        if (details.fileUrl && isAllowedSteamFileUrl(details.fileUrl)) {
          job.step = 'steamcmd 失敗，正在透過 Steam 備援網址下載…';
          appendJobLog(job, 'steamcmd 無法使用或失敗，改用 Steam file_url 備援下載…');
          await downloadFromFileUrl({
            fileUrl: details.fileUrl,
            expectedSize: details.fileSize,
            destTmpPath: tmpPath,
            fetchImpl,
            maxRedirects: FILE_URL_MAX_REDIRECTS,
            maxBytes: FILE_URL_MAX_BYTES,
            timeoutMs: FILE_URL_TIMEOUT_MS,
            onLog: (line) => appendJobLog(job, line),
          });
          method = 'file_url';
        } else {
          const extra = details.fileUrl
            ? '且備援網址不在允許的 Steam 網域內。'
            : '且此工作坊項目沒有提供直接下載網址（file_url）。';
          throw new PanelError(`${steamcmdFailReason || 'steamcmd 下載失敗。'} ${extra}`, 'DOWNLOAD_FAILED', 502);
        }
      }

      // Final VPK magic verification
      job.step = '正在驗證 VPK 檔案標頭…';
      if (!(await verifyVpkMagic(tmpPath))) {
        throw new PanelError('下載的檔案不是有效的 VPK 格式。', 'BAD_VPK', 400);
      }

      // Place into target directory
      job.step = '正在放置 VPK 檔案…';
      const destExists = await statVpkAt(targetDir, targetFile).then((r) => Boolean(r));
      if (isUpdate || destExists) {
        await assertServerStopped();
        await fsp.rm(oldPath, { force: true }).catch(() => {});
        let movedOld = false;
        if (destExists) {
          try {
            await fsp.rename(destPath, oldPath);
            movedOld = true;
          } catch (err) {
            throw mapFileLockError(err);
          }
        }
        try {
          await fsp.rename(tmpPath, destPath);
        } catch (err) {
          if (movedOld) {
            await fsp.rename(oldPath, destPath).catch(() => {});
          }
          throw mapFileLockError(err);
        }
        if (movedOld) {
          await fsp.rm(oldPath, { force: true }).catch(() => {});
        }
      } else {
        try {
          await fsp.rename(tmpPath, destPath);
        } catch (err) {
          throw mapFileLockError(err);
        }
      }

      // Update mapping store. A VPK placed while srcds is running is only loaded after a server restart.
      let placedWhileRunning = false;
      try {
        placedWhileRunning = Boolean(await isServerRunning());
      } catch {
        placedWhileRunning = false;
      }
      const savedEntry = await mapping.set(targetFile, {
        pendingRestart: placedWhileRunning,
        publishedfileid,
        title: details.title,
        timeUpdated: details.timeUpdated || Math.floor(Date.now() / 1000),
        installedAt: new Date().toISOString(),
        installedBy: user || 'unknown',
        method,
        previewUrl: details.previewUrl,
      });

      // Refresh in-memory check cache so item immediately reads as up-to-date
      const nowIso = new Date().toISOString();
      checkCache.set(publishedfileid, {
        result: 1,
        title: details.title,
        timeUpdated: details.timeUpdated,
        previewUrl: details.previewUrl,
        consumerAppId: details.consumerAppId,
        removed: false,
        checkedAt: nowIso,
      });

      invalidateMapCache();
      return { file: targetFile, method, publishedfileid, entry: savedEntry };
    } finally {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  async function writeAuditSafe({ user, ip, action, ok, detail }) {
    if (!audit || typeof audit.write !== 'function') return;
    try {
      await audit.write({
        user: user || 'unknown',
        ip: ip || 'unknown',
        action,
        ok,
        detail: detail || {},
      });
    } catch {
      // ignore audit failure in background
    }
  }

  async function startDownload({ input, user, ip }) {
    if (isJobActive()) {
      throw new PanelError('目前已有工作坊下載或更新任務正在執行，請稍候完成。', 'JOB_RUNNING', 409);
    }
    const publishedfileid = parseWorkshopId(input);
    const detailsMap = await fetchWorkshopDetails([publishedfileid], { fetchImpl, timeoutMs: apiTimeoutMs });
    const details = validateWorkshopDetail(detailsMap.get(publishedfileid));

    const existing = await findExistingTargetForId(publishedfileid);
    const isUpdate = Boolean(existing);
    const targetFile = existing ? existing.file : `${publishedfileid}.vpk`;
    const targetDir = existing ? existing.dir : addonsDir;

    if (isUpdate) {
      try {
        await assertServerStopped();
      } catch (err) {
        err.workshopKind = 'update';
        throw err;
      }
    }

    if (isJobActive()) {
      throw new PanelError('目前已有工作坊下載或更新任務正在執行，請稍候完成。', 'JOB_RUNNING', 409);
    }

    const kind = isUpdate ? 'update' : 'download';
    const auditAction = isUpdate ? 'workshop.update' : 'workshop.download';
    const jobId = crypto.randomBytes(8).toString('hex');
    const job = {
      id: jobId,
      kind,
      publishedfileid,
      title: details.title || targetFile,
      state: 'queued',
      step: '已排入佇列…',
      log: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null,
      error: null,
      errorCode: null,
    };
    currentJob = job;

    currentJobPromise = Promise.resolve().then(async () => {
      job.state = 'running';
      try {
        const res = await executeSingleDownload({
          job,
          details,
          targetFile,
          targetDir,
          isUpdate,
          user,
        });
        job.state = 'done';
        job.step = isUpdate
          ? '更新完成，需重新啟動伺服器才會載入新版。'
          : `下載完成（${res.file}），需重新啟動伺服器才會載入。`;
        job.finishedAt = new Date().toISOString();
        job.result = { file: res.file, method: res.method };
        await writeAuditSafe({
          user,
          ip,
          action: auditAction,
          ok: true,
          detail: { publishedfileid, file: res.file, method: res.method, title: details.title },
        });
      } catch (err) {
        job.state = 'failed';
        job.step = '任務失敗。';
        job.finishedAt = new Date().toISOString();
        job.error = err.message || '下載失敗。';
        job.errorCode = err.code || 'DOWNLOAD_FAILED';
        appendJobLog(job, `錯誤：${job.error}`);
        await writeAuditSafe({
          user,
          ip,
          action: auditAction,
          ok: false,
          detail: { publishedfileid, file: targetFile, code: job.errorCode, error: job.error },
        });
      }
    });

    return { jobId, kind, publishedfileid, title: job.title, file: targetFile };
  }

  async function startUpdate({ file, user, ip }) {
    if (isJobActive()) {
      throw new PanelError('目前已有工作坊下載或更新任務正在執行，請稍候完成。', 'JOB_RUNNING', 409);
    }
    const loc = await locateVpk(file);
    const mapped = mapping.get(loc.file);
    const publishedfileid = mapped ? mapped.publishedfileid : inferWorkshopId(loc.file);
    if (!publishedfileid) {
      throw new PanelError('此 VPK 尚未連結工作坊項目，請先連結工作坊。', 'NOT_LINKED', 400);
    }
    await assertServerStopped();

    const detailsMap = await fetchWorkshopDetails([publishedfileid], { fetchImpl, timeoutMs: apiTimeoutMs });
    const details = validateWorkshopDetail(detailsMap.get(publishedfileid));

    if (isJobActive()) {
      throw new PanelError('目前已有工作坊下載或更新任務正在執行，請稍候完成。', 'JOB_RUNNING', 409);
    }

    const jobId = crypto.randomBytes(8).toString('hex');
    const job = {
      id: jobId,
      kind: 'update',
      publishedfileid,
      title: details.title || loc.file,
      state: 'queued',
      step: '已排入佇列…',
      log: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null,
      error: null,
      errorCode: null,
    };
    currentJob = job;

    currentJobPromise = Promise.resolve().then(async () => {
      job.state = 'running';
      try {
        const res = await executeSingleDownload({
          job,
          details,
          targetFile: loc.file,
          targetDir: loc.dir,
          isUpdate: true,
          user,
        });
        job.state = 'done';
        job.step = '更新完成，需重新啟動伺服器才會載入新版。';
        job.finishedAt = new Date().toISOString();
        job.result = { file: res.file, method: res.method };
        await writeAuditSafe({
          user,
          ip,
          action: 'workshop.update',
          ok: true,
          detail: { publishedfileid, file: res.file, method: res.method, title: details.title },
        });
      } catch (err) {
        job.state = 'failed';
        job.step = '更新失敗。';
        job.finishedAt = new Date().toISOString();
        job.error = err.message || '更新失敗。';
        job.errorCode = err.code || 'UPDATE_FAILED';
        appendJobLog(job, `錯誤：${job.error}`);
        await writeAuditSafe({
          user,
          ip,
          action: 'workshop.update',
          ok: false,
          detail: { publishedfileid, file: loc.file, code: job.errorCode, error: job.error },
        });
      }
    });

    return { jobId, kind: 'update', publishedfileid, title: job.title, file: loc.file };
  }

  async function startUpdateAll({ user, ip }) {
    if (isJobActive()) {
      throw new PanelError('目前已有工作坊下載或更新任務正在執行，請稍候完成。', 'JOB_RUNNING', 409);
    }
    await assertServerStopped();

    const items = await listItems();
    const targets = items.filter((item) => item.publishedfileid && item.update && item.update.available);
    if (targets.length === 0) {
      throw new PanelError('目前沒有可更新的工作坊項目，請先執行檢查更新。', 'NO_UPDATES', 400);
    }

    const jobId = crypto.randomBytes(8).toString('hex');
    const job = {
      id: jobId,
      kind: 'update',
      publishedfileid: targets[0].publishedfileid,
      title: `全部更新（共 ${targets.length} 項）`,
      state: 'queued',
      step: `準備更新 ${targets.length} 個項目…`,
      log: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null,
      error: null,
      errorCode: null,
    };
    currentJob = job;

    currentJobPromise = Promise.resolve().then(async () => {
      job.state = 'running';
      const updated = [];
      const failed = [];
      try {
        const ids = targets.map((t) => t.publishedfileid);
        const detailsMap = await fetchWorkshopDetails(ids, { fetchImpl, timeoutMs: apiTimeoutMs });

        for (let idx = 0; idx < targets.length; idx += 1) {
          const item = targets[idx];
          job.publishedfileid = item.publishedfileid;
          job.step = `正在更新第 ${idx + 1} / ${targets.length} 項：${item.title || item.file}`;
          appendJobLog(job, `=== 更新 (${idx + 1}/${targets.length}) ${item.file} (${item.publishedfileid}) ===`);
          try {
            await assertServerStopped();
            const details = validateWorkshopDetail(detailsMap.get(item.publishedfileid));
            const loc = await locateVpk(item.file, item.enabled);
            const res = await executeSingleDownload({
              job,
              details,
              targetFile: loc.file,
              targetDir: loc.dir,
              isUpdate: true,
              user,
            });
            updated.push({ file: res.file, method: res.method, publishedfileid: item.publishedfileid });
            await writeAuditSafe({
              user,
              ip,
              action: 'workshop.update',
              ok: true,
              detail: { publishedfileid: item.publishedfileid, file: res.file, method: res.method, batch: true },
            });
          } catch (err) {
            failed.push({ file: item.file, publishedfileid: item.publishedfileid, error: err.message, code: err.code || 'UPDATE_FAILED' });
            appendJobLog(job, `更新 ${item.file} 失敗：${err.message}`);
            await writeAuditSafe({
              user,
              ip,
              action: 'workshop.update',
              ok: false,
              detail: { publishedfileid: item.publishedfileid, file: item.file, code: err.code || 'UPDATE_FAILED', batch: true },
            });
            if (err.code === 'SERVER_RUNNING') {
              break;
            }
          }
        }

        job.finishedAt = new Date().toISOString();
        job.result = {
          file: updated.length === 1 ? updated[0].file : null,
          method: updated.length > 0 ? updated[updated.length - 1].method : null,
          updated,
          failed,
        };
        if (failed.length > 0) {
          job.state = 'failed';
          job.step = `完成 ${updated.length} 項，失敗 ${failed.length} 項。`;
          job.error = `部分項目更新失敗（成功 ${updated.length}，失敗 ${failed.length}）。`;
          job.errorCode = failed[0].code || 'UPDATE_FAILED';
        } else {
          job.state = 'done';
          job.step = `全部更新完成（共 ${updated.length} 項），需重新啟動伺服器才會載入新版。`;
        }
      } catch (err) {
        job.state = 'failed';
        job.step = '批次更新失敗。';
        job.finishedAt = new Date().toISOString();
        job.error = err.message || '批次更新失敗。';
        job.errorCode = err.code || 'UPDATE_FAILED';
        appendJobLog(job, `錯誤：${job.error}`);
      }
    });

    return { jobId, kind: 'update', count: targets.length };
  }

  async function disableVpk(fileName) {
    if (isJobActive()) {
      throw new PanelError('目前已有工作坊下載或更新任務正在執行，請稍候完成。', 'JOB_RUNNING', 409);
    }
    const checked = assertVpkFileName(fileName);
    await assertServerStopped();
    const src = await statVpkAt(addonsDir, checked);
    if (!src) {
      throw new PanelError('addons 資料夾中找不到這個 VPK。', 'NOT_FOUND', 404);
    }
    const existingDest = await statVpkAt(addonsDisabledDir, checked);
    if (existingDest) {
      throw new PanelError('停用資料夾中已存在同名 VPK，請先整理後再停用。', 'EXISTS', 409);
    }
    const destAbs = path.join(addonsDisabledDir, checked);
    if (!isInside(addonsDisabledDir, destAbs)) throw pathEscape('VPK 路徑不合法。');
    await fsp.mkdir(addonsDisabledDir, { recursive: true });
    try {
      await fsp.rename(src.abs, destAbs);
    } catch (err) {
      throw mapFileLockError(err);
    }
    invalidateMapCache();
    return { file: checked, enabled: false };
  }

  async function enableVpk(fileName) {
    if (isJobActive()) {
      throw new PanelError('目前已有工作坊下載或更新任務正在執行，請稍候完成。', 'JOB_RUNNING', 409);
    }
    const checked = assertVpkFileName(fileName);
    await assertServerStopped();
    const src = await statVpkAt(addonsDisabledDir, checked);
    if (!src) {
      throw new PanelError('停用資料夾中找不到這個 VPK。', 'NOT_FOUND', 404);
    }
    const existingDest = await statVpkAt(addonsDir, checked);
    if (existingDest) {
      throw new PanelError('addons 資料夾中已存在同名 VPK，請先整理後再啟用。', 'EXISTS', 409);
    }
    const destAbs = path.join(addonsDir, checked);
    if (!isInside(addonsDir, destAbs)) throw pathEscape('VPK 路徑不合法。');
    await fsp.mkdir(addonsDir, { recursive: true });
    try {
      await fsp.rename(src.abs, destAbs);
    } catch (err) {
      throw mapFileLockError(err);
    }
    invalidateMapCache();
    return { file: checked, enabled: true };
  }

  async function deleteVpk(fileName, { enabled = null } = {}) {
    if (isJobActive()) {
      throw new PanelError('目前已有工作坊下載或更新任務正在執行，請稍候完成。', 'JOB_RUNNING', 409);
    }
    const checked = assertVpkFileName(fileName);
    const loc = await locateVpk(checked, typeof enabled === 'boolean' ? enabled : null);
    if (loc.enabled) {
      await assertServerStopped();
    }
    try {
      await fsp.unlink(loc.abs);
    } catch (err) {
      throw mapFileLockError(err);
    }
    if (!loc.hasOther) {
      await mapping.remove(checked);
    }
    invalidateMapCache();
    return { file: checked, enabled: loc.enabled };
  }

  async function linkVpk({ file, input, user }) {
    const loc = await locateVpk(file);
    const publishedfileid = parseWorkshopId(input);
    const detailsMap = await fetchWorkshopDetails([publishedfileid], { fetchImpl, timeoutMs: apiTimeoutMs });
    const details = validateWorkshopDetail(detailsMap.get(publishedfileid));

    const timeUpdated = computeManualLinkTimeUpdated(loc.stat.mtimeMs, details.timeUpdated);
    const saved = await mapping.set(loc.file, {
      publishedfileid,
      title: details.title,
      timeUpdated,
      installedAt: new Date().toISOString(),
      installedBy: user || 'unknown',
      method: 'linked',
      previewUrl: details.previewUrl,
    });

    const checkedAt = new Date().toISOString();
    checkCache.set(publishedfileid, {
      result: 1,
      title: details.title,
      timeUpdated: details.timeUpdated,
      previewUrl: details.previewUrl,
      consumerAppId: details.consumerAppId,
      removed: false,
      checkedAt,
    });
    lastCheck = checkedAt;

    return {
      file: loc.file,
      publishedfileid,
      title: details.title,
      timeUpdated: saved.timeUpdated,
      remoteTimeUpdated: details.timeUpdated,
    };
  }

  async function unlinkVpk(fileName) {
    const checked = assertVpkFileName(fileName);
    const removed = await mapping.remove(checked);
    return { file: checked, removed };
  }

  async function saveSettings(steamcmdPath) {
    return settings.save(steamcmdPath);
  }

  async function getMapIndex() {
    const enabled = await listVpkDir(addonsDir);
    enabled.sort((a, b) => a.file.localeCompare(b.file, 'en', { sensitivity: 'base' }));
    const entries = [];
    const globalChapterMap = new Map();
    const globalSurvivalSet = new Set();
    let globalOrder = 0;

    for (const item of enabled) {
      const meta = await catalogMetaCache.get(item.abs, item.size, item.mtimeMs);
      if (!meta) continue;
      const localChapterMap = new Map();
      let localOrder = 0;
      for (const m of meta.missions || []) {
        for (const ch of m.chapters || []) {
          const lower = ch.map.toLowerCase();
          if (!localChapterMap.has(lower)) {
            localChapterMap.set(lower, { label: ch.label || null, order: localOrder });
            localOrder += 1;
          }
          if (!globalChapterMap.has(lower)) {
            globalChapterMap.set(lower, { label: ch.label || null, order: globalOrder });
            globalOrder += 1;
          }
        }
        for (const sv of m.survivalMaps || []) {
          globalSurvivalSet.add(sv.toLowerCase());
        }
      }
      if (Array.isArray(meta.maps) && meta.maps.length > 0) {
        entries.push({ item, meta, localChapterMap });
      }
    }
    for (const campaignMap of globalChapterMap.keys()) {
      globalSurvivalSet.delete(campaignMap);
    }

    const byMap = new Map();
    for (const { item, meta, localChapterMap } of entries) {
      const mapped = mapping.get(item.file);
      const inferredId = inferWorkshopId(item.file);
      const workshopId = (mapped && mapped.publishedfileid) || inferredId || null;
      const workshopUrl = workshopId
        ? `https://steamcommunity.com/sharedfiles/filedetails/?id=${workshopId}`
        : null;
      const cachedRemote = workshopId ? checkCache.get(workshopId) : null;
      const workshopTitle = (mapped && mapped.title)
        || (cachedRemote && !cachedRemote.removed && cachedRemote.title)
        || null;
      const addonTitle = (meta.addonInfo && meta.addonInfo.title) || null;
      const missionTitle = meta.missions && meta.missions.length > 0 ? meta.missions[0].title : null;
      const title = workshopTitle || addonTitle || missionTitle || item.file;

      for (const mapName of meta.maps) {
        const lower = mapName.toLowerCase();
        if (byMap.has(lower)) continue;
        const ch = localChapterMap.get(lower) || globalChapterMap.get(lower);
        const survivalOnly = !ch && (
          globalSurvivalSet.has(lower)
          || /^(?:l4d2?_)?sv_/i.test(mapName)
          || /_survival$/i.test(mapName)
        );
        byMap.set(lower, {
          file: item.file,
          title,
          workshopId,
          workshopUrl,
          label: ch ? ch.label : null,
          order: ch ? ch.order : Number.MAX_SAFE_INTEGER,
          pendingRestart: Boolean(mapped && mapped.pendingRestart),
          survivalOnly,
        });
      }
    }
    return byMap;
  }

  async function isInstalledWorkshopId(id) {
    if (mapping.findByPublishedId(id)) return true;
    const enabled = await listVpkDir(addonsDir);
    for (const item of enabled) {
      if (inferWorkshopId(item.file) === id) return true;
    }
    return false;
  }

  async function getPreviewImage(rawId) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!/^[1-9][0-9]{0,19}$/.test(id)) return null;
    if (!(await isInstalledWorkshopId(id))) return null;

    const metaFile = path.join(previewDir, `${id}.json`);
    const binFile = path.join(previewDir, `${id}.bin`);
    try {
      const metaRaw = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
      if (
        metaRaw
        && typeof metaRaw.contentType === 'string'
        && Number.isFinite(metaRaw.fetchedAt)
        && (Date.now() - metaRaw.fetchedAt) < PREVIEW_CACHE_TTL_MS
      ) {
        const buffer = await fsp.readFile(binFile);
        if (detectImageContentType(buffer)) {
          return { buffer, contentType: metaRaw.contentType };
        }
      }
    } catch {
      // Cache miss or corrupt cache entry; fetch fresh below.
    }

    if (previewInflight.has(id)) return previewInflight.get(id);
    const task = (async () => {
      try {
        const mapped = mapping.findByPublishedId(id);
        const cached = checkCache.get(id);
        let previewUrl = (mapped && mapped.previewUrl)
          || (cached && !cached.removed && cached.previewUrl)
          || '';
        if (!previewUrl) {
          const detailsMap = await fetchWorkshopDetails([id], { fetchImpl, timeoutMs: apiTimeoutMs });
          const d = detailsMap.get(id);
          if (d && d.result === 1 && d.previewUrl) {
            previewUrl = d.previewUrl;
            checkCache.set(id, {
              result: 1,
              title: d.title,
              timeUpdated: d.timeUpdated,
              previewUrl: d.previewUrl,
              consumerAppId: d.consumerAppId,
              removed: false,
              checkedAt: new Date().toISOString(),
            });
          }
        }
        if (!isAllowedSteamImageUrl(previewUrl)) return null;
        const response = await fetchImpl(previewUrl, {
          method: 'GET',
          redirect: 'error',
          headers: { 'User-Agent': 'l4d2-panel' },
          signal: AbortSignal.timeout(apiTimeoutMs),
        });
        if (!response || !response.ok) return null;
        const arrBuf = await response.arrayBuffer();
        const buffer = Buffer.from(arrBuf);
        if (buffer.length === 0 || buffer.length > MAX_PREVIEW_IMAGE_BYTES) return null;
        const contentType = detectImageContentType(buffer);
        if (!contentType) return null;
        await fsp.mkdir(previewDir, { recursive: true });
        await fsp.writeFile(binFile, buffer);
        await fsp.writeFile(metaFile, `${JSON.stringify({ contentType, fetchedAt: Date.now() })}
`);
        return { buffer, contentType };
      } catch {
        return null;
      }
    })().finally(() => {
      previewInflight.delete(id);
    });
    previewInflight.set(id, task);
    return task;
  }

  async function waitForCurrentJob() {
    if (currentJobPromise) await currentJobPromise;
    return getJobSnapshot();
  }


  async function inspectCollection(input) {
    const collectionId = parseWorkshopId(input);
    const childIds = await fetchCollectionChildren(collectionId, { fetchImpl, timeoutMs: apiTimeoutMs });
    const detailsMap = await fetchWorkshopDetails([collectionId, ...childIds], { fetchImpl, timeoutMs: apiTimeoutMs });
    const colDetail = detailsMap.get(collectionId);
    const existing = await listItems();
    const installedPids = new Set(existing.map((it) => it.publishedfileid).filter(Boolean));

    const items = [];
    for (const pid of childIds) {
      const d = detailsMap.get(pid);
      if (!d || Number(d.result) !== 1) continue;
      const appId = Number(d.consumerAppId != null ? d.consumerAppId : d.consumer_app_id) || 0;
      if (appId !== L4D2_APP_ID) continue;
      items.push({
        publishedfileid: pid,
        title: typeof d.title === 'string' && d.title.trim() ? d.title.trim() : `工作坊項目 ${pid}`,
        fileSize: Number(d.fileSize != null ? d.fileSize : d.file_size) || 0,
        timeUpdated: Number(d.timeUpdated != null ? d.timeUpdated : d.time_updated) || 0,
        installed: installedPids.has(pid),
      });
    }
    if (items.length === 0) {
      throw new PanelError('此合集內沒有可用的 Left 4 Dead 2 工作坊項目。', 'COLLECTION_EMPTY', 404);
    }
    return {
      collectionId,
      title: (colDetail && typeof colDetail.title === 'string' && colDetail.title.trim()) || `合集 ${collectionId}`,
      totalChildren: childIds.length,
      items,
    };
  }

  async function startDownloadBatch({ ids, user, ip }) {
    if (isJobActive()) {
      throw new PanelError('目前已有工作坊下載或更新任務正在執行，請稍候完成。', 'JOB_RUNNING', 409);
    }
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new PanelError('請選擇至少一個要下載的工作坊項目。', 'WORKSHOP_BATCH_EMPTY', 400);
    }
    const cleanIds = [];
    const seen = new Set();
    for (const raw of ids) {
      const pid = parseWorkshopId(String(raw || ''));
      if (seen.has(pid)) continue;
      seen.add(pid);
      cleanIds.push(pid);
      if (cleanIds.length >= 50) break;
    }

    const jobId = crypto.randomBytes(8).toString('hex');
    const job = {
      id: jobId,
      kind: 'download',
      publishedfileid: cleanIds[0],
      title: `批次下載（共 ${cleanIds.length} 項）`,
      state: 'queued',
      step: `準備下載 ${cleanIds.length} 個工作坊項目…`,
      log: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null,
      error: null,
      errorCode: null,
    };
    currentJob = job;

    currentJobPromise = Promise.resolve().then(async () => {
      job.state = 'running';
      const downloaded = [];
      const failed = [];
      try {
        const detailsMap = await fetchWorkshopDetails(cleanIds, { fetchImpl, timeoutMs: apiTimeoutMs });
        for (let idx = 0; idx < cleanIds.length; idx += 1) {
          const pid = cleanIds[idx];
          const rawDet = detailsMap.get(pid);
          const title = (rawDet && rawDet.title) || pid;
          job.publishedfileid = pid;
          job.step = `正在下載第 ${idx + 1} / ${cleanIds.length} 項：${title}`;
          appendJobLog(job, `=== 下載 (${idx + 1}/${cleanIds.length}) ${title} (${pid}) ===`);
          try {
            const details = validateWorkshopDetail(rawDet);
            const targetFile = `${pid}.vpk`;
            const res = await executeSingleDownload({
              job,
              details,
              targetFile,
              targetDir: addonsDir,
              isUpdate: false,
              user,
            });
            downloaded.push({ file: res.file, method: res.method, publishedfileid: pid });
            await writeAuditSafe({
              user,
              ip,
              action: 'workshop.download',
              ok: true,
              detail: { publishedfileid: pid, file: res.file, method: res.method, batch: true },
            });
          } catch (err) {
            failed.push({ publishedfileid: pid, error: err.message, code: err.code || 'DOWNLOAD_FAILED' });
            appendJobLog(job, `下載 ${pid} 失敗：${err.message}`);
            await writeAuditSafe({
              user,
              ip,
              action: 'workshop.download',
              ok: false,
              detail: { publishedfileid: pid, code: err.code || 'DOWNLOAD_FAILED', batch: true },
            });
          }
        }
        job.finishedAt = new Date().toISOString();
        job.result = {
          file: downloaded.length === 1 ? downloaded[0].file : null,
          method: downloaded.length > 0 ? downloaded[downloaded.length - 1].method : null,
          downloaded,
          failed,
        };
        if (failed.length > 0) {
          job.state = 'failed';
          job.step = `完成 ${downloaded.length} 項，失敗 ${failed.length} 項。`;
          job.error = `部分項目下載失敗（成功 ${downloaded.length}，失敗 ${failed.length}）。`;
          job.errorCode = failed[0].code || 'DOWNLOAD_FAILED';
        } else {
          job.state = 'done';
          job.step = `批次下載完成（共 ${downloaded.length} 項），需重新啟動伺服器才會載入新地圖。`;
        }
      } catch (err) {
        job.finishedAt = new Date().toISOString();
        job.state = 'failed';
        job.error = err.message || '批次下載失敗。';
        job.errorCode = err.code || 'DOWNLOAD_FAILED';
        job.step = `批次下載失敗：${job.error}`;
      }
    });

    return { job: getJobSnapshot() };
  }

  return {
    load,
    getState,
    getJobSnapshot,
    isJobActive,
    checkUpdates,
    startDownload,
    startUpdate,
    startUpdateAll,
    inspectCollection,
    startDownloadBatch,
    disableVpk,
    enableVpk,
    deleteVpk,
    linkVpk,
    unlinkVpk,
    saveSettings,
    waitForCurrentJob,
    clearPendingRestartFlags,
    getMapIndex,
    getPreviewImage,
    settings,
    mapping,
  };
}

module.exports = {
  DEFAULT_STEAMCMD_PATH,
  L4D2_APP_ID,
  VPK_MAGIC,
  STEAM_API_URL,
  SERVER_RUNNING_MSG,
  FILE_LOCKED_MSG,
  parseWorkshopId,
  isAllowedSteamFileUrl,
  assertAllowedSteamFileUrl,
  assertVpkFileName,
  inferWorkshopId,
  isVpkMagicBuffer,
  verifyVpkMagic,
  parseAddonInfoKv,
  parseMissionKv,
  readVpkCatalogMeta,
  readVpkAddonInfo,
  sanitizeLogLine,
  normalizeRawDetail,
  validateWorkshopDetail,
  fetchWorkshopDetails,
  fetchCollectionChildren,
  computeManualLinkTimeUpdated,
  computeUpdateStatus,
  validateSteamcmdPath,
  createWorkshopSettingsStore,
  createWorkshopMappingStore,
  defaultSteamcmdRunner,
  findDownloadedVpkInDir,
  downloadFromFileUrl,
  createWorkshopService,
};
