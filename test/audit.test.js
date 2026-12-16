'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const {
  createAudit,
  isSystemAuditUser,
  isSystemAuditEntry,
  normalizeAuditScope,
} = require('../src/audit');
const { createAutoStart } = require('../src/autostart');
const { createLogs } = require('../src/logs');

test('isSystemAuditUser / isSystemAuditEntry classify strictly by user field, not action name', () => {
  assert.equal(isSystemAuditUser('system'), true);
  assert.equal(isSystemAuditUser('SYSTEM'), true);
  assert.equal(isSystemAuditUser('  System  '), true);

  assert.equal(isSystemAuditUser('admin'), false);
  assert.equal(isSystemAuditUser('op1'), false);
  assert.equal(isSystemAuditUser('system2'), false);
  assert.equal(isSystemAuditUser('unknown'), false);
  assert.equal(isSystemAuditUser(''), false);
  assert.equal(isSystemAuditUser('   '), false);
  assert.equal(isSystemAuditUser(null), false);
  assert.equal(isSystemAuditUser(undefined), false);

  // Same action name (tls.issue / update.check) separates cleanly by user
  assert.equal(isSystemAuditEntry({ user: 'system', action: 'tls.issue' }), true);
  assert.equal(isSystemAuditEntry({ user: 'admin', action: 'tls.issue' }), false);
  assert.equal(isSystemAuditEntry({ user: 'system', action: 'update.check' }), true);
  assert.equal(isSystemAuditEntry({ user: 'admin', action: 'update.check' }), false);
  // Missing / blank / unknown user stays non-system (e.g., blank-username login.fail)
  assert.equal(isSystemAuditEntry({ user: 'unknown', action: 'login.fail' }), false);
  assert.equal(isSystemAuditEntry({ user: '', action: 'login.fail' }), false);
  assert.equal(isSystemAuditEntry({ action: 'login.fail' }), false);
});

test('normalizeAuditScope handles valid, padded, uppercase, and fallback values', () => {
  assert.equal(normalizeAuditScope('user'), 'user');
  assert.equal(normalizeAuditScope('SYSTEM'), 'system');
  assert.equal(normalizeAuditScope('  all '), 'all');
  assert.equal(normalizeAuditScope('', 'user'), 'user');
  assert.equal(normalizeAuditScope('invalid', 'user'), 'user');
  assert.equal(normalizeAuditScope(null, 'all'), 'all');
  assert.equal(normalizeAuditScope(undefined), 'all');
});

test('audit.query separates user vs system scopes at read time without modifying legacy log files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-audit-scope-'));
  try {
    const auditFile = path.join(dir, 'audit.jsonl');
    // Pre-existing / legacy lines on disk (mixed real users, system, uppercase SYSTEM, unknown, blank/missing user)
    const legacyLines = [
      JSON.stringify({ ts: '2026-12-10T01:00:00.000Z', user: 'admin', ip: '1.2.3.4', action: 'login.ok', ok: true, detail: {} }),
      JSON.stringify({ ts: '2026-12-10T01:01:00.000Z', user: 'system', ip: '127.0.0.1', action: 'duckdns.update', ok: false, detail: {} }),
      JSON.stringify({ ts: '2026-12-10T01:02:00.000Z', user: 'admin', ip: '1.2.3.4', action: 'tls.issue', ok: true, detail: { manual: true } }),
      JSON.stringify({ ts: '2026-12-10T01:03:00.000Z', user: 'SYSTEM', ip: '127.0.0.1', action: 'tls.issue', ok: true, detail: { manual: false } }),
      JSON.stringify({ ts: '2026-12-10T01:04:00.000Z', user: 'op1', ip: '5.6.7.8', action: 'rcon', ok: true, detail: { command: 'status' } }),
      JSON.stringify({ ts: '2026-12-10T01:05:00.000Z', user: 'unknown', ip: '9.9.9.9', action: 'login.fail', ok: false, detail: { username: '' } }),
      JSON.stringify({ ts: '2026-12-10T01:06:00.000Z', user: '', ip: '9.9.9.9', action: 'login.lock', ok: false, detail: { username: '' } }),
      JSON.stringify({ ts: '2026-12-10T01:07:00.000Z', ip: '9.9.9.9', action: 'legacy.entry', ok: true, detail: {} }),
      JSON.stringify({ ts: '2026-12-10T01:08:00.000Z', user: 'system', ip: 'local', action: 'logs.purge', ok: true, detail: {} }),
    ];
    const originalContent = `${legacyLines.join('\n')}\n`;
    await fs.writeFile(auditFile, originalContent, 'utf8');

    const audit = createAudit(auditFile);

    // 1. scope='user': only human + unknown + legacy blank-user entries; users excludes 'system'
    const userRes = await audit.query({ limit: 200, scope: 'user' });
    assert.equal(userRes.scope, 'user');
    assert.deepEqual(userRes.counts, { user: 6, system: 3 });
    assert.equal(userRes.entries.length, 6);
    assert.equal(userRes.entries.some((e) => isSystemAuditEntry(e)), false);
    assert.deepEqual(userRes.users, ['admin', 'op1', 'unknown']);
    // Manual tls.issue stays in user tab
    assert.ok(userRes.entries.some((e) => e.action === 'tls.issue' && e.user === 'admin'));
    // Unknown / blank-user login attempts stay in user tab
    assert.ok(userRes.entries.some((e) => e.action === 'login.fail' && e.user === 'unknown'));
    assert.ok(userRes.entries.some((e) => e.action === 'login.lock'));
    assert.ok(userRes.entries.some((e) => e.action === 'legacy.entry'));

    // 2. scope='system': only system entries (case-insensitive)
    const sysRes = await audit.query({ limit: 200, scope: 'system' });
    assert.equal(sysRes.scope, 'system');
    assert.deepEqual(sysRes.counts, { user: 6, system: 3 });
    assert.equal(sysRes.entries.length, 3);
    assert.deepEqual(sysRes.entries.map((e) => e.action), ['logs.purge', 'tls.issue', 'duckdns.update']);
    assert.deepEqual(sysRes.users, ['system']);

    // 3. scope='all' & default query() & read(): backwards compatible, return everything
    const allRes = await audit.query({ limit: 200, scope: 'all' });
    const defaultRes = await audit.query({ limit: 200 });
    const readRes = await audit.read(200);
    assert.equal(allRes.entries.length, 9);
    assert.equal(defaultRes.entries.length, 9);
    assert.equal(readRes.length, 9);
    assert.deepEqual(allRes.users, ['admin', 'op1', 'system', 'unknown']);

    // 4. Existing user / action filters work together with scope
    const op1InUser = await audit.query({ limit: 200, scope: 'user', user: 'OP1' });
    assert.equal(op1InUser.entries.length, 1);
    assert.equal(op1InUser.entries[0].user, 'op1');
    assert.deepEqual(op1InUser.users, ['admin', 'op1', 'unknown']);

    const sysUserInUserScope = await audit.query({ limit: 200, scope: 'user', user: 'system' });
    assert.equal(sysUserInUserScope.entries.length, 0);

    const tlsInUser = await audit.query({ limit: 200, scope: 'user', action: 'tls.' });
    assert.equal(tlsInUser.entries.length, 1);
    assert.equal(tlsInUser.entries[0].user, 'admin');

    const tlsInSystem = await audit.query({ limit: 200, scope: 'system', action: 'tls.' });
    assert.equal(tlsInSystem.entries.length, 1);
    assert.equal(tlsInSystem.entries[0].user.toLowerCase(), 'system');

    // 5. Existing audit.jsonl file on disk is completely untouched
    const afterContent = await fs.readFile(auditFile, 'utf8');
    assert.equal(afterContent, originalContent);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('system log bursts do not crowd out human entries when querying scope=user with limit', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-audit-burst-'));
  try {
    const auditFile = path.join(dir, 'audit.jsonl');
    const audit = createAudit(auditFile);

    await audit.write({ user: 'admin', ip: '1.1.1.1', action: 'server.start', ok: true, detail: {} });
    await audit.write({ user: 'op1', ip: '2.2.2.2', action: 'changelevel', ok: true, detail: { map: 'c1m1_hotel' } });
    for (let i = 0; i < 30; i += 1) {
      await audit.write({ user: 'system', ip: '127.0.0.1', action: 'duckdns.update', ok: false, detail: { i } });
    }

    const userRes = await audit.query({ limit: 10, scope: 'user' });
    assert.equal(userRes.entries.length, 2);
    assert.deepEqual(userRes.entries.map((e) => e.action), ['changelevel', 'server.start']);
    assert.deepEqual(userRes.users, ['admin', 'op1']);
    assert.deepEqual(userRes.counts, { user: 2, system: 30 });

    const sysRes = await audit.query({ limit: 10, scope: 'system' });
    assert.equal(sysRes.entries.length, 10);
    assert.equal(sysRes.entries.every((e) => e.user === 'system'), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('autostart and log purge background jobs are classified under scope=system only', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-audit-bg-'));
  try {
    const auditFile = path.join(dir, 'audit.jsonl');
    const audit = createAudit(auditFile);

    await audit.write({ user: 'owner1', ip: '10.0.0.1', action: 'rcon', ok: true, detail: { command: 'status' } });

    const serverLogs = path.join(dir, 'game', 'logs');
    await fs.mkdir(serverLogs, { recursive: true });
    const oldLog = path.join(serverLogs, 'expired.log');
    await fs.writeFile(oldLog, 'old');
    const oldTime = new Date(Date.now() - 200 * 86400000);
    await fs.utimes(oldLog, oldTime, oldTime);
    const logs = createLogs({
      paths: { serverLogs, sourcemodLogs: path.join(dir, 'game', 'sm-logs') },
      retentionDays: 180,
      audit,
      quiet: true,
    });
    await logs.purgeExpired();

    const dataDir = path.join(dir, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    const autoStart = createAutoStart({
      paths: { dataDir },
      launch: { load: async () => ({}), start: async () => ({ args: [], pid: 1, portOpen: true }) },
      audit,
      bootKey: () => 54321,
      wait: async () => {},
      quiet: true,
    });
    await autoStart.savePrefs({ enabled: false, delaySec: 0 });
    await autoStart.runOnce();

    const userRes = await audit.query({ limit: 50, scope: 'user' });
    assert.equal(userRes.entries.length, 1);
    assert.equal(userRes.entries[0].user, 'owner1');
    assert.deepEqual(userRes.users, ['owner1']);

    const sysRes = await audit.query({ limit: 50, scope: 'system' });
    assert.deepEqual(sysRes.entries.map((e) => e.action).sort(), ['logs.purge', 'server.autostart']);
    assert.deepEqual(sysRes.users, ['system']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('UI labels rename audit view to 面板日誌 without altering server logs view', async () => {
  const html = await fs.readFile(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = await fs.readFile(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

  assert.ok(html.includes('<button type="button" data-nav="audit">面板日誌</button>'));
  assert.ok(html.includes('<h2>面板日誌</h2>'));
  assert.ok(html.includes('aria-label="面板日誌分類"'));
  assert.ok(html.includes('<button type="button" data-nav="logs">日誌</button>'));
  assert.equal(html.includes('操作紀錄'), false);

  assert.ok(js.includes('此使用者尚無操作紀錄。'));
  assert.ok(js.includes('尚無使用者操作紀錄。'));
  // v1.0.67: empty-state hints intentionally reuse 「操作紀錄」 wording; no other occurrence allowed.
  const rest = js.replace('此使用者尚無操作紀錄。', '').replace('尚無使用者操作紀錄。', '');
  assert.equal(rest.includes('操作紀錄'), false);
});
