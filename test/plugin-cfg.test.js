'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { findAutoExecConfig, parseCfg, applyCfgChanges } = require('../src/plugin-cfg');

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
