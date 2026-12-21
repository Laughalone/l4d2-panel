'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const { createApp } = require('../src/app');

function request(port, { method = 'GET', path: urlPath = '/', headers = {}, body = null } = {}) {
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
        const buf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buf,
          raw: buf.toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function setupFastDlServer() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-fastdl-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  await fs.writeFile(path.join(game, 'cfg', 'server.cfg'), 'hostname "fastdl-test"\n');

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

  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    geoip: false,
    feedWatcher: false,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);

  return {
    root,
    panel,
    dataDir: config.resolved.dataDir,
    fastdlDir: path.join(config.resolved.dataDir, 'fastdl'),
    ctx,
    server,
    port: server.address().port,
    async close() {
      ctx.publicStatus.stop();
      ctx.tls.stop();
      ctx.updates.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

function assertSecurityHeaders(headers) {
  assert.match(headers['strict-transport-security'], /max-age=/);
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['referrer-policy'], 'no-referrer');
}

function assertNotHtmlOrIndex(res) {
  const ct = String(res.headers['content-type'] || '');
  assert.ok(!ct.toLowerCase().includes('text/html'), `expected non-HTML content-type, got: ${ct}`);
  assert.ok(!res.raw.includes('<!DOCTYPE html>') && !res.raw.includes('<html'), 'response must not contain index.html');
}

test('fastdl GET, HEAD, MIME types, Range 206/416/multi-range, caching, and security headers without login', async () => {
  const env = await setupFastDlServer();
  try {
    // buildContext should have created data/fastdl automatically
    const fastdlStat = await fs.stat(env.fastdlDir);
    assert.equal(fastdlStat.isDirectory(), true);

    const soundDir = path.join(env.fastdlDir, 'sound', 'music', 'lastman');
    await fs.mkdir(soundDir, { recursive: true });
    const mp3Payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const bz2Payload = Buffer.from('BZh91AY&SY-compressed-bytes');
    const wavPayload = Buffer.from('RIFF....WAVEfmt ');
    const oggPayload = Buffer.from('OggS-audio-data');
    const vpkPayload = Buffer.from([0x34, 0x12, 0xaa, 0x55, 0x01, 0x02]);
    const txtPayload = Buffer.from('soundscape data\n');

    await fs.writeFile(path.join(soundDir, 'lms_music.mp3'), mp3Payload);
    await fs.writeFile(path.join(soundDir, 'lms_music.mp3.bz2'), bz2Payload);
    await fs.writeFile(path.join(soundDir, 'alert.WAV'), wavPayload);
    await fs.writeFile(path.join(soundDir, 'theme.ogg'), oggPayload);
    await fs.writeFile(path.join(env.fastdlDir, 'custom_map.vpk'), vpkPayload);
    await fs.writeFile(path.join(env.fastdlDir, 'notes.txt'), txtPayload);
    await fs.writeFile(path.join(env.fastdlDir, 'empty.mp3'), Buffer.alloc(0));

    // Normal GET without login
    const getMp3 = await request(env.port, { path: '/fastdl/sound/music/lastman/lms_music.mp3' });
    assert.equal(getMp3.status, 200);
    assert.deepEqual(getMp3.buf, mp3Payload);
    assert.equal(getMp3.headers['content-type'], 'audio/mpeg');
    assert.equal(getMp3.headers['content-length'], String(mp3Payload.length));
    assert.equal(getMp3.headers['accept-ranges'], 'bytes');
    assert.equal(getMp3.headers['cache-control'], 'public, max-age=3600');
    assert.ok(getMp3.headers['last-modified']);
    assertSecurityHeaders(getMp3.headers);

    // .bz2 MIME type
    const getBz2 = await request(env.port, { path: '/fastdl/sound/music/lastman/lms_music.mp3.bz2' });
    assert.equal(getBz2.status, 200);
    assert.deepEqual(getBz2.buf, bz2Payload);
    assert.equal(getBz2.headers['content-type'], 'application/x-bzip2');
    assert.equal(getBz2.headers['content-length'], String(bz2Payload.length));

    // .wav (uppercase), .ogg, .vpk, .txt MIME types
    const getWav = await request(env.port, { path: '/fastdl/sound/music/lastman/alert.WAV' });
    assert.equal(getWav.status, 200);
    assert.equal(getWav.headers['content-type'], 'audio/wav');

    const getOgg = await request(env.port, { path: '/fastdl/sound/music/lastman/theme.ogg' });
    assert.equal(getOgg.status, 200);
    assert.equal(getOgg.headers['content-type'], 'audio/ogg');

    const getVpk = await request(env.port, { path: '/fastdl/custom_map.vpk' });
    assert.equal(getVpk.status, 200);
    assert.equal(getVpk.headers['content-type'], 'application/octet-stream');
    assert.deepEqual(getVpk.buf, vpkPayload);

    const getTxt = await request(env.port, { path: '/fastdl/notes.txt' });
    assert.equal(getTxt.status, 200);
    assert.equal(getTxt.headers['content-type'], 'application/octet-stream');

    // Empty file 200
    const getEmpty = await request(env.port, { path: '/fastdl/empty.mp3' });
    assert.equal(getEmpty.status, 200);
    assert.equal(getEmpty.headers['content-length'], '0');
    assert.equal(getEmpty.buf.length, 0);

    // HEAD returns headers and Content-Length with empty body
    const headMp3 = await request(env.port, { method: 'HEAD', path: '/fastdl/sound/music/lastman/lms_music.mp3' });
    assert.equal(headMp3.status, 200);
    assert.equal(headMp3.headers['content-type'], 'audio/mpeg');
    assert.equal(headMp3.headers['content-length'], String(mp3Payload.length));
    assert.equal(headMp3.headers['accept-ranges'], 'bytes');
    assert.equal(headMp3.headers['cache-control'], 'public, max-age=3600');
    assert.equal(headMp3.buf.length, 0);
    assertSecurityHeaders(headMp3.headers);

    // Single Range -> 206 Partial Content
    const rangeRes = await request(env.port, {
      path: '/fastdl/sound/music/lastman/lms_music.mp3',
      headers: { Range: 'bytes=0-9' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers['content-range'], `bytes 0-9/${mp3Payload.length}`);
    assert.equal(rangeRes.headers['content-length'], '10');
    assert.equal(rangeRes.headers['accept-ranges'], 'bytes');
    assert.equal(rangeRes.headers['cache-control'], 'public, max-age=3600');
    assert.equal(rangeRes.raw, '0123456789');
    assertSecurityHeaders(rangeRes.headers);

    // Suffix Range -> 206
    const suffixRange = await request(env.port, {
      path: '/fastdl/sound/music/lastman/lms_music.mp3',
      headers: { Range: 'bytes=-4' },
    });
    assert.equal(suffixRange.status, 206);
    assert.equal(suffixRange.headers['content-range'], `bytes ${mp3Payload.length - 4}-${mp3Payload.length - 1}/${mp3Payload.length}`);
    assert.equal(suffixRange.raw, 'WXYZ');

    // Open-ended Range -> 206
    const openRange = await request(env.port, {
      path: '/fastdl/sound/music/lastman/lms_music.mp3',
      headers: { Range: 'bytes=32-' },
    });
    assert.equal(openRange.status, 206);
    assert.equal(openRange.raw, 'WXYZ');

    // Multi-range -> ignore Range and return full 200
    const multiRange = await request(env.port, {
      path: '/fastdl/sound/music/lastman/lms_music.mp3',
      headers: { Range: 'bytes=0-3, 10-15' },
    });
    assert.equal(multiRange.status, 200);
    assert.deepEqual(multiRange.buf, mp3Payload);
    assert.equal(multiRange.headers['content-length'], String(mp3Payload.length));

    // Unsatisfiable / invalid Range -> 416 with Content-Range: bytes */size and Cache-Control: no-store
    const badRanges = [
      `bytes=${mp3Payload.length}-${mp3Payload.length + 5}`,
      'bytes=10-5',
      'bytes=-0',
      'bytes=abc-def',
      'items=0-5',
    ];
    for (const range of badRanges) {
      const r416 = await request(env.port, {
        path: '/fastdl/sound/music/lastman/lms_music.mp3',
        headers: { Range: range },
      });
      assert.equal(r416.status, 416, `expected 416 for Range: ${range}`);
      assert.equal(r416.headers['content-range'], `bytes */${mp3Payload.length}`);
      assert.equal(r416.headers['cache-control'], 'no-store');
      assert.match(r416.headers['content-type'], /^text\/plain/i);
      assertNotHtmlOrIndex(r416);
      assertSecurityHeaders(r416.headers);
    }

    // Query string ignored cleanly
    const withQuery = await request(env.port, { path: '/fastdl/sound/music/lastman/lms_music.mp3?v=2' });
    assert.equal(withQuery.status, 200);
    assert.deepEqual(withQuery.buf, mp3Payload);
  } finally {
    await env.close();
  }
});

test('fastdl 404, 405, directory listing block, extension whitelist, traversal/symlink defense, and SPA fallback intact', async () => {
  const env = await setupFastDlServer();
  try {
    const soundDir = path.join(env.fastdlDir, 'sound');
    await fs.mkdir(soundDir, { recursive: true });
    await fs.writeFile(path.join(soundDir, 'ok.mp3'), 'audio');
    await fs.writeFile(path.join(soundDir, '.hidden.mp3'), 'hidden');
    await fs.writeFile(path.join(env.fastdlDir, 'secret.json'), '{"secret":true}');
    await fs.writeFile(path.join(env.fastdlDir, 'secret.json.bz2'), 'bz2-secret');
    await fs.writeFile(path.join(env.fastdlDir, 'bare.bz2'), 'bare-bz2');
    await fs.writeFile(path.join(env.fastdlDir, 'page.html'), '<h1>no</h1>');
    await fs.writeFile(path.join(env.fastdlDir, 'script.js'), 'alert(1)');
    await fs.writeFile(path.join(env.fastdlDir, 'server.cfg'), 'rcon_password "secret"');
    await fs.mkdir(path.join(env.fastdlDir, 'folder.mp3'), { recursive: true });

    // Non-existent .bz2 -> 404 plain text, never index.html
    const missingBz2 = await request(env.port, { path: '/fastdl/sound/ok.mp3.bz2' });
    assert.equal(missingBz2.status, 404);
    assert.match(missingBz2.headers['content-type'], /^text\/plain/i);
    assert.equal(missingBz2.headers['cache-control'], 'no-store');
    assertNotHtmlOrIndex(missingBz2);
    assertSecurityHeaders(missingBz2.headers);

    // Non-existent path -> 404, never index.html
    const missingFile = await request(env.port, { path: '/fastdl/sound/nope.mp3' });
    assert.equal(missingFile.status, 404);
    assert.equal(missingFile.headers['cache-control'], 'no-store');
    assertNotHtmlOrIndex(missingFile);

    // /fastdl and /fastdl/ and directory requests -> 404, never directory listing or index.html
    for (const dirPath of ['/fastdl', '/fastdl/', '/fastdl/sound', '/fastdl/sound/', '/fastdl/folder.mp3']) {
      const res = await request(env.port, { path: dirPath });
      assert.equal(res.status, 404, `expected 404 for ${dirPath}`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assertNotHtmlOrIndex(res);
      assert.ok(!res.raw.includes('ok.mp3'), `must not list directory for ${dirPath}`);
    }

    // Disallowed extensions -> 404
    for (const badExtPath of [
      '/fastdl/secret.json',
      '/fastdl/secret.json.bz2',
      '/fastdl/bare.bz2',
      '/fastdl/page.html',
      '/fastdl/script.js',
      '/fastdl/server.cfg',
    ]) {
      const res = await request(env.port, { path: badExtPath });
      assert.equal(res.status, 404, `expected 404 for ${badExtPath}`);
      assertNotHtmlOrIndex(res);
      assert.ok(!res.raw.includes('secret') && !res.raw.includes('rcon_password'));
    }

    // Create a file with an ALLOWED extension (.txt) outside fastdlDir to verify traversal/symlink blocks even allowed extensions
    await fs.writeFile(path.join(env.dataDir, 'outside.txt'), 'OUTSIDE_SECRET');

    // Path traversal, encoded dots/slashes/backslashes, double encoding, hidden files, reserved names, bad escapes
    const attackPaths = [
      '/fastdl/../users.json',
      '/fastdl/../outside.txt',
      '/fastdl/sound/../../users.json',
      '/fastdl/sound/../../outside.txt',
      '/fastdl/%2e%2e/users.json',
      '/fastdl/%2e%2e/outside.txt',
      '/fastdl/%2e%2e%2fusers.json',
      '/fastdl/%2e%2e%2foutside.txt',
      '/fastdl/..%5cusers.json',
      '/fastdl/..%5coutside.txt',
      '/fastdl/%252e%252e/users.json',
      '/fastdl/%252e%252e/outside.txt',
      '/fastdl/%252e%252e%252fusers.json',
      '/fastdl/sound/%2e%2e/%2e%2e/users.json',
      '/fastdl/sound//ok.mp3',
      '/fastdl/sound/./ok.mp3',
      '/fastdl/sound/.hidden.mp3',
      '/fastdl/sound/%2ehidden.mp3',
      '/fastdl/sound/ok.mp3.',
      '/fastdl/sound/ok.mp3%20',
      '/fastdl/sound/ok.mp3%00',
      '/fastdl/sound/ok%0a.mp3',
      '/fastdl/sound/ok:stream.mp3',
      '/fastdl/sound/ok%3astream.mp3',
      '/fastdl/CON.mp3',
      '/fastdl/nul/ok.mp3',
      '/fastdl/sound/%ZZ/ok.mp3',
      '/fastdl/sound/ok%25.mp3',
    ];
    for (const attack of attackPaths) {
      const res = await request(env.port, { path: attack });
      assert.equal(res.status, 404, `expected 404 for ${attack}`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assertNotHtmlOrIndex(res);
      assert.ok(
        !res.raw.includes('correcthorsebattery') && !res.raw.includes('"admin"') && !res.raw.includes('OUTSIDE_SECRET'),
        `must not leak data files for ${attack}`,
      );
    }

    // Symlink escaping fastdl -> 404 (both file symlink and directory symlink)
    const escapeLink = path.join(env.fastdlDir, 'escape.mp3');
    const escapeTxtLink = path.join(env.fastdlDir, 'escape.txt');
    const escapeDirLink = path.join(env.fastdlDir, 'escape-dir');
    let symlinkCreated = false;
    try {
      await fs.symlink(path.join(env.dataDir, 'users.json'), escapeLink);
      await fs.symlink(path.join(env.dataDir, 'outside.txt'), escapeTxtLink);
      await fs.symlink(env.dataDir, escapeDirLink, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'ENOTSUP') throw err;
    }
    if (symlinkCreated) {
      for (const linkPath of ['/fastdl/escape.mp3', '/fastdl/escape.txt', '/fastdl/escape-dir/outside.txt']) {
        const res = await request(env.port, { path: linkPath });
        assert.equal(res.status, 404, `expected 404 for symlink ${linkPath}`);
        assertNotHtmlOrIndex(res);
        assert.ok(!res.raw.includes('"admin"') && !res.raw.includes('OUTSIDE_SECRET'));
      }
    }

    // Disallowed HTTP methods -> 405 with Allow: GET, HEAD and Cache-Control: no-store
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await request(env.port, {
        method,
        path: '/fastdl/sound/ok.mp3',
        headers: { 'content-type': 'application/json' },
        body: '{invalid-json',
      });
      assert.equal(res.status, 405, `expected 405 for ${method}`);
      assert.equal(res.headers.allow, 'GET, HEAD');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.match(res.headers['content-type'], /^text\/plain/i);
      assertNotHtmlOrIndex(res);
      assertSecurityHeaders(res.headers);
    }

    // Non-existent non-fastdl path still falls back to SPA index.html
    const spa = await request(env.port, { path: '/some-nonexistent-spa-route' });
    assert.equal(spa.status, 200);
    assert.match(spa.headers['content-type'], /text\/html/i);
    assert.ok(spa.raw.includes('<!DOCTYPE html>') || spa.raw.includes('<html'));

    // Uppercase /FastDL is not intercepted by /fastdl and keeps existing SPA behavior
    const upper = await request(env.port, { path: '/FastDL/sound/ok.mp3' });
    assert.equal(upper.status, 200);
    assert.match(upper.headers['content-type'], /text\/html/i);
  } finally {
    await env.close();
  }
});

test('fastdl returns 404 without crashing when fastdl root directory does not exist', async () => {
  const env = await setupFastDlServer();
  try {
    await fs.rm(env.fastdlDir, { recursive: true, force: true });
    const res = await request(env.port, { path: '/fastdl/sound/music/lastman/lms_music.mp3' });
    assert.equal(res.status, 404);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.headers['content-type'], /^text\/plain/i);
    assertNotHtmlOrIndex(res);
    assertSecurityHeaders(res.headers);
  } finally {
    await env.close();
  }
});

test('fastdl supports symlinked fastdl root directory using realpath while blocking escapes', async () => {
  const env = await setupFastDlServer();
  try {
    const externalFastDl = path.join(env.root, 'external-fastdl');
    await fs.mkdir(path.join(externalFastDl, 'sound'), { recursive: true });
    await fs.writeFile(path.join(externalFastDl, 'sound', 'track.mp3'), 'EXTERNAL_MP3');
    await fs.writeFile(path.join(env.root, 'outside-root.txt'), 'NO_LEAK');

    await fs.rm(env.fastdlDir, { recursive: true, force: true });
    let symlinkCreated = false;
    try {
      await fs.symlink(externalFastDl, env.fastdlDir, process.platform === 'win32' ? 'junction' : 'dir');
      await fs.symlink(path.join(env.root, 'outside-root.txt'), path.join(externalFastDl, 'escape.txt'));
      symlinkCreated = true;
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'ENOTSUP') throw err;
    }

    if (symlinkCreated) {
      const ok = await request(env.port, { path: '/fastdl/sound/track.mp3' });
      assert.equal(ok.status, 200);
      assert.equal(ok.raw, 'EXTERNAL_MP3');
      assert.equal(ok.headers['content-type'], 'audio/mpeg');

      const escaped = await request(env.port, { path: '/fastdl/escape.txt' });
      assert.equal(escaped.status, 404);
      assertNotHtmlOrIndex(escaped);
      assert.ok(!escaped.raw.includes('NO_LEAK'));
    }
  } finally {
    await env.close();
  }
});

test('fastdl is disabled and returns 404 when ctx has no paths.dataDir', async () => {
  const env = await setupFastDlServer();
  const appWithoutDataDir = createApp({
    ...env.ctx,
    paths: { ...env.ctx.paths, dataDir: '' },
    publicDir: path.join(__dirname, '..', 'public'),
  });
  const server2 = https.createServer(
    {
      cert: await fs.readFile(env.ctx.config.resolved.certFile),
      key: await fs.readFile(env.ctx.config.resolved.keyFile),
    },
    appWithoutDataDir,
  );
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
  const port2 = server2.address().port;
  try {
    const resGet = await request(port2, { path: '/fastdl/sound/test.mp3' });
    assert.equal(resGet.status, 404);
    assertNotHtmlOrIndex(resGet);
    assert.equal(resGet.headers['cache-control'], 'no-store');

    const resPost = await request(port2, { method: 'POST', path: '/fastdl/sound/test.mp3' });
    assert.equal(resPost.status, 404);
    assertNotHtmlOrIndex(resPost);
  } finally {
    await new Promise((resolve) => server2.close(resolve));
    await env.close();
  }
});
