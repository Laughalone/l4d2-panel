'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { resolveInside, isInside, assertExtension } = require('./safe-path');
const { PanelError } = require('./errors');
const { analyzeNewlines } = require('./textutil');

const CFG_EXT = new Set(['.cfg']);
const MAX_VALUE_LENGTH = 512;
const MAX_HELP_LINES = 10;

function unescapeStringLiteral(raw) {
  return raw.replace(/\\(.)/g, (_m, ch) => {
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    return ch;
  });
}

function stripCommentsPreserveLines(source) {
  const out = [];
  const codeMask = [];
  const len = source.length;
  let i = 0;
  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(ch);
      codeMask.push(false);
      i += 1;
      while (i < len) {
        const c = source[i];
        out.push(c);
        codeMask.push(false);
        if (c === '\\' && i + 1 < len) {
          i += 1;
          out.push(source[i]);
          codeMask.push(false);
          i += 1;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      codeMask.push(true, true);
      i += 2;
      while (i < len && source[i] !== '\n') {
        out.push(source[i] === '\r' ? '\r' : ' ');
        codeMask.push(true);
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      codeMask.push(true, true);
      i += 2;
      while (i < len) {
        if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          out.push(' ', ' ');
          codeMask.push(true, true);
          i += 2;
          break;
        }
        out.push(source[i] === '\n' || source[i] === '\r' ? source[i] : ' ');
        codeMask.push(true);
        i += 1;
      }
      continue;
    }
    out.push(ch);
    codeMask.push(true);
    i += 1;
  }
  return { text: out.join(''), codeMask };
}

function collectStringDefines(stripped) {
  const defines = new Map();
  const re = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+"((?:[^"\\]|\\.)*)"[ \t]*$/gm;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    defines.set(match[1], unescapeStringLiteral(match[2]));
  }
  return defines;
}

function splitTopLevelArgs(argText) {
  const trimmed = argText.trim();
  if (!trimmed) return [];
  const args = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let i = 0;
  while (i < argText.length) {
    const ch = argText[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < argText.length) {
        if (argText[i] === '\\' && i + 1 < argText.length) {
          i += 2;
          continue;
        }
        const c = argText[i];
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      args.push(argText.slice(start, i).trim());
      start = i + 1;
    }
    i += 1;
  }
  args.push(argText.slice(start).trim());
  return args;
}

function isIdentChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_]/.test(ch);
}

function findMatchingParen(text, openIndex) {
  let depth = 0;
  let i = openIndex;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) {
          i += 2;
          continue;
        }
        const c = text[i];
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function isValidCfgSegment(seg) {
  if (typeof seg !== 'string' || seg.length === 0 || seg.length > 128) return false;
  if (!/^[A-Za-z0-9_.-]+$/.test(seg)) return false;
  if (seg === '.' || seg === '..' || seg.includes('..')) return false;
  if (seg.startsWith('.') || seg.endsWith('.') || seg.startsWith('-')) return false;
  return true;
}

function isValidCfgName(name) {
  return isValidCfgSegment(name);
}

function isValidCfgFolder(folder) {
  if (typeof folder !== 'string' || folder.length === 0 || folder.length > 128) return false;
  if (folder.startsWith('/') || folder.endsWith('/') || folder.includes('\\') || /^[A-Za-z]:/.test(folder)) {
    return false;
  }
  const parts = folder.split('/');
  return parts.every(isValidCfgSegment);
}

function resolveStringArg(token, defines, defaultValue) {
  if (!token) return { ok: true, value: defaultValue };
  const litMatch = token.match(/^"((?:[^"\\]|\\.)*)"$/);
  if (litMatch) {
    const val = unescapeStringLiteral(litMatch[1]);
    return { ok: true, value: val === '' ? defaultValue : val };
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) {
    if (defines.has(token)) {
      const val = defines.get(token);
      return { ok: true, value: val === '' ? defaultValue : val };
    }
    return { ok: false, error: 'UNRESOLVED', token };
  }
  return { ok: false, error: 'UNRESOLVED', token };
}

function findAutoExecConfig(sourceText, pluginBase) {
  const source = String(sourceText || '');
  const base = String(pluginBase || '').replace(/\.smx$/i, '').replace(/\.sp$/i, '');
  const { text: stripped, codeMask } = stripCommentsPreserveLines(source);
  const defines = collectStringDefines(stripped);

  const target = 'AutoExecConfig';
  let searchFrom = 0;
  let foundStart = -1;
  let openParen = -1;
  let closeParen = -1;

  while (searchFrom < stripped.length) {
    const idx = stripped.indexOf(target, searchFrom);
    if (idx === -1) break;
    searchFrom = idx + target.length;
    if (!codeMask[idx]) continue;
    if (idx > 0 && (isIdentChar(stripped[idx - 1]) || stripped[idx - 1] === '.')) continue;
    const afterName = idx + target.length;
    if (afterName < stripped.length && isIdentChar(stripped[afterName])) continue;

    // Skip declarations like "native void AutoExecConfig("
    const before = stripped.slice(Math.max(0, idx - 40), idx);
    if (/\bnative\s+(?:[A-Za-z_][A-Za-z0-9_]*\s+)?$/.test(before)) continue;

    let j = afterName;
    while (j < stripped.length && /\s/.test(stripped[j])) j += 1;
    if (stripped[j] !== '(') continue;
    const end = findMatchingParen(stripped, j);
    if (end === -1) continue;
    foundStart = idx;
    openParen = j;
    closeParen = end;
    break;
  }

  if (foundStart === -1) {
    return { found: false };
  }

  let line = 1;
  for (let i = 0; i < foundStart; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  const raw = source.slice(foundStart, closeParen + 1);
  const argText = stripped.slice(openParen + 1, closeParen);
  const args = splitTopLevelArgs(argText);

  const defaultName = `plugin.${base}`;
  const defaultFolder = 'sourcemod';

  const nameRes = resolveStringArg(args[1] || '', defines, defaultName);
  if (!nameRes.ok) {
    return {
      found: true,
      name: null,
      folder: null,
      cfgRel: null,
      line,
      raw,
      error: nameRes.error,
      token: nameRes.token,
    };
  }

  const folderRes = resolveStringArg(args[2] || '', defines, defaultFolder);
  if (!folderRes.ok) {
    return {
      found: true,
      name: nameRes.value,
      folder: null,
      cfgRel: null,
      line,
      raw,
      error: folderRes.error,
      token: folderRes.token,
    };
  }

  const name = nameRes.value;
  const folder = folderRes.value;
  if (!isValidCfgName(name) || !isValidCfgFolder(folder)) {
    return {
      found: true,
      name,
      folder,
      cfgRel: null,
      line,
      raw,
      error: 'INVALID_PATH',
    };
  }

  return {
    found: true,
    name,
    folder,
    cfgRel: `${folder}/${name}.cfg`,
    line,
    raw,
  };
}

function splitLinesExact(body) {
  const lines = [];
  let start = 0;
  let i = 0;
  while (i < body.length) {
    if (body[i] === '\r' && i + 1 < body.length && body[i + 1] === '\n') {
      lines.push({ raw: body.slice(start, i), eol: '\r\n' });
      i += 2;
      start = i;
    } else if (body[i] === '\n') {
      lines.push({ raw: body.slice(start, i), eol: '\n' });
      i += 1;
      start = i;
    } else {
      i += 1;
    }
  }
  if (start < body.length || lines.length === 0) {
    lines.push({ raw: body.slice(start), eol: '' });
  }
  return lines;
}

function splitValueAndComment(rest) {
  let inQuotes = false;
  let commentPos = -1;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && ch === '/' && i + 1 < rest.length && rest[i + 1] === '/') {
      commentPos = i;
      break;
    }
  }
  let beforeComment;
  let commentPart;
  if (commentPos !== -1) {
    beforeComment = rest.slice(0, commentPos);
    commentPart = rest.slice(commentPos);
  } else {
    beforeComment = rest;
    commentPart = '';
  }
  const valuePart = beforeComment.trimEnd();
  const wsBeforeComment = beforeComment.slice(valuePart.length);
  const trailingComment = wsBeforeComment + commentPart;
  if (
    valuePart.length >= 2
    && valuePart[0] === '"'
    && valuePart[valuePart.length - 1] === '"'
    && valuePart.indexOf('"', 1) === valuePart.length - 1
  ) {
    return {
      value: valuePart.slice(1, -1),
      quoted: true,
      trailingComment,
    };
  }
  return {
    value: valuePart,
    quoted: false,
    trailingComment,
  };
}

function parseCfg(text) {
  const input = String(text || '');
  const bom = input.charCodeAt(0) === 0xfeff;
  const body = bom ? input.slice(1) : input;
  const eol = analyzeNewlines(body);
  const lines = splitLinesExact(body);
  const entries = [];
  let pendingComments = [];

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].raw;
    const trimmed = raw.trim();
    if (trimmed === '') {
      pendingComments = [];
      continue;
    }
    if (trimmed.startsWith('//')) {
      pendingComments.push(trimmed.slice(2).trim());
      continue;
    }
    const help = pendingComments.slice(-MAX_HELP_LINES).join('\n');
    pendingComments = [];

    const match = raw.match(/^([ \t]*)(\S+)([ \t]*)(.*)$/);
    if (!match) continue;
    const leadingWhitespace = match[1];
    const name = match[2];
    const separator = match[3];
    const rest = match[4];
    const { value, quoted, trailingComment } = splitValueAndComment(rest);
    // Only plain `cvar value` lines are editable; KeyValues blocks, braces, and
    // values that already contain quotes are listed read-only so a save can never
    // break the file structure.
    const editable = /^[A-Za-z0-9_.-]+$/.test(name) && !value.includes('"') && !/[;\r\n\0]/.test(value);
    entries.push({
      index,
      name,
      value,
      quoted,
      editable,
      trailingComment,
      help,
      leadingWhitespace,
      separator,
    });
  }

  return {
    bom,
    newline: eol === '\r\n' ? 'crlf' : 'lf',
    eol,
    lines,
    entries,
  };
}

function assertValidCfgValue(value) {
  if (typeof value !== 'string') {
    throw new PanelError('設定值必須是字串。', 'BAD_VALUE', 400);
  }
  if (value.length > MAX_VALUE_LENGTH) {
    throw new PanelError(`設定值不可超過 ${MAX_VALUE_LENGTH} 字。`, 'BAD_VALUE', 400);
  }
  if (/[\r\n\0";\u0000-\u001f\u007f]/.test(value)) {
    throw new PanelError('設定值含有不允許的字元（不可含引號、分號、換行或控制字元）。', 'BAD_VALUE', 400);
  }
}

function applyCfgChanges(text, changes) {
  if (typeof text !== 'string') {
    throw new PanelError('設定檔內容無效。', 'BAD_TEXT', 400);
  }
  if (text.includes('\uFFFD')) {
    throw new PanelError('設定檔不是有效的 UTF-8 編碼，為避免毀損檔案已拒絕儲存。', 'INVALID_UTF8', 400);
  }
  if (!Array.isArray(changes)) {
    throw new PanelError('變更清單格式不正確。', 'BAD_CHANGES', 400);
  }
  const parsed = parseCfg(text);
  const byIndex = new Map(parsed.entries.map((entry) => [entry.index, entry]));
  const seen = new Set();
  const changed = [];

  for (const change of changes) {
    if (!change || !Number.isInteger(change.index) || typeof change.name !== 'string') {
      throw new PanelError('變更項目格式不正確。', 'BAD_CHANGES', 400);
    }
    if (seen.has(change.index)) {
      throw new PanelError('同一個行號不可重複修改。', 'BAD_CHANGES', 400);
    }
    seen.add(change.index);
    const entry = byIndex.get(change.index);
    if (!entry || entry.name !== change.name) {
      throw new PanelError('設定檔已被修改（行號與設定名稱不符），請重新載入後再儲存。', 'CONFLICT', 409);
    }
    if (change.value === entry.value) continue;
    if (!entry.editable) {
      throw new PanelError(`「${entry.name}」這一行不是一般的 cvar 設定，無法在面板修改。`, 'NOT_EDITABLE', 400);
    }
    assertValidCfgValue(change.value);

    const sep = entry.separator || ' ';
    parsed.lines[entry.index].raw = `${entry.leadingWhitespace}${entry.name}${sep}"${change.value}"${entry.trailingComment}`;
    changed.push({
      index: entry.index,
      name: entry.name,
      oldValue: entry.value,
      value: change.value,
    });
  }

  const nextText = (parsed.bom ? '\uFEFF' : '') + parsed.lines.map((line) => line.raw + line.eol).join('');
  return { text: nextText, changed };
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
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

async function resolveCfgFile(paths, cfgRel) {
  if (typeof cfgRel !== 'string' || !cfgRel) {
    throw new PanelError('設定檔路徑不合法。', 'PATH_ESCAPE', 400);
  }
  assertExtension(cfgRel, CFG_EXT);
  const resolved = await resolveInside(paths.cfg, cfgRel);
  const gameRel = path.relative(paths.gameDir, resolved.abs).split(path.sep).join('/');
  if (!gameRel || gameRel.startsWith('..') || path.isAbsolute(gameRel)) {
    throw new PanelError('設定檔路徑超出遊戲目錄。', 'PATH_ESCAPE', 400);
  }
  return {
    abs: resolved.abs,
    rootReal: resolved.rootReal,
    exists: resolved.exists,
    gameRel,
  };
}

async function readCfgFile(abs, maxBytes) {
  const st = await fs.stat(abs);
  if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
  if (st.size > maxBytes) throw new PanelError('設定檔太大，無法在面板編輯。', 'TOO_LARGE', 400);
  const buf = await fs.readFile(abs);
  if (buf.includes(0)) throw new PanelError('設定檔含有二進位內容，已拒絕開啟。', 'BINARY', 400);
  const hash = sha256Hex(buf);
  const text = buf.toString('utf8');
  const invalidUtf8 = text.includes('\uFFFD');
  const parsed = parseCfg(text);
  return {
    text,
    hash,
    mtime: Math.round(st.mtimeMs),
    size: st.size,
    invalidUtf8,
    bom: parsed.bom,
    newline: parsed.newline,
    entries: parsed.entries.map((entry) => ({
      index: entry.index,
      name: entry.name,
      value: entry.value,
      quoted: entry.quoted,
      editable: entry.editable,
      trailingComment: entry.trailingComment,
      help: entry.help,
    })),
  };
}

async function saveCfgFile({ abs, rootReal, gameRel, changes, expectedHash, maxBytes, user, backups }) {
  const st = await fs.stat(abs);
  if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
  if (st.size > maxBytes) throw new PanelError('設定檔太大，無法編輯。', 'TOO_LARGE', 400);
  const currentBuf = await fs.readFile(abs);
  if (currentBuf.includes(0)) throw new PanelError('設定檔含有二進位內容，已拒絕儲存。', 'BINARY', 400);
  const currentHash = sha256Hex(currentBuf);
  if (typeof expectedHash !== 'string' || !expectedHash || currentHash !== expectedHash) {
    throw new PanelError('設定檔已被其他程式修改，請重新載入後再儲存。', 'CONFLICT', 409);
  }
  const currentText = currentBuf.toString('utf8');
  const { text: nextText, changed } = applyCfgChanges(currentText, changes);
  if (changed.length === 0) {
    return {
      unchanged: true,
      changed: [],
      hash: currentHash,
      mtime: Math.round(st.mtimeMs),
      backup: null,
    };
  }
  const nextBuf = Buffer.from(nextText, 'utf8');
  if (nextBuf.length > maxBytes) {
    throw new PanelError('儲存後的內容超過大小限制。', 'TOO_LARGE', 400);
  }
  const backup = await backups.add({
    kind: 'plugin-cfg',
    gameRel,
    user,
    sourceAbs: abs,
  });
  const tmp = `${abs}.panel-tmp`;
  if (!isInside(rootReal, tmp)) throw new PanelError('暫存寫入路徑不合法。', 'PATH_ESCAPE', 500);
  try {
    await fs.writeFile(tmp, nextBuf);
    await replaceFile(tmp, abs);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  const newSt = await fs.stat(abs);
  return {
    unchanged: false,
    changed,
    hash: sha256Hex(nextBuf),
    mtime: Math.round(newSt.mtimeMs),
    backup,
  };
}

module.exports = {
  findAutoExecConfig,
  parseCfg,
  applyCfgChanges,
  resolveCfgFile,
  readCfgFile,
  saveCfgFile,
  isValidCfgName,
  isValidCfgFolder,
  sha256Hex,
};
