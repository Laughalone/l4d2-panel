'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const { createEditLockStore } = require('../src/edit-locks');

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
    if (body != null) req.write(body);
    req.end();
  });
}

function cookieJar(res, jar) {
  for (const line of res.headers['set-cookie'] || []) {
    const pair = line.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq > 0) jar[pair.slice(0, eq)] = decodeURIComponent(pair.slice(eq + 1));
  }
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
}

async function login(port, username, password) {
  const jar = {};
  const setup = await request(port, { path: '/api/setup-status' });
  cookieJar(setup, jar);
  const res = await request(port, {
    method: 'POST',
    path: '/api/login',
    headers: {
      'content-type': 'application/json',
      cookie: cookieHeader(jar),
      'x-csrf-token': jar.l4d2_csrf,
    },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  cookieJar(res, jar);
  return {
    postHeaders: () => ({
      'content-type': 'application/json',
      cookie: cookieHeader(jar),
      'x-csrf-token': res.json.csrfToken,
    }),
  };
}

test('createEditLockStore tracks concurrent editors, normalizes paths, expires by TTL, and releases', () => {
  let clock = 1000;
  const store = createEditLockStore({ ttlMs: 5000, now: () => clock });

  assert.deepEqual(
    store.touch({ gameRel: 'cfg/sourcemod/Test.cfg', username: 'admin', sessionId: 's1', surface: 'plugin-cfg' }),
    [],
  );

  const bOthers = store.touch({
    gameRel: 'cfg\\sourcemod\\test.cfg',
    username: 'op1',
    role: 'operator',
    sessionId: 's2',
    surface: 'files',
  });
  assert.equal(bOthers.length, 1);
  assert.equal(bOthers[0].username, 'admin');
  assert.equal(bOthers[0].surface, 'plugin-cfg');

  // Advance past TTL: s1 & s2 expire when pruned
  clock += 6000;
  assert.deepEqual(
    store.listOthers({ gameRel: 'cfg/sourcemod/test.cfg', sessionId: 's3' }),
    [],
  );

  // Re-touch two files for s1 and release all
  store.touch({ gameRel: 'cfg/a.cfg', username: 'admin', sessionId: 's1', surface: 'files' });
  store.touch({ gameRel: 'cfg/b.cfg', username: 'admin', sessionId: 's1', surface: 'plugin-cfg' });
  assert.equal(store.release({ sessionId: 's1' }), 2);
  assert.deepEqual(store.listOthers({ gameRel: 'cfg/a.cfg', sessionId: 's2' }), []);
});

test('HTTP edit-locks warn across plugin and files surfaces, keep read-only viewers lock-free, and release on logout', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-edit-lock-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg', 'sourcemod'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  await fs.mkdir(path.join(panel, 'data'), { recursive: true });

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
  const ctx = await buildContext(config);
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const createdOp = await ctx.users.createOperator({ username: 'op1', createdBy: 'admin' });
  await ctx.users.changeOwnPassword('op1', createdOp.password, 'operatorpass1234');

  const { server } = await listen(ctx);
  const port = server.address().port;
  try {
    const owner = await login(port, 'admin', 'correcthorsebattery');
    const op = await login(port, 'op1', 'operatorpass1234');

    // Owner opens cfg/sourcemod/foo.cfg in plugin-cfg
    const t1 = await request(port, {
      method: 'POST',
      path: '/api/edit-locks/touch',
      headers: owner.postHeaders(),
      body: JSON.stringify({ path: 'cfg/sourcemod/foo.cfg', surface: 'plugin-cfg' }),
    });
    assert.equal(t1.status, 200);
    assert.equal(t1.json.writable, true);
    assert.deepEqual(t1.json.otherEditors, []);

    // Operator opens the same file in files (read-only surface for operator) -> sees owner, does NOT acquire a lock
    const t2 = await request(port, {
      method: 'POST',
      path: '/api/edit-locks/touch',
      headers: op.postHeaders(),
      body: JSON.stringify({ path: 'cfg/sourcemod/foo.cfg', surface: 'files' }),
    });
    assert.equal(t2.status, 200);
    assert.equal(t2.json.writable, false);
    assert.equal(t2.json.otherEditors.length, 1);
    assert.equal(t2.json.otherEditors[0].username, 'admin');

    // Operator opens in plugin-cfg (writable for operator) -> acquires lock and owner sees operator
    const t3 = await request(port, {
      method: 'POST',
      path: '/api/edit-locks/touch',
      headers: op.postHeaders(),
      body: JSON.stringify({ path: 'cfg/sourcemod/foo.cfg', surface: 'plugin-cfg' }),
    });
    assert.equal(t3.status, 200);
    assert.equal(t3.json.writable, true);
    assert.equal(t3.json.otherEditors.length, 1);
    assert.equal(t3.json.otherEditors[0].username, 'admin');

    const t4 = await request(port, {
      method: 'POST',
      path: '/api/edit-locks/touch',
      headers: owner.postHeaders(),
      body: JSON.stringify({ path: 'cfg/sourcemod/foo.cfg', surface: 'files' }),
    });
    assert.equal(t4.status, 200);
    assert.equal(t4.json.otherEditors.length, 1);
    assert.equal(t4.json.otherEditors[0].username, 'op1');

    // Operator logs out -> lock is released automatically
    const out = await request(port, {
      method: 'POST',
      path: '/api/logout',
      headers: op.postHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(out.status, 200);

    const t5 = await request(port, {
      method: 'POST',
      path: '/api/edit-locks/touch',
      headers: owner.postHeaders(),
      body: JSON.stringify({ path: 'cfg/sourcemod/foo.cfg', surface: 'files' }),
    });
    assert.equal(t5.status, 200);
    assert.deepEqual(t5.json.otherEditors, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
