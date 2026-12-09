'use strict';

const { parseStatus } = require('./status-parse');

const DEFAULT_POLL_INTERVAL_MS = 15 * 1000;
const DEFAULT_IDLE_AFTER_MS = 90 * 1000;
const DEFAULT_FORCED_MIN_INTERVAL_MS = 2 * 1000;
const DEFAULT_RATE_LIMIT_MAX = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const DEFAULT_RATE_LIMIT_MAX_ENTRIES = 10000;

function isBotPlayer(player) {
  return String(player?.uniqueid || '').trim().toUpperCase() === 'BOT';
}

function resolvePlayerGeo(player, geoMap) {
  if (!geoMap || !player || isBotPlayer(player)) return null;
  const adr = typeof player.adr === 'string' ? player.adr.trim() : '';
  return adr ? (geoMap.get(adr) || null) : null;
}

function buildPublicPlayer(player, geoMap) {
  const geo = resolvePlayerGeo(player, geoMap);
  return {
    name: typeof player?.name === 'string' ? player.name : '',
    countryCode: geo?.countryCode || '',
    countryName: geo?.countryName || '',
    ping: player?.ping == null ? '' : String(player.ping),
    connected: player?.connected == null ? '' : String(player.connected),
  };
}

function buildOnlinePayload(parsed, updatedAt, geoMap = null) {
  const playersList = Array.isArray(parsed?.players) ? parsed.players : [];
  const humans = typeof parsed?.humans === 'number' && Number.isFinite(parsed.humans)
    ? parsed.humans
    : null;
  const maxPlayers = typeof parsed?.maxPlayers === 'number' && Number.isFinite(parsed.maxPlayers)
    ? parsed.maxPlayers
    : null;
  return {
    ok: true,
    online: true,
    hostname: typeof parsed?.hostname === 'string' ? parsed.hostname : '',
    map: typeof parsed?.map === 'string' ? parsed.map : '',
    players: humans,
    maxPlayers,
    list: playersList.filter((player) => !isBotPlayer(player)).map((player) => buildPublicPlayer(player, geoMap)),
    updatedAt,
  };
}

function buildOfflinePayload(updatedAt) {
  return {
    ok: true,
    online: false,
    hostname: '',
    map: '',
    players: null,
    maxPlayers: null,
    list: [],
    updatedAt,
  };
}

function buildCheckingPayload() {
  return {
    ok: true,
    online: null,
    hostname: '',
    map: '',
    players: null,
    maxPlayers: null,
    list: [],
    updatedAt: null,
  };
}

function buildAdminOnlinePayload(parsed, updatedAt, geoMap = null) {
  const playersList = Array.isArray(parsed?.players) ? parsed.players : [];
  return {
    ok: true,
    online: true,
    hostname: typeof parsed?.hostname === 'string' ? parsed.hostname : '',
    map: typeof parsed?.map === 'string' ? parsed.map : '',
    playersLine: typeof parsed?.playersLine === 'string' ? parsed.playersLine : '',
    humans: typeof parsed?.humans === 'number' && Number.isFinite(parsed.humans) ? parsed.humans : null,
    bots: typeof parsed?.bots === 'number' && Number.isFinite(parsed.bots) ? parsed.bots : null,
    maxPlayers: typeof parsed?.maxPlayers === 'number' && Number.isFinite(parsed.maxPlayers) ? parsed.maxPlayers : null,
    players: playersList.map((player) => {
      const geo = resolvePlayerGeo(player, geoMap);
      return {
        userid: Number.isInteger(player.userid) ? player.userid : null,
        name: player.name,
        countryCode: geo?.countryCode || '',
        countryName: geo?.countryName || '',
        uniqueid: player.uniqueid,
        connected: player.connected,
        ping: player.ping,
        loss: player.loss,
        state: player.state,
        rate: player.rate,
        adr: player.adr,
      };
    }),
    raw: typeof parsed?.raw === 'string' ? parsed.raw : '',
    updatedAt,
  };
}

function buildAdminOfflinePayload(errorMessage, updatedAt) {
  return {
    ok: true,
    online: false,
    error: typeof errorMessage === 'string' && errorMessage ? errorMessage : '無法連線至 RCON。',
    raw: '',
    hostname: '',
    map: '',
    playersLine: '',
    humans: null,
    bots: null,
    maxPlayers: null,
    players: [],
    updatedAt,
  };
}

function buildAdminCheckingPayload() {
  return {
    ok: true,
    online: null,
    checking: true,
    hostname: '',
    map: '',
    playersLine: '',
    humans: null,
    bots: null,
    maxPlayers: null,
    players: [],
    raw: '',
    updatedAt: null,
  };
}

function clonePublicPayload(snapshot, nextUpdateAt, serverNow) {
  return {
    ok: true,
    online: snapshot.online,
    hostname: snapshot.hostname,
    map: snapshot.map,
    players: snapshot.players,
    maxPlayers: snapshot.maxPlayers,
    list: snapshot.list.map((item) => ({
      name: item.name,
      countryCode: item.countryCode || '',
      countryName: item.countryName || '',
      ping: item.ping,
      connected: item.connected,
    })),
    updatedAt: snapshot.updatedAt,
    nextUpdateAt,
    serverNow,
  };
}

function cloneAdminPayload(snapshot, nextUpdateAt, serverNow) {
  const out = {
    ok: true,
    online: snapshot.online,
    hostname: snapshot.hostname,
    map: snapshot.map,
    playersLine: snapshot.playersLine,
    humans: snapshot.humans,
    bots: snapshot.bots,
    maxPlayers: snapshot.maxPlayers,
    players: snapshot.players.map((player) => ({ ...player })),
    raw: snapshot.raw,
    updatedAt: snapshot.updatedAt,
    nextUpdateAt,
    serverNow,
  };
  if (snapshot.checking) out.checking = true;
  if (snapshot.error !== undefined) out.error = snapshot.error;
  return out;
}

function createPublicStatusService({
  rcon,
  geoip = null,
  feedWatcher = null,
  intervalMs = DEFAULT_POLL_INTERVAL_MS,
  idleAfterMs = DEFAULT_IDLE_AFTER_MS,
  minForcedIntervalMs = DEFAULT_FORCED_MIN_INTERVAL_MS,
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
}) {
  let publicSnapshot = buildCheckingPayload();
  let adminSnapshot = buildAdminCheckingPayload();
  let nextUpdateAt = null;
  let lastForcedAt = null;
  let lastViewedAt = null;
  let inflight = null;
  let timer = null;
  let activityTimer = null;
  let started = false;

  function clearScheduled() {
    if (timer) {
      clearTimeoutImpl(timer);
      timer = null;
    }
  }

  function clearActivityTimer() {
    if (activityTimer) {
      clearTimeoutImpl(activityTimer);
      activityTimer = null;
    }
  }

  function shouldKeepPolling(referenceTime) {
    if (idleAfterMs <= 0) return true;
    return lastViewedAt !== null && (referenceTime - lastViewedAt) < idleAfterMs;
  }

  function notifyActivity({ debounceMs = 600 } = {}) {
    if (!started) return;
    clearActivityTimer();
    if (debounceMs <= 0) {
      if (!inflight) poll().catch(() => {});
      return;
    }
    activityTimer = setTimeoutImpl(() => {
      activityTimer = null;
      if (started && !inflight) poll().catch(() => {});
    }, debounceMs);
    if (activityTimer && typeof activityTimer.unref === 'function') activityTimer.unref();
  }

  function scheduleNext(baseTime) {
    clearScheduled();
    if (!started || !shouldKeepPolling(baseTime)) {
      nextUpdateAt = null;
      return;
    }
    nextUpdateAt = baseTime + intervalMs;
    timer = setTimeoutImpl(() => {
      timer = null;
      if (started) poll().catch(() => {});
    }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function touchViewer() {
    const current = now();
    lastViewedAt = current;
    if (started && !timer && !inflight) {
      const stale = publicSnapshot.updatedAt === null || (current - publicSnapshot.updatedAt) >= intervalMs;
      if (stale) {
        poll().catch(() => {});
      } else {
        scheduleNext(current);
      }
    }
    return current;
  }

  function get() {
    const current = touchViewer();
    return clonePublicPayload(publicSnapshot, nextUpdateAt, current);
  }

  function getAdmin() {
    const current = touchViewer();
    return cloneAdminPayload(adminSnapshot, nextUpdateAt, current);
  }

  function poll() {
    if (inflight) return inflight;
    clearScheduled();
    inflight = (async () => {
      let finishedAt;
      try {
        const raw = await rcon.exec('status');
        const parsed = parseStatus(raw);
        let geoMap = null;
        if (geoip && typeof geoip.enrichPlayers === 'function') {
          try {
            geoMap = await geoip.enrichPlayers(parsed.players);
          } catch {
            geoMap = null;
          }
        }
        finishedAt = now();
        publicSnapshot = buildOnlinePayload(parsed, finishedAt, geoMap);
        adminSnapshot = buildAdminOnlinePayload(parsed, finishedAt, geoMap);
      } catch (err) {
        finishedAt = now();
        publicSnapshot = buildOfflinePayload(finishedAt);
        adminSnapshot = buildAdminOfflinePayload(err?.message || '無法連線至 RCON。', finishedAt);
      } finally {
        inflight = null;
      }
      scheduleNext(finishedAt);
      return clonePublicPayload(publicSnapshot, nextUpdateAt, finishedAt);
    })();
    return inflight;
  }

  async function forceRefresh() {
    if (inflight) {
      await inflight;
      const doneAt = now();
      if (lastForcedAt === null || doneAt > lastForcedAt) lastForcedAt = doneAt;
      return { ...getAdmin(), refreshed: true };
    }
    const current = now();
    if (lastForcedAt !== null && (current - lastForcedAt) < minForcedIntervalMs) {
      return { ...getAdmin(), refreshed: false };
    }
    lastForcedAt = current;
    await poll();
    const doneAt = now();
    if (doneAt > lastForcedAt) lastForcedAt = doneAt;
    return { ...getAdmin(), refreshed: true };
  }

  function start() {
    if (started) return;
    started = true;
    if (feedWatcher && typeof feedWatcher.start === 'function') {
      feedWatcher.start();
    }
    poll().catch(() => {});
  }

  function stop() {
    started = false;
    clearScheduled();
    clearActivityTimer();
    if (feedWatcher && typeof feedWatcher.stop === 'function') {
      feedWatcher.stop();
    }
    nextUpdateAt = null;
  }

  return { get, getAdmin, poll, forceRefresh, notifyActivity, start, stop };
}

function createPublicRateLimiter({
  maxRequests = DEFAULT_RATE_LIMIT_MAX,
  windowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
  maxEntries = DEFAULT_RATE_LIMIT_MAX_ENTRIES,
  now = () => Date.now(),
} = {}) {
  const buckets = new Map();
  let lastCleanupAt = now();

  function cleanup(current) {
    for (const [key, entry] of buckets) {
      if (current - entry.start >= windowMs) buckets.delete(key);
    }
    lastCleanupAt = current;
  }

  function check(key) {
    const id = String(key || 'unknown');
    const current = now();
    if (current - lastCleanupAt >= windowMs || buckets.size >= maxEntries) {
      cleanup(current);
    }
    const existing = buckets.get(id);
    if (!existing || current - existing.start >= windowMs) {
      if (buckets.size >= maxEntries) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      buckets.set(id, { count: 1, start: current });
      return { allowed: true, remaining: Math.max(0, maxRequests - 1), retryAfterMs: 0 };
    }
    if (existing.count >= maxRequests) {
      const retryAfterMs = Math.max(1000, windowMs - (current - existing.start));
      return { allowed: false, remaining: 0, retryAfterMs };
    }
    existing.count += 1;
    return { allowed: true, remaining: Math.max(0, maxRequests - existing.count), retryAfterMs: 0 };
  }

  return { check };
}

module.exports = {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_FORCED_MIN_INTERVAL_MS,
  DEFAULT_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  buildOnlinePayload,
  buildOfflinePayload,
  buildCheckingPayload,
  buildAdminOnlinePayload,
  buildAdminOfflinePayload,
  buildAdminCheckingPayload,
  createPublicStatusService,
  createPublicRateLimiter,
};
