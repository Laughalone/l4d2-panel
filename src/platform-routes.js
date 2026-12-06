'use strict';

const { PanelError } = require('./errors');

function registerPlatformRoutes(api, ctx, { record, wrap }) {
  function requireOwner(req, _res, next) {
    if (req.user && req.user.role === 'owner') return next();
    return record(req, 'platform.denied', false, { path: req.path })
      .catch(() => {})
      .finally(() => next(new PanelError('只有擁有者可以管理 SourceMod／Metamod 與擴充套件。', 'FORBIDDEN', 403)));
  }

  function ensureManager() {
    if (!ctx.platformManager) {
      throw new PanelError('平台管理服務未啟用。', 'UNAVAILABLE', 503);
    }
    return ctx.platformManager;
  }

  api.get('/platform/status', requireOwner, wrap(async (_req, res) => {
    const mgr = ensureManager();
    const data = await mgr.getStatus();
    res.json({ ok: true, ...data });
  }));

  api.post('/platform/check', requireOwner, wrap(async (req, res) => {
    const mgr = ensureManager();
    const smBranch = typeof req.body?.smBranch === 'string' ? req.body.smBranch.trim() : '';
    const mmsBranch = typeof req.body?.mmsBranch === 'string' ? req.body.mmsBranch.trim() : '';
    const data = await mgr.checkUpdates({ smBranch, mmsBranch, user: req.user.username });
    res.json(data);
  }));

  api.post('/platform/upgrade', requireOwner, wrap(async (req, res) => {
    const mgr = ensureManager();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      throw new PanelError('升級平台核心需要輸入面板密碼確認。', 'BAD_PASSWORD', 401);
    }
    const verified = await ctx.users.verify(req.user.username, password);
    if (!verified) {
      await record(req, 'platform.upgrade.bad_password', false, {});
      throw new PanelError('面板密碼錯誤。', 'BAD_PASSWORD', 401);
    }
    const target = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
    const branch = typeof req.body?.branch === 'string' ? req.body.branch.trim() : '';
    const backupFirst = req.body?.backupFirst !== false;
    const result = await mgr.upgradePlatform({
      target,
      branch,
      backupFirst,
      user: req.user.username,
    });
    res.json(result);
  }));

  api.post('/platform/extensions/link', requireOwner, wrap(async (req, res) => {
    const mgr = ensureManager();
    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const rec = await mgr.linkExtensionSource({ key, url, user: req.user.username });
    res.json({ ok: true, extension: rec });
  }));

  api.post('/platform/extensions/unlink', requireOwner, wrap(async (req, res) => {
    const mgr = ensureManager();
    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    const result = await mgr.unlinkExtensionSource({ key, user: req.user.username });
    res.json({ ok: true, ...result });
  }));

  function ensureServerInstall() {
    if (!ctx.serverInstall) {
      throw new PanelError('伺服器本體安裝服務未啟用。', 'UNAVAILABLE', 503);
    }
    return ctx.serverInstall;
  }

  api.get('/server-install/status', requireOwner, wrap(async (_req, res) => {
    const svc = ensureServerInstall();
    const data = await svc.getStatus();
    res.json({ ok: true, ...data });
  }));

  api.get('/server-install/jobs/:id', requireOwner, wrap(async (req, res) => {
    const svc = ensureServerInstall();
    const job = svc.getJob(req.params.id);
    res.json({ ok: true, job });
  }));

  api.post('/server-install/start', requireOwner, wrap(async (req, res) => {
    const svc = ensureServerInstall();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      throw new PanelError('安裝或更新伺服器本體需要輸入面板密碼確認。', 'BAD_PASSWORD', 401);
    }
    const verified = await ctx.users.verify(req.user.username, password);
    if (!verified) {
      await record(req, 'server_install.bad_password', false, {});
      throw new PanelError('面板密碼錯誤。', 'BAD_PASSWORD', 401);
    }
    const validate = Boolean(req.body?.validate);
    const backupFirst = Boolean(req.body?.backupFirst);
    const job = await svc.startInstallOrUpdate({
      validate,
      backupFirst,
      user: req.user.username,
    });
    res.json({ ok: true, job });
  }));

  function ensureServerCfg() {
    if (!ctx.serverCfg) {
      throw new PanelError('server.cfg 管理服務未啟用。', 'UNAVAILABLE', 503);
    }
    return ctx.serverCfg;
  }

  api.get('/server-cfg', wrap(async (req, res) => {
    const svc = ensureServerCfg();
    const isOwner = Boolean(req.user && req.user.role === 'owner');
    const data = await svc.read({ includeSecrets: isOwner });
    res.json({ ok: true, ...data });
  }));

  api.post('/server-cfg', requireOwner, wrap(async (req, res) => {
    const svc = ensureServerCfg();
    const values = req.body?.values;
    const data = await svc.save(values, { user: req.user.username });
    res.json(data);
  }));
}

module.exports = { registerPlatformRoutes };
