'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const officialMapsJson = require('../src/official-maps.zh-TW.json');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const {
  parseMapsOutput,
  groupMaps,
  createMapCatalog,
  SCAN_FALLBACK_WARNING,
} = require('../src/maps');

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

test('official-maps.zh-TW.json integrity: 14 campaigns, 57 chapters, matching prefixes', () => {
  assert.equal(Array.isArray(officialMapsJson.campaigns), true);
  assert.equal(officialMapsJson.campaigns.length, 14);
  let total = 0;
  const seen = new Set();
  for (let i = 0; i < 14; i += 1) {
    const campaign = officialMapsJson.campaigns[i];
    const expectedId = `C${i + 1}`;
    assert.equal(campaign.id, expectedId);
    assert.equal(typeof campaign.title, 'string');
    assert.ok(campaign.title.length > 0);
    assert.ok(Array.isArray(campaign.chapters) && campaign.chapters.length > 0);
    const prefix = `c${i + 1}m`;
    for (const ch of campaign.chapters) {
      assert.equal(ch.code.startsWith(prefix), true, `${ch.code} should start with ${prefix}`);
      assert.equal(typeof ch.name, 'string');
      assert.ok(ch.name.length > 0);
      assert.equal(seen.has(ch.code), false, `duplicate chapter code ${ch.code}`);
      seen.add(ch.code);
      total += 1;
    }
  }
  assert.equal(total, 57);
});

test('parseMapsOutput parses realistic RCON output, ignores junk/non-bsp/logs, handles CRLF/case/dupes', () => {
  const fixture = [
    '-------------',
    'PENDING:   (fs) c14m1_junkyard.bsp',
    'PENDING:   (fs) c14m2_lighthouse.BSP',
    'LOADED:    (vpk) c1m1_hotel.bsp',
    'PENDING:   (fs) c1m1_hotel.bsp',
    'PENDING:   (fs) zc1_m5.bsp',
    'PENDING:   (fs) bmhev',
    'PENDING:   (fs) ../evil.bsp',
    'PENDING:   (fs) bad name.bsp',
    'random noise line',
    'L 12/05/2026 - 19:17:18: rcon from "192.168.8.169:50547": command "maps *"',
    '',
  ].join('\r\n');

  const parsed = parseMapsOutput(fixture);
  assert.deepEqual(parsed, [
    'c14m1_junkyard',
    'c14m2_lighthouse',
    'c1m1_hotel',
    'zc1_m5',
  ]);
  assert.deepEqual(parseMapsOutput('-------------\nL 12/05/2026: rcon\n'), []);
  assert.deepEqual(parseMapsOutput(null), []);
});

test('groupMaps orders official campaigns, official-other, custom, uses JSON names only, omits empty groups', () => {
  const groups = groupMaps([
    'zc2_m1',
    'c14m2_lighthouse',
    'c14m1_junkyard',
    'c1m4_atrium',
    'c1m1_hotel',
    'credits',
    'zoo_infected',
    'c5m1_waterfront_sndscape',
    'tutorial_standards_vs',
    'alpha_custom',
    'motionprimingtest_rev',
    'styleguide_swamp_01',
    'test_box',
  ]);

  assert.deepEqual(groups.map((g) => g.id), ['c1', 'c14', 'official-other', 'custom']);

  // C1 chapters in JSON order, only present maps
  assert.equal(groups[0].title, '死亡都心');
  assert.equal(groups[0].official, true);
  assert.deepEqual(groups[0].maps, [
    { name: 'c1m1_hotel', label: '飯店' },
    { name: 'c1m4_atrium', label: '中庭' },
  ]);

  // C14 uses official JSON names (including c14m1_junkyard -> 教區橋梁)
  assert.equal(groups[1].title, '最後一刻');
  assert.equal(groups[1].official, true);
  assert.deepEqual(groups[1].maps, [
    { name: 'c14m1_junkyard', label: '教區橋梁' },
    { name: 'c14m2_lighthouse', label: '燈塔' },
  ]);

  // Official-other sorted alphabetically with label=null
  assert.equal(groups[2].title, '官方其他（開發／測試）');
  assert.equal(groups[2].official, true);
  assert.deepEqual(groups[2].maps, [
    { name: 'c5m1_waterfront_sndscape', label: null },
    { name: 'credits', label: null },
    { name: 'motionprimingtest_rev', label: null },
    { name: 'styleguide_swamp_01', label: null },
    { name: 'test_box', label: null },
    { name: 'tutorial_standards_vs', label: null },
    { name: 'zoo_infected', label: null },
  ]);

  // Custom sorted alphabetically with label=null
  assert.equal(groups[3].title, '其他 / 自訂');
  assert.equal(groups[3].official, false);
  assert.deepEqual(groups[3].maps, [
    { name: 'alpha_custom', label: null },
    { name: 'zc2_m1', label: null },
  ]);

  // Empty input yields no groups
  assert.deepEqual(groupMaps([]), []);
});

test('createMapCatalog caches within TTL, throttles refresh, dedupes inflight, serves stale cache or scan fallback on failure', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-mapcat-'));
  try {
    await fs.mkdir(path.join(dir, 'maps'), { recursive: true });
    await fs.writeFile(path.join(dir, 'maps', 'my_custom_map.bsp'), '');

    let clock = 1000000;
    let rconCalls = 0;
    let mode = 'ok';
    const rcon = {
      async exec(cmd) {
        assert.equal(cmd, 'maps *');
        rconCalls += 1;
        if (mode === 'fail') throw new Error('ECONNREFUSED');
        if (mode === 'empty') return '-------------\n';
        if (mode === 'v2') {
          return 'PENDING:   (fs) c1m1_hotel.bsp\nPENDING:   (fs) c2m1_highway.bsp\nPENDING:   (fs) new_custom.bsp\n';
        }
        return 'PENDING:   (fs) c1m1_hotel.bsp\nPENDING:   (fs) zc1_m5.bsp\n';
      },
    };

    const catalog = createMapCatalog({
      rcon,
      gameDir: dir,
      ttlMs: 60000,
      refreshMinIntervalMs: 5000,
      now: () => clock,
    });

    // 1. Initial fetch via RCON
    const first = await catalog.get();
    assert.equal(rconCalls, 1);
    assert.equal(first.source, 'rcon');
    assert.equal(first.stale, false);
    assert.equal(first.warning, undefined);
    assert.deepEqual(first.groups.map((g) => g.id), ['c1', 'custom']);

    // 2. Within TTL => cached, no new RCON call
    clock += 1000;
    const cached = await catalog.get();
    assert.equal(rconCalls, 1);
    assert.equal(cached.source, 'rcon');
    assert.equal(cached.stale, false);

    // 3. Refresh within 5s throttle => still cached
    clock += 2000; // total 3s since fetch
    const throttled = await catalog.get({ refresh: true });
    assert.equal(rconCalls, 1);
    assert.equal(throttled.fetchedAt, first.fetchedAt);

    // 4. Refresh after 5s throttle => bypasses TTL and fetches fresh data
    clock += 3000; // total 6s since fetch
    mode = 'v2';
    const refreshed = await catalog.get({ refresh: true });
    assert.equal(rconCalls, 2);
    assert.equal(refreshed.source, 'rcon');
    assert.equal(refreshed.stale, false);
    assert.deepEqual(refreshed.groups.map((g) => g.id), ['c1', 'c2', 'custom']);

    // 5. After TTL expires, RCON fails => returns stale cache with warning
    clock += 70000;
    mode = 'fail';
    const staleRes = await catalog.get();
    assert.equal(rconCalls, 3);
    assert.equal(staleRes.source, 'rcon');
    assert.equal(staleRes.stale, true);
    assert.ok(staleRes.warning);
    assert.deepEqual(staleRes.groups, refreshed.groups);

    // 6. Fresh catalog with no cache and RCON failure => scan fallback with 57 official + disk .bsp
    let rconFailCalls = 0;
    const offlineCatalog = createMapCatalog({
      rcon: {
        async exec() {
          rconFailCalls += 1;
          throw new Error('offline');
        },
      },
      gameDir: dir,
      now: () => clock,
    });
    const fallback = await offlineCatalog.get();
    assert.equal(rconFailCalls, 1);
    assert.equal(fallback.source, 'scan');
    assert.equal(fallback.stale, false);
    assert.equal(fallback.warning, SCAN_FALLBACK_WARNING);
    const officialCount = fallback.groups.filter((g) => g.official).reduce((n, g) => n + g.maps.length, 0);
    assert.equal(officialCount, 57);
    const customGroup = fallback.groups.find((g) => g.id === 'custom');
    assert.ok(customGroup);
    assert.deepEqual(customGroup.maps, [{ name: 'my_custom_map', label: null }]);

    // 7. Zero-parse output treated as failure => falls back to scan
    const zeroCatalog = createMapCatalog({
      rcon: { async exec() { return '-------------\nPENDING: (fs) no_ext\n'; } },
      gameDir: dir,
      now: () => clock,
    });
    const zeroRes = await zeroCatalog.get();
    assert.equal(zeroRes.source, 'scan');
    assert.equal(zeroRes.warning, SCAN_FALLBACK_WARNING);

    // 8. Concurrent inflight dedupe
    let slowCalls = 0;
    const slowCatalog = createMapCatalog({
      rcon: {
        async exec() {
          slowCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return 'PENDING: (fs) c1m1_hotel.bsp\n';
        },
      },
      gameDir: dir,
      now: () => clock,
    });
    const [r1, r2] = await Promise.all([slowCatalog.get(), slowCatalog.get()]);
    assert.equal(slowCalls, 1);
    assert.deepEqual(r1, r2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('HTTP GET /api/maps returns grouped RCON maps and supports refresh=1', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-maps-http-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg', 'sourcemod'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  await fs.mkdir(path.join(panel, 'staging'), { recursive: true });
  await fs.writeFile(path.join(game, 'cfg', 'server.cfg'), 'hostname "test"\n');

  let clock = 500000;
  let calls = 0;
  const mockRcon = {
    async exec(cmd) {
      if (cmd === 'maps *') {
        calls += 1;
        return calls === 1
          ? '-------------\nPENDING: (fs) c1m1_hotel.bsp\nPENDING: (fs) zc1_m1.bsp\n'
          : '-------------\nPENDING: (fs) c1m1_hotel.bsp\nPENDING: (fs) c14m1_junkyard.bsp\n';
      }
      return '';
    },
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
        rcon: { host: '127.0.0.1', port: 1, password: 'x', autoReadFromServerCfg: false, timeoutMs: 1000 },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
    },
  });

  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    rcon: mockRcon,
    mapsNow: () => clock,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);
  const port = server.address().port;

  try {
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
    const headers = { cookie: cookieHeader(jar) };

    const res1 = await request(port, { path: '/api/maps', headers });
    assert.equal(res1.status, 200);
    assert.equal(res1.json.ok, true);
    assert.equal(res1.json.source, 'rcon');
    assert.equal(res1.json.stale, false);
    assert.equal(typeof res1.json.fetchedAt, 'string');
    assert.deepEqual(res1.json.groups, [
      { id: 'c1', title: '死亡都心', official: true, maps: [{ name: 'c1m1_hotel', label: '飯店' }] },
      { id: 'custom', title: '其他 / 自訂', official: false, maps: [{ name: 'zc1_m1', label: null }] },
    ]);
    assert.equal(calls, 1);

    clock += 6000;
    const res2 = await request(port, { path: '/api/maps?refresh=1', headers });
    assert.equal(res2.status, 200);
    assert.equal(calls, 2);
    assert.deepEqual(res2.json.groups.map((g) => g.id), ['c1', 'c14']);
    assert.equal(res2.json.groups[1].maps[0].label, '教區橋梁');
  } finally {
    ctx.publicStatus.stop();
    ctx.tls.stop();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

function buildTestVpk(entries) {
  const buckets = new Map();
  for (const e of entries) {
    if (!buckets.has(e.ext)) buckets.set(e.ext, new Map());
    const dirs = buckets.get(e.ext);
    if (!dirs.has(e.dir)) dirs.set(e.dir, []);
    dirs.get(e.dir).push(e);
  }
  const treeParts = [];
  const dataParts = [];
  let dataOffset = 0;
  for (const [ext, dirs] of buckets.entries()) {
    treeParts.push(Buffer.from(`${ext}\0`, 'utf8'));
    for (const [dir, items] of dirs.entries()) {
      treeParts.push(Buffer.from(`${dir}\0`, 'utf8'));
      for (const item of items) {
        treeParts.push(Buffer.from(`${item.name}\0`, 'utf8'));
        const body = Buffer.from(item.data || '');
        const meta = Buffer.alloc(18);
        meta.writeUInt32LE(0, 0); // crc
        meta.writeUInt16LE(0, 4); // preloadBytes
        meta.writeUInt16LE(0x7fff, 6); // archiveIndex
        meta.writeUInt32LE(dataOffset, 8);
        meta.writeUInt32LE(body.length, 12);
        meta.writeUInt16LE(0xffff, 16);
        treeParts.push(meta);
        dataParts.push(body);
        dataOffset += body.length;
      }
      treeParts.push(Buffer.from('\0', 'utf8'));
    }
    treeParts.push(Buffer.from('\0', 'utf8'));
  }
  treeParts.push(Buffer.from('\0', 'utf8'));
  const tree = Buffer.concat(treeParts);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x55aa1234, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(tree.length, 8);
  return Buffer.concat([header, tree, ...dataParts]);
}

test('parseMissionKv and readVpkCatalogMeta link RCON custom maps to enabled workshop VPK groups', async () => {
  const { parseMissionKv, readVpkCatalogMeta } = require('../src/workshop');
  const missionText = `
  "mission"
  {
    "Name" "Yama"
    "DisplayTitle" "Yama 戰役"
    "modes"
    {
      "coop"
      {
        "1"
        {
          "Map" "l4d2_yama_1"
          "DisplayName" "1. 清水寺"
        }
        "2"
        {
          "Map" "l4d2_yama_2"
          "DisplayName" "2. 森林"
        }
      }
      "survival"
      {
        "1"
        {
          "Map" "l4d2_sv_yama"
          "DisplayName" "Survival"
        }
      }
    }
  }`;
  const parsedMission = parseMissionKv(missionText);
  assert.equal(parsedMission.title, 'Yama 戰役');
  assert.deepEqual(parsedMission.chapters, [
    { map: 'l4d2_yama_1', label: '1. 清水寺' },
    { map: 'l4d2_yama_2', label: '2. 森林' },
  ]);
  assert.deepEqual(parsedMission.survivalMaps, ['l4d2_sv_yama']);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-maps-vpk-'));
  try {
    const game = path.join(root, 'game');
    const panel = path.join(root, 'panel');
    await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'disabled'), { recursive: true });
    await fs.mkdir(path.join(panel, 'data'), { recursive: true });

    const vpkPath = path.join(game, 'addons', '634688101.vpk');
    await fs.writeFile(vpkPath, buildTestVpk([
      { ext: 'txt', dir: ' ', name: 'addoninfo', data: '"AddonInfo"\n{\n  "addontitle" "Yama"\n}\n' },
      { ext: 'txt', dir: 'missions', name: 'yama', data: missionText },
      { ext: 'bsp', dir: 'maps', name: 'l4d2_yama_1', data: 'bsp1' },
      { ext: 'bsp', dir: 'maps', name: 'l4d2_yama_2', data: 'bsp2' },
      { ext: 'bsp', dir: 'maps', name: 'l4d2_sv_yama', data: 'bsp_sv' },
    ]));

    // Disabled VPK must be ignored by getMapIndex
    await fs.writeFile(path.join(game, 'addons', 'disabled', '999999.vpk'), buildTestVpk([
      { ext: 'txt', dir: ' ', name: 'addoninfo', data: '"AddonInfo"\n{\n  "addontitle" "Disabled Campaign"\n}\n' },
      { ext: 'bsp', dir: 'maps', name: 'disabled_m1', data: 'bsp' },
    ]));

    const meta = await readVpkCatalogMeta(vpkPath);
    assert.ok(meta);
    assert.equal(meta.addonInfo.title, 'Yama');
    assert.deepEqual(meta.maps, ['l4d2_yama_1', 'l4d2_yama_2', 'l4d2_sv_yama']);
    assert.equal(meta.missions.length, 1);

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
      rconExecImpl: async () => 'PENDING: (fs) c1m1_hotel.bsp\nPENDING: (fs) l4d2_yama_2.bsp\nPENDING: (fs) l4d2_yama_1.bsp\nPENDING: (fs) l4d2_sv_yama.bsp\nPENDING: (fs) loose_map.bsp\n',
    });
    await ctx.users.setPassword('admin', 'correcthorsebattery');
    const { server } = await listen(ctx);
    const port = server.address().port;
    const jar = {};
    try {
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
      cookieJar(login, jar);
      const res = await request(port, { path: '/api/maps', headers: { cookie: cookieHeader(jar) } });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.groups.map((g) => g.id), ['c1', 'vpk:634688101.vpk', 'custom']);
      const vpkGroup = res.json.groups[1];
      assert.equal(vpkGroup.title, 'Yama');
      assert.equal(vpkGroup.vpk.file, '634688101.vpk');
      assert.equal(vpkGroup.vpk.workshopId, '634688101');
      assert.equal(vpkGroup.vpk.workshopUrl, 'https://steamcommunity.com/sharedfiles/filedetails/?id=634688101');
      assert.deepEqual(vpkGroup.maps, [
        { name: 'l4d2_yama_1', label: '1. 清水寺' },
        { name: 'l4d2_yama_2', label: '2. 森林' },
      ]);
      assert.deepEqual(res.json.groups[2].maps, [{ name: 'loose_map', label: null }]);
    } finally {
      ctx.publicStatus.stop();
      ctx.tls.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('multi-part workshop VPKs prefer workshop title (with part label) and share missions chapter labels across parts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-maps-multipart-'));
  try {
    const game = path.join(root, 'game');
    const panel = path.join(root, 'panel');
    await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
    await fs.mkdir(path.join(panel, 'data'), { recursive: true });

    // Part 1 holds missions/earlydays.txt, Part 3 holds maps/earlydays1.bsp without missions/*.txt
    await fs.writeFile(path.join(game, 'addons', '3560880001.vpk'), buildTestVpk([
      {
        ext: 'txt',
        dir: 'missions',
        name: 'earlydays',
        data: '"mission" { "DisplayTitle" "Early Days" "modes" { "coop" { "1" { "Map" "earlydays1" "DisplayName" "第一章：序幕" } } } }',
      },
    ]));
    await fs.writeFile(path.join(game, 'addons', '3560886975.vpk'), buildTestVpk([
      { ext: 'txt', dir: ' ', name: 'addoninfo', data: '"AddonInfo"\n{\n  "addontitle" "Early Days"\n}\n' },
      { ext: 'bsp', dir: 'maps', name: 'earlydays1', data: 'bsp1' },
    ]));

    await fs.writeFile(path.join(panel, 'data', 'workshop-maps.json'), JSON.stringify({
      version: 1,
      items: {
        '3560886975.vpk': {
          file: '3560886975.vpk',
          publishedfileid: '3560886975',
          title: 'Early Days PART 3/6',
          timeUpdated: 100,
          installedAt: '2026-12-06T00:00:00Z',
          installedBy: 'admin',
        },
      },
    }));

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
      rconExecImpl: async () => 'PENDING: (fs) earlydays1.bsp\n',
    });
    await ctx.users.setPassword('admin', 'correcthorsebattery');
    const { server } = await listen(ctx);
    const port = server.address().port;
    const jar = {};
    try {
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
      cookieJar(login, jar);
      const res = await request(port, { path: '/api/maps', headers: { cookie: cookieHeader(jar) } });
      assert.equal(res.status, 200);
      assert.equal(res.json.groups.length, 1);
      assert.equal(res.json.groups[0].title, 'Early Days PART 3/6');
      assert.deepEqual(res.json.groups[0].maps, [{ name: 'earlydays1', label: '第一章：序幕' }]);
    } finally {
      ctx.publicStatus.stop();
      ctx.tls.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('public and admin status include mapInfo and /api/public/map-preview caches Steam cover safely', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-status-mapinfo-'));
  try {
    const game = path.join(root, 'game');
    const panel = path.join(root, 'panel');
    await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
    await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
    await fs.mkdir(path.join(panel, 'data'), { recursive: true });

    await fs.writeFile(path.join(game, 'addons', '634688101.vpk'), buildTestVpk([
      { ext: 'txt', dir: ' ', name: 'addoninfo', data: '"AddonInfo" { "addontitle" "Yama" }' },
      { ext: 'txt', dir: 'missions', name: 'yama', data: '"mission" { "DisplayTitle" "Yama" "modes" { "coop" { "1" { "Map" "l4d2_yama_1" "DisplayName" "1. 清水寺" } } } }' },
      { ext: 'bsp', dir: 'maps', name: 'l4d2_yama_1', data: 'bsp1' },
    ]));

    const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('FAKEJPEGDATA')]);
    let imgFetches = 0;
    const workshopFetch = async (url) => {
      const href = String(url);
      if (href.includes('GetPublishedFileDetails')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            response: {
              publishedfiledetails: [{
                publishedfileid: '634688101',
                result: 1,
                title: 'Yama',
                consumer_app_id: 550,
                preview_url: 'https://images.steamusercontent.com/ugc/test/cover.jpg',
                time_updated: 1700000000,
              }],
            },
          }),
        };
      }
      if (href === 'https://images.steamusercontent.com/ugc/test/cover.jpg') {
        imgFetches += 1;
        return { ok: true, status: 200, arrayBuffer: async () => fakeJpg };
      }
      throw new Error(`unexpected fetch ${href}`);
    };

    let currentMap = 'c1m1_hotel';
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
      workshopFetch,
      rconExecImpl: async () => `hostname: Test\nmap     : ${currentMap} at: 0 x, 0 y, 0 z\nplayers : 0 humans, 0 bots (4 max)\n`,
    });
    await ctx.users.setPassword('admin', 'correcthorsebattery');
    const { server } = await listen(ctx);
    const port = server.address().port;
    const jar = {};
    try {
      await ctx.publicStatus.poll();
      const pubOfficial = await request(port, { path: '/api/public/status' });
      assert.equal(pubOfficial.status, 200);
      assert.equal(pubOfficial.json.mapInfo.campaign, '死亡都心');
      assert.equal(pubOfficial.json.mapInfo.chapter, '飯店');
      assert.equal(pubOfficial.json.mapInfo.official, true);

      currentMap = 'l4d2_yama_1';
      await ctx.publicStatus.poll();
      const pubWs = await request(port, { path: '/api/public/status' });
      assert.equal(pubWs.status, 200);
      assert.equal(pubWs.json.mapInfo.campaign, 'Yama');
      assert.equal(pubWs.json.mapInfo.chapter, '1. 清水寺');
      assert.equal(pubWs.json.mapInfo.workshopId, '634688101');
      assert.equal(pubWs.json.mapInfo.previewUrl, '/api/public/map-preview?id=634688101');

      // Public preview proxy fetches once and caches on disk
      const img1 = await request(port, { path: '/api/public/map-preview?id=634688101' });
      assert.equal(img1.status, 200);
      assert.equal(img1.headers['content-type'], 'image/jpeg');
      assert.equal(imgFetches, 1);

      const img2 = await request(port, { path: '/api/public/map-preview?id=634688101' });
      assert.equal(img2.status, 200);
      assert.equal(imgFetches, 1);

      // Uninstalled ID returns 404; invalid ID returns 400
      const notInstalled = await request(port, { path: '/api/public/map-preview?id=123456789' });
      assert.equal(notInstalled.status, 404);
      const badId = await request(port, { path: '/api/public/map-preview?id=abc' });
      assert.equal(badId.status, 400);

      // Admin /api/status also includes mapInfo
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
      cookieJar(login, jar);
      const adm = await request(port, { path: '/api/status', headers: { cookie: cookieHeader(jar) } });
      assert.equal(adm.status, 200);
      assert.equal(adm.json.mapInfo.campaign, 'Yama');
      assert.equal(adm.json.mapInfo.chapter, '1. 清水寺');
    } finally {
      ctx.publicStatus.stop();
      ctx.tls.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
