'use strict';

const fs = require('fs/promises');
const path = require('path');
const { resolveInside, normalizeRelative, extensionOf, isInside } = require('./safe-path');
const { PanelError } = require('./errors');
const { formatDiff } = require('./diffutil');
const { analyzeNewlines, applyNewline } = require('./textutil');

const DEFAULT_MAX_LIST_ENTRIES = 2000;

const TEXT_EXTS = new Set([
  '.cfg', '.txt', '.ini', '.vdf', '.kv', '.nut',
  '.sp', '.inc',
  '.json', '.xml', '.yml', '.yaml', '.md', '.log',
  '.res', '.lst', '.csv', '.toml', '.js', '.mjs', '.cjs',
  '.bat', '.cmd', '.sh', '.ps1', '.conf', '.properties', '.inf', '.rc',
]);

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function isTextLikeName(rel) {
  const base = path.posix.basename(String(rel || '').replace(/\\/g, '/')).toLowerCase();
  if (!base) return false;
  const ext = extensionOf(base);
  if (!ext) return true;
  if (ext === '.bak') {
    const inner = base.slice(0, -4);
    const innerExt = extensionOf(inner);
    return innerExt ? TEXT_EXTS.has(innerExt) : false;
  }
  return TEXT_EXTS.has(ext);
}

function looksLikeBinary(buf, { strict = false } = {}) {
  if (buf.includes(0)) return true;
  if (!strict || buf.length === 0) return false;
  const limit = Math.min(buf.length, 8192);
  let weird = 0;
  for (let i = 0; i < limit; i += 1) {
    const b = buf[i];
    if (b < 9 || (b >= 14 && b < 32) || b === 127) weird += 1;
  }
  return weird / limit > 0.1;
}

function isValidUtf8(buf) {
  try {
    utf8FatalDecoder.decode(buf);
    return true;
  } catch {
    return false;
  }
}

function createFileService({ paths, config }) {
  const maxListEntries = Number.isInteger(config?.limits?.maxListEntries) && config.limits.maxListEntries > 0
    ? config.limits.maxListEntries
    : DEFAULT_MAX_LIST_ENTRIES;

  function rootAbs(rootId) {
    if (rootId === 'game') {
      const gameAbs = paths.allow?.game || paths.gameDir;
      if (gameAbs) return gameAbs;
    }
    const abs = paths.allow?.[rootId];
    if (!abs) throw new PanelError('這個目錄不在允許清單內。', 'ROOT_DENIED', 403);
    return abs;
  }

  async function gameRelOf(abs) {
    const gameReal = await fs.realpath(paths.gameDir).catch(() => path.resolve(paths.gameDir));
    let rel = path.relative(gameReal, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      rel = path.relative(paths.gameDir, abs).split(path.sep).join('/');
    }
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new PanelError('路徑超出遊戲目錄。', 'PATH_ESCAPE', 400);
    }
    return rel;
  }

  function buildBuffer(body) {
    if (!body || typeof body.text !== 'string') throw new PanelError('內容必須是文字。', 'BAD_TEXT', 400);
    if (body.text.includes('\0')) throw new PanelError('內容含有不允許的字元。', 'BINARY', 400);
    const newline = body.newline === 'crlf' ? '\r\n' : '\n';
    let out = applyNewline(body.text, newline);
    if (body.bom === true) out = `\uFEFF${out}`;
    const buf = Buffer.from(out, 'utf8');
    if (buf.length > config.limits.maxEditBytes) throw new PanelError('內容超過大小限制。', 'TOO_LARGE', 400);
    return buf;
  }

  async function replaceFile(tmp, dest) {
    try {
      await fs.rename(tmp, dest);
    } catch (err) {
      if (err.code !== 'EXDEV' && err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
      await fs.copyFile(tmp, dest);
      await fs.rm(tmp, { force: true });
    }
  }

  function roots() {
    return [{ id: 'game', label: 'left4dead2' }];
  }

  async function list(rootId, rel) {
    const root = rootAbs(rootId);
    let dirAbs;
    let dirRel = '';
    if (rel) {
      const parts = normalizeRelative(rel);
      const resolved = await resolveInside(root, rel);
      if (!resolved.exists) throw new PanelError('找不到目錄。', 'NOT_FOUND', 404);
      const st = await fs.stat(resolved.abs);
      if (!st.isDirectory()) throw new PanelError('這不是目錄。', 'NOT_DIR', 400);
      dirAbs = resolved.abs;
      dirRel = parts.join('/');
    } else {
      try {
        const rootReal = await fs.realpath(root);
        const st = await fs.stat(rootReal);
        if (!st.isDirectory()) throw new PanelError('設定的路徑不是目錄。', 'ROOT_NOT_DIR', 400);
        dirAbs = rootReal;
      } catch (err) {
        if (err instanceof PanelError) throw err;
        if (err.code === 'ENOENT') {
          throw new PanelError('目錄不存在，請檢查 config.json 的路徑設定。', 'ROOT_MISSING', 404);
        }
        throw err;
      }
    }

    const entries = await fs.readdir(dirAbs, { withFileTypes: true });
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
      const childRel = dirRel ? `${dirRel}/${ent.name}` : ent.name;
      try {
        await resolveInside(root, childRel);
      } catch (err) {
        if (err.code === 'PATH_ESCAPE' || err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM') {
          continue;
        }
        throw err;
      }
      if (dirs.length + files.length >= maxListEntries) {
        truncated = true;
        break;
      }
      dirs.push({ name: ent.name, path: childRel });
    }

    if (!truncated) {
      for (const ent of candFiles) {
        const childRel = dirRel ? `${dirRel}/${ent.name}` : ent.name;
        let resolved;
        try {
          resolved = await resolveInside(root, childRel);
        } catch (err) {
          if (err.code === 'PATH_ESCAPE' || err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM') {
            continue;
          }
          throw err;
        }
        let st;
        try {
          st = await fs.stat(resolved.abs);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        if (dirs.length + files.length >= maxListEntries) {
          truncated = true;
          break;
        }
        files.push({ name: ent.name, path: childRel, size: st.size, mtime: Math.round(st.mtimeMs) });
      }
    }

    return {
      root: rootId,
      path: dirRel,
      dirs,
      files,
      truncated,
      ...(truncated ? { truncatedNote: `此目錄項目過多，僅顯示前 ${maxListEntries} 筆。` } : {}),
    };
  }

  async function read(rootId, rel) {
    const root = rootAbs(rootId);
    const parts = normalizeRelative(rel);
    const normPath = parts.join('/');
    const resolved = await resolveInside(root, rel);
    if (!resolved.exists) throw new PanelError('找不到檔案。', 'NOT_FOUND', 404);
    const st = await fs.stat(resolved.abs);
    if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
    const gameRel = await gameRelOf(resolved.abs);
    const mtime = Math.round(st.mtimeMs);
    const size = st.size;

    if (!isTextLikeName(normPath)) {
      return {
        root: rootId,
        path: normPath,
        readable: false,
        reason: 'BINARY',
        size,
        mtime,
        gameRel,
      };
    }
    if (size > config.limits.maxEditBytes) {
      return {
        root: rootId,
        path: normPath,
        readable: false,
        reason: 'TOO_LARGE',
        size,
        mtime,
        gameRel,
      };
    }
    const buf = await fs.readFile(resolved.abs);
    const noExt = !extensionOf(normPath);
    if (looksLikeBinary(buf, { strict: noExt })) {
      return {
        root: rootId,
        path: normPath,
        readable: false,
        reason: 'BINARY',
        size,
        mtime,
        gameRel,
      };
    }
    const invalidUtf8 = !isValidUtf8(buf);
    let text = buf.toString('utf8');
    const bom = text.charCodeAt(0) === 0xfeff;
    if (bom) text = text.slice(1);
    const newline = analyzeNewlines(text);
    return {
      root: rootId,
      path: normPath,
      readable: true,
      invalidUtf8,
      text: text.replace(/\r\n/g, '\n'),
      newline: newline === '\r\n' ? 'crlf' : 'lf',
      bom,
      mtime,
      size,
      gameRel,
    };
  }

  async function loadOriginal(resolved, normPath) {
    if (!resolved.exists) return Buffer.alloc(0);
    const st = await fs.stat(resolved.abs);
    if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
    if (st.size > config.limits.maxEditBytes) throw new PanelError('檔案太大，無法在面板編輯。', 'TOO_LARGE', 400);
    const buf = await fs.readFile(resolved.abs);
    if (looksLikeBinary(buf, { strict: !extensionOf(normPath) })) {
      throw new PanelError('檔案含有二進位內容，無法在面板編輯。', 'BINARY', 400);
    }
    if (!isValidUtf8(buf)) {
      throw new PanelError('檔案不是有效的 UTF-8 編碼，為避免毀損檔案已拒絕儲存。', 'INVALID_UTF8', 400);
    }
    return buf;
  }

  async function preview(rootId, rel, body) {
    const root = rootAbs(rootId);
    const parts = normalizeRelative(rel);
    const normPath = parts.join('/');
    const resolved = await resolveInside(root, rel);
    if (!isTextLikeName(normPath)) throw new PanelError('這個副檔名不允許編輯。', 'EXT_DENIED', 400);
    const original = await loadOriginal(resolved, normPath);
    const next = buildBuffer(body);
    const left = original.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const right = next.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const diff = formatDiff(left, right);
    const changed = !original.equals(next);
    return { ...diff, changed, newlineOnly: changed && !diff.changed };
  }

  async function save(rootId, rel, body, { user, backups }) {
    const root = rootAbs(rootId);
    const parts = normalizeRelative(rel);
    const normPath = parts.join('/');
    const resolved = await resolveInside(root, rel);
    if (!isTextLikeName(normPath)) throw new PanelError('這個副檔名不允許編輯。', 'EXT_DENIED', 400);
    const buf = buildBuffer(body);
    let currentMtime = null;
    if (resolved.exists) {
      const st = await fs.stat(resolved.abs);
      if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
      if (st.size > config.limits.maxEditBytes) throw new PanelError('檔案太大，無法在面板編輯。', 'TOO_LARGE', 400);
      currentMtime = Math.round(st.mtimeMs);
      const current = await fs.readFile(resolved.abs);
      if (looksLikeBinary(current, { strict: !extensionOf(normPath) })) {
        throw new PanelError('檔案含有二進位內容，無法在面板編輯。', 'BINARY', 400);
      }
      if (!isValidUtf8(current)) {
        throw new PanelError('檔案不是有效的 UTF-8 編碼，為避免毀損檔案已拒絕儲存。', 'INVALID_UTF8', 400);
      }
      if (body.baseMtime == null || Math.abs(Number(body.baseMtime) - currentMtime) > 2) {
        throw new PanelError('檔案已被其他程式修改，請重新載入後再儲存。', 'CONFLICT', 409);
      }
      if (current.equals(buf)) return { unchanged: true, mtime: currentMtime, gameRel: await gameRelOf(resolved.abs) };
    } else if (body.baseMtime != null) {
      throw new PanelError('檔案不存在，無法以舊的修改時間覆蓋。', 'CONFLICT', 409);
    } else {
      const parent = path.dirname(resolved.abs);
      if (!isInside(resolved.rootReal, parent)) throw new PanelError('路徑不在允許的目錄內。', 'PATH_ESCAPE', 400);
      await fs.mkdir(parent, { recursive: true });
    }
    const gameRel = await gameRelOf(resolved.abs);
    let backup = null;
    if (resolved.exists) {
      backup = await backups.add({ kind: 'file-save', gameRel, user, sourceAbs: resolved.abs });
    }
    const tmp = `${resolved.abs}.panel-tmp`;
    if (!isInside(resolved.rootReal, tmp)) throw new PanelError('暫存寫入路徑不合法。', 'PATH_ESCAPE', 500);
    try {
      await fs.writeFile(tmp, buf);
      await replaceFile(tmp, resolved.abs);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    const st = await fs.stat(resolved.abs);
    return { unchanged: false, backup, mtime: Math.round(st.mtimeMs), gameRel };
  }

  return { roots, list, read, preview, save };
}

module.exports = { createFileService, isTextLikeName, looksLikeBinary, isValidUtf8 };
