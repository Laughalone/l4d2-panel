'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { PanelError } = require('./errors');
const { isInside, normalizeRelative, assertPluginRel } = require('./safe-path');
const { createMutex } = require('./mutex');
const { atomicWrite } = require('./atomic');
const { normalizeDiffText, formatDiff, diffLines } = require('./diffutil');
const { extractZipSafe } = require('./update/zip-safe');
const { isCvarCfgContent, extractSourceFilePathCandidates, isAllowedPluginExtraRel } = require('./plugin-files');
const { extractLoadTranslations } = require('./plugin-translations');
const { parseMyInfo } = require('./plugin-meta');
const { buildPluginCommand } = require('./plugin-actions');

const ALLOWED_FETCH_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'forums.alliedmods.net',
  'www.sourcemod.net',
]);

const BLOCKED_EXTS = new Set([
  '.dll', '.so', '.dylib', '.exe', '.bat', '.cmd', '.ps1', '.sh', '.vbs', '.msi', '.com', '.scr', '.jar',
]);

const JUNK_NAMES = new Set([
  'readme', 'readme.md', 'readme.txt', 'license', 'license.md', 'license.txt',
  'changelog', 'changelog.md', 'changelog.txt', 'contributing.md', '.gitignore',
  '.gitattributes', '.editorconfig', '.ds_store', 'thumbs.db', 'desktop.ini',
]);

const ALLOWED_TARGET_PREFIXES = [
  'addons/sourcemod/scripting/',
  'addons/sourcemod/gamedata/',
  'addons/sourcemod/data/',
  'addons/sourcemod/configs/',
  'addons/sourcemod/translations/',
  'cfg/sourcemod/',
  'sound/',
  'materials/',
  'models/',
];

const USER_PROTECTED_PREFIXES = [
  'cfg/sourcemod/',
  'addons/sourcemod/configs/',
  'addons/sourcemod/translations/',
  'addons/sourcemod/data/',
];

const TARGET_DIR_OPTIONS = [
  { value: 'addons/sourcemod/scripting', label: 'addons/sourcemod/scripting（插件原始碼）' },
  { value: 'addons/sourcemod/scripting/include', label: 'addons/sourcemod/scripting/include（標頭檔 .inc）' },
  { value: 'addons/sourcemod/gamedata', label: 'addons/sourcemod/gamedata（遊戲資料）' },
  { value: 'addons/sourcemod/data', label: 'addons/sourcemod/data（插件資料）' },
  { value: 'addons/sourcemod/configs', label: 'addons/sourcemod/configs（插件設定）' },
  { value: 'addons/sourcemod/translations', label: 'addons/sourcemod/translations（翻譯檔）' },
  { value: 'cfg/sourcemod', label: 'cfg/sourcemod（CVar 設定檔）' },
];

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_FILES = 100;
const SESSION_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 25000;
const USER_AGENT = 'l4d2-panel/plugin-installer';

function assertAllowedUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new PanelError('來源網址格式不正確。', 'INSTALL_URL', 400);
  }
  if (u.protocol !== 'https:') {
    throw new PanelError('只允許使用 HTTPS 來源網址。', 'INSTALL_URL', 400);
  }
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_FETCH_HOSTS.has(host)) {
    throw new PanelError(`不支援的來源網域：${host}（僅允許 GitHub 與 AlliedModders 論壇）。`, 'INSTALL_HOST', 400);
  }
  return u;
}

function parseSourceUrl(rawUrl) {
  const u = assertAllowedUrl(rawUrl);
  const host = u.hostname.toLowerCase();
  const segs = u.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));

  if (host === 'forums.alliedmods.net') {
    if (!/showthread\.php$/i.test(u.pathname)) {
      throw new PanelError('請貼上 AlliedModders 的主題網址（showthread.php）。', 'INSTALL_URL', 400);
    }
    const threadId = u.searchParams.get('t') || '';
    const postId = u.searchParams.get('p') || '';
    if (!/^\d+$/.test(threadId) && !/^\d+$/.test(postId)) {
      throw new PanelError('AlliedModders 網址缺少主題編號（t=）或貼文編號（p=）。', 'INSTALL_URL', 400);
    }
    return {
      kind: 'alliedmodders',
      url: u.toString(),
      threadId: /^\d+$/.test(threadId) ? threadId : null,
      postId: /^\d+$/.test(postId) ? postId : null,
    };
  }

  if (host === 'raw.githubusercontent.com') {
    if (segs.length < 4) throw new PanelError('無效的 GitHub Raw 檔案網址。', 'INSTALL_URL', 400);
    return {
      kind: 'github_raw',
      url: u.toString(),
      owner: segs[0],
      repo: segs[1],
      ref: segs[2],
      filePath: segs.slice(3).join('/'),
    };
  }

  if (host === 'github.com') {
    if (segs.length < 2) throw new PanelError('請貼上完整的 GitHub 專案或資料夾網址。', 'INSTALL_URL', 400);
    const owner = segs[0];
    const repo = segs[1].replace(/\.git$/i, '');
    if (segs.length === 2) {
      return { kind: 'github_repo', url: u.toString(), owner, repo, ref: null, subpath: '' };
    }
    if (segs[2] === 'tree' && segs.length >= 4) {
      return {
        kind: 'github_tree',
        url: u.toString(),
        owner,
        repo,
        ref: segs[3],
        subpath: segs.slice(4).join('/'),
      };
    }
    if (segs[2] === 'blob' && segs.length >= 5) {
      return {
        kind: 'github_blob',
        url: u.toString(),
        owner,
        repo,
        ref: segs[3],
        filePath: segs.slice(4).join('/'),
      };
    }
    if (segs[2] === 'releases') {
      const tag = segs[3] === 'tag' && segs[4] ? segs[4] : null;
      return { kind: 'github_release', url: u.toString(), owner, repo, tag };
    }
    return { kind: 'github_repo', url: u.toString(), owner, repo, ref: null, subpath: '' };
  }

  throw new PanelError('請貼上 GitHub（專案／資料夾／Release／檔案）或 AlliedModders 主題網址。', 'INSTALL_URL', 400);
}

function isTextBuffer(buf) {
  if (!buf || buf.length === 0) return true;
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return false;
  }
  return true;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizedTextHash(text) {
  return sha256(Buffer.from(normalizeDiffText(text), 'utf8'));
}

function normalizePosix(rel) {
  return String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

function assertSafeTargetRel(targetRel) {
  const clean = normalizePosix(targetRel);
  if (!clean) throw new PanelError('目標路徑不可為空。', 'INSTALL_PATH', 400);
  const parts = normalizeRelative(clean);
  const joined = parts.join('/');
  const lower = joined.toLowerCase();
  if (!ALLOWED_TARGET_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    throw new PanelError(`不允許寫入此目錄：${joined}`, 'INSTALL_PATH', 400);
  }
  const ext = path.posix.extname(lower);
  if (BLOCKED_EXTS.has(ext) || ext === '.smx') {
    throw new PanelError(`拒絕寫入不允許的副檔名：${joined}`, 'INSTALL_PATH', 400);
  }
  return joined;
}

function extractSpReferences(spFiles) {
  const gamedataNames = new Set();
  const translationNames = new Set();
  const buildPaths = [];

  for (const file of spFiles) {
    const text = file.text || '';
    const gamedataRe = /LoadGameConfigFile\s*\(\s*"([^"\r\n]+)"\s*\)/g;
    let m;
    while ((m = gamedataRe.exec(text)) !== null) {
      const name = m[1].trim().replace(/\.txt$/i, '');
      if (name && !name.includes('..') && !name.includes('\\')) gamedataNames.add(name.toLowerCase());
    }
    const trans = extractLoadTranslations(text);
    for (const t of trans.files || []) {
      translationNames.add(String(t).toLowerCase());
    }
    const candidates = extractSourceFilePathCandidates(text);
    for (const cand of candidates || []) {
      const norm = normalizePosix(cand);
      if (norm) buildPaths.push(norm);
    }
  }
  return { gamedataNames, translationNames, buildPaths };
}

function matchStandardPath(rel) {
  const norm = normalizePosix(rel);
  const lower = norm.toLowerCase();
  const idxAddons = lower.indexOf('addons/sourcemod/');
  if (idxAddons >= 0) return norm.slice(idxAddons);
  const idxCfg = lower.indexOf('cfg/sourcemod/');
  if (idxCfg >= 0) return norm.slice(idxCfg);

  const directRoots = [
    ['scripting/', 'addons/sourcemod/'],
    ['gamedata/', 'addons/sourcemod/'],
    ['data/', 'addons/sourcemod/'],
    ['configs/', 'addons/sourcemod/'],
    ['translations/', 'addons/sourcemod/'],
    ['plugins/', 'addons/sourcemod/'],
    ['sound/', ''],
    ['materials/', ''],
    ['models/', ''],
  ];
  for (const [prefix, base] of directRoots) {
    if (lower.startsWith(prefix)) return `${base}${norm}`;
    const nested = lower.indexOf(`/${prefix}`);
    if (nested >= 0) return `${base}${norm.slice(nested + 1)}`;
  }
  return null;
}

function isJunkFile(rel) {
  const norm = normalizePosix(rel);
  const lower = norm.toLowerCase();
  const parts = lower.split('/');
  if (parts.some((p) => p === '.git' || p === '.github' || p === '__macosx' || p === 'node_modules')) return true;
  const base = parts[parts.length - 1];
  if (JUNK_NAMES.has(base)) return true;
  if (base.startsWith('.')) return true;
  const ext = path.posix.extname(base);
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.md', '.yml', '.yaml'].includes(ext)) {
    if (!lower.includes('materials/')) return true;
  }
  return false;
}

function classifySingleFile(file, refs) {
  const sourceRel = normalizePosix(file.sourceRel);
  const base = path.posix.basename(sourceRel);
  const lowerBase = base.toLowerCase();
  const ext = path.posix.extname(lowerBase);

  if (isJunkFile(sourceRel)) {
    return { category: 'ignored', targetRel: null, reason: '說明檔或非插件資源' };
  }
  if (BLOCKED_EXTS.has(ext)) {
    return { category: 'ignored', targetRel: null, reason: '安全限制：不允許安裝執行檔或原生二進位檔' };
  }
  if (ext === '.smx') {
    return { category: 'ignored', targetRel: null, reason: '將由本機 spcomp 從 .sp 重新編譯，不直接使用來源 .smx' };
  }

  const std = matchStandardPath(sourceRel);
  if (std) {
    const stdLower = std.toLowerCase();
    if (stdLower.startsWith('addons/sourcemod/plugins/')) {
      return { category: 'ignored', targetRel: null, reason: '略過 plugins/ 內非原始碼檔案' };
    }
    if (ALLOWED_TARGET_PREFIXES.some((p) => stdLower.startsWith(p))) {
      const cat = ext === '.sp' ? 'sp' : ext === '.inc' ? 'inc' : 'companion';
      return { category: cat, targetRel: std, reason: '依標準目錄結構對應' };
    }
  }

  if (ext === '.sp') {
    return { category: 'sp', targetRel: `addons/sourcemod/scripting/${base}`, reason: '插件原始碼 (.sp)' };
  }
  if (ext === '.inc') {
    return { category: 'inc', targetRel: `addons/sourcemod/scripting/include/${base}`, reason: '標頭檔 (.inc)' };
  }

  const text = file.text || '';
  const baseNoExt = lowerBase.replace(/\.[^.]+$/, '');

  // Match explicit references from .sp source code
  if (ext === '.txt' && refs.gamedataNames.has(baseNoExt)) {
    return { category: 'companion', targetRel: `addons/sourcemod/gamedata/${base}`, reason: '對應原始碼 LoadGameConfigFile()' };
  }
  if (ext === '.txt' && (refs.translationNames.has(lowerBase) || refs.translationNames.has(`${baseNoExt}.txt`))) {
    return { category: 'companion', targetRel: `addons/sourcemod/translations/${base}`, reason: '對應原始碼 LoadTranslations()' };
  }
  for (const bp of refs.buildPaths) {
    const bpLower = bp.toLowerCase();
    if (path.posix.basename(bpLower) === lowerBase) {
      if (bpLower.startsWith('data/') || bpLower.startsWith('configs/') || bpLower.startsWith('gamedata/') || bpLower.startsWith('translations/')) {
        return { category: 'companion', targetRel: `addons/sourcemod/${bp}`, reason: '對應原始碼 BuildPath()' };
      }
      if (bpLower.startsWith('addons/sourcemod/') || bpLower.startsWith('cfg/sourcemod/')) {
        return { category: 'companion', targetRel: bp, reason: '對應原始碼路徑參考' };
      }
    }
  }

  // Content & filename heuristics
  if (/\.phrases\.txt$/i.test(lowerBase) || /^\s*"Phrases"\s*(\r?\n|\s)*\{/m.test(text)) {
    return { category: 'companion', targetRel: `addons/sourcemod/translations/${base}`, reason: '偵測為翻譯檔（Phrases）' };
  }
  if (ext === '.txt' && (/gamedata/i.test(lowerBase) || /^\s*"Games"\s*(\r?\n|\s)*\{/m.test(text))) {
    return { category: 'companion', targetRel: `addons/sourcemod/gamedata/${base}`, reason: '偵測為遊戲資料（Games）' };
  }
  if (ext === '.cfg') {
    if (isCvarCfgContent(text)) {
      return { category: 'companion', targetRel: `cfg/sourcemod/${base}`, reason: '偵測為 CVar 設定檔' };
    }
    return { category: 'companion', targetRel: `addons/sourcemod/configs/${base}`, reason: '偵測為插件設定檔' };
  }

  return { category: 'companion', targetRel: null, needsTarget: true, reason: '無法自動判斷落點，請手動選擇目標目錄' };
}

function parseSpIncludes(text) {
  const required = new Map();
  const optional = new Map();
  const stripped = String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '');
  const lines = stripped.split(/\r?\n/);
  let requirePlugin = true;

  for (const line of lines) {
    if (/^\s*#undef\s+REQUIRE_PLUGIN\b/.test(line)) {
      requirePlugin = false;
      continue;
    }
    if (/^\s*#define\s+REQUIRE_PLUGIN\b/.test(line)) {
      requirePlugin = true;
      continue;
    }
    const m = /^\s*#(include|tryinclude)\s*(?:<([^>\r\n]+)>|"([^"\r\n]+)")/.exec(line);
    if (!m) continue;
    const directive = m[1];
    const raw = (m[2] || m[3] || '').trim().replace(/\\/g, '/');
    if (!raw) continue;
    const isAngle = Boolean(m[2]);
    const key = raw.replace(/\.inc$/i, '');
    const norm = key.toLowerCase();
    const isTry = directive === 'tryinclude';
    const entry = {
      name: key,
      isAngle,
      incRequired: !isTry,
      runtimeRequired: !isTry && requirePlugin,
      optionalReason: isTry ? 'tryinclude' : (!requirePlugin ? 'undef_require_plugin' : null),
    };
    if (isTry || !requirePlugin) {
      if (!required.has(norm) && !optional.has(norm)) {
        optional.set(norm, entry);
      }
    } else {
      optional.delete(norm);
      required.set(norm, entry);
    }
  }
  return {
    required: [...required.values()],
    optional: [...optional.values()],
  };
}

function extractSharedPluginFile(incText) {
  if (!incText) return null;
  const blockRe = /public\s+SharedPlugin\s+\w+\s*=\s*\{([\s\S]*?)\};/g;
  let m;
  while ((m = blockRe.exec(incText)) !== null) {
    const fileMatch = /\bfile\s*=\s*"([^"\r\n]+)"/.exec(m[1]);
    if (fileMatch) {
      const f = fileMatch[1].trim().replace(/\\/g, '/');
      if (f && /\.smx$/i.test(f)) return f;
    }
  }
  return null;
}

function classifyIncDiff(oldText, newText) {
  const diff = diffLines(oldText, newText);
  if (!diff.changed) return { changed: false, reasons: [] };
  const reasons = new Set();
  for (const h of diff.hunks) {
    if (h.type === ' ') continue;
    const line = h.line;
    if (/^\s*(?:static\s+)?stock\b/.test(line)) reasons.add('stock 函式變動（需重新編譯才會套用）');
    else if (/^\s*native\b/.test(line)) reasons.add('native 介面簽章變動');
    else if (/^\s*(?:enum|methodmap|typeset|functag|funcenum)\b/.test(line)) reasons.add('enum／型別定義變動');
    else if (/^\s*#define\b/.test(line)) reasons.add('#define 常數變動');
  }
  if (reasons.size === 0) reasons.add('標頭檔內容已更新');
  return { changed: true, reasons: [...reasons] };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function parseAlliedModdersHtml(html, { postId } = {}) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s*-\s*AlliedModders\s*$/i, '').trim() : '';

  let scope = html;
  if (postId) {
    const idx = html.indexOf(`id="post${postId}"`);
    if (idx >= 0) {
      const nextIdx = html.indexOf('id="post', idx + 10);
      scope = nextIdx > idx ? html.slice(idx, nextIdx) : html.slice(idx, idx + 80000);
    }
  } else {
    // Limit to the first post block so we don't grab random attachments from replies on page 1
    const firstPost = html.search(/id="post_message_\d+"/i);
    if (firstPost >= 0) {
      const secondPost = html.slice(firstPost + 20).search(/id="post_message_\d+"/i);
      scope = secondPost >= 0 ? html.slice(firstPost, firstPost + 20 + secondPost) : html.slice(firstPost, firstPost + 80000);
    }
  }

  const attachments = [];
  const seenIds = new Set();
  const attRe = /<a\b[^>]*href="([^"]*attachment\.php\?[^"]*attachmentid=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = attRe.exec(scope)) !== null) {
    const attId = m[2];
    if (seenIds.has(attId)) continue;
    const rawHref = decodeHtmlEntities(m[1]).trim();
    const label = decodeHtmlEntities(m[3].replace(/<[^>]+>/g, '')).trim();
    if (!label || /get\s+plugin/i.test(label)) continue;
    if (/\.smx$/i.test(label)) continue;
    let url;
    try {
      url = new URL(rawHref, 'https://forums.alliedmods.net/').toString();
    } catch {
      continue;
    }
    seenIds.add(attId);
    let dParam = '';
    try { dParam = new URL(url).searchParams.get('d') || ''; } catch {}
    attachments.push({ id: attId, name: label, url, d: dParam });
  }

  const githubLinks = [];
  const seenGh = new Set();
  const ghRe = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s"'<>)]*)?/gi;
  while ((m = ghRe.exec(scope)) !== null) {
    const link = m[0].replace(/[.,;:]+$/, '');
    if (!seenGh.has(link)) {
      seenGh.add(link);
      githubLinks.push(link);
    }
  }

  return { title, attachments, githubLinks };
}


const NEWSTATS_L4D2_MOD_ID = '1186';
const NEWSTATS_INDEX_TTL_MS = 15 * 60 * 1000;
const MATCH_STOP_WORDS = new Set([
  'l4d', 'l4d2', 'l4d1', 'left', 'dead', 'any', 'plugin', 'plugins',
  'mod', 'sourcemod', 'sm', 'the', 'for', 'and', 'with', 'fix', 'v',
]);

function normalizePluginMatchName(raw) {
  let s = decodeHtmlEntities(String(raw || ''));
  // Strip bracketed game/date/tag prefixes & suffixes like [L4D & L4D2], [05-May-2020], (1.13), (2.3 - 24/03/2013)
  s = s.replace(/\[[^\]]*\]/g, ' ');
  s = s.replace(/\([^)]*\d[^)]*\)/g, ' ');
  s = s.replace(/\bv?\d+(?:\.\d+){1,3}[a-z]?\b/gi, ' ');
  s = s.replace(/\.smx$/i, '').replace(/\.sp$/i, '');
  s = s.replace(/^[-_\s]+/, '').replace(/^(?:(?:l4d1?|l4d2|any|sm)[-_\s]+)+/i, '');
  s = s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return s;
}

function tokenizeMatchName(norm) {
  return norm.split(/\s+/).filter((t) => t.length >= 2 && !MATCH_STOP_WORDS.has(t));
}

function parseNewstatsIndexHtml(html) {
  const entries = [];
  const re = /<td[^>]*><a\s+href=['"]([^'"]+)['"][^>]*>([^<]+)(?:<\/a>)?<\/td>\s*<td[^>]*><a\s+href=['"]newstats\.php\?mod_id=\d+&addon_id=(\d+)['"]>(\d+)<\/a><\/td>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const url = decodeHtmlEntities(m[1].trim());
    const name = decodeHtmlEntities(m[2].trim());
    const addonId = m[3];
    const servers = Number(m[4]) || 0;
    const pMatch = /[?&]p=(\d+)/i.exec(url);
    const tMatch = /[?&]t=(\d+)/i.exec(url);
    entries.push({
      addonId,
      name,
      normName: normalizePluginMatchName(name),
      url,
      postId: pMatch ? pMatch[1] : '',
      threadId: tMatch ? tMatch[1] : '',
      servers,
    });
  }
  return entries;
}

function matchNewstatsAddon(entries, { postId = '', threadId = '', pluginRel = '', myinfoName = '', title = '' } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (postId) {
    const byPost = entries.find((e) => e.postId && e.postId === String(postId));
    if (byPost) return byPost;
  }
  if (threadId) {
    const byThread = entries.find((e) => e.threadId && e.threadId === String(threadId));
    if (byThread) return byThread;
  }

  const stem = String(pluginRel || '').replace(/^.*\//, '').replace(/\.smx$/i, '');
  const rawCandidates = [myinfoName, title, stem].filter((v) => typeof v === 'string' && v.trim());
  const normCandidates = [...new Set(rawCandidates.map(normalizePluginMatchName).filter((s) => s.length >= 3))];
  if (normCandidates.length === 0) return null;

  let best = null;
  let bestScore = 0;

  for (const ent of entries) {
    if (!ent.normName) continue;
    const entCompact = ent.normName.replace(/\s+/g, '');
    const entTokens = tokenizeMatchName(ent.normName);
    let score = 0;

    for (const cand of normCandidates) {
      const candCompact = cand.replace(/\s+/g, '');
      if (cand === ent.normName || (candCompact.length >= 5 && candCompact === entCompact)) {
        score = Math.max(score, 1.0);
        continue;
      }
      const candTokens = tokenizeMatchName(cand);
      if (candTokens.length === 0 || entTokens.length === 0) continue;
      const entSet = new Set(entTokens);
      let shared = 0;
      for (const tok of candTokens) {
        if (entSet.has(tok)) shared += 1;
      }
      if (candCompact.length >= 8 && entCompact.includes(candCompact)) {
        score = Math.max(score, 0.8);
      }
      if (shared === 0) continue;
      const dice = (2 * shared) / (candTokens.length + entTokens.length);
      if (shared >= 2 && dice >= 0.72) {
        score = Math.max(score, dice);
      } else if (shared === 1 && candTokens.length === 1 && entTokens.length === 1 && candTokens[0].length >= 6) {
        score = Math.max(score, 0.9);
      }
    }

    if (score > bestScore || (score > 0 && score === bestScore && ent.servers > (best ? best.servers : -1))) {
      bestScore = score;
      best = ent;
    }
  }

  return bestScore >= 0.72 ? best : null;
}

function parseVersionTuple(raw) {
  const s = String(raw || '').trim().replace(/^v/i, '');
  const m = /^(\d+(?:\.\d+){1,3})(?:([a-z])(\d*))?$/i.exec(s);
  if (!m) return null;
  const nums = m[1].split('.').map((n) => Number(n));
  if (nums.some((n) => !Number.isFinite(n) || n > 99999)) return null;
  const letter = m[2] ? m[2].toLowerCase().charCodeAt(0) - 96 : 0;
  const letterNum = m[3] ? Number(m[3]) : 0;
  return { raw: s, nums, letter, letterNum };
}

function compareVersions(a, b) {
  const pa = parseVersionTuple(a);
  const pb = parseVersionTuple(b);
  if (!pa || !pb) return null;
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i += 1) {
    const na = pa.nums[i] || 0;
    const nb = pb.nums[i] || 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  if (pa.letter !== pb.letter) return pa.letter > pb.letter ? 1 : -1;
  if (pa.letterNum !== pb.letterNum) return pa.letterNum > pb.letterNum ? 1 : -1;
  return 0;
}

function parseNewstatsAddonVersionsHtml(html) {
  const rows = [];
  const trRe = /<tr[^>]*>\s*<td[^>]*>([^<]+)<\/td>\s*<td[^>]*>([^<]+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<\/tr>/gi;
  let m;
  while ((m = trRe.exec(html)) !== null) {
    const cvar = decodeHtmlEntities(m[1].trim());
    const value = decodeHtmlEntities(m[2].trim());
    const servers = Number(m[3]) || 0;
    if (!cvar || /^variable$/i.test(cvar) || servers <= 0) continue;
    const parsed = parseVersionTuple(value);
    if (!parsed) continue;
    rows.push({ cvar, version: parsed.raw, servers });
  }
  if (rows.length === 0) return null;
  const totalServers = rows.reduce((sum, r) => sum + r.servers, 0);
  const minServers = totalServers >= 10 ? 2 : 1;
  const eligible = rows.filter((r) => r.servers >= minServers);
  const pool = eligible.length > 0 ? eligible : rows;
  pool.sort((a, b) => {
    const cmp = compareVersions(b.version, a.version);
    if (cmp !== null && cmp !== 0) return cmp;
    return b.servers - a.servers;
  });
  const top = pool[0];
  return {
    latestVersion: top.version,
    cvarName: top.cvar,
    latestServers: top.servers,
    totalServers,
  };
}


function inferPluginInstallUrl(owner, repo, refOrSha, spPath) {
  const cleanSp = normalizePosix(spPath || '');
  const encOwner = encodeURIComponent(owner);
  const encRepo = encodeURIComponent(repo);
  const encRef = encodeURIComponent(refOrSha || 'main');
  if (!cleanSp) {
    return `https://github.com/${encOwner}/${encRepo}/tree/${encRef}`;
  }
  const lower = cleanSp.toLowerCase();
  let folder = '';
  const amIdx = lower.indexOf('/addons/sourcemod/scripting/');
  const scIdx = lower.indexOf('/scripting/');
  if (amIdx > 0) {
    folder = cleanSp.slice(0, amIdx);
  } else if (lower.startsWith('addons/sourcemod/scripting/')) {
    folder = '';
  } else if (scIdx > 0) {
    folder = cleanSp.slice(0, scIdx);
  } else if (lower.startsWith('scripting/')) {
    folder = '';
  } else {
    const dir = path.posix.dirname(cleanSp);
    if (dir && dir !== '.') {
      folder = dir;
    } else {
      const encFile = cleanSp.split('/').map(encodeURIComponent).join('/');
      return `https://github.com/${encOwner}/${encRepo}/blob/${encRef}/${encFile}`;
    }
  }
  if (!folder) {
    return `https://github.com/${encOwner}/${encRepo}/tree/${encRef}`;
  }
  const encFolder = folder.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${encOwner}/${encRepo}/tree/${encRef}/${encFolder}`;
}


const GITHUB_RESERVED_OWNERS = new Set([
  'settings', 'explore', 'topics', 'trending', 'collections', 'events',
  'sponsors', 'marketplace', 'features', 'pricing', 'login', 'signup',
  'search', 'notifications', 'pulls', 'issues', 'about', 'security',
  'enterprise', 'team', 'orgs', 'organizations', 'users',
]);
const AUTHOR_REPOS_TTL_MS = 15 * 60 * 1000;

function parseSourceRepoUrl(rawUrl) {
  const u = assertAllowedUrl(rawUrl);
  const host = u.hostname.toLowerCase();
  if (host !== 'github.com') {
    throw new PanelError('更新來源庫目前僅支援 GitHub 專案或作者主頁網址。', 'SOURCE_REPO_URL', 400);
  }
  const segs = u.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
  if (segs.length === 1) {
    const owner = segs[0];
    if (!owner || GITHUB_RESERVED_OWNERS.has(owner.toLowerCase()) || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) {
      throw new PanelError('無效的 GitHub 作者帳號網址。', 'SOURCE_REPO_URL', 400);
    }
    return {
      kind: 'github_author',
      owner,
      url: `https://github.com/${owner}`,
    };
  }
  if (segs[0].toLowerCase() === 'orgs' && segs.length >= 2) {
    const owner = segs[1];
    if (!owner || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) {
      throw new PanelError('無效的 GitHub 組織網址。', 'SOURCE_REPO_URL', 400);
    }
    return {
      kind: 'github_author',
      owner,
      url: `https://github.com/${owner}`,
    };
  }
  const parsed = parseSourceUrl(rawUrl);
  if (parsed.kind !== 'github_repo' && parsed.kind !== 'github_tree') {
    throw new PanelError('更新來源庫請輸入 GitHub 專案、子資料夾或作者主頁網址（例如 https://github.com/owner 或 https://github.com/owner/repo）。', 'SOURCE_REPO_URL', 400);
  }
  return parsed;
}

function parseGitHubAuthorReposHtml(html, owner) {
  const repos = [];
  const seen = new Set();
  const safeOwner = String(owner || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`href="/${safeOwner}/([^"/?#]+)"[^>]*itemprop="name codeRepository"|itemprop="name codeRepository"[^>]*>\\s*([^<\\s]+)\\s*</a>`, 'gi');
  let m;
  while ((m = re.exec(html)) !== null) {
    const name = decodeHtmlEntities((m[1] || m[2] || '').trim());
    if (!name || name.includes('/')) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    repos.push(name);
  }
  let nextUrl = null;
  const nextRe = /<a\b[^>]*?(?:rel="next"[^>]*href="([^"]+)"|href="([^"]+)"[^>]*rel="next"|class="[^"]*\bnext_page\b[^"]*"[^>]*href="([^"]+)"|href="([^"]+)"[^>]*class="[^"]*\bnext_page\b[^"]*")/i;
  const nm = nextRe.exec(html);
  const rawNext = nm && (nm[1] || nm[2] || nm[3] || nm[4]);
  if (rawNext) {
    try {
      nextUrl = new URL(decodeHtmlEntities(rawNext), 'https://github.com/').toString();
    } catch {
      nextUrl = null;
    }
  }
  return { repos, nextUrl };
}

function matchAuthorRepoNamesForPlugin(repoNames, { pluginRel = '', myinfoName = '' } = {}) {
  if (!Array.isArray(repoNames) || repoNames.length === 0) return [];
  const stem = String(pluginRel || '').replace(/^.*\//, '').replace(/\.smx$/i, '');
  const rawCandidates = [stem, myinfoName].filter((v) => typeof v === 'string' && v.trim());
  const normCandidates = [...new Set(rawCandidates.map(normalizePluginMatchName).filter((s) => s.length >= 3))];
  if (normCandidates.length === 0) return [];

  const scored = [];
  for (const repoName of repoNames) {
    const normRepo = normalizePluginMatchName(repoName);
    if (!normRepo) continue;
    const repoCompact = normRepo.replace(/\s+/g, '');
    const repoTokens = tokenizeMatchName(normRepo);
    let score = 0;

    for (const cand of normCandidates) {
      const candCompact = cand.replace(/\s+/g, '');
      if (cand === normRepo || (candCompact.length >= 4 && candCompact === repoCompact)) {
        score = Math.max(score, 1.0);
        continue;
      }
      if (candCompact.length >= 6 && repoCompact.length >= 6) {
        if (repoCompact.includes(candCompact) || candCompact.includes(repoCompact)) {
          score = Math.max(score, 0.85);
        }
      }
      const candTokens = tokenizeMatchName(cand);
      if (candTokens.length === 0 || repoTokens.length === 0) continue;
      const repoSet = new Set(repoTokens);
      let shared = 0;
      for (const tok of candTokens) {
        if (repoSet.has(tok)) shared += 1;
      }
      if (shared === 0) continue;
      const dice = (2 * shared) / (candTokens.length + repoTokens.length);
      if (shared >= 2 && dice >= 0.65) {
        score = Math.max(score, dice);
      } else if (shared === 1 && candTokens.length === 1 && repoTokens.length === 1 && candTokens[0].length >= 5) {
        score = Math.max(score, 0.88);
      }
    }
    if (score >= 0.65) {
      scored.push({ repoName, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.repoName.length - b.repoName.length);
  return scored.slice(0, 2).map((x) => x.repoName);
}

function isCollectionRepoName(repoName) {
  return /(?:plugins?|pack|collection|left[-_]?4[-_]?fix|small[-_]?plugins|fixes|rework|stuff|addons|scripts)/i.test(String(repoName || ''));
}

function createPluginInstaller({ paths, compiler, plugins, pluginFiles, backups, rcon, audit, fetchImpl, now }) {
  const fetchFn = fetchImpl || global.fetch;
  const nowFn = now || (() => Date.now());
  const stagingRoot = path.join(paths.dataDir, 'plugin-install-staging');
  const sourcesFile = path.join(paths.dataDir, 'plugin-sources.json');
  const sourceReposFile = path.join(paths.dataDir, 'plugin-source-repos.json');
  const sourcesMutex = createMutex();
  const sessions = new Map();
  let newstatsIndexCache = { fetchedAt: 0, entries: null };
  const repoIndexCache = new Map();
  const authorReposCache = new Map();
  let sourcesData = null;
  let sourceReposData = null;

  async function loadSourcesStore() {
    if (sourcesData) return sourcesData;
    try {
      const raw = await fs.readFile(sourcesFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.sources && typeof parsed.sources === 'object') {
        sourcesData = {
          version: 1,
          sources: parsed.sources,
          catalogMatches: parsed.catalogMatches && typeof parsed.catalogMatches === 'object' ? parsed.catalogMatches : {},
          fileBaselines: parsed.fileBaselines && typeof parsed.fileBaselines === 'object' ? parsed.fileBaselines : {},
          acknowledged: parsed.acknowledged && typeof parsed.acknowledged === 'object' ? parsed.acknowledged : {},
          lastCheckedAt: parsed.lastCheckedAt || null,
        };
        return sourcesData;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Fall back to empty if unreadable
      }
    }
    sourcesData = { version: 1, sources: {}, catalogMatches: {}, fileBaselines: {}, acknowledged: {}, lastCheckedAt: null };
    return sourcesData;
  }

  async function saveSourcesStore() {
    const store = await loadSourcesStore();
    await atomicWrite(sourcesFile, `${JSON.stringify(store, null, 2)}\n`);
  }

  async function loadSourceReposStore() {
    if (sourceReposData) return sourceReposData;
    try {
      const raw = await fs.readFile(sourceReposFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.repos)) {
        sourceReposData = { version: 1, repos: parsed.repos };
        return sourceReposData;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Fall back to empty if unreadable
      }
    }
    sourceReposData = { version: 1, repos: [] };
    return sourceReposData;
  }

  async function saveSourceReposStore() {
    const store = await loadSourceReposStore();
    await atomicWrite(sourceReposFile, `${JSON.stringify(store, null, 2)}\n`);
  }

  function normalizeLinkUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (/^http:\/\/(github\.com|forums\.alliedmods\.net)\//i.test(trimmed)) {
      return trimmed.replace(/^http:\/\//i, 'https://');
    }
    return trimmed;
  }

  async function probeGitHubReleaseRedirect(owner, repo) {
    const latestUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
    assertAllowedUrl(latestUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const resp = await fetchFn(latestUrl, {
        headers: { 'user-agent': USER_AGENT },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('location') : null;
        if (loc) {
          const m = /\/releases\/tag\/([^/?#]+)/i.exec(loc);
          if (m && m[1]) {
            const tag = decodeURIComponent(m[1]);
            return { fingerprint: `tag:${tag}`, remoteLabel: tag, remoteDate: null };
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  async function probeGitHubCommitAtom(owner, repo, ref, pathFilter) {
    const cleanPath = normalizePosix(pathFilter || '');
    const encodedPath = cleanPath ? cleanPath.split('/').map(encodeURIComponent).join('/') : '';
    let atomUrl;
    if (ref && encodedPath) {
      atomUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/${encodedPath}.atom`;
    } else if (ref) {
      atomUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}.atom`;
    } else {
      atomUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits.atom`;
    }
    const { buf } = await safeFetchBuffer(atomUrl, { accept: 'application/atom+xml, application/xml, text/xml', maxBytes: 1024 * 1024 });
    const xml = buf.toString('utf8');
    const entryMatch = /<entry\b[^>]*>([\s\S]*?)<\/entry>/i.exec(xml);
    const scope = entryMatch ? entryMatch[1] : xml;
    const shaMatch = /Grit::Commit\/([0-9a-f]{40})/i.exec(scope);
    if (!shaMatch) return null;
    const sha = shaMatch[1].toLowerCase();
    const updMatch = /<updated>([^<]+)<\/updated>/i.exec(scope);
    const dateStr = updMatch ? updMatch[1].trim() : null;
    const remoteDate = dateStr ? Date.parse(dateStr) : null;
    const shortDate = dateStr ? dateStr.slice(0, 10) : '';
    const branchMatch = /href="https:\/\/github\.com\/[^/]+\/[^/]+\/commits\/([^"/?#]+)"/i.exec(xml);
    return {
      sha,
      detectedRef: ref || (branchMatch ? decodeURIComponent(branchMatch[1]) : ''),
      fingerprint: `sha:${sha}`,
      remoteLabel: shortDate ? `${sha.slice(0, 7)} (${shortDate})` : sha.slice(0, 7),
      remoteDate: Number.isFinite(remoteDate) ? remoteDate : null,
    };
  }

  async function getNewstatsL4d2Index() {
    const now = nowFn();
    if (newstatsIndexCache.entries && (now - newstatsIndexCache.fetchedAt) < NEWSTATS_INDEX_TTL_MS) {
      return newstatsIndexCache.entries;
    }
    const url = `https://www.sourcemod.net/newstats.php?mod_id=${NEWSTATS_L4D2_MOD_ID}`;
    const { buf } = await safeFetchBuffer(url, { maxBytes: 4 * 1024 * 1024 });
    const entries = parseNewstatsIndexHtml(buf.toString('utf8'));
    newstatsIndexCache = { fetchedAt: now, entries };
    return entries;
  }

  async function readLocalPluginMyInfo(localItem) {
    if (localItem && localItem.myinfo) return localItem.myinfo;
    if (!localItem || !localItem.sourceRel) return null;
    try {
      const abs = path.resolve(paths.scripting, ...String(localItem.sourceRel).split('/'));
      if (!isInside(paths.scripting, abs)) return null;
      const text = await fs.readFile(abs, 'utf8');
      return parseMyInfo(text);
    } catch {
      return null;
    }
  }

  async function probeNewstatsForPlugin({ parsed, localItem, rec, localMyInfo }) {
    const entries = await getNewstatsL4d2Index();
    const matched = matchNewstatsAddon(entries, {
      postId: parsed && parsed.postId,
      threadId: parsed && parsed.threadId,
      pluginRel: (rec && rec.plugin) || (localItem && localItem.binaryName) || '',
      myinfoName: (localMyInfo && localMyInfo.name) || (rec && rec.installedName) || '',
      title: (rec && rec.title) || '',
    });
    if (!matched) return null;
    const detailUrl = `https://www.sourcemod.net/newstats.php?mod_id=${NEWSTATS_L4D2_MOD_ID}&addon_id=${encodeURIComponent(matched.addonId)}`;
    const { buf } = await safeFetchBuffer(detailUrl, { maxBytes: 2 * 1024 * 1024 });
    const verInfo = parseNewstatsAddonVersionsHtml(buf.toString('utf8'));
    if (!verInfo || !verInfo.latestVersion) return null;
    return {
      fingerprint: `newstats:${matched.addonId}:${verInfo.latestVersion}`,
      remoteVersion: verInfo.latestVersion,
      remoteLabel: `v${verInfo.latestVersion}（newstats：${matched.name}）`,
      remoteDate: null,
      viaNewstats: true,
      newstatsAddonId: matched.addonId,
    };
  }

  async function probeRemoteSource(parsed, { localItem = null, rec = null, localMyInfo = null } = {}) {
    if (parsed.kind === 'github_release') {
      if (!parsed.tag) {
        try {
          const viaRedirect = await probeGitHubReleaseRedirect(parsed.owner, parsed.repo);
          if (viaRedirect) return viaRedirect;
        } catch {
          // Fall back to GitHub API
        }
      }
      const apiUrl = parsed.tag
        ? `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/tags/${encodeURIComponent(parsed.tag)}`
        : `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/latest`;
      const rel = await safeFetchJson(apiUrl);
      const tag = rel && rel.tag_name ? String(rel.tag_name) : '';
      if (!tag) throw new PanelError('GitHub Release 未包含版本標籤。', 'CHECK_REMOTE', 502);
      const remoteDate = rel.published_at ? Date.parse(rel.published_at) : null;
      return {
        fingerprint: `tag:${tag}`,
        remoteLabel: tag,
        remoteDate: Number.isFinite(remoteDate) ? remoteDate : null,
      };
    }

    if (parsed.kind === 'github_repo' || parsed.kind === 'github_tree' || parsed.kind === 'github_blob' || parsed.kind === 'github_raw') {
      const pathFilter = parsed.subpath || parsed.filePath || '';
      try {
        const viaAtom = await probeGitHubCommitAtom(parsed.owner, parsed.repo, parsed.ref, pathFilter);
        if (viaAtom) return viaAtom;
      } catch {
        // Fall back to GitHub API
      }
      const qs = new URLSearchParams({ per_page: '1' });
      if (parsed.ref) qs.set('sha', parsed.ref);
      if (pathFilter) qs.set('path', pathFilter);
      const apiUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits?${qs.toString()}`;
      const commits = await safeFetchJson(apiUrl);
      const top = Array.isArray(commits) ? commits[0] : null;
      if (!top || !top.sha) throw new PanelError('找不到對應的 GitHub 提交紀錄。', 'CHECK_REMOTE', 502);
      const sha = String(top.sha);
      const dateStr = (top.commit && ((top.commit.committer && top.commit.committer.date) || (top.commit.author && top.commit.author.date))) || null;
      const remoteDate = dateStr ? Date.parse(dateStr) : null;
      const shortDate = dateStr ? dateStr.slice(0, 10) : '';
      return {
        fingerprint: `sha:${sha}`,
        remoteLabel: shortDate ? `${sha.slice(0, 7)} (${shortDate})` : sha.slice(0, 7),
        remoteDate: Number.isFinite(remoteDate) ? remoteDate : null,
      };
    }

    if (parsed.kind === 'alliedmodders') {
      try {
        const { buf } = await safeFetchBuffer(parsed.url, { maxBytes: 4 * 1024 * 1024 });
        const info = parseAlliedModdersHtml(buf.toString('utf8'), { postId: parsed.postId });
        if (info.attachments.length === 0) {
          throw new PanelError('AlliedModders 貼文未找到附件。', 'CHECK_REMOTE', 404);
        }
        const fp = `att:${info.attachments.map((a) => `${a.id}:${a.d || a.name}`).sort().join(',')}`;
        const maxD = info.attachments.reduce((acc, a) => {
          const n = Number(a.d);
          return Number.isFinite(n) && n > acc ? n : acc;
        }, 0);
        return {
          fingerprint: fp,
          remoteLabel: `${info.attachments.length} 個附件`,
          remoteDate: maxD > 0 ? maxD * 1000 : null,
        };
      } catch (err) {
        if (err && (err.code === 'CLOUDFLARE_BLOCKED' || err.code === 'INSTALL_FETCH')) {
          try {
            const viaStats = await probeNewstatsForPlugin({ parsed, localItem, rec, localMyInfo });
            if (viaStats) return viaStats;
          } catch {
            // Fall through to clear error message
          }
          if (err.code === 'CLOUDFLARE_BLOCKED') {
            throw new PanelError('AlliedModders 受 Cloudflare 防護阻擋，且在 sourcemod.net/newstats.php 找不到對應插件紀錄。', 'CLOUDFLARE_BLOCKED', 502);
          }
        }
        throw err;
      }
    }

    throw new PanelError('不支援的更新來源類型。', 'CHECK_REMOTE', 400);
  }

  async function safeFetchBuffer(rawUrl, { accept, maxBytes = MAX_DOWNLOAD_BYTES, maxRedirects = 5 } = {}) {
    let current = rawUrl;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      assertAllowedUrl(current);
      const headers = { 'user-agent': USER_AGENT };
      if (accept) headers.accept = accept;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let resp;
      try {
        resp = await fetchFn(current, { headers, redirect: 'manual', signal: controller.signal });
      } catch (err) {
        clearTimeout(timer);
        throw new PanelError(`無法連線至來源（${err.message || '網路錯誤'}）。`, 'INSTALL_FETCH', 502);
      }
      clearTimeout(timer);
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('location') : null;
        if (!loc) throw new PanelError('來源重導向缺少目標網址。', 'INSTALL_FETCH', 502);
        current = new URL(loc, current).toString();
        continue;
      }
      if (!resp.ok) {
        const cfMitigated = resp.headers && typeof resp.headers.get === 'function' ? (resp.headers.get('cf-mitigated') || '') : '';
        const srvHeader = resp.headers && typeof resp.headers.get === 'function' ? (resp.headers.get('server') || '') : '';
        const hostNow = new URL(current).hostname.toLowerCase();
        if (resp.status === 403 && (/challenge/i.test(cfMitigated) || (hostNow === 'forums.alliedmods.net' && /cloudflare/i.test(srvHeader)))) {
          throw new PanelError('AlliedModders 目前啟用 Cloudflare 防護，面板無法自動抓取頁面。請開啟頁面下載附件後，直接拖放上傳。', 'CLOUDFLARE_BLOCKED', 502);
        }
        throw new PanelError(`來源伺服器回應失敗（HTTP ${resp.status}）。`, 'INSTALL_FETCH', 502);
      }
      const lenHeader = resp.headers && typeof resp.headers.get === 'function' ? Number(resp.headers.get('content-length')) : 0;
      if (lenHeader > maxBytes) {
        throw new PanelError('來源檔案過大，已拒絕下載。', 'INSTALL_SIZE', 413);
      }
      let buf;
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        const chunks = [];
        let received = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.byteLength;
            if (received > maxBytes) {
              reader.cancel().catch(() => {});
              throw new PanelError('來源檔案過大（超過 25 MB），若為大型合集專案請貼上單一插件的子資料夾網址。', 'INSTALL_SIZE', 413);
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          reader.releaseLock();
        }
        buf = Buffer.concat(chunks);
      } else {
        const arr = await resp.arrayBuffer();
        buf = Buffer.from(arr);
        if (buf.length > maxBytes) {
          throw new PanelError('來源檔案過大（超過 25 MB），若為大型合集專案請貼上單一插件的子資料夾網址。', 'INSTALL_SIZE', 413);
        }
      }
      return { buf, finalUrl: current, contentType: resp.headers && resp.headers.get ? (resp.headers.get('content-type') || '') : '' };
    }
    throw new PanelError('來源重導向次數過多。', 'INSTALL_FETCH', 502);
  }

  async function safeFetchJson(rawUrl) {
    const { buf } = await safeFetchBuffer(rawUrl, { accept: 'application/vnd.github+json', maxBytes: 4 * 1024 * 1024 });
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      throw new PanelError('來源回傳的 JSON 格式不正確。', 'INSTALL_FETCH', 502);
    }
  }

  async function extractZipToRawFiles(zipBuf, { stripTopDir = false, subpath = '' } = {}) {
    const tmpDir = path.join(stagingRoot, `unzip-${crypto.randomBytes(6).toString('hex')}`);
    try {
      const relList = await extractZipSafe(zipBuf, tmpDir);
      const topPrefixes = new Set(relList.map((r) => r.split('/')[0]));
      const shouldStripTop = stripTopDir || (topPrefixes.size === 1 && relList.every((r) => r.includes('/')));
      const cleanSub = normalizePosix(subpath);
      const rawFiles = [];
      for (const rel of relList) {
        let mapped = rel;
        if (shouldStripTop) {
          const idx = mapped.indexOf('/');
          mapped = idx >= 0 ? mapped.slice(idx + 1) : mapped;
        }
        if (cleanSub) {
          const lowerMapped = mapped.toLowerCase();
          const lowerSub = `${cleanSub.toLowerCase()}/`;
          if (lowerMapped === cleanSub.toLowerCase()) {
            mapped = path.posix.basename(mapped);
          } else if (lowerMapped.startsWith(lowerSub)) {
            mapped = mapped.slice(lowerSub.length);
          } else {
            continue;
          }
        }
        if (!mapped) continue;
        const abs = path.join(tmpDir, ...rel.split('/'));
        const buf = await fs.readFile(abs);
        rawFiles.push({
          sourceRel: mapped,
          buf,
          text: isTextBuffer(buf) ? buf.toString('utf8') : null,
        });
      }
      return rawFiles;
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function listGitHubDirEntries(owner, repo, ref, dirPath) {
    const encodedPath = dirPath.split('/').map(encodeURIComponent).join('/');
    // Prefer github.com web tree JSON first (no 60 req/hr unauthenticated api.github.com rate limit)
    const webUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tree/${encodeURIComponent(ref)}/${encodedPath}`;
    try {
      const { buf } = await safeFetchBuffer(webUrl, { accept: 'application/json', maxBytes: 4 * 1024 * 1024 });
      const data = JSON.parse(buf.toString('utf8'));
      const webItems = (data && data.payload && data.payload.codeViewTreeRoute && data.payload.codeViewTreeRoute.tree && data.payload.codeViewTreeRoute.tree.items)
        || (data && data.payload && data.payload.tree && data.payload.tree.items)
        || null;
      if (Array.isArray(webItems)) {
        return webItems
          .filter((it) => it && typeof it.path === 'string')
          .map((it) => ({
            type: it.contentType === 'directory' ? 'dir' : 'file',
            path: it.path,
            download_url: null,
          }));
      }
    } catch {
      // Fall back to api.github.com/contents
    }
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`;
    const entries = await safeFetchJson(apiUrl);
    return Array.isArray(entries) ? entries : [entries];
  }

  async function fetchGitHubSubtree(owner, repo, ref, subpath) {
    const cleanRoot = normalizePosix(subpath);
    const rawFiles = [];
    const queue = [cleanRoot];
    const SKIP_SUBDIRS = new Set(['image', 'images', 'img', 'screenshots', 'preview', 'previews', '.git', '.github']);
    let apiCalls = 0;
    const MAX_API_CALLS = 30;
    const MAX_SUBTREE_FILES = 120;

    while (queue.length > 0) {
      const dirPath = queue.shift();
      apiCalls += 1;
      if (apiCalls > MAX_API_CALLS) {
        throw new PanelError('此 GitHub 子資料夾層級過深或檔案過多。', 'INSTALL_SIZE', 400);
      }
      const list = await listGitHubDirEntries(owner, repo, ref, dirPath);
      for (const ent of list) {
        if (!ent || !ent.path) continue;
        const relUnderRoot = ent.path.toLowerCase().startsWith(`${cleanRoot.toLowerCase()}/`)
          ? ent.path.slice(cleanRoot.length + 1)
          : path.posix.basename(ent.path);
        if (ent.type === 'dir') {
          const baseLower = path.posix.basename(ent.path).toLowerCase();
          if (SKIP_SUBDIRS.has(baseLower)) continue;
          queue.push(normalizePosix(ent.path));
          continue;
        }
        if (ent.type !== 'file') continue;
        if (rawFiles.length >= MAX_SUBTREE_FILES) break;
        if (isJunkFile(relUnderRoot)) continue;
        const ext = path.posix.extname(relUnderRoot).toLowerCase();
        if (BLOCKED_EXTS.has(ext)) continue;
        if (ext === '.smx') {
          rawFiles.push({ sourceRel: relUnderRoot, buf: Buffer.alloc(0), text: null });
          continue;
        }
        const dlUrl = ent.download_url || `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}/${ent.path.split('/').map(encodeURIComponent).join('/')}`;
        const { buf } = await safeFetchBuffer(dlUrl, { maxBytes: 5 * 1024 * 1024 });
        rawFiles.push({
          sourceRel: relUnderRoot,
          buf,
          text: isTextBuffer(buf) ? buf.toString('utf8') : null,
        });
      }
    }
    return rawFiles;
  }

  async function fetchFromSource(parsed) {
    if (parsed.kind === 'github_raw' || parsed.kind === 'github_blob') {
      const rawUrl = parsed.kind === 'github_raw'
        ? parsed.url
        : `https://raw.githubusercontent.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/${encodeURIComponent(parsed.ref)}/${parsed.filePath.split('/').map(encodeURIComponent).join('/')}`;
      const { buf } = await safeFetchBuffer(rawUrl);
      const base = path.posix.basename(parsed.filePath);
      const rawFiles = /\.zip$/i.test(base)
        ? await extractZipToRawFiles(buf)
        : [{ sourceRel: base, buf, text: isTextBuffer(buf) ? buf.toString('utf8') : null }];
      return {
        sourceTitle: `${parsed.owner}/${parsed.repo} — ${base}`,
        sourceMeta: { kind: parsed.kind, url: parsed.url, owner: parsed.owner, repo: parsed.repo, ref: parsed.ref },
        githubLinks: [],
        rawFiles,
      };
    }

    if (parsed.kind === 'github_release') {
      const apiUrl = parsed.tag
        ? `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/tags/${encodeURIComponent(parsed.tag)}`
        : `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/latest`;
      const rel = await safeFetchJson(apiUrl);
      const zipAsset = Array.isArray(rel.assets)
        ? rel.assets.find((a) => a && typeof a.name === 'string' && /\.zip$/i.test(a.name) && a.browser_download_url)
        : null;
      const downloadUrl = zipAsset ? zipAsset.browser_download_url : rel.zipball_url;
      if (!downloadUrl) throw new PanelError('此 GitHub Release 沒有可下載的檔案。', 'INSTALL_FETCH', 404);
      const { buf } = await safeFetchBuffer(downloadUrl);
      const rawFiles = await extractZipToRawFiles(buf, { stripTopDir: !zipAsset });
      return {
        sourceTitle: `${parsed.owner}/${parsed.repo} ${rel.tag_name || ''}`.trim(),
        sourceMeta: {
          kind: 'github_release',
          url: parsed.url,
          owner: parsed.owner,
          repo: parsed.repo,
          tag: rel.tag_name || null,
          fingerprint: rel.tag_name ? `tag:${rel.tag_name}` : null,
          remoteLabel: rel.tag_name || null,
        },
        githubLinks: [],
        rawFiles,
      };
    }

    if (parsed.kind === 'github_repo' || parsed.kind === 'github_tree') {
      let ref = parsed.ref;
      if (!ref) {
        const repoInfo = await safeFetchJson(`https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`);
        ref = repoInfo.default_branch || 'main';
      }
      let rawFiles = null;
      if (parsed.subpath) {
        try {
          rawFiles = await fetchGitHubSubtree(parsed.owner, parsed.repo, ref, parsed.subpath);
        } catch (err) {
          // Only fall back to repo zipball if Contents API is unavailable/rate-limited
          if (!err || (err.code !== 'INSTALL_FETCH')) throw err;
          rawFiles = null;
        }
      }
      if (!rawFiles) {
        const zipUrl = `https://codeload.github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/zip/${encodeURIComponent(ref)}`;
        const { buf } = await safeFetchBuffer(zipUrl);
        rawFiles = await extractZipToRawFiles(buf, { stripTopDir: true, subpath: parsed.subpath || '' });
      }
      if (rawFiles.length === 0) {
        throw new PanelError('在指定的 GitHub 路徑下找不到任何檔案，請確認分支與資料夾路徑。', 'INSTALL_EMPTY', 404);
      }
      return {
        sourceTitle: `${parsed.owner}/${parsed.repo}${parsed.subpath ? ` / ${parsed.subpath}` : ''}`,
        sourceMeta: { kind: parsed.kind, url: parsed.url, owner: parsed.owner, repo: parsed.repo, ref, subpath: parsed.subpath || '' },
        githubLinks: [],
        rawFiles,
      };
    }

    if (parsed.kind === 'alliedmodders') {
      const { buf } = await safeFetchBuffer(parsed.url, { maxBytes: 4 * 1024 * 1024 });
      const html = buf.toString('utf8');
      const info = parseAlliedModdersHtml(html, { postId: parsed.postId });
      if (info.attachments.length === 0) {
        const hint = info.githubLinks.length > 0
          ? `此主題未找到附件，但內文包含 GitHub 連結：${info.githubLinks[0]}`
          : '此 AlliedModders 貼文未找到可下載的附件（僅提供 Get Plugin 或檔案托管於外部空間）。';
        const err = new PanelError(hint, 'INSTALL_NO_ATTACHMENTS', 404);
        err.details = { githubLinks: info.githubLinks };
        throw err;
      }
      const rawFiles = [];
      for (const att of info.attachments) {
        const downloaded = await safeFetchBuffer(att.url);
        if (/\.zip$/i.test(att.name)) {
          const unpacked = await extractZipToRawFiles(downloaded.buf);
          rawFiles.push(...unpacked);
        } else {
          rawFiles.push({
            sourceRel: att.name,
            buf: downloaded.buf,
            text: isTextBuffer(downloaded.buf) ? downloaded.buf.toString('utf8') : null,
          });
        }
      }
      const amFp = `att:${info.attachments.map((a) => `${a.id}:${a.d || a.name}`).sort().join(',')}`;
      return {
        sourceTitle: info.title || `AlliedModders #${parsed.threadId || parsed.postId}`,
        sourceMeta: {
          kind: 'alliedmodders',
          url: parsed.url,
          threadId: parsed.threadId,
          postId: parsed.postId,
          fingerprint: amFp,
          remoteLabel: `${info.attachments.length} 個附件`,
        },
        githubLinks: info.githubLinks,
        rawFiles,
      };
    }

    throw new PanelError('不支援的來源類型。', 'INSTALL_URL', 400);
  }

  async function readExistingTarget(targetRel) {
    if (!targetRel) return null;
    const abs = path.resolve(paths.gameDir, ...targetRel.split('/'));
    if (!isInside(paths.gameDir, abs)) return null;
    try {
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const buf = await fs.readFile(abs);
      return { abs, buf, text: isTextBuffer(buf) ? buf.toString('utf8') : null, hash: sha256(buf) };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async function buildSessionItems(rawFiles) {
    const srcStore = await loadSourcesStore();
    const baselines = (srcStore && srcStore.fileBaselines) || {};
    const spFiles = rawFiles.filter((f) => /\.sp$/i.test(f.sourceRel));
    const refs = extractSpReferences(spFiles);
    const items = [];
    for (let i = 0; i < rawFiles.length; i += 1) {
      const f = rawFiles[i];
      const cls = classifySingleFile(f, refs);
      const id = `f${i + 1}`;
      const newHash = sha256(f.buf);
      let status = 'new';
      let defaultSelected = false;
      let hasDiff = false;
      let existingText = null;

      if (cls.category === 'ignored') {
        status = 'ignored';
        defaultSelected = false;
      } else if (!cls.targetRel || cls.needsTarget) {
        status = 'needs_target';
        defaultSelected = false;
      } else {
        const existing = await readExistingTarget(cls.targetRel);
        if (!existing) {
          status = 'new';
          defaultSelected = true;
        } else if (existing.hash === newHash || (f.text != null && existing.text != null && normalizeDiffText(existing.text) === normalizeDiffText(f.text))) {
          status = 'identical';
          defaultSelected = false;
        } else {
          status = 'overwrite';
          const isProtected = USER_PROTECTED_PREFIXES.some((p) => cls.targetRel.toLowerCase().startsWith(p));
          defaultSelected = !isProtected;
          hasDiff = Boolean(f.text != null && existing.text != null);
          existingText = existing.text;
        }
      }

      let locallyModified = false;
      if (status === 'overwrite' && cls.category === 'sp' && cls.targetRel && existingText != null) {
        const baseHash = baselines[cls.targetRel.toLowerCase()];
        if (baseHash && normalizedTextHash(existingText) !== baseHash) {
          locallyModified = true;
        }
      }

      const myinfo = cls.category === 'sp' && f.text ? parseMyInfo(f.text) : null;
      items.push({
        locallyModified,
        id,
        sourceRel: normalizePosix(f.sourceRel),
        baseName: path.posix.basename(normalizePosix(f.sourceRel)),
        category: cls.category,
        targetRel: cls.targetRel,
        reason: cls.reason,
        status,
        selected: defaultSelected,
        size: f.buf.length,
        isText: f.text != null,
        hasDiff,
        myinfo: myinfo ? { name: myinfo.name, author: myinfo.author, version: myinfo.version, url: myinfo.url } : null,
        buf: f.buf,
        text: f.text,
        existingText,
      });
    }
    return items;
  }

  async function findLiveInclude(incName) {
    const candidates = [
      path.resolve(paths.includes, `${incName}.inc`),
      path.resolve(paths.scripting, `${incName}.inc`),
      path.resolve(paths.scripting, incName),
    ];
    for (const abs of candidates) {
      if (!isInside(paths.gameDir, abs)) continue;
      try {
        const st = await fs.lstat(abs);
        if (!st.isSymbolicLink() && st.isFile()) {
          const text = await fs.readFile(abs, 'utf8');
          return { abs, text };
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    return null;
  }

  async function checkPluginRuntimeStatus(smxName, selectedSpNames) {
    const baseLower = path.posix.basename(smxName).toLowerCase();
    if (selectedSpNames.has(baseLower.replace(/\.smx$/i, ''))) {
      return { installed: true, enabled: true, bundled: true };
    }
    const list = await plugins.list();
    for (const item of list.items || []) {
      const b = path.posix.basename(item.binaryName).toLowerCase();
      if (b === baseLower) {
        return { installed: true, enabled: item.where === 'enabled', bundled: false };
      }
    }
    return { installed: false, enabled: false, bundled: false };
  }

  async function analyzeDependencies(items) {
    const selectedSps = items.filter((it) => it.selected && it.category === 'sp' && it.targetRel);
    const selectedSpBases = new Set(selectedSps.map((it) => it.baseName.replace(/\.sp$/i, '').toLowerCase()));
    const stagedIncs = new Map();
    for (const it of items) {
      if (it.selected && it.category === 'inc' && it.targetRel) {
        const relUnderInc = it.targetRel.replace(/^addons\/sourcemod\/scripting\/include\//i, '').replace(/\.inc$/i, '').toLowerCase();
        stagedIncs.set(relUnderInc, it);
        stagedIncs.set(it.baseName.replace(/\.inc$/i, '').toLowerCase(), it);
      }
    }

    const seen = new Map();
    for (const sp of selectedSps) {
      const parsed = parseSpIncludes(sp.text || '');
      const entries = [
        ...parsed.required.map((e) => ({ ...e, required: true })),
        ...parsed.optional.map((e) => ({ ...e, required: false })),
      ];
      for (const entry of entries) {
        const normKey = entry.name.toLowerCase();
        const incReq = entry.incRequired !== false;
        const rtReq = entry.runtimeRequired !== false;
        if (seen.has(normKey)) {
          if (entry.required) seen.get(normKey).required = true;
          continue;
        }
        const stagedHit = stagedIncs.get(normKey);
        const liveHit = stagedHit ? null : await findLiveInclude(entry.name);
        const incText = stagedHit ? stagedHit.text : (liveHit ? liveHit.text : null);

        if (!incText) {
          seen.set(normKey, {
            name: entry.name,
            required: entry.required,
            optionalReason: entry.optionalReason || null,
            status: incReq ? 'missing_inc' : 'optional_missing',
            source: null,
            runtimePlugin: null,
            message: !incReq
              ? `${entry.name} 為可選依賴（#tryinclude），未安裝不影響編譯與執行`
              : (entry.optionalReason === 'undef_require_plugin'
                ? `缺少編譯用標頭檔 ${entry.name}.inc（來源標記為 #undef REQUIRE_PLUGIN 可選執行期依賴，編譯仍需此 .inc，執行期不需安裝對應插件）`
                : `缺少必要標頭檔 ${entry.name}.inc（若此依賴本身為插件，請先導入該依賴插件與其 .sp/.smx）`),
          });
          continue;
        }

        const sharedSmx = extractSharedPluginFile(incText);
        if (sharedSmx) {
          const rt = await checkPluginRuntimeStatus(sharedSmx, selectedSpBases);
          if (!rt.installed || !rt.enabled) {
            const reasonTag = entry.optionalReason === 'tryinclude' ? '#tryinclude' : '#undef REQUIRE_PLUGIN';
            seen.set(normKey, {
              name: entry.name,
              required: rtReq,
              optionalReason: entry.optionalReason || null,
              status: rtReq ? 'missing_runtime_plugin' : 'optional_missing_runtime',
              source: stagedHit ? 'staged' : 'local',
              runtimePlugin: sharedSmx,
              message: !rtReq
                ? `${entry.name} 為可選依賴（${reasonTag}，非必要），執行期插件 ${sharedSmx} ${rt.installed ? '目前已停用' : '尚未安裝'}，可略過`
                : (rt.installed
                  ? `${entry.name}.inc 需要執行期插件 ${sharedSmx}（目前已停用），建議先啟用或更新該依賴插件`
                  : `${entry.name}.inc 需要執行期插件 ${sharedSmx}，但伺服器尚未安裝，建議先導入該依賴插件`),
            });
            continue;
          }
        }

        seen.set(normKey, {
          name: entry.name,
          required: entry.required,
          optionalReason: entry.optionalReason || null,
          status: 'ok',
          source: stagedHit ? 'staged' : 'local',
          runtimePlugin: sharedSmx || null,
          message: stagedHit ? '本次來源已附帶' : '本機已安裝',
        });
      }
    }

    const list = [...seen.values()];
    return {
      items: list,
      missingInc: list.filter((d) => d.status === 'missing_inc'),
      missingRuntime: list.filter((d) => d.status === 'missing_runtime_plugin'),
    };
  }

  async function analyzeIncImpact(items) {
    const changedIncs = [];
    for (const it of items) {
      if (!it.selected || it.category !== 'inc' || it.status !== 'overwrite' || !it.targetRel) continue;
      const diffInfo = classifyIncDiff(it.existingText || '', it.text || '');
      if (!diffInfo.changed) continue;
      const incName = it.targetRel
        .replace(/^addons\/sourcemod\/scripting\/include\//i, '')
        .replace(/\.inc$/i, '')
        .toLowerCase();
      changedIncs.push({ incName, baseName: it.baseName, reasons: diffInfo.reasons });
    }
    if (changedIncs.length === 0) return { changedIncs: [], affectedPlugins: [] };

    const changedSet = new Set(changedIncs.map((c) => c.incName));
    // Also check 1-level transitive includes in addons/sourcemod/scripting/include/
    const transitiveMap = new Map();
    try {
      const incDirEntries = await fs.readdir(paths.includes, { withFileTypes: true });
      for (const ent of incDirEntries) {
        if (!ent.isFile() || !/\.inc$/i.test(ent.name)) continue;
        const name = ent.name.replace(/\.inc$/i, '').toLowerCase();
        if (changedSet.has(name)) continue;
        const abs = path.join(paths.includes, ent.name);
        const text = await fs.readFile(abs, 'utf8').catch(() => '');
        const parsed = parseSpIncludes(text);
        const hits = [...parsed.required, ...parsed.optional]
          .map((e) => e.name.toLowerCase())
          .filter((n) => changedSet.has(n));
        if (hits.length > 0) transitiveMap.set(name, hits);
      }
    } catch {
      // Ignore if include dir cannot be read
    }

    const selectedSpTargets = new Set(
      items.filter((it) => it.selected && it.category === 'sp' && it.targetRel).map((it) => it.targetRel.toLowerCase()),
    );
    const list = await plugins.list();
    const affectedPlugins = [];

    for (const p of list.items || []) {
      if (!p.sourceRel) continue;
      const fullSpRel = `addons/sourcemod/scripting/${p.sourceRel}`.toLowerCase();
      if (selectedSpTargets.has(fullSpRel)) continue;
      const spAbs = path.resolve(paths.scripting, ...p.sourceRel.split('/'));
      if (!isInside(paths.scripting, spAbs)) continue;
      const spText = await fs.readFile(spAbs, 'utf8').catch(() => '');
      if (!spText) continue;
      const parsed = parseSpIncludes(spText);
      const matchedIncs = new Set();
      for (const e of [...parsed.required, ...parsed.optional]) {
        const n = e.name.toLowerCase();
        if (changedSet.has(n)) matchedIncs.add(n);
        else if (transitiveMap.has(n)) {
          for (const rootInc of transitiveMap.get(n)) matchedIncs.add(rootInc);
        }
      }
      if (matchedIncs.size > 0) {
        const reasons = new Set();
        for (const ci of changedIncs) {
          if (matchedIncs.has(ci.incName)) {
            for (const r of ci.reasons) reasons.add(r);
          }
        }
        affectedPlugins.push({
          pluginRel: p.binaryName,
          sourceRel: p.sourceRel,
          enabled: p.where === 'enabled',
          incNames: [...matchedIncs],
          reasons: [...reasons],
        });
      }
    }

    return { changedIncs, affectedPlugins };
  }

  async function compileSession(session) {
    const workDir = path.join(session.dir, 'work');
    const workScripting = path.join(workDir, 'scripting');
    const workInclude = path.join(workScripting, 'include');
    const workOut = path.join(workDir, 'out');
    await fs.rm(workDir, { recursive: true, force: true });
    await fs.mkdir(workInclude, { recursive: true });
    await fs.mkdir(workOut, { recursive: true });

    const selectedIncs = session.items.filter((it) => it.selected && it.category === 'inc' && it.targetRel);
    const selectedSps = session.items.filter((it) => it.selected && it.category === 'sp' && it.targetRel);

    for (const inc of selectedIncs) {
      const rel = inc.targetRel.replace(/^addons\/sourcemod\/scripting\//i, '');
      const dest = path.resolve(workScripting, ...rel.split('/'));
      if (!isInside(workScripting, dest)) continue;
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, inc.buf);
    }

    const results = [];
    for (const sp of selectedSps) {
      const rel = sp.targetRel.replace(/^addons\/sourcemod\/scripting\//i, '');
      const dest = path.resolve(workScripting, ...rel.split('/'));
      if (!isInside(workScripting, dest)) continue;
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, sp.buf);

      const compiled = await compiler.compileStagedSource({
        sourceAbs: dest,
        extraIncludeDirs: [workInclude, workScripting],
        outDir: workOut,
      });
      results.push({
        id: sp.id,
        sourceRel: sp.sourceRel,
        targetRel: sp.targetRel,
        smxName: compiled.outName,
        ok: compiled.ok,
        output: compiled.output,
        stagedAbs: compiled.staged ? compiled.staged.abs : null,
        stagedSize: compiled.staged ? compiled.staged.size : 0,
      });
    }

    session.compileResults = results;
    return results;
  }

  async function cleanupExpiredSessions() {
    const cutoff = nowFn() - SESSION_TTL_MS;
    for (const [id, sess] of sessions.entries()) {
      if (sess.updatedAt < cutoff) {
        sessions.delete(id);
        await fs.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  function serializeSession(session) {
    const selectedItems = session.items.filter((it) => it.selected);
    const unresolvedSelected = selectedItems.filter((it) => it.status === 'needs_target' || !it.targetRel);
    const selectedSps = selectedItems.filter((it) => it.category === 'sp');
    const compileResults = session.compileResults || [];
    const allCompiledOk = selectedSps.length === 0 || (
      compileResults.length === selectedSps.length && compileResults.every((r) => r.ok)
    );
    const hasMissingInc = session.dependencies && session.dependencies.missingInc.length > 0;
    const canDeploy = selectedItems.length > 0 && unresolvedSelected.length === 0 && !hasMissingInc && allCompiledOk;

    return {
      sessionId: session.id,
      sourceTitle: session.sourceTitle,
      sourceMeta: session.sourceMeta,
      githubLinks: session.githubLinks || [],
      targetDirOptions: TARGET_DIR_OPTIONS,
      items: session.items.map((it) => ({
        id: it.id,
        sourceRel: it.sourceRel,
        baseName: it.baseName,
        category: it.category,
        targetRel: it.targetRel,
        reason: it.reason,
        status: it.status,
        selected: it.selected,
        size: it.size,
        isText: it.isText,
        hasDiff: it.hasDiff,
        locallyModified: Boolean(it.locallyModified),
        myinfo: it.myinfo,
      })),
      dependencies: session.dependencies,
      incImpact: session.incImpact,
      locallyModifiedFiles: session.items.filter((it) => it.locallyModified && it.targetRel).map((it) => it.targetRel),
      compileResults: compileResults.map((r) => ({
        id: r.id,
        sourceRel: r.sourceRel,
        targetRel: r.targetRel,
        smxName: r.smxName,
        ok: r.ok,
        output: r.output,
        stagedSize: r.stagedSize,
      })),
      canDeploy,
      deployBlockReasons: [
        ...(selectedItems.length === 0 ? ['尚未勾選任何要部署的檔案'] : []),
        ...(unresolvedSelected.length > 0 ? ['有已勾選的檔案尚未指定目標目錄'] : []),
        ...(hasMissingInc ? ['缺少必要依賴標頭檔（.inc），請先安裝缺少的依賴插件'] : []),
        ...(!allCompiledOk ? ['有 .sp 原始碼編譯失敗，請先檢視編譯輸出'] : []),
      ],
    };
  }

  async function createSessionFromRaw({ sourceTitle, sourceMeta, githubLinks, rawFiles }) {
    await cleanupExpiredSessions();
    const id = crypto.randomBytes(10).toString('hex');
    const dir = path.join(stagingRoot, id);
    await fs.mkdir(dir, { recursive: true });
    const items = await buildSessionItems(rawFiles);
    const session = {
      id,
      dir,
      createdAt: nowFn(),
      updatedAt: nowFn(),
      sourceTitle,
      sourceMeta,
      githubLinks: githubLinks || [],
      items,
      dependencies: null,
      incImpact: null,
      compileResults: [],
    };
    session.dependencies = await analyzeDependencies(session.items);
    session.incImpact = await analyzeIncImpact(session.items);
    await compileSession(session);
    sessions.set(id, session);
    return serializeSession(session);
  }

  async function stageUrl(rawUrl) {
    const parsed = parseSourceUrl(rawUrl);
    try {
      const fetched = await fetchFromSource(parsed);
      return createSessionFromRaw(fetched);
    } catch (err) {
      if (err && err.code === 'CLOUDFLARE_BLOCKED') {
        err.details = { sourceUrl: parsed.url, kind: parsed.kind };
      }
      throw err;
    }
  }

  async function unpackUploadedFiles(files) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new PanelError('請選擇至少一個檔案。', 'INSTALL_UPLOAD', 400);
    }
    if (files.length > MAX_UPLOAD_FILES) {
      throw new PanelError(`單次最多上傳 ${MAX_UPLOAD_FILES} 個檔案。`, 'INSTALL_UPLOAD', 400);
    }
    const rawFiles = [];
    for (const f of files) {
      if (!f || typeof f.name !== 'string' || typeof f.base64 !== 'string') {
        throw new PanelError('上傳檔案格式不正確。', 'INSTALL_UPLOAD', 400);
      }
      const cleanName = normalizePosix(f.name);
      if (!cleanName || cleanName.includes('..')) {
        throw new PanelError('上傳檔名不合法。', 'INSTALL_UPLOAD', 400);
      }
      const buf = Buffer.from(f.base64, 'base64');
      if (buf.length > MAX_DOWNLOAD_BYTES) {
        throw new PanelError(`檔案 ${cleanName} 超過大小上限。`, 'INSTALL_SIZE', 413);
      }
      if (/\.zip$/i.test(cleanName)) {
        const unpacked = await extractZipToRawFiles(buf);
        rawFiles.push(...unpacked);
      } else {
        rawFiles.push({
          sourceRel: cleanName,
          buf,
          text: isTextBuffer(buf) ? buf.toString('utf8') : null,
        });
      }
    }
    if (rawFiles.length === 0) {
      throw new PanelError('上傳的內容中找不到任何檔案。', 'INSTALL_EMPTY', 400);
    }
    return rawFiles;
  }

  async function stageUpload(files, { sourceUrl = '' } = {}) {
    const rawFiles = await unpackUploadedFiles(files);
    let sourceMeta = { kind: 'upload', fileCount: files.length };
    let sourceTitle = files.length === 1 ? files[0].name : `手動上傳（${files.length} 個檔案）`;
    const trimmedSource = String(sourceUrl || '').trim();
    if (trimmedSource) {
      try {
        const parsedSrc = parseSourceUrl(normalizeLinkUrl(trimmedSource));
        sourceMeta = {
          kind: parsedSrc.kind,
          url: parsedSrc.url,
          viaUpload: true,
          fileCount: files.length,
        };
        if (parsedSrc.kind === 'alliedmodders') {
          const refLabel = parsedSrc.threadId ? `#${parsedSrc.threadId}` : (parsedSrc.postId ? `p=${parsedSrc.postId}` : '');
          sourceTitle = `AlliedModders ${refLabel}（${files.length === 1 ? files[0].name : `${files.length} 個檔案`}）`.trim();
        }
      } catch {
        // Ignore invalid optional sourceUrl and fall back to plain upload
      }
    }
    return createSessionFromRaw({
      sourceTitle,
      sourceMeta,
      githubLinks: [],
      rawFiles,
    });
  }

  async function addFilesToSession(sessionId, files) {
    const session = getSessionOrThrow(sessionId);
    const addedRaw = await unpackUploadedFiles(files);
    const prevByKey = new Map();
    const mergedMap = new Map();
    for (const it of session.items) {
      const key = it.sourceRel.toLowerCase();
      prevByKey.set(key, it);
      mergedMap.set(key, {
        sourceRel: it.sourceRel,
        buf: it.buf,
        text: it.text,
      });
    }
    const replacedKeys = new Set();
    for (const rf of addedRaw) {
      const cleanRel = normalizePosix(rf.sourceRel);
      const key = cleanRel.toLowerCase();
      if (mergedMap.has(key)) replacedKeys.add(key);
      mergedMap.set(key, {
        sourceRel: cleanRel,
        buf: rf.buf,
        text: rf.text,
      });
    }
    if (mergedMap.size > MAX_UPLOAD_FILES * 4) {
      throw new PanelError('暫存工作階段的檔案數量過多。', 'INSTALL_UPLOAD', 400);
    }
    const nextItems = await buildSessionItems(Array.from(mergedMap.values()));
    for (const it of nextItems) {
      const key = it.sourceRel.toLowerCase();
      const prev = prevByKey.get(key);
      if (!prev || replacedKeys.has(key)) continue;
      if (prev.targetRel && prev.status !== 'needs_target' && it.status === 'needs_target') {
        it.targetRel = prev.targetRel;
        it.status = prev.status;
        it.hasDiff = prev.hasDiff;
        it.existingText = prev.existingText;
      }
      if (it.category !== 'ignored' && it.status !== 'needs_target') {
        it.selected = prev.selected;
      }
    }
    session.items = nextItems;
    session.dependencies = await analyzeDependencies(session.items);
    session.incImpact = await analyzeIncImpact(session.items);
    await compileSession(session);
    session.updatedAt = nowFn();
    return serializeSession(session);
  }

  function getSessionOrThrow(sessionId) {
    if (typeof sessionId !== 'string' || !/^[a-f0-9]{20}$/.test(sessionId)) {
      throw new PanelError('找不到安裝暫存工作階段，請重新擷取來源。', 'INSTALL_SESSION', 404);
    }
    const session = sessions.get(sessionId);
    if (!session) {
      throw new PanelError('安裝暫存工作階段已過期或不存在，請重新擷取來源。', 'INSTALL_SESSION', 404);
    }
    session.updatedAt = nowFn();
    return session;
  }

  async function updateSessionPlan(sessionId, updates) {
    const session = getSessionOrThrow(sessionId);
    if (Array.isArray(updates)) {
      const byId = new Map(session.items.map((it) => [it.id, it]));
      for (const u of updates) {
        const it = byId.get(u && u.id);
        if (!it || it.category === 'ignored') continue;
        if (typeof u.targetDir === 'string' && u.targetDir.trim()) {
          const targetRel = assertSafeTargetRel(`${normalizePosix(u.targetDir)}/${it.baseName}`);
          it.targetRel = targetRel;
          const existing = await readExistingTarget(targetRel);
          const newHash = sha256(it.buf);
          if (!existing) {
            it.status = 'new';
            it.hasDiff = false;
            it.existingText = null;
          } else if (existing.hash === newHash || (it.text != null && existing.text != null && normalizeDiffText(existing.text) === normalizeDiffText(it.text))) {
            it.status = 'identical';
            it.hasDiff = false;
            it.existingText = existing.text;
          } else {
            it.status = 'overwrite';
            it.hasDiff = Boolean(it.text != null && existing.text != null);
            it.existingText = existing.text;
          }
        }
        if (typeof u.selected === 'boolean') {
          it.selected = u.selected;
        }
      }
    }
    session.dependencies = await analyzeDependencies(session.items);
    session.incImpact = await analyzeIncImpact(session.items);
    await compileSession(session);
    return serializeSession(session);
  }

  async function getSessionDiff(sessionId, itemId, { algorithm } = {}) {
    const session = getSessionOrThrow(sessionId);
    const it = session.items.find((x) => x.id === itemId);
    if (!it) throw new PanelError('找不到指定檔案。', 'NOT_FOUND', 404);
    if (!it.isText || it.existingText == null) {
      return { targetRel: it.targetRel, diff: { tooLarge: false, changed: false, lines: [], truncated: false } };
    }
    return { targetRel: it.targetRel, diff: formatDiff(it.existingText, it.text, { algorithm }) };
  }

  async function applySession(sessionId, { user }) {
    const session = getSessionOrThrow(sessionId);
    const selectedItems = session.items.filter((it) => it.selected && it.category !== 'ignored');
    if (selectedItems.length === 0) {
      throw new PanelError('請至少勾選一個要部署的檔案。', 'INSTALL_EMPTY', 400);
    }
    for (const it of selectedItems) {
      if (!it.targetRel || it.status === 'needs_target') {
        throw new PanelError(`檔案 ${it.sourceRel} 尚未指定目標目錄。`, 'INSTALL_PATH', 400);
      }
      assertSafeTargetRel(it.targetRel);
    }
    if (session.dependencies && session.dependencies.missingInc.length > 0) {
      throw new PanelError('缺少必要依賴標頭檔（.inc），請先安裝缺少的依賴插件。', 'INSTALL_DEPS', 400);
    }

    // Always ensure compile results match current selection
    const compileResults = await compileSession(session);
    const failed = compileResults.filter((r) => !r.ok);
    if (failed.length > 0) {
      throw new PanelError(`編譯失敗（${failed.map((f) => f.sourceRel).join(', ')}），已中止部署。`, 'INSTALL_COMPILE', 400);
    }

    const filesWritten = [];
    const backupsCreated = [];
    const gamedataUpdated = [];
    const linkableExtras = [];

    for (const it of selectedItems) {
      const targetRel = assertSafeTargetRel(it.targetRel);
      const destAbs = path.resolve(paths.gameDir, ...targetRel.split('/'));
      if (!isInside(paths.gameDir, destAbs)) {
        throw new PanelError('目標路徑超出遊戲目錄。', 'PATH_ESCAPE', 400);
      }
      await fs.mkdir(path.dirname(destAbs), { recursive: true });
      let existingStat = null;
      try {
        existingStat = await fs.lstat(destAbs);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (existingStat) {
        if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
          throw new PanelError(`目標位置不是一般檔案：${targetRel}`, 'INSTALL_PATH', 400);
        }
        const bk = await backups.add({
          kind: 'plugin-install',
          gameRel: targetRel,
          user,
          sourceAbs: destAbs,
        });
        if (bk) backupsCreated.push({ id: bk.id, gameRel: targetRel });
      }
      await atomicWrite(destAbs, it.buf);
      filesWritten.push(targetRel);
      if (targetRel.toLowerCase().startsWith('addons/sourcemod/gamedata/')) {
        gamedataUpdated.push(targetRel);
      }
      if (isAllowedPluginExtraRel(targetRel)) {
        linkableExtras.push(targetRel);
      }
    }

    // Deploy compiled .smx files
    const deployedPlugins = [];
    const reloadResults = [];
    for (const comp of compileResults) {
      if (!comp.stagedAbs) continue;
      const destRel = `addons/sourcemod/plugins/${comp.smxName}`;
      const destAbs = path.resolve(paths.plugins, comp.smxName);
      if (!isInside(paths.plugins, destAbs)) {
        throw new PanelError('插件輸出路徑不合法。', 'PATH_ESCAPE', 400);
      }
      await fs.mkdir(path.dirname(destAbs), { recursive: true });
      let existedBefore = false;
      try {
        const st = await fs.lstat(destAbs);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new PanelError(`目標插件不是一般檔案：${destRel}`, 'INSTALL_PATH', 400);
        }
        existedBefore = true;
        const bk = await backups.add({
          kind: 'plugin-deploy',
          gameRel: destRel,
          user,
          sourceAbs: destAbs,
        });
        if (bk) backupsCreated.push({ id: bk.id, gameRel: destRel });
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      await fs.copyFile(comp.stagedAbs, destAbs);
      deployedPlugins.push(comp.smxName);
      filesWritten.push(destRel);

      if (rcon) {
        const action = existedBefore ? 'reload' : 'load';
        const cmd = buildPluginCommand(action, comp.smxName);
        try {
          const out = await rcon.exec(cmd);
          reloadResults.push({ plugin: comp.smxName, action, ok: true, output: out || '' });
        } catch (err) {
          reloadResults.push({ plugin: comp.smxName, action, ok: false, error: err.message || 'RCON 無法連線' });
        }
      }
    }

    // Auto-link companion data/configs files to primary deployed plugin
    if (pluginFiles && deployedPlugins.length === 1 && linkableExtras.length > 0) {
      try {
        await pluginFiles.linkMany(deployedPlugins[0], linkableExtras, user);
      } catch {
        // Non-fatal
      }
    }

    const affectedPlugins = (session.incImpact && session.incImpact.affectedPlugins) || [];
    const sourceSummary = {
      title: session.sourceTitle,
      kind: session.sourceMeta && session.sourceMeta.kind,
      url: session.sourceMeta && session.sourceMeta.url,
    };

    sessions.delete(sessionId);
    await fs.rm(session.dir, { recursive: true, force: true }).catch(() => {});

    if (deployedPlugins.length > 0) {
      try {
        let installedFp = (session.sourceMeta && session.sourceMeta.fingerprint) || null;
        let remoteLabel = (session.sourceMeta && session.sourceMeta.remoteLabel) || null;
        if (sourceSummary.url && !installedFp && sourceSummary.kind && sourceSummary.kind.startsWith('github_')) {
          try {
            const probed = await probeRemoteSource(parseSourceUrl(sourceSummary.url));
            installedFp = probed.fingerprint;
            remoteLabel = probed.remoteLabel;
          } catch {
            // Non-fatal: still save the URL link & check timestamp
          }
        }
        await sourcesMutex(async () => {
          const store = await loadSourcesStore();
          const nowMs = nowFn();
          const nowIso = new Date(nowMs).toISOString();
          let dirty = false;
          if (!store.fileBaselines || typeof store.fileBaselines !== 'object') {
            store.fileBaselines = {};
          }
          for (const it of selectedItems) {
            if (it.category === 'sp' && it.targetRel && it.text != null) {
              store.fileBaselines[it.targetRel.toLowerCase()] = normalizedTextHash(it.text);
              dirty = true;
            }
          }
          for (const smx of deployedPlugins) {
            const matchedSp = session.items.find((it) => it.category === 'sp' && it.baseName.replace(/\.sp$/i, '').toLowerCase() === smx.replace(/\.smx$/i, '').toLowerCase());
            const spName = (matchedSp && matchedSp.myinfo && matchedSp.myinfo.name) || null;
            const spVer = (matchedSp && matchedSp.myinfo && matchedSp.myinfo.version) || null;
            const effectiveLabel = remoteLabel || (spVer ? `v${spVer}` : null);
            if (store.acknowledged && store.acknowledged[smx]) {
              delete store.acknowledged[smx];
              dirty = true;
            }
            if (sourceSummary.url) {
              store.sources[smx] = {
                plugin: smx,
                url: sourceSummary.url,
                kind: sourceSummary.kind || 'unknown',
                title: sourceSummary.title || smx,
                installedFingerprint: installedFp,
                installedName: spName,
                installedVersion: spVer,
                installedAt: nowIso,
                linkedBy: user || '',
                lastCheck: {
                  checkedAt: nowMs,
                  status: 'up_to_date',
                  remoteFingerprint: installedFp,
                  remoteLabel: effectiveLabel,
                  error: null,
                },
              };
              if (store.catalogMatches && store.catalogMatches[smx]) {
                delete store.catalogMatches[smx];
              }
              dirty = true;
            } else {
              if (store.sources[smx]) {
                const prev = store.sources[smx];
                store.sources[smx] = {
                  ...prev,
                  installedName: spName || prev.installedName || null,
                  installedVersion: spVer || prev.installedVersion || null,
                  installedAt: nowIso,
                  lastCheck: {
                    checkedAt: nowMs,
                    status: 'up_to_date',
                    remoteFingerprint: (prev.lastCheck && prev.lastCheck.remoteFingerprint) || prev.installedFingerprint || null,
                    remoteLabel: effectiveLabel || (prev.lastCheck && prev.lastCheck.remoteLabel) || null,
                    error: null,
                  },
                };
                dirty = true;
              }
              if (store.catalogMatches && store.catalogMatches[smx]) {
                store.catalogMatches[smx] = {
                  ...store.catalogMatches[smx],
                  status: 'up_to_date',
                  checkedAt: nowMs,
                  remoteLabel: effectiveLabel || store.catalogMatches[smx].remoteLabel || null,
                };
                dirty = true;
              }
            }
          }
          if (dirty) await saveSourcesStore();
        });
      } catch {
        // Non-fatal
      }
    }

    if (audit) {
      await audit.write({
        user,
        action: 'plugin.install',
        ok: true,
        detail: {
          source: sourceSummary.kind || 'unknown',
          url: sourceSummary.url || null,
          plugins: deployedPlugins,
          filesCount: filesWritten.length,
          backupsCount: backupsCreated.length,
        },
      });
    }

    return {
      ok: true,
      deployedPlugins,
      filesWritten,
      backupsCreated,
      reloadResults,
      gamedataUpdated,
      affectedPlugins,
    };
  }

  async function acknowledgeSession(sessionId, { user }) {
    const session = getSessionOrThrow(sessionId);
    const spItems = session.items.filter((it) => it.category === 'sp');
    if (spItems.length === 0) {
      throw new PanelError('目前暫存內容中沒有 .sp 插件，無法略過版本更新。', 'INSTALL_ACK', 400);
    }
    const sourceUrl = (session.sourceMeta && session.sourceMeta.url) || '';
    const sourceKind = (session.sourceMeta && session.sourceMeta.kind) || '';
    let remoteFp = (session.sourceMeta && session.sourceMeta.fingerprint) || null;
    let remoteLabel = (session.sourceMeta && session.sourceMeta.remoteLabel) || null;

    if (sourceUrl && !remoteFp && sourceKind && sourceKind.startsWith('github_')) {
      try {
        const probed = await probeRemoteSource(parseSourceUrl(sourceUrl));
        remoteFp = probed.fingerprint;
        remoteLabel = probed.remoteLabel;
      } catch {
        // Non-fatal: still record staged version acknowledgment
      }
    }

    const acknowledgedPlugins = [];
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();

    await sourcesMutex(async () => {
      const store = await loadSourcesStore();
      if (!store.acknowledged || typeof store.acknowledged !== 'object') {
        store.acknowledged = {};
      }
      for (const sp of spItems) {
        const smx = `${sp.baseName.replace(/\.sp$/i, '')}.smx`;
        const remoteVer = (sp.myinfo && sp.myinfo.version) ? String(sp.myinfo.version).trim() : null;
        const catPrev = store.catalogMatches && store.catalogMatches[smx];
        const srcPrev = store.sources && store.sources[smx];
        const effectiveFp = remoteFp
          || (catPrev && catPrev.remoteFingerprint)
          || (srcPrev && srcPrev.lastCheck && srcPrev.lastCheck.remoteFingerprint)
          || null;
        const effectiveVer = remoteVer
          || (catPrev && catPrev.remoteVersion)
          || null;
        const effectiveLabel = remoteLabel
          || (effectiveVer ? `v${effectiveVer}（已略過此版）` : '已略過此版');

        store.acknowledged[smx] = {
          plugin: smx,
          fingerprint: effectiveFp,
          version: effectiveVer,
          url: sourceUrl || (srcPrev && srcPrev.url) || (catPrev && catPrev.installUrl) || null,
          acknowledgedAt: nowIso,
          acknowledgedBy: user || '',
        };
        if (srcPrev || sourceUrl) {
          store.sources[smx] = {
            plugin: smx,
            url: sourceUrl || (srcPrev && srcPrev.url) || '',
            kind: sourceKind || (srcPrev && srcPrev.kind) || 'unknown',
            title: (srcPrev && srcPrev.title) || session.sourceTitle || smx,
            installedFingerprint: (srcPrev && srcPrev.installedFingerprint) || effectiveFp,
            installedName: (sp.myinfo && sp.myinfo.name) || (srcPrev && srcPrev.installedName) || null,
            installedVersion: effectiveVer || (srcPrev && srcPrev.installedVersion) || null,
            installedAt: (srcPrev && srcPrev.installedAt) || nowIso,
            linkedBy: (srcPrev && srcPrev.linkedBy) || user || '',
            lastCheck: {
              checkedAt: nowMs,
              status: 'up_to_date',
              remoteFingerprint: effectiveFp,
              remoteLabel: effectiveLabel,
              acknowledged: true,
              error: null,
            },
          };
        }
        if (catPrev) {
          store.catalogMatches[smx] = {
            ...catPrev,
            status: 'up_to_date',
            checkedAt: nowMs,
            remoteLabel: effectiveLabel,
            acknowledged: true,
          };
        }
        if (sp.targetRel && sp.text != null) {
          if (!store.fileBaselines || typeof store.fileBaselines !== 'object') store.fileBaselines = {};
          if (!store.fileBaselines[sp.targetRel.toLowerCase()]) {
            store.fileBaselines[sp.targetRel.toLowerCase()] = normalizedTextHash(sp.text);
          }
        }
        acknowledgedPlugins.push(smx);
      }
      await saveSourcesStore();
    });

    sessions.delete(sessionId);
    await fs.rm(session.dir, { recursive: true, force: true }).catch(() => {});

    if (audit) {
      await audit.write({
        user: user || '',
        action: 'plugin.install.acknowledge',
        ok: true,
        detail: {
          plugins: acknowledgedPlugins,
          url: sourceUrl || null,
          fingerprint: remoteFp || null,
        },
      });
    }

    return { ok: true, acknowledgedPlugins };
  }

  async function discardSession(sessionId) {
    const sess = sessions.get(sessionId);
    if (!sess) return;
    sessions.delete(sessionId);
    await fs.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
  }

  async function recompileBatch(pluginRels, { user }) {
    if (!Array.isArray(pluginRels) || pluginRels.length === 0) {
      throw new PanelError('請選擇至少一個要重新編譯的插件。', 'RECOMPILE_EMPTY', 400);
    }
    const unique = [...new Set(pluginRels.map((p) => String(p || '').trim()).filter(Boolean))].slice(0, 50);
    const list = await plugins.list();
    const byName = new Map((list.items || []).map((p) => [p.binaryName, p]));
    const results = [];

    for (const rel of unique) {
      const entry = byName.get(rel);
      if (!entry || !entry.sourceRel) {
        results.push({ plugin: rel, ok: false, error: '找不到對應的 .sp 原始碼。' });
        continue;
      }
      const comp = await compiler.compile(entry.sourceRel);
      if (!comp.ok) {
        results.push({ plugin: rel, ok: false, output: comp.output, error: '編譯失敗，已保留原本的 .smx。' });
        continue;
      }
      await plugins.deploy({ name: rel, stagedName: comp.outName, user, backups });
      let reloadOk = null;
      let reloadError = null;
      if (rcon && entry.where === 'enabled') {
        try {
          await rcon.exec(buildPluginCommand('reload', rel));
          reloadOk = true;
        } catch (err) {
          reloadOk = false;
          reloadError = err.message || 'RCON 無法連線';
        }
      }
      results.push({ plugin: rel, ok: true, output: comp.output, reloadOk, reloadError });
    }

    if (audit) {
      await audit.write({
        user,
        action: 'plugin.recompile_batch',
        ok: results.every((r) => r.ok),
        detail: {
          total: results.length,
          succeeded: results.filter((r) => r.ok).length,
          failed: results.filter((r) => !r.ok).map((r) => r.plugin),
        },
      });
    }
    return { ok: true, results };
  }


  async function fetchGitHubAuthorRepos(owner) {
    const cacheKey = String(owner || '').toLowerCase();
    const now = nowFn();
    const cached = authorReposCache.get(cacheKey);
    if (cached && (now - cached.fetchedAt) < AUTHOR_REPOS_TTL_MS) {
      return cached.repos;
    }
    const all = [];
    const seen = new Set();
    let pageUrl = `https://github.com/${encodeURIComponent(owner)}?tab=repositories`;
    for (let page = 0; page < 5 && pageUrl; page += 1) {
      const { buf } = await safeFetchBuffer(pageUrl, { maxBytes: 4 * 1024 * 1024 });
      const parsed = parseGitHubAuthorReposHtml(buf.toString('utf8'), owner);
      for (const r of parsed.repos) {
        const key = r.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        all.push(r);
      }
      pageUrl = parsed.nextUrl;
    }
    authorReposCache.set(cacheKey, { fetchedAt: now, repos: all });
    return all;
  }

  async function indexSourceRepo(repoRec) {
    const atom = await probeGitHubCommitAtom(repoRec.owner, repoRec.repo, repoRec.ref || '', repoRec.subpath || '');
    if (!atom || !atom.sha) {
      throw new PanelError(`無法取得來源庫 ${repoRec.owner}/${repoRec.repo} 的最新提交。`, 'CHECK_REMOTE', 502);
    }
    const sha = atom.sha;
    const effectiveRef = repoRec.ref || atom.detectedRef || sha;
    const cached = repoIndexCache.get(repoRec.id);
    if (cached && cached.sha === sha) {
      return cached;
    }
    const treeUrl = `https://github.com/${encodeURIComponent(repoRec.owner)}/${encodeURIComponent(repoRec.repo)}/tree-list/${encodeURIComponent(sha)}`;
    const { buf } = await safeFetchBuffer(treeUrl, { accept: 'application/json', maxBytes: 8 * 1024 * 1024 });
    let data;
    try {
      data = JSON.parse(buf.toString('utf8'));
    } catch {
      throw new PanelError(`來源庫 ${repoRec.owner}/${repoRec.repo} 的檔案清單格式不正確。`, 'CHECK_REMOTE', 502);
    }
    const allPaths = Array.isArray(data && data.paths) ? data.paths : [];
    const subPrefix = repoRec.subpath ? `${normalizePosix(repoRec.subpath).toLowerCase()}/` : '';
    const spByStem = new Map();
    let totalSp = 0;

    for (const rawP of allPaths) {
      if (typeof rawP !== 'string' || !/\.sp$/i.test(rawP)) continue;
      const cleanP = normalizePosix(rawP);
      const lowerP = cleanP.toLowerCase();
      if (subPrefix && !lowerP.startsWith(subPrefix)) continue;
      if (/(?:^|\/)includes?\//i.test(lowerP)) continue;
      totalSp += 1;
      const stem = path.posix.basename(cleanP, path.posix.extname(cleanP)).toLowerCase();
      if (!stem) continue;
      const list = spByStem.get(stem) || [];
      list.push(cleanP);
      spByStem.set(stem, list);
    }

    for (const [stem, list] of spByStem.entries()) {
      list.sort((a, b) => {
        const aScore = (/(?:^|\/)scripting\/[^/]+$/i.test(a) ? 0 : 1) * 100 + a.split('/').length;
        const bScore = (/(?:^|\/)scripting\/[^/]+$/i.test(b) ? 0 : 1) * 100 + b.split('/').length;
        return aScore - bScore || a.length - b.length;
      });
      spByStem.set(stem, list);
    }

    const entry = {
      repo: repoRec,
      sha,
      ref: effectiveRef,
      spByStem,
      totalSp,
      versionCache: new Map(),
    };
    repoIndexCache.set(repoRec.id, entry);
    return entry;
  }

  async function probeFromSourceRepos(localItem, repoIndexes) {
    const stem = String((localItem && localItem.binaryName) || '')
      .replace(/^.*\//, '')
      .replace(/\.smx$/i, '')
      .toLowerCase();
    if (!stem) return null;
    for (const idx of repoIndexes) {
      const candidates = idx.spByStem.get(stem);
      if (!candidates || candidates.length === 0) continue;
      const spPath = candidates[0];
      let meta = idx.versionCache.get(spPath);
      if (!meta) {
        const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(idx.repo.owner)}/${encodeURIComponent(idx.repo.repo)}/${encodeURIComponent(idx.sha)}/${spPath.split('/').map(encodeURIComponent).join('/')}`;
        try {
          const { buf } = await safeFetchBuffer(rawUrl, { maxBytes: 2 * 1024 * 1024 });
          const parsedInfo = parseMyInfo(buf.toString('utf8'));
          meta = {
            version: parsedInfo && parsedInfo.version ? String(parsedInfo.version).trim() : null,
            name: parsedInfo && parsedInfo.name ? String(parsedInfo.name).trim() : null,
          };
        } catch {
          meta = { version: null, name: null };
        }
        idx.versionCache.set(spPath, meta);
      }
      const installUrl = inferPluginInstallUrl(idx.repo.owner, idx.repo.repo, idx.ref || idx.sha, spPath);
      const repoLabel = `${idx.repo.owner}/${idx.repo.repo}`;
      return {
        repoId: idx.repo.id,
        repoLabel,
        spPath,
        installUrl,
        remoteVersion: meta.version,
        remoteName: meta.name,
        fingerprint: `repo:${idx.repo.id}:${idx.sha}:${spPath}`,
        remoteLabel: meta.version
          ? `v${meta.version}（來源庫：${repoLabel}）`
          : `${idx.sha.slice(0, 7)}（來源庫：${repoLabel}）`,
      };
    }
    return null;
  }

  async function listSourceRepos() {
    const store = await loadSourceReposStore();
    return { repos: store.repos };
  }

  async function addSourceRepo({ url, note = '' }, { user } = {}) {
    const normUrl = normalizeLinkUrl(url);
    const parsed = parseSourceRepoUrl(normUrl);
    const isAuthor = parsed.kind === 'github_author';
    const cleanSub = isAuthor ? '' : normalizePosix(parsed.subpath || '');
    const cleanRef = isAuthor ? '' : String(parsed.ref || '').trim();
    const id = isAuthor
      ? `author:${parsed.owner.toLowerCase()}`
      : `${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}${cleanRef ? `@${cleanRef}` : ''}${cleanSub ? `/${cleanSub.toLowerCase()}` : ''}`;
    const cleanNote = String(note || '').trim().slice(0, 120);

    const rec = await sourcesMutex(async () => {
      const store = await loadSourceReposStore();
      if (store.repos.some((r) => r.id === id)) {
        throw new PanelError('此 GitHub 來源庫已存在清單中。', 'SOURCE_REPO_DUP', 409);
      }
      if (store.repos.length >= 50) {
        throw new PanelError('更新來源庫數量已達上限（50 個）。', 'SOURCE_REPO_LIMIT', 400);
      }
      const item = {
        id,
        kind: parsed.kind,
        owner: parsed.owner,
        repo: isAuthor ? '' : parsed.repo,
        ref: cleanRef,
        subpath: cleanSub,
        url: parsed.url,
        note: cleanNote,
        enabled: true,
        addedAt: new Date(nowFn()).toISOString(),
        addedBy: user || '',
        lastIndexedAt: null,
        lastSha: null,
        pluginCount: null,
        repoCount: null,
        lastError: null,
      };
      store.repos.push(item);
      await saveSourceReposStore();
      return item;
    });

    if (audit) {
      await audit.write({
        user: user || '',
        action: 'plugin.source_repo.add',
        ok: true,
        detail: { id: rec.id, url: rec.url },
      });
    }
    return rec;
  }

  async function updateSourceRepo(id, { enabled, note }, { user } = {}) {
    const targetId = String(id || '').trim();
    const updated = await sourcesMutex(async () => {
      const store = await loadSourceReposStore();
      const rec = store.repos.find((r) => r.id === targetId);
      if (!rec) throw new PanelError('找不到指定的更新來源庫。', 'NOT_FOUND', 404);
      if (typeof enabled === 'boolean') rec.enabled = enabled;
      if (typeof note === 'string') rec.note = note.trim().slice(0, 120);
      await saveSourceReposStore();
      return rec;
    });
    if (audit) {
      await audit.write({
        user: user || '',
        action: 'plugin.source_repo.update',
        ok: true,
        detail: { id: updated.id, enabled: updated.enabled },
      });
    }
    return updated;
  }

  async function removeSourceRepo(id, { user } = {}) {
    const targetId = String(id || '').trim();
    const removed = await sourcesMutex(async () => {
      const store = await loadSourceReposStore();
      const idx = store.repos.findIndex((r) => r.id === targetId);
      if (idx === -1) return false;
      store.repos.splice(idx, 1);
      repoIndexCache.delete(targetId);
      await saveSourceReposStore();
      return true;
    });
    if (audit && removed) {
      await audit.write({
        user: user || '',
        action: 'plugin.source_repo.remove',
        ok: true,
        detail: { id: targetId },
      });
    }
    return { removed };
  }

  async function getSourcesState() {
    const store = await loadSourcesStore();
    const list = await plugins.list();
    const suggestions = [];
    for (const item of list.items || []) {
      if (store.sources[item.binaryName]) continue;
      const rawUrl = item.myinfo && typeof item.myinfo.url === 'string' ? item.myinfo.url.trim() : '';
      if (!rawUrl) continue;
      const normUrl = normalizeLinkUrl(rawUrl);
      try {
        const parsed = parseSourceUrl(normUrl);
        suggestions.push({
          plugin: item.binaryName,
          url: parsed.url,
          kind: parsed.kind,
        });
      } catch {
        // Not a supported GitHub/AlliedModders URL
      }
    }
    const repoStore = await loadSourceReposStore();
    return {
      sources: store.sources,
      catalogMatches: store.catalogMatches || {},
      suggestions,
      lastCheckedAt: store.lastCheckedAt || null,
      sourceRepos: repoStore.repos,
    };
  }

  async function linkSource(pluginRel, rawUrl, { user }) {
    const rel = assertPluginRel(pluginRel);
    const normUrl = normalizeLinkUrl(rawUrl);
    const parsed = parseSourceUrl(normUrl);
    const entry = await sourcesMutex(async () => {
      const store = await loadSourcesStore();
      const prev = store.sources[rel];
      const sameUrl = prev && prev.url === parsed.url;
      const rec = {
        plugin: rel,
        url: parsed.url,
        kind: parsed.kind,
        title: (sameUrl && prev.title) || rel,
        installedFingerprint: sameUrl ? (prev.installedFingerprint || null) : null,
        installedVersion: sameUrl ? (prev.installedVersion || null) : null,
        installedAt: sameUrl ? (prev.installedAt || null) : null,
        linkedBy: user || '',
        lastCheck: sameUrl ? (prev.lastCheck || null) : null,
      };
      store.sources[rel] = rec;
      await saveSourcesStore();
      return rec;
    });
    if (audit) {
      await audit.write({
        user,
        action: 'plugin.source.link',
        ok: true,
        detail: { plugin: rel, url: parsed.url, kind: parsed.kind },
      });
    }
    return entry;
  }

  async function unlinkSource(pluginRel, { user }) {
    const rel = assertPluginRel(pluginRel);
    const removed = await sourcesMutex(async () => {
      const store = await loadSourcesStore();
      if (!store.sources[rel]) return false;
      delete store.sources[rel];
      await saveSourcesStore();
      return true;
    });
    if (audit && removed) {
      await audit.write({
        user,
        action: 'plugin.source.unlink',
        ok: true,
        detail: { plugin: rel },
      });
    }
    return { removed };
  }

  async function checkUpdates({ pluginsFilter, user } = {}) {
    const store = await loadSourcesStore();
    const list = await plugins.list();
    const byName = new Map((list.items || []).map((it) => [it.binaryName, it]));
    const filterSet = Array.isArray(pluginsFilter) && pluginsFilter.length > 0
      ? new Set(pluginsFilter.map((p) => String(p || '').trim()))
      : null;

    const targets = Object.values(store.sources).filter((rec) => {
      if (!rec || !rec.plugin || !rec.url) return false;
      if (filterSet && !filterSet.has(rec.plugin)) return false;
      return byName.has(rec.plugin);
    });

    const probeCache = new Map();
    const checkedAt = nowFn();
    let updatesAvailable = 0;
    let errors = 0;

    for (const rec of targets) {
      const localItem = byName.get(rec.plugin);
      const localMyInfo = await readLocalPluginMyInfo(localItem);
      const cacheKey = rec.kind === 'alliedmodders' ? `${rec.url}|${rec.plugin}` : rec.url;
      let probeRes = probeCache.get(cacheKey);
      if (!probeRes) {
        try {
          const parsed = parseSourceUrl(normalizeLinkUrl(rec.url));
          const data = await probeRemoteSource(parsed, { localItem, rec, localMyInfo });
          probeRes = { ok: true, data };
        } catch (err) {
          probeRes = { ok: false, error: err.message || '檢查失敗' };
        }
        probeCache.set(cacheKey, probeRes);
      }

      if (!probeRes.ok) {
        errors += 1;
        rec.lastCheck = {
          checkedAt,
          status: 'error',
          remoteFingerprint: null,
          remoteLabel: null,
          error: probeRes.error,
        };
        continue;
      }

      const { fingerprint, remoteLabel, remoteDate, remoteVersion } = probeRes.data;
      let status = 'up_to_date';
      const localVersion = (localMyInfo && localMyInfo.version) || rec.installedVersion || '';
      const ack = store.acknowledged && store.acknowledged[rec.plugin];
      const verCmp = remoteVersion && localVersion ? compareVersions(remoteVersion, localVersion) : null;
      if (verCmp !== null) {
        status = verCmp > 0 ? 'update_available' : 'up_to_date';
      } else if (rec.installedFingerprint) {
        status = rec.installedFingerprint !== fingerprint ? 'update_available' : 'up_to_date';
      } else {
        const localMtime = Math.max(
          (localItem && localItem.mtime) || 0,
          (localItem && localItem.sourceMtime) || 0,
        );
        if (remoteDate && localMtime > 0 && remoteDate > localMtime + 60000) {
          status = 'update_available';
        } else {
          status = 'up_to_date';
        }
      }
      if (status === 'update_available' && ack) {
        if (remoteVersion && ack.version) {
          const ackVerCmp = compareVersions(remoteVersion, ack.version);
          if (ackVerCmp !== null && ackVerCmp <= 0) status = 'up_to_date';
        } else if (ack.fingerprint && fingerprint === ack.fingerprint) {
          status = 'up_to_date';
        }
      }
      if (status === 'update_available') updatesAvailable += 1;
      rec.lastCheck = {
        checkedAt,
        status,
        remoteFingerprint: fingerprint,
        remoteLabel,
        error: null,
      };
    }

    const repoStore = await loadSourceReposStore();
    const enabledRepos = repoStore.repos.filter((r) => r && r.enabled);
    const repoIndexes = [];
    let catalogChecked = 0;

    if (enabledRepos.length > 0) {
      const unlinkedItems = [];
      for (const localItem of list.items || []) {
        const pluginRel = localItem.binaryName;
        if (filterSet && !filterSet.has(pluginRel)) continue;
        const linked = store.sources[pluginRel];
        if (linked && linked.lastCheck && linked.lastCheck.status !== 'error') continue;
        const localMyInfo = await readLocalPluginMyInfo(localItem);
        unlinkedItems.push({ localItem, localMyInfo });
      }
      const seenRepoKey = new Set();

      for (const repoRec of enabledRepos) {
        if (repoRec.kind === 'github_author') {
          try {
            const authorRepos = await fetchGitHubAuthorRepos(repoRec.owner);
            repoRec.lastIndexedAt = checkedAt;
            repoRec.repoCount = authorRepos.length;
            repoRec.lastError = null;
            let targetsToIndex = [];
            if (authorRepos.length <= 20) {
              targetsToIndex = authorRepos;
            } else {
              const candSet = new Set();
              for (const rName of authorRepos) {
                if (isCollectionRepoName(rName)) candSet.add(rName);
              }
              for (const { localItem, localMyInfo } of unlinkedItems) {
                const matchedNames = matchAuthorRepoNamesForPlugin(authorRepos, {
                  pluginRel: localItem.binaryName,
                  myinfoName: (localMyInfo && localMyInfo.name) || '',
                });
                for (const name of matchedNames) candSet.add(name);
              }
              targetsToIndex = Array.from(candSet).slice(0, 35);
            }
            const uniqueTargets = [];
            for (const rName of targetsToIndex) {
              const rKey = `${repoRec.owner.toLowerCase()}/${rName.toLowerCase()}`;
              if (seenRepoKey.has(rKey)) continue;
              seenRepoKey.add(rKey);
              uniqueTargets.push(rName);
            }
            let totalSpFound = 0;
            const concurrency = 5;
            for (let off = 0; off < uniqueTargets.length; off += concurrency) {
              const batch = uniqueTargets.slice(off, off + concurrency);
              const results = await Promise.all(batch.map(async (rName) => {
                try {
                  return await indexSourceRepo({
                    id: `${repoRec.id}/${rName.toLowerCase()}`,
                    owner: repoRec.owner,
                    repo: rName,
                    ref: '',
                    subpath: '',
                  });
                } catch {
                  return null;
                }
              }));
              for (const subIdx of results) {
                if (!subIdx) continue;
                totalSpFound += subIdx.totalSp;
                repoIndexes.push(subIdx);
              }
            }
            repoRec.pluginCount = totalSpFound;
          } catch (err) {
            repoRec.lastIndexedAt = checkedAt;
            repoRec.lastError = err.message || '無法讀取作者專案清單';
            errors += 1;
          }
        } else {
          try {
            const rKey = `${repoRec.owner.toLowerCase()}/${repoRec.repo.toLowerCase()}`;
            seenRepoKey.add(rKey);
            const idx = await indexSourceRepo(repoRec);
            repoRec.lastIndexedAt = checkedAt;
            repoRec.lastSha = idx.sha;
            repoRec.pluginCount = idx.totalSp;
            repoRec.lastError = null;
            repoIndexes.push(idx);
          } catch (err) {
            repoRec.lastIndexedAt = checkedAt;
            repoRec.lastError = err.message || '索引失敗';
            errors += 1;
          }
        }
      }
    }

    if (!store.catalogMatches || typeof store.catalogMatches !== 'object') {
      store.catalogMatches = {};
    }
    const nextCatalogMatches = filterSet ? { ...store.catalogMatches } : {};

    if (repoIndexes.length > 0) {
      for (const localItem of list.items || []) {
        const pluginRel = localItem.binaryName;
        if (filterSet && !filterSet.has(pluginRel)) continue;
        const linked = store.sources[pluginRel];
        if (linked && linked.lastCheck && linked.lastCheck.status !== 'error') continue;
        const match = await probeFromSourceRepos(localItem, repoIndexes);
        if (!match) {
          delete nextCatalogMatches[pluginRel];
          continue;
        }
        catalogChecked += 1;
        const localMyInfo = await readLocalPluginMyInfo(localItem);
        const localVersion = (localMyInfo && localMyInfo.version) || (linked && linked.installedVersion) || '';
        const ack = store.acknowledged && store.acknowledged[pluginRel];
        const verCmp = match.remoteVersion && localVersion ? compareVersions(match.remoteVersion, localVersion) : null;
        let status = 'up_to_date';
        if (verCmp !== null) {
          status = verCmp > 0 ? 'update_available' : 'up_to_date';
        }
        if (status === 'update_available' && ack) {
          if (match.remoteVersion && ack.version) {
            const ackVerCmp = compareVersions(match.remoteVersion, ack.version);
            if (ackVerCmp !== null && ackVerCmp <= 0) status = 'up_to_date';
          } else if (ack.fingerprint && match.fingerprint === ack.fingerprint) {
            status = 'up_to_date';
          }
        }
        if (status === 'update_available') updatesAvailable += 1;
        nextCatalogMatches[pluginRel] = {
          plugin: pluginRel,
          repoId: match.repoId,
          repoLabel: match.repoLabel,
          spPath: match.spPath,
          installUrl: match.installUrl,
          remoteVersion: match.remoteVersion,
          remoteLabel: match.remoteLabel,
          remoteFingerprint: match.fingerprint,
          status,
          checkedAt,
        };
      }
    }
    store.catalogMatches = nextCatalogMatches;

    await sourcesMutex(async () => {
      store.lastCheckedAt = checkedAt;
      await saveSourcesStore();
      if (enabledRepos.length > 0) {
        await saveSourceReposStore();
      }
    });

    if (audit) {
      await audit.write({
        user: user || '',
        action: 'plugin.updates.check',
        ok: errors === 0,
        detail: { checked: targets.length, catalogChecked, updatesAvailable, errors },
      });
    }

    return {
      ok: true,
      checked: targets.length + catalogChecked,
      catalogChecked,
      updatesAvailable,
      errors,
      lastCheckedAt: checkedAt,
      sources: store.sources,
      catalogMatches: store.catalogMatches,
      sourceRepos: repoStore.repos,
    };
  }

  return {
    stageUrl,
    stageUpload,
    addFilesToSession,
    updateSessionPlan,
    getSessionDiff,
    applySession,
    acknowledgeSession,
    discardSession,
    recompileBatch,
    getSourcesState,
    linkSource,
    unlinkSource,
    checkUpdates,
    listSourceRepos,
    addSourceRepo,
    updateSourceRepo,
    removeSourceRepo,
  };
}

module.exports = {
  createPluginInstaller,
  parseSourceUrl,
  parseAlliedModdersHtml,
  classifySingleFile,
  parseSpIncludes,
  extractSharedPluginFile,
  classifyIncDiff,
  assertSafeTargetRel,
  TARGET_DIR_OPTIONS,
  normalizePluginMatchName,
  parseNewstatsIndexHtml,
  matchNewstatsAddon,
  parseNewstatsAddonVersionsHtml,
  compareVersions,
  inferPluginInstallUrl,
  parseSourceRepoUrl,
  parseGitHubAuthorReposHtml,
  matchAuthorRepoNamesForPlugin,
  isCollectionRepoName,
};
