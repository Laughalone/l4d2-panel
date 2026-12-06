'use strict';

const DEFAULT_TTL_MS = 3 * 60 * 1000;

function normalizeLockKey(gameRel) {
  return String(gameRel || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
    .toLowerCase();
}

function createEditLockStore({ ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
  const byFile = new Map();

  function prune(nowMs = now()) {
    for (const [key, sessions] of byFile.entries()) {
      for (const [sid, entry] of sessions.entries()) {
        if (!entry || entry.expiresAt <= nowMs) {
          sessions.delete(sid);
        }
      }
      if (sessions.size === 0) {
        byFile.delete(key);
      }
    }
  }

  function formatOthers(sessions, currentSessionId) {
    if (!sessions || sessions.size === 0) return [];
    const out = [];
    for (const entry of sessions.values()) {
      if (currentSessionId && entry.sessionId === currentSessionId) continue;
      out.push({
        username: entry.username,
        role: entry.role,
        surface: entry.surface,
        acquiredAt: entry.acquiredAt,
        updatedAt: entry.updatedAt,
      });
    }
    out.sort((a, b) => a.acquiredAt - b.acquiredAt);
    return out;
  }

  function touch({ gameRel, username, role = 'owner', sessionId, surface = 'files' }) {
    const key = normalizeLockKey(gameRel);
    if (!key) return [];
    const nowMs = now();
    prune(nowMs);
    const sid = String(sessionId || username || '');
    if (!sid) return [];
    let sessions = byFile.get(key);
    if (!sessions) {
      sessions = new Map();
      byFile.set(key, sessions);
    }
    const existing = sessions.get(sid);
    sessions.set(sid, {
      gameRel: String(gameRel).replace(/\\/g, '/').replace(/^\/+/, '').trim(),
      username: String(username || 'unknown'),
      role: String(role || 'owner'),
      sessionId: sid,
      surface: String(surface || 'files'),
      acquiredAt: existing ? existing.acquiredAt : nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + ttlMs,
    });
    return formatOthers(sessions, sid);
  }

  function listOthers({ gameRel, sessionId }) {
    const key = normalizeLockKey(gameRel);
    if (!key) return [];
    prune(now());
    const sessions = byFile.get(key);
    return formatOthers(sessions, String(sessionId || ''));
  }

  function release({ gameRel = '', sessionId }) {
    const sid = String(sessionId || '');
    if (!sid) return 0;
    let removed = 0;
    if (gameRel) {
      const key = normalizeLockKey(gameRel);
      const sessions = byFile.get(key);
      if (sessions && sessions.delete(sid)) {
        removed += 1;
        if (sessions.size === 0) byFile.delete(key);
      }
      return removed;
    }
    for (const [key, sessions] of byFile.entries()) {
      if (sessions.delete(sid)) {
        removed += 1;
        if (sessions.size === 0) byFile.delete(key);
      }
    }
    return removed;
  }

  return {
    touch,
    listOthers,
    release,
    prune,
  };
}

module.exports = {
  createEditLockStore,
  normalizeLockKey,
  DEFAULT_TTL_MS,
};
