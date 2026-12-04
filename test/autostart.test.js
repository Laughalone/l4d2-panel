'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createServerLaunch } = require('../src/launch');
const { createAutoStart, isSameBoot, systemBootKey } = require('../src/autostart');

function fakeSpawn(calls) {
  return (exe, args, opts) => {
    const child = new EventEmitter();
    child.pid = 50;
    child.unref = () => {};
    calls.push({ exe, args, opts });
    process.nextTick(() => child.emit('spawn'));
    return child;
  };
}

function harness(dir, { boot, enabled, running, portOpen } = {}) {
  const calls = [];
  const audits = [];
  const waits = [];
  const paths = {
    dataDir: dir,
    serverRoot: path.join(dir, 'server'),
    srcds: path.join(dir, 'server', 'srcds.exe'),
  };
  const launch = createServerLaunch({
    paths,
    platform: 'linux',
    spawnImpl: fakeSpawn(calls),
    isPortOpen: async () => Boolean(portOpen),
    isProcessRunning: async () => Boolean(running) || calls.length > 0,
    verifyPolls: 1,
    verifyDelayMs: 0,
  });
  let key = boot == null ? 1_700_000_000 : boot;
  const auto = createAutoStart({
    paths,
    launch,
    audit: { write: async (entry) => { audits.push(entry); } },
    bootKey: () => key,
    wait: async (ms) => { waits.push(ms); },
    now: () => new Date('2026-12-04T12:00:00Z'),
    quiet: true,
  });
  return {
    auto,
    calls,
    audits,
    waits,
    setBoot: (value) => { key = value; },
    async setEnabled(value) {
      await auto.savePrefs({ enabled: value, delaySec: 15 });
    },
  };
}

test('boot keys within three minutes are the same boot', () => {
  assert.equal(isSameBoot(1_000_000, 1_000_100), true);
  assert.equal(isSameBoot(1_000_000, 1_000_181), false);
  assert.equal(isSameBoot(null, 1_000_000), false);
  const key = systemBootKey(() => 10_000_000, () => 25);
  assert.equal(key, Math.round((10_000_000 - 25_000) / 1000));
});

test('auto-start runs once per boot and skips when already running', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-auto-'));
  const first = harness(dir, { boot: 5_000_000 });
  const started = await first.auto.runOnce();
  assert.equal(started.ok, true);
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0].opts.shell, false);
  assert.deepEqual(first.waits, [20_000]);
  assert.equal(first.audits[0].user, 'system');
  assert.equal(first.audits[0].action, 'server.autostart');
  assert.equal(first.audits[0].ok, true);

  const again = harness(dir, { boot: 5_000_100 });
  const skipped = await again.auto.runOnce();
  assert.equal(skipped.reason, 'same-boot');
  assert.equal(again.calls.length, 0);

  const later = harness(dir, { boot: 5_000_000 + 600, running: true });
  const busy = await later.auto.runOnce();
  assert.equal(busy.ok, true);
  assert.equal(busy.autostart.lastResult.code, 'ALREADY_RUNNING');
  assert.equal(later.calls.length, 0);
  assert.equal(later.audits.at(-1).user, 'system');
  await fs.rm(dir, { recursive: true, force: true });
});

test('disabled auto-start claims the boot and does not launch', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-auto-off-'));
  const box = harness(dir, { boot: 9_000_000 });
  await box.setEnabled(false);
  const result = await box.auto.runOnce();
  assert.equal(result.reason, 'disabled');
  assert.equal(box.calls.length, 0);
  const stored = JSON.parse(await fs.readFile(box.auto.file, 'utf8'));
  assert.equal(stored.enabled, false);
  assert.equal(stored.delaySec, 15);
  assert.equal(stored.lastBootKey, 9_000_000);

  await box.setEnabled(true);
  const second = await box.auto.runOnce();
  assert.equal(second.reason, 'same-boot');
  assert.equal(box.calls.length, 0);
  await fs.rm(dir, { recursive: true, force: true });
});
