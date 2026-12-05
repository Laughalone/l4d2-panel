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
  assert.equal(item.where, 'enabled');
  assert.equal(item.hasSource, true);
  assert.equal(item.sourceRel, 'foo.sp');
  assert.equal('stale' in item, false);
  assert.equal('uncompiled' in item, false);
  assert.equal('pendingDeploy' in item, false);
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

test('plugin list matches sources with preference order, ignores include/compiled, and omits stale/uncompiled flags', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-match-'));
  const game = path.join(root, 'game');
  const plugins = path.join(game, 'addons', 'sourcemod', 'plugins');
  const disabled = path.join(plugins, 'disabled');
  const scripting = path.join(game, 'addons', 'sourcemod', 'scripting');
  const staging = path.join(root, 'staging');
  await fs.mkdir(disabled, { recursive: true });
  await fs.mkdir(path.join(scripting, 'rootpref'), { recursive: true });
  await fs.mkdir(path.join(scripting, 'admin-flatfile'), { recursive: true });
  await fs.mkdir(path.join(scripting, 'other'), { recursive: true });
  await fs.mkdir(path.join(scripting, 'a'), { recursive: true });
  await fs.mkdir(path.join(scripting, 'longdir', 'nested'), { recursive: true });
  await fs.mkdir(path.join(scripting, 'include'), { recursive: true });
  await fs.mkdir(path.join(scripting, 'compiled'), { recursive: true });
  await fs.mkdir(staging, { recursive: true });

  // Enabled plugins
  await fs.writeFile(path.join(plugins, 'rootpref.smx'), 'SMX');
  await fs.writeFile(path.join(plugins, 'admin-flatfile.smx'), 'SMX');
  await fs.writeFile(path.join(plugins, 'shortpick.smx'), 'SMX');
  await fs.writeFile(path.join(plugins, 'CasePlugin.smx'), 'SMX');
  await fs.writeFile(path.join(plugins, 'nosrc.smx'), 'SMX');
  await fs.writeFile(path.join(plugins, 'ignoredonly.smx'), 'SMX');
  // Disabled plugin
  await fs.writeFile(path.join(disabled, 'displug.smx'), 'SMX');

  // Sources:
  // 1) root preferred over <base>/<base>.sp and other/
  await fs.writeFile(path.join(scripting, 'rootpref.sp'), 'root');
  await fs.writeFile(path.join(scripting, 'rootpref', 'rootpref.sp'), 'sub');
  await fs.writeFile(path.join(scripting, 'other', 'rootpref.sp'), 'other');
  // 2) <base>/<base>.sp preferred over other/ (plus helper #include file)
  await fs.writeFile(path.join(scripting, 'admin-flatfile', 'admin-flatfile.sp'), 'main');
  await fs.writeFile(path.join(scripting, 'admin-flatfile', 'admin-groups.sp'), 'helper');
  await fs.writeFile(path.join(scripting, 'other', 'admin-flatfile.sp'), 'other');
  // 3) shortest rel path among other subfolders
  await fs.writeFile(path.join(scripting, 'a', 'shortpick.sp'), 'short');
  await fs.writeFile(path.join(scripting, 'longdir', 'nested', 'shortpick.sp'), 'long');
  // 4) case-insensitive match
  await fs.writeFile(path.join(scripting, 'caseplugin.sp'), 'case');
  // 5) disabled plugin source
  await fs.writeFile(path.join(scripting, 'displug.sp'), 'dis');
  // 6) include/ and compiled/ must be ignored
  await fs.writeFile(path.join(scripting, 'include', 'ignoredonly.sp'), 'inc');
  await fs.writeFile(path.join(scripting, 'compiled', 'ignoredonly.sp'), 'comp');
  // 7) orphan .sp
  await fs.writeFile(path.join(scripting, 'orphan.sp'), 'orphan');

  const backups = createBackups(path.join(root, 'backups'));
  await backups.load();
  const service = createPlugins({
    paths: { gameDir: game, plugins, pluginsDisabled: disabled, scripting, stagingDir: staging },
  });

  const listed = await service.list();
  const byName = new Map(listed.items.map((item) => [item.binaryName, item]));

  assert.equal(byName.get('rootpref.smx').sourceRel, 'rootpref.sp');
  assert.equal(byName.get('rootpref.smx').hasSource, true);
  assert.equal(byName.get('admin-flatfile.smx').sourceRel, 'admin-flatfile/admin-flatfile.sp');
  assert.equal(byName.get('shortpick.smx').sourceRel, 'a/shortpick.sp');
  assert.equal(byName.get('CasePlugin.smx').sourceRel, 'caseplugin.sp');
  assert.equal(byName.get('nosrc.smx').hasSource, false);
  assert.equal(byName.get('nosrc.smx').sourceRel, null);
  assert.equal(byName.get('ignoredonly.smx').hasSource, false);
  assert.equal(byName.get('ignoredonly.smx').sourceRel, null);
  assert.equal(byName.get('displug.smx').where, 'disabled');
  assert.equal(byName.get('displug.smx').hasSource, true);
  assert.equal(byName.get('displug.smx').sourceRel, 'displug.sp');

  // Enabled plugins sorted before disabled
  const enabledIdx = listed.items.findIndex((item) => item.binaryName === 'rootpref.smx');
  const disabledIdx = listed.items.findIndex((item) => item.binaryName === 'displug.smx');
  assert.ok(enabledIdx >= 0 && disabledIdx > enabledIdx);

  // No stale / uncompiled / pendingDeploy flags on any item, and no orphan .sp in items
  assert.equal(byName.has('orphan.smx'), false);
  for (const item of listed.items) {
    assert.equal('stale' in item, false);
    assert.equal('uncompiled' in item, false);
    assert.equal('pendingDeploy' in item, false);
    assert.equal(typeof item.hasSource, 'boolean');
  }
  assert.ok(listed.unmatchedSources.some((src) => src.sourceRel === 'orphan.sp'));
  assert.ok(listed.unmatchedSources.some((src) => src.sourceRel === 'admin-flatfile/admin-groups.sp'));
  assert.equal(listed.unmatchedSources.some((src) => src.sourceRel.startsWith('include/')), false);
  assert.equal(listed.unmatchedSources.some((src) => src.sourceRel.startsWith('compiled/')), false);

  // Case-insensitive deploy mapping: staged caseplugin.smx -> plugins/CasePlugin.smx
  await fs.writeFile(path.join(staging, 'caseplugin.smx'), 'COMPILED_CASE');
  const deployed = await service.deploy({ name: 'CasePlugin.smx', user: 'admin', backups });
  assert.equal(deployed.gameRel, 'addons/sourcemod/plugins/CasePlugin.smx');
  assert.equal(await fs.readFile(path.join(plugins, 'CasePlugin.smx'), 'utf8'), 'COMPILED_CASE');

  await fs.rm(root, { recursive: true, force: true });
});
