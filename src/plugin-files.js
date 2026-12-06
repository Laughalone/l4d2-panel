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
const { isTextLikeName, looksLikeBinary, isValidUtf8 } = require('./files');

const STORE_VERSION = 1;
const MAX_SUGGESTIONS = 20;
const MAX_SCAN_DIR_ENTRIES = 2000;

const SCAN_FOLDERS = [
  'addons/sourcemod/data',
  'addons/sourcemod/configs',
  'cfg',
];

const PLUGIN_EXTRA_ROOTS = [
  { rel: 'addons/sourcemod/data', label: 'addons/sourcemod/data' },
  { rel: 'addons/sourcemod/configs', label: 'addons/sourcemod/configs' },
  { rel: 'cfg', label: 'cfg' },
];

const PREVIEW_MAX_CHARS = 20000;
const PREVIEW_MAX_LINES = 400;
const DEFAULT_BROWSE_LIMIT = 400;

function isAllowedPluginExtraRel(gameRel) {
  let parts;
  try {
    parts = normalizeRelative(gameRel);
  } catch {
    return false;
  }
  if (parts.length === 0) return false;
  const lower = parts.join('/').toLowerCase();
  return PLUGIN_EXTRA_ROOTS.some((root) => {
    const prefix = root.rel.toLowerCase();
    return lower === prefix || lower.startsWith(`${prefix}/`);
  });
}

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
        outOfScope: !isAllowedPluginExtraRel(entry.gameRel),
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
    if (!isAllowedPluginExtraRel(gameRel)) {
      throw new PanelError('只能連結 data、configs 或 cfg 目錄下的檔案。', 'PATH_DENIED', 400);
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

  async function linkMany(plugin, rawGameRels, user) {
    const pluginRel = assertPluginRel(plugin);
    if (!Array.isArray(rawGameRels) || rawGameRels.length === 0) {
      throw new PanelError('請至少選擇一個要連結的檔案。', 'EMPTY_PATHS', 400);
    }
    if (rawGameRels.length > 100) {
      throw new PanelError('單次最多只能連結 100 個檔案。', 'TOO_MANY_PATHS', 400);
    }
    const seen = new Set();
    const validRels = [];
    for (const raw of rawGameRels) {
      const parts = normalizeRelative(raw);
      const gameRel = parts.join('/');
      const lower = gameRel.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      const resolved = await resolveInside(gameDir, gameRel);
      if (!resolved.exists) {
        throw new PanelError(`找不到檔案：${gameRel}`, 'NOT_FOUND', 404);
      }
      const st = await fs.lstat(resolved.abs);
      if (st.isSymbolicLink()) {
        throw pathEscape('不允許透過符號連結存取。');
      }
      if (!st.isFile()) {
        throw new PanelError(`只能連結一般檔案，不能連結目錄：${gameRel}`, 'NOT_FILE', 400);
      }
      if (!isAllowedPluginExtraRel(gameRel)) {
        throw new PanelError(`只能連結 data、configs 或 cfg 目錄下的檔案：${gameRel}`, 'PATH_DENIED', 400);
      }
      validRels.push(gameRel);
    }

    const actor = typeof user === 'string' && user.trim() ? user.trim() : 'unknown';
    return exclusive(async () => {
      await sync();
      const key = findPluginKey(pluginRel) || pluginRel;
      if (!Array.isArray(data.plugins[key])) {
        data.plugins[key] = [];
      }
      const listRef = data.plugins[key];
      const existingMap = new Map(listRef.map((entry) => [entry.gameRel.toLowerCase(), entry]));
      const files = [];
      let addedCount = 0;
      let skippedCount = 0;
      for (const gameRel of validRels) {
        const lower = gameRel.toLowerCase();
        const existing = existingMap.get(lower);
        if (existing) {
          files.push({ ...existing });
          skippedCount += 1;
          continue;
        }
        const entry = {
          gameRel,
          addedAt: Date.now(),
          addedBy: actor,
        };
        listRef.push(entry);
        existingMap.set(lower, entry);
        files.push({ ...entry });
        addedCount += 1;
      }
      if (addedCount > 0) {
        await save();
      }
      return { files, addedCount, skippedCount };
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

  return { load, list, link, linkMany, unlink, resolve };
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
        if (depth < 2) {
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
    if (!isAllowedPluginExtraRel(normRel)) return false;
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


async function listPluginExtraBrowse(gameDir, rel, { maxListEntries = DEFAULT_BROWSE_LIMIT } = {}) {
  const raw = typeof rel === 'string' ? rel.trim() : '';
  const cap = Number.isInteger(maxListEntries) && maxListEntries > 0 ? maxListEntries : DEFAULT_BROWSE_LIMIT;

  if (!raw) {
    const dirs = [];
    for (const root of PLUGIN_EXTRA_ROOTS) {
      let exists = false;
      try {
        const resolved = await resolveInside(gameDir, root.rel);
        if (resolved.exists) {
          const st = await fs.lstat(resolved.abs);
          exists = !st.isSymbolicLink() && st.isDirectory();
        }
      } catch {
        exists = false;
      }
      dirs.push({
        name: root.label,
        path: root.rel,
        exists,
      });
    }
    return {
      path: '',
      dirs,
      files: [],
      truncated: false,
      virtualRoot: true,
    };
  }

  if (!isAllowedPluginExtraRel(raw)) {
    throw new PanelError('此目錄不在其他設定檔的允許範圍內。', 'PATH_DENIED', 400);
  }

  const parts = normalizeRelative(raw);
  const dirRel = parts.join('/');
  const resolved = await resolveInside(gameDir, dirRel);
  if (!resolved.exists) throw new PanelError('找不到這個資料夾。', 'NOT_FOUND', 404);
  const st = await fs.lstat(resolved.abs);
  if (st.isSymbolicLink()) throw pathEscape('不允許透過符號連結存取。');
  if (!st.isDirectory()) throw new PanelError('這不是資料夾。', 'NOT_DIR', 400);

  const entries = await fs.readdir(resolved.abs, { withFileTypes: true });
  const candDirs = [];
  const candFiles = [];
  for (const ent of entries) {
    if (ent.name === '.' || ent.name === '..') continue;
    if (ent.name.toLowerCase() === '.git') continue;
    if (ent.isSymbolicLink() || ent.name.startsWith('.') || ent.name.startsWith('-')) continue;
    if (ent.isDirectory()) candDirs.push(ent);
    else if (ent.isFile()) candFiles.push(ent);
  }
  candDirs.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  candFiles.sort((a, b) => a.name.localeCompare(b.name, 'en'));

  const dirs = [];
  const files = [];
  let truncated = false;

  for (const ent of candDirs) {
    const childRel = `${dirRel}/${ent.name}`;
    if (!isAllowedPluginExtraRel(childRel)) continue;
    try {
      await resolveInside(gameDir, childRel);
    } catch (err) {
      if (err.code === 'PATH_ESCAPE' || err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM') continue;
      throw err;
    }
    if (dirs.length + files.length >= cap) {
      truncated = true;
      break;
    }
    dirs.push({ name: ent.name, path: childRel });
  }

  if (!truncated) {
    for (const ent of candFiles) {
      const childRel = `${dirRel}/${ent.name}`;
      if (!isAllowedPluginExtraRel(childRel)) continue;
      let child;
      try {
        child = await resolveInside(gameDir, childRel);
      } catch (err) {
        if (err.code === 'PATH_ESCAPE' || err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM') continue;
        throw err;
      }
      let cst;
      try {
        cst = await fs.lstat(child.abs);
      } catch {
        continue;
      }
      if (cst.isSymbolicLink() || !cst.isFile()) continue;
      if (dirs.length + files.length >= cap) {
        truncated = true;
        break;
      }
      files.push({
        name: ent.name,
        path: childRel,
        size: cst.size,
        mtime: Math.round(cst.mtimeMs),
      });
    }
  }

  return {
    path: dirRel,
    dirs,
    files,
    truncated,
    virtualRoot: false,
    ...(truncated ? { truncatedNote: `此目錄項目過多，僅顯示前 ${cap} 筆。` } : {}),
  };
}

function truncatePreviewText(text) {
  const lines = String(text || '').split('\n');
  let truncated = false;
  let sliced = lines;
  if (sliced.length > PREVIEW_MAX_LINES) {
    sliced = sliced.slice(0, PREVIEW_MAX_LINES);
    truncated = true;
  }
  let out = sliced.join('\n');
  if (out.length > PREVIEW_MAX_CHARS) {
    out = out.slice(0, PREVIEW_MAX_CHARS);
    truncated = true;
  }
  return { text: out, truncated };
}

async function previewPluginExtraFile(gameDir, rel, { maxBytes = 1500000 } = {}) {
  if (!isAllowedPluginExtraRel(rel)) {
    throw new PanelError('此檔案不在其他設定檔的允許範圍內。', 'PATH_DENIED', 400);
  }
  const parts = normalizeRelative(rel);
  const normPath = parts.join('/');
  const resolved = await resolveInside(gameDir, rel);
  if (!resolved.exists) throw new PanelError('找不到檔案。', 'NOT_FOUND', 404);
  const st = await fs.lstat(resolved.abs);
  if (st.isSymbolicLink()) throw pathEscape('不允許透過符號連結存取。');
  if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
  const mtime = Math.round(st.mtimeMs);
  const size = st.size;
  const base = {
    path: normPath,
    size,
    mtime,
  };

  if (!isTextLikeName(normPath)) {
    return { ...base, readable: false, reason: 'BINARY' };
  }
  if (size > maxBytes) {
    return { ...base, readable: false, reason: 'TOO_LARGE' };
  }
  const buf = await fs.readFile(resolved.abs);
  const noExt = !extensionOf(normPath);
  if (looksLikeBinary(buf, { strict: noExt })) {
    return { ...base, readable: false, reason: 'BINARY' };
  }
  if (!isValidUtf8(buf)) {
    return { ...base, readable: false, reason: 'INVALID_UTF8' };
  }
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const cut = truncatePreviewText(text);
  return {
    ...base,
    readable: true,
    text: cut.text,
    truncated: cut.truncated,
    ...(cut.truncated ? { truncatedNote: '內容過長，僅顯示前面部分。' } : {}),
  };
}

module.exports = {
  createPluginFilesStore,
  isCvarCfgContent,
  extractSourceFilePathCandidates,
  matchesPluginBaseName,
  findPluginFileSuggestions,
  PLUGIN_EXTRA_ROOTS,
  isAllowedPluginExtraRel,
  listPluginExtraBrowse,
  previewPluginExtraFile,
};
