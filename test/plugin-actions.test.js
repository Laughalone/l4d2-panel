'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { assertPluginRel } = require('../src/safe-path');
const { pluginCommandName, buildPluginCommand, parseSmPluginInfo } = require('../src/plugin-actions');

test('assertPluginRel accepts valid 1-3 segment .smx paths and rejects traversal, backslashes, reserved dirs, spaces, and invalid names', () => {
  for (const good of [
    'acs.smx',
    'sub/my_plugin.smx',
    'a/b/plugin-v2.SMX',
    'dir1/sub_2/foo.bar.smx',
  ]) {
    assert.equal(assertPluginRel(good), good);
  }

  const badCases = [
    '',
    '../evil.smx',
    'sub/../evil.smx',
    'sub\\evil.smx',
    'disabled/x.smx',
    'DISABLED/x.smx',
    'compiler_logs/x.smx',
    'Compiler_Logs/x.smx',
    '.hidden.smx',
    'sub/.hidden.smx',
    'a/b/c/d.smx',
    'noext',
    'source.sp',
    '.smx',
    'my plugin.smx',
    'sub dir/x.smx',
    'x.smx;quit',
    '/abs/x.smx',
    'a//b.smx',
    `${'a'.repeat(160)}.smx`,
    null,
  ];

  for (const bad of badCases) {
    assert.throws(
      () => assertPluginRel(bad),
      (err) => err.code === 'PATH_ESCAPE' && err.status === 400,
      `expected PATH_ESCAPE for ${JSON.stringify(bad)}`,
    );
  }
});

test('pluginCommandName and buildPluginCommand strip .smx and reject invalid actions or paths', () => {
  assert.equal(pluginCommandName('acs.smx'), 'acs');
  assert.equal(pluginCommandName('sub/x.smx'), 'sub/x');
  assert.equal(pluginCommandName('a/b/Test.SMX'), 'a/b/Test');

  assert.equal(buildPluginCommand('unload', 'sub/x.smx'), 'sm plugins unload sub/x');
  assert.equal(buildPluginCommand('load', 'sub/x.smx'), 'sm plugins load sub/x');
  assert.equal(buildPluginCommand('reload', 'sub/x.smx'), 'sm plugins reload sub/x');
  assert.equal(buildPluginCommand('reload', 'acs.smx'), 'sm plugins reload acs');
  assert.equal(buildPluginCommand('info', 'acs.smx'), 'sm plugins info acs');

  assert.throws(
    () => buildPluginCommand('refresh', 'acs.smx'),
    (err) => err.code === 'PLUGIN_ACTION' && err.status === 400,
  );
  assert.throws(
    () => buildPluginCommand('reload', '../evil.smx'),
    (err) => err.code === 'PATH_ESCAPE' && err.status === 400,
  );
  assert.throws(
    () => buildPluginCommand('reload', 'acs.smx;quit'),
    (err) => err.code === 'PATH_ESCAPE' && err.status === 400,
  );
});

test('parseSmPluginInfo parses SourceMod sm plugins info output and handles unloaded plugins', () => {
  const sample = [
    '  Filename: l4d2_item_hint.smx',
    '  Title: [L4D2] Item Hint (Displays item hint)',
    '  Author: HarryPotter',
    '  Version: 2.5',
    '  URL: https://forums.alliedmods.net/showthread.php?t=333670',
    '  Status: running',
    '  Reloads: Map Change if Updated',
    '  Timestamp: 03/15/2025 14:22:10',
  ].join('\r\n');
  const parsed = parseSmPluginInfo(sample);
  assert.equal(parsed.found, true);
  assert.equal(parsed.source, 'rcon');
  assert.equal(parsed.name, '[L4D2] Item Hint');
  assert.equal(parsed.description, 'Displays item hint');
  assert.equal(parsed.author, 'HarryPotter');
  assert.equal(parsed.version, '2.5');
  assert.equal(parsed.url, 'https://forums.alliedmods.net/showthread.php?t=333670');
  assert.equal(parsed.status, 'running');
  assert.equal(parsed.timestamp, '03/15/2025 14:22:10');


  const realOut = [
    '  Filename: bulldozer_certificate-l4d2.smx',
    '  Title: [L4D2] Bulldozer Certificate (Lets Chargers Hit Incapacitated Survivors.)',
    '  Author: AtomicStryker',
    '  Version: 1.1.1',
    '  URL: http://forums.alliedmods.net/showthread.php?t=109797',
    '  Status: running',
    '  Timestamp: 11/05/2023 00:49:43',
    '  Hash: b36e81b006a921233af48ccbe0ade30d',
    'L 12/06/2026 - 21:06:05: rcon from "192.168.8.169:50257": command "sm plugins info bulldozer_certificate-l4d2"',
  ].join('\n');
  const p2 = parseSmPluginInfo(realOut);
  assert.equal(p2.name, '[L4D2] Bulldozer Certificate');
  assert.equal(p2.description, 'Lets Chargers Hit Incapacitated Survivors.');
  assert.equal(p2.author, 'AtomicStryker');
  assert.equal(p2.version, '1.1.1');
  assert.equal(p2.url, 'http://forums.alliedmods.net/showthread.php?t=109797');
  assert.equal(p2.status, 'running');
  assert.equal(p2.timestamp, '11/05/2023 00:49:43');

  assert.equal(parseSmPluginInfo('Plugin "foo.smx" is not loaded.'), null);
  assert.equal(parseSmPluginInfo(''), null);
});
