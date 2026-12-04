'use strict';

async function verifyReauth({ users, lockout, username, ip, password }) {
  const locked = lockout.status(username, ip);
  if (locked.locked) {
    return { ok: false, status: 429, code: 'LOCKED', retryAfterMs: locked.retryAfterMs };
  }
  const user = typeof password === 'string' ? await users.verify(username, password) : null;
  if (!user) {
    const next = await lockout.fail(username, ip);
    return {
      ok: false,
      status: next.locked ? 429 : 401,
      code: next.locked ? 'LOCKED' : 'BAD_PASSWORD',
      retryAfterMs: next.retryAfterMs,
    };
  }
  await lockout.success(username, ip);
  return { ok: true, user };
}

module.exports = { verifyReauth };
