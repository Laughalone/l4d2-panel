'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');

const MATCH_NOTE = '此設定檔是依插件名稱在 cfg/sourcemod 比對到的，不是來自原始碼的 AutoExecConfig。';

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
  for (const line of (Array.isArray(raw) ? raw : [raw])) {
    const pair = line.split(';')[0];
    const idx = pair.indexOf('=');
    jar[pair.slice(0, idx)] = decodeURIComponent(pair.slice(idx + 1));
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
}

async function createPanel(extras = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-cfgfb-'));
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
    return {
      getHeaders: () => ({ cookie: cookieHeader(jar) }),
      postHeaders: () => ({
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': login.json.csrfToken,
      }),
    };
  }

  return {
    root,
    game,
    cfgSm,
    plugins,
    disabled,
    scripting,
    ctx,
    port,
    loginAdmin,
    async close() {
      ctx.publicStatus.stop();
      ctx.tls.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test('cfg fallback by plugin name: no-source, priority, case-insensitive, subfolder, source fallback vs CFG_MISSING, save, info, and symlink/dir safety', async () => {
  const env = await createPanel();
  try {
    const auth = await env.loginAdmin();

    // (1) No-source plugin with cfg/sourcemod/foo.cfg
    await fs.writeFile(path.join(env.plugins, 'foo.smx'), 'SMX');
    const fooCfgPath = path.join(env.cfgSm, 'foo.cfg');
    await fs.writeFile(fooCfgPath, '// Foo enable\nfoo_enable "1"\n');

    const fooRes = await request(env.port, {
      path: '/api/plugins/cfg?plugin=foo.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(fooRes.status, 200);
    assert.equal(fooRes.json.exists, true);
    assert.equal(fooRes.json.reason, null);
    assert.equal(fooRes.json.matchedByName, true);
    assert.equal(fooRes.json.cfgRel, 'sourcemod/foo.cfg');
    assert.equal(fooRes.json.matchNote, MATCH_NOTE);
    assert.equal(fooRes.json.entries.length, 1);
    assert.equal(fooRes.json.entries[0].name, 'foo_enable');
    assert.equal(fooRes.json.entries[0].value, '1');
    assert.ok(fooRes.json.hash);
    assert.ok(fooRes.json.mtime);
    assert.equal(fooRes.json.sync.available, false);
    assert.equal(fooRes.json.sync.reason, 'NO_SOURCE');
    assert.deepEqual(fooRes.json.sync.notes, ['無源碼，無法與 CreateConVar 同步。']);

    // (2) plugin.<base>.cfg used when <base>.cfg absent; <base>.cfg wins when both exist
    await fs.writeFile(path.join(env.plugins, 'prio.smx'), 'SMX');
    await fs.writeFile(path.join(env.cfgSm, 'plugin.prio.cfg'), 'prio_mode "from_plugin"\n');
    const prio1 = await request(env.port, {
      path: '/api/plugins/cfg?plugin=prio.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(prio1.status, 200);
    assert.equal(prio1.json.matchedByName, true);
    assert.equal(prio1.json.cfgRel, 'sourcemod/plugin.prio.cfg');
    assert.equal(prio1.json.entries[0].value, 'from_plugin');

    await fs.writeFile(path.join(env.cfgSm, 'prio.cfg'), 'prio_mode "from_direct"\n');
    const prio2 = await request(env.port, {
      path: '/api/plugins/cfg?plugin=prio.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(prio2.status, 200);
    assert.equal(prio2.json.matchedByName, true);
    assert.equal(prio2.json.cfgRel, 'sourcemod/prio.cfg');
    assert.equal(prio2.json.entries[0].value, 'from_direct');

    // (3) Case-insensitive match returns the real on-disk name (both directions)
    await fs.writeFile(path.join(env.plugins, 'lowerplug.smx'), 'SMX');
    await fs.writeFile(path.join(env.cfgSm, 'LOWERPLUG.cfg'), 'lp_on "1"\n');
    const ci1 = await request(env.port, {
      path: '/api/plugins/cfg?plugin=lowerplug.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(ci1.status, 200);
    assert.equal(ci1.json.matchedByName, true);
    assert.equal(ci1.json.cfgRel, 'sourcemod/LOWERPLUG.cfg');

    await fs.writeFile(path.join(env.plugins, 'UPPERPLUG.smx'), 'SMX');
    await fs.writeFile(path.join(env.cfgSm, 'upperplug.cfg'), 'up_on "1"\n');
    const ci2 = await request(env.port, {
      path: '/api/plugins/cfg?plugin=UPPERPLUG.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(ci2.status, 200);
    assert.equal(ci2.json.matchedByName, true);
    assert.equal(ci2.json.cfgRel, 'sourcemod/upperplug.cfg');

    // (4) Subfolder plugin sub/foo.smx uses basename foo
    await fs.mkdir(path.join(env.plugins, 'sub'), { recursive: true });
    await fs.writeFile(path.join(env.plugins, 'sub', 'foo.smx'), 'SMX');
    const subRes = await request(env.port, {
      path: `/api/plugins/cfg?plugin=${encodeURIComponent('sub/foo.smx')}`,
      headers: auth.getHeaders(),
    });
    assert.equal(subRes.status, 200);
    assert.equal(subRes.json.matchedByName, true);
    assert.equal(subRes.json.cfgRel, 'sourcemod/foo.cfg');

    // (5a) Source without AutoExecConfig falls back AND sync runs normally against it
    await fs.writeFile(path.join(env.plugins, 'noauto_fb.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.scripting, 'noauto_fb.sp'),
      [
        'public void OnPluginStart() {',
        '  CreateConVar("na_keep", "1", "Keep");',
        '  CreateConVar("na_added", "7", "Added");',
        '}',
      ].join('\n'),
    );
    const noAutoCfgPath = path.join(env.cfgSm, 'noauto_fb.cfg');
    await fs.writeFile(noAutoCfgPath, 'na_keep "1"\n');
    const noAutoRes = await request(env.port, {
      path: '/api/plugins/cfg?plugin=noauto_fb.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(noAutoRes.status, 200);
    assert.equal(noAutoRes.json.matchedByName, true);
    assert.equal(noAutoRes.json.cfgRel, 'sourcemod/noauto_fb.cfg');
    assert.equal(noAutoRes.json.sync.available, true);
    assert.deepEqual(noAutoRes.json.sync.missing.map((m) => m.name), ['na_added']);

    const syncRes = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg/sync',
      headers: auth.postHeaders(),
      body: JSON.stringify({
        plugin: 'noauto_fb.smx',
        hash: noAutoRes.json.hash,
        add: ['na_added'],
        remove: [],
        confirm: true,
      }),
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.json.matchedByName, true);
    assert.deepEqual(syncRes.json.added, ['na_added']);
    assert.match(await fs.readFile(noAutoCfgPath, 'utf8'), /na_added "7"/);

    // (5b) Source with unresolved AutoExecConfig falls back
    await fs.writeFile(path.join(env.plugins, 'unres_fb.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.scripting, 'unres_fb.sp'),
      'public void OnPluginStart() { AutoExecConfig(true, g_szDynamicName); }\n',
    );
    await fs.writeFile(path.join(env.cfgSm, 'plugin.unres_fb.cfg'), 'unres_cvar "2"\n');
    const unresRes = await request(env.port, {
      path: '/api/plugins/cfg?plugin=unres_fb.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(unresRes.status, 200);
    assert.equal(unresRes.json.matchedByName, true);
    assert.equal(unresRes.json.cfgRel, 'sourcemod/plugin.unres_fb.cfg');
    assert.equal(unresRes.json.sync.available, true);

    // (5c) Source with invalid AutoExecConfig path falls back
    await fs.writeFile(path.join(env.plugins, 'inv_fb.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.scripting, 'inv_fb.sp'),
      'public void OnPluginStart() { AutoExecConfig(true, "../escape"); }\n',
    );
    await fs.writeFile(path.join(env.cfgSm, 'inv_fb.cfg'), 'inv_cvar "3"\n');
    const invRes = await request(env.port, {
      path: '/api/plugins/cfg?plugin=inv_fb.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(invRes.status, 200);
    assert.equal(invRes.json.matchedByName, true);
    assert.equal(invRes.json.cfgRel, 'sourcemod/inv_fb.cfg');

    // (5d) Source with resolvable AutoExecConfig whose file is missing does NOT fall back
    await fs.writeFile(path.join(env.plugins, 'hasauto_missing.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.scripting, 'hasauto_missing.sp'),
      [
        'public void OnPluginStart() {',
        '  CreateConVar("ham_enable", "1", "Enable");',
        '  AutoExecConfig(true, "explicit_missing_name");',
        '}',
      ].join('\n'),
    );
    // Even though hasauto_missing.cfg exists in cfg/sourcemod, AutoExecConfig resolved to explicit_missing_name.cfg!
    await fs.writeFile(path.join(env.cfgSm, 'hasauto_missing.cfg'), 'ham_decoy "9"\n');
    const missingRes = await request(env.port, {
      path: '/api/plugins/cfg?plugin=hasauto_missing.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(missingRes.status, 200);
    assert.equal(missingRes.json.reason, 'CFG_MISSING');
    assert.equal(missingRes.json.matchedByName, false);
    assert.equal(missingRes.json.cfgRel, 'sourcemod/explicit_missing_name.cfg');
    assert.equal(missingRes.json.sync.canCreate, true);

    // (6) No match keeps the existing NO_SOURCE message unchanged
    await fs.writeFile(path.join(env.plugins, 'lonely.smx'), 'SMX');
    const lonelyRes = await request(env.port, {
      path: '/api/plugins/cfg?plugin=lonely.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(lonelyRes.status, 200);
    assert.equal(lonelyRes.json.reason, 'NO_SOURCE');
    assert.equal(lonelyRes.json.message, '無源碼，無法判斷設定檔。');
    assert.equal(lonelyRes.json.matchedByName, false);
    assert.equal(lonelyRes.json.cfgRel, null);

    // (7) POST /api/plugins/cfg saves a changed value to the name-matched file with backup, hash check, and audit
    const staleSave = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg',
      headers: auth.postHeaders(),
      body: JSON.stringify({
        plugin: 'foo.smx',
        hash: 'bad-hash',
        changes: [{ index: fooRes.json.entries[0].index, name: 'foo_enable', value: '0' }],
      }),
    });
    assert.equal(staleSave.status, 409);

    const saveRes = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg',
      headers: auth.postHeaders(),
      body: JSON.stringify({
        plugin: 'foo.smx',
        cfgRel: '../server.cfg', // must be ignored by server
        hash: fooRes.json.hash,
        changes: [{ index: fooRes.json.entries[0].index, name: 'foo_enable', value: '0' }],
      }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.cfgRel, 'sourcemod/foo.cfg');
    assert.equal(saveRes.json.matchedByName, true);
    assert.deepEqual(saveRes.json.changed, ['foo_enable']);
    assert.ok(saveRes.json.backup && saveRes.json.backup.id);
    assert.equal(await fs.readFile(fooCfgPath, 'utf8'), '// Foo enable\nfoo_enable "0"\n');
    assert.equal(await fs.readFile(path.join(env.game, 'cfg', 'server.cfg'), 'utf8'), 'hostname "test"\n');

    const audit = await env.ctx.audit.query({ limit: 50 });
    const saveAudit = audit.entries.find((e) => e.action === 'plugin.cfg.save' && e.detail.plugin === 'foo.smx');
    assert.ok(saveAudit);
    assert.equal(saveAudit.detail.cfgRel, 'sourcemod/foo.cfg');
    assert.equal(saveAudit.detail.matchedByName, true);

    // (8) GET /api/plugins/info reports cfg.matchedByName consistently
    const infoFoo = await request(env.port, {
      path: '/api/plugins/info?plugin=foo.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(infoFoo.status, 200);
    assert.equal(infoFoo.json.hasSource, false);
    assert.equal(infoFoo.json.cfg.rel, 'sourcemod/foo.cfg');
    assert.equal(infoFoo.json.cfg.exists, true);
    assert.equal(infoFoo.json.cfg.matchedByName, true);
    assert.equal(infoFoo.json.cfg.matchNote, MATCH_NOTE);

    const infoNoAuto = await request(env.port, {
      path: '/api/plugins/info?plugin=noauto_fb.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(infoNoAuto.status, 200);
    assert.equal(infoNoAuto.json.hasSource, true);
    assert.equal(infoNoAuto.json.cfg.rel, 'sourcemod/noauto_fb.cfg');
    assert.equal(infoNoAuto.json.cfg.matchedByName, true);

    const infoLonely = await request(env.port, {
      path: '/api/plugins/info?plugin=lonely.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(infoLonely.status, 200);
    assert.equal(infoLonely.json.cfg.matchedByName, false);
    assert.equal(infoLonely.json.cfg.reason, 'NO_SOURCE');

    const infoMissing = await request(env.port, {
      path: '/api/plugins/info?plugin=hasauto_missing.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(infoMissing.status, 200);
    assert.equal(infoMissing.json.cfg.matchedByName, false);
    assert.equal(infoMissing.json.cfg.reason, 'CFG_MISSING');
    assert.equal(infoMissing.json.cfg.rel, 'sourcemod/explicit_missing_name.cfg');

    // (9) Directory or symlink named like a candidate is ignored
    await fs.writeFile(path.join(env.plugins, 'dirplug.smx'), 'SMX');
    await fs.mkdir(path.join(env.cfgSm, 'dirplug.cfg'));
    const dirRes = await request(env.port, {
      path: '/api/plugins/cfg?plugin=dirplug.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(dirRes.status, 200);
    assert.equal(dirRes.json.matchedByName, false);
    assert.equal(dirRes.json.reason, 'NO_SOURCE');

    // Symlink test (skip gracefully if platform disallows symlinks)
    await fs.writeFile(path.join(env.plugins, 'symplug.smx'), 'SMX');
    const outsideTarget = path.join(env.root, 'outside.cfg');
    await fs.writeFile(outsideTarget, 'secret_cvar "1"\n');
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideTarget, path.join(env.cfgSm, 'symplug.cfg'));
      symlinkCreated = true;
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    }
    if (symlinkCreated) {
      const symRes = await request(env.port, {
        path: '/api/plugins/cfg?plugin=symplug.smx',
        headers: auth.getHeaders(),
      });
      assert.equal(symRes.status, 200);
      assert.equal(symRes.json.matchedByName, false);
      assert.equal(symRes.json.reason, 'NO_SOURCE');
    }
  } finally {
    await env.close();
  }
});
