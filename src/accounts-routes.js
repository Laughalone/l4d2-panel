'use strict';

const { PanelError } = require('./errors');
const { assertUsername, assertNewUsername } = require('./password');
const { verifyReauth } = require('./reauth');
const { clientIp } = require('./http-util');

function registerAccountRoutes(api, ctx, { record, wrap, lockMessage }) {
  function requireOwner(req, res, next) {
    if (req.user && req.user.role === 'owner') {
      next();
      return;
    }
    Promise.resolve(record(req, 'account.denied', false, {
      code: 'FORBIDDEN',
      method: req.method,
      path: req.path,
    })).finally(() => {
      res.status(403).json({
        ok: false,
        error: '只有擁有者可以管理面板帳號。',
        code: 'FORBIDDEN',
      });
    });
  }

  api.post('/account/password', wrap(async (req, res) => {
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const ip = clientIp(req);
    const check = await verifyReauth({
      users: ctx.users,
      lockout: ctx.lockout,
      username: req.user.username,
      ip,
      password: currentPassword,
    });
    if (!check.ok) {
      await record(req, 'account.password_change', false, { code: check.code });
      res.status(check.status).json({
        ok: false,
        error: check.status === 429 ? lockMessage(check.retryAfterMs) : '目前密碼錯誤。',
        code: check.code,
      });
      return;
    }
    try {
      const result = await ctx.users.changeOwnPassword(req.user.username, currentPassword, newPassword);
      await ctx.sessions.destroyAllFor(result.username, { exceptToken: req.sessionToken });
      await record(req, 'account.password_change', true, {});
      if (result.wasForced) {
        await record(req, 'account.forced_change_completed', true, {});
      }
      res.json({ ok: true, wasForced: result.wasForced });
    } catch (err) {
      await record(req, 'account.password_change', false, { code: err.code || 'PASSWORD_POLICY' });
      throw err;
    }
  }));

  api.get('/accounts', requireOwner, wrap(async (_req, res) => {
    res.json({ ok: true, accounts: await ctx.users.list() });
  }));

  api.post('/accounts', requireOwner, wrap(async (req, res) => {
    const username = req.body?.username;
    try {
      assertNewUsername(username);
    } catch (err) {
      await record(req, 'account.create', false, { code: err.code || 'USERNAME' });
      throw err;
    }
    const ip = clientIp(req);
    const check = await verifyReauth({
      users: ctx.users,
      lockout: ctx.lockout,
      username: req.user.username,
      ip,
      password: req.body?.password,
    });
    if (!check.ok) {
      await record(req, 'account.create', false, { target: username, code: check.code });
      res.status(check.status).json({
        ok: false,
        error: check.status === 429 ? lockMessage(check.retryAfterMs) : '面板密碼錯誤。',
        code: check.code,
      });
      return;
    }
    try {
      const created = await ctx.users.createOperator({ username, createdBy: req.user.username });
      await record(req, 'account.create', true, { target: created.username, role: 'operator' });
      res.json({
        ok: true,
        account: {
          username: created.username,
          role: created.role,
          createdAt: created.createdAt,
          lastLoginAt: created.lastLoginAt,
          mustChangePassword: created.mustChangePassword,
        },
        generatedPassword: created.password,
      });
    } catch (err) {
      await record(req, 'account.create', false, { target: username, code: err.code || 'ACCOUNT_CREATE' });
      throw err;
    }
  }));

  api.post('/accounts/:username/reset-password', requireOwner, wrap(async (req, res) => {
    const target = req.params.username;
    try {
      assertUsername(target);
    } catch (err) {
      await record(req, 'account.reset_password', false, { code: err.code || 'USERNAME' });
      throw err;
    }
    const ip = clientIp(req);
    const check = await verifyReauth({
      users: ctx.users,
      lockout: ctx.lockout,
      username: req.user.username,
      ip,
      password: req.body?.password,
    });
    if (!check.ok) {
      await record(req, 'account.reset_password', false, { target, code: check.code });
      res.status(check.status).json({
        ok: false,
        error: check.status === 429 ? lockMessage(check.retryAfterMs) : '面板密碼錯誤。',
        code: check.code,
      });
      return;
    }
    try {
      const result = await ctx.users.resetOperatorPassword(target);
      await ctx.sessions.destroyAllFor(result.username);
      await record(req, 'account.reset_password', true, { target: result.username });
      res.json({ ok: true, username: result.username, generatedPassword: result.password });
    } catch (err) {
      await record(req, 'account.reset_password', false, { target, code: err.code || 'ACCOUNT_RESET' });
      throw err;
    }
  }));

  api.delete('/accounts/:username', requireOwner, wrap(async (req, res) => {
    const target = req.params.username;
    try {
      assertUsername(target);
    } catch (err) {
      await record(req, 'account.delete', false, { code: err.code || 'USERNAME' });
      throw err;
    }
    if (target.toLowerCase() === req.user.username.toLowerCase()) {
      await record(req, 'account.delete', false, { target, code: 'SELF_DELETE' });
      throw new PanelError('無法刪除目前登入的帳號。', 'SELF_DELETE', 400);
    }
    const ip = clientIp(req);
    const check = await verifyReauth({
      users: ctx.users,
      lockout: ctx.lockout,
      username: req.user.username,
      ip,
      password: req.body?.password,
    });
    if (!check.ok) {
      await record(req, 'account.delete', false, { target, code: check.code });
      res.status(check.status).json({
        ok: false,
        error: check.status === 429 ? lockMessage(check.retryAfterMs) : '面板密碼錯誤。',
        code: check.code,
      });
      return;
    }
    try {
      const deleted = await ctx.users.deleteUser(target);
      await ctx.sessions.destroyAllFor(deleted.username);
      await record(req, 'account.delete', true, { target: deleted.username });
      res.json({ ok: true, username: deleted.username });
    } catch (err) {
      await record(req, 'account.delete', false, { target, code: err.code || 'ACCOUNT_DELETE' });
      throw err;
    }
  }));
}

module.exports = { registerAccountRoutes };
