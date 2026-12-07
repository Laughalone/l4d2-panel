'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { buildContext } = require('../src/server');
const { writeZipFile } = require('../src/zip-writer');
const {
  parseSmVersionOutput,
  parseSmVersionInc,
  parseMetaVersionOutput,
  parseSmExtsListOutput,
  parseDropFilename,
  isProtectedUpgradePath,
  parseLimetechBuildHtml,
  parseExtensionSourceUrl,
} = require('../src/platform-manager');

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

test('platform-manager parsers and protected config path checks', () => {
  assert.deepEqual(
    parseSmVersionOutput('SourceMod Version Information:\n SourceMod Version: 1.12.0.7177\n'),
    { branch: '1.12', version: '1.12.0.7177', build: 7177 },
  );
  assert.deepEqual(
    parseSmVersionInc('#define SOURCEMOD_VERSION "1.12.0.7177"\n'),
    { branch: '1.12', version: '1.12.0.7177', build: 7177 },
  );
  assert.deepEqual(
    parseMetaVersionOutput('Metamod:Source version 1.12.0-dev+1219\n'),
    { branch: '1.12', version: '1.12.0+1219', build: 1219 },
  );

  const exts = parseSmExtsListOutput([
    '[SM] Displaying 2 extensions:',
    '[01] Automatic Updater (1.12.0.7177): Updates SourceMod gamedata files',
    '[02] <FAILED> file "actions.ext.2.l4d2.dll": Could not find interface',
  ].join('\n'));
  assert.equal(exts.length, 2);
  assert.equal(exts[0].status, 'loaded');
  assert.equal(exts[1].status, 'failed');
  assert.equal(exts[1].file, 'actions.ext.2.l4d2.dll');

  assert.deepEqual(
    parseDropFilename('sourcemod', 'sourcemod-1.12.0-git7264-windows.zip'),
    { fileName: 'sourcemod-1.12.0-git7264-windows.zip', branch: '1.12', version: '1.12.0.7264', build: 7264 },
  );
  assert.deepEqual(
    parseDropFilename('metamod', 'mmsource-1.12.0-git1231-windows.zip'),
    { fileName: 'mmsource-1.12.0-git1231-windows.zip', branch: '1.12', version: '1.12.0+1231', build: 1231 },
  );

  assert.equal(isProtectedUpgradePath('sourcemod', 'addons/sourcemod/configs/admins_simple.ini'), true);
  assert.equal(isProtectedUpgradePath('sourcemod', 'cfg/sourcemod/sourcemod.cfg'), true);
  assert.equal(isProtectedUpgradePath('sourcemod', 'addons/sourcemod/bin/sourcemod.dll'), false);
  assert.equal(isProtectedUpgradePath('metamod', 'addons/metamod/metaplugins.ini'), true);

  const lt = parseLimetechBuildHtml('<tr class="success"><td><a href="files/accelerator-2.6.0-git167-64931dd-windows.zip">2.6.0-64931dd</a></td></tr>');
  assert.equal(lt.latestTag, '2.6.0-git167 (64931dd)');
  assert.equal(lt.downloadUrl, 'https://builds.limetech.io/files/accelerator-2.6.0-git167-64931dd-windows.zip');
  assert.equal(parseExtensionSourceUrl('https://builds.limetech.io/?p=accelerator').kind, 'limetech');
  assert.equal(parseExtensionSourceUrl('https://github.com/asherkin/accelerator').kind, 'github');
  assert.equal(parseExtensionSourceUrl('https://forums.alliedmods.net/showthread.php?t=315602').kind, 'alliedmodders');
  assert.deepEqual(
    parseDropFilename('sourcemod', 'sourcemod-1.13.0-git7499-windows.zip'),
    { fileName: 'sourcemod-1.13.0-git7499-windows.zip', branch: '1.13', version: '1.13.0.7499', build: 7499 },
  );
  assert.deepEqual(
    parseDropFilename('metamod', 'mmsource-2.0.0-git1494-windows.zip'),
    { fileName: 'mmsource-2.0.0-git1494-windows.zip', branch: '2.0', version: '2.0.0+1494', build: 1494 },
  );
});

test('HTTP platform manager: owner-only, check updates, auto-backup before upgrade, preserves user configs', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-plat-'));
  const gameDir = path.join(tmp, 'l4d2', 'left4dead2');
  const dataDir = path.join(tmp, 'data');
  let serverRunning = false;

  try {
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'configs'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'extensions'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'include'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'addons', 'sourcemod', 'bin'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'addons', 'metamod'), { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'configs', 'admins_simple.ini'), '"MY_ADMIN" "99:z"\n');
    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'scripting', 'include', 'version.inc'), '#define SOURCEMOD_VERSION "1.12.0.7177"\n');
    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'bin', 'sourcemod.dll'), Buffer.from('OLD_DLL'));
    await fs.writeFile(path.join(gameDir, 'addons', 'sourcemod', 'extensions', 'actions.ext.2.l4d2.dll'), Buffer.from('EXT_DLL'));

    // Build mock official SourceMod 1.12.0-git7264 zip
    const smZipPath = path.join(tmp, 'mock-sm.zip');
    await writeZipFile(smZipPath, [
      { name: 'addons/sourcemod/bin/sourcemod.dll', buf: Buffer.from('NEW_DLL_7264') },
      { name: 'addons/sourcemod/scripting/include/version.inc', buf: Buffer.from('#define SOURCEMOD_VERSION "1.12.0.7264"\n') },
      { name: 'addons/sourcemod/configs/admins_simple.ini', buf: Buffer.from('// DEFAULT EMPTY ADMINS\n') },
    ]);
    const smZipBuf = await fs.readFile(smZipPath);

    const mockFetch = async (url) => {
      if (url === 'https://sm.alliedmods.net/smdrop/1.12/sourcemod-latest-windows') {
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Buffer.from('sourcemod-1.12.0-git7264-windows.zip\n') };
      }
      if (url === 'https://sm.alliedmods.net/smdrop/1.12/sourcemod-1.12.0-git7264-windows.zip') {
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => smZipBuf };
      }
      if (url === 'https://mms.alliedmods.net/mmsdrop/1.12/mmsource-latest-windows') {
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Buffer.from('mmsource-1.12.0-git1231-windows.zip\n') };
      }
      if (url === 'https://github.com/BHaType/L4D2-Actions/releases/latest') {
        return { ok: false, status: 302, headers: new Map([['location', 'https://github.com/BHaType/L4D2-Actions/releases/tag/v3.5.0']]), arrayBuffer: async () => Buffer.alloc(0) };
      }
      if (url === 'https://builds.limetech.io/?p=accelerator') {
        const ltHtml = '<tr class="success"><td><a href="files/accelerator-2.6.0-git167-64931dd-windows.zip">2.6.0-64931dd</a></td></tr>';
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Buffer.from(ltHtml) };
      }
      return { ok: false, status: 404, headers: new Map(), arrayBuffer: async () => Buffer.alloc(0) };
    };

    await fs.writeFile(path.join(tmp, 'config.json'), JSON.stringify({
      server: { root: path.join(tmp, 'l4d2'), gameDir, rcon: { host: '127.0.0.1', port: 27015, password: 'rcon' } },
      dataDir,
      stagingDir: path.join(dataDir, 'staging'),
      quiet: true,
    }));
    const config = await loadConfig({ panelRoot: tmp, env: {} });
    const ctx = await buildContext(config, {
      launch: { isRunning: async () => ({ running: serverRunning }), readArgs: async () => ({}) },
      rcon: {
        exec: async (cmd) => {
          if (cmd === 'sm version') return 'SourceMod Version: 1.12.0.7177\n';
          if (cmd === 'meta version') return 'Metamod:Source version 1.12.0-dev+1219\n';
          if (cmd === 'sm exts list') {
            return [
              '[SM] Displaying 2 extensions:',
              '[01] Automatic Updater (1.12.0.7177): Updates SourceMod gamedata files',
              '[02] Accelerator (2.6.0-manual): SRCDS Crash Handler',
              '[03] <FAILED> file "actions.ext.2.l4d2.dll": Could not find interface',
            ].join('\n');
          }
          return '';
        },
      },
      publicStatus: { getPublic: async () => ({}), getAdmin: async () => ({}), refresh: async () => ({}) },
      platformFetch: mockFetch,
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

      // 1. Operator gets 403
      const opStatus = await request(port, { path: '/api/platform/status', headers: { cookie: op.cookie } });
      assert.equal(opStatus.status, 403);

      // 2. Link extension GitHub source & check updates
      const linkExt = await request(port, {
        method: 'POST',
        path: '/api/platform/extensions/link',
        headers: ownerPost(),
        body: JSON.stringify({ key: 'actions', url: 'https://github.com/BHaType/L4D2-Actions' }),
      });
      assert.equal(linkExt.status, 200, linkExt.raw);
      const linkLt = await request(port, {
        method: 'POST',
        path: '/api/platform/extensions/link',
        headers: ownerPost(),
        body: JSON.stringify({ key: 'accelerator', url: 'https://builds.limetech.io/?p=accelerator' }),
      });
      assert.equal(linkLt.status, 200, linkLt.raw);

      const chkRes = await request(port, {
        method: 'POST',
        path: '/api/platform/check',
        headers: ownerPost(),
        body: JSON.stringify({ smBranch: '1.12', mmsBranch: '1.12' }),
      });
      assert.equal(chkRes.status, 200, chkRes.raw);
      assert.equal(chkRes.json.sourcemod.build, 7177);
      assert.equal(chkRes.json.lastCheck.sourcemod.updateAvailable, true);
      assert.equal(chkRes.json.lastCheck.sourcemod.latest.build, 7264);
      const autoExt = chkRes.json.extensions.find((e) => e.key === 'automatic_updater');
      assert.equal(autoExt && autoExt.isBundled, true);
      const actExt = chkRes.json.extensions.find((e) => e.key === 'actions');
      assert.equal(actExt && actExt.isBundled, false);
      assert.equal(actExt.source.latestTag, 'v3.5.0');
      const accExt = chkRes.json.extensions.find((e) => e.key === 'accelerator');
      assert.equal(accExt.isBundled, false);
      assert.equal(accExt.source.latestTag, '2.6.0-git167 (64931dd)');
      assert.equal(accExt.source.downloadUrl, 'https://builds.limetech.io/files/accelerator-2.6.0-git167-64931dd-windows.zip');

      // 3. Upgrade rejects running server (409) and wrong password (401)
      serverRunning = true;
      const runErr = await request(port, {
        method: 'POST',
        path: '/api/platform/upgrade',
        headers: ownerPost(),
        body: JSON.stringify({ target: 'sourcemod', branch: '1.12', password: 'OwnerPassword#12345' }),
      });
      assert.equal(runErr.status, 409);
      serverRunning = false;

      const badPwd = await request(port, {
        method: 'POST',
        path: '/api/platform/upgrade',
        headers: ownerPost(),
        body: JSON.stringify({ target: 'sourcemod', branch: '1.12', password: 'WrongPassword!' }),
      });
      assert.equal(badPwd.status, 401);

      // 4. Upgrade succeeds, auto-creates backup, updates DLL, and preserves admins_simple.ini
      const upgRes = await request(port, {
        method: 'POST',
        path: '/api/platform/upgrade',
        headers: ownerPost(),
        body: JSON.stringify({ target: 'sourcemod', branch: '1.12', backupFirst: true, password: 'OwnerPassword#12345' }),
      });
      assert.equal(upgRes.status, 200, upgRes.raw);
      assert.equal(upgRes.json.build, 7264);
      assert.ok(upgRes.json.backupId);
      assert.ok(upgRes.json.filesPreserved.includes('addons/sourcemod/configs/admins_simple.ini'));

      const dll = await fs.readFile(path.join(gameDir, 'addons', 'sourcemod', 'bin', 'sourcemod.dll'), 'utf8');
      assert.equal(dll, 'NEW_DLL_7264');
      const admins = await fs.readFile(path.join(gameDir, 'addons', 'sourcemod', 'configs', 'admins_simple.ini'), 'utf8');
      assert.equal(admins, '"MY_ADMIN" "99:z"\n');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
