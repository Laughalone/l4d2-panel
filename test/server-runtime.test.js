'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { EventEmitter } = require('events');
const { createServerLaunch } = require('../src/launch');
const { createAutoStart } = require('../src/autostart');
const { createServerRuntime } = require('../src/server-runtime');

function fakeSpawn(calls) {
  return (exe, args, opts) => {
    const child = new EventEmitter();
    child.pid = 4242 + calls.length;
    child.unref = () => {};
    calls.push({ exe, args, opts, pid: child.pid });
    process.nextTick(() => child.emit('spawn'));
    return child;
  };
}

async function harness(opts = {}) {
  const dir = opts.dir || await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-runtime-'));
  const srcds = path.join(dir, 'server', 'srcds.exe');
  const paths = { dataDir: dir, serverRoot: path.join(dir, 'server'), srcds };
  await fs.mkdir(paths.serverRoot, { recursive: true });
  const calls = [];
  const state = {
    running: Boolean(opts.running),
    portOpen: Boolean(opts.portOpen),
    pid: 1001,
    quitFails: Boolean(opts.quitFails),
    stayRunningAfterQuit: Boolean(opts.stayRunningAfterQuit),
    reappearAfterStop: Boolean(opts.reappearAfterStop),
    _stoppedOnce: false,
  };
  const launch = createServerLaunch({
    paths,
    platform: 'linux',
    spawnImpl: (exe, args, opts) => {
      const child = fakeSpawn(calls)(exe, args, opts);
      state.running = true;
      state.portOpen = true;
      return child;
    },
    isPortOpen: async () => Boolean(state.portOpen),
    isProcessRunning: async () => Boolean(state.running),
    verifyPolls: 1,
    verifyDelayMs: 0,
  });
  const audits = [];
  const auto = createAutoStart({
    paths,
    launch,
    audit: { write: async (entry) => audits.push(entry) },
    bootKey: () => 1,
    wait: async () => {},
    now: () => new Date('2026-12-06T00:00:00+08:00'),
    quiet: true,
  });
  await auto.savePrefs({
    enabled: false,
    delaySec: 0,
    crashRestartEnabled: opts.crashRestartEnabled !== false,
  });
  const pending = { flags: opts.pendingRestart ? 1 : 0 };
  const workshop = {
    async clearPendingRestartFlags() { pending.flags = 0; },
  };
  let clock = 0;
  const rconCalls = [];
  const killCalls = [];
  const runtime = createServerRuntime({
    launch,
    killer: {
      async killMatching() {
        killCalls.push(state.pid);
        state.running = false;
        state.portOpen = false;
        return { pids: [state.pid], port: 27015, matchedBy: 'PATH' };
      },
    },
    rcon: {
      async exec(cmd, opts) {
        rconCalls.push({ cmd, opts });
        if (state.quitFails) throw new Error('rcon down');
        if (!state.stayRunningAfterQuit) {
          state.running = false;
          state.portOpen = false;
        }
        return 'ok';
      },
    },
    autoStart: auto,
    workshop,
    audit: { write: async (entry) => audits.push(entry) },
    paths,
    listProcesses: async () => {
      if (state.reappearAfterStop && state._stoppedOnce) {
        return [{ pid: state.pid, exe: srcds }];
      }
      if (!state.running) {
        if (state.reappearAfterStop) state._stoppedOnce = true;
        return [];
      }
      return [{ pid: state.pid, exe: srcds }];
    },
    listPortPids: async () => {
      if (state.reappearAfterStop && state._stoppedOnce) return [state.pid];
      return (state.portOpen || state.running ? [state.pid] : []);
    },
    wait: async (ms) => { clock += Number(ms) || 0; if (opts.onWait) opts.onWait(ms, state, clock); },
    now: () => clock,
    stopTimeoutMs: opts.stopTimeoutMs != null ? opts.stopTimeoutMs : 20,
    forceWaitMs: opts.forceWaitMs != null ? opts.forceWaitMs : 5,
    crashDelayMs: opts.crashDelayMs != null ? opts.crashDelayMs : 8,
    pollIntervalMs: 100000,
    maxCrashRestarts: opts.maxCrashRestarts || 3,
    crashWindowMs: opts.crashWindowMs || 10 * 60 * 1000,
    quiet: true,
  });
  return {
    dir, paths, srcds, launch, auto, runtime, calls, audits, state, pending, rconCalls, killCalls,
    async close() { runtime.stopWatchdog(); await fs.rm(dir, { recursive: true, force: true }); },
  };
}

test('restart when stopped just starts with saved params and clears pending flags', async () => {
  const env = await harness({ pendingRestart: true });
  try {
    const job = await env.runtime.runRestart({ user: 'admin', ip: '127.0.0.1', record: async (e) => env.audits.push(e) });
    assert.equal(job.state, 'running');
    const done = await env.runtime.waitForJob();
    assert.equal(done.state, 'done');
    assert.equal(done.startedOnly, true);
    assert.equal(done.forceUsed, false);
    assert.equal(env.calls.length, 1);
    assert.equal(env.pending.flags, 0);
    assert.ok(env.audits.some((e) => e.action === 'server.restart' && e.ok === true && e.detail.startedOnly === true && e.detail.forceUsed === false));
  } finally {
    await env.close();
  }
});

test('restart stops via RCON then starts, forceUsed false', async () => {
  const env = await harness({ running: true });
  try {
    await env.runtime.runRestart({ user: 'admin', ip: '10.0.0.1', record: async (e) => env.audits.push(e) });
    const done = await env.runtime.waitForJob();
    assert.equal(done.state, 'done');
    assert.equal(done.forceUsed, false);
    assert.equal(done.startedOnly, false);
    assert.equal(env.rconCalls[0].cmd, 'quit');
    assert.equal(env.killCalls.length, 0);
    assert.equal(env.calls.length, 1);
  } finally {
    await env.close();
  }
});

test('restart force-kills when quit does not stop the process', async () => {
  const env = await harness({ running: true, stayRunningAfterQuit: true, quitFails: true, stopTimeoutMs: 5 });
  try {
    await env.runtime.runRestart({ user: 'admin', ip: '10.0.0.1', record: async (e) => env.audits.push(e) });
    const done = await env.runtime.waitForJob();
    assert.equal(done.state, 'done');
    assert.equal(done.forceUsed, true);
    assert.equal(env.killCalls.length, 1);
    assert.equal(env.calls.length, 1);
    const audit = env.audits.find((e) => e.action === 'server.restart' && e.ok === true);
    assert.equal(audit.detail.forceUsed, true);
  } finally {
    await env.close();
  }
});

test('restart does not start a second instance if one appears after stop', async () => {
  const env = await harness({ running: true, reappearAfterStop: true });
  try {
    await env.runtime.runRestart({ user: 'admin', ip: '10.0.0.1', record: async (e) => env.audits.push(e) });
    const done = await env.runtime.waitForJob();
    assert.equal(done.state, 'done');
    assert.equal(done.skippedStart, true);
    assert.equal(env.calls.length, 0);
  } finally {
    await env.close();
  }
});

test('watchdog auto-starts after an abnormal exit and records audit', async () => {
  const env = await harness({ running: true });
  try {
    const first = await env.runtime.tick();
    assert.equal(first.action, 'adopt');
    env.state.running = false;
    env.state.portOpen = false;
    const result = await env.runtime.tick();
    assert.equal(result.action, 'restarted');
    assert.equal(env.calls.length, 1);
    assert.ok(env.audits.some((e) => e.action === 'server.crash-restart' && e.ok === true && e.user === 'system' && e.detail.reason === 'abnormal-exit'));
  } finally {
    await env.close();
  }
});

test('panel stop suppresses watchdog auto-restart', async () => {
  const env = await harness({ running: true });
  try {
    await env.runtime.tick();
    env.runtime.markExpectedDown();
    env.state.running = false;
    env.state.portOpen = false;
    const result = await env.runtime.tick();
    assert.equal(result.action, 'suppressed');
    assert.equal(env.calls.length, 0);
  } finally {
    await env.close();
  }
});

test('watchdog pauses after three automatic restarts in the window', async () => {
  const env = await harness({ running: true, crashDelayMs: 0 });
  try {
    await env.runtime.tick();
    for (let i = 0; i < 3; i += 1) {
      env.state.running = false;
      env.state.portOpen = false;
      // After startSaved, isProcessRunning is true because calls.length > 0, and
      // listProcesses uses state.running. Keep list consistent after restart.
      const result = await env.runtime.tick();
      assert.equal(result.action, 'restarted', `restart ${i + 1}`);
      env.state.running = true;
    }
    env.state.running = false;
    env.state.portOpen = false;
    const paused = await env.runtime.tick();
    assert.equal(paused.action, 'paused');
    const publicState = await env.runtime.getPublicState();
    assert.equal(publicState.watchdog.paused, true);
    assert.equal(publicState.watchdog.status, 'paused');
    const starts = env.audits.filter((e) => e.action === 'server.crash-restart' && e.ok === true);
    assert.equal(starts.length, 3);
  } finally {
    await env.close();
  }
});

test('watchdog does not auto-start while auto-start hold is active', async () => {
  const env = await harness({ running: true });
  try {
    await env.runtime.tick();
    env.runtime.holdAutoStart();
    env.state.running = false;
    env.state.portOpen = false;
    const result = await env.runtime.tick();
    assert.equal(result.action, 'hold');
    assert.equal(env.calls.length, 0);
  } finally {
    await env.close();
  }
});

test('stopServer stops gracefully via RCON quit without force-kill when process exits in time', async () => {
  const env = await harness({ running: true, stayRunningAfterQuit: false });
  try {
    const res = await env.runtime.stopServer({ timeoutMs: 200 });
    assert.equal(res.forceUsed, false);
    assert.deepEqual(res.pids, []);
    assert.equal(env.rconCalls.length, 1);
    assert.equal(env.rconCalls[0].cmd, 'quit');
    assert.equal(env.rconCalls[0].opts.allowStop, true);
    assert.equal(env.killCalls.length, 0);
  } finally {
    await env.close();
  }
});

test('stopServer falls back to force-kill when RCON quit does not stop the process within timeout', async () => {
  const env = await harness({ running: true, stayRunningAfterQuit: true });
  try {
    const res = await env.runtime.stopServer({ timeoutMs: 50 });
    assert.equal(res.forceUsed, true);
    assert.deepEqual(res.pids, [1001]);
    assert.equal(env.rconCalls.length, 1);
    assert.equal(env.rconCalls[0].cmd, 'quit');
    assert.equal(env.killCalls.length, 1);
  } finally {
    await env.close();
  }
});
