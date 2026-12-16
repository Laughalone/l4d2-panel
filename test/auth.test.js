'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { hashPassword, verifyPassword } = require('../src/password');
const { createLockout } = require('../src/lockout');
const { createUserStore } = require('../src/users');

test('scrypt hashes verify and reject tampering', async () => {
  const hash = await hashPassword('correct horse');
  assert.match(hash, /^scrypt\$/);
  assert.equal(await verifyPassword('correct horse', hash), true);
  assert.equal(await verifyPassword('wrong horse!!', hash), false);
  assert.equal(await verifyPassword('correct horse', 'scrypt$16384$8$1$aaaa$bbbb'), false);
});

test('locks a username after repeated failures and expires', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-lock-'));
  let now = 10000;
  const options = {
    file: path.join(dir, 'lock.json'),
    maxFailures: 5,
    windowMs: 1000,
    lockoutMs: 1000,
    ipMaxFailures: 30,
    now: () => now,
  };
  const lock = createLockout(options);
  await lock.load();
  for (let i = 0; i < 4; i += 1) {
    const status = await lock.fail('Admin', '203.0.113.8');
    assert.equal(status.locked, false);
  }
  const locked = await lock.fail('admin', '203.0.113.8');
  assert.equal(locked.locked, true);
  assert.equal(lock.status('other', '198.51.100.9').locked, false);
  const reloaded = createLockout(options);
  await reloaded.load();
  assert.equal(reloaded.status('admin', '203.0.113.8').locked, true);
  await reloaded.success('admin', '203.0.113.8');
  assert.equal(reloaded.status('admin', '203.0.113.8').locked, false);
  for (let i = 0; i < 5; i += 1) await reloaded.fail('admin', '203.0.113.8');
  assert.equal(reloaded.status('admin', '203.0.113.8').locked, true);
  now += 1000;
  assert.equal(reloaded.status('admin', '203.0.113.8').locked, false);
  const again = await reloaded.fail('admin', '203.0.113.8');
  assert.equal(again.locked, false);
  await fs.rm(dir, { recursive: true, force: true });
});

test('set-password script writes a verifiable hash', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-pass-'));
  const configPath = path.join(dir, 'config.json');
  await fs.writeFile(configPath, JSON.stringify({ dataDir: path.join(dir, 'data') }));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'set-password.js'), 'admin'], {
    cwd: dir,
    env: { ...process.env, PANEL_CONFIG: configPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  child.stdin.end('correcthorsebattery\n');
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  const users = createUserStore(path.join(dir, 'data', 'users.json'));
  await users.load();
  const user = await users.verify('admin', 'correcthorsebattery');
  assert.equal(user.username, 'admin');
  assert.equal(user.role, 'owner');
  assert.equal(user.mustChangePassword, false);
  assert.equal(await users.verify('admin', 'not-the-password'), null);

  // Existing operator keeps role and clears mustChangePassword when updated via set-password CLI.
  await users.createOperator({ username: 'opcli', createdBy: 'admin' });
  assert.equal((await users.get('opcli')).mustChangePassword, true);
  const child2 = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'set-password.js'), 'opcli'], {
    cwd: dir,
    env: { ...process.env, PANEL_CONFIG: configPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr2 = '';
  child2.stderr.on('data', (chunk) => {
    stderr2 += chunk.toString();
  });
  child2.stdin.end('operatornewpassword123\n');
  const code2 = await new Promise((resolve) => child2.on('close', resolve));
  assert.equal(code2, 0, stderr2);
  await users.load();
  const opVerified = await users.verify('opcli', 'operatornewpassword123');
  assert.equal(opVerified.username, 'opcli');
  assert.equal(opVerified.role, 'operator');
  assert.equal(opVerified.mustChangePassword, false);
  await fs.rm(dir, { recursive: true, force: true });
});

test('set-password script rejects creating new reserved-name accounts but allows resetting existing ones', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-pass-reserved-'));
  const configPath = path.join(dir, 'config.json');
  const usersFile = path.join(dir, 'data', 'users.json');
  await fs.writeFile(configPath, JSON.stringify({ dataDir: path.join(dir, 'data') }));

  function runCli(username, stdinText = 'valid-new-password-123\n') {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'set-password.js'), username], {
        cwd: dir,
        env: { ...process.env, PANEL_CONFIG: configPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.stdin.end(stdinText);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }

  try {
    for (const bad of ['system', 'SYSTEM', '  system  ', 'unknown', '  Unknown  ']) {
      const res = await runCli(bad);
      assert.equal(res.code, 1, `expected exit 1 for ${JSON.stringify(bad)}`);
      assert.match(res.stderr, /保留名稱/);
    }

    // Seed an existing legacy 'system' account directly in users.json; CLI reset must still succeed.
    await fs.mkdir(path.dirname(usersFile), { recursive: true });
    const oldHash = await hashPassword('old-legacy-sys-pass-123');
    await fs.writeFile(usersFile, JSON.stringify({
      users: [
        { username: 'system', passwordHash: oldHash, role: 'owner', createdAt: null, updatedAt: null, lastLoginAt: null, mustChangePassword: true },
      ],
    }));

    const resetRes = await runCli('SYSTEM', 'new-legacy-sys-pass-456\n');
    assert.equal(resetRes.code, 0, resetRes.stderr);

    const users = createUserStore(usersFile);
    await users.load();
    const verified = await users.verify('system', 'new-legacy-sys-pass-456');
    assert.deepEqual(verified, { username: 'system', role: 'owner', mustChangePassword: false });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
