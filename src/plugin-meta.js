'use strict';

const fs = require('fs/promises');
const path = require('path');
const { resolveInside } = require('./safe-path');
const { PanelError } = require('./errors');
const {
  stripCommentsPreserveLines,
  unescapeStringLiteral,
  splitTopLevelArgs,
  findMatchingParen,
  assertValidCfgValue,
  findAutoExecConfig,
  parseCfg,
  resolveCfgFile,
  findCfgByPluginName,
} = require('./plugin-cfg');

const MAX_META_VALUE_LEN = 500;
const MAX_CACHE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_INCLUDE_FILE_BYTES = 1 * 1024 * 1024;
const MAX_INCLUDE_FILES = 10;
const MAX_INCLUDE_DEPTH = 2;
const FCVAR_DONTRECORD = 1 << 17; // 131072
const CVAR_NAME_RE = /^[A-Za-z0-9_.-]+$/;

const KNOWN_FCVAR = Object.freeze({
  FCVAR_NONE: 0,
  FCVAR_PLUGIN: 0,
  FCVAR_UNREGISTERED: 1 << 0,
  FCVAR_DEVELOPMENTONLY: 1 << 1,
  FCVAR_GAMEDLL: 1 << 2,
  FCVAR_CLIENTDLL: 1 << 3,
  FCVAR_HIDDEN: 1 << 4,
  FCVAR_PROTECTED: 1 << 5,
  FCVAR_SPONLY: 1 << 6,
  FCVAR_ARCHIVE: 1 << 7,
  FCVAR_NOTIFY: 1 << 8,
  FCVAR_USERINFO: 1 << 9,
  FCVAR_PRINTABLEONLY: 1 << 10,
  FCVAR_UNLOGGED: 1 << 11,
  FCVAR_NEVER_AS_STRING: 1 << 12,
  FCVAR_REPLICATED: 1 << 13,
  FCVAR_CHEAT: 1 << 14,
  FCVAR_SS: 1 << 15,
  FCVAR_DEMO: 1 << 16,
  FCVAR_DONTRECORD: 1 << 17,
  FCVAR_SS_ADDED: 1 << 18,
  FCVAR_RELEASE: 1 << 19,
  FCVAR_RELOAD_MATERIALS: 1 << 20,
  FCVAR_RELOAD_TEXTURES: 1 << 21,
  FCVAR_NOT_CONNECTED: 1 << 22,
  FCVAR_MATERIAL_SYSTEM_THREAD: 1 << 23,
  FCVAR_ARCHIVE_XBOX: 1 << 24,
  FCVAR_ACCESSIBLE_FROM_THREADS: 1 << 25,
  FCVAR_SERVER_CAN_EXECUTE: 1 << 28,
  FCVAR_SERVER_CANNOT_QUERY: 1 << 29,
  FCVAR_CLIENTCMD_CAN_EXECUTE: 1 << 30,
});

function stripBom(text) {
  const s = String(text || '');
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function isIdentChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_]/.test(ch);
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function findMatchingBrace(text, openIndex) {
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
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function collectConstants(stripped) {
  const defines = new Map();
  const lines = stripped.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    const match = line.match(/^[ \t]*#[ \t]*define[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+(.*)$/);
    if (!match) continue;
    const name = match[1];
    let body = match[2];
    while (/\\[ \t]*$/.test(body) && i + 1 < lines.length) {
      body = body.replace(/\\[ \t]*$/, ' ');
      i += 1;
      body += lines[i];
    }
    const trimmed = body.trim();
    if (trimmed) {
      defines.set(name, trimmed);
    }
  }

  // Also collect top-level (brace depth 0) char/String array constants, e.g.:
  // static const char PLUGIN_VERSION[] = "1.0";
  // new const String:PLUGIN_VERSION[] = "1.0";
  const topLevelParts = [];
  let braceDepth = 0;
  let chunkStart = 0;
  const len = stripped.length;
  for (let i = 0; i < len; i += 1) {
    const ch = stripped.charCodeAt(i);
    if (ch === 34 || ch === 39) {
      const quote = ch;
      i += 1;
      while (i < len) {
        const c = stripped.charCodeAt(i);
        if (c === 92 && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === quote) break;
        i += 1;
      }
      continue;
    }
    if (ch === 123) { // '{'
      if (braceDepth === 0 && i > chunkStart) {
        topLevelParts.push(stripped.slice(chunkStart, i));
      }
      braceDepth += 1;
      continue;
    }
    if (ch === 125) { // '}'
      if (braceDepth > 0) {
        braceDepth -= 1;
        if (braceDepth === 0) chunkStart = i + 1;
      }
      continue;
    }
  }
  if (braceDepth === 0 && chunkStart < len) {
    topLevelParts.push(stripped.slice(chunkStart));
  }
  const topLevel = topLevelParts.join('');
  const charDeclRe = /(?:^|[;\n])[ \t]*(?:(?:public|static|stock|const|new|decl)[ \t]+)*(?:char[ \t]+|String[ \t]*:[ \t]*)([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:\[[^\]]*\])?[ \t]*=[ \t]*([^;\n]+)[ \t]*;/gm;
  let cm;
  while ((cm = charDeclRe.exec(topLevel)) !== null) {
    const name = cm[1];
    const rhs = cm[2].trim();
    if (rhs && !defines.has(name)) {
      defines.set(name, rhs);
    }
  }

  return defines;
}

function stripOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    const close = findMatchingParen(s, 0);
    if (close !== s.length - 1) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function resolveStringExpr(expr, constants, depth = 0) {
  if (depth > 8) return { ok: false };
  const s = stripOuterParens(String(expr || '').replace(/\\\r?\n/g, ' '));
  if (!s) return { ok: false };

  const tokens = [];
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) {
      i += 1;
      continue;
    }
    if (s[i] === '"') {
      i += 1;
      let raw = '';
      let closed = false;
      while (i < s.length) {
        const ch = s[i];
        if (ch === '\\' && i + 1 < s.length) {
          raw += ch + s[i + 1];
          i += 2;
          continue;
        }
        if (ch === '"') {
          i += 1;
          closed = true;
          break;
        }
        raw += ch;
        i += 1;
      }
      if (!closed) return { ok: false };
      tokens.push({ type: 'str', value: unescapeStringLiteral(raw) });
      continue;
    }
    if (s[i] === '.' && s[i + 1] === '.' && s[i + 2] === '.') {
      tokens.push({ type: 'concat' });
      i += 3;
      continue;
    }
    if (/[A-Za-z_]/.test(s[i])) {
      const start = i;
      i += 1;
      while (i < s.length && isIdentChar(s[i])) i += 1;
      tokens.push({ type: 'ident', name: s.slice(start, i) });
      continue;
    }
    return { ok: false };
  }

  if (tokens.length === 0) return { ok: false };
  if (tokens[0].type === 'concat' || tokens[tokens.length - 1].type === 'concat') {
    return { ok: false };
  }
  let prevConcat = false;
  const parts = [];
  for (const tok of tokens) {
    if (tok.type === 'concat') {
      if (prevConcat) return { ok: false };
      prevConcat = true;
      continue;
    }
    prevConcat = false;
    if (tok.type === 'str') {
      parts.push(tok.value);
    } else if (tok.type === 'ident') {
      if (!constants || !constants.has(tok.name)) return { ok: false };
      const sub = resolveStringExpr(constants.get(tok.name), constants, depth + 1);
      if (!sub.ok) return { ok: false };
      parts.push(sub.value);
    }
  }
  return { ok: true, value: parts.join('') };
}

function tokenizeFlagExpr(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === '<<' || two === '>>') {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('|&^~+-()'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      if (ch === '0' && (expr[i + 1] === 'x' || expr[i + 1] === 'X')) {
        i += 2;
        while (i < expr.length && /[0-9a-fA-F]/.test(expr[i])) i += 1;
        const hex = expr.slice(start, i);
        if (hex.length <= 2) return null;
        tokens.push({ type: 'num', value: Number.parseInt(hex, 16) });
      } else {
        while (i < expr.length && /[0-9]/.test(expr[i])) i += 1;
        tokens.push({ type: 'num', value: Number.parseInt(expr.slice(start, i), 10) });
      }
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < expr.length && isIdentChar(expr[i])) i += 1;
      tokens.push({ type: 'ident', name: expr.slice(start, i) });
      continue;
    }
    return null;
  }
  return tokens;
}

function evalIntExpr(expr, constants, depth = 0) {
  if (depth > 6) return { ok: false };
  const cleaned = String(expr || '').replace(/\\\r?\n/g, ' ').trim();
  if (!cleaned) return { ok: true, value: 0 };
  const tokens = tokenizeFlagExpr(cleaned);
  if (!tokens || tokens.length === 0) return { ok: false };

  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = () => {
    const t = tokens[pos];
    pos += 1;
    return t;
  };

  function parseOr() {
    const left = parseXor();
    if (!left.ok) return left;
    let val = left.value;
    while (peek() && peek().type === 'op' && peek().value === '|') {
      consume();
      const right = parseXor();
      if (!right.ok) return right;
      val |= right.value;
    }
    return { ok: true, value: val };
  }

  function parseXor() {
    const left = parseAnd();
    if (!left.ok) return left;
    let val = left.value;
    while (peek() && peek().type === 'op' && peek().value === '^') {
      consume();
      const right = parseAnd();
      if (!right.ok) return right;
      val ^= right.value;
    }
    return { ok: true, value: val };
  }

  function parseAnd() {
    const left = parseShift();
    if (!left.ok) return left;
    let val = left.value;
    while (peek() && peek().type === 'op' && peek().value === '&') {
      consume();
      const right = parseShift();
      if (!right.ok) return right;
      val &= right.value;
    }
    return { ok: true, value: val };
  }

  function parseShift() {
    const left = parseAdd();
    if (!left.ok) return left;
    let val = left.value;
    while (peek() && peek().type === 'op' && (peek().value === '<<' || peek().value === '>>')) {
      const op = consume().value;
      const right = parseAdd();
      if (!right.ok) return right;
      val = op === '<<' ? (val << right.value) : (val >> right.value);
    }
    return { ok: true, value: val };
  }

  function parseAdd() {
    const left = parseUnary();
    if (!left.ok) return left;
    let val = left.value;
    while (peek() && peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const right = parseUnary();
      if (!right.ok) return right;
      val = op === '+' ? (val + right.value) : (val - right.value);
    }
    return { ok: true, value: val };
  }

  function parseUnary() {
    const t = peek();
    if (!t) return { ok: false };
    if (t.type === 'op' && (t.value === '~' || t.value === '+' || t.value === '-')) {
      consume();
      const sub = parseUnary();
      if (!sub.ok) return sub;
      if (t.value === '~') return { ok: true, value: ~sub.value };
      if (t.value === '-') return { ok: true, value: -sub.value };
      return sub;
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const t = peek();
    if (!t) return { ok: false };
    if (t.type === 'op' && t.value === '(') {
      consume();
      const inner = parseOr();
      if (!inner.ok) return inner;
      if (!peek() || peek().type !== 'op' || peek().value !== ')') return { ok: false };
      consume();
      return inner;
    }
    if (t.type === 'num') {
      consume();
      return { ok: true, value: t.value };
    }
    if (t.type === 'ident') {
      consume();
      if (Object.prototype.hasOwnProperty.call(KNOWN_FCVAR, t.name)) {
        return { ok: true, value: KNOWN_FCVAR[t.name] };
      }
      if (constants && constants.has(t.name)) {
        return evalIntExpr(constants.get(t.name), constants, depth + 1);
      }
      return { ok: false };
    }
    return { ok: false };
  }

  const res = parseOr();
  if (!res.ok || pos !== tokens.length) return { ok: false };
  return res;
}

function resolveFlagsExpr(expr, constants) {
  const cleaned = String(expr || '').trim();
  if (!cleaned || cleaned === '_') return { dontRecord: false, unknown: false };
  const evaluated = evalIntExpr(cleaned, constants, 0);
  if (!evaluated.ok) {
    return { dontRecord: false, unknown: true };
  }
  return {
    dontRecord: (evaluated.value & FCVAR_DONTRECORD) !== 0,
    unknown: false,
  };
}

function resolveBoolExpr(expr, constants, depth = 0) {
  if (depth > 5) return false;
  const s = stripOuterParens(String(expr || ''));
  if (!s) return false;
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && constants && constants.has(s)) {
    return resolveBoolExpr(constants.get(s), constants, depth + 1);
  }
  return false;
}

function resolveFloatExpr(expr, constants, depth = 0) {
  if (depth > 5) return null;
  let s = stripOuterParens(String(expr || ''));
  if (!s) return null;
  const floatCall = s.match(/^float\s*\((.+)\)$/);
  if (floatCall) s = floatCall[1].trim();
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && constants && constants.has(s)) {
    return resolveFloatExpr(constants.get(s), constants, depth + 1);
  }
  return null;
}

function parseMyInfo(sourceText) {
  const empty = {
    found: false,
    name: null,
    author: null,
    description: null,
    version: null,
    url: null,
    resolved: {
      name: true,
      author: true,
      description: true,
      version: true,
      url: true,
    },
    raw: {},
  };
  const source = stripBom(sourceText);
  if (!source || !/myinfo/i.test(source)) return empty;
  const { text: stripped, codeMask } = stripCommentsPreserveLines(source);

  const re = /(?:\bpublic\s+)?\bPlugin(?:\s*:\s*|\s+)my[Ii]nfo\s*=\s*\{/g;
  let match;
  let openBrace = -1;
  while ((match = re.exec(stripped)) !== null) {
    if (!codeMask[match.index]) continue;
    openBrace = match.index + match[0].length - 1;
    break;
  }
  if (openBrace === -1) return empty;

  const closeBrace = findMatchingBrace(stripped, openBrace);
  if (closeBrace === -1) return empty;

  const constants = collectConstants(stripped.slice(0, openBrace));

  const body = stripped.slice(openBrace + 1, closeBrace);
  const items = splitTopLevelArgs(body);
  const fields = {
    name: null,
    author: null,
    description: null,
    version: null,
    url: null,
  };
  const resolved = {
    name: true,
    author: true,
    description: true,
    version: true,
    url: true,
  };
  const raw = {};

  for (const item of items) {
    if (!item) continue;
    const eqMatch = item.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/);
    if (!eqMatch) continue;
    const key = eqMatch[1].toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
    const expr = eqMatch[2].trim();
    const collapsed = expr.replace(/\s+/g, ' ').trim().slice(0, MAX_META_VALUE_LEN);
    raw[key] = collapsed;
    const res = resolveStringExpr(expr, constants);
    if (res.ok) {
      fields[key] = res.value.slice(0, MAX_META_VALUE_LEN);
      resolved[key] = true;
    } else {
      fields[key] = collapsed;
      resolved[key] = false;
    }
  }

  return {
    found: true,
    ...fields,
    resolved,
    raw,
  };
}

function classifyUnresolvedName(expr) {
  const s = String(expr || '').trim();
  if (!s) return 'missing_name';
  if (/\bFormat(?:Ex)?\b/.test(s)) return 'dynamic_format';
  if (/\[/.test(s)) return 'array_or_indexed_name';
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return 'unresolved_identifier';
  if (s.includes('...')) return 'unresolved_concat';
  return 'dynamic_name_expr';
}

function parseCreateConVars(sourceText, options = {}) {
  const source = stripBom(sourceText);
  if (!source || !source.includes('CreateConVar')) return { cvars: [], unresolved: [] };
  const preStripped = options && options.preStripped ? options.preStripped : stripCommentsPreserveLines(source);
  const { text: stripped, codeMask } = preStripped;
  const localConstants = options && options.preConstants ? options.preConstants : collectConstants(stripped);
  let constants = localConstants;
  if (options && options.extraConstants && options.extraConstants.size > 0) {
    constants = new Map(options.extraConstants);
    for (const [k, v] of localConstants) constants.set(k, v);
  }
  const lineStarts = buildLineStarts(source);

  const cvars = [];
  const unresolved = [];
  const callRe = /\b(AutoExecConfig_CreateConVar|CreateConVar)\b/g;
  let match;

  while ((match = callRe.exec(stripped)) !== null) {
    const idx = match.index;
    const kind = match[1];
    if (!codeMask[idx]) continue;
    if (idx > 0 && (isIdentChar(stripped[idx - 1]) || stripped[idx - 1] === '.')) continue;
    const afterName = idx + kind.length;
    if (afterName < stripped.length && isIdentChar(stripped[afterName])) continue;

    // Skip declarations like "native ConVar CreateConVar(" or "stock ConVar AutoExecConfig_CreateConVar("
    const before = stripped.slice(Math.max(0, idx - 60), idx);
    if (/\b(?:native|stock|public|forward)\s+(?:[A-Za-z_][A-Za-z0-9_:]*(?:\s*:\s*)?\s+)?$/.test(before)) {
      continue;
    }

    let openParen = afterName;
    while (openParen < stripped.length && /\s/.test(stripped[openParen])) openParen += 1;
    if (stripped[openParen] !== '(') continue;
    const closeParen = findMatchingParen(stripped, openParen);
    if (closeParen === -1) continue;

    const argText = stripped.slice(openParen + 1, closeParen);
    const args = splitTopLevelArgs(argText);

    // Skip function prototypes/definitions with typed parameters
    if (args[0] && /^(?:const\s+)?(?:char|String|int|float|bool|Handle|ConVar)\b/.test(args[0])) {
      continue;
    }

    const line = lineNumberAt(lineStarts, idx);
    const snippet = source
      .slice(idx, Math.min(closeParen + 1, idx + 240))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

    const nameRes = resolveStringExpr(args[0] || '', constants);
    if (!nameRes.ok || !nameRes.value.trim()) {
      unresolved.push({
        line,
        reason: classifyUnresolvedName(args[0]),
        snippet,
      });
      continue;
    }

    const defRes = args.length >= 2 ? resolveStringExpr(args[1], constants) : { ok: false };
    const defaultValue = defRes.ok ? defRes.value : null;

    let description = '';
    if (args.length >= 3 && args[2]) {
      const descRes = resolveStringExpr(args[2], constants);
      if (descRes.ok) description = descRes.value;
    }

    const flagsText = (args[3] || '').replace(/\s+/g, ' ').trim();
    const flags = resolveFlagsExpr(args[3] || '', constants);

    const hasMin = resolveBoolExpr(args[4] || '', constants);
    const min = hasMin ? resolveFloatExpr(args[5] || '', constants) : null;
    const hasMax = resolveBoolExpr(args[6] || '', constants);
    const max = hasMax ? resolveFloatExpr(args[7] || '', constants) : null;

    cvars.push({
      name: nameRes.value.trim(),
      defaultValue,
      description,
      flagsText,
      flags,
      hasMin,
      min,
      hasMax,
      max,
      line,
      kind,
    });
  }

  return { cvars, unresolved };
}

function computeCvarSync({ cvars = [], unresolved = [], entries = [] } = {}) {
  const allSourceLower = new Set();
  const skippedDontRecord = [];
  const skippedSeen = new Set();

  for (const cvar of cvars) {
    if (!cvar || typeof cvar.name !== 'string' || !cvar.name) continue;
    const key = cvar.name.toLowerCase();
    allSourceLower.add(key);
    if (cvar.flags && cvar.flags.dontRecord && !skippedSeen.has(key)) {
      skippedSeen.add(key);
      skippedDontRecord.push(cvar.name);
    }
  }

  const cfgAllLower = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string' || !entry.name) continue;
    cfgAllLower.add(entry.name.toLowerCase());
  }

  const missing = [];
  const missingSeen = new Set();
  for (const cvar of cvars) {
    if (!cvar || typeof cvar.name !== 'string' || !cvar.name) continue;
    if (cvar.flags && cvar.flags.dontRecord) continue;
    if (cvar.defaultValue === null || cvar.defaultValue === undefined) continue;
    const key = cvar.name.toLowerCase();
    if (cfgAllLower.has(key) || missingSeen.has(key)) continue;
    missingSeen.add(key);

    let unsafe = false;
    let unsafeReason = null;
    if (!CVAR_NAME_RE.test(cvar.name)) {
      unsafe = true;
      unsafeReason = '參數名稱含有不允許的字元。';
    } else {
      try {
        assertValidCfgValue(String(cvar.defaultValue));
      } catch (err) {
        unsafe = true;
        unsafeReason = err.message;
      }
    }

    missing.push({
      ...cvar,
      unsafe,
      unsafeReason,
    });
  }

  const obsolete = [];
  for (const entry of entries) {
    if (!entry || entry.editable !== true) continue;
    const key = entry.name.toLowerCase();
    if (!allSourceLower.has(key)) {
      obsolete.push({
        name: entry.name,
        index: entry.index,
        value: entry.value,
      });
    }
  }

  const unresolvedCount = Array.isArray(unresolved) ? unresolved.length : 0;
  const notes = [];
  if (skippedDontRecord.length > 0) {
    const preview = skippedDontRecord.slice(0, 5).join('、');
    const suffix = skippedDontRecord.length > 5 ? ' 等' : '';
    notes.push(`已略過 ${skippedDontRecord.length} 個標記 FCVAR_DONTRECORD 的參數（例如版本號：${preview}${suffix}）。`);
  }
  if (unresolvedCount > 0) {
    notes.push(`原始碼中有 ${unresolvedCount} 處 CreateConVar 名稱無法靜態解析，「可能已廢棄」清單可能不完整，請勿直接移除。`);
  }

  return {
    missing,
    obsolete,
    skippedDontRecord,
    unresolvedCount,
    notes,
  };
}

function createMetaCache({ maxEntries = 512 } = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 512;
  const cache = new Map();

  async function getInfo(abs, mtimeMs, size, readText) {
    const key = String(abs);
    const existing = cache.get(key);
    if (existing && existing.mtimeMs === mtimeMs && existing.size === size) {
      cache.delete(key);
      cache.set(key, existing);
      return existing.value;
    }

    let value;
    if (typeof size === 'number' && size > MAX_CACHE_FILE_BYTES) {
      value = parseMyInfo('');
    } else {
      let text = '';
      try {
        if (typeof readText === 'function') {
          text = await readText();
        } else {
          const buf = await fs.readFile(abs);
          text = buf.toString('utf8');
        }
      } catch {
        text = '';
      }
      value = parseMyInfo(text);
    }

    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= limit) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
    cache.set(key, { mtimeMs, size, value });
    return value;
  }

  return { getInfo };
}

function extractLocalIncludes(sourceText) {
  const source = stripBom(sourceText);
  if (!source || !/include[ \t]+"/.test(source)) return [];
  const { text: stripped } = stripCommentsPreserveLines(source);
  const includes = [];
  const re = /^[ \t]*#[ \t]*(?:try)?include[ \t]+"([^"\r\n]+)"/gm;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    const raw = match[1].trim();
    if (raw) includes.push(raw);
  }
  return includes;
}

function buildIncludeCandidates(currentRel, incRaw) {
  const normalizedInc = incRaw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalizedInc) return [];
  const hasExt = /\.(?:sp|inc)$/i.test(normalizedInc);
  const names = hasExt ? [normalizedInc] : [normalizedInc, `${normalizedInc}.sp`, `${normalizedInc}.inc`];
  const curDir = path.posix.dirname(currentRel);
  const bases = curDir && curDir !== '.' ? [curDir, 'include'] : ['', 'include'];
  const candidates = [];
  const seen = new Set();
  for (const base of bases) {
    for (const name of names) {
      const joined = base ? path.posix.normalize(`${base}/${name}`) : path.posix.normalize(name);
      if (!joined || joined.startsWith('..') || joined.startsWith('/') || seen.has(joined)) continue;
      seen.add(joined);
      candidates.push(joined);
    }
  }
  return candidates;
}

async function loadSourcesWithIncludes({ scriptingDir, mainRel, mainText, readFileImpl, statImpl }) {
  const files = [{ rel: mainRel, text: String(mainText || '') }];
  if (!scriptingDir) return files;
  const readFileFn = typeof readFileImpl === 'function' ? readFileImpl : fs.readFile;
  const statFn = typeof statImpl === 'function' ? statImpl : fs.stat;

  const visited = new Set([mainRel.toLowerCase()]);
  const queue = [{ rel: mainRel, text: String(mainText || ''), depth: 0 }];

  while (queue.length > 0 && files.length < MAX_INCLUDE_FILES) {
    const current = queue.shift();
    if (current.depth >= MAX_INCLUDE_DEPTH) continue;
    const includes = extractLocalIncludes(current.text);
    for (const incRaw of includes) {
      if (files.length >= MAX_INCLUDE_FILES) break;
      const candidates = buildIncludeCandidates(current.rel, incRaw);
      for (const cand of candidates) {
        if (visited.has(cand.toLowerCase())) break;
        let resolved;
        try {
          resolved = await resolveInside(scriptingDir, cand);
        } catch {
          continue;
        }
        if (!resolved.exists) continue;
        try {
          const st = await statFn(resolved.abs);
          if (!st.isFile() || st.size > MAX_INCLUDE_FILE_BYTES) continue;
          const buf = await readFileFn(resolved.abs);
          if (buf.includes(0)) continue;
          const text = buf.toString('utf8');
          visited.add(cand.toLowerCase());
          files.push({
            rel: cand,
            abs: resolved.abs,
            mtimeMs: st.mtimeMs,
            size: st.size,
            text,
          });
          queue.push({ rel: cand, text, depth: current.depth + 1 });
          break;
        } catch {
          // Skip unreadable includes
        }
      }
    }
  }

  return files;
}

function parseCreateConVarsFromFiles(files) {
  const prepared = files.map((file) => {
    const source = stripBom(file.text);
    const hasCvar = source.includes('CreateConVar');
    if (files.length === 1 && !hasCvar) {
      return { file, source, hasCvar: false, preStripped: null, preConstants: null };
    }
    const preStripped = stripCommentsPreserveLines(source);
    const preConstants = collectConstants(preStripped.text);
    return { file, source, hasCvar, preStripped, preConstants };
  });
  const mergedConstants = new Map();
  // Collect constants from included files first, then main file so main file takes precedence.
  for (let i = prepared.length - 1; i >= 0; i -= 1) {
    const local = prepared[i].preConstants;
    if (!local) continue;
    for (const [k, v] of local) mergedConstants.set(k, v);
  }
  const cvars = [];
  const unresolved = [];
  for (const item of prepared) {
    if (!item.hasCvar) continue;
    const parsed = parseCreateConVars(item.source, {
      extraConstants: mergedConstants,
      preStripped: item.preStripped,
      preConstants: item.preConstants,
    });
    cvars.push(...parsed.cvars);
    unresolved.push(...parsed.unresolved);
  }
  return { cvars, unresolved };
}

function summarizeCvarSync({
  hasSource = true,
  cfgExists = false,
  cfgRel = null,
  cfgRootMissing = false,
  computed = null,
} = {}) {
  if (!hasSource || !computed) return null;
  const missingList = Array.isArray(computed.missing) ? computed.missing : [];
  const obsoleteList = Array.isArray(computed.obsolete) ? computed.obsolete : [];
  const unresolvedCount = Number(computed.unresolvedCount) || 0;

  if (!cfgExists) {
    if (!cfgRel || cfgRootMissing) return null;
    const createableCount = missingList.filter((item) => !item.unsafe).length;
    if (createableCount === 0) return null;
    return {
      status: 'out_of_sync',
      missing: createableCount,
      obsolete: 0,
      unresolvedCount,
      cfgRel,
    };
  }

  const missing = missingList.length;
  const obsolete = obsoleteList.length;
  let status;
  if (unresolvedCount > 0) {
    status = missing > 0 ? 'out_of_sync' : 'uncertain';
  } else if (missing > 0 || obsolete > 0) {
    status = 'out_of_sync';
  } else {
    status = 'ok';
  }
  return {
    status,
    missing,
    obsolete,
    unresolvedCount,
    cfgRel: cfgRel || null,
  };
}

function createSyncCache({
  maxEntries = 512,
  maxBytes = 1500000,
  readFileImpl,
  lstatImpl,
  statImpl,
} = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 512;
  const byteLimit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : 1500000;
  const readFileFn = typeof readFileImpl === 'function' ? readFileImpl : fs.readFile;
  const lstatFn = typeof lstatImpl === 'function' ? lstatImpl : fs.lstat;
  const statFn = typeof statImpl === 'function' ? statImpl : fs.stat;
  const cache = new Map();

  async function statFileToken(abs) {
    try {
      const st = await lstatFn(abs);
      if (st.isSymbolicLink() || !st.isFile()) return 'invalid';
      return `${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if (err && err.code === 'ENOENT') return 'missing';
      return 'error';
    }
  }

  async function statDirExistsToken(dirAbs) {
    if (!dirAbs) return 'missing';
    try {
      const st = await statFn(dirAbs);
      return st.isDirectory() ? 'dir' : 'not_dir';
    } catch {
      return 'missing';
    }
  }

  async function resolveCfgTarget(autoExec, paths, pluginRel, smCfgDir) {
    if (autoExec && autoExec.found && !autoExec.error) {
      let cfgFile = null;
      let cfgRootMissing = false;
      try {
        cfgFile = await resolveCfgFile(paths, autoExec.cfgRel);
      } catch (err) {
        if (err instanceof PanelError && err.code === 'ROOT_MISSING') {
          cfgRootMissing = true;
        } else {
          return {
            cfgMode: 'autoexec',
            cfgRel: null,
            cfgAbs: null,
            cfgExists: false,
            cfgRootMissing: false,
            cfgToken: 'error',
            cfgRootToken: await statDirExistsToken(paths.cfg),
            cfgSize: 0,
          };
        }
      }
      if (cfgRootMissing) {
        return {
          cfgMode: 'autoexec',
          cfgRel: autoExec.cfgRel,
          cfgAbs: null,
          cfgExists: false,
          cfgRootMissing: true,
          cfgToken: 'root_missing',
          cfgRootToken: 'missing',
          cfgSize: 0,
        };
      }
      if (cfgFile && cfgFile.exists) {
        try {
          const st = await lstatFn(cfgFile.abs);
          if (!st.isSymbolicLink() && st.isFile()) {
            return {
              cfgMode: 'autoexec',
              cfgRel: autoExec.cfgRel,
              cfgAbs: cfgFile.abs,
              cfgExists: true,
              cfgRootMissing: false,
              cfgToken: `${st.mtimeMs}:${st.size}`,
              cfgRootToken: 'dir',
              cfgSize: st.size,
            };
          }
        } catch {
          // Fall through as missing
        }
      }
      return {
        cfgMode: 'autoexec',
        cfgRel: autoExec.cfgRel,
        cfgAbs: cfgFile ? cfgFile.abs : null,
        cfgExists: false,
        cfgRootMissing: false,
        cfgToken: 'missing',
        cfgRootToken: 'dir',
        cfgSize: 0,
      };
    }

    const fallback = await findCfgByPluginName(paths, pluginRel, smCfgDir);
    if (fallback && fallback.cfgFile && fallback.cfgFile.exists) {
      try {
        const st = await lstatFn(fallback.cfgFile.abs);
        if (!st.isSymbolicLink() && st.isFile()) {
          return {
            cfgMode: 'fallback',
            cfgRel: fallback.cfgRel,
            cfgAbs: fallback.cfgFile.abs,
            cfgExists: true,
            cfgRootMissing: false,
            cfgToken: `${st.mtimeMs}:${st.size}`,
            cfgRootToken: 'dir',
            cfgSize: st.size,
          };
        }
      } catch {
        // Fall through as missing
      }
    }
    return {
      cfgMode: 'fallback',
      cfgRel: null,
      cfgAbs: null,
      cfgExists: false,
      cfgRootMissing: false,
      cfgToken: 'missing',
      cfgRootToken: 'dir',
      cfgSize: 0,
    };
  }

  function putCache(key, entry) {
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= limit) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
    cache.set(key, entry);
  }

  async function getCfgSync({ pluginRel, source, paths, smCfgDir }) {
    if (!source || !paths || !pluginRel) return null;
    const key = `${pluginRel}\0${source.abs}`;
    const existing = cache.get(key);

    let sourceValid = false;
    if (
      existing
      && existing.sourceMtimeMs === source.mtimeMs
      && existing.sourceSize === source.size
    ) {
      sourceValid = true;
      for (const inc of existing.includes) {
        const tok = await statFileToken(inc.abs);
        if (tok !== inc.token) {
          sourceValid = false;
          break;
        }
      }
    }

    if (sourceValid) {
      let cfgMatch = false;
      if (existing.cfgMode === 'autoexec') {
        if (existing.cfgAbs) {
          const tok = await statFileToken(existing.cfgAbs);
          cfgMatch = tok === existing.cfgToken;
        } else if (existing.cfgRootMissing) {
          const rootTok = await statDirExistsToken(paths.cfg);
          cfgMatch = rootTok === existing.cfgRootToken;
        } else {
          cfgMatch = true;
        }
      } else {
        const target = await resolveCfgTarget(existing.autoExec, paths, pluginRel, smCfgDir);
        cfgMatch = target.cfgAbs === existing.cfgAbs && target.cfgToken === existing.cfgToken;
      }
      if (cfgMatch) {
        cache.delete(key);
        cache.set(key, existing);
        return existing.value;
      }
    }

    let autoExec;
    let parsedCvars;
    let includes;
    if (sourceValid) {
      autoExec = existing.autoExec;
      parsedCvars = existing.parsedCvars;
      includes = existing.includes;
    } else {
      if (typeof source.size === 'number' && source.size > MAX_CACHE_FILE_BYTES) {
        putCache(key, {
          sourceMtimeMs: source.mtimeMs,
          sourceSize: source.size,
          includes: [],
          autoExec: { found: false },
          parsedCvars: { cvars: [], unresolved: [] },
          cfgMode: 'autoexec',
          cfgAbs: null,
          cfgToken: 'skip',
          cfgRootMissing: false,
          cfgRootToken: 'skip',
          value: null,
        });
        return null;
      }
      let mainBuf;
      try {
        mainBuf = await readFileFn(source.abs);
      } catch {
        return null;
      }
      if (!mainBuf || mainBuf.includes(0)) return null;
      const mainText = mainBuf.toString('utf8');
      const pluginBase = path.posix.basename(String(pluginRel).replace(/\\/g, '/')).replace(/\.smx$/i, '');
      autoExec = findAutoExecConfig(mainText, pluginBase);
      const files = await loadSourcesWithIncludes({
        scriptingDir: paths.scripting,
        mainRel: source.rel,
        mainText,
        readFileImpl: readFileFn,
        statImpl: statFn,
      });
      includes = files.slice(1).map((f) => ({
        abs: f.abs,
        token: `${f.mtimeMs}:${f.size}`,
      }));
      parsedCvars = parseCreateConVarsFromFiles(files);
    }

    const target = await resolveCfgTarget(autoExec, paths, pluginRel, smCfgDir);
    let value = null;

    if (target.cfgExists && target.cfgAbs) {
      if (target.cfgSize <= byteLimit) {
        try {
          const cfgBuf = await readFileFn(target.cfgAbs);
          if (cfgBuf && !cfgBuf.includes(0)) {
            const parsedCfg = parseCfg(cfgBuf.toString('utf8'));
            const computed = computeCvarSync({
              cvars: parsedCvars.cvars,
              unresolved: parsedCvars.unresolved,
              entries: parsedCfg.entries,
            });
            value = summarizeCvarSync({
              hasSource: true,
              cfgExists: true,
              cfgRel: target.cfgRel,
              cfgRootMissing: false,
              computed,
            });
          }
        } catch {
          value = null;
        }
      }
    } else if (target.cfgMode === 'autoexec' && target.cfgRel && !target.cfgRootMissing) {
      const computed = computeCvarSync({
        cvars: parsedCvars.cvars,
        unresolved: parsedCvars.unresolved,
        entries: [],
      });
      value = summarizeCvarSync({
        hasSource: true,
        cfgExists: false,
        cfgRel: target.cfgRel,
        cfgRootMissing: false,
        computed,
      });
    }

    putCache(key, {
      sourceMtimeMs: source.mtimeMs,
      sourceSize: source.size,
      includes,
      autoExec,
      parsedCvars,
      cfgMode: target.cfgMode,
      cfgAbs: target.cfgAbs,
      cfgToken: target.cfgToken,
      cfgRootMissing: target.cfgRootMissing,
      cfgRootToken: target.cfgRootToken,
      value,
    });
    return value;
  }

  return { getCfgSync };
}

module.exports = {
  parseMyInfo,
  parseCreateConVars,
  computeCvarSync,
  summarizeCvarSync,
  createMetaCache,
  createSyncCache,
  collectConstants,
  resolveStringExpr,
  extractLocalIncludes,
  loadSourcesWithIncludes,
  parseCreateConVarsFromFiles,
};
