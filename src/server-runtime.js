'use strict';

const { PanelError } = require('./errors');
const { selectKillPids, defaultListProcesses, defaultPortPids } = require('./kill');

const DEFAULT_STOP_TIMEOUT_MS = 20 * 1000;
const DEFAULT_STOP_FALLBACK_TIMEOUT_MS = 10 * 1000;
const DEFAULT_FORCE_WAIT_MS = 3 * 1000;
const DEFAULT_CRASH_DELAY_MS = 8 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 3 * 1000;
const MAX_CRASH_RESTARTS = 3;
const CRASH_WINDOW_MS = 10 * 60 * 1000;

function createServerRuntime({
  launch,
  killer,
  rcon,
  autoStart,
  workshop,
  audit,
  paths,
  execFileImpl,
  listProcesses,
  listPortPids,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  stopFallbackTimeoutMs = DEFAULT_STOP_FALLBACK_TIMEOUT_MS,
  forceWaitMs = DEFAULT_FORCE_WAIT_MS,
  crashDelayMs = DEFAULT_CRASH_DELAY_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxCrashRestarts = MAX_CRASH_RESTARTS,
  crashWindowMs = CRASH_WINDOW_MS,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  quiet = false,
}) {
  const list = listProcesses || (() => defaultListProcesses(execFileImpl));
  const ports = listPortPids || ((port) => defaultPortPids(execFileImpl, port));

  let startChain = Promise.resolve();
  let expectedDown = false;
  let autoStartHold = false;
  let armed = false;
  let paused = false;
  let crashTimes = [];
  let lastCrashAt = null;
  let lastCrashExitCode = null;
  let lastCrashMessage = null;
  let watchdogTimer = null;
  let pollInFlight = null;
  let job = null;
  let jobPromise = null;

  function withStartLock(fn) {
    const run = startChain.then(fn, fn);
    startChain = run.then(() => {}, () => {});
    return run;
  }

  function isRestarting() {
    return Boolean(job && (job.state === 'running'));
  }

  function getJobSnapshot() {
    if (!job) return null;
    return { ...job };
  }

  async function inspectServer() {
    const settings = await launch.load();
    const generic = await launch.inspect(settings);
    let pids = [];
    let matchedBy = null;
    try {
      const processes = await list();
      const portPids = await ports(settings.port);
      const selected = selectKillPids({
        processes,
        portPids,
        srcdsPath: paths.srcds,
      });
      pids = selected.pids || [];
      matchedBy = selected.code;
    } catch {
      // Fall back to generic inspect (any srcds / port).
    }
    let running;
    if (matchedBy === 'NOT_FOUND') {
      running = Boolean(generic.portOpen);
    } else if (matchedBy) {
      running = pids.length > 0 || Boolean(generic.portOpen);
    } else {
      running = Boolean(generic.running);
    }
    return {
      running,
      processSeen: pids.length > 0 || Boolean(generic.processSeen),
      portOpen: Boolean(generic.portOpen),
      pids,
      port: settings.port,
      matchedBy,
    };
  }

  async function waitUntilStopped(timeoutMs) {
    const startedAt = now();
    let spins = 0;
    for (;;) {
      const state = await inspectServer();
      if (!state.running) return state;
      if (!timeoutMs || timeoutMs <= 0 || now() - startedAt >= timeoutMs || spins++ >= 1000) {
        return state;
      }
      const remaining = timeoutMs - (now() - startedAt);
      await wait(Math.max(0, Math.min(500, remaining)));
    }
  }

  function markExpectedDown() {
    expectedDown = true;
    armed = false;
  }

  function markStarted({ resetLoop = false } = {}) {
    expectedDown = false;
    armed = true;
    if (resetLoop) {
      paused = false;
      crashTimes = [];
    }
  }

  async function clearWorkshopFlags() {
    if (workshop && typeof workshop.clearPendingRestartFlags === 'function') {
      await workshop.clearPendingRestartFlags().catch(() => {});
    }
  }

  async function startWithInput(input, { resetLoop = true } = {}) {
    return withStartLock(async () => {
      const started = await launch.start(input);
      markStarted({ resetLoop });
      await clearWorkshopFlags();
      return started;
    });
  }

  async function startSaved(options) {
    return startWithInput({ useSaved: true }, options);
  }

  async function waitForJob() {
    if (jobPromise) {
      try { await jobPromise; } catch { /* snapshot already has the error */ }
    }
    return getJobSnapshot();
  }

  async function writeAudit(action, ok, detail) {
    if (!audit) return;
    try {
      await audit.write({
        user: 'system',
        ip: 'local',
        action,
        ok,
        detail: detail || {},
      });
    } catch (err) {
      if (!quiet) console.error(`稽核寫入失敗：${err.message}`);
    }
  }

  function holdAutoStart() {
    autoStartHold = true;
  }

  function releaseAutoStartHold() {
    autoStartHold = false;
  }

  function getWatchdogSnapshot() {
    let status = 'idle';
    if (autoStart && autoStartHold) status = 'waiting-autostart';
    else if (paused) status = 'paused';
    else {
      let enabled = true;
      // snapshot is sync; enabled comes from last known or we expose async in GET
      if (expectedDown) status = 'suppressed';
      else if (armed) status = 'watching';
      else status = 'idle';
      if (!enabled) status = 'disabled';
    }
    return {
      enabled: null, // filled by getPublicState
      status,
      armed,
      paused,
      expectedDown,
      autoStartHold,
      lastCrashAt,
      lastCrashExitCode,
      lastCrashMessage,
      recentCrashCount: crashTimes.length,
    };
  }

  async function getPublicState() {
    const prefs = autoStart && typeof autoStart.load === 'function'
      ? await autoStart.load()
      : { crashRestartEnabled: true };
    const enabled = prefs.crashRestartEnabled !== false;
    const snap = getWatchdogSnapshot();
    if (!enabled) snap.status = 'disabled';
    else if (autoStartHold) snap.status = 'waiting-autostart';
    else if (paused) snap.status = 'paused';
    else if (expectedDown) snap.status = 'suppressed';
    else if (armed) snap.status = 'watching';
    else snap.status = 'idle';
    snap.enabled = enabled;
    return {
      watchdog: snap,
      restart: getJobSnapshot(),
    };
  }

  function assertIdleForControl(action) {
    if (isRestarting()) {
      throw new PanelError('伺服器正在重啟，請稍候。', 'RESTART_BUSY', 409);
    }
  }

  async function runRestart({ user, ip, record }) {
    if (isRestarting()) {
      throw new PanelError('伺服器正在重啟，請稍候。', 'RESTART_BUSY', 409);
    }
    const id = `restart-${now()}`;
    job = {
      id,
      state: 'running',
      step: '準備中',
      stepCode: 'prepare',
      forceUsed: false,
      startedOnly: false,
      skippedStart: false,
      error: null,
      startedAt: new Date(now()).toISOString(),
      finishedAt: null,
      pid: null,
      pids: [],
    };
    jobPromise = (async () => {
      let forceUsed = false;
      let startedOnly = false;
      let skippedStart = false;
      let started = null;
      try {
        const initial = await inspectServer();
        if (initial.running) {
          markExpectedDown();
          job.step = '停止中';
          job.stepCode = 'stopping';
          try {
            if (rcon && typeof rcon.exec === 'function') {
              await rcon.exec('quit', { allowStop: true });
            }
          } catch {
            // Quit may fail if RCON is already down; wait and then force-kill.
          }
          let afterStop = await waitUntilStopped(stopTimeoutMs);
          if (afterStop.running) {
            job.step = '強制結束';
            job.stepCode = 'force-killing';
            if (!killer || typeof killer.killMatching !== 'function') {
              throw new PanelError('無法強制結束伺服器。', 'KILL', 500);
            }
            const killed = await killer.killMatching();
            forceUsed = true;
            job.forceUsed = true;
            job.pids = killed && killed.pids ? killed.pids : [];
            afterStop = await waitUntilStopped(forceWaitMs);
            if (afterStop.running) {
              throw new PanelError('強制結束後伺服器仍在執行。', 'STILL_RUNNING', 502);
            }
          }

          const beforeStart = await inspectServer();
          if (beforeStart.running) {
            skippedStart = true;
            job.skippedStart = true;
            job.step = '完成';
            job.stepCode = 'done';
            job.state = 'done';
            job.finishedAt = new Date(now()).toISOString();
            job.pids = beforeStart.pids;
            markStarted({ resetLoop: true });
            await clearWorkshopFlags();
            if (record) {
              await record({
                user,
                ip,
                action: 'server.restart',
                ok: true,
                detail: { forceUsed, skippedStart: true, startedOnly: false, pids: beforeStart.pids, port: beforeStart.port },
              });
            }
            return job;
          }
        } else {
          startedOnly = true;
          job.startedOnly = true;
        }

        job.step = '啟動中';
        job.stepCode = 'starting';
        started = await startSaved();
        job.pid = started.pid || null;
        job.step = '完成';
        job.stepCode = 'done';
        job.state = 'done';
        job.finishedAt = new Date(now()).toISOString();
        if (record) {
          await record({
            user,
            ip,
            action: 'server.restart',
            ok: true,
            detail: {
              forceUsed,
              skippedStart: false,
              startedOnly,
              pid: started.pid,
              port: started.port,
              portOpen: started.portOpen,
            },
          });
        }
        return job;
      } catch (err) {
        job.state = 'failed';
        job.step = err.message || '重啟失敗。';
        job.stepCode = 'failed';
        job.error = err.message || '重啟失敗。';
        job.errorCode = err.code || 'RESTART';
        job.finishedAt = new Date(now()).toISOString();
        job.forceUsed = forceUsed;
        job.startedOnly = startedOnly;
        job.skippedStart = skippedStart;
        if (record) {
          try {
            await record({
              user,
              ip,
              action: 'server.restart',
              ok: false,
              detail: { forceUsed, startedOnly, skippedStart, code: err.code || 'RESTART' },
            });
          } catch {
            // Never let audit logging error escape background restart job
          }
        }
        return job;
      }
    })();
    jobPromise.catch(() => {});

    // Let the first tick assign step before returning the snapshot.
    await wait(0);
    return getJobSnapshot();
  }

  async function pollOnce() {
    const prefs = autoStart && typeof autoStart.load === 'function'
      ? await autoStart.load()
      : { crashRestartEnabled: true };
    const enabled = prefs.crashRestartEnabled !== false;
    const state = await inspectServer();

    if (state.running) {
      if (!expectedDown) {
        armed = true;
      }
      return { action: 'adopt', running: true };
    }

    if (!enabled) return { action: 'disabled' };
    if (autoStartHold) return { action: 'hold' };
    if (isRestarting()) return { action: 'restarting' };
    if (expectedDown) {
      armed = false;
      return { action: 'suppressed' };
    }
    if (!armed) return { action: 'idle' };
    if (paused) return { action: 'paused' };

    // Abnormal exit: we had been watching a running server and it disappeared
    // without a panel-requested stop.
    lastCrashAt = new Date(now()).toISOString();
    lastCrashMessage = '偵測到伺服器異常停止。';
    lastCrashExitCode = null;
    armed = false;

    const delay = crashDelayMs;
    if (delay > 0) await wait(delay);

    if (expectedDown || isRestarting() || autoStartHold) {
      return { action: 'aborted' };
    }
    const again = await inspectServer();
    if (again.running) {
      armed = true;
      return { action: 'reappeared' };
    }
    const latestPrefs = autoStart && typeof autoStart.load === 'function'
      ? await autoStart.load()
      : prefs;
    if (latestPrefs.crashRestartEnabled === false) return { action: 'disabled' };

    const windowStart = now() - crashWindowMs;
    crashTimes = crashTimes.filter((ts) => ts >= windowStart);
    if (crashTimes.length >= maxCrashRestarts) {
      paused = true;
      lastCrashMessage = '因短時間內多次異常停止，已暫停自動重啟。';
      await writeAudit('server.crash-restart', false, {
        reason: 'abnormal-exit',
        code: 'LOOP_LIMIT',
        exitCode: lastCrashExitCode,
        count: crashTimes.length,
      });
      return { action: 'paused' };
    }

    try {
      const started = await startSaved({ resetLoop: false });
      crashTimes.push(now());
      const windowed = crashTimes.filter((ts) => ts >= now() - crashWindowMs);
      if (windowed.length >= maxCrashRestarts) {
        // Reaching the limit after this successful restart still pauses further ones.
        // The just-started instance is adopted; a later crash will see the limit.
      }
      crashTimes = windowed;
      await writeAudit('server.crash-restart', true, {
        reason: 'abnormal-exit',
        exitCode: lastCrashExitCode,
        pid: started.pid,
        port: started.port,
        count: crashTimes.length,
      });
      lastCrashMessage = '已在異常停止後自動啟動伺服器。';
      return { action: 'restarted', pid: started.pid };
    } catch (err) {
      if (err && err.code === 'ALREADY_RUNNING') {
        markStarted({ resetLoop: false });
        await clearWorkshopFlags();
        await writeAudit('server.crash-restart', true, {
          reason: 'abnormal-exit',
          skipped: true,
          code: 'ALREADY_RUNNING',
        });
        return { action: 'already-running' };
      }
      await writeAudit('server.crash-restart', false, {
        reason: 'abnormal-exit',
        code: err.code || 'START',
        exitCode: lastCrashExitCode,
      });
      lastCrashMessage = err.message || '自動啟動失敗。';
      // Remain unarmed; next ticks won't loop immediately because armed is false
      // and we already consumed this disappearance. Re-arm only if it runs again.
      return { action: 'failed', error: err.message };
    }
  }

  async function tick() {
    if (pollInFlight) return pollInFlight;
    pollInFlight = pollOnce().catch((err) => {
      if (!quiet) console.error(`伺服器監控失敗：${err.message || err}`);
      return { action: 'error', error: err.message };
    }).finally(() => {
      pollInFlight = null;
    });
    return pollInFlight;
  }

  function startWatchdog() {
    if (watchdogTimer) return;
    watchdogTimer = setIntervalImpl(() => {
      tick();
    }, pollIntervalMs);
    tick();
  }

  function stopWatchdog() {
    if (watchdogTimer) {
      clearIntervalImpl(watchdogTimer);
      watchdogTimer = null;
    }
  }

  async function stopServer({ timeoutMs = stopFallbackTimeoutMs } = {}) {
    assertIdleForControl('stop');
    markExpectedDown();
    let output = '';
    let quitErr = null;
    try {
      if (rcon && typeof rcon.exec === 'function') {
        output = await rcon.exec('quit', { allowStop: true });
      }
    } catch (err) {
      quitErr = err;
    }

    let afterStop = await waitUntilStopped(timeoutMs);
    if (!afterStop.running) {
      return { output, forceUsed: false, pids: [] };
    }

    if (!killer || typeof killer.killMatching !== 'function') {
      if (quitErr) throw quitErr;
      throw new PanelError('伺服器在 10 秒內未關閉，且無法強制結束程序。', 'KILL', 500);
    }
    const killed = await killer.killMatching();
    const pids = killed && Array.isArray(killed.pids) ? killed.pids : [];
    afterStop = await waitUntilStopped(forceWaitMs);
    if (afterStop.running) {
      throw new PanelError('強制結束後伺服器仍在執行。', 'STILL_RUNNING', 502);
    }
    return { output, forceUsed: true, pids };
  }

  return {
    withStartLock,
    isRestarting,
    getJobSnapshot,
    inspectServer,
    markExpectedDown,
    markStarted,
    startSaved,
    startWithInput,
    waitForJob,
    runRestart,
    stopServer,
    assertIdleForControl,
    holdAutoStart,
    releaseAutoStartHold,
    startWatchdog,
    stopWatchdog,
    tick,
    getPublicState,
    getWatchdogSnapshot,
  };
}

module.exports = {
  DEFAULT_STOP_TIMEOUT_MS,
  DEFAULT_STOP_FALLBACK_TIMEOUT_MS,
  DEFAULT_FORCE_WAIT_MS,
  DEFAULT_CRASH_DELAY_MS,
  DEFAULT_POLL_INTERVAL_MS,
  MAX_CRASH_RESTARTS,
  CRASH_WINDOW_MS,
  createServerRuntime,
};
