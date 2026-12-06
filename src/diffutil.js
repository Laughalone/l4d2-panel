'use strict';

const DIFF_ALGORITHMS = new Set(['myers', 'patience', 'lcs']);

function normalizeAlgorithm(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return DIFF_ALGORITHMS.has(s) ? s : 'myers';
}

function normalizeDiffText(text) {
  return String(text == null ? '' : text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

function trimCommonEdges(a, b) {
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
  return {
    prefix,
    suffix,
    midA: a.slice(prefix, a.length - suffix),
    midB: b.slice(prefix, b.length - suffix),
  };
}

function lcsCore(midA, midB) {
  const n = midA.length;
  const m = midB.length;
  if (n > 5000 || m > 5000 || n * m > 2500000) {
    return null;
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
  return hunks;
}

function myersCore(a, b, maxD = 4000) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line) => ({ type: '+', line }));
  if (m === 0) return a.map((line) => ({ type: '-', line }));
  if (n > 50000 || m > 50000) return null;

  const limit = Math.min(n + m, maxD);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace = [];

  for (let d = 0; d <= limit; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        // Backtrack from (n, m)
        const rev = [];
        let cx = n;
        let cy = m;
        for (let step = d; step > 0; step -= 1) {
          const prevV = trace[step];
          const ck = cx - cy;
          const prevK = (ck === -step || (ck !== step && prevV[ck - 1 + offset] < prevV[ck + 1 + offset]))
            ? ck + 1
            : ck - 1;
          const prevX = prevV[prevK + offset];
          const prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) {
            rev.push({ type: ' ', line: a[cx - 1] });
            cx -= 1;
            cy -= 1;
          }
          if (cx === prevX) {
            rev.push({ type: '+', line: b[cy - 1] });
            cy -= 1;
          } else {
            rev.push({ type: '-', line: a[cx - 1] });
            cx -= 1;
          }
        }
        while (cx > 0 && cy > 0) {
          rev.push({ type: ' ', line: a[cx - 1] });
          cx -= 1;
          cy -= 1;
        }
        rev.reverse();
        return rev;
      }
    }
  }
  return null;
}

function longestIncreasingAnchors(pairs) {
  if (pairs.length === 0) return [];
  const tails = [];
  const prevIdx = new Int32Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i += 1) {
    const val = pairs[i].ib;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]].ib < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prevIdx[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const lis = [];
  let cur = tails[tails.length - 1];
  while (cur !== -1) {
    lis.push(pairs[cur]);
    cur = prevIdx[cur];
  }
  lis.reverse();
  return lis;
}

function patienceCore(a, b, depth = 0) {
  if (a.length === 0) return b.map((line) => ({ type: '+', line }));
  if (b.length === 0) return a.map((line) => ({ type: '-', line }));
  if (a.length > 50000 || b.length > 50000) return null;

  const { prefix, suffix, midA, midB } = trimCommonEdges(a, b);
  const out = [];
  for (let k = 0; k < prefix; k += 1) out.push({ type: ' ', line: a[k] });

  if (midA.length > 0 || midB.length > 0) {
    let midHunks = null;
    if (depth < 16 && midA.length > 0 && midB.length > 0) {
      const countA = new Map();
      const posA = new Map();
      for (let i = 0; i < midA.length; i += 1) {
        const line = midA[i];
        countA.set(line, (countA.get(line) || 0) + 1);
        posA.set(line, i);
      }
      const countB = new Map();
      const posB = new Map();
      for (let j = 0; j < midB.length; j += 1) {
        const line = midB[j];
        countB.set(line, (countB.get(line) || 0) + 1);
        posB.set(line, j);
      }
      const uniquePairs = [];
      for (let i = 0; i < midA.length; i += 1) {
        const line = midA[i];
        if (countA.get(line) === 1 && countB.get(line) === 1) {
          uniquePairs.push({ ia: i, ib: posB.get(line), line });
        }
      }
      const anchors = longestIncreasingAnchors(uniquePairs);
      if (anchors.length > 0) {
        midHunks = [];
        let lastA = 0;
        let lastB = 0;
        for (const anc of anchors) {
          const sub = patienceCore(midA.slice(lastA, anc.ia), midB.slice(lastB, anc.ib), depth + 1);
          if (!sub) return null;
          midHunks.push(...sub);
          midHunks.push({ type: ' ', line: anc.line });
          lastA = anc.ia + 1;
          lastB = anc.ib + 1;
        }
        const tail = patienceCore(midA.slice(lastA), midB.slice(lastB), depth + 1);
        if (!tail) return null;
        midHunks.push(...tail);
      }
    }
    if (!midHunks) {
      midHunks = myersCore(midA, midB);
      if (!midHunks) return null;
    }
    out.push(...midHunks);
  }

  for (let k = a.length - suffix; k < a.length; k += 1) out.push({ type: ' ', line: a[k] });
  return out;
}

function diffLines(aText, bText, { algorithm = 'myers' } = {}) {
  const algo = normalizeAlgorithm(algorithm);
  const rawA = String(aText == null ? '' : aText);
  const rawB = String(bText == null ? '' : bText);
  const normA = normalizeDiffText(rawA);
  const normB = normalizeDiffText(rawB);
  if (normA === normB) {
    return { tooLarge: false, changed: false, lineEndingOnly: rawA !== rawB, algorithm: algo, hunks: [] };
  }

  const a = normA.split('\n');
  const b = normB.split('\n');
  const { prefix, suffix, midA, midB } = trimCommonEdges(a, b);

  let midHunks;
  if (algo === 'lcs') {
    midHunks = lcsCore(midA, midB);
  } else if (algo === 'patience') {
    midHunks = patienceCore(midA, midB);
  } else {
    midHunks = myersCore(midA, midB);
  }

  if (!midHunks) {
    return { tooLarge: true, changed: true, lineEndingOnly: false, algorithm: algo, hunks: [] };
  }

  const hunks = [];
  for (let k = 0; k < prefix; k += 1) hunks.push({ type: ' ', line: a[k] });
  for (let k = 0; k < midHunks.length; k += 1) hunks.push(midHunks[k]);
  for (let k = a.length - suffix; k < a.length; k += 1) hunks.push({ type: ' ', line: a[k] });

  return {
    tooLarge: false,
    changed: hunks.some((hunk) => hunk.type !== ' '),
    lineEndingOnly: false,
    algorithm: algo,
    hunks,
  };
}

function formatDiff(aText, bText, options = {}) {
  const diff = diffLines(aText, bText, options);
  if (diff.tooLarge) {
    return { tooLarge: true, changed: diff.changed, lineEndingOnly: false, algorithm: diff.algorithm, lines: [], truncated: false };
  }
  if (!diff.changed) {
    return {
      tooLarge: false,
      changed: false,
      lineEndingOnly: Boolean(diff.lineEndingOnly),
      algorithm: diff.algorithm,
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
  return { tooLarge: false, changed: true, lineEndingOnly: false, algorithm: diff.algorithm, lines: lines.slice(0, 800), truncated };
}

module.exports = { normalizeDiffText, normalizeAlgorithm, diffLines, formatDiff };
