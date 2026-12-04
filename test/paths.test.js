'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { resolveInside, isInside } = require('../src/safe-path');
const { PanelError, explainFsError } = require('../src/errors');

async function makeTree() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-path-'));
  const cfg = path.join(root, 'cfg');
  await fs.mkdir(path.join(cfg, 'sub'), { recursive: true });
  await fs.writeFile(path.join(cfg, 'server.cfg'), 'hostname "ok"\n');
  await fs.writeFile(path.join(cfg, 'sub', 'core.cfg'), 'ok\n');
  await fs.writeFile(path.join(cfg, '設定.cfg'), '中文\n');
  await fs.writeFile(path.join(root, 'secret.txt'), 'SECRET');
  return { root, cfg };
}

test('allows files inside the allowlisted root', async () => {
  const { root, cfg } = await makeTree();
  const direct = await resolveInside(cfg, 'server.cfg');
  const nested = await resolveInside(cfg, 'sub/core.cfg');
  const unicode = await resolveInside(cfg, '設定.cfg');
  assert.equal(path.basename(direct.abs), 'server.cfg');
  assert.equal(path.basename(nested.abs), 'core.cfg');
  assert.equal(await fs.readFile(unicode.abs, 'utf8'), '中文\n');
  assert.equal(isInside(cfg, direct.abs), true);
  assert.equal(isInside(cfg, cfg), true);
  assert.equal(isInside(cfg, path.join(root, 'cfg-extra')), false);
  await fs.rm(root, { recursive: true, force: true });
});

test('rejects traversal, absolute paths, encoded dots, and reserved names', async () => {
  const { root, cfg } = await makeTree();
  const bad = [
    '../secret.txt',
    '..\\secret.txt',
    'sub/../../secret.txt',
    'sub\\..\\..\\secret.txt',
    '/etc/passwd',
    'C:\\Windows\\system32\\drivers\\etc\\hosts',
    'server.cfg\0.txt',
    '%2e%2e/%2e%2e/secret.txt',
    'foo//bar.cfg',
    '.git/config',
    '',
    '.',
    'CON.cfg',
    'foo/../../secret.txt',
  ];
  for (const rel of bad) {
    await assert.rejects(resolveInside(cfg, rel), (err) => err instanceof PanelError && err.code === 'PATH_ESCAPE');
  }
  await fs.rm(root, { recursive: true, force: true });
});

test('treats backslashes as separators', async () => {
  const { root, cfg } = await makeTree();
  const resolved = await resolveInside(cfg, 'sub\\core.cfg');
  assert.equal(path.basename(resolved.abs), 'core.cfg');
  await fs.rm(root, { recursive: true, force: true });
});

test('rejects symlinks', async () => {
  const { root, cfg } = await makeTree();
  const link = path.join(cfg, 'link.cfg');
  try {
    await fs.symlink(path.join(root, 'secret.txt'), link);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'ENOTSUP') {
      await fs.rm(root, { recursive: true, force: true });
      return;
    }
    throw err;
  }
  await assert.rejects(resolveInside(cfg, 'link.cfg'), (err) => err.code === 'PATH_ESCAPE');
  await fs.rm(root, { recursive: true, force: true });
});

test('explains read-only filesystem errors', () => {
  const err = explainFsError(Object.assign(new Error('denied'), { code: 'EACCES' }));
  assert.match(err.message, /唯讀|Google 雲端硬碟/);
  assert.equal(err.status, 409);
  assert.equal(explainFsError(new Error('other')), null);
});
