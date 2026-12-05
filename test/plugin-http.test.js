'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('child_process');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { promisify } = require('util');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const { createGit, stripUrlCredentials } = require('../src/gitops');

const execFileAsync = promisify(execFile);

function request(port, { method = 'GET', path: urlPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers,
      rejectUnauthorized: false,
      servername: 'localhost',
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, json, raw });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function cookieJar(res, jar) {
  const raw = res.headers['set-cookie'] || [];
  const list = Array.isArray(raw) ? raw : [raw];
  for (const line of list) {
    const pair = line.split(';')[0];
    const index = pair.indexOf('=');
    jar[pair.slice(0, index)] = decodeURIComponent(pair.slice(index + 1));
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('; ');
}

async function createTestPanel(extras = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-plughttp-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  const cfgSm = path.join(game, 'cfg', 'sourcemod');
  const plugins = path.join(game, 'addons', 'sourcemod', 'plugins');
  const disabled = path.join(plugins, 'disabled');
  const scripting = path.join(game, 'addons', 'sourcemod', 'scripting');
  const configs = path.join(game, 'addons', 'sourcemod', 'configs');
  await fs.mkdir(cfgSm, { recursive: true });
  await fs.mkdir(disabled, { recursive: true });
  await fs.mkdir(scripting, { recursive: true });
  await fs.mkdir(configs, { recursive: true });
  await fs.writeFile(path.join(game, 'cfg', 'server.cfg'), 'hostname "test"\n');
  await fs.writeFile(path.join(root, 'secret.sp'), 'SECRET_OUTSIDE');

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
        rcon: {
          host: '127.0.0.1',
          port: 1,
          password: 'test-rcon-password',
          autoReadFromServerCfg: false,
          timeoutMs: 1000,
        },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
    },
  });
  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    ...extras,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);
  const port = server.address().port;

  async function loginAdmin() {
    const jar = {};
    const setup = await request(port, { path: '/api/setup-status' });
    cookieJar(setup, jar);
    const login = await request(port, {
      method: 'POST',
      path: '/api/login',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': jar.l4d2_csrf,
      },
      body: JSON.stringify({ username: 'admin', password: 'correcthorsebattery' }),
    });
    assert.equal(login.status, 200);
    cookieJar(login, jar);
    return { jar, csrf: login.json.csrfToken };
  }

  return {
    root,
    game,
    cfgSm,
    plugins,
    scripting,
    ctx,
    port,
    loginAdmin,
    async close() {
      ctx.publicStatus.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test('HTTP plugin source & cfg endpoints: auth, CSRF, traversal, optimistic concurrency, backups, RCON apply, and audit', async () => {
  const rconSent = [];
  const mockRcon = {
    async exec(cmd) {
      rconSent.push(cmd);
      return `OK ${cmd}`;
    },
  };
  const env = await createTestPanel({ rcon: mockRcon });
  try {
    // Seed plugins + sources + cfg
    await fs.writeFile(path.join(env.plugins, 'acs.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.scripting, 'acs.sp'),
      '#include <sourcemod>\r\npublic void OnPluginStart() {\r\n\tAutoExecConfig(true, "acs_custom");\r\n}\r\n',
    );
    const cfgPath = path.join(env.cfgSm, 'acs_custom.cfg');
    await fs.writeFile(
      cfgPath,
      '\uFEFF// 0=關閉, 1=開啟\r\nacs_enable "1"\r\n\r\n// 範圍\r\nacs_range 500 // 預設\r\n',
    );

    await fs.writeFile(path.join(env.plugins, 'nosrc.smx'), 'SMX');
    await fs.writeFile(path.join(env.plugins, 'noauto.smx'), 'SMX');
    await fs.writeFile(path.join(env.scripting, 'noauto.sp'), 'public void OnPluginStart() {}\n');
    await fs.writeFile(path.join(env.plugins, 'missingcfg.smx'), 'SMX');
    await fs.writeFile(path.join(env.scripting, 'missingcfg.sp'), 'AutoExecConfig(true, "does_not_exist");\n');

    // 1. Unauthenticated -> 401
    for (const url of ['/api/plugins/cfg?plugin=acs.smx', '/api/plugins/source?plugin=acs.smx']) {
      const res = await request(env.port, { path: url });
      assert.equal(res.status, 401);
    }
    for (const url of ['/api/plugins/cfg', '/api/plugins/source', '/api/plugins/source/push']) {
      const res = await request(env.port, {
        method: 'POST',
        path: url,
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 401);
    }

    const { jar, csrf } = await env.loginAdmin();
    const authHeaders = {
      'content-type': 'application/json',
      cookie: cookieHeader(jar),
      'x-csrf-token': csrf,
    };

    // 2. Missing CSRF -> 403 on all POST routes
    for (const url of ['/api/plugins/cfg', '/api/plugins/source', '/api/plugins/source/push']) {
      const res = await request(env.port, {
        method: 'POST',
        path: url,
        headers: { 'content-type': 'application/json', cookie: cookieHeader(jar) },
        body: '{}',
      });
      assert.equal(res.status, 403);
      assert.equal(res.json.code, 'CSRF');
    }

    // 3. Path traversal rejections
    const badCfgPlugin = await request(env.port, {
      path: '/api/plugins/cfg?plugin=../evil.smx',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(badCfgPlugin.status, 400);
    assert.equal(badCfgPlugin.json.code, 'PATH_ESCAPE');

    const badSrcPlugin = await request(env.port, {
      path: '/api/plugins/source?plugin=../evil.smx',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(badSrcPlugin.status, 400);
    assert.equal(badSrcPlugin.json.code, 'PATH_ESCAPE');

    const badSrcRel = await request(env.port, {
      path: `/api/plugins/source?sourceRel=${encodeURIComponent('../../secret.sp')}`,
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(badSrcRel.status, 400);
    assert.equal(badSrcRel.json.code, 'PATH_ESCAPE');

    const badSrcPost = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source',
      headers: authHeaders,
      body: JSON.stringify({ plugin: 'acs.smx', sourceRel: '../../secret.sp', text: 'pwn', hash: 'x' }),
    });
    assert.equal(badSrcPost.status, 400);
    assert.equal(badSrcPost.json.code, 'PATH_ESCAPE');
    assert.equal(await fs.readFile(path.join(env.root, 'secret.sp'), 'utf8'), 'SECRET_OUTSIDE');

    // 4. GET /api/plugins/cfg status reasons
    const noSrc = await request(env.port, {
      path: '/api/plugins/cfg?plugin=nosrc.smx',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(noSrc.status, 200);
    assert.equal(noSrc.json.reason, 'NO_SOURCE');

    const noAuto = await request(env.port, {
      path: '/api/plugins/cfg?plugin=noauto.smx',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(noAuto.status, 200);
    assert.equal(noAuto.json.reason, 'NO_AUTOEXEC');

    const missingCfg = await request(env.port, {
      path: '/api/plugins/cfg?plugin=missingcfg.smx',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(missingCfg.status, 200);
    assert.equal(missingCfg.json.reason, 'CFG_MISSING');
    assert.equal(missingCfg.json.cfgRel, 'sourcemod/does_not_exist.cfg');

    // 5. GET /api/plugins/cfg for acs.smx + POST save + RCON apply + stale hash 409
    const cfgGet = await request(env.port, {
      path: '/api/plugins/cfg?plugin=acs.smx',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(cfgGet.status, 200);
    assert.equal(cfgGet.json.exists, true);
    assert.equal(cfgGet.json.cfgRel, 'sourcemod/acs_custom.cfg');
    assert.equal(cfgGet.json.entries.length, 2);
    assert.equal(cfgGet.json.entries[0].name, 'acs_enable');
    assert.equal(cfgGet.json.entries[0].help, '0=關閉, 1=開啟');

    const staleCfg = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg',
      headers: authHeaders,
      body: JSON.stringify({
        plugin: 'acs.smx',
        hash: 'deadbeef',
        changes: [{ index: cfgGet.json.entries[0].index, name: 'acs_enable', value: '0' }],
        apply: false,
      }),
    });
    assert.equal(staleCfg.status, 409);
    assert.equal(staleCfg.json.code, 'CONFLICT');

    const cfgSave = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg',
      headers: authHeaders,
      body: JSON.stringify({
        plugin: 'acs.smx',
        hash: cfgGet.json.hash,
        changes: [
          { index: cfgGet.json.entries[0].index, name: 'acs_enable', value: '0' },
          { index: cfgGet.json.entries[1].index, name: 'acs_range', value: '750' },
        ],
        apply: true,
      }),
    });
    assert.equal(cfgSave.status, 200);
    assert.equal(cfgSave.json.unchanged, false);
    assert.deepEqual(cfgSave.json.changed, ['acs_enable', 'acs_range']);
    assert.ok(cfgSave.json.backup && cfgSave.json.backup.id);
    assert.equal(cfgSave.json.backup.kind, 'plugin-cfg');
    assert.equal(cfgSave.json.applyResults.length, 2);
    assert.deepEqual(rconSent, ['acs_enable "0"', 'acs_range "750"']);

    const savedCfgDisk = await fs.readFile(cfgPath, 'utf8');
    assert.equal(
      savedCfgDisk,
      '\uFEFF// 0=關閉, 1=開啟\r\nacs_enable "0"\r\n\r\n// 範圍\r\nacs_range "750" // 預設\r\n',
    );

    // 6. GET /api/plugins/source + POST save + backup + audit + 409 on stale hash
    const srcGet = await request(env.port, {
      path: '/api/plugins/source?plugin=acs.smx',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(srcGet.status, 200);
    assert.equal(srcGet.json.sourceRel, 'acs.sp');
    assert.equal(srcGet.json.newline, 'crlf');
    assert.ok(srcGet.json.hash);

    const srcSave = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source',
      headers: authHeaders,
      body: JSON.stringify({
        plugin: 'acs.smx',
        text: `${srcGet.json.text}// edited\n`,
        newline: srcGet.json.newline,
        bom: srcGet.json.bom,
        baseMtime: srcGet.json.mtime,
        hash: srcGet.json.hash,
      }),
    });
    assert.equal(srcSave.status, 200);
    assert.equal(srcSave.json.unchanged, false);
    assert.ok(srcSave.json.backup && srcSave.json.backup.id);
    assert.notEqual(srcSave.json.hash, srcGet.json.hash);

    const srcStale = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source',
      headers: authHeaders,
      body: JSON.stringify({
        plugin: 'acs.smx',
        text: 'stale',
        hash: srcGet.json.hash,
      }),
    });
    assert.equal(srcStale.status, 409);
    assert.equal(srcStale.json.code, 'CONFLICT');

    // 7. Push requires password (401 BAD_PASSWORD) and reports GIT_NO_REPO when not a git repo
    const pushNoPass = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source/push',
      headers: authHeaders,
      body: JSON.stringify({ plugin: 'acs.smx', message: 'update acs' }),
    });
    assert.equal(pushNoPass.status, 401);
    assert.equal(pushNoPass.json.code, 'BAD_PASSWORD');

    const pushNoRepo = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source/push',
      headers: authHeaders,
      body: JSON.stringify({
        plugin: 'acs.smx',
        message: 'update acs',
        password: 'correcthorsebattery',
      }),
    });
    assert.equal(pushNoRepo.status, 400);
    assert.equal(pushNoRepo.json.code, 'GIT_NO_REPO');

    // 8. Verify audit trail has actor=admin and never contains password
    const audit = await env.ctx.audit.query({ limit: 50 });
    const actions = audit.entries.map((e) => e.action);
    assert.ok(actions.includes('plugin.cfg.save'));
    assert.ok(actions.includes('plugin.cfg.apply'));
    assert.ok(actions.includes('plugin.source.save'));
    assert.ok(actions.includes('plugin.source.push'));
    const cfgAudit = audit.entries.find((e) => e.action === 'plugin.cfg.save');
    assert.equal(cfgAudit.user, 'admin');
    assert.deepEqual(cfgAudit.detail.changed, ['acs_enable', 'acs_range']);
    const srcAudit = audit.entries.find((e) => e.action === 'plugin.source.save');
    assert.equal(srcAudit.user, 'admin');
    assert.equal(srcAudit.detail.sourceRel, 'acs.sp');
    const rawAudit = JSON.stringify(audit.entries);
    assert.equal(rawAudit.includes('correcthorsebattery'), false);
  } finally {
    await env.close();
  }
});

test('POST /api/plugins/source/push commits only target .sp, pushes to local bare origin, skips nothing-to-commit, and handles GIT_NO_REMOTE/GIT_AUTH', async () => {
  const env = await createTestPanel();
  const bareDir = path.join(env.root, 'origin.git');
  try {
    await fs.writeFile(path.join(env.plugins, 'acs.smx'), 'SMX');
    const spFile = path.join(env.scripting, 'acs.sp');
    await fs.writeFile(spFile, '// v1\n');
    await fs.mkdir(path.join(env.game, 'data', 'sqlite'), { recursive: true });
    await fs.writeFile(path.join(env.game, 'data', 'sqlite', 'dirty.sq3'), 'DIRTY_RUNTIME');

    // Initialize temp git repo in env.game (no origin yet)
    await execFileAsync('git', ['init', '-b', 'master'], { cwd: env.game });
    await execFileAsync('git', ['config', 'user.name', 'Test Admin'], { cwd: env.game });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: env.game });
    await execFileAsync('git', ['add', 'addons/sourcemod/scripting/acs.sp'], { cwd: env.game });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: env.game });

    const { jar, csrf } = await env.loginAdmin();
    const authHeaders = {
      'content-type': 'application/json',
      cookie: cookieHeader(jar),
      'x-csrf-token': csrf,
    };

    // No origin remote -> GIT_NO_REMOTE
    await fs.writeFile(spFile, '// v2\n');
    const noRemote = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source/push',
      headers: authHeaders,
      body: JSON.stringify({
        plugin: 'acs.smx',
        message: 'update acs v2',
        password: 'correcthorsebattery',
      }),
    });
    assert.equal(noRemote.status, 400);
    assert.equal(noRemote.json.code, 'GIT_NO_REMOTE');

    // Create local bare repo and add as origin
    await execFileAsync('git', ['init', '--bare', bareDir]);
    await execFileAsync('git', ['remote', 'add', 'origin', bareDir], { cwd: env.game });
    await execFileAsync('git', ['push', '-u', 'origin', 'master'], { cwd: env.game });

    // Edit ONLY acs.sp (dirty.sq3 remains untracked!) and push via endpoint
    await fs.writeFile(spFile, '// v3\n');
    const pushed = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source/push',
      headers: authHeaders,
      body: JSON.stringify({
        plugin: 'acs.smx',
        message: 'update acs v3',
        password: 'correcthorsebattery',
      }),
    });
    assert.equal(pushed.status, 200);
    assert.equal(pushed.json.committed, true);
    assert.equal(pushed.json.pushed, true);
    assert.equal(pushed.json.nothing, false);

    // Verify bare repo HEAD commit touched ONLY addons/sourcemod/scripting/acs.sp
    const { stdout: filesInCommit } = await execFileAsync(
      'git',
      ['--git-dir', bareDir, 'show', '--name-only', '--pretty=format:', 'HEAD'],
    );
    assert.deepEqual(filesInCommit.trim().split(/\r?\n/).filter(Boolean), ['addons/sourcemod/scripting/acs.sp']);

    // Second push with no changes -> nothing: true, skips push
    const nothing = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source/push',
      headers: authHeaders,
      body: JSON.stringify({
        plugin: 'acs.smx',
        message: 'no changes',
        password: 'correcthorsebattery',
      }),
    });
    assert.equal(nothing.status, 200);
    assert.equal(nothing.json.committed, false);
    assert.equal(nothing.json.pushed, false);
    assert.equal(nothing.json.nothing, true);
    assert.match(nothing.json.message, /沒有變更可提交/);

    // A local commit that never reached origin (e.g. an earlier push failed) is pushed
    // on retry even though there is nothing new to commit.
    await fs.writeFile(spFile, '// v4 local only\n');
    await execFileAsync('git', ['commit', '-m', 'local only', '--', 'addons/sourcemod/scripting/acs.sp'], { cwd: env.game });
    const retry = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source/push',
      headers: authHeaders,
      body: JSON.stringify({
        plugin: 'acs.smx',
        message: 'retry push',
        password: 'correcthorsebattery',
      }),
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.json.committed, false);
    assert.equal(retry.json.pushed, true);
    const { stdout: bareHead } = await execFileAsync('git', ['--git-dir', bareDir, 'log', '-1', '--pretty=%s', 'master']);
    assert.equal(bareHead.trim(), 'local only');

    // Verify credential stripping in gitops.info()
    assert.equal(
      stripUrlCredentials('https://alice:secret-token@github.com/Laughalone/left4dead2.git'),
      'https://github.com/Laughalone/left4dead2.git',
    );
    const mockGit = createGit({
      repoDir: env.game,
      execFileImpl: (_cmd, args, _opts, cb) => {
        if (args[0] === 'rev-parse') return cb(null, Buffer.from(`${env.game}\n`), Buffer.alloc(0));
        if (args[0] === 'remote') {
          return cb(null, Buffer.from('https://user:supersecret@github.com/org/repo.git\n'), Buffer.alloc(0));
        }
        return cb(null, Buffer.alloc(0), Buffer.alloc(0));
      },
    });
    const info = await mockGit.info();
    assert.equal(info.isRepo, true);
    assert.equal(info.hasOrigin, true);
    assert.equal(info.originUrl, 'https://github.com/org/repo.git');
    assert.equal(info.originUrl.includes('supersecret'), false);
  } finally {
    await env.close();
  }
});

test('POST /api/plugins/source/push returns clear Chinese GIT_AUTH message on GitHub authentication failure', async () => {
  const fakeGit = {
    async info() {
      return { isRepo: true, toplevel: '/tmp/game', hasOrigin: true, originUrl: 'https://github.com/Laughalone/left4dead2' };
    },
    async commit() {
      return { stdout: '[master abc1234] update', stderr: '', nothing: false };
    },
    async push() {
      const err = new Error('push failed');
      err.stderr = 'fatal: could not read Username for \'https://github.com\': terminal prompts disabled';
      throw err;
    },
  };
  const env = await createTestPanel({ git: fakeGit });
  try {
    await fs.writeFile(path.join(env.plugins, 'acs.smx'), 'SMX');
    await fs.writeFile(path.join(env.scripting, 'acs.sp'), '// test\n');
    const { jar, csrf } = await env.loginAdmin();
    const res = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source/push',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({
        plugin: 'acs.smx',
        message: 'update acs',
        password: 'correcthorsebattery',
      }),
    });
    assert.equal(res.status, 502);
    assert.equal(res.json.code, 'GIT_AUTH');
    assert.match(res.json.error, /DeskMiniX300/);
    assert.match(res.json.error, /Git Credential Manager/);
  } finally {
    await env.close();
  }
});

test('plugin source in a non-UTF-8 encoding is flagged and never re-saved', async () => {
  const env = await createTestPanel();
  try {
    await fs.writeFile(path.join(env.plugins, 'gbk.smx'), 'SMX');
    // "中文" encoded as GBK is not valid UTF-8.
    const original = Buffer.concat([Buffer.from('// '), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\npublic void OnPluginStart() {}\n')]);
    const spFile = path.join(env.scripting, 'gbk.sp');
    await fs.writeFile(spFile, original);
    const { jar, csrf } = await env.loginAdmin();
    const got = await request(env.port, {
      path: '/api/plugins/source?plugin=gbk.smx',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(got.status, 200);
    assert.equal(got.json.invalidUtf8, true);
    const saved = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/source',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf },
      body: JSON.stringify({ plugin: 'gbk.smx', text: got.json.text, hash: got.json.hash }),
    });
    assert.equal(saved.status, 400);
    assert.equal(saved.json.code, 'INVALID_UTF8');
    assert.ok((await fs.readFile(spFile)).equals(original));
  } finally {
    await env.close();
  }
});

test('HTTP cfg help editing: meta/sourceDescription on GET, owner & operator writable on main cfg, owner-only on extra files, and updated indices on consecutive saves', async () => {
  const rconSent = [];
  const mockRcon = {
    async exec(cmd) {
      rconSent.push(cmd);
      return `OK ${cmd}`;
    },
  };
  const env = await createTestPanel({ rcon: mockRcon });
  try {
    await fs.writeFile(path.join(env.plugins, 'trans.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.scripting, 'trans.sp'),
      [
        '#include <sourcemod>',
        'public void OnPluginStart() {',
        '  CreateConVar("TRANS_ENABLE", "1", "Enable translation demo", FCVAR_NOTIFY, true, 0.0, true, 1.0);',
        '  AutoExecConfig_CreateConVar("trans_delay", "3.0", "Delay in seconds");',
        '  AutoExecConfig(true, "trans");',
        '}',
        '',
      ].join('\n'),
    );
    const mainCfgPath = path.join(env.cfgSm, 'trans.cfg');
    await fs.writeFile(
      mainCfgPath,
      '\uFEFF' + [
        '// This file was auto-generated by SourceMod (v1.12.0.7177)',
        '// ConVars for plugin "trans.smx"',
        '',
        '// Enable translation demo',
        '// -',
        '// Default: "1"',
        '// Minimum: "0.000000"',
        '// Maximum: "1.000000"',
        'trans_enable "1"',
        '',
        '// -',
        '// Default: "3.0"',
        'trans_delay "3.0"',
        '',
      ].join('\r\n'),
    );
    const extraCfgPath = path.join(env.cfgSm, 'trans_extra.cfg');
    await fs.writeFile(
      extraCfgPath,
      '// Extra help\n// -\n// Default: "2"\ntrans_extra "2"\n',
    );

    // Create operator account and clear forced password change
    const createdOp = await env.ctx.users.createOperator({ username: 'op_cfg', createdBy: 'admin' });
    await env.ctx.users.changeOwnPassword('op_cfg', createdOp.password, 'operatorpass1234');

    async function loginAs(username, password) {
      const jar = {};
      const setup = await request(env.port, { path: '/api/setup-status' });
      cookieJar(setup, jar);
      const login = await request(env.port, {
        method: 'POST',
        path: '/api/login',
        headers: {
          'content-type': 'application/json',
          cookie: cookieHeader(jar),
          'x-csrf-token': jar.l4d2_csrf,
        },
        body: JSON.stringify({ username, password }),
      });
      assert.equal(login.status, 200);
      cookieJar(login, jar);
      return {
        getHeaders: () => ({ cookie: cookieHeader(jar) }),
        postHeaders: () => ({
          'content-type': 'application/json',
          cookie: cookieHeader(jar),
          'x-csrf-token': login.json.csrfToken,
        }),
      };
    }

    const owner = await loginAs('admin', 'correcthorsebattery');
    const operator = await loginAs('op_cfg', 'operatorpass1234');

    // 1. GET /api/plugins/cfg includes help (description only), meta, metaLines, and case-insensitive sourceDescription
    const cfgGet = await request(env.port, {
      path: '/api/plugins/cfg?plugin=trans.smx',
      headers: operator.getHeaders(),
    });
    assert.equal(cfgGet.status, 200);
    assert.equal(cfgGet.json.entries.length, 2);
    const [e0, e1] = cfgGet.json.entries;
    assert.equal(e0.name, 'trans_enable');
    assert.equal(e0.help, 'Enable translation demo');
    assert.deepEqual(e0.metaLines, ['// -', '// Default: "1"', '// Minimum: "0.000000"', '// Maximum: "1.000000"']);
    assert.equal(e0.meta, 'Default: "1" · Minimum: "0.000000" · Maximum: "1.000000"');
    assert.equal(e0.sourceDescription, 'Enable translation demo');

    assert.equal(e1.name, 'trans_delay');
    assert.equal(e1.help, '');
    assert.equal(e1.meta, 'Default: "3.0"');
    assert.equal(e1.sourceDescription, 'Delay in seconds');

    // 2. Operator CAN edit help on main cfg; help-only edit with apply:true does NOT send RCON
    const opSave = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg',
      headers: operator.postHeaders(),
      body: JSON.stringify({
        plugin: 'trans.smx',
        hash: cfgGet.json.hash,
        changes: [{ index: e0.index, name: 'trans_enable', help: '啟用範例插件\n0=停用，1=啟用' }],
        apply: true,
      }),
    });
    assert.equal(opSave.status, 200);
    assert.equal(opSave.json.unchanged, false);
    assert.deepEqual(opSave.json.changed, ['trans_enable']);
    assert.equal(opSave.json.applyResults, null);
    assert.deepEqual(rconSent, []);
    assert.ok(Array.isArray(opSave.json.entries));
    // Line index of trans_delay shifted by +1 because trans_enable gained a second comment line
    assert.equal(opSave.json.entries[1].index, e1.index + 1);

    // 3. Consecutive save on second cvar using returned updated index works cleanly
    const ownerSave2 = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg',
      headers: owner.postHeaders(),
      body: JSON.stringify({
        plugin: 'trans.smx',
        hash: opSave.json.hash,
        changes: [{ index: opSave.json.entries[1].index, name: 'trans_delay', help: '延遲秒數' }],
        apply: false,
      }),
    });
    assert.equal(ownerSave2.status, 200);
    assert.deepEqual(ownerSave2.json.changed, ['trans_delay']);

    const finalMain = await fs.readFile(mainCfgPath, 'utf8');
    assert.equal(
      finalMain,
      '\uFEFF' + [
        '// This file was auto-generated by SourceMod (v1.12.0.7177)',
        '// ConVars for plugin "trans.smx"',
        '',
        '// 啟用範例插件',
        '// 0=停用，1=啟用',
        '// -',
        '// Default: "1"',
        '// Minimum: "0.000000"',
        '// Maximum: "1.000000"',
        'trans_enable "1"',
        '',
        '// 延遲秒數',
        '// -',
        '// Default: "3.0"',
        'trans_delay "3.0"',
        '',
      ].join('\r\n'),
    );

    // 4. Extra-files cvar editor: link extra cfg, check meta/help, operator blocked (403), owner succeeds
    await request(env.port, {
      method: 'POST',
      path: '/api/plugins/files/link',
      headers: owner.postHeaders(),
      body: JSON.stringify({ plugin: 'trans.smx', path: 'cfg/sourcemod/trans_extra.cfg', confirm: true }),
    });
    const extraGet = await request(env.port, {
      path: `/api/plugins/files/content?plugin=trans.smx&path=${encodeURIComponent('cfg/sourcemod/trans_extra.cfg')}`,
      headers: operator.getHeaders(),
    });
    assert.equal(extraGet.status, 200);
    assert.equal(extraGet.json.editor, 'cvar');
    assert.equal(extraGet.json.entries[0].help, 'Extra help');
    assert.equal(extraGet.json.entries[0].meta, 'Default: "2"');

    const opExtraSave = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/files/save',
      headers: operator.postHeaders(),
      body: JSON.stringify({
        plugin: 'trans.smx',
        path: 'cfg/sourcemod/trans_extra.cfg',
        changes: [{ index: extraGet.json.entries[0].index, name: 'trans_extra', help: '操作員嘗試修改' }],
        hash: extraGet.json.hash,
      }),
    });
    assert.equal(opExtraSave.status, 403);
    assert.equal(opExtraSave.json.code, 'FORBIDDEN');

    const ownerExtraSave = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/files/save',
      headers: owner.postHeaders(),
      body: JSON.stringify({
        plugin: 'trans.smx',
        path: 'cfg/sourcemod/trans_extra.cfg',
        changes: [{ index: extraGet.json.entries[0].index, name: 'trans_extra', help: '額外參數中文說明' }],
        hash: extraGet.json.hash,
      }),
    });
    assert.equal(ownerExtraSave.status, 200);
    assert.deepEqual(ownerExtraSave.json.changed, ['trans_extra']);
    assert.equal(
      await fs.readFile(extraCfgPath, 'utf8'),
      '// 額外參數中文說明\n// -\n// Default: "2"\ntrans_extra "2"\n',
    );
  } finally {
    await env.close();
  }
});
