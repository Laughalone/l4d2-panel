'use strict';

const { parseVersion } = require('./version');
const { assertPublicDownloadUrl, updateError } = require('./download');

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ASSET_RE = /^[A-Za-z0-9._-]{1,80}$/;
const STRICT_TAG_RE = /^v?\d+\.\d+\.\d+$/;

function assertRepo(repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    throw updateError('update.repo 必須是 owner/name。', 'CONFIG', 500);
  }
  return repo;
}

function assertAssetName(name, label) {
  if (typeof name !== 'string' || !ASSET_RE.test(name)) {
    throw updateError(`${label} 檔名不合法。`, 'CONFIG', 500);
  }
  return name;
}

function releaseApiUrl(repo) {
  return `https://api.github.com/repos/${assertRepo(repo)}/releases/latest`;
}

function rawChangelogUrl(repo, tag) {
  const safeRepo = assertRepo(repo);
  if (typeof tag !== 'string' || !STRICT_TAG_RE.test(tag)) {
    throw updateError('發布標籤格式不合法。', 'UPDATE_REMOTE');
  }
  return `https://raw.githubusercontent.com/${safeRepo}/${tag}/CHANGELOG.md`;
}

function selectReleaseAssets(body, { assetName, checksumName }) {
  if (!body || typeof body !== 'object') throw updateError('GitHub 回應無法解析。', 'UPDATE_REMOTE');
  const version = parseVersion(typeof body.tag_name === 'string' ? body.tag_name : '');
  if (!version) throw updateError('最新發布的版本號無法辨識。', 'UPDATE_REMOTE');
  const assets = Array.isArray(body.assets) ? body.assets : [];
  const zip = assets.find((asset) => asset && asset.name === assetName);
  const checksum = assets.find((asset) => asset && asset.name === checksumName);
  if (!zip || typeof zip.browser_download_url !== 'string') {
    throw updateError(`這個發布沒有 ${assetName}。`, 'UPDATE_REMOTE');
  }
  if (!checksum || typeof checksum.browser_download_url !== 'string') {
    throw updateError(`這個發布沒有 ${checksumName}。`, 'UPDATE_REMOTE');
  }
  assertPublicDownloadUrl(zip.browser_download_url);
  assertPublicDownloadUrl(checksum.browser_download_url);
  const notes = typeof body.body === 'string' ? body.body.slice(0, 12000) : '';
  const htmlUrl = typeof body.html_url === 'string' && body.html_url.startsWith('https://github.com/')
    ? body.html_url
    : '';
  return {
    version: version.raw,
    tag: body.tag_name,
    notes,
    htmlUrl,
    assetName,
    checksumName,
    zipUrl: zip.browser_download_url,
    checksumUrl: checksum.browser_download_url,
  };
}

module.exports = {
  assertRepo,
  assertAssetName,
  releaseApiUrl,
  rawChangelogUrl,
  selectReleaseAssets,
};
