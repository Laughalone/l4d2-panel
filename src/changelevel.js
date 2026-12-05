'use strict';

const { PanelError } = require('./errors');

const PROBE_CMD = 'sm cmds l4d2_changelevel';
const PLUGIN_CMD = 'sm_changelevel';
const NATIVE_CMD = 'changelevel';
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const FALLBACK_WARNING = 'l4d2_changelevel 插件未載入，改用原生 changelevel（可能造成記憶體洩漏）。';

function parseSmChangelevelAvailable(output) {
  const text = String(output || '');
  if (!text.trim()) return false;
  if (/no commands found/i.test(text)) return false;
  return /^\s*sm_changelevel\b/im.test(text);
}

function isMapNotFound(output) {
  return /unable to find map/i.test(String(output || ''));
}

function isUnknownCommand(output) {
  return /unknown command/i.test(String(output || ''));
}

function mapNotFoundError(map) {
  return new PanelError(`找不到地圖「${map}」。`, 'MAP_NOT_FOUND', 400);
}

function createChangelevelService({ rcon, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() }) {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
  let cache = null;
  let inflight = null;

  function status() {
    if (!cache) {
      return {
        method: null,
        available: null,
        checkedAt: null,
        stale: true,
        warning: null,
      };
    }
    const stale = now() - cache.checkedAt >= ttl;
    return {
      method: cache.available ? PLUGIN_CMD : NATIVE_CMD,
      available: cache.available,
      checkedAt: new Date(cache.checkedAt).toISOString(),
      stale,
      warning: cache.available ? null : FALLBACK_WARNING,
    };
  }

  async function probe({ force = false } = {}) {
    if (!force && cache && now() - cache.checkedAt < ttl) return cache.available;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const output = await rcon.exec(PROBE_CMD);
        const available = parseSmChangelevelAvailable(output);
        cache = { available, checkedAt: now() };
        return available;
      } catch (err) {
        if (cache) return cache.available;
        throw err;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  async function resolveAvailable({ force = false } = {}) {
    try {
      return await probe({ force });
    } catch {
      return null;
    }
  }

  async function runNative(map) {
    const command = `${NATIVE_CMD} ${map}`;
    const output = await rcon.exec(command);
    if (isMapNotFound(output)) throw mapNotFoundError(map);
    return {
      method: NATIVE_CMD,
      command,
      output,
      warning: FALLBACK_WARNING,
    };
  }

  async function change(map) {
    let available = await resolveAvailable();
    if (available === false) return runNative(map);

    const command = `${PLUGIN_CMD} ${map}`;
    let output;
    try {
      output = await rcon.exec(command);
    } catch (err) {
      available = await resolveAvailable({ force: true });
      if (available === false) return runNative(map);
      throw err;
    }

    if (isMapNotFound(output)) throw mapNotFoundError(map);

    if (isUnknownCommand(output)) {
      cache = { available: false, checkedAt: now() };
      return runNative(map);
    }

    cache = { available: true, checkedAt: cache ? cache.checkedAt : now() };
    return {
      method: PLUGIN_CMD,
      command,
      output,
      warning: null,
    };
  }

  return { probe, change, status };
}

module.exports = {
  PROBE_CMD,
  PLUGIN_CMD,
  NATIVE_CMD,
  DEFAULT_TTL_MS,
  FALLBACK_WARNING,
  parseSmChangelevelAvailable,
  isMapNotFound,
  isUnknownCommand,
  createChangelevelService,
};
