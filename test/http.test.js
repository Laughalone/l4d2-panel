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
      body: JSON.stringify({ root: 'cfg', path: '../secret.txt', text: 'pwn', newline: 'lf', baseMtime: null }),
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
