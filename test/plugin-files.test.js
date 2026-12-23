'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const {
  createPluginFilesStore,
  isCvarCfgContent,
  extractSourceFilePathCandidates,
  findPluginFileSuggestions,
  isAllowedPluginExtraRel,
  listPluginExtraBrowse,
  previewPluginExtraFile,
} = require('../src/plugin-files');

test('plugin-files store: link/unlink, idempotency, never deletes disk file, vanished files stay listed, rejects escapes/.git/symlinks', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-pfiles-'));
  try {
    const gameDir = path.join(root, 'game');
    const dataDir = path.join(gameDir, 'addons', 'sourcemod', 'data');
    const gitDir = path.join(gameDir, '.git');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(gitDir, { recursive: true });

    const targetFile = path.join(dataDir, 'Demo.txt');
    const vanishedFile = path.join(dataDir, 'temp.ini');
    const outsideFile = path.join(root, 'secret.txt');
    const symlinkFile = path.join(dataDir, 'link.txt');

    await fs.writeFile(targetFile, 'hello\n');
    await fs.writeFile(vanishedFile, 'key=1\n');
    await fs.writeFile(outsideFile, 'TOP_SECRET');
    await fs.writeFile(path.join(gitDir, 'config'), '[core]\n');
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, symlinkFile);
      symlinkCreated = true;
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'ENOTSUP' && err.code !== 'EACCES') throw err;
    }

    const storeFile = path.join(root, 'plugin-files.json');
    const store = createPluginFilesStore({ file: storeFile, gameDir });
    await store.load();

    // Link valid file
    const first = await store.link('demo.smx', 'addons/sourcemod/data/Demo.txt', 'admin');
    assert.equal(first.added, true);
    assert.equal(first.entry.gameRel, 'addons/sourcemod/data/Demo.txt');
    assert.equal(first.entry.addedBy, 'admin');

    // Idempotent link (case-insensitive) keeps original entry
    const dup = await store.link('demo.smx', 'addons/sourcemod/data/Demo.txt', 'operator');
    assert.equal(dup.added, false);
    assert.equal(dup.entry.addedBy, 'admin');
    assert.equal(dup.entry.addedAt, first.entry.addedAt);

    // Link second file, then delete it from disk -> stays listed & resolve reports exists:false
    await store.link('demo.smx', 'addons/sourcemod/data/temp.ini', 'admin');
    await fs.rm(vanishedFile);

    const listed = await store.list('demo.smx');
    assert.equal(listed.length, 2);
    const resolvedVanished = await store.resolve('demo.smx', 'addons/sourcemod/data/temp.ini');
    assert.equal(resolvedVanished.linked, true);
    assert.equal(resolvedVanished.exists, false);

    // Unlink removes link but NEVER deletes the disk file
    const unlinked = await store.unlink('demo.smx', 'addons/sourcemod/data/Demo.txt');
    assert.equal(unlinked.removed, true);
    assert.equal(await fs.readFile(targetFile, 'utf8'), 'hello\n');

    // Can also unlink vanished file
    const unlinkedVanished = await store.unlink('demo.smx', 'addons/sourcemod/data/temp.ini');
    assert.equal(unlinkedVanished.removed, true);
    assert.deepEqual(await store.list('demo.smx'), []);

    // Reject path escape, .git, symlink, directory
    await assert.rejects(
      () => store.link('demo.smx', '../secret.txt', 'admin'),
      (err) => err.code === 'PATH_ESCAPE' && err.status === 400,
    );
    await assert.rejects(
      () => store.link('demo.smx', '.git/config', 'admin'),
      (err) => err.code === 'PATH_ESCAPE' && err.status === 400,
    );
    if (symlinkCreated) {
      await assert.rejects(
        () => store.link('demo.smx', 'addons/sourcemod/data/link.txt', 'admin'),
        (err) => err.code === 'PATH_ESCAPE' && err.status === 400,
      );
    }
    await assert.rejects(
      () => store.link('demo.smx', 'addons/sourcemod/data', 'admin'),
      (err) => err.code === 'NOT_FILE' && err.status === 400,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('isCvarCfgContent distinguishes cvar cfg from KeyValues, INI, and plain lists', () => {
  assert.equal(isCvarCfgContent('// help\nmy_cvar "1"\nmy_other 2.5\n'), true);
  assert.equal(isCvarCfgContent('"Settings"\n{\n\t"enable"\t"1"\n}\n'), false);
  assert.equal(isCvarCfgContent('[General]\nkey=value\nother=2\n'), false);
  assert.equal(isCvarCfgContent('c1m1_hotel\nc1m2_streets\n'), false);
  assert.equal(isCvarCfgContent('// only comments\n'), false);
});

test('extractSourceFilePathCandidates and findPluginFileSuggestions detect BuildPath, defines, and matching names while excluding primary cfg', async () => {
  const src = [
    '#include "myplugin/helper.inc"',
    '#define DATA_PATH "data/myplugin_custom.cfg"',
    'public void OnPluginStart() {',
    '  char path[PLATFORM_MAX_PATH];',
    '  BuildPath(Path_SM, path, sizeof(path), "configs/myplugin_items.txt");',
    '  BuildPath(Path_SM, path, sizeof(path), "data/%s.txt", dynamicName);',
    '  BuildPath(Path_SM, path, sizeof(path), DATA_PATH);',
    '  PrecacheModel("models/infected/witch.mdl");',
    '  AutoExecConfig(true, "myplugin");',
    '}',
  ].join('\n');

  const rawCandidates = extractSourceFilePathCandidates(src);
  const allRels = rawCandidates.flatMap((c) => c.gameRels);
  assert.ok(allRels.includes('addons/sourcemod/configs/myplugin_items.txt'));
  assert.ok(allRels.includes('addons/sourcemod/data/myplugin_custom.cfg'));
  assert.equal(allRels.some((r) => r.includes('%s')), false);
  assert.equal(allRels.some((r) => r.includes('witch.mdl')), false);
  assert.equal(allRels.some((r) => r.includes('helper.inc')), false);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-psug-'));
  try {
    const gameDir = path.join(root, 'game');
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'configs'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'data'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'gamedata'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'cfg', 'sourcemod'), { recursive: true });

    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'configs', 'myplugin_items.txt'), '"Items"\n{\n}\n');
    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'data', 'myplugin_extra.ini'), '[A]\nx=1\n');
    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'gamedata', 'myplugin.txt'), '"Games"\n{\n}\n');
    await fs.writeFile(path.join(gameDir, 'cfg', 'sourcemod', 'myplugin.cfg'), 'my_cvar "1"\n');
    await fs.writeFile(path.join(gameDir, 'cfg', 'sourcemod', 'myplugin_bonus.cfg'), 'my_bonus "1"\n');

    const suggestions = await findPluginFileSuggestions({
      gameDir,
      pluginRel: 'myplugin.smx',
      sourceText: src,
      primaryCfgGameRel: 'cfg/sourcemod/myplugin.cfg',
      linkedGameRels: [],
    });

    const rels = suggestions.map((s) => s.gameRel);
    assert.ok(rels.includes('addons/sourcemod/configs/myplugin_items.txt'));
    assert.ok(rels.includes('addons/sourcemod/data/myplugin_extra.ini'));
    assert.ok(rels.includes('cfg/sourcemod/myplugin_bonus.cfg'));
    assert.equal(rels.includes('cfg/sourcemod/myplugin.cfg'), false);
    assert.equal(rels.includes('addons/sourcemod/gamedata/myplugin.txt'), false);
    assert.equal(suggestions.find((s) => s.gameRel.endsWith('myplugin_items.txt')).reason, 'source');
    assert.equal(suggestions.find((s) => s.gameRel.endsWith('myplugin_extra.ini')).reason, 'name');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('isAllowedPluginExtraRel only accepts data, configs, and cfg paths', () => {
  assert.equal(isAllowedPluginExtraRel('addons/sourcemod/data'), true);
  assert.equal(isAllowedPluginExtraRel('addons/sourcemod/data/shop.ini'), true);
  assert.equal(isAllowedPluginExtraRel('addons/sourcemod/configs/items.txt'), true);
  assert.equal(isAllowedPluginExtraRel('cfg/server.cfg'), true);
  assert.equal(isAllowedPluginExtraRel('cfg/sourcemod/shop.cfg'), true);
  assert.equal(isAllowedPluginExtraRel('cfg'), true);
  assert.equal(isAllowedPluginExtraRel('cfgsomething/x.cfg'), false);
  assert.equal(isAllowedPluginExtraRel('addons/sourcemod/gamedata/shop.txt'), false);
  assert.equal(isAllowedPluginExtraRel('addons/sourcemod/scripting/shop.sp'), false);
  assert.equal(isAllowedPluginExtraRel('addons/sourcemod/gamedata'), false);
  assert.equal(isAllowedPluginExtraRel('maps/c1m1_hotel.bsp'), false);
  assert.equal(isAllowedPluginExtraRel(''), false);
});

test('plugin extra browse/preview stay inside allowed roots and existing out-of-scope links remain listed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-pxtra-'));
  try {
    const gameDir = path.join(root, 'game');
    const dataDir = path.join(gameDir, 'addons', 'sourcemod', 'data');
    const configsDir = path.join(gameDir, 'addons', 'sourcemod', 'configs');
    const gamedataDir = path.join(gameDir, 'addons', 'sourcemod', 'gamedata');
    const cfgDir = path.join(gameDir, 'cfg', 'sourcemod');
    const mapsDir = path.join(gameDir, 'maps');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(configsDir, { recursive: true });
    await fs.mkdir(gamedataDir, { recursive: true });
    await fs.mkdir(cfgDir, { recursive: true });
    await fs.mkdir(mapsDir, { recursive: true });

    await fs.writeFile(path.join(dataDir, 'shop.ini'), '[Shop]\npoints=1\n');
    await fs.writeFile(path.join(configsDir, 'items.txt'), '"Items"\n{\n}\n');
    await fs.writeFile(path.join(gamedataDir, 'shop.txt'), '"Games"\n{\n}\n');
    await fs.writeFile(path.join(cfgDir, 'shop.cfg'), 'shop_enable "1"\n');
    await fs.writeFile(path.join(mapsDir, 'c1m1_hotel.bsp'), 'BSP');
    await fs.writeFile(path.join(dataDir, 'shop.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await fs.writeFile(path.join(dataDir, 'bad.txt'), Buffer.from([0xc3, 0x28, 0x41]));
    await fs.writeFile(path.join(dataDir, 'long.cfg'), `${'line\n'.repeat(500)}end\n`);

    const roots = await listPluginExtraBrowse(gameDir, '');
    assert.equal(roots.virtualRoot, true);
    assert.deepEqual(roots.dirs.map((d) => d.path), [
      'addons/sourcemod/data',
      'addons/sourcemod/configs',
      'cfg',
    ]);
    assert.equal(roots.dirs.every((d) => d.exists), true);
    assert.equal(roots.files.length, 0);

    const dataListing = await listPluginExtraBrowse(gameDir, 'addons/sourcemod/data');
    const dataNames = dataListing.files.map((f) => f.name).sort();
    assert.deepEqual(dataNames, ['bad.txt', 'long.cfg', 'shop.bin', 'shop.ini']);
    assert.equal(dataListing.dirs.length, 0);

    const cfgListing = await listPluginExtraBrowse(gameDir, 'cfg');
    assert.ok(cfgListing.dirs.some((d) => d.path === 'cfg/sourcemod'));

    await assert.rejects(
      () => listPluginExtraBrowse(gameDir, 'addons/sourcemod/gamedata'),
      (err) => err.code === 'PATH_DENIED' && err.status === 400,
    );
    await assert.rejects(
      () => listPluginExtraBrowse(gameDir, 'maps'),
      (err) => err.code === 'PATH_DENIED' && err.status === 400,
    );

    const textPreview = await previewPluginExtraFile(gameDir, 'addons/sourcemod/data/shop.ini');
    assert.equal(textPreview.readable, true);
    assert.equal(textPreview.text.includes('points=1'), true);
    assert.equal(textPreview.truncated, false);

    const binPreview = await previewPluginExtraFile(gameDir, 'addons/sourcemod/data/shop.bin');
    assert.equal(binPreview.readable, false);
    assert.equal(binPreview.reason, 'BINARY');

    const utfPreview = await previewPluginExtraFile(gameDir, 'addons/sourcemod/data/bad.txt');
    assert.equal(utfPreview.readable, false);
    assert.equal(utfPreview.reason, 'INVALID_UTF8');

    const largePreview = await previewPluginExtraFile(gameDir, 'addons/sourcemod/data/shop.ini', { maxBytes: 4 });
    assert.equal(largePreview.readable, false);
    assert.equal(largePreview.reason, 'TOO_LARGE');

    const longPreview = await previewPluginExtraFile(gameDir, 'addons/sourcemod/data/long.cfg');
    assert.equal(longPreview.readable, true);
    assert.equal(longPreview.truncated, true);
    assert.equal(longPreview.text.split('\n').length <= 400, true);

    await assert.rejects(
      () => previewPluginExtraFile(gameDir, 'addons/sourcemod/gamedata/shop.txt'),
      (err) => err.code === 'PATH_DENIED' && err.status === 400,
    );

    const storeFile = path.join(root, 'plugin-files.json');
    const store = createPluginFilesStore({ file: storeFile, gameDir });
    await store.load();
    await store.link('shop.smx', 'addons/sourcemod/data/shop.ini', 'admin');
    await assert.rejects(
      () => store.link('shop.smx', 'addons/sourcemod/gamedata/shop.txt', 'admin'),
      (err) => err.code === 'PATH_DENIED' && err.status === 400,
    );
    await assert.rejects(
      () => store.link('shop.smx', 'maps/c1m1_hotel.bsp', 'admin'),
      (err) => err.code === 'PATH_DENIED' && err.status === 400,
    );

    const raw = {
      version: 1,
      plugins: {
        'shop.smx': [
          { gameRel: 'addons/sourcemod/data/shop.ini', addedAt: 1, addedBy: 'admin' },
          { gameRel: 'addons/sourcemod/gamedata/shop.txt', addedAt: 2, addedBy: 'admin' },
        ],
      },
    };
    await fs.writeFile(storeFile, `${JSON.stringify(raw, null, 2)}\n`);
    const reloaded = createPluginFilesStore({ file: storeFile, gameDir });
    await reloaded.load();
    const listed = await reloaded.list('shop.smx');
    assert.equal(listed.length, 2);
    assert.equal(listed.find((e) => e.gameRel.endsWith('shop.ini')).outOfScope, false);
    assert.equal(listed.find((e) => e.gameRel.includes('gamedata')).outOfScope, true);
    const resolved = await reloaded.resolve('shop.smx', 'addons/sourcemod/gamedata/shop.txt');
    assert.equal(resolved.linked, true);
    assert.equal(resolved.exists, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
