'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { buildContext } = require('../src/server');
const { writeZipFile, readZipEntries, sanitizeZipEntryName } = require('../src/zip-writer');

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

test('zip-writer round-trips UTF-8 entries and rejects traversal paths', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-zip-'));
  try {
    const zipPath = path.join(tmp, 'test.zip');
    await writeZipFile(zipPath, [
      { name: 'manifest.json', buf: Buffer.from('{"ok":true}') },
      { name: 'game/cfg/測試設定.cfg', buf: Buffer.from('hostname "L4D2 中文服"\r\n'.repeat(20)) },
    ]);
    const entries = await readZipEntries(zipPath);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].name, 'manifest.json');
    assert.equal(entries[1].name, 'game/cfg/測試設定.cfg');
    assert.ok(entries[1].data.toString('utf8').includes('L4D2 中文服'));

    assert.throws(() => sanitizeZipEntryName('../etc/passwd'));
    assert.throws(() => sanitizeZipEntryName('/abs/path.txt'));
    assert.throws(() => sanitizeZipEntryName('C:evil.txt'));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('HTTP server portable backup: owner-only, excludes workshop VPKs & secrets, cross-machine upload & restore', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-srvbk-'));
  const gameDir = path.join(tmp, 'l4d2', 'left4dead2');
  const dataDir = path.join(tmp, 'data');
  let serverRunningFlag = false;

  try {
    // Populate realistic L4D2 server files
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'plugins'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'configs'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'logs'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'addons', 'metamod'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'cfg', 'sourcemod'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'scripts', 'vscripts'), { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'demo.smx'), Buffer.from('SMX_BIN'));
    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'configs', 'admins_simple.ini'), '"STEAM_1:0:123" "99:z"\n');
    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'logs', 'L20261207.log'), 'SKIP_LOG');
    await fs.writeFile(path.join(gameDir, 'addons', 'metamod.vdf'), '"Plugin" {}\n');
    await fs.writeFile(path.join(gameDir, 'addons', '123456789.vpk'), Buffer.alloc(1024, 0x41));
    await fs.writeFile(path.join(gameDir, 'addons', 'my_custom_mod.vpk'), Buffer.alloc(512, 0x42));
    await fs.writeFile(path.join(gameDir, 'cfg', 'server.cfg'), 'hostname "Migration Test"\n');
    await fs.writeFile(path.join(gameDir, 'scripts', 'vscripts', 'director_base_addon.nut'), 'printl("ok");\n');

    await fs.writeFile(path.join(dataDir, 'plugin-sources.json'), JSON.stringify({ version: 1, sources: { 'demo.smx': { url: 'https://github.com/a/b' } } }));
    await fs.writeFile(path.join(dataDir, 'workshop-maps.json'), JSON.stringify({
      version: 1,
      items: {
        '123456789.vpk': { file: '123456789.vpk', publishedfileid: '123456789', title: 'Cool Custom Campaign' },
      },
    }));
    await fs.writeFile(path.join(dataDir, 'workshop.json'), JSON.stringify({ steamcmdPath: 'D:\\old_pc\\steamcmd.exe' }));

    await fs.writeFile(path.join(tmp, 'config.json'), JSON.stringify({
      server: { root: path.join(tmp, 'l4d2'), gameDir, rcon: { host: '127.0.0.1', port: 27015, password: 'rcon' } },
      dataDir,
      stagingDir: path.join(dataDir, 'staging'),
      quiet: true,
    }));
    const config = await loadConfig({ panelRoot: tmp, env: {} });
    const ctx = await buildContext(config, {
      launch: {
        isRunning: async () => ({ running: serverRunningFlag }),
        readArgs: async () => ({}),
      },
      rcon: { exec: async () => '' },
      publicStatus: { getPublic: async () => ({}), getAdmin: async () => ({}), refresh: async () => ({}) },
    });
    await ctx.users.setPassword('owner1', 'OwnerPassword#12345');
    await ctx.users.createOperator({ username: 'op1', createdBy: 'owner1' });
    await ctx.users.setPassword('op1', 'OperPassword#123456');

    const app = ctx.app;
    const server = http.createServer(app);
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
      const merged = [baseCookie, cookieHeader(res.headers['set-cookie'])].filter(Boolean).join('; ');
      return { cookie: merged, csrf: (res.json && res.json.csrfToken) || csrf0 };
    }

    try {
      const owner = await login('owner1', 'OwnerPassword#12345');
      const op = await login('op1', 'OperPassword#123456');

      const ownerPost = () => ({ 'content-type': 'application/json', cookie: owner.cookie, 'x-csrf-token': owner.csrf });

      // 1. Operator gets 403 on all server-backup routes
      const opList = await request(port, { path: '/api/server-backups', headers: { cookie: op.cookie } });
      assert.equal(opList.status, 403);
      const opCreate = await request(port, {
        method: 'POST',
        path: '/api/server-backups',
        headers: { 'content-type': 'application/json', cookie: op.cookie, 'x-csrf-token': op.csrf },
        body: JSON.stringify({}),
      });
      assert.equal(opCreate.status, 403);

      // 2. Owner creates portable backup (excluding workshop VPKs & custom VPKs by default)
      const createRes = await request(port, {
        method: 'POST',
        path: '/api/server-backups',
        headers: ownerPost(),
        body: JSON.stringify({ note: 'Before SM 1.12 upgrade', includeCustomVpks: false, includeLaunch: false }),
      });
      assert.equal(createRes.status, 200, createRes.raw);
      const backupId = createRes.json.backup.id;
      assert.equal(createRes.json.backup.workshopCount, 1);

      // 3. Download ZIP and inspect its contents
      const dlRes = await request(port, {
        path: `/api/server-backups/${encodeURIComponent(backupId)}/download`,
        headers: { cookie: owner.cookie },
      });
      assert.equal(dlRes.status, 200);
      const zipEntries = await readZipEntries(dlRes.buf);
      const names = new Set(zipEntries.map((e) => e.name));
      assert.ok(names.has('manifest.json'));
      assert.ok(names.has('game/addons/sourcemod/plugins/demo.smx'));
      assert.ok(names.has('game/addons/sourcemod/configs/admins_simple.ini'));
      assert.ok(names.has('game/addons/metamod.vdf'));
      assert.ok(names.has('game/cfg/server.cfg'));
      assert.ok(names.has('game/scripts/vscripts/director_base_addon.nut'));
      assert.ok(names.has('panel-data/plugin-sources.json'));
      assert.ok(names.has('panel-data/workshop-maps.json'));
      // Must exclude workshop VPK, logs, machine-specific workshop.json, users.json, sessions.json
      assert.ok(!names.has('game/addons/123456789.vpk'));
      assert.ok(!names.has('game/addons/my_custom_mod.vpk'));
      assert.ok(!names.has('game/addons/sourcemod/logs/L20261207.log'));
      assert.ok(!names.has('panel-data/workshop.json'));
      assert.ok(!names.has('panel-data/users.json'));
      assert.ok(!names.has('panel-data/sessions.json'));

      // 4. Simulate clean new PC: wipe gameDir custom files, set NEW steamcmdPath in workshop.json
      await fs.rm(gameDir, { recursive: true, force: true });
      await fs.mkdir(gameDir, { recursive: true });
      await fs.writeFile(path.join(dataDir, 'workshop.json'), JSON.stringify({ steamcmdPath: 'C:\\new_pc\\steamcmd.exe' }));
      await fs.rm(path.join(dataDir, 'plugin-sources.json'), { force: true });

      // Upload downloaded ZIP as cross-machine import
      const upRes = await request(port, {
        method: 'POST',
        path: '/api/server-backups/upload',
        headers: {
          'content-type': 'application/octet-stream',
          cookie: owner.cookie,
          'x-csrf-token': owner.csrf,
          'x-backup-filename': encodeURIComponent(backupId),
        },
        body: dlRes.buf,
      });
      assert.equal(upRes.status, 200, upRes.raw);
      const importId = upRes.json.importId;
      assert.equal(upRes.json.missingWorkshopItems.length, 1);
      assert.equal(upRes.json.missingWorkshopItems[0].publishedfileid, '123456789');

      // 5. Restore rejects bad password (401) and rejects running server (409)
      const badPwd = await request(port, {
        method: 'POST',
        path: '/api/server-backups/restore',
        headers: ownerPost(),
        body: JSON.stringify({ importId, password: 'WrongPassword!' }),
      });
      assert.equal(badPwd.status, 401);

      serverRunningFlag = true;
      const runBlock = await request(port, {
        method: 'POST',
        path: '/api/server-backups/restore',
        headers: ownerPost(),
        body: JSON.stringify({ importId, password: 'OwnerPassword#12345' }),
      });
      assert.equal(runBlock.status, 409);
      serverRunningFlag = false;

      // 6. Restore succeeds when stopped, preserves new PC steamcmdPath, and reports missing workshop maps
      const restRes = await request(port, {
        method: 'POST',
        path: '/api/server-backups/restore',
        headers: ownerPost(),
        body: JSON.stringify({ importId, password: 'OwnerPassword#12345' }),
      });
      assert.equal(restRes.status, 200, restRes.raw);
      assert.ok(restRes.json.gameFilesRestored >= 5);
      assert.equal(restRes.json.missingWorkshopItems.length, 1);

      const restoredCfg = await fs.readFile(path.join(gameDir, 'cfg', 'server.cfg'), 'utf8');
      assert.ok(restoredCfg.includes('Migration Test'));
      const newPcWorkshop = JSON.parse(await fs.readFile(path.join(dataDir, 'workshop.json'), 'utf8'));
      assert.equal(newPcWorkshop.steamcmdPath, 'C:\\new_pc\\steamcmd.exe');

      // 7. Delete local backup
      const delRes = await request(port, {
        method: 'DELETE',
        path: `/api/server-backups/${encodeURIComponent(backupId)}`,
        headers: ownerPost(),
      });
      assert.equal(delRes.status, 200);
      assert.equal(delRes.json.removed, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
