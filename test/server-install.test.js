'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { buildContext } = require('../src/server');
const { buildSteamcmdAppUpdateArgs, L4D2_DS_APP_ID } = require('../src/server-install');

function request(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const raw = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buf, raw, json });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function cookieHeader(setCookies) {
  return (setCookies || []).map((c) => c.split(';')[0]).join('; ');
}

test('buildSteamcmdAppUpdateArgs produces safe argument array with app 222860', () => {
  const args1 = buildSteamcmdAppUpdateArgs({ serverRoot: '/tmp/l4d2', validate: false });
  assert.deepEqual(args1, ['+force_install_dir', path.resolve('/tmp/l4d2'), '+login', 'anonymous', '+app_update', L4D2_DS_APP_ID, '+quit']);
  const args2 = buildSteamcmdAppUpdateArgs({ serverRoot: '/tmp/l4d2', validate: true });
  assert.deepEqual(args2, ['+force_install_dir', path.resolve('/tmp/l4d2'), '+login', 'anonymous', '+app_update', L4D2_DS_APP_ID, 'validate', '+quit']);
});

test('HTTP server-install: owner-only, password & stopped checks, runs app_update 222860 with optional backup', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-sinst-'));
  const serverRoot = path.join(tmp, 'l4d2');
  const gameDir = path.join(serverRoot, 'left4dead2');
  const dataDir = path.join(tmp, 'data');
  const fakeSteamcmd = path.join(tmp, 'steamcmd.sh');
  let serverRunning = false;
  let runnerCalls = [];

  try {
    await fs.mkdir(path.join(gameDir, 'cfg'), { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(gameDir, 'cfg', 'server.cfg'), 'hostname "CoreTest"\n');
    await fs.writeFile(fakeSteamcmd, '#!/bin/sh\nexit 0\n');
    await fs.writeFile(path.join(dataDir, 'workshop.json'), JSON.stringify({ steamcmdPath: fakeSteamcmd }));

    await fs.writeFile(path.join(tmp, 'config.json'), JSON.stringify({
      server: { root: serverRoot, gameDir, rcon: { host: '127.0.0.1', port: 27015, password: 'rcon' } },
      dataDir,
      stagingDir: path.join(dataDir, 'staging'),
      quiet: true,
    }));
    const config = await loadConfig({ panelRoot: tmp, env: {} });
    const ctx = await buildContext(config, {
      launch: { isRunning: async () => ({ running: serverRunning }), readArgs: async () => ({}) },
      rcon: { exec: async () => '' },
      publicStatus: { getPublic: async () => ({}), getAdmin: async () => ({}), refresh: async () => ({}) },
      serverInstallRunner: async ({ steamcmdPath, serverRoot: root, validate, onLog }) => {
        runnerCalls.push({ steamcmdPath, root, validate });
        onLog('Update state (0x61) downloading, progress: 100.00');
        onLog('Success! App \'222860\' fully installed.');
        return { ok: true, exitCode: 0, errorMessage: '' };
      },
    });
    await ctx.users.setPassword('owner1', 'OwnerPassword#12345');
    await ctx.users.createOperator({ username: 'op1', createdBy: 'owner1' });
    await ctx.users.setPassword('op1', 'OperPassword#123456');

    const server = http.createServer(ctx.app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    async function login(username, password) {
      const init = await request(port, { path: '/api/setup-status' });
      const csrf0 = init.headers['set-cookie']?.find((c) => c.startsWith('l4d2_csrf='))?.split(';')[0].split('=')[1] || '';
      const baseCookie = cookieHeader(init.headers['set-cookie']);
      const res = await request(port, {
        method: 'POST',
        path: '/api/login',
        headers: { 'content-type': 'application/json', cookie: baseCookie, 'x-csrf-token': csrf0 },
        body: JSON.stringify({ username, password }),
      });
      assert.equal(res.status, 200, res.raw);
      return {
        cookie: [baseCookie, cookieHeader(res.headers['set-cookie'])].filter(Boolean).join('; '),
        csrf: (res.json && res.json.csrfToken) || csrf0,
      };
    }

    try {
      const owner = await login('owner1', 'OwnerPassword#12345');
      const op = await login('op1', 'OperPassword#123456');
      const ownerPost = () => ({ 'content-type': 'application/json', cookie: owner.cookie, 'x-csrf-token': owner.csrf });

      // Operator gets 403
      const opSt = await request(port, { path: '/api/server-install/status', headers: { cookie: op.cookie } });
      assert.equal(opSt.status, 403);

      // Owner status sees steamcmd ready
      const st = await request(port, { path: '/api/server-install/status', headers: { cookie: owner.cookie } });
      assert.equal(st.status, 200);
      assert.equal(st.json.steamcmd.exists, true);

      // Running server blocked (409) & bad password blocked (401)
      serverRunning = true;
      const runBlk = await request(port, {
        method: 'POST',
        path: '/api/server-install/start',
        headers: ownerPost(),
        body: JSON.stringify({ validate: true, password: 'OwnerPassword#12345' }),
      });
      assert.equal(runBlk.status, 409);
      serverRunning = false;

      const badPwd = await request(port, {
        method: 'POST',
        path: '/api/server-install/start',
        headers: ownerPost(),
        body: JSON.stringify({ validate: true, password: 'WrongPassword!' }),
      });
      assert.equal(badPwd.status, 401);

      // Start succeeds, runs backup + runner, completes
      const startRes = await request(port, {
        method: 'POST',
        path: '/api/server-install/start',
        headers: ownerPost(),
        body: JSON.stringify({ validate: true, backupFirst: true, password: 'OwnerPassword#12345' }),
      });
      assert.equal(startRes.status, 200, startRes.raw);
      const jobId = startRes.json.job.id;

      let job = null;
      for (let i = 0; i < 30; i += 1) {
        await new Promise((r) => setTimeout(r, 30));
        const jRes = await request(port, { path: `/api/server-install/jobs/${jobId}`, headers: { cookie: owner.cookie } });
        job = jRes.json.job;
        if (job.status !== 'running') break;
      }
      assert.equal(job.status, 'done');
      assert.ok(job.backupId);
      assert.equal(runnerCalls.length, 1);
      assert.equal(runnerCalls[0].validate, true);
      assert.ok(job.logs.some((l) => l.includes('222860')));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
