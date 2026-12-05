'use strict';

const { PanelError } = require('./errors');

const PROBE_CMD = 'sm cmds l4d2_changelevel';
const PLUGINS_LIST_CMD = 'sm plugins list';
const PLUGIN_CMD = 'sm_changelevel';
const NATIVE_CMD = 'changelevel';
const DEFAULT_TTL_MS = 10 * 60 * 1000;

const CHANGELEVEL_PLUGIN_URL = 'https://forums.alliedmods.net/showthread.php?p=2669850';
const FIX_PLUGIN_URL = 'https://github.com/Target5150/MoYu_Server_Stupid_Plugins';
const CHANGELEVEL_MISSING_WARNING = '未安裝 l4d2_changelevel，已改用原生 changelevel。建議安裝以避免換圖造成記憶體洩漏等問題。';
const FIX_MISSING_NOTE = '建議安裝 l4d2_fix_changelevel（需 left4dhooks）。這個插件可在原生 changelevel 或其他強制換圖時重置導演狀態，並把不完整的地圖名稱補齊。';
const BOTH_OK_NOTE = '已載入 l4d2_changelevel 與 l4d2_fix_changelevel。';
const FALLBACK_WARNING = CHANGELEVEL_MISSING_WARNING;

function parseSmChangelevelAvailable(output) {
  const text = String(output || '');
  if (!text.trim()) return false;
  if (/no commands found/i.test(text)) return false;
  return /^\s*sm_changelevel\b/im.test(text);
}

function parsePluginsList(output) {
  let changelevel = false;
  let fixChangelevel = false;
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = line.match(/^\s*\d+\s+(?:(<Disabled>)\s+)?(?:"([^"]+)"|([A-Za-z0-9._-]+))/i);
    if (!match) continue;
    if (match[1]) continue;
    const title = match[2] || match[3] || '';
    const normalized = title.replace(/\.smx$/i, '');
    if (/^l4d2_changelevel$/i.test(normalized)) changelevel = true;
    if (/^l4d2_fix_changelevel$/i.test(normalized) || /fix\s*changelevel/i.test(title)) {
      fixChangelevel = true;
    }
  }
  return { changelevel, fixChangelevel };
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

function buildChangelevelNotes({ changelevel, fixChangelevel } = {}) {
  const notes = [];
  if (changelevel === true && fixChangelevel === true) {
    notes.push({ level: 'ok', text: BOTH_OK_NOTE });
    return notes;
  }
  if (changelevel === false) {
    notes.push({
      level: 'warn',
      text: CHANGELEVEL_MISSING_WARNING,
      href: CHANGELEVEL_PLUGIN_URL,
      linkLabel: 'l4d2_changelevel 下載頁',
    });
  }
  if (fixChangelevel === false) {
    notes.push({
      level: 'info',
      text: FIX_MISSING_NOTE,
      href: FIX_PLUGIN_URL,
      linkLabel: 'l4d2_fix_changelevel（GitHub）',
    });
  }
  return notes;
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
        fixAvailable: null,
        checkedAt: null,
        stale: true,
        warning: null,
        notes: [],
      };
    }
    const stale = now() - cache.checkedAt >= ttl;
    const notes = buildChangelevelNotes(cache);
    return {
      method: cache.changelevel ? PLUGIN_CMD : NATIVE_CMD,
      available: cache.changelevel,
      fixAvailable: cache.fixChangelevel,
      checkedAt: new Date(cache.checkedAt).toISOString(),
      stale,
      warning: cache.changelevel ? null : CHANGELEVEL_MISSING_WARNING,
      notes,
    };
  }

  function remember(partial) {
    cache = {
      changelevel: partial.changelevel,
      fixChangelevel: partial.fixChangelevel,
      checkedAt: Object.prototype.hasOwnProperty.call(partial, 'checkedAt')
        ? partial.checkedAt
        : now(),
    };
    return cache;
  }

  async function probeOnce() {
    let changelevel = false;
    let fixChangelevel = false;
    let listed = false;

    try {
      const listOutput = await rcon.exec(PLUGINS_LIST_CMD);
      const parsed = parsePluginsList(listOutput);
      changelevel = parsed.changelevel;
      fixChangelevel = parsed.fixChangelevel;
      listed = true;
    } catch {
      if (cache && cache.fixChangelevel != null) fixChangelevel = cache.fixChangelevel;
      else fixChangelevel = null;
    }

    if (!changelevel) {
      try {
        const cmdsOutput = await rcon.exec(PROBE_CMD);
        changelevel = parseSmChangelevelAvailable(cmdsOutput);
      } catch (err) {
        if (!listed) {
          if (cache) return cache;
          throw err;
        }
      }
    }

    return remember({ changelevel, fixChangelevel });
  }

  async function probe({ force = false } = {}) {
    if (!force && cache && now() - cache.checkedAt < ttl) return cache.changelevel;
    if (inflight) return inflight.then((entry) => entry.changelevel);
    inflight = probeOnce();
    try {
      const entry = await inflight;
      return entry.changelevel;
    } finally {
      inflight = null;
    }
  }

  async function resolveAvailable({ force = false } = {}) {
    try {
      return await probe({ force });
    } catch {
      return null;
    }
  }

  function payload(method, command, output) {
    const snap = status();
    return {
      method,
      command,
      output,
      warning: snap.warning,
      notes: snap.notes,
      fixAvailable: snap.fixAvailable,
    };
  }

  async function runNative(map) {
    const command = `${NATIVE_CMD} ${map}`;
    const output = await rcon.exec(command);
    if (isMapNotFound(output)) throw mapNotFoundError(map);
    if (!cache) remember({ changelevel: false, fixChangelevel: null });
    else if (cache.changelevel) remember({ ...cache, changelevel: false, checkedAt: cache.checkedAt });
    return payload(NATIVE_CMD, command, output);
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
      await resolveAvailable({ force: true });
      if (cache) remember({ ...cache, changelevel: false, checkedAt: now() });
      else remember({ changelevel: false, fixChangelevel: null });
      return runNative(map);
    }

    if (cache) remember({ ...cache, changelevel: true, checkedAt: cache.checkedAt });
    else remember({ changelevel: true, fixChangelevel: null });
    return payload(PLUGIN_CMD, command, output);
  }

  return { probe, change, status };
}

module.exports = {
  PROBE_CMD,
  PLUGINS_LIST_CMD,
  PLUGIN_CMD,
  NATIVE_CMD,
  DEFAULT_TTL_MS,
  FALLBACK_WARNING,
  CHANGELEVEL_MISSING_WARNING,
  FIX_MISSING_NOTE,
  BOTH_OK_NOTE,
  CHANGELEVEL_PLUGIN_URL,
  FIX_PLUGIN_URL,
  parseSmChangelevelAvailable,
  parsePluginsList,
  isMapNotFound,
  isUnknownCommand,
  buildChangelevelNotes,
  createChangelevelService,
};
