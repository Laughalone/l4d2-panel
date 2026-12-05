'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const {
  VPK_MAGIC,
  parseWorkshopId,
  isAllowedSteamFileUrl,
  assertAllowedSteamFileUrl,
  assertVpkFileName,
  inferWorkshopId,
  isVpkMagicBuffer,
  verifyVpkMagic,
  readVpkAddonInfo,
  sanitizeLogLine,
  normalizeRawDetail,
  validateWorkshopDetail,
  fetchWorkshopDetails,
  computeManualLinkTimeUpdated,
  computeUpdateStatus,
  createWorkshopMappingStore,
} = require('../src/workshop');
const { createMapCatalog } = require('../src/maps');

function makeVpkBuffer(extra = 'TEST') {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(VPK_MAGIC, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(0, 8);
  return Buffer.concat([header, Buffer.from(extra, 'utf8')]);
}

function makeVpkWithAddonInfo(addonInfoText) {
  const payload = Buffer.from(addonInfoText, 'utf8');
  // Build minimal VPK v1 tree: ext="txt\0", dir=" \0", name="addoninfo\0", 18-byte entry (preload=0, archive=0x7fff, offset=0, len=payload.length, term=0xffff), "\0", "\0", "\0"
  const entryMeta = Buffer.alloc(18);
  entryMeta.writeUInt32LE(0, 0); // crc
  entryMeta.writeUInt16LE(0, 4); // preloadBytes
  entryMeta.writeUInt16LE(0x7fff, 6); // archiveIndex (embedded)
  entryMeta.writeUInt32LE(0, 8); // entryOffset
  entryMeta.writeUInt32LE(payload.length, 12); // entryLength
  entryMeta.writeUInt16LE(0xffff, 16); // terminator

  const tree = Buffer.concat([
    Buffer.from('txt\0', 'utf8'),
    Buffer.from(' \0', 'utf8'),
    Buffer.from('addoninfo\0', 'utf8'),
    entryMeta,
    Buffer.from([0, 0, 0]),
  ]);

  const header = Buffer.alloc(12);
  header.writeUInt32LE(VPK_MAGIC, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(tree.length, 8);

  return Buffer.concat([header, tree, payload]);
}

test('parseWorkshopId parses URL variants, steam:// links, and bare digits, and rejects invalid inputs', () => {
  assert.equal(parseWorkshopId('123456789'), '123456789');
  assert.equal(parseWorkshopId('  42  '), '42');
  assert.equal(parseWorkshopId(987654321), '987654321');
  assert.equal(parseWorkshopId('https://steamcommunity.com/sharedfiles/filedetails/?id=123456'), '123456');
  assert.equal(parseWorkshopId('https://www.steamcommunity.com/sharedfiles/filedetails/?id=123456&searchtext=dark'), '123456');
  assert.equal(parseWorkshopId('https://steamcommunity.com/workshop/filedetails/?searchtext=map&id=777888999#top'), '777888999');
  assert.equal(parseWorkshopId('http://steamcommunity.com/sharedfiles/filedetails?id=555'), '555');
  assert.equal(parseWorkshopId('steam://url/CommunityFilePage/24681012'), '24681012');
  assert.equal(parseWorkshopId('steam://url/communityfilepage/12345/'), '12345');

  const badInputs = [
    '',
    '   ',
    null,
    undefined,
    'abc',
    '123456789012345678901', // 21 digits
    'https://evil.com/sharedfiles/filedetails/?id=123',
    'https://steamcommunity.com/id/someone/?id=123',
    'https://steamcommunity.com/sharedfiles/filedetails/?id=abc',
    'https://steamcommunity.com/sharedfiles/filedetails/',
    'steam://rungameid/550',
    'javascript:alert(1)',
  ];
  for (const bad of badInputs) {
    assert.throws(
      () => parseWorkshopId(bad),
      (err) => err && err.code === 'BAD_WORKSHOP_ID' && err.status === 400,
      `Expected BAD_WORKSHOP_ID for ${String(bad)}`,
    );
  }
});

test('validateWorkshopDetail rejects missing items, non-L4D2 items, and collections', () => {
  const valid = validateWorkshopDetail(normalizeRawDetail({
    result: 1,
    publishedfileid: '12345',
    title: 'Custom Campaign',
    consumer_app_id: 550,
    time_updated: 1700000000,
    file_size: 102400,
    filename: 'custom.vpk',
    file_url: 'https://steamusercontent.com/ugc/12345/file',
  }));
  assert.equal(valid.publishedfileid, '12345');
  assert.equal(valid.title, 'Custom Campaign');

  assert.throws(
    () => validateWorkshopDetail(normalizeRawDetail({ result: 9, publishedfileid: '12345' })),
    (err) => err.code === 'WORKSHOP_NOT_FOUND' && err.status === 404,
  );

  assert.throws(
    () => validateWorkshopDetail(normalizeRawDetail({
      result: 1,
      publishedfileid: '12345',
      consumer_app_id: 4000,
      file_size: 1000,
    })),
    (err) => err.code === 'NOT_L4D2' && err.status === 400,
  );

  assert.throws(
    () => validateWorkshopDetail(normalizeRawDetail({
      result: 1,
      publishedfileid: '12345',
      consumer_app_id: 550,
      file_type: 2,
      file_size: 0,
      filename: '',
      file_url: '',
    })),
    (err) => err.code === 'COLLECTION_UNSUPPORTED' && err.status === 400 && err.message.includes('暫不支援合集'),
  );

  // Item with no file metadata at all also treated as unsupported collection/no-file
  assert.throws(
    () => validateWorkshopDetail(normalizeRawDetail({
      result: 1,
      publishedfileid: '12345',
      consumer_app_id: 550,
      file_size: 0,
      filename: '',
      file_url: '',
    })),
    (err) => err.code === 'COLLECTION_UNSUPPORTED' && err.status === 400 && err.message.includes('暫不支援合集'),
  );
});

test('fetchWorkshopDetails batches > 100 ids and handles Steam API errors', async () => {
  const seenBatchSizes = [];
  const mockFetch = async (_url, opts) => {
    const params = new URLSearchParams(opts.body);
    const count = Number(params.get('itemcount'));
    seenBatchSizes.push(count);
    const details = [];
    for (let i = 0; i < count; i += 1) {
      const id = params.get(`publishedfileids[${i}]`);
      details.push({
        result: 1,
        publishedfileid: id,
        title: `Map ${id}`,
        consumer_app_id: 550,
        time_updated: 1700000000 + Number(id),
        file_size: 1024,
      });
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ response: { publishedfiledetails: details } }) };
  };

  const ids = Array.from({ length: 105 }, (_, i) => String(i + 1));
  const map = await fetchWorkshopDetails(ids, { fetchImpl: mockFetch });
  assert.deepEqual(seenBatchSizes, [100, 5]);
  assert.equal(map.size, 105);
  assert.equal(map.get('105').title, 'Map 105');

  // HTTP 500 -> STEAM_API
  await assert.rejects(
    () => fetchWorkshopDetails(['1'], { fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'err' }) }),
    (err) => err.code === 'STEAM_API' && err.status === 502,
  );

  // Bad JSON -> STEAM_API
  await assert.rejects(
    () => fetchWorkshopDetails(['1'], { fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{bad' }) }),
    (err) => err.code === 'STEAM_API' && err.status === 502,
  );
});

test('VPK magic check and addoninfo.txt reader', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-vpk-'));
  try {
    const validFile = path.join(dir, 'good.vpk');
    const badFile = path.join(dir, 'bad.vpk');
    const infoFile = path.join(dir, 'withinfo.vpk');

    const goodBuf = makeVpkBuffer('hello');
    assert.equal(isVpkMagicBuffer(goodBuf), true);
    assert.equal(isVpkMagicBuffer(Buffer.from('not a vpk')), false);

    await fs.writeFile(validFile, goodBuf);
    await fs.writeFile(badFile, Buffer.from('PK\x03\x04notvpk'));
    await fs.writeFile(
      infoFile,
      makeVpkWithAddonInfo('"AddonInfo"\n{\n  addontitle "Dark Wood"\n  addonversion "1.5"\n  addonauthor "Mapper"\n}\n'),
    );

    assert.equal(await verifyVpkMagic(validFile), true);
    assert.equal(await verifyVpkMagic(badFile), false);
    assert.equal(await verifyVpkMagic(infoFile), true);

    const info = await readVpkAddonInfo(infoFile);
    assert.deepEqual(info, { title: 'Dark Wood', version: '1.5', author: 'Mapper' });
    assert.equal(await readVpkAddonInfo(badFile), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('file_url host allowlist permits only Steam https hosts', () => {
  const allowed = [
    'https://steamusercontent.com/ugc/123',
    'https://ugc.steamusercontent.com/ugc/123/abc',
    'https://foo.bar.steamcontent.com/file.vpk',
    'https://cdn.akamai.steamstatic.com/steam/file',
    'https://steamuserimages-a.akamaihd.net/ugc/999',
  ];
  for (const url of allowed) {
    assert.equal(isAllowedSteamFileUrl(url), true, `Expected allowed: ${url}`);
    assert.equal(assertAllowedSteamFileUrl(url), new URL(url).toString());
  }

  const blocked = [
    '',
    'http://steamusercontent.com/ugc/123',
    'https://evilsteamusercontent.com/ugc/123',
    'https://steamusercontent.com.evil.com/ugc/123',
    'https://user:pass@steamusercontent.com/ugc/123',
    'https://steamusercontent.com:8443/ugc/123',
    'https://127.0.0.1/file.vpk',
    'file:///etc/passwd',
  ];
  for (const url of blocked) {
    assert.equal(isAllowedSteamFileUrl(url), false, `Expected blocked: ${url}`);
    assert.throws(() => assertAllowedSteamFileUrl(url), (err) => err.code === 'DISALLOWED_URL');
  }
});

test('assertVpkFileName and inferWorkshopId', () => {
  assert.equal(assertVpkFileName('123456.vpk'), '123456.vpk');
  assert.equal(assertVpkFileName('Dark Carnival Remix.vpk'), 'Dark Carnival Remix.vpk');

  for (const bad of ['../a.vpk', 'a/b.vpk', 'a\\b.vpk', '.hidden.vpk', '-dash.vpk', 'map.txt', 'CON.vpk', 'a.panel-tmp', 'a.vpk ']) {
    assert.throws(() => assertVpkFileName(bad), (err) => err.code === 'PATH_ESCAPE', `Expected reject for ${bad}`);
  }

  assert.equal(inferWorkshopId('123456789.vpk'), '123456789');
  assert.equal(inferWorkshopId('123456789.VPK'), '123456789');
  assert.equal(inferWorkshopId('custom_map.vpk'), null);
  assert.equal(inferWorkshopId('123_v2.vpk'), null);
});

test('mapping store serializes concurrent writes atomically and persists across reload', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-wsstore-'));
  try {
    const file = path.join(dir, 'workshop-maps.json');
    const store = createWorkshopMappingStore(file);
    await store.load();

    await Promise.all([
      store.set('111.vpk', { publishedfileid: '111', title: 'Map A', timeUpdated: 100, method: 'steamcmd', installedBy: 'admin' }),
      store.set('222.vpk', { publishedfileid: '222', title: 'Map B', timeUpdated: 200, method: 'file_url', installedBy: 'admin' }),
      store.set('CustomMap.vpk', { publishedfileid: '333', title: 'Map C', timeUpdated: 300, method: 'linked', installedBy: 'admin' }),
    ]);

    // Reload from disk with a fresh instance
    const reloaded = createWorkshopMappingStore(file);
    await reloaded.load();
    assert.equal(reloaded.get('111.vpk').title, 'Map A');
    assert.equal(reloaded.get('222.vpk').method, 'file_url');
    assert.equal(reloaded.get('custommap.vpk').publishedfileid, '333');
    assert.equal(reloaded.findByPublishedId('333').file, 'CustomMap.vpk');

    assert.equal(await reloaded.remove('222.vpk'), true);
    assert.equal(reloaded.get('222.vpk'), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('update-check comparison rules: stored timeUpdated, inferred mtime, removed, and manual link rule', () => {
  const checkedAt = '2026-12-06T00:00:00.000Z';

  // Panel-installed item uses stored timeUpdated
  const up1 = computeUpdateStatus(
    { inferred: false, timeUpdated: 1000, mtime: 5000 * 1000 },
    { removed: false, consumerAppId: 550, timeUpdated: 1500, checkedAt },
  );
  assert.equal(up1.available, true);
  assert.equal(up1.removed, false);

  const up2 = computeUpdateStatus(
    { inferred: false, timeUpdated: 1500, mtime: 500 * 1000 },
    { removed: false, consumerAppId: 550, timeUpdated: 1500, checkedAt },
  );
  assert.equal(up2.available, false);

  // Inferred item uses file mtime (in seconds)
  const infAvail = computeUpdateStatus(
    { inferred: true, timeUpdated: null, mtime: 1000 * 1000 },
    { removed: false, consumerAppId: 550, timeUpdated: 1200, checkedAt },
  );
  assert.equal(infAvail.available, true);

  const infFresh = computeUpdateStatus(
    { inferred: true, timeUpdated: null, mtime: 1500 * 1000 },
    { removed: false, consumerAppId: 550, timeUpdated: 1200, checkedAt },
  );
  assert.equal(infFresh.available, false);

  // Removed item
  const rem = computeUpdateStatus(
    { inferred: false, timeUpdated: 1000, mtime: 1000 * 1000 },
    { removed: true, consumerAppId: 0, timeUpdated: 0, checkedAt },
  );
  assert.equal(rem.available, false);
  assert.equal(rem.removed, true);

  // Manual link rule: mtime >= remote -> store remote; mtime < remote -> store mtime (so update shows)
  assert.equal(computeManualLinkTimeUpdated(2000 * 1000, 1500), 1500);
  assert.equal(computeManualLinkTimeUpdated(1000 * 1000, 1500), 1000);
});

test('sanitizeLogLine strips ANSI/control chars and redacts passwords', () => {
  assert.equal(sanitizeLogLine('\x1b[32mSuccess!\x1b[0m\r'), 'Success!');
  assert.equal(sanitizeLogLine('hello\x00\x07world'), 'helloworld');
  assert.equal(sanitizeLogLine('+login anonymous +workshop_download_item 550 123'), '+login anonymous +workshop_download_item 550 123');
  assert.equal(sanitizeLogLine('+login myuser SuperSecret123 +quit'), '+login myuser *** +quit');
  assert.equal(sanitizeLogLine('rcon_password "hunter2" ok'), 'rcon_password *** ok');
  assert.equal(sanitizeLogLine('password=secretvalue'), 'password=***');
});

test('createMapCatalog.invalidate clears cached RCON results', async () => {
  let calls = 0;
  const catalog = createMapCatalog({
    rcon: {
      async exec() {
        calls += 1;
        return `PENDING:   (fs) c1m1_hotel.bsp\nPENDING:   (fs) custom_${calls}.bsp\n`;
      },
    },
    ttlMs: 60_000,
    refreshMinIntervalMs: 60_000,
  });

  const first = await catalog.get();
  assert.equal(calls, 1);
  assert.equal(first.groups.find((g) => g.id === 'custom').maps[0].name, 'custom_1');

  // Cached hit
  const second = await catalog.get();
  assert.equal(calls, 1);
  assert.equal(second.groups.find((g) => g.id === 'custom').maps[0].name, 'custom_1');

  // Invalidate -> forces re-query
  catalog.invalidate();
  const third = await catalog.get();
  assert.equal(calls, 2);
  assert.equal(third.groups.find((g) => g.id === 'custom').maps[0].name, 'custom_2');
});
