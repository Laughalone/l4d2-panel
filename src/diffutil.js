'use strict';

function diffLines(aText, bText) {
  const a = String(aText).split('\n');
  const b = String(bText).split('\n');
  if (a.length > 4000 || b.length > 4000 || a.length * b.length > 1500000) {
    return { tooLarge: true, changed: aText !== bText, hunks: [] };
  }
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const hunks = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      hunks.push({ type: ' ', line: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      hunks.push({ type: '-', line: a[i] });
      i += 1;
    } else {
      hunks.push({ type: '+', line: b[j] });
      j += 1;
    }
  }
  while (i < n) hunks.push({ type: '-', line: a[i++] });
  while (j < m) hunks.push({ type: '+', line: b[j++] });
  return { tooLarge: false, changed: hunks.some((hunk) => hunk.type !== ' '), hunks };
}

function formatDiff(aText, bText) {
  const diff = diffLines(aText, bText);
  if (diff.tooLarge) return { tooLarge: true, changed: diff.changed, lines: [], truncated: false };
  if (!diff.changed) return { tooLarge: false, changed: false, lines: [], truncated: false };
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
  return { tooLarge: false, changed: true, lines: lines.slice(0, 800), truncated };
}

module.exports = { diffLines, formatDiff };
