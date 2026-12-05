'use strict';

const fs = require('fs');
const path = require('path');
const { PanelError } = require('./errors');

const PANEL_ROOT = path.join(__dirname, '..');

function defaults() {
  return {
    host: '0.0.0.0',
    port: 8443,
    quiet: false,
    tls: { cert: '', key: '', autoGenerate: true },
    server: {
      root: 'D:\\l4d2_server_steamcmd',
      gameDir: 'D:\\l4d2_server_steamcmd\\left4dead2',
      srcds: '',
      rcon: {
        host: '192.168.8.169',
        port: 27015,
        password: '',
        autoReadFromServerCfg: true,
        timeoutMs: 8000,
      },
    },
    paths: {
      plugins: 'addons/sourcemod/plugins',
      pluginsDisabled: 'addons/sourcemod/plugins/disabled',
      scripting: 'addons/sourcemod/scripting',
      includes: 'addons/sourcemod/scripting/include',
      spcomp: 'addons/sourcemod/scripting/spcomp.exe',
      sourcemodConfigs: 'addons/sourcemod/configs',
      cfg: 'cfg',
      sourcemodLogs: 'addons/sourcemod/logs',
      serverLogs: 'logs',
      consoleLog: 'console.log',
    },
    editorRoots: ['game'],
    stagingDir: 'data/staging',
    dataDir: 'data',
    session: { ttlHours: 12, cookieName: 'l4d2_session' },
    lockout: { maxFailures: 5, windowMinutes: 15, lockoutMinutes: 15, ipMaxFailures: 30 },
    limits: { maxEditBytes: 1500000, rconQueue: 8 },
    logs: { retentionDays: 180 },
    status: { pollSeconds: 15 },
    update: {
      enabled: true,
      repo: 'Laughalone/l4d2-panel',
      intervalHours: 6,
      keepBackups: 3,
      assetName: 'l4d2-panel.zip',
      checksumName: 'SHA256SUMS',
      healthTimeoutSec: 60,
      token: '',
    },
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function merge(base, extra) {
  if (!isPlainObject(extra)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = merge(out[key], value);
    else out[key] = value;
  }
  return out;
}

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === '') process.env[key] = value;
  }
}

function applyEnv(config) {
  const env = process.env;
  if (env.PANEL_HOST) config.host = env.PANEL_HOST;
  if (env.PANEL_PORT) config.port = Number(env.PANEL_PORT);
  if (env.PANEL_QUIET === '1') config.quiet = true;
  if (env.PANEL_RCON_HOST) config.server.rcon.host = env.PANEL_RCON_HOST;
  if (env.PANEL_RCON_PORT) config.server.rcon.port = Number(env.PANEL_RCON_PORT);
  if (env.PANEL_RCON_PASSWORD) config.server.rcon.password = env.PANEL_RCON_PASSWORD;
  if (env.PANEL_TLS_CERT) config.tls.cert = env.PANEL_TLS_CERT;
  if (env.PANEL_TLS_KEY) config.tls.key = env.PANEL_TLS_KEY;
  if (env.PANEL_GAME_DIR) config.server.gameDir = env.PANEL_GAME_DIR;
  if (env.PANEL_SERVER_ROOT) config.server.root = env.PANEL_SERVER_ROOT;
  if (env.PANEL_TLS_AUTO === '0') config.tls.autoGenerate = false;
  if (env.PANEL_UPDATE_TOKEN && config.update) config.update.token = env.PANEL_UPDATE_TOKEN;
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new PanelError(`設定檔 JSON 無法解析（${path.basename(file)}）：${err.message}`, 'CONFIG', 500);
  }
}

function resolveUnder(root, value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new PanelError(`設定檔的 ${label} 是空白路徑。`, 'CONFIG', 500);
  }
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
}

function finalize(config, panelRoot, meta) {
  if (typeof config.host !== 'string' || !config.host.trim()) {
    throw new PanelError('host 不可空白。', 'CONFIG', 500);
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new PanelError('port 必須是 0 到 65535 的整數。', 'CONFIG', 500);
  }
  const rcon = config.server.rcon;
  if (!Number.isInteger(rcon.port) || rcon.port < 1 || rcon.port > 65535) {
    throw new PanelError('RCON port 不合法。', 'CONFIG', 500);
  }
  if (!(rcon.timeoutMs >= 500) || rcon.timeoutMs > 120000) {
    throw new PanelError('RCON timeoutMs 必須介於 500 與 120000。', 'CONFIG', 500);
  }
  if (!/^[A-Za-z0-9_]{1,64}$/.test(config.session.cookieName)) {
    throw new PanelError('session.cookieName 不合法。', 'CONFIG', 500);
  }
  if (!(config.session.ttlHours > 0) || config.session.ttlHours > 24 * 30) {
    throw new PanelError('session.ttlHours 必須大於 0 且不超過 720。', 'CONFIG', 500);
  }
  for (const key of ['maxFailures', 'windowMinutes', 'lockoutMinutes', 'ipMaxFailures']) {
    if (!Number.isInteger(config.lockout[key]) || config.lockout[key] < 1) {
      throw new PanelError(`lockout.${key} 必須是正整數。`, 'CONFIG', 500);
    }
  }
  if (!isPlainObject(config.logs)) {
    throw new PanelError('logs 必須是物件。', 'CONFIG', 500);
  }
  if (!Number.isInteger(config.logs.retentionDays) || config.logs.retentionDays < 0 || config.logs.retentionDays > 3650) {
    throw new PanelError('logs.retentionDays 必須是 0 到 3650 的整數。', 'CONFIG', 500);
  }
  if (!isPlainObject(config.status)) {
    throw new PanelError('status 必須是物件。', 'CONFIG', 500);
  }
  if (!Number.isInteger(config.status.pollSeconds) || config.status.pollSeconds < 3 || config.status.pollSeconds > 120) {
    throw new PanelError('status.pollSeconds 必須是 3 到 120 的整數。', 'CONFIG', 500);
  }
  const gameDir = path.resolve(config.server.gameDir);
  const serverRoot = path.resolve(config.server.root);
  const srcdsValue = typeof config.server.srcds === 'string' ? config.server.srcds.trim() : '';
  const srcds = srcdsValue
    ? (path.isAbsolute(srcdsValue) ? path.resolve(srcdsValue) : path.resolve(serverRoot, srcdsValue))
    : path.join(serverRoot, 'srcds.exe');
  const dataDir = resolveUnder(panelRoot, config.dataDir, 'dataDir');
  const stagingDir = resolveUnder(panelRoot, config.stagingDir, 'stagingDir');
  const p = config.paths;
  const resolved = {
    panelRoot,
    gameDir,
    serverRoot,
    srcds,
    dataDir,
    stagingDir,
    backupDir: path.join(dataDir, 'backups'),
    usersFile: path.join(dataDir, 'users.json'),
    pluginFilesFile: path.join(dataDir, 'plugin-files.json'),
    sessionsFile: path.join(dataDir, 'sessions.json'),
    lockoutFile: path.join(dataDir, 'lockout.json'),
    auditFile: path.join(dataDir, 'audit.jsonl'),
    certFile: config.tls.cert ? resolveUnder(panelRoot, config.tls.cert, 'tls.cert') : path.join(dataDir, 'certs', 'cert.pem'),
    keyFile: config.tls.key ? resolveUnder(panelRoot, config.tls.key, 'tls.key') : path.join(dataDir, 'certs', 'key.pem'),
    tlsProvided: Boolean(config.tls.cert && config.tls.key),
    tlsSettingsFile: path.join(dataDir, 'tls.json'),
    tlsDir: path.join(dataDir, 'tls'),
    workshopSettingsFile: path.join(dataDir, 'workshop.json'),
    workshopMapsFile: path.join(dataDir, 'workshop-maps.json'),
    addons: path.resolve(gameDir, 'addons'),
    addonsDisabled: path.resolve(gameDir, 'addons', 'disabled'),
    plugins: path.resolve(gameDir, p.plugins),
    pluginsDisabled: path.resolve(gameDir, p.pluginsDisabled),
    scripting: path.resolve(gameDir, p.scripting),
    includes: path.resolve(gameDir, p.includes),
    spcomp: path.isAbsolute(p.spcomp) ? path.resolve(p.spcomp) : path.resolve(gameDir, p.spcomp),
    sourcemodConfigs: path.resolve(gameDir, p.sourcemodConfigs),
    cfg: path.resolve(gameDir, p.cfg),
    sourcemodLogs: path.resolve(gameDir, p.sourcemodLogs),
    serverLogs: path.resolve(gameDir, p.serverLogs),
    consoleLog: path.isAbsolute(p.consoleLog) ? path.resolve(p.consoleLog) : path.resolve(gameDir, p.consoleLog),
    allow: {},
  };
  const allowMap = {
    game: resolved.gameDir,
    cfg: resolved.cfg,
    'sourcemod-configs': resolved.sourcemodConfigs,
    scripting: resolved.scripting,
  };
  const roots = Array.isArray(config.editorRoots) ? config.editorRoots : [];
  if (roots.length === 0) {
    throw new PanelError('editorRoots 至少要有一個目錄。', 'CONFIG', 500);
  }
  // Always expose the whole gameDir as 'game', even for existing configs listing only legacy roots.
  resolved.allow.game = resolved.gameDir;
  for (const id of roots) {
    if (!allowMap[id]) throw new PanelError(`未知的 editorRoots 項目：${id}`, 'CONFIG', 500);
    resolved.allow[id] = allowMap[id];
  }
  config.update = normalizeUpdate(config.update);
  config.resolved = resolved;
  config.meta = meta;
  return config;
}

function normalizeUpdate(update) {
  if (!isPlainObject(update)) throw new PanelError('update 必須是物件。', 'CONFIG', 500);
  const repo = typeof update.repo === 'string' ? update.repo.trim() : '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new PanelError('update.repo 必須是 owner/name。', 'CONFIG', 500);
  }
  const intervalHours = update.intervalHours;
  if (!Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 168) {
    throw new PanelError('update.intervalHours 必須是 1 到 168 的整數。', 'CONFIG', 500);
  }
  const keepBackups = update.keepBackups;
  if (!Number.isInteger(keepBackups) || keepBackups < 1 || keepBackups > 30) {
    throw new PanelError('update.keepBackups 必須是 1 到 30 的整數。', 'CONFIG', 500);
  }
  const healthTimeoutSec = update.healthTimeoutSec;
  if (!Number.isInteger(healthTimeoutSec) || healthTimeoutSec < 15 || healthTimeoutSec > 300) {
    throw new PanelError('update.healthTimeoutSec 必須是 15 到 300 的整數。', 'CONFIG', 500);
  }
  const assetName = typeof update.assetName === 'string' ? update.assetName : '';
  const checksumName = typeof update.checksumName === 'string' ? update.checksumName : '';
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(assetName) || !/^[A-Za-z0-9._-]{1,80}$/.test(checksumName)) {
    throw new PanelError('update 的檔名不合法。', 'CONFIG', 500);
  }
  let enabled = true;
  if (update.enabled != null) {
    if (typeof update.enabled !== 'boolean') throw new PanelError('update.enabled 必須是布林值。', 'CONFIG', 500);
    enabled = update.enabled;
  }
  let token = '';
  if (update.token != null && update.token !== '') {
    if (typeof update.token !== 'string' || !/^[A-Za-z0-9_]{20,255}$/.test(update.token)) {
      throw new PanelError('update.token 格式不正確。留空表示不使用。', 'CONFIG', 500);
    }
    token = update.token;
  }
  return {
    enabled, repo, intervalHours, keepBackups, healthTimeoutSec, assetName, checksumName, token,
  };
}

function loadConfig(options = {}) {
  const panelRoot = options.panelRoot ? path.resolve(options.panelRoot) : PANEL_ROOT;
  if (!options.skipEnv) loadDotEnv(path.join(panelRoot, '.env'));
  const envConfig = options.skipEnv ? '' : (process.env.PANEL_CONFIG || '');
  const configPath = options.configPath || envConfig || path.join(panelRoot, 'config.json');
  const examplePath = path.join(panelRoot, 'config.example.json');
  let fileConfig = {};
  let usingExample = false;
  let loadedFrom = null;
  if (fs.existsSync(configPath)) {
    fileConfig = readJsonFile(configPath);
    loadedFrom = configPath;
  } else if (!options.configPath && !envConfig && fs.existsSync(examplePath)) {
    fileConfig = readJsonFile(examplePath);
    usingExample = true;
    loadedFrom = examplePath;
  } else if (options.configPath || envConfig) {
    throw new PanelError(`找不到設定檔：${configPath}`, 'CONFIG', 500);
  }
  let config = merge(defaults(), fileConfig);
  if (!options.skipEnv) applyEnv(config);
  if (options.overrides) config = merge(config, options.overrides);
  if (options.quiet != null) config.quiet = options.quiet;
  return finalize(config, panelRoot, { usingExample, loadedFrom, panelRoot });
}

module.exports = { loadConfig, defaults, PANEL_ROOT };
