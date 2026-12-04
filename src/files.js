'use strict';

const fs = require('fs/promises');
const path = require('path');
const { resolveInside, assertExtension, isInside } = require('./safe-path');
const { PanelError } = require('./errors');
const { formatDiff } = require('./diffutil');
const { analyzeNewlines, applyNewline } = require('./textutil');

const EXT = {
  cfg: new Set(['.cfg', '.txt', '.ini', '.vdf', '.kv', '.nut']),
  'sourcemod-configs': new Set(['.cfg', '.txt', '.ini', '.json', '.vdf', '.kv', '.nut']),
  scripting: new Set(['.sp', '.inc']),
};

const LABELS = {
  cfg: 'cfg（伺服器設定）',
  'sourcemod-configs': 'addons/sourcemod/configs',
  scripting: 'scripting（.sp / .inc）',
};

function createFileService({ paths, config }) {
  function rootAbs(rootId) {
    const abs = paths.allow[rootId];
    if (!abs) throw new PanelError('這個目錄不在編輯允許清單內。', 'ROOT_DENIED', 403);
    return abs;
  }

  function exts(rootId) {
    return EXT[rootId] || new Set();
  }

  function gameRelOf(abs) {
    const rel = path.relative(paths.gameDir, abs).split(path.sep).join('/');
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
      if (err.code !== 'EXDEV' && err.code !== 'EEXIST') throw err;
      await fs.copyFile(tmp, dest);
      await fs.rm(tmp, { force: true });
    }
  }

  function roots() {
    return Object.keys(paths.allow).map((id) => ({ id, label: LABELS[id] || id }));
  }

  async function list(rootId, rel) {
    const root = rootAbs(rootId);
    let dirAbs = root;
    let dirRel = '';
    if (rel) {
      const resolved = await resolveInside(root, rel);
      const st = await fs.stat(resolved.abs);
      if (!st.isDirectory()) throw new PanelError('這不是目錄。', 'NOT_DIR', 400);
      dirAbs = resolved.abs;
      dirRel = rel.replace(/\\/g, '/');
    } else {
      try {
        const st = await fs.stat(root);
        if (!st.isDirectory()) throw new PanelError('設定的路徑不是目錄。', 'ROOT_NOT_DIR', 400);
      } catch (err) {
        if (err instanceof PanelError) throw err;
        if (err.code === 'ENOENT') {
          throw new PanelError('目錄不存在，請檢查 config.json 的路徑設定。', 'ROOT_MISSING', 404);
        }
        throw err;
      }
    }
    const entries = await fs.readdir(dirAbs, { withFileTypes: true });
    const dirs = [];
    const files = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink() || ent.name.startsWith('.') || ent.name.startsWith('-')) continue;
      const childRel = dirRel ? `${dirRel}/${ent.name}` : ent.name;
      let resolved;
      try {
        resolved = await resolveInside(root, childRel);
      } catch (err) {
        if (err.code === 'PATH_ESCAPE') continue;
        throw err;
      }
      if (ent.isDirectory()) {
        dirs.push({ name: ent.name, path: childRel });
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!exts(rootId).has(ext)) continue;
      let st;
      try {
        st = await fs.stat(resolved.abs);
      } catch {
        continue;
      }
      files.push({ name: ent.name, path: childRel, size: st.size, mtime: Math.round(st.mtimeMs) });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    files.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    return { root: rootId, path: dirRel, dirs, files };
  }

  async function read(rootId, rel) {
    const root = rootAbs(rootId);
    assertExtension(rel, exts(rootId));
    const resolved = await resolveInside(root, rel);
    if (!resolved.exists) throw new PanelError('找不到檔案。', 'NOT_FOUND', 404);
    const st = await fs.stat(resolved.abs);
    if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
    if (st.size > config.limits.maxEditBytes) throw new PanelError('檔案太大，無法在面板編輯。', 'TOO_LARGE', 400);
    const buf = await fs.readFile(resolved.abs);
    if (buf.includes(0)) throw new PanelError('檔案含有二進位內容，已拒絕開啟。', 'BINARY', 400);
    let text = buf.toString('utf8');
    const bom = text.charCodeAt(0) === 0xfeff;
    if (bom) text = text.slice(1);
    const newline = analyzeNewlines(text);
    return {
      root: rootId,
      path: rel.replace(/\\/g, '/'),
      text: text.replace(/\r\n/g, '\n'),
      newline: newline === '\r\n' ? 'crlf' : 'lf',
      bom,
      mtime: Math.round(st.mtimeMs),
      size: st.size,
      gameRel: gameRelOf(resolved.abs),
    };
  }

  async function loadOriginal(resolved) {
    if (!resolved.exists) return Buffer.alloc(0);
    const st = await fs.stat(resolved.abs);
    if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
    if (st.size > config.limits.maxEditBytes) throw new PanelError('檔案太大。', 'TOO_LARGE', 400);
    return fs.readFile(resolved.abs);
  }

  async function preview(rootId, rel, body) {
    const root = rootAbs(rootId);
    assertExtension(rel, exts(rootId));
    const resolved = await resolveInside(root, rel);
    const original = await loadOriginal(resolved);
    const next = buildBuffer(body);
    const left = original.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const right = next.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const diff = formatDiff(left, right);
    const changed = !original.equals(next);
    return { ...diff, changed, newlineOnly: changed && !diff.changed };
  }

  async function save(rootId, rel, body, { user, backups }) {
    const root = rootAbs(rootId);
    assertExtension(rel, exts(rootId));
    const resolved = await resolveInside(root, rel);
    const buf = buildBuffer(body);
    let currentMtime = null;
    if (resolved.exists) {
      const st = await fs.stat(resolved.abs);
      if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
      currentMtime = Math.round(st.mtimeMs);
      if (body.baseMtime == null || Math.abs(Number(body.baseMtime) - currentMtime) > 2) {
        throw new PanelError('檔案已被其他程式修改，請重新載入後再儲存。', 'CONFLICT', 409);
      }
      const current = await fs.readFile(resolved.abs);
      if (current.equals(buf)) return { unchanged: true, mtime: currentMtime, gameRel: gameRelOf(resolved.abs) };
    } else if (body.baseMtime != null) {
      throw new PanelError('檔案不存在，無法以舊的修改時間覆蓋。', 'CONFLICT', 409);
    } else {
      const parent = path.dirname(resolved.abs);
      if (!isInside(resolved.rootReal, parent)) throw new PanelError('路徑不在允許的目錄內。', 'PATH_ESCAPE', 400);
      await fs.mkdir(parent, { recursive: true });
    }
    const gameRel = gameRelOf(resolved.abs);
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

module.exports = { createFileService };
