'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const { createMetaCache } = require('../src/plugin-meta');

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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-acthttp-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  const cfgSm = path.join(game, 'cfg', 'sourcemod');
  const plugins = path.join(game, 'addons', 'sourcemod', 'plugins');
  const disabled = path.join(plugins, 'disabled');
  const scripting = path.join(game, 'addons', 'sourcemod', 'scripting');
  const configs = path.join(game, 'addons', 'sourcemod', 'configs');
  const staging = path.join(panel, 'staging');
  await fs.mkdir(cfgSm, { recursive: true });
  await fs.mkdir(disabled, { recursive: true });
  await fs.mkdir(scripting, { recursive: true });
  await fs.mkdir(configs, { recursive: true });
  await fs.mkdir(staging, { recursive: true });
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
      stagingDir: staging,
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
    staging,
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

test('HTTP plugin actions: unload-before-disable, load-after-enable, reload, RCON-down handling, subfolder plugins, and audit', async () => {
  const events = [];
  let rconDown = false;
  let pluginsDirRef = null;
  let disabledDirRef = null;

  const mockRcon = {
    async exec(cmd) {
      const enabledExists = await fs.access(path.join(pluginsDirRef, 'sub', 'demo.smx')).then(() => true, () => false);
      const disabledExists = await fs.access(path.join(disabledDirRef, 'sub', 'demo.smx')).then(() => true, () => false);
      events.push({ cmd, enabledExists, disabledExists });
      if (rconDown) {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'RCON';
        throw err;
      }
      return `[SM] Executed ${cmd}`;
    },
  };

  const env = await createPanel({ rcon: mockRcon });
  pluginsDirRef = env.plugins;
  disabledDirRef = env.disabled;
  try {
    await fs.mkdir(path.join(env.plugins, 'sub'), { recursive: true });
    await fs.mkdir(path.join(env.plugins, 'compiler_logs'), { recursive: true });
    await fs.writeFile(path.join(env.plugins, 'sub', 'demo.smx'), 'SMX_SUB');
    await fs.writeFile(path.join(env.plugins, 'compiler_logs', 'ignored.smx'), 'IGNORED');
    await fs.writeFile(path.join(env.disabled, 'off.smx'), 'SMX_OFF');
    await fs.writeFile(path.join(env.scripting, 'demo.sp'), 'Plugin myinfo = { name = "Sub Demo", author = "Alice", version = "1.0" };\n');

    const auth = await env.loginAdmin();

    // 1. Subfolder plugin is listed; compiler_logs is skipped
    const listRes = await request(env.port, { path: '/api/plugins', headers: auth.getHeaders() });
    assert.equal(listRes.status, 200);
    const subItem = listRes.json.items.find((i) => i.binaryName === 'sub/demo.smx');
    assert.ok(subItem);
    assert.equal(subItem.where, 'enabled');
    assert.equal(subItem.hasSource, true);
    assert.equal(subItem.sourceRel, 'demo.sp');
    assert.deepEqual(subItem.info, { name: 'Sub Demo', author: 'Alice', version: '1.0' });
    assert.equal(listRes.json.items.some((i) => i.binaryName.includes('compiler_logs')), false);

    // 2. Reload requires CSRF & confirm & enabled plugin
    const noCsrf = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/reload',
      headers: { 'content-type': 'application/json', ...auth.getHeaders() },
      body: JSON.stringify({ name: 'sub/demo.smx', confirm: true }),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.code, 'CSRF');

    const noConfirm = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/reload',
      headers: auth.postHeaders(),
      body: JSON.stringify({ name: 'sub/demo.smx' }),
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.json.code, 'CONFIRM');

    const disabledReload = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/reload',
      headers: auth.postHeaders(),
      body: JSON.stringify({ name: 'off.smx', confirm: true }),
    });
    assert.equal(disabledReload.status, 400);

    // 3. Reload succeeds on subfolder plugin using `sub/demo` (no .smx)
    const reloadOk = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/reload',
      headers: auth.postHeaders(),
      body: JSON.stringify({ name: 'sub/demo.smx', confirm: true }),
    });
    assert.equal(reloadOk.status, 200);
    assert.equal(reloadOk.json.command, 'sm plugins reload sub/demo');
    assert.match(reloadOk.json.output, /sm plugins reload sub\/demo/);

    // 4. Reload returns 502 when RCON is down and audits ok:false
    rconDown = true;
    const reloadDown = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/reload',
      headers: auth.postHeaders(),
      body: JSON.stringify({ name: 'sub/demo.smx', confirm: true }),
    });
    assert.equal(reloadDown.status, 502);
    assert.equal(reloadDown.json.code, 'RCON');
    assert.match(reloadDown.json.error, /RCON 無法連線/);
    rconDown = false;

    // 5. Disable sends `sm plugins unload sub/demo` BEFORE moving the file
    events.length = 0;
    const disRes = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/enabled',
      headers: auth.postHeaders(),
      body: JSON.stringify({ name: 'sub/demo.smx', enabled: false, confirm: true }),
    });
    assert.equal(disRes.status, 200);
    assert.equal(events.length, 1);
    assert.equal(events[0].cmd, 'sm plugins unload sub/demo');
    assert.equal(events[0].enabledExists, true); // still in plugins/ during unload!
    assert.equal(events[0].disabledExists, false);
    assert.equal(disRes.json.rconBefore.ok, true);
    assert.equal(disRes.json.rconBefore.command, 'sm plugins unload sub/demo');
    assert.deepEqual(disRes.json.commands, ['sm plugins unload sub/demo']);
    // File is now in disabled/sub/demo.smx
    assert.equal(await fs.readFile(path.join(env.disabled, 'sub', 'demo.smx'), 'utf8'), 'SMX_SUB');

    // 6. Enable moves file FIRST, then sends `sm plugins load sub/demo`
    events.length = 0;
    const enRes = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/enabled',
      headers: auth.postHeaders(),
      body: JSON.stringify({ name: 'sub/demo.smx', enabled: true, confirm: true }),
    });
    assert.equal(enRes.status, 200);
    assert.equal(events.length, 1);
    assert.equal(events[0].cmd, 'sm plugins load sub/demo');
    assert.equal(events[0].enabledExists, true); // already moved back before load!
    assert.equal(events[0].disabledExists, false);
    assert.equal(enRes.json.rconAfter.ok, true);
    assert.equal(enRes.json.rconAfter.command, 'sm plugins load sub/demo');

    // 7. With RCON down, disable & enable STILL move files and report rcon failure
    rconDown = true;
    const disDown = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/enabled',
      headers: auth.postHeaders(),
      body: JSON.stringify({ name: 'sub/demo.smx', enabled: false, confirm: true }),
    });
    assert.equal(disDown.status, 200);
    assert.equal(disDown.json.rconBefore.ok, false);
    assert.ok(disDown.json.rconBefore.error);
    assert.equal(await fs.readFile(path.join(env.disabled, 'sub', 'demo.smx'), 'utf8'), 'SMX_SUB');

    const enDown = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/enabled',
      headers: auth.postHeaders(),
      body: JSON.stringify({ name: 'sub/demo.smx', enabled: true, confirm: true }),
    });
    assert.equal(enDown.status, 200);
    assert.equal(enDown.json.rconAfter.ok, false);
    assert.equal(await fs.readFile(path.join(env.plugins, 'sub', 'demo.smx'), 'utf8'), 'SMX_SUB');
    rconDown = false;

    // 8. Deploy to subfolder uses basename for staged file and buildPluginCommand for reload
    await fs.writeFile(path.join(env.staging, 'demo.smx'), 'SMX_SUB_V2');
    const depRes = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/deploy',
      headers: auth.postHeaders(),
      body: JSON.stringify({ name: 'sub/demo.smx', confirm: true, reload: true }),
    });
    assert.equal(depRes.status, 200);
    assert.equal(depRes.json.reload.reload.command, 'sm plugins reload sub/demo');
    assert.equal(await fs.readFile(path.join(env.plugins, 'sub', 'demo.smx'), 'utf8'), 'SMX_SUB_V2');

    // 9. Backups query works for subfolder plugin
    const bakRes = await request(env.port, {
      path: `/api/backups?name=${encodeURIComponent('sub/demo.smx')}`,
      headers: auth.getHeaders(),
    });
    assert.equal(bakRes.status, 200);
    assert.ok(bakRes.json.backups.length >= 3);

    // 10. Audit entries check
    const audit = await env.ctx.audit.query({ limit: 50 });
    const reloadOkAudit = audit.entries.find((e) => e.action === 'plugin.reload' && e.ok === true);
    const reloadFailAudit = audit.entries.find((e) => e.action === 'plugin.reload' && e.ok === false);
    const disAudit = audit.entries.find((e) => e.action === 'plugin.disable' && e.detail.rcon[0]?.ok === true);
    assert.ok(reloadOkAudit);
    assert.equal(reloadOkAudit.detail.command, 'sm plugins reload sub/demo');
    assert.ok(reloadFailAudit);
    assert.equal(reloadFailAudit.detail.code, 'RCON');
    assert.ok(disAudit);
    assert.ok(disAudit.detail.backup);
    assert.equal(disAudit.detail.rcon[0].command, 'sm plugins unload sub/demo');
  } finally {
    await env.close();
  }
});

test('HTTP plugin info, metaCache reuse, cfg sync (add/remove/create/409/400), and local quoted includes', async () => {
  let readCalls = 0;
  const innerCache = createMetaCache({ maxEntries: 64 });
  const spyCache = {
    async getInfo(abs, mtimeMs, size) {
      return innerCache.getInfo(abs, mtimeMs, size, async () => {
        readCalls += 1;
        return (await fs.readFile(abs)).toString('utf8');
      });
    },
  };

  const env = await createPanel({ metaCache: spyCache });
  try {
    // Plugin with source + local include + existing cfg
    await fs.writeFile(path.join(env.plugins, 'syncer.smx'), 'SMX');
    await fs.mkdir(path.join(env.scripting, 'syncer'), { recursive: true });
    await fs.writeFile(
      path.join(env.scripting, 'syncer', 'extra.inc'),
      [
        '#define EXTRA_FLAGS FCVAR_NOTIFY',
        'void RegisterExtraCvars() {',
        '  CreateConVar("syncer_from_inc", "42", "From include", EXTRA_FLAGS, true, 0.0, true, 100.0);',
        '}',
      ].join('\n'),
    );
    const syncerSp = path.join(env.scripting, 'syncer.sp');
    await fs.writeFile(
      syncerSp,
      [
        '#include <sourcemod>',
        '#include "syncer/extra"',
        '#define PLUGIN_VER "2.0"',
        'public Plugin myinfo = {',
        '  name = "Syncer Plugin",',
        '  author = "小陳",',
        '  description = "測試同步",',
        '  version = PLUGIN_VER,',
        '  url = "https://example.com/syncer"',
        '};',
        'public void OnPluginStart() {',
        '  CreateConVar("syncer_keep", "1", "Keep me", FCVAR_NOTIFY);',
        '  CreateConVar("syncer_new", "5", "New cvar", FCVAR_NOTIFY, true, 1.0, true, 10.0);',
        '  CreateConVar("syncer_version", PLUGIN_VER, "Ver", FCVAR_NOTIFY|FCVAR_DONTRECORD);',
        '  AutoExecConfig(true, "syncer");',
        '}',
      ].join('\n'),
    );
    const syncerCfgPath = path.join(env.cfgSm, 'syncer.cfg');
    await fs.writeFile(
      syncerCfgPath,
      '\uFEFF// This file was auto-generated by SourceMod (v1.12.0.7177)\r\n// ConVars for plugin "syncer.smx"\r\n\r\n\r\n// Keep me\r\n// -\r\n// Default: "1"\r\nsyncer_keep "9"\r\n\r\n// Old cvar\r\n// -\r\n// Default: "0"\r\nsyncer_old "0"\r\n\r\n\r\n',
    );

    // Plugin with missing cfg (canCreate)
    await fs.writeFile(path.join(env.plugins, 'fresh.smx'), 'SMX');
    await fs.writeFile(
      path.join(env.scripting, 'fresh.sp'),
      [
        'public Plugin myinfo = { name = "Fresh", author = "Bob", version = SOURCEMOD_VERSION };',
        'public void OnPluginStart() {',
        '  CreateConVar("fresh_enable", "1", "Enable fresh", FCVAR_NOTIFY, true, 0.0, true, 1.0);',
        '  CreateConVar("fresh_ver", "1.0", "Version", FCVAR_DONTRECORD);',
        '  AutoExecConfig(true, "fresh_cfg");',
        '}',
      ].join('\n'),
    );

    // Plugin without source
    await fs.writeFile(path.join(env.plugins, 'nosrc.smx'), 'SMX');

    const auth = await env.loginAdmin();

    // 1. GET /api/plugins includes info and caches reads
    const list1 = await request(env.port, { path: '/api/plugins', headers: auth.getHeaders() });
    assert.equal(list1.status, 200);
    assert.equal(readCalls, 2); // syncer.sp + fresh.sp
    const syncItem = list1.json.items.find((i) => i.binaryName === 'syncer.smx');
    const freshItem = list1.json.items.find((i) => i.binaryName === 'fresh.smx');
    const noSrcItem = list1.json.items.find((i) => i.binaryName === 'nosrc.smx');
    assert.deepEqual(syncItem.info, { name: 'Syncer Plugin', author: '小陳', version: '2.0' });
    assert.equal(freshItem.info.version, 'SOURCEMOD_VERSION');
    assert.equal(freshItem.infoResolved.version, false);
    assert.equal(noSrcItem.info, null);

    // Second call must NOT re-read unchanged sources
    const list2 = await request(env.port, { path: '/api/plugins', headers: auth.getHeaders() });
    assert.equal(list2.status, 200);
    assert.equal(readCalls, 2);

    // Touch mtime on syncer.sp -> re-reads only syncer.sp
    const future = new Date(Date.now() + 5000);
    await fs.utimes(syncerSp, future, future);
    await request(env.port, { path: '/api/plugins', headers: auth.getHeaders() });
    assert.equal(readCalls, 3);

    // 2. GET /api/plugins/info
    const infoSync = await request(env.port, {
      path: '/api/plugins/info?plugin=syncer.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(infoSync.status, 200);
    assert.equal(infoSync.json.info.name, 'Syncer Plugin');
    assert.equal(infoSync.json.info.url, 'https://example.com/syncer');
    assert.equal(infoSync.json.binary.where, 'enabled');
    assert.equal(infoSync.json.cfg.rel, 'sourcemod/syncer.cfg');
    assert.equal(infoSync.json.cfg.exists, true);
    assert.equal(infoSync.json.cvarCount, 4); // 3 in main + 1 in include

    const infoNoSrc = await request(env.port, {
      path: '/api/plugins/info?plugin=nosrc.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(infoNoSrc.status, 200);
    assert.equal(infoNoSrc.json.info, null);
    assert.equal(infoNoSrc.json.source, null);
    assert.equal(infoNoSrc.json.hasSource, false);
    assert.equal(infoNoSrc.json.cfg.reason, 'NO_SOURCE');

    // 3. GET /api/plugins/cfg includes sync with missing (incl. from include), obsolete, skippedDontRecord
    const cfgGet = await request(env.port, {
      path: '/api/plugins/cfg?plugin=syncer.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(cfgGet.status, 200);
    assert.equal(cfgGet.json.sync.available, true);
    assert.deepEqual(cfgGet.json.sync.missing.map((m) => m.name).sort(), ['syncer_from_inc', 'syncer_new']);
    assert.deepEqual(cfgGet.json.sync.obsolete, [{ name: 'syncer_old', value: '0' }]);
    assert.deepEqual(cfgGet.json.sync.skippedDontRecord, ['syncer_version']);

    // 4. POST /api/plugins/cfg/sync rejects stale hash (409), unknown name (400), empty selection (400)
    const staleSync = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg/sync',
      headers: auth.postHeaders(),
      body: JSON.stringify({ plugin: 'syncer.smx', hash: 'wrong', add: ['syncer_new'], remove: [], confirm: true }),
    });
    assert.equal(staleSync.status, 409);

    const bogusAdd = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg/sync',
      headers: auth.postHeaders(),
      body: JSON.stringify({ plugin: 'syncer.smx', hash: cfgGet.json.hash, add: ['syncer_version'], remove: [], confirm: true }),
    });
    assert.equal(bogusAdd.status, 400);

    const bogusRemove = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg/sync',
      headers: auth.postHeaders(),
      body: JSON.stringify({ plugin: 'syncer.smx', hash: cfgGet.json.hash, add: [], remove: ['syncer_keep'], confirm: true }),
    });
    assert.equal(bogusRemove.status, 400);

    const emptySync = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg/sync',
      headers: auth.postHeaders(),
      body: JSON.stringify({ plugin: 'syncer.smx', hash: cfgGet.json.hash, add: [], remove: [], confirm: true }),
    });
    assert.equal(emptySync.status, 400);

    // 5. POST /api/plugins/cfg/sync applies only ticked add + remove, backs up first, preserves BOM/CRLF & existing values
    const doSync = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg/sync',
      headers: auth.postHeaders(),
      body: JSON.stringify({
        plugin: 'syncer.smx',
        hash: cfgGet.json.hash,
        add: ['syncer_from_inc'],
        remove: ['syncer_old'],
        confirm: true,
      }),
    });
    assert.equal(doSync.status, 200);
    assert.deepEqual(doSync.json.added, ['syncer_from_inc']);
    assert.deepEqual(doSync.json.removed, ['syncer_old']);
    assert.ok(doSync.json.backup && doSync.json.backup.id);
    assert.equal(doSync.json.backup.kind, 'plugin-cfg-sync');

    const diskAfter = await fs.readFile(syncerCfgPath, 'utf8');
    assert.equal(diskAfter.charCodeAt(0), 0xfeff);
    assert.ok(diskAfter.includes('\r\n'));
    assert.ok(diskAfter.includes('syncer_keep "9"'));
    assert.ok(diskAfter.includes('syncer_from_inc "42"'));
    assert.equal(diskAfter.includes('syncer_new'), false); // not ticked!
    assert.equal(diskAfter.includes('syncer_old'), false); // removed!

    // 6. Create-from-source when cfg is missing
    const freshCfgGet = await request(env.port, {
      path: '/api/plugins/cfg?plugin=fresh.smx',
      headers: auth.getHeaders(),
    });
    assert.equal(freshCfgGet.status, 200);
    assert.equal(freshCfgGet.json.reason, 'CFG_MISSING');
    assert.equal(freshCfgGet.json.sync.canCreate, true);
    assert.deepEqual(freshCfgGet.json.sync.missing.map((m) => m.name), ['fresh_enable']);

    // Without create:true -> 409
    const noCreate = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg/sync',
      headers: auth.postHeaders(),
      body: JSON.stringify({ plugin: 'fresh.smx', hash: null, add: ['fresh_enable'], remove: [], confirm: true }),
    });
    assert.equal(noCreate.status, 409);

    // With create:true -> creates new cfg
    const created = await request(env.port, {
      method: 'POST',
      path: '/api/plugins/cfg/sync',
      headers: auth.postHeaders(),
      body: JSON.stringify({ plugin: 'fresh.smx', add: ['fresh_enable'], remove: [], create: true, confirm: true }),
    });
    assert.equal(created.status, 200);
    assert.deepEqual(created.json.added, ['fresh_enable']);
    assert.equal(created.json.backup, null);
    const freshDisk = await fs.readFile(path.join(env.cfgSm, 'fresh_cfg.cfg'), 'utf8');
    assert.ok(freshDisk.includes('fresh_enable "1"'));
    assert.equal(freshDisk.includes('fresh_ver'), false);

    // 7. Audit records exist
    const audit = await env.ctx.audit.query({ limit: 50 });
    const syncAudits = audit.entries.filter((e) => e.action === 'plugin.cfg.sync');
    assert.equal(syncAudits.length, 2);
    assert.ok(syncAudits.some((e) => e.detail.created === false && e.detail.backup));
    assert.ok(syncAudits.some((e) => e.detail.created === true && e.detail.backup === null));
  } finally {
    await env.close();
  }
});
