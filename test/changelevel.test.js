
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
  PLUGINS_LIST_CMD,
  parseSmChangelevelAvailable,
  parsePluginsList,
  isMapNotFound,
  isUnknownCommand,
  buildChangelevelNotes,
  createChangelevelService,
  FALLBACK_WARNING,
  CHANGELEVEL_MISSING_WARNING,
  FIX_MISSING_NOTE,
  BOTH_OK_NOTE,
  CHANGELEVEL_PLUGIN_URL,
  FIX_PLUGIN_URL,
} = require('../src/changelevel');

const PLUGIN_CMDS = `[SM] Listing commands for: l4d2_changelevel
  [Name]            [Type]   [Help]
  sm_changelevel    admin        L4D2 changelevel method to release all resources
L 12/05/2026 - 19:17:08: rcon from "192.168.8.169:50537": command "sm cmds l4d2_changelevel"
`;

const NO_CMDS = `[SM] No commands found for: l4d2_changelevel
L 12/05/2026 - 19:17:09: rcon from "192.168.8.169:50538": command "sm cmds l4d2_changelevel"
`;

const LIST_BOTH = `[SM] Listing 177 plugins:
  044 "l4d2_changelevel" (1.2.1) by Lux
  053 "[L4D2] Fix Changelevel" (1.3) by Lux (for "l4d2_changelevel"), Forgetest
  117 "[L4D2] Survivor Bot Preferrence" (1.1-2024/7/16) by Forgetest, HarryPotter
`;

const LIST_ONLY_CHANGELEVEL = `[SM] Listing 2 plugins:
  044 "l4d2_changelevel" (1.2.1) by Lux
  117 "[L4D2] Survivor Bot Preferrence" (1.1) by Forgetest
`;

const LIST_ONLY_FIX = `[SM] Listing 2 plugins:
  053 "[L4D2] Fix Changelevel" (1.3) by Lux (for "l4d2_changelevel"), Forgetest
  117 "[L4D2] Survivor Bot Preferrence" (1.1) by Forgetest
`;

const LIST_NONE = `[SM] Listing 1 plugin:
  117 "[L4D2] Survivor Bot Preferrence" (1.1) by Forgetest
`;

const LIST_DISABLED = `[SM] Listing 2 plugins:
  044 <Disabled> "l4d2_changelevel" (1.2.1) by Lux
  053 <Disabled> "[L4D2] Fix Changelevel" (1.3) by Lux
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

test('parsePluginsList reads titles, ignores author text, and skips disabled plugins', () => {
  assert.deepEqual(parsePluginsList(LIST_BOTH), { changelevel: true, fixChangelevel: true });
  assert.deepEqual(parsePluginsList(LIST_BOTH.replaceAll('\n', '\r\n')), { changelevel: true, fixChangelevel: true });
  assert.deepEqual(parsePluginsList(LIST_ONLY_CHANGELEVEL), { changelevel: true, fixChangelevel: false });
  assert.deepEqual(parsePluginsList(LIST_ONLY_FIX), { changelevel: false, fixChangelevel: true });
  assert.deepEqual(parsePluginsList(LIST_NONE), { changelevel: false, fixChangelevel: false });
  assert.deepEqual(parsePluginsList(LIST_DISABLED), { changelevel: false, fixChangelevel: false });
  assert.deepEqual(parsePluginsList(''), { changelevel: false, fixChangelevel: false });
  assert.deepEqual(parsePluginsList('  010 "l4d2_fix_changelevel.smx" (1.3) by Lux'), {
    changelevel: false,
    fixChangelevel: true,
  });
});

test('buildChangelevelNotes covers both-ok, missing changelevel, and missing fix', () => {
  assert.deepEqual(buildChangelevelNotes({ changelevel: true, fixChangelevel: true }), [
    { level: 'ok', text: BOTH_OK_NOTE },
  ]);
  const missingMain = buildChangelevelNotes({ changelevel: false, fixChangelevel: true });
  assert.equal(missingMain.length, 1);
  assert.equal(missingMain[0].level, 'warn');
  assert.equal(missingMain[0].text, CHANGELEVEL_MISSING_WARNING);
  assert.equal(missingMain[0].href, CHANGELEVEL_PLUGIN_URL);
  const missingFix = buildChangelevelNotes({ changelevel: true, fixChangelevel: false });
  assert.equal(missingFix.length, 1);
  assert.equal(missingFix[0].level, 'info');
  assert.equal(missingFix[0].text, FIX_MISSING_NOTE);
  assert.equal(missingFix[0].href, FIX_PLUGIN_URL);
  const missingBoth = buildChangelevelNotes({ changelevel: false, fixChangelevel: false });
  assert.equal(missingBoth.length, 2);
  assert.equal(missingBoth[0].text, CHANGELEVEL_MISSING_WARNING);
  assert.equal(missingBoth[1].text, FIX_MISSING_NOTE);
  assert.deepEqual(buildChangelevelNotes({ changelevel: null, fixChangelevel: null }), []);
  assert.equal(FALLBACK_WARNING, CHANGELEVEL_MISSING_WARNING);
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
    if (cmd === PLUGINS_LIST_CMD) return LIST_BOTH;
    if (cmd === 'sm_changelevel c1m1_hotel') return '[SM] Changelevel to c1m1_hotel\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon });
  const result = await svc.change('c1m1_hotel');
  assert.equal(result.method, 'sm_changelevel');
  assert.equal(result.command, 'sm_changelevel c1m1_hotel');
  assert.equal(result.warning, null);
  assert.equal(result.fixAvailable, true);
  assert.equal(result.notes[0].level, 'ok');
  assert.match(result.output, /Changelevel to c1m1_hotel/);
  assert.deepEqual(rcon.calls, [PLUGINS_LIST_CMD, 'sm_changelevel c1m1_hotel']);
  assert.equal(svc.status().available, true);
  assert.equal(svc.status().fixAvailable, true);
  assert.equal(svc.status().warning, null);
});

test('changelevel service falls back to native changelevel when the plugin is missing', async () => {
  const rcon = mockRcon((cmd) => {
    if (cmd === PLUGINS_LIST_CMD) return LIST_NONE;
    if (cmd === PROBE_CMD) return NO_CMDS;
    if (cmd === 'changelevel c2m1_highway') return '------ changelevel ------\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon });
  const result = await svc.change('c2m1_highway');
  assert.equal(result.method, 'changelevel');
  assert.equal(result.command, 'changelevel c2m1_highway');
  assert.equal(result.warning, FALLBACK_WARNING);
  assert.equal(result.fixAvailable, false);
  assert.equal(result.notes[0].text, CHANGELEVEL_MISSING_WARNING);
  assert.equal(result.notes[1].text, FIX_MISSING_NOTE);
  assert.deepEqual(rcon.calls, [PLUGINS_LIST_CMD, PROBE_CMD, 'changelevel c2m1_highway']);
  assert.equal(svc.status().available, false);
  assert.equal(svc.status().warning, FALLBACK_WARNING);
});

test('changelevel service still uses sm_changelevel if only the plugins list missed it', async () => {
  const rcon = mockRcon((cmd) => {
    if (cmd === PLUGINS_LIST_CMD) return LIST_ONLY_FIX;
    if (cmd === PROBE_CMD) return PLUGIN_CMDS;
    if (cmd === 'sm_changelevel c1m1_hotel') return '[SM] Changelevel to c1m1_hotel\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon });
  const result = await svc.change('c1m1_hotel');
  assert.equal(result.method, 'sm_changelevel');
  assert.equal(result.fixAvailable, true);
  assert.equal(result.warning, null);
  assert.deepEqual(rcon.calls, [PLUGINS_LIST_CMD, PROBE_CMD, 'sm_changelevel c1m1_hotel']);
});

test('changelevel service recommends l4d2_fix_changelevel when only that plugin is missing', async () => {
  const rcon = mockRcon((cmd) => {
    if (cmd === PLUGINS_LIST_CMD) return LIST_ONLY_CHANGELEVEL;
    if (cmd === 'sm_changelevel c1m1_hotel') return '[SM] Changelevel to c1m1_hotel\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon });
  const result = await svc.change('c1m1_hotel');
  assert.equal(result.method, 'sm_changelevel');
  assert.equal(result.warning, null);
  assert.equal(result.fixAvailable, false);
  assert.equal(result.notes.length, 1);
  assert.equal(result.notes[0].level, 'info');
  assert.equal(result.notes[0].href, FIX_PLUGIN_URL);
});

test('changelevel service caches the probe and re-checks after TTL or failure', async () => {
  let clock = 1_000_000;
  let probes = 0;
  const rcon = mockRcon((cmd) => {
    if (cmd === PLUGINS_LIST_CMD) {
      probes += 1;
      return LIST_BOTH;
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
  let lists = 0;
  const rcon = mockRcon((cmd) => {
    if (cmd === PLUGINS_LIST_CMD) {
      lists += 1;
      return lists === 1 ? LIST_BOTH : LIST_NONE;
    }
    if (cmd === PROBE_CMD) return NO_CMDS;
    if (cmd === 'sm_changelevel c3m1_plankcountry') return 'Unknown command "sm_changelevel"\n';
    if (cmd === 'changelevel c3m1_plankcountry') return 'ok\n';
    throw new Error(`unexpected ${cmd}`);
  });
  const svc = createChangelevelService({ rcon, ttlMs: 60_000 });
  const result = await svc.change('c3m1_plankcountry');
  assert.equal(result.method, 'changelevel');
  assert.equal(result.warning, FALLBACK_WARNING);
  assert.deepEqual(rcon.calls, [
    PLUGINS_LIST_CMD,
    'sm_changelevel c3m1_plankcountry',
    PLUGINS_LIST_CMD,
    PROBE_CMD,
    'changelevel c3m1_plankcountry',
  ]);
});

test('changelevel service treats Unable to find map as an error and does not fall back', async () => {
  const rcon = mockRcon((cmd) => {
    if (cmd === PLUGINS_LIST_CMD) return LIST_BOTH;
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
  assert.deepEqual(rcon.calls, [PLUGINS_LIST_CMD, 'sm_changelevel missing_map']);
});

test('changelevel service tries sm_changelevel first when the probe itself fails', async () => {
  const rcon = mockRcon((cmd) => {
    if (cmd === PLUGINS_LIST_CMD || cmd === PROBE_CMD) {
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
  let lists = 0;
  const rcon = mockRcon((cmd) => {
    if (cmd === PLUGINS_LIST_CMD) {
      lists += 1;
      return lists === 1 ? LIST_BOTH : LIST_NONE;
    }
    if (cmd === PROBE_CMD) return NO_CMDS;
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
  assert.equal(lists, 2);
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
      if (cmd === PLUGINS_LIST_CMD) return LIST_BOTH;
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
    assert.equal(maps.json.changelevel.fixAvailable, true);
    assert.equal(maps.json.changelevel.notes[0].level, 'ok');
    assert.equal(maps.json.changelevel.notes[0].text, BOTH_OK_NOTE);

    const ok = await env.post('/api/actions/changelevel', { map: 'c1m1_hotel', confirm: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.method, 'sm_changelevel');
    assert.equal(ok.json.warning, null);
    assert.equal(ok.json.fixAvailable, true);
    assert.equal(ok.json.notes[0].level, 'ok');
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
      if (cmd === PLUGINS_LIST_CMD) return LIST_NONE;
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
    assert.equal(maps.json.changelevel.fixAvailable, false);
    assert.equal(maps.json.changelevel.notes[0].href, CHANGELEVEL_PLUGIN_URL);
    assert.equal(maps.json.changelevel.notes[1].href, FIX_PLUGIN_URL);

    const res = await env.post('/api/actions/changelevel', { map: 'c1m1_hotel', confirm: true });
    assert.equal(res.status, 200);
    assert.equal(res.json.method, 'changelevel');
    assert.equal(res.json.warning, FALLBACK_WARNING);
    assert.equal(res.json.notes[0].text, CHANGELEVEL_MISSING_WARNING);
    assert.equal(res.json.notes[1].text, FIX_MISSING_NOTE);

    const { entries: list } = await env.ctx.audit.query({ limit: 20 });
    const success = list.find((e) => e.action === 'changelevel' && e.ok);
    assert.equal(success.detail.method, 'changelevel');
    assert.equal(success.detail.command, 'changelevel c1m1_hotel');
  } finally {
    await env.close();
  }
});
