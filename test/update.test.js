'use strict';

const assert = require('node:assert/strict');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const { compareVersions, isNewer, parseVersion } = require('../src/update/version');
const { parseChecksumFile, verifyFileSha256 } = require('../src/update/checksum');
const { extractZipSafe } = require('../src/update/zip-safe');
const { lockfileChanged, pruneBackups, shouldSkipRel } = require('../src/update/tree');
const { runPreparedUpdate } = require('../src/update/engine');
const { assertPublicDownloadUrl } = require('../src/update/download');
const { buildRestartSpec, detectWindowMode, killPidOnly } = require('../src/update/restart');
const { selectReleaseAssets } = require('../src/update/release');

function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const raw = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data || '');
    const method = file.method == null ? 0 : file.method;
    const stored = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const payload = file.payload || stored;
    const crc = file.crc == null ? (zlib.crc32(raw) >>> 0) : file.crc;
    const compressedSize = file.compressedSize == null ? payload.length : file.compressedSize;
    const uncompressedSize = file.uncompressedSize == null ? raw.length : file.uncompressedSize;
    const flags = file.flags || 0;
    const mode = file.mode == null ? (file.name.endsWith('/') ? 0o040755 : 0o100644) : file.mode;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    const localBytes = Buffer.concat([local, name, payload]);
    locals.push(localBytes);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode * 0x10000) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));
    offset += localBytes.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
}

test('version comparison follows semver and ignores a leading v', () => {
  assert.equal(parseVersion('v1.2.3').raw, '1.2.3');
  assert.equal(parseVersion('1.2.3+build.5').raw, '1.2.3');
  assert.equal(parseVersion('01.2.3'), null);
  assert.equal(parseVersion('1.2'), null);
  assert.equal(compareVersions('nope', '1.0.0'), null);
  assert.equal(compareVersions('1.0.0', 'v1.0.0'), 0);
  assert.equal(isNewer('v1.0.1', '1.0.0'), true);
  assert.equal(isNewer('1.0.0', 'v1.0.0'), false);
  assert.equal(isNewer('1.10.0', '1.9.0'), true);
  assert.equal(isNewer('1.0.0-rc.1', '1.0.0'), false);
  assert.equal(isNewer('1.0.0', '1.0.0-rc.1'), true);
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1);
  assert.equal(compareVersions('1.0.0-1', '1.0.0-alpha'), -1);
});

test('checksum file must name the asset exactly once', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-sum-'));
  const file = path.join(dir, 'l4d2-panel.zip');
  await fs.writeFile(file, 'zip-bytes');
  const hash = crypto.createHash('sha256').update('zip-bytes').digest('hex');
  const text = `${hash}  l4d2-panel.zip\n${'ab'.repeat(32)}  other.zip\n`;
  assert.equal(parseChecksumFile(text, 'l4d2-panel.zip'), hash);
  assert.equal(parseChecksumFile(`${hash} *l4d2-panel.zip\n`, 'l4d2-panel.zip'), hash);
  assert.equal(await verifyFileSha256(file, text, 'l4d2-panel.zip'), hash);
  await assert.rejects(() => verifyFileSha256(file, `${'cd'.repeat(32)}  l4d2-panel.zip\n`, 'l4d2-panel.zip'), (err) => err.code === 'UPDATE_CHECKSUM');
  assert.throws(
    () => parseChecksumFile(`${hash}  l4d2-panel.zip\n${hash}  l4d2-panel.zip\n`, 'l4d2-panel.zip'),
    (err) => err.code === 'UPDATE_CHECKSUM',
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test('zip extractor rejects traversal, absolute paths, symlinks, and bombs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-zip-'));
  const outside = path.join(dir, 'outside.txt');
  const dest = path.join(dir, 'stage');
  await fs.mkdir(dest);

  async function expectReject(zip, code = 'UPDATE_ZIP') {
    await assert.rejects(() => extractZipSafe(zip, dest), (err) => err.code === code);
  }

  await expectReject(buildZip([{ name: '../outside.txt', data: 'pwn' }]));
  await expectReject(buildZip([{ name: 'foo/../../outside.txt', data: 'pwn' }]));
  await expectReject(buildZip([{ name: '..\\outside.txt', data: 'pwn' }]));
  await expectReject(buildZip([{ name: '/tmp/outside.txt', data: 'pwn' }]));
  await expectReject(buildZip([{ name: 'C:/Windows/outside.txt', data: 'pwn' }]));
  await expectReject(buildZip([{ name: 'src/link', data: '../outside.txt', mode: 0o120777 }]));
  await expectReject(buildZip([{ name: 'src/secret.js.pem', data: 'nope', flags: 0x1 }]));
  await expectReject(buildZip([{
    name: 'src/bomb.js',
    data: 'tiny',
    method: 8,
    payload: Buffer.alloc(32),
    compressedSize: 32,
    uncompressedSize: 5 * 1024 * 1024,
  }]));
  await expectReject(buildZip([{ name: 'src/bad.js', data: 'hello', crc: 1 }]));
  assert.equal(await fs.access(outside).then(() => true).catch(() => false), false);
  assert.equal(await fs.access(path.join(dest, 'src', 'bad.js')).then(() => true).catch(() => false), false);

  const ok = buildZip([
    { name: 'src/', data: '' },
    { name: 'src/index.js', data: 'fresh', method: 8 },
    { name: 'public/app.js', data: 'ui' },
  ]);
  const written = await extractZipSafe(ok, dest);
  assert.deepEqual(written.sort(), ['public/app.js', 'src/index.js']);
  assert.equal(await fs.readFile(path.join(dest, 'src', 'index.js'), 'utf8'), 'fresh');
  assert.equal(shouldSkipRel('config.json'), true);
  assert.equal(shouldSkipRel('data/users.json'), true);
  assert.equal(shouldSkipRel('certs/key.pem'), true);
  assert.equal(shouldSkipRel('src/index.js'), false);
  await fs.rm(dir, { recursive: true, force: true });
});

test('failed health check rolls back code and node_modules without touching secrets', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-up-'));
  const panel = path.join(root, 'panel');
  const staging = path.join(root, 'staging');
  const backup = path.join(panel, 'data', 'update', 'backups', '20260101T000000Z-1.0.0');
  await writeTree(panel, {
    'package.json': '{"version":"1.0.0"}\n',
    'package-lock.json': 'lock-old\n',
    'src/index.js': 'old-index\n',
    'src/obsolete.js': 'gone\n',
    'public/app.js': 'old-ui\n',
    'config.json': 'SECRET\n',
    '.env': 'TOKEN\n',
    'data/keep': 'yes\n',
    'data/certs/cert.pem': 'CERT\n',
    'node_modules/pkg/index.js': 'oldnm\n',
    'certs/root.pem': 'ROOTPEM\n',
    'notes.txt': 'keep-me\n',
  });
  await writeTree(staging, {
    'package.json': '{"version":"1.1.0"}\n',
    'package-lock.json': 'lock-new\n',
    'src/index.js': 'new-index\n',
    'src/update/new.js': 'added\n',
    'public/app.js': 'new-ui\n',
    'config.json': 'EVIL\n',
    '.env': 'EVIL\n',
    'data/keep': 'NO\n',
    'data/certs/cert.pem': 'EVILCERT\n',
    'node_modules/pkg/index.js': 'newnm\n',
    'certs/root.pem': 'EVILPEM\n',
    'evil.pem': 'EVILFILE\n',
  });
  const audits = [];
  const killed = [];
  const dead = new Set();
  const stamps = {};
  const result = await runPreparedUpdate({
    panelRoot: panel,
    stagingDir: staging,
    backupDir: backup,
    previousPid: 999999,
    currentVersion: '1.0.0',
    targetVersion: '1.1.0',
    npmCi: true,
    windowMode: 'hidden',
    nodePath: process.execPath,
    port: 9,
    healthTimeoutMs: 40,
    stabilityMs: 0,
    pollMs: 1,
    waitTimeoutMs: 20,
    keepBackups: 2,
    sleep: async () => {},
    pidAlive: (pid) => (pid === 111 || pid === 222) && !dead.has(pid),
    killPid: (pid) => {
      killed.push(pid);
      dead.add(pid);
    },
    readStamp: async () => (stamps.pid ? { ...stamps } : null),
    startPanel: async (version) => {
      stamps.pid = version === '1.1.0' ? 111 : 222;
      stamps.version = version;
    },
    healthCheck: async (version) => version === '1.0.0',
    runNpmCi: async () => {
      await writeTree(panel, { 'node_modules/pkg/index.js': 'newnm\n' });
    },
    auditWrite: async (entry) => { audits.push(entry); },
    logger: () => {},
  });
  assert.equal(result.rolledBack, true);
  assert.equal(result.ok, true);
  assert.deepEqual(killed, [111]);
  assert.equal(await fs.readFile(path.join(panel, 'src', 'index.js'), 'utf8'), 'old-index\n');
  assert.equal(await fs.readFile(path.join(panel, 'src', 'obsolete.js'), 'utf8'), 'gone\n');
  assert.equal(await fs.access(path.join(panel, 'src', 'update', 'new.js')).then(() => true).catch(() => false), false);
  assert.equal(await fs.readFile(path.join(panel, 'config.json'), 'utf8'), 'SECRET\n');
  assert.equal(await fs.readFile(path.join(panel, '.env'), 'utf8'), 'TOKEN\n');
  assert.equal(await fs.readFile(path.join(panel, 'data', 'keep'), 'utf8'), 'yes\n');
  assert.equal(await fs.readFile(path.join(panel, 'data', 'certs', 'cert.pem'), 'utf8'), 'CERT\n');
  assert.equal(await fs.readFile(path.join(panel, 'certs', 'root.pem'), 'utf8'), 'ROOTPEM\n');
  assert.equal(await fs.readFile(path.join(panel, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'oldnm\n');
  assert.equal(await fs.readFile(path.join(panel, 'notes.txt'), 'utf8'), 'keep-me\n');
  assert.equal(await fs.access(path.join(panel, 'evil.pem')).then(() => true).catch(() => false), false);
  assert.equal(audits.some((entry) => entry.action === 'update.rollback' && entry.ok), true);
  assert.equal(await lockfileChanged(panel, staging), true);
  await fs.rm(root, { recursive: true, force: true });
});

test('a healthy update keeps secrets and drops removed managed files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-up-ok-'));
  const panel = path.join(root, 'panel');
  const staging = path.join(root, 'staging');
  const backup = path.join(panel, 'data', 'update', 'backups', '20260101T000000Z-1.0.0');
  await writeTree(panel, {
    'package.json': '{"version":"1.0.0"}\n',
    'package-lock.json': 'same-lock\n',
    'src/index.js': 'old-index\n',
    'src/obsolete.js': 'gone\n',
    'config.json': 'SECRET\n',
    'data/keep': 'yes\n',
    'node_modules/pkg/index.js': 'oldnm\n',
    'notes.txt': 'keep-me\n',
  });
  await writeTree(staging, {
    'package.json': '{"version":"1.2.0"}\n',
    'package-lock.json': 'same-lock\n',
    'src/index.js': 'new-index\n',
    'config.json': 'EVIL\n',
    'data/keep': 'NO\n',
  });
  const stamps = {};
  let npmCalls = 0;
  const result = await runPreparedUpdate({
    panelRoot: panel,
    stagingDir: staging,
    backupDir: backup,
    previousPid: 999999,
    currentVersion: '1.0.0',
    targetVersion: '1.2.0',
    npmCi: false,
    windowMode: 'visible',
    nodePath: process.execPath,
    port: 9,
    healthTimeoutMs: 50,
    stabilityMs: 0,
    pollMs: 1,
    waitTimeoutMs: 20,
    keepBackups: 2,
    sleep: async () => {},
    pidAlive: (pid) => pid === 50,
    killPid: () => { throw new Error('should not kill'); },
    readStamp: async () => (stamps.pid ? { ...stamps } : null),
    startPanel: async (version) => {
      stamps.pid = 50;
      stamps.version = version;
    },
    healthCheck: async (version) => version === '1.2.0',
    runNpmCi: async () => { npmCalls += 1; },
    logger: () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.rolledBack, false);
  assert.equal(npmCalls, 0);
  assert.equal(await lockfileChanged(panel, staging), false);
  assert.equal(await fs.readFile(path.join(panel, 'src', 'index.js'), 'utf8'), 'new-index\n');
  assert.equal(await fs.access(path.join(panel, 'src', 'obsolete.js')).then(() => true).catch(() => false), false);
  assert.equal(await fs.readFile(path.join(panel, 'config.json'), 'utf8'), 'SECRET\n');
  assert.equal(await fs.readFile(path.join(panel, 'data', 'keep'), 'utf8'), 'yes\n');
  assert.equal(await fs.readFile(path.join(panel, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'oldnm\n');
  assert.equal(await fs.readFile(path.join(panel, 'notes.txt'), 'utf8'), 'keep-me\n');
  const backupParent = path.join(panel, 'data', 'update', 'backups');
  await fs.mkdir(path.join(backupParent, '20200101T000000Z-0.1.0'), { recursive: true });
  await fs.mkdir(path.join(backupParent, '20210101T000000Z-0.2.0'), { recursive: true });
  await fs.mkdir(path.join(backupParent, '20220101T000000Z-0.3.0'), { recursive: true });
  const removed = await pruneBackups(backupParent, 2);
  assert.equal(removed.length >= 2, true);
  const left = await fs.readdir(backupParent);
  assert.equal(left.length, 2);
  await fs.rm(root, { recursive: true, force: true });
});

test('restart command uses an argument array and refuses shell metacharacters', () => {
  const visible = buildRestartSpec({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    panelRoot: 'D:\\l4d2-panel',
    windowMode: 'visible',
    platform: 'win32',
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
  });
  assert.equal(visible.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(visible.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(visible.args[3], /^start "L4D2 Panel" /);
  assert.match(visible.args[3], /src\/index.js$/);
  assert.equal(visible.args[3].includes('srcds'), false);
  assert.equal(visible.windowsVerbatimArguments, true);
  const hidden = buildRestartSpec({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    panelRoot: 'D:\\l4d2-panel',
    windowMode: 'hidden',
    platform: 'win32',
  });
  assert.equal(hidden.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(hidden.args, ['src/index.js']);
  assert.equal(hidden.windowsHide, true);
  assert.throws(() => buildRestartSpec({
    nodePath: 'C:\\evil&calc\\node.exe',
    panelRoot: 'D:\\l4d2-panel',
    windowMode: 'visible',
    platform: 'win32',
  }), (err) => err.code === 'UPDATE_PATH');
  assert.equal(detectWindowMode({ PANEL_WINDOW: 'hidden' }, { isTTY: true }), 'hidden');
  assert.equal(detectWindowMode({}, { isTTY: true }), 'visible');
  assert.equal(detectWindowMode({}, {}), 'hidden');
  assert.doesNotThrow(() => killPidOnly(2147483646));
  assert.equal(assertPublicDownloadUrl('https://github.com/Laughalone/l4d2-panel/releases/download/v1.0.0/l4d2-panel.zip').hostname, 'github.com');
  assert.doesNotThrow(() => assertPublicDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset-2e65be/x'));
  assert.throws(() => assertPublicDownloadUrl('http://github.com/a.zip'), (err) => err.code === 'UPDATE_URL');
  assert.throws(() => assertPublicDownloadUrl('https://evil.example/a.zip'), (err) => err.code === 'UPDATE_URL');
  assert.throws(() => assertPublicDownloadUrl('https://user:pass@github.com/a.zip'), (err) => err.code === 'UPDATE_URL');
  const selected = selectReleaseAssets({
    tag_name: 'v1.2.3',
    body: '說明',
    html_url: 'https://github.com/Laughalone/l4d2-panel/releases/tag/v1.2.3',
    assets: [
      { name: 'l4d2-panel.zip', browser_download_url: 'https://github.com/Laughalone/l4d2-panel/releases/download/v1.2.3/l4d2-panel.zip' },
      { name: 'SHA256SUMS', browser_download_url: 'https://github.com/Laughalone/l4d2-panel/releases/download/v1.2.3/SHA256SUMS' },
    ],
  }, { assetName: 'l4d2-panel.zip', checksumName: 'SHA256SUMS' });
  assert.equal(selected.version, '1.2.3');
  assert.equal(selected.notes, '說明');
});

test('missing update config keeps the public repo default', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-upd-cfg-'));
  const configPath = path.join(dir, 'config.json');
  await fs.writeFile(configPath, JSON.stringify({ port: 8443 }));
  const config = loadConfig({ panelRoot: dir, configPath, skipEnv: true, quiet: true });
  assert.equal(config.update.repo, 'Laughalone/l4d2-panel');
  assert.equal(config.update.intervalHours, 6);
  assert.equal(config.update.enabled, true);
  assert.equal(config.update.keepBackups, 3);
  await fs.rm(dir, { recursive: true, force: true });
});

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

test('update apply is admin-only, checks the password, and spawns the helper without a shell', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-up-http-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  await fs.mkdir(path.join(panel, 'scripts'), { recursive: true });
  await fs.copyFile(path.join(__dirname, '..', 'scripts', 'apply-update.js'), path.join(panel, 'scripts', 'apply-update.js'));
  const zipBuf = buildZip([
    { name: 'package.json', data: '{"name":"l4d2-panel","version":"9.9.9"}\n' },
    { name: 'src/index.js', data: 'next\n' },
  ]);
  const hash = crypto.createHash('sha256').update(zipBuf).digest('hex');
  const sums = `${hash}  l4d2-panel.zip\n`;
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    assert.equal(opts.shell, false);
    assert.equal(opts.detached, true);
    assert.equal(Array.isArray(args), true);
    assert.equal(args.every((arg) => typeof arg === 'string'), true);
    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {};
    process.nextTick(() => child.emit('spawn'));
    return child;
  };
  const downloadImpl = async (url, dest) => {
    const body = url.endsWith('SHA256SUMS') ? sums : zipBuf;
    await fs.writeFile(dest, body);
    return { bytes: Buffer.byteLength(body) };
  };
  const fetchImpl = async (url, opts) => {
    assert.match(String(url), /^https:\/\/api\.github\.com\/repos\/Laughalone\/l4d2-panel\/releases\/latest$/);
    assert.equal(opts.headers['User-Agent'], 'l4d2-panel');
    return {
      status: 200,
      ok: true,
      json: async () => ({
        tag_name: 'v9.9.9',
        body: '修好啟動。',
        html_url: 'https://github.com/Laughalone/l4d2-panel/releases/tag/v9.9.9',
        assets: [
          { name: 'l4d2-panel.zip', browser_download_url: 'https://github.com/Laughalone/l4d2-panel/releases/download/v9.9.9/l4d2-panel.zip' },
          { name: 'SHA256SUMS', browser_download_url: 'https://github.com/Laughalone/l4d2-panel/releases/download/v9.9.9/SHA256SUMS' },
        ],
      }),
    };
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
  const ctx = await buildContext(config, { fetchImpl, spawnImpl, downloadImpl });
  await fs.writeFile(path.join(panel, 'config.json'), 'SECRET\n');
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);
  const port = server.address().port;
  ctx.updates.setListenPort(port);
  const jar = {};
  try {
    const unauth = await request(port, { path: '/api/update' });
    assert.equal(unauth.status, 401);
    const setup = await request(port, { path: '/api/setup-status' });
    cookieJar(setup, jar);
    assert.equal(setup.json.version, '1.0.0');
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
    const csrf = login.json.csrfToken;
    const authHeaders = {
      'content-type': 'application/json',
      cookie: cookieHeader(jar),
      'x-csrf-token': csrf,
    };
    const noCsrf = await request(port, {
      method: 'POST',
      path: '/api/update/apply',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(jar) },
      body: JSON.stringify({ confirm: true, password: 'correcthorsebattery' }),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.code, 'CSRF');
    const checked = await request(port, {
      method: 'POST',
      path: '/api/update/check',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(checked.status, 200);
    assert.equal(checked.json.updateAvailable, true);
    assert.equal(checked.json.latestVersion, '9.9.9');
    assert.match(checked.json.notes, /修好啟動/);
    const badPassword = await request(port, {
      method: 'POST',
      path: '/api/update/apply',
      headers: authHeaders,
      body: JSON.stringify({ confirm: true, password: 'not-the-password' }),
    });
    assert.equal(badPassword.status, 401);
    assert.equal(calls.length, 0);
    const applied = await request(port, {
      method: 'POST',
      path: '/api/update/apply',
      headers: authHeaders,
      body: JSON.stringify({ confirm: true, password: 'correcthorsebattery' }),
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.json.restarting, true);
    assert.equal(applied.json.targetVersion, '9.9.9');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0].endsWith(`${path.sep}apply-update.js`), true);
    assert.equal(calls[0].args.some((arg) => arg.includes('&') || arg.includes('|')), false);
    const manifest = JSON.parse(await fs.readFile(calls[0].args[1], 'utf8'));
    assert.equal(manifest.targetVersion, '9.9.9');
    assert.equal(manifest.currentVersion, '1.0.0');
    assert.equal(manifest.npmCi, false);
    assert.equal(manifest.previousPid, process.pid);
    assert.equal(await fs.readFile(path.join(panel, 'config.json'), 'utf8'), 'SECRET\n');
    assert.equal(await fs.readFile(path.join(panel, 'data', 'update', 'staging', 'src', 'index.js'), 'utf8'), 'next\n');
    const usersFile = path.join(panel, 'data', 'users.json');
    const users = JSON.parse(await fs.readFile(usersFile, 'utf8'));
    users.users[0].role = 'viewer';
    await fs.writeFile(usersFile, JSON.stringify(users));
    await ctx.users.load();
    const forbidden = await request(port, {
      method: 'POST',
      path: '/api/update/apply',
      headers: authHeaders,
      body: JSON.stringify({ confirm: true, password: 'correcthorsebattery' }),
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.json.code, 'FORBIDDEN');
    assert.equal(calls.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
