'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const { atomicWrite } = require('../atomic');
const { parseVersion, isNewer } = require('./version');
const { verifyFileSha256 } = require('./checksum');
const { downloadToFile, updateError } = require('./download');
const { releaseApiUrl, rawChangelogUrl } = require('./release');
const { sectionsBetween, formatSections, MAX_INPUT_BYTES } = require('../changelog');
const {
  latestPageUrl,
  assetDownloadUrl,
  parseLatestLocation,
  headerValue,
  rateLimitUntil,
  formatRateLimitMessage,
} = require('./probe');
const { extractZipSafe } = require('./zip-safe');
const { lockfileChanged, readStagedVersion, backupStamp, syncTree, findLatestBackup } = require('./tree');
const { detectWindowMode, pidAlive, buildUpdaterSpawn } = require('./restart');

function createUpdateService({
  config,
  paths,
  version,
  audit,
  fetchImpl = global.fetch,
  spawnImpl = spawn,
  downloadImpl = downloadToFile,
}) {
  const updateDir = path.join(paths.dataDir, 'update');
  const statusFile = path.join(updateDir, 'status.json');
  const resultFile = path.join(updateDir, 'result.json');
  const pendingFile = path.join(updateDir, 'pending.json');
  const runningFile = path.join(updateDir, 'running.json');
  const runtimeFile = path.join(paths.dataDir, 'panel-runtime.json');
  const notesCacheFile = path.join(updateDir, 'notes-cache.json');
  const notesTtlMs = 6 * 60 * 60 * 1000;
  const state = {
    latestVersion: null,
    updateAvailable: false,
    notes: '',
    htmlUrl: '',
    checkedAt: null,
    error: null,
    release: null,
    lastResult: null,
    rollback: null,
    notice: null,
    apiLimitedUntil: 0,
    pageLimitedUntil: 0,
  };
  let applying = false;
  let inflight = null;
  let announcedVersion = null;
  let listenPort = 0;
  let timer = null;
  let firstTimer = null;
  let loaded = false;

  function readJson(file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  async function load() {
    if (loaded) return;
    loaded = true;
    const saved = readJson(statusFile);
    if (saved && typeof saved === 'object') {
      const latest = parseVersion(saved.latestVersion || '');
      state.latestVersion = latest ? latest.raw : null;
      state.notes = typeof saved.notes === 'string' ? saved.notes : '';
      state.htmlUrl = typeof saved.htmlUrl === 'string' ? saved.htmlUrl : '';
      state.checkedAt = saved.checkedAt || null;
      state.error = saved.error || null;
      state.release = saved.release && saved.release.zipUrl ? saved.release : null;
      state.updateAvailable = Boolean(state.latestVersion && isNewer(state.latestVersion, version) && state.release);
      state.notice = typeof saved.notice === 'string' ? saved.notice : null;
      state.apiLimitedUntil = Date.parse(saved.apiLimitedUntil || '') || 0;
      state.pageLimitedUntil = Date.parse(saved.pageLimitedUntil || '') || 0;
      if (!state.updateAvailable) state.release = null;
    }
    refreshResult();
    await refreshRollback();
  }

  async function refreshRollback() {
    state.rollback = await findLatestBackup(path.join(updateDir, 'backups'), version).catch(() => null);
  }

  function refreshResult() {
    const result = readJson(resultFile);
    if (!result || typeof result !== 'object') {
      state.lastResult = null;
      return;
    }
    state.lastResult = {
      at: result.at || null,
      ok: result.ok === true,
      rolledBack: result.rolledBack === true,
      version: result.version || null,
      error: typeof result.error === 'string' ? result.error : '',
      from: result.from || null,
      to: result.to || null,
      mode: result.mode === 'rollback' ? 'rollback' : 'apply',
    };
  }

  function updaterRunning() {
    const running = readJson(runningFile);
    return Boolean(running && pidAlive(Number(running.pid)));
  }

  async function persist() {
    await atomicWrite(statusFile, `${JSON.stringify({
      latestVersion: state.latestVersion,
      updateAvailable: state.updateAvailable,
      notes: state.notes,
      htmlUrl: state.htmlUrl,
      checkedAt: state.checkedAt,
      error: state.error,
      notice: state.notice,
      release: state.release,
      apiLimitedUntil: state.apiLimitedUntil ? new Date(state.apiLimitedUntil).toISOString() : null,
      pageLimitedUntil: state.pageLimitedUntil ? new Date(state.pageLimitedUntil).toISOString() : null,
    })}\n`);
  }

  function publicStatus() {
    refreshResult();
    return {
      currentVersion: version,
      latestVersion: state.latestVersion,
      updateAvailable: Boolean(state.updateAvailable && state.latestVersion && isNewer(state.latestVersion, version)),
      notes: state.notes || '',
      htmlUrl: state.htmlUrl || '',
      checkedAt: state.checkedAt,
      error: state.error,
      notice: state.notice,
      inProgress: applying || updaterRunning(),
      stalePending: fs.existsSync(pendingFile) && !updaterRunning(),
      enabled: config.update.enabled !== false,
      repo: config.update.repo,
      intervalHours: config.update.intervalHours,
      lastResult: state.lastResult,
      rollbackAvailable: Boolean(state.rollback),
      rollbackVersion: state.rollback ? state.rollback.version : null,
      rollbackBackupAt: state.rollback ? state.rollback.at : null,
    };
  }

  function readNotesCache() {
    const saved = readJson(notesCacheFile);
    if (!saved || typeof saved !== 'object') return null;
    if (typeof saved.tag !== 'string' || typeof saved.notes !== 'string') return null;
    return saved;
  }

  async function writeNotesCache(entry) {
    await fsp.mkdir(updateDir, { recursive: true });
    await atomicWrite(notesCacheFile, `${JSON.stringify(entry)}\n`);
  }

  function cachedNotes(tag) {
    const saved = readNotesCache();
    if (!saved || saved.tag !== tag || saved.installedVersion !== version) return null;
    return {
      notes: saved.notes,
      htmlUrl: saved.htmlUrl || '',
      etag: typeof saved.etag === 'string' ? saved.etag : '',
      source: saved.source || 'release',
      fresh: notesAreFresh(saved),
    };
  }

  function notesAreFresh(saved) {
    const at = Date.parse(saved.fetchedAt || '');
    return Number.isFinite(at) && Date.now() - at < notesTtlMs;
  }

  async function drain(response) {
    if (response && response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel().catch(() => {});
    }
  }

  async function readTextCapped(response, maxBytes) {
    if (response && response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          if (total + buf.length > maxBytes) {
            const remain = maxBytes - total;
            if (remain > 0) chunks.push(buf.subarray(0, remain));
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(buf);
          total += buf.length;
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    return typeof response?.text === 'function' ? await response.text() : '';
  }

  async function fetchRawChangelogNotes(found) {
    let url;
    try {
      url = rawChangelogUrl(config.update.repo, found.tag);
    } catch {
      return null;
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          'User-Agent': 'l4d2-panel',
          Accept: 'text/plain; charset=utf-8',
        },
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      return null;
    }
    if (!response || !response.ok) {
      await drain(response);
      return null;
    }
    let text = '';
    try {
      text = await readTextCapped(response, MAX_INPUT_BYTES);
    } catch {
      return null;
    }
    const sections = sectionsBetween(text, version, found.version);
    if (!sections.length) return null;
    const formatted = formatSections(sections);
    return formatted || null;
  }

  async function resolveLatest() {
    const repo = config.update.repo;
    const response = await fetchImpl(latestPageUrl(repo), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'l4d2-panel',
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(15000),
    });
    const location = headerValue(response.headers, 'location');
    let body = '';
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      body = typeof response.text === 'function' ? await response.text() : '';
    } else {
      await drain(response);
    }
    const limited = rateLimitUntil(response.status, response.headers, body);
    if (limited) {
      const err = updateError(formatRateLimitMessage(limited), 'UPDATE_RATELIMIT', 429);
      err.rateLimitUntil = limited;
      err.limitScope = 'page';
      throw err;
    }
    if (response.status === 404) return { none: true };
    const found = parseLatestLocation(location || (response.status === 200 ? response.url : ''), repo);
    const release = {
      version: found.version,
      tag: found.tag,
      notes: '',
      htmlUrl: `https://github.com/${repo}/releases/tag/${found.tag}`,
      assetName: config.update.assetName,
      checksumName: config.update.checksumName,
      zipUrl: assetDownloadUrl(repo, found.tag, config.update.assetName),
      checksumUrl: assetDownloadUrl(repo, found.tag, config.update.checksumName),
    };
    const notes = await fetchNotes(found);
    if (notes) {
      release.notes = notes.notes;
      if (notes.htmlUrl) release.htmlUrl = notes.htmlUrl;
    }
    return release;
  }

  async function fetchNotes(found) {
    if (!isNewer(found.version, version)) {
      state.notice = null;
      return cachedNotes(found.tag);
    }
    const cached = cachedNotes(found.tag);
    if (cached && cached.fresh) {
      state.notice = null;
      return cached;
    }
    const rawNotes = await fetchRawChangelogNotes(found);
    if (rawNotes) {
      const htmlUrl = `https://github.com/${config.update.repo}/releases/tag/${found.tag}`;
      await writeNotesCache({
        tag: found.tag,
        installedVersion: version,
        source: 'changelog',
        etag: '',
        notes: rawNotes,
        htmlUrl,
        fetchedAt: new Date().toISOString(),
      });
      state.notice = null;
      return { notes: rawNotes, htmlUrl };
    }
    if (state.apiLimitedUntil && Date.now() < state.apiLimitedUntil) {
      state.notice = formatRateLimitMessage(state.apiLimitedUntil, { notesOnly: true });
      return cached;
    }
    const headers = {
      'User-Agent': 'l4d2-panel',
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (cached && cached.etag) headers['If-None-Match'] = cached.etag;
    if (config.update.token) headers.Authorization = `Bearer ${config.update.token}`;
    let response;
    try {
      response = await fetchImpl(releaseApiUrl(config.update.repo), {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      state.notice = '讀不到發行說明，仍可依版本號更新。';
      return cached;
    }
    if (response.status === 304) {
      state.notice = null;
      const saved = readNotesCache() || { tag: found.tag, installedVersion: version, notes: cached ? cached.notes : '', htmlUrl: '' };
      saved.installedVersion = version;
      saved.fetchedAt = new Date().toISOString();
      await writeNotesCache(saved);
      return { notes: saved.notes || '', htmlUrl: saved.htmlUrl || '' };
    }
    const text = typeof response.text === 'function' ? await response.text() : '';
    const limited = rateLimitUntil(response.status, response.headers, text);
    if (limited) {
      state.apiLimitedUntil = limited;
      state.notice = formatRateLimitMessage(limited, { notesOnly: true });
      return cached;
    }
    if (!response.ok) {
      state.notice = '讀不到發行說明，仍可依版本號更新。';
      return cached;
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      state.notice = '讀不到發行說明，仍可依版本號更新。';
      return cached;
    }
    const tagName = typeof body.tag_name === 'string' ? body.tag_name : '';
    if (tagName && tagName !== found.tag) return cached;
    const notes = typeof body.body === 'string' ? body.body.slice(0, 12000) : '';
    const htmlUrl = typeof body.html_url === 'string' && body.html_url.startsWith('https://github.com/')
      ? body.html_url
      : '';
    await writeNotesCache({
      tag: found.tag,
      installedVersion: version,
      source: 'release',
      etag: headerValue(response.headers, 'etag'),
      notes,
      htmlUrl,
      fetchedAt: new Date().toISOString(),
    });
    state.notice = null;
    return { notes, htmlUrl };
  }

  async function check({ manual = false, user = 'system', ip = '' } = {}) {
    const actor = typeof user === 'string' && user.trim() ? user.trim() : (manual ? 'unknown' : 'system');
    await load();
    if (inflight) return inflight;
    inflight = (async () => {
      if (state.pageLimitedUntil && Date.now() < state.pageLimitedUntil) {
        const message = formatRateLimitMessage(state.pageLimitedUntil);
        if (state.updateAvailable) state.notice = message;
        else state.error = message;
        state.checkedAt = new Date().toISOString();
        await fsp.mkdir(updateDir, { recursive: true });
        await persist();
        return publicStatus();
      }
      try {
        const release = await resolveLatest();
        state.checkedAt = new Date().toISOString();
        state.error = null;
        state.pageLimitedUntil = 0;
        if (release.none) {
          state.latestVersion = null;
          state.updateAvailable = false;
          state.notes = '';
          state.htmlUrl = '';
          state.release = null;
          state.error = '尚未發布任何版本。';
        } else {
          state.latestVersion = release.version;
          state.notes = release.notes;
          state.htmlUrl = release.htmlUrl;
          state.release = release;
          state.updateAvailable = isNewer(release.version, version);
        }
      } catch (err) {
        state.checkedAt = new Date().toISOString();
        if (err && err.limitScope === 'page' && err.rateLimitUntil) state.pageLimitedUntil = err.rateLimitUntil;
        state.error = err.message || String(err);
      }
      await fsp.mkdir(updateDir, { recursive: true });
      await refreshRollback();
      await persist();
      if (manual) {
        await audit.write({
          user: actor,
          ip,
          action: 'update.check',
          ok: !state.error,
          detail: {
            latest: state.latestVersion,
            updateAvailable: state.updateAvailable,
            error: state.error || undefined,
          },
        });
      } else if (state.updateAvailable && announcedVersion !== state.latestVersion) {
        announcedVersion = state.latestVersion;
        await audit.write({
          user: 'system',
          ip: '',
          action: 'update.check',
          ok: true,
          detail: { latest: state.latestVersion, automatic: true },
        });
      }
      return publicStatus();
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  function spawnUpdater(manifestPath) {
    const script = path.join(paths.panelRoot, 'scripts', 'apply-update.js');
    if (!fs.existsSync(script)) throw updateError('找不到更新程式 scripts/apply-update.js。', 'UPDATE_SPAWN', 500);
    fs.mkdirSync(updateDir, { recursive: true });
    const spec = buildUpdaterSpawn({
      nodePath: process.execPath,
      scriptPath: script,
      manifestPath,
      panelRoot: paths.panelRoot,
    });
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(spec.command, spec.args, {
          cwd: paths.panelRoot,
          detached: spec.detached,
          stdio: spec.stdio,
          shell: false,
          windowsHide: spec.windowsHide,
        });
      } catch (err) {
        reject(err);
        return;
      }
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      if (!spec.detached) {
        const out = [];
        const errOut = [];
        if (child.stdout) child.stdout.on('data', (chunk) => out.push(chunk));
        if (child.stderr) child.stderr.on('data', (chunk) => errOut.push(chunk));
        child.once('error', fail);
        child.once('close', (code) => {
          if (settled) return;
          settled = true;
          if (code !== 0) {
            fail(updateError(Buffer.concat(errOut).toString('utf8').trim() || '無法在工作排程之外啟動更新程式。', 'UPDATE_SPAWN', 500));
            return;
          }
          const pid = Number(Buffer.concat(out).toString('utf8').trim());
          resolve(Number.isInteger(pid) ? pid : 0);
        });
        return;
      }
      child.once('error', fail);
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        if (typeof child.unref === 'function') child.unref();
        resolve(child.pid || 0);
      });
    });
  }

  async function beginApply({ user, ip }) {
    const actor = typeof user === 'string' && user.trim() ? user.trim() : 'system';
    await load();
    if (applying || updaterRunning()) throw updateError('更新已在進行。', 'UPDATE_BUSY', 409);
    const view = publicStatus();
    if (!view.updateAvailable || !state.release) throw updateError('目前沒有可安裝的新版本。', 'UPDATE_NONE', 409);
    const release = state.release;
    if (!isNewer(release.version, version)) throw updateError('目前沒有可安裝的新版本。', 'UPDATE_NONE', 409);
    const port = listenPort || config.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw updateError('面板連接埠未知，無法更新。', 'UPDATE_PORT', 500);
    }
    applying = true;
    const stagingDir = path.join(updateDir, 'staging');
    const zipPath = path.join(updateDir, 'l4d2-panel.zip');
    const sumPath = path.join(updateDir, 'SHA256SUMS');
    try {
      await fsp.mkdir(updateDir, { recursive: true });
      await downloadImpl(release.zipUrl, zipPath, { maxBytes: 80 * 1024 * 1024, timeoutMs: 120000 });
      await downloadImpl(release.checksumUrl, sumPath, { maxBytes: 64 * 1024, timeoutMs: 30000 });
      const checksumText = await fsp.readFile(sumPath, 'utf8');
      await verifyFileSha256(zipPath, checksumText, release.assetName);
      await fsp.rm(stagingDir, { recursive: true, force: true });
      await fsp.mkdir(stagingDir, { recursive: true });
      const payload = await fsp.readFile(zipPath);
      await extractZipSafe(payload, stagingDir);
      const staged = await readStagedVersion(stagingDir);
      if (staged !== release.version) {
        throw updateError(`更新包版本是 ${staged}，與發布的 ${release.version} 不一致。`, 'UPDATE_PACKAGE', 400);
      }
      const npmCi = await lockfileChanged(paths.panelRoot, stagingDir);
      const backupDir = path.join(updateDir, 'backups', `${backupStamp()}-${version}`);
      const manifest = {
        panelRoot: paths.panelRoot,
        stagingDir,
        backupDir,
        runtimeFile,
        logFile: path.join(paths.dataDir, 'panel-stdout.log'),
        resultFile,
        auditFile: paths.auditFile,
        nodePath: process.execPath,
        port,
        previousPid: process.pid,
        currentVersion: version,
        targetVersion: release.version,
        windowMode: detectWindowMode(),
        npmCi,
        keepBackups: config.update.keepBackups,
        healthTimeoutSec: config.update.healthTimeoutSec,
        user: actor,
      };
      await atomicWrite(pendingFile, `${JSON.stringify(manifest)}\n`);
      const updaterPid = await spawnUpdater(pendingFile);
      await audit.write({
        user: actor,
        ip,
        action: 'update.apply',
        ok: true,
        detail: { phase: 'accepted', from: version, to: release.version, npmCi, updaterPid },
      });
      return { targetVersion: release.version, notes: state.notes, npmCi };
    } catch (err) {
      applying = false;
      await fsp.rm(pendingFile, { force: true }).catch(() => {});
      await audit.write({
        user: actor,
        ip,
        action: 'update.apply',
        ok: false,
        detail: { phase: 'prepare', error: (err.message || String(err)).slice(0, 500) },
      }).catch(() => {});
      if (err.code && err.status) throw err;
      throw updateError(err.message || '無法準備更新。', 'UPDATE', 500);
    } finally {
      await fsp.rm(zipPath, { force: true }).catch(() => {});
      await fsp.rm(sumPath, { force: true }).catch(() => {});
    }
  }

  async function beginRollback({ user, ip }) {
    const actor = typeof user === 'string' && user.trim() ? user.trim() : 'system';
    await load();
    if (applying || updaterRunning()) throw updateError('更新已在進行。', 'UPDATE_BUSY', 409);
    await refreshRollback();
    const backup = state.rollback;
    if (!backup) throw updateError('目前沒有可退回的備份版本。', 'UPDATE_NO_BACKUP', 409);
    const port = listenPort || config.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw updateError('面板連接埠未知，無法退回版本。', 'UPDATE_PORT', 500);
    }
    applying = true;
    const stagingDir = path.join(updateDir, 'staging');
    try {
      await fsp.mkdir(updateDir, { recursive: true });
      await fsp.rm(stagingDir, { recursive: true, force: true });
      await fsp.mkdir(stagingDir, { recursive: true });
      await syncTree(backup.dir, stagingDir);
      const staged = await readStagedVersion(stagingDir);
      if (staged !== backup.version) {
        throw updateError(`備份版本是 ${staged}，與預期 ${backup.version} 不一致。`, 'UPDATE_PACKAGE', 400);
      }
      const npmCi = await lockfileChanged(paths.panelRoot, stagingDir);
      const backupDir = path.join(updateDir, 'backups', `${backupStamp()}-${version}`);
      const manifest = {
        panelRoot: paths.panelRoot,
        stagingDir,
        backupDir,
        runtimeFile,
        logFile: path.join(paths.dataDir, 'panel-stdout.log'),
        resultFile,
        auditFile: paths.auditFile,
        nodePath: process.execPath,
        port,
        previousPid: process.pid,
        currentVersion: version,
        targetVersion: backup.version,
        windowMode: detectWindowMode(),
        npmCi,
        keepBackups: config.update.keepBackups,
        healthTimeoutSec: config.update.healthTimeoutSec,
        user: actor,
        mode: 'rollback',
      };
      await atomicWrite(pendingFile, `${JSON.stringify(manifest)}
`);
      const updaterPid = await spawnUpdater(pendingFile);
      await audit.write({
        user: actor,
        ip,
        action: 'update.rollback',
        ok: true,
        detail: { phase: 'accepted', from: version, to: backup.version, npmCi, updaterPid, manual: true },
      });
      return { targetVersion: backup.version, npmCi };
    } catch (err) {
      applying = false;
      await fsp.rm(pendingFile, { force: true }).catch(() => {});
      await audit.write({
        user: actor,
        ip,
        action: 'update.rollback',
        ok: false,
        detail: { phase: 'prepare', manual: true, error: (err.message || String(err)).slice(0, 500) },
      }).catch(() => {});
      if (err.code && err.status) throw err;
      throw updateError(err.message || '無法準備退回版本。', 'UPDATE', 500);
    }
  }

  function setListenPort(port) {
    if (Number.isInteger(port) && port > 0 && port <= 65535) listenPort = port;
  }

  function start() {
    if (config.update.enabled === false) return;
    const run = () => {
      check({ manual: false }).catch((err) => {
        if (!config.quiet) console.error(`檢查更新失敗：${err.message || err}`);
      });
    };
    firstTimer = setTimeout(run, 15000);
    if (typeof firstTimer.unref === 'function') firstTimer.unref();
    const intervalMs = config.update.intervalHours * 3600 * 1000;
    timer = setInterval(run, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (firstTimer) clearTimeout(firstTimer);
    if (timer) clearInterval(timer);
    firstTimer = null;
    timer = null;
  }

  return {
    check,
    status: async () => {
      await load();
      await refreshRollback();
      return publicStatus();
    },
    beginApply,
    beginRollback,
    setListenPort,
    start,
    stop,
  };
}

module.exports = { createUpdateService };
