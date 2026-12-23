'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const { VPK_MAGIC } = require('../src/workshop');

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

function makeFakeVpk(tag = 'V1') {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(VPK_MAGIC, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(0, 8);
  return Buffer.concat([header, Buffer.from(`PAYLOAD-${tag}`, 'utf8')]);
}

async function createPanel(extras = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-wshttp-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  const addons = path.join(game, 'addons');
  const addonsDisabled = path.join(addons, 'disabled');
  const plugins = path.join(game, 'addons', 'sourcemod', 'plugins');
  const disabled = path.join(plugins, 'disabled');
  const scripting = path.join(game, 'addons', 'sourcemod', 'scripting');
  const configs = path.join(game, 'addons', 'sourcemod', 'configs');
  const staging = path.join(panel, 'staging');
  const steamcmdDir = path.join(root, 'steamcmd');
  const steamcmdBinName = process.platform === 'win32' ? 'steamcmd.exe' : 'steamcmd.sh';
  const steamcmdBin = path.join(steamcmdDir, steamcmdBinName);

  await fs.mkdir(addonsDisabled, { recursive: true });
  await fs.mkdir(disabled, { recursive: true });
  await fs.mkdir(scripting, { recursive: true });
  await fs.mkdir(configs, { recursive: true });
  await fs.mkdir(staging, { recursive: true });
  await fs.mkdir(steamcmdDir, { recursive: true });
  await fs.writeFile(steamcmdBin, '#!/bin/sh\necho fake\n');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.writeFile(path.join(game, 'cfg', 'server.cfg'), 'hostname "test"\n');

  let serverRunning = false;
  let mapInvalidateCount = 0;

  const fakeLaunch = {
    async load() { return { commandLine: 'srcds.exe -port 27015', args: ['-port', '27015'], port: 27015 }; },
    async inspect() { return { running: serverRunning, portOpen: serverRunning, processSeen: serverRunning, port: 27015 }; },
  };

  const spyMapCatalog = {
    async get() { return { source: 'scan', fetchedAt: new Date().toISOString(), stale: false, groups: [] }; },
    invalidate() { mapInvalidateCount += 1; },
  };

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
    launch: fakeLaunch,
    mapCatalog: spyMapCatalog,
    workshopDefaultSteamcmdPath: steamcmdBin,
    ...extras,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);
  const port = server.address().port;

  async function loginAs(username, password) {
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

  return {
    root,
    game,
    addons,
    addonsDisabled,
    steamcmdDir,
    steamcmdBin,
    ctx,
    port,
    setServerRunning(val) { serverRunning = Boolean(val); },
    getMapInvalidateCount() { return mapInvalidateCount; },
    loginAdmin: () => loginAs('admin', 'correcthorsebattery'),
    loginAs,
    async close() {
      ctx.publicStatus.stop();
      ctx.tls.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

async function waitForJobDone(port, headers) {
  for (let i = 0; i < 100; i += 1) {
    const res = await request(port, { path: '/api/workshop/job', headers });
    assert.equal(res.status, 200);
    if (res.json.job && (res.json.job.state === 'done' || res.json.job.state === 'failed')) {
      return res.json.job;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for workshop job');
}

test('HTTP workshop: list, operator vs owner permissions, settings validation, link/unlink, enable/disable/delete, and path traversal', async () => {
  const remoteDb = {
    '1001': { result: 1, publishedfileid: '1001', title: 'Inferred Campaign', consumer_app_id: 550, time_updated: 2000000000, file_size: 500, filename: '1001.vpk' },
    '2002': { result: 1, publishedfileid: '2002', title: 'Linked Map', consumer_app_id: 550, time_updated: 1800000000, file_size: 500, filename: 'linked.vpk' },
    '9999': { result: 1, publishedfileid: '9999', title: 'Other Game', consumer_app_id: 4000, time_updated: 1800000000, file_size: 500 },
  };

  const mockFetch = async (url, opts) => {
    if (String(url).includes('GetPublishedFileDetails')) {
      const params = new URLSearchParams(opts.body);
      const count = Number(params.get('itemcount'));
      const details = [];
      for (let i = 0; i < count; i += 1) {
        const id = params.get(`publishedfileids[${i}]`);
        details.push(remoteDb[id] || { result: 9, publishedfileid: id });
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ response: { publishedfiledetails: details } }) };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const env = await createPanel({ workshopFetch: mockFetch });
  try {
    // Seed VPK files: enabled inferred, disabled custom, dot temp file (ignored), non-vpk (ignored)
    await fs.writeFile(path.join(env.addons, '1001.vpk'), makeFakeVpk('INF'));
    await fs.writeFile(path.join(env.addons, '.1001.vpk.panel-tmp'), makeFakeVpk('TMP'));
    await fs.writeFile(path.join(env.addons, 'readme.txt'), 'ignore');
    await fs.writeFile(path.join(env.addonsDisabled, 'custom_map.vpk'), makeFakeVpk('DIS'));
    // Set old mtime on custom_map.vpk so linking marks update available
    const oldTime = new Date(1500000000 * 1000);
    await fs.utimes(path.join(env.addonsDisabled, 'custom_map.vpk'), oldTime, oldTime);

    const createdOp = await env.ctx.users.createOperator({ username: 'op1', createdBy: 'admin' });
    await env.ctx.users.changeOwnPassword('op1', createdOp.password, 'operatorpass1234');
    const ownerAuth = await env.loginAdmin();
    const opAuth = await env.loginAs('op1', 'operatorpass1234');

    // 0. /api/me exposes split workshop permission flags for owner vs operator
    const ownerMe = await request(env.port, { path: '/api/me', headers: ownerAuth.getHeaders() });
    assert.equal(ownerMe.status, 200);
    assert.equal(ownerMe.json.canManageWorkshop, true);
    assert.equal(ownerMe.json.canManageWorkshopSettings, true);
    assert.equal(ownerMe.json.canDeleteWorkshop, true);

    const opMe = await request(env.port, { path: '/api/me', headers: opAuth.getHeaders() });
    assert.equal(opMe.status, 200);
    assert.equal(opMe.json.canManageWorkshop, true);
    assert.equal(opMe.json.canManageWorkshopSettings, false);
    assert.equal(opMe.json.canDeleteWorkshop, false);

    // 1. Operator can GET /api/workshop (without steamcmd full path) and POST /api/workshop/check
    const opList = await request(env.port, { path: '/api/workshop', headers: opAuth.getHeaders() });
    assert.equal(opList.status, 200);
    assert.equal(opList.json.serverRunning, false);
    assert.equal(opList.json.steamcmd.exists, true);
    assert.equal('path' in opList.json.steamcmd, false);
    assert.equal(opList.raw.includes(env.steamcmdBin), false);
    assert.equal(opList.json.items.length, 2);
    const infItem = opList.json.items.find((i) => i.file === '1001.vpk');
    const disItem = opList.json.items.find((i) => i.file === 'custom_map.vpk');
    assert.equal(infItem.enabled, true);
    assert.equal(infItem.publishedfileid, '1001');
    assert.equal(infItem.inferred, true);
    assert.equal(disItem.enabled, false);
    assert.equal(disItem.publishedfileid, null);

    // Owner still receives steamcmd.path
    const ownerList = await request(env.port, { path: '/api/workshop', headers: ownerAuth.getHeaders() });
    assert.equal(ownerList.status, 200);
    assert.equal(ownerList.json.steamcmd.path, env.steamcmdBin);
    assert.equal(ownerList.json.steamcmd.exists, true);

    const opCheck = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/check',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(opCheck.status, 200);
    assert.equal(opCheck.json.count, 1);
    assert.equal(opCheck.json.updatesAvailable, 1);

    // 2. Operator gets 403 FORBIDDEN only on settings and delete
    const opBlockedEndpoints = [
      ['/api/workshop/settings', { steamcmdPath: env.steamcmdBin }],
      ['/api/workshop/delete', { file: '1001.vpk', confirm: true }],
    ];
    for (const [ep, body] of opBlockedEndpoints) {
      const res = await request(env.port, {
        method: 'POST',
        path: ep,
        headers: opAuth.postHeaders(),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 403, `Expected 403 for operator on ${ep}`);
      assert.equal(res.json.code, 'FORBIDDEN');
    }

    // 3. Settings validation (owner)
    const steamcmdBinName = path.basename(env.steamcmdBin);
    const relSettings = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/settings',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({ steamcmdPath: steamcmdBinName }),
    });
    assert.equal(relSettings.status, 400);

    const badName = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/settings',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({ steamcmdPath: path.join(env.steamcmdDir, 'evil.sh') }),
    });
    assert.equal(badName.status, 400);

    const missingBin = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/settings',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({ steamcmdPath: path.join(env.steamcmdDir, 'missing', steamcmdBinName) }),
    });
    assert.equal(missingBin.status, 400);

    const okSettings = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/settings',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({ steamcmdPath: env.steamcmdBin }),
    });
    assert.equal(okSettings.status, 200);
    assert.equal(okSettings.json.steamcmd.exists, true);

    // 4. Link / unlink allowed for operator (works even while server running)
    env.setServerRunning(true);
    const badAppLink = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/link',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ file: 'custom_map.vpk', input: '9999' }),
    });
    assert.equal(badAppLink.status, 400);
    assert.equal(badAppLink.json.code, 'NOT_L4D2');

    const linkOk = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/link',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ file: 'custom_map.vpk', input: 'https://steamcommunity.com/sharedfiles/filedetails/?id=2002' }),
    });
    assert.equal(linkOk.status, 200);
    assert.equal(linkOk.json.publishedfileid, '2002');
    // mtime (1500000000) < remote (1800000000), so stored timeUpdated = mtime
    assert.equal(linkOk.json.timeUpdated, 1500000000);

    // 5. Disable / enable / update / update-all / download(existing) blocked with 409 SERVER_RUNNING (not 403) for operator while server running
    for (const [ep, body] of [
      ['/api/workshop/disable', { file: '1001.vpk', confirm: true }],
      ['/api/workshop/enable', { file: 'custom_map.vpk', confirm: true }],
      ['/api/workshop/update', { file: '1001.vpk', confirm: true }],
      ['/api/workshop/update-all', { confirm: true }],
      ['/api/workshop/download', { input: '1001', confirm: true }],
    ]) {
      const res = await request(env.port, {
        method: 'POST',
        path: ep,
        headers: opAuth.postHeaders(),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 409, `Expected 409 SERVER_RUNNING for operator on ${ep}`);
      assert.equal(res.json.code, 'SERVER_RUNNING');
    }

    // Owner delete also blocked with 409 SERVER_RUNNING while server running
    const ownerDelRunning = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/delete',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({ file: '1001.vpk', confirm: true }),
    });
    assert.equal(ownerDelRunning.status, 409);
    assert.equal(ownerDelRunning.json.code, 'SERVER_RUNNING');

    // 6. Path traversal rejected
    env.setServerRunning(false);
    for (const badFile of ['../1001.vpk', 'sub/1001.vpk', 'sub\\1001.vpk', '.hidden.vpk', 'server.cfg']) {
      const res = await request(env.port, {
        method: 'POST',
        path: '/api/workshop/disable',
        headers: opAuth.postHeaders(),
        body: JSON.stringify({ file: badFile, confirm: true }),
      });
      assert.equal(res.status, 400, `Expected 400 for ${badFile}`);
    }

    // 7. Operator can enable & disable (moves files, preserves mapping, invalidates map cache)
    const prevInv = env.getMapInvalidateCount();
    const enRes = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/enable',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ file: 'custom_map.vpk', confirm: true }),
    });
    assert.equal(enRes.status, 200);
    assert.equal(env.getMapInvalidateCount(), prevInv + 1);
    await fs.access(path.join(env.addons, 'custom_map.vpk'));

    const disRes = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/disable',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ file: 'custom_map.vpk', confirm: true }),
    });
    assert.equal(disRes.status, 200);
    assert.equal(env.getMapInvalidateCount(), prevInv + 2);
    await fs.access(path.join(env.addonsDisabled, 'custom_map.vpk'));

    // Mapping survived enable/disable
    const afterMove = await request(env.port, { path: '/api/workshop', headers: ownerAuth.getHeaders() });
    const movedItem = afterMove.json.items.find((i) => i.file === 'custom_map.vpk');
    assert.equal(movedItem.publishedfileid, '2002');
    assert.equal(movedItem.inferred, false);
    assert.equal(movedItem.update.available, true);

    // 8. Delete requires owner + confirm, deletes file & mapping, invalidates map cache
    const opDelStopped = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/delete',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ file: 'custom_map.vpk', confirm: true }),
    });
    assert.equal(opDelStopped.status, 403);
    assert.equal(opDelStopped.json.code, 'FORBIDDEN');

    const delNoConfirm = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/delete',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({ file: 'custom_map.vpk' }),
    });
    assert.equal(delNoConfirm.status, 400);
    assert.equal(delNoConfirm.json.code, 'CONFIRM');

    const delOk = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/delete',
      headers: ownerAuth.postHeaders(),
      body: JSON.stringify({ file: 'custom_map.vpk', confirm: true }),
    });
    assert.equal(delOk.status, 200);
    assert.equal(env.getMapInvalidateCount(), prevInv + 3);
    assert.equal(env.ctx.workshop.mapping.get('custom_map.vpk'), null);

    // Operator can unlink
    const unlinkRes = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/unlink',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ file: '1001.vpk' }),
    });
    assert.equal(unlinkRes.status, 200);

    // Verify audits recorded (including operator actions and denied owner-only actions)
    const audit = await env.ctx.audit.query({ limit: 100 });
    assert.ok(audit.entries.some((e) => e.action === 'workshop.check' && e.ok === true && e.user === 'op1'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.denied' && e.ok === false && e.user === 'op1' && e.detail.path === '/workshop/settings'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.denied' && e.ok === false && e.user === 'op1' && e.detail.path === '/workshop/delete'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.settings' && e.ok === true && e.user === 'admin'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.link' && e.ok === true && e.user === 'op1'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.enable' && e.ok === true && e.user === 'op1'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.disable' && e.ok === true && e.user === 'op1'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.unlink' && e.ok === true && e.user === 'op1'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.delete' && e.ok === true && e.user === 'admin'));
  } finally {
    await env.close();
  }
});

test('HTTP workshop jobs: new download while running, update blocked while running, update when stopped, fallback, failures, bad VPK, and single-job lock', async () => {
  const vpkV1 = makeFakeVpk('VERSION_1');
  const vpkV2 = makeFakeVpk('VERSION_2_BIGGER');
  const fallbackVpk = makeFakeVpk('FALLBACK_OK');
  const badBytes = Buffer.from('NOT_A_VPK_FILE_AT_ALL');

  let runnerMode = 'ok-v1';
  let holdJobResolve = null;

  const remoteDb = {
    '3001': {
      result: 1,
      publishedfileid: '3001',
      title: 'Campaign Alpha',
      consumer_app_id: 550,
      time_updated: 1700000100,
      file_size: vpkV1.length,
      filename: 'alpha.vpk',
      file_url: '',
    },
    '3002': {
      result: 1,
      publishedfileid: '3002',
      title: 'Fallback Map',
      consumer_app_id: 550,
      time_updated: 1700000200,
      file_size: fallbackVpk.length,
      filename: 'fallback.vpk',
      file_url: 'https://ugc.steamusercontent.com/ugc/3002/map.vpk',
    },
    '3003': {
      result: 1,
      publishedfileid: '3003',
      title: 'Broken Map',
      consumer_app_id: 550,
      time_updated: 1700000300,
      file_size: 100,
      filename: 'broken.vpk',
      file_url: 'https://ugc.steamusercontent.com/ugc/3003/fail.vpk',
    },
    '3004': {
      result: 1,
      publishedfileid: '3004',
      title: 'Corrupt VPK Map',
      consumer_app_id: 550,
      time_updated: 1700000400,
      file_size: badBytes.length,
      filename: 'corrupt.vpk',
      file_url: 'https://ugc.steamusercontent.com/ugc/3004/bad.vpk',
    },
  };

  const mockFetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('GetPublishedFileDetails')) {
      const params = new URLSearchParams(opts.body);
      const count = Number(params.get('itemcount'));
      const details = [];
      for (let i = 0; i < count; i += 1) {
        const id = params.get(`publishedfileids[${i}]`);
        details.push(remoteDb[id] || { result: 9, publishedfileid: id });
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ response: { publishedfiledetails: details } }) };
    }
    if (u === 'https://ugc.steamusercontent.com/ugc/3002/map.vpk') {
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-length', String(fallbackVpk.length)]]),
        arrayBuffer: async () => fallbackVpk,
      };
    }
    if (u === 'https://ugc.steamusercontent.com/ugc/3003/fail.vpk') {
      return { ok: false, status: 503, headers: new Map() };
    }
    if (u === 'https://ugc.steamusercontent.com/ugc/3004/bad.vpk') {
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-length', String(badBytes.length)]]),
        arrayBuffer: async () => badBytes,
      };
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  const fakeSteamcmdRunner = async ({ steamcmdPath, publishedfileid, onLog }) => {
    onLog(`Downloading item ${publishedfileid}...`);
    if (runnerMode === 'hold') {
      await new Promise((resolve) => { holdJobResolve = resolve; });
    }
    if (runnerMode === 'fail') {
      onLog('ERROR! Download item failed.');
      return { ok: false, exitCode: 1, errorMessage: 'steamcmd 結束代碼 1。' };
    }
    const contentDir = path.join(path.dirname(steamcmdPath), 'steamapps', 'workshop', 'content', '550', publishedfileid);
    await fs.mkdir(contentDir, { recursive: true });
    if (runnerMode === 'ok-v1') {
      await fs.writeFile(path.join(contentDir, `${publishedfileid}_legacy.bin`), vpkV1);
    } else if (runnerMode === 'ok-v2') {
      await fs.writeFile(path.join(contentDir, 'map.vpk'), vpkV2);
    }
    onLog(`Success. Downloaded item ${publishedfileid}`);
    return { ok: true, exitCode: 0 };
  };

  const env = await createPanel({
    workshopFetch: mockFetch,
    workshopSteamcmdRunner: fakeSteamcmdRunner,
  });

  try {
    const createdOp = await env.ctx.users.createOperator({ username: 'op2', createdBy: 'admin' });
    await env.ctx.users.changeOwnPassword('op2', createdOp.password, 'operatorpass5678');
    const auth = await env.loginAdmin();
    const opAuth = await env.loginAs('op2', 'operatorpass5678');

    // 1. New download while server is RUNNING -> allowed (including for operator)!
    env.setServerRunning(true);
    const dl1 = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/download',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ input: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3001', confirm: true }),
    });
    assert.equal(dl1.status, 200);
    assert.ok(dl1.json.jobId);
    assert.equal(dl1.json.kind, 'download');

    const job1 = await waitForJobDone(env.port, opAuth.getHeaders());
    assert.equal(job1.state, 'done');
    assert.deepEqual(job1.result, { file: '3001.vpk', method: 'steamcmd' });
    const onDisk1 = await fs.readFile(path.join(env.addons, '3001.vpk'));
    assert.deepEqual(onDisk1, vpkV1);
    assert.equal(env.ctx.workshop.mapping.get('3001.vpk').method, 'steamcmd');
    assert.equal(env.getMapInvalidateCount(), 1);
    assert.match(job1.step, /需重新啟動伺服器才會載入/);
    assert.doesNotMatch(job1.step, /換圖/);
    assert.equal(env.ctx.workshop.mapping.get('3001.vpk').pendingRestart, true);
    const listRunning = await request(env.port, { method: 'GET', path: '/api/workshop', headers: opAuth.getHeaders() });
    assert.equal(listRunning.status, 200);
    assert.equal('path' in listRunning.json.steamcmd, false);
    assert.equal(listRunning.json.items.find((i) => i.file === '3001.vpk').pendingRestart, true);

    // 2. Updating existing 3001 while server is RUNNING -> 409 SERVER_RUNNING before starting job
    remoteDb['3001'].time_updated = 1700000999;
    const updRunning = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/download',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ input: '3001', confirm: true }),
    });
    assert.equal(updRunning.status, 409);
    assert.equal(updRunning.json.code, 'SERVER_RUNNING');

    const updRunning2 = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/update',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ file: '3001.vpk', confirm: true }),
    });
    assert.equal(updRunning2.status, 409);
    assert.equal(updRunning2.json.code, 'SERVER_RUNNING');

    // 3. Stop server -> pending-restart flag clears -> check updates -> operator update-all replaces file with V2
    env.setServerRunning(false);
    const listStopped = await request(env.port, { method: 'GET', path: '/api/workshop', headers: auth.getHeaders() });
    assert.equal(listStopped.status, 200);
    assert.equal(listStopped.json.items.find((i) => i.file === '3001.vpk').pendingRestart, false);
    assert.equal(env.ctx.workshop.mapping.get('3001.vpk').pendingRestart, false);
    const chk = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/check',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(chk.status, 200);
    assert.equal(chk.json.updatesAvailable, 1);

    runnerMode = 'ok-v2';
    const updAll = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/update-all',
      headers: opAuth.postHeaders(),
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(updAll.status, 200);
    const job2 = await waitForJobDone(env.port, opAuth.getHeaders());
    assert.equal(job2.state, 'done');
    const onDisk2 = await fs.readFile(path.join(env.addons, '3001.vpk'));
    assert.deepEqual(onDisk2, vpkV2);
    assert.equal(env.ctx.workshop.mapping.get('3001.vpk').timeUpdated, 1700000999);
    assert.equal(env.getMapInvalidateCount(), 3);

    // 4. steamcmd failure -> falls back to file_url (method: 'file_url')
    runnerMode = 'fail';
    const dlFallback = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/download',
      headers: auth.postHeaders(),
      body: JSON.stringify({ input: '3002', confirm: true }),
    });
    assert.equal(dlFallback.status, 200);
    const job3 = await waitForJobDone(env.port, auth.getHeaders());
    assert.equal(job3.state, 'done');
    assert.deepEqual(job3.result, { file: '3002.vpk', method: 'file_url' });
    assert.deepEqual(await fs.readFile(path.join(env.addons, '3002.vpk')), fallbackVpk);
    assert.equal(env.ctx.workshop.mapping.get('3002.vpk').method, 'file_url');

    // 5. Both steamcmd and file_url fail -> job fails, no partial .panel-tmp left
    const dlFail = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/download',
      headers: auth.postHeaders(),
      body: JSON.stringify({ input: '3003', confirm: true }),
    });
    assert.equal(dlFail.status, 200);
    const job4 = await waitForJobDone(env.port, auth.getHeaders());
    assert.equal(job4.state, 'failed');
    assert.ok(job4.error);
    const addonFilesAfterFail = await fs.readdir(env.addons);
    assert.equal(addonFilesAfterFail.some((n) => n.includes('panel-tmp') || n === '3003.vpk'), false);

    // 6. Bad VPK magic rejected (BAD_VPK), no .panel-tmp left
    const dlBadVpk = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/download',
      headers: auth.postHeaders(),
      body: JSON.stringify({ input: '3004', confirm: true }),
    });
    assert.equal(dlBadVpk.status, 200);
    const job5 = await waitForJobDone(env.port, auth.getHeaders());
    assert.equal(job5.state, 'failed');
    assert.equal(job5.errorCode, 'BAD_VPK');
    const addonFilesAfterBad = await fs.readdir(env.addons);
    assert.equal(addonFilesAfterBad.some((n) => n.includes('panel-tmp') || n === '3004.vpk'), false);

    // 7. One-job-at-a-time returns 409 JOB_RUNNING
    runnerMode = 'hold';
    const held = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/update',
      headers: auth.postHeaders(),
      body: JSON.stringify({ file: '3001.vpk', confirm: true }),
    });
    assert.equal(held.status, 200);

    const concurrent = await request(env.port, {
      method: 'POST',
      path: '/api/workshop/download',
      headers: auth.postHeaders(),
      body: JSON.stringify({ input: '3002', confirm: true }),
    });
    assert.equal(concurrent.status, 409);
    assert.equal(concurrent.json.code, 'JOB_RUNNING');

    // Release held job cleanly before closing
    if (holdJobResolve) holdJobResolve();
    await waitForJobDone(env.port, auth.getHeaders());

    // Audit entries verified (including operator download/update)
    const audit = await env.ctx.audit.query({ limit: 100 });
    assert.ok(audit.entries.some((e) => e.action === 'workshop.download' && e.ok === true && e.user === 'op2' && e.detail.method === 'steamcmd'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.download' && e.ok === true && e.detail.method === 'file_url'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.download' && e.ok === false && e.detail.code === 'BAD_VPK'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.update' && e.ok === true && e.user === 'op2'));
    assert.ok(audit.entries.some((e) => e.action === 'workshop.update' && e.ok === false && e.detail.code === 'SERVER_RUNNING'));
  } finally {
    await env.close();
  }
});
