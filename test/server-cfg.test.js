'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { buildContext } = require('../src/server');
const { parseServerCfgValues, applyServerCfgUpdates } = require('../src/server-cfg');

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

test('server-cfg lossless update preserves comments, CRLF, custom lines, and keeps rcon_password when empty', () => {
  const orig = [
    '// My custom server.cfg header',
    'hostname "Old Server" // inline comment',
    'rcon_password "SecretRcon!"',
    'sm_cvar custom_plugin_cvar "42"',
    'sv_region 4',
    '',
  ].join('\r\n');

  const { values } = parseServerCfgValues(orig);
  assert.equal(values.hostname, 'Old Server');
  assert.equal(values.rcon_password, 'SecretRcon!');
  assert.equal(values.sv_region, '4');

  const updated = applyServerCfgUpdates(orig, {
    hostname: 'New L4D2 Server',
    rcon_password: '',
    sv_steamgroup: '123456',
  });
  assert.ok(updated.includes('\r\n'));
  assert.ok(updated.includes('// My custom server.cfg header'));
  assert.ok(updated.includes('hostname "New L4D2 Server" // inline comment'));
  assert.ok(updated.includes('rcon_password "SecretRcon!"'));
  assert.ok(updated.includes('sm_cvar custom_plugin_cvar "42"'));
  assert.ok(updated.includes('sv_steamgroup "123456"'));
});

test('HTTP server-cfg: operator reads redacted & gets 403 on save; owner saves with backup', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-srvcfg-'));
  const gameDir = path.join(tmp, 'l4d2', 'left4dead2');
  const dataDir = path.join(tmp, 'data');

  try {
    await fs.mkdir(path.join(gameDir, 'cfg'), { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(
      path.join(gameDir, 'cfg', 'server.cfg'),
      '// Header\nhostname "Initial"\nsv_password "roompass"\nrcon_password "topsecret"\nexec banned_user.cfg\n',
    );

    await fs.writeFile(path.join(tmp, 'config.json'), JSON.stringify({
      server: { root: path.join(tmp, 'l4d2'), gameDir, rcon: { host: '127.0.0.1', port: 27015, password: 'rcon' } },
      dataDir,
      stagingDir: path.join(dataDir, 'staging'),
      quiet: true,
    }));
    const config = await loadConfig({ panelRoot: tmp, env: {} });
    const ctx = await buildContext(config, {
      launch: { isRunning: async () => ({ running: false }), readArgs: async () => ({}) },
      rcon: { exec: async () => '' },
      publicStatus: { getPublic: async () => ({}), getAdmin: async () => ({}), refresh: async () => ({}) },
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
      assert.equal(res.status, 200);
      return {
        cookie: [baseCookie, cookieHeader(res.headers['set-cookie'])].filter(Boolean).join('; '),
        csrf: (res.json && res.json.csrfToken) || csrf0,
      };
    }

    try {
      const owner = await login('owner1', 'OwnerPassword#12345');
      const op = await login('op1', 'OperPassword#123456');

      // Operator reads with secrets masked and gets 403 on POST
      const opGet = await request(port, { path: '/api/server-cfg', headers: { cookie: op.cookie } });
      assert.equal(opGet.status, 200);
      assert.equal(opGet.json.values.hostname, 'Initial');
      assert.equal(opGet.json.values.sv_password, '***');
      assert.equal(opGet.json.values.rcon_password, '***');

      const opSave = await request(port, {
        method: 'POST',
        path: '/api/server-cfg',
        headers: { 'content-type': 'application/json', cookie: op.cookie, 'x-csrf-token': op.csrf },
        body: JSON.stringify({ values: { hostname: 'Hacked' } }),
      });
      assert.equal(opSave.status, 403);

      // Owner saves cleanly with backup & preserves custom exec line and rcon_password
      const saveRes = await request(port, {
        method: 'POST',
        path: '/api/server-cfg',
        headers: { 'content-type': 'application/json', cookie: owner.cookie, 'x-csrf-token': owner.csrf },
        body: JSON.stringify({ values: { hostname: 'Updated Server', sv_hibernate_when_empty: '0', rcon_password: '' } }),
      });
      assert.equal(saveRes.status, 200, saveRes.raw);
      assert.ok(saveRes.json.backupId);
      const savedText = await fs.readFile(path.join(gameDir, 'cfg', 'server.cfg'), 'utf8');
      assert.ok(savedText.includes('hostname "Updated Server"'));
      assert.ok(savedText.includes('rcon_password "topsecret"'));
      assert.ok(savedText.includes('exec banned_user.cfg'));
      assert.ok(savedText.includes('sv_hibernate_when_empty "0"'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
