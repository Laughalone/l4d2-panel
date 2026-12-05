'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');

test('fills defaults and can ignore environment overrides', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-cfg-'));
  const previous = process.env.PANEL_PORT;
  process.env.PANEL_PORT = '9999';
  try {
    const config = loadConfig({ panelRoot: dir, skipEnv: true, quiet: true, overrides: { port: 0 } });
    assert.equal(config.port, 0);
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.server.rcon.autoReadFromServerCfg, true);
    assert.equal(config.resolved.allow.game, config.resolved.gameDir);
    assert.deepEqual(config.editorRoots, ['game']);
    assert.equal(config.resolved.srcds, path.join(config.resolved.serverRoot, 'srcds.exe'));
    const fromEnv = loadConfig({ panelRoot: dir, quiet: true });
    assert.equal(fromEnv.port, 9999);
  } finally {
    if (previous == null) delete process.env.PANEL_PORT;
    else process.env.PANEL_PORT = previous;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rejects an unknown editor root', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-cfg-'));
  const configPath = path.join(dir, 'config.json');
  await fs.writeFile(configPath, JSON.stringify({ editorRoots: ['nope'] }));
  assert.throws(() => loadConfig({ panelRoot: dir, skipEnv: true, configPath }), /editorRoots/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('legacy editorRoots config still exposes the full gameDir as game root', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-cfg-legacy-'));
  const configPath = path.join(dir, 'config.json');
  await fs.writeFile(configPath, JSON.stringify({ editorRoots: ['cfg', 'sourcemod-configs', 'scripting'] }));
  const config = loadConfig({ panelRoot: dir, skipEnv: true, quiet: true, configPath });
  assert.equal(config.resolved.allow.game, config.resolved.gameDir);
  assert.equal(config.resolved.allow.cfg, config.resolved.cfg);
  await fs.rm(dir, { recursive: true, force: true });
});

test('defaults logs.retentionDays to 180 and rejects invalid values', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-cfg-logs-'));
  try {
    const defaultConfig = loadConfig({ panelRoot: dir, skipEnv: true, quiet: true });
    assert.equal(defaultConfig.logs.retentionDays, 180);

    const zeroPath = path.join(dir, 'zero.json');
    await fs.writeFile(zeroPath, JSON.stringify({ logs: { retentionDays: 0 } }));
    const zeroConfig = loadConfig({ panelRoot: dir, skipEnv: true, configPath: zeroPath });
    assert.equal(zeroConfig.logs.retentionDays, 0);

    const negPath = path.join(dir, 'neg.json');
    await fs.writeFile(negPath, JSON.stringify({ logs: { retentionDays: -1 } }));
    assert.throws(() => loadConfig({ panelRoot: dir, skipEnv: true, configPath: negPath }), /retentionDays/);

    const highPath = path.join(dir, 'high.json');
    await fs.writeFile(highPath, JSON.stringify({ logs: { retentionDays: 3651 } }));
    assert.throws(() => loadConfig({ panelRoot: dir, skipEnv: true, configPath: highPath }), /retentionDays/);

    const floatPath = path.join(dir, 'float.json');
    await fs.writeFile(floatPath, JSON.stringify({ logs: { retentionDays: 30.5 } }));
    assert.throws(() => loadConfig({ panelRoot: dir, skipEnv: true, configPath: floatPath }), /retentionDays/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('defaults status.pollSeconds to 15, accepts 3-120, and rejects invalid values', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-cfg-status-'));
  try {
    // Missing status key inherits default 15 via deep merge.
    const existingPath = path.join(dir, 'existing.json');
    await fs.writeFile(existingPath, JSON.stringify({ port: 8443 }));
    const defaultConfig = loadConfig({ panelRoot: dir, skipEnv: true, quiet: true, configPath: existingPath });
    assert.equal(defaultConfig.status.pollSeconds, 15);

    for (const valid of [3, 120]) {
      const p = path.join(dir, `valid-${valid}.json`);
      await fs.writeFile(p, JSON.stringify({ status: { pollSeconds: valid } }));
      const cfg = loadConfig({ panelRoot: dir, skipEnv: true, quiet: true, configPath: p });
      assert.equal(cfg.status.pollSeconds, valid);
    }

    const invalidCases = [
      ['low', { status: { pollSeconds: 2 } }],
      ['high', { status: { pollSeconds: 121 } }],
      ['float', { status: { pollSeconds: 15.5 } }],
      ['string', { status: { pollSeconds: '15' } }],
      ['negative', { status: { pollSeconds: -5 } }],
      ['non-object', { status: 15 }],
    ];
    for (const [label, body] of invalidCases) {
      const p = path.join(dir, `invalid-${label}.json`);
      await fs.writeFile(p, JSON.stringify(body));
      assert.throws(() => loadConfig({ panelRoot: dir, skipEnv: true, quiet: true, configPath: p }), /status/, `should reject ${label}`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
