'use strict';

const fs = require('fs/promises');
const path = require('path');
const { atomicWrite } = require('./atomic');
const { createMutex } = require('./mutex');
const { PanelError } = require('./errors');
const {
  assertPluginRel,
  normalizeRelative,
  resolveInside,
  extensionOf,
  pathEscape,
} = require('./safe-path');
const {
  stripCommentsPreserveLines,
  unescapeStringLiteral,
  splitTopLevelArgs,
  findMatchingParen,
  parseCfg,
} = require('./plugin-cfg');
const { collectConstants, resolveStringExpr } = require('./plugin-meta');

const STORE_VERSION = 1;
const MAX_SUGGESTIONS = 20;
const MAX_SCAN_DIR_ENTRIES = 2000;

const SCAN_FOLDERS = [
  'addons/sourcemod/data',
  'addons/sourcemod/configs',
  'addons/sourcemod/gamedata',
  'cfg',
  'cfg/sourcemod',
];

const SKIP_ASSET_PREFIXES = [
  'models/',
  'materials/',
  'sound/',
  'particles/',
  'vgui/',
  'decals/',
  'sprites/',
  'weapons/',
  'resource/',
  'expressions/',
  'scenes/',
];

const PATH_CONFIG_EXTS = new Set([
  '.cfg', '.txt', '.ini', '.kv', '.vdf', '.json', '.xml',
  '.yml', '.yaml', '.csv', '.lst', '.res', '.conf', '.properties',
  '.dat', '.db', '.sq3', '.toml',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStoredData(parsed) {
  if (!isPlainObject(parsed) || !isPlainObject(parsed.plugins)) {
    throw new PanelError('plugin-files.json 格式不正確。', 'PLUGIN_FILES', 500);
  }
  const plugins = {};
  for (const [key, list] of Object.entries(parsed.plugins)) {
    if (!Array.isArray(list)) continue;
    const cleaned = [];
    for (const item of list) {
      if (!isPlainObject(item) || typeof item.gameRel !== 'string' || !item.gameRel.trim()) continue;
      cleaned.push({
        gameRel: item.gameRel.replace(/\\/g, '/').trim(),
        addedAt: typeof item.addedAt === 'number' && Number.isFinite(item.addedAt) ? item.addedAt : Date.now(),
        addedBy: typeof item.addedBy === 'string' && item.addedBy.trim() ? item.addedBy.trim() : 'unknown',
      });
    }
    if (cleaned.length > 0) {
      plugins[key] = cleaned;
    }
  }
  return { version: STORE_VERSION, plugins };
}

function createPluginFilesStore({ file, gameDir }) {
  const exclusive = createMutex();
  let data = { version: STORE_VERSION, plugins: {} };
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

  async function sync() {
    const now = await fileStamp();
    if (now === stamp) return;
    if (now === 'missing') {
      data = { version: STORE_VERSION, plugins: {} };
      stamp = now;
      return;
    }
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      data = normalizeStoredData(parsed);
    } catch {
      // Keep last good in-memory state if unreadable or partially written.
    }
    stamp = now;
  }

  function findPluginKey(pluginRel) {
    if (Object.prototype.hasOwnProperty.call(data.plugins, pluginRel)) return pluginRel;
    const lower = pluginRel.toLowerCase();
    for (const key of Object.keys(data.plugins)) {
      if (key.toLowerCase() === lower) return key;
    }
    return null;
  }

  function load() {
    return exclusive(async () => {
      try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
        data = normalizeStoredData(parsed);
        stamp = await fileStamp();
      } catch (err) {
        if (err.code === 'ENOENT') {
          data = { version: STORE_VERSION, plugins: {} };
          stamp = 'missing';
          return;
        }
        if (err instanceof PanelError) throw err;
        if (err instanceof SyntaxError) {
          throw new PanelError('plugin-files.json 無法解析。', 'PLUGIN_FILES', 500);
        }
        throw err;
      }
    });
  }

  function list(plugin) {
    const pluginRel = assertPluginRel(plugin);
    return exclusive(async () => {
      await sync();
      const key = findPluginKey(pluginRel);
      const entries = key ? data.plugins[key] : [];
      return entries.map((entry) => ({
        gameRel: entry.gameRel,
        addedAt: entry.addedAt,
        addedBy: entry.addedBy,
      }));
    });
  }

  async function link(plugin, rawGameRel, user) {
    const pluginRel = assertPluginRel(plugin);
    const parts = normalizeRelative(rawGameRel);
    const gameRel = parts.join('/');
    const resolved = await resolveInside(gameDir, gameRel);
    if (!resolved.exists) {
      throw new PanelError('找不到這個檔案。', 'NOT_FOUND', 404);
    }
    const st = await fs.lstat(resolved.abs);
    if (st.isSymbolicLink()) {
      throw pathEscape('不允許透過符號連結存取。');
    }
    if (!st.isFile()) {
      throw new PanelError('只能連結一般檔案，不能連結目錄。', 'NOT_FILE', 400);
    }

    return exclusive(async () => {
      await sync();
      const key = findPluginKey(pluginRel) || pluginRel;
      if (!Array.isArray(data.plugins[key])) {
        data.plugins[key] = [];
      }
      const listRef = data.plugins[key];
      const lower = gameRel.toLowerCase();
      const existing = listRef.find((entry) => entry.gameRel.toLowerCase() === lower);
      if (existing) {
        return { entry: { ...existing }, added: false };
      }
      const entry = {
        gameRel,
        addedAt: Date.now(),
        addedBy: typeof user === 'string' && user.trim() ? user.trim() : 'unknown',
      };
      listRef.push(entry);
      await save();
      return { entry: { ...entry }, added: true };
    });
  }

  function unlink(plugin, rawGameRel) {
    const pluginRel = assertPluginRel(plugin);
    if (typeof rawGameRel !== 'string' || !rawGameRel.trim()) {
      throw pathEscape();
    }
    const target = rawGameRel.replace(/\\/g, '/').trim();
    const targetLower = target.toLowerCase();
    return exclusive(async () => {
      await sync();
      const key = findPluginKey(pluginRel);
      if (!key || !Array.isArray(data.plugins[key])) {
        return { removed: false, gameRel: target };
      }
      const listRef = data.plugins[key];
      const idx = listRef.findIndex((entry) => entry.gameRel.toLowerCase() === targetLower);
      if (idx === -1) {
        return { removed: false, gameRel: target };
      }
      const [removedEntry] = listRef.splice(idx, 1);
      if (listRef.length === 0) {
        delete data.plugins[key];
      }
      await save();
      return { removed: true, gameRel: removedEntry.gameRel };
    });
  }

  async function resolve(plugin, rawGameRel) {
    const pluginRel = assertPluginRel(plugin);
    const parts = normalizeRelative(rawGameRel);
    const normRel = parts.join('/');
    const resolved = await resolveInside(gameDir, normRel);

    let exists = false;
    if (resolved.exists) {
      try {
        const st = await fs.lstat(resolved.abs);
        exists = !st.isSymbolicLink() && st.isFile();
      } catch {
        exists = false;
      }
    }

    const matched = await exclusive(async () => {
      await sync();
      const key = findPluginKey(pluginRel);
      if (!key || !Array.isArray(data.plugins[key])) return null;
      const lower = normRel.toLowerCase();
      return data.plugins[key].find((entry) => entry.gameRel.toLowerCase() === lower) || null;
    });

    return {
      abs: resolved.abs,
      rootReal: resolved.rootReal,
      gameRel: matched ? matched.gameRel : normRel,
      exists,
      linked: Boolean(matched),
    };
  }

  return { load, list, link, unlink, resolve };
}

function isCvarCfgContent(text, preParsed) {
  const parsed = preParsed || parseCfg(text);
  const entries = parsed && Array.isArray(parsed.entries) ? parsed.entries : [];
  if (entries.length === 0) return false;
  if (entries.some((entry) => entry.name === '{' || entry.name === '}')) return false;
  let editablePairs = 0;
  for (const entry of entries) {
    if (entry.editable && (entry.separator.length > 0 || entry.quoted)) {
      editablePairs += 1;
    }
  }
  return editablePairs > 0 && editablePairs >= entries.length / 2;
}

function normalizeCandidatePathString(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 4 || trimmed.length > 200) return null;
  if (/[\r\n\t\0%<>*"?|;]/.test(trimmed)) return null;
  if (trimmed.includes('://')) return null;
  const slashed = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (slashed.startsWith('/') || slashed.endsWith('/') || /^[A-Za-z]:/.test(slashed)) return null;
  if (slashed.includes(' /') || slashed.includes('/ ') || slashed.includes('..')) return null;
  if (!slashed.includes('/')) return null;
  const lower = slashed.toLowerCase();
  if (lower.startsWith('http:') || lower.startsWith('https:') || lower.startsWith('ftp:') || lower.startsWith('www.')) {
    return null;
  }
  for (const prefix of SKIP_ASSET_PREFIXES) {
    if (lower.startsWith(prefix)) return null;
  }
  const parts = slashed.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.startsWith('.') || p.toLowerCase() === '.git')) {
    return null;
  }
  return slashed;
}

function mapPathToGameRels(slashed, { isPathSm = false } = {}) {
  const lower = slashed.toLowerCase();
  if (isPathSm) {
    if (lower.startsWith('addons/sourcemod/')) return [slashed];
    return [`addons/sourcemod/${slashed}`];
  }
  if (lower.startsWith('addons/') || lower.startsWith('cfg/')) {
    return [slashed];
  }
  if (
    lower.startsWith('data/')
    || lower.startsWith('configs/')
    || lower.startsWith('gamedata/')
    || lower.startsWith('translations/')
  ) {
    return [`addons/sourcemod/${slashed}`, slashed];
  }
  if (lower.startsWith('sourcemod/')) {
    return [`cfg/${slashed}`, `addons/${slashed}`];
  }
  const ext = extensionOf(slashed);
  if (ext && PATH_CONFIG_EXTS.has(ext)) {
    return [slashed, `addons/sourcemod/${slashed}`];
  }
  return [];
}

function extractSourceFilePathCandidates(sourceText) {
  const rawSource = String(sourceText || '');
  const source = rawSource.charCodeAt(0) === 0xfeff ? rawSource.slice(1) : rawSource;
  if (!source) return [];

  const { text: stripped, codeMask } = stripCommentsPreserveLines(source);
  const constants = collectConstants(stripped);
  const results = [];
  const seenRaw = new Set();

  function addCandidate(rawPath, { isPathSm = false } = {}) {
    const norm = normalizeCandidatePathString(rawPath);
    if (!norm) return;
    const gameRels = mapPathToGameRels(norm, { isPathSm });
    if (gameRels.length === 0) return;
    const key = `${isPathSm ? 'sm:' : ''}${norm.toLowerCase()}`;
    if (seenRaw.has(key)) return;
    seenRaw.add(key);
    results.push({ raw: norm, isPathSm, gameRels });
  }

  // 1. BuildPath(Path_SM, buffer, maxlen, expr, ...)
  const bpRe = /\bBuildPath\b/g;
  let match;
  while ((match = bpRe.exec(stripped)) !== null) {
    const idx = match.index;
    if (!codeMask[idx]) continue;
    let j = idx + match[0].length;
    while (j < stripped.length && /\s/.test(stripped[j])) j += 1;
    if (stripped[j] !== '(') continue;
    const close = findMatchingParen(stripped, j);
    if (close === -1) continue;
    const args = splitTopLevelArgs(stripped.slice(j + 1, close));
    if (args.length < 4) continue;
    if (args[0].trim() !== 'Path_SM') continue;
    const resolved = resolveStringExpr(args[3], constants);
    if (resolved.ok && resolved.value) {
      addCandidate(resolved.value, { isPathSm: true });
    }
  }

  // 2. Constants (#define / top-level char[]) whose resolved value looks like a path
  for (const expr of constants.values()) {
    const resolved = resolveStringExpr(expr, constants);
    if (resolved.ok && resolved.value) {
      addCandidate(resolved.value);
    }
  }

  // 3. String literals in code (skip #include lines)
  const lines = stripped.split(/\r?\n/);
  const litRe = /"((?:[^"\\]|\\.)*)"/g;
  for (const line of lines) {
    if (/^[ \t]*#[ \t]*(?:try)?include\b/.test(line)) continue;
    let lm;
    while ((lm = litRe.exec(line)) !== null) {
      const val = unescapeStringLiteral(lm[1]);
      if (val.includes('/') || val.includes('\\')) {
        addCandidate(val);
      }
    }
  }

  return results;
}

function matchesPluginBaseName(fileName, pluginBase) {
  const base = String(pluginBase || '').toLowerCase();
  if (!base) return false;
  const lower = String(fileName || '').toLowerCase();
  if (base.length >= 3) {
    return lower.includes(base);
  }
  const stem = lower.replace(/\.[^.]+$/, '');
  return (
    stem === base
    || stem === `plugin.${base}`
    || stem.startsWith(`${base}_`)
    || stem.startsWith(`${base}-`)
    || stem.endsWith(`_${base}`)
    || stem.endsWith(`-${base}`)
  );
}

async function scanFolderCandidates(gameDir, folderRel, pluginBase, visitedDirs, out) {
  let resolved;
  try {
    resolved = await resolveInside(gameDir, folderRel);
  } catch {
    return;
  }
  if (!resolved.exists) return;

  async function walk(curAbs, curRel, depth) {
    let real;
    try {
      const st = await fs.lstat(curAbs);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      real = await fs.realpath(curAbs);
    } catch {
      return;
    }
    if (visitedDirs.has(real)) return;
    visitedDirs.add(real);

    let entries;
    try {
      entries = await fs.readdir(curAbs, { withFileTypes: true });
    } catch {
      return;
    }
    let count = 0;
    for (const ent of entries) {
      count += 1;
      if (count > MAX_SCAN_DIR_ENTRIES) break;
      if (ent.isSymbolicLink()) continue;
      if (ent.name.startsWith('.') || ent.name.startsWith('-') || ent.name.toLowerCase() === '.git') continue;
      const childRel = `${curRel}/${ent.name}`;
      const childAbs = path.join(curAbs, ent.name);
      if (ent.isDirectory()) {
        if (depth < 1) {
          await walk(childAbs, childRel, depth + 1);
        }
        continue;
      }
      if (!ent.isFile()) continue;
      if (matchesPluginBaseName(ent.name, pluginBase)) {
        out.push(childRel);
      }
    }
  }

  await walk(resolved.abs, folderRel, 0);
}

async function findPluginFileSuggestions({
  gameDir,
  pluginRel,
  sourceText = null,
  primaryCfgGameRel = null,
  linkedGameRels = [],
} = {}) {
  const excludeLower = new Set();
  if (typeof primaryCfgGameRel === 'string' && primaryCfgGameRel) {
    excludeLower.add(primaryCfgGameRel.replace(/\\/g, '/').toLowerCase());
  }
  for (const rel of linkedGameRels) {
    if (typeof rel === 'string' && rel) {
      excludeLower.add(rel.replace(/\\/g, '/').toLowerCase());
    }
  }

  const seenLower = new Set();
  const suggestions = [];

  async function tryAdd(candidateRel, reason, reasonText) {
    if (suggestions.length >= MAX_SUGGESTIONS) return false;
    let parts;
    try {
      parts = normalizeRelative(candidateRel);
    } catch {
      return false;
    }
    const normRel = parts.join('/');
    const lower = normRel.toLowerCase();
    if (excludeLower.has(lower) || seenLower.has(lower)) return false;

    let resolved;
    try {
      resolved = await resolveInside(gameDir, normRel);
    } catch {
      return false;
    }
    if (!resolved.exists) return false;
    try {
      const st = await fs.lstat(resolved.abs);
      if (st.isSymbolicLink() || !st.isFile()) return false;
    } catch {
      return false;
    }

    seenLower.add(lower);
    suggestions.push({ gameRel: normRel, reason, reasonText });
    return true;
  }

  if (sourceText) {
    const sourceCandidates = extractSourceFilePathCandidates(sourceText);
    for (const item of sourceCandidates) {
      if (suggestions.length >= MAX_SUGGESTIONS) break;
      for (const cand of item.gameRels) {
        const added = await tryAdd(cand, 'source', '原始碼中提及此路徑');
        if (added) break;
      }
    }
  }

  if (suggestions.length < MAX_SUGGESTIONS && pluginRel) {
    const pluginBase = path.posix.basename(String(pluginRel).replace(/\\/g, '/')).replace(/\.smx$/i, '');
    const visitedDirs = new Set();
    const scanned = [];
    for (const folder of SCAN_FOLDERS) {
      await scanFolderCandidates(gameDir, folder, pluginBase, visitedDirs, scanned);
    }
    scanned.sort((a, b) => a.localeCompare(b, 'en'));
    for (const rel of scanned) {
      if (suggestions.length >= MAX_SUGGESTIONS) break;
      await tryAdd(rel, 'name', '檔名與插件名稱相符');
    }
  }

  return suggestions;
}

module.exports = {
  createPluginFilesStore,
  isCvarCfgContent,
  extractSourceFilePathCandidates,
  matchesPluginBaseName,
  findPluginFileSuggestions,
};
