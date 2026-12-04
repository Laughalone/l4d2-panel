'use strict';

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

async function atomicWrite(file, data) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fs.writeFile(tmp, data);
    await fs.chmod(tmp, 0o600).catch(() => {});
    try {
      await fs.rename(tmp, file);
    } catch (err) {
      if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
      await fs.copyFile(tmp, file);
      await fs.rm(tmp, { force: true });
    }
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

module.exports = { atomicWrite };
