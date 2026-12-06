'use strict';

const { clientIp } = require('./http-util');

function registerWorkshopRoutes(api, ctx, { record, wrap, requireConfirm, requireWorkshopOwner }) {
  api.get('/workshop', wrap(async (req, res) => {
    const state = await ctx.workshop.getState();
    const isOwner = req.user && req.user.role === 'owner';
    const steamcmd = isOwner
      ? state.steamcmd
      : { exists: Boolean(state.steamcmd && state.steamcmd.exists) };
    res.json({ ok: true, ...state, steamcmd });
  }));

  api.get('/workshop/job', wrap(async (_req, res) => {
    res.json({ ok: true, job: ctx.workshop.getJobSnapshot() });
  }));

  api.post('/workshop/check', wrap(async (req, res) => {
    try {
      const result = await ctx.workshop.checkUpdates();
      await record(req, 'workshop.check', true, {
        count: result.count,
        updatesAvailable: result.updatesAvailable,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      await record(req, 'workshop.check', false, { code: err.code || 'CHECK' });
      throw err;
    }
  }));

  api.post('/workshop/settings', requireWorkshopOwner, wrap(async (req, res) => {
    const steamcmdPath = req.body?.steamcmdPath;
    try {
      const saved = await ctx.workshop.saveSettings(steamcmdPath);
      await record(req, 'workshop.settings', true, { steamcmdPath: saved.path });
      res.json({ ok: true, steamcmd: saved });
    } catch (err) {
      await record(req, 'workshop.settings', false, { code: err.code || 'SETTINGS' });
      throw err;
    }
  }));

  api.post('/workshop/collection/inspect', wrap(async (req, res) => {
    const input = req.body?.input;
    const data = await ctx.workshop.inspectCollection(input);
    res.json({ ok: true, ...data });
  }));

  api.post('/workshop/collection/download', wrap(async (req, res) => {
    const ids = req.body?.ids;
    try {
      requireConfirm(req.body);
      const started = await ctx.workshop.startDownloadBatch({
        ids,
        user: req.user.username,
        ip: clientIp(req),
      });
      res.json({ ok: true, ...started });
    } catch (err) {
      await record(req, 'workshop.download', false, { batch: true, code: err.code || 'DOWNLOAD' });
      throw err;
    }
  }));

  api.post('/workshop/download', wrap(async (req, res) => {
    const input = req.body?.input;
    try {
      requireConfirm(req.body);
      const started = await ctx.workshop.startDownload({
        input,
        user: req.user.username,
        ip: clientIp(req),
      });
      res.json({ ok: true, ...started });
    } catch (err) {
      const action = err && err.workshopKind === 'update' ? 'workshop.update' : 'workshop.download';
      await record(req, action, false, { code: err.code || 'DOWNLOAD' });
      throw err;
    }
  }));

  api.post('/workshop/update', wrap(async (req, res) => {
    const file = req.body?.file;
    try {
      requireConfirm(req.body);
      const started = await ctx.workshop.startUpdate({
        file,
        user: req.user.username,
        ip: clientIp(req),
      });
      res.json({ ok: true, ...started });
    } catch (err) {
      await record(req, 'workshop.update', false, {
        ...(typeof file === 'string' ? { file } : {}),
        code: err.code || 'UPDATE',
      });
      throw err;
    }
  }));

  api.post('/workshop/update-all', wrap(async (req, res) => {
    try {
      requireConfirm(req.body);
      const started = await ctx.workshop.startUpdateAll({
        user: req.user.username,
        ip: clientIp(req),
      });
      res.json({ ok: true, ...started });
    } catch (err) {
      await record(req, 'workshop.update', false, { batch: true, code: err.code || 'UPDATE_ALL' });
      throw err;
    }
  }));

  api.post('/workshop/disable', wrap(async (req, res) => {
    const file = req.body?.file;
    try {
      requireConfirm(req.body);
      const result = await ctx.workshop.disableVpk(file);
      await record(req, 'workshop.disable', true, { file: result.file });
      res.json({ ok: true, ...result });
    } catch (err) {
      await record(req, 'workshop.disable', false, {
        ...(typeof file === 'string' ? { file } : {}),
        code: err.code || 'DISABLE',
      });
      throw err;
    }
  }));

  api.post('/workshop/enable', wrap(async (req, res) => {
    const file = req.body?.file;
    try {
      requireConfirm(req.body);
      const result = await ctx.workshop.enableVpk(file);
      await record(req, 'workshop.enable', true, { file: result.file });
      res.json({ ok: true, ...result });
    } catch (err) {
      await record(req, 'workshop.enable', false, {
        ...(typeof file === 'string' ? { file } : {}),
        code: err.code || 'ENABLE',
      });
      throw err;
    }
  }));

  api.post('/workshop/delete', requireWorkshopOwner, wrap(async (req, res) => {
    const file = req.body?.file;
    const enabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : null;
    try {
      requireConfirm(req.body);
      const result = await ctx.workshop.deleteVpk(file, { enabled });
      await record(req, 'workshop.delete', true, { file: result.file, enabled: result.enabled });
      res.json({ ok: true, ...result });
    } catch (err) {
      await record(req, 'workshop.delete', false, {
        ...(typeof file === 'string' ? { file } : {}),
        code: err.code || 'DELETE',
      });
      throw err;
    }
  }));

  api.post('/workshop/link', wrap(async (req, res) => {
    const file = req.body?.file;
    const input = req.body?.input;
    try {
      const result = await ctx.workshop.linkVpk({ file, input, user: req.user.username });
      await record(req, 'workshop.link', true, {
        file: result.file,
        publishedfileid: result.publishedfileid,
        title: result.title,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      await record(req, 'workshop.link', false, {
        ...(typeof file === 'string' ? { file } : {}),
        code: err.code || 'LINK',
      });
      throw err;
    }
  }));

  api.post('/workshop/unlink', wrap(async (req, res) => {
    const file = req.body?.file;
    try {
      const result = await ctx.workshop.unlinkVpk(file);
      await record(req, 'workshop.unlink', true, { file: result.file, removed: result.removed });
      res.json({ ok: true, ...result });
    } catch (err) {
      await record(req, 'workshop.unlink', false, {
        ...(typeof file === 'string' ? { file } : {}),
        code: err.code || 'UNLINK',
      });
      throw err;
    }
  }));
}

module.exports = { registerWorkshopRoutes };
