'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { PanelError } = require('./errors');
const { isInside } = require('./safe-path');
const { createMutex } = require('./mutex');
const { atomicWrite } = require('./atomic');
const { readZipEntries } = require('./zip-writer');

const ALLOWED_PLATFORM_HOSTS = new Set([
  'sm.alliedmods.net',
  'mms.alliedmods.net',
  'github.com',
  'builds.limetech.io',
]);
const BRANCH_RE = /^(?:1\.(?:1[0-9]|2[0-9])|2\.\d+)$/;
const BUNDLED_SM_EXT_NAMES = new Set([
  'automatic updater',
  'webternet',
  'sdk hooks',
  'sdk tools',
  'bintools',
  'top menus',
  'client preferences',
  'geoip',
  'regex',
  'sqlite',
  'mysql-dbi',
]);
const SM_PROTECTED_PREFIXES = [
  'addons/sourcemod/configs/',
  'cfg/sourcemod/',
];
const MMS_PROTECTED_FILES = new Set([
  'addons/metamod/metaplugins.ini',
]);
const USER_AGENT = 'l4d2-panel/platform-manager';
const FETCH_TIMEOUT_MS = 30000;
const MAX_PLATFORM_ZIP_BYTES = 64 * 1024 * 1024;

function parseSmVersionOutput(text) {
  const s = String(text || '');
  const m = /SourceMod\s+Version:\s*(\d+\.\d+)\.(\d+)\.(\d+)/i.exec(s);
  if (!m) return null;
  return {
    branch: m[1],
    version: `${m[1]}.${m[2]}.${m[3]}`,
    build: Number(m[3]),
  };
}

function parseSmVersionInc(text) {
  const s = String(text || '');
  const full = /#define\s+SOURCEMOD_VERSION\s+"(\d+\.\d+)\.(\d+)\.(\d+)"/i.exec(s);
  if (full) {
    return {
      branch: full[1],
      version: `${full[1]}.${full[2]}.${full[3]}`,
      build: Number(full[3]),
    };
  }
  const maj = /#define\s+SOURCEMOD_V_MAJOR\s+(\d+)/.exec(s);
  const min = /#define\s+SOURCEMOD_V_MINOR\s+(\d+)/.exec(s);
  const rev = /#define\s+SOURCEMOD_V_REV\s+(\d+)/.exec(s);
  const bld = /#define\s+SOURCEMOD_V_BUILD\s+(\d+)/.exec(s);
  if (maj && min) {
    const branch = `${maj[1]}.${min[1]}`;
    const r = rev ? rev[1] : '0';
    const b = bld ? Number(bld[1]) : 0;
    return {
      branch,
      version: b > 0 ? `${branch}.${r}.${b}` : `${branch}.${r}`,
      build: b,
    };
  }
  return null;
}

function parseMetaVersionOutput(text) {
  const s = String(text || '');
  const m = /Metamod:Source\s+version\s+(\d+\.\d+)\.(\d+)(?:-[a-z0-9.]+)?(?:\+(\d+))?/i.exec(s);
  if (!m) return null;
  const build = m[3] ? Number(m[3]) : 0;
  return {
    branch: m[1],
    version: build > 0 ? `${m[1]}.${m[2]}+${build}` : `${m[1]}.${m[2]}`,
    build,
  };
}

function parseSmExtsListOutput(text) {
  const lines = String(text || '').split(/\r?\n/);
  const items = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^\[SM\]\s+Displaying/i.test(line) || /^L\s+\d{2}\/\d{2}\/\d{4}\s+-/i.test(line)) continue;
    const failMatch = /^\[(\d+)\]\s+<FAILED>\s+file\s+"([^"]+)":\s*(.*)$/i.exec(line);
    if (failMatch) {
      items.push({
        index: Number(failMatch[1]),
        name: failMatch[2],
        file: failMatch[2],
        version: '',
        status: 'failed',
        detail: failMatch[3].trim(),
      });
      continue;
    }
    const okMatch = /^\[(\d+)\]\s+(.+?)\s+\(([^)]+)\):\s*(.*)$/.exec(line);
    if (okMatch) {
      items.push({
        index: Number(okMatch[1]),
        name: okMatch[2].trim(),
        file: '',
        version: okMatch[3].trim(),
        status: 'loaded',
        detail: okMatch[4].trim(),
      });
    }
  }
  return items;
}

function parseDropFilename(target, rawName) {
  const name = String(rawName || '').trim();
  if (target === 'sourcemod') {
    const m = /^(sourcemod-(\d+\.\d+)\.(\d+)-git(\d+)-windows\.zip)$/i.exec(name);
    if (!m) return null;
    return {
      fileName: m[1],
      branch: m[2],
      version: `${m[2]}.${m[3]}.${m[4]}`,
      build: Number(m[4]),
    };
  }
  if (target === 'metamod') {
    const m = /^(mmsource-(\d+\.\d+)\.(\d+)-git(\d+)-windows\.zip)$/i.exec(name);
    if (!m) return null;
    return {
      fileName: m[1],
      branch: m[2],
      version: `${m[2]}.${m[3]}+${m[4]}`,
      build: Number(m[4]),
    };
  }
  return null;
}

function isProtectedUpgradePath(target, relPath) {
  const lower = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  if (target === 'sourcemod') {
    return SM_PROTECTED_PREFIXES.some((p) => lower.startsWith(p));
  }
  if (target === 'metamod') {
    return MMS_PROTECTED_FILES.has(lower);
  }
  return false;
}

function parseLimetechBuildHtml(html, baseUrl = 'https://builds.limetech.io/') {
  const s = String(html || '');
  const m = /<a\b[^>]*href=["']([^"']*-windows\.zip)["'][^>]*>([^<]*)<\/a>/i.exec(s);
  if (!m) return null;
  const href = m[1].trim();
  const label = m[2].replace(/<[^>]+>/g, '').trim();
  let downloadUrl = '';
  try {
    downloadUrl = new URL(href, baseUrl).toString();
  } catch {
    return null;
  }
  const gitMatch = /-(\d+\.\d+(?:\.\d+)?)-git(\d+)-([0-9a-f]{6,12})-windows\.zip$/i.exec(href);
  const tag = gitMatch
    ? `${gitMatch[1]}-git${gitMatch[2]} (${gitMatch[3]})`
    : (label || path.posix.basename(href));
  return {
    latestTag: tag,
    downloadUrl,
  };
}

function parseExtensionSourceUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new PanelError('請輸入有效的網址。', 'EXT_URL', 400);
  }
  if (u.protocol !== 'https:') {
    throw new PanelError('擴充套件更新來源僅支援 https:// 網址。', 'EXT_URL', 400);
  }
  const host = u.hostname.toLowerCase();
  if (host === 'github.com') {
    const segs = u.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    if (segs.length < 2) {
      throw new PanelError('請輸入完整的 GitHub 專案網址（https://github.com/owner/repo）。', 'EXT_URL', 400);
    }
    const owner = segs[0];
    const repo = segs[1].replace(/\.git$/i, '');
    return {
      kind: 'github',
      owner,
      repo,
      url: `https://github.com/${owner}/${repo}`,
    };
  }
  if (host === 'builds.limetech.io') {
    const proj = (u.searchParams.get('p') || '').trim();
    if (!proj || !/^[a-z0-9._-]+$/i.test(proj)) {
      throw new PanelError('請輸入完整的 Limetech 建置頁面網址（例如 https://builds.limetech.io/?p=accelerator）。', 'EXT_URL', 400);
    }
    return {
      kind: 'limetech',
      project: proj,
      url: `https://builds.limetech.io/?p=${encodeURIComponent(proj)}`,
    };
  }
  if (host === 'forums.alliedmods.net') {
    if (!/showthread\.php$/i.test(u.pathname) || (!u.searchParams.get('t') && !u.searchParams.get('p'))) {
      throw new PanelError('請輸入有效的 AlliedModders 主題網址（showthread.php?t=...）。', 'EXT_URL', 400);
    }
    return {
      kind: 'alliedmodders',
      url: u.toString(),
    };
  }
  throw new PanelError('擴充套件來源支援 GitHub（github.com）、Limetech（builds.limetech.io/?p=...）或 AlliedModders 主題網址。', 'EXT_URL', 400);
}

async function fileExistsRegular(absPath) {
  try {
    const st = await fsp.lstat(absPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

async function dirExistsRegular(absPath) {
  try {
    const st = await fsp.lstat(absPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function createPlatformManager({
  paths,
  rcon,
  launch,
  serverBackup,
  audit,
  fetchImpl,
  now,
}) {
  const fetchFn = fetchImpl || global.fetch;
  const nowFn = now || (() => Date.now());
  const stateFile = path.join(paths.dataDir, 'platform-state.json');
  const mutex = createMutex();
  let stateCache = null;

  async function loadState() {
    if (stateCache) return stateCache;
    try {
      const parsed = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        stateCache = {
          version: 1,
          sourcemod: parsed.sourcemod || null,
          metamod: parsed.metamod || null,
          lastCheck: parsed.lastCheck || null,
          lastExts: Array.isArray(parsed.lastExts) ? parsed.lastExts : [],
          lastExtsAt: parsed.lastExtsAt || null,
          extensionSources: parsed.extensionSources && typeof parsed.extensionSources === 'object' ? parsed.extensionSources : {},
        };
        return stateCache;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Fall back to empty state
      }
    }
    stateCache = {
      version: 1,
      sourcemod: null,
      metamod: null,
      lastCheck: null,
      lastExts: [],
      lastExtsAt: null,
      extensionSources: {},
    };
    return stateCache;
  }

  async function saveState() {
    const st = await loadState();
    await fsp.mkdir(paths.dataDir, { recursive: true });
    await atomicWrite(stateFile, `${JSON.stringify(st, null, 2)}\n`);
  }

  async function isServerRunning() {
    if (!launch || typeof launch.isRunning !== 'function') return false;
    try {
      const res = await launch.isRunning();
      return Boolean(res && res.running);
    } catch {
      return false;
    }
  }

  async function safeFetch(rawUrl, { maxBytes = MAX_PLATFORM_ZIP_BYTES, followRedirects = true } = {}) {
    let current = rawUrl;
    for (let hop = 0; hop <= 5; hop += 1) {
      const u = new URL(current);
      if (u.protocol !== 'https:' || !ALLOWED_PLATFORM_HOSTS.has(u.hostname.toLowerCase())) {
        throw new PanelError('不允許的下載來源網域。', 'PLATFORM_FETCH', 400);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let resp;
      try {
        resp = await fetchFn(current, {
          headers: { 'user-agent': USER_AGENT },
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        throw new PanelError(`無法連線至官方伺服器（${err.message || '網路錯誤'}）。`, 'PLATFORM_FETCH', 502);
      }
      clearTimeout(timer);
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('location') : null;
        if (!followRedirects) return { status: resp.status, location: loc || '', buf: Buffer.alloc(0) };
        if (!loc) throw new PanelError('官方下載重導向缺少目標網址。', 'PLATFORM_FETCH', 502);
        current = new URL(loc, current).toString();
        continue;
      }
      if (!resp.ok) {
        throw new PanelError(`官方伺服器回應失敗（HTTP ${resp.status}）。`, 'PLATFORM_FETCH', 502);
      }
      const arr = await resp.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length > maxBytes) {
        throw new PanelError('官方下載檔案超過大小上限。', 'PLATFORM_SIZE', 413);
      }
      return { status: resp.status, location: '', buf };
    }
    throw new PanelError('重導向次數過多。', 'PLATFORM_FETCH', 502);
  }

  async function scanLocalExtensions() {
    const extDir = path.join(paths.gameDir, 'addons', 'sourcemod', 'extensions');
    const files = [];
    const autoloads = new Set();
    if (await dirExistsRegular(extDir)) {
      const entries = await fsp.readdir(extDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile() || ent.isSymbolicLink()) continue;
        if (/\.autoload$/i.test(ent.name)) {
          autoloads.add(ent.name.replace(/\.autoload$/i, '').toLowerCase());
        } else if (/\.dll$/i.test(ent.name)) {
          const st = await fsp.stat(path.join(extDir, ent.name)).catch(() => null);
          files.push({
            file: ent.name,
            key: ent.name.replace(/\.ext(?:\.[^.]+)*\.dll$/i, '').replace(/\.dll$/i, '').toLowerCase(),
            size: st ? st.size : 0,
            mtime: st ? st.mtimeMs : 0,
          });
        }
      }
    }
    files.sort((a, b) => a.file.localeCompare(b.file));
    return files.map((f) => ({
      ...f,
      autoload: autoloads.has(f.key) || autoloads.has(f.file.replace(/\.dll$/i, '').toLowerCase()),
    }));
  }

  async function getStatus() {
    const st = await loadState();
    const running = await isServerRunning();
    const smInstalled = await dirExistsRegular(path.join(paths.gameDir, 'addons', 'sourcemod'));
    const mmsInstalled = (await dirExistsRegular(path.join(paths.gameDir, 'addons', 'metamod')))
      || (await fileExistsRegular(path.join(paths.gameDir, 'addons', 'metamod.vdf')));

    let smInfo = null;
    let mmsInfo = null;
    let rconExts = [];
    let rconAvailable = false;

    if (rcon && typeof rcon.exec === 'function') {
      try {
        const smOut = await rcon.exec('sm version');
        smInfo = parseSmVersionOutput(smOut);
        rconAvailable = true;
      } catch {
        // RCON unavailable or server stopped
      }
      if (rconAvailable) {
        try {
          const mmsOut = await rcon.exec('meta version');
          mmsInfo = parseMetaVersionOutput(mmsOut);
        } catch {
          // ignore
        }
        try {
          const extsOut = await rcon.exec('sm exts list');
          rconExts = parseSmExtsListOutput(extsOut);
        } catch {
          // ignore
        }
      }
    }

    // Fallback to local version.inc for SourceMod when server is stopped
    if (!smInfo && smInstalled) {
      const verIncAbs = path.join(paths.gameDir, 'addons', 'sourcemod', 'scripting', 'include', 'version.inc');
      if (await fileExistsRegular(verIncAbs)) {
        const text = await fsp.readFile(verIncAbs, 'utf8').catch(() => '');
        smInfo = parseSmVersionInc(text);
      }
    }
    if (!smInfo && st.sourcemod) smInfo = st.sourcemod;
    if (!mmsInfo && st.metamod) mmsInfo = st.metamod;

    const extSources = st.extensionSources || {};
    let extsFromCache = false;
    let effectiveExts = rconExts;

    if (rconAvailable && rconExts.length > 0) {
      const ts = nowFn();
      st.lastExts = rconExts;
      st.lastExtsAt = ts;
      await saveState().catch(() => {});
    } else if (!rconAvailable && Array.isArray(st.lastExts) && st.lastExts.length > 0) {
      effectiveExts = st.lastExts;
      extsFromCache = true;
    }

    const toExtKey = (r) => String(r.file || r.name || '')
      .toLowerCase()
      .replace(/\.ext(?:\.[^.]+)*\.dll$/i, '')
      .replace(/\.dll$/i, '')
      .replace(/[^a-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'ext';

    const smVer = smInfo && smInfo.version ? String(smInfo.version).trim() : '';
    const extensions = effectiveExts.map((r) => {
      const key = toExtKey(r);
      const src = extSources[key] || null;
      const rVer = String(r.version || '').trim();
      const rNameLower = String(r.name || '').trim().toLowerCase();
      const isBundled = Boolean(
        (smVer && rVer && rVer === smVer)
        || BUNDLED_SM_EXT_NAMES.has(rNameLower),
      );
      return {
        index: r.index || 0,
        key,
        name: r.name || r.file || key,
        file: r.file || '',
        runtimeStatus: r.status || 'loaded',
        runtimeVersion: r.version || '',
        runtimeDetail: r.detail || '',
        isBundled,
        source: src,
      };
    });

    return {
      serverRunning: running,
      rconAvailable,
      extsFromCache,
      lastExtsAt: st.lastExtsAt || null,
      sourcemod: {
        installed: smInstalled,
        branch: (st.lastCheck && st.lastCheck.sourcemod && st.lastCheck.sourcemod.branch) || (smInfo && smInfo.branch) || '1.12',
        version: (smInfo && smInfo.version) || null,
        build: (smInfo && smInfo.build) || null,
      },
      metamod: {
        installed: mmsInstalled,
        branch: (st.lastCheck && st.lastCheck.metamod && st.lastCheck.metamod.branch) || (mmsInfo && mmsInfo.branch) || '1.12',
        version: (mmsInfo && mmsInfo.version) || null,
        build: (mmsInfo && mmsInfo.build) || null,
      },
      lastCheck: st.lastCheck || null,
      extensions,
    };
  }

  async function probeDropLatest(target, branch) {
    if (!BRANCH_RE.test(String(branch || ''))) {
      throw new PanelError(`不支援的分支版本：${branch}`, 'PLATFORM_BRANCH', 400);
    }
    const base = target === 'sourcemod'
      ? `https://sm.alliedmods.net/smdrop/${branch}`
      : `https://mms.alliedmods.net/mmsdrop/${branch}`;
    const latestFile = target === 'sourcemod' ? 'sourcemod-latest-windows' : 'mmsource-latest-windows';
    const { buf } = await safeFetch(`${base}/${latestFile}`, { maxBytes: 16 * 1024 });
    const rawName = buf.toString('utf8').trim();
    const parsed = parseDropFilename(target, rawName);
    if (!parsed) {
      throw new PanelError(`無法解析官方最新版本名稱：${rawName}`, 'PLATFORM_PARSE', 502);
    }
    return {
      ...parsed,
      downloadUrl: `${base}/${parsed.fileName}`,
    };
  }

  async function checkUpdates({ smBranch, mmsBranch, user = '' } = {}) {
    const status = await getStatus();
    const targetSmBranch = smBranch && BRANCH_RE.test(smBranch) ? smBranch : (status.sourcemod.branch || '1.12');
    const targetMmsBranch = mmsBranch && BRANCH_RE.test(mmsBranch) ? mmsBranch : (status.metamod.branch || '1.12');

    const checkedAt = nowFn();
    let smLatest = null;
    let smError = null;
    let mmsLatest = null;
    let mmsError = null;

    try {
      smLatest = await probeDropLatest('sourcemod', targetSmBranch);
    } catch (err) {
      smError = err.message || '檢查 SourceMod 失敗';
    }
    try {
      mmsLatest = await probeDropLatest('metamod', targetMmsBranch);
    } catch (err) {
      mmsError = err.message || '檢查 Metamod 失敗';
    }

    const smUpdateAvailable = Boolean(
      smLatest && (
        !status.sourcemod.installed
        || !status.sourcemod.build
        || status.sourcemod.branch !== smLatest.branch
        || smLatest.build > status.sourcemod.build
      ),
    );
    const mmsUpdateAvailable = Boolean(
      mmsLatest && (
        !status.metamod.installed
        || !status.metamod.build
        || status.metamod.branch !== mmsLatest.branch
        || mmsLatest.build > status.metamod.build
      ),
    );

    // Also check linked extension sources (GitHub Releases / commits Atom, or builds.limetech.io)
    const st = await loadState();
    const extSources = st.extensionSources || {};
    for (const [key, rec] of Object.entries(extSources)) {
      if (!rec) continue;
      const kind = rec.kind || (rec.owner && rec.repo ? 'github' : '');
      try {
        if (kind === 'limetech' && rec.url) {
          const { buf } = await safeFetch(rec.url, { maxBytes: 512 * 1024 });
          const parsed = parseLimetechBuildHtml(buf.toString('utf8'), rec.url);
          if (parsed) {
            rec.latestTag = parsed.latestTag;
            rec.downloadUrl = parsed.downloadUrl;
            rec.checkedAt = checkedAt;
            rec.error = null;
          } else {
            rec.checkedAt = checkedAt;
            rec.error = '頁面找不到 Windows 下載連結';
          }
        } else if (kind === 'github' && rec.owner && rec.repo) {
          const latestUrl = `https://github.com/${encodeURIComponent(rec.owner)}/${encodeURIComponent(rec.repo)}/releases/latest`;
          const resp = await safeFetch(latestUrl, { followRedirects: false, maxBytes: 64 * 1024 });
          const m = /\/releases\/tag\/([^/?#]+)/i.exec(resp.location || '');
          if (m && m[1]) {
            rec.latestTag = decodeURIComponent(m[1]);
            rec.checkedAt = checkedAt;
            rec.error = null;
          } else {
            // Repo without GitHub Releases: fall back to public commits.atom
            const atomUrl = `https://github.com/${encodeURIComponent(rec.owner)}/${encodeURIComponent(rec.repo)}/commits.atom`;
            const { buf } = await safeFetch(atomUrl, { maxBytes: 512 * 1024 });
            const xml = buf.toString('utf8');
            const shaMatch = /Grit::Commit\/([0-9a-f]{40})/i.exec(xml);
            if (shaMatch) {
              const updMatch = /<updated>([^<]+)<\/updated>/i.exec(xml);
              const shortDate = updMatch ? updMatch[1].trim().slice(0, 10) : '';
              rec.latestTag = shortDate ? `${shaMatch[1].slice(0, 7)} (${shortDate})` : shaMatch[1].slice(0, 7);
              rec.checkedAt = checkedAt;
              rec.error = null;
            }
          }
        }
      } catch (err) {
        rec.checkedAt = checkedAt;
        rec.error = err.message || '檢查失敗';
      }
      extSources[key] = rec;
    }

    const checkSummary = {
      checkedAt,
      sourcemod: {
        branch: targetSmBranch,
        latest: smLatest,
        updateAvailable: smUpdateAvailable,
        error: smError,
      },
      metamod: {
        branch: targetMmsBranch,
        latest: mmsLatest,
        updateAvailable: mmsUpdateAvailable,
        error: mmsError,
      },
    };

    await mutex(async () => {
      const store = await loadState();
      store.lastCheck = checkSummary;
      store.extensionSources = extSources;
      await saveState();
    });

    if (audit) {
      await audit.write({
        user,
        action: 'platform.check',
        ok: !smError && !mmsError,
        detail: {
          smBranch: targetSmBranch,
          smLatest: smLatest ? smLatest.version : null,
          mmsBranch: targetMmsBranch,
          mmsLatest: mmsLatest ? mmsLatest.version : null,
        },
      });
    }

    return {
      ok: true,
      ...(await getStatus()),
    };
  }

  async function upgradePlatform({ target, branch, backupFirst = true, user = '' } = {}) {
    if (target !== 'sourcemod' && target !== 'metamod') {
      throw new PanelError('不支援的升級目標（僅支援 sourcemod 或 metamod）。', 'PLATFORM_TARGET', 400);
    }
    return mutex(async () => {
      if (await isServerRunning()) {
        throw new PanelError('伺服器正在運行中，請先停止伺服器後再升級平台核心檔案。', 'SERVER_RUNNING', 409);
      }
      const status = await getStatus();
      const targetBranch = branch && BRANCH_RE.test(branch)
        ? branch
        : (target === 'sourcemod' ? (status.sourcemod.branch || '1.12') : (status.metamod.branch || '1.12'));

      const latest = await probeDropLatest(target, targetBranch);

      let backupId = null;
      if (backupFirst && serverBackup && typeof serverBackup.createBackup === 'function') {
        const bk = await serverBackup.createBackup({
          note: `升級 ${target === 'sourcemod' ? 'SourceMod' : 'Metamod:Source'} ${latest.version} 前自動備份`,
          includeCustomVpks: false,
          includeLaunch: true,
          user,
        });
        backupId = bk && bk.id ? bk.id : null;
      }

      const { buf: zipBuf } = await safeFetch(latest.downloadUrl, { maxBytes: MAX_PLATFORM_ZIP_BYTES });
      const entries = await readZipEntries(zipBuf, { maxEntries: 6000, maxTotalBytes: 256 * 1024 * 1024 });

      await fsp.mkdir(paths.gameDir, { recursive: true });
      let filesUpdated = 0;
      const filesPreserved = [];

      for (const ent of entries) {
        const rel = ent.name.replace(/\\/g, '/');
        if (!rel.startsWith('addons/') && !rel.startsWith('cfg/')) continue;
        const destAbs = path.resolve(paths.gameDir, ...rel.split('/'));
        if (!isInside(paths.gameDir, destAbs)) {
          throw new PanelError(`升級套件路徑超出遊戲目錄：${rel}`, 'PATH_ESCAPE', 400);
        }
        const exists = await fileExistsRegular(destAbs);
        if (exists && isProtectedUpgradePath(target, rel)) {
          filesPreserved.push(rel);
          continue;
        }
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        await atomicWrite(destAbs, ent.data);
        filesUpdated += 1;
      }

      const store = await loadState();
      const installedRec = {
        branch: latest.branch,
        version: latest.version,
        build: latest.build,
        updatedAt: new Date(nowFn()).toISOString(),
      };
      if (target === 'sourcemod') store.sourcemod = installedRec;
      else store.metamod = installedRec;
      if (store.lastCheck && store.lastCheck[target]) {
        store.lastCheck[target].updateAvailable = false;
      }
      await saveState();

      if (audit) {
        await audit.write({
          user,
          action: 'platform.upgrade',
          ok: true,
          detail: {
            target,
            branch: latest.branch,
            version: latest.version,
            filesUpdated,
            filesPreserved: filesPreserved.length,
            backupId,
          },
        });
      }

      return {
        ok: true,
        target,
        branch: latest.branch,
        version: latest.version,
        build: latest.build,
        filesUpdated,
        filesPreserved,
        backupId,
      };
    });
  }

  async function linkExtensionSource({ key, url, user = '' } = {}) {
    const cleanKey = String(key || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
    if (!cleanKey) throw new PanelError('無效的擴充套件名稱。', 'EXT_KEY', 400);
    const parsed = parseExtensionSourceUrl(url);
    const rec = {
      key: cleanKey,
      kind: parsed.kind,
      owner: parsed.owner || '',
      repo: parsed.repo || '',
      project: parsed.project || '',
      url: parsed.url,
      downloadUrl: null,
      latestTag: null,
      checkedAt: null,
      error: null,
    };
    await mutex(async () => {
      const store = await loadState();
      store.extensionSources[cleanKey] = rec;
      await saveState();
    });
    if (audit) {
      await audit.write({ user, action: 'platform.ext.link', ok: true, detail: { key: cleanKey, url: parsed.url } });
    }
    return rec;
  }

  async function unlinkExtensionSource({ key, user = '' } = {}) {
    const cleanKey = String(key || '').trim().toLowerCase();
    let removed = false;
    await mutex(async () => {
      const store = await loadState();
      if (store.extensionSources[cleanKey]) {
        delete store.extensionSources[cleanKey];
        removed = true;
        await saveState();
      }
    });
    if (audit && removed) {
      await audit.write({ user, action: 'platform.ext.unlink', ok: true, detail: { key: cleanKey } });
    }
    return { removed };
  }

  return {
    getStatus,
    checkUpdates,
    upgradePlatform,
    linkExtensionSource,
    unlinkExtensionSource,
  };
}

module.exports = {
  createPlatformManager,
  parseSmVersionOutput,
  parseSmVersionInc,
  parseMetaVersionOutput,
  parseSmExtsListOutput,
  parseDropFilename,
  isProtectedUpgradePath,
  parseLimetechBuildHtml,
  parseExtensionSourceUrl,
};
