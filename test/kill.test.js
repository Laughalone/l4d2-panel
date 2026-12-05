'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createUserStore } = require('../src/users');
const { createLockout } = require('../src/lockout');
const { verifyReauth } = require('../src/reauth');
const { selectKillPids, pidsOnPort, parseProcessList, taskkillArgs, createKiller } = require('../src/kill');
const { createServerLaunch, DEFAULT_COMMAND_LINE } = require('../src/launch');

const SRC = 'D:\\l4d2_server_steamcmd\\srcds.exe';
const OTHER = 'D:\\other\\srcds.exe';

test('selects only the configured srcds path, preferring the port owner', () => {
  const processes = [
    { pid: 10, exe: SRC },
    { pid: 11, exe: OTHER },
    { pid: 12, exe: 'D:/l4d2_server_steamcmd/srcds.exe' },
  ];
  assert.deepEqual(selectKillPids({ processes, portPids: [12], srcdsPath: SRC }).pids, [12]);
  assert.deepEqual(selectKillPids({ processes, portPids: [11], srcdsPath: SRC }).pids, []);
  assert.equal(selectKillPids({ processes: [{ pid: 10, exe: SRC }], portPids: [], srcdsPath: SRC }).code, 'PATH');
  assert.equal(selectKillPids({ processes, portPids: [], srcdsPath: SRC }).code, 'AMBIGUOUS');
  assert.equal(selectKillPids({ processes: [{ pid: 11, exe: OTHER }], portPids: [11], srcdsPath: SRC }).code, 'NOT_FOUND');
  const text = [
    'TCP    0.0.0.0:27015    0.0.0.0:0    LISTENING    14136',
    'TCP    0.0.0.0:27016    0.0.0.0:0    LISTENING    99',
    'UDP    0.0.0.0:27015    *:*    14136',
  ].join('\n');
  assert.deepEqual(pidsOnPort(text, 27015), [14136]);
  assert.deepEqual(parseProcessList('14136|D:\\l4d2_server_steamcmd\\srcds.exe\n'), [{ pid: 14136, exe: SRC }]);
  assert.deepEqual(taskkillArgs(14136), ['/PID', '14136', '/T', '/F']);
  assert.equal(taskkillArgs(14136).includes('/IM'), false);
});

test('kill records taskkill pids and refuses a wrong password before that', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-kill-'));
  const calls = [];
  const paths = { dataDir: dir, serverRoot: path.dirname(SRC), srcds: SRC };
  const launch = createServerLaunch({
    paths,
    platform: 'linux',
    isPortOpen: async () => false,
    isProcessRunning: async () => false,
    verifyPolls: 1,
    verifyDelayMs: 0,
  });
  await launch.save({ commandLine: DEFAULT_COMMAND_LINE });
  const killer = createKiller({
    paths,
    launch,
    listProcesses: async () => [
      { pid: 14136, exe: SRC },
      { pid: 8792, exe: OTHER },
    ],
    listPortPids: async () => [14136, 8792],
    killPid: async (pid) => {
      const args = taskkillArgs(pid);
      calls.push(args);
      assert.equal(args.includes('/IM'), false);
      return args;
    },
  });
  const killed = await killer.killMatching();
  assert.deepEqual(killed.pids, [14136]);
  assert.deepEqual(calls, [['/PID', '14136', '/T', '/F']]);

  const users = createUserStore(path.join(dir, 'users.json'));
  await users.load();
  await users.setPassword('admin', 'correcthorsebattery');
  const lockout = createLockout({
    maxFailures: 2,
    windowMs: 60000,
    lockoutMs: 60000,
    ipMaxFailures: 10,
  });
  const bad = await verifyReauth({ users, lockout, username: 'admin', ip: '203.0.113.9', password: 'wrong-password' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'BAD_PASSWORD');
  const locked = await verifyReauth({ users, lockout, username: 'admin', ip: '203.0.113.9', password: 'wrong-password' });
  assert.equal(locked.code, 'LOCKED');
  const still = await verifyReauth({ users, lockout, username: 'admin', ip: '203.0.113.9', password: 'correcthorsebattery' });
  assert.equal(still.code, 'LOCKED');
  assert.equal(calls.length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});
