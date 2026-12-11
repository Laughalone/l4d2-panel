'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const FEED_REL_PATH = path.join('addons', 'sourcemod', 'logs', 'l4d2_panel_feed.jsonl');
const ALLOWED_TYPES = new Set(['chat', 'join', 'leave', 'map', 'boss', 'tank', 'witch', 'combat', 'system']);
const MAX_TAIL_BYTES = 64 * 1024;
const MAX_ITEMS = 80;
const DEFAULT_LIMIT = 50;
const SENSITIVE_RE = /\b(rcon_password|sv_password)\b/i;

function sanitizeField(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function parseFeedLine(line) {
  const trimmed = typeof line === 'string' ? line.trim() : '';
  if (!trimmed || !trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const type = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  if (!ALLOWED_TYPES.has(type)) return null;
  const text = sanitizeField(obj.text, 240);
  if (!text || SENSITIVE_RE.test(text)) return null;
  const actor = sanitizeField(obj.actor, 64);
  const tsNum = Number(obj.ts);
  const ts = Number.isFinite(tsNum) && tsNum > 0
    ? (tsNum > 1e12 ? Math.floor(tsNum / 1000) : Math.floor(tsNum))
    : null;
  return { ts, type, actor, text };
}

async function readTailUtf8(filePath, maxBytes = MAX_TAIL_BYTES) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const stat = await fh.stat();
    const size = stat.size;
    if (size <= 0) return { text: '', stat };
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, start);
    let text = buf.toString('utf8');
    // If we started mid-file, drop the first potentially truncated line.
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return { text, stat };
  } finally {
    await fh.close();
  }
}

function createPublicFeed({ gameDir, feedPath, now = Date.now } = {}) {
  const targetPath = feedPath || (gameDir ? path.join(gameDir, FEED_REL_PATH) : '');
  let cachedSig = '';
  let cachedItems = [];
  let cachedAvailable = false;
  let cachedUpdatedAt = null;

  async function refresh() {
    if (!targetPath) {
      cachedAvailable = false;
      cachedItems = [];
      return;
    }
    let stat;
    try {
      stat = await fsp.stat(targetPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        cachedAvailable = false;
        cachedSig = '';
        cachedItems = [];
        cachedUpdatedAt = null;
        return;
      }
      throw err;
    }
    if (!stat.isFile()) {
      cachedAvailable = false;
      cachedItems = [];
      return;
    }
    const sig = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
    if (sig === cachedSig && cachedAvailable) {
      return;
    }
    const { text } = await readTailUtf8(targetPath, MAX_TAIL_BYTES);
    const parsed = [];
    for (const line of text.split(/\r?\n/)) {
      const item = parseFeedLine(line);
      if (item) parsed.push(item);
    }
    cachedItems = parsed.slice(-MAX_ITEMS);
    cachedSig = sig;
    cachedAvailable = true;
    cachedUpdatedAt = new Date(stat.mtimeMs || now()).toISOString();
  }

  async function getPublic({ limit = DEFAULT_LIMIT, type = '' } = {}) {
    await refresh();
    const safeLimit = Math.max(1, Math.min(MAX_ITEMS, Number(limit) || DEFAULT_LIMIT));
    const filterType = typeof type === 'string' ? type.trim().toLowerCase() : '';
    let list = cachedItems;
    if (filterType && ALLOWED_TYPES.has(filterType)) {
      list = list.filter((it) => it.type === filterType);
    }
    return {
      ok: true,
      available: cachedAvailable,
      items: list.slice(-safeLimit),
      updatedAt: cachedUpdatedAt,
    };
  }

  return { getPublic, targetPath };
}


const FEED_PLUGIN_BASE = 'l4d2_panel_feed';
const FEED_PLUGIN_SMX = `${FEED_PLUGIN_BASE}.smx`;
const FEED_PLUGIN_SP = `${FEED_PLUGIN_BASE}.sp`;
const FEED_PLUGIN_SOURCE_URL = 'https://github.com/Laughalone/l4d2-panel/blob/main/extras/sourcemod/l4d2_panel_feed.sp';
const BUNDLED_FEED_SP_PATH = path.join(__dirname, '..', 'extras', 'sourcemod', FEED_PLUGIN_SP);

async function isRegularFile(p) {
  try {
    const st = await fsp.lstat(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

async function readPluginVersion(filePath) {
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    const m = text.match(/#define\s+PLUGIN_VERSION\s+"([^"]+)"/);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

async function getFeedPluginState({ gameDir } = {}) {
  const bundledVersion = await readPluginVersion(BUNDLED_FEED_SP_PATH);
  if (!gameDir) {
    return {
      installed: false,
      enabled: false,
      disabled: false,
      hasSource: false,
      status: 'missing',
      installedVersion: null,
      bundledVersion,
      outdated: false,
      sourceUrl: FEED_PLUGIN_SOURCE_URL,
    };
  }
  const enabledPath = path.join(gameDir, 'addons', 'sourcemod', 'plugins', FEED_PLUGIN_SMX);
  const disabledPath = path.join(gameDir, 'addons', 'sourcemod', 'plugins', 'disabled', FEED_PLUGIN_SMX);
  const sourcePath = path.join(gameDir, 'addons', 'sourcemod', 'scripting', FEED_PLUGIN_SP);
  const [enabled, disabled, hasSource, installedVersion] = await Promise.all([
    isRegularFile(enabledPath),
    isRegularFile(disabledPath),
    isRegularFile(sourcePath),
    readPluginVersion(sourcePath),
  ]);
  const installed = enabled || disabled;
  const status = enabled ? 'enabled' : (disabled ? 'disabled' : 'missing');
  const outdated = Boolean(installed && bundledVersion && installedVersion !== bundledVersion);
  return {
    installed,
    enabled,
    disabled,
    hasSource,
    status,
    installedVersion,
    bundledVersion,
    outdated,
    sourceUrl: FEED_PLUGIN_SOURCE_URL,
  };
}


const FEED_WAKE_TYPES = new Set(['join', 'leave', 'map', 'system']);

function createFeedWatcher({ gameDir, feedPath, onStatusEvent, fsImpl = fs } = {}) {
  const targetPath = feedPath || (gameDir ? path.join(gameDir, FEED_REL_PATH) : '');
  let watcher = null;
  let lastSize = 0;
  let reading = false;
  let pendingRead = false;

  async function initSize() {
    if (!targetPath) return;
    try {
      const st = await fsp.stat(targetPath);
      if (st.isFile()) lastSize = st.size;
    } catch {
      lastSize = 0;
    }
  }

  async function handleFileEvent() {
    if (!targetPath || !onStatusEvent) return;
    if (reading) {
      pendingRead = true;
      return;
    }
    reading = true;
    try {
      do {
        pendingRead = false;
        let st;
        try {
          st = await fsp.stat(targetPath);
        } catch {
          lastSize = 0;
          continue;
        }
        if (!st.isFile() || st.size === lastSize) continue;
        let text = '';
        if (st.size > lastSize && (st.size - lastSize) <= MAX_TAIL_BYTES) {
          const fh = await fsp.open(targetPath, 'r');
          try {
            const len = st.size - lastSize;
            const buf = Buffer.alloc(len);
            await fh.read(buf, 0, len, lastSize);
            text = buf.toString('utf8');
          } finally {
            await fh.close();
          }
        } else {
          const tail = await readTailUtf8(targetPath, MAX_TAIL_BYTES);
          text = tail.text;
        }
        lastSize = st.size;
        const matched = [];
        for (const line of text.split(/\r?\n/)) {
          const item = parseFeedLine(line);
          if (item && FEED_WAKE_TYPES.has(item.type)) matched.push(item);
        }
        if (matched.length > 0) {
          onStatusEvent(matched);
        }
      } while (pendingRead);
    } catch {
      // Ignore transient read errors during log rotation/write
    } finally {
      reading = false;
    }
  }

  function start() {
    if (watcher || !targetPath) return;
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    initSize().catch(() => {});
    try {
      watcher = fsImpl.watch(dir, { persistent: false }, (_eventType, filename) => {
        if (!filename || String(filename) === base) {
          handleFileEvent().catch(() => {});
        }
      });
      if (watcher && typeof watcher.on === 'function') {
        watcher.on('error', () => {
          stop();
        });
      }
    } catch {
      watcher = null;
    }
  }

  function stop() {
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
    }
  }

  return { start, stop, handleFileEvent, targetPath };
}

module.exports = {
  FEED_REL_PATH,
  FEED_PLUGIN_BASE,
  FEED_PLUGIN_SMX,
  FEED_PLUGIN_SP,
  FEED_PLUGIN_SOURCE_URL,
  BUNDLED_FEED_SP_PATH,
  ALLOWED_TYPES,
  parseFeedLine,
  FEED_WAKE_TYPES,
  createPublicFeed,
  createFeedWatcher,
  getFeedPluginState,
};
