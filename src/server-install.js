'use strict';

const crypto = require('crypto');
const { spawn } = require('child_process');
const fsp = require('fs/promises');
const path = require('path');
const { PanelError } = require('./errors');

const L4D2_DS_APP_ID = '222860';
const MAX_LOG_LINES = 400;
const INSTALL_TIMEOUT_MS = 45 * 60 * 1000;

function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
}

async function fileExistsRegular(absPath) {
  try {
    const st = await fsp.lstat(absPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function buildSteamcmdAppUpdateArgs({ serverRoot, validate = false }) {
  const args = [
    '+force_install_dir',
    path.resolve(serverRoot),
    '+login',
    'anonymous',
    '+app_update',
    L4D2_DS_APP_ID,
  ];
  if (validate) args.push('validate');
  args.push('+quit');
  return args;
}

function defaultSteamcmdAppRunner({ steamcmdPath, serverRoot, validate, onLog, timeoutMs = INSTALL_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const args = buildSteamcmdAppUpdateArgs({ serverRoot, validate });
    let child;
    try {
      child = spawn(steamcmdPath, args, {
        cwd: path.dirname(steamcmdPath),
        windowsHide: true,
        shell: false,
      });
    } catch (err) {
      resolve({ ok: false, exitCode: -1, errorMessage: `無法啟動 steamcmd：${err.message}` });
      return;
    }

    let settled = false;
    let partial = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const pushChunk = (chunk) => {
      partial += stripAnsi(chunk.toString('utf8'));
      const lines = partial.split('\n');
      partial = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trimEnd();
        if (trimmed && onLog) onLog(trimmed);
      }
    };

    if (child.stdout) child.stdout.on('data', pushChunk);
    if (child.stderr) child.stderr.on('data', pushChunk);

    child.on('error', (err) => {
      finish({ ok: false, exitCode: -1, errorMessage: `steamcmd 執行錯誤：${err.message}` });
    });

    child.on('close', (code) => {
      if (partial.trim() && onLog) onLog(partial.trim());
      if (code === 0) {
        finish({ ok: true, exitCode: 0, errorMessage: '' });
      } else {
        finish({ ok: false, exitCode: code == null ? -1 : code, errorMessage: `steamcmd 結束代碼 ${code}。` });
      }
    });

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, exitCode: -1, errorMessage: 'steamcmd 執行逾時，已中止。' });
    }, timeoutMs);
  });
}

function createServerInstallService({
  paths,
  launch,
  workshop,
  serverBackup,
  audit,
  runner = defaultSteamcmdAppRunner,
  now,
}) {
  const nowFn = now || (() => Date.now());
  const jobs = new Map();
  let activeJobId = null;

  async function isServerRunning() {
    if (!launch || typeof launch.isRunning !== 'function') return false;
    try {
      const res = await launch.isRunning();
      return Boolean(res && res.running);
    } catch {
      return false;
    }
  }

  async function getSteamcmdInfo() {
    if (workshop && workshop.settings && typeof workshop.settings.get === 'function') {
      return workshop.settings.get();
    }
    return { path: '', exists: false };
  }

  async function getStatus() {
    const running = await isServerRunning();
    const steamcmd = await getSteamcmdInfo();
    const srcdsAbs = paths.srcds || path.join(paths.serverRoot, 'srcds.exe');
    const srcdsInstalled = await fileExistsRegular(srcdsAbs);
    const activeJob = activeJobId ? serializeJob(jobs.get(activeJobId)) : null;
    return {
      serverRunning: running,
      serverRoot: paths.serverRoot,
      srcdsInstalled,
      steamcmd,
      activeJob,
    };
  }

  function serializeJob(job) {
    if (!job) return null;
    return {
      id: job.id,
      status: job.status,
      validate: job.validate,
      backupId: job.backupId,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      error: job.error,
      logs: job.logs.slice(),
    };
  }

  function getJob(id) {
    const job = jobs.get(String(id || ''));
    if (!job) throw new PanelError('找不到指定的本體更新任務。', 'NOT_FOUND', 404);
    return serializeJob(job);
  }

  async function startInstallOrUpdate({ validate = false, backupFirst = false, user = '' } = {}) {
    if (activeJobId) {
      const cur = jobs.get(activeJobId);
      if (cur && cur.status === 'running') {
        throw new PanelError('已有一個伺服器本體安裝／更新任務正在執行中。', 'JOB_BUSY', 409);
      }
      activeJobId = null;
    }
    if (await isServerRunning()) {
      throw new PanelError('伺服器正在運行中，請先停止伺服器後再安裝或更新本體。', 'SERVER_RUNNING', 409);
    }
    const steamcmd = await getSteamcmdInfo();
    if (!steamcmd || !steamcmd.path || !steamcmd.exists) {
      throw new PanelError('尚未設定有效的 steamcmd.exe 路徑，請先至「工作坊地圖」頁面設定 steamcmd 路徑。', 'STEAMCMD_MISSING', 400);
    }

    await fsp.mkdir(paths.serverRoot, { recursive: true });
    const id = crypto.randomBytes(8).toString('hex');
    const job = {
      id,
      status: 'running',
      validate: Boolean(validate),
      backupId: null,
      startedAt: nowFn(),
      finishedAt: null,
      exitCode: null,
      error: null,
      logs: [],
    };
    const appendLog = (line) => {
      job.logs.push(line);
      if (job.logs.length > MAX_LOG_LINES) job.logs.shift();
    };

    jobs.set(id, job);
    activeJobId = id;

    // Run asynchronously so HTTP returns immediately with job id
    (async () => {
      try {
        if (backupFirst && serverBackup && typeof serverBackup.createBackup === 'function') {
          const hasGameDir = await fsp.stat(paths.gameDir).then((s) => s.isDirectory()).catch(() => false);
          if (hasGameDir) {
            appendLog('[面板] 正在建立更新前伺服器完整遷移備份…');
            const bk = await serverBackup.createBackup({
              note: '更新 L4D2 伺服器本體前自動備份',
              includeCustomVpks: false,
              includeLaunch: true,
              user,
            });
            job.backupId = bk && bk.id ? bk.id : null;
            appendLog(`[面板] 備份完成：${job.backupId}`);
          }
        }
        appendLog(`[面板] 開始執行 SteamCMD app_update ${L4D2_DS_APP_ID}${job.validate ? ' validate' : ''}…`);
        const res = await runner({
          steamcmdPath: steamcmd.path,
          serverRoot: paths.serverRoot,
          validate: job.validate,
          onLog: appendLog,
        });
        job.exitCode = res.exitCode;
        job.finishedAt = nowFn();
        if (res.ok) {
          job.status = 'done';
          appendLog('[面板] L4D2 伺服器本體安裝／更新完成。');
        } else {
          job.status = 'failed';
          job.error = res.errorMessage || 'steamcmd 執行失敗。';
          appendLog(`[面板] 失敗：${job.error}`);
        }
        if (audit) {
          await audit.write({
            user,
            action: 'server_install.run',
            ok: res.ok,
            detail: {
              validate: job.validate,
              backupId: job.backupId,
              exitCode: res.exitCode,
              error: job.error,
            },
          });
        }
      } catch (err) {
        job.status = 'failed';
        job.finishedAt = nowFn();
        job.error = err.message || '伺服器本體更新發生錯誤。';
        appendLog(`[面板] 錯誤：${job.error}`);
        if (audit) {
          await audit.write({
            user,
            action: 'server_install.run',
            ok: false,
            detail: { validate: job.validate, error: job.error },
          }).catch(() => {});
        }
      } finally {
        if (activeJobId === id) activeJobId = null;
      }
    })();

    return serializeJob(job);
  }

  return {
    getStatus,
    getJob,
    startInstallOrUpdate,
  };
}

module.exports = {
  L4D2_DS_APP_ID,
  buildSteamcmdAppUpdateArgs,
  createServerInstallService,
};
