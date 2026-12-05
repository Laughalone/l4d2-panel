'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const {
  parseMyInfo,
  parseCreateConVars,
  computeCvarSync,
  summarizeCvarSync,
  createMetaCache,
  createSyncCache,
} = require('../src/plugin-meta');
const { createPlugins } = require('../src/plugins');

test('parseMyInfo handles defines, concat, old syntax, next-line brace, no semicolon, comment decoys, UTF-8, escapes, and unresolved fallback', () => {
  // 1. Modern syntax with #define, ... concat, next-line brace, no trailing semicolon, comment decoy, Chinese text, escaped quotes
  const src1 = [
    '\uFEFF// Plugin myinfo = { name = "Decoy1", author = "Decoy" };',
    '/* Plugin myinfo = {',
    '   name = "Decoy2"',
    '}; */',
    '#define PLUGIN_NAME "L4D2 友傷保護"',
    '#define PLUGIN_VER "2.9-2026/7/25"',
    'static const char PLUGIN_AUTHOR[] = "小王 \\"Dev\\"";',
    'Plugin myinfo =',
    '{',
    '\tversion\t\t\t\t= PLUGIN_VER,',
    '\tname\t\t\t\t= PLUGIN_NAME ... " Pro",',
    '\tauthor\t\t\t\t= PLUGIN_AUTHOR,',
    '\tdescription\t\t\t= "避免\\"誤傷\\"隊友",',
    '\turl\t\t\t\t\t= "https://example.com/plugin"',
    '}',
    'public void OnPluginStart() {}',
  ].join('\n');

  const r1 = parseMyInfo(src1);
  assert.equal(r1.found, true);
  assert.equal(r1.name, 'L4D2 友傷保護 Pro');
  assert.equal(r1.author, '小王 "Dev"');
  assert.equal(r1.version, '2.9-2026/7/25');
  assert.equal(r1.description, '避免"誤傷"隊友');
  assert.equal(r1.url, 'https://example.com/plugin');
  assert.deepEqual(r1.resolved, {
    name: true,
    author: true,
    description: true,
    version: true,
    url: true,
  });

  // 2. Old SourcePawn syntax `public Plugin:myinfo = {` with unresolved SOURCEMOD_VERSION and absent url
  const src2 = [
    'public Plugin:myinfo = {',
    '  name = "Admin Flatfile",',
    '  author = "AlliedModders LLC",',
    '  version = SOURCEMOD_VERSION,',
    '  description = "Loads admins"',
    '};',
  ].join('\n');

  const r2 = parseMyInfo(src2);
  assert.equal(r2.found, true);
  assert.equal(r2.name, 'Admin Flatfile');
  assert.equal(r2.author, 'AlliedModders LLC');
  assert.equal(r2.version, 'SOURCEMOD_VERSION');
  assert.equal(r2.url, null);
  assert.equal(r2.resolved.name, true);
  assert.equal(r2.resolved.author, true);
  assert.equal(r2.resolved.version, false);
  assert.equal(r2.resolved.url, true);

  // 3. No myinfo at all (only inside string literal)
  const src3 = 'char s[] = "Plugin myinfo = { name = \\"fake\\" };";\npublic void OnPluginStart() {}';
  const r3 = parseMyInfo(src3);
  assert.equal(r3.found, false);
  assert.equal(r3.name, null);
});

test('parseCreateConVars parses concat, nested flag macros, numeric flags, min/max, AutoExecConfig_CreateConVar, comments, and unresolved names', () => {
  const src = [
    '#define PLUGIN_NAME "drop_sec"',
    '#define PLUGIN_VERSION "1.5"',
    '#define BASE_FLAGS FCVAR_NOTIFY',
    '#define VER_FLAGS BASE_FLAGS|FCVAR_DONTRECORD|FCVAR_SPONLY',
    'public void OnPluginStart() {',
    '  // CreateConVar("commented_out_cvar", "1", "ignored");',
    '  /* CreateConVar("block_comment_cvar", "1", "ignored"); */',
    '  g_cvKick = CreateConVar(',
    '    PLUGIN_NAME ... "_bot_kick",',
    '    "1",',
    '    "Line 1\\nLine 2 \\"quoted\\"",',
    '    BASE_FLAGS,',
    '    true, 0.0, true, 1.0',
    '  );',
    '  CreateConVar(PLUGIN_NAME ... "_version", PLUGIN_VERSION, "Plugin version", VER_FLAGS);',
    '  CreateConVar("inline_norec", "2", "Inline", FCVAR_NOTIFY | FCVAR_DONTRECORD, true, -1.0);',
    '  CreateConVar("numeric_norec", "3", "Num", 131072, false, 0.0);',
    '  CreateConVar("default_placeholder", "4", "Placeholder", _);',
    '  CreateConVar("unknown_flags_cvar", "5", "Unk", SOME_MYSTERY_FLAG);',
    '  AutoExecConfig_CreateConVar("auto_exec_cvar", "0.5", "From autoexecconfig", FCVAR_NOTIFY, true, 0.0, true, 10.0);',
    '  CreateConVar(dynamicName, "1", "Dynamic");',
    '}',
  ].join('\n');

  const res = parseCreateConVars(src);
  assert.equal(res.cvars.length, 7);
  assert.equal(res.unresolved.length, 1);
  assert.equal(res.unresolved[0].reason, 'unresolved_identifier');
  assert.match(res.unresolved[0].snippet, /CreateConVar\(dynamicName/);

  const byName = new Map(res.cvars.map((c) => [c.name, c]));
  assert.equal(byName.has('commented_out_cvar'), false);
  assert.equal(byName.has('block_comment_cvar'), false);

  const kick = byName.get('drop_sec_bot_kick');
  assert.equal(kick.defaultValue, '1');
  assert.equal(kick.description, 'Line 1\nLine 2 "quoted"');
  assert.deepEqual(kick.flags, { dontRecord: false, unknown: false });
  assert.equal(kick.hasMin, true);
  assert.equal(kick.min, 0);
  assert.equal(kick.hasMax, true);
  assert.equal(kick.max, 1);
  assert.equal(kick.kind, 'CreateConVar');

  const ver = byName.get('drop_sec_version');
  assert.equal(ver.defaultValue, '1.5');
  assert.deepEqual(ver.flags, { dontRecord: true, unknown: false });

  const inlineNoRec = byName.get('inline_norec');
  assert.deepEqual(inlineNoRec.flags, { dontRecord: true, unknown: false });
  assert.equal(inlineNoRec.hasMin, true);
  assert.equal(inlineNoRec.min, -1);
  assert.equal(inlineNoRec.hasMax, false);
  assert.equal(inlineNoRec.max, null);

  const numNoRec = byName.get('numeric_norec');
  assert.deepEqual(numNoRec.flags, { dontRecord: true, unknown: false });
  assert.equal(numNoRec.hasMin, false);

  const placeholder = byName.get('default_placeholder');
  assert.deepEqual(placeholder.flags, { dontRecord: false, unknown: false });

  const unk = byName.get('unknown_flags_cvar');
  assert.deepEqual(unk.flags, { dontRecord: false, unknown: true });

  const autoExec = byName.get('auto_exec_cvar');
  assert.equal(autoExec.kind, 'AutoExecConfig_CreateConVar');
  assert.equal(autoExec.defaultValue, '0.5');
  assert.equal(autoExec.max, 10);
});

test('computeCvarSync performs case-insensitive diff, skips dontRecord, ignores non-editable entries, flags unsafe defaults, and emits unresolved note', () => {
  const cvars = [
    { name: 'My_Cvar_One', defaultValue: '1', description: 'One', flags: { dontRecord: false, unknown: false } },
    { name: 'my_cvar_new', defaultValue: '2', description: 'New', flags: { dontRecord: false, unknown: false } },
    { name: 'my_cvar_unsafe', defaultValue: 'bad;quit', description: 'Bad', flags: { dontRecord: false, unknown: false } },
    { name: 'my_version', defaultValue: '1.0', description: 'Ver', flags: { dontRecord: true, unknown: false } },
    { name: 'my_unres_default', defaultValue: null, description: 'Dyn', flags: { dontRecord: false, unknown: false } },
  ];
  const entries = [
    { index: 0, name: 'my_cvar_one', value: '1', editable: true },
    { index: 1, name: 'my_version', value: '1.0', editable: true },
    { index: 2, name: 'my_old_cvar', value: '0', editable: true },
    { index: 3, name: '"KeyValuesBlock"', value: '', editable: false },
  ];
  const sync = computeCvarSync({
    cvars,
    unresolved: [{ line: 42, reason: 'dynamic_name_expr', snippet: 'CreateConVar(buf, "1")' }],
    entries,
  });

  assert.deepEqual(sync.missing.map((c) => c.name), ['my_cvar_new', 'my_cvar_unsafe']);
  assert.equal(sync.missing[0].unsafe, false);
  assert.equal(sync.missing[1].unsafe, true);
  assert.ok(sync.missing[1].unsafeReason);

  assert.deepEqual(sync.obsolete, [{ name: 'my_old_cvar', index: 2, value: '0' }]);
  assert.deepEqual(sync.skippedDontRecord, ['my_version']);
  assert.equal(sync.unresolvedCount, 1);
  assert.ok(sync.notes.some((n) => n.includes('FCVAR_DONTRECORD')));
  assert.ok(sync.notes.some((n) => n.includes('無法靜態解析')));
});

test('createMetaCache avoids re-reading unchanged files and invalidates when mtime or size changes', async () => {
  const cache = createMetaCache({ maxEntries: 2 });
  let reads = 0;
  const makeReader = (ver) => async () => {
    reads += 1;
    return `Plugin myinfo = { name = "Demo", author = "Bob", version = "${ver}" };`;
  };

  const first = await cache.getInfo('/p/a.sp', 1000, 50, makeReader('1.0'));
  assert.equal(first.version, '1.0');
  assert.equal(reads, 1);

  // Same abs + mtime + size -> cache hit, no read
  const second = await cache.getInfo('/p/a.sp', 1000, 50, makeReader('SHOULD_NOT_READ'));
  assert.equal(second.version, '1.0');
  assert.equal(reads, 1);

  // Changed mtime -> cache miss, re-reads
  const third = await cache.getInfo('/p/a.sp', 2000, 50, makeReader('1.1'));
  assert.equal(third.version, '1.1');
  assert.equal(reads, 2);

  // Fill LRU past maxEntries=2 -> evicts oldest
  await cache.getInfo('/p/b.sp', 1000, 50, makeReader('2.0'));
  await cache.getInfo('/p/c.sp', 1000, 50, makeReader('3.0'));
  assert.equal(reads, 4);
  await cache.getInfo('/p/a.sp', 2000, 50, makeReader('1.2'));
  assert.equal(reads, 5);
});

test('summarizeCvarSync classifies out_of_sync, uncertain, ok, missing-cfg-with-cvars, and no-source', () => {
  // No source => null
  assert.equal(
    summarizeCvarSync({ hasSource: false, cfgExists: true, cfgRel: 'sourcemod/a.cfg', computed: { missing: [], obsolete: [], unresolvedCount: 0 } }),
    null,
  );

  // Missing cfg + createable cvars => out_of_sync with createable count and obsolete 0
  const missingCfg = summarizeCvarSync({
    hasSource: true,
    cfgExists: false,
    cfgRel: 'sourcemod/fresh.cfg',
    cfgRootMissing: false,
    computed: {
      missing: [
        { name: 'a', unsafe: false },
        { name: 'b', unsafe: false },
        { name: 'bad', unsafe: true },
      ],
      obsolete: [],
      unresolvedCount: 0,
    },
  });
  assert.deepEqual(missingCfg, {
    status: 'out_of_sync',
    missing: 2,
    obsolete: 0,
    unresolvedCount: 0,
    cfgRel: 'sourcemod/fresh.cfg',
  });

  // Missing cfg with NO createable cvars => null
  assert.equal(
    summarizeCvarSync({
      hasSource: true,
      cfgExists: false,
      cfgRel: 'sourcemod/empty.cfg',
      computed: { missing: [], obsolete: [], unresolvedCount: 1 },
    }),
    null,
  );

  // Existing cfg, unresolved > 0 and missing === 0 => uncertain (do not flag out_of_sync even if obsolete > 0)
  const uncertain = summarizeCvarSync({
    hasSource: true,
    cfgExists: true,
    cfgRel: 'sourcemod/dyn.cfg',
    computed: { missing: [], obsolete: [{ name: 'maybe_dyn' }], unresolvedCount: 2 },
  });
  assert.deepEqual(uncertain, {
    status: 'uncertain',
    missing: 0,
    obsolete: 1,
    unresolvedCount: 2,
    cfgRel: 'sourcemod/dyn.cfg',
  });

  // Existing cfg, unresolved > 0 AND missing > 0 => still out_of_sync for reliable missing items
  const unresolvedWithMissing = summarizeCvarSync({
    hasSource: true,
    cfgExists: true,
    cfgRel: 'sourcemod/dyn2.cfg',
    computed: { missing: [{ name: 'known_missing', unsafe: false }], obsolete: [{ name: 'maybe' }], unresolvedCount: 1 },
  });
  assert.deepEqual(unresolvedWithMissing, {
    status: 'out_of_sync',
    missing: 1,
    obsolete: 1,
    unresolvedCount: 1,
    cfgRel: 'sourcemod/dyn2.cfg',
  });

  // Existing cfg, unresolved === 0 and obsolete > 0 => out_of_sync
  const obsoleteOnly = summarizeCvarSync({
    hasSource: true,
    cfgExists: true,
    cfgRel: 'sourcemod/obs.cfg',
    computed: { missing: [], obsolete: [{ name: 'old_cvar' }], unresolvedCount: 0 },
  });
  assert.deepEqual(obsoleteOnly, {
    status: 'out_of_sync',
    missing: 0,
    obsolete: 1,
    unresolvedCount: 0,
    cfgRel: 'sourcemod/obs.cfg',
  });

  // Existing cfg, both 0 and unresolved === 0 => ok
  const synced = summarizeCvarSync({
    hasSource: true,
    cfgExists: true,
    cfgRel: 'sourcemod/ok.cfg',
    computed: { missing: [], obsolete: [], unresolvedCount: 0 },
  });
  assert.deepEqual(synced, {
    status: 'ok',
    missing: 0,
    obsolete: 0,
    unresolvedCount: 0,
    cfgRel: 'sourcemod/ok.cfg',
  });
});

test('createSyncCache avoids re-reading unchanged files on second list() and invalidates when cfg or include changes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-synccache-'));
  try {
    const gameDir = path.join(root, 'game');
    const pluginsDir = path.join(gameDir, 'addons', 'sourcemod', 'plugins');
    const disabledDir = path.join(pluginsDir, 'disabled');
    const scriptingDir = path.join(gameDir, 'addons', 'sourcemod', 'scripting');
    const cfgSmDir = path.join(gameDir, 'cfg', 'sourcemod');
    const stagingDir = path.join(root, 'staging');
    await fs.mkdir(disabledDir, { recursive: true });
    await fs.mkdir(path.join(scriptingDir, 'demo'), { recursive: true });
    await fs.mkdir(cfgSmDir, { recursive: true });
    await fs.mkdir(stagingDir, { recursive: true });

    await fs.writeFile(path.join(pluginsDir, 'demo.smx'), 'SMX');
    const incPath = path.join(scriptingDir, 'demo', 'cvars.inc');
    await fs.writeFile(incPath, 'void InitInc() { CreateConVar("demo_inc", "1", "Inc"); }\n');
    await fs.writeFile(
      path.join(scriptingDir, 'demo.sp'),
      '#include "demo/cvars"\npublic void OnPluginStart() { CreateConVar("demo_main", "1", "Main"); AutoExecConfig(true, "demo"); }\n',
    );
    const cfgPath = path.join(cfgSmDir, 'demo.cfg');
    await fs.writeFile(cfgPath, 'demo_main "1"\n');

    const readLog = [];
    const syncCache = createSyncCache({
      maxEntries: 64,
      readFileImpl: async (filePath) => {
        readLog.push(path.basename(filePath));
        return fs.readFile(filePath);
      },
    });

    const paths = {
      gameDir,
      plugins: pluginsDir,
      pluginsDisabled: disabledDir,
      scripting: scriptingDir,
      cfg: path.join(gameDir, 'cfg'),
      stagingDir,
    };
    const pluginsSvc = createPlugins({ paths, syncCache });

    // First list reads sp + inc + cfg
    const res1 = await pluginsSvc.list();
    assert.equal(res1.items.length, 1);
    assert.deepEqual(res1.items[0].cfgSync, {
      status: 'out_of_sync',
      missing: 1,
      obsolete: 0,
      unresolvedCount: 0,
      cfgRel: 'sourcemod/demo.cfg',
    });
    assert.equal(readLog.length, 3);

    // Second list with unchanged mtimes/sizes must NOT re-read any files
    readLog.length = 0;
    const res2 = await pluginsSvc.list();
    assert.deepEqual(res2.items[0].cfgSync, res1.items[0].cfgSync);
    assert.equal(readLog.length, 0);

    // Update cfg file -> only cfg is re-read, and status becomes ok
    await fs.writeFile(cfgPath, 'demo_main "1"\ndemo_inc "1"\n');
    const future1 = new Date(Date.now() + 4000);
    await fs.utimes(cfgPath, future1, future1);
    readLog.length = 0;
    const res3 = await pluginsSvc.list();
    assert.deepEqual(res3.items[0].cfgSync, {
      status: 'ok',
      missing: 0,
      obsolete: 0,
      unresolvedCount: 0,
      cfgRel: 'sourcemod/demo.cfg',
    });
    assert.deepEqual(readLog, ['demo.cfg']);

    // Update include file -> source + include + cfg re-read and new cvar detected
    await fs.writeFile(incPath, 'void InitInc() { CreateConVar("demo_inc", "1", "Inc"); CreateConVar("demo_inc2", "2", "Inc2"); }\n');
    const future2 = new Date(Date.now() + 8000);
    await fs.utimes(incPath, future2, future2);
    readLog.length = 0;
    const res4 = await pluginsSvc.list();
    assert.equal(res4.items[0].cfgSync.status, 'out_of_sync');
    assert.equal(res4.items[0].cfgSync.missing, 1);
    assert.ok(readLog.includes('cvars.inc'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
