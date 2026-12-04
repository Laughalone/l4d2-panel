'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const selfsigned = require('selfsigned');
const { PanelError } = require('./errors');

function networkNames() {
  const names = [
    { type: 2, value: 'localhost' },
    { type: 2, value: 'l4d2-panel.local' },
    { type: 7, ip: '127.0.0.1' },
  ];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.internal) continue;
      if (item.family === 'IPv4' || item.family === 4) names.push({ type: 7, ip: item.address });
    }
  }
  return names;
}

function generatePems(altNames) {
  return selfsigned.generate([{ name: 'commonName', value: 'l4d2-panel.local' }], {
    keySize: 2048,
    days: 825,
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });
}

async function loadTls(config) {
  const { resolved } = config;
  if (config.tls.cert && config.tls.key) {
    try {
      const [cert, key] = await Promise.all([fs.readFile(resolved.certFile), fs.readFile(resolved.keyFile)]);
      return { cert, key, generated: false };
    } catch (err) {
      throw new PanelError(`無法讀取 TLS 憑證或私鑰：${err.message}`, 'TLS', 500);
    }
  }
  if (!config.tls.autoGenerate) throw new PanelError('未設定 TLS 憑證，且已關閉自動產生。', 'TLS', 500);
  try {
    await fs.access(resolved.certFile);
    await fs.access(resolved.keyFile);
    const [cert, key] = await Promise.all([fs.readFile(resolved.certFile), fs.readFile(resolved.keyFile)]);
    return { cert, key, generated: false };
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (!config.quiet) console.log('正在產生自簽 TLS 憑證…');
  let pems;
  try {
    pems = generatePems(networkNames());
  } catch {
    pems = generatePems([{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }]);
  }
  await fs.mkdir(path.dirname(resolved.certFile), { recursive: true });
  await fs.writeFile(resolved.certFile, pems.cert);
  await fs.writeFile(resolved.keyFile, pems.private);
  await fs.chmod(resolved.keyFile, 0o600).catch(() => {});
  return { cert: pems.cert, key: pems.private, generated: true };
}

module.exports = { loadTls };
