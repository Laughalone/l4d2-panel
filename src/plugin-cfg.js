'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { resolveInside, isInside, assertExtension } = require('./safe-path');
const { PanelError } = require('./errors');
const { analyzeNewlines } = require('./textutil');

const CFG_EXT = new Set(['.cfg']);
const MAX_VALUE_LENGTH = 512;
const MAX_HELP_LENGTH = 4000;
const MAX_HELP_LINES = 40;
const MAX_ATTACHED_COMMENT_LINES = 50;
const CVAR_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const HEADER_COMMENT_RE = /^\/\/\s*(?:This file was (?:auto-generated|created) by |ConVars for plugin )/i;
const META_COMMENT_RE = /^(?:Default|Minimum|Maximum)\s*:/i;

function unescapeStringLiteral(raw) {
  return raw.replace(/\\(.)/g, (_m, ch) => {
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    return ch;
  });
}

function stripCommentsPreserveLines(source) {
  const len = source.length;
  const codeMask = new Uint8Array(len);
  codeMask.fill(1);
  const parts = [];
  let chunkStart = 0;
  let i = 0;
  while (i < len) {
    const ch = source.charCodeAt(i);
    if (ch === 34 || ch === 39) { // '"' or "'"
      const quote = ch;
      codeMask[i] = 0;
      i += 1;
      while (i < len) {
        const c = source.charCodeAt(i);
        codeMask[i] = 0;
        if (c === 92 && i + 1 < len) { // '\\'
          i += 1;
          codeMask[i] = 0;
          i += 1;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === 47 && i + 1 < len) { // '/'
      const next = source.charCodeAt(i + 1);
      if (next === 47) { // '//'
        if (i > chunkStart) parts.push(source.slice(chunkStart, i));
        let end = source.indexOf('\n', i + 2);
        if (end === -1) end = len;
        if (end > i && source.charCodeAt(end - 1) === 13) {
          parts.push(' '.repeat(end - i - 1), '\r');
        } else {
          parts.push(' '.repeat(end - i));
        }
        i = end;
        chunkStart = i;
        continue;
      }
      if (next === 42) { // '/*'
        if (i > chunkStart) parts.push(source.slice(chunkStart, i));
        const close = source.indexOf('*/', i + 2);
        const end = close === -1 ? len : close + 2;
        const segment = source.slice(i, end);
        parts.push(segment.replace(/[^\r\n]/g, ' '));
        i = end;
        chunkStart = i;
        continue;
      }
    }
    i += 1;
  }
  if (chunkStart < len) parts.push(source.slice(chunkStart));
  return { text: parts.join(''), codeMask };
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
  if (!source.includes('AutoExecConfig')) return { found: false };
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

function isHeaderCommentLine(raw) {
  return HEADER_COMMENT_RE.test(String(raw || '').trim());
}

function isMetaCommentText(commentText) {
  return commentText === '-' || META_COMMENT_RE.test(commentText);
}

function formatMetaSummary(metaLines) {
  if (!Array.isArray(metaLines) || metaLines.length === 0) return '';
  const parts = [];
  for (const raw of metaLines) {
    const text = String(raw || '').trim().replace(/^\/\//, '').trim();
    if (!text || text === '-') continue;
    parts.push(text);
  }
  return parts.join(' · ');
}

function serializeCfgEntry(entry) {
  return {
    index: entry.index,
    name: entry.name,
    value: entry.value,
    quoted: entry.quoted,
    editable: entry.editable,
    trailingComment: entry.trailingComment,
    help: entry.help,
    metaLines: entry.metaLines,
    meta: formatMetaSummary(entry.metaLines),
  };
}

// Each parsed entry includes:
// - help: editable description text only (lines before the AutoExecConfig meta suffix)
// - metaLines: full raw comment lines (without EOL) of the meta suffix (`// -`,
//   `// Default: ...`, `// Minimum: ...`, `// Maximum: ...`), preserved verbatim on save
// - commentStart: line index of the first attached comment line, or null if none
// - metaStart: line index where metaLines start (equals entry.index if no metaLines)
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
      if (isHeaderCommentLine(raw)) {
        pendingComments = [];
        continue;
      }
      pendingComments.push({
        index,
        raw,
        text: trimmed.slice(2).trim(),
      });
      continue;
    }
    const attached = pendingComments.length > MAX_ATTACHED_COMMENT_LINES
      ? pendingComments.slice(-MAX_ATTACHED_COMMENT_LINES)
      : pendingComments;
    pendingComments = [];

    const match = raw.match(/^([ \t]*)(\S+)([ \t]*)(.*)$/);
    if (!match) continue;

    let metaIdx = -1;
    for (let i = 0; i < attached.length; i += 1) {
      if (isMetaCommentText(attached[i].text)) {
        metaIdx = i;
        break;
      }
    }
    const helpItems = metaIdx === -1 ? attached : attached.slice(0, metaIdx);
    const metaItems = metaIdx === -1 ? [] : attached.slice(metaIdx);
    const help = helpItems.map((item) => item.text).join('\n');
    const metaLines = metaItems.map((item) => item.raw);
    const commentStart = attached.length > 0 ? attached[0].index : null;
    const metaStart = metaItems.length > 0 ? metaItems[0].index : index;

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
      metaLines,
      commentStart,
      metaStart,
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

function normalizeCfgHelp(help) {
  return help.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function assertValidCfgHelp(help) {
  if (typeof help !== 'string') {
    throw new PanelError('說明文字必須是字串。', 'BAD_VALUE', 400);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(help)) {
    throw new PanelError('說明文字含有不允許的控制字元。', 'BAD_VALUE', 400);
  }
  const normalized = normalizeCfgHelp(help);
  if (normalized.length > MAX_HELP_LENGTH) {
    throw new PanelError(`說明文字不可超過 ${MAX_HELP_LENGTH} 字。`, 'BAD_VALUE', 400);
  }
  if (normalized !== '') {
    const lineCount = normalized.split('\n').length;
    if (lineCount > MAX_HELP_LINES) {
      throw new PanelError(`說明文字不可超過 ${MAX_HELP_LINES} 行。`, 'BAD_VALUE', 400);
    }
  }
  return normalized;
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
  const ops = [];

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

    const hasValue = change.value !== undefined;
    const hasHelp = change.help !== undefined;
    if (hasHelp && typeof change.help !== 'string') {
      throw new PanelError('說明文字必須是字串。', 'BAD_VALUE', 400);
    }

    const valueChanged = hasValue && change.value !== entry.value;
    const normalizedHelp = hasHelp ? normalizeCfgHelp(change.help) : entry.help;
    const helpChanged = hasHelp && normalizedHelp !== entry.help;

    if (!valueChanged && !helpChanged) continue;

    if (!entry.editable) {
      throw new PanelError(`「${entry.name}」這一行不是一般的 cvar 設定，無法在面板修改。`, 'NOT_EDITABLE', 400);
    }
    if (valueChanged) {
      assertValidCfgValue(change.value);
    }
    if (helpChanged) {
      assertValidCfgHelp(change.help);
    }

    const nextValue = valueChanged ? change.value : entry.value;
    const nextHelp = helpChanged ? normalizedHelp : entry.help;
    ops.push({
      entry,
      valueChanged,
      nextValue,
      helpChanged,
      nextHelp,
    });
    changed.push({
      index: entry.index,
      name: entry.name,
      oldValue: entry.value,
      value: nextValue,
      oldHelp: entry.help,
      help: nextHelp,
      valueChanged,
      helpChanged,
    });
  }

  if (ops.length === 0) {
    return { text, changed };
  }

  // Apply from bottom of file upward so earlier line indices remain valid when
  // comment lines are inserted or removed.
  ops.sort((a, b) => b.entry.index - a.entry.index);
  for (const op of ops) {
    const { entry } = op;
    if (op.valueChanged) {
      const sep = entry.separator || ' ';
      parsed.lines[entry.index].raw = `${entry.leadingWhitespace}${entry.name}${sep}"${op.nextValue}"${entry.trailingComment}`;
    }
    if (op.helpChanged) {
      const helpStart = entry.commentStart !== null ? entry.commentStart : entry.index;
      const helpEnd = entry.metaStart;
      const newHelpLines = op.nextHelp === ''
        ? []
        : op.nextHelp.split('\n').map((descLine) => ({
            raw: descLine === '' ? '//' : `// ${descLine}`,
            eol: parsed.eol,
          }));
      parsed.lines.splice(helpStart, helpEnd - helpStart, ...newHelpLines);
    }
  }

  const nextText = (parsed.bom ? '\uFEFF' : '') + parsed.lines.map((line) => line.raw + line.eol).join('');
  return { text: nextText, changed };
}

function assertValidCvarName(name) {
  if (typeof name !== 'string' || !CVAR_NAME_RE.test(name)) {
    throw new PanelError('參數名稱不合法。', 'BAD_VALUE', 400);
  }
}

function formatCvarBlockLines(cvar) {
  if (!cvar || typeof cvar !== 'object') {
    throw new PanelError('參數項目格式不正確。', 'BAD_VALUE', 400);
  }
  assertValidCvarName(cvar.name);
  const defaultValue = String(cvar.defaultValue == null ? '' : cvar.defaultValue);
  assertValidCfgValue(defaultValue);

  const lines = [];
  const rawDesc = String(cvar.description == null ? '' : cvar.description)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (rawDesc !== '') {
    for (const descLine of rawDesc.split('\n')) {
      lines.push(descLine === '' ? '//' : `// ${descLine}`);
    }
  }
  lines.push('// -');
  lines.push(`// Default: "${defaultValue}"`);
  if (cvar.hasMin && cvar.min !== null && cvar.min !== undefined && Number.isFinite(Number(cvar.min))) {
    lines.push(`// Minimum: "${Number(cvar.min).toFixed(6)}"`);
  }
  if (cvar.hasMax && cvar.max !== null && cvar.max !== undefined && Number.isFinite(Number(cvar.max))) {
    lines.push(`// Maximum: "${Number(cvar.max).toFixed(6)}"`);
  }
  lines.push(`${cvar.name} "${defaultValue}"`);
  return lines;
}

function appendCvarsToCfg(text, cvars, options = {}) {
  if (typeof text !== 'string') {
    throw new PanelError('設定檔內容無效。', 'BAD_TEXT', 400);
  }
  if (text.includes('\uFFFD')) {
    throw new PanelError('設定檔不是有效的 UTF-8 編碼，為避免毀損檔案已拒絕儲存。', 'INVALID_UTF8', 400);
  }
  if (!Array.isArray(cvars)) {
    throw new PanelError('參數清單格式不正確。', 'BAD_VALUE', 400);
  }
  if (cvars.length === 0) return text;

  const formattedBlocks = cvars.map((cvar) => formatCvarBlockLines(cvar));
  const bom = text.charCodeAt(0) === 0xfeff;
  const body = bom ? text.slice(1) : text;
  const eol = options.newline === 'crlf'
    ? '\r\n'
    : options.newline === 'lf'
      ? '\n'
      : analyzeNewlines(body);

  if (body === '') {
    const joined = formattedBlocks.map((block) => block.join(eol)).join(`${eol}${eol}`);
    return `${bom ? '\uFEFF' : ''}${joined}${eol}`;
  }

  const lines = splitLinesExact(body);
  const hasTrailingSentinel = lines.length > 1
    && lines[lines.length - 1].raw === ''
    && lines[lines.length - 1].eol === '';
  const realLines = hasTrailingSentinel ? lines.slice(0, -1) : lines.slice();

  let lastNonBlank = -1;
  for (let i = realLines.length - 1; i >= 0; i -= 1) {
    if (realLines[i].raw.trim() !== '') {
      lastNonBlank = i;
      break;
    }
  }

  const buildBlockLines = (omitFinalEol) => {
    const out = [];
    for (let bi = 0; bi < formattedBlocks.length; bi += 1) {
      if (bi > 0) out.push({ raw: '', eol });
      const block = formattedBlocks[bi];
      for (let li = 0; li < block.length; li += 1) {
        const isVeryLast = bi === formattedBlocks.length - 1 && li === block.length - 1;
        out.push({ raw: block[li], eol: isVeryLast && omitFinalEol ? '' : eol });
      }
    }
    return out;
  };

  let outLines;
  if (lastNonBlank === -1) {
    outLines = [...buildBlockLines(false), ...realLines];
  } else {
    const prefix = realLines.slice(0, lastNonBlank + 1);
    const trailingBlanks = realLines.slice(lastNonBlank + 1);
    const hadNoFinalEol = trailingBlanks.length === 0 && prefix[prefix.length - 1].eol === '';
    if (hadNoFinalEol) {
      prefix[prefix.length - 1] = { raw: prefix[prefix.length - 1].raw, eol };
    }
    const addedLines = [{ raw: '', eol }, ...buildBlockLines(hadNoFinalEol)];
    outLines = [...prefix, ...addedLines, ...trailingBlanks];
  }

  return (bom ? '\uFEFF' : '') + outLines.map((line) => line.raw + line.eol).join('');
}

function removeCvarsFromCfg(text, names) {
  if (typeof text !== 'string') {
    throw new PanelError('設定檔內容無效。', 'BAD_TEXT', 400);
  }
  if (text.includes('\uFFFD')) {
    throw new PanelError('設定檔不是有效的 UTF-8 編碼，為避免毀損檔案已拒絕儲存。', 'INVALID_UTF8', 400);
  }
  if (!Array.isArray(names)) {
    throw new PanelError('移除清單格式不正確。', 'BAD_VALUE', 400);
  }

  const requested = [];
  const requestedSet = new Set();
  for (const rawName of names) {
    if (typeof rawName !== 'string' || !rawName.trim()) continue;
    const key = rawName.trim().toLowerCase();
    if (requestedSet.has(key)) continue;
    requestedSet.add(key);
    requested.push({ raw: rawName.trim(), key });
  }
  if (requested.length === 0) {
    return { text, removed: [], notFound: [] };
  }

  const parsed = parseCfg(text);
  const matchingEntries = [];
  const foundKeys = new Set();
  for (const entry of parsed.entries) {
    if (!entry.editable) continue;
    const key = entry.name.toLowerCase();
    if (requestedSet.has(key)) {
      matchingEntries.push(entry);
      foundKeys.add(key);
    }
  }

  const removed = [];
  const removedSeen = new Set();
  for (const entry of matchingEntries) {
    const key = entry.name.toLowerCase();
    if (!removedSeen.has(key)) {
      removedSeen.add(key);
      removed.push(entry.name);
    }
  }
  const notFound = requested.filter((item) => !foundKeys.has(item.key)).map((item) => item.raw);

  if (matchingEntries.length === 0) {
    return { text, removed: [], notFound };
  }

  const lines = parsed.lines;
  const hasTrailingSentinel = lines.length > 1
    && lines[lines.length - 1].raw === ''
    && lines[lines.length - 1].eol === '';
  const realLines = hasTrailingSentinel ? lines.slice(0, -1) : lines.slice();

  const entryIndexSet = new Set(parsed.entries.map((entry) => entry.index));
  const blocks = [];
  for (const entry of matchingEntries) {
    const endIdx = entry.index;
    let startIdx = endIdx;
    while (startIdx > 0) {
      const prevIdx = startIdx - 1;
      if (entryIndexSet.has(prevIdx)) break;
      const prevRaw = realLines[prevIdx].raw;
      const prevTrim = prevRaw.trim();
      if (!prevTrim.startsWith('//')) break;
      if (isHeaderCommentLine(prevRaw)) break;
      startIdx = prevIdx;
    }
    blocks.push({ startIdx, endIdx });
  }

  // Delete in reverse order so earlier indices remain valid.
  blocks.sort((a, b) => b.startIdx - a.startIdx);
  for (const block of blocks) {
    const { startIdx, endIdx } = block;
    const removedHadNoEol = endIdx === realLines.length - 1 && realLines[endIdx].eol === '';

    let prevBlankStart = startIdx;
    while (prevBlankStart > 0 && realLines[prevBlankStart - 1].raw.trim() === '') {
      prevBlankStart -= 1;
    }
    const prevBlanks = startIdx - prevBlankStart;

    let nextBlankEnd = endIdx;
    while (nextBlankEnd + 1 < realLines.length && realLines[nextBlankEnd + 1].raw.trim() === '') {
      nextBlankEnd += 1;
    }
    const nextBlanks = nextBlankEnd - endIdx;

    const hasPrev = prevBlankStart > 0;
    const hasNext = nextBlankEnd + 1 < realLines.length;

    let delStart = startIdx;
    let delEnd = endIdx;

    if (!hasPrev && !hasNext) {
      delStart = startIdx;
      delEnd = endIdx;
    } else if (!hasPrev && hasNext) {
      delStart = startIdx;
      delEnd = nextBlankEnd;
    } else if (hasPrev && hasNext) {
      if (prevBlanks > 0 && nextBlanks > 0) {
        if (prevBlanks >= nextBlanks) {
          delEnd = nextBlankEnd;
        } else {
          delStart = prevBlankStart;
        }
      }
    } else {
      // hasPrev && !hasNext (last non-blank block in the file)
      if (prevBlanks > 0) {
        delStart = startIdx - 1;
      }
    }

    realLines.splice(delStart, delEnd - delStart + 1);
    if (removedHadNoEol && realLines.length > 0 && !hasNext) {
      realLines[realLines.length - 1] = {
        raw: realLines[realLines.length - 1].raw,
        eol: '',
      };
    }
  }

  const nextText = (parsed.bom ? '\uFEFF' : '') + realLines.map((line) => line.raw + line.eol).join('');
  return { text: nextText, removed, notFound };
}

function buildNewCfg(pluginFile, cvars) {
  const safePlugin = String(pluginFile || '').replace(/[\r\n\0"]/g, '');
  const header = `// This file was created by L4D2 Panel from the plugin source\n// ConVars for plugin "${safePlugin}"\n\n\n`;
  if (!Array.isArray(cvars)) {
    throw new PanelError('參數清單格式不正確。', 'BAD_VALUE', 400);
  }
  if (cvars.length === 0) return header;
  const blocks = cvars.map((cvar) => formatCvarBlockLines(cvar).join('\n'));
  return `${header}${blocks.join('\n\n')}\n`;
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

async function listSourcemodCfgDir(paths) {
  if (!paths || !paths.cfg) return null;
  let smDir;
  try {
    smDir = await resolveInside(paths.cfg, 'sourcemod');
  } catch (err) {
    if (err instanceof PanelError && (err.code === 'ROOT_MISSING' || err.code === 'ROOT_NOT_DIR' || err.code === 'PATH_ESCAPE')) {
      return null;
    }
    throw err;
  }
  if (!smDir.exists) return null;

  let dirStat;
  try {
    dirStat = await fs.lstat(smDir.abs);
  } catch {
    return null;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

  let entries;
  try {
    entries = await fs.readdir(smDir.abs, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }

  const byLower = new Map();
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.isDirectory()) continue;
    const lower = entry.name.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, []);
    byLower.get(lower).push(entry);
  }
  return { abs: smDir.abs, rootReal: smDir.rootReal, entries, byLower };
}

async function findCfgByPluginName(paths, pluginRel, preloadedSmDir) {
  if (!paths || !paths.cfg || typeof pluginRel !== 'string' || !pluginRel) return null;
  const base = path.posix.basename(pluginRel.replace(/\\/g, '/')).replace(/\.smx$/i, '');
  if (!base) return null;

  const smDirData = preloadedSmDir !== undefined ? preloadedSmDir : await listSourcemodCfgDir(paths);
  if (!smDirData) return null;

  const candidates = [
    `${base}.cfg`,
    `plugin.${base}.cfg`,
  ];

  for (const candidate of candidates) {
    const targetLower = candidate.toLowerCase();
    const bucket = smDirData.byLower.get(targetLower);
    if (!bucket || bucket.length === 0) continue;
    const matching = bucket
      .slice()
      .sort((a, b) => {
        const aExact = a.name === candidate ? 0 : 1;
        const bExact = b.name === candidate ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        return a.name.localeCompare(b.name);
      });

    for (const entry of matching) {
      if (entry.isSymbolicLink() || entry.isDirectory()) continue;
      const cfgRel = `sourcemod/${entry.name}`;
      let cfgFile;
      try {
        cfgFile = await resolveCfgFile(paths, cfgRel);
      } catch {
        continue;
      }
      if (!cfgFile.exists) continue;
      let st;
      try {
        st = await fs.lstat(cfgFile.abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      return { cfgRel, cfgFile };
    }
  }
  return null;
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
    entries: parsed.entries.map(serializeCfgEntry),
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
  const nextParsed = parseCfg(nextText);
  return {
    unchanged: false,
    changed,
    entries: nextParsed.entries.map(serializeCfgEntry),
    hash: sha256Hex(nextBuf),
    mtime: Math.round(newSt.mtimeMs),
    backup,
  };
}

module.exports = {
  findAutoExecConfig,
  parseCfg,
  applyCfgChanges,
  appendCvarsToCfg,
  removeCvarsFromCfg,
  buildNewCfg,
  resolveCfgFile,
  listSourcemodCfgDir,
  findCfgByPluginName,
  readCfgFile,
  saveCfgFile,
  isValidCfgName,
  isValidCfgFolder,
  assertValidCfgValue,
  assertValidCfgHelp,
  formatMetaSummary,
  serializeCfgEntry,
  stripCommentsPreserveLines,
  unescapeStringLiteral,
  collectStringDefines,
  splitTopLevelArgs,
  findMatchingParen,
  sha256Hex,
};
