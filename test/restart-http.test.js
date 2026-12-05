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
const { createServerLaunch } = require('../src/launch');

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
    child.pid = 8000 + calls.length;
    child.unref = () => {};
    calls.push({ exe, args, opts, pid: child.pid });
    process.nextTick(() => child.emit('spawn'));
    return child;
  };
}

async function createPanel() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-restart-http-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg', 'sourcemod'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'disabled'), { recursive: true });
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
        rcon: { host: '127.0.0.1', port: 1, password: 'test-rcon-password', autoReadFromServerCfg: false, timeoutMs: 1000 },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
    },
  });

  const spawnCalls = [];
  const srcds = config.resolved.srcds;
  const proc = { running: false, pid: 2002, quitStops: true };
  const launch = createServerLaunch({
    paths: config.resolved,
    platform: 'linux',
    spawnImpl: (exe, args, opts) => {
      const child = fakeSpawn(spawnCalls)(exe, args, opts);
      proc.running = true;
      return child;
    },
    isPortOpen: async () => proc.running,
    isProcessRunning: async () => proc.running,
    verifyPolls: 1,
    verifyDelayMs: 0,
  });

  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    launch,
    rconExecImpl: async (opts) => {
      const cmd = typeof opts === 'string' ? opts : (opts && opts.command) || '';
      if (String(cmd).trim() === 'quit') {
        if (proc.quitStops) proc.running = false;
        return '';
      }
      return '';
    },
    listProcesses: async () => (proc.running ? [{ pid: proc.pid, exe: srcds }] : []),
    listPortPids: async () => (proc.running ? [proc.pid] : []),
    runtimeWait: async () => {},
    runtimeStopTimeoutMs: 10,
    runtimeForceWaitMs: 5,
    runtimeCrashDelayMs: 5,
    runtimePollIntervalMs: 100000,
    isPortOpen: async () => proc.running,
    isProcessRunning: async () => proc.running,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const created = await ctx.users.createOperator({ username: 'op1', createdBy: 'admin' });
  await ctx.users.changeOwnPassword('op1', created.password, 'operatorpassword123');
  const { server } = await listen(ctx);
  const port = server.address().port;

  async function loginAs(username, password) {
    const jar = {};
    const setup = await request(port, { path: '/api/setup-status' });
    cookieJar(setup, jar);
    const login = await request(port, {
      method: 'POST',
      path: '/api/login',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': jar.l4d2_csrf },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(login.status, 200, login.raw);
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

  async function waitJob(auth) {
    for (let i = 0; i < 40; i += 1) {
      if (ctx.runtime && typeof ctx.runtime.waitForJob === 'function') {
        const job = await ctx.runtime.waitForJob();
        if (job && job.state !== 'running') return job;
      }
      const res = await request(port, { path: '/api/server/restart', headers: auth.getHeaders() });
      if (res.json && res.json.job && res.json.job.state !== 'running') return res.json.job;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('restart job did not finish');
  }

  return {
    root, ctx, port, proc, spawnCalls, srcds,
    loginOwner: () => loginAs('admin', 'correcthorsebattery'),
    loginOperator: () => loginAs('op1', 'operatorpassword123'),
    waitJob,
    async close() {
      if (ctx.runtime) ctx.runtime.stopWatchdog();
      ctx.publicStatus.stop();
      ctx.tls.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test('GET launch exposes watchdog defaults; owner can save crash-restart pref; operator cannot', async () => {
  const env = await createPanel();
  try {
    const owner = await env.loginOwner();
    const op = await env.loginOperator();
    const get = await request(env.port, { path: '/api/server/launch', headers: owner.getHeaders() });
    assert.equal(get.status, 200);
    assert.equal(get.json.autostart.crashRestartEnabled, true);
    assert.ok(get.json.watchdog);
    assert.equal(get.json.watchdog.enabled, true);

    const saved = await request(env.port, {
      method: 'POST',
      path: '/api/server/autostart',
      headers: owner.postHeaders(),
      body: JSON.stringify({ enabled: false, delaySec: 0, crashRestartEnabled: false }),
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.autostart.crashRestartEnabled, false);

    const denied = await request(env.port, {
      method: 'POST',
      path: '/api/server/autostart',
      headers: op.postHeaders(),
      body: JSON.stringify({ enabled: true, delaySec: 5, crashRestartEnabled: true }),
    });
    assert.equal(denied.status, 403);
  } finally {
    await env.close();
  }
});

test('operator can restart a running server; pendingRestart is cleared; audit records forceUsed', async () => {
  const env = await createPanel();
  try {
    const owner = await env.loginOwner();
    const op = await env.loginOperator();
    env.proc.running = true;
    env.proc.quitStops = true;

    await env.ctx.workshop.mapping.set('3001.vpk', {
      publishedfileid: '3001',
      title: 'Test',
      timeUpdated: 1,
      method: 'file_url',
      pendingRestart: true,
    });

    const res = await request(env.port, {
      method: 'POST',
      path: '/api/server/restart',
      headers: op.postHeaders(),
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(res.status, 200, res.raw);
    const job = await env.waitJob(op);
    assert.equal(job.state, 'done');
    assert.equal(job.forceUsed, false);
    assert.equal(env.spawnCalls.length, 1);
    assert.equal(env.ctx.workshop.mapping.get('3001.vpk').pendingRestart, false);

    const audit = await env.ctx.audit.query({ limit: 50 });
    assert.ok(audit.entries.some((e) => e.action === 'server.restart' && e.ok === true && e.user === 'op1' && e.detail.forceUsed === false));
  } finally {
    await env.close();
  }
});

test('restart force-kills when graceful stop fails', async () => {
  const env = await createPanel();
  try {
    const owner = await env.loginOwner();
    env.proc.running = true;
    env.proc.quitStops = false;
    const origKill = env.ctx.killer.killMatching.bind(env.ctx.killer);
    env.ctx.killer.killMatching = async () => {
      env.proc.running = false;
      return { pids: [env.proc.pid], port: 27015, matchedBy: 'PATH' };
    };
    const res = await request(env.port, {
      method: 'POST',
      path: '/api/server/restart',
      headers: owner.postHeaders(),
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(res.status, 200, res.raw);
    const job = await env.waitJob(owner);
    assert.equal(job.state, 'done');
    assert.equal(job.forceUsed, true);
    const audit = await env.ctx.audit.query({ limit: 50 });
    assert.ok(audit.entries.some((e) => e.action === 'server.restart' && e.detail.forceUsed === true));
    void origKill;
  } finally {
    await env.close();
  }
});
