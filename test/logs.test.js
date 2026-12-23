'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createLogs } = require('../src/logs');

const DAY_MS = 86400000;
const FIXED_NOW = Date.UTC(2026, 5, 1, 12, 0, 0);

async function touchWithMtime(file, content, mtimeMs) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
  const sec = mtimeMs / 1000;
  await fs.utimes(file, sec, sec);
}

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

test('categorizes server, console, and sourcemod logs, sorts newest first, and ignores chat subfolder', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-logs-list-'));
  try {
    const gameDir = path.join(root, 'game');
    const serverLogs = path.join(gameDir, 'logs');
    const sourcemodLogs = path.join(gameDir, 'addons', 'sourcemod', 'logs');
    const consoleLog = path.join(gameDir, 'console.log');

    await touchWithMtime(path.join(serverLogs, 'L0101000.log'), 'old server\n', FIXED_NOW - 10 * DAY_MS);
    await touchWithMtime(path.join(serverLogs, 'L0102000.txt'), 'new server\n', FIXED_NOW - 2 * DAY_MS);
    await touchWithMtime(consoleLog, 'console line\n', FIXED_NOW - 5 * DAY_MS);
    await touchWithMtime(path.join(sourcemodLogs, 'L20260501.log'), 'old sm\n', FIXED_NOW - 8 * DAY_MS);
    await touchWithMtime(path.join(sourcemodLogs, 'errors_20260531.log'), 'new sm\n', FIXED_NOW - 1 * DAY_MS);
    await touchWithMtime(path.join(sourcemodLogs, 'chat', 'chat_20260531.log'), 'chat\n', FIXED_NOW - 1000);
    await touchWithMtime(path.join(serverLogs, '.hidden.log'), 'hidden\n', FIXED_NOW - 1000);
    await touchWithMtime(path.join(serverLogs, 'notes.bak'), 'bak\n', FIXED_NOW - 1000);

    const logs = createLogs({
      paths: { serverLogs, sourcemodLogs, consoleLog },
    });

    const { files, groups } = await logs.listGrouped();
    assert.deepEqual(
      files.map((f) => `${f.root}:${f.name}`),
      [
        'sourcemod:errors_20260531.log',
        'server:L0102000.txt',
        'console:console.log',
        'sourcemod:L20260501.log',
        'server:L0101000.log',
      ],
    );
    assert.deepEqual(
      groups.server.map((f) => `${f.root}:${f.name}`),
      ['server:L0102000.txt', 'console:console.log', 'server:L0101000.log'],
    );
    assert.deepEqual(
      groups.sourcemod.map((f) => `${f.root}:${f.name}`),
      ['sourcemod:errors_20260531.log', 'sourcemod:L20260501.log'],
    );
    assert.ok(!files.some((f) => f.name.includes('chat')));

    const consoleTail = await logs.tail('console', 'console.log', 50);
    assert.equal(consoleTail.root, 'console');
    assert.equal(consoleTail.name, 'console.log');
    assert.match(consoleTail.text, /console line/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('purges expired logs strictly inside configured log dirs and audits each deletion', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-logs-purge-'));
  try {
    const gameDir = path.join(root, 'game');
    const panelRoot = path.join(root, 'panel');
    const dataDir = path.join(panelRoot, 'data');
    const serverLogs = path.join(gameDir, 'logs');
    const sourcemodLogs = path.join(gameDir, 'addons', 'sourcemod', 'logs');
    const consoleLog = path.join(gameDir, 'console.log');

    const cutoff = FIXED_NOW - 180 * DAY_MS;
    const justExpired = cutoff - 60 * 1000;
    const justInside = cutoff + 60 * 1000;
    const veryOld = FIXED_NOW - 400 * DAY_MS;

    const expiredServer = path.join(serverLogs, 'expired_server.log');
    const keptServer = path.join(serverLogs, 'kept_server.log');
    const expiredSm = path.join(sourcemodLogs, 'expired_sm.txt');
    const keptSm = path.join(sourcemodLogs, 'kept_sm.log');
    const chatFile = path.join(sourcemodLogs, 'chat', 'old_chat.log');
    const nonMatching = path.join(serverLogs, 'archive.bak');
    const dotFile = path.join(serverLogs, '.secret.log');
    const subdir = path.join(serverLogs, 'nested.log');
    const outsideTarget = path.join(gameDir, 'keep_target.log');
    const dataFile = path.join(dataDir, 'panel-stdout.log');
    const symlinkPath = path.join(serverLogs, 'linked_old.log');

    await touchWithMtime(expiredServer, 'expired server', justExpired);
    await touchWithMtime(keptServer, 'kept server', justInside);
    await touchWithMtime(expiredSm, 'expired sm', veryOld);
    await touchWithMtime(keptSm, 'kept sm', FIXED_NOW - 30 * DAY_MS);
    await touchWithMtime(chatFile, 'old chat', veryOld);
    await touchWithMtime(nonMatching, 'backup', veryOld);
    await touchWithMtime(dotFile, 'dot', veryOld);
    await fs.mkdir(subdir, { recursive: true });
    await touchWithMtime(outsideTarget, 'outside target', veryOld);
    await touchWithMtime(consoleLog, 'old console', veryOld);
    await touchWithMtime(dataFile, 'panel log', veryOld);
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideTarget, symlinkPath);
      symlinkCreated = true;
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'ENOTSUP' && err.code !== 'EACCES') throw err;
    }

    const audited = [];
    const audit = {
      async write(entry) {
        audited.push(entry);
      },
    };

    const logs = createLogs({
      paths: { serverLogs, sourcemodLogs, consoleLog, dataDir, panelRoot },
      retentionDays: 180,
      audit,
      dataDir,
      panelRoot,
      quiet: true,
      now: () => FIXED_NOW,
    });

    const result = await logs.purgeExpired();
    assert.equal(result.skipped, false);
    assert.equal(result.failed.length, 0);
    assert.deepEqual(
      result.deleted.map((d) => `${d.root}:${d.name}`).sort(),
      ['server:expired_server.log', 'sourcemod:expired_sm.txt'],
    );

    assert.equal(await exists(expiredServer), false);
    assert.equal(await exists(expiredSm), false);

    assert.equal(await exists(keptServer), true);
    assert.equal(await exists(keptSm), true);
    assert.equal(await exists(chatFile), true);
    assert.equal(await exists(nonMatching), true);
    assert.equal(await exists(dotFile), true);
    assert.equal(await exists(subdir), true);
    if (symlinkCreated) {
      assert.equal(await exists(symlinkPath), true);
    }
    assert.equal(await exists(outsideTarget), true);
    assert.equal(await exists(consoleLog), true);
    assert.equal(await exists(dataFile), true);

    assert.equal(audited.length, 2);
    for (const entry of audited) {
      assert.equal(entry.user, 'system');
      assert.equal(entry.ip, 'local');
      assert.equal(entry.action, 'logs.purge');
      assert.equal(entry.ok, true);
      assert.ok(entry.detail.root === 'server' || entry.detail.root === 'sourcemod');
      assert.equal(typeof entry.detail.name, 'string');
      assert.equal(typeof entry.detail.size, 'number');
      assert.equal(typeof entry.detail.mtime, 'number');
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('retentionDays 0 deletes nothing and missing log directories do not throw', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-logs-zero-'));
  try {
    const serverLogs = path.join(root, 'game', 'logs');
    const missingSm = path.join(root, 'game', 'addons', 'sourcemod', 'logs');
    const oldFile = path.join(serverLogs, 'ancient.log');
    await touchWithMtime(oldFile, 'ancient', FIXED_NOW - 500 * DAY_MS);

    const audited = [];
    const audit = { async write(entry) { audited.push(entry); } };

    const disabledLogs = createLogs({
      paths: { serverLogs, sourcemodLogs: missingSm, consoleLog: path.join(root, 'game', 'console.log') },
      retentionDays: 0,
      audit,
      quiet: true,
      now: () => FIXED_NOW,
    });
    const disabledRes = await disabledLogs.purgeExpired();
    assert.equal(disabledRes.skipped, true);
    assert.equal(disabledRes.deleted.length, 0);
    assert.equal(await exists(oldFile), true);
    assert.equal(audited.length, 0);

    const missingLogs = createLogs({
      paths: {
        serverLogs: path.join(root, 'no-such-server-logs'),
        sourcemodLogs: missingSm,
        consoleLog: path.join(root, 'no-console.log'),
      },
      retentionDays: 180,
      audit,
      quiet: true,
      now: () => FIXED_NOW,
    });
    const missingRes = await missingLogs.purgeExpired();
    assert.equal(missingRes.deleted.length, 0);
    assert.equal(missingRes.failed.length, 0);
    assert.deepEqual(await missingLogs.list(), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('skips configured log directories that resolve inside panelRoot or dataDir', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-logs-safe-'));
  try {
    const panelRoot = path.join(root, 'panel');
    const dataDir = path.join(panelRoot, 'data');
    const badServerLogs = path.join(dataDir, 'logs');
    const badSmLogs = path.join(panelRoot, 'logs');
    const f1 = path.join(badServerLogs, 'old1.log');
    const f2 = path.join(badSmLogs, 'old2.log');
    await touchWithMtime(f1, 'one', FIXED_NOW - 400 * DAY_MS);
    await touchWithMtime(f2, 'two', FIXED_NOW - 400 * DAY_MS);

    const audited = [];
    const logs = createLogs({
      paths: { serverLogs: badServerLogs, sourcemodLogs: badSmLogs, consoleLog: path.join(root, 'console.log'), dataDir, panelRoot },
      retentionDays: 180,
      audit: { async write(entry) { audited.push(entry); } },
      dataDir,
      panelRoot,
      quiet: true,
      now: () => FIXED_NOW,
    });

    const result = await logs.purgeExpired();
    assert.equal(result.deleted.length, 0);
    assert.equal(audited.length, 0);
    assert.equal(await exists(f1), true);
    assert.equal(await exists(f2), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
