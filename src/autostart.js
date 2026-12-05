'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { atomicWrite } = require('./atomic');
const { PanelError } = require('./errors');
const { redactLaunchArgs } = require('./launch');

const BOOT_TOLERANCE_SEC = 180;
const DEFAULT_DELAY_SEC = 20;

function systemBootKey(now = Date.now, uptime = () => os.uptime()) {
  const up = Number(uptime());
  if (!Number.isFinite(up) || up < 0) return null;
  return Math.round((now() - up * 1000) / 1000);
}

function isSameBoot(saved, current, tolerance = BOOT_TOLERANCE_SEC) {
  if (saved == null || current == null) return false;
  const left = Number(saved);
  const right = Number(current);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return Math.abs(left - right) <= tolerance;
}

function prefsError(message) {
  return new PanelError(message, 'AUTOSTART', 400);
}

function normalizePrefs(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  let enabled = true;
  if (source.enabled != null) {
    if (typeof source.enabled === 'boolean') enabled = source.enabled;
    else if (source.enabled === 'true' || source.enabled === 1 || source.enabled === '1') enabled = true;
    else if (source.enabled === 'false' || source.enabled === 0 || source.enabled === '0') enabled = false;
    else throw prefsError('自動啟動開關不合法。');
  }
  let delaySec = DEFAULT_DELAY_SEC;
  if (source.delaySec != null && source.delaySec !== '') {
    delaySec = typeof source.delaySec === 'number' ? source.delaySec : Number(String(source.delaySec).trim());
    if (!Number.isInteger(delaySec) || delaySec < 0 || delaySec > 180) {
      throw prefsError('延遲必須是 0 到 180 秒的整數。');
    }
  }
  let crashRestartEnabled = true;
  if (source.crashRestartEnabled != null) {
    if (typeof source.crashRestartEnabled === 'boolean') crashRestartEnabled = source.crashRestartEnabled;
    else if (source.crashRestartEnabled === 'true' || source.crashRestartEnabled === 1 || source.crashRestartEnabled === '1') crashRestartEnabled = true;
    else if (source.crashRestartEnabled === 'false' || source.crashRestartEnabled === 0 || source.crashRestartEnabled === '0') crashRestartEnabled = false;
    else throw prefsError('異常停止自動重啟開關不合法。');
  }
  return { enabled, delaySec, crashRestartEnabled };
}

function createAutoStart({
  paths,
  launch,
  audit,
  bootKey = systemBootKey,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => new Date(),
  quiet = false,
}) {
  const file = path.join(paths.dataDir, 'autostart.json');

  async function readRaw() {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) return {};
      throw err;
    }
  }

  async function load() {
    const raw = await readRaw();
    const prefs = normalizePrefs(raw);
    return {
      ...prefs,
      lastBootKey: Number.isFinite(Number(raw.lastBootKey)) ? Number(raw.lastBootKey) : null,
      lastResult: raw.lastResult && typeof raw.lastResult === 'object' ? raw.lastResult : null,
    };
  }

  async function write(state) {
    await atomicWrite(file, `${JSON.stringify(state, null, 2)}\n`);
    return state;
  }

  async function savePrefs(input) {
    const current = await load();
    const prefs = normalizePrefs({ ...current, ...input });
    return write({ ...current, ...prefs });
  }

  function log(line) {
    if (!quiet) console.log(line);
  }

  async function auditResult(ok, detail) {
    if (!audit) return;
    try {
      await audit.write({
        user: 'system',
        ip: 'local',
        action: 'server.autostart',
        ok,
        detail,
      });
    } catch (err) {
      if (!quiet) console.error(`稽核寫入失敗：${err.message}`);
    }
  }

  async function runOnce() {
    const boot = bootKey();
    const state = await load();
    if (isSameBoot(state.lastBootKey, boot)) {
      log('本次開機已經處理過自動啟動，略過。');
      return { ran: false, reason: 'same-boot', autostart: state };
    }
    const claimed = {
      ...state,
      lastBootKey: boot,
      lastResult: {
        at: now().toISOString(),
        ok: true,
        skipped: true,
        code: 'PENDING',
        message: state.enabled ? `將於 ${state.delaySec} 秒後自動啟動。` : '自動啟動已關閉。',
      },
    };
    await write(claimed);
    if (!state.enabled) {
      log('自動啟動已關閉。');
      await auditResult(true, { skipped: true, code: 'DISABLED' });
      return { ran: false, reason: 'disabled', autostart: claimed };
    }
    log(`將於 ${state.delaySec} 秒後自動啟動 srcds。`);
    if (state.delaySec > 0) await wait(state.delaySec * 1000);
    const fresh = await load();
    if (!fresh.enabled) {
      const skipped = {
        ...fresh,
        lastBootKey: boot,
        lastResult: {
          at: now().toISOString(),
          ok: true,
          skipped: true,
          code: 'DISABLED',
          message: '等待期間已關閉自動啟動。',
        },
      };
      await write(skipped);
      await auditResult(true, { skipped: true, code: 'DISABLED' });
      log(skipped.lastResult.message);
      return { ran: false, reason: 'disabled', autostart: skipped };
    }
    try {
      const settings = await launch.load();
      const started = await launch.start(settings);
      const done = {
        ...fresh,
        lastBootKey: boot,
        lastResult: {
          at: now().toISOString(),
          ok: true,
          skipped: false,
          code: 'STARTED',
          message: started.portOpen ? '已自動啟動，連接埠已在聽。' : '已自動啟動 srcds。',
        },
      };
      await write(done);
      await auditResult(true, { args: redactLaunchArgs(started.args), portOpen: started.portOpen, pid: started.pid });
      log(done.lastResult.message);
      return { ran: true, ok: true, autostart: done };
    } catch (err) {
      const skipped = err.code === 'ALREADY_RUNNING';
      const done = {
        ...fresh,
        lastBootKey: boot,
        lastResult: {
          at: now().toISOString(),
          ok: skipped,
          skipped,
          code: err.code || 'START',
          message: err.message || '自動啟動失敗。',
        },
      };
      await write(done);
      await auditResult(skipped, { code: done.lastResult.code, skipped });
      log(done.lastResult.message);
      return { ran: true, ok: skipped, autostart: done };
    }
  }

  return { load, savePrefs, runOnce, file };
}

module.exports = {
  BOOT_TOLERANCE_SEC,
  DEFAULT_DELAY_SEC,
  systemBootKey,
  isSameBoot,
  createAutoStart,
};
