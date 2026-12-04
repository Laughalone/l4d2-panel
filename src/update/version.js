'use strict';

const VERSION_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(input) {
  if (typeof input !== 'string') return null;
  const match = VERSION_RE.exec(input.trim());
  if (!match) return null;
  const pre = match[4] || null;
  if (pre && (pre.startsWith('.') || pre.endsWith('.') || pre.includes('..'))) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre,
    raw: `${match[1]}.${match[2]}.${match[3]}${pre ? `-${pre}` : ''}`,
  };
}

function comparePre(left, right) {
  const as = left.split('.');
  const bs = right.split('.');
  const count = Math.max(as.length, bs.length);
  for (let i = 0; i < count; i += 1) {
    if (as[i] == null) return -1;
    if (bs[i] == null) return 1;
    const aNum = /^[0-9]+$/.test(as[i]);
    const bNum = /^[0-9]+$/.test(bs[i]);
    if (aNum && bNum) {
      const diff = Number(as[i]) - Number(bs[i]);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (as[i] !== bs[i]) {
      return as[i] > bs[i] ? 1 : -1;
    }
  }
  return 0;
}

function compareVersions(a, b) {
  const left = typeof a === 'string' ? parseVersion(a) : a;
  const right = typeof b === 'string' ? parseVersion(b) : b;
  if (!left || !right || left.major == null || right.major == null) return null;
  if (left.major !== right.major) return left.major > right.major ? 1 : -1;
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1;
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1;
  if (left.pre === right.pre) return 0;
  if (left.pre && !right.pre) return -1;
  if (!left.pre && right.pre) return 1;
  return comparePre(left.pre, right.pre);
}

function isNewer(latest, current) {
  return compareVersions(latest, current) === 1;
}

module.exports = { parseVersion, compareVersions, isNewer };
