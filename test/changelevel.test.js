'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const {
  PROBE_CMD,
  parseSmChangelevelAvailable,
  isMapNotFound,
  isUnknownCommand,
  createChangelevelService,
  FALLBACK_WARNING,
} = require('../src/changelevel');

const PLUGIN_CMDS = `[SM] Listing commands for: l4d2_changelevel
  [Name]            [Type]   [Help]
  sm_changelevel    admin        L4D2 changelevel method to release all resources
L 12/05/2026 - 19:17:08: rcon from "192.168.8.169:50537": command "sm cmds l4d2_changelevel"
`;

const NO_CMDS = `[SM] No commands found for: l4d2_changelevel
L 12/05/2026 - 19:17:09: rcon from "192.168.8.169:50538": command "sm cmds l4d2_changelevel"
`;

test('parseSmChangelevelAvailable recognizes the live plugin listing and negatives', () => {
  assert.equal(parseSmChangelevelAvailable(PLUGIN_CMDS), true);
  assert.equal(parseSmChangelevelAvailable(PLUGIN_CMDS.replaceAll('\n', '\r\n')), true);
  assert.equal(parseSmChangelevelAvailable(NO_CMDS), false);
  assert.equal(parseSmChangelevelAvailable(''), false);
  assert.equal(parseSmChangelevelAvailable('Unknown command "sm"'), false);
  assert.equal(parseSmChangelevelAvailable('please load sm_changelevel later'), false);
  assert.equal(isMapNotFound('sm_changelevel Unable to find map "c1m1_hotel"'), true);
  assert.equal(isMapNotFound('sm_changelevel Unable to find map ""'), true);
  assert.equal(isMapNotFound('[SM] Changelevel to c1m1_hotel'), false);
  assert.equal(isUnknownCommand('Unknown command "sm_changelevel"'), true);
  assert.equal(isUnknownCommand('[SM] Changelevel to c1m1_hotel'), false);
});

function mockRcon(handler) {
  const calls = [];
  return {
    calls,
    async exec(cmd) {
      calls.push(cmd);
      return handler(cmd, calls);
    },
  };
}

test('changelevel service uses sm_changelevel when the plugin is loaded', async () => {
  const rcon = mockRcon((cmd) => {
    if (cmd === PROBE_CMD) return PLUGIN_CMDS;
    if (cmd === 'sm_changelevel c1m1_hotel') return '[SM] Changelevel to c1m1_hotel\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon });
  const result = await svc.change('c1m1_hotel');
  assert.equal(result.method, 'sm_changelevel');
  assert.equal(result.command, 'sm_changelevel c1m1_hotel');
  assert.equal(result.warning, null);
  assert.match(result.output, /Changelevel to c1m1_hotel/);
  assert.deepEqual(rcon.calls, [PROBE_CMD, 'sm_changelevel c1m1_hotel']);
  assert.equal(svc.status().available, true);
  assert.equal(svc.status().warning, null);
});

test('changelevel service falls back to native changelevel when the plugin is missing', async () => {
  const rcon = mockRcon((cmd) => {
    if (cmd === PROBE_CMD) return NO_CMDS;
    if (cmd === 'changelevel c2m1_highway') return '------ changelevel ------\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon });
  const result = await svc.change('c2m1_highway');
  assert.equal(result.method, 'changelevel');
  assert.equal(result.command, 'changelevel c2m1_highway');
  assert.equal(result.warning, FALLBACK_WARNING);
  assert.deepEqual(rcon.calls, [PROBE_CMD, 'changelevel c2m1_highway']);
  assert.equal(svc.status().available, false);
  assert.equal(svc.status().warning, FALLBACK_WARNING);
});

test('changelevel service caches the probe and re-checks after TTL or failure', async () => {
  let clock = 1_000_000;
  let probes = 0;
  const rcon = mockRcon((cmd) => {
    if (cmd === PROBE_CMD) {
      probes += 1;
      return PLUGIN_CMDS;
    }
    if (cmd.startsWith('sm_changelevel ')) return `[SM] Changelevel to ${cmd.split(' ')[1]}\n`;
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon, ttlMs: 60_000, now: () => clock });
  await svc.change('c1m1_hotel');
  await svc.change('c1m2_streets');
  assert.equal(probes, 1);
  clock += 60_000;
  await svc.change('c1m3_mall');
  assert.equal(probes, 2);
});

test('changelevel service re-probes and falls back when sm_changelevel is unknown', async () => {
  let probes = 0;
  const rcon = mockRcon((cmd) => {
    if (cmd === PROBE_CMD) {
      probes += 1;
      return probes === 1 ? PLUGIN_CMDS : NO_CMDS;
    }
    if (cmd === 'sm_changelevel c3m1_plankcountry') return 'Unknown command "sm_changelevel"\n';
    if (cmd === 'changelevel c3m1_plankcountry') return 'ok\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon, ttlMs: 60_000 });
  const result = await svc.change('c3m1_plankcountry');
  assert.equal(result.method, 'changelevel');
  assert.equal(result.warning, FALLBACK_WARNING);
  assert.deepEqual(rcon.calls, [PROBE_CMD, 'sm_changelevel c3m1_plankcountry', 'changelevel c3m1_plankcountry']);
});

test('changelevel service treats Unable to find map as an error and does not fall back', async () => {
  const rcon = mockRcon((cmd) => {
    if (cmd === PROBE_CMD) return PLUGIN_CMDS;
    if (cmd === 'sm_changelevel missing_map') return 'sm_changelevel Unable to find map "missing_map"\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon });
  await assert.rejects(() => svc.change('missing_map'), (err) => {
    assert.equal(err.code, 'MAP_NOT_FOUND');
    assert.equal(err.status, 400);
    assert.match(err.message, /找不到地圖「missing_map」/);
    return true;
  });
  assert.deepEqual(rcon.calls, [PROBE_CMD, 'sm_changelevel missing_map']);
});

test('changelevel service tries sm_changelevel first when the probe itself fails', async () => {
  const rcon = mockRcon((cmd) => {
    if (cmd === PROBE_CMD) {
      const err = new Error('RCON 連線被拒絕。');
      err.code = 'RCON_CONNECT';
      throw err;
    }
    if (cmd === 'sm_changelevel c1m1_hotel') return '[SM] Changelevel to c1m1_hotel\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon });
  const result = await svc.change('c1m1_hotel');
  assert.equal(result.method, 'sm_changelevel');
  assert.equal(result.warning, null);
});

test('changelevel service re-probes after a plugin command error and falls back if now unavailable', async () => {
  let probes = 0;
  const rcon = mockRcon((cmd) => {
    if (cmd === PROBE_CMD) {
      probes += 1;
      if (probes === 1) return PLUGIN_CMDS;
      return NO_CMDS;
    }
    if (cmd === 'sm_changelevel c1m4_atrium') {
      const err = new Error('RCON 等待回應逾時。');
      err.code = 'RCON_TIMEOUT';
      throw err;
    }
    if (cmd === 'changelevel c1m4_atrium') return 'ok\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon });
  const result = await svc.change('c1m4_atrium');
  assert.equal(result.method, 'changelevel');
  assert.equal(probes, 2);
});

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

async function loginPanel(mockRcon) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-cl-http-'));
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
        rcon: { host: '127.0.0.1', port: 1, password: 'x', autoReadFromServerCfg: false, timeoutMs: 1000 },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
    },
  });
  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    rcon: mockRcon,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);
  const port = server.address().port;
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
  if (login.status !== 200) throw new Error(`login ${login.status}`);
  cookieJar(login, jar);
  const csrf = login.json.csrfToken;
  return {
    root, ctx, server, port, jar, csrf,
    async post(urlPath, body) {
      return request(port, {
        method: 'POST',
        path: urlPath,
        headers: {
          'content-type': 'application/json',
          cookie: cookieHeader(jar),
          'x-csrf-token': csrf,
        },
        body: JSON.stringify(body),
      });
    },
    async get(urlPath) {
      return request(port, {
        path: urlPath,
        headers: { cookie: cookieHeader(jar) },
      });
    },
    async close() {
      if (ctx.publicStatus) ctx.publicStatus.stop();
      if (ctx.tls) ctx.tls.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test('HTTP POST /api/actions/changelevel uses sm_changelevel, records the method, and reports missing maps', async () => {
  const calls = [];
  const mockRcon = {
    async exec(cmd) {
      calls.push(cmd);
      if (cmd === 'maps *') return 'PENDING: (fs) c1m1_hotel.bsp\n';
      if (cmd === PROBE_CMD) return PLUGIN_CMDS;
      if (cmd === 'sm_changelevel c1m1_hotel') return '[SM] Changelevel to c1m1_hotel\n';
      if (cmd === 'sm_changelevel missing_map') return 'sm_changelevel Unable to find map "missing_map"\n';
      throw new Error(`unexpected ${cmd}`);
    },
  };
  const env = await loginPanel(mockRcon);
  try {
    const maps = await env.get('/api/maps');
    assert.equal(maps.status, 200);
    assert.equal(maps.json.changelevel.available, true);
    assert.equal(maps.json.changelevel.method, 'sm_changelevel');
    assert.equal(maps.json.changelevel.warning, null);

    const ok = await env.post('/api/actions/changelevel', { map: 'c1m1_hotel', confirm: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.method, 'sm_changelevel');
    assert.equal(ok.json.warning, null);
    assert.match(ok.json.output, /Changelevel to c1m1_hotel/);

    const missing = await env.post('/api/actions/changelevel', { map: 'missing_map', confirm: true });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.code, 'MAP_NOT_FOUND');
    assert.match(missing.json.error, /找不到地圖「missing_map」/);

    const { entries: list } = await env.ctx.audit.query({ limit: 20 });
    const success = list.find((e) => e.action === 'changelevel' && e.ok);
    const failed = list.find((e) => e.action === 'changelevel' && !e.ok);
    assert.ok(success, 'expected success audit');
    assert.equal(success.detail.method, 'sm_changelevel');
    assert.equal(success.detail.command, 'sm_changelevel c1m1_hotel');
    assert.equal(success.detail.map, 'c1m1_hotel');
    assert.ok(failed, 'expected failure audit');
    assert.equal(failed.detail.error, 'MAP_NOT_FOUND');
    assert.ok(!calls.includes('changelevel c1m1_hotel'));
    assert.ok(!calls.includes('changelevel missing_map'));
  } finally {
    await env.close();
  }
});

test('HTTP POST /api/actions/changelevel falls back and audits native changelevel', async () => {
  const mockRcon = {
    async exec(cmd) {
      if (cmd === 'maps *') return 'PENDING: (fs) c1m1_hotel.bsp\n';
      if (cmd === PROBE_CMD) return NO_CMDS;
      if (cmd === 'changelevel c1m1_hotel') return 'changing\n';
      throw new Error(`unexpected ${cmd}`);
    },
  };
  const env = await loginPanel(mockRcon);
  try {
    const maps = await env.get('/api/maps');
    assert.equal(maps.json.changelevel.available, false);
    assert.equal(maps.json.changelevel.warning, FALLBACK_WARNING);

    const res = await env.post('/api/actions/changelevel', { map: 'c1m1_hotel', confirm: true });
    assert.equal(res.status, 200);
    assert.equal(res.json.method, 'changelevel');
    assert.equal(res.json.warning, FALLBACK_WARNING);

    const { entries: list } = await env.ctx.audit.query({ limit: 20 });
    const success = list.find((e) => e.action === 'changelevel' && e.ok);
    assert.equal(success.detail.method, 'changelevel');
    assert.equal(success.detail.command, 'changelevel c1m1_hotel');
  } finally {
    await env.close();
  }
});
