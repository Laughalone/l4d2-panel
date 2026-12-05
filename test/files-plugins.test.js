'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createFileService } = require('../src/files');
const { createPlugins } = require('../src/plugins');
const { createBackups } = require('../src/backups');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');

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
  await assert.rejects(files.save('cfg', 'evil.exe', {
    text: 'nope',
    newline: 'lf',
    bom: false,
    baseMtime: null,
  }, { user: 'admin', backups }), (err) => err.code === 'EXT_DENIED');
  await fs.rm(root, { recursive: true, force: true });
});

test('game root browses whole tree, blocks .git/escapes, caps huge dirs, and returns info-only for binary/large/invalid-utf8 files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-game-tree-'));
  const game = path.join(root, 'left4dead2');
  await fs.mkdir(path.join(game, '.git'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons'), { recursive: true });
  await fs.mkdir(path.join(game, 'maps'), { recursive: true });
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'many'), { recursive: true });
  await fs.writeFile(path.join(game, '.git', 'config'), '[core]\n');
  await fs.writeFile(path.join(game, 'addons', 'foo.txt'), 'hello from addons\n');
  await fs.writeFile(path.join(game, 'README'), 'extensionless text\n');
  await fs.writeFile(path.join(game, 'cfg', 'server.cfg.bak'), 'hostname "bak"\n');
  await fs.writeFile(path.join(game, 'maps', 'x.bsp'), Buffer.from([0x56, 0x42, 0x53, 0x50, 0x00, 0x15, 0x00]));
  await fs.writeFile(path.join(game, 'addons', 'huge.txt'), 'x'.repeat(2048));
  await fs.writeFile(
    path.join(game, 'addons', 'gbk.txt'),
    Buffer.concat([Buffer.from('note='), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\n')]),
  );
  for (let i = 0; i < 6; i += 1) {
    await fs.writeFile(path.join(game, 'many', `f${i}.txt`), `file ${i}\n`);
  }
  await fs.writeFile(path.join(root, 'outside.txt'), 'OUTSIDE');
  let symlinkCreated = false;
  try {
    await fs.symlink(path.join(root, 'outside.txt'), path.join(game, 'escape.txt'));
    symlinkCreated = true;
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'ENOTSUP') throw err;
  }

  const backups = createBackups(path.join(root, 'backups'));
  await backups.load();
  const files = createFileService({
    paths: { gameDir: game, allow: { game } },
    config: { limits: { maxEditBytes: 1024, maxListEntries: 4 } },
  });

  try {
    assert.deepEqual(files.roots(), [{ id: 'game', label: 'left4dead2' }]);

    const top = await files.list('game', '');
    assert.ok(top.dirs.some((d) => d.name === 'addons'));
    assert.ok(top.dirs.some((d) => d.name === 'maps'));
    assert.ok(top.dirs.some((d) => d.name === 'cfg'));
    assert.equal(top.dirs.some((d) => d.name.toLowerCase() === '.git'), false);
    assert.equal(top.files.some((f) => f.name === 'escape.txt'), false);

    // Listing inside addons and maps shows text and binary files
    const addons = await files.list('game', 'addons');
    assert.ok(addons.files.some((f) => f.name === 'foo.txt'));
    const maps = await files.list('game', 'maps');
    assert.ok(maps.files.some((f) => f.name === 'x.bsp'));

    // Truncation cap
    const many = await files.list('game', 'many');
    assert.equal(many.files.length, 4);
    assert.equal(many.truncated, true);
    assert.match(many.truncatedNote, /4/);

    // Readable text files outside old 3 roots
    const foo = await files.read('game', 'addons/foo.txt');
    assert.equal(foo.readable, true);
    assert.equal(foo.invalidUtf8, false);
    assert.equal(foo.text, 'hello from addons\n');
    assert.equal(foo.gameRel, 'addons/foo.txt');

    const noExt = await files.read('game', 'README');
    assert.equal(noExt.readable, true);
    assert.equal(noExt.text, 'extensionless text\n');

    const cfgBak = await files.read('game', 'cfg/server.cfg.bak');
    assert.equal(cfgBak.readable, true);

    // Binary file returns readable:false without throwing
    const bsp = await files.read('game', 'maps/x.bsp');
    assert.equal(bsp.readable, false);
    assert.equal(bsp.reason, 'BINARY');
    assert.equal(bsp.size, 7);
    assert.equal(bsp.gameRel, 'maps/x.bsp');

    // Too-large file returns readable:false reason TOO_LARGE
    const huge = await files.read('game', 'addons/huge.txt');
    assert.equal(huge.readable, false);
    assert.equal(huge.reason, 'TOO_LARGE');
    assert.equal(huge.size, 2048);

    // Invalid UTF-8 file opens view-only and refuses save
    const gbk = await files.read('game', 'addons/gbk.txt');
    assert.equal(gbk.readable, true);
    assert.equal(gbk.invalidUtf8, true);
    await assert.rejects(
      files.save('game', 'addons/gbk.txt', { text: gbk.text, newline: 'lf', bom: false, baseMtime: gbk.mtime }, { user: 'admin', backups }),
      (err) => err.code === 'INVALID_UTF8',
    );

    // Path escapes & .git explicitly rejected
    await assert.rejects(files.list('game', '.git'), (err) => err.code === 'PATH_ESCAPE');
    await assert.rejects(files.read('game', '.git/config'), (err) => err.code === 'PATH_ESCAPE');
    await assert.rejects(files.read('game', '../outside.txt'), (err) => err.code === 'PATH_ESCAPE');
    await assert.rejects(files.read('game', '/etc/passwd'), (err) => err.code === 'PATH_ESCAPE');
    if (symlinkCreated) {
      await assert.rejects(files.read('game', 'escape.txt'), (err) => err.code === 'PATH_ESCAPE');
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('HTTP files API: operator is read-only across whole game tree, mutations return 403 + file.denied, owner can save with backup', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-files-http-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons'), { recursive: true });
  await fs.mkdir(path.join(game, 'maps'), { recursive: true });
  await fs.mkdir(path.join(game, '.git'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  const fooFile = path.join(game, 'addons', 'foo.txt');
  await fs.writeFile(fooFile, 'original line\n');
  await fs.writeFile(path.join(game, 'maps', 'x.bsp'), Buffer.from([0x56, 0x42, 0x53, 0x50, 0x00, 0x01]));
  await fs.writeFile(path.join(game, '.git', 'config'), '[core]\n');
  await fs.writeFile(path.join(root, 'secret.txt'), 'SECRET');

  const config = loadConfig({
    panelRoot: panel,
    skipEnv: true,
    quiet: true,
    overrides: {
      host: '127.0.0.1',
      port: 0,
      server: {
        root: game,
        gameDir: game,
        rcon: { host: '127.0.0.1', port: 1, password: 'test', autoReadFromServerCfg: false, timeoutMs: 1000 },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
    },
  });
  const ctx = await buildContext(config, { publicDir: path.join(__dirname, '..', 'public') });
  await ctx.users.setPassword('admin', 'owner-pass-12345');
  await ctx.users.createOperator({ username: 'opview', createdBy: 'admin' });
  await ctx.users.setPassword('opview', 'operator-pass-12345');
  const { server } = await listen(ctx);
  const port = server.address().port;

  function req(opts) {
    return new Promise((resolve, reject) => {
      const r = https.request({
        host: '127.0.0.1',
        port,
        method: opts.method || 'GET',
        path: opts.path,
        headers: opts.headers || {},
        rejectUnauthorized: false,
        servername: 'localhost',
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(raw); } catch { json = null; }
          resolve({ status: res.statusCode, headers: res.headers, json, raw });
        });
      });
      r.on('error', reject);
      if (opts.body) r.write(opts.body);
      r.end();
    });
  }

  function mergeCookies(res, jar) {
    const raw = res.headers['set-cookie'] || [];
    for (const line of (Array.isArray(raw) ? raw : [raw])) {
      const pair = line.split(';')[0];
      const idx = pair.indexOf('=');
      jar[pair.slice(0, idx)] = decodeURIComponent(pair.slice(idx + 1));
    }
  }
  const cookieStr = (jar) => Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');

  async function login(username, password) {
    const jar = {};
    const setup = await req({ path: '/api/setup-status' });
    mergeCookies(setup, jar);
    const res = await req({
      method: 'POST',
      path: '/api/login',
      headers: { 'content-type': 'application/json', cookie: cookieStr(jar), 'x-csrf-token': jar.l4d2_csrf },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200);
    mergeCookies(res, jar);
    const csrf = res.json.csrfToken;
    return {
      jar,
      getHeaders: () => ({ cookie: cookieStr(jar) }),
      postHeaders: () => ({ 'content-type': 'application/json', cookie: cookieStr(jar), 'x-csrf-token': csrf }),
    };
  }

  try {
    const op = await login('opview', 'operator-pass-12345');
    const owner = await login('admin', 'owner-pass-12345');

    // Operator can read roots, list, and read text + binary info
    const rootsRes = await req({ path: '/api/files/roots', headers: op.getHeaders() });
    assert.equal(rootsRes.status, 200);
    assert.deepEqual(rootsRes.json.roots, [{ id: 'game', label: 'left4dead2' }]);

    const listRes = await req({ path: '/api/files/list?root=game&path=addons', headers: op.getHeaders() });
    assert.equal(listRes.status, 200);
    assert.ok(listRes.json.files.some((f) => f.name === 'foo.txt'));

    const readText = await req({ path: '/api/files/read?root=game&path=addons/foo.txt', headers: op.getHeaders() });
    assert.equal(readText.status, 200);
    assert.equal(readText.json.readable, true);
    assert.equal(readText.json.text, 'original line\n');

    const readBin = await req({ path: '/api/files/read?root=game&path=maps/x.bsp', headers: op.getHeaders() });
    assert.equal(readBin.status, 200);
    assert.equal(readBin.json.readable, false);
    assert.equal(readBin.json.reason, 'BINARY');

    // Path escapes rejected
    const gitRead = await req({ path: '/api/files/read?root=game&path=.git/config', headers: op.getHeaders() });
    assert.equal(gitRead.status, 400);
    assert.equal(gitRead.json.code, 'PATH_ESCAPE');

    // Operator denied on /files/diff, /files/save, /git/push, /git/commit
    const opDiff = await req({
      method: 'POST',
      path: '/api/files/diff',
      headers: op.postHeaders(),
      body: JSON.stringify({ root: 'game', path: 'addons/foo.txt', text: 'hacked\n', newline: 'lf', bom: false }),
    });
    assert.equal(opDiff.status, 403);
    assert.equal(opDiff.json.code, 'FORBIDDEN');
    assert.equal(opDiff.json.error, '只有擁有者可以修改檔案。');

    const opSave = await req({
      method: 'POST',
      path: '/api/files/save',
      headers: op.postHeaders(),
      body: JSON.stringify({
        root: 'game',
        path: 'addons/foo.txt',
        text: 'hacked\n',
        newline: 'lf',
        bom: false,
        baseMtime: readText.json.mtime,
      }),
    });
    assert.equal(opSave.status, 403);
    assert.equal(opSave.json.code, 'FORBIDDEN');
    assert.equal(opSave.json.error, '只有擁有者可以修改檔案。');
    assert.equal(await fs.readFile(fooFile, 'utf8'), 'original line\n');

    const opPush = await req({
      method: 'POST',
      path: '/api/git/push',
      headers: op.postHeaders(),
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(opPush.status, 403);
    assert.equal(opPush.json.code, 'FORBIDDEN');

    const opCommit = await req({
      method: 'POST',
      path: '/api/git/commit',
      headers: op.postHeaders(),
      body: JSON.stringify({ confirm: true, paths: ['addons/foo.txt'], message: 'nope' }),
    });
    assert.equal(opCommit.status, 403);
    assert.equal(opCommit.json.code, 'FORBIDDEN');

    // Audit recorded file.denied for operator
    const auditEntries = await ctx.audit.read(100);
    const fileDenied = auditEntries.filter((e) => e.action === 'file.denied' && e.user === 'opview' && e.ok === false);
    assert.equal(fileDenied.length, 4);
    assert.deepEqual(
      fileDenied.map((e) => `${e.detail.method} ${e.detail.path}`).sort(),
      ['POST /files/diff', 'POST /files/save', 'POST /git/commit', 'POST /git/push'],
    );

    // Owner can preview & save, creating a backup
    const ownerDiff = await req({
      method: 'POST',
      path: '/api/files/diff',
      headers: owner.postHeaders(),
      body: JSON.stringify({ root: 'game', path: 'addons/foo.txt', text: 'updated by owner\n', newline: 'lf', bom: false }),
    });
    assert.equal(ownerDiff.status, 200);
    assert.equal(ownerDiff.json.changed, true);

    const ownerSave = await req({
      method: 'POST',
      path: '/api/files/save',
      headers: owner.postHeaders(),
      body: JSON.stringify({
        root: 'game',
        path: 'addons/foo.txt',
        text: 'updated by owner\n',
        newline: 'lf',
        bom: false,
        baseMtime: readText.json.mtime,
      }),
    });
    assert.equal(ownerSave.status, 200);
    assert.equal(ownerSave.json.unchanged, false);
    assert.ok(ownerSave.json.backup && ownerSave.json.backup.id);
    assert.equal(await fs.readFile(fooFile, 'utf8'), 'updated by owner\n');
    const backed = await ctx.backups.readFile(ownerSave.json.backup.id);
    assert.equal(await fs.readFile(backed.abs, 'utf8'), 'original line\n');
  } finally {
    ctx.publicStatus.stop();
    ctx.tls.stop();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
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
