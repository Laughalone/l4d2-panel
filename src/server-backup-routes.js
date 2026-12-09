'use strict';

const express = require('express');

const { PanelError } = require('./errors');

function registerServerBackupRoutes(api, ctx, { record, wrap }) {
  function requireOwner(req, _res, next) {
    if (req.user && req.user.role === 'owner') return next();
    return record(req, 'server_backup.denied', false, { path: req.path })
      .catch(() => {})
      .finally(() => next(new PanelError('只有擁有者可以管理伺服器完整備份與還原。', 'FORBIDDEN', 403)));
  }

  function ensureService() {
    if (!ctx.serverBackup) {
      throw new PanelError('伺服器備份服務未啟用。', 'UNAVAILABLE', 503);
    }
    return ctx.serverBackup;
  }

  api.get('/server-backups', requireOwner, wrap(async (_req, res) => {
    const svc = ensureService();
    const data = await svc.listBackups();
    res.json({ ok: true, ...data });
  }));

  api.post('/server-backups', requireOwner, wrap(async (req, res) => {
    const svc = ensureService();
    const note = typeof req.body?.note === 'string' ? req.body.note : '';
    const includeCustomVpks = Boolean(req.body?.includeCustomVpks);
    const includeLaunch = req.body?.includeLaunch !== false;
    const backup = await svc.createBackup({
      note,
      includeCustomVpks,
      includeLaunch,
      user: req.user.username,
    });
    res.json({ ok: true, backup });
  }));

  api.get('/server-backups/:id/download', requireOwner, wrap(async (req, res) => {
    const svc = ensureService();
    const id = decodeURIComponent(req.params.id || '');
    const file = await svc.getBackupFile(id);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${file.id}"`);
    res.sendFile(file.abs);
  }));

  api.delete('/server-backups/:id', requireOwner, wrap(async (req, res) => {
    const svc = ensureService();
    const id = decodeURIComponent(req.params.id || '');
    const result = await svc.deleteBackup(id, { user: req.user.username });
    res.json({ ok: true, ...result });
  }));

  api.post('/server-backups/upload', requireOwner, express.raw({ type: 'application/octet-stream', limit: '256mb' }), wrap(async (req, res) => {
    const svc = ensureService();
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw new PanelError('請選擇要匯入的 .zip 備份檔。', 'BACKUP_ZIP', 400);
    }
    const rawName = typeof req.headers['x-backup-filename'] === 'string'
      ? decodeURIComponent(req.headers['x-backup-filename'])
      : 'upload.zip';
    const preview = await svc.stageImportBuffer(req.body, { fileName: rawName });
    res.json({ ok: true, ...preview });
  }));

  api.post('/server-backups/inspect', requireOwner, wrap(async (req, res) => {
    const svc = ensureService();
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    const importId = typeof req.body?.importId === 'string' ? req.body.importId.trim() : '';
    const preview = await svc.inspectBackup({ id, importId });
    res.json({ ok: true, ...preview });
  }));

  api.post('/server-backups/restore', requireOwner, wrap(async (req, res) => {
    const svc = ensureService();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      throw new PanelError('還原伺服器備份需要輸入面板密碼確認。', 'BAD_PASSWORD', 401);
    }
    const verified = await ctx.users.verify(req.user.username, password);
    if (!verified) {
      await record(req, 'server_backup.restore.bad_password', false, {});
      throw new PanelError('面板密碼錯誤。', 'BAD_PASSWORD', 401);
    }
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    const importId = typeof req.body?.importId === 'string' ? req.body.importId.trim() : '';
    const restoreLaunch = req.body?.restoreLaunch !== false;
    const result = await svc.restoreBackup({
      id,
      importId,
      restoreLaunch,
      user: req.user.username,
    });
    res.json(result);
  }));
}

module.exports = { registerServerBackupRoutes };
