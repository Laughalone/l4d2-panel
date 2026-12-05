'use strict';

const fs = require('fs/promises');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');
const { atomicWrite } = require('../atomic');
const { createAudit } = require('../audit');
const { runExec } = require('../exec');
const { isInside } = require('../safe-path');
const { parseVersion } = require('./version');
const { updateError } = require('./download');
const {
  backupTree,
  syncTree,
  pruneBackups,
  readStagedVersion,
} = require('./tree');
const {
  startPanelProcess,
  pidAlive,
  killPidOnly,
  readRuntimeStamp,
  resolveNpmCli,
} = require('./restart');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(fn, timeoutMs, intervalMs, sleepFn) {
  const start = Date.now();
  let last = null;
  do {
    last = await fn();
    if (last) return last;
    if (Date.now() - start >= timeoutMs) break;
    await sleepFn(intervalMs);
  } while (Date.now() - start <= timeoutMs);
  return null;
}

function httpsHealth({ port, version, timeoutMs = 4000 }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const req = https.request({
      host: '127.0.0.1',
      port,
      path: '/api/health',
      method: 'GET',
      rejectUnauthorized: false,
      servername: 'localhost',
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish(Boolean(json && json.ok === true && json.version === version));
        } catch {
          finish(false);
        }
      });
    });
    req.on('error', () => finish(false));
    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.end();
  });
}

async function defaultRunNpmCi({ nodePath, panelRoot, execFileImpl }) {
  const npmCli = resolveNpmCli(nodePath);
  if (!npmCli) throw updateError('找不到 npm-cli.js，無法安裝依賴。', 'UPDATE_NPM');
  await runExec(execFileImpl || execFile, nodePath, [npmCli, 'ci', '--omit=dev'], {
    cwd: panelRoot,
    timeout: 10 * 60 * 1000,
    windowsHide: true,
    env: {
      ...process.env,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
    },
  });
}

async function runPreparedUpdate(options) {
  const sleepFn = options.sleep || sleep;
  const alive = options.pidAlive || pidAlive;
  const kill = options.killPid || killPidOnly;
  const readStamp = options.readStamp || (() => readRuntimeStamp(options.runtimeFile));
  const startPanel = options.startPanel || (() => startPanelProcess({
    nodePath: options.nodePath,
    panelRoot: options.panelRoot,
    windowMode: options.windowMode,
    logFile: options.logFile,
    platform: options.platform,
  }));
  const healthCheck = options.healthCheck || ((version) => httpsHealth({
    port: options.port,
    version,
    timeoutMs: 4000,
  }));
  const runNpmCi = options.runNpmCi || (() => defaultRunNpmCi({
    nodePath: options.nodePath,
    panelRoot: options.panelRoot,
    execFileImpl: options.execFileImpl,
  }));
  const auditWrite = options.auditWrite || (async () => {});
  const logger = options.logger || ((line) => console.log(line));
  const panelRoot = options.panelRoot;
  const previousPid = options.previousPid;
  const currentVersion = options.currentVersion;
  const targetVersion = options.targetVersion;
  const healthTimeoutMs = options.healthTimeoutMs || 60000;
  const stabilityMs = options.stabilityMs == null ? 3000 : options.stabilityMs;
  const keepBackups = options.keepBackups || 3;
  const pollMs = options.pollMs || 200;
  const prevModules = path.join(panelRoot, 'data', 'update', 'node_modules-prev');
  const user = typeof options.user === 'string' && options.user.trim() ? options.user.trim() : 'system';
  const isRollback = options.mode === 'rollback';

  let applied = false;
  let renamed = false;
  let newPid = 0;
  let phase = 'wait';

  async function restart(version) {
    await startPanel(version);
    const pid = await waitUntil(async () => {
      const stamp = await readStamp();
      if (!stamp || stamp.pid === previousPid || stamp.pid === process.pid) return null;
      if (stamp.version !== version || !alive(stamp.pid)) return null;
      return stamp.pid;
    }, healthTimeoutMs, pollMs, sleepFn);
    return pid || 0;
  }

  async function confirmHealthy(version, pid) {
    const ok = await waitUntil(async () => {
      if (pid && !alive(pid)) return null;
      return (await healthCheck(version)) ? true : null;
    }, healthTimeoutMs, pollMs, sleepFn);
    if (!ok) return false;
    if (stabilityMs > 0) {
      await sleepFn(stabilityMs);
      if (pid && !alive(pid)) return false;
      return healthCheck(version);
    }
    return true;
  }

  async function restoreModules() {
    if (!renamed) return;
    await fs.rm(path.join(panelRoot, 'node_modules'), { recursive: true, force: true });
    await fs.rename(prevModules, path.join(panelRoot, 'node_modules'));
    renamed = false;
  }

  async function writeAudit(action, ok, detail) {
    await auditWrite({ user, ip: '127.0.0.1', action, ok, detail });
  }

  try {
    phase = 'wait';
    const waitStarted = Date.now();
    const forceAfter = options.forceKillAfterMs == null ? 8000 : options.forceKillAfterMs;
    let forced = false;
    const gone = await waitUntil(
      async () => {
        if (!alive(previousPid)) return true;
        if (!forced && Date.now() - waitStarted >= forceAfter) {
          forced = true;
          logger(`舊面板 ${previousPid} 還沒結束，只結束這個 PID。`);
          try {
            kill(previousPid);
          } catch (err) {
            logger(`無法結束舊面板：${err.message}`);
          }
          if (!alive(previousPid)) return true;
        }
        return null;
      },
      options.waitTimeoutMs || 60000,
      pollMs,
      sleepFn,
    );
    if (!gone) throw updateError('舊的面板行程沒有結束，已取消更新。', 'UPDATE_BUSY');

    phase = 'verify';
    const staged = await readStagedVersion(options.stagingDir);
    if (staged !== targetVersion) {
      throw updateError('暫存的版本與發布版本不一致。', 'UPDATE_PACKAGE', 400);
    }

    phase = 'backup';
    logger('備份目前的面板檔案。');
    await backupTree(panelRoot, options.backupDir);

    phase = 'apply';
    applied = true;
    logger(`套用 ${targetVersion}。`);
    await syncTree(options.stagingDir, panelRoot);

    if (options.npmCi) {
      phase = 'npm';
      logger('package-lock.json 已變更，執行 npm ci --omit=dev。');
      await fs.mkdir(path.dirname(prevModules), { recursive: true });
      await fs.rm(prevModules, { recursive: true, force: true });
      const modules = path.join(panelRoot, 'node_modules');
      const exists = await fs.stat(modules).then((st) => st.isDirectory()).catch(() => false);
      if (exists) {
        await fs.rename(modules, prevModules);
        renamed = true;
      }
      try {
        await runNpmCi();
      } catch (err) {
        await fs.rm(modules, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }

    phase = 'start';
    logger('啟動新版本。');
    newPid = await restart(targetVersion);
    if (!newPid) throw updateError('新版本沒有在時限內啟動。', 'UPDATE_HEALTH');

    phase = 'health';
    const healthy = await confirmHealthy(targetVersion, newPid);
    if (!healthy) throw updateError('新版本沒有通過健康檢查，準備回復。', 'UPDATE_HEALTH');

    phase = 'cleanup';
    if (renamed) {
      await fs.rm(prevModules, { recursive: true, force: true });
      renamed = false;
    }
    await pruneBackups(path.dirname(options.backupDir), keepBackups);
    await writeAudit(isRollback ? 'update.rollback' : 'update.apply', true, {
      from: currentVersion,
      to: targetVersion,
      npmCi: Boolean(options.npmCi),
      ...(isRollback ? { manual: true } : {}),
    });
    logger(isRollback ? `已退回至 ${targetVersion}。` : `已更新到 ${targetVersion}。`);
    return { ok: true, rolledBack: false, version: targetVersion, phase };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    logger(`更新失敗（${phase}）：${message}`);
    if (phase === 'wait') {
      await writeAudit(isRollback ? 'update.rollback' : 'update.apply', false, {
        from: currentVersion,
        to: targetVersion,
        phase,
        reason: message.slice(0, 500),
        ...(isRollback ? { manual: true } : {}),
      });
      return { ok: false, rolledBack: false, version: currentVersion, error: message, phase };
    }
    if (newPid && alive(newPid)) {
      try { kill(newPid); } catch (killErr) { logger(`結束新行程失敗：${killErr.message}`); }
      await waitUntil(async () => (alive(newPid) ? null : true), 15000, pollMs, sleepFn);
    }
    newPid = 0;
    if (renamed) {
      try { await restoreModules(); } catch (restoreErr) { logger(`回復 node_modules 失敗：${restoreErr.message}`); }
    }
    if (applied) {
      try { await syncTree(options.backupDir, panelRoot); } catch (restoreErr) { logger(`回復檔案失敗：${restoreErr.message}`); }
    }
    let restarted = 0;
    try {
      restarted = await restart(currentVersion);
    } catch (startErr) {
      logger(`無法重新啟動原版本：${startErr.message}`);
    }
    const oldOk = restarted ? await confirmHealthy(currentVersion, restarted) : false;
    const rolledBack = applied || renamed || phase === 'npm' || phase === 'start' || phase === 'health' || phase === 'apply';
    await writeAudit(rolledBack ? 'update.rollback' : 'update.apply', Boolean(oldOk), {
      from: targetVersion,
      to: currentVersion,
      phase,
      reason: message.slice(0, 500),
    });
    if (applied) await pruneBackups(path.dirname(options.backupDir), keepBackups).catch(() => {});
    return {
      ok: Boolean(oldOk),
      rolledBack,
      version: oldOk ? currentVersion : null,
      error: message,
      phase,
    };
  }
}

function mustInside(parent, value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw updateError(`${label} 必須是絕對路徑。`, 'UPDATE_MANIFEST', 500);
  }
  const abs = path.resolve(value);
  if (!isInside(parent, abs)) throw updateError(`${label} 超出面板目錄。`, 'UPDATE_MANIFEST', 500);
  return abs;
}

function readManifest(file) {
  let raw;
  try {
    raw = JSON.parse(require('fs').readFileSync(file, 'utf8'));
  } catch {
    throw updateError('找不到更新清單。', 'UPDATE_MANIFEST', 500);
  }
  if (!raw || typeof raw !== 'object') throw updateError('更新清單不合法。', 'UPDATE_MANIFEST', 500);
  const panelRoot = path.resolve(String(raw.panelRoot || ''));
  if (!path.isAbsolute(raw.panelRoot || '')) throw updateError('面板目錄不合法。', 'UPDATE_MANIFEST', 500);
  const current = parseVersion(raw.currentVersion);
  const target = parseVersion(raw.targetVersion);
  if (!current || !target) throw updateError('更新清單的版本不合法。', 'UPDATE_MANIFEST', 500);
  if (raw.windowMode !== 'hidden' && raw.windowMode !== 'visible') {
    throw updateError('視窗模式不合法。', 'UPDATE_MANIFEST', 500);
  }
  const nodePath = path.resolve(String(raw.nodePath || ''));
  const base = path.basename(nodePath).toLowerCase();
  if (!path.isAbsolute(raw.nodePath || '') || (base !== 'node' && base !== 'node.exe')) {
    throw updateError('Node 路徑不合法。', 'UPDATE_MANIFEST', 500);
  }
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw updateError('連接埠不合法。', 'UPDATE_MANIFEST', 500);
  const previousPid = Number(raw.previousPid);
  if (!Number.isInteger(previousPid) || previousPid < 1) throw updateError('PID 不合法。', 'UPDATE_MANIFEST', 500);
  const rawUser = typeof raw.user === 'string' ? raw.user.trim() : '';
  const user = rawUser && rawUser.length <= 64 ? rawUser : 'system';
  return {
    panelRoot,
    stagingDir: mustInside(panelRoot, raw.stagingDir, '暫存目錄'),
    backupDir: mustInside(panelRoot, raw.backupDir, '備份目錄'),
    runtimeFile: mustInside(panelRoot, raw.runtimeFile, '執行狀態'),
    logFile: mustInside(panelRoot, raw.logFile, '日誌'),
    resultFile: mustInside(panelRoot, raw.resultFile, '結果'),
    auditFile: mustInside(panelRoot, raw.auditFile, '稽核'),
    nodePath,
    port,
    previousPid,
    currentVersion: current.raw,
    targetVersion: target.raw,
    windowMode: raw.windowMode,
    npmCi: raw.npmCi === true,
    keepBackups: Number.isInteger(raw.keepBackups) ? raw.keepBackups : 3,
    healthTimeoutMs: Math.min(Math.max(Number(raw.healthTimeoutSec) || 60, 15), 300) * 1000,
    user,
    mode: raw.mode === 'rollback' ? 'rollback' : 'apply',
  };
}

function attachUpdaterLog(panelRoot) {
  try {
    const file = path.join(panelRoot, 'data', 'update', 'updater.log');
    require('fs').mkdirSync(path.dirname(file), { recursive: true });
    const stream = require('fs').createWriteStream(file, { flags: 'a' });
    const write = (args) => {
      stream.write(`${args.map((item) => (typeof item === 'string' ? item : String(item))).join(' ')}\n`);
    };
    const log = console.log;
    const error = console.error;
    console.log = (...args) => {
      write(args);
      log.apply(console, args);
    };
    console.error = (...args) => {
      write(args);
      error.apply(console, args);
    };
  } catch {
    // Console output still works when the log file cannot be opened.
  }
}

async function runFromManifest(file, hooks = {}) {
  const manifest = readManifest(file);
  attachUpdaterLog(manifest.panelRoot);
  const runningFile = path.join(manifest.panelRoot, 'data', 'update', 'running.json');
  await atomicWrite(runningFile, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
  const audit = createAudit(manifest.auditFile);
  let result;
  try {
    result = await runPreparedUpdate({
      ...manifest,
      auditWrite: (entry) => audit.write(entry),
      logger: (line) => console.log(`[updater] ${line}`),
      ...hooks,
    });
  } finally {
    await atomicWrite(manifest.resultFile, `${JSON.stringify({
      at: new Date().toISOString(),
      ok: Boolean(result && result.ok && !result.rolledBack),
      rolledBack: Boolean(result && result.rolledBack),
      version: result && result.version,
      error: result && result.error ? String(result.error).slice(0, 500) : '',
      from: manifest.currentVersion,
      to: manifest.targetVersion,
      mode: manifest.mode,
      phase: result && result.phase,
    })}\n`).catch(() => {});
    await fs.rm(runningFile, { force: true }).catch(() => {});
    await fs.rm(file, { force: true }).catch(() => {});
  }
  return result || { ok: false, rolledBack: false, error: '更新沒有完成。' };
}

module.exports = {
  runPreparedUpdate,
  runFromManifest,
  readManifest,
  httpsHealth,
  waitUntil,
};
