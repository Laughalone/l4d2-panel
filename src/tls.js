'use strict';

const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs/promises');
const path = require('path');
const tls = require('tls');
const { atomicWrite } = require('./atomic');
const { PanelError } = require('./errors');
const { createMutex } = require('./mutex');

const DUCKDNS_SUFFIX = '.duckdns.org';
const SUBDOMAIN_RE = /^[a-z0-9-]{1,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RENEW_BEFORE_DAYS = 30;
const DUCKDNS_INTERVAL_MS = 15 * 60 * 1000;
const DUCKDNS_RETRY_DELAY_MS = 3 * 1000;
const RENEW_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const DNS_TIMEOUT_MS = 120 * 1000;
const DNS_INTERVAL_MS = 5 * 1000;
const FETCH_TIMEOUT_MS = 15 * 1000;
const PUBLIC_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];

function normalizeSubdomain(input) {
  if (input == null || input === '') return '';
  if (typeof input !== 'string') {
    throw new PanelError('DuckDNS 子網域必須是文字。', 'TLS_SUBDOMAIN', 400);
  }
  let value = input.trim().toLowerCase();
  if (!value) return '';
  if (value.endsWith('.')) value = value.slice(0, -1);
  if (value.endsWith(DUCKDNS_SUFFIX)) {
    value = value.slice(0, -DUCKDNS_SUFFIX.length);
  }
  if (!SUBDOMAIN_RE.test(value) || value.startsWith('-') || value.endsWith('-')) {
    throw new PanelError('DuckDNS 子網域只能包含小寫英數與連字號（1–63 字元），且開頭與結尾不可為連字號。', 'TLS_SUBDOMAIN', 400);
  }
  return value;
}

function validateEmail(input) {
  if (input == null || input === '') return '';
  if (typeof input !== 'string') {
    throw new PanelError('聯絡 Email 必須是文字。', 'TLS_EMAIL', 400);
  }
  const value = input.trim();
  if (!value) return '';
  if (value.length > 254 || !EMAIL_RE.test(value)) {
    throw new PanelError('聯絡 Email 格式不正確。', 'TLS_EMAIL', 400);
  }
  return value;
}

function validateToken(input) {
  if (typeof input !== 'string') {
    throw new PanelError('DuckDNS token 必須是文字。', 'TLS_TOKEN', 400);
  }
  const value = input.trim();
  if (!value) return '';
  if (value.length > 256 || /[\s\r\n\0-\x1f\x7f]/.test(value)) {
    throw new PanelError('DuckDNS token 格式不正確。', 'TLS_TOKEN', 400);
  }
  return value;
}

function redactSecret(input, secrets = []) {
  let text = input instanceof Error ? (input.message || String(input)) : String(input == null ? '' : input);
  text = text.replace(/https?:\/\/[^\s'"<>]*duckdns\.org[^\s'"<>]*/gi, 'https://www.duckdns.org/[redacted]');
  text = text.replace(/([?&])token=[^&\s'"<>]+/gi, '$1token=[REDACTED]');
  const list = Array.isArray(secrets) ? secrets : [secrets];
  for (const item of list) {
    if (typeof item !== 'string' || !item) continue;
    text = text.split(item).join('[REDACTED]');
    const encoded = encodeURIComponent(item);
    if (encoded && encoded !== item) {
      text = text.split(encoded).join('[REDACTED]');
    }
  }
  return text.trim().slice(0, 400);
}

function buildDuckDnsIpUrl(subdomain, token) {
  return `https://www.duckdns.org/update?domains=${encodeURIComponent(subdomain)}&token=${encodeURIComponent(token)}&ip=`;
}

function buildDuckDnsTxtUrl(subdomain, token, txt) {
  return `https://www.duckdns.org/update?domains=${encodeURIComponent(subdomain)}&token=${encodeURIComponent(token)}&txt=${encodeURIComponent(txt)}&verbose=true`;
}

function buildDuckDnsClearTxtUrl(subdomain, token) {
  return `https://www.duckdns.org/update?domains=${encodeURIComponent(subdomain)}&token=${encodeURIComponent(token)}&txt=&clear=true`;
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/)[0].trim();
}

function extractCn(dn) {
  const match = String(dn || '').match(/(?:^|\n)CN=([^\n]+)/);
  return match ? match[1].trim() : '';
}

function parseSanDomains(san, subject) {
  const domains = [];
  const seen = new Set();
  const add = (value) => {
    const clean = String(value || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    domains.push(clean);
  };
  if (typeof san === 'string' && san.trim()) {
    for (const part of san.split(',')) {
      const trimmed = part.trim();
      if (trimmed.startsWith('DNS:')) add(trimmed.slice(4));
      else if (trimmed.startsWith('IP Address:')) add(trimmed.slice(11));
    }
  }
  if (domains.length === 0) {
    const cn = extractCn(subject);
    if (cn) add(cn);
  }
  return domains;
}

function parseCertificatePem(certPem) {
  const x509 = new crypto.X509Certificate(certPem);
  const notBefore = new Date(x509.validFrom);
  const notAfter = new Date(x509.validTo);
  const issuerLine = String(x509.issuer || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(', ');
  const subjectLine = String(x509.subject || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(', ');
  return {
    issuer: issuerLine,
    issuerCn: extractCn(x509.issuer),
    subject: subjectLine,
    subjectCn: extractCn(x509.subject),
    domains: parseSanDomains(x509.subjectAltName, x509.subject),
    notBefore,
    notAfter,
  };
}

function inferLeEnvironment(certInfo) {
  const issuer = String(certInfo?.issuer || '');
  if (/staging|\(STAGING\)|Fake LE/i.test(issuer)) return 'staging';
  return 'production';
}

function evaluateRenewal({ settings, certInfo, meta, now = Date.now(), renewBeforeDays = RENEW_BEFORE_DAYS }) {
  const subdomain = settings && typeof settings.subdomain === 'string' ? settings.subdomain.trim().toLowerCase() : '';
  const hasToken = Boolean(settings && (settings.token || settings.hasToken));
  if (!subdomain || !hasToken) {
    return { shouldRenew: false, reason: 'unconfigured', daysRemaining: null };
  }
  const targetDomain = `${subdomain}${DUCKDNS_SUFFIX}`;
  const targetEnv = settings.staging ? 'staging' : 'production';
  if (!certInfo || !(certInfo.notAfter instanceof Date) || Number.isNaN(certInfo.notAfter.getTime())) {
    return { shouldRenew: true, reason: 'missing', daysRemaining: null };
  }
  const certEnv = (meta && (meta.environment === 'staging' || meta.environment === 'production'))
    ? meta.environment
    : inferLeEnvironment(certInfo);
  if (certEnv !== targetEnv) {
    return { shouldRenew: true, reason: 'environment_changed', daysRemaining: null };
  }
  const domains = Array.isArray(certInfo.domains) ? certInfo.domains.map((item) => item.toLowerCase()) : [];
  if (!domains.includes(targetDomain)) {
    return { shouldRenew: true, reason: 'domain_changed', daysRemaining: null };
  }
  const remainingMs = certInfo.notAfter.getTime() - now;
  const daysRemaining = remainingMs / (24 * 60 * 60 * 1000);
  if (remainingMs <= 0) {
    return { shouldRenew: true, reason: 'expired', daysRemaining: 0 };
  }
  if (daysRemaining < renewBeforeDays) {
    return { shouldRenew: true, reason: 'expiring_soon', daysRemaining };
  }
  return { shouldRenew: false, reason: 'valid', daysRemaining };
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function defaultResolverFactory() {
  const resolver = new dns.promises.Resolver();
  resolver.setServers(PUBLIC_DNS_SERVERS);
  return resolver;
}

async function waitForDnsTxt({
  recordName,
  expectedValue,
  timeoutMs = DNS_TIMEOUT_MS,
  intervalMs = DNS_INTERVAL_MS,
  resolverFactory = defaultResolverFactory,
  resolveTxtImpl = null,
  sleepImpl = defaultSleep,
  nowImpl = () => Date.now(),
}) {
  const resolver = resolveTxtImpl ? null : resolverFactory();
  const resolveTxt = resolveTxtImpl || ((name) => resolver.resolveTxt(name));
  const deadline = nowImpl() + timeoutMs;
  let attempts = 0;
  while (true) {
    attempts += 1;
    try {
      const records = await resolveTxt(recordName);
      if (Array.isArray(records)) {
        const values = records.map((entry) => (Array.isArray(entry) ? entry.join('') : String(entry)));
        if (values.includes(expectedValue)) {
          return { ok: true, attempts };
        }
      }
    } catch {
      // Transient NXDOMAIN / NODATA / SERVFAIL while DNS propagates.
    }
    if (nowImpl() >= deadline) {
      throw new PanelError('DNS TXT 記錄等待生效逾時（超過 2 分鐘），請稍後再試。', 'DNS_TIMEOUT', 504);
    }
    const remaining = deadline - nowImpl();
    const waitMs = Math.min(intervalMs, Math.max(0, remaining));
    if (waitMs > 0) await sleepImpl(waitMs);
    else if (intervalMs > 0) await sleepImpl(0);
  }
}

function sourceLabel(source) {
  if (source === 'le-production') return "Let's Encrypt 正式";
  if (source === 'le-staging') return "Let's Encrypt 測試";
  if (source === 'custom') return '自訂憑證';
  return '自簽';
}

function formatCertStatus(active, now) {
  if (!active || !active.certInfo) {
    return {
      source: active?.source || 'self-signed',
      sourceLabel: sourceLabel(active?.source || 'self-signed'),
      issuer: '',
      subject: '',
      domains: [],
      notBefore: null,
      notAfter: null,
      daysRemaining: null,
      expired: false,
    };
  }
  const info = active.certInfo;
  const remainingMs = info.notAfter.getTime() - now;
  const daysRemaining = Math.floor(remainingMs / (24 * 60 * 60 * 1000));
  return {
    source: active.source,
    sourceLabel: sourceLabel(active.source),
    issuer: info.issuer,
    subject: info.subject,
    domains: info.domains,
    notBefore: info.notBefore.toISOString(),
    notAfter: info.notAfter.toISOString(),
    daysRemaining: remainingMs <= 0 ? 0 : daysRemaining,
    expired: remainingMs <= 0,
  };
}

function createTlsManager({
  paths,
  audit,
  quiet = false,
  fetchImpl = null,
  acmeLoader = null,
  resolverFactory = defaultResolverFactory,
  resolveTxtImpl = null,
  sleepImpl = defaultSleep,
  dnsTimeoutMs = DNS_TIMEOUT_MS,
  dnsIntervalMs = DNS_INTERVAL_MS,
  duckDnsIntervalMs = DUCKDNS_INTERVAL_MS,
  duckDnsRetryDelayMs = DUCKDNS_RETRY_DELAY_MS,
  renewCheckIntervalMs = RENEW_CHECK_INTERVAL_MS,
  renewBeforeDays = RENEW_BEFORE_DAYS,
  nowImpl = () => Date.now(),
}) {
  const settingsFile = paths.tlsSettingsFile || path.join(paths.dataDir, 'tls.json');
  const tlsDir = paths.tlsDir || path.join(paths.dataDir, 'tls');
  const accountKeyFile = path.join(tlsDir, 'account.key');
  const leCertFile = path.join(tlsDir, 'le-cert.pem');
  const leKeyFile = path.join(tlsDir, 'le-key.pem');
  const metaFile = path.join(tlsDir, 'meta.json');
  const persistMutex = createMutex();

  let state = {
    subdomain: '',
    token: '',
    email: '',
    staging: false,
    duckdns: null,
    acme: {
      lastError: '',
      lastAttemptAt: null,
      lastSuccessAt: null,
    },
  };
  let activeCert = { source: 'self-signed', certInfo: null };
  let httpsServer = null;
  let issuing = false;
  let duckTimer = null;
  let renewTimer = null;
  let started = false;

  function getFetch() {
    if (fetchImpl) return fetchImpl;
    if (typeof globalThis.fetch === 'function') return globalThis.fetch.bind(globalThis);
    throw new PanelError('目前 Node 環境缺少 fetch。', 'TLS_FETCH', 500);
  }

  async function writeAudit(entry) {
    if (!audit || typeof audit.write !== 'function') return;
    try {
      const actor = typeof entry?.user === 'string' && entry.user.trim() ? entry.user.trim() : 'system';
      await audit.write({ ...entry, user: actor });
    } catch (err) {
      if (!quiet) console.error(`TLS 稽核寫入失敗：${redactSecret(err, [state.token])}`);
    }
  }

  async function saveStateToDisk() {
    const payload = `${JSON.stringify(state, null, 2)}\n`;
    await persistMutex(async () => {
      await atomicWrite(settingsFile, payload);
      await fs.chmod(settingsFile, 0o600).catch(() => {});
    });
  }

  async function load() {
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT' && !quiet) {
        console.warn(`讀取 TLS 設定失敗，使用預設值：${err.message}`);
      }
      return publicSettings();
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return publicSettings();
    try {
      state.subdomain = normalizeSubdomain(raw.subdomain || '');
    } catch {
      state.subdomain = '';
    }
    try {
      state.token = typeof raw.token === 'string' ? validateToken(raw.token) : '';
    } catch {
      state.token = '';
    }
    try {
      state.email = validateEmail(raw.email || '');
    } catch {
      state.email = '';
    }
    state.staging = raw.staging === true;
    if (raw.duckdns && typeof raw.duckdns === 'object') {
      state.duckdns = {
        ok: raw.duckdns.ok === true,
        at: typeof raw.duckdns.at === 'string' ? raw.duckdns.at : null,
        message: redactSecret(raw.duckdns.message || '', [state.token]),
      };
    }
    if (raw.acme && typeof raw.acme === 'object') {
      state.acme = {
        lastError: redactSecret(raw.acme.lastError || '', [state.token]),
        lastAttemptAt: typeof raw.acme.lastAttemptAt === 'string' ? raw.acme.lastAttemptAt : null,
        lastSuccessAt: typeof raw.acme.lastSuccessAt === 'string' ? raw.acme.lastSuccessAt : null,
      };
    }
    return publicSettings();
  }

  function publicSettings() {
    return {
      subdomain: state.subdomain,
      domain: state.subdomain ? `${state.subdomain}${DUCKDNS_SUFFIX}` : '',
      hasToken: Boolean(state.token),
      email: state.email,
      staging: state.staging,
    };
  }

  function validateSettingsInput(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new PanelError('TLS 設定格式不正確。', 'TLS_SETTINGS', 400);
    }
    const subdomain = input.subdomain !== undefined ? normalizeSubdomain(input.subdomain) : state.subdomain;
    const email = input.email !== undefined ? validateEmail(input.email) : state.email;
    let staging = state.staging;
    if (input.staging !== undefined) {
      if (typeof input.staging !== 'boolean') {
        throw new PanelError('staging 必須是布林值。', 'TLS_SETTINGS', 400);
      }
      staging = input.staging;
    }
    const clearToken = input.clearToken === true;
    const rawToken = input.token !== undefined ? validateToken(input.token) : '';
    if (clearToken && rawToken) {
      throw new PanelError('請勿同時填入新 token 與勾選清除 token。', 'TLS_SETTINGS', 400);
    }
    const touchesToken = clearToken || Boolean(rawToken);
    return {
      subdomain,
      email,
      staging,
      clearToken,
      rawToken,
      touchesToken,
    };
  }

  async function saveSettings(input = {}) {
    const validated = validateSettingsInput(input);
    const tokenUpdated = Boolean(validated.rawToken);
    const tokenCleared = validated.clearToken;
    state.subdomain = validated.subdomain;
    state.email = validated.email;
    state.staging = validated.staging;
    if (tokenCleared) state.token = '';
    else if (tokenUpdated) state.token = validated.rawToken;
    await saveStateToDisk();
    if (started && state.subdomain && state.token) {
      updateDuckDnsIp().catch(() => {});
    }
    return {
      settings: publicSettings(),
      tokenUpdated,
      tokenCleared,
    };
  }

  async function readStoredLeBundle() {
    let cert;
    let key;
    try {
      [cert, key] = await Promise.all([fs.readFile(leCertFile), fs.readFile(leKeyFile)]);
    } catch {
      return null;
    }
    let meta = null;
    try {
      const parsed = JSON.parse(await fs.readFile(metaFile, 'utf8'));
      if (parsed && typeof parsed === 'object') meta = parsed;
    } catch {
      meta = null;
    }
    let certInfo;
    try {
      certInfo = parseCertificatePem(cert);
      tls.createSecureContext({ cert, key });
    } catch {
      return null;
    }
    const environment = (meta && (meta.environment === 'staging' || meta.environment === 'production'))
      ? meta.environment
      : inferLeEnvironment(certInfo);
    return { cert, key, certInfo, meta: { ...(meta || {}), environment } };
  }

  async function loadInitialTls(fallbackTls, { tlsProvided = false } = {}) {
    const bundle = await readStoredLeBundle();
    if (bundle && bundle.certInfo.notAfter.getTime() > nowImpl()) {
      const source = bundle.meta.environment === 'staging' ? 'le-staging' : 'le-production';
      activeCert = { source, certInfo: bundle.certInfo };
      return {
        cert: bundle.cert,
        key: bundle.key,
        source,
        generated: false,
      };
    }
    let fallbackInfo = null;
    try {
      fallbackInfo = parseCertificatePem(fallbackTls.cert);
    } catch {
      fallbackInfo = null;
    }
    const source = tlsProvided ? 'custom' : 'self-signed';
    activeCert = { source, certInfo: fallbackInfo };
    return {
      cert: fallbackTls.cert,
      key: fallbackTls.key,
      source,
      generated: Boolean(fallbackTls.generated),
    };
  }

  function attachServer(server) {
    httpsServer = server;
  }

  async function fetchDuckDns(url, token) {
    const fetchFn = getFetch();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
      if (timer && typeof timer.unref === 'function') timer.unref();
      try {
        const res = await fetchFn(url, controller ? { method: 'GET', signal: controller.signal } : { method: 'GET' });
        const text = await res.text();
        if (!res.ok) {
          if (attempt === 0 && res.status >= 500 && res.status < 600) {
            if (duckDnsRetryDelayMs > 0) await sleepImpl(duckDnsRetryDelayMs);
            continue;
          }
          throw new PanelError(`DuckDNS 回傳 HTTP ${res.status}`, 'DUCKDNS_HTTP', 502);
        }
        return text;
      } catch (err) {
        if (err instanceof PanelError) throw err;
        const safeMsg = redactSecret(err, [token]);
        throw new PanelError(`無法連線 DuckDNS：${safeMsg || '網路錯誤'}`, 'DUCKDNS_NETWORK', 502);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw new PanelError('DuckDNS 回傳 HTTP 502', 'DUCKDNS_HTTP', 502);
  }

  async function updateDuckDnsIp() {
    const subdomain = state.subdomain;
    const token = state.token;
    if (!subdomain || !token) return { skipped: true };
    const at = new Date(nowImpl()).toISOString();
    try {
      const url = buildDuckDnsIpUrl(subdomain, token);
      const body = await fetchDuckDns(url, token);
      const line = firstLine(body);
      if (line === 'OK') {
        state.duckdns = { ok: true, at, message: 'IP 更新成功' };
        await saveStateToDisk().catch(() => {});
        return state.duckdns;
      }
      const message = line === 'KO'
        ? 'DuckDNS 回傳 KO（請檢查子網域或 token）'
        : 'DuckDNS 回應格式異常';
      state.duckdns = { ok: false, at, message };
      await saveStateToDisk().catch(() => {});
      await writeAudit({
        user: 'system',
        ip: '127.0.0.1',
        action: 'duckdns.update',
        ok: false,
        detail: { subdomain, message },
      });
      return state.duckdns;
    } catch (err) {
      const message = redactSecret(err, [token]) || 'DuckDNS 更新失敗';
      state.duckdns = { ok: false, at, message };
      await saveStateToDisk().catch(() => {});
      await writeAudit({
        user: 'system',
        ip: '127.0.0.1',
        action: 'duckdns.update',
        ok: false,
        detail: { subdomain, message },
      });
      if (!quiet) console.error(`DuckDNS 更新失敗：${message}`);
      return state.duckdns;
    }
  }

  async function setDuckDnsTxt(subdomain, token, txtValue) {
    const url = buildDuckDnsTxtUrl(subdomain, token, txtValue);
    const body = await fetchDuckDns(url, token);
    if (firstLine(body) !== 'OK') {
      throw new PanelError('DuckDNS 設定 TXT 記錄失敗（回傳 KO），請檢查子網域與 token。', 'DUCKDNS_TXT', 502);
    }
  }

  async function clearDuckDnsTxt(subdomain, token) {
    const url = buildDuckDnsClearTxtUrl(subdomain, token);
    const body = await fetchDuckDns(url, token);
    if (firstLine(body) !== 'OK') {
      throw new PanelError('DuckDNS 清除 TXT 記錄失敗。', 'DUCKDNS_TXT_CLEAR', 502);
    }
  }

  function loadAcmeClient() {
    try {
      return acmeLoader ? acmeLoader() : require('acme-client');
    } catch {
      throw new PanelError('缺少 acme-client 套件，無法申請憑證。請確認已完成相依套件安裝。', 'ACME_MISSING', 500);
    }
  }

  function isAcmePackageAvailable() {
    if (acmeLoader) {
      try {
        return Boolean(acmeLoader());
      } catch {
        return false;
      }
    }
    try {
      require.resolve('acme-client');
      return true;
    } catch {
      return false;
    }
  }

  async function loadOrCreateAccountKey(acme) {
    try {
      const existing = await fs.readFile(accountKeyFile);
      if (existing && existing.length > 0) return existing;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const key = await acme.crypto.createPrivateKey();
    await atomicWrite(accountKeyFile, key);
    await fs.chmod(accountKeyFile, 0o600).catch(() => {});
    return key;
  }

  async function issue({ manual = false, user = 'system', ip = '127.0.0.1' } = {}) {
    const actor = typeof user === 'string' && user.trim() ? user.trim() : (manual ? 'unknown' : 'system');
    if (issuing) {
      throw new PanelError('憑證申請正在進行中，請稍候再試。', 'TLS_BUSY', 409);
    }
    const subdomain = state.subdomain;
    const token = state.token;
    const email = state.email;
    const staging = state.staging;
    if (!subdomain || !token) {
      throw new PanelError('請先設定 DuckDNS 子網域與 token。', 'TLS_CONFIG', 400);
    }
    const domain = `${subdomain}${DUCKDNS_SUFFIX}`;
    const environment = staging ? 'staging' : 'production';
    issuing = true;
    state.acme.lastAttemptAt = new Date(nowImpl()).toISOString();
    let txtSet = false;

    try {
      const acme = loadAcmeClient();
      const accountKey = await loadOrCreateAccountKey(acme);
      const directoryUrl = staging
        ? acme.directory.letsencrypt.staging
        : acme.directory.letsencrypt.production;
      const client = new acme.Client({ directoryUrl, accountKey });
      const [certKey, csr] = await acme.crypto.createCsr({
        commonName: domain,
        altNames: [domain],
      });

      const cert = await client.auto({
        csr,
        email: email || undefined,
        termsOfServiceAgreed: true,
        skipChallengeVerification: true,
        challengePriority: ['dns-01'],
        challengeCreateFn: async (_authz, challenge, keyAuthorization) => {
          if (challenge.type !== 'dns-01') {
            throw new PanelError(`不支援的驗證類型：${challenge.type}`, 'ACME_CHALLENGE', 500);
          }
          await setDuckDnsTxt(subdomain, token, keyAuthorization);
          txtSet = true;
          await waitForDnsTxt({
            recordName: `_acme-challenge.${domain}`,
            expectedValue: keyAuthorization,
            timeoutMs: dnsTimeoutMs,
            intervalMs: dnsIntervalMs,
            resolverFactory,
            resolveTxtImpl,
            sleepImpl,
            nowImpl,
          });
        },
        challengeRemoveFn: async () => {
          txtSet = false;
          try {
            await clearDuckDnsTxt(subdomain, token);
          } catch (cleanErr) {
            if (!quiet) console.error(`清除 DuckDNS TXT 失敗：${redactSecret(cleanErr, [token])}`);
          }
        },
      });

      const certPem = Buffer.isBuffer(cert) ? cert.toString('utf8') : String(cert);
      const keyPem = Buffer.isBuffer(certKey) ? certKey : Buffer.from(String(certKey), 'utf8');
      const certInfo = parseCertificatePem(certPem);
      tls.createSecureContext({ cert: certPem, key: keyPem });

      await atomicWrite(leKeyFile, keyPem);
      await fs.chmod(leKeyFile, 0o600).catch(() => {});
      await atomicWrite(leCertFile, certPem);
      const meta = {
        environment,
        domain,
        issuedAt: new Date(nowImpl()).toISOString(),
      };
      await atomicWrite(metaFile, `${JSON.stringify(meta, null, 2)}\n`);

      if (httpsServer && typeof httpsServer.setSecureContext === 'function') {
        httpsServer.setSecureContext({ cert: certPem, key: keyPem });
      }
      activeCert = {
        source: staging ? 'le-staging' : 'le-production',
        certInfo,
      };
      state.acme.lastError = '';
      state.acme.lastSuccessAt = meta.issuedAt;
      await saveStateToDisk().catch(() => {});
      await writeAudit({
        user: actor,
        ip,
        action: 'tls.issue',
        ok: true,
        detail: { domain, environment, manual },
      });
      return status();
    } catch (err) {
      const safeMsg = redactSecret(err, [token]) || '憑證申請失敗';
      state.acme.lastError = safeMsg;
      await saveStateToDisk().catch(() => {});
      await writeAudit({
        user: actor,
        ip,
        action: 'tls.issue',
        ok: false,
        detail: {
          domain,
          environment,
          manual,
          code: err instanceof PanelError ? err.code : 'ACME_ERROR',
          error: safeMsg,
        },
      });
      if (!quiet) console.error(`ACME 憑證申請失敗：${safeMsg}`);
      if (err instanceof PanelError) {
        throw new PanelError(safeMsg, err.code, err.status);
      }
      throw new PanelError(`憑證申請失敗：${safeMsg}`, 'ACME_ERROR', 502);
    } finally {
      if (txtSet) {
        txtSet = false;
        await clearDuckDnsTxt(subdomain, token).catch((cleanErr) => {
          if (!quiet) console.error(`清除 DuckDNS TXT 失敗：${redactSecret(cleanErr, [token])}`);
        });
      }
      issuing = false;
    }
  }

  async function checkAndRenew() {
    const bundle = await readStoredLeBundle();
    const decision = evaluateRenewal({
      settings: state,
      certInfo: bundle ? bundle.certInfo : null,
      meta: bundle ? bundle.meta : null,
      now: nowImpl(),
      renewBeforeDays,
    });
    if (!decision.shouldRenew) {
      return { renewed: false, reason: decision.reason };
    }
    if (issuing) {
      return { renewed: false, reason: 'busy' };
    }
    try {
      await issue({ manual: false, user: 'system', ip: '127.0.0.1' });
      return { renewed: true, reason: decision.reason };
    } catch (err) {
      return { renewed: false, reason: 'error', error: redactSecret(err, [state.token]) };
    }
  }

  function start() {
    if (started) return;
    started = true;
    if (state.subdomain && state.token) {
      updateDuckDnsIp().catch(() => {});
      checkAndRenew().catch(() => {});
    }
    duckTimer = setInterval(() => {
      if (state.subdomain && state.token) {
        updateDuckDnsIp().catch(() => {});
      }
    }, duckDnsIntervalMs);
    if (typeof duckTimer.unref === 'function') duckTimer.unref();

    renewTimer = setInterval(() => {
      if (state.subdomain && state.token) {
        checkAndRenew().catch(() => {});
      }
    }, renewCheckIntervalMs);
    if (typeof renewTimer.unref === 'function') renewTimer.unref();
  }

  function stop() {
    started = false;
    if (duckTimer) clearInterval(duckTimer);
    if (renewTimer) clearInterval(renewTimer);
    duckTimer = null;
    renewTimer = null;
  }

  function status() {
    return {
      settings: publicSettings(),
      cert: formatCertStatus(activeCert, nowImpl()),
      duckdns: state.duckdns ? { ...state.duckdns } : null,
      acme: {
        issuing,
        lastError: state.acme.lastError || '',
        lastAttemptAt: state.acme.lastAttemptAt,
        lastSuccessAt: state.acme.lastSuccessAt,
        packageAvailable: isAcmePackageAvailable(),
      },
    };
  }

  return {
    load,
    publicSettings,
    validateSettingsInput,
    saveSettings,
    loadInitialTls,
    attachServer,
    updateDuckDnsIp,
    issue,
    checkAndRenew,
    start,
    stop,
    status,
    // Exposed for targeted tests
    setDuckDnsTxt,
    clearDuckDnsTxt,
  };
}

module.exports = {
  createTlsManager,
  normalizeSubdomain,
  validateEmail,
  validateToken,
  redactSecret,
  buildDuckDnsIpUrl,
  buildDuckDnsTxtUrl,
  buildDuckDnsClearTxtUrl,
  parseCertificatePem,
  evaluateRenewal,
  waitForDnsTxt,
  RENEW_BEFORE_DAYS,
  DUCKDNS_INTERVAL_MS,
  RENEW_CHECK_INTERVAL_MS,
  PUBLIC_DNS_SERVERS,
};
