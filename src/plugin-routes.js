'use strict';

const fs = require('fs/promises');
const path = require('path');
const { PanelError } = require('./errors');
const { assertPluginRel, assertSourceRel, resolveInside, isInside, extensionOf } = require('./safe-path');
const { verifyReauth } = require('./reauth');
const { clientIp } = require('./http-util');
const { analyzeNewlines, applyNewline } = require('./textutil');
const { isGitAuthError } = require('./gitops');
const { isTextLikeName, looksLikeBinary, isValidUtf8 } = require('./files');
const { buildPluginCommand, parseSmPluginInfo } = require('./plugin-actions');
const { isCvarCfgContent, findPluginFileSuggestions, listPluginExtraBrowse, previewPluginExtraFile } = require('./plugin-files');
const {
  isCoreTranslationFile,
  assertTranslationFileParam,
  loadLanguagesConfig,
  detectPluginTranslations,
  inspectTranslationFile,
  saveTranslationChanges,
} = require('./plugin-translations');
const {
  findAutoExecConfig,
  parseCfg,
  applyCfgChanges,
  appendCvarsToCfg,
  removeCvarsFromCfg,
  buildNewCfg,
  resolveCfgFile,
  findCfgByPluginName,
  readCfgFile,
  saveCfgFile,
  serializeCfgEntry,
  sha256Hex,
} = require('./plugin-cfg');
const {
  parseMyInfo,
  computeCvarSync,
  loadSourcesWithIncludes,
  parseCreateConVarsFromFiles,
} = require('./plugin-meta');

const CVAR_RE = /^[A-Za-z0-9_.]{1,64}$/;
const MATCH_BY_NAME_NOTE = '此設定檔是依插件名稱在 cfg/sourcemod 比對到的，不是來自原始碼的 AutoExecConfig。';

function pluginBaseOf(pluginRel) {
  return path.posix.basename(pluginRel).replace(/\.smx$/i, '');
}

function emptySync() {
  return {
    available: false,
    canCreate: false,
    missing: [],
    obsolete: [],
    skippedDontRecord: [],
    unresolvedCount: 0,
    notes: [],
  };
}

function formatSyncMissing(missing) {
  return missing.map((item) => ({
    name: item.name,
    defaultValue: item.defaultValue,
    description: item.description || '',
    min: item.min,
    max: item.max,
    hasMin: Boolean(item.hasMin),
    hasMax: Boolean(item.hasMax),
    unsafe: Boolean(item.unsafe),
    unsafeReason: item.unsafeReason || null,
  }));
}

function normalizeNameList(rawList) {
  if (rawList == null) return [];
  if (!Array.isArray(rawList)) {
    throw new PanelError('同步參數清單格式不正確。', 'BAD_SYNC', 400);
  }
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new PanelError('同步參數名稱不正確。', 'BAD_SYNC', 400);
    }
    const trimmed = item.trim();
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

async function replaceFile(tmp, dest) {
  try {
    await fs.rename(tmp, dest);
  } catch (err) {
    if (err.code !== 'EXDEV' && err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
    await fs.copyFile(tmp, dest);
    await fs.rm(tmp, { force: true });
  }
}

function registerPluginDetailRoutes(api, ctx, { record, wrap, lockMessage, asGitError, tryRcon, requireConfirm, requireFileOwner }) {
  function gameRelOf(abs) {
    const rel = path.relative(ctx.paths.gameDir, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new PanelError('路徑超出遊戲目錄。', 'PATH_ESCAPE', 400);
    }
    return rel;
  }

  async function resolveExplicitSourceRel(sourceRel) {
    const parts = assertSourceRel(sourceRel);
    const normalized = parts.join('/');
    const resolved = await resolveInside(ctx.paths.scripting, normalized);
    if (!isInside(ctx.paths.scripting, resolved.abs)) {
      throw new PanelError('原始碼路徑超出 scripting 目錄。', 'PATH_ESCAPE', 400);
    }
    return {
      sourceRel: normalized,
      abs: resolved.abs,
      rootReal: resolved.rootReal,
      exists: resolved.exists,
      gameRel: gameRelOf(resolved.abs),
    };
  }

  async function resolvePluginSource(pluginName, optionalSourceRel) {
    if (optionalSourceRel != null && optionalSourceRel !== '') {
      await resolveExplicitSourceRel(optionalSourceRel);
    }
    const plugin = assertPluginRel(pluginName);
    const matched = await ctx.plugins.resolveSource(plugin);
    if (!matched) return null;
    const explicit = await resolveExplicitSourceRel(matched.sourceRel);
    if (optionalSourceRel != null && optionalSourceRel !== '') {
      const normalizedOpt = assertSourceRel(optionalSourceRel).join('/');
      if (normalizedOpt !== explicit.sourceRel) {
        throw new PanelError('指定的原始碼路徑與插件不符。', 'PATH_ESCAPE', 400);
      }
    }
    if (!explicit.exists) return null;
    return {
      plugin,
      ...explicit,
    };
  }

  async function parsePluginCvarsWithIncludes(resolved, mainText) {
    const files = await loadSourcesWithIncludes({
      scriptingDir: ctx.paths.scripting,
      mainRel: resolved.sourceRel,
      mainText,
    });
    return parseCreateConVarsFromFiles(files);
  }

  async function readSource(resolved) {
    if (ctx.paths.allow && ctx.paths.allow.scripting) {
      const data = await ctx.files.read('scripting', resolved.sourceRel);
      if (data.readable === false) {
        if (data.reason === 'TOO_LARGE') throw new PanelError('檔案太大，無法在面板編輯。', 'TOO_LARGE', 400);
        throw new PanelError('檔案含有二進位內容，已拒絕開啟。', 'BINARY', 400);
      }
      const rawBuf = await fs.readFile(resolved.abs);
      return {
        sourceRel: resolved.sourceRel,
        text: data.text,
        newline: data.newline,
        bom: data.bom,
        mtime: data.mtime,
        size: data.size,
        gameRel: data.gameRel,
        hash: sha256Hex(rawBuf),
        invalidUtf8: Boolean(data.invalidUtf8) || rawBuf.toString('utf8').includes('\uFFFD'),
      };
    }
    const st = await fs.stat(resolved.abs);
    if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
    if (st.size > ctx.config.limits.maxEditBytes) {
      throw new PanelError('檔案太大，無法在面板編輯。', 'TOO_LARGE', 400);
    }
    const buf = await fs.readFile(resolved.abs);
    if (buf.includes(0)) throw new PanelError('檔案含有二進位內容，已拒絕開啟。', 'BINARY', 400);
    let text = buf.toString('utf8');
    const bom = text.charCodeAt(0) === 0xfeff;
    if (bom) text = text.slice(1);
    const newline = analyzeNewlines(text);
    return {
      sourceRel: resolved.sourceRel,
      text: text.replace(/\r\n/g, '\n'),
      newline: newline === '\r\n' ? 'crlf' : 'lf',
      bom,
      mtime: Math.round(st.mtimeMs),
      size: st.size,
      gameRel: resolved.gameRel,
      hash: sha256Hex(buf),
      invalidUtf8: text.includes('\uFFFD'),
    };
  }

  async function saveSource(resolved, body, user) {
    if (!body || typeof body.text !== 'string') {
      throw new PanelError('內容必須是文字。', 'BAD_TEXT', 400);
    }
    if (body.text.includes('\0')) {
      throw new PanelError('內容含有不允許的字元。', 'BINARY', 400);
    }
    const st = await fs.stat(resolved.abs);
    if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
    const currentMtime = Math.round(st.mtimeMs);
    const currentBuf = await fs.readFile(resolved.abs);
    const currentHash = sha256Hex(currentBuf);

    const hasHash = typeof body.hash === 'string' && body.hash.length > 0;
    const hasMtime = body.baseMtime != null;
    if (!hasHash && !hasMtime) {
      throw new PanelError('缺少版本檢查資訊，請重新載入後再儲存。', 'CONFLICT', 409);
    }
    if (hasHash && body.hash !== currentHash) {
      throw new PanelError('檔案已被其他程式修改，請重新載入後再儲存。', 'CONFLICT', 409);
    }
    if (hasMtime && Math.abs(Number(body.baseMtime) - currentMtime) > 2) {
      throw new PanelError('檔案已被其他程式修改，請重新載入後再儲存。', 'CONFLICT', 409);
    }

    const currentText = currentBuf.toString('utf8');
    if (currentText.includes('\uFFFD')) {
      // Saving would re-encode the file as UTF-8 and destroy characters stored in
      // another encoding (for example GBK/Big5 comments), so refuse instead.
      throw new PanelError('原始碼不是 UTF-8 編碼，為避免毀損檔案已拒絕儲存。請先在電腦上把檔案轉成 UTF-8。', 'INVALID_UTF8', 400);
    }
    const currentBom = currentText.charCodeAt(0) === 0xfeff;
    const currentNewline = analyzeNewlines(currentBom ? currentText.slice(1) : currentText) === '\r\n' ? 'crlf' : 'lf';
    const newline = body.newline === 'crlf' || body.newline === 'lf' ? body.newline : currentNewline;
    const bom = typeof body.bom === 'boolean' ? body.bom : currentBom;

    if (ctx.paths.allow && ctx.paths.allow.scripting) {
      const saved = await ctx.files.save(
        'scripting',
        resolved.sourceRel,
        { text: body.text, newline, bom, baseMtime: currentMtime },
        { user, backups: ctx.backups },
      );
      const nextBuf = await fs.readFile(resolved.abs);
      return { ...saved, hash: sha256Hex(nextBuf) };
    }

    const nlStr = newline === 'crlf' ? '\r\n' : '\n';
    let out = applyNewline(body.text, nlStr);
    if (bom) out = `\uFEFF${out}`;
    const nextBuf = Buffer.from(out, 'utf8');
    if (nextBuf.length > ctx.config.limits.maxEditBytes) {
      throw new PanelError('內容超過大小限制。', 'TOO_LARGE', 400);
    }
    if (currentBuf.equals(nextBuf)) {
      return { unchanged: true, backup: null, mtime: currentMtime, gameRel: resolved.gameRel, hash: currentHash };
    }
    const backup = await ctx.backups.add({
      kind: 'plugin-source',
      gameRel: resolved.gameRel,
      user,
      sourceAbs: resolved.abs,
    });
    const tmp = `${resolved.abs}.panel-tmp`;
    if (!isInside(resolved.rootReal, tmp)) throw new PanelError('暫存寫入路徑不合法。', 'PATH_ESCAPE', 500);
    try {
      await fs.writeFile(tmp, nextBuf);
      await replaceFile(tmp, resolved.abs);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    const newSt = await fs.stat(resolved.abs);
    return {
      unchanged: false,
      backup,
      mtime: Math.round(newSt.mtimeMs),
      gameRel: resolved.gameRel,
      hash: sha256Hex(nextBuf),
    };
  }

  api.get('/plugins/source', wrap(async (req, res) => {
    const pluginParam = typeof req.query.plugin === 'string' ? req.query.plugin : '';
    const sourceRelParam = typeof req.query.sourceRel === 'string' ? req.query.sourceRel : '';
    let resolved;
    let plugin = null;
    if (pluginParam) {
      resolved = await resolvePluginSource(pluginParam, sourceRelParam || null);
      if (!resolved) {
        throw new PanelError('此插件沒有對應的原始碼。', 'NO_SOURCE', 404);
      }
      plugin = resolved.plugin;
    } else if (sourceRelParam) {
      const explicit = await resolveExplicitSourceRel(sourceRelParam);
      if (!explicit.exists) throw new PanelError('找不到原始碼檔案。', 'NOT_FOUND', 404);
      resolved = explicit;
    } else {
      throw new PanelError('請指定插件名稱。', 'PLUGIN', 400);
    }
    const data = await readSource(resolved);
    res.json({ ok: true, plugin, ...data });
  }));

  api.post('/plugins/source', wrap(async (req, res) => {
    const body = req.body || {};
    const resolved = await resolvePluginSource(body.plugin, body.sourceRel);
    if (!resolved) {
      throw new PanelError('此插件沒有對應的原始碼。', 'NO_SOURCE', 404);
    }
    const saved = await saveSource(resolved, body, req.user.username);
    await record(req, 'plugin.source.save', true, {
      plugin: resolved.plugin,
      sourceRel: resolved.sourceRel,
      backup: saved.backup?.id || null,
      unchanged: saved.unchanged,
    });
    res.json({
      ok: true,
      plugin: resolved.plugin,
      sourceRel: resolved.sourceRel,
      unchanged: saved.unchanged,
      mtime: saved.mtime,
      hash: saved.hash,
      backup: saved.backup,
      gameRel: saved.gameRel,
    });
  }));

  api.post('/plugins/source/push', wrap(async (req, res) => {
    const body = req.body || {};
    const rawPlugin = typeof body.plugin === 'string' ? body.plugin.slice(0, 120) : '';
    const ip = clientIp(req);
    const check = await verifyReauth({
      users: ctx.users,
      lockout: ctx.lockout,
      username: req.user.username,
      ip,
      password: body.password,
    });
    if (!check.ok) {
      await record(req, 'plugin.source.push', false, {
        plugin: rawPlugin,
        committed: false,
        pushed: false,
        code: check.code,
      });
      res.status(check.status).json({
        ok: false,
        error: check.status === 429 ? lockMessage(check.retryAfterMs) : '面板密碼錯誤。',
        code: check.code,
      });
      return;
    }

    const resolved = await resolvePluginSource(body.plugin, body.sourceRel);
    if (!resolved) {
      await record(req, 'plugin.source.push', false, {
        plugin: rawPlugin,
        sourceRel: null,
        committed: false,
        pushed: false,
        code: 'NO_SOURCE',
      });
      throw new PanelError('此插件沒有對應的原始碼。', 'NO_SOURCE', 404);
    }

    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message || message.length > 200 || /[\r\n\0]/.test(message)) {
      await record(req, 'plugin.source.push', false, {
        plugin: resolved.plugin,
        sourceRel: resolved.sourceRel,
        committed: false,
        pushed: false,
        code: 'GIT_MESSAGE',
      });
      throw new PanelError('提交訊息需為單行，1 到 200 字。', 'GIT_MESSAGE', 400);
    }

    const info = await ctx.git.info();
    if (!info.isRepo) {
      await record(req, 'plugin.source.push', false, {
        plugin: resolved.plugin,
        sourceRel: resolved.sourceRel,
        committed: false,
        pushed: false,
        code: 'GIT_NO_REPO',
      });
      throw new PanelError('遊戲目錄不是 Git 存放庫，無法推送到 GitHub。', 'GIT_NO_REPO', 400);
    }
    if (!info.hasOrigin) {
      await record(req, 'plugin.source.push', false, {
        plugin: resolved.plugin,
        sourceRel: resolved.sourceRel,
        committed: false,
        pushed: false,
        code: 'GIT_NO_REMOTE',
      });
      throw new PanelError('Git 存放庫未設定 origin 遠端，無法推送到 GitHub。', 'GIT_NO_REMOTE', 400);
    }

    let commitRes;
    try {
      commitRes = await ctx.git.commit([resolved.gameRel], message);
    } catch (err) {
      const wrapped = asGitError(err);
      await record(req, 'plugin.source.push', false, {
        plugin: resolved.plugin,
        sourceRel: resolved.sourceRel,
        committed: false,
        pushed: false,
        code: wrapped.code,
      });
      throw wrapped;
    }

    // A previous attempt may have committed but failed to push (for example an auth
    // error). In that case there is nothing new to commit but the branch is still
    // ahead of its upstream, so push those pending commits instead of stopping.
    let pendingAhead = 0;
    if (commitRes.nothing) {
      try {
        const st = await ctx.git.status();
        pendingAhead = Number(st.ahead) || 0;
      } catch {
        pendingAhead = 0;
      }
    }
    const committed = !commitRes.nothing;

    if (commitRes.nothing && pendingAhead === 0) {
      await record(req, 'plugin.source.push', true, {
        plugin: resolved.plugin,
        sourceRel: resolved.sourceRel,
        committed: false,
        pushed: false,
        code: 'NOTHING_TO_COMMIT',
      });
      res.json({
        ok: true,
        plugin: resolved.plugin,
        sourceRel: resolved.sourceRel,
        committed: false,
        pushed: false,
        nothing: true,
        message: '沒有變更可提交。',
        originUrl: info.originUrl,
      });
      return;
    }

    try {
      const pushRes = await ctx.git.push();
      await record(req, 'plugin.source.push', true, {
        plugin: resolved.plugin,
        sourceRel: resolved.sourceRel,
        committed,
        pushed: true,
        pendingAhead,
      });
      res.json({
        ok: true,
        plugin: resolved.plugin,
        sourceRel: resolved.sourceRel,
        committed,
        pushed: true,
        nothing: false,
        stdout: pushRes.stdout,
        stderr: pushRes.stderr,
        originUrl: info.originUrl,
      });
    } catch (err) {
      const wrapped = isGitAuthError(err)
        ? new PanelError(
          'GitHub 推送驗證失敗。請在伺服器（DeskMiniX300）上以執行面板的使用者帳號登入 Git Credential Manager 後再試。',
          'GIT_AUTH',
          502,
        )
        : asGitError(err);
      await record(req, 'plugin.source.push', false, {
        plugin: resolved.plugin,
        sourceRel: resolved.sourceRel,
        committed,
        pushed: false,
        code: wrapped.code,
      });
      throw wrapped;
    }
  }));

  async function resolvePluginCfg(plugin, preloaded = {}) {
    const resolvedSource = preloaded.resolvedSource !== undefined
      ? preloaded.resolvedSource
      : await resolvePluginSource(plugin, null);

    if (!resolvedSource) {
      const fallback = await findCfgByPluginName(ctx.paths, plugin);
      if (fallback) {
        return {
          resolvedSource: null,
          sourceData: null,
          sourceRel: null,
          autoExec: null,
          cfgRel: fallback.cfgRel,
          cfgFile: fallback.cfgFile,
          exists: true,
          cfgRootMissing: false,
          matchedByName: true,
          matchNote: MATCH_BY_NAME_NOTE,
          reason: null,
          message: null,
        };
      }
      return {
        resolvedSource: null,
        sourceData: null,
        sourceRel: null,
        autoExec: null,
        cfgRel: null,
        cfgFile: null,
        exists: false,
        cfgRootMissing: false,
        matchedByName: false,
        matchNote: null,
        reason: 'NO_SOURCE',
        message: '無源碼，無法判斷設定檔。',
      };
    }

    const sourceData = preloaded.sourceData !== undefined
      ? preloaded.sourceData
      : await readSource(resolvedSource);
    const pluginBase = pluginBaseOf(plugin);
    const autoExec = findAutoExecConfig(sourceData.text, pluginBase);

    if (!autoExec.found || autoExec.error === 'UNRESOLVED' || autoExec.error === 'INVALID_PATH') {
      const fallback = await findCfgByPluginName(ctx.paths, plugin);
      if (fallback) {
        return {
          resolvedSource,
          sourceData,
          sourceRel: resolvedSource.sourceRel,
          autoExec,
          cfgRel: fallback.cfgRel,
          cfgFile: fallback.cfgFile,
          exists: true,
          cfgRootMissing: false,
          matchedByName: true,
          matchNote: MATCH_BY_NAME_NOTE,
          reason: null,
          message: null,
        };
      }
      let reason;
      let message;
      if (!autoExec.found) {
        reason = 'NO_AUTOEXEC';
        message = '原始碼未使用 AutoExecConfig。';
      } else if (autoExec.error === 'UNRESOLVED') {
        reason = 'UNRESOLVED';
        message = `無法解析 AutoExecConfig 設定檔名稱（${autoExec.token}），請至「檔案」分頁手動編輯。`;
      } else {
        reason = 'INVALID_PATH';
        message = 'AutoExecConfig 指定的設定檔路徑不合法。';
      }
      return {
        resolvedSource,
        sourceData,
        sourceRel: resolvedSource.sourceRel,
        autoExec,
        cfgRel: null,
        cfgFile: null,
        exists: false,
        cfgRootMissing: false,
        matchedByName: false,
        matchNote: null,
        reason,
        message,
      };
    }

    let cfgFile = null;
    let cfgRootMissing = false;
    try {
      cfgFile = await resolveCfgFile(ctx.paths, autoExec.cfgRel);
    } catch (err) {
      if (err instanceof PanelError && err.code === 'ROOT_MISSING') {
        cfgRootMissing = true;
      } else {
        throw err;
      }
    }
    const exists = !cfgRootMissing && Boolean(cfgFile && cfgFile.exists);
    return {
      resolvedSource,
      sourceData,
      sourceRel: resolvedSource.sourceRel,
      autoExec,
      cfgRel: autoExec.cfgRel,
      cfgFile,
      exists,
      cfgRootMissing,
      matchedByName: false,
      matchNote: null,
      reason: exists ? null : 'CFG_MISSING',
      message: exists ? null : '找不到設定檔（當 autoCreate 為 true 時，插件會在首次載入時自動建立）。',
    };
  }

  api.get('/plugins/info', wrap(async (req, res) => {
    const plugin = assertPluginRel(req.query.plugin);
    const binary = await ctx.plugins.statBinary(plugin);
    const resolved = await resolvePluginSource(plugin, null);
    if (!resolved) {
      const cfgInfo = await resolvePluginCfg(plugin, { resolvedSource: null });
      const cfg = cfgInfo.matchedByName
        ? {
          rel: cfgInfo.cfgRel,
          exists: true,
          matchedByName: true,
          matchNote: cfgInfo.matchNote,
          reason: null,
          message: null,
        }
        : {
          rel: null,
          exists: null,
          matchedByName: false,
          matchNote: null,
          reason: cfgInfo.reason,
          message: cfgInfo.message,
        };
      let info = null;
      let rconInfoError = null;
      if (binary && (binary.where === 'enabled' || binary.where === 'both')) {
        const rconRes = await tryRcon(buildPluginCommand('info', plugin));
        if (rconRes && rconRes.ok) {
          info = parseSmPluginInfo(rconRes.output);
          if (!info) rconInfoError = '伺服器目前未載入此插件或無回傳資訊。';
        } else if (rconRes && rconRes.error) {
          rconInfoError = rconRes.error;
        }
      }
      res.json({
        ok: true,
        plugin,
        info,
        infoSource: info ? 'rcon' : null,
        rconInfoError,
        binary,
        source: null,
        hasSource: false,
        cfg,
        cvarCount: null,
      });
      return;
    }

    const sourceData = await readSource(resolved);
    const myinfo = parseMyInfo(sourceData.text);
    const info = myinfo.found
      ? {
        found: true,
        name: myinfo.name,
        author: myinfo.author,
        description: myinfo.description,
        version: myinfo.version,
        url: myinfo.url,
        resolved: myinfo.resolved,
      }
      : null;

    const parsedCvars = await parsePluginCvarsWithIncludes(resolved, sourceData.text);
    const cfgInfo = await resolvePluginCfg(plugin, { resolvedSource: resolved, sourceData });
    const cfg = cfgInfo.cfgRel
      ? {
        rel: cfgInfo.cfgRel,
        exists: cfgInfo.exists,
        matchedByName: cfgInfo.matchedByName,
        matchNote: cfgInfo.matchNote,
        reason: cfgInfo.reason,
        message: cfgInfo.message,
      }
      : {
        rel: null,
        exists: null,
        matchedByName: false,
        matchNote: null,
        reason: cfgInfo.reason,
        message: cfgInfo.message,
      };

    res.json({
      ok: true,
      plugin,
      info,
      binary,
      source: {
        rel: resolved.sourceRel,
        size: sourceData.size,
        mtime: sourceData.mtime,
      },
      hasSource: true,
      cfg,
      cvarCount: parsedCvars.cvars.length,
    });
  }));

  api.get('/plugins/cfg', wrap(async (req, res) => {
    const plugin = assertPluginRel(req.query.plugin);
    const cfgInfo = await resolvePluginCfg(plugin);

    if (cfgInfo.reason && cfgInfo.reason !== 'CFG_MISSING') {
      res.json({
        ok: true,
        plugin,
        sourceRel: cfgInfo.sourceRel,
        reason: cfgInfo.reason,
        message: cfgInfo.message,
        autoExec: cfgInfo.autoExec,
        exists: false,
        cfgRel: null,
        matchedByName: false,
        matchNote: null,
        entries: [],
        mtime: null,
        hash: null,
        sync: emptySync(),
      });
      return;
    }

    if (cfgInfo.reason === 'CFG_MISSING') {
      const parsedCvars = await parsePluginCvarsWithIncludes(cfgInfo.resolvedSource, cfgInfo.sourceData.text);
      const computed = computeCvarSync({
        cvars: parsedCvars.cvars,
        unresolved: parsedCvars.unresolved,
        entries: [],
      });
      const canCreate = !cfgInfo.cfgRootMissing && computed.missing.some((item) => !item.unsafe);
      res.json({
        ok: true,
        plugin,
        sourceRel: cfgInfo.sourceRel,
        reason: 'CFG_MISSING',
        message: cfgInfo.message,
        autoExec: cfgInfo.autoExec,
        exists: false,
        cfgRel: cfgInfo.cfgRel,
        matchedByName: false,
        matchNote: null,
        entries: [],
        mtime: null,
        hash: null,
        sync: {
          available: true,
          canCreate,
          missing: formatSyncMissing(computed.missing),
          obsolete: [],
          skippedDontRecord: computed.skippedDontRecord,
          unresolvedCount: computed.unresolvedCount,
          notes: computed.notes,
        },
      });
      return;
    }

    const cfgData = await readCfgFile(cfgInfo.cfgFile.abs, ctx.config.limits.maxEditBytes);
    let entries = cfgData.entries;
    let sync;
    if (!cfgInfo.resolvedSource) {
      sync = {
        available: false,
        reason: 'NO_SOURCE',
        canCreate: false,
        missing: [],
        obsolete: [],
        skippedDontRecord: [],
        unresolvedCount: 0,
        notes: ['無源碼，無法與 CreateConVar 同步。'],
      };
    } else {
      const parsedCvars = await parsePluginCvarsWithIncludes(cfgInfo.resolvedSource, cfgInfo.sourceData.text);
      const sourceDescByLower = new Map();
      for (const cvar of parsedCvars.cvars) {
        const key = String(cvar.name || '').toLowerCase();
        const desc = typeof cvar.description === 'string' ? cvar.description.trim() : '';
        if (key && desc && !sourceDescByLower.has(key)) {
          sourceDescByLower.set(key, cvar.description);
        }
      }
      entries = cfgData.entries.map((entry) => {
        const srcDesc = sourceDescByLower.get(String(entry.name || '').toLowerCase()) || null;
        return srcDesc ? { ...entry, sourceDescription: srcDesc } : entry;
      });
      const computed = computeCvarSync({
        cvars: parsedCvars.cvars,
        unresolved: parsedCvars.unresolved,
        entries: cfgData.entries,
      });
      sync = {
        available: true,
        canCreate: false,
        missing: formatSyncMissing(computed.missing),
        obsolete: computed.obsolete.map((item) => ({ name: item.name, value: item.value })),
        skippedDontRecord: computed.skippedDontRecord,
        unresolvedCount: computed.unresolvedCount,
        notes: computed.notes,
      };
    }

    res.json({
      ok: true,
      plugin,
      sourceRel: cfgInfo.sourceRel,
      reason: null,
      message: null,
      autoExec: cfgInfo.autoExec,
      exists: true,
      cfgRel: cfgInfo.cfgRel,
      matchedByName: cfgInfo.matchedByName,
      matchNote: cfgInfo.matchNote,
      invalidUtf8: cfgData.invalidUtf8,
      entries,
      mtime: cfgData.mtime,
      hash: cfgData.hash,
      sync,
    });
  }));

  api.post('/plugins/cfg', wrap(async (req, res) => {
    const body = req.body || {};
    const plugin = assertPluginRel(body.plugin);
    const cfgInfo = await resolvePluginCfg(plugin);
    if (!cfgInfo.cfgFile) {
      if (cfgInfo.reason === 'NO_SOURCE') {
        throw new PanelError('無源碼，無法判斷設定檔。', 'NO_SOURCE', 404);
      }
      if (cfgInfo.reason === 'NO_AUTOEXEC') {
        throw new PanelError('原始碼未使用 AutoExecConfig。', 'NO_AUTOEXEC', 404);
      }
      if (cfgInfo.reason === 'UNRESOLVED' || cfgInfo.reason === 'INVALID_PATH') {
        throw new PanelError('AutoExecConfig 設定檔路徑無法解析或不合法。', cfgInfo.reason, 400);
      }
      throw new PanelError('目錄不存在，請檢查 config.json 的路徑設定。', 'ROOT_MISSING', 404);
    }
    if (!cfgInfo.exists) {
      throw new PanelError('找不到設定檔。', 'CFG_MISSING', 404);
    }
    const cfgFile = cfgInfo.cfgFile;
    const saved = await saveCfgFile({
      abs: cfgFile.abs,
      rootReal: cfgFile.rootReal,
      gameRel: cfgFile.gameRel,
      changes: body.changes,
      expectedHash: body.hash,
      maxBytes: ctx.config.limits.maxEditBytes,
      user: req.user.username,
      backups: ctx.backups,
    });
    const changedNames = saved.changed.map((item) => item.name);
    await record(req, 'plugin.cfg.save', true, {
      plugin,
      cfgRel: cfgInfo.cfgRel,
      matchedByName: cfgInfo.matchedByName,
      changed: changedNames,
      backup: saved.backup?.id || null,
      unchanged: saved.unchanged,
    });

    let applyResults = null;
    const valueChangedItems = saved.changed.filter((item) => item.valueChanged);
    if (body.apply === true && valueChangedItems.length > 0) {
      applyResults = [];
      for (const item of valueChangedItems) {
        if (CVAR_RE.test(item.name)) {
          const rconRes = await tryRcon(`${item.name} "${item.value}"`);
          applyResults.push({
            name: item.name,
            value: item.value,
            ok: rconRes.ok,
            skipped: false,
            output: rconRes.output || '',
            error: rconRes.error || null,
          });
        } else {
          applyResults.push({
            name: item.name,
            value: item.value,
            ok: false,
            skipped: true,
            output: '',
            error: '非標準 cvar 名稱，略過 RCON 套用。',
          });
        }
      }
      await record(req, 'plugin.cfg.apply', applyResults.every((item) => item.ok), {
        plugin,
        cfgRel: cfgInfo.cfgRel,
        matchedByName: cfgInfo.matchedByName,
        results: applyResults.map((item) => ({
          name: item.name,
          ok: item.ok,
          skipped: item.skipped,
        })),
      });
    }

    res.json({
      ok: true,
      plugin,
      cfgRel: cfgInfo.cfgRel,
      matchedByName: cfgInfo.matchedByName,
      unchanged: saved.unchanged,
      changed: changedNames,
      entries: saved.entries || null,
      hash: saved.hash,
      mtime: saved.mtime,
      backup: saved.backup,
      applyResults,
    });
  }));

  api.post('/plugins/cfg/sync', wrap(async (req, res) => {
    const body = req.body || {};
    requireConfirm(body);
    const plugin = assertPluginRel(body.plugin);
    const createMode = body.create === true;
    const addNames = normalizeNameList(body.add);
    const removeNames = createMode ? [] : normalizeNameList(body.remove);
    if (createMode && addNames.length === 0) {
      throw new PanelError('請至少勾選一個要寫入設定檔的參數。', 'BAD_SYNC', 400);
    }
    if (!createMode && addNames.length === 0 && removeNames.length === 0) {
      throw new PanelError('請至少勾選一個要新增或移除的參數。', 'BAD_SYNC', 400);
    }

    const cfgInfo = await resolvePluginCfg(plugin);
    if (!cfgInfo.resolvedSource) {
      throw new PanelError('無源碼，無法同步設定檔。', 'NO_SOURCE', 404);
    }
    if (!cfgInfo.cfgFile) {
      if (cfgInfo.reason === 'NO_AUTOEXEC') {
        throw new PanelError('原始碼未使用 AutoExecConfig。', 'NO_AUTOEXEC', 404);
      }
      if (cfgInfo.reason === 'UNRESOLVED' || cfgInfo.reason === 'INVALID_PATH') {
        throw new PanelError('AutoExecConfig 設定檔路徑無法解析或不合法。', cfgInfo.reason, 400);
      }
      throw new PanelError('目錄不存在，請檢查 config.json 的路徑設定。', 'ROOT_MISSING', 404);
    }
    const resolved = cfgInfo.resolvedSource;
    const sourceData = cfgInfo.sourceData;
    const cfgFile = cfgInfo.cfgFile;
    const cfgRel = cfgInfo.cfgRel;
    const parsedCvars = await parsePluginCvarsWithIncludes(resolved, sourceData.text);
    const maxBytes = ctx.config.limits.maxEditBytes;

    if (createMode) {
      if (cfgFile.exists) {
        throw new PanelError('設定檔已經存在，請重新載入後再同步。', 'CONFLICT', 409);
      }
      const computed = computeCvarSync({
        cvars: parsedCvars.cvars,
        unresolved: parsedCvars.unresolved,
        entries: [],
      });
      const missingByLower = new Map(computed.missing.map((item) => [item.name.toLowerCase(), item]));
      const chosen = [];
      for (const name of addNames) {
        const cvar = missingByLower.get(name.toLowerCase());
        if (!cvar || cvar.unsafe) {
          throw new PanelError(`參數「${name}」不在可新增清單中或預設值不合法。`, 'BAD_SYNC', 400);
        }
        chosen.push(cvar);
      }
      const nextText = buildNewCfg(plugin, chosen);
      const nextBuf = Buffer.from(nextText, 'utf8');
      if (nextBuf.length > maxBytes) {
        throw new PanelError('建立的設定檔超過大小限制。', 'TOO_LARGE', 400);
      }
      const parentDir = path.dirname(cfgFile.abs);
      if (!isInside(cfgFile.rootReal, parentDir)) {
        throw new PanelError('設定檔路徑不合法。', 'PATH_ESCAPE', 400);
      }
      await fs.mkdir(parentDir, { recursive: true });
      const tmp = `${cfgFile.abs}.panel-tmp`;
      if (!isInside(cfgFile.rootReal, tmp)) {
        throw new PanelError('暫存寫入路徑不合法。', 'PATH_ESCAPE', 500);
      }
      try {
        await fs.writeFile(tmp, nextBuf);
        await replaceFile(tmp, cfgFile.abs);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      const newSt = await fs.stat(cfgFile.abs);
      const added = chosen.map((item) => item.name);
      const nextHash = sha256Hex(nextBuf);
      await record(req, 'plugin.cfg.sync', true, {
        plugin,
        cfgRel,
        matchedByName: cfgInfo.matchedByName,
        added,
        removed: [],
        created: true,
        backup: null,
      });
      res.json({
        ok: true,
        plugin,
        cfgRel,
        matchedByName: cfgInfo.matchedByName,
        added,
        removed: [],
        hash: nextHash,
        mtime: Math.round(newSt.mtimeMs),
        backup: null,
      });
      return;
    }

    if (!cfgFile.exists) {
      throw new PanelError('找不到設定檔，請重新載入。', 'CONFLICT', 409);
    }
    const st = await fs.stat(cfgFile.abs);
    if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
    if (st.size > maxBytes) throw new PanelError('設定檔太大，無法編輯。', 'TOO_LARGE', 400);
    const currentBuf = await fs.readFile(cfgFile.abs);
    if (currentBuf.includes(0)) throw new PanelError('設定檔含有二進位內容，已拒絕儲存。', 'BINARY', 400);
    const currentHash = sha256Hex(currentBuf);
    if (typeof body.hash !== 'string' || !body.hash || body.hash !== currentHash) {
      throw new PanelError('設定檔已被其他程式修改，請重新載入後再同步。', 'CONFLICT', 409);
    }
    const currentText = currentBuf.toString('utf8');
    if (currentText.includes('\uFFFD')) {
      throw new PanelError('設定檔不是有效的 UTF-8 編碼，為避免毀損檔案已拒絕儲存。', 'INVALID_UTF8', 400);
    }
    const parsedCfg = parseCfg(currentText);
    const computed = computeCvarSync({
      cvars: parsedCvars.cvars,
      unresolved: parsedCvars.unresolved,
      entries: parsedCfg.entries,
    });

    const missingByLower = new Map(computed.missing.map((item) => [item.name.toLowerCase(), item]));
    const obsoleteByLower = new Map(computed.obsolete.map((item) => [item.name.toLowerCase(), item]));

    const toAdd = [];
    for (const name of addNames) {
      const cvar = missingByLower.get(name.toLowerCase());
      if (!cvar || cvar.unsafe) {
        throw new PanelError(`參數「${name}」不在可新增清單中或預設值不合法。`, 'BAD_SYNC', 400);
      }
      toAdd.push(cvar);
    }
    const toRemove = [];
    for (const name of removeNames) {
      const obs = obsoleteByLower.get(name.toLowerCase());
      if (!obs) {
        throw new PanelError(`參數「${name}」不在可移除清單中。`, 'BAD_SYNC', 400);
      }
      toRemove.push(obs.name);
    }

    let nextText = currentText;
    let removed = [];
    if (toRemove.length > 0) {
      const remRes = removeCvarsFromCfg(nextText, toRemove);
      nextText = remRes.text;
      removed = remRes.removed;
    }
    if (toAdd.length > 0) {
      nextText = appendCvarsToCfg(nextText, toAdd);
    }
    const added = toAdd.map((item) => item.name);

    const nextBuf = Buffer.from(nextText, 'utf8');
    if (nextBuf.length > maxBytes) {
      throw new PanelError('同步後的設定檔超過大小限制。', 'TOO_LARGE', 400);
    }
    const backup = await ctx.backups.add({
      kind: 'plugin-cfg-sync',
      gameRel: cfgFile.gameRel,
      user: req.user.username,
      sourceAbs: cfgFile.abs,
    });
    const tmp = `${cfgFile.abs}.panel-tmp`;
    if (!isInside(cfgFile.rootReal, tmp)) {
      throw new PanelError('暫存寫入路徑不合法。', 'PATH_ESCAPE', 500);
    }
    try {
      await fs.writeFile(tmp, nextBuf);
      await replaceFile(tmp, cfgFile.abs);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    const newSt = await fs.stat(cfgFile.abs);
    const nextHash = sha256Hex(nextBuf);
    await record(req, 'plugin.cfg.sync', true, {
      plugin,
      cfgRel,
      matchedByName: cfgInfo.matchedByName,
      added,
      removed,
      created: false,
      backup: backup.id,
    });
    res.json({
      ok: true,
      plugin,
      cfgRel,
      matchedByName: cfgInfo.matchedByName,
      added,
      removed,
      hash: nextHash,
      mtime: Math.round(newSt.mtimeMs),
      backup,
    });
  }));

  api.get('/plugins/files', wrap(async (req, res) => {
    const plugin = assertPluginRel(req.query.plugin);
    const linked = await ctx.pluginFiles.list(plugin);
    const maxBytes = ctx.config.limits.maxEditBytes;
    const files = [];

    for (const entry of linked) {
      const textLike = isTextLikeName(entry.gameRel);
      let exists = false;
      let size = null;
      let mtime = null;
      let kind = 'missing';
      try {
        const resolved = await resolveInside(ctx.paths.gameDir, entry.gameRel);
        if (resolved.exists) {
          const st = await fs.lstat(resolved.abs);
          if (!st.isSymbolicLink() && st.isFile()) {
            exists = true;
            size = st.size;
            mtime = Math.round(st.mtimeMs);
            if (!textLike) {
              kind = 'binary';
            } else if (st.size > maxBytes) {
              kind = 'text';
            } else {
              const buf = await fs.readFile(resolved.abs);
              const noExt = !extensionOf(entry.gameRel);
              if (looksLikeBinary(buf, { strict: noExt })) {
                kind = 'binary';
              } else if (isValidUtf8(buf)) {
                const rawText = buf.toString('utf8');
                const parsed = parseCfg(rawText);
                kind = isCvarCfgContent(rawText, parsed) ? 'cvar' : 'text';
              } else {
                kind = 'text';
              }
            }
          }
        }
      } catch {
        exists = false;
        size = null;
        mtime = null;
        kind = 'missing';
      }
      files.push({
        gameRel: entry.gameRel,
        addedAt: entry.addedAt,
        addedBy: entry.addedBy,
        exists,
        size,
        mtime,
        textLike,
        kind,
        outOfScope: Boolean(entry.outOfScope),
      });
    }

    let primaryCfgGameRel = null;
    let sourceText = null;
    try {
      const cfgInfo = await resolvePluginCfg(plugin);
      if (cfgInfo.cfgFile && cfgInfo.cfgFile.gameRel) {
        primaryCfgGameRel = cfgInfo.cfgFile.gameRel;
      } else if (cfgInfo.cfgRel) {
        primaryCfgGameRel = `cfg/${cfgInfo.cfgRel}`;
      }
      if (cfgInfo.sourceData && typeof cfgInfo.sourceData.text === 'string') {
        sourceText = cfgInfo.sourceData.text;
      }
    } catch {
      // Ignore unreadable source/cfg when generating suggestions
    }

    const suggestions = await findPluginFileSuggestions({
      gameDir: ctx.paths.gameDir,
      pluginRel: plugin,
      sourceText,
      primaryCfgGameRel,
      linkedGameRels: linked.map((entry) => entry.gameRel),
    });

    res.json({
      ok: true,
      plugin,
      files,
      suggestions,
    });
  }));

  api.get('/plugins/files/browse', wrap(async (req, res) => {
    const rel = typeof req.query.path === 'string' ? req.query.path : '';
    const listing = await listPluginExtraBrowse(ctx.paths.gameDir, rel, {
      maxListEntries: ctx.config.limits.maxListEntries,
    });
    res.json({ ok: true, ...listing });
  }));

  api.get('/plugins/files/preview', wrap(async (req, res) => {
    const rel = typeof req.query.path === 'string' ? req.query.path : '';
    if (!rel.trim()) {
      throw new PanelError('請先選取要預覽的檔案。', 'BAD_REQUEST', 400);
    }
    const preview = await previewPluginExtraFile(ctx.paths.gameDir, rel, {
      maxBytes: ctx.config.limits.maxEditBytes,
    });
    res.json({ ok: true, ...preview });
  }));

  api.post('/plugins/files/link', wrap(async (req, res) => {
    const body = req.body || {};
    const rawPlugin = typeof body.plugin === 'string' ? body.plugin.slice(0, 160) : '';
    const rawPath = typeof body.path === 'string' ? body.path.slice(0, 240) : '';
    try {
      requireConfirm(body);
      const plugin = assertPluginRel(body.plugin);
      const result = await ctx.pluginFiles.link(plugin, body.path, req.user.username);
      await record(req, 'plugin.files.link', true, {
        plugin,
        gameRel: result.entry.gameRel,
        added: result.added,
      });
      res.json({
        ok: true,
        plugin,
        file: result.entry,
        added: result.added,
      });
    } catch (err) {
      await record(req, 'plugin.files.link', false, {
        plugin: rawPlugin,
        gameRel: rawPath,
        code: err.code || 'LINK',
      });
      throw err;
    }
  }));

  api.post('/plugins/files/link-batch', wrap(async (req, res) => {
    const body = req.body || {};
    const rawPlugin = typeof body.plugin === 'string' ? body.plugin.slice(0, 160) : '';
    const rawCount = Array.isArray(body.paths) ? body.paths.length : 0;
    try {
      requireConfirm(body);
      const plugin = assertPluginRel(body.plugin);
      const result = await ctx.pluginFiles.linkMany(plugin, body.paths, req.user.username);
      await record(req, 'plugin.files.link', true, {
        plugin,
        batch: true,
        count: result.files.length,
        addedCount: result.addedCount,
        skippedCount: result.skippedCount,
        gameRels: result.files.map((f) => f.gameRel).slice(0, 20),
      });
      res.json({
        ok: true,
        plugin,
        files: result.files,
        addedCount: result.addedCount,
        skippedCount: result.skippedCount,
      });
    } catch (err) {
      await record(req, 'plugin.files.link', false, {
        plugin: rawPlugin,
        batch: true,
        count: rawCount,
        code: err.code || 'LINK_BATCH',
      });
      throw err;
    }
  }));

  api.post('/plugins/files/unlink', wrap(async (req, res) => {
    const body = req.body || {};
    const rawPlugin = typeof body.plugin === 'string' ? body.plugin.slice(0, 160) : '';
    const rawPath = typeof body.path === 'string' ? body.path.slice(0, 240) : '';
    try {
      requireConfirm(body);
      const plugin = assertPluginRel(body.plugin);
      const result = await ctx.pluginFiles.unlink(plugin, body.path);
      await record(req, 'plugin.files.unlink', true, {
        plugin,
        gameRel: result.gameRel,
        removed: result.removed,
      });
      res.json({
        ok: true,
        plugin,
        gameRel: result.gameRel,
        removed: result.removed,
      });
    } catch (err) {
      await record(req, 'plugin.files.unlink', false, {
        plugin: rawPlugin,
        gameRel: rawPath,
        code: err.code || 'UNLINK',
      });
      throw err;
    }
  }));

  api.get('/plugins/files/content', wrap(async (req, res) => {
    const plugin = assertPluginRel(req.query.plugin);
    const resolved = await ctx.pluginFiles.resolve(plugin, req.query.path);
    if (!resolved.linked) {
      throw new PanelError('此檔案未連結至此插件。', 'NOT_LINKED', 404);
    }
    if (!resolved.exists) {
      throw new PanelError('找不到檔案。', 'NOT_FOUND', 404);
    }
    const st = await fs.stat(resolved.abs);
    if (!st.isFile()) {
      throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
    }
    const size = st.size;
    const mtime = Math.round(st.mtimeMs);
    const gameRel = resolved.gameRel;

    if (!isTextLikeName(gameRel)) {
      res.json({ ok: true, readable: false, reason: 'BINARY', size, mtime, gameRel });
      return;
    }
    if (size > ctx.config.limits.maxEditBytes) {
      res.json({ ok: true, readable: false, reason: 'TOO_LARGE', size, mtime, gameRel });
      return;
    }
    const buf = await fs.readFile(resolved.abs);
    const noExt = !extensionOf(gameRel);
    if (looksLikeBinary(buf, { strict: noExt })) {
      res.json({ ok: true, readable: false, reason: 'BINARY', size, mtime, gameRel });
      return;
    }
    const invalidUtf8 = !isValidUtf8(buf);
    const hash = sha256Hex(buf);
    const rawText = buf.toString('utf8');
    const bom = rawText.charCodeAt(0) === 0xfeff;
    const bodyText = bom ? rawText.slice(1) : rawText;
    const nl = analyzeNewlines(bodyText);
    const parsed = parseCfg(rawText);
    const isCvar = !invalidUtf8 && isCvarCfgContent(rawText, parsed);

    res.json({
      ok: true,
      readable: true,
      invalidUtf8,
      text: bodyText.replace(/\r\n/g, '\n'),
      newline: nl === '\r\n' ? 'crlf' : 'lf',
      bom,
      hash,
      mtime,
      size,
      gameRel,
      editor: isCvar ? 'cvar' : 'text',
      ...(isCvar ? {
        entries: parsed.entries.map(serializeCfgEntry),
      } : {}),
    });
  }));

  const ownerGuard = requireFileOwner || ((_req, _res, next) => next());
  api.post('/plugins/files/save', ownerGuard, wrap(async (req, res) => {
    const body = req.body || {};
    const plugin = assertPluginRel(body.plugin);
    const resolved = await ctx.pluginFiles.resolve(plugin, body.path);
    if (!resolved.linked) {
      throw new PanelError('此檔案未連結至此插件。', 'NOT_LINKED', 404);
    }
    if (!resolved.exists) {
      throw new PanelError('找不到檔案。', 'NOT_FOUND', 404);
    }
    const gameRel = resolved.gameRel;
    if (!isTextLikeName(gameRel)) {
      throw new PanelError('這個副檔名不允許編輯。', 'EXT_DENIED', 400);
    }
    const maxBytes = ctx.config.limits.maxEditBytes;
    const st = await fs.stat(resolved.abs);
    if (!st.isFile()) throw new PanelError('這不是檔案。', 'NOT_FILE', 400);
    if (st.size > maxBytes) throw new PanelError('檔案太大，無法在面板編輯。', 'TOO_LARGE', 400);

    const currentMtime = Math.round(st.mtimeMs);
    const currentBuf = await fs.readFile(resolved.abs);
    if (looksLikeBinary(currentBuf, { strict: !extensionOf(gameRel) })) {
      throw new PanelError('檔案含有二進位內容，無法在面板編輯。', 'BINARY', 400);
    }
    if (!isValidUtf8(currentBuf)) {
      throw new PanelError('檔案不是有效的 UTF-8 編碼，為避免毀損檔案已拒絕儲存。', 'INVALID_UTF8', 400);
    }
    const currentHash = sha256Hex(currentBuf);

    const hasHash = typeof body.hash === 'string' && body.hash.length > 0;
    const hasMtime = body.baseMtime != null;
    if (!hasHash && !hasMtime) {
      throw new PanelError('缺少版本檢查資訊，請重新載入後再儲存。', 'CONFLICT', 409);
    }
    if (hasHash && body.hash !== currentHash) {
      throw new PanelError('檔案已被其他程式修改，請重新載入後再儲存。', 'CONFLICT', 409);
    }
    if (hasMtime && Math.abs(Number(body.baseMtime) - currentMtime) > 2) {
      throw new PanelError('檔案已被其他程式修改，請重新載入後再儲存。', 'CONFLICT', 409);
    }

    const currentText = currentBuf.toString('utf8');
    let nextBuf;
    let changedNames = null;
    let nextEntries = null;

    if (Array.isArray(body.changes)) {
      const { text: nextText, changed } = applyCfgChanges(currentText, body.changes);
      changedNames = changed.map((item) => item.name);
      if (changed.length === 0) {
        await record(req, 'plugin.files.save', true, {
          plugin,
          gameRel,
          unchanged: true,
          backup: null,
          changed: [],
        });
        res.json({
          ok: true,
          plugin,
          gameRel,
          unchanged: true,
          changed: [],
          hash: currentHash,
          mtime: currentMtime,
          backup: null,
        });
        return;
      }
      nextBuf = Buffer.from(nextText, 'utf8');
      nextEntries = parseCfg(nextText).entries.map(serializeCfgEntry);
    } else if (typeof body.text === 'string') {
      if (body.text.includes('\0')) {
        throw new PanelError('內容含有不允許的字元。', 'BINARY', 400);
      }
      const currentBom = currentText.charCodeAt(0) === 0xfeff;
      const currentNewline = analyzeNewlines(currentBom ? currentText.slice(1) : currentText) === '\r\n' ? 'crlf' : 'lf';
      const newline = body.newline === 'crlf' || body.newline === 'lf' ? body.newline : currentNewline;
      const bom = typeof body.bom === 'boolean' ? body.bom : currentBom;
      const nlStr = newline === 'crlf' ? '\r\n' : '\n';
      let out = applyNewline(body.text, nlStr);
      if (bom) out = `\uFEFF${out}`;
      nextBuf = Buffer.from(out, 'utf8');
      if (currentBuf.equals(nextBuf)) {
        await record(req, 'plugin.files.save', true, {
          plugin,
          gameRel,
          unchanged: true,
          backup: null,
        });
        res.json({
          ok: true,
          plugin,
          gameRel,
          unchanged: true,
          hash: currentHash,
          mtime: currentMtime,
          backup: null,
        });
        return;
      }
    } else {
      throw new PanelError('內容格式不正確。', 'BAD_TEXT', 400);
    }

    if (nextBuf.length > maxBytes) {
      throw new PanelError('儲存後的內容超過大小限制。', 'TOO_LARGE', 400);
    }

    const backup = await ctx.backups.add({
      kind: 'plugin-file-save',
      gameRel,
      user: req.user.username,
      sourceAbs: resolved.abs,
    });
    const tmp = `${resolved.abs}.panel-tmp`;
    if (!isInside(resolved.rootReal, tmp)) {
      throw new PanelError('暫存寫入路徑不合法。', 'PATH_ESCAPE', 500);
    }
    try {
      await fs.writeFile(tmp, nextBuf);
      await replaceFile(tmp, resolved.abs);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    const newSt = await fs.stat(resolved.abs);
    const nextHash = sha256Hex(nextBuf);
    await record(req, 'plugin.files.save', true, {
      plugin,
      gameRel,
      unchanged: false,
      backup: backup.id,
      ...(changedNames ? { changed: changedNames } : {}),
    });
    res.json({
      ok: true,
      plugin,
      gameRel,
      unchanged: false,
      hash: nextHash,
      mtime: Math.round(newSt.mtimeMs),
      backup,
      ...(changedNames ? { changed: changedNames } : {}),
      ...(nextEntries ? { entries: nextEntries } : {}),
    });
  }));

  function translationsDirOf() {
    return path.join(ctx.paths.gameDir, 'addons', 'sourcemod', 'translations');
  }

  async function detectTranslationsForPlugin(plugin) {
    const resolved = await resolvePluginSource(plugin, null);
    let sourceText = null;
    if (resolved) {
      const sourceData = await readSource(resolved);
      sourceText = sourceData.text;
    }
    return detectPluginTranslations({
      translationsDir: translationsDirOf(),
      pluginRel: plugin,
      hasSource: Boolean(resolved),
      sourceText,
    });
  }

  function serializeTranslationFilePayload(plugin, info, canEdit) {
    return {
      ok: true,
      plugin,
      name: info.name,
      core: info.core,
      rel: info.rel,
      readOnly: info.readOnly,
      fileReadOnly: info.fileReadOnly,
      readOnlyReason: info.readOnlyReason,
      canEdit,
      invalidUtf8: info.invalidUtf8,
      binary: info.binary,
      tooLarge: info.tooLarge,
      parseError: info.parseError,
      version: info.version,
      phraseCount: info.phraseCount,
      truncated: info.truncated,
      storageDefault: info.storageDefault,
      phrases: info.phrases,
      languages: info.languages,
      warnings: info.warnings,
      notes: info.notes,
    };
  }

  api.get('/plugins/translations', wrap(async (req, res) => {
    const plugin = assertPluginRel(req.query.plugin);
    const canEdit = req.user.role === 'owner';
    const translationsDir = translationsDirOf();
    const { languages: cfgLanguages } = await loadLanguagesConfig(ctx.paths.sourcemodConfigs);
    const detectedInfo = await detectTranslationsForPlugin(plugin);

    const files = [];
    for (const fileName of detectedInfo.fileNames) {
      let info;
      try {
        info = await inspectTranslationFile({
          translationsDir,
          fileName,
          cfgLanguages,
          maxBytes: ctx.config.limits.maxEditBytes,
          canEdit,
        });
      } catch (err) {
        if (err instanceof PanelError && err.code === 'PATH_ESCAPE') {
          files.push({
            name: fileName,
            core: isCoreTranslationFile(fileName),
            exists: false,
            missing: true,
            symlink: true,
            rel: `addons/sourcemod/translations/${fileName}`,
            size: null,
            mtime: null,
            invalidUtf8: false,
            binary: false,
            tooLarge: false,
            parseError: null,
            phraseCount: 0,
            languages: [],
          });
          continue;
        }
        throw err;
      }

      if (!info.exists) {
        files.push({
          name: info.name,
          core: info.core,
          exists: false,
          missing: true,
          rel: info.rel,
          size: null,
          mtime: null,
          invalidUtf8: false,
          binary: false,
          tooLarge: false,
          parseError: null,
          phraseCount: 0,
          languages: [],
        });
      } else {
        files.push({
          name: info.name,
          core: info.core,
          exists: true,
          missing: false,
          rel: info.rel,
          size: info.size,
          mtime: info.mtime,
          invalidUtf8: info.invalidUtf8,
          binary: info.binary,
          tooLarge: info.tooLarge,
          parseError: info.parseError,
          phraseCount: info.phraseCount,
          languages: info.languagesWithData,
        });
      }
    }

    res.json({
      ok: true,
      plugin,
      detected: detectedInfo.detected,
      reason: detectedInfo.reason,
      message: detectedInfo.message,
      files,
      languages: cfgLanguages,
      unresolvedCount: detectedInfo.unresolvedCount,
      canEdit,
    });
  }));

  api.get('/plugins/translations/file', wrap(async (req, res) => {
    const plugin = assertPluginRel(req.query.plugin);
    const fileParam = assertTranslationFileParam(req.query.file);
    const canEdit = req.user.role === 'owner';
    const detectedInfo = await detectTranslationsForPlugin(plugin);
    const matchedFile = detectedInfo.fileNames.find(
      (name) => name.toLowerCase() === fileParam.toLowerCase(),
    );
    if (!matchedFile) {
      throw new PanelError('此翻譯檔不屬於這個插件。', 'NOT_LINKED', 404);
    }

    const { languages: cfgLanguages } = await loadLanguagesConfig(ctx.paths.sourcemodConfigs);
    const info = await inspectTranslationFile({
      translationsDir: translationsDirOf(),
      fileName: matchedFile,
      cfgLanguages,
      maxBytes: ctx.config.limits.maxEditBytes,
      canEdit,
    });
    if (!info.exists) {
      throw new PanelError('找不到這個翻譯檔。', 'NOT_FOUND', 404);
    }

    res.json(serializeTranslationFilePayload(plugin, info, canEdit));
  }));

  api.post('/plugins/translations/save', ownerGuard, wrap(async (req, res) => {
    const body = req.body || {};
    const rawPlugin = typeof body.plugin === 'string' ? body.plugin.slice(0, 160) : '';
    const rawFile = typeof body.file === 'string' ? body.file.slice(0, 160) : '';
    try {
      requireConfirm(body);
      const plugin = assertPluginRel(body.plugin);
      const fileParam = assertTranslationFileParam(body.file);
      const detectedInfo = await detectTranslationsForPlugin(plugin);
      const matchedFile = detectedInfo.fileNames.find(
        (name) => name.toLowerCase() === fileParam.toLowerCase(),
      );
      if (!matchedFile) {
        throw new PanelError('此翻譯檔不屬於這個插件。', 'NOT_LINKED', 404);
      }

      const translationsDir = translationsDirOf();
      const { languages: cfgLanguages } = await loadLanguagesConfig(ctx.paths.sourcemodConfigs);
      const saved = await saveTranslationChanges({
        translationsDir,
        fileName: matchedFile,
        expectedVersion: body.version,
        changes: body.changes,
        cfgLanguages,
        maxBytes: ctx.config.limits.maxEditBytes,
        user: req.user.username,
        backups: ctx.backups,
      });

      const refreshed = await inspectTranslationFile({
        translationsDir,
        fileName: matchedFile,
        cfgLanguages,
        maxBytes: ctx.config.limits.maxEditBytes,
        canEdit: true,
      });

      await record(req, 'plugin.translations.save', true, {
        plugin,
        file: saved.actualName,
        unchanged: saved.unchanged,
        changedCount: saved.changedCount,
        langs: saved.langs,
        written: saved.written,
        backup: saved.backups.map((b) => b.id),
      });

      res.json({
        ...serializeTranslationFilePayload(plugin, refreshed, true),
        unchanged: saved.unchanged,
        changedCount: saved.changedCount,
        written: saved.written,
        backups: saved.backups,
      });
    } catch (err) {
      await record(req, 'plugin.translations.save', false, {
        plugin: rawPlugin,
        file: rawFile,
        code: err.code || 'TRANSLATION_SAVE',
      });
      throw err;
    }
  }));

  api.post('/plugins/translations/reload', ownerGuard, wrap(async (req, res) => {
    const command = 'sm_reload_translations';
    try {
      requireConfirm(req.body);
      const rconRes = await tryRcon(command);
      if (!rconRes.ok) {
        await record(req, 'plugin.translations.reload', false, {
          command,
          output: '',
          code: rconRes.code || 'RCON',
          error: rconRes.error || 'RCON',
        });
        throw new PanelError('RCON 無法連線，無法重新載入翻譯（伺服器可能未啟動）。', 'RCON', 502);
      }
      const output = rconRes.output || '';
      await record(req, 'plugin.translations.reload', true, {
        command,
        output: output.trim().slice(0, 300),
      });
      res.json({ ok: true, command, output });
    } catch (err) {
      if (err.code !== 'RCON') {
        await record(req, 'plugin.translations.reload', false, {
          command,
          code: err.code || 'RELOAD',
        });
      }
      throw err;
    }
  }));
}

module.exports = { registerPluginDetailRoutes };
