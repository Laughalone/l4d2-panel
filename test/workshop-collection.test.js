'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { buildContext } = require('../src/server');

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

function makeValidVpkBuf(tag = 'test') {
  const b = Buffer.alloc(64, 0);
  b.writeUInt32LE(0x55aa1234, 0);
  b.writeUInt32LE(1, 4);
  b.write(tag, 12, 'utf8');
  return b;
}

test('HTTP workshop collection inspect & batch download', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-wscoll-'));
  const gameDir = path.join(tmp, 'l4d2', 'left4dead2');
  const dataDir = path.join(tmp, 'data');
  const fakeSteamcmd = path.join(tmp, 'steamcmd.sh');

  try {
    await fs.mkdir(path.join(gameDir, 'addons'), { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(fakeSteamcmd, '#!/bin/sh\nexit 0\n');
    await fs.writeFile(path.join(dataDir, 'workshop.json'), JSON.stringify({ steamcmdPath: fakeSteamcmd }));

    const mockFetch = async (url, opts) => {
      if (url.includes('GetCollectionDetails')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            response: {
              collectiondetails: [{
                publishedfileid: '9000001',
                result: 1,
                children: [
                  { publishedfileid: '2001', filetype: 0 },
                  { publishedfileid: '2002', filetype: 0 },
                ],
              }],
            },
          }),
        };
      }
      if (url.includes('GetPublishedFileDetails')) {
        const bodyStr = String(opts && opts.body || '');
        const items = [];
        if (bodyStr.includes('9000001')) {
          items.push({ publishedfileid: '9000001', result: 1, consumer_app_id: 550, title: 'My L4D2 Map Pack', file_type: 2 });
        }
        if (bodyStr.includes('2001')) {
          items.push({ publishedfileid: '2001', result: 1, consumer_app_id: 550, title: 'Map One', file_size: 102400, time_updated: 1700000001, file_type: 0 });
        }
        if (bodyStr.includes('2002')) {
          items.push({ publishedfileid: '2002', result: 1, consumer_app_id: 550, title: 'Map Two', file_size: 204800, time_updated: 1700000002, file_type: 0 });
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ response: { publishedfiledetails: items } }),
          json: async () => ({ response: { publishedfiledetails: items } }),
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    };

    const fakeSteamcmdRunner = async ({ steamcmdPath, publishedfileid, onLog }) => {
      onLog(`Downloading ${publishedfileid}`);
      const contentDir = path.join(path.dirname(steamcmdPath), 'steamapps', 'workshop', 'content', '550', publishedfileid);
      await fs.mkdir(contentDir, { recursive: true });
      await fs.writeFile(path.join(contentDir, `${publishedfileid}.vpk`), makeValidVpkBuf(publishedfileid));
      return { ok: true, exitCode: 0 };
    };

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
      workshopFetch: mockFetch,
      workshopSteamcmdRunner: fakeSteamcmdRunner,
    });
    await ctx.users.setPassword('owner1', 'OwnerPassword#12345');

    const server = http.createServer(ctx.app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const init = await request(port, { path: '/api/setup-status' });
      const csrf0 = init.headers['set-cookie']?.find((c) => c.startsWith('l4d2_csrf='))?.split(';')[0].split('=')[1] || '';
      const baseCookie = cookieHeader(init.headers['set-cookie']);
      const loginRes = await request(port, {
        method: 'POST',
        path: '/api/login',
        headers: { 'content-type': 'application/json', cookie: baseCookie, 'x-csrf-token': csrf0 },
        body: JSON.stringify({ username: 'owner1', password: 'OwnerPassword#12345' }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = [baseCookie, cookieHeader(loginRes.headers['set-cookie'])].filter(Boolean).join('; ');
      const csrf = loginRes.json.csrfToken || csrf0;
      const postHeaders = () => ({ 'content-type': 'application/json', cookie, 'x-csrf-token': csrf });

      // 1. Inspect collection
      const insp = await request(port, {
        method: 'POST',
        path: '/api/workshop/collection/inspect',
        headers: postHeaders(),
        body: JSON.stringify({ input: 'https://steamcommunity.com/sharedfiles/filedetails/?id=9000001' }),
      });
      assert.equal(insp.status, 200, insp.raw);
      assert.equal(insp.json.title, 'My L4D2 Map Pack');
      assert.equal(insp.json.items.length, 2);
      assert.equal(insp.json.items[0].installed, false);

      // 2. Batch download both items
      const dl = await request(port, {
        method: 'POST',
        path: '/api/workshop/collection/download',
        headers: postHeaders(),
        body: JSON.stringify({ ids: ['2001', '2002'], confirm: true }),
      });
      assert.equal(dl.status, 200, dl.raw);

      let job = null;
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 30));
        const jRes = await request(port, { path: '/api/workshop/job', headers: { cookie } });
        job = jRes.json.job;
        if (job && (job.state === 'done' || job.state === 'failed')) break;
      }
      assert.equal(job.state, 'done', JSON.stringify(job));
      assert.equal(job.result.downloaded.length, 2);
      const v1 = await fs.stat(path.join(gameDir, 'addons', '2001.vpk'));
      const v2 = await fs.stat(path.join(gameDir, 'addons', '2002.vpk'));
      assert.ok(v1.isFile() && v2.isFile());
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
