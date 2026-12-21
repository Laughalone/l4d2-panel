'use strict';

const fs = require('fs/promises');
const https = require('https');
const path = require('path');
const { createApp } = require('./app');
const { loadTls } = require('./certs');
const { createUserStore } = require('./users');
const { createSessions } = require('./sessions');
const { createLockout } = require('./lockout');
const { createAudit } = require('./audit');
const { createBackups } = require('./backups');
const { createGit } = require('./gitops');
const { createCompiler } = require('./compiler');
const { createPlugins } = require('./plugins');
const { createPluginFilesStore } = require('./plugin-files');
const { createPluginInstaller } = require('./plugin-installer');
const { createServerBackupService } = require('./server-backup');
const { createPlatformManager } = require('./platform-manager');
const { createServerInstallService } = require('./server-install');
const { createServerCfgService } = require('./server-cfg');
const { createEditLockStore } = require('./edit-locks');
const { createFileService } = require('./files');
const { createLogs } = require('./logs');
const { createRconService } = require('./rcon-service');
const { createMapCatalog } = require('./maps');
const { createChangelevelService } = require('./changelevel');
const { createServerLaunch } = require('./launch');
const { createAutoStart } = require('./autostart');
const { createKiller } = require('./kill');
const { createUpdateService } = require('./update/service');
const { createTlsManager } = require('./tls');
const { createWorkshopService } = require('./workshop');
const { createServerRuntime } = require('./server-runtime');
const { createPublicStatusService, createPublicRateLimiter } = require('./public-status');
const { createFeedWatcher } = require('./public-feed');
const { createGeoIpService } = require('./geoip');
const { isInside } = require('./safe-path');
const { PanelError } = require('./errors');

async function buildContext(config, extras = {}) {
  const paths = config.resolved;
  if (isInside(paths.plugins, paths.stagingDir)) {
    throw new PanelError('編譯輸出目錄不可放在 plugins 內。請修改 stagingDir。', 'STAGING', 500);
  }
  await fs.mkdir(paths.dataDir, { recursive: true });
  if (paths.dataDir) {
    await fs.mkdir(path.join(paths.dataDir, 'fastdl'), { recursive: true }).catch((err) => {
      if (!config.quiet) console.error(`建立 FastDL 目錄失敗：${err.message}`);
    });
  }
  await fs.mkdir(paths.stagingDir, { recursive: true });
  await fs.mkdir(paths.backupDir, { recursive: true });
  const users = createUserStore(paths.usersFile);
  await users.load();
  const sessions = createSessions({
    file: paths.sessionsFile,
    ttlMs: config.session.ttlHours * 3600 * 1000,
  });
  await sessions.load();
  const lockout = extras.lockout || createLockout({
    file: paths.lockoutFile,
    maxFailures: config.lockout.maxFailures,
    windowMs: config.lockout.windowMinutes * 60 * 1000,
    lockoutMs: config.lockout.lockoutMinutes * 60 * 1000,
    ipMaxFailures: config.lockout.ipMaxFailures,
  });
  if (!extras.lockout) await lockout.load();
  const audit = createAudit(paths.auditFile);
  const backups = createBackups(paths.backupDir);
  await backups.load();
  const git = extras.git || createGit({ repoDir: paths.gameDir, execFileImpl: extras.execFileImpl });
  const compiler = extras.compiler || createCompiler({
    spcomp: paths.spcomp,
    scriptingDir: paths.scripting,
    includeDirs: [paths.includes, paths.scripting],
    stagingDir: paths.stagingDir,
    pluginsDir: paths.plugins,
    execFileImpl: extras.execFileImpl,
  });
  compiler.assertStagingSafe();
  const plugins = createPlugins({
    paths,
    metaCache: extras.metaCache,
    syncCache: extras.syncCache,
    maxEditBytes: config.limits.maxEditBytes,
  });
  const pluginFiles = extras.pluginFiles || createPluginFilesStore({
    file: paths.pluginFilesFile,
    gameDir: paths.gameDir,
  });
  if (!extras.pluginFiles) await pluginFiles.load();
  const editLocks = extras.editLocks || createEditLockStore();
  const files = createFileService({ paths, config });
  const logs = createLogs({
    paths,
    retentionDays: config.logs.retentionDays,
    audit,
    dataDir: paths.dataDir,
    panelRoot: paths.panelRoot,
    quiet: config.quiet,
  });
  const rcon = extras.rcon || createRconService({ config, paths, rconExecImpl: extras.rconExecImpl });
  let workshopRef = null;
  const mapCatalog = extras.mapCatalog || createMapCatalog({
    rcon,
    gameDir: paths.gameDir,
    getVpkMapIndex: extras.getVpkMapIndex || (() => (workshopRef ? workshopRef.getMapIndex() : null)),
    ttlMs: extras.mapsTtlMs,
    refreshMinIntervalMs: extras.mapsRefreshMinIntervalMs,
    now: extras.mapsNow,
  });
  const changelevel = extras.changelevel || createChangelevelService({
    rcon,
    ttlMs: extras.changelevelTtlMs,
    now: extras.changelevelNow,
  });
  const geoip = extras.geoip === false ? null : (extras.geoip || createGeoIpService({ gameDir: paths.gameDir, dataDir: paths.dataDir }));
  let publicStatusRef = null;
  const feedWatcher = extras.feedWatcher === false
    ? null
    : (extras.feedWatcher || createFeedWatcher({
      gameDir: paths.gameDir,
      onStatusEvent: () => {
        if (publicStatusRef) publicStatusRef.notifyActivity();
      },
    }));
  const publicStatus = extras.publicStatus || createPublicStatusService({
    rcon,
    geoip,
    feedWatcher,
    intervalMs: extras.publicStatusIntervalMs != null
      ? extras.publicStatusIntervalMs
      : config.status.pollSeconds * 1000,
    minForcedIntervalMs: extras.publicStatusMinForcedMs,
    now: extras.publicStatusNow,
    setTimeoutImpl: extras.publicStatusSetTimeout,
    clearTimeoutImpl: extras.publicStatusClearTimeout,
  });
  publicStatusRef = publicStatus;
  const publicRateLimit = extras.publicRateLimit && typeof extras.publicRateLimit.check === 'function'
    ? extras.publicRateLimit
    : createPublicRateLimiter(extras.publicRateLimit || {});
  const launch = extras.launch || createServerLaunch({
    paths,
    spawnImpl: extras.spawnImpl,
    execFileImpl: extras.execFileImpl,
    isPortOpen: extras.isPortOpen,
    isProcessRunning: extras.isProcessRunning,
  });
  const autoStart = extras.autoStart || createAutoStart({
    paths,
    launch,
    audit,
    quiet: config.quiet,
  });
  const killer = extras.killer || createKiller({ paths, launch, execFileImpl: extras.execFileImpl });
  const version = extras.version || require('../package.json').version;
  const publicDir = extras.publicDir || path.join(paths.panelRoot, 'public');
  const updates = extras.updates || createUpdateService({
    config,
    paths,
    version,
    audit,
    fetchImpl: extras.fetchImpl,
    spawnImpl: extras.spawnImpl,
    downloadImpl: extras.downloadImpl,
  });
  const tls = extras.tls || createTlsManager({
    paths,
    audit,
    quiet: config.quiet,
    fetchImpl: extras.tlsFetchImpl,
    acmeLoader: extras.acmeLoader,
    resolverFactory: extras.resolverFactory,
    resolveTxtImpl: extras.resolveTxtImpl,
    sleepImpl: extras.tlsSleepImpl,
    dnsTimeoutMs: extras.dnsTimeoutMs,
    dnsIntervalMs: extras.dnsIntervalMs,
  });
  if (!extras.tls) await tls.load();
  const workshop = extras.workshop || createWorkshopService({
    paths,
    launch,
    audit,
    mapCatalog,
    fetchImpl: extras.workshopFetch,
    steamcmdRunner: extras.workshopSteamcmdRunner,
    defaultSteamcmdPath: extras.workshopDefaultSteamcmdPath,
    steamcmdTimeoutMs: extras.workshopSteamcmdTimeoutMs,
    apiTimeoutMs: extras.workshopApiTimeoutMs,
    platform: extras.workshopPlatform,
  });
  workshopRef = workshop;
  if (!extras.workshop) await workshop.load();
  const pluginInstaller = extras.pluginInstaller || createPluginInstaller({
    paths,
    compiler,
    plugins,
    pluginFiles,
    backups,
    rcon,
    audit,
    fetchImpl: extras.pluginInstallerFetch || extras.fetchImpl,
    now: extras.pluginInstallerNow,
  });
  const serverBackup = extras.serverBackup || createServerBackupService({
    paths,
    launch,
    workshop,
    mapCatalog,
    audit,
    now: extras.serverBackupNow,
  });
  const platformManager = extras.platformManager || createPlatformManager({
    paths,
    rcon,
    launch,
    serverBackup,
    audit,
    fetchImpl: extras.platformFetch || extras.fetchImpl,
    now: extras.platformNow,
  });
  const serverInstall = extras.serverInstall || createServerInstallService({
    paths,
    launch,
    workshop,
    serverBackup,
    audit,
    runner: extras.serverInstallRunner,
    now: extras.serverInstallNow,
  });
  const serverCfg = extras.serverCfg || createServerCfgService({
    paths,
    backups,
    audit,
  });
  const runtime = extras.runtime || createServerRuntime({
    launch,
    killer,
    rcon,
    autoStart,
    workshop,
    audit,
    paths,
    execFileImpl: extras.execFileImpl,
    listProcesses: extras.listProcesses,
    listPortPids: extras.listPortPids,
    wait: extras.runtimeWait,
    now: extras.runtimeNow,
    stopTimeoutMs: extras.runtimeStopTimeoutMs,
    forceWaitMs: extras.runtimeForceWaitMs,
    crashDelayMs: extras.runtimeCrashDelayMs,
    pollIntervalMs: extras.runtimePollIntervalMs,
    maxCrashRestarts: extras.runtimeMaxCrashRestarts,
    crashWindowMs: extras.runtimeCrashWindowMs,
    setIntervalImpl: extras.runtimeSetInterval,
    clearIntervalImpl: extras.runtimeClearInterval,
    quiet: config.quiet,
  });
  const app = createApp({
    config,
    paths,
    users,
    sessions,
    lockout,
    audit,
    backups,
    git,
    compiler,
    plugins,
    pluginFiles,
    pluginInstaller,
    serverBackup,
    platformManager,
    serverInstall,
    serverCfg,
    editLocks,
    files,
    logs,
    rcon,
    mapCatalog,
    changelevel,
    publicStatus,
    geoip,
    publicRateLimit,
    launch,
    autoStart,
    killer,
    version,
    publicDir,
    updates,
    tls,
    workshop,
    runtime,
  });
  return { app, config, paths, users, sessions, lockout, audit, backups, logs, launch, autoStart, updates, tls, workshop, publicStatus, pluginFiles, editLocks, mapCatalog, changelevel, version, runtime, killer };
}

async function listen(ctx) {
  const fallbackTls = await loadTls(ctx.config);
  const tls = ctx.tls
    ? await ctx.tls.loadInitialTls(fallbackTls, { tlsProvided: ctx.config.resolved.tlsProvided })
    : fallbackTls;
  const server = https.createServer({ cert: tls.cert, key: tls.key }, ctx.app);
  if (ctx.tls) ctx.tls.attachServer(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(ctx.config.port, ctx.config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return { server, tls };
}

module.exports = { buildContext, listen };
