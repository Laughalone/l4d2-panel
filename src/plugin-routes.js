'use strict';

const fs = require('fs/promises');
const path = require('path');
const { PanelError } = require('./errors');
const { assertPluginFileName, assertSourceRel, resolveInside, isInside } = require('./safe-path');
const { verifyReauth } = require('./reauth');
const { clientIp } = require('./http-util');
const { analyzeNewlines, applyNewline } = require('./textutil');
const { isGitAuthError } = require('./gitops');
const {
  findAutoExecConfig,
  resolveCfgFile,
  readCfgFile,
  saveCfgFile,
  sha256Hex,
} = require('./plugin-cfg');

const CVAR_RE = /^[A-Za-z0-9_.]{1,64}$/;

async function replaceFile(tmp, dest) {
  try {
    await fs.rename(tmp, dest);
  } catch (err) {
    if (err.code !== 'EXDEV' && err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
    await fs.copyFile(tmp, dest);
    await fs.rm(tmp, { force: true });
  }
}

function registerPluginDetailRoutes(api, ctx, { record, wrap, lockMessage, asGitError, tryRcon }) {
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
    const plugin = assertPluginFileName(pluginName, '.smx');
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

  api.get('/plugins/cfg', wrap(async (req, res) => {
    const plugin = assertPluginFileName(req.query.plugin, '.smx');
    const resolved = await resolvePluginSource(plugin, null);
    if (!resolved) {
      res.json({
        ok: true,
        plugin,
        sourceRel: null,
        reason: 'NO_SOURCE',
        message: '無源碼，無法判斷設定檔。',
        autoExec: null,
        exists: false,
        cfgRel: null,
        entries: [],
        mtime: null,
        hash: null,
      });
      return;
    }
    const sourceData = await readSource(resolved);
    const pluginBase = plugin.replace(/\.smx$/i, '');
    const autoExec = findAutoExecConfig(sourceData.text, pluginBase);
    if (!autoExec.found) {
      res.json({
        ok: true,
        plugin,
        sourceRel: resolved.sourceRel,
        reason: 'NO_AUTOEXEC',
        message: '原始碼未使用 AutoExecConfig。',
        autoExec,
        exists: false,
        cfgRel: null,
        entries: [],
        mtime: null,
        hash: null,
      });
      return;
    }
    if (autoExec.error === 'UNRESOLVED') {
      res.json({
        ok: true,
        plugin,
        sourceRel: resolved.sourceRel,
        reason: 'UNRESOLVED',
        message: `無法解析 AutoExecConfig 設定檔名稱（${autoExec.token}），請至「檔案」分頁手動編輯。`,
        autoExec,
        exists: false,
        cfgRel: null,
        entries: [],
        mtime: null,
        hash: null,
      });
      return;
    }
    if (autoExec.error === 'INVALID_PATH') {
      res.json({
        ok: true,
        plugin,
        sourceRel: resolved.sourceRel,
        reason: 'INVALID_PATH',
        message: 'AutoExecConfig 指定的設定檔路徑不合法。',
        autoExec,
        exists: false,
        cfgRel: null,
        entries: [],
        mtime: null,
        hash: null,
      });
      return;
    }

    let cfgFile;
    try {
      cfgFile = await resolveCfgFile(ctx.paths, autoExec.cfgRel);
    } catch (err) {
      if (err instanceof PanelError && err.code === 'ROOT_MISSING') {
        res.json({
          ok: true,
          plugin,
          sourceRel: resolved.sourceRel,
          reason: 'CFG_MISSING',
          message: '找不到設定檔（當 autoCreate 為 true 時，插件會在首次載入時自動建立）。',
          autoExec,
          exists: false,
          cfgRel: autoExec.cfgRel,
          entries: [],
          mtime: null,
          hash: null,
        });
        return;
      }
      throw err;
    }

    if (!cfgFile.exists) {
      res.json({
        ok: true,
        plugin,
        sourceRel: resolved.sourceRel,
        reason: 'CFG_MISSING',
        message: '找不到設定檔（當 autoCreate 為 true 時，插件會在首次載入時自動建立）。',
        autoExec,
        exists: false,
        cfgRel: autoExec.cfgRel,
        entries: [],
        mtime: null,
        hash: null,
      });
      return;
    }

    const cfgData = await readCfgFile(cfgFile.abs, ctx.config.limits.maxEditBytes);
    res.json({
      ok: true,
      plugin,
      sourceRel: resolved.sourceRel,
      reason: null,
      message: null,
      autoExec,
      exists: true,
      cfgRel: autoExec.cfgRel,
      invalidUtf8: cfgData.invalidUtf8,
      entries: cfgData.entries,
      mtime: cfgData.mtime,
      hash: cfgData.hash,
    });
  }));

  api.post('/plugins/cfg', wrap(async (req, res) => {
    const body = req.body || {};
    const plugin = assertPluginFileName(body.plugin, '.smx');
    const resolved = await resolvePluginSource(plugin, null);
    if (!resolved) {
      throw new PanelError('無源碼，無法判斷設定檔。', 'NO_SOURCE', 404);
    }
    const sourceData = await readSource(resolved);
    const pluginBase = plugin.replace(/\.smx$/i, '');
    const autoExec = findAutoExecConfig(sourceData.text, pluginBase);
    if (!autoExec.found) {
      throw new PanelError('原始碼未使用 AutoExecConfig。', 'NO_AUTOEXEC', 404);
    }
    if (autoExec.error) {
      throw new PanelError('AutoExecConfig 設定檔路徑無法解析或不合法。', autoExec.error, 400);
    }
    const cfgFile = await resolveCfgFile(ctx.paths, autoExec.cfgRel);
    if (!cfgFile.exists) {
      throw new PanelError('找不到設定檔。', 'CFG_MISSING', 404);
    }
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
      cfgRel: autoExec.cfgRel,
      changed: changedNames,
      backup: saved.backup?.id || null,
      unchanged: saved.unchanged,
    });

    let applyResults = null;
    if (body.apply === true && saved.changed.length > 0) {
      applyResults = [];
      for (const item of saved.changed) {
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
        cfgRel: autoExec.cfgRel,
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
      cfgRel: autoExec.cfgRel,
      unchanged: saved.unchanged,
      changed: changedNames,
      hash: saved.hash,
      mtime: saved.mtime,
      backup: saved.backup,
      applyResults,
    });
  }));
}

module.exports = { registerPluginDetailRoutes };
