'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { assertPluginRel } = require('../src/safe-path');
const { pluginCommandName, buildPluginCommand } = require('../src/plugin-actions');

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
