'use strict';

const fs = require('fs');
const https = require('https');
const { URL } = require('url');
const { PanelError } = require('../errors');

function updateError(message, code = 'UPDATE', status = 502) {
  return new PanelError(message, code, status);
}

function assertPublicDownloadUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw updateError('下載網址不合法。', 'UPDATE_URL', 400);
  }
  if (url.protocol !== 'https:') throw updateError('只允許 HTTPS 下載。', 'UPDATE_URL', 400);
  if (url.username || url.password) throw updateError('下載網址不合法。', 'UPDATE_URL', 400);
  const host = url.hostname.toLowerCase();
  const allowed = host === 'github.com' || host === 'api.github.com' || host.endsWith('.githubusercontent.com');
  if (!allowed || host.includes('..') || host.endsWith('.githubusercontent.com.') || !host.includes('.')) {
    throw updateError('下載網址不在 GitHub。', 'UPDATE_URL', 400);
  }
  return url;
}

function downloadToFile(urlString, dest, options = {}) {
  const maxBytes = options.maxBytes || 80 * 1024 * 1024;
  const timeoutMs = options.timeoutMs || 60000;
  const redirects = options.redirects == null ? 5 : options.redirects;
  const url = assertPublicDownloadUrl(urlString);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      fs.rm(dest, { force: true }, () => reject(err));
    };
    const req = https.get(url, {
      headers: {
        'User-Agent': 'l4d2-panel',
        Accept: 'application/octet-stream',
      },
      timeout: timeoutMs,
    }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        res.resume();
        if (redirects <= 0) {
          fail(updateError('下載重新導向次數過多。', 'UPDATE_URL'));
          return;
        }
        if (!res.headers.location) {
          fail(updateError('下載重新導向沒有目標。', 'UPDATE_URL'));
          return;
        }
        let next;
        try {
          next = new URL(res.headers.location, url).toString();
        } catch (err) {
          fail(updateError('下載重新導向不合法。', 'UPDATE_URL', 400));
          return;
        }
        if (settled) return;
        settled = true;
        downloadToFile(next, dest, { maxBytes, timeoutMs, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        res.resume();
        fail(updateError(`下載失敗（HTTP ${status}）。`, 'UPDATE_DOWNLOAD'));
        return;
      }
      const out = fs.createWriteStream(dest);
      let received = 0;
      let tooBig = false;
      res.on('data', (chunk) => {
        received += chunk.length;
        if (received > maxBytes && !tooBig) {
          tooBig = true;
          res.destroy();
          out.destroy();
          fail(updateError('下載檔案過大。', 'UPDATE_DOWNLOAD', 400));
        }
      });
      res.on('error', (err) => fail(updateError(`下載失敗：${err.message}`, 'UPDATE_DOWNLOAD')));
      out.on('error', (err) => {
        if (tooBig) return;
        fail(updateError(`無法寫入下載檔：${err.message}`, 'UPDATE_DOWNLOAD'));
      });
      out.on('finish', () => {
        if (settled || tooBig) return;
        settled = true;
        resolve({ bytes: received });
      });
      res.pipe(out);
    });
    req.on('timeout', () => {
      req.destroy();
      fail(updateError('下載逾時。', 'UPDATE_DOWNLOAD', 504));
    });
    req.on('error', (err) => {
      if (err instanceof PanelError) fail(err);
      else fail(updateError(`下載失敗：${err.message}`, 'UPDATE_DOWNLOAD'));
    });
  });
}

module.exports = { assertPublicDownloadUrl, downloadToFile, updateError };
