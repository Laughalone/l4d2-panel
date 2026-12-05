'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const {
  createServerLaunch,
  redactLaunchArgs,
  redactLaunchRecord,
  parseCommandLine,
  renderCommandLine,
} = require('../src/launch');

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

function fakeSpawn(calls) {
  return (exe, args, opts) => {
    const child = new EventEmitter();
    child.pid = 7777;
    child.unref = () => {};
    calls.push({ exe, args, opts });
    process.nextTick(() => child.emit('spawn'));
    return child;
  };
}

async function createPanel(extras = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-launch-owner-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg', 'sourcemod'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  await fs.mkdir(path.join(panel, 'staging'), { recursive: true });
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

  const spawnCalls = [];
  const launch = extras.launch || createServerLaunch({
    paths: config.resolved,
    platform: 'linux',
    spawnImpl: fakeSpawn(spawnCalls),
    isPortOpen: async () => false,
    isProcessRunning: async () => spawnCalls.length > 0,
    verifyPolls: 1,
    verifyDelayMs: 0,
  });

  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    launch,
    ...extras,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  await ctx.users.createOperator({ username: 'op1', createdBy: 'admin' });
  await ctx.users.setPassword('op1', 'operatorpassword123');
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
    ctx,
    port,
    spawnCalls,
    loginOwner: () => loginAs('admin', 'correcthorsebattery'),
    loginOperator: () => loginAs('op1', 'operatorpassword123'),
    async close() {
      ctx.publicStatus.stop();
      ctx.tls.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test('redactLaunchArgs and redactLaunchRecord mask password values only and keep other flags', () => {
  const args = parseCommandLine(
    'srcds.exe -console -game "left4dead2" +rcon_password supersecret +sv_password joinpass -password extraPass +sv_steamgroup 12345 +RCON_PASSWORD=inlineSecret +map "c1m1_hotel" -port 27015',
  );
  const redacted = redactLaunchArgs(args);
  assert.deepEqual(redacted, [
    '-console',
    '-game', 'left4dead2',
    '+rcon_password', '***',
    '+sv_password', '***',
    '-password', '***',
    '+sv_steamgroup', '12345',
    '+RCON_PASSWORD=***',
    '+map', 'c1m1_hotel',
    '-port', '27015',
  ]);
  const record = redactLaunchRecord({ commandLine: renderCommandLine(args), args, port: 27015 });
  assert.equal(record.commandLine.includes('supersecret'), false);
  assert.equal(record.commandLine.includes('joinpass'), false);
  assert.equal(record.commandLine.includes('extraPass'), false);
  assert.equal(record.commandLine.includes('inlineSecret'), false);
  assert.equal(record.commandLine.includes('+sv_steamgroup 12345'), true);
  assert.equal(record.commandLine.includes('+rcon_password ***'), true);
  assert.equal(record.commandLine.includes('+sv_password ***'), true);
  assert.equal(record.commandLine.includes('-password ***'), true);
  assert.equal(record.commandLine.includes('+RCON_PASSWORD=***'), true);

  // Trailing secret flag without a following token does not crash.
  assert.deepEqual(redactLaunchArgs(['-console', '+rcon_password']), ['-console', '+rcon_password']);
});

test('launch parameters and autostart are owner-only, GET redacts passwords for operators, and operator start uses saved config', async () => {
  const env = await createPanel();
  try {
    const owner = await env.loginOwner();
    const op = await env.loginOperator();

    // /api/me exposes canManageLaunch accurately.
    const ownerMe = await request(env.port, { path: '/api/me', headers: owner.getHeaders() });
    assert.equal(ownerMe.status, 200);
    assert.equal(ownerMe.json.canManageLaunch, true);

    const opMe = await request(env.port, { path: '/api/me', headers: op.getHeaders() });
    assert.equal(opMe.status, 200);
    assert.equal(opMe.json.canManageLaunch, false);

    // Owner saves a command line containing passwords and non-secret flags.
    const secretLine = 'srcds.exe -console -game "left4dead2" +map "c1m1_hotel" -port 27015 +rcon_password MyRcon99 +sv_password MyJoin88 -password MyPass77 +sv_steamgroup 998877';
    const ownerSave = await request(env.port, {
      method: 'POST',
      path: '/api/server/launch',
      headers: owner.postHeaders(),
      body: JSON.stringify({ commandLine: secretLine }),
    });
    assert.equal(ownerSave.status, 200);
    assert.equal(ownerSave.json.commandLine, secretLine);

    // Owner saves autostart settings.
    const ownerAuto = await request(env.port, {
      method: 'POST',
      path: '/api/server/autostart',
      headers: owner.postHeaders(),
      body: JSON.stringify({ enabled: false, delaySec: 35 }),
    });
    assert.equal(ownerAuto.status, 200);
    assert.equal(ownerAuto.json.autostart.enabled, false);
    assert.equal(ownerAuto.json.autostart.delaySec, 35);

    // Owner GET /api/server/launch returns raw values.
    const ownerGet = await request(env.port, { path: '/api/server/launch', headers: owner.getHeaders() });
    assert.equal(ownerGet.status, 200);
    assert.equal(ownerGet.json.commandLine.includes('MyRcon99'), true);
    assert.equal(ownerGet.json.commandLine.includes('MyJoin88'), true);
    assert.equal(ownerGet.json.commandLine.includes('MyPass77'), true);
    assert.equal(ownerGet.json.args.includes('MyRcon99'), true);

    // Operator GET /api/server/launch returns redacted password values but keeps steamgroup.
    const opGet = await request(env.port, { path: '/api/server/launch', headers: op.getHeaders() });
    assert.equal(opGet.status, 200);
    assert.equal(opGet.json.commandLine.includes('MyRcon99'), false);
    assert.equal(opGet.json.commandLine.includes('MyJoin88'), false);
    assert.equal(opGet.json.commandLine.includes('MyPass77'), false);
    assert.equal(opGet.json.args.includes('MyRcon99'), false);
    assert.equal(opGet.json.args.includes('MyJoin88'), false);
    assert.equal(opGet.json.args.includes('MyPass77'), false);
    assert.equal(opGet.json.commandLine.includes('+rcon_password ***'), true);
    assert.equal(opGet.json.commandLine.includes('+sv_password ***'), true);
    assert.equal(opGet.json.commandLine.includes('-password ***'), true);
    assert.equal(opGet.json.commandLine.includes('+sv_steamgroup 998877'), true);

    // Operator POST /api/server/launch => 403 FORBIDDEN + launch.denied audit.
    const opSave = await request(env.port, {
      method: 'POST',
      path: '/api/server/launch',
      headers: op.postHeaders(),
      body: JSON.stringify({ commandLine: 'srcds.exe -console -game "left4dead2" +map "c2m1_highway" -port 27015' }),
    });
    assert.equal(opSave.status, 403);
    assert.equal(opSave.json.code, 'FORBIDDEN');

    // Operator POST /api/server/autostart => 403 FORBIDDEN + launch.denied audit.
    const opAuto = await request(env.port, {
      method: 'POST',
      path: '/api/server/autostart',
      headers: op.postHeaders(),
      body: JSON.stringify({ enabled: true, delaySec: 5 }),
    });
    assert.equal(opAuto.status, 403);
    assert.equal(opAuto.json.code, 'FORBIDDEN');

    // Operator POST /api/server/start with a different commandLine => 403 FORBIDDEN + launch.denied audit.
    const opStartOverride = await request(env.port, {
      method: 'POST',
      path: '/api/server/start',
      headers: op.postHeaders(),
      body: JSON.stringify({
        confirm: true,
        commandLine: 'srcds.exe -console -game "left4dead2" +map "c5m1_waterfront" -port 27015',
      }),
    });
    assert.equal(opStartOverride.status, 403);
    assert.equal(opStartOverride.json.code, 'FORBIDDEN');
    assert.equal(env.spawnCalls.length, 0);

    // Operator POST /api/server/start without commandLine => passes guard, starts with saved config, redacts response.
    const opStartOk = await request(env.port, {
      method: 'POST',
      path: '/api/server/start',
      headers: op.postHeaders(),
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(opStartOk.status, 200);
    assert.equal(opStartOk.json.pid, 7777);
    assert.equal(env.spawnCalls.length, 1);
    assert.equal(env.spawnCalls[0].args.includes('MyRcon99'), true, 'real spawn receives saved raw args');
    assert.equal(opStartOk.json.commandLine.includes('MyRcon99'), false, 'response to operator is redacted');
    assert.equal(opStartOk.json.args.includes('MyRcon99'), false);

    // Saved launch.json was not modified by operator.
    const onDisk = await env.ctx.launch.load();
    assert.equal(onDisk.commandLine, secretLine);

    // Audit records launch.denied entries and never leaks secrets.
    const auditRes = await request(env.port, { path: '/api/audit?limit=50', headers: owner.getHeaders() });
    assert.equal(auditRes.status, 200);
    const denied = auditRes.json.entries.filter((e) => e.action === 'launch.denied' && e.user === 'op1');
    assert.equal(denied.length, 3);
    assert.equal(auditRes.raw.includes('MyRcon99'), false, 'audit must not contain rcon_password');
    assert.equal(auditRes.raw.includes('MyJoin88'), false, 'audit must not contain sv_password');
    assert.equal(auditRes.raw.includes('MyPass77'), false, 'audit must not contain password');
  } finally {
    await env.close();
  }
});
