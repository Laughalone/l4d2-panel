'use strict';

function normalizeDiffText(text) {
  return String(text == null ? '' : text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

function diffLines(aText, bText) {
  const rawA = String(aText == null ? '' : aText);
  const rawB = String(bText == null ? '' : bText);
  const normA = normalizeDiffText(rawA);
  const normB = normalizeDiffText(rawB);
  if (normA === normB) {
    return { tooLarge: false, changed: false, lineEndingOnly: rawA !== rawB, hunks: [] };
  }

  const a = normA.split('\n');
  const b = normB.split('\n');

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < (minLen - prefix)
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const n = midA.length;
  const m = midB.length;

  if (n > 5000 || m > 5000 || n * m > 2500000) {
    return { tooLarge: true, changed: true, lineEndingOnly: false, hunks: [] };
  }

  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = midA[i] === midB[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const hunks = [];
  for (let k = 0; k < prefix; k += 1) {
    hunks.push({ type: ' ', line: a[k] });
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      hunks.push({ type: ' ', line: midA[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      hunks.push({ type: '-', line: midA[i] });
      i += 1;
    } else {
      hunks.push({ type: '+', line: midB[j] });
      j += 1;
    }
  }
  while (i < n) hunks.push({ type: '-', line: midA[i++] });
  while (j < m) hunks.push({ type: '+', line: midB[j++] });
  for (let k = a.length - suffix; k < a.length; k += 1) {
    hunks.push({ type: ' ', line: a[k] });
  }

  return {
    tooLarge: false,
    changed: hunks.some((hunk) => hunk.type !== ' '),
    lineEndingOnly: false,
    hunks,
  };
}

function formatDiff(aText, bText) {
  const diff = diffLines(aText, bText);
  if (diff.tooLarge) return { tooLarge: true, changed: diff.changed, lineEndingOnly: false, lines: [], truncated: false };
  if (!diff.changed) {
    return {
      tooLarge: false,
      changed: false,
      lineEndingOnly: Boolean(diff.lineEndingOnly),
      lines: [],
      truncated: false,
    };
  }
  const { hunks } = diff;
  const keep = hunks.map(() => false);
  const context = 3;
  for (let i = 0; i < hunks.length; i += 1) {
    if (hunks[i].type === ' ') continue;
    for (let j = Math.max(0, i - context); j <= Math.min(hunks.length - 1, i + context); j += 1) {
      keep[j] = true;
    }
  }
  const lines = [];
  let skipped = 0;
  const flush = () => {
    if (!skipped) return;
    lines.push({ type: 'skip', text: `… 省略 ${skipped} 行未變更 …` });
    skipped = 0;
  };
  for (let i = 0; i < hunks.length; i += 1) {
    if (!keep[i]) {
      skipped += 1;
      continue;
    }
    flush();
    const type = hunks[i].type === ' ' ? 'ctx' : hunks[i].type === '-' ? 'del' : 'add';
    lines.push({ type, text: hunks[i].line });
  }
  flush();
  const truncated = lines.length > 800;
  return { tooLarge: false, changed: true, lineEndingOnly: false, lines: lines.slice(0, 800), truncated };
}

module.exports = { normalizeDiffText, diffLines, formatDiff };
