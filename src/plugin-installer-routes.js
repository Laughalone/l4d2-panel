'use strict';

const express = require('express');

const { PanelError } = require('./errors');

function registerPluginInstallerRoutes(api, ctx, { record, wrap }) {
  function requireOwner(req, _res, next) {
    if (req.user && req.user.role === 'owner') return next();
    return record(req, 'plugin.install.denied', false, { path: req.path })
      .catch(() => {})
      .finally(() => next(new PanelError('只有擁有者可以安裝或更新插件。', 'FORBIDDEN', 403)));
  }

  function ensureInstaller() {
    if (!ctx.pluginInstaller) {
      throw new PanelError('插件安裝服務未啟用。', 'UNAVAILABLE', 503);
    }
    return ctx.pluginInstaller;
  }

  api.post('/plugins/install/stage-url', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!url) throw new PanelError('請輸入 GitHub 或 AlliedModders 網址。', 'INSTALL_URL', 400);
    const data = await installer.stageUrl(url);
    res.json({ ok: true, ...data });
  }));

  api.post('/plugins/install/stage-upload', requireOwner, express.json({ limit: '16mb' }), wrap(async (req, res) => {
    const installer = ensureInstaller();
    const files = req.body?.files;
    const sourceUrl = typeof req.body?.sourceUrl === 'string' ? req.body.sourceUrl.trim() : '';
    const data = await installer.stageUpload(files, { sourceUrl });
    res.json({ ok: true, ...data });
  }));

  api.post('/plugins/install/add-files', requireOwner, express.json({ limit: '16mb' }), wrap(async (req, res) => {
    const installer = ensureInstaller();
    const sessionId = req.body?.sessionId;
    const files = req.body?.files;
    const data = await installer.addFilesToSession(sessionId, files);
    res.json({ ok: true, ...data });
  }));

  api.post('/plugins/install/update-plan', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const sessionId = req.body?.sessionId;
    const updates = req.body?.updates;
    const data = await installer.updateSessionPlan(sessionId, updates);
    res.json({ ok: true, ...data });
  }));

  api.post('/plugins/install/diff', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const sessionId = req.body?.sessionId;
    const itemId = req.body?.itemId;
    const algorithm = typeof req.body?.algorithm === 'string' ? req.body.algorithm.trim() : undefined;
    const data = await installer.getSessionDiff(sessionId, itemId, { algorithm });
    res.json({ ok: true, ...data });
  }));

  api.post('/plugins/install/apply', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const sessionId = req.body?.sessionId;
    const data = await installer.applySession(sessionId, { user: req.user.username });
    res.json(data);
  }));

  api.post('/plugins/install/acknowledge', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const sessionId = req.body?.sessionId;
    const data = await installer.acknowledgeSession(sessionId, { user: req.user.username });
    res.json(data);
  }));

  api.post('/plugins/install/discard', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const sessionId = req.body?.sessionId;
    if (sessionId) await installer.discardSession(sessionId);
    res.json({ ok: true });
  }));

  api.post('/plugins/recompile-batch', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const list = req.body?.plugins;
    const data = await installer.recompileBatch(list, { user: req.user.username });
    res.json(data);
  }));

  api.get('/plugins/sources', requireOwner, wrap(async (_req, res) => {
    const installer = ensureInstaller();
    const data = await installer.getSourcesState();
    res.json({ ok: true, ...data });
  }));

  api.get('/plugins/source-repos', requireOwner, wrap(async (_req, res) => {
    const installer = ensureInstaller();
    const data = await installer.listSourceRepos();
    res.json({ ok: true, ...data });
  }));

  api.post('/plugins/source-repos', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
    if (!url) throw new PanelError('請輸入 GitHub 專案網址。', 'SOURCE_REPO_URL', 400);
    const repo = await installer.addSourceRepo({ url, note }, { user: req.user.username });
    res.json({ ok: true, repo });
  }));

  api.patch('/plugins/source-repos/:id', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const id = decodeURIComponent(req.params.id || '');
    const enabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined;
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    const repo = await installer.updateSourceRepo(id, { enabled, note }, { user: req.user.username });
    res.json({ ok: true, repo });
  }));

  api.delete('/plugins/source-repos/:id', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const id = decodeURIComponent(req.params.id || '');
    const result = await installer.removeSourceRepo(id, { user: req.user.username });
    res.json({ ok: true, ...result });
  }));

  api.post('/plugins/sources/link', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const plugin = req.body?.plugin;
    const url = req.body?.url;
    const entry = await installer.linkSource(plugin, url, { user: req.user.username });
    res.json({ ok: true, entry });
  }));

  api.post('/plugins/sources/unlink', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const plugin = req.body?.plugin;
    const result = await installer.unlinkSource(plugin, { user: req.user.username });
    res.json({ ok: true, ...result });
  }));

  api.post('/plugins/sources/check', requireOwner, wrap(async (req, res) => {
    const installer = ensureInstaller();
    const pluginsFilter = req.body?.plugins;
    const result = await installer.checkUpdates({ pluginsFilter, user: req.user.username });
    res.json(result);
  }));
}

module.exports = { registerPluginInstallerRoutes };
