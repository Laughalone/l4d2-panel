'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createFileService } = require('../src/files');
const { createPlugins } = require('../src/plugins');
const { createBackups } = require('../src/backups');

test('saves text with a backup, preserves CRLF, and blocks escapes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-files-'));
  const cfg = path.join(root, 'cfg');
  await fs.mkdir(cfg, { recursive: true });
  const file = path.join(cfg, 'server.cfg');
  await fs.writeFile(file, 'hostname "a"\r\n');
  await fs.writeFile(path.join(root, 'secret.txt'), 'SECRET');
  const backups = createBackups(path.join(root, 'backups'));
  await backups.load();
  const files = createFileService({
    paths: { gameDir: root, allow: { cfg } },
    config: { limits: { maxEditBytes: 100000 } },
  });
  const read = await files.read('cfg', 'server.cfg');
  assert.equal(read.newline, 'crlf');
  assert.equal(read.text, 'hostname "a"\n');
  const same = await files.save('cfg', 'server.cfg', {
    text: read.text,
    newline: 'crlf',
    bom: false,
    baseMtime: read.mtime,
  }, { user: 'admin', backups });
  assert.equal(same.unchanged, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'hostname "a"\r\n');

  const preview = await files.preview('cfg', 'server.cfg', {
    text: 'hostname "b"\n',
    newline: 'crlf',
    bom: false,
  });
  assert.equal(preview.changed, true);
  assert.equal(preview.lines.some((line) => line.type === 'add' && line.text.includes('hostname "b"')), true);
  const saved = await files.save('cfg', 'server.cfg', {
    text: 'hostname "b"\n',
    newline: 'crlf',
    bom: false,
    baseMtime: read.mtime,
  }, { user: 'admin', backups });
  assert.equal(saved.unchanged, false);
  assert.ok(saved.backup.id);
  assert.equal(await fs.readFile(file, 'utf8'), 'hostname "b"\r\n');
  const backup = await backups.readFile(saved.backup.id);
  assert.equal(await fs.readFile(backup.abs, 'utf8'), 'hostname "a"\r\n');
  await assert.rejects(files.save('cfg', 'server.cfg', {
    text: 'hostname "c"\n',
    newline: 'crlf',
    bom: false,
    baseMtime: 1,
  }, { user: 'admin', backups }), (err) => err.code === 'CONFLICT');
  assert.equal(await fs.readFile(file, 'utf8'), 'hostname "b"\r\n');
  await assert.rejects(files.read('cfg', '../secret.txt'), (err) => err.code === 'PATH_ESCAPE');
  await assert.rejects(files.read('cfg', 'evil.exe'), (err) => err.code === 'EXT_DENIED');
  await fs.rm(root, { recursive: true, force: true });
});

test('deploys a staged plugin with rollback and enable/disable', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-plugins-'));
  const game = path.join(root, 'game');
  const plugins = path.join(game, 'addons', 'sourcemod', 'plugins');
  const disabled = path.join(plugins, 'disabled');
  const scripting = path.join(game, 'addons', 'sourcemod', 'scripting');
  const staging = path.join(root, 'staging');
  await fs.mkdir(disabled, { recursive: true });
  await fs.mkdir(scripting, { recursive: true });
  await fs.mkdir(staging, { recursive: true });
  const smx = path.join(plugins, 'foo.smx');
  const sp = path.join(scripting, 'foo.sp');
  await fs.writeFile(smx, 'OLD');
  await fs.writeFile(sp, 'source');
  await fs.writeFile(path.join(staging, 'foo.smx'), 'NEW');
  const now = Date.now();
  await fs.utimes(smx, (now - 10000) / 1000, (now - 10000) / 1000);
  await fs.utimes(sp, now / 1000, now / 1000);
  const backups = createBackups(path.join(root, 'backups'));
  await backups.load();
  const service = createPlugins({
    paths: { gameDir: game, plugins, pluginsDisabled: disabled, scripting, stagingDir: staging },
  });
  const listed = await service.list();
  const item = listed.items.find((row) => row.binaryName === 'foo.smx');
  assert.equal(item.stale, true);
  assert.equal(item.pendingDeploy, true);
  const deployed = await service.deploy({ name: 'foo.smx', user: 'admin', backups });
  assert.equal(await fs.readFile(smx, 'utf8'), 'NEW');
  const old = await backups.readFile(deployed.backup.id);
  assert.equal(await fs.readFile(old.abs, 'utf8'), 'OLD');
  await service.rollback({
    backupAbs: old.abs,
    gameRel: deployed.backup.gameRel,
    user: 'admin',
    backups,
  });
  assert.equal(await fs.readFile(smx, 'utf8'), 'OLD');
  await service.setEnabled({ name: 'foo.smx', enabled: false, user: 'admin', backups });
  assert.equal(await fs.readFile(path.join(disabled, 'foo.smx'), 'utf8'), 'OLD');
  await assert.rejects(fs.access(smx));
  await service.setEnabled({ name: 'foo.smx', enabled: true, user: 'admin', backups });
  assert.equal(await fs.readFile(smx, 'utf8'), 'OLD');
  await assert.rejects(
    service.deploy({ name: '../foo.smx', user: 'admin', backups }),
    (err) => err.code === 'PATH_ESCAPE',
  );
  await fs.rm(root, { recursive: true, force: true });
});
