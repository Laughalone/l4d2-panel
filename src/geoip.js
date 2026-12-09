'use strict';

const fs = require('fs');
const path = require('path');
const { openMmdbCountryReader } = require('./mmdb-country');

const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_NEGATIVE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_FLAG_TIMEOUT_MS = 4000;
const MAX_CACHE_ENTRIES = 2000;
const MAX_FLAG_BYTES = 64 * 1024;

const ZH_COUNTRY_OVERRIDES = Object.freeze({
  TW: '台灣',
  HK: '香港',
  MO: '澳門',
  CN: '中國',
  KR: '韓國',
  KP: '北韓',
  LAN: '本地區網',
});

let zhRegionNames = null;
try {
  zhRegionNames = new Intl.DisplayNames(['zh-Hant-TW', 'zh-Hant'], { type: 'region' });
} catch {
  zhRegionNames = null;
}

function extractIpFromAdr(adr) {
  const raw = String(adr || '').trim();
  if (!raw) return '';
  if (/^loopback$/i.test(raw) || /^localhost(?::\d+)?$/i.test(raw)) return '127.0.0.1';
  const bracket = raw.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracket) return bracket[1].trim();
  const v4 = raw.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/);
  if (v4) return v4[1];
  if ((raw.match(/:/g) || []).length >= 2) return raw;
  return '';
}

function isPrivateOrLoopbackIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return true;
  if (s === '::1' || s === '::' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80:')) {
    return true;
  }
  const v4 = s.startsWith('::ffff:') ? s.slice(7) : s;
  const parts = v4.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function getCountryNameZh(code) {
  const norm = String(code || '').trim().toUpperCase();
  if (!norm) return '';
  if (ZH_COUNTRY_OVERRIDES[norm]) return ZH_COUNTRY_OVERRIDES[norm];
  if (!/^[A-Z]{2}$/.test(norm)) return norm;
  if (zhRegionNames) {
    try {
      const name = zhRegionNames.of(norm);
      if (name && name !== norm) return name;
    } catch {
      // Fall through to code
    }
  }
  return norm;
}

async function fetchJsonWithTimeout(fetchImpl, url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetchImpl(url, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res || !res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function resolveDefaultMmdbPaths({ gameDir, dataDir, mmdbPaths } = {}) {
  if (Array.isArray(mmdbPaths)) return mmdbPaths.filter((p) => typeof p === 'string' && p.trim());
  const out = [];
  if (gameDir) {
    out.push(path.join(gameDir, 'addons', 'sourcemod', 'configs', 'geoip', 'GeoLite2-Country.mmdb'));
  }
  if (dataDir) {
    out.push(path.join(dataDir, 'GeoLite2-Country.mmdb'));
  }
  return out;
}

function createGeoIpService({
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  negativeTtlMs = DEFAULT_NEGATIVE_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  flagTimeoutMs = DEFAULT_FLAG_TIMEOUT_MS,
  gameDir = '',
  dataDir = '',
  mmdbPaths = null,
} = {}) {
  const cache = new Map();
  const inflight = new Map();
  const flagCache = new Map();
  const flagInflight = new Map();
  const candidateMmdbPaths = resolveDefaultMmdbPaths({ gameDir, dataDir, mmdbPaths });
  let localReader = null;
  let localReaderSig = '';
  let localLastCheckAt = 0;

  function getLocalReader() {
    if (candidateMmdbPaths.length === 0) return null;
    const t = now();
    // Re-check disk at most once per minute in case the user drops in or updates GeoLite2-Country.mmdb
    if (localLastCheckAt > 0 && (t - localLastCheckAt) < 60 * 1000) {
      return localReader;
    }
    localLastCheckAt = t;
    for (const candidate of candidateMmdbPaths) {
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile() || st.size <= 0) continue;
        const sig = `${candidate}:${st.size}:${Math.floor(st.mtimeMs)}`;
        if (sig === localReaderSig && localReader) return localReader;
        localReader = openMmdbCountryReader(candidate);
        localReaderSig = sig;
        return localReader;
      } catch {
        // Try next candidate
      }
    }
    localReader = null;
    localReaderSig = '';
    return null;
  }

  function pruneCacheIfNeeded() {
    if (cache.size <= MAX_CACHE_ENTRIES) return;
    const t = now();
    for (const [k, v] of cache) {
      if (v.expiresAt <= t) cache.delete(k);
    }
    while (cache.size > MAX_CACHE_ENTRIES) {
      const firstKey = cache.keys().next().value;
      if (firstKey === undefined) break;
      cache.delete(firstKey);
    }
  }

  async function queryRemoteCountryCode(ip) {
    if (typeof fetchImpl !== 'function') return '';
    const enc = encodeURIComponent(ip);
    const primary = await fetchJsonWithTimeout(fetchImpl, `https://api.country.is/${enc}`, timeoutMs);
    if (primary && typeof primary.country === 'string' && /^[A-Za-z]{2}$/.test(primary.country.trim())) {
      return primary.country.trim().toUpperCase();
    }
    const fallback = await fetchJsonWithTimeout(fetchImpl, `https://ipwho.is/${enc}`, timeoutMs);
    if (
      fallback
      && fallback.success !== false
      && typeof fallback.country_code === 'string'
      && /^[A-Za-z]{2}$/.test(fallback.country_code.trim())
    ) {
      return fallback.country_code.trim().toUpperCase();
    }
    return '';
  }

  async function lookupAdr(adr) {
    const ip = extractIpFromAdr(adr);
    if (!ip) return null;
    if (isPrivateOrLoopbackIp(ip)) {
      return { countryCode: 'LAN', countryName: getCountryNameZh('LAN') };
    }
    // Prefer offline local MaxMind GeoLite2-Country.mmdb when available (zero external IP transmission)
    const reader = getLocalReader();
    if (reader) {
      try {
        const localCode = reader.lookupCountryCode(ip);
        if (localCode) {
          return { countryCode: localCode, countryName: getCountryNameZh(localCode) };
        }
      } catch {
        // Fall through to HTTPS lookup
      }
    }

    const t = now();
    const cached = cache.get(ip);
    if (cached && cached.expiresAt > t) {
      return cached.value;
    }
    if (inflight.has(ip)) {
      return inflight.get(ip);
    }
    const p = (async () => {
      try {
        const code = await queryRemoteCountryCode(ip);
        const value = code ? { countryCode: code, countryName: getCountryNameZh(code) } : null;
        pruneCacheIfNeeded();
        cache.set(ip, {
          value,
          expiresAt: now() + (value ? cacheTtlMs : negativeTtlMs),
        });
        return value;
      } catch {
        return null;
      } finally {
        inflight.delete(ip);
      }
    })();
    inflight.set(ip, p);
    return p;
  }

  async function enrichPlayers(players) {
    const map = new Map();
    if (!Array.isArray(players) || players.length === 0) return map;
    const uniqueAdrs = [];
    const seen = new Set();
    for (const player of players) {
      if (!player) continue;
      if (String(player.uniqueid || '').trim().toUpperCase() === 'BOT') continue;
      const adr = typeof player.adr === 'string' ? player.adr.trim() : '';
      if (!adr || seen.has(adr)) continue;
      seen.add(adr);
      uniqueAdrs.push(adr);
    }
    await Promise.all(uniqueAdrs.map(async (adr) => {
      const geo = await lookupAdr(adr);
      if (geo) map.set(adr, geo);
    }));
    return map;
  }

  async function getFlagSvg(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) return null;
    if (flagCache.has(code)) return flagCache.get(code);
    if (flagInflight.has(code)) return flagInflight.get(code);
    if (typeof fetchImpl !== 'function') return null;

    const p = (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), flagTimeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      try {
        const res = await fetchImpl(`https://flagcdn.com/${code.toLowerCase()}.svg`, {
          signal: ctrl.signal,
          headers: { Accept: 'image/svg+xml' },
        });
        if (!res || !res.ok) return null;
        const text = await res.text();
        if (!text || text.length > MAX_FLAG_BYTES || !/<svg[\s>]/i.test(text)) return null;
        const buf = Buffer.from(text, 'utf8');
        if (flagCache.size >= 260) {
          const first = flagCache.keys().next().value;
          if (first !== undefined) flagCache.delete(first);
        }
        flagCache.set(code, buf);
        return buf;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        flagInflight.delete(code);
      }
    })();
    flagInflight.set(code, p);
    return p;
  }

  return {
    lookupAdr,
    enrichPlayers,
    getFlagSvg,
  };
}

module.exports = {
  extractIpFromAdr,
  isPrivateOrLoopbackIp,
  getCountryNameZh,
  createGeoIpService,
};
