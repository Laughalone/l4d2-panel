'use strict';

const { parseVersion } = require('./version');
const { assertAssetName, assertRepo } = require('./release');
const { updateError } = require('./download');

function latestPageUrl(repo) {
  return `https://github.com/${assertRepo(repo)}/releases/latest`;
}

function assetDownloadUrl(repo, tag, name) {
  assertRepo(repo);
  assertAssetName(name, '更新檔');
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
    throw updateError('版本標籤不合法。', 'UPDATE_REMOTE');
  }
  return `https://github.com/${repo}/releases/download/${tag}/${name}`;
}

function parseLatestLocation(location, repo) {
  assertRepo(repo);
  if (typeof location !== 'string' || !location.trim()) {
    throw updateError('GitHub 沒有回報最新版本。', 'UPDATE_REMOTE');
  }
  let url;
  try {
    url = new URL(location, 'https://github.com');
  } catch {
    throw updateError('最新版本的位址不合法。', 'UPDATE_REMOTE');
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password) {
    throw updateError('最新版本的位址不在 GitHub。', 'UPDATE_REMOTE');
  }
  const parts = url.pathname.split('/').filter(Boolean);
  const [owner, name] = repo.split('/');
  if (parts.length !== 5 || parts[0] !== owner || parts[1] !== name || parts[2] !== 'releases' || parts[3] !== 'tag') {
    throw updateError('最新版本的位址不合法。', 'UPDATE_REMOTE');
  }
  const rawTag = parts[4];
  if (rawTag.includes('%') || rawTag.includes('..')) {
    throw updateError('最新版本的位址不合法。', 'UPDATE_REMOTE');
  }
  const version = parseVersion(rawTag);
  if (!version || version.pre || rawTag !== `v${version.raw}`) {
    throw updateError('最新發布的版本號無法辨識。', 'UPDATE_REMOTE');
  }
  return { tag: rawTag, version: version.raw };
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || headers.get(name.toLowerCase()) || '');
  }
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key] ?? '') : '';
}

function rateLimitUntil(status, headers, body, now = Date.now()) {
  const remaining = headerValue(headers, 'x-ratelimit-remaining');
  const text = typeof body === 'string' ? body : '';
  const limited = status === 429 || (status === 403 && (remaining === '0' || /rate limit/i.test(text)));
  if (!limited) return null;
  const reset = headerValue(headers, 'x-ratelimit-reset');
  if (/^\d+$/.test(reset)) {
    const ms = Number(reset) * 1000;
    if (ms > now) return ms;
  }
  const retry = headerValue(headers, 'retry-after');
  if (/^\d+$/.test(retry)) return now + Number(retry) * 1000;
  return now + 60 * 60 * 1000;
}

function formatResetClock(resetMs) {
  return new Date(resetMs).toLocaleString('zh-TW', {
    hour12: false,
    timeZone: 'Asia/Taipei',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatRateLimitMessage(resetMs, { notesOnly = false } = {}) {
  const clock = formatResetClock(resetMs);
  if (notesOnly) {
    return `GitHub API 未登入額度已用完（這台電腦的 IP 每小時 60 次，可能與其他程式共用）。發行說明約 ${clock}（台北時間）後才會再讀。版本檢查不走這組額度，仍可更新。`;
  }
  return `GitHub 速率限制已用完。請約 ${clock}（台北時間）後再按一次「檢查更新」，不要連續重試。`;
}

module.exports = {
  latestPageUrl,
  assetDownloadUrl,
  parseLatestLocation,
  headerValue,
  rateLimitUntil,
  formatResetClock,
  formatRateLimitMessage,
};
