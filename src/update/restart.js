'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { updateError } = require('./download');

function detectWindowMode(env = process.env, stdout = process.stdout) {
  if (env && (env.PANEL_WINDOW === 'hidden' || env.PANEL_WINDOW === 'visible')) return env.PANEL_WINDOW;
  if (stdout && stdout.isTTY) return 'visible';
  return 'hidden';
}

function pathFor(platform) {
  return platform === 'win32' ? path.win32 : path;
}

function assertRestartPath(value, label, platform) {
  if (typeof value !== 'string' || !pathFor(platform).isAbsolute(value)) {
    throw updateError(`${label} 必須是絕對路徑。`, 'UPDATE_PATH', 500);
  }
  if (/[\r\n\0"&|<>^%!]/.test(value)) {
    throw updateError(`${label} 含有命令列特殊字元，無法重啟。`, 'UPDATE_PATH', 500);
  }
}

function buildRestartSpec({ nodePath, panelRoot, windowMode, platform = process.platform, comSpec = process.env.ComSpec || 'cmd.exe' }) {
  assertRestartPath(nodePath, 'Node', platform);
  assertRestartPath(panelRoot, '面板目錄', platform);
  const base = pathFor(platform).basename(nodePath).toLowerCase();
  if (base !== 'node' && base !== 'node.exe') {
    throw updateError('Node 執行檔名稱不正確。', 'UPDATE_PATH', 500);
  }
  if (windowMode !== 'hidden' && windowMode !== 'visible') {
    throw updateError('視窗模式不合法。', 'UPDATE_PATH', 500);
  }
  if (platform === 'win32' && windowMode === 'visible') {
    const line = ['start', '"L4D2 Panel"', '/D', `"${panelRoot}"`, `"${nodePath}"`, 'src/index.js'].join(' ');
    return {
      command: comSpec,
      args: ['/d', '/s', '/c', line],
      windowsHide: true,
      windowsVerbatimArguments: true,
    };
  }
  return {
    command: nodePath,
    args: ['src/index.js'],
    windowsHide: windowMode !== 'visible',
    windowsVerbatimArguments: false,
  };
}

function startPanelProcess({
  nodePath,
  panelRoot,
  windowMode,
  logFile,
  platform,
  spawnImpl = spawn,
  env = process.env,
}) {
  const spec = buildRestartSpec({ nodePath, panelRoot, windowMode, platform });
  let fd = null;
  let stdio = 'ignore';
  if (windowMode === 'hidden' && logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fd = fs.openSync(logFile, 'a');
    stdio = ['ignore', fd, fd];
  }
  return new Promise((resolve, reject) => {
    let child;
    const closeFd = () => {
      if (fd == null) return;
      try { fs.closeSync(fd); } catch { /* already closed */ }
      fd = null;
    };
    try {
      child = spawnImpl(spec.command, spec.args, {
        cwd: panelRoot,
        detached: true,
        stdio,
        shell: false,
        windowsHide: spec.windowsHide,
        windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
        env: { ...env, PANEL_WINDOW: windowMode },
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

function schedulePanelExit(server, {
  exit = () => process.exit(0),
  delayMs = 800,
  setTimeoutImpl = setTimeout,
} = {}) {
  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    exit();
  };
  try {
    if (server && typeof server.closeAllConnections === 'function') server.closeAllConnections();
    else if (server && typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  } catch {
    // Closing sockets is best-effort. The timer below still ends the process.
  }
  try {
    if (server && typeof server.close === 'function') server.close(() => finish());
  } catch {
    // Ignore a server that is already closing.
  }
  const timer = setTimeoutImpl(finish, delayMs);
  // Must stay referenced. An unref'd timer never runs when the only other
  // handles are idle keep-alive sockets or a Task Scheduler job, so the
  // panel would stay up and the updater would time out.
  if (timer && typeof timer.ref === 'function') timer.ref();
  return finish;
}

function armPanelExit(res, restart, { setTimeoutImpl = setTimeout, fallbackMs = 1500 } = {}) {
  if (!res || typeof restart !== 'function') return () => {};
  let started = false;
  const go = () => {
    if (started) return;
    started = true;
    restart();
  };
  if (typeof res.on === 'function') {
    res.on('finish', go);
    res.on('close', go);
  }
  const timer = setTimeoutImpl(go, fallbackMs);
  if (timer && typeof timer.ref === 'function') timer.ref();
  return () => {
    if (res.writableFinished || res.writableEnded) go();
  };
}

function quoteWindowsArg(value) {
  if (typeof value !== 'string' || !value || /[\r\n\0"&|<>^%!]/.test(value)) {
    throw updateError('更新程式路徑含有不允許的字元。', 'UPDATE_PATH', 500);
  }
  return `"${value}"`;
}

function updaterCommandLine(nodePath, scriptPath, manifestPath) {
  return [quoteWindowsArg(nodePath), quoteWindowsArg(scriptPath), quoteWindowsArg(manifestPath)].join(' ');
}

function buildUpdaterSpawn({
  platform = process.platform,
  nodePath,
  scriptPath,
  manifestPath,
  panelRoot,
  powershellPath,
}) {
  if (platform === 'win32') {
    const helper = path.join(panelRoot, 'scripts', 'spawn-breakaway.ps1');
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const powershell = powershellPath || path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return {
      command: powershell,
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        helper,
        '-CommandLine',
        updaterCommandLine(nodePath, scriptPath, manifestPath),
        '-WorkingDirectory',
        panelRoot,
      ],
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    };
  }
  return {
    command: nodePath,
    args: [scriptPath, manifestPath],
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function killPidOnly(pid) {
  if (!Number.isInteger(pid) || pid < 1) throw updateError('PID 不合法。', 'UPDATE_RESTART', 500);
  try {
    process.kill(pid);
  } catch (err) {
    if (err.code !== 'ESRCH') throw err;
  }
}

async function readRuntimeStamp(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || !Number.isInteger(parsed.pid) || parsed.pid < 1) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeRuntimeStamp(file, { version, windowMode }) {
  const { atomicWrite } = require('../atomic');
  await atomicWrite(file, `${JSON.stringify({
    pid: process.pid,
    version,
    windowMode,
    startedAt: new Date().toISOString(),
  })}\n`);
}

function resolveNpmCli(nodePath) {
  const dir = path.dirname(nodePath);
  const candidates = [
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

module.exports = {
  detectWindowMode,
  buildRestartSpec,
  startPanelProcess,
  schedulePanelExit,
  armPanelExit,
  buildUpdaterSpawn,
  updaterCommandLine,
  pidAlive,
  killPidOnly,
  readRuntimeStamp,
  writeRuntimeStamp,
  resolveNpmCli,
};
