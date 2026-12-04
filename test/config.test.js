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
    assert.ok(config.resolved.allow.cfg);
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
