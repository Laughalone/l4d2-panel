'use strict';

const fs = require('fs/promises');
const net = require('net');
const { spawn, execFile } = require('child_process');
const path = require('path');
const { atomicWrite } = require('./atomic');
const { runExec } = require('./exec');
const { PanelError } = require('./errors');

const DEFAULT_LAUNCH = Object.freeze({
  console: true,
  game: 'left4dead2',
  maxplayers: 31,
  map: 'c2m1_highway',
  port: 27015,
  exec: Object.freeze(['server.cfg', 'ban.cfg']),
  log: true,
  svLan: 0,
  tickrate: 64,
  stringtables: true,
  extra: '',
});

function launchError(message) {
  return new PanelError(message, 'LAUNCH_ARGS', 400);
}

function parseExec(value) {
  const list = Array.isArray(value) ? value : String(value == null ? '' : value).split(/[,;\s]+/);
  const names = list.map((item) => String(item).trim()).filter(Boolean);
  if (names.length > 6) throw launchError('exec 最多 6 個設定檔。');
  for (const name of names) {
    if (!/^[A-Za-z0-9_.-]+\.cfg$/i.test(name)) {
      throw launchError('exec 只能是檔名.cfg，不能含路徑。');
    }
  }
  return names;
}

function tokenizeExtra(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) return [];
  if (text.length > 800) throw launchError('額外參數過長。');
  if (/[\r\n\0|&;<>`$()!]/.test(text)) throw launchError('額外參數含有不允許的字元。');
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    while (text[index] === ' ' || text[index] === '\t') index += 1;
    if (index >= text.length) break;
    let token = '';
    if (text[index] === '"') {
      const end = text.indexOf('"', index + 1);
      if (end === -1) throw launchError('額外參數的引號沒有閉合。');
      token = text.slice(index + 1, end);
      index = end + 1;
    } else {
      const start = index;
      while (index < text.length && text[index] !== ' ' && text[index] !== '\t') index += 1;
      token = text.slice(start, index);
    }
    if (!token || token.length > 128 || !/^[A-Za-z0-9_+\-.=:@]+$/.test(token) || token.includes('..')) {
      throw launchError('額外參數含有不允許的片段。');
    }
    tokens.push(token);
  }
  if (tokens.length > 40) throw launchError('額外參數過多。');
  return tokens;
}

function flag(value, fallback, label) {
  if (value == null) return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1' || value === 1) return true;
  if (value === 'false' || value === '0' || value === 0) return false;
  throw launchError(`${label} 不合法。`);
}

function integerField(value, label, min, max) {
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(number) || number < min || number > max) {
    throw launchError(`${label} 必須是 ${min} 到 ${max} 的整數。`);
  }
  return number;
}

function normalizeLaunch(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const game = source.game == null ? DEFAULT_LAUNCH.game : String(source.game).trim();
  if (!/^[A-Za-z0-9_]{1,32}$/.test(game)) throw launchError('遊戲目錄名稱不合法。');
  const map = source.map == null ? DEFAULT_LAUNCH.map : String(source.map).trim();
  if (!/^[A-Za-z0-9_]{1,64}$/.test(map)) throw launchError('地圖名稱不合法。');
  const svLanRaw = source.svLan == null ? DEFAULT_LAUNCH.svLan : source.svLan;
  const svLan = integerField(svLanRaw, 'sv_lan', 0, 1);
  return {
    console: flag(source.console, DEFAULT_LAUNCH.console, '主控台'),
    game,
    maxplayers: source.maxplayers == null ? DEFAULT_LAUNCH.maxplayers : integerField(source.maxplayers, 'maxplayers', 1, 32),
    map,
    port: source.port == null ? DEFAULT_LAUNCH.port : integerField(source.port, 'port', 1, 65535),
    exec: source.exec == null ? DEFAULT_LAUNCH.exec.slice() : parseExec(source.exec),
    log: flag(source.log, DEFAULT_LAUNCH.log, '日誌'),
    svLan,
    tickrate: source.tickrate == null ? DEFAULT_LAUNCH.tickrate : integerField(source.tickrate, 'tickrate', 10, 128),
    stringtables: flag(source.stringtables, DEFAULT_LAUNCH.stringtables, 'stringtables'),
    extra: typeof source.extra === 'string' ? source.extra : '',
  };
}

function buildArgs(settings) {
  const launch = normalizeLaunch(settings);
  const args = [];
  if (launch.console) args.push('-console');
  args.push('-game', launch.game, '-maxplayers', String(launch.maxplayers), '+map', launch.map, '-port', String(launch.port));
  for (const file of launch.exec) args.push('+exec', file);
  args.push('+log', launch.log ? 'on' : 'off', '+sv_lan', String(launch.svLan), '-tickrate', String(launch.tickrate));
  if (launch.stringtables) args.push('-stringtables');
  args.push(...tokenizeExtra(launch.extra));
  return args;
}

const MAX_COMMAND_LINE_LENGTH = 1000;
const MAX_COMMAND_TOKENS = 60;
const MAX_TOKEN_LENGTH = 128;

function parseCommandLine(input) {
  if (typeof input !== 'string') throw launchError('請輸入啟動參數。');
  if (/[\r\n\0|&;<>`$()!]/.test(input)) throw launchError('啟動參數含有不允許的字元。');
  const text = input.trim();
  if (!text) throw launchError('請輸入啟動參數。');
  if (text.length > MAX_COMMAND_LINE_LENGTH) throw launchError(`啟動參數過長（最多 ${MAX_COMMAND_LINE_LENGTH} 字元）。`);
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    while (text[index] === ' ' || text[index] === '\t') index += 1;
    if (index >= text.length) break;
    let token = '';
    if (text[index] === '"') {
      const end = text.indexOf('"', index + 1);
      if (end === -1) throw launchError('啟動參數的引號沒有閉合。');
      token = text.slice(index + 1, end);
      index = end + 1;
      if (index < text.length && text[index] !== ' ' && text[index] !== '\t') {
        throw launchError('啟動參數的引號格式不合法。');
      }
    } else {
      const start = index;
      while (index < text.length && text[index] !== ' ' && text[index] !== '\t') index += 1;
      token = text.slice(start, index);
    }
    if (!token || token.length > MAX_TOKEN_LENGTH || !/^[A-Za-z0-9_+\-.=:@]+$/.test(token)) {
      throw launchError('啟動參數含有不允許的片段。');
    }
    if (token.includes('..')) throw launchError('啟動參數不可包含 ..。');
    if (/^[A-Za-z]:/.test(token)) throw launchError('啟動參數不可包含絕對路徑。');
    tokens.push(token);
  }
  if (tokens.length > 0 && tokens[0].toLowerCase() === 'srcds.exe') {
    tokens.shift();
  }
  if (tokens.length === 0) throw launchError('請輸入啟動參數。');
  if (tokens.length > MAX_COMMAND_TOKENS) throw launchError(`啟動參數過多（最多 ${MAX_COMMAND_TOKENS} 個項目）。`);
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].toLowerCase() === '+exec') {
      const cfg = tokens[i + 1];
      if (!cfg || !/^[A-Za-z0-9_.-]+\.cfg$/i.test(cfg) || cfg.includes('..')) {
        throw launchError('exec 只能是檔名.cfg，不能含路徑。');
      }
      i += 1;
    }
  }
  return tokens;
}

function extractPort(args) {
  let port = DEFAULT_LAUNCH.port;
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i += 1) {
    if (String(list[i]).toLowerCase() === '-port') {
      const raw = list[i + 1];
      if (raw == null || !/^\d+$/.test(String(raw))) {
        throw launchError('port 必須是 1 到 65535 的整數。');
      }
      const num = Number(raw);
      if (!Number.isInteger(num) || num < 1 || num > 65535) {
        throw launchError('port 必須是 1 到 65535 的整數。');
      }
      port = num;
      i += 1;
    }
  }
  return port;
}

const SECRET_ARG_NAMES = new Set(['rcon_password', 'sv_password', 'password']);

function isSecretArgFlag(token) {
  const clean = String(token || '').replace(/^[+-]+/, '').toLowerCase();
  return SECRET_ARG_NAMES.has(clean);
}

function redactLaunchArgs(args) {
  const list = Array.isArray(args) ? args : [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const token = String(list[i]);
    const eqIdx = token.indexOf('=');
    if (eqIdx > 0) {
      const key = token.slice(0, eqIdx);
      if (isSecretArgFlag(key)) {
        out.push(`${key}=***`);
        continue;
      }
    }
    out.push(token);
    if (isSecretArgFlag(token) && i + 1 < list.length) {
      out.push('***');
      i += 1;
    }
  }
  return out;
}

function redactLaunchRecord(record) {
  if (!record || typeof record !== 'object') return record;
  const rawArgs = Array.isArray(record.args)
    ? record.args
    : (typeof record.commandLine === 'string' ? parseCommandLine(record.commandLine) : []);
  const args = redactLaunchArgs(rawArgs);
  return {
    ...record,
    args,
    commandLine: renderCommandLine(args),
  };
}

function renderCommandLine(args) {
  const shown = ['srcds.exe'];
  for (let i = 0; i < args.length; i += 1) {
    const prev = args[i - 1];
    shown.push(prev === '-game' || prev === '+map' ? `"${args[i]}"` : args[i]);
  }
  return shown.join(' ');
}

const DEFAULT_COMMAND_LINE = renderCommandLine(buildArgs(DEFAULT_LAUNCH));

function defaultLaunchRecord() {
  const args = buildArgs(DEFAULT_LAUNCH);
  return {
    commandLine: renderCommandLine(args),
    port: extractPort(args),
    args,
  };
}

function normalizeCommandLineInput(input) {
  const raw = typeof input === 'string'
    ? input
    : (input && typeof input === 'object' ? input.commandLine : null);
  const args = parseCommandLine(raw);
  const port = extractPort(args);
  return {
    commandLine: renderCommandLine(args),
    port,
    args,
  };
}

function assertCmdSafePath(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new PanelError(`${label} 是空的。`, 'LAUNCH_PATH', 500);
  }
  if (/[\r\n\0"&|<>^%!]/.test(value)) {
    throw new PanelError(`${label} 含有命令列特殊字元，無法安全啟動。請調整 config.json 的路徑。`, 'LAUNCH_PATH', 500);
  }
}

function buildWindowsStartLine(serverRoot, srcds, args) {
  assertCmdSafePath(serverRoot, '伺服器目錄');
  assertCmdSafePath(srcds, 'srcds.exe');
  for (const token of args) {
    if (!/^[A-Za-z0-9_+\-.=:@]+$/.test(token)) throw launchError('啟動參數含有不允許的字元。');
  }
  const exeDir = path.resolve(path.dirname(srcds));
  const root = path.resolve(serverRoot);
  const inRoot = exeDir.toLowerCase() === root.toLowerCase() && path.basename(srcds).toLowerCase() === 'srcds.exe';
  const program = inRoot ? 'srcds.exe' : `"${srcds}"`;
  const parts = ['start', '"L4D2"', '/D', `"${serverRoot}"`, program];
  for (let i = 0; i < args.length; i += 1) {
    const prev = args[i - 1];
    parts.push(prev === '-game' || prev === '+map' ? `"${args[i]}"` : args[i]);
  }
  return parts.join(' ');
}

function defaultPortOpen(port) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(700, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function defaultProcessRunning(execFileImpl) {
  if (process.platform !== 'win32') return false;
  try {
    const { stdout } = await runExec(execFileImpl || execFile, 'tasklist', ['/FI', 'IMAGENAME eq srcds.exe', '/FO', 'CSV', '/NH'], {
      timeout: 8000,
      windowsHide: true,
    });
    return /srcds\.exe/i.test(stdout);
  } catch (err) {
    if (err.exitCode === 'ENOENT') return false;
    throw new PanelError('無法檢查 srcds.exe 是否已在執行。', 'PROCESS_CHECK', 502);
  }
}

function spawnDetached(spawnImpl, exe, args, cwd, extra = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(exe, args, {
        cwd,
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
        ...extra,
      });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(new PanelError(
        err.code === 'ENOENT' ? '找不到 srcds.exe。請確認 server.root（或 server.srcds）指向正確的檔案。' : `無法啟動 srcds：${err.message}`,
        'START_FAILED',
        502,
      ));
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      if (typeof child.unref === 'function') child.unref();
      resolve(child.pid);
    });
  });
}

function launchProcess(spawnImpl, paths, args, platform) {
  if (platform === 'win32') {
    // detached:true on srcds itself is DETACHED_PROCESS (no console). srcds -console
    // then crashes. `start` opens a real console and returns immediately.
    // windowsVerbatimArguments keeps the quotes we placed; Node must not re-quote them.
    const line = buildWindowsStartLine(paths.serverRoot, paths.srcds, args);
    const cmd = process.env.ComSpec || 'cmd.exe';
    return spawnDetached(spawnImpl, cmd, ['/d', '/s', '/c', line], paths.serverRoot, {
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawnDetached(spawnImpl, paths.srcds, args, paths.serverRoot);
}

async function confirmStillRunning({ polls, delayMs, isProcessRunning, isPortOpen, port }) {
  let seen = false;
  for (let i = 0; i < polls; i += 1) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const alive = Boolean(await isProcessRunning());
    if (alive) seen = true;
    else if (seen) return { ok: false, processSeen: false, portOpen: false };
  }
  const portOpen = Boolean(await isPortOpen(port));
  if (seen || portOpen) return { ok: true, processSeen: seen, portOpen };
  return { ok: false, processSeen: false, portOpen };
}

function createServerLaunch({
  paths,
  spawnImpl = spawn,
  execFileImpl,
  isPortOpen = defaultPortOpen,
  isProcessRunning,
  platform = process.platform,
  verifyPolls = 8,
  verifyDelayMs = 1000,
}) {
  const file = path.join(paths.dataDir, 'launch.json');
  const processRunning = isProcessRunning || (() => defaultProcessRunning(execFileImpl));

  async function load() {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.commandLine === 'string') {
        return normalizeCommandLineInput(parsed);
      }
      if (parsed && typeof parsed === 'object') {
        const args = buildArgs(normalizeLaunch(parsed));
        return {
          commandLine: renderCommandLine(args),
          port: extractPort(args),
          args,
        };
      }
      return defaultLaunchRecord();
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) return defaultLaunchRecord();
      if (err instanceof PanelError && err.code === 'LAUNCH_ARGS') return defaultLaunchRecord();
      throw err;
    }
  }

  async function save(input) {
    const record = normalizeCommandLineInput(input);
    await atomicWrite(file, `${JSON.stringify(record, null, 2)}\n`);
    return record;
  }

  async function inspect(settings) {
    let port = DEFAULT_LAUNCH.port;
    if (settings && Number.isInteger(settings.port) && settings.port >= 1 && settings.port <= 65535) {
      port = settings.port;
    } else if (settings && typeof settings.commandLine === 'string') {
      port = extractPort(parseCommandLine(settings.commandLine));
    } else if (settings && Array.isArray(settings.args)) {
      port = extractPort(settings.args);
    }
    const portOpen = Boolean(await isPortOpen(port));
    const processSeen = Boolean(await processRunning());
    return { running: portOpen || processSeen, portOpen, processSeen, port };
  }

  async function start(input) {
    const saved = input && input.useSaved === true
      ? await load()
      : await save(input);
    const state = await inspect(saved);
    if (state.running) {
      const why = state.processSeen
        ? 'srcds.exe 已在執行，拒絕再次啟動。'
        : `連接埠 ${saved.port} 已有程式在聽，拒絕再次啟動。`;
      throw new PanelError(why, 'ALREADY_RUNNING', 409);
    }
    const pid = await launchProcess(spawnImpl, paths, saved.args, platform);
    const verdict = await confirmStillRunning({
      polls: verifyPolls,
      delayMs: verifyDelayMs,
      isProcessRunning: processRunning,
      isPortOpen,
      port: saved.port,
    });
    if (!verdict.ok) {
      throw new PanelError(
        'srcds 已開始啟動，但幾秒後行程就結束了。請看 left4dead2\\logs 與 addons\\sourcemod\\logs 的錯誤日誌。',
        'START_EXITED',
        502,
      );
    }
    return {
      commandLine: saved.commandLine,
      port: saved.port,
      args: saved.args,
      pid,
      portOpen: verdict.portOpen,
      processSeen: verdict.processSeen,
    };
  }

  async function isRunning(settings) {
    const state = await inspect(settings);
    return Boolean(state && state.running);
  }

  return { load, save, inspect, isRunning, start, buildArgs, renderCommandLine, parseCommandLine, extractPort, file };
}

module.exports = {
  DEFAULT_LAUNCH,
  DEFAULT_COMMAND_LINE,
  normalizeLaunch,
  buildArgs,
  parseCommandLine,
  extractPort,
  renderCommandLine,
  redactLaunchArgs,
  redactLaunchRecord,
  buildWindowsStartLine,
  tokenizeExtra,
  createServerLaunch,
};
