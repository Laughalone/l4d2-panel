'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const { createUserStore } = require('../src/users');
const { createSessions } = require('../src/sessions');
const { createAudit } = require('../src/audit');
const { createLogs } = require('../src/logs');
const { createAutoStart } = require('../src/autostart');
const {
  generatePassword,
  assertPasswordPolicy,
  assertUsername,
  assertNewUsername,
  isReservedUsername,
  hashPassword,
} = require('../src/password');

function request(port, { method = 'GET', path: urlPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (body != null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['content-length'] = Buffer.byteLength(body);
    }
    const req = https.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: reqHeaders,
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

async function loginAs(port, username, password) {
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
  cookieJar(res, jar);
  return {
    res,
    jar,
    csrf: res.json?.csrfToken || '',
    headers(extra = {}) {
      return {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': res.json?.csrfToken || '',
        ...extra,
      };
    },
  };
}

async function setupServer(extras = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-accounts-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });
  await fs.writeFile(path.join(game, 'cfg', 'server.cfg'), 'hostname "test"\n');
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
          password: 'panel-rcon-secret',
          autoReadFromServerCfg: false,
          timeoutMs: 500,
        },
      },
      dataDir: path.join(panel, 'data'),
      stagingDir: path.join(panel, 'staging'),
    },
  });
  const ctx = await buildContext(config, {
    publicDir: path.join(__dirname, '..', 'public'),
    ...extras,
  });
  const { server } = await listen(ctx);
  return {
    root,
    panel,
    game,
    ctx,
    server,
    port: server.address().port,
    async close() {
      ctx.publicStatus.stop();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test('generatePassword satisfies policy, length >= 20, unambiguous alphabet, and mixed character classes', () => {
  const seen = new Set();
  for (let i = 0; i < 40; i += 1) {
    const pwd = generatePassword();
    assert.ok(pwd.length >= 20, `expected >= 20 chars, got ${pwd.length}`);
    assert.doesNotMatch(pwd, /[0O1lI]/, 'must exclude ambiguous characters 0/O/1/l/I');
    assert.match(pwd, /[A-Z]/, 'must contain uppercase');
    assert.match(pwd, /[a-z]/, 'must contain lowercase');
    assert.match(pwd, /[2-9]/, 'must contain digit');
    assert.doesNotThrow(() => assertPasswordPolicy(pwd, 'someuser'));
    seen.add(pwd);
  }
  assert.equal(seen.size, 40);
});

test('legacy users without role or with admin role migrate to owner on load and preserve null createdAt', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-legacy-'));
  const file = path.join(dir, 'users.json');
  try {
    const hash1 = await hashPassword('legacy-owner-pass-1');
    const hash2 = await hashPassword('legacy-owner-pass-2');
    await fs.writeFile(file, JSON.stringify({
      users: [
        { username: 'oldAdmin', passwordHash: hash1, role: 'admin', updatedAt: '2025-01-01T00:00:00.000Z' },
        { username: 'noRoleUser', passwordHash: hash2, updatedAt: '2025-01-02T00:00:00.000Z' },
      ],
    }));

    const store = createUserStore(file);
    await store.load();

    const listed = await store.list();
    assert.equal(listed.length, 2);
    assert.deepEqual(listed[0], {
      username: 'oldAdmin',
      role: 'owner',
      createdAt: null,
      lastLoginAt: null,
      mustChangePassword: false,
    });
    assert.deepEqual(listed[1], {
      username: 'noRoleUser',
      role: 'owner',
      createdAt: null,
      lastLoginAt: null,
      mustChangePassword: false,
    });
    for (const row of listed) {
      assert.equal('passwordHash' in row, false);
    }

    // Persisted atomically to users.json.
    const persisted = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(persisted.users[0].role, 'owner');
    assert.equal(persisted.users[1].role, 'owner');
    assert.equal(persisted.users[0].createdAt, null);

    // Both legacy owners can verify with owner role.
    const v1 = await store.verify('oldAdmin', 'legacy-owner-pass-1');
    assert.deepEqual(v1, { username: 'oldAdmin', role: 'owner', mustChangePassword: false });
    const v2 = await store.verify('noroleuser', 'legacy-owner-pass-2');
    assert.deepEqual(v2, { username: 'noRoleUser', role: 'owner', mustChangePassword: false });

    // setPassword creates new owner, preserves existing operator role, and clears mustChangePassword.
    await store.setPassword('cliOwner', 'cli-owner-pass-123');
    const cliGet = await store.get('cliOwner');
    assert.deepEqual(cliGet, { username: 'cliOwner', role: 'owner', mustChangePassword: false });

    const createdOp = await store.createOperator({ username: 'opKeepRole', createdBy: 'cliOwner' });
    assert.equal(createdOp.role, 'operator');
    assert.equal(createdOp.mustChangePassword, true);

    await store.setPassword('opKeepRole', 'operator-cli-reset-99');
    const opAfterCli = await store.get('opKeepRole');
    assert.deepEqual(opAfterCli, { username: 'opKeepRole', role: 'operator', mustChangePassword: false });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('sessions.destroyAllFor removes all or all-other sessions case-insensitively', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-sess-'));
  const file = path.join(dir, 'sessions.json');
  try {
    const sessions = createSessions({ file, ttlMs: 60000 });
    await sessions.load();
    const s1 = await sessions.create('Alice');
    const s2 = await sessions.create('alice');
    const s3 = await sessions.create('bob');

    const removedOthers = await sessions.destroyAllFor('ALICE', { exceptToken: s1.token });
    assert.equal(removedOthers, 1);
    assert.ok(await sessions.get(s1.token));
    assert.equal(await sessions.get(s2.token), null);
    assert.ok(await sessions.get(s3.token));

    const removedAll = await sessions.destroyAllFor('alice');
    assert.equal(removedAll, 1);
    assert.equal(await sessions.get(s1.token), null);
    assert.ok(await sessions.get(s3.token));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('full account lifecycle, permissions, must-change gate, password change, session invalidation, and audit actor/privacy', async () => {
  const env = await setupServer({
    rcon: {
      async exec(cmd) {
        return `mock:${cmd}`;
      },
    },
  });
  const ownerPassword = 'owner-super-secret-pass';
  const owner2Password = 'owner2-super-secret-pass';
  const opNewPassword1 = 'operator-chosen-pass-01';
  const opNewPassword2 = 'operator-chosen-pass-02';
  const generatedSecrets = [];

  try {
    // Seed a legacy admin user in users.json and reload to verify HTTP login after migration.
    const legacyHash = await hashPassword(ownerPassword);
    await fs.writeFile(env.ctx.paths.usersFile, JSON.stringify({
      users: [{ username: 'admin', passwordHash: legacyHash, role: 'admin', updatedAt: '2025-05-01T00:00:00.000Z' }],
    }));
    await env.ctx.users.load();
    await env.ctx.users.setPassword('owner2', owner2Password);

    // Unauthenticated account requests get 401.
    for (const reqSpec of [
      { method: 'GET', path: '/api/accounts' },
      { method: 'POST', path: '/api/accounts', headers: { 'content-type': 'application/json' }, body: '{}' },
      { method: 'POST', path: '/api/accounts/op1/reset-password', headers: { 'content-type': 'application/json' }, body: '{}' },
      { method: 'DELETE', path: '/api/accounts/op1', headers: { 'content-type': 'application/json' }, body: '{}' },
      { method: 'POST', path: '/api/account/password', headers: { 'content-type': 'application/json' }, body: '{}' },
    ]) {
      const res = await request(env.port, reqSpec);
      assert.equal(res.status, 401, `${reqSpec.method} ${reqSpec.path} should require auth`);
    }

    // Failed login with blank username and wrong password should audit actors properly.
    const blankLogin = await loginAs(env.port, '', 'nope');
    assert.equal(blankLogin.res.status, 401);
    const badLogin = await loginAs(env.port, 'ghostuser', 'wrong-pass-attempt');
    assert.equal(badLogin.res.status, 401);

    // Migrated owner logs in with full rights.
    const owner = await loginAs(env.port, 'admin', ownerPassword);
    assert.equal(owner.res.status, 200);
    assert.deepEqual(owner.res.json.user, {
      username: 'admin',
      role: 'owner',
      mustChangePassword: false,
    });

    const ownerMe = await request(env.port, { path: '/api/me', headers: { cookie: cookieHeader(owner.jar) } });
    assert.equal(ownerMe.status, 200);
    assert.equal(ownerMe.json.canManageAccounts, true);
    assert.equal(ownerMe.json.user.role, 'owner');
    assert.equal(ownerMe.json.user.mustChangePassword, false);

    // Missing CSRF on create/reset/delete -> 403 CSRF.
    for (const spec of [
      { method: 'POST', path: '/api/accounts', body: { username: 'op1', password: ownerPassword } },
      { method: 'POST', path: '/api/accounts/op1/reset-password', body: { password: ownerPassword } },
      { method: 'DELETE', path: '/api/accounts/op1', body: { password: ownerPassword } },
    ]) {
      const noCsrf = await request(env.port, {
        method: spec.method,
        path: spec.path,
        headers: { 'content-type': 'application/json', cookie: cookieHeader(owner.jar) },
        body: JSON.stringify(spec.body),
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(noCsrf.json.code, 'CSRF');
    }

    // Wrong re-auth password -> 401 BAD_PASSWORD and no account created.
    const badCreateReauth = await request(env.port, {
      method: 'POST',
      path: '/api/accounts',
      headers: owner.headers(),
      body: JSON.stringify({ username: 'op1', password: 'wrong-owner-password' }),
    });
    assert.equal(badCreateReauth.status, 401);
    assert.equal(badCreateReauth.json.code, 'BAD_PASSWORD');
    assert.equal(await env.ctx.users.get('op1'), null);

    // Owner creates operator op1.
    const createdRes = await request(env.port, {
      method: 'POST',
      path: '/api/accounts',
      headers: owner.headers(),
      body: JSON.stringify({ username: 'op1', password: ownerPassword }),
    });
    assert.equal(createdRes.status, 200);
    assert.equal(createdRes.json.ok, true);
    assert.equal(createdRes.json.account.username, 'op1');
    assert.equal(createdRes.json.account.role, 'operator');
    assert.equal(createdRes.json.account.mustChangePassword, true);
    assert.equal(typeof createdRes.json.generatedPassword, 'string');
    assert.ok(createdRes.json.generatedPassword.length >= 20);
    const opGenPass1 = createdRes.json.generatedPassword;
    generatedSecrets.push(opGenPass1);

    // Duplicate username (case-insensitive) -> 409 USER_EXISTS.
    const dupRes = await request(env.port, {
      method: 'POST',
      path: '/api/accounts',
      headers: owner.headers(),
      body: JSON.stringify({ username: 'OP1', password: ownerPassword }),
    });
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.json.code, 'USER_EXISTS');

    // Account list shows admin, owner2, op1 with NO hashes or plaintext passwords.
    const listRes = await request(env.port, { path: '/api/accounts', headers: { cookie: cookieHeader(owner.jar) } });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.accounts.length, 3);
    assert.equal(listRes.raw.includes('scrypt$'), false);
    assert.equal(listRes.raw.includes(opGenPass1), false);
    const listedOp1 = listRes.json.accounts.find((a) => a.username === 'op1');
    assert.equal(listedOp1.role, 'operator');
    assert.equal(listedOp1.mustChangePassword, true);
    assert.equal(listedOp1.lastLoginAt, null);
    assert.ok(listedOp1.createdAt);

    // Self-delete refused (400 SELF_DELETE) even for owner.
    const selfDel = await request(env.port, {
      method: 'DELETE',
      path: '/api/accounts/admin',
      headers: owner.headers(),
      body: JSON.stringify({ password: ownerPassword }),
    });
    assert.equal(selfDel.status, 400);
    assert.equal(selfDel.json.code, 'SELF_DELETE');

    // Owner delete refused (403 OWNER_PROTECTED) and owner reset refused (403 OWNER_PROTECTED).
    const ownerDel = await request(env.port, {
      method: 'DELETE',
      path: '/api/accounts/owner2',
      headers: owner.headers(),
      body: JSON.stringify({ password: ownerPassword }),
    });
    assert.equal(ownerDel.status, 403);
    assert.equal(ownerDel.json.code, 'OWNER_PROTECTED');

    const ownerReset = await request(env.port, {
      method: 'POST',
      path: '/api/accounts/owner2/reset-password',
      headers: owner.headers(),
      body: JSON.stringify({ password: ownerPassword }),
    });
    assert.equal(ownerReset.status, 403);
    assert.equal(ownerReset.json.code, 'OWNER_PROTECTED');

    // Operator logs in on TWO sessions with the generated password.
    const opSessionA = await loginAs(env.port, 'op1', opGenPass1);
    assert.equal(opSessionA.res.status, 200);
    assert.deepEqual(opSessionA.res.json.user, {
      username: 'op1',
      role: 'operator',
      mustChangePassword: true,
    });
    const opSessionB = await loginAs(env.port, 'op1', opGenPass1);
    assert.equal(opSessionB.res.status, 200);

    // Must-change gate: /api/me works, while /api/status, /api/audit, /api/accounts, /api/rcon get 403 PASSWORD_CHANGE_REQUIRED.
    const opMeForced = await request(env.port, { path: '/api/me', headers: { cookie: cookieHeader(opSessionA.jar) } });
    assert.equal(opMeForced.status, 200);
    assert.equal(opMeForced.json.canManageAccounts, false);
    assert.equal(opMeForced.json.user.mustChangePassword, true);

    for (const blocked of [
      { method: 'GET', path: '/api/status' },
      { method: 'GET', path: '/api/audit' },
      { method: 'GET', path: '/api/accounts' },
      { method: 'POST', path: '/api/rcon', body: { command: 'status' } },
    ]) {
      const res = await request(env.port, {
        method: blocked.method,
        path: blocked.path,
        headers: opSessionA.headers(),
        body: blocked.body ? JSON.stringify(blocked.body) : null,
      });
      assert.equal(res.status, 403, `${blocked.method} ${blocked.path} must be blocked during must-change`);
      assert.equal(res.json.code, 'PASSWORD_CHANGE_REQUIRED');
    }

    // Logout works even during must-change (test with a third temporary session).
    const opSessionTemp = await loginAs(env.port, 'op1', opGenPass1);
    const logoutDuringForce = await request(env.port, {
      method: 'POST',
      path: '/api/logout',
      headers: opSessionTemp.headers(),
      body: '{}',
    });
    assert.equal(logoutDuringForce.status, 200);

    // Change password rejects: wrong current password, same as current, too short, equal to username.
    const wrongCur = await request(env.port, {
      method: 'POST',
      path: '/api/account/password',
      headers: opSessionA.headers(),
      body: JSON.stringify({ currentPassword: 'not-current-password', newPassword: opNewPassword1 }),
    });
    assert.equal(wrongCur.status, 401);
    assert.equal(wrongCur.json.code, 'BAD_PASSWORD');

    const sameAsCur = await request(env.port, {
      method: 'POST',
      path: '/api/account/password',
      headers: opSessionA.headers(),
      body: JSON.stringify({ currentPassword: opGenPass1, newPassword: opGenPass1 }),
    });
    assert.equal(sameAsCur.status, 400);
    assert.equal(sameAsCur.json.code, 'PASSWORD_POLICY');

    const tooShort = await request(env.port, {
      method: 'POST',
      path: '/api/account/password',
      headers: opSessionA.headers(),
      body: JSON.stringify({ currentPassword: opGenPass1, newPassword: 'short99' }),
    });
    assert.equal(tooShort.status, 400);
    assert.equal(tooShort.json.code, 'PASSWORD_POLICY');

    // Create a 10+ char operator username to verify password equal to username rejection too.
    const longOp = await request(env.port, {
      method: 'POST',
      path: '/api/accounts',
      headers: owner.headers(),
      body: JSON.stringify({ username: 'operator_ten', password: ownerPassword }),
    });
    assert.equal(longOp.status, 200);
    generatedSecrets.push(longOp.json.generatedPassword);
    const longOpLogin = await loginAs(env.port, 'operator_ten', longOp.json.generatedPassword);
    const eqUser = await request(env.port, {
      method: 'POST',
      path: '/api/account/password',
      headers: longOpLogin.headers(),
      body: JSON.stringify({ currentPassword: longOp.json.generatedPassword, newPassword: 'operator_ten' }),
    });
    assert.equal(eqUser.status, 400);
    assert.equal(eqUser.json.code, 'PASSWORD_POLICY');

    // Successful forced password change on session A: clears flag, destroys session B, keeps session A!
    const changed = await request(env.port, {
      method: 'POST',
      path: '/api/account/password',
      headers: opSessionA.headers(),
      body: JSON.stringify({ currentPassword: opGenPass1, newPassword: opNewPassword1 }),
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.json.ok, true);
    assert.equal(changed.json.wasForced, true);

    // Session A stays valid and can now access /api/status and run RCON!
    const opStatusAfter = await request(env.port, { path: '/api/status', headers: { cookie: cookieHeader(opSessionA.jar) } });
    assert.equal(opStatusAfter.status, 200);
    const opRcon = await request(env.port, {
      method: 'POST',
      path: '/api/rcon',
      headers: opSessionA.headers(),
      body: JSON.stringify({ command: 'status' }),
    });
    assert.equal(opRcon.status, 200);

    // Session B was destroyed by password change!
    const opSessionBAfter = await request(env.port, { path: '/api/me', headers: { cookie: cookieHeader(opSessionB.jar) } });
    assert.equal(opSessionBAfter.status, 401);
    assert.equal(opSessionBAfter.json.code, 'AUTH_REQUIRED');

    // Voluntary second password change works (wasForced: false).
    const voluntaryChange = await request(env.port, {
      method: 'POST',
      path: '/api/account/password',
      headers: opSessionA.headers(),
      body: JSON.stringify({ currentPassword: opNewPassword1, newPassword: opNewPassword2 }),
    });
    assert.equal(voluntaryChange.status, 200);
    assert.equal(voluntaryChange.json.wasForced, false);

    // Operator gets 403 FORBIDDEN on every account management API + account.denied audit entries.
    for (const spec of [
      { method: 'GET', path: '/api/accounts' },
      { method: 'POST', path: '/api/accounts', body: { username: 'rogue', password: opNewPassword2 } },
      { method: 'POST', path: '/api/accounts/operator_ten/reset-password', body: { password: opNewPassword2 } },
      { method: 'DELETE', path: '/api/accounts/operator_ten', body: { password: opNewPassword2 } },
    ]) {
      const res = await request(env.port, {
        method: spec.method,
        path: spec.path,
        headers: opSessionA.headers(),
        body: spec.body ? JSON.stringify(spec.body) : null,
      });
      assert.equal(res.status, 403, `operator ${spec.method} ${spec.path} must get 403`);
      assert.equal(res.json.code, 'FORBIDDEN');
    }

    // Owner resets op1's password: destroys opSessionA, sets mustChangePassword=true, old password fails, new works.
    const resetRes = await request(env.port, {
      method: 'POST',
      path: '/api/accounts/op1/reset-password',
      headers: owner.headers(),
      body: JSON.stringify({ password: ownerPassword }),
    });
    assert.equal(resetRes.status, 200);
    const opGenPass2 = resetRes.json.generatedPassword;
    assert.ok(opGenPass2.length >= 20);
    generatedSecrets.push(opGenPass2);

    const opAAfterReset = await request(env.port, { path: '/api/me', headers: { cookie: cookieHeader(opSessionA.jar) } });
    assert.equal(opAAfterReset.status, 401);

    const oldPassLogin = await loginAs(env.port, 'op1', opNewPassword2);
    assert.equal(oldPassLogin.res.status, 401);

    const newPassLogin = await loginAs(env.port, 'op1', opGenPass2);
    assert.equal(newPassLogin.res.status, 200);
    assert.equal(newPassLogin.res.json.user.mustChangePassword, true);

    // Owner deletes op1: destroys newPassLogin session -> 401.
    const delRes = await request(env.port, {
      method: 'DELETE',
      path: '/api/accounts/op1',
      headers: owner.headers(),
      body: JSON.stringify({ password: ownerPassword }),
    });
    assert.equal(delRes.status, 200);

    const opAfterDelete = await request(env.port, { path: '/api/me', headers: { cookie: cookieHeader(newPassLogin.jar) } });
    assert.equal(opAfterDelete.status, 401);
    assert.equal(opAfterDelete.json.code, 'AUTH_REQUIRED');

    // Deleted user with a still-valid session token in session store is rejected 401 and session destroyed.
    const orphanSession = await env.ctx.sessions.create('ghost_deleted_user');
    const orphanRes = await request(env.port, {
      path: '/api/me',
      headers: { cookie: `${env.ctx.config.session.cookieName}=${orphanSession.token}` },
    });
    assert.equal(orphanRes.status, 401);
    assert.equal(orphanRes.json.code, 'AUTH_REQUIRED');
    assert.equal(await env.ctx.sessions.get(orphanSession.token), null);

    // Owner performs a server action so we can verify actor tracking across routes.
    const saveLaunchRes = await request(env.port, {
      method: 'POST',
      path: '/api/server/launch',
      headers: owner.headers(),
      body: JSON.stringify({
        commandLine: 'srcds.exe -console -game "left4dead2" -maxplayers 16 +map "c2m1_highway" -port 27015',
      }),
    });
    assert.equal(saveLaunchRes.status, 200);

    // Verify ALL audit entries produced have non-empty string user and expected actions exist.
    const auditAll = await request(env.port, {
      path: '/api/audit?limit=500',
      headers: { cookie: cookieHeader(owner.jar) },
    });
    assert.equal(auditAll.status, 200);
    assert.ok(auditAll.json.entries.length > 10);
    assert.ok(Array.isArray(auditAll.json.users));
    assert.ok(auditAll.json.users.includes('admin'));
    assert.ok(auditAll.json.users.includes('op1'));

    for (const entry of auditAll.json.entries) {
      assert.equal(typeof entry.user, 'string', `audit entry ${entry.action} missing user string`);
      assert.ok(entry.user.trim().length > 0, `audit entry ${entry.action} has empty user`);
    }

    const actions = auditAll.json.entries.map((e) => e.action);
    assert.ok(actions.includes('login.ok'));
    assert.ok(actions.includes('login.fail'));
    assert.ok(actions.includes('account.create'));
    assert.ok(actions.includes('account.password_change'));
    assert.ok(actions.includes('account.forced_change_completed'));
    assert.ok(actions.includes('account.denied'));
    assert.ok(actions.includes('account.reset_password'));
    assert.ok(actions.includes('account.delete'));
    assert.ok(actions.includes('rcon'));
    assert.ok(actions.includes('server.save'));

    // Check login.ok includes role, and account.denied count is 4 for op1.
    const ownerLoginAudit = auditAll.json.entries.find((e) => e.action === 'login.ok' && e.user === 'admin');
    assert.equal(ownerLoginAudit.detail.role, 'owner');
    const deniedEntries = auditAll.json.entries.filter((e) => e.action === 'account.denied' && e.user === 'op1' && e.ok === false);
    assert.equal(deniedEntries.length, 4);
    const forcedCompleted = auditAll.json.entries.filter((e) => e.action === 'account.forced_change_completed' && e.user === 'op1');
    assert.equal(forcedCompleted.length, 1);

    // Audit API user filter (case-insensitive exact match) & action prefix filter.
    const op1Audit = await request(env.port, {
      path: '/api/audit?limit=200&user=OP1',
      headers: { cookie: cookieHeader(owner.jar) },
    });
    assert.equal(op1Audit.status, 200);
    assert.ok(op1Audit.json.entries.length > 0);
    for (const entry of op1Audit.json.entries) {
      assert.equal(entry.user.toLowerCase(), 'op1');
    }
    assert.ok(op1Audit.json.users.includes('admin'), 'users dropdown list keeps all window users');

    const acctPrefixAudit = await request(env.port, {
      path: '/api/audit?limit=200&action=account.',
      headers: { cookie: cookieHeader(owner.jar) },
    });
    assert.equal(acctPrefixAudit.status, 200);
    assert.ok(acctPrefixAudit.json.entries.length > 0);
    for (const entry of acctPrefixAudit.json.entries) {
      assert.ok(entry.action.startsWith('account.'));
    }

    // Write a system entry and verify GET /api/audit defaults to human-only (scope=user),
    // excludes 'system' from users dropdown, and exposes system entries via scope=system / scope=all.
    await env.ctx.audit.write({
      user: 'system',
      ip: '127.0.0.1',
      action: 'duckdns.update',
      ok: false,
      detail: { message: 'test' },
    });

    const defaultAudit = await request(env.port, {
      path: '/api/audit?limit=200',
      headers: { cookie: cookieHeader(owner.jar) },
    });
    assert.equal(defaultAudit.status, 200);
    assert.equal(defaultAudit.json.scope, 'user');
    assert.equal(defaultAudit.json.entries.some((e) => e.user.toLowerCase() === 'system'), false);
    assert.equal(defaultAudit.json.users.some((u) => u.toLowerCase() === 'system'), false);
    assert.ok(defaultAudit.json.counts && defaultAudit.json.counts.system >= 1);

    const sysAudit = await request(env.port, {
      path: '/api/audit?limit=200&scope=system',
      headers: { cookie: cookieHeader(owner.jar) },
    });
    assert.equal(sysAudit.status, 200);
    assert.equal(sysAudit.json.scope, 'system');
    assert.ok(sysAudit.json.entries.length >= 1);
    assert.ok(sysAudit.json.entries.every((e) => e.user.toLowerCase() === 'system'));
    assert.ok(sysAudit.json.entries.some((e) => e.action === 'duckdns.update'));

    const allScopeAudit = await request(env.port, {
      path: '/api/audit?limit=500&scope=all',
      headers: { cookie: cookieHeader(owner.jar) },
    });
    assert.equal(allScopeAudit.status, 200);
    assert.equal(allScopeAudit.json.scope, 'all');
    assert.ok(allScopeAudit.json.entries.some((e) => e.user.toLowerCase() === 'system'));
    assert.ok(allScopeAudit.json.entries.some((e) => e.user === 'admin'));

    // Raw audit file must NEVER contain any plaintext password or scrypt hash.
    const rawAudit = await fs.readFile(env.ctx.paths.auditFile, 'utf8');
    const forbiddenSecrets = [
      ownerPassword,
      owner2Password,
      opNewPassword1,
      opNewPassword2,
      'wrong-pass-attempt',
      'wrong-owner-password',
      'not-current-password',
      'scrypt$',
      ...generatedSecrets,
    ];
    for (const secret of forbiddenSecrets) {
      assert.equal(rawAudit.includes(secret), false, `audit.jsonl must not contain secret: ${secret}`);
    }
  } finally {
    await env.close();
  }
});

test('system automatic actions record user=system and audit.write enforces non-empty user', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-sysaudit-'));
  try {
    const auditFile = path.join(dir, 'audit.jsonl');
    const audit = createAudit(auditFile);

    // Missing/blank user falls back to 'unknown'.
    await audit.write({ action: 'test.blank', ok: true, detail: {} });
    await audit.write({ user: '   ', action: 'test.spaces', ok: true, detail: {} });

    // logs.purge records user='system'.
    const serverLogs = path.join(dir, 'game', 'logs');
    await fs.mkdir(serverLogs, { recursive: true });
    const oldLog = path.join(serverLogs, 'old.log');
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

    // server.autostart records user='system'.
    const dataDir = path.join(dir, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    const autoStart = createAutoStart({
      paths: { dataDir },
      launch: { load: async () => ({}), start: async () => ({ args: [], pid: 1, portOpen: true }) },
      audit,
      bootKey: () => 12345,
      wait: async () => {},
      quiet: true,
    });
    await autoStart.savePrefs({ enabled: false, delaySec: 0 });
    await autoStart.runOnce();

    const entries = await audit.read(50);
    const blankEntry = entries.find((e) => e.action === 'test.blank');
    const spacesEntry = entries.find((e) => e.action === 'test.spaces');
    const purgeEntry = entries.find((e) => e.action === 'logs.purge');
    const autoEntry = entries.find((e) => e.action === 'server.autostart');
    assert.equal(blankEntry.user, 'unknown');
    assert.equal(spacesEntry.user, 'unknown');
    assert.equal(purgeEntry.user, 'system');
    assert.equal(autoEntry.user, 'system');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/account/password counts wrong currentPassword toward lockout and returns 429 LOCKED', async () => {
  const env = await setupServer();
  try {
    await env.ctx.users.setPassword('ownerlock', 'owner-lock-pass-123');
    const session = await loginAs(env.port, 'ownerlock', 'owner-lock-pass-123');
    assert.equal(session.res.status, 200);

    for (let i = 0; i < 4; i += 1) {
      const res = await request(env.port, {
        method: 'POST',
        path: '/api/account/password',
        headers: session.headers(),
        body: JSON.stringify({ currentPassword: 'wrong-cur-password', newPassword: 'brand-new-password-123' }),
      });
      assert.equal(res.status, 401);
      assert.equal(res.json.code, 'BAD_PASSWORD');
    }

    const fifth = await request(env.port, {
      method: 'POST',
      path: '/api/account/password',
      headers: session.headers(),
      body: JSON.stringify({ currentPassword: 'wrong-cur-password', newPassword: 'brand-new-password-123' }),
    });
    assert.equal(fifth.status, 429);
    assert.equal(fifth.json.code, 'LOCKED');

    // Even the right password is now blocked while locked.
    const locked = await request(env.port, {
      method: 'POST',
      path: '/api/account/password',
      headers: session.headers(),
      body: JSON.stringify({ currentPassword: 'owner-lock-pass-123', newPassword: 'brand-new-password-123' }),
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.code, 'LOCKED');
  } finally {
    await env.close();
  }
});

test('user store picks up external changes (set-password CLI) and never overwrites them with stale data', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-users-sync-'));
  try {
    const file = path.join(dir, 'users.json');
    const panelStore = createUserStore(file);
    await panelStore.load();
    await panelStore.setPassword('admin', 'first-password-123');

    // Another process (the CLI) changes the owner's password and adds a second owner.
    const cliStore = createUserStore(file);
    await cliStore.load();
    await cliStore.setPassword('admin', 'second-password-456');
    await cliStore.setPassword('backup', 'backup-password-789');

    // The running panel records a login; this must not roll the file back.
    await panelStore.touchLogin('admin');
    assert.ok(await panelStore.verify('admin', 'second-password-456'));
    assert.equal(await panelStore.verify('admin', 'first-password-123'), null);
    assert.ok(await panelStore.verify('backup', 'backup-password-789'));
    const names = (await panelStore.list()).map((u) => u.username).sort();
    assert.deepEqual(names, ['admin', 'backup']);

    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(onDisk.users.length, 2);
    assert.ok(onDisk.users.find((u) => u.username === 'admin').lastLoginAt);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reserved usernames are rejected for new accounts (case-insensitive and trimmed) while existing accounts keep working', async () => {
  // Helper unit checks
  for (const reserved of ['system', 'SYSTEM', '  System  ', '\tunknown\n', 'UNKNOWN', 'Unknown']) {
    assert.equal(isReservedUsername(reserved), true, `expected reserved: ${JSON.stringify(reserved)}`);
    assert.throws(
      () => assertNewUsername(reserved),
      (err) => err && err.code === 'USERNAME' && err.status === 400 && err.message.includes('系統保留名稱'),
      `expected assertNewUsername to reject ${JSON.stringify(reserved)}`,
    );
  }
  for (const allowed of ['admin', 'system2', 'my_system', 'unknown1', 'op-1']) {
    assert.equal(isReservedUsername(allowed), false, `expected allowed: ${allowed}`);
    assert.doesNotThrow(() => assertNewUsername(allowed));
  }
  // assertUsername itself still permits valid legacy reserved usernames (for delete/reset/existing setPassword)
  assert.doesNotThrow(() => assertUsername('system'));
  assert.doesNotThrow(() => assertUsername('unknown'));

  // Store-level tests: new accounts rejected, normal accounts created, existing reserved accounts preserved
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-reserved-'));
  const file = path.join(dir, 'users.json');
  try {
    const store = createUserStore(file);
    await store.load();

    for (const bad of ['system', 'SYSTEM', '  system  ', 'unknown', 'Unknown', '  UNKNOWN  ']) {
      await assert.rejects(
        async () => store.createOperator({ username: bad, createdBy: 'admin' }),
        (err) => err && err.code === 'USERNAME' && err.status === 400 && err.message.includes('系統保留名稱'),
      );
      await assert.rejects(
        async () => store.setPassword(bad, 'valid-password-12345'),
        (err) => err && err.code === 'USERNAME' && err.status === 400 && err.message.includes('系統保留名稱'),
      );
    }

    // Normal names succeed
    await store.setPassword('system2', 'valid-password-12345');
    const opOk = await store.createOperator({ username: 'unknown_op', createdBy: 'system2' });
    assert.equal(opOk.username, 'unknown_op');
    assert.equal(opOk.role, 'operator');

    // Seed pre-existing legacy reserved-name accounts directly in users.json
    const sysHash = await hashPassword('legacy-sys-pass-123');
    const unkHash = await hashPassword('legacy-unk-pass-123');
    await fs.writeFile(file, JSON.stringify({
      users: [
        { username: 'system', passwordHash: sysHash, role: 'owner', createdAt: null, updatedAt: null, lastLoginAt: null, mustChangePassword: false },
        { username: 'unknown', passwordHash: unkHash, role: 'operator', createdAt: null, updatedAt: null, lastLoginAt: null, mustChangePassword: false },
      ],
    }));

    const legacyStore = createUserStore(file);
    await legacyStore.load();

    // Existing reserved-name accounts can still verify / log in
    const sysVerified = await legacyStore.verify('system', 'legacy-sys-pass-123');
    assert.deepEqual(sysVerified, { username: 'system', role: 'owner', mustChangePassword: false });
    const unkVerified = await legacyStore.verify('unknown', 'legacy-unk-pass-123');
    assert.deepEqual(unkVerified, { username: 'unknown', role: 'operator', mustChangePassword: false });

    // Existing reserved-name accounts can still reset password via setPassword (case-insensitive)
    const updatedOwner = await legacyStore.setPassword('SYSTEM', 'updated-sys-pass-456');
    assert.deepEqual(updatedOwner, { username: 'system', role: 'owner' });
    assert.ok(await legacyStore.verify('system', 'updated-sys-pass-456'));

    const updatedOp = await legacyStore.setPassword('unknown', 'updated-unk-pass-456');
    assert.deepEqual(updatedOp, { username: 'unknown', role: 'operator' });
    assert.ok(await legacyStore.verify('unknown', 'updated-unk-pass-456'));

    // Existing reserved-name owner can change own password; operator can be reset and deleted
    await legacyStore.changeOwnPassword('system', 'updated-sys-pass-456', 'changed-sys-pass-789');
    assert.ok(await legacyStore.verify('system', 'changed-sys-pass-789'));

    const resetRes = await legacyStore.resetOperatorPassword('unknown');
    assert.equal(resetRes.username, 'unknown');
    assert.ok(await legacyStore.verify('unknown', resetRes.password));

    const delRes = await legacyStore.deleteUser('unknown');
    assert.equal(delRes.username, 'unknown');
    assert.equal(await legacyStore.get('unknown'), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/accounts rejects reserved usernames while existing reserved-name accounts can still login, reset, and delete via HTTP', async () => {
  const env = await setupServer();
  const ownerPass = 'owner-pass-reserved-test';
  const legacySysPass = 'legacy-system-owner-pass';
  const legacyUnkPass = 'legacy-unknown-op-pass';
  try {
    const sysHash = await hashPassword(legacySysPass);
    const unkHash = await hashPassword(legacyUnkPass);
    const ownerHash = await hashPassword(ownerPass);
    await fs.writeFile(env.ctx.paths.usersFile, JSON.stringify({
      users: [
        { username: 'admin', passwordHash: ownerHash, role: 'owner', createdAt: null, updatedAt: null, lastLoginAt: null, mustChangePassword: false },
        { username: 'system', passwordHash: sysHash, role: 'owner', createdAt: null, updatedAt: null, lastLoginAt: null, mustChangePassword: false },
        { username: 'unknown', passwordHash: unkHash, role: 'operator', createdAt: null, updatedAt: null, lastLoginAt: null, mustChangePassword: false },
      ],
    }));
    await env.ctx.users.load();

    const owner = await loginAs(env.port, 'admin', ownerPass);
    assert.equal(owner.res.status, 200);

    // Reserved names (mixed case + surrounding whitespace) rejected with 400 USERNAME
    for (const bad of ['system', 'SYSTEM', '  System  ', 'unknown', 'Unknown', '  unknown  ']) {
      const res = await request(env.port, {
        method: 'POST',
        path: '/api/accounts',
        headers: owner.headers(),
        body: JSON.stringify({ username: bad, password: ownerPass }),
      });
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
      assert.equal(res.json.code, 'USERNAME');
      assert.match(res.json.error, /保留名稱/);
    }

    // Normal names can still be created
    const okCreate = await request(env.port, {
      method: 'POST',
      path: '/api/accounts',
      headers: owner.headers(),
      body: JSON.stringify({ username: 'system2', password: ownerPass }),
    });
    assert.equal(okCreate.status, 200);
    assert.equal(okCreate.json.account.username, 'system2');

    // Legacy 'system' owner can still log in and change own password
    const legacySysLogin = await loginAs(env.port, 'system', legacySysPass);
    assert.equal(legacySysLogin.res.status, 200);
    assert.equal(legacySysLogin.res.json.user.username, 'system');

    const legacySysChg = await request(env.port, {
      method: 'POST',
      path: '/api/account/password',
      headers: legacySysLogin.headers(),
      body: JSON.stringify({ currentPassword: legacySysPass, newPassword: 'legacy-system-new-pass-99' }),
    });
    assert.equal(legacySysChg.status, 200);

    // Legacy 'unknown' operator can log in, be password-reset, and be deleted
    const legacyUnkLogin = await loginAs(env.port, 'unknown', legacyUnkPass);
    assert.equal(legacyUnkLogin.res.status, 200);

    const legacyUnkReset = await request(env.port, {
      method: 'POST',
      path: '/api/accounts/unknown/reset-password',
      headers: owner.headers(),
      body: JSON.stringify({ password: ownerPass }),
    });
    assert.equal(legacyUnkReset.status, 200);
    assert.equal(legacyUnkReset.json.username, 'unknown');
    assert.ok(legacyUnkReset.json.generatedPassword.length >= 20);

    const legacyUnkDel = await request(env.port, {
      method: 'DELETE',
      path: '/api/accounts/unknown',
      headers: owner.headers(),
      body: JSON.stringify({ password: ownerPass }),
    });
    assert.equal(legacyUnkDel.status, 200);
    assert.equal(legacyUnkDel.json.username, 'unknown');
  } finally {
    await env.close();
  }
});
