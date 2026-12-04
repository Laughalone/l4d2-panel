'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const { atomicWrite } = require('../atomic');
const { parseVersion, isNewer } = require('./version');
const { verifyFileSha256 } = require('./checksum');
const { downloadToFile, updateError } = require('./download');
const { releaseApiUrl, selectReleaseAssets } = require('./release');
const { extractZipSafe } = require('./zip-safe');
const { lockfileChanged, readStagedVersion, backupStamp } = require('./tree');
const { detectWindowMode, pidAlive } = require('./restart');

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
  const state = {
    latestVersion: null,
    updateAvailable: false,
    notes: '',
    htmlUrl: '',
    checkedAt: null,
    error: null,
    release: null,
    lastResult: null,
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
      if (!state.updateAvailable) state.release = null;
    }
    refreshResult();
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
      release: state.release,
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
      inProgress: applying || updaterRunning(),
      stalePending: fs.existsSync(pendingFile) && !updaterRunning(),
      enabled: config.update.enabled !== false,
      repo: config.update.repo,
      intervalHours: config.update.intervalHours,
      lastResult: state.lastResult,
    };
  }

  async function fetchLatest() {
    const response = await fetchImpl(releaseApiUrl(config.update.repo), {
      headers: {
        'User-Agent': 'l4d2-panel',
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 404) return { none: true };
    if (!response.ok) throw updateError(`無法檢查更新（HTTP ${response.status}）。`, 'UPDATE_REMOTE');
    const body = await response.json();
    return selectReleaseAssets(body, {
      assetName: config.update.assetName,
      checksumName: config.update.checksumName,
    });
  }

  async function check({ manual = false, user = 'system', ip = '' } = {}) {
    await load();
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const release = await fetchLatest();
        state.checkedAt = new Date().toISOString();
        state.error = null;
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
        state.error = err.message || String(err);
      }
      await fsp.mkdir(updateDir, { recursive: true });
      await persist();
      if (manual) {
        await audit.write({
          user,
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
    const logFile = path.join(updateDir, 'updater.log');
    fs.mkdirSync(updateDir, { recursive: true });
    const fd = fs.openSync(logFile, 'a');
    return new Promise((resolve, reject) => {
      let child;
      const closeFd = () => {
        try { fs.closeSync(fd); } catch { /* already closed */ }
      };
      try {
        child = spawnImpl(process.execPath, [script, manifestPath], {
          cwd: paths.panelRoot,
          detached: true,
          stdio: ['ignore', fd, fd],
          shell: false,
          windowsHide: true,
        });
      } catch (err) {
        closeFd();
        reject(err);
        return;
      }
      let settled = false;
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        closeFd();
        reject(err);
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        closeFd();
        if (typeof child.unref === 'function') child.unref();
        resolve(child.pid || 0);
      });
    });
  }

  async function beginApply({ user, ip }) {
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
        user,
      };
      await atomicWrite(pendingFile, `${JSON.stringify(manifest)}\n`);
      const updaterPid = await spawnUpdater(pendingFile);
      await audit.write({
        user,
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
        user,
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
      return publicStatus();
    },
    beginApply,
    setListenPort,
    start,
    stop,
  };
}

module.exports = { createUpdateService };
