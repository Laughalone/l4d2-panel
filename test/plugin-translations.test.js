'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');

const {
  CORE_TRANSLATION_FILES,
  isCoreTranslationFile,
  extractLoadTranslations,
  parsePhrasesKv,
  parseLanguagesCfg,
  sanitizeTranslationValue,
  spliceKvEdits,
  buildNewLangFile,
  loadLanguagesConfig,
  inspectTranslationFile,
  saveTranslationChanges,
} = require('../src/plugin-translations');

test('extractLoadTranslations handles .txt optional, comments, constants, path-unsafe rejection, unresolved, and dedupe', () => {
  const source = [
    '#define MY_PHRASE "custom_mod.phrases"',
    'static const char OTHER_PHRASE[] = "other_mod.phrases.txt";',
    'native void LoadTranslations(const char[] file);',
    'public void OnPluginStart() {',
    '  // LoadTranslations("commented_out.phrases");',
    '  /* LoadTranslations("block_commented.phrases"); */',
    '  LoadTranslations("common.phrases");',
    '  LoadTranslations(MY_PHRASE);',
    '  LoadTranslations("CUSTOM_MOD.phrases.txt"); // duplicate case-insensitive',
    '  LoadTranslations(OTHER_PHRASE);',
    '  LoadTranslations("plugin.basecommands");',
    '  LoadTranslations("barename");',
    '  LoadTranslations("../escape.phrases");',
    '  LoadTranslations("sub/dir.phrases");',
    '  LoadTranslations("win\\\\slash.phrases");',
    '  LoadTranslations("bad.phrases.txt.bak");',
    '  LoadTranslations(dynamicVar);',
    '}',
  ].join('\n');

  const res = extractLoadTranslations(source);
  assert.deepEqual(res.files, [
    'common.phrases.txt',
    'custom_mod.phrases.txt',
    'other_mod.phrases.txt',
    'plugin.basecommands.txt',
    'barename.txt',
  ]);
  assert.equal(res.unresolvedCount, 1);
  assert.equal(isCoreTranslationFile('common.phrases.txt'), true);
  assert.equal(isCoreTranslationFile('plugin.basecommands.txt'), true);
  assert.equal(isCoreTranslationFile('custom_mod.phrases.txt'), false);
  assert.ok(CORE_TRANSLATION_FILES.has('basecomm.phrases.txt'));
});

test('parsePhrasesKv parses quotes with escapes, comments, BOM, CRLF/LF/CR, duplicate warnings, and never throws on junk', () => {
  const raw = [
    '\uFEFF// Header comment',
    '/* Block',
    '   comment */',
    '"Phrases"',
    '{',
    '\t"Greet"',
    '\t{',
    '\t\t"#format"\t"{1:s}"',
    '\t\t"en"\t\t"Hello \\"world\\" \\\\ {1}" // inline comment',
    '\t\t"zho"\t\t"你好 \\"世界\\" {1}"',
    '\t}',
    '\t"Greet"',
    '\t{',
    '\t\t"en"\t\t"Duplicate should lose"',
    '\t}',
    '}',
    '',
  ].join('\r\n');

  const parsed = parsePhrasesKv(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.bom, true);
  assert.equal(parsed.eol, '\r\n');
  assert.equal(parsed.phrases.length, 1);
  assert.equal(parsed.phrases[0].format, '{1:s}');
  assert.equal(parsed.phrases[0].langs.get('en').value, 'Hello \\"world\\" \\\\ {1}');
  assert.equal(parsed.phrases[0].langs.get('zho').value, '你好 \\"世界\\" {1}');
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /Greet/);

  // CR-only file
  const crParsed = parsePhrasesKv('"Phrases"\r{\r\t"K"\r\t{\r\t\t"en"\t"V"\r\t}\r}\r');
  assert.equal(crParsed.ok, true);
  assert.equal(crParsed.eol, '\r');

  // Junk / malformed inputs must never throw
  for (const junk of ['', 'not phrases {}', '"Phrases" { "unclosed', '"Phrases" { "A" { "en" "x" }', '"Phrases" { /* unclosed', '{{{}}}']) {
    const r = parsePhrasesKv(junk);
    assert.equal(r.ok, false);
    assert.ok(r.error);
  }
});

test('parseLanguagesCfg dedupes duplicate ko keeping first and loadLanguagesConfig falls back when missing', async () => {
  const cfg = [
    '"Languages"',
    '{',
    '\t"en"\t\t"English"',
    '\t"zho"\t\t"TChinese"',
    '\t"ko"\t\t"KoreanA"',
    '\t"ko"\t\t"Korean"',
    '\t"chi"\t\t"SChinese"',
    '}',
  ].join('\n');

  const parsed = parseLanguagesCfg(cfg);
  assert.equal(parsed.ok, true);
  const koItems = parsed.languages.filter((l) => l.code === 'ko');
  assert.equal(koItems.length, 1);
  assert.equal(koItems[0].name, 'KoreanA');
  assert.equal(koItems[0].label, '韓文 (ko)');

  const fallback = await loadLanguagesConfig('/nonexistent-dir-l4d2-trans-test');
  assert.equal(fallback.fromFile, false);
  assert.equal(fallback.languages[0].code, 'en');
  assert.equal(fallback.languages[1].code, 'zho');
  assert.equal(fallback.languages[2].code, 'chi');
});

test('sanitizeTranslationValue escapes newlines and quotes, preserves existing escapes, rejects control chars and >4000', () => {
  assert.equal(sanitizeTranslationValue('Line1\nLine2\r\nLine3\rLine4'), 'Line1\\nLine2\\nLine3\\nLine4');
  assert.equal(sanitizeTranslationValue('Say "hi"'), 'Say \\"hi\\"');
  assert.equal(sanitizeTranslationValue('Say \\"hi\\"'), 'Say \\"hi\\"');
  assert.equal(sanitizeTranslationValue('Slash \\\\"hi"'), 'Slash \\\\\\"hi\\"');
  assert.equal(sanitizeTranslationValue('Tab\tallowed'), 'Tab\tallowed');
  assert.equal(sanitizeTranslationValue('Raw \\n stays \\n'), 'Raw \\n stays \\n');

  assert.throws(() => sanitizeTranslationValue('bad\x00null'), { code: 'BAD_VALUE' });
  assert.throws(() => sanitizeTranslationValue('bad\x07bell'), { code: 'BAD_VALUE' });
  assert.throws(() => sanitizeTranslationValue('a'.repeat(4001)), { code: 'BAD_VALUE' });
  assert.throws(() => sanitizeTranslationValue('trailing\\'), { code: 'BAD_VALUE' });
});

test('spliceKvEdits preserves untouched regions byte-exact across BOM, CRLF/LF, comments, #format, replace, insert, and clear', () => {
  // 1. Base file with BOM + CRLF + comments + #format: replace zho and insert jp, clear chi
  const beforeCrlf = [
    '\uFEFF// Keep this header comment untouched',
    '"Phrases"',
    '{',
    '\t// Keep phrase comment',
    '\t"FarFromTeam"',
    '\t{',
    '\t\t"#format"\t\t"{1:d}"',
    '\t\t"en"\t\t\t"You are {1}m away." // keep trailing comment',
    '\t\t"zho"\t\t\t"舊翻譯"',
    '\t\t"chi"\t\t\t"删除我"',
    '\t}',
    '',
    '\t"Untouched"',
    '\t{',
    '\t\t"en"\t"Leave me 100% intact"',
    '\t}',
    '}',
    '',
  ].join('\r\n');

  const afterCrlf = spliceKvEdits(beforeCrlf, [
    { key: 'FarFromTeam', lang: 'zho', text: '距離隊友 {1} 公尺。' },
    { key: 'FarFromTeam', lang: 'chi', text: '' },
    { key: 'FarFromTeam', lang: 'jp', text: 'チームから {1}m 離れています。' },
  ], { isPerLangFile: false });

  const expectedCrlf = [
    '\uFEFF// Keep this header comment untouched',
    '"Phrases"',
    '{',
    '\t// Keep phrase comment',
    '\t"FarFromTeam"',
    '\t{',
    '\t\t"#format"\t\t"{1:d}"',
    '\t\t"en"\t\t\t"You are {1}m away." // keep trailing comment',
    '\t\t"zho"\t\t\t"距離隊友 {1} 公尺。"',
    '\t\t"jp"\t\t\t"チームから {1}m 離れています。"',
    '\t}',
    '',
    '\t"Untouched"',
    '\t{',
    '\t\t"en"\t"Leave me 100% intact"',
    '\t}',
    '}',
    '',
  ].join('\r\n');

  assert.equal(afterCrlf.text, expectedCrlf);
  assert.equal(afterCrlf.text.charCodeAt(0), 0xfeff);

  // 2. LF file WITHOUT BOM: must NOT add BOM, preserves LF
  const beforeLf = '"Phrases"\n{\n\t"Hello"\n\t{\n\t\t"en"\t"Hello"\n\t}\n}\n';
  const afterLf = spliceKvEdits(beforeLf, [{ key: 'Hello', lang: 'zho', text: '哈囉' }], { isPerLangFile: false });
  assert.equal(afterLf.text, '"Phrases"\n{\n\t"Hello"\n\t{\n\t\t"en"\t"Hello"\n\t\t"zho"\t"哈囉"\n\t}\n}\n');
  assert.notEqual(afterLf.text.charCodeAt(0), 0xfeff);

  // 3. Per-language file: add new phrase block (no #format) and remove cleared block (file stays valid)
  const perLangBefore = [
    '// zho translations',
    '"Phrases"',
    '{',
    '\t"First"',
    '\t{',
    '\t\t"zho"\t\t"第一"',
    '\t}',
    '\t"Second"',
    '\t{',
    '\t\t"zho"\t\t"第二"',
    '\t}',
    '}',
    '',
  ].join('\n');

  const perLangAfter = spliceKvEdits(perLangBefore, [
    { key: 'First', lang: 'zho', text: '' },
    { key: 'Third', lang: 'zho', text: '第三' },
  ], { isPerLangFile: true });

  const perLangExpected = [
    '// zho translations',
    '"Phrases"',
    '{',
    '\t"Second"',
    '\t{',
    '\t\t"zho"\t\t"第二"',
    '\t}',
    '\t"Third"',
    '\t{',
    '\t\t"zho"\t\t"第三"',
    '\t}',
    '}',
    '',
  ].join('\n');

  assert.equal(perLangAfter.text, perLangExpected);
  assert.equal(perLangAfter.text.includes('#format'), false);

  // 4. buildNewLangFile: no BOM, no #format, only non-empty, base EOL
  const built = buildNewLangFile('zho', [
    { key: 'A', text: '甲' },
    { key: 'B', text: '' },
    { key: 'C', text: '丙' },
  ], '\r\n');
  assert.equal(built, '"Phrases"\r\n{\r\n\t"A"\r\n\t{\r\n\t\t"zho"\t\t"甲"\r\n\t}\r\n\t"C"\r\n\t{\r\n\t\t"zho"\t\t"丙"\r\n\t}\r\n}\r\n');
  assert.notEqual(built.charCodeAt(0), 0xfeff);
});

test('saveTranslationChanges enforces deterministic storage rules, rejects en/unknown lang/core, and never touches .bak', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-trans-unit-'));
  try {
    const transDir = path.join(dir, 'translations');
    await fs.mkdir(transDir, { recursive: true });
    const cfgLanguages = [
      { code: 'en', name: 'English', label: '英文 (en)' },
      { code: 'zho', name: 'TChinese', label: '繁體中文 (zho)' },
      { code: 'chi', name: 'SChinese', label: '簡體中文 (chi)' },
      { code: 'jp', name: 'Japanese', label: '日文 (jp)' },
    ];

    // Base file with ONLY en (CRLF, no BOM) -> new language creates translations/zho/<file>
    const splitBase = path.join(transDir, 'split.phrases.txt');
    const splitBaseContent = '"Phrases"\r\n{\r\n\t"One"\r\n\t{\r\n\t\t"#format"\t"{1:d}"\r\n\t\t"en"\t\t"One {1}"\r\n\t}\r\n\t"Two"\r\n\t{\r\n\t\t"en"\t\t"Two"\r\n\t}\r\n}\r\n';
    await fs.writeFile(splitBase, splitBaseContent, 'utf8');
    const bakFile = path.join(transDir, 'split.phrases.txt.bak');
    await fs.writeFile(bakFile, 'DO NOT TOUCH BAK', 'utf8');

    const init = await inspectTranslationFile({
      translationsDir: transDir,
      fileName: 'split.phrases.txt',
      cfgLanguages,
      maxBytes: 1500000,
    });
    assert.equal(init.storageDefault, 'folder');

    // Reject en edit
    await assert.rejects(
      () => saveTranslationChanges({
        translationsDir: transDir,
        fileName: 'split.phrases.txt',
        expectedVersion: init.version,
        changes: [{ key: 'One', lang: 'en', text: 'Hacked' }],
        cfgLanguages,
        maxBytes: 1500000,
      }),
      { code: 'LANG_READONLY' },
    );

    // Reject unknown language
    await assert.rejects(
      () => saveTranslationChanges({
        translationsDir: transDir,
        fileName: 'split.phrases.txt',
        expectedVersion: init.version,
        changes: [{ key: 'One', lang: 'zzz', text: 'Unknown' }],
        cfgLanguages,
        maxBytes: 1500000,
      }),
      { code: 'UNKNOWN_LANGUAGE' },
    );

    // Reject core file
    await fs.writeFile(path.join(transDir, 'common.phrases.txt'), '"Phrases"\n{\n\t"Yes"\n\t{\n\t\t"en"\t"Yes"\n\t}\n}\n');
    await assert.rejects(
      () => saveTranslationChanges({
        translationsDir: transDir,
        fileName: 'common.phrases.txt',
        expectedVersion: 'anything',
        changes: [{ key: 'Yes', lang: 'zho', text: '是' }],
        cfgLanguages,
        maxBytes: 1500000,
      }),
      { code: 'CORE_READONLY' },
    );

    // Save zho on split base -> creates translations/zho/split.phrases.txt (CRLF, no BOM, no #format, only One)
    const savedNew = await saveTranslationChanges({
      translationsDir: transDir,
      fileName: 'split.phrases.txt',
      expectedVersion: init.version,
      changes: [
        { key: 'One', lang: 'zho', text: '一 {1}' },
        { key: 'Two', lang: 'zho', text: '' },
      ],
      cfgLanguages,
      maxBytes: 1500000,
    });
    assert.equal(savedNew.unchanged, false);
    assert.deepEqual(savedNew.written, [{
      lang: 'zho',
      storage: 'folder',
      rel: 'addons/sourcemod/translations/zho/split.phrases.txt',
    }]);

    // Base file and .bak must be byte-identical
    assert.equal(await fs.readFile(splitBase, 'utf8'), splitBaseContent);
    assert.equal(await fs.readFile(bakFile, 'utf8'), 'DO NOT TOUCH BAK');

    const zhoDisk = await fs.readFile(path.join(transDir, 'zho', 'split.phrases.txt'), 'utf8');
    assert.equal(zhoDisk, '"Phrases"\r\n{\r\n\t"One"\r\n\t{\r\n\t\t"zho"\t\t"一 {1}"\r\n\t}\r\n}\r\n');
    assert.notEqual(zhoDisk.charCodeAt(0), 0xfeff);

    // Clear the only phrase in zho folder file -> removes block, keeps file on disk
    const afterAdd = await inspectTranslationFile({
      translationsDir: transDir,
      fileName: 'split.phrases.txt',
      cfgLanguages,
      maxBytes: 1500000,
    });
    await saveTranslationChanges({
      translationsDir: transDir,
      fileName: 'split.phrases.txt',
      expectedVersion: afterAdd.version,
      changes: [{ key: 'One', lang: 'zho', text: '' }],
      cfgLanguages,
      maxBytes: 1500000,
    });
    const zhoCleared = await fs.readFile(path.join(transDir, 'zho', 'split.phrases.txt'), 'utf8');
    assert.equal(zhoCleared, '"Phrases"\r\n{\r\n}\r\n');

    // Dual inline + folder: folder wins for display AND edit
    const dualBase = path.join(transDir, 'dual.phrases.txt');
    await fs.writeFile(dualBase, '"Phrases"\n{\n\t"Msg"\n\t{\n\t\t"en"\t"Hi"\n\t\t"zho"\t"主檔版本"\n\t}\n}\n');
    await fs.writeFile(path.join(transDir, 'zho', 'dual.phrases.txt'), '"Phrases"\n{\n\t"Msg"\n\t{\n\t\t"zho"\t"資料夾版本"\n\t}\n}\n');

    const dualState = await inspectTranslationFile({
      translationsDir: transDir,
      fileName: 'dual.phrases.txt',
      cfgLanguages,
      maxBytes: 1500000,
    });
    assert.equal(dualState.phrases[0].translations.zho.text, '資料夾版本');
    assert.equal(dualState.phrases[0].translations.zho.storage, 'folder');
    assert.equal(dualState.phrases[0].translations.zho.origin, 'both');
    assert.ok(dualState.notes.some((n) => n.includes('語系資料夾')));

    const dualSaved = await saveTranslationChanges({
      translationsDir: transDir,
      fileName: 'dual.phrases.txt',
      expectedVersion: dualState.version,
      changes: [{ key: 'Msg', lang: 'zho', text: '更新資料夾版本' }],
      cfgLanguages,
      maxBytes: 1500000,
    });
    assert.equal(dualSaved.written[0].storage, 'folder');
    assert.ok((await fs.readFile(path.join(transDir, 'zho', 'dual.phrases.txt'), 'utf8')).includes('更新資料夾版本'));
    assert.ok((await fs.readFile(dualBase, 'utf8')).includes('主檔版本'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
