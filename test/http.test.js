'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');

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

test('https login, cookies, csrf, lockout, and headers', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-http-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  await fs.writeFile(path.join(game, 'cfg', 'server.cfg'), 'hostname "x"\n');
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
        rcon: {
          host: '127.0.0.1',
          port: 1,
          password: 'panel-test',
          autoReadFromServerCfg: false,
          timeoutMs: 1000,
        },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
    },
  });
  const ctx = await buildContext(config, { publicDir: path.join(__dirname, '..', 'public') });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);
  const port = server.address().port;
  const jar = {};
  try {
    const home = await request(port, { path: '/' });
    assert.equal(home.status, 200);
    assert.match(home.headers['content-security-policy'], /default-src 'self'/);
    assert.equal(home.headers['x-frame-options'], 'DENY');
    assert.equal(home.headers['x-content-type-options'], 'nosniff');
    assert.match(home.headers['strict-transport-security'], /max-age=/);
    assert.equal(home.headers['referrer-policy'], 'no-referrer');

    const setup = await request(port, { path: '/api/setup-status' });
    cookieJar(setup, jar);
    assert.equal(setup.json.needsPasswordSetup, false);
    assert.ok(jar.l4d2_csrf);

    const badOrigin = await request(port, {
      method: 'POST',
      path: '/api/login',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example',
        cookie: cookieHeader(jar),
        'x-csrf-token': jar.l4d2_csrf,
      },
      body: JSON.stringify({ username: 'admin', password: 'nope-nope-nope' }),
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.code, 'ORIGIN');

    const unauth = await request(port, { path: '/api/status' });
    assert.equal(unauth.status, 401);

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
    const setCookieRaw = login.headers['set-cookie'] || [];
    const setCookie = (Array.isArray(setCookieRaw) ? setCookieRaw : [setCookieRaw]).join('\n');
    assert.match(setCookie, /l4d2_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Strict/);
    const csrf = login.json.csrfToken;

    const noCsrf = await request(port, {
      method: 'POST',
      path: '/api/rcon',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar) },
      body: JSON.stringify({ command: 'quit' }),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.code, 'CSRF');
    const denied = await request(port, {
      method: 'POST',
      path: '/api/rcon',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({ command: 'quit' }),
    });
    assert.equal(denied.status, 400);
    assert.equal(denied.json.code, 'RCON_DENIED');

    const escaped = await request(port, {
      method: 'POST',
      path: '/api/files/save',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({ root: 'game', path: '../secret.txt', text: 'pwn', newline: 'lf', baseMtime: null }),
    });
    assert.equal(escaped.status, 400);
    assert.equal(escaped.json.code, 'PATH_ESCAPE');
    assert.equal(await fs.readFile(path.join(root, 'secret.txt'), 'utf8'), 'SECRET');

    for (let i = 0; i < 4; i += 1) {
      const fail = await request(port, {
        method: 'POST',
        path: '/api/login',
        headers: {
          'content-type': 'application/json',
          cookie: cookieHeader(jar),
          'x-csrf-token': jar.l4d2_csrf,
        },
        body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
      });
      assert.equal(fail.status, 401);
    }
    const fifth = await request(port, {
      method: 'POST',
      path: '/api/login',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': jar.l4d2_csrf,
      },
      body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
    });
    assert.equal(fifth.status, 429);
    const locked = await request(port, {
      method: 'POST',
      path: '/api/login',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': jar.l4d2_csrf,
      },
      body: JSON.stringify({ username: 'admin', password: 'correcthorsebattery' }),
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.code, 'LOCKED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function setupPublicTestServer(extras = {}, configOverrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-public-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  await fs.writeFile(path.join(game, 'cfg', 'server.cfg'), 'hostname "x"\n');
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
          host: '192.168.8.169',
          port: 27015,
          password: 'super-secret-rcon-pass',
          autoReadFromServerCfg: false,
          timeoutMs: 1000,
        },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
      ...configOverrides,
    },
  });
  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    geoip: false,
    ...extras,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);
  return {
    root,
    ctx,
    server,
    port: server.address().port,
    async close() {
      ctx.publicStatus.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test('public status is unauthenticated, cached, privacy-filtered, and admin endpoints stay 401', async () => {
  let rconCalls = 0;
  let mode = 'online';
  let holdFirst = null;
  const realisticStatus = [
    'hostname: 台灣合作服 #1',
    'version : 2.2.3.8 9247 secure  (unknown)',
    'udp/ip  : 192.168.8.169:27015 [ public 9.8.7.6:27015 ]',
    'map     : c2m1_highway at: 0 x, 0 y, 0 z',
    'players : 2 humans, 1 bots (8 max) (not hibernating)',
    '# userid name uniqueid connected ping loss state rate adr',
    '#  2 1 "玩家 一號" STEAM_1:0:12345 01:23 45 0 active 30000 1.2.3.4:27005',
    '#  5 "Second" [U:1:54321] 10:05 32 1 active 5.6.7.8:27005',
    '#  9 "Coach" BOT active',
    '#end',
  ].join('\r\n');

  const mockRcon = {
    async exec(cmd) {
      assert.equal(cmd, 'status');
      rconCalls += 1;
      if (holdFirst) {
        await holdFirst;
      }
      if (mode === 'offline') {
        throw new Error('connect ECONNREFUSED 192.168.8.169:27015 (super-secret-rcon-pass)');
      }
      return realisticStatus;
    },
  };

  const mockGeoip = {
    async enrichPlayers(players) {
      const m = new Map();
      for (const pl of players || []) {
        if (pl.adr === '1.2.3.4:27005') m.set(pl.adr, { countryCode: 'TW', countryName: '台灣' });
        if (pl.adr === '5.6.7.8:27005') m.set(pl.adr, { countryCode: 'JP', countryName: '日本' });
      }
      return m;
    },
    async getFlagSvg(code) {
      if (code === 'TW') return Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
      return null;
    },
  };
  const env = await setupPublicTestServer({ rcon: mockRcon, geoip: mockGeoip });
  try {
    // 1. Before any background poll completes, returns neutral checking state without calling RCON.
    const initial = await request(env.port, { path: '/api/public/status' });
    assert.equal(initial.status, 200);
    assert.equal(rconCalls, 0);
    assert.equal(typeof initial.json.serverNow, 'number');
    assert.deepEqual(initial.json, {
      ok: true,
      online: null,
      hostname: '',
      map: '',
      mapInfo: null,
      players: null,
      maxPlayers: null,
      list: [],
      updatedAt: null,
      nextUpdateAt: null,
      serverNow: initial.json.serverNow,
    });

    // 2. Concurrent polls do not overlap (only 1 RCON call).
    let releaseHold;
    holdFirst = new Promise((resolve) => { releaseHold = resolve; });
    const p1 = env.ctx.publicStatus.poll();
    const p2 = env.ctx.publicStatus.poll();
    releaseHold();
    await Promise.all([p1, p2]);
    holdFirst = null;
    assert.equal(rconCalls, 1);

    // 3. Repeated public requests read cache and make no extra RCON calls.
    const r1 = await request(env.port, { path: '/api/public/status' });
    const r2 = await request(env.port, { path: '/api/public/status' });
    const r3 = await request(env.port, { path: '/api/public/status' });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(rconCalls, 1);

    // 4. Privacy & exact allowlisted shape check (bots excluded, human players only, no bot flag or uniqueid).
    const data = r1.json;
    assert.deepEqual(
      Object.keys(data).sort(),
      ['hostname', 'list', 'map', 'mapInfo', 'maxPlayers', 'nextUpdateAt', 'ok', 'online', 'players', 'serverNow', 'updatedAt'],
    );
    assert.equal(data.ok, true);
    assert.equal(data.online, true);
    assert.equal(data.hostname, '台灣合作服 #1');
    assert.equal(data.map, 'c2m1_highway');
    assert.equal(data.players, 2);
    assert.equal(data.maxPlayers, 8);
    assert.equal(typeof data.updatedAt, 'number');
    assert.equal(data.nextUpdateAt, null);
    assert.equal(typeof data.serverNow, 'number');
    assert.deepEqual(data.list, [
      { name: '玩家 一號', countryCode: 'TW', countryName: '台灣', ping: '45', connected: '01:23' },
      { name: 'Second', countryCode: 'JP', countryName: '日本', ping: '32', connected: '10:05' },
    ]);
    for (const item of data.list) {
      assert.deepEqual(Object.keys(item).sort(), ['connected', 'countryCode', 'countryName', 'name', 'ping']);
    }
    const flagOk = await request(env.port, { path: '/api/public/flag/TW' });
    assert.equal(flagOk.status, 200);
    assert.match(flagOk.raw, /<svg/);
    const flagBad = await request(env.port, { path: '/api/public/flag/INVALID' });
    assert.equal(flagBad.status, 400);

    const rawJson = r1.raw;
    for (const forbidden of [
      'STEAM_1:0:12345',
      '[U:1:54321]',
      '1.2.3.4:27005',
      '5.6.7.8:27005',
      '192.168.8.169',
      '9.8.7.6',
      '27015',
      'super-secret-rcon-pass',
      'uniqueid',
      'steamid',
      'adr',
      'userid',
      'version',
      '"raw"',
      '"bot"',
      'Coach',
      'BOT',
    ]) {
      assert.equal(rawJson.includes(forbidden), false, `public response must not contain ${forbidden}`);
    }

    // Admin status still includes bots (Coach / bots count) from the same snapshot.
    const adminJar = {};
    const adminSetup = await request(env.port, { path: '/api/setup-status' });
    cookieJar(adminSetup, adminJar);
    const adminLogin = await request(env.port, {
      method: 'POST',
      path: '/api/login',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(adminJar),
        'x-csrf-token': adminJar.l4d2_csrf,
      },
      body: JSON.stringify({ username: 'admin', password: 'correcthorsebattery' }),
    });
    assert.equal(adminLogin.status, 200);
    cookieJar(adminLogin, adminJar);
    const adminOnline = await request(env.port, {
      path: '/api/status',
      headers: { cookie: cookieHeader(adminJar) },
    });
    assert.equal(adminOnline.status, 200);
    assert.equal(rconCalls, 1);
    assert.equal(adminOnline.json.humans, 2);
    assert.equal(adminOnline.json.bots, 1);
    assert.equal(adminOnline.json.players.length, 3);
    assert.equal(adminOnline.json.players[2].name, 'Coach');
    assert.equal(adminOnline.json.players[2].uniqueid, 'BOT');

    // 5. RCON failure => offline response without error details or host/port.
    mode = 'offline';
    await env.ctx.publicStatus.poll();
    assert.equal(rconCalls, 2);
    const offline = await request(env.port, { path: '/api/public/status' });
    assert.equal(offline.status, 200);
    assert.equal(rconCalls, 2);
    assert.deepEqual(
      Object.keys(offline.json).sort(),
      ['hostname', 'list', 'map', 'mapInfo', 'maxPlayers', 'nextUpdateAt', 'ok', 'online', 'players', 'serverNow', 'updatedAt'],
    );
    assert.equal(offline.json.ok, true);
    assert.equal(offline.json.online, false);
    assert.equal(offline.json.hostname, '');
    assert.equal(offline.json.map, '');
    assert.equal(offline.json.players, null);
    assert.equal(offline.json.maxPlayers, null);
    assert.deepEqual(offline.json.list, []);
    assert.equal(typeof offline.json.updatedAt, 'number');
    assert.equal(typeof offline.json.serverNow, 'number');
    assert.equal(offline.raw.includes('ECONNREFUSED'), false);
    assert.equal(offline.raw.includes('192.168.8.169'), false);
    assert.equal(offline.raw.includes('27015'), false);
    assert.equal(offline.raw.includes('super-secret-rcon-pass'), false);
    assert.equal('error' in offline.json, false);

    // 6. Admin endpoints still require a session (401).
    for (const adminPath of ['/api/status', '/api/logs', '/api/tls', '/api/me', '/api/plugins', '/api/update', '/api/audit']) {
      const res = await request(env.port, { path: adminPath });
      assert.equal(res.status, 401, `${adminPath} should return 401 without auth`);
    }
    const refreshNoAuth = await request(env.port, { method: 'POST', path: '/api/status/refresh' });
    assert.equal(refreshNoAuth.status, 401);
  } finally {
    await env.close();
  }
});

test('public status rate limit returns 429 without blocking admin or login', async () => {
  const mockRcon = {
    async exec() {
      return 'hostname: RateTest\nmap     : c1m1_hotel\nplayers : 0 humans, 0 bots (8 max)\n';
    },
  };
  const env = await setupPublicTestServer({
    rcon: mockRcon,
    publicRateLimit: { maxRequests: 3, windowMs: 60000 },
  });
  try {
    await env.ctx.publicStatus.poll();
    for (let i = 0; i < 3; i += 1) {
      const ok = await request(env.port, { path: '/api/public/status' });
      assert.equal(ok.status, 200);
    }
    const limited = await request(env.port, { path: '/api/public/status' });
    assert.equal(limited.status, 429);
    assert.equal(limited.json.ok, false);
    assert.equal(limited.json.code, 'RATE_LIMITED');
    assert.match(limited.json.error, /頻繁/);
    assert.ok(Number(limited.headers['retry-after']) >= 1);

    // Rate limit on /api/public/status must not affect login or admin APIs.
    const jar = {};
    const setup = await request(env.port, { path: '/api/setup-status' });
    assert.equal(setup.status, 200);
    cookieJar(setup, jar);
    const login = await request(env.port, {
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
    const adminStatus = await request(env.port, {
      path: '/api/status',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(adminStatus.status, 200);
    assert.equal(adminStatus.json.online, true);
  } finally {
    await env.close();
  }
});

test('admin status reads shared cache, exposes schedule timing, and POST /api/status/refresh enforces auth, csrf, rate limit, and schedule reset', async () => {
  let currentTime = 1_700_000_000_000;
  let rconCalls = 0;
  let currentMap = 'c2m1_highway';
  let holdPoll = null;
  const scheduled = new Map();
  let nextTimerId = 1;

  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId;
    nextTimerId += 1;
    const handle = { id, fn, delay, cleared: false, unref() {} };
    scheduled.set(id, handle);
    return handle;
  };
  const fakeClearTimeout = (handle) => {
    if (handle && scheduled.has(handle.id)) {
      handle.cleared = true;
      scheduled.delete(handle.id);
    }
  };

  const mockRcon = {
    async exec(cmd) {
      assert.equal(cmd, 'status');
      rconCalls += 1;
      if (holdPoll) await holdPoll;
      return [
        'hostname: Schedule Test',
        `map     : ${currentMap} at: 0 x, 0 y, 0 z`,
        'players : 1 humans, 1 bots (8 max)',
        '# userid name uniqueid connected ping loss state rate adr',
        '#  2 "AdminOne" STEAM_1:0:999 05:00 20 0 active 30000 10.0.0.2:27005',
        '#  3 "Ellis" BOT active',
        '#end',
      ].join('\r\n');
    },
  };

  const env = await setupPublicTestServer(
    {
      rcon: mockRcon,
      publicStatusNow: () => currentTime,
      publicStatusSetTimeout: fakeSetTimeout,
      publicStatusClearTimeout: fakeClearTimeout,
    },
    { status: { pollSeconds: 10 } },
  );

  try {
    // Login as admin.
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
      body: JSON.stringify({ username: 'admin', password: 'correcthorsebattery' }),
    });
    assert.equal(login.status, 200);
    cookieJar(login, jar);
    const csrf = login.json.csrfToken;

    // 1. Before start/poll, admin GET /api/status returns checking without calling RCON.
    const checkingAdmin = await request(env.port, {
      path: '/api/status',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(checkingAdmin.status, 200);
    assert.equal(rconCalls, 0);
    assert.equal(checkingAdmin.json.online, null);
    assert.equal(checkingAdmin.json.checking, true);
    assert.equal(checkingAdmin.json.updatedAt, null);
    assert.equal(checkingAdmin.json.nextUpdateAt, null);
    assert.equal(checkingAdmin.json.serverNow, currentTime);

    // 2. Unauthenticated POST /api/status/refresh => 401; missing CSRF => 403.
    const unauthRefresh = await request(env.port, {
      method: 'POST',
      path: '/api/status/refresh',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthRefresh.status, 401);

    const noCsrfRefresh = await request(env.port, {
      method: 'POST',
      path: '/api/status/refresh',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar) },
      body: '{}',
    });
    assert.equal(noCsrfRefresh.status, 403);
    assert.equal(noCsrfRefresh.json.code, 'CSRF');
    assert.equal(rconCalls, 0);

    // 3. Start server polling (10s interval) -> runs initial poll and schedules nextUpdateAt = now + 10000.
    env.ctx.publicStatus.start();
    // Wait for the initial microtask poll to complete.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(rconCalls, 1);
    assert.equal(scheduled.size, 1);
    const firstTimer = [...scheduled.values()][0];
    assert.equal(firstTimer.delay, 10000);

    // 4. Admin GET /api/status and public GET /api/public/status read cache without extra RCON calls.
    currentTime += 3000;
    const admin1 = await request(env.port, {
      path: '/api/status',
      headers: { cookie: cookieHeader(jar) },
    });
    const pub1 = await request(env.port, { path: '/api/public/status' });
    assert.equal(rconCalls, 1);
    assert.equal(admin1.status, 200);
    assert.equal(admin1.json.online, true);
    assert.equal(admin1.json.hostname, 'Schedule Test');
    assert.equal(admin1.json.map, 'c2m1_highway');
    assert.equal(admin1.json.humans, 1);
    assert.equal(admin1.json.bots, 1);
    assert.equal(admin1.json.maxPlayers, 8);
    assert.equal(admin1.json.players.length, 2);
    assert.equal(admin1.json.players[0].uniqueid, 'STEAM_1:0:999');
    assert.equal(admin1.json.players[1].name, 'Ellis');
    assert.equal(admin1.json.players[1].uniqueid, 'BOT');
    assert.ok(admin1.json.raw.includes('Schedule Test'));
    assert.equal(admin1.json.updatedAt, 1_700_000_000_000);
    assert.equal(admin1.json.nextUpdateAt, 1_700_000_010_000);
    assert.equal(admin1.json.serverNow, 1_700_000_003_000);

    assert.equal(pub1.status, 200);
    assert.deepEqual(pub1.json.list, [
      { name: 'AdminOne', countryCode: '', countryName: '', ping: '20', connected: '05:00' },
    ]);
    assert.equal(pub1.json.updatedAt, 1_700_000_000_000);
    assert.equal(pub1.json.nextUpdateAt, 1_700_000_010_000);
    assert.equal(pub1.json.serverNow, 1_700_000_003_000);

    // 5. Forced refresh triggers exactly one extra RCON call, updates shared cache, and resets nextUpdateAt.
    currentTime += 1000; // 1_700_000_004_000
    currentMap = 'c2m2_fairgrounds';
    const forced1 = await request(env.port, {
      method: 'POST',
      path: '/api/status/refresh',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': csrf,
      },
      body: '{}',
    });
    assert.equal(forced1.status, 200);
    assert.equal(rconCalls, 2);
    assert.equal(forced1.json.refreshed, true);
    assert.equal(forced1.json.map, 'c2m2_fairgrounds');
    assert.equal(forced1.json.updatedAt, 1_700_000_004_000);
    assert.equal(forced1.json.nextUpdateAt, 1_700_000_014_000);
    assert.equal(forced1.json.serverNow, 1_700_000_004_000);
    assert.equal(firstTimer.cleared, true, 'previous background timer must be cleared on forced refresh');
    assert.equal(scheduled.size, 1);

    // Public endpoint immediately sees the updated map and new schedule without calling RCON.
    const pubAfterForce = await request(env.port, { path: '/api/public/status' });
    assert.equal(rconCalls, 2);
    assert.equal(pubAfterForce.json.map, 'c2m2_fairgrounds');
    assert.equal(pubAfterForce.json.updatedAt, 1_700_000_004_000);
    assert.equal(pubAfterForce.json.nextUpdateAt, 1_700_000_014_000);

    // 6. Second forced refresh within 2s does NOT issue another RCON call and returns refreshed: false.
    currentTime += 1500; // 1_700_000_005_500 (< 2000ms since 004_000)
    currentMap = 'c2m3_coaster';
    const forcedTooSoon = await request(env.port, {
      method: 'POST',
      path: '/api/status/refresh',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': csrf,
      },
      body: '{}',
    });
    assert.equal(forcedTooSoon.status, 200);
    assert.equal(rconCalls, 2);
    assert.equal(forcedTooSoon.json.refreshed, false);
    assert.equal(forcedTooSoon.json.map, 'c2m2_fairgrounds');
    assert.equal(forcedTooSoon.json.updatedAt, 1_700_000_004_000);
    assert.equal(forcedTooSoon.json.nextUpdateAt, 1_700_000_014_000);
    assert.equal(forcedTooSoon.json.serverNow, 1_700_000_005_500);

    // 7. After >= 2s, forced refresh works again; concurrent in-flight poll is joined without extra RCON.
    currentTime += 500; // 1_700_000_006_000 (2000ms since 004_000)
    let releaseHold;
    holdPoll = new Promise((resolve) => { releaseHold = resolve; });
    const reqA = request(env.port, {
      method: 'POST',
      path: '/api/status/refresh',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': csrf,
      },
      body: '{}',
    });
    const reqB = request(env.port, {
      method: 'POST',
      path: '/api/status/refresh',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': csrf,
      },
      body: '{}',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseHold();
    const [resA, resB] = await Promise.all([reqA, reqB]);
    holdPoll = null;
    assert.equal(rconCalls, 3, 'concurrent forced refresh should join the in-flight poll');
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    assert.equal(resA.json.map, 'c2m3_coaster');
    assert.equal(resB.json.map, 'c2m3_coaster');
    assert.equal(resA.json.nextUpdateAt, 1_700_000_016_000);
  } finally {
    await env.close();
  }
});

test('POST /api/players/kick and /ban enforce auth/csrf/confirm, prefer SourceMod, fallback to vanilla, audit without player IP, and launch API uses commandLine', async () => {
  const executed = [];
  let statusPlayers = [
    '#  2 1 "玩家 一號" STEAM_1:0:12345 01:23 45 0 active 30000 1.2.3.4:27005',
    '#  5 "Second" [U:1:54321] 10:05 32 1 active 5.6.7.8:27005',
    '#  9 "Coach" BOT active',
  ];
  let nowMs = 1_700_000_000_000;
  const mockRcon = {
    async exec(cmd) {
      executed.push(cmd);
      if (cmd === 'status') {
        return [
          'hostname: 測試伺服器',
          'map     : c2m1_highway',
          `players : ${statusPlayers.filter((l) => !l.includes('BOT')).length} humans, 1 bots (8 max)`,
          '# userid name uniqueid connected ping loss state rate adr',
          ...statusPlayers,
          '#end',
        ].join('\r\n');
      }
      if (cmd.startsWith('sm_kick #2') || cmd.startsWith('kickid 2')) {
        statusPlayers = statusPlayers.filter((l) => !l.startsWith('#  2 '));
        return '[SM] Kicked 玩家 一號';
      }
      if (cmd.startsWith('sm_ban #5') || cmd.startsWith('banid ')) {
        statusPlayers = statusPlayers.filter((l) => !l.startsWith('#  5 '));
        return '[SM] Banned Second';
      }
      return 'OK';
    },
  };

  const env = await setupPublicTestServer({
    rcon: mockRcon,
    publicStatusNow: () => nowMs,
    publicStatusMinForcedMs: 0,
  });

  try {
    // Enable SourceMod basecommands.smx and basebans.smx on disk.
    const pluginsDir = env.ctx.paths.plugins;
    await fs.writeFile(path.join(pluginsDir, 'basecommands.smx'), 'smx');
    await fs.writeFile(path.join(pluginsDir, 'basebans.smx'), 'smx');
    await env.ctx.publicStatus.poll();

    // Public status must still exclude userid, uniqueid, adr.
    const pub = await request(env.port, { path: '/api/public/status' });
    assert.equal(pub.status, 200);
    assert.equal(pub.raw.includes('userid'), false);
    assert.equal(pub.raw.includes('STEAM_1:0:12345'), false);
    assert.equal(pub.raw.includes('1.2.3.4'), false);

    // 1. Unauthenticated => 401.
    assert.equal((await request(env.port, {
      method: 'POST',
      path: '/api/players/kick',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userid: 2, confirm: true }),
    })).status, 401);
    assert.equal((await request(env.port, {
      method: 'POST',
      path: '/api/players/ban',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userid: 5, minutes: 1440, confirm: true }),
    })).status, 401);

    // Login as admin (owner).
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
      body: JSON.stringify({ username: 'admin', password: 'correcthorsebattery' }),
    });
    assert.equal(login.status, 200);
    cookieJar(login, jar);
    const csrf = login.json.csrfToken;

    // 2. Missing CSRF => 403.
    const noCsrf = await request(env.port, {
      method: 'POST',
      path: '/api/players/kick',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar) },
      body: JSON.stringify({ userid: 2, confirm: true }),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.code, 'CSRF');

    // 3. Missing confirm => 400.
    const noConfirm = await request(env.port, {
      method: 'POST',
      path: '/api/players/kick',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf },
      body: JSON.stringify({ userid: 2 }),
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.json.code, 'CONFIRM');

    // 4. Bot and missing player and invalid reason rejected.
    const kickBot = await request(env.port, {
      method: 'POST',
      path: '/api/players/kick',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf },
      body: JSON.stringify({ userid: 9, reason: 'bot', confirm: true }),
    });
    assert.equal(kickBot.status, 400);
    assert.equal(kickBot.json.code, 'PLAYER_BOT');

    const kickMissing = await request(env.port, {
      method: 'POST',
      path: '/api/players/kick',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf },
      body: JSON.stringify({ userid: 99, confirm: true }),
    });
    assert.equal(kickMissing.status, 404);
    assert.equal(kickMissing.json.code, 'PLAYER_NOT_FOUND');

    const kickBadReason = await request(env.port, {
      method: 'POST',
      path: '/api/players/kick',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf },
      body: JSON.stringify({ userid: 2, reason: 'bad; quit', confirm: true }),
    });
    assert.equal(kickBadReason.status, 400);
    assert.equal(kickBadReason.json.code, 'PLAYER_REASON');

    // 5. Successful SourceMod kick: executes sm_kick #2 "掛機", forces refresh, returns updated status, audits without IP.
    executed.length = 0;
    nowMs += 5000;
    const kicked = await request(env.port, {
      method: 'POST',
      path: '/api/players/kick',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf },
      body: JSON.stringify({ userid: 2, reason: '掛機', confirm: true }),
    });
    assert.equal(kicked.status, 200);
    assert.equal(kicked.json.ok, true);
    assert.equal(kicked.json.method, 'sourcemod');
    assert.equal(kicked.json.target, '玩家 一號');
    assert.equal(kicked.json.userid, 2);
    assert.deepEqual(executed, ['sm_kick #2 "掛機"', 'status']);
    assert.equal(kicked.json.status.players.some((p) => p.userid === 2), false);

    // 6. Successful SourceMod ban with operator account too.
    await env.ctx.users.createOperator({ username: 'mod1', createdBy: 'admin' });
    await env.ctx.users.setPassword('mod1', 'operatorpassword123');
    const modJar = {};
    const modSetup = await request(env.port, { path: '/api/setup-status' });
    cookieJar(modSetup, modJar);
    const modLogin = await request(env.port, {
      method: 'POST',
      path: '/api/login',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(modJar),
        'x-csrf-token': modJar.l4d2_csrf,
      },
      body: JSON.stringify({ username: 'mod1', password: 'operatorpassword123' }),
    });
    assert.equal(modLogin.status, 200);
    cookieJar(modLogin, modJar);
    const modCsrf = modLogin.json.csrfToken;

    executed.length = 0;
    nowMs += 5000;
    const banned = await request(env.port, {
      method: 'POST',
      path: '/api/players/ban',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(modJar), 'x-csrf-token': modCsrf },
      body: JSON.stringify({ userid: 5, minutes: 1440, reason: '惡意傷害', confirm: true }),
    });
    assert.equal(banned.status, 200);
    assert.equal(banned.json.method, 'sourcemod');
    assert.equal(banned.json.minutes, 1440);
    assert.deepEqual(executed, ['sm_ban #5 1440 "惡意傷害"', 'status']);

    // 7. Vanilla fallback when .smx are removed from plugins/ (even if moved to disabled/).
    await fs.rename(path.join(pluginsDir, 'basecommands.smx'), path.join(pluginsDir, 'disabled', 'basecommands.smx'));
    await fs.rename(path.join(pluginsDir, 'basebans.smx'), path.join(pluginsDir, 'disabled', 'basebans.smx'));
    statusPlayers = [
      '#  2 1 "玩家 一號" STEAM_1:0:12345 01:23 45 0 active 30000 1.2.3.4:27005',
      '#  5 "Second" [U:1:54321] 10:05 32 1 active 5.6.7.8:27005',
    ];
    await env.ctx.publicStatus.poll();

    executed.length = 0;
    nowMs += 5000;
    const vanillaKick = await request(env.port, {
      method: 'POST',
      path: '/api/players/kick',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf },
      body: JSON.stringify({ userid: 2, reason: '', confirm: true }),
    });
    assert.equal(vanillaKick.status, 200);
    assert.equal(vanillaKick.json.method, 'vanilla');
    assert.deepEqual(executed, ['kickid 2', 'status']);

    executed.length = 0;
    nowMs += 5000;
    const vanillaBan = await request(env.port, {
      method: 'POST',
      path: '/api/players/ban',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf },
      body: JSON.stringify({ userid: 5, minutes: 0, reason: '', confirm: true }),
    });
    assert.equal(vanillaBan.status, 200);
    assert.equal(vanillaBan.json.method, 'vanilla');
    assert.deepEqual(executed, ['banid 0 5', 'writeid', 'status']);

    // 8. Verify audit log entries and that player IPs were never written.
    const auditRes = await request(env.port, {
      path: '/api/audit?limit=50',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.raw.includes('1.2.3.4'), false, 'audit must never log player IP');
    assert.equal(auditRes.raw.includes('5.6.7.8'), false, 'audit must never log player IP');
    const kickOk = auditRes.json.entries.find((e) => e.action === 'player.kick' && e.ok && e.detail.reason === '掛機');
    assert.ok(kickOk);
    assert.equal(kickOk.user, 'admin');
    assert.equal(kickOk.detail.target, '玩家 一號');
    assert.equal(kickOk.detail.userid, 2);
    assert.equal(kickOk.detail.uniqueid, 'STEAM_1:0:12345');

    const banOk = auditRes.json.entries.find((e) => e.action === 'player.ban' && e.ok && e.user === 'mod1');
    assert.ok(banOk);
    assert.equal(banOk.detail.target, 'Second');
    assert.equal(banOk.detail.minutes, 1440);
    assert.equal(banOk.detail.uniqueid, '[U:1:54321]');

    const failBot = auditRes.json.entries.find((e) => e.action === 'player.kick' && !e.ok && e.detail.code === 'PLAYER_BOT');
    assert.ok(failBot);

    // 9. Launch HTTP GET/POST with single commandLine.
    const launchGet = await request(env.port, {
      path: '/api/server/launch',
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(launchGet.status, 200);
    assert.match(launchGet.json.commandLine, /^srcds\.exe -console /);
    assert.equal(launchGet.json.port, 27015);
    assert.ok(Array.isArray(launchGet.json.args));

    const customLine = '-console -game left4dead2 +map c1m1_hotel -port 27019 +exec server.cfg';
    const launchSave = await request(env.port, {
      method: 'POST',
      path: '/api/server/launch',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf },
      body: JSON.stringify({ commandLine: customLine }),
    });
    assert.equal(launchSave.status, 200);
    assert.equal(launchSave.json.port, 27019);
    assert.equal(launchSave.json.commandLine, 'srcds.exe -console -game "left4dead2" +map "c1m1_hotel" -port 27019 +exec server.cfg');
  } finally {
    await env.close();
  }
});

test('POST /api/rcon accepts all five overview quick commands, rejects quit, and removed /actions/plugins-* routes return 404', async () => {
  const executed = [];
  const env = await setupPublicTestServer({
    rconExecImpl: async ({ command }) => {
      executed.push(command);
      return `OUT: ${command}`;
    },
  });
  try {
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
      body: JSON.stringify({ username: 'admin', password: 'correcthorsebattery' }),
    });
    assert.equal(login.status, 200);
    cookieJar(login, jar);
    const csrf = login.json.csrfToken;
    const postHeaders = {
      'content-type': 'application/json',
      cookie: cookieHeader(jar),
      'x-csrf-token': csrf,
    };

    const quickCommands = [
      'sm plugins list',
      'sm version',
      'meta version',
      'meta list',
      'sm exts list',
    ];
    for (const command of quickCommands) {
      const res = await request(env.port, {
        method: 'POST',
        path: '/api/rcon',
        headers: postHeaders,
        body: JSON.stringify({ command }),
      });
      assert.equal(res.status, 200, `expected 200 for ${command}`);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.output, `OUT: ${command}`);
    }
    assert.deepEqual(executed, quickCommands);

    const quitRes = await request(env.port, {
      method: 'POST',
      path: '/api/rcon',
      headers: postHeaders,
      body: JSON.stringify({ command: 'quit' }),
    });
    assert.equal(quitRes.status, 400);
    assert.equal(quitRes.json.code, 'RCON_DENIED');
    assert.deepEqual(executed, quickCommands);

    for (const removedPath of ['/api/actions/plugins-list', '/api/actions/plugins-refresh', '/api/actions/plugins-reload']) {
      const res = await request(env.port, {
        method: 'POST',
        path: removedPath,
        headers: postHeaders,
        body: JSON.stringify({ name: 'test.smx' }),
      });
      assert.equal(res.status, 404, `expected 404 for removed route ${removedPath}`);
    }
  } finally {
    await env.close();
  }
});
