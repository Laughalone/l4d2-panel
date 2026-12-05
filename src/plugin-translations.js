'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { PanelError } = require('./errors');
const { resolveInside, isInside, pathEscape } = require('./safe-path');
const { looksLikeBinary, isValidUtf8 } = require('./files');
const {
  stripCommentsPreserveLines,
  splitTopLevelArgs,
  findMatchingParen,
} = require('./plugin-cfg');
const { collectConstants, resolveStringExpr } = require('./plugin-meta');

const MAX_TRANSLATION_VALUE_LENGTH = 4000;
const MAX_CHANGES_PER_SAVE = 500;
const MAX_PHRASES_RETURNED = 3000;
const MAX_LANGUAGES_CFG_BYTES = 512 * 1024;
const LANG_CODE_RE = /^[A-Za-z][A-Za-z_]{1,5}$/;

const CORE_TRANSLATION_FILES = Object.freeze(new Set([
  'common.phrases.txt',
  'core.phrases.txt',
  'adminhelp.phrases.txt',
  'adminmenu.phrases.txt',
  'antiflood.phrases.txt',
  'basebans.phrases.txt',
  'basecomm.phrases.txt',
  'basecommands.phrases.txt',
  'plugin.basecommands.txt',
  'basetriggers.phrases.txt',
  'basevotes.phrases.txt',
  'clientprefs.phrases.txt',
  'funcommands.phrases.txt',
  'funvotes.phrases.txt',
  'mapchooser.phrases.txt',
  'nextmap.phrases.txt',
  'nominations.phrases.txt',
  'playercommands.phrases.txt',
  'reservedslots.phrases.txt',
  'rockthevote.phrases.txt',
  'sounds.phrases.txt',
  'sqladmins.phrases.txt',
]));

const LANGUAGE_LABELS_ZH_TW = Object.freeze({
  en: '英文',
  zho: '繁體中文',
  chi: '簡體中文',
  jp: '日文',
  ko: '韓文',
  ru: '俄文',
  de: '德文',
  fr: '法文',
  es: '西班牙文',
  pt: '巴西葡萄牙文',
  pt_p: '葡萄牙文',
  it: '義大利文',
  pl: '波蘭文',
  tr: '土耳其文',
  th: '泰文',
  vi: '越南文',
  ar: '阿拉伯文',
  nl: '荷蘭文',
  sv: '瑞典文',
  da: '丹麥文',
  no: '挪威文',
  fi: '芬蘭文',
  cz: '捷克文',
  hu: '匈牙利文',
  ro: '羅馬尼亞文',
  bg: '保加利亞文',
  el: '希臘文',
  ua: '烏克蘭文',
  he: '希伯來文',
  sk: '斯洛伐克文',
  lt: '立陶宛文',
  lv: '拉脫維亞文',
  las: '拉丁美洲西班牙文',
});

const BUILTIN_LANGUAGES = Object.freeze([
  { code: 'en', name: 'English' },
  { code: 'zho', name: 'TChinese' },
  { code: 'chi', name: 'SChinese' },
  { code: 'jp', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'ru', name: 'Russian' },
  { code: 'de', name: 'German' },
  { code: 'fr', name: 'French' },
  { code: 'es', name: 'Spanish' },
  { code: 'pt', name: 'Brazilian' },
  { code: 'pt_p', name: 'Portuguese' },
  { code: 'it', name: 'Italian' },
  { code: 'pl', name: 'Polish' },
  { code: 'tr', name: 'Turkish' },
  { code: 'th', name: 'Thai' },
  { code: 'vi', name: 'Vietnamese' },
  { code: 'ar', name: 'Arabic' },
  { code: 'nl', name: 'Dutch' },
  { code: 'sv', name: 'Swedish' },
  { code: 'da', name: 'Danish' },
  { code: 'no', name: 'Norwegian' },
  { code: 'fi', name: 'Finnish' },
  { code: 'cz', name: 'Czech' },
  { code: 'hu', name: 'Hungarian' },
  { code: 'ro', name: 'Romanian' },
  { code: 'bg', name: 'Bulgarian' },
  { code: 'el', name: 'Greek' },
  { code: 'ua', name: 'Ukrainian' },
  { code: 'he', name: 'Hebrew' },
  { code: 'sk', name: 'Slovak' },
  { code: 'lt', name: 'Lithuanian' },
  { code: 'lv', name: 'Latvian' },
  { code: 'las', name: 'Latin American Spanish' },
]);

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isCoreTranslationFile(name) {
  return CORE_TRANSLATION_FILES.has(String(name || '').toLowerCase());
}

function isValidLangCode(code) {
  return typeof code === 'string' && LANG_CODE_RE.test(code);
}

function formatLanguageLabel(code, englishName) {
  const lower = String(code || '').toLowerCase();
  const zh = LANGUAGE_LABELS_ZH_TW[lower];
  if (zh) return `${zh} (${code})`;
  if (englishName && englishName !== code) return `${englishName} (${code})`;
  return String(code);
}

function languagePriority(code) {
  const lower = String(code || '').toLowerCase();
  if (lower === 'en') return 0;
  if (lower === 'zho') return 1;
  if (lower === 'chi') return 2;
  return 3;
}

function sortLanguages(list) {
  return list.slice().sort((a, b) => {
    const pa = languagePriority(a.code);
    const pb = languagePriority(b.code);
    if (pa !== pb) return pa - pb;
    const cmp = String(a.label || '').localeCompare(String(b.label || ''), 'zh-Hant');
    if (cmp !== 0) return cmp;
    return String(a.code || '').localeCompare(String(b.code || ''), 'en');
  });
}

function isIdentChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_]/.test(ch);
}

function isSafeBareTranslationName(name) {
  if (typeof name !== 'string') return false;
  if (name.length === 0 || name.length > 160) return false;
  if (name !== name.trim()) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0') || name.includes('%')) {
    return false;
  }
  if (/[<>:"|?*\u0000-\u001f\u007f]/.test(name)) return false;
  if (name === '.' || name === '..' || name.startsWith('.') || name.startsWith('-') || name.endsWith('.')) {
    return false;
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) return false;
  const lower = name.toLowerCase();
  if (lower === '.git' || lower === 'desktop.ini' || lower === 'thumbs.db') return false;
  if (lower.endsWith('.bak')) return false;
  return true;
}

function normalizeTranslationFileName(rawName) {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!isSafeBareTranslationName(trimmed)) return null;
  const withExt = /\.txt$/i.test(trimmed) ? trimmed : `${trimmed}.txt`;
  if (!isSafeBareTranslationName(withExt)) return null;
  return withExt;
}

function assertTranslationFileParam(file) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new PanelError('請指定翻譯檔名稱。', 'BAD_REQUEST', 400);
  }
  if (!isSafeBareTranslationName(file)) {
    throw pathEscape('翻譯檔名稱不合法。');
  }
  return file;
}

function extractLoadTranslations(sourceText) {
  const rawSource = String(sourceText || '');
  const source = rawSource.charCodeAt(0) === 0xfeff ? rawSource.slice(1) : rawSource;
  if (!source || !source.includes('LoadTranslations')) {
    return { files: [], unresolvedCount: 0 };
  }

  const { text: stripped, codeMask } = stripCommentsPreserveLines(source);
  const constants = collectConstants(stripped);
  const files = [];
  const seen = new Set();
  let unresolvedCount = 0;

  const re = /\bLoadTranslations\b/g;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    const idx = match.index;
    if (!codeMask[idx]) continue;
    if (idx > 0 && (isIdentChar(stripped[idx - 1]) || stripped[idx - 1] === '.')) continue;
    const afterName = idx + match[0].length;
    if (afterName < stripped.length && isIdentChar(stripped[afterName])) continue;

    // Skip declarations like "native void LoadTranslations("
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
    if (args.length === 0 || !args[0]) {
      unresolvedCount += 1;
      continue;
    }

    // Skip function prototypes/definitions with typed parameters
    if (/^(?:const\s+)?(?:char|String|int|float|bool|Handle)\b/.test(args[0])) {
      continue;
    }

    const res = resolveStringExpr(args[0], constants);
    if (!res.ok || !res.value.trim()) {
      unresolvedCount += 1;
      continue;
    }

    const normalized = normalizeTranslationFileName(res.value);
    if (!normalized) {
      continue;
    }
    const lower = normalized.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    files.push(normalized);
  }

  return { files, unresolvedCount };
}

function detectEol(body) {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body.charCodeAt(i);
    if (ch === 13) {
      if (i + 1 < body.length && body.charCodeAt(i + 1) === 10) {
        crlf += 1;
        i += 1;
      } else {
        cr += 1;
      }
    } else if (ch === 10) {
      lf += 1;
    }
  }
  if (crlf > 0 && crlf >= lf && crlf >= cr) return '\r\n';
  if (lf > 0 && lf >= cr) return '\n';
  if (cr > 0) return '\r';
  return '\n';
}

function tokenizeKv(body) {
  const tokens = [];
  const len = body.length;
  let i = 0;
  let line = 1;

  while (i < len) {
    const ch = body.charCodeAt(i);

    // Whitespace
    if (ch === 32 || ch === 9 || ch === 11 || ch === 12) {
      i += 1;
      continue;
    }
    if (ch === 13) {
      if (i + 1 < len && body.charCodeAt(i + 1) === 10) i += 2;
      else i += 1;
      line += 1;
      continue;
    }
    if (ch === 10) {
      i += 1;
      line += 1;
      continue;
    }

    // Comments: // or /* */
    if (ch === 47 && i + 1 < len) {
      const next = body.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < len && body.charCodeAt(i) !== 10 && body.charCodeAt(i) !== 13) {
          i += 1;
        }
        continue;
      }
      if (next === 42) {
        const startLine = line;
        i += 2;
        let closed = false;
        while (i < len) {
          const c = body.charCodeAt(i);
          if (c === 42 && i + 1 < len && body.charCodeAt(i + 1) === 47) {
            i += 2;
            closed = true;
            break;
          }
          if (c === 13) {
            if (i + 1 < len && body.charCodeAt(i + 1) === 10) i += 2;
            else i += 1;
            line += 1;
            continue;
          }
          if (c === 10) {
            i += 1;
            line += 1;
            continue;
          }
          i += 1;
        }
        if (!closed) {
          return { ok: false, error: `第 ${startLine} 行的區塊註解（/*）未閉合。`, line: startLine };
        }
        continue;
      }
    }

    // Braces
    if (ch === 123) {
      tokens.push({ type: 'lbrace', start: i, end: i + 1, line });
      i += 1;
      continue;
    }
    if (ch === 125) {
      tokens.push({ type: 'rbrace', start: i, end: i + 1, line });
      i += 1;
      continue;
    }

    // Quoted string
    if (ch === 34) {
      const start = i;
      const startLine = line;
      const innerStart = i + 1;
      i += 1;
      let closed = false;
      while (i < len) {
        const c = body.charCodeAt(i);
        if (c === 92) { // '\\'
          if (i + 1 < len) {
            const escaped = body.charCodeAt(i + 1);
            if (escaped === 13) {
              if (i + 2 < len && body.charCodeAt(i + 2) === 10) i += 3;
              else i += 2;
              line += 1;
              continue;
            }
            if (escaped === 10) {
              i += 2;
              line += 1;
              continue;
            }
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (c === 34) {
          const innerEnd = i;
          i += 1;
          tokens.push({
            type: 'string',
            quoted: true,
            raw: body.slice(innerStart, innerEnd),
            start,
            end: i,
            innerStart,
            innerEnd,
            line: startLine,
          });
          closed = true;
          break;
        }
        if (c === 13) {
          if (i + 1 < len && body.charCodeAt(i + 1) === 10) i += 2;
          else i += 1;
          line += 1;
          continue;
        }
        if (c === 10) {
          i += 1;
          line += 1;
          continue;
        }
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: `第 ${startLine} 行的字串引號未閉合。`, line: startLine };
      }
      continue;
    }

    // Unquoted token
    const start = i;
    const startLine = line;
    while (i < len) {
      const c = body.charCodeAt(i);
      if (
        c === 32 || c === 9 || c === 10 || c === 11 || c === 12 || c === 13
        || c === 123 || c === 125 || c === 34
      ) {
        break;
      }
      if (c === 47 && i + 1 < len) {
        const next = body.charCodeAt(i + 1);
        if (next === 47 || next === 42) break;
      }
      i += 1;
    }
    const raw = body.slice(start, i);
    tokens.push({
      type: 'string',
      quoted: false,
      raw,
      start,
      end: i,
      innerStart: start,
      innerEnd: i,
      line: startLine,
    });
  }

  return { ok: true, tokens };
}

function parsePhrasesKv(rawText) {
  const input = String(rawText || '');
  const bom = input.charCodeAt(0) === 0xfeff;
  const body = bom ? input.slice(1) : input;
  const eol = detectEol(body);

  const tokRes = tokenizeKv(body);
  if (!tokRes.ok) {
    return {
      ok: false,
      error: tokRes.error,
      line: tokRes.line,
      bom,
      eol,
      body,
      phrases: [],
      phraseByKey: new Map(),
      allBlocks: [],
      warnings: [],
      hasInlineNonEn: false,
      languagesFound: [],
    };
  }

  const tokens = tokRes.tokens;
  if (tokens.length === 0) {
    return {
      ok: false,
      error: '翻譯檔內容為空，缺少 "Phrases" 根區塊。',
      line: 1,
      bom,
      eol,
      body,
      phrases: [],
      phraseByKey: new Map(),
      allBlocks: [],
      warnings: [],
      hasInlineNonEn: false,
      languagesFound: [],
    };
  }

  let pos = 0;
  const rootKeyTok = tokens[pos];
  if (!rootKeyTok || rootKeyTok.type !== 'string' || rootKeyTok.raw.toLowerCase() !== 'phrases') {
    return {
      ok: false,
      error: `第 ${rootKeyTok ? rootKeyTok.line : 1} 行：根節點必須為 "Phrases"。`,
      line: rootKeyTok ? rootKeyTok.line : 1,
      bom,
      eol,
      body,
      phrases: [],
      phraseByKey: new Map(),
      allBlocks: [],
      warnings: [],
      hasInlineNonEn: false,
      languagesFound: [],
    };
  }
  pos += 1;

  const rootOpenBrace = tokens[pos];
  if (!rootOpenBrace || rootOpenBrace.type !== 'lbrace') {
    return {
      ok: false,
      error: `第 ${rootKeyTok.line} 行："Phrases" 後缺少左大括號 {。`,
      line: rootKeyTok.line,
      bom,
      eol,
      body,
      phrases: [],
      phraseByKey: new Map(),
      allBlocks: [],
      warnings: [],
      hasInlineNonEn: false,
      languagesFound: [],
    };
  }
  pos += 1;

  const phrases = [];
  const phraseByKey = new Map();
  const allBlocks = [];
  const warnings = [];
  const langSet = new Set();
  let hasInlineNonEn = false;

  while (pos < tokens.length && tokens[pos].type !== 'rbrace') {
    const keyTok = tokens[pos];
    if (keyTok.type !== 'string') {
      return {
        ok: false,
        error: `第 ${keyTok.line} 行：語法錯誤，預期短語鍵名稱。`,
        line: keyTok.line,
        bom,
        eol,
        body,
        phrases,
        phraseByKey,
        allBlocks,
        warnings,
        hasInlineNonEn,
        languagesFound: [...langSet],
      };
    }
    pos += 1;

    const openBrace = tokens[pos];
    if (!openBrace || openBrace.type !== 'lbrace') {
      return {
        ok: false,
        error: `第 ${keyTok.line} 行：短語「${keyTok.raw}」缺少左大括號 {。`,
        line: keyTok.line,
        bom,
        eol,
        body,
        phrases,
        phraseByKey,
        allBlocks,
        warnings,
        hasInlineNonEn,
        languagesFound: [...langSet],
      };
    }
    pos += 1;

    const entries = [];
    const langs = new Map();
    let format = null;

    while (pos < tokens.length && tokens[pos].type !== 'rbrace') {
      const entryKeyTok = tokens[pos];
      if (entryKeyTok.type !== 'string') {
        return {
          ok: false,
          error: `第 ${entryKeyTok.line} 行：短語「${keyTok.raw}」內預期語言代碼或 #format。`,
          line: entryKeyTok.line,
          bom,
          eol,
          body,
          phrases,
          phraseByKey,
          allBlocks,
          warnings,
          hasInlineNonEn,
          languagesFound: [...langSet],
        };
      }
      pos += 1;

      const entryValTok = tokens[pos];
      if (!entryValTok || entryValTok.type !== 'string') {
        return {
          ok: false,
          error: `第 ${entryKeyTok.line} 行：項目「${entryKeyTok.raw}」缺少對應的字串值。`,
          line: entryKeyTok.line,
          bom,
          eol,
          body,
          phrases,
          phraseByKey,
          allBlocks,
          warnings,
          hasInlineNonEn,
          languagesFound: [...langSet],
        };
      }
      pos += 1;

      const entry = {
        key: entryKeyTok.raw,
        lowerKey: entryKeyTok.raw.toLowerCase(),
        value: entryValTok.raw,
        keyTok: entryKeyTok,
        valTok: entryValTok,
      };
      entries.push(entry);

      if (entry.lowerKey === '#format') {
        if (format === null) format = entry.value;
      } else if (!langs.has(entry.lowerKey)) {
        langs.set(entry.lowerKey, entry);
      }
    }

    const closeBrace = tokens[pos];
    if (!closeBrace || closeBrace.type !== 'rbrace') {
      return {
        ok: false,
        error: `第 ${keyTok.line} 行：短語「${keyTok.raw}」缺少結尾大括號 }。`,
        line: keyTok.line,
        bom,
        eol,
        body,
        phrases,
        phraseByKey,
        allBlocks,
        warnings,
        hasInlineNonEn,
        languagesFound: [...langSet],
      };
    }
    pos += 1;

    const isDuplicate = phraseByKey.has(keyTok.raw);
    const block = {
      key: keyTok.raw,
      keyTok,
      openBrace,
      closeBrace,
      entries,
      format,
      langs,
      duplicate: isDuplicate,
    };
    allBlocks.push(block);

    if (isDuplicate) {
      warnings.push(`短語鍵「${keyTok.raw}」重複出現（第 ${keyTok.line} 行），將以第一個為準。`);
    } else {
      phraseByKey.set(block.key, block);
      phrases.push(block);
      for (const langLower of langs.keys()) {
        langSet.add(langLower);
        if (langLower !== 'en') {
          hasInlineNonEn = true;
        }
      }
    }
  }

  const rootCloseBrace = tokens[pos];
  if (!rootCloseBrace || rootCloseBrace.type !== 'rbrace') {
    return {
      ok: false,
      error: '"Phrases" 根區塊缺少結尾大括號 }。',
      line: rootOpenBrace.line,
      bom,
      eol,
      body,
      phrases,
      phraseByKey,
      allBlocks,
      warnings,
      hasInlineNonEn,
      languagesFound: [...langSet],
    };
  }
  pos += 1;

  if (pos < tokens.length) {
    return {
      ok: false,
      error: `第 ${tokens[pos].line} 行："Phrases" 根區塊結尾後有多餘內容。`,
      line: tokens[pos].line,
      bom,
      eol,
      body,
      phrases,
      phraseByKey,
      allBlocks,
      warnings,
      hasInlineNonEn,
      languagesFound: [...langSet],
    };
  }

  return {
    ok: true,
    bom,
    eol,
    body,
    rootKeyTok,
    rootOpenBrace,
    rootCloseBrace,
    phrases,
    phraseByKey,
    allBlocks,
    warnings,
    hasInlineNonEn,
    languagesFound: [...langSet],
  };
}

function parseLanguagesCfg(rawText) {
  const input = String(rawText || '');
  const body = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const tokRes = tokenizeKv(body);
  if (!tokRes.ok) {
    return { ok: false, error: tokRes.error, languages: [] };
  }
  const tokens = tokRes.tokens;
  if (tokens.length < 3 || tokens[0].type !== 'string' || tokens[0].raw.toLowerCase() !== 'languages' || tokens[1].type !== 'lbrace') {
    return { ok: false, error: 'languages.cfg 缺少有效的 "Languages" 根區塊。', languages: [] };
  }

  let pos = 2;
  const seen = new Set();
  const languages = [];

  while (pos < tokens.length && tokens[pos].type !== 'rbrace') {
    const codeTok = tokens[pos];
    if (codeTok.type !== 'string') {
      return { ok: false, error: `languages.cfg 第 ${codeTok.line} 行語法錯誤。`, languages };
    }
    pos += 1;
    const nameTok = tokens[pos];
    if (!nameTok || nameTok.type !== 'string') {
      return { ok: false, error: `languages.cfg 第 ${codeTok.line} 行缺少語言名稱。`, languages };
    }
    pos += 1;
    const rawCode = codeTok.raw.trim();
    if (!isValidLangCode(rawCode)) continue;
    const lower = rawCode.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    languages.push({
      code: lower,
      name: nameTok.raw.trim() || lower,
      label: formatLanguageLabel(lower, nameTok.raw.trim()),
    });
  }

  if (pos >= tokens.length || tokens[pos].type !== 'rbrace') {
    return { ok: false, error: 'languages.cfg 缺少結尾大括號。', languages };
  }

  return { ok: true, languages };
}

function sanitizeTranslationValue(input) {
  if (typeof input !== 'string') {
    throw new PanelError('翻譯內容必須是字串。', 'BAD_VALUE', 400);
  }
  if (input.length > MAX_TRANSLATION_VALUE_LENGTH) {
    throw new PanelError(`翻譯內容不可超過 ${MAX_TRANSLATION_VALUE_LENGTH} 字。`, 'BAD_VALUE', 400);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input)) {
    throw new PanelError('翻譯內容含有不允許的控制字元。', 'BAD_VALUE', 400);
  }

  const normalized = input.replace(/\r\n/g, '\\n').replace(/\r/g, '\\n').replace(/\n/g, '\\n');

  let out = '';
  let bsCount = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '\\') {
      bsCount += 1;
      out += ch;
    } else if (ch === '"') {
      if (bsCount % 2 === 0) {
        out += '\\"';
      } else {
        out += '"';
      }
      bsCount = 0;
    } else {
      bsCount = 0;
      out += ch;
    }
  }
  if (bsCount % 2 === 1) {
    throw new PanelError('翻譯內容不可單獨以反斜線結尾（如需反斜線請輸入 \\\\）。', 'BAD_VALUE', 400);
  }
  if (out.length > MAX_TRANSLATION_VALUE_LENGTH) {
    throw new PanelError(`翻譯內容轉義後不可超過 ${MAX_TRANSLATION_VALUE_LENGTH} 字。`, 'BAD_VALUE', 400);
  }
  return out;
}

function findLineStart(body, offset) {
  let i = offset;
  while (i > 0) {
    const prev = body.charCodeAt(i - 1);
    if (prev === 10 || prev === 13) break;
    i -= 1;
  }
  return i;
}

function findLineEndBeforeEol(body, offset) {
  let i = offset;
  while (i < body.length) {
    const c = body.charCodeAt(i);
    if (c === 10 || c === 13) break;
    i += 1;
  }
  return i;
}

function findLineEndWithEol(body, offset) {
  let i = findLineEndBeforeEol(body, offset);
  if (i < body.length) {
    if (body.charCodeAt(i) === 13) {
      i += (i + 1 < body.length && body.charCodeAt(i + 1) === 10) ? 2 : 1;
    } else if (body.charCodeAt(i) === 10) {
      i += 1;
    }
  }
  return i;
}

function isOnlyHorizontalWs(str) {
  return /^[ \t]*$/.test(str);
}

function isOnlyWsOrLineComment(str) {
  return /^[ \t]*(?:\/\/[^\r\n]*)?$/.test(str);
}

function computeEntryDeleteRange(body, block, entry) {
  const lineStart = findLineStart(body, entry.keyTok.start);
  const valLineEnd = findLineEndBeforeEol(body, entry.valTok.end);
  const lineEndWithEol = findLineEndWithEol(body, entry.valTok.end);

  const beforeOnLine = body.slice(lineStart, entry.keyTok.start);
  const afterOnLine = body.slice(entry.valTok.end, valLineEnd);
  const keyOnSameLineAsOpen = block.openBrace.end > lineStart;
  const closeOnSameLine = block.closeBrace.start < valLineEnd;

  if (!keyOnSameLineAsOpen && !closeOnSameLine && isOnlyHorizontalWs(beforeOnLine) && isOnlyWsOrLineComment(afterOnLine)) {
    return { start: lineStart, end: lineEndWithEol };
  }

  let start = entry.keyTok.start;
  while (start > lineStart && (body[start - 1] === ' ' || body[start - 1] === '\t')) {
    start -= 1;
  }
  return { start, end: entry.valTok.end };
}

function computeBlockDeleteRange(body, rootOpenBrace, rootCloseBrace, block) {
  const lineStart = findLineStart(body, block.keyTok.start);
  const closeLineEnd = findLineEndBeforeEol(body, block.closeBrace.end);
  const closeLineEndWithEol = findLineEndWithEol(body, block.closeBrace.end);

  const beforeOnLine = body.slice(lineStart, block.keyTok.start);
  const afterOnLine = body.slice(block.closeBrace.end, closeLineEnd);
  const openOnSameLine = rootOpenBrace.end > lineStart;
  const rootCloseOnSameLine = rootCloseBrace.start < closeLineEnd;

  if (!openOnSameLine && !rootCloseOnSameLine && isOnlyHorizontalWs(beforeOnLine) && isOnlyWsOrLineComment(afterOnLine)) {
    return { start: lineStart, end: closeLineEndWithEol };
  }
  return { start: block.keyTok.start, end: block.closeBrace.end };
}

function computeInsertStyle(body, block, excludedSet = null) {
  let anchor = null;
  for (let i = block.entries.length - 1; i >= 0; i -= 1) {
    const ent = block.entries[i];
    if (excludedSet && excludedSet.has(ent)) continue;
    if (ent.lowerKey !== '#format') {
      anchor = ent;
      break;
    }
  }
  if (!anchor) {
    for (let i = block.entries.length - 1; i >= 0; i -= 1) {
      const ent = block.entries[i];
      if (excludedSet && excludedSet.has(ent)) continue;
      anchor = ent;
      break;
    }
  }

  let styleSource = anchor;
  if (!styleSource && block.entries.length > 0) {
    styleSource = block.entries[block.entries.length - 1];
  }

  let leadingWs = '\t\t';
  let sep = '\t\t';
  if (styleSource) {
    const anchorLineStart = findLineStart(body, styleSource.keyTok.start);
    const maybeLeading = body.slice(anchorLineStart, styleSource.keyTok.start);
    if (isOnlyHorizontalWs(maybeLeading) && maybeLeading.length > 0) {
      leadingWs = maybeLeading;
    }
    const maybeSep = body.slice(styleSource.keyTok.end, styleSource.valTok.start);
    if (/^[ \t]+$/.test(maybeSep)) {
      sep = maybeSep;
    }
  } else {
    const keyLineStart = findLineStart(body, block.keyTok.start);
    const blockLeading = body.slice(keyLineStart, block.keyTok.start);
    if (isOnlyHorizontalWs(blockLeading)) {
      leadingWs = `${blockLeading}\t`;
    }
  }
  return { anchor, leadingWs, sep };
}

function computePhraseBlockStyle(body, parsed) {
  let blockIndent = '\t';
  let entryIndent = '\t\t';
  let sep = '\t\t';
  if (parsed.phrases.length > 0) {
    const sample = parsed.phrases[parsed.phrases.length - 1];
    const keyLineStart = findLineStart(body, sample.keyTok.start);
    const maybeBlockIndent = body.slice(keyLineStart, sample.keyTok.start);
    if (isOnlyHorizontalWs(maybeBlockIndent)) {
      blockIndent = maybeBlockIndent;
    }
    const style = computeInsertStyle(body, sample);
    entryIndent = style.leadingWs;
    sep = style.sep;
  }
  return { blockIndent, entryIndent, sep };
}

function applySplices(body, splices) {
  if (splices.length === 0) return body;
  const sorted = splices.slice().sort((a, b) => b.start - a.start || b.end - a.end);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].end > sorted[i - 1].start) {
      throw new PanelError('翻譯檔套用變更時發生重疊衝突。', 'INTERNAL_SPLICE', 500);
    }
  }
  let out = body;
  for (const sp of sorted) {
    out = out.slice(0, sp.start) + sp.replacement + out.slice(sp.end);
  }
  return out;
}

function spliceKvEdits(rawText, edits, { isPerLangFile = false } = {}) {
  const parsed = parsePhrasesKv(rawText);
  if (!parsed.ok) {
    throw new PanelError(`翻譯檔格式無法解析：${parsed.error}`, 'PARSE_ERROR', 400);
  }
  const { body, bom, eol } = parsed;
  const splices = [];
  const editsByBlock = new Map();
  const newBlocks = [];
  let changedCount = 0;

  for (const edit of edits) {
    const key = edit.key;
    const langLower = String(edit.lang).toLowerCase();
    const text = edit.text;
    const block = parsed.phraseByKey.get(key);
    if (!block) {
      if (isPerLangFile) {
        if (text !== '') {
          newBlocks.push({ key, lang: langLower, text });
          changedCount += 1;
        }
        continue;
      }
      throw new PanelError(`找不到短語鍵「${key}」。`, 'UNKNOWN_PHRASE', 400);
    }
    if (!editsByBlock.has(block)) editsByBlock.set(block, []);
    editsByBlock.get(block).push({ lang: langLower, text });
  }

  for (const [block, blockEdits] of editsByBlock.entries()) {
    const removedEntrySet = new Set();
    const replacements = [];
    const inserts = [];

    for (const item of blockEdits) {
      const existing = block.langs.get(item.lang);
      if (item.text === '') {
        if (existing) {
          removedEntrySet.add(existing);
          changedCount += 1;
        }
      } else if (existing) {
        if (existing.value !== item.text) {
          replacements.push({
            start: existing.valTok.start,
            end: existing.valTok.end,
            replacement: `"${item.text}"`,
          });
          changedCount += 1;
        }
      } else {
        inserts.push(item);
        changedCount += 1;
      }
    }

    const remainingEntries = block.entries.length - removedEntrySet.size + inserts.length;
    if (isPerLangFile && remainingEntries <= 0 && removedEntrySet.size > 0) {
      const range = computeBlockDeleteRange(body, parsed.rootOpenBrace, parsed.rootCloseBrace, block);
      splices.push({ start: range.start, end: range.end, replacement: '' });
      continue;
    }

    for (const entry of removedEntrySet) {
      const range = computeEntryDeleteRange(body, block, entry);
      splices.push({ start: range.start, end: range.end, replacement: '' });
    }
    for (const rep of replacements) {
      splices.push(rep);
    }
    if (inserts.length > 0) {
      const { anchor, leadingWs, sep } = computeInsertStyle(body, block, removedEntrySet);
      const addedLines = inserts.map((item) => `${leadingWs}"${item.lang}"${sep}"${item.text}"`).join(eol);
      if (anchor) {
        const lineEnd = findLineEndBeforeEol(body, anchor.valTok.end);
        if (block.closeBrace.start < lineEnd) {
          // Single-line block like "Key" { "en" "Hi" }
          splices.push({
            start: block.closeBrace.start,
            end: block.closeBrace.start,
            replacement: `${eol}${addedLines}${eol}`,
          });
        } else {
          splices.push({
            start: lineEnd,
            end: lineEnd,
            replacement: `${eol}${addedLines}`,
          });
        }
      } else {
        const openLineEnd = findLineEndBeforeEol(body, block.openBrace.end);
        if (block.closeBrace.start < openLineEnd) {
          splices.push({
            start: block.closeBrace.start,
            end: block.closeBrace.start,
            replacement: `${eol}${addedLines}${eol}`,
          });
        } else {
          splices.push({
            start: openLineEnd,
            end: openLineEnd,
            replacement: `${eol}${addedLines}`,
          });
        }
      }
    }
  }

  if (newBlocks.length > 0) {
    const { blockIndent, entryIndent, sep } = computePhraseBlockStyle(body, parsed);
    const renderedBlocks = newBlocks.map((item) => [
      `${blockIndent}"${item.key}"`,
      `${blockIndent}{`,
      `${entryIndent}"${item.lang}"${sep}"${item.text}"`,
      `${blockIndent}}`,
    ].join(eol)).join(eol);

    const closeLineStart = findLineStart(body, parsed.rootCloseBrace.start);
    const openOnSameLine = parsed.rootOpenBrace.end > closeLineStart;
    if (openOnSameLine) {
      splices.push({
        start: parsed.rootCloseBrace.start,
        end: parsed.rootCloseBrace.start,
        replacement: `${eol}${renderedBlocks}${eol}`,
      });
    } else {
      const needsLeadingEol = closeLineStart > 0
        && body.charCodeAt(closeLineStart - 1) !== 10
        && body.charCodeAt(closeLineStart - 1) !== 13;
      splices.push({
        start: closeLineStart,
        end: closeLineStart,
        replacement: `${needsLeadingEol ? eol : ''}${renderedBlocks}${eol}`,
      });
    }
  }

  const nextBody = applySplices(body, splices);
  return {
    text: (bom ? '\uFEFF' : '') + nextBody,
    changedCount,
  };
}

function buildNewLangFile(lang, entries, eol = '\n') {
  const langLower = String(lang).toLowerCase();
  const useEol = eol === '\r\n' || eol === '\r' || eol === '\n' ? eol : '\n';
  const lines = ['"Phrases"', '{'];
  for (const item of entries) {
    if (!item || !item.text) continue;
    lines.push(`\t"${item.key}"`);
    lines.push('\t{');
    lines.push(`\t\t"${langLower}"\t\t"${item.text}"`);
    lines.push('\t}');
  }
  lines.push('}');
  return lines.join(useEol) + useEol;
}

async function loadLanguagesConfig(sourcemodConfigsDir) {
  const fallback = BUILTIN_LANGUAGES.map((item) => ({
    code: item.code,
    name: item.name,
    label: formatLanguageLabel(item.code, item.name),
  }));

  if (!sourcemodConfigsDir) {
    return { languages: sortLanguages(fallback), fromFile: false };
  }

  let resolved;
  try {
    resolved = await resolveInside(sourcemodConfigsDir, 'languages.cfg');
  } catch {
    return { languages: sortLanguages(fallback), fromFile: false };
  }
  if (!resolved.exists) {
    return { languages: sortLanguages(fallback), fromFile: false };
  }

  try {
    const st = await fs.lstat(resolved.abs);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_LANGUAGES_CFG_BYTES) {
      return { languages: sortLanguages(fallback), fromFile: false };
    }
    const buf = await fs.readFile(resolved.abs);
    if (looksLikeBinary(buf) || !isValidUtf8(buf)) {
      return { languages: sortLanguages(fallback), fromFile: false };
    }
    const parsed = parseLanguagesCfg(buf.toString('utf8'));
    if (!parsed.ok || parsed.languages.length === 0) {
      return { languages: sortLanguages(fallback), fromFile: false };
    }
    return { languages: sortLanguages(parsed.languages), fromFile: true };
  } catch {
    return { languages: sortLanguages(fallback), fromFile: false };
  }
}

async function readRegularFileInDir(dirAbs, fileName) {
  let entries;
  try {
    const dirSt = await fs.lstat(dirAbs);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
    entries = await fs.readdir(dirAbs, { withFileTypes: true });
  } catch {
    return null;
  }

  const targetLower = fileName.toLowerCase();
  // Exact match first, then case-insensitive match
  let matched = entries.find((e) => e.name === fileName);
  if (!matched) {
    matched = entries.find((e) => e.name.toLowerCase() === targetLower);
  }
  if (!matched) return null;
  if (matched.name.toLowerCase().endsWith('.bak')) return null;
  if (matched.isSymbolicLink()) {
    return { symlink: true, name: matched.name };
  }
  if (!matched.isFile()) return null;
  return { symlink: false, name: matched.name };
}

function sortDetectedFiles(fileNames) {
  const nonCore = [];
  const core = [];
  for (const name of fileNames) {
    if (isCoreTranslationFile(name)) core.push(name);
    else nonCore.push(name);
  }
  return [...nonCore, ...core];
}

async function detectPluginTranslations({
  translationsDir,
  pluginRel,
  hasSource,
  sourceText,
}) {
  if (hasSource) {
    const extracted = extractLoadTranslations(sourceText || '');
    if (extracted.files.length === 0) {
      const msg = extracted.unresolvedCount > 0
        ? '此插件的原始碼中有 LoadTranslations 呼叫，但參數無法靜態解析，因此無法自動對應翻譯檔。'
        : '此插件沒有使用翻譯檔（原始碼中找不到 LoadTranslations）。';
      return {
        detected: 'none',
        reason: 'NO_TRANSLATIONS',
        message: msg,
        fileNames: [],
        unresolvedCount: extracted.unresolvedCount,
      };
    }
    return {
      detected: 'source',
      reason: null,
      message: null,
      fileNames: sortDetectedFiles(extracted.files),
      unresolvedCount: extracted.unresolvedCount,
    };
  }

  // Binary-only fallback by plugin base name (no subfolder)
  const base = path.posix.basename(String(pluginRel || '').replace(/\\/g, '/')).replace(/\.smx$/i, '');
  const candidates = [`${base}.phrases.txt`, `plugin.${base}.txt`];
  const found = [];
  const seen = new Set();

  for (const cand of candidates) {
    if (!isSafeBareTranslationName(cand)) continue;
    const hit = await readRegularFileInDir(translationsDir, cand);
    if (!hit || hit.symlink) continue;
    const lower = hit.name.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    found.push(hit.name);
  }

  if (found.length === 0) {
    return {
      detected: 'none',
      reason: 'NO_TRANSLATIONS',
      message: `此插件沒有對應的原始碼，且在 translations 目錄中找不到同名翻譯檔（${base}.phrases.txt 或 plugin.${base}.txt）。`,
      fileNames: [],
      unresolvedCount: 0,
    };
  }

  return {
    detected: 'name',
    reason: null,
    message: null,
    fileNames: sortDetectedFiles(found),
    unresolvedCount: 0,
  };
}

async function readSafeTranslationFile(translationsDir, relPath, maxBytes) {
  const resolved = await resolveInside(translationsDir, relPath);
  if (!resolved.exists) {
    return { exists: false, abs: resolved.abs, rootReal: resolved.rootReal };
  }
  const st = await fs.lstat(resolved.abs);
  if (st.isSymbolicLink()) {
    throw pathEscape('不允許透過符號連結存取翻譯檔。');
  }
  if (!st.isFile()) {
    throw new PanelError('這不是一般檔案。', 'NOT_FILE', 400);
  }
  const size = st.size;
  const mtime = Math.round(st.mtimeMs);
  if (size > maxBytes) {
    return {
      exists: true,
      abs: resolved.abs,
      rootReal: resolved.rootReal,
      size,
      mtime,
      tooLarge: true,
      binary: false,
      invalidUtf8: false,
      buf: null,
      text: null,
      hash: null,
      parsed: null,
    };
  }
  const buf = await fs.readFile(resolved.abs);
  if (looksLikeBinary(buf)) {
    return {
      exists: true,
      abs: resolved.abs,
      rootReal: resolved.rootReal,
      size,
      mtime,
      tooLarge: false,
      binary: true,
      invalidUtf8: false,
      buf,
      text: null,
      hash: sha256Hex(buf),
      parsed: null,
    };
  }
  if (!isValidUtf8(buf)) {
    return {
      exists: true,
      abs: resolved.abs,
      rootReal: resolved.rootReal,
      size,
      mtime,
      tooLarge: false,
      binary: false,
      invalidUtf8: true,
      buf,
      text: null,
      hash: sha256Hex(buf),
      parsed: null,
    };
  }
  const text = buf.toString('utf8');
  const parsed = parsePhrasesKv(text);
  return {
    exists: true,
    abs: resolved.abs,
    rootReal: resolved.rootReal,
    size,
    mtime,
    tooLarge: false,
    binary: false,
    invalidUtf8: false,
    buf,
    text,
    hash: sha256Hex(buf),
    parsed,
  };
}

async function scanLangSubdirsForFile(translationsDir, baseFileName, maxBytes) {
  const result = new Map(); // lowerLang -> { lang, actualName, rel, data }
  let entries;
  try {
    const st = await fs.lstat(translationsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return result;
    entries = await fs.readdir(translationsDir, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const ent of entries) {
    if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
    if (!isValidLangCode(ent.name)) continue;
    const langLower = ent.name.toLowerCase();
    const langDirAbs = path.join(translationsDir, ent.name);
    const hit = await readRegularFileInDir(langDirAbs, baseFileName);
    if (!hit) continue;
    if (hit.symlink) {
      result.set(langLower, {
        lang: langLower,
        dirName: ent.name,
        actualName: hit.name,
        rel: `${ent.name}/${hit.name}`,
        symlink: true,
        data: null,
      });
      continue;
    }
    const rel = `${ent.name}/${hit.name}`;
    try {
      const data = await readSafeTranslationFile(translationsDir, rel, maxBytes);
      if (data.exists) {
        result.set(langLower, {
          lang: langLower,
          dirName: ent.name,
          actualName: hit.name,
          rel,
          symlink: false,
          data,
        });
      }
    } catch (err) {
      if (err instanceof PanelError && err.code === 'PATH_ESCAPE') {
        result.set(langLower, {
          lang: langLower,
          dirName: ent.name,
          actualName: hit.name,
          rel,
          symlink: true,
          data: null,
        });
      }
    }
  }

  return result;
}

function computeTranslationVersion(hashPairs) {
  const sorted = hashPairs
    .slice()
    .sort((a, b) => a.rel.toLowerCase().localeCompare(b.rel.toLowerCase(), 'en'));
  const h = crypto.createHash('sha256');
  for (const item of sorted) {
    h.update(`${item.rel}\0${item.hash}\n`);
  }
  return h.digest('hex');
}

function buildCombinedLanguages(cfgLanguages, foundLangCodes, countsByLang) {
  const byLower = new Map();
  for (const item of cfgLanguages) {
    const lower = item.code.toLowerCase();
    if (!byLower.has(lower)) {
      byLower.set(lower, {
        code: lower,
        name: item.name,
        label: item.label || formatLanguageLabel(lower, item.name),
      });
    }
  }
  for (const rawCode of foundLangCodes) {
    const lower = String(rawCode || '').toLowerCase();
    if (!lower || !isValidLangCode(lower)) continue;
    if (!byLower.has(lower)) {
      byLower.set(lower, {
        code: lower,
        name: lower,
        label: formatLanguageLabel(lower, null),
      });
    }
  }

  const list = [...byLower.values()].map((item) => {
    if (!countsByLang) return item;
    const translatedCount = countsByLang.get(item.code) || 0;
    return {
      ...item,
      translatedCount,
      hasData: translatedCount > 0,
    };
  });
  return sortLanguages(list);
}

async function inspectTranslationFile({
  translationsDir,
  fileName,
  cfgLanguages,
  maxBytes,
  canEdit = true,
}) {
  const core = isCoreTranslationFile(fileName);
  let actualName = fileName;

  // Check if file exists (exact or case-insensitive) and detect symlinks explicitly
  let dirExists = false;
  try {
    const st = await fs.lstat(translationsDir);
    dirExists = !st.isSymbolicLink() && st.isDirectory();
  } catch {
    dirExists = false;
  }

  if (!dirExists) {
    return {
      exists: false,
      missing: true,
      name: fileName,
      core,
      rel: `addons/sourcemod/translations/${fileName}`,
    };
  }

  const hit = await readRegularFileInDir(translationsDir, fileName);
  if (!hit) {
    return {
      exists: false,
      missing: true,
      name: fileName,
      core,
      rel: `addons/sourcemod/translations/${fileName}`,
    };
  }
  if (hit.symlink) {
    throw pathEscape('不允許透過符號連結存取翻譯檔。');
  }
  actualName = hit.name;

  const baseData = await readSafeTranslationFile(translationsDir, actualName, maxBytes);
  if (!baseData.exists) {
    return {
      exists: false,
      missing: true,
      name: fileName,
      core,
      rel: `addons/sourcemod/translations/${fileName}`,
    };
  }

  const baseRel = `addons/sourcemod/translations/${actualName}`;
  const langFiles = await scanLangSubdirsForFile(translationsDir, actualName, maxBytes);

  const hashPairs = [];
  if (baseData.hash) {
    hashPairs.push({ rel: actualName, hash: baseData.hash });
  }
  for (const lf of langFiles.values()) {
    if (!lf.symlink && lf.data && lf.data.hash) {
      hashPairs.push({ rel: lf.rel, hash: lf.data.hash });
    }
  }
  const version = baseData.hash ? computeTranslationVersion(hashPairs) : null;

  const warnings = [];
  const notes = [];
  let fileReadOnlyReason = null;
  let parseError = null;

  if (core) {
    fileReadOnlyReason = 'SourceMod 內建翻譯檔為唯讀，無法在此修改。';
  }
  if (baseData.tooLarge) {
    fileReadOnlyReason = fileReadOnlyReason || '此翻譯檔過大，無法在面板編輯。';
  } else if (baseData.binary) {
    fileReadOnlyReason = fileReadOnlyReason || '此翻譯檔含有二進位內容，無法在面板編輯。';
  } else if (baseData.invalidUtf8) {
    fileReadOnlyReason = fileReadOnlyReason || '此翻譯檔不是有效的 UTF-8 編碼，僅供檢視，無法在面板儲存。';
  } else if (!baseData.parsed || !baseData.parsed.ok) {
    parseError = baseData.parsed ? baseData.parsed.error : '翻譯檔無法解析。';
    fileReadOnlyReason = fileReadOnlyReason || `翻譯檔格式無法解析，僅供檢視：${parseError}`;
  }

  if (baseData.parsed && baseData.parsed.warnings.length > 0) {
    warnings.push(...baseData.parsed.warnings);
  }

  // Validate per-language files and report issues
  for (const lf of langFiles.values()) {
    if (lf.symlink) {
      warnings.push(`略過語系資料夾中的符號連結：translations/${lf.rel}`);
    } else if (lf.data.tooLarge) {
      warnings.push(`語系檔案 translations/${lf.rel} 超過大小上限，已略過。`);
    } else if (lf.data.binary) {
      warnings.push(`語系檔案 translations/${lf.rel} 含有二進位內容，已略過。`);
    } else if (lf.data.invalidUtf8) {
      warnings.push(`語系檔案 translations/${lf.rel} 不是有效的 UTF-8 編碼，無法儲存至該語言。`);
    } else if (!lf.data.parsed || !lf.data.parsed.ok) {
      warnings.push(`語系檔案 translations/${lf.rel} 格式無法解析：${lf.data.parsed ? lf.data.parsed.error : '未知錯誤'}`);
    } else if (lf.data.parsed.warnings.length > 0) {
      for (const w of lf.data.parsed.warnings) {
        warnings.push(`[${lf.lang}] ${w}`);
      }
    }
  }

  const phrases = [];
  const countsByLang = new Map();
  const foundLangCodes = new Set();
  const dualLangs = new Set();
  let totalPhrases = 0;
  let truncated = false;

  if (baseData.parsed && baseData.parsed.ok) {
    totalPhrases = baseData.parsed.phrases.length;
    for (const code of baseData.parsed.languagesFound) {
      foundLangCodes.add(code);
    }
    for (const lf of langFiles.values()) {
      if (!lf.symlink && lf.data && lf.data.parsed && lf.data.parsed.ok) {
        foundLangCodes.add(lf.lang);
      }
    }

    for (let i = 0; i < baseData.parsed.phrases.length; i += 1) {
      const block = baseData.parsed.phrases[i];
      const enEntry = block.langs.get('en') || null;
      let firstText = '';
      for (const entry of block.entries) {
        if (entry.lowerKey !== '#format') {
          firstText = entry.value;
          break;
        }
      }
      const enText = enEntry ? enEntry.value : null;
      if (enEntry) {
        countsByLang.set('en', (countsByLang.get('en') || 0) + 1);
      }

      const translations = {};
      // 1. Inline non-en translations from base file
      for (const [langLower, entry] of block.langs.entries()) {
        if (langLower === 'en') continue;
        translations[langLower] = {
          text: entry.value,
          storage: 'inline',
        };
      }

      // 2. Per-language folder translations (SourceMod loads folder after base, so folder wins)
      for (const [langLower, lf] of langFiles.entries()) {
        if (langLower === 'en') continue;
        if (lf.symlink || !lf.data || !lf.data.parsed || !lf.data.parsed.ok) continue;
        const folderBlock = lf.data.parsed.phraseByKey.get(block.key);
        if (!folderBlock) continue;
        const folderEntry = folderBlock.langs.get(langLower);
        if (!folderEntry) continue;
        const hasInline = Object.prototype.hasOwnProperty.call(translations, langLower);
        if (hasInline) {
          dualLangs.add(langLower);
        }
        translations[langLower] = {
          text: folderEntry.value,
          storage: 'folder',
          ...(hasInline ? { origin: 'both' } : {}),
        };
      }

      for (const langLower of Object.keys(translations)) {
        countsByLang.set(langLower, (countsByLang.get(langLower) || 0) + 1);
      }

      if (i < MAX_PHRASES_RETURNED) {
        phrases.push({
          key: block.key,
          format: block.format,
          en: enText,
          base: enText !== null ? enText : firstText,
          translations,
        });
      } else {
        truncated = true;
      }
    }
  }

  const languages = buildCombinedLanguages(cfgLanguages, foundLangCodes, countsByLang);
  const labelByCode = new Map(languages.map((l) => [l.code, l.label]));

  for (const langLower of dualLangs) {
    const label = labelByCode.get(langLower) || langLower;
    notes.push(`語言「${label}」同時存在於主檔與語系資料夾，依 SourceMod 規則以語系資料夾為準，編輯時也會寫入語系資料夾。`);
  }

  const fileReadOnly = Boolean(core || baseData.tooLarge || baseData.binary || baseData.invalidUtf8 || parseError);
  const readOnly = fileReadOnly || !canEdit;
  const readOnlyReason = fileReadOnly
    ? fileReadOnlyReason
    : (!canEdit ? '此帳號為唯讀，無法修改翻譯檔。' : null);

  return {
    exists: true,
    missing: false,
    name: actualName,
    core,
    rel: baseRel,
    size: baseData.size,
    mtime: baseData.mtime,
    invalidUtf8: baseData.invalidUtf8,
    binary: baseData.binary,
    tooLarge: baseData.tooLarge,
    parseError,
    readOnly,
    fileReadOnly,
    readOnlyReason,
    version,
    phraseCount: totalPhrases,
    truncated,
    storageDefault: (baseData.parsed && baseData.parsed.ok && baseData.parsed.hasInlineNonEn) ? 'inline' : 'folder',
    phrases,
    languages,
    languagesWithData: languages.filter((l) => l.translatedCount > 0).map((l) => l.code),
    warnings,
    notes,
    _internal: {
      actualName,
      baseData,
      langFiles,
      foundLangCodes,
    },
  };
}

function assertValidLanguageForSave(rawLang, cfgLanguages, foundLangCodes) {
  if (typeof rawLang !== 'string' || !isValidLangCode(rawLang)) {
    throw new PanelError(`語言代碼不合法：「${String(rawLang || '')}」。`, 'UNKNOWN_LANGUAGE', 400);
  }
  const langLower = rawLang.toLowerCase();
  if (langLower === 'en') {
    throw new PanelError('英文（en）為基準參考文字，無法在此修改。', 'LANG_READONLY', 400);
  }
  const inCfg = cfgLanguages.some((l) => l.code.toLowerCase() === langLower);
  const inFile = foundLangCodes && foundLangCodes.has(langLower);
  if (!inCfg && !inFile) {
    throw new PanelError(`不支援的語言代碼：「${rawLang}」（未列於 languages.cfg）。`, 'UNKNOWN_LANGUAGE', 400);
  }
  return langLower;
}

async function replaceFileAtomic(tmp, dest) {
  try {
    await fs.rename(tmp, dest);
  } catch (err) {
    if (err.code !== 'EXDEV' && err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
    await fs.copyFile(tmp, dest);
    await fs.rm(tmp, { force: true });
  }
}

async function saveTranslationChanges({
  translationsDir,
  fileName,
  expectedVersion,
  changes,
  cfgLanguages,
  maxBytes,
  user,
  backups,
}) {
  if (isCoreTranslationFile(fileName)) {
    throw new PanelError('SourceMod 內建翻譯檔為唯讀，無法在此修改。', 'CORE_READONLY', 403);
  }
  if (typeof expectedVersion !== 'string' || !expectedVersion.trim()) {
    throw new PanelError('缺少版本檢查資訊，請重新載入後再儲存。', 'CONFLICT', 409);
  }
  if (!Array.isArray(changes)) {
    throw new PanelError('變更清單格式不正確。', 'BAD_CHANGES', 400);
  }
  if (changes.length > MAX_CHANGES_PER_SAVE) {
    throw new PanelError(`單次最多只能儲存 ${MAX_CHANGES_PER_SAVE} 項變更。`, 'BAD_CHANGES', 400);
  }

  const state = await inspectTranslationFile({
    translationsDir,
    fileName,
    cfgLanguages,
    maxBytes,
    canEdit: true,
  });

  if (!state.exists) {
    throw new PanelError('找不到這個翻譯檔。', 'NOT_FOUND', 404);
  }
  if (state.binary) {
    throw new PanelError('翻譯檔含有二進位內容，無法在面板編輯。', 'BINARY', 400);
  }
  if (state.tooLarge) {
    throw new PanelError('翻譯檔超過大小上限，無法在面板編輯。', 'TOO_LARGE', 400);
  }
  if (state.invalidUtf8) {
    throw new PanelError('翻譯檔不是有效的 UTF-8 編碼，為避免毀損檔案已拒絕儲存。', 'INVALID_UTF8', 400);
  }
  if (state.parseError) {
    throw new PanelError(`翻譯檔格式無法解析，無法儲存：${state.parseError}`, 'PARSE_ERROR', 400);
  }

  if (expectedVersion !== state.version) {
    throw new PanelError('翻譯檔已被其他程式修改，請重新載入後再儲存。', 'CONFLICT', 409);
  }

  const { actualName, baseData, langFiles, foundLangCodes } = state._internal;
  const baseParsed = baseData.parsed;

  // Validate and normalize every change before touching any file
  const seenPairs = new Set();
  const baseEdits = [];
  const folderEditsByLang = new Map(); // langLower -> [{ key, lang, text }]
  const touchedLangs = new Set();
  let effectiveChangeCount = 0;

  for (const rawChange of changes) {
    if (!rawChange || typeof rawChange.key !== 'string' || typeof rawChange.text !== 'string') {
      throw new PanelError('變更項目格式不正確。', 'BAD_CHANGES', 400);
    }
    const key = rawChange.key;
    const baseBlock = baseParsed.phraseByKey.get(key);
    if (!baseBlock) {
      throw new PanelError(`找不到短語鍵「${key}」。`, 'UNKNOWN_PHRASE', 400);
    }

    const langLower = assertValidLanguageForSave(rawChange.lang, cfgLanguages, foundLangCodes);
    const pairKey = `${langLower}\0${key}`;
    if (seenPairs.has(pairKey)) {
      throw new PanelError(`短語「${key}」（${langLower}）在同一批儲存中重複出現。`, 'BAD_CHANGES', 400);
    }
    seenPairs.add(pairKey);

    const sanitized = rawChange.text === '' ? '' : sanitizeTranslationValue(rawChange.text);

    // Deterministic storage resolution:
    // 1. If folder file exists and has this phrase -> edit folder (even if inline also exists, since folder wins in SourceMod)
    // 2. Else if base file phrase already has inline entry for this lang -> edit inline
    // 3. Else if folder file exists -> add phrase to folder file
    // 4. Else if base file already has inline lines for any non-en language -> store inline in base file
    // 5. Else -> create translations/<lang>/<file>
    const lf = langFiles.get(langLower) || null;
    const inlineEntry = baseBlock.langs.get(langLower) || null;
    const folderHasPhrase = Boolean(
      lf && !lf.symlink && lf.data && lf.data.parsed && lf.data.parsed.ok
      && lf.data.parsed.phraseByKey.has(key)
      && lf.data.parsed.phraseByKey.get(key).langs.has(langLower),
    );

    let target; // 'inline' | 'folder'
    let currentValue = '';
    if (folderHasPhrase) {
      target = 'folder';
      currentValue = lf.data.parsed.phraseByKey.get(key).langs.get(langLower).value;
    } else if (inlineEntry) {
      target = 'inline';
      currentValue = inlineEntry.value;
    } else if (lf) {
      target = 'folder';
      currentValue = '';
    } else if (baseParsed.hasInlineNonEn) {
      target = 'inline';
      currentValue = '';
    } else {
      target = 'folder';
      currentValue = '';
    }

    if (sanitized === currentValue) {
      continue;
    }

    effectiveChangeCount += 1;
    touchedLangs.add(langLower);

    if (target === 'inline') {
      baseEdits.push({ key, lang: langLower, text: sanitized });
    } else {
      if (!folderEditsByLang.has(langLower)) folderEditsByLang.set(langLower, []);
      folderEditsByLang.get(langLower).push({ key, lang: langLower, text: sanitized });
    }
  }

  if (effectiveChangeCount === 0) {
    return {
      unchanged: true,
      changedCount: 0,
      langs: [],
      written: [],
      backups: [],
      actualName,
    };
  }

  // Prepare all write plans in memory before touching disk (atomic validation)
  const writePlans = [];

  if (baseEdits.length > 0) {
    const spliced = spliceKvEdits(baseData.text, baseEdits, { isPerLangFile: false });
    const nextBuf = Buffer.from(spliced.text, 'utf8');
    if (nextBuf.length > maxBytes) {
      throw new PanelError('儲存後的翻譯檔超過大小限制。', 'TOO_LARGE', 400);
    }
    if (!baseData.buf.equals(nextBuf)) {
      const langsInBase = [...new Set(baseEdits.map((e) => e.lang))];
      writePlans.push({
        isNew: false,
        storage: 'inline',
        langs: langsInBase,
        abs: baseData.abs,
        rootReal: baseData.rootReal,
        gameRel: `addons/sourcemod/translations/${actualName}`,
        nextBuf,
      });
    }
  }

  for (const [langLower, edits] of folderEditsByLang.entries()) {
    const lf = langFiles.get(langLower) || null;
    if (lf) {
      if (lf.symlink) {
        throw pathEscape(`不允許透過符號連結寫入語系檔案（${lf.rel}）。`);
      }
      if (lf.data.tooLarge) {
        throw new PanelError(`語系檔案 translations/${lf.rel} 超過大小上限，無法編輯。`, 'TOO_LARGE', 400);
      }
      if (lf.data.binary) {
        throw new PanelError(`語系檔案 translations/${lf.rel} 含有二進位內容，無法編輯。`, 'BINARY', 400);
      }
      if (lf.data.invalidUtf8) {
        throw new PanelError(`語系檔案 translations/${lf.rel} 不是有效的 UTF-8 編碼，已拒絕儲存。`, 'INVALID_UTF8', 400);
      }
      if (!lf.data.parsed || !lf.data.parsed.ok) {
        throw new PanelError(`語系檔案 translations/${lf.rel} 格式無法解析，已拒絕儲存。`, 'PARSE_ERROR', 400);
      }

      const spliced = spliceKvEdits(lf.data.text, edits, { isPerLangFile: true });
      const nextBuf = Buffer.from(spliced.text, 'utf8');
      if (nextBuf.length > maxBytes) {
        throw new PanelError(`儲存後的語系檔案（${lf.rel}）超過大小限制。`, 'TOO_LARGE', 400);
      }
      if (!lf.data.buf.equals(nextBuf)) {
        writePlans.push({
          isNew: false,
          storage: 'folder',
          langs: [langLower],
          abs: lf.data.abs,
          rootReal: lf.data.rootReal,
          gameRel: `addons/sourcemod/translations/${lf.rel}`,
          nextBuf,
        });
      }
    } else {
      // Creating a brand-new per-language file
      const nonEmpty = edits.filter((e) => e.text !== '');
      if (nonEmpty.length === 0) continue;

      const relUnderTrans = `${langLower}/${actualName}`;
      const resolved = await resolveInside(translationsDir, relUnderTrans);
      const parentDir = path.dirname(resolved.abs);
      if (!isInside(resolved.rootReal, parentDir)) {
        throw pathEscape('語系目錄路徑不合法。');
      }
      // Verify lang directory is not a symlink if it already exists
      try {
        const pst = await fs.lstat(parentDir);
        if (pst.isSymbolicLink() || !pst.isDirectory()) {
          throw pathEscape('語系目錄不可為符號連結或檔案。');
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }

      const newText = buildNewLangFile(langLower, nonEmpty, baseParsed.eol);
      const nextBuf = Buffer.from(newText, 'utf8');
      if (nextBuf.length > maxBytes) {
        throw new PanelError(`建立的語系檔案（${relUnderTrans}）超過大小限制。`, 'TOO_LARGE', 400);
      }
      writePlans.push({
        isNew: true,
        storage: 'folder',
        langs: [langLower],
        abs: resolved.abs,
        rootReal: resolved.rootReal,
        parentDir,
        gameRel: `addons/sourcemod/translations/${relUnderTrans}`,
        nextBuf,
      });
    }
  }

  if (writePlans.length === 0) {
    return {
      unchanged: true,
      changedCount: 0,
      langs: [],
      written: [],
      backups: [],
      actualName,
    };
  }

  const createdBackups = [];
  const written = [];

  for (const plan of writePlans) {
    if (plan.isNew) {
      await fs.mkdir(plan.parentDir, { recursive: true });
    } else if (backups) {
      const bak = await backups.add({
        kind: 'plugin-translation-save',
        gameRel: plan.gameRel,
        user,
        sourceAbs: plan.abs,
      });
      if (bak) createdBackups.push(bak);
    }

    const tmp = `${plan.abs}.panel-tmp`;
    if (!isInside(plan.rootReal, tmp)) {
      throw new PanelError('暫存寫入路徑不合法。', 'PATH_ESCAPE', 500);
    }
    try {
      await fs.writeFile(tmp, plan.nextBuf);
      await replaceFileAtomic(tmp, plan.abs);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }

    for (const lang of plan.langs) {
      written.push({
        lang,
        storage: plan.storage,
        rel: plan.gameRel,
      });
    }
  }

  return {
    unchanged: false,
    changedCount: effectiveChangeCount,
    langs: [...touchedLangs],
    written,
    backups: createdBackups,
    actualName,
  };
}

module.exports = {
  CORE_TRANSLATION_FILES,
  LANGUAGE_LABELS_ZH_TW,
  BUILTIN_LANGUAGES,
  MAX_TRANSLATION_VALUE_LENGTH,
  MAX_CHANGES_PER_SAVE,
  MAX_PHRASES_RETURNED,
  isCoreTranslationFile,
  isValidLangCode,
  formatLanguageLabel,
  sortLanguages,
  isSafeBareTranslationName,
  normalizeTranslationFileName,
  assertTranslationFileParam,
  extractLoadTranslations,
  detectEol,
  tokenizeKv,
  parsePhrasesKv,
  parseLanguagesCfg,
  sanitizeTranslationValue,
  spliceKvEdits,
  buildNewLangFile,
  loadLanguagesConfig,
  detectPluginTranslations,
  computeTranslationVersion,
  inspectTranslationFile,
  saveTranslationChanges,
};
