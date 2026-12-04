'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { buildArgs, renderCommandLine, buildWindowsStartLine, normalizeLaunch, createServerLaunch } = require('../src/launch');

const EXPECTED = [
  '-console',
  '-game', 'left4dead2',
  '-maxplayers', '31',
  '+map', 'c2m1_highway',
  '-port', '27015',
  '+exec', 'server.cfg',
  '+exec', 'ban.cfg',
  '+log', 'on',
  '+sv_lan', '0',
  '-tickrate', '64',
  '-stringtables',
];

function fakeSpawn(calls) {
  return (exe, args, opts) => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {
      calls.unrefed = true;
    };
    calls.push({ exe, args, opts, child });
    process.nextTick(() => child.emit('spawn'));
    return child;
  };
}

test('default launch arguments match the dedicated server command', () => {
  assert.deepEqual(buildArgs({}), EXPECTED);
  assert.equal(
    renderCommandLine(EXPECTED),
    'srcds.exe -console -game "left4dead2" -maxplayers 31 +map "c2m1_highway" -port 27015 +exec server.cfg +exec ban.cfg +log on +sv_lan 0 -tickrate 64 -stringtables',
  );
  const withExtra = buildArgs({ extra: '+ip 192.168.8.169' });
  assert.deepEqual(withExtra.slice(-2), ['+ip', '192.168.8.169']);
});

test('rejects shell metacharacters, paths, and out-of-range values', () => {
  for (const extra of ['cmd & calc', 'a | b', 'x;quit', 'a > b', '+exec\nserver.cfg', '"unclosed']) {
    assert.throws(() => buildArgs({ extra }), (err) => err.code === 'LAUNCH_ARGS');
  }
  assert.throws(() => buildArgs({ exec: ['../ban.cfg'] }), (err) => err.code === 'LAUNCH_ARGS');
  assert.throws(() => buildArgs({ exec: ['C:\\cfg\\server.cfg'] }), (err) => err.code === 'LAUNCH_ARGS');
  assert.throws(() => buildArgs({ maxplayers: 0 }), (err) => err.code === 'LAUNCH_ARGS');
  assert.throws(() => buildArgs({ maxplayers: 64 }), (err) => err.code === 'LAUNCH_ARGS');
  assert.throws(() => buildArgs({ map: 'c2m1_highway; quit' }), (err) => err.code === 'LAUNCH_ARGS');
  const settings = normalizeLaunch({ srcds: 'C:\\Windows\\system32\\cmd.exe', extra: '' });
  assert.equal(settings.srcds, undefined);
});

test('start uses a detached argument array and refuses a second copy', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-launch-'));
  const calls = [];
  const paths = {
    dataDir: dir,
    serverRoot: path.join(dir, 'server'),
    srcds: path.join(dir, 'server', 'srcds.exe'),
  };
  const launch = createServerLaunch({
    paths,
    platform: 'linux',
    spawnImpl: fakeSpawn(calls),
    isPortOpen: async () => false,
    isProcessRunning: async () => calls.length > 0,
    verifyPolls: 1,
    verifyDelayMs: 0,
  });
  const started = await launch.start({
    srcds: path.join(dir, 'evil.exe'),
    map: 'c2m1_highway',
  });
  assert.equal(started.pid, 4242);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, paths.srcds);
  assert.notEqual(calls[0].exe, path.join(dir, 'evil.exe'));
  assert.equal(Array.isArray(calls[0].args), true);
  assert.deepEqual(calls[0].args, EXPECTED);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(calls[0].opts.cwd, paths.serverRoot);
  assert.equal(calls.unrefed, true);
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'launch.json'), 'utf8'));
  assert.equal(saved.map, 'c2m1_highway');
  assert.equal((await launch.load()).maxplayers, 31);

  const running = createServerLaunch({
    paths,
    spawnImpl: fakeSpawn(calls),
    isPortOpen: async () => false,
    isProcessRunning: async () => true,
  });
  await assert.rejects(() => running.start({}), (err) => err.code === 'ALREADY_RUNNING');
  assert.equal(calls.length, 1);

  const busyPort = createServerLaunch({
    paths,
    spawnImpl: fakeSpawn(calls),
    isPortOpen: async () => true,
    isProcessRunning: async () => false,
  });
  await assert.rejects(() => busyPort.start({}), (err) => err.code === 'ALREADY_RUNNING');
  assert.equal(calls.length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});

test('windows launch opens a new console via cmd start and notices a quick exit', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-win-'));
  const calls = [];
  const root = path.join(dir, 'server');
  const paths = { dataDir: dir, serverRoot: root, srcds: path.join(root, 'srcds.exe') };
  const expectedLine = buildWindowsStartLine(root, paths.srcds, EXPECTED);
  assert.match(expectedLine, /^start "L4D2" /);
  assert.match(expectedLine, /-game "left4dead2"/);
  assert.match(expectedLine, /\+map "c2m1_highway"/);
  assert.doesNotMatch(expectedLine, /[&|<>^%]/);
  assert.equal(expectedLine.includes('evil.exe'), false);

  const alive = createServerLaunch({
    paths,
    platform: 'win32',
    spawnImpl: fakeSpawn(calls),
    isPortOpen: async () => false,
    isProcessRunning: async () => calls.length > 0,
    verifyPolls: 2,
    verifyDelayMs: 0,
  });
  const started = await alive.start({});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, process.env.ComSpec || 'cmd.exe');
  assert.deepEqual(calls[0].args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(calls[0].args[3], expectedLine);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.windowsVerbatimArguments, true);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.cwd, root);
  assert.equal(started.commandLine.includes('"left4dead2"'), true);
  assert.equal(started.commandLine.includes('"c2m1_highway"'), true);

  let polls = 0;
  const died = createServerLaunch({
    paths,
    platform: 'win32',
    spawnImpl: fakeSpawn(calls),
    isPortOpen: async () => false,
    isProcessRunning: async () => {
      if (calls.length < 2) return false;
      polls += 1;
      return polls === 1;
    },
    verifyPolls: 2,
    verifyDelayMs: 0,
  });
  await assert.rejects(() => died.start({}), (err) => err.code === 'START_EXITED');

  const unsafe = createServerLaunch({
    paths: { ...paths, serverRoot: path.join(dir, 'bad&dir'), dataDir: path.join(dir, 'other') },
    platform: 'win32',
    spawnImpl: fakeSpawn(calls),
    isPortOpen: async () => false,
    isProcessRunning: async () => false,
    verifyPolls: 1,
    verifyDelayMs: 0,
  });
  const before = calls.length;
  await assert.rejects(() => unsafe.start({}), (err) => err.code === 'LAUNCH_PATH');
  assert.equal(calls.length, before);
  await fs.rm(dir, { recursive: true, force: true });
});
