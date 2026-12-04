'use strict';

const { runFromManifest } = require('../src/update/engine');

const manifestPath = process.argv[2];
if (process.argv.length !== 3 || typeof manifestPath !== 'string' || !manifestPath) {
  console.error('用法：node scripts/apply-update.js <pending.json>');
  process.exit(2);
}

runFromManifest(manifestPath).then((result) => {
  if (!result || !result.ok || result.rolledBack) process.exit(1);
  process.exit(0);
}).catch((err) => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
