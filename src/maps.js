'use strict';

const fs = require('fs/promises');
const path = require('path');
const officialData = require('./official-maps.zh-TW.json');

const OFFICIAL_CAMPAIGNS = Object.freeze(
  (Array.isArray(officialData.campaigns) ? officialData.campaigns : [])
    .slice()
    .sort((a, b) => {
      const na = Number(String(a.id || '').replace(/^C/i, ''));
      const nb = Number(String(b.id || '').replace(/^C/i, ''));
      return na - nb;
    })
    .map((campaign) => Object.freeze({
      id: String(campaign.id).toLowerCase(),
      code: String(campaign.id),
      title: String(campaign.title),
      chapters: Object.freeze(
        (Array.isArray(campaign.chapters) ? campaign.chapters : []).map((ch) => Object.freeze({
          code: String(ch.code),
          name: String(ch.name),
        })),
      ),
    })),
);

const OFFICIAL_MAP_CODES = Object.freeze(
  OFFICIAL_CAMPAIGNS.flatMap((c) => c.chapters.map((ch) => ch.code)),
);

const OFFICIAL_CODE_SET = new Set(OFFICIAL_MAP_CODES.map((code) => code.toLowerCase()));
const OFFICIAL_CHAPTER_MAP = new Map();
for (const campaign of OFFICIAL_CAMPAIGNS) {
  for (const ch of campaign.chapters) {
    OFFICIAL_CHAPTER_MAP.set(ch.code.toLowerCase(), {
      code: ch.code,
      campaign: campaign.title,
      chapter: ch.name,
    });
  }
}

function resolveOfficialMap(code) {
  const key = String(code || '').trim().toLowerCase();
  if (!key) return null;
  const hit = OFFICIAL_CHAPTER_MAP.get(key);
  if (!hit) return null;
  return {
    code: hit.code,
    campaign: hit.campaign,
    chapter: hit.chapter,
    official: true,
    workshopId: null,
    workshopUrl: null,
    previewUrl: null,
  };
}

const OFFICIAL_OTHER_RE = /^(credits|curling_stadium|motionprimingtest(_rev)?|navigationtest_a|styleguide_[a-z0-9_]+|test_[a-z0-9_]+|tutorial_standards(_vs)?|zoo_[a-z0-9_]+|c5m1_waterfront_sndscape)$/i;

const MAPS_LINE_RE = /^\s*[A-Za-z]+:\s+\(\w+\)\s+([A-Za-z0-9_]{1,64})\.bsp\s*$/i;

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_REFRESH_THROTTLE_MS = 5000;

const SCAN_FALLBACK_WARNING = '伺服器未回應，改用檔案掃描（可能不含 VPK 內的地圖）';
const STALE_CACHE_WARNING = '伺服器未回應，目前顯示上次快取的地圖清單。';

function parseMapsOutput(text) {
  if (typeof text !== 'string' || !text) return [];
  const seen = new Set();
  const maps = [];
  for (const line of text.split(/\r?\n/)) {
    const match = MAPS_LINE_RE.exec(line);
    if (!match) continue;
    const name = match[1];
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    maps.push(name);
  }
  return maps;
}

function compareAlpha(a, b) {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function groupMaps(names, vpkIndex = null) {
  const presentLower = new Map();
  if (names && typeof names[Symbol.iterator] === 'function') {
    for (const raw of names) {
      if (typeof raw !== 'string') continue;
      const name = raw.trim();
      if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) continue;
      const key = name.toLowerCase();
      if (!presentLower.has(key)) presentLower.set(key, name);
    }
  }

  const groups = [];
  for (const campaign of OFFICIAL_CAMPAIGNS) {
    const maps = [];
    for (const ch of campaign.chapters) {
      if (presentLower.has(ch.code.toLowerCase())) {
        maps.push({ name: ch.code, label: ch.name });
      }
    }
    if (maps.length > 0) {
      groups.push({
        id: campaign.id,
        title: campaign.title,
        official: true,
        maps,
      });
    }
  }

  const officialOther = [];
  const vpkGroups = new Map();
  const custom = [];
  for (const [key, name] of presentLower.entries()) {
    if (OFFICIAL_CODE_SET.has(key)) continue;
    if (OFFICIAL_OTHER_RE.test(name)) {
      officialOther.push(name);
      continue;
    }
    const vpkInfo = vpkIndex && typeof vpkIndex.get === 'function' ? vpkIndex.get(key) : null;
    if (vpkInfo && vpkInfo.survivalOnly) {
      continue;
    }
    if (vpkInfo && vpkInfo.file) {
      const gKey = vpkInfo.file.toLowerCase();
      let bucket = vpkGroups.get(gKey);
      if (!bucket) {
        bucket = {
          id: `vpk:${vpkInfo.file}`,
          title: vpkInfo.title || vpkInfo.file,
          official: false,
          vpk: {
            file: vpkInfo.file,
            title: vpkInfo.title || vpkInfo.file,
            workshopId: vpkInfo.workshopId || null,
            workshopUrl: vpkInfo.workshopUrl || null,
            pendingRestart: Boolean(vpkInfo.pendingRestart),
          },
          entries: [],
        };
        vpkGroups.set(gKey, bucket);
      }
      bucket.entries.push({
        name,
        label: vpkInfo.label || null,
        order: Number.isFinite(vpkInfo.order) ? vpkInfo.order : Number.MAX_SAFE_INTEGER,
      });
    } else {
      custom.push(name);
    }
  }

  officialOther.sort(compareAlpha);
  custom.sort(compareAlpha);

  if (officialOther.length > 0) {
    groups.push({
      id: 'official-other',
      title: '官方其他（開發／測試）',
      official: true,
      maps: officialOther.map((name) => ({ name, label: null })),
    });
  }

  const sortedVpkBuckets = Array.from(vpkGroups.values()).sort((a, b) => compareAlpha(a.title, b.title));
  for (const bucket of sortedVpkBuckets) {
    bucket.entries.sort((a, b) => (a.order !== b.order ? a.order - b.order : compareAlpha(a.name, b.name)));
    groups.push({
      id: bucket.id,
      title: bucket.title,
      official: false,
      vpk: bucket.vpk,
      maps: bucket.entries.map((e) => ({ name: e.name, label: e.label })),
    });
  }

  if (custom.length > 0) {
    groups.push({
      id: 'custom',
      title: '其他 / 自訂',
      official: false,
      maps: custom.map((name) => ({ name, label: null })),
    });
  }

  return groups;
}

async function scanBsp(dir, into, depth) {
  if (depth > 2) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EACCES') return;
    throw err;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      await scanBsp(path.join(dir, ent.name), into, depth + 1);
      continue;
    }
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.bsp')) continue;
    const base = ent.name.slice(0, -4);
    if (/^[A-Za-z0-9_]{1,64}$/.test(base)) into.add(base);
  }
}

async function listMaps(gameDir) {
  const names = new Set(OFFICIAL_MAP_CODES);
  if (gameDir) {
    await scanBsp(path.join(gameDir, 'maps'), names, 0);
  }
  return groupMaps(names);
}

function createMapCatalog({
  rcon,
  gameDir,
  getVpkMapIndex = null,
  ttlMs = DEFAULT_TTL_MS,
  refreshMinIntervalMs = DEFAULT_REFRESH_THROTTLE_MS,
  now = () => Date.now(),
} = {}) {
  async function loadVpkIndex() {
    if (typeof getVpkMapIndex !== 'function') return null;
    try {
      return await getVpkMapIndex();
    } catch {
      return null;
    }
  }
  let rconCache = null;
  let lastResult = null;
  let lastAttemptMs = -Infinity;
  let inflight = null;
  let generation = 0;

  function invalidate() {
    generation += 1;
    rconCache = null;
    lastResult = null;
    lastAttemptMs = -Infinity;
  }

  async function scanFallback() {
    const names = new Set(OFFICIAL_MAP_CODES);
    if (gameDir) {
      try {
        await scanBsp(path.join(gameDir, 'maps'), names, 0);
      } catch {
        // Fall back to official map list only if filesystem scan fails.
      }
    }
    const fetchedAt = new Date(now()).toISOString();
    return {
      source: 'scan',
      fetchedAt,
      stale: false,
      warning: SCAN_FALLBACK_WARNING,
      groups: groupMaps(names, await loadVpkIndex()),
    };
  }

  async function fetchFresh() {
    const gen = generation;
    lastAttemptMs = now();
    let parsed = [];
    if (rcon && typeof rcon.exec === 'function') {
      try {
        const output = await rcon.exec('maps *');
        parsed = parseMapsOutput(output);
      } catch {
        parsed = [];
      }
    }
    if (parsed.length > 0) {
      const fetchedAtMs = now();
      const fetchedAt = new Date(fetchedAtMs).toISOString();
      const groups = groupMaps(parsed, await loadVpkIndex());
      const fresh = {
        source: 'rcon',
        fetchedAt,
        stale: false,
        groups,
      };
      if (gen === generation) {
        rconCache = { fetchedAtMs, fetchedAt, groups };
        lastResult = fresh;
      }
      return fresh;
    }
    if (rconCache) {
      const stale = {
        source: 'rcon',
        fetchedAt: rconCache.fetchedAt,
        stale: true,
        warning: STALE_CACHE_WARNING,
        groups: rconCache.groups,
      };
      if (gen === generation) lastResult = stale;
      return stale;
    }
    const scanned = await scanFallback();
    if (gen === generation) lastResult = scanned;
    return scanned;
  }

  async function get({ refresh = false } = {}) {
    const nowMs = now();
    if (!refresh && rconCache && (nowMs - rconCache.fetchedAtMs) < ttlMs) {
      return {
        source: 'rcon',
        fetchedAt: rconCache.fetchedAt,
        stale: false,
        groups: rconCache.groups,
      };
    }
    if (refresh && lastResult && (nowMs - lastAttemptMs) < refreshMinIntervalMs) {
      return lastResult;
    }
    if (inflight) return inflight;
    inflight = fetchFresh().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  return { get, invalidate, clear: invalidate };
}

module.exports = {
  OFFICIAL_CAMPAIGNS,
  OFFICIAL_MAP_CODES,
  SCAN_FALLBACK_WARNING,
  STALE_CACHE_WARNING,
  parseMapsOutput,
  resolveOfficialMap,
  groupMaps,
  scanBsp,
  listMaps,
  createMapCatalog,
};
