'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');

const { loadConfig } = require('../src/config');
const { createServerLaunch } = require('../src/launch');
const { createPublicStatusService } = require('../src/public-status');
const { createFeedWatcher } = require('../src/public-feed');
const { createServerRuntime } = require('../src/server-runtime');
const { createWorkshopService } = require('../src/workshop');
const { createTlsManager, DUCKDNS_INTERVAL_MS } = require('../src/tls');
const { buildContext, listen } = require('../src/server');

function parseCookies(res) {
  const jar = {};
  for (const raw of (res.headers["set-cookie"] || [])) {
    const [pair] = raw.split(";");
    const idx = pair.indexOf("=");
    if (idx > 0) jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return jar;
}

async function loginAs(port, username, password) {
  const setup = await httpRequest(port, { path: "/api/setup-status" });
  const jar = parseCookies(setup);
  const res = await httpRequest(port, {
    method: "POST",
    path: "/api/login",
    headers: {
      "Content-Type": "application/json",
      Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "),
      "X-CSRF-Token": jar.l4d2_csrf,
    },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `login failed for ${username}: ${res.status} ${res.raw}`);
  Object.assign(jar, parseCookies(res));
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  return {
    cookie,
    headers: {
      Cookie: cookie,
      "X-CSRF-Token": jar.l4d2_csrf,
      "Content-Type": "application/json",
    },
  };
}

function httpRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      rejectUnauthorized: false,
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: { Origin: `https://127.0.0.1:${port}`, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('createServerLaunch exposes isRunning() reflecting live server state', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-launch-run-'));
  try {
    let portUp = false;
    let procUp = false;
    const launch = createServerLaunch({
      paths: { dataDir: dir, srcds: path.join(dir, 'srcds.exe') },
      isPortOpen: async () => portUp,
      isProcessRunning: async () => procUp,
    });
    assert.equal(typeof launch.isRunning, 'function');
    assert.equal(await launch.isRunning(), false);
    portUp = true;
    assert.equal(await launch.isRunning(), true);
    portUp = false;
    procUp = true;
    assert.equal(await launch.isRunning(), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('server-runtime runRestart failure resolves cleanly without unhandledRejection', async () => {
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const runtime = createServerRuntime({
      launch: {
        load: async () => ({ commandLine: '', port: 27015, args: [] }),
        inspect: async () => ({ running: false, portOpen: false, processSeen: false, port: 27015 }),
        start: async () => { throw new Error('simulated start failure'); },
      },
      autoStart: {
        load: async () => ({ crashRestartEnabled: false }),
      },
      rcon: null,
      killer: null,
      quiet: true,
    });

    await runtime.runRestart({
      user: 'admin',
      ip: '127.0.0.1',
      record: async () => { throw new Error('audit write error'); },
    });
    const finalJob = await runtime.waitForJob();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, null);
    assert.equal(finalJob.state, 'failed');
    assert.match(finalJob.error, /simulated start failure/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('public-status polls only with active viewers and wakes once on feed join/leave/map events', async () => {
  let nowMs = 1_700_000_000_000;
  let rconCalls = 0;
  let scheduled = [];
  let humans = 0;

  const activeTimers = () => scheduled.filter((h) => !h.cleared && !h.fired);

  const svc = createPublicStatusService({
    rcon: {
      async exec() {
        rconCalls += 1;
        return [
          'hostname: Idle Test',
          'map     : c1m1_hotel',
          `players : ${humans} humans, 0 bots (8 max)`,
          '#end',
        ].join('\n');
      },
    },
    intervalMs: 15_000,
    idleAfterMs: 60_000,
    now: () => nowMs,
    setTimeoutImpl: (fn, ms) => {
      const handle = { fn, ms, cleared: false, fired: false };
      scheduled.push(handle);
      return handle;
    },
    clearTimeoutImpl: (handle) => {
      if (handle) handle.cleared = true;
    },
  });

  // Start does 1 initial check, sees no recent viewer -> does NOT schedule idle polling
  svc.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rconCalls, 1);
  assert.equal(activeTimers().length, 0);

  // Viewer opens status page after >15s -> wakes up immediately and schedules next poll
  nowMs += 20_000;
  svc.get();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rconCalls, 2);
  assert.equal(activeTimers().length, 1);

  // After idleAfterMs elapses with no new views (even if humans > 0), next tick stops scheduling
  humans = 2;
  nowMs += 70_000;
  const activeTimer = activeTimers()[0];
  activeTimer.fired = true;
  activeTimer.fn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rconCalls, 3);
  assert.equal(activeTimers().length, 0);

  // Feed activity (e.g. join/leave/map) triggers one debounced poll without turning on 15s polling
  svc.notifyActivity({ debounceMs: 500 });
  const debounceTimer = activeTimers().find((h) => h.ms === 500);
  assert.ok(debounceTimer);
  debounceTimer.fired = true;
  debounceTimer.fn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rconCalls, 4);
  assert.equal(activeTimers().length, 0);
  svc.stop();
});

test('createFeedWatcher wakes status only on join/leave/map events and ignores combat/chat/boss', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-feed-watch-'));
  const feedPath = path.join(dir, 'l4d2_panel_feed.jsonl');
  await fs.writeFile(feedPath, '', 'utf8');
  let events = [];
  const watcher = createFeedWatcher({
    feedPath,
    onStatusEvent: (matched) => { events.push(...matched); },
  });
  try {
    // Non-membership events should NOT wake RCON status
    await fs.appendFile(feedPath, JSON.stringify({ ts: 1700000001, type: 'chat', actor: 'Alice', text: 'hi' }) + '\n');
    await fs.appendFile(feedPath, JSON.stringify({ ts: 1700000002, type: 'combat', actor: 'Alice', text: 'killed Hunter' }) + '\n');
    await watcher.handleFileEvent();
    assert.equal(events.length, 0);

    // Membership/map events SHOULD wake RCON status
    await fs.appendFile(feedPath, JSON.stringify({ ts: 1700000003, type: 'join', actor: 'Alice', text: '加入了伺服器' }) + '\n');
    await watcher.handleFileEvent();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'join');
  } finally {
    watcher.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('HTTP security hardening: unauthenticated upload rejected, operator cfg passwords masked & compile/deploy/rollback forbidden', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-hardening-'));
  const panel = path.join(root, 'panel');
  const game = path.join(root, 'game');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  await fs.writeFile(
    path.join(game, 'cfg', 'server.cfg'),
    'hostname "Secret Server"\nrcon_password "super_rcon_secret"\nsv_password "room_secret_123"\nsv_region 4\n',
    'utf8',
  );

  const config = loadConfig({
    panelRoot: panel,
    skipEnv: true,
    quiet: true,
    overrides: {
      host: '127.0.0.1',
      port: 0,
      server: { root: game, gameDir: game },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
    },
  });
  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    geoip: false,
  });
  await ctx.users.setPassword('owner1', 'OwnerPass1234567890!');
  const createdOp = await ctx.users.createOperator({ username: 'op1', createdBy: 'owner1' });
  await ctx.users.changeOwnPassword('op1', createdOp.password, 'OperatorPass1234567!');
  const { server } = await listen(ctx);
  const port = server.address().port;

  try {
    // 1. Unauthenticated upload to /api/server-backups/upload returns 401
    const unauthUpload = await httpRequest(port, {
      method: 'POST',
      path: '/api/server-backups/upload',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('fake-zip-bytes'),
    });
    assert.equal(unauthUpload.status, 401);

    // Log in as operator
    const { cookie: opCookie, headers: opHeaders } = await loginAs(port, 'op1', 'OperatorPass1234567!');

    // 2. Operator reading cfg/server.cfg gets redacted password values
    const opCfg = await httpRequest(port, {
      path: '/api/files/read?root=game&path=cfg/server.cfg',
      headers: { Cookie: opCookie },
    });
    assert.equal(opCfg.status, 200);
    assert.equal(opCfg.json.redacted, true);
    assert.ok(!opCfg.json.text.includes('super_rcon_secret'));
    assert.ok(!opCfg.json.text.includes('room_secret_123'));
    assert.match(opCfg.json.text, /rcon_password "(\*{6})"/);
    assert.match(opCfg.json.text, /sv_password "(\*{6})"/);

    // 3. Operator gets 403 on compile, deploy, and rollback
    for (const [ep, payload] of [
      ['/api/plugins/compile', { names: ['demo.sp'] }],
      ['/api/plugins/deploy', { name: 'demo.smx', confirm: true }],
      ['/api/plugins/rollback', { id: 'bkp-1', confirm: true }],
    ]) {
      const res = await httpRequest(port, {
        method: 'POST',
        path: ep,
        headers: opHeaders,
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 403, `Expected 403 for operator on ${ep}, got ${res.status}`);
    }

    // 4. Owner still sees real server.cfg content
    const { cookie: ownCookie } = await loginAs(port, 'owner1', 'OwnerPass1234567890!');
    const ownCfg = await httpRequest(port, {
      path: '/api/files/read?root=game&path=cfg/server.cfg',
      headers: { Cookie: ownCookie },
    });
    assert.equal(ownCfg.status, 200);
    assert.ok(ownCfg.json.text.includes('super_rcon_secret'));
  } finally {
    ctx.publicStatus.stop();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('workshop: hasFilenameId reflects filename ID and disabled VPK can be deleted while server is running', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-ws-rules-'));
  const gameDir = path.join(root, 'game');
  const addonsDir = path.join(gameDir, 'addons');
  const disabledDir = path.join(addonsDir, 'disabled');
  const dataDir = path.join(root, 'data');
  await fs.mkdir(addonsDir, { recursive: true });
  await fs.mkdir(disabledDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  const vpkHeader = Buffer.from([0x34, 0x12, 0xaa, 0x55, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  await fs.writeFile(path.join(addonsDir, '123456.vpk'), vpkHeader);
  await fs.writeFile(path.join(addonsDir, 'custom_enabled.vpk'), vpkHeader);
  await fs.writeFile(path.join(disabledDir, 'custom_disabled.vpk'), vpkHeader);

  const ws = createWorkshopService({
    paths: {
      gameDir,
      addons: addonsDir,
      addonsDisabled: disabledDir,
      dataDir,
    },
    launch: {
      load: async () => ({}),
      inspect: async () => ({ running: true, portOpen: true, processSeen: true, port: 27015 }),
    },
  });
  await ws.load();
  await ws.mapping.set('123456.vpk', { publishedfileid: '123456', title: 'Mapped Numeric', method: 'download' });

  try {
    const listed = await ws.getState();
    const numericItem = listed.items.find((i) => i.file === '123456.vpk');
    const customItem = listed.items.find((i) => i.file === 'custom_enabled.vpk');
    assert.equal(numericItem.hasFilenameId, true);
    assert.equal(customItem.hasFilenameId, false);

    // Enabled VPK cannot be deleted while server is running
    await assert.rejects(
      () => ws.deleteVpk('custom_enabled.vpk'),
      (err) => err && err.code === 'SERVER_RUNNING',
    );

    // Disabled VPK CAN be deleted while server is running
    const delRes = await ws.deleteVpk('custom_disabled.vpk', { enabled: false });
    assert.equal(delRes.file, 'custom_disabled.vpk');
    assert.equal(delRes.enabled, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('DuckDNS interval is 15 minutes and retries once on transient HTTP 5xx', async () => {
  assert.equal(DUCKDNS_INTERVAL_MS, 15 * 60 * 1000);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-duck-retry-'));
  let calls = 0;
  try {
    const tls = createTlsManager({
      paths: { dataDir: dir },
      quiet: true,
      sleepImpl: async () => {},
      duckDnsRetryDelayMs: 0,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return { ok: false, status: 502, text: async () => 'Bad Gateway' };
        return { ok: true, status: 200, text: async () => 'OK' };
      },
    });
    await tls.saveSettings({ subdomain: 'testsub', token: '12345678-1234-1234-1234-1234567890ab', email: 'a@b.com' });
    const res = await tls.updateDuckDnsIp();
    assert.equal(res.ok, true);
    assert.equal(calls, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
