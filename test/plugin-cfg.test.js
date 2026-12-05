'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  findAutoExecConfig,
  parseCfg,
  applyCfgChanges,
  appendCvarsToCfg,
  removeCvarsFromCfg,
  buildNewCfg,
} = require('../src/plugin-cfg');

test('findAutoExecConfig resolves literals, defines, defaults, folders, comments, and rejects bad paths', () => {
  // 1. Simple literal
  const lit = findAutoExecConfig('public void OnPluginStart()\n{\n\tAutoExecConfig(true, "acs");\n}\n', 'acs');
  assert.equal(lit.found, true);
  assert.equal(lit.name, 'acs');
  assert.equal(lit.folder, 'sourcemod');
  assert.equal(lit.cfgRel, 'sourcemod/acs.cfg');
  assert.equal(lit.line, 3);

  // 2. #define with tabs/spaces
  const defSrc = [
    '#define PLUGIN_NAME\t\t\t"anti-friendly_fire_V2"',
    'public void OnPluginStart() {',
    '\tAutoExecConfig(true, \t\t\tPLUGIN_NAME);',
    '}',
  ].join('\n');
  const defRes = findAutoExecConfig(defSrc, 'aff');
  assert.equal(defRes.found, true);
  assert.equal(defRes.name, 'anti-friendly_fire_V2');
  assert.equal(defRes.cfgRel, 'sourcemod/anti-friendly_fire_V2.cfg');
  assert.equal(defRes.line, 3);

  // 3. Spaces inside parens with #define
  const spaced = findAutoExecConfig('#define PLUGIN_NAME "my_bot"\nAutoExecConfig( true, PLUGIN_NAME );', 'bot');
  assert.equal(spaced.found, true);
  assert.equal(spaced.name, 'my_bot');
  assert.equal(spaced.cfgRel, 'sourcemod/my_bot.cfg');

  // 4. Empty string -> plugin.<base>
  const empty = findAutoExecConfig('AutoExecConfig(true, "");', 'my_plugin');
  assert.equal(empty.found, true);
  assert.equal(empty.name, 'plugin.my_plugin');
  assert.equal(empty.cfgRel, 'sourcemod/plugin.my_plugin.cfg');

  // 5. Missing args -> AutoExecConfig() and AutoExecConfig(true)
  const noArgs = findAutoExecConfig('AutoExecConfig();', 'alpha');
  assert.equal(noArgs.found, true);
  assert.equal(noArgs.name, 'plugin.alpha');
  assert.equal(noArgs.cfgRel, 'sourcemod/plugin.alpha.cfg');

  const oneArg = findAutoExecConfig('AutoExecConfig(true);', 'beta');
  assert.equal(oneArg.found, true);
  assert.equal(oneArg.name, 'plugin.beta');
  assert.equal(oneArg.cfgRel, 'sourcemod/plugin.beta.cfg');

  // 6. Third folder argument
  const folder = findAutoExecConfig('AutoExecConfig(true, "l4d2_bots", "sourcemod/custom");', 'ignored');
  assert.equal(folder.found, true);
  assert.equal(folder.name, 'l4d2_bots');
  assert.equal(folder.folder, 'sourcemod/custom');
  assert.equal(folder.cfgRel, 'sourcemod/custom/l4d2_bots.cfg');

  // 7. Commented-out // and /* */ calls ignored; later real call used with accurate line number; string with "//" kept
  const commented = [
    'char url[] = "https://example.com // AutoExecConfig(true, \\"fake\\")";',
    '//AutoExecConfig(true, "auto_all_bot_game");',
    '/* multi-line comment',
    '   AutoExecConfig(true, "in_block_comment");',
    '*/',
    'AutoExecConfig(true, "real_cfg");',
  ].join('\n');
  const real = findAutoExecConfig(commented, 'cmd');
  assert.equal(real.found, true);
  assert.equal(real.name, 'real_cfg');
  assert.equal(real.cfgRel, 'sourcemod/real_cfg.cfg');
  assert.equal(real.line, 6);

  // 8. Unresolvable identifier -> error UNRESOLVED
  const unresolved = findAutoExecConfig('AutoExecConfig(true, CONFIG_FILENAME);', 'x');
  assert.equal(unresolved.found, true);
  assert.equal(unresolved.error, 'UNRESOLVED');
  assert.equal(unresolved.token, 'CONFIG_FILENAME');

  // 9. Path traversal / slash / absolute rejected
  for (const badCall of [
    'AutoExecConfig(true, "../evil");',
    'AutoExecConfig(true, "sub/name");',
    'AutoExecConfig(true, "/etc/passwd");',
    'AutoExecConfig(true, "ok", "../outside");',
    'AutoExecConfig(true, "ok", "/abs/folder");',
    'AutoExecConfig(true, "ok", "C:/Windows");',
  ]) {
    const res = findAutoExecConfig(badCall, 'x');
    assert.equal(res.found, true);
    assert.equal(res.error, 'INVALID_PATH', `expected INVALID_PATH for ${badCall}`);
    assert.equal(res.cfgRel, null);
  }

  // 10. No AutoExecConfig call
  assert.deepEqual(findAutoExecConfig('public void OnPluginStart() {}', 'none'), { found: false });
});

test('parseCfg and applyCfgChanges preserve BOM, CRLF, Chinese comments, unquoted lines, and reject injections/conflicts', () => {
  const original = '\uFEFF' + [
    '// 檔案說明（空行後不屬於下方設定）',
    '',
    '// 0=關閉插件, 1=開啟插件',
    'l4d_together_enable "1"',
    '',
    '// 判定距離',
    '// 建議: 2000 約為一個房間到另一個房間',
    'l4d_together_loner_range 2000.0 // 預設距離',
    'sm_cvar sv_alltalk 1',
    'l4d_url "https://example.com/a"',
    '',
  ].join('\r\n');

  const parsed = parseCfg(original);
  assert.equal(parsed.bom, true);
  assert.equal(parsed.newline, 'crlf');
  assert.equal(parsed.entries.length, 4);

  const [e0, e1, e2, e3] = parsed.entries;
  assert.equal(e0.name, 'l4d_together_enable');
  assert.equal(e0.value, '1');
  assert.equal(e0.quoted, true);
  assert.equal(e0.help, '0=關閉插件, 1=開啟插件');

  assert.equal(e1.name, 'l4d_together_loner_range');
  assert.equal(e1.value, '2000.0');
  assert.equal(e1.quoted, false);
  assert.equal(e1.trailingComment, ' // 預設距離');
  assert.equal(e1.help, '判定距離\n建議: 2000 約為一個房間到另一個房間');

  assert.equal(e2.name, 'sm_cvar');
  assert.equal(e2.value, 'sv_alltalk 1');
  assert.equal(e2.help, '');

  assert.equal(e3.name, 'l4d_url');
  assert.equal(e3.value, 'https://example.com/a');
  assert.equal(e3.quoted, true);

  // Unchanged value -> no-op, byte-for-byte identical
  const noop = applyCfgChanges(original, [
    { index: e0.index, name: e0.name, value: '1' },
    { index: e1.index, name: e1.name, value: '2000.0' },
  ]);
  assert.equal(noop.changed.length, 0);
  assert.equal(noop.text, original);

  // Modify one unquoted line with trailing comment and one quoted line
  const updated = applyCfgChanges(original, [
    { index: e0.index, name: e0.name, value: '0' },
    { index: e1.index, name: e1.name, value: '2500.0' },
  ]);
  assert.equal(updated.changed.length, 2);
  const expected = '\uFEFF' + [
    '// 檔案說明（空行後不屬於下方設定）',
    '',
    '// 0=關閉插件, 1=開啟插件',
    'l4d_together_enable "0"',
    '',
    '// 判定距離',
    '// 建議: 2000 約為一個房間到另一個房間',
    'l4d_together_loner_range "2500.0" // 預設距離',
    'sm_cvar sv_alltalk 1',
    'l4d_url "https://example.com/a"',
    '',
  ].join('\r\n');
  assert.equal(updated.text, expected);

  // Injection rejections: newline, CR, quote, semicolon, NUL, control char, too long
  for (const badVal of ['1\nquit', '1\rquit', '1"2', '1; quit', '1\0x', '1\x07', 'a'.repeat(513)]) {
    assert.throws(
      () => applyCfgChanges(original, [{ index: e0.index, name: e0.name, value: badVal }]),
      (err) => err.code === 'BAD_VALUE' && err.status === 400,
    );
  }

  // Index/name mismatch -> 409 CONFLICT
  assert.throws(
    () => applyCfgChanges(original, [{ index: e0.index, name: 'wrong_name', value: '0' }]),
    (err) => err.code === 'CONFLICT' && err.status === 409,
  );
  assert.throws(
    () => applyCfgChanges(original, [{ index: 999, name: e0.name, value: '0' }]),
    (err) => err.code === 'CONFLICT' && err.status === 409,
  );

  // Invalid UTF-8 (U+FFFD) refused
  assert.throws(
    () => applyCfgChanges('foo "bar\uFFFD"\n', [{ index: 0, name: 'foo', value: 'baz' }]),
    (err) => err.code === 'INVALID_UTF8' && err.status === 400,
  );
});

test('non-cvar lines (KeyValues, quoted names) are listed read-only and unchanged values skip validation', () => {
  const { parseCfg, applyCfgChanges } = require('../src/plugin-cfg');
  const text = '"Collect My Gas Cans"\r\n{\r\n\t"total cans"\t\t"12"\r\n}\r\nsm_good "1"\r\n';
  const parsed = parseCfg(text);
  const good = parsed.entries.find((e) => e.name === 'sm_good');
  const kv = parsed.entries.find((e) => e.name.startsWith('"Collect'));
  assert.equal(good.editable, true);
  assert.equal(kv.editable, false);
  // Sending every entry back with its current value is a no-op even for odd lines.
  const noop = applyCfgChanges(text, parsed.entries.map((e) => ({ index: e.index, name: e.name, value: e.value })));
  assert.equal(noop.text, text);
  assert.equal(noop.changed.length, 0);
  assert.throws(() => applyCfgChanges(text, [{ index: kv.index, name: kv.name, value: 'x' }]), /cvar/);
  const changed = applyCfgChanges(text, [{ index: good.index, name: 'sm_good', value: '0' }]);
  assert.equal(changed.text, text.replace('sm_good "1"', 'sm_good "0"'));
});

test('appendCvarsToCfg and removeCvarsFromCfg round-trip byte-for-byte across LF, CRLF, BOM, and no trailing newline', () => {
  const toAdd = [
    {
      name: 'demo_enable',
      defaultValue: '1',
      description: 'Enable plugin\nSecond line',
      hasMin: true,
      min: 0,
      hasMax: true,
      max: 1,
    },
    {
      name: 'demo_rate',
      defaultValue: '0.5',
      description: 'Rate value',
      hasMin: false,
      min: null,
      hasMax: false,
      max: null,
    },
  ];

  const originals = [
    // 1. Real SourceMod CRLF format with trailing blank lines
    '// This file was auto-generated by SourceMod (v1.12.0.7177)\r\n// ConVars for plugin "demo.smx"\r\n\r\n\r\n// Existing\r\n// -\r\n// Default: "1"\r\ndemo_old "1"\r\n\r\n\r\n',
    // 2. LF with single trailing newline
    '// Existing\n// -\n// Default: "1"\ndemo_old "1"\n',
    // 3. UTF-8 BOM + CRLF
    '\uFEFF// Existing\r\n// -\r\n// Default: "1"\r\ndemo_old "1"\r\n\r\n',
    // 4. LF with NO trailing newline
    '// Existing\ndemo_old "1"',
    // 5. CRLF with NO trailing newline
    '// Header\r\n\r\ndemo_old "1"',
    // 6. Empty file
    '',
  ];

  for (const orig of originals) {
    const appended = appendCvarsToCfg(orig, toAdd);
    assert.ok(appended.includes('demo_enable "1"'));
    assert.ok(appended.includes('// Minimum: "0.000000"'));
    assert.ok(appended.includes('// Maximum: "1.000000"'));
    assert.ok(appended.includes('// Enable plugin'));
    assert.ok(appended.includes('// Second line'));
    assert.ok(appended.includes('demo_rate "0.5"'));
    const removed = removeCvarsFromCfg(appended, ['DEMO_ENABLE', 'demo_rate', 'nonexistent_cvar']);
    assert.deepEqual(removed.removed, ['demo_enable', 'demo_rate']);
    assert.deepEqual(removed.notFound, ['nonexistent_cvar']);
    assert.equal(removed.text, orig);
  }
});

test('removeCvarsFromCfg preserves file header, removes only directly preceding comments, and neutralizes/rejects injections', () => {
  const cfg = [
    '// This file was auto-generated by SourceMod (v1.12.0.7177)',
    '// ConVars for plugin "test.smx"',
    '',
    '',
    '// First cvar comment',
    '// -',
    '// Default: "1"',
    'first_cvar "1"',
    '',
    '// Second cvar comment',
    '// -',
    '// Default: "2"',
    'second_cvar "2"',
    '',
    '',
  ].join('\r\n');

  const remFirst = removeCvarsFromCfg(cfg, ['first_cvar']);
  assert.deepEqual(remFirst.removed, ['first_cvar']);
  assert.deepEqual(remFirst.notFound, []);
  const expectedAfterFirst = [
    '// This file was auto-generated by SourceMod (v1.12.0.7177)',
    '// ConVars for plugin "test.smx"',
    '',
    '',
    '// Second cvar comment',
    '// -',
    '// Default: "2"',
    'second_cvar "2"',
    '',
    '',
  ].join('\r\n');
  assert.equal(remFirst.text, expectedAfterFirst);

  // Description newline injection must be commented out on every line
  const safeDesc = appendCvarsToCfg('a "1"\n', [{
    name: 'b',
    defaultValue: '2',
    description: 'ok\r\nquit\nsm_ban #1 0',
    hasMin: false,
    hasMax: false,
  }]);
  for (const line of safeDesc.split('\n')) {
    if (line.includes('quit') || line.includes('sm_ban')) {
      assert.ok(line.startsWith('// '), `expected injected line to be commented: ${line}`);
    }
  }

  // Injection in defaultValue rejected
  for (const badDefault of ['1"2', '1; quit', '1\nquit', '1\rquit']) {
    assert.throws(
      () => appendCvarsToCfg('a "1"\n', [{ name: 'b', defaultValue: badDefault, description: '' }]),
      (err) => err.code === 'BAD_VALUE' && err.status === 400,
    );
  }

  // buildNewCfg
  const built = buildNewCfg('sub/demo.smx', [{
    name: 'demo_x',
    defaultValue: '1',
    description: 'Demo X',
    hasMin: true,
    min: 0,
    hasMax: true,
    max: 5,
  }]);
  assert.ok(built.startsWith('// This file was created by L4D2 Panel from the plugin source\n// ConVars for plugin "sub/demo.smx"\n\n\n'));
  assert.ok(built.includes('// Demo X\n// -\n// Default: "1"\n// Minimum: "0.000000"\n// Maximum: "5.000000"\ndemo_x "1"\n'));
});

test('parseCfg separates AutoExecConfig meta lines from editable help, ignores headers/blank lines, and handles long/Chinese comments', () => {
  const longDescLines = Array.from({ length: 15 }, (_, i) => `說明第 ${i + 1} 行：繁體中文說明`);
  const cfg = [
    '// This file was auto-generated by SourceMod (v1.12.0.7177)',
    '// ConVars for plugin "demo.smx"',
    '',
    '// 這是檔頭自由註解（有空行隔開，不可附加到下方參數）',
    '',
    '// Enable the feature',
    '// - 0: disabled',
    '// - 1: enabled',
    '// -',
    '// Default: "1"',
    '// Minimum: "0.000000"',
    '// Maximum: "1.000000"',
    'l4d_foo "1" // 行尾備註',
    '',
    '// -',
    '// Default: "5"',
    'l4d_meta_only "5"',
    '',
    'l4d_bare "0"',
    '',
    ...longDescLines.map((line) => `// ${line}`),
    '// -',
    '// Default: "2"',
    'l4d_long "2"',
    '',
    '// This file was created by L4D2 Panel from the plugin source',
    '// ConVars for plugin "demo.smx"',
    '// 直接跟在標頭後的說明',
    'l4d_after_header "3"',
    '',
  ].join('\n');

  const parsed = parseCfg(cfg);
  assert.equal(parsed.entries.length, 5);

  const [foo, metaOnly, bare, longEntry, afterHeader] = parsed.entries;

  assert.equal(foo.name, 'l4d_foo');
  assert.equal(foo.help, 'Enable the feature\n- 0: disabled\n- 1: enabled');
  assert.deepEqual(foo.metaLines, [
    '// -',
    '// Default: "1"',
    '// Minimum: "0.000000"',
    '// Maximum: "1.000000"',
  ]);
  assert.equal(foo.commentStart, 5);
  assert.equal(foo.trailingComment, ' // 行尾備註');

  assert.equal(metaOnly.name, 'l4d_meta_only');
  assert.equal(metaOnly.help, '');
  assert.deepEqual(metaOnly.metaLines, ['// -', '// Default: "5"']);
  assert.equal(metaOnly.commentStart, 14);

  assert.equal(bare.name, 'l4d_bare');
  assert.equal(bare.help, '');
  assert.deepEqual(bare.metaLines, []);
  assert.equal(bare.commentStart, null);

  // >10 lines should NOT be truncated
  assert.equal(longEntry.name, 'l4d_long');
  assert.equal(longEntry.help, longDescLines.join('\n'));
  assert.deepEqual(longEntry.metaLines, ['// -', '// Default: "2"']);

  // Header comments directly above a cvar must not attach to help
  assert.equal(afterHeader.name, 'l4d_after_header');
  assert.equal(afterHeader.help, '直接跟在標頭後的說明');
  assert.deepEqual(afterHeader.metaLines, []);
  assert.equal(afterHeader.commentStart, afterHeader.index - 1);
});

test('applyCfgChanges edits help cleanly across BOM/CRLF, meta lines, empty/new/cleared help, multi-edit shifts, and validation', () => {
  const original = '\uFEFF' + [
    '// This file was auto-generated by SourceMod (v1.12.0.7177)',
    '// ConVars for plugin "demo.smx"',
    '',
    '// Enable feature',
    '// -',
    '// Default: "1"',
    '// Minimum: "0.000000"',
    '// Maximum: "1.000000"',
    'l4d_foo 1 // 保留行尾註解',
    '',
    '// -',
    '// Default: "10"',
    'l4d_meta_only "10"',
    '',
    'l4d_bare "0"',
    '',
    '// Old free-form note',
    'l4d_free "2"',
    '',
  ].join('\r\n');

  const parsed = parseCfg(original);
  const [foo, metaOnly, bare, free] = parsed.entries;

  // 1. No-op (identical value & help, including CRLF in help input) is byte-for-byte identical
  const noop = applyCfgChanges(original, [
    { index: foo.index, name: foo.name, value: foo.value, help: foo.help },
    { index: bare.index, name: bare.name, help: '' },
  ]);
  assert.equal(noop.changed.length, 0);
  assert.equal(noop.text, original);

  // 2. Edit help only (Chinese multi-line with blank line inside) preserves unquoted value line, metaLines, CRLF, BOM
  const helpOnly = applyCfgChanges(original, [
    { index: foo.index, name: foo.name, help: '開啟功能\r\n\r\n0=關閉，1=開啟' },
  ]);
  assert.equal(helpOnly.changed.length, 1);
  assert.equal(helpOnly.changed[0].name, 'l4d_foo');
  assert.equal(helpOnly.changed[0].valueChanged, false);
  assert.equal(helpOnly.changed[0].helpChanged, true);
  assert.equal(helpOnly.changed[0].oldHelp, 'Enable feature');
  assert.equal(helpOnly.changed[0].help, '開啟功能\n\n0=關閉，1=開啟');
  assert.equal(helpOnly.text, '\uFEFF' + [
    '// This file was auto-generated by SourceMod (v1.12.0.7177)',
    '// ConVars for plugin "demo.smx"',
    '',
    '// 開啟功能',
    '//',
    '// 0=關閉，1=開啟',
    '// -',
    '// Default: "1"',
    '// Minimum: "0.000000"',
    '// Maximum: "1.000000"',
    'l4d_foo 1 // 保留行尾註解',
    '',
    '// -',
    '// Default: "10"',
    'l4d_meta_only "10"',
    '',
    'l4d_bare "0"',
    '',
    '// Old free-form note',
    'l4d_free "2"',
    '',
  ].join('\r\n'));

  // Re-parsing Chinese multi-line help round-trips cleanly
  const reparsed = parseCfg(helpOnly.text);
  assert.equal(reparsed.entries[0].help, '開啟功能\n\n0=關閉，1=開啟');
  assert.deepEqual(reparsed.entries[0].metaLines, foo.metaLines);

  // 3. Combined edits in one save (bottom-up shifting):
  //    - foo: clear help -> keep meta lines
  //    - metaOnly: add Chinese help above meta lines
  //    - bare: add help where none existed (do NOT invent meta lines)
  //    - free: clear help (no meta -> remove comment block) AND change value
  const combined = applyCfgChanges(original, [
    { index: foo.index, name: foo.name, help: '' },
    { index: metaOnly.index, name: metaOnly.name, help: '只有預設值的參數' },
    { index: bare.index, name: bare.name, help: '原本無註解\n新增第二行' },
    { index: free.index, name: free.name, value: '9', help: '' },
  ]);
  assert.equal(combined.changed.length, 4);
  assert.equal(combined.text, '\uFEFF' + [
    '// This file was auto-generated by SourceMod (v1.12.0.7177)',
    '// ConVars for plugin "demo.smx"',
    '',
    '// -',
    '// Default: "1"',
    '// Minimum: "0.000000"',
    '// Maximum: "1.000000"',
    'l4d_foo 1 // 保留行尾註解',
    '',
    '// 只有預設值的參數',
    '// -',
    '// Default: "10"',
    'l4d_meta_only "10"',
    '',
    '// 原本無註解',
    '// 新增第二行',
    'l4d_bare "0"',
    '',
    'l4d_free "9"',
    '',
  ].join('\r\n'));

  // 4. Never adds BOM to a file without BOM, preserves LF
  const noBomLf = 'l4d_a "1"\n';
  const noBomEdited = applyCfgChanges(noBomLf, [{ index: 0, name: 'l4d_a', help: '繁中說明' }]);
  assert.equal(noBomEdited.text.charCodeAt(0) === 0xfeff, false);
  assert.equal(noBomEdited.text, '// 繁中說明\nl4d_a "1"\n');

  // 5. Reject bad help: non-string, NUL, control chars, >4000 chars, >40 lines
  for (const badHelp of [
    123,
    'ok\0bad',
    'bell\x07char',
    'a'.repeat(4001),
    Array.from({ length: 41 }, (_, i) => `line ${i}`).join('\n'),
  ]) {
    assert.throws(
      () => applyCfgChanges(original, [{ index: foo.index, name: foo.name, help: badHelp }]),
      (err) => err.code === 'BAD_VALUE' && err.status === 400,
    );
  }

  // Tabs in help are allowed
  const withTab = applyCfgChanges(noBomLf, [{ index: 0, name: 'l4d_a', help: '欄位\t說明' }]);
  assert.equal(withTab.text, '// 欄位\t說明\nl4d_a "1"\n');

  // 6. Non-editable row rejects help edit
  const kvText = '"Section"\n{\n\t"key" "val"\n}\nsm_ok "1"\n';
  const kvParsed = parseCfg(kvText);
  const kvRow = kvParsed.entries.find((e) => !e.editable);
  assert.throws(
    () => applyCfgChanges(kvText, [{ index: kvRow.index, name: kvRow.name, help: 'hack' }]),
    (err) => err.code === 'NOT_EDITABLE' && err.status === 400,
  );

  // 7. Index/name mismatch still 409 CONFLICT for help edits
  assert.throws(
    () => applyCfgChanges(original, [{ index: foo.index, name: 'wrong_name', help: '新說明' }]),
    (err) => err.code === 'CONFLICT' && err.status === 409,
  );
});

test('appendCvarsToCfg and removeCvarsFromCfg do not clobber translated Chinese descriptions on existing cvars', () => {
  const translatedCfg = '\uFEFF' + [
    '// This file was auto-generated by SourceMod (v1.12.0.7177)',
    '// ConVars for plugin "demo.smx"',
    '',
    '',
    '// 啟用插件（0=停用，1=啟用）',
    '// 這是管理員翻譯好的繁體中文說明',
    '// -',
    '// Default: "1"',
    '// Minimum: "0.000000"',
    '// Maximum: "1.000000"',
    'demo_enable "1"',
    '',
    '// 舊版已廢棄參數',
    '// -',
    '// Default: "0"',
    'demo_obsolete "0"',
    '',
    '// 第二個已翻譯參數：冷卻秒數',
    '// -',
    '// Default: "5.0"',
    'demo_cooldown "5.0"',
    '',
  ].join('\r\n');

  const afterRemove = removeCvarsFromCfg(translatedCfg, ['demo_obsolete']);
  assert.deepEqual(afterRemove.removed, ['demo_obsolete']);
  const afterAppend = appendCvarsToCfg(afterRemove.text, [{
    name: 'demo_new',
    defaultValue: '3',
    description: 'New option',
    hasMin: false,
    hasMax: false,
  }]);

  const expected = '\uFEFF' + [
    '// This file was auto-generated by SourceMod (v1.12.0.7177)',
    '// ConVars for plugin "demo.smx"',
    '',
    '',
    '// 啟用插件（0=停用，1=啟用）',
    '// 這是管理員翻譯好的繁體中文說明',
    '// -',
    '// Default: "1"',
    '// Minimum: "0.000000"',
    '// Maximum: "1.000000"',
    'demo_enable "1"',
    '',
    '// 第二個已翻譯參數：冷卻秒數',
    '// -',
    '// Default: "5.0"',
    'demo_cooldown "5.0"',
    '',
    '// New option',
    '// -',
    '// Default: "3"',
    'demo_new "3"',
    '',
  ].join('\r\n');

  assert.equal(afterAppend, expected);
  const parsed = parseCfg(afterAppend);
  assert.equal(parsed.entries[0].help, '啟用插件（0=停用，1=啟用）\n這是管理員翻譯好的繁體中文說明');
  assert.equal(parsed.entries[1].help, '第二個已翻譯參數：冷卻秒數');
  assert.equal(parsed.entries[2].help, 'New option');
});
