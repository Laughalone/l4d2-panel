'use strict';

const assert = require('node:assert/strict');
const fs = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');
const test = require('node:test');
const selfsigned = require('selfsigned');
const { loadConfig } = require('../src/config');
const { buildContext, listen } = require('../src/server');
const { createAudit } = require('../src/audit');
const {
  createTlsManager,
  normalizeSubdomain,
  validateEmail,
  buildDuckDnsIpUrl,
  buildDuckDnsTxtUrl,
  buildDuckDnsClearTxtUrl,
  evaluateRenewal,
  waitForDnsTxt,
} = require('../src/tls');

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

function generateTestCert(domain, days = 60) {
  return selfsigned.generate([{ name: 'commonName', value: domain }], {
    keySize: 2048,
    days,
    algorithm: 'sha256',
    extensions: [
      { name: 'subjectAltName', altNames: [{ type: 2, value: domain }] },
    ],
  });
}

test('DuckDNS URL building and strict token redaction across status, errors, audit, and console', async () => {
  const secretToken = 'duck-secret-token-9f8e7d6c5b';
  const ipUrl = buildDuckDnsIpUrl('laughl4d2', secretToken);
  const txtUrl = buildDuckDnsTxtUrl('laughl4d2', secretToken, 'challenge-val-123');
  const clearUrl = buildDuckDnsClearTxtUrl('laughl4d2', secretToken);

  assert.equal(ipUrl, `https://www.duckdns.org/update?domains=laughl4d2&token=${secretToken}&ip=`);
  assert.equal(txtUrl, `https://www.duckdns.org/update?domains=laughl4d2&token=${secretToken}&txt=challenge-val-123&verbose=true`);
  assert.equal(clearUrl, `https://www.duckdns.org/update?domains=laughl4d2&token=${secretToken}&txt=&clear=true`);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-tls-redact-'));
  const consoleLines = [];
  const origError = console.error;
  const origLog = console.log;
  const origWarn = console.warn;
  console.error = (...args) => consoleLines.push(args.join(' '));
  console.log = (...args) => consoleLines.push(args.join(' '));
  console.warn = (...args) => consoleLines.push(args.join(' '));

  const seenUrls = [];
  let mode = 'ok';
  const mockFetch = async (url) => {
    seenUrls.push(url);
    if (mode === 'ok') {
      return { ok: true, status: 200, text: async () => 'OK\n1.2.3.4\nUPDATED' };
    }
    if (mode === 'ko') {
      return { ok: true, status: 200, text: async () => 'KO' };
    }
    throw new Error(`fetch failed for ${url} (token=${secretToken})`);
  };

  try {
    const audit = createAudit(path.join(dir, 'audit.jsonl'));
    const tlsMgr = createTlsManager({
      paths: { dataDir: dir },
      audit,
      quiet: false,
      fetchImpl: mockFetch,
    });
    await tlsMgr.saveSettings({ subdomain: 'laughl4d2', token: secretToken, email: '', staging: false });

    // 1. Successful IP update
    const okRes = await tlsMgr.updateDuckDnsIp();
    assert.equal(okRes.ok, true);
    assert.equal(seenUrls.length, 1);
    assert.ok(seenUrls[0].includes(`token=${secretToken}`));
    assert.ok(!JSON.stringify(tlsMgr.status()).includes(secretToken));

    // 2. Fetch rejects with error containing full URL & token
    mode = 'reject';
    const errRes = await tlsMgr.updateDuckDnsIp();
    assert.equal(errRes.ok, false);
    assert.ok(!errRes.message.includes(secretToken));
    assert.ok(!errRes.message.includes('domains=laughl4d2'));

    // 3. TXT set rejects with error containing full URL & token
    await assert.rejects(
      () => tlsMgr.setDuckDnsTxt('laughl4d2', secretToken, 'abc123'),
      (err) => {
        assert.ok(!err.message.includes(secretToken));
        assert.ok(!err.message.includes('domains=laughl4d2'));
        return true;
      },
    );

    // 4. KO response
    mode = 'ko';
    const koRes = await tlsMgr.updateDuckDnsIp();
    assert.equal(koRes.ok, false);
    assert.ok(!koRes.message.includes(secretToken));

    // Check status, audit entries, and captured console output never contain the secret token or full URL
    const statusJson = JSON.stringify(tlsMgr.status());
    assert.ok(!statusJson.includes(secretToken));
    assert.ok(!statusJson.includes('domains=laughl4d2'));

    const auditEntries = await audit.read(50);
    assert.ok(auditEntries.length >= 2);
    assert.ok(auditEntries.some((entry) => entry.action === 'duckdns.update' && entry.ok === false));
    const auditJson = JSON.stringify(auditEntries);
    assert.ok(!auditJson.includes(secretToken));
    assert.ok(!auditJson.includes('domains=laughl4d2'));

    const consoleText = consoleLines.join('\n');
    assert.ok(!consoleText.includes(secretToken));
    assert.ok(!consoleText.includes('domains=laughl4d2'));
  } finally {
    console.error = origError;
    console.log = origLog;
    console.warn = origWarn;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('renewal decision logic covers >30d, <30d, missing/unconfigured, staging vs production, and expired', () => {
  const now = Date.UTC(2026, 5, 1, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  const baseSettings = { subdomain: 'laughl4d2', token: 'tok', staging: false };

  // Unconfigured => no renew even when no cert
  assert.deepEqual(
    evaluateRenewal({ settings: { subdomain: '', token: '', staging: false }, certInfo: null, meta: null, now }).shouldRenew,
    false,
  );
  assert.equal(
    evaluateRenewal({ settings: { subdomain: 'laughl4d2', token: '', staging: false }, certInfo: null, meta: null, now }).reason,
    'unconfigured',
  );

  // Configured + no cert => should issue
  const missing = evaluateRenewal({ settings: baseSettings, certInfo: null, meta: null, now });
  assert.equal(missing.shouldRenew, true);
  assert.equal(missing.reason, 'missing');

  // >30 days remaining => no renew
  const validCert = {
    domains: ['laughl4d2.duckdns.org'],
    notAfter: new Date(now + 45 * dayMs),
    issuer: "CN=R11, O=Let's Encrypt",
  };
  const validRes = evaluateRenewal({
    settings: baseSettings,
    certInfo: validCert,
    meta: { environment: 'production' },
    now,
  });
  assert.equal(validRes.shouldRenew, false);
  assert.equal(validRes.reason, 'valid');

  // <30 days remaining => renew
  const soonCert = {
    domains: ['laughl4d2.duckdns.org'],
    notAfter: new Date(now + 15 * dayMs),
    issuer: "CN=R11, O=Let's Encrypt",
  };
  const soonRes = evaluateRenewal({
    settings: baseSettings,
    certInfo: soonCert,
    meta: { environment: 'production' },
    now,
  });
  assert.equal(soonRes.shouldRenew, true);
  assert.equal(soonRes.reason, 'expiring_soon');

  // Expired cert => renew
  const expiredCert = {
    domains: ['laughl4d2.duckdns.org'],
    notAfter: new Date(now - 2 * dayMs),
    issuer: "CN=R11, O=Let's Encrypt",
  };
  const expRes = evaluateRenewal({
    settings: baseSettings,
    certInfo: expiredCert,
    meta: { environment: 'production' },
    now,
  });
  assert.equal(expRes.shouldRenew, true);
  assert.equal(expRes.reason, 'expired');

  // Staging cert when production is desired => must NOT skip renewal
  const stagingToProd = evaluateRenewal({
    settings: { ...baseSettings, staging: false },
    certInfo: validCert,
    meta: { environment: 'staging' },
    now,
  });
  assert.equal(stagingToProd.shouldRenew, true);
  assert.equal(stagingToProd.reason, 'environment_changed');

  // Production cert when staging is toggled on => re-issue for staging
  const prodToStaging = evaluateRenewal({
    settings: { ...baseSettings, staging: true },
    certInfo: validCert,
    meta: { environment: 'production' },
    now,
  });
  assert.equal(prodToStaging.shouldRenew, true);
  assert.equal(prodToStaging.reason, 'environment_changed');

  // Staging cert when staging is toggled on and >30 days => no renew
  const stagingValid = evaluateRenewal({
    settings: { ...baseSettings, staging: true },
    certInfo: validCert,
    meta: { environment: 'staging' },
    now,
  });
  assert.equal(stagingValid.shouldRenew, false);
  assert.equal(stagingValid.reason, 'valid');
});

test('settings validation normalizes subdomain, validates email, and never exposes token', async () => {
  assert.equal(normalizeSubdomain('  My-Server-1.DuckDNS.ORG  '), 'my-server-1');
  assert.equal(normalizeSubdomain('a'), 'a');
  assert.equal(normalizeSubdomain('a'.repeat(63)), 'a'.repeat(63));
  assert.equal(normalizeSubdomain(''), '');

  assert.throws(() => normalizeSubdomain('-leading'), /子網域/);
  assert.throws(() => normalizeSubdomain('trailing-'), /子網域/);
  assert.throws(() => normalizeSubdomain('bad_char'), /子網域/);
  assert.throws(() => normalizeSubdomain('sub.domain'), /子網域/);
  assert.throws(() => normalizeSubdomain('a'.repeat(64)), /子網域/);

  assert.equal(validateEmail(''), '');
  assert.equal(validateEmail('  admin@example.com  '), 'admin@example.com');
  assert.throws(() => validateEmail('not-an-email'), /Email/);
  assert.throws(() => validateEmail('user@localhost'), /Email/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-tls-settings-'));
  try {
    const tlsMgr = createTlsManager({ paths: { dataDir: dir }, quiet: true });
    const saved = await tlsMgr.saveSettings({
      subdomain: 'LaughL4D2.duckdns.org',
      token: 'super-secret-value',
      email: 'ops@example.com',
      staging: true,
    });
    assert.equal(saved.settings.subdomain, 'laughl4d2');
    assert.equal(saved.settings.domain, 'laughl4d2.duckdns.org');
    assert.equal(saved.settings.hasToken, true);
    assert.equal(saved.settings.email, 'ops@example.com');
    assert.equal(saved.settings.staging, true);
    assert.equal('token' in saved.settings, false);
    assert.ok(!JSON.stringify(tlsMgr.publicSettings()).includes('super-secret-value'));
    assert.ok(!JSON.stringify(tlsMgr.status()).includes('super-secret-value'));

    // Blank token preserves existing token
    const kept = await tlsMgr.saveSettings({ subdomain: 'laughl4d2', token: '', staging: false });
    assert.equal(kept.settings.hasToken, true);
    assert.equal(kept.tokenUpdated, false);
    assert.equal(kept.tokenCleared, false);

    // Clear token clears it
    const cleared = await tlsMgr.saveSettings({ clearToken: true });
    assert.equal(cleared.settings.hasToken, false);
    assert.equal(cleared.tokenCleared, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('DNS propagation polling succeeds after retries, fails on timeout, and ACME flow clears TXT even on failure', async () => {
  // 1. Succeeds on 3rd try
  let tries = 0;
  let fakeNow = 1000;
  const ok = await waitForDnsTxt({
    recordName: '_acme-challenge.demo.duckdns.org',
    expectedValue: 'expected-digest-xyz',
    timeoutMs: 30000,
    intervalMs: 5000,
    resolveTxtImpl: async (name) => {
      assert.equal(name, '_acme-challenge.demo.duckdns.org');
      tries += 1;
      if (tries === 1) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      if (tries === 2) return [['stale-value']];
      return [['expected-digest-', 'xyz']];
    },
    sleepImpl: async (ms) => { fakeNow += ms; },
    nowImpl: () => fakeNow,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.attempts, 3);

  // 2. Timeout when expected value never appears
  let timeoutNow = 1000;
  await assert.rejects(
    () => waitForDnsTxt({
      recordName: '_acme-challenge.demo.duckdns.org',
      expectedValue: 'never-appears',
      timeoutMs: 12000,
      intervalMs: 5000,
      resolveTxtImpl: async () => [['wrong-value']],
      sleepImpl: async (ms) => { timeoutNow += ms; },
      nowImpl: () => timeoutNow,
    }),
    (err) => err.code === 'DNS_TIMEOUT',
  );

  // 3. Full ACME flow with mocked acme-client: verifies DNS-01 set/poll/clear, hot-swap, and cleanup on failure
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-tls-acme-'));
  const fetchCalls = [];
  const dnsQueries = [];
  const swapped = [];
  const pems = generateTestCert('demo.duckdns.org', 90);

  let dnsMode = 'propagate';
  const mockAcme = {
    directory: {
      letsencrypt: {
        staging: 'https://staging.example/directory',
        production: 'https://prod.example/directory',
      },
    },
    crypto: {
      createPrivateKey: async () => Buffer.from(pems.private, 'utf8'),
      createCsr: async () => [Buffer.from(pems.private, 'utf8'), Buffer.from('FAKE-CSR', 'utf8')],
    },
    Client: class FakeClient {
      constructor(opts) {
        this.opts = opts;
      }
      async auto(opts) {
        assert.deepEqual(opts.challengePriority, ['dns-01']);
        const authz = { identifier: { type: 'dns', value: 'demo.duckdns.org' } };
        const challenge = { type: 'dns-01', token: 'tok' };
        try {
          await opts.challengeCreateFn(authz, challenge, 'digest-123');
        } finally {
          await opts.challengeRemoveFn(authz, challenge, 'digest-123');
        }
        return pems.cert;
      }
    },
  };

  try {
    const audit = createAudit(path.join(dir, 'audit.jsonl'));
    let dnsTry = 0;
    let clock = 0;
    const tlsMgr = createTlsManager({
      paths: { dataDir: dir },
      audit,
      quiet: true,
      fetchImpl: async (url) => {
        fetchCalls.push(url);
        return { ok: true, status: 200, text: async () => 'OK\ndigest-123\nUPDATED' };
      },
      acmeLoader: () => mockAcme,
      resolveTxtImpl: async (name) => {
        dnsQueries.push(name);
        dnsTry += 1;
        if (dnsMode === 'timeout') return [['nope']];
        return dnsTry >= 2 ? [['digest-123']] : [['old']];
      },
      sleepImpl: async (ms) => { clock += ms; },
      nowImpl: () => Date.now() + clock,
      dnsTimeoutMs: 10000,
      dnsIntervalMs: 5000,
    });
    tlsMgr.attachServer({
      setSecureContext: (ctx) => swapped.push(ctx),
    });
    await tlsMgr.saveSettings({ subdomain: 'demo', token: 'tok-abc', email: 'a@b.co', staging: false });

    const res = await tlsMgr.issue({ manual: true, user: 'admin', ip: '127.0.0.1' });
    assert.equal(res.cert.source, 'le-production');
    assert.equal(res.cert.sourceLabel, "Let's Encrypt 正式");
    assert.deepEqual(res.cert.domains, ['demo.duckdns.org']);
    assert.equal(swapped.length, 1);
    assert.ok(dnsQueries.every((q) => q === '_acme-challenge.demo.duckdns.org'));
    // First fetch sets TXT using bare subdomain (no _acme-challenge., no .duckdns.org); second clears it
    assert.match(fetchCalls[0], /domains=demo&token=tok-abc&txt=digest-123&verbose=true$/);
    assert.match(fetchCalls[1], /domains=demo&token=tok-abc&txt=&clear=true$/);

    // Verify files written in data/tls/
    const savedCert = await fs.readFile(path.join(dir, 'tls', 'le-cert.pem'), 'utf8');
    assert.ok(savedCert.includes('BEGIN CERTIFICATE'));
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'tls', 'meta.json'), 'utf8'));
    assert.equal(meta.environment, 'production');
    assert.equal(meta.domain, 'demo.duckdns.org');

    // Now test timeout failure still clears TXT!
    fetchCalls.length = 0;
    dnsMode = 'timeout';
    await assert.rejects(
      () => tlsMgr.issue({ manual: true, user: 'admin', ip: '127.0.0.1' }),
      (err) => err.code === 'DNS_TIMEOUT',
    );
    assert.equal(fetchCalls.length, 2);
    assert.match(fetchCalls[0], /txt=digest-123&verbose=true$/);
    assert.match(fetchCalls[1], /clear=true$/);

    // Missing acme-client yields clear error without crashing
    const missingMgr = createTlsManager({
      paths: { dataDir: dir },
      audit,
      quiet: true,
      acmeLoader: () => { throw new Error('Cannot find module acme-client'); },
    });
    await missingMgr.load();
    assert.equal(missingMgr.status().acme.packageAvailable, false);
    await assert.rejects(
      () => missingMgr.issue({ manual: true }),
      (err) => err.code === 'ACME_MISSING' && err.message.includes('缺少 acme-client 套件'),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('API enforces auth, CSRF, and password re-auth for token changes and cert issuance', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l4d2-tls-http-'));
  const game = path.join(root, 'game');
  const panel = path.join(root, 'panel');
  await fs.mkdir(path.join(game, 'cfg'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'plugins', 'disabled'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'scripting'), { recursive: true });
  await fs.mkdir(path.join(game, 'addons', 'sourcemod', 'configs'), { recursive: true });

  const pems = generateTestCert('paneltest.duckdns.org', 90);
  const mockAcme = {
    directory: {
      letsencrypt: {
        staging: 'https://staging.example/directory',
        production: 'https://prod.example/directory',
      },
    },
    crypto: {
      createPrivateKey: async () => Buffer.from(pems.private, 'utf8'),
      createCsr: async () => [Buffer.from(pems.private, 'utf8'), Buffer.from('FAKE-CSR', 'utf8')],
    },
    Client: class FakeClient {
      async auto(opts) {
        const authz = { identifier: { type: 'dns', value: 'paneltest.duckdns.org' } };
        const challenge = { type: 'dns-01', token: 'tok' };
        try {
          await opts.challengeCreateFn(authz, challenge, 'http-test-digest');
        } finally {
          await opts.challengeRemoveFn(authz, challenge, 'http-test-digest');
        }
        return pems.cert;
      }
    },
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
    tlsFetchImpl: async () => ({ ok: true, status: 200, text: async () => 'OK' }),
    acmeLoader: () => mockAcme,
    resolveTxtImpl: async () => [['http-test-digest']],
    tlsSleepImpl: async () => {},
    dnsTimeoutMs: 5000,
    dnsIntervalMs: 10,
  });
  await ctx.users.setPassword('admin', 'correcthorsebattery');
  const { server } = await listen(ctx);
  const port = server.address().port;
  const jar = {};

  try {
    // Unauthenticated rejected
    const unauth = await request(port, { path: '/api/tls' });
    assert.equal(unauth.status, 401);

    // Login
    const setup = await request(port, { path: '/api/setup-status' });
    cookieJar(setup, jar);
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
    const authHeaders = () => ({
      'content-type': 'application/json',
      cookie: cookieHeader(jar),
      'x-csrf-token': csrf,
    });

    // Self-signed cert initially served
    const initial = await request(port, { path: '/api/tls', headers: { cookie: cookieHeader(jar) } });
    assert.equal(initial.status, 200);
    assert.equal(initial.json.cert.source, 'self-signed');
    assert.equal(initial.json.settings.hasToken, false);
    const origSelfSignedCert = await fs.readFile(config.resolved.certFile, 'utf8');

    // Saving subdomain/email/staging WITHOUT token does NOT require password
    const saveNoToken = await request(port, {
      method: 'POST',
      path: '/api/tls/settings',
      headers: authHeaders(),
      body: JSON.stringify({ subdomain: 'PanelTest.duckdns.org', email: 'test@example.com', staging: true }),
    });
    assert.equal(saveNoToken.status, 200);
    assert.equal(saveNoToken.json.settings.subdomain, 'paneltest');
    assert.equal(saveNoToken.json.settings.staging, true);

    // Saving a new token WITHOUT password fails 401
    const saveTokenNoPass = await request(port, {
      method: 'POST',
      path: '/api/tls/settings',
      headers: authHeaders(),
      body: JSON.stringify({ subdomain: 'paneltest', token: 'secret-duck-token', staging: true }),
    });
    assert.equal(saveTokenNoPass.status, 401);
    assert.equal(saveTokenNoPass.json.code, 'BAD_PASSWORD');

    // Saving a new token WITH correct password succeeds and NEVER returns the token
    const saveTokenOk = await request(port, {
      method: 'POST',
      path: '/api/tls/settings',
      headers: authHeaders(),
      body: JSON.stringify({
        subdomain: 'paneltest',
        token: 'secret-duck-token',
        staging: true,
        password: 'correcthorsebattery',
      }),
    });
    assert.equal(saveTokenOk.status, 200);
    assert.equal(saveTokenOk.json.settings.hasToken, true);
    assert.ok(!saveTokenOk.raw.includes('secret-duck-token'));

    // Issuing cert WITHOUT/WRONG password fails 401
    const issueBadPass = await request(port, {
      method: 'POST',
      path: '/api/tls/issue',
      headers: authHeaders(),
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(issueBadPass.status, 401);
    assert.equal(issueBadPass.json.code, 'BAD_PASSWORD');

    // Issuing cert WITH correct password succeeds and hot-swaps cert without touching self-signed file
    const issueOk = await request(port, {
      method: 'POST',
      path: '/api/tls/issue',
      headers: authHeaders(),
      body: JSON.stringify({ password: 'correcthorsebattery' }),
    });
    assert.equal(issueOk.status, 200);
    assert.equal(issueOk.json.cert.source, 'le-staging');
    assert.equal(issueOk.json.cert.sourceLabel, "Let's Encrypt 測試");
    assert.deepEqual(issueOk.json.cert.domains, ['paneltest.duckdns.org']);
    assert.ok(!issueOk.raw.includes('secret-duck-token'));

    // Verify self-signed fallback cert file was NOT modified
    const afterSelfSignedCert = await fs.readFile(config.resolved.certFile, 'utf8');
    assert.equal(afterSelfSignedCert, origSelfSignedCert);

    // Clearing token requires password
    const clearNoPass = await request(port, {
      method: 'POST',
      path: '/api/tls/settings',
      headers: authHeaders(),
      body: JSON.stringify({ clearToken: true }),
    });
    assert.equal(clearNoPass.status, 401);

    const clearOk = await request(port, {
      method: 'POST',
      path: '/api/tls/settings',
      headers: authHeaders(),
      body: JSON.stringify({ clearToken: true, password: 'correcthorsebattery' }),
    });
    assert.equal(clearOk.status, 200);
    assert.equal(clearOk.json.settings.hasToken, false);

    // Check audit never leaked the secret token
    const auditEntries = await ctx.audit.read(50);
    assert.ok(!JSON.stringify(auditEntries).includes('secret-duck-token'));

    // Verify owner /api/me has canManageTls=true
    const ownerMe = await request(port, { path: '/api/me', headers: { cookie: cookieHeader(jar) } });
    assert.equal(ownerMe.status, 200);
    assert.equal(ownerMe.json.canManageTls, true);

    // Create an operator, finish forced password change, and verify ALL /api/tls* routes return 403 + tls.denied audit
    const createdOp = await ctx.users.createOperator({ username: 'tlsop', createdBy: 'admin' });
    await ctx.users.setPassword('tlsop', 'operator-tls-pass-123');
    const opJar = {};
    const opSetup = await request(port, { path: '/api/setup-status' });
    cookieJar(opSetup, opJar);
    const opLogin = await request(port, {
      method: 'POST',
      path: '/api/login',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(opJar),
        'x-csrf-token': opJar.l4d2_csrf,
      },
      body: JSON.stringify({ username: 'tlsop', password: 'operator-tls-pass-123' }),
    });
    assert.equal(opLogin.status, 200);
    cookieJar(opLogin, opJar);
    const opCsrf = opLogin.json.csrfToken;
    const opHeaders = () => ({
      'content-type': 'application/json',
      cookie: cookieHeader(opJar),
      'x-csrf-token': opCsrf,
    });

    const opMe = await request(port, { path: '/api/me', headers: { cookie: cookieHeader(opJar) } });
    assert.equal(opMe.status, 200);
    assert.equal(opMe.json.canManageTls, false);
    assert.equal(opMe.json.canManageAccounts, false);

    const opTlsGet = await request(port, { path: '/api/tls', headers: { cookie: cookieHeader(opJar) } });
    assert.equal(opTlsGet.status, 403);
    assert.equal(opTlsGet.json.code, 'FORBIDDEN');
    assert.equal(opTlsGet.json.error, '只有擁有者可以管理 HTTPS 憑證。');

    const opTlsSettings = await request(port, {
      method: 'POST',
      path: '/api/tls/settings',
      headers: opHeaders(),
      body: JSON.stringify({ subdomain: 'hijack', staging: true }),
    });
    assert.equal(opTlsSettings.status, 403);
    assert.equal(opTlsSettings.json.code, 'FORBIDDEN');
    assert.equal(opTlsSettings.json.error, '只有擁有者可以管理 HTTPS 憑證。');

    const opTlsIssue = await request(port, {
      method: 'POST',
      path: '/api/tls/issue',
      headers: opHeaders(),
      body: JSON.stringify({ password: 'operator-tls-pass-123' }),
    });
    assert.equal(opTlsIssue.status, 403);
    assert.equal(opTlsIssue.json.code, 'FORBIDDEN');
    assert.equal(opTlsIssue.json.error, '只有擁有者可以管理 HTTPS 憑證。');

    // Audit records tls.denied for all 3 operator requests
    const allAudit = await ctx.audit.read(100);
    const tlsDenied = allAudit.filter((e) => e.action === 'tls.denied' && e.user === 'tlsop' && e.ok === false);
    assert.equal(tlsDenied.length, 3);
    assert.deepEqual(
      tlsDenied.map((e) => `${e.detail.method} ${e.detail.path}`).sort(),
      ['GET /tls', 'POST /tls/issue', 'POST /tls/settings'],
    );
    assert.ok(createdOp.username === 'tlsop');
  } finally {
    ctx.tls.stop();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
