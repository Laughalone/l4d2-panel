'use strict';

const { createPublicFeed, getFeedPluginState, FEED_PLUGIN_BASE, FEED_PLUGIN_SMX, FEED_PLUGIN_SP, FEED_PLUGIN_SOURCE_URL } = require('./public-feed');
const { atomicWrite } = require('./atomic');

const fs = require('fs/promises');
const path = require('path');
const express = require('express');
const { PanelError, explainFsError } = require('./errors');
const { normalizeAuditScope } = require('./audit');
const { normalizeRelative, isInside, assertPluginRel } = require('./safe-path');
const { buildPluginCommand } = require('./plugin-actions');
const { redactLaunchArgs, redactLaunchRecord } = require('./launch');
const { listMaps, resolveOfficialMap } = require('./maps');
const { verifyReauth } = require('./reauth');
const { registerAccountRoutes } = require('./accounts-routes');
const { registerPluginDetailRoutes } = require('./plugin-routes');
const { registerPluginInstallerRoutes } = require('./plugin-installer-routes');
const { registerServerBackupRoutes } = require('./server-backup-routes');
const { registerPlatformRoutes } = require('./platform-routes');
const { registerWorkshopRoutes } = require('./workshop-routes');
const { createFastDlMiddleware } = require('./fastdl');
const {
  parseUserId,
  parseBanMinutes,
  sanitizeReason,
  findHumanPlayer,
  hasSourceModPlugin,
  buildKickCommands,
  buildBanCommands,
} = require('./player-actions');
const { armPanelExit } = require('./update/restart');
const {
  readCookies,
  serializeCookie,
  appendSetCookie,
  clientIp,
  sameOrigin,
  timingEqual,
  securityHeaders,
} = require('./http-util');

function wrap(fn) {
  return (req, res, next) => {
    try {
      Promise.resolve(fn(req, res, next)).catch(next);
    } catch (err) {
      next(err);
    }
  };
}

function requireConfirm(body) {
  if (!body || body.confirm !== true) {
    throw new PanelError('請在介面上確認後再執行這個動作。', 'CONFIRM', 400);
  }
}

function assertMapName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_]{1,64}$/.test(name)) {
    throw new PanelError('地圖名稱不合法。', 'MAP', 400);
  }
}

function redactCommand(command) {
  return String(command).replace(/(rcon_password\s+)("[^"]*"|\S+)/gi, '$1***');
}

function asGitError(err) {
  if (err instanceof PanelError) return err;
  const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join('\n').trim();
  return new PanelError(detail.slice(0, 4000) || 'Git 指令失敗。', 'GIT', 502);
}

function lockMessage(retryAfterMs) {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60000));
  return `登入失敗次數過多，請於 ${minutes} 分鐘後再試。`;
}

function createApp(ctx) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.set('etag', false);
  app.use(securityHeaders);
  const defaultJsonParser = express.json({ limit: '1500kb' });
  app.use((req, res, next) => {
    if (
      req.path === '/api/plugins/install/stage-upload'
      || req.path === '/api/plugins/install/add-files'
      || req.path === '/api/server-backups/upload'
      || req.originalUrl === '/fastdl'
      || req.originalUrl.startsWith('/fastdl/')
      || req.originalUrl.startsWith('/fastdl?')
    ) {
      return next();
    }
    return defaultJsonParser(req, res, next);
  });
  app.use((req, res, next) => {
    req.cookies = readCookies(req.headers.cookie);
    if (!req.cookies.l4d2_csrf) {
      const token = require('crypto').randomBytes(32).toString('hex');
      appendSetCookie(res, serializeCookie('l4d2_csrf', token, { httpOnly: false, maxAge: 3600 }));
    }
    next();
  });
  if (!ctx.config.quiet) {
    app.use((req, res, next) => {
      const started = Date.now();
      res.on('finish', () => {
        if (req.path === '/api/health') return;
        console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - started}ms`);
      });
      next();
    });
  }

  async function record(req, action, ok, detail) {
    try {
      const actor = req.user?.username
        || (typeof detail?.username === 'string' && detail.username.trim() ? detail.username.trim() : 'unknown');
      await ctx.audit.write({
        user: actor,
        ip: clientIp(req),
        action,
        ok,
        detail: detail || {},
      });
    } catch (err) {
      if (!ctx.config.quiet) console.error(`稽核寫入失敗：${err.message}`);
    }
  }

  function makeRequireOwner(auditAction, message) {
    return (req, res, next) => {
      if (req.user && req.user.role === 'owner') {
        next();
        return;
      }
      Promise.resolve(record(req, auditAction, false, {
        code: 'FORBIDDEN',
        method: req.method,
        path: req.path,
      })).finally(() => {
        res.status(403).json({
          ok: false,
          error: message,
          code: 'FORBIDDEN',
        });
      });
    };
  }

  const requireTlsOwner = makeRequireOwner('tls.denied', '只有擁有者可以管理 HTTPS 憑證。');
  const requireFileOwner = makeRequireOwner('file.denied', '只有擁有者可以修改檔案。');
  const requireLaunchOwner = makeRequireOwner('launch.denied', '只有擁有者可以修改伺服器啟動參數。');
  const requireWorkshopOwner = makeRequireOwner('workshop.denied', '只有擁有者可以刪除 VPK 或修改 steamcmd 設定。');
  const requireUpdateOwner = makeRequireOwner('update.denied', '只有擁有者可以檢查或管理面板更新。');

  function editableGameRel(gameRel) {
    const parts = normalizeRelative(gameRel);
    const abs = path.resolve(ctx.paths.gameDir, ...parts);
    if (!isInside(ctx.paths.gameDir, abs)) throw new PanelError('路徑超出遊戲目錄。', 'PATH_ESCAPE', 400);
    const allowed = Object.values(ctx.paths.allow).some((root) => isInside(root, abs));
    if (!allowed) throw new PanelError('只能提交允許編輯目錄內的檔案。', 'GIT_PATH', 400);
    return parts.join('/');
  }

  function restorableGameRel(gameRel) {
    const parts = normalizeRelative(gameRel);
    const abs = path.resolve(ctx.paths.gameDir, ...parts);
    if (!isInside(ctx.paths.gameDir, abs)) throw new PanelError('路徑不在允許的目錄內。', 'PATH_ESCAPE', 400);
    const allowed = isInside(ctx.paths.plugins, abs) || Object.values(ctx.paths.allow).some((root) => isInside(root, abs));
    if (!allowed) throw new PanelError('這個備份不能從面板還原。', 'PATH_ESCAPE', 400);
    return parts.join('/');
  }

  async function tryRcon(command) {
    try {
      return { ok: true, output: await ctx.rcon.exec(command) };
    } catch (err) {
      return { ok: false, error: err.message, code: err.code || 'RCON' };
    }
  }

  const publicApi = express.Router();
  publicApi.get('/health', (_req, res) => {
    res.json({ ok: true, version: ctx.version });
  });
  async function resolveStatusMapInfo(mapCode) {
    const code = typeof mapCode === 'string' ? mapCode.trim() : '';
    if (!code) return null;
    const official = resolveOfficialMap(code);
    if (official) return official;
    if (ctx.workshop && typeof ctx.workshop.getMapIndex === 'function') {
      try {
        const idx = await ctx.workshop.getMapIndex();
        const entry = idx && typeof idx.get === 'function' ? idx.get(code.toLowerCase()) : null;
        if (entry) {
          return {
            code,
            campaign: entry.title || null,
            chapter: entry.label || null,
            official: false,
            workshopId: entry.workshopId || null,
            workshopUrl: entry.workshopUrl || null,
            previewUrl: entry.workshopId ? `/api/public/map-preview?id=${encodeURIComponent(entry.workshopId)}` : null,
          };
        }
      } catch {
        // Fall back to raw code if VPK index lookup fails.
      }
    }
    return {
      code,
      campaign: null,
      chapter: null,
      official: false,
      workshopId: null,
      workshopUrl: null,
      previewUrl: null,
    };
  }

  publicApi.get('/public/flag/:code', wrap(async (req, res) => {
    const code = typeof req.params.code === 'string' ? req.params.code.trim().toUpperCase() : '';
    if (!/^[A-Z]{2}$/.test(code)) {
      res.status(400).end();
      return;
    }
    const buf = ctx.geoip && typeof ctx.geoip.getFlagSvg === 'function'
      ? await ctx.geoip.getFlagSvg(code)
      : null;
    if (!buf) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buf);
  }));

  publicApi.get('/public/map-preview', wrap(async (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!/^[1-9][0-9]{0,19}$/.test(id)) {
      res.status(400).json({ ok: false, error: '工作坊 ID 不合法。', code: 'BAD_ID' });
      return;
    }
    if (!ctx.workshop || typeof ctx.workshop.getPreviewImage !== 'function') {
      res.status(404).end();
      return;
    }
    const img = await ctx.workshop.getPreviewImage(id);
    if (!img) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', img.contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(img.buffer);
  }));

  publicApi.get('/public/status', wrap(async (req, res) => {
    if (ctx.publicRateLimit) {
      const limit = ctx.publicRateLimit.check(clientIp(req));
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))));
        res.status(429).json({ ok: false, error: '請求過於頻繁，請稍後再試。', code: 'RATE_LIMITED' });
        return;
      }
    }
    const payload = ctx.publicStatus.get();
    payload.mapInfo = await resolveStatusMapInfo(payload.map);
    res.json(payload);
  }));

  const publicFeed = ctx.publicFeed || createPublicFeed({ gameDir: ctx.paths && ctx.paths.gameDir });
  publicApi.get('/public/feed', wrap(async (req, res) => {
    if (ctx.publicRateLimit) {
      const limit = ctx.publicRateLimit.check(clientIp(req));
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))));
        res.status(429).json({ ok: false, error: '請求過於頻繁，請稍後再試。', code: 'RATE_LIMITED' });
        return;
      }
    }
    const payload = await publicFeed.getPublic({
      limit: req.query.limit,
      type: typeof req.query.type === 'string' ? req.query.type : '',
    });
    res.json(payload);
  }));
  publicApi.get('/setup-status', wrap(async (_req, res) => {
    res.json({ ok: true, needsPasswordSetup: !ctx.users.hasUsers(), version: ctx.version });
  }));
  publicApi.post('/login', wrap(async (req, res) => {
    if (!sameOrigin(req)) throw new PanelError('來源不符。', 'ORIGIN', 403);
    if (!timingEqual(req.get('x-csrf-token') || '', req.cookies.l4d2_csrf || '')) {
      throw new PanelError('CSRF 驗證失敗，請重新整理頁面。', 'CSRF', 403);
    }
    const username = typeof req.body?.username === 'string' ? req.body.username : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const ip = clientIp(req);
    const locked = ctx.lockout.status(username || 'unknown', ip);
    if (locked.locked) {
      await record(req, 'login.lock', false, { username });
      res.status(429).json({ ok: false, error: lockMessage(locked.retryAfterMs), code: 'LOCKED' });
      return;
    }
    const user = username ? await ctx.users.verify(username, password) : null;
    if (!user) {
      const next = await ctx.lockout.fail(username || 'unknown', ip);
      await record(req, 'login.fail', false, { username });
      if (next.locked) {
        res.status(429).json({ ok: false, error: lockMessage(next.retryAfterMs), code: 'LOCKED' });
        return;
      }
      res.status(401).json({ ok: false, error: '帳號或密碼錯誤。', code: 'BAD_LOGIN' });
      return;
    }
    await ctx.lockout.success(user.username, ip);
    await ctx.users.touchLogin(user.username);
    const session = await ctx.sessions.create(user.username);
    appendSetCookie(res, serializeCookie(ctx.config.session.cookieName, session.token, {
      httpOnly: true,
      maxAge: ctx.config.session.ttlHours * 3600,
    }));
    const userPayload = {
      username: user.username,
      role: user.role,
      mustChangePassword: Boolean(user.mustChangePassword),
    };
    req.user = userPayload;
    await record(req, 'login.ok', true, { username: user.username, role: user.role });
    res.json({ ok: true, user: userPayload, csrfToken: session.csrf });
  }));

  async function requireAuth(req, res, next) {
    try {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !sameOrigin(req)) {
        throw new PanelError('來源不符。', 'ORIGIN', 403);
      }
      const token = req.cookies[ctx.config.session.cookieName];
      const session = await ctx.sessions.get(token);
      if (!session) {
        res.status(401).json({ ok: false, error: '尚未登入或工作階段已過期。', code: 'AUTH_REQUIRED' });
        return;
      }
      const user = await ctx.users.get(session.username);
      if (!user) {
        await ctx.sessions.destroy(token);
        res.status(401).json({ ok: false, error: '尚未登入或工作階段已過期。', code: 'AUTH_REQUIRED' });
        return;
      }
      req.user = {
        username: user.username,
        role: user.role,
        mustChangePassword: Boolean(user.mustChangePassword),
      };
      req.session = session;
      req.sessionToken = token;
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !timingEqual(req.get('x-csrf-token') || '', session.csrf)) {
        throw new PanelError('CSRF 驗證失敗，請重新整理頁面。', 'CSRF', 403);
      }
      if (req.user.mustChangePassword) {
        const allowed = (req.method === 'GET' && req.path === '/me')
          || (req.method === 'POST' && (req.path === '/logout' || req.path === '/account/password'));
        if (!allowed) {
          res.status(403).json({
            ok: false,
            error: '首次登入或密碼已重設，請先變更密碼。',
            code: 'PASSWORD_CHANGE_REQUIRED',
          });
          return;
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  }

  const api = express.Router();
  api.use(requireAuth);
  api.get('/me', (req, res) => {
    const isOwner = req.user.role === 'owner';
    res.json({
      ok: true,
      user: req.user,
      canManageAccounts: isOwner,
      canManageTls: isOwner,
      canManageLaunch: isOwner,
      canManageWorkshop: isOwner || req.user.role === 'operator',
      canManageWorkshopSettings: isOwner,
      canManageUpdates: isOwner,
      canDeleteWorkshop: isOwner,
      csrfToken: req.session.csrf,
      version: ctx.version,
      rcon: { host: ctx.config.server.rcon.host, port: ctx.config.server.rcon.port },
    });
  });
  api.post('/logout', wrap(async (req, res) => {
    if (ctx.editLocks) ctx.editLocks.release({ sessionId: req.sessionToken });
    await ctx.sessions.destroy(req.cookies[ctx.config.session.cookieName]);
    appendSetCookie(res, serializeCookie(ctx.config.session.cookieName, '', { httpOnly: true, maxAge: 0 }));
    await record(req, 'logout', true, {});
    res.json({ ok: true });
  }));
  registerAccountRoutes(api, ctx, { record, wrap, lockMessage });

  api.get('/status', wrap(async (_req, res) => {
    const payload = ctx.publicStatus.getAdmin();
    payload.mapInfo = await resolveStatusMapInfo(payload.map);
    res.json(payload);
  }));

  api.get('/feed', wrap(async (req, res) => {
    const [feedData, plugin] = await Promise.all([
      publicFeed.getPublic({
        limit: req.query.limit,
        type: typeof req.query.type === 'string' ? req.query.type : '',
      }),
      getFeedPluginState({ gameDir: ctx.paths && ctx.paths.gameDir }),
    ]);
    const isOwner = Boolean(req.user && req.user.role === 'owner');
    res.json({
      ...feedData,
      plugin,
      canInstall: isOwner,
    });
  }));

  api.post('/feed/install', requireFileOwner, wrap(async (req, res) => {
    requireConfirm(req.body);
    const gameDir = ctx.paths && ctx.paths.gameDir;
    if (!gameDir) throw new PanelError('未設定遊戲目錄，無法安裝插件。', 'CONFIG', 500);
    const before = await getFeedPluginState({ gameDir });
    let mode = 'compile_deploy';
    let compileOutput = '';

    if (before.disabled && !before.enabled && !before.outdated) {
      await ctx.plugins.setEnabled({
        name: FEED_PLUGIN_SMX,
        enabled: true,
        user: req.user.username,
        backups: ctx.backups,
      });
      mode = 'enable';
    } else {
      const bundledSp = path.join(__dirname, '..', 'extras', 'sourcemod', FEED_PLUGIN_SP);
      const spContent = await fs.readFile(bundledSp, 'utf8');
      const scriptingDir = ctx.paths.scripting || path.join(gameDir, 'addons', 'sourcemod', 'scripting');
      await fs.mkdir(scriptingDir, { recursive: true });
      const destSp = path.join(scriptingDir, FEED_PLUGIN_SP);
      try {
        const st = await fs.lstat(destSp);
        if (st.isFile() && !st.isSymbolicLink() && ctx.backups) {
          await ctx.backups.add({
            kind: 'plugin-source',
            gameRel: `addons/sourcemod/scripting/${FEED_PLUGIN_SP}`,
            user: req.user.username,
            sourceAbs: destSp,
          });
        }
      } catch { /* no prior source to backup */ }
      await atomicWrite(destSp, spContent);

      const compiled = await ctx.compiler.compile(FEED_PLUGIN_SP);
      compileOutput = compiled.output || '';
      if (!compiled.ok || !compiled.staged) {
        await record(req, 'feed.install', false, { mode, code: 'COMPILE_FAILED' });
        throw new PanelError(
          `編譯 ${FEED_PLUGIN_SP} 失敗，請確認 spcomp.exe 可正常執行。
${compileOutput}`.trim(),
          'COMPILE_FAILED',
          400,
        );
      }
      await ctx.plugins.deploy({
        name: FEED_PLUGIN_SMX,
        stagedName: compiled.staged.name,
        user: req.user.username,
        backups: ctx.backups,
      });
    }

    let rconLoaded = false;
    let rconOutput = '';
    if (ctx.rcon && typeof ctx.rcon.exec === 'function') {
      try {
        rconOutput = await ctx.rcon.exec(`sm plugins load ${FEED_PLUGIN_BASE}`);
        if (/already loaded/i.test(rconOutput)) {
          rconOutput = await ctx.rcon.exec(`sm plugins reload ${FEED_PLUGIN_BASE}`);
        }
        rconLoaded = true;
      } catch {
        rconLoaded = false;
      }
    }

    let sourceLinked = false;
    if (ctx.pluginInstaller && typeof ctx.pluginInstaller.linkSource === 'function') {
      try {
        await ctx.pluginInstaller.linkSource(FEED_PLUGIN_SMX, FEED_PLUGIN_SOURCE_URL, {
          user: req.user.username,
        });
        sourceLinked = true;
      } catch {
        sourceLinked = false;
      }
    }

    const plugin = await getFeedPluginState({ gameDir });
    await record(req, 'feed.install', true, { mode, rconLoaded, sourceLinked });
    res.json({
      ok: true,
      mode,
      rconLoaded,
      rconOutput,
      sourceLinked,
      compileOutput,
      plugin,
    });
  }));
  api.post('/status/refresh', wrap(async (_req, res) => {
    const payload = await ctx.publicStatus.forceRefresh();
    payload.mapInfo = await resolveStatusMapInfo(payload.map);
    res.json(payload);
  }));
  async function handlePlayerAction(req, res, mode) {
    const auditAction = mode === 'ban' ? 'player.ban' : 'player.kick';
    const rawUserid = req.body?.userid;
    const rawMinutes = req.body?.minutes;
    let userid = null;
    let minutes = null;
    let reason = '';
    let player = null;
    try {
      requireConfirm(req.body);
      userid = parseUserId(rawUserid);
      if (mode === 'ban') minutes = parseBanMinutes(rawMinutes);
      reason = sanitizeReason(req.body?.reason);
      const snapshot = ctx.publicStatus.getAdmin();
      player = findHumanPlayer(snapshot.players, userid);
      const pluginFile = mode === 'ban' ? 'basebans.smx' : 'basecommands.smx';
      const hasSm = await hasSourceModPlugin(ctx.paths?.plugins, pluginFile);
      const commands = mode === 'ban'
        ? buildBanCommands({ userid, minutes, reason, hasSourceMod: hasSm })
        : buildKickCommands({ userid, reason, hasSourceMod: hasSm });
      const outputs = [];
      for (const cmd of commands) {
        const out = await ctx.rcon.exec(cmd);
        if (out && out.trim()) outputs.push(out.trim());
      }
      const output = outputs.join('\n');
      const detail = {
        target: player.name,
        userid: player.userid,
        ...(player.uniqueid ? { uniqueid: player.uniqueid } : {}),
        ...(mode === 'ban' ? { minutes } : {}),
        reason,
      };
      await record(req, auditAction, true, detail);
      const status = await ctx.publicStatus.forceRefresh();
      res.json({
        ok: true,
        action: mode,
        method: hasSm ? 'sourcemod' : 'vanilla',
        target: player.name,
        userid: player.userid,
        ...(mode === 'ban' ? { minutes } : {}),
        output,
        status,
      });
    } catch (err) {
      const detail = {
        ...(player ? { target: player.name } : {}),
        ...(userid != null ? { userid } : (Number.isInteger(rawUserid) ? { userid: rawUserid } : {})),
        ...(player && player.uniqueid ? { uniqueid: player.uniqueid } : {}),
        ...(mode === 'ban' && minutes != null ? { minutes } : {}),
        ...(reason ? { reason } : {}),
        code: err.code || (mode === 'ban' ? 'BAN' : 'KICK'),
      };
      await record(req, auditAction, false, detail);
      throw err;
    }
  }
  api.post('/players/kick', wrap((req, res) => handlePlayerAction(req, res, 'kick')));
  api.post('/players/ban', wrap((req, res) => handlePlayerAction(req, res, 'ban')));
  api.get('/maps', wrap(async (req, res) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const result = ctx.mapCatalog
      ? await ctx.mapCatalog.get({ refresh })
      : { source: 'scan', fetchedAt: new Date().toISOString(), stale: false, groups: await listMaps(ctx.paths.gameDir) };
    if (ctx.changelevel) {
      try { await ctx.changelevel.probe({ force: refresh }); } catch { /* 探測失敗不阻擋地圖清單 */ }
    }
    res.json({
      ok: true,
      ...result,
      changelevel: ctx.changelevel ? ctx.changelevel.status() : null,
    });
  }));
  api.get('/server/launch', wrap(async (req, res) => {
    const config = await ctx.launch.load();
    const state = await ctx.launch.inspect(config);
    const view = req.user.role === 'owner' ? config : redactLaunchRecord(config);
    const runtimeState = ctx.runtime && typeof ctx.runtime.getPublicState === 'function'
      ? await ctx.runtime.getPublicState()
      : { watchdog: null, restart: null };
    res.json({
      ok: true,
      commandLine: view.commandLine,
      args: view.args,
      port: config.port,
      srcds: ctx.paths.srcds,
      autostart: await ctx.autoStart.load(),
      ...state,
      watchdog: runtimeState.watchdog,
      restart: runtimeState.restart,
    });
  }));
  api.get('/server/restart', wrap(async (_req, res) => {
    const job = ctx.runtime ? ctx.runtime.getJobSnapshot() : null;
    res.json({ ok: true, job });
  }));
  api.post('/server/autostart', requireLaunchOwner, wrap(async (req, res) => {
    const saved = await ctx.autoStart.savePrefs(req.body || {});
    await record(req, 'server.autostart.save', true, {
      enabled: saved.enabled,
      delaySec: saved.delaySec,
      crashRestartEnabled: saved.crashRestartEnabled,
    });
    res.json({ ok: true, autostart: saved });
  }));
  api.post('/server/launch', requireLaunchOwner, wrap(async (req, res) => {
    const saved = await ctx.launch.save({ commandLine: req.body?.commandLine });
    await record(req, 'server.save', true, { args: redactLaunchArgs(saved.args), port: saved.port });
    res.json({ ok: true, commandLine: saved.commandLine, args: saved.args, port: saved.port });
  }));
  api.post('/server/start', wrap(async (req, res) => {
    const isOwner = req.user.role === 'owner';
    if (!isOwner) {
      const current = await ctx.launch.load();
      const supplied = req.body?.commandLine;
      const hasSupplied = supplied != null && (typeof supplied !== 'string' || supplied.trim() !== '');
      if (hasSupplied && (typeof supplied !== 'string' || supplied.trim() !== current.commandLine)) {
        await record(req, 'launch.denied', false, {
          code: 'FORBIDDEN',
          method: req.method,
          path: req.path,
        });
        res.status(403).json({
          ok: false,
          error: '只有擁有者可以修改伺服器啟動參數。',
          code: 'FORBIDDEN',
        });
        return;
      }
    }
    requireConfirm(req.body);
    try {
      if (ctx.runtime && typeof ctx.runtime.assertIdleForControl === 'function') {
        ctx.runtime.assertIdleForControl('start');
      }
      let started;
      if (ctx.runtime && typeof ctx.runtime.startWithInput === 'function') {
        started = isOwner
          ? await ctx.runtime.startWithInput({ commandLine: req.body?.commandLine })
          : await ctx.runtime.startSaved();
      } else {
        started = isOwner
          ? await ctx.launch.start({ commandLine: req.body?.commandLine })
          : await ctx.launch.start({ useSaved: true });
      }
      const view = isOwner ? started : redactLaunchRecord(started);
      await record(req, 'server.start', true, { args: redactLaunchArgs(started.args), port: started.port, pid: started.pid, portOpen: started.portOpen });
      res.json({
        ok: true,
        pid: started.pid,
        args: view.args,
        port: started.port,
        commandLine: view.commandLine,
        portOpen: started.portOpen,
        processSeen: started.processSeen,
      });
    } catch (err) {
      await record(req, 'server.start', false, { error: err.code || 'START' });
      throw err;
    }
  }));
  api.post('/server/kill', wrap(async (req, res) => {
    requireConfirm(req.body);
    const ip = clientIp(req);
    const check = await verifyReauth({
      users: ctx.users,
      lockout: ctx.lockout,
      username: req.user.username,
      ip,
      password: req.body?.password,
    });
    if (!check.ok) {
      await record(req, 'server.kill', false, { code: check.code });
      res.status(check.status).json({
        ok: false,
        error: check.status === 429 ? lockMessage(check.retryAfterMs) : '面板密碼錯誤。',
        code: check.code,
      });
      return;
    }
    try {
      if (ctx.runtime && typeof ctx.runtime.assertIdleForControl === 'function') {
        ctx.runtime.assertIdleForControl('kill');
      }
      if (ctx.runtime && typeof ctx.runtime.markExpectedDown === 'function') {
        ctx.runtime.markExpectedDown();
      }
      const killed = await ctx.killer.killMatching();
      await record(req, 'server.kill', true, { pids: killed.pids, port: killed.port, matchedBy: killed.matchedBy });
      res.json({ ok: true, pids: killed.pids, port: killed.port });
    } catch (err) {
      await record(req, 'server.kill', false, { code: err.code || 'KILL' });
      throw err;
    }
  }));
  api.post('/server/restart', wrap(async (req, res) => {
    requireConfirm(req.body);
    if (!ctx.runtime || typeof ctx.runtime.runRestart !== 'function') {
      throw new PanelError('重啟功能尚未啟用。', 'RESTART', 500);
    }
    try {
      const job = await ctx.runtime.runRestart({
        user: req.user.username,
        ip: clientIp(req),
        record: async ({ user, ip, action, ok, detail }) => {
          try {
            await ctx.audit.write({
              user: user || req.user.username,
              ip: ip || clientIp(req),
              action,
              ok,
              detail: detail || {},
            });
          } catch (err) {
            if (!ctx.config.quiet) console.error(`稽核寫入失敗：${err.message}`);
          }
        },
      });
      res.json({ ok: true, job });
    } catch (err) {
      await record(req, 'server.restart', false, { error: err.code || 'RESTART' });
      throw err;
    }
  }));
  api.post('/server/stop', wrap(async (req, res) => {
    requireConfirm(req.body);
    try {
      if (ctx.runtime && typeof ctx.runtime.stopServer === 'function') {
        const result = await ctx.runtime.stopServer();
        await record(req, 'server.stop', true, {
          forceUsed: Boolean(result.forceUsed),
          ...(result.pids && result.pids.length ? { pids: result.pids } : {}),
        });
        res.json({
          ok: true,
          output: result.output || '',
          forceUsed: Boolean(result.forceUsed),
          pids: result.pids || [],
        });
        return;
      }
      if (ctx.runtime && typeof ctx.runtime.assertIdleForControl === 'function') {
        ctx.runtime.assertIdleForControl('stop');
      }
      if (ctx.runtime && typeof ctx.runtime.markExpectedDown === 'function') {
        ctx.runtime.markExpectedDown();
      }
      const output = await ctx.rcon.exec('quit', { allowStop: true });
      await record(req, 'server.stop', true, { forceUsed: false });
      res.json({ ok: true, output, forceUsed: false, pids: [] });
    } catch (err) {
      await record(req, 'server.stop', false, { error: err.code || 'STOP' });
      throw err;
    }
  }));
  api.post('/rcon', wrap(async (req, res) => {
    const command = typeof req.body?.command === 'string' ? req.body.command : '';
    try {
      const output = await ctx.rcon.exec(command);
      await record(req, 'rcon', true, { command: redactCommand(command) });
      res.json({ ok: true, output });
    } catch (err) {
      await record(req, 'rcon', false, { command: redactCommand(command), error: err.code || 'RCON' });
      throw err;
    }
  }));
  api.post('/actions/changelevel', wrap(async (req, res) => {
    requireConfirm(req.body);
    assertMapName(req.body?.map);
    const map = req.body.map;
    try {
      const result = ctx.changelevel
        ? await ctx.changelevel.change(map)
        : { method: 'changelevel', command: `changelevel ${map}`, output: await ctx.rcon.exec(`changelevel ${map}`), warning: null };
      await record(req, 'changelevel', true, { map, method: result.method, command: result.command });
      res.json({
        ok: true,
        output: result.output,
        method: result.method,
        warning: result.warning || null,
        notes: Array.isArray(result.notes) ? result.notes : [],
        fixAvailable: result.fixAvailable != null ? result.fixAvailable : null,
      });
    } catch (err) {
      await record(req, 'changelevel', false, { map, error: err.code || 'CHANGELEVEL' });
      throw err;
    }
  }));

  api.get('/plugins', wrap(async (_req, res) => {
    res.json({ ok: true, ...(await ctx.plugins.list()) });
  }));
  registerPluginDetailRoutes(api, ctx, { record, wrap, lockMessage, asGitError, tryRcon, requireConfirm, requireFileOwner });
  registerPluginInstallerRoutes(api, ctx, { record, wrap });
  registerServerBackupRoutes(api, ctx, { record, wrap });
  registerPlatformRoutes(api, ctx, { record, wrap });
  if (ctx.workshop) {
    registerWorkshopRoutes(api, ctx, { record, wrap, requireConfirm, requireWorkshopOwner });
  }
  api.post('/plugins/compile', requireFileOwner, wrap(async (req, res) => {
    const names = req.body?.names;
    if (!Array.isArray(names) || names.length === 0 || names.length > 8 || names.some((name) => typeof name !== 'string')) {
      throw new PanelError('請選擇 1 到 8 個 .sp 檔。', 'COMPILE', 400);
    }
    const results = [];
    for (const name of names) {
      try {
        const result = await ctx.compiler.compile(name);
        results.push({ name: result.name, ok: result.ok, output: result.output, staged: result.staged });
      } catch (err) {
        results.push({ name, ok: false, output: err.message, staged: null });
      }
    }
    await record(req, 'plugin.compile', results.every((item) => item.ok), {
      results: results.map((item) => ({ name: item.name, ok: item.ok })),
    });
    res.json({ ok: true, results });
  }));
  api.post('/plugins/deploy', requireFileOwner, wrap(async (req, res) => {
    requireConfirm(req.body);
    const name = assertPluginRel(req.body?.name);
    const stagedName = typeof req.body?.stagedName === 'string' && req.body.stagedName ? req.body.stagedName : null;
    const deployed = await ctx.plugins.deploy({ name, stagedName, user: req.user.username, backups: ctx.backups });
    let reload = null;
    if (req.body.reload === true) {
      const refresh = await tryRcon('sm plugins refresh');
      const reloadCmd = buildPluginCommand('reload', name);
      const reloaded = await tryRcon(reloadCmd);
      reload = { refresh, reload: { command: reloadCmd, ...reloaded } };
    }
    await record(req, 'plugin.deploy', true, { name, reload: req.body.reload === true, backup: deployed.backup?.id || null });
    res.json({ ok: true, ...deployed, reload });
  }));
  api.post('/plugins/reload', wrap(async (req, res) => {
    requireConfirm(req.body);
    const name = assertPluginRel(req.body?.name);
    const binary = await ctx.plugins.statBinary(name);
    if (binary.where !== 'enabled' && binary.where !== 'both') {
      throw new PanelError('此插件目前未啟用，無法重載。', 'NOT_ENABLED', 400);
    }
    const command = buildPluginCommand('reload', name);
    const rconRes = await tryRcon(command);
    if (!rconRes.ok) {
      await record(req, 'plugin.reload', false, {
        name,
        command,
        output: '',
        code: rconRes.code || 'RCON',
        error: rconRes.error || 'RCON',
      });
      throw new PanelError('RCON 無法連線，無法重載（伺服器可能未啟動）。', 'RCON', 502);
    }
    const output = rconRes.output || '';
    await record(req, 'plugin.reload', true, {
      name,
      command,
      output: output.trim().slice(0, 300),
    });
    res.json({ ok: true, output, command });
  }));
  api.post('/plugins/enabled', wrap(async (req, res) => {
    requireConfirm(req.body);
    if (typeof req.body?.enabled !== 'boolean') throw new PanelError('請指定啟用或停用。', 'PLUGIN', 400);
    const name = assertPluginRel(req.body.name);
    const commands = [];
    const rconAudit = [];
    let rconBefore = null;
    if (req.body.rcon !== false && req.body.enabled === false) {
      const cmd = buildPluginCommand('unload', name);
      commands.push(cmd);
      const resBefore = await tryRcon(cmd);
      rconBefore = {
        command: cmd,
        ok: resBefore.ok,
        output: resBefore.output || '',
        error: resBefore.ok ? null : (resBefore.error || 'RCON 無法連線'),
      };
      rconAudit.push({
        command: cmd,
        ok: rconBefore.ok,
        output: rconBefore.output.trim().slice(0, 300),
        error: rconBefore.error,
      });
    }
    const moved = await ctx.plugins.setEnabled({
      name,
      enabled: req.body.enabled,
      user: req.user.username,
      backups: ctx.backups,
    });
    let rconAfter = null;
    if (req.body.rcon !== false && req.body.enabled === true) {
      const cmd = buildPluginCommand('load', name);
      commands.push(cmd);
      const resAfter = await tryRcon(cmd);
      rconAfter = {
        command: cmd,
        ok: resAfter.ok,
        output: resAfter.output || '',
        error: resAfter.ok ? null : (resAfter.error || 'RCON 無法連線'),
      };
      rconAudit.push({
        command: cmd,
        ok: rconAfter.ok,
        output: rconAfter.output.trim().slice(0, 300),
        error: rconAfter.error,
      });
    }
    await record(req, req.body.enabled ? 'plugin.enable' : 'plugin.disable', true, {
      name,
      backup: moved.backup?.id || null,
      rcon: rconAudit,
    });
    res.json({ ok: true, ...moved, rconBefore, rconAfter, commands });
  }));
  api.get('/backups', wrap(async (req, res) => {
    let rows;
    if (typeof req.query.name === 'string' && req.query.name) {
      const name = assertPluginRel(req.query.name);
      rows = ctx.backups.list((entry) => entry.gameRel === name || entry.gameRel.endsWith(`/${name}`));
    } else if (typeof req.query.root === 'string' && typeof req.query.path === 'string') {
      const file = await ctx.files.read(req.query.root, req.query.path).catch((err) => {
        if (err.code === 'NOT_FOUND') return null;
        throw err;
      });
      const gameRel = file ? file.gameRel : null;
      rows = gameRel ? ctx.backups.list((entry) => entry.gameRel === gameRel) : [];
    } else {
      throw new PanelError('請指定要查詢的備份。', 'BACKUP', 400);
    }
    res.json({
      ok: true,
      backups: rows.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        gameRel: entry.gameRel,
        at: entry.at,
        user: entry.user,
        bytes: entry.bytes,
      })),
    });
  }));
  api.post('/plugins/rollback', requireFileOwner, wrap(async (req, res) => {
    requireConfirm(req.body);
    const found = await ctx.backups.readFile(req.body?.id);
    const gameRel = restorableGameRel(found.entry.gameRel);
    const restored = await ctx.plugins.rollback({
      backupAbs: found.abs,
      gameRel,
      user: req.user.username,
      backups: ctx.backups,
    });
    await record(req, 'plugin.rollback', true, { id: found.entry.id, gameRel });
    res.json({ ok: true, ...restored });
  }));

  api.get('/git/status', wrap(async (_req, res) => {
    try {
      res.json({ ok: true, ...(await ctx.git.status()) });
    } catch (err) {
      throw asGitError(err);
    }
  }));
  api.post('/git/pull', wrap(async (req, res) => {
    requireConfirm(req.body);
    try {
      const result = await ctx.git.pull();
      await record(req, 'git.pull', true, {});
      res.json({ ok: true, stdout: result.stdout, stderr: result.stderr });
    } catch (err) {
      const wrapped = asGitError(err);
      await record(req, 'git.pull', false, { error: wrapped.code });
      throw wrapped;
    }
  }));
  api.post('/git/commit', requireFileOwner, wrap(async (req, res) => {
    requireConfirm(req.body);
    const paths = Array.isArray(req.body?.paths) ? req.body.paths.map(editableGameRel) : [];
    try {
      const result = await ctx.git.commit(paths, req.body?.message);
      await record(req, 'git.commit', true, { paths, nothing: Boolean(result.nothing) });
      res.json({ ok: true, stdout: result.stdout, stderr: result.stderr, nothing: Boolean(result.nothing) });
    } catch (err) {
      const wrapped = asGitError(err);
      await record(req, 'git.commit', false, { paths, error: wrapped.code });
      throw wrapped;
    }
  }));
  api.post('/git/push', requireFileOwner, wrap(async (req, res) => {
    requireConfirm(req.body);
    try {
      const result = await ctx.git.push();
      await record(req, 'git.push', true, {});
      res.json({ ok: true, stdout: result.stdout, stderr: result.stderr });
    } catch (err) {
      const wrapped = asGitError(err);
      await record(req, 'git.push', false, { error: wrapped.code });
      throw wrapped;
    }
  }));

  api.get('/files/roots', (_req, res) => {
    res.json({ ok: true, roots: ctx.files.roots() });
  });
  api.get('/files/list', wrap(async (req, res) => {
    res.json({ ok: true, ...(await ctx.files.list(req.query.root, typeof req.query.path === 'string' ? req.query.path : '')) });
  }));
  function redactSensitiveCfgContent(content) {
    if (typeof content !== 'string' || !content) return { content, redacted: false };
    let redacted = false;
    const out = content.replace(
      /^([ \t]*(?:sm_cvar[ \t]+)?(?:rcon_password|sv_password|tv_password|tv_relaypassword|sm_rcon_password)[ \t]+)("(?:[^"\\]|\\.)*"|\S+)/gim,
      (_match, prefix) => {
        redacted = true;
        return `${prefix}"******"`;
      },
    );
    return { content: out, redacted };
  }

  api.get('/files/read', wrap(async (req, res) => {
    const file = await ctx.files.read(req.query.root, req.query.path);
    if (
      req.user.role !== 'owner'
      && typeof file.text === 'string'
      && /\.cfg$/i.test(String(file.gameRel || file.path || req.query.path || ''))
    ) {
      const masked = redactSensitiveCfgContent(file.text);
      if (masked.redacted) {
        res.json({ ok: true, ...file, text: masked.content, redacted: true });
        return;
      }
    }
    res.json({ ok: true, ...file });
  }));
  api.post('/files/diff', requireFileOwner, wrap(async (req, res) => {
    res.json({ ok: true, ...(await ctx.files.preview(req.body?.root, req.body?.path, req.body || {})) });
  }));
  api.post('/edit-locks/touch', wrap(async (req, res) => {
    const body = req.body || {};
    const parts = normalizeRelative(body.path);
    const gameRel = parts.join('/');
    const surface = ['plugin-source', 'plugin-cfg', 'plugin-extra', 'plugin-trans', 'files'].includes(body.surface)
      ? body.surface
      : 'files';
    const isOwner = req.user.role === 'owner';
    const surfaceWritable = isOwner || (req.user.role === 'operator' && (surface === 'plugin-source' || surface === 'plugin-cfg'));
    const writable = surfaceWritable && body.readonly !== true;
    const otherEditors = ctx.editLocks
      ? (writable
        ? ctx.editLocks.touch({
          gameRel,
          username: req.user.username,
          role: req.user.role,
          sessionId: req.sessionToken,
          surface,
        })
        : ctx.editLocks.listOthers({ gameRel, sessionId: req.sessionToken }))
      : [];
    res.json({ ok: true, gameRel, writable, otherEditors });
  }));
  api.post('/edit-locks/release', wrap(async (req, res) => {
    const body = req.body || {};
    const gameRel = typeof body.path === 'string' && body.path.trim()
      ? normalizeRelative(body.path).join('/')
      : '';
    const released = ctx.editLocks
      ? ctx.editLocks.release({ gameRel, sessionId: req.sessionToken })
      : 0;
    res.json({ ok: true, released });
  }));
  api.post('/files/save', requireFileOwner, wrap(async (req, res) => {
    const saved = await ctx.files.save(req.body?.root, req.body?.path, req.body || {}, {
      user: req.user.username,
      backups: ctx.backups,
    });
    let commit = null;
    if (req.body?.commit === true) {
      try {
        const rel = editableGameRel(saved.gameRel);
        const result = await ctx.git.commit([rel], req.body.message);
        commit = { ok: true, nothing: Boolean(result.nothing), stdout: result.stdout, stderr: result.stderr };
        await record(req, 'git.commit', true, { paths: [rel], nothing: Boolean(result.nothing) });
      } catch (err) {
        const wrapped = asGitError(err);
        commit = { ok: false, error: wrapped.message };
        await record(req, 'git.commit', false, { error: wrapped.code });
      }
    }
    await record(req, 'file.save', true, {
      path: saved.gameRel,
      unchanged: saved.unchanged,
      backup: saved.backup?.id || null,
      commit: req.body?.commit === true,
    });
    res.json({ ok: true, ...saved, commit });
  }));

  api.get('/logs', wrap(async (_req, res) => {
    const listed = await ctx.logs.listGrouped();
    res.json({
      ok: true,
      files: listed.files,
      groups: listed.groups,
      retentionDays: ctx.logs.retentionDays,
    });
  }));
  api.get('/logs/tail', wrap(async (req, res) => {
    res.json({ ok: true, ...(await ctx.logs.tail(req.query.root, req.query.name, req.query.lines)) });
  }));
  api.get('/audit', wrap(async (req, res) => {
    const scope = normalizeAuditScope(req.query.scope, 'user');
    const result = await ctx.audit.query({
      limit: req.query.limit,
      user: typeof req.query.user === 'string' ? req.query.user : '',
      action: typeof req.query.action === 'string' ? req.query.action : '',
      scope,
    });
    res.json({
      ok: true,
      scope: result.scope,
      entries: result.entries,
      users: result.users,
      counts: result.counts,
    });
  }));

  api.get('/tls', requireTlsOwner, wrap(async (_req, res) => {
    res.json({ ok: true, ...ctx.tls.status() });
  }));
  api.post('/tls/settings', requireTlsOwner, wrap(async (req, res) => {
    const body = req.body || {};
    const validated = ctx.tls.validateSettingsInput(body);
    if (validated.touchesToken) {
      const ip = clientIp(req);
      const check = await verifyReauth({
        users: ctx.users,
        lockout: ctx.lockout,
        username: req.user.username,
        ip,
        password: body.password,
      });
      if (!check.ok) {
        await record(req, 'tls.settings', false, { code: check.code });
        res.status(check.status).json({
          ok: false,
          error: check.status === 429 ? lockMessage(check.retryAfterMs) : '面板密碼錯誤。',
          code: check.code,
        });
        return;
      }
    }
    const saved = await ctx.tls.saveSettings(body);
    await record(req, 'tls.settings', true, {
      subdomain: saved.settings.subdomain,
      emailSet: Boolean(saved.settings.email),
      staging: saved.settings.staging,
      tokenUpdated: saved.tokenUpdated,
      tokenCleared: saved.tokenCleared,
    });
    res.json({ ok: true, ...ctx.tls.status() });
  }));
  api.post('/tls/issue', requireTlsOwner, wrap(async (req, res) => {
    const ip = clientIp(req);
    const check = await verifyReauth({
      users: ctx.users,
      lockout: ctx.lockout,
      username: req.user.username,
      ip,
      password: req.body?.password,
    });
    if (!check.ok) {
      await record(req, 'tls.issue', false, { code: check.code });
      res.status(check.status).json({
        ok: false,
        error: check.status === 429 ? lockMessage(check.retryAfterMs) : '面板密碼錯誤。',
        code: check.code,
      });
      return;
    }
    const result = await ctx.tls.issue({ manual: true, user: req.user.username, ip });
    res.json({ ok: true, ...result });
  }));

  api.get('/update', wrap(async (req, res) => {
    const status = await ctx.updates.status();
    if (req.user.role !== 'owner') {
      res.json({
        ok: true,
        currentVersion: status.currentVersion,
        updateAvailable: false,
        rollbackAvailable: false,
        rollbackVersion: null,
        rollbackBackupAt: null,
      });
      return;
    }
    res.json({ ok: true, ...status });
  }));
  api.post('/update/check', requireUpdateOwner, wrap(async (req, res) => {
    const status = await ctx.updates.check({ manual: true, user: req.user.username, ip: clientIp(req) });
    res.json({ ok: true, ...status });
  }));
  api.post('/update/apply', requireUpdateOwner, wrap(async (req, res) => {
    requireConfirm(req.body);
    const ip = clientIp(req);
    const check = await verifyReauth({
      users: ctx.users,
      lockout: ctx.lockout,
      username: req.user.username,
      ip,
      password: req.body?.password,
    });
    if (!check.ok) {
      await record(req, 'update.apply', false, { code: check.code });
      res.status(check.status).json({
        ok: false,
        error: check.status === 429 ? lockMessage(check.retryAfterMs) : '面板密碼錯誤。',
        code: check.code,
      });
      return;
    }
    if (check.user.role !== 'owner') {
      await record(req, 'update.apply', false, { code: 'FORBIDDEN' });
      throw new PanelError('只有擁有者可以更新面板。', 'FORBIDDEN', 403);
    }
    const result = await ctx.updates.beginApply({ user: req.user.username, ip });
    const kickExit = armPanelExit(res, ctx.requestPanelRestart);
    res.json({
      ok: true,
      restarting: true,
      targetVersion: result.targetVersion,
      notes: result.notes,
    });
    kickExit();
  }));
  api.post('/update/rollback', requireUpdateOwner, wrap(async (req, res) => {
    requireConfirm(req.body);
    const ip = clientIp(req);
    const check = await verifyReauth({
      users: ctx.users,
      lockout: ctx.lockout,
      username: req.user.username,
      ip,
      password: req.body?.password,
    });
    if (!check.ok) {
      await record(req, 'update.rollback', false, { code: check.code });
      res.status(check.status).json({
        ok: false,
        error: check.status === 429 ? lockMessage(check.retryAfterMs) : '面板密碼錯誤。',
        code: check.code,
      });
      return;
    }
    if (check.user.role !== 'owner') {
      await record(req, 'update.rollback', false, { code: 'FORBIDDEN' });
      throw new PanelError('只有擁有者可以退回面板版本。', 'FORBIDDEN', 403);
    }
    const result = await ctx.updates.beginRollback({ user: req.user.username, ip });
    const kickExit = armPanelExit(res, ctx.requestPanelRestart);
    res.json({
      ok: true,
      restarting: true,
      targetVersion: result.targetVersion,
    });
    kickExit();
  }));

  app.use('/api', publicApi);
  app.use('/api', api);
  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: '找不到此 API。', code: 'NOT_FOUND' });
  });
  app.use(createFastDlMiddleware(ctx));
  app.use(express.static(ctx.publicDir, {
    index: 'index.html',
    dotfiles: 'deny',
    fallthrough: true,
  }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(ctx.publicDir, 'index.html'));
  });
  app.use((err, _req, res, _next) => {
    let error = err;
    if (!(error instanceof PanelError)) {
      const explained = explainFsError(error);
      if (explained) error = explained;
      else {
        if (!ctx.config.quiet) console.error(err);
        error = new PanelError('內部錯誤', 'INTERNAL', 500);
      }
    }
    if (res.headersSent) return;
    res.status(error.status || 500).json({ ok: false, error: error.message, code: error.code || 'INTERNAL', ...(error.details ? { details: error.details } : {}) });
  });
  return app;
}

module.exports = { createApp };
