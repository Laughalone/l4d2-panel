'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const {
  DEFAULT_COMMAND_LINE,
  buildArgs,
  parseCommandLine,
  extractPort,
  renderCommandLine,
  buildWindowsStartLine,
  normalizeLaunch,
  createServerLaunch,
} = require('../src/launch');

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

const EXPECTED_LINE = 'srcds.exe -console -game "left4dead2" -maxplayers 31 +map "c2m1_highway" -port 27015 +exec server.cfg +exec ban.cfg +log on +sv_lan 0 -tickrate 64 -stringtables';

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

test('default launch arguments match the dedicated server command and parseCommandLine round-trips', () => {
  assert.deepEqual(buildArgs({}), EXPECTED);
  assert.equal(renderCommandLine(EXPECTED), EXPECTED_LINE);
  assert.equal(DEFAULT_COMMAND_LINE, EXPECTED_LINE);

  assert.deepEqual(parseCommandLine(EXPECTED_LINE), EXPECTED);
  const withoutExe = EXPECTED_LINE.replace(/^srcds\.exe\s+/, '');
  assert.deepEqual(parseCommandLine(withoutExe), EXPECTED);
  assert.equal(extractPort(EXPECTED), 27015);
  assert.equal(extractPort(['-console', '-game', 'left4dead2']), 27015);
  assert.equal(extractPort(['-console', '-port', '27016']), 27016);

  const withExtra = buildArgs({ extra: '+ip 192.168.8.169' });
  assert.deepEqual(withExtra.slice(-2), ['+ip', '192.168.8.169']);
});

test('parseCommandLine rejects shell metacharacters, unclosed quotes, paths, and bad ports', () => {
  for (const bad of [
    '',
    '   ',
    'srcds.exe',
    'srcds.exe -console & calc',
    'srcds.exe -console | whoami',
    'srcds.exe -console; quit',
    'srcds.exe -console > out.txt',
    'srcds.exe -console\n+map c1m1_hotel',
    'srcds.exe -console\r+map c1m1_hotel',
    'srcds.exe -game "unclosed',
    'srcds.exe -game "left4dead2"extra',
    'srcds.exe +exec ../ban.cfg',
    'srcds.exe +exec C:\\cfg\\server.cfg',
    'srcds.exe +exec sub/server.cfg',
    'srcds.exe +exec notacfg.txt',
    'srcds.exe -game ..',
    'srcds.exe C:foo',
    'srcds.exe /etc/passwd',
    'srcds.exe $(id)',
    'srcds.exe `id`',
    `srcds.exe ${'-a '.repeat(61)}`,
    `srcds.exe -game ${'a'.repeat(129)}`,
  ]) {
    assert.throws(() => parseCommandLine(bad), (err) => err.code === 'LAUNCH_ARGS', `should reject: ${bad}`);
  }
  assert.throws(() => extractPort(['-port', '0']), (err) => err.code === 'LAUNCH_ARGS');
  assert.throws(() => extractPort(['-port', '70000']), (err) => err.code === 'LAUNCH_ARGS');
  assert.throws(() => extractPort(['-port', 'abc']), (err) => err.code === 'LAUNCH_ARGS');

  // Legacy helpers still validate structured values.
  assert.throws(() => buildArgs({ exec: ['../ban.cfg'] }), (err) => err.code === 'LAUNCH_ARGS');
  assert.throws(() => buildArgs({ maxplayers: 0 }), (err) => err.code === 'LAUNCH_ARGS');
  assert.throws(() => buildArgs({ maxplayers: 64 }), (err) => err.code === 'LAUNCH_ARGS');
  assert.throws(() => buildArgs({ map: 'c2m1_highway; quit' }), (err) => err.code === 'LAUNCH_ARGS');
  const settings = normalizeLaunch({ srcds: 'C:\\Windows\\system32\\cmd.exe', extra: '' });
  assert.equal(settings.srcds, undefined);
});

test('load migrates legacy structured launch.json without overwriting on load', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-launch-legacy-'));
  const paths = {
    dataDir: dir,
    serverRoot: path.join(dir, 'server'),
    srcds: path.join(dir, 'server', 'srcds.exe'),
  };
  const legacyObj = {
    console: true,
    game: 'left4dead2',
    maxplayers: 16,
    map: 'c1m1_hotel',
    port: 27018,
    exec: ['server.cfg'],
    log: true,
    svLan: 0,
    tickrate: 64,
    stringtables: true,
    extra: '+ip 192.168.8.169',
  };
  const legacyRaw = `${JSON.stringify(legacyObj, null, 2)}\n`;
  await fs.writeFile(path.join(dir, 'launch.json'), legacyRaw);

  const launch = createServerLaunch({
    paths,
    platform: 'linux',
    isPortOpen: async () => false,
    isProcessRunning: async () => false,
  });
  const loaded = await launch.load();
  const expectedArgs = buildArgs(legacyObj);
  assert.deepEqual(loaded.args, expectedArgs);
  assert.equal(loaded.port, 27018);
  assert.equal(loaded.commandLine, renderCommandLine(expectedArgs));
  // File is not rewritten on load.
  assert.equal(await fs.readFile(path.join(dir, 'launch.json'), 'utf8'), legacyRaw);

  // Saving writes the new shape.
  const saved = await launch.save({ commandLine: EXPECTED_LINE });
  assert.equal(saved.commandLine, EXPECTED_LINE);
  assert.equal(saved.port, 27015);
  assert.deepEqual(saved.args, EXPECTED);
  const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'launch.json'), 'utf8'));
  assert.equal(onDisk.commandLine, EXPECTED_LINE);
  assert.equal(onDisk.port, 27015);
  assert.deepEqual(onDisk.args, EXPECTED);
  await fs.rm(dir, { recursive: true, force: true });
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
    commandLine: EXPECTED_LINE,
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
  assert.equal(saved.commandLine, EXPECTED_LINE);
  assert.equal(saved.port, 27015);
  assert.deepEqual((await launch.load()).args, EXPECTED);

  const running = createServerLaunch({
    paths,
    spawnImpl: fakeSpawn(calls),
    isPortOpen: async () => false,
    isProcessRunning: async () => true,
  });
  await assert.rejects(() => running.start({ commandLine: EXPECTED_LINE }), (err) => err.code === 'ALREADY_RUNNING');
  assert.equal(calls.length, 1);

  const busyPort = createServerLaunch({
    paths,
    spawnImpl: fakeSpawn(calls),
    isPortOpen: async () => true,
    isProcessRunning: async () => false,
  });
  await assert.rejects(() => busyPort.start({ commandLine: EXPECTED_LINE }), (err) => err.code === 'ALREADY_RUNNING');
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
  const started = await alive.start({ commandLine: EXPECTED_LINE });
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
  await assert.rejects(() => died.start({ commandLine: EXPECTED_LINE }), (err) => err.code === 'START_EXITED');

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
  await assert.rejects(() => unsafe.start({ commandLine: EXPECTED_LINE }), (err) => err.code === 'LAUNCH_PATH');
  assert.equal(calls.length, before);
  await fs.rm(dir, { recursive: true, force: true });
});
