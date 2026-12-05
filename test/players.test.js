'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const {
  sanitizeReason,
  parseUserId,
  parseBanMinutes,
  findHumanPlayer,
  hasSourceModPlugin,
  buildKickCommands,
  buildBanCommands,
} = require('../src/player-actions');

test('kick and ban command builders produce expected SourceMod and vanilla commands', () => {
  assert.deepEqual(
    buildKickCommands({ userid: 2, reason: '掛機太久', hasSourceMod: true }),
    ['sm_kick #2 "掛機太久"'],
  );
  assert.deepEqual(
    buildKickCommands({ userid: 2, reason: '  ', hasSourceMod: true }),
    ['sm_kick #2'],
  );
  assert.deepEqual(
    buildKickCommands({ userid: 5, reason: '', hasSourceMod: true }),
    ['sm_kick #5'],
  );

  assert.deepEqual(
    buildBanCommands({ userid: 7, minutes: 1440, reason: '惡意 TK', hasSourceMod: true }),
    ['sm_ban #7 1440 "惡意 TK"'],
  );
  assert.deepEqual(
    buildBanCommands({ userid: 7, minutes: 0, reason: '', hasSourceMod: true }),
    ['sm_ban #7 0'],
  );

  // Vanilla fallback when basecommands.smx / basebans.smx are absent.
  assert.deepEqual(
    buildKickCommands({ userid: 2, reason: 'AFK', hasSourceMod: false }),
    ['kickid 2 AFK'],
  );
  assert.deepEqual(
    buildKickCommands({ userid: 2, reason: '', hasSourceMod: false }),
    ['kickid 2'],
  );
  assert.deepEqual(
    buildBanCommands({ userid: 5, minutes: 60, reason: 'grief', hasSourceMod: false }),
    ['banid 60 5', 'writeid'],
  );
  assert.deepEqual(
    buildBanCommands({ userid: 5, minutes: 0, reason: '', hasSourceMod: false }),
    ['banid 0 5', 'writeid'],
  );
});

test('reason sanitizer, userid/minutes validators, and player lookup reject unsafe or invalid inputs', () => {
  assert.equal(sanitizeReason(undefined), '');
  assert.equal(sanitizeReason(''), '');
  assert.equal(sanitizeReason('  隊友傷害  '), '隊友傷害');
  assert.equal(sanitizeReason('a'.repeat(80)), 'a'.repeat(80));

  for (const bad of [
    'bad "quote"',
    'bad; quit',
    'line1\nline2',
    'line1\rline2',
    'null\0byte',
    'tab\there',
    'a'.repeat(81),
    123,
  ]) {
    assert.throws(() => sanitizeReason(bad), (err) => err.code === 'PLAYER_REASON' && err.status === 400);
  }

  for (const badId of [0, -1, 1.5, '2', null, undefined, NaN]) {
    assert.throws(() => parseUserId(badId), (err) => err.code === 'PLAYER_USERID' && err.status === 400);
  }
  for (const badMins of [-1, 1.5, '60', null, undefined, NaN]) {
    assert.throws(() => parseBanMinutes(badMins), (err) => err.code === 'PLAYER_MINUTES' && err.status === 400);
  }

  const players = [
    { userid: 2, name: '玩家 一號', uniqueid: 'STEAM_1:0:12345', adr: '1.2.3.4:27005' },
    { userid: 4, name: 'Coach', uniqueid: 'BOT', adr: '' },
    { userid: 6, name: 'Nick', uniqueid: ' bot ', adr: '' },
  ];
  assert.equal(findHumanPlayer(players, 2).name, '玩家 一號');
  assert.throws(() => findHumanPlayer(players, 99), (err) => err.code === 'PLAYER_NOT_FOUND' && err.status === 404);
  assert.throws(() => findHumanPlayer(players, 4), (err) => err.code === 'PLAYER_BOT' && err.status === 400);
  assert.throws(() => findHumanPlayer(players, 6), (err) => err.code === 'PLAYER_BOT' && err.status === 400);
});

test('hasSourceModPlugin detects enabled plugins on disk and ignores disabled directory', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-smx-'));
  const pluginsDir = path.join(dir, 'plugins');
  const disabledDir = path.join(pluginsDir, 'disabled');
  await fs.mkdir(disabledDir, { recursive: true });
  await fs.writeFile(path.join(pluginsDir, 'basecommands.smx'), 'bin');
  await fs.writeFile(path.join(disabledDir, 'basebans.smx'), 'bin');

  assert.equal(await hasSourceModPlugin(pluginsDir, 'basecommands.smx'), true);
  assert.equal(await hasSourceModPlugin(pluginsDir, 'BASECOMMANDS.SMX'), true);
  assert.equal(await hasSourceModPlugin(pluginsDir, 'basebans.smx'), false);
  assert.equal(await hasSourceModPlugin(path.join(dir, 'missing'), 'basecommands.smx'), false);
  await fs.rm(dir, { recursive: true, force: true });
});
