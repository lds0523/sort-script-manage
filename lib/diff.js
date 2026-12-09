'use strict';

/**
 * 段落级对齐 + 字符级差异
 * 输出按「行」组织的对比数据，供前端双栏渲染与滚动同步使用。
 */

const MAX_DP_CELLS = 4_000_000; // 超过则退化为按位置配对，避免大文档卡死

function normalize(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function bigrams(text) {
  const map = new Map();
  for (let i = 0; i < text.length - 1; i += 1) {
    const gram = text.slice(i, i + 2);
    map.set(gram, (map.get(gram) || 0) + 1);
  }
  return map;
}

/** Dice 系数，用于判断两段是否「同一段被改写」 */
function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (long.length > short.length * 4 + 10) return 0;
  if (short.length < 2) return 0;

  const sa = bigrams(a);
  const sb = bigrams(b);
  let hit = 0;
  for (const [gram, count] of sa) {
    const other = sb.get(gram);
    if (other) hit += Math.min(count, other);
  }
  const total = a.length - 1 + (b.length - 1);
  return total > 0 ? (2 * hit) / total : 0;
}

/** 完全相同段落的最长公共子序列，返回 [[ai, bi], ...] */
function lcsPairs(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return [];
  if (n * m > MAX_DP_CELLS) return [];

  const w = m + 1;
  const dp = new Int32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * w;
    const next = row + w;
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[row + j] =
        a[i] === b[j]
          ? dp[next + j + 1] + 1
          : Math.max(dp[next + j], dp[row + j + 1]);
    }
  }

  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/** 两个锚点之间的空档：用编辑距离配对「改写」，其余记为新增/删除 */
function alignGap(aStart, aEnd, bStart, bEnd, A, B, rows) {
  const n = aEnd - aStart;
  const m = bEnd - bStart;

  if (n === 0) {
    for (let j = bStart; j < bEnd; j += 1) rows.push({ kind: 'add', bi: j });
    return;
  }
  if (m === 0) {
    for (let i = aStart; i < aEnd; i += 1) rows.push({ kind: 'del', ai: i });
    return;
  }

  // 两个锚点之间行数相同，通常就是「逐行改写」，按位置配对更贴合编剧的实际修改
  if (n === m) {
    for (let k = 0; k < n; k += 1) {
      rows.push({ kind: 'mod', ai: aStart + k, bi: bStart + k });
    }
    return;
  }

  // 空档过大时退化为按位置配对，避免 O(n*m) 内存爆炸
  if (n * m > MAX_DP_CELLS) {
    const len = Math.max(n, m);
    for (let k = 0; k < len; k += 1) {
      if (k < n && k < m) {
        const sim = similarity(A[aStart + k], B[bStart + k]);
        rows.push(
          sim >= 0.42
            ? { kind: 'mod', ai: aStart + k, bi: bStart + k }
            : { kind: 'del', ai: aStart + k },
        );
        if (sim < 0.42) rows.push({ kind: 'add', bi: bStart + k });
      } else if (k < n) {
        rows.push({ kind: 'del', ai: aStart + k });
      } else {
        rows.push({ kind: 'add', bi: bStart + k });
      }
    }
    return;
  }

  const INF = 1e9;
  const w = m + 1;
  const cost = new Float64Array((n + 1) * w);
  const op = new Uint8Array((n + 1) * w); // 1=配对 2=原文独有 3=修改稿独有

  for (let i = 0; i <= n; i += 1) cost[i * w] = i;
  for (let j = 0; j <= m; j += 1) cost[j] = j;

  for (let i = 1; i <= n; i += 1) {
    const ai = aStart + i - 1;
    for (let j = 1; j <= m; j += 1) {
      const bi = bStart + j - 1;
      const sim = similarity(A[ai], B[bi]);
      const sub = sim >= 0.42 ? (1 - sim) * 1.05 : INF;
      const diag = cost[(i - 1) * w + j - 1] + sub;
      const up = cost[(i - 1) * w + j] + 1;
      const left = cost[i * w + j - 1] + 1;

      let best = diag;
      let mark = 1;
      if (up < best) {
        best = up;
        mark = 2;
      }
      if (left < best) {
        best = left;
        mark = 3;
      }
      cost[i * w + j] = best;
      op[i * w + j] = mark;
    }
  }

  const seq = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i === 0) {
      seq.push([0, j]);
      j -= 1;
    } else if (j === 0) {
      seq.push([i, 0]);
      i -= 1;
    } else {
      const mark = op[i * w + j];
      if (mark === 1) {
        seq.push([i, j]);
        i -= 1;
        j -= 1;
      } else if (mark === 2) {
        seq.push([i, 0]);
        i -= 1;
      } else {
        seq.push([0, j]);
        j -= 1;
      }
    }
  }
  seq.reverse();

  seq.forEach(([ii, jj]) => {
    if (ii && jj) rows.push({ kind: 'mod', ai: aStart + ii - 1, bi: bStart + jj - 1 });
    else if (ii) rows.push({ kind: 'del', ai: aStart + ii - 1 });
    else rows.push({ kind: 'add', bi: bStart + jj - 1 });
  });
}

function pushSeg(list, type, text) {
  if (!text) return;
  const last = list[list.length - 1];
  if (last && last.t === type) last.text += text;
  else list.push({ t: type, text });
}

/** 字符级差异：相同片段 green，改动片段分别标在两侧 */
function diffSegments(origText, subText) {
  const a = origText;
  const b = subText;
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);

  const left = [];
  const right = [];
  if (prefix) {
    pushSeg(left, 'same', a.slice(0, prefix));
    pushSeg(right, 'same', a.slice(0, prefix));
  }

  const canLcs = aMid.length && bMid.length && aMid.length * bMid.length <= 400_000;
  if (canLcs) {
    const w = bMid.length + 1;
    const dp = new Int32Array((aMid.length + 1) * w);
    for (let i = aMid.length - 1; i >= 0; i -= 1) {
      for (let j = bMid.length - 1; j >= 0; j -= 1) {
        dp[i * w + j] =
          aMid[i] === bMid[j]
            ? dp[(i + 1) * w + j + 1] + 1
            : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < aMid.length && j < bMid.length) {
      if (aMid[i] === bMid[j]) {
        pushSeg(left, 'same', aMid[i]);
        pushSeg(right, 'same', aMid[i]);
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
        pushSeg(left, 'del', aMid[i]);
        i += 1;
      } else {
        pushSeg(right, 'add', bMid[j]);
        j += 1;
      }
    }
    if (i < aMid.length) pushSeg(left, 'del', aMid.slice(i));
    if (j < bMid.length) pushSeg(right, 'add', bMid.slice(j));
  } else {
    pushSeg(left, 'del', aMid);
    pushSeg(right, 'add', bMid);
  }

  if (suffix) {
    pushSeg(left, 'same', a.slice(n - suffix));
    pushSeg(right, 'same', a.slice(n - suffix));
  }
  // left 基于原剧本（same/del），right 基于修改稿（same/add）
  return { original: left, submitted: right };
}

/**
 * @param {string[]} originalParagraphs 原剧本段落
 * @param {string[]} submittedParagraphs 修改稿段落
 */
function compareParagraphs(originalParagraphs, submittedParagraphs) {
  const A = originalParagraphs.map(normalize);
  const B = submittedParagraphs.map(normalize);

  const rows = [];
  const pairs = lcsPairs(A, B);
  let ai = 0;
  let bi = 0;

  pairs.forEach(([i, j]) => {
    alignGap(ai, i, bi, j, A, B, rows);
    rows.push({ kind: 'equal', ai: i, bi: j });
    ai = i + 1;
    bi = j + 1;
  });
  alignGap(ai, A.length, bi, B.length, A, B, rows);

  const stats = { equal: 0, modified: 0, added: 0, removed: 0 };
  const out = rows.map((row) => {
    if (row.kind === 'equal') {
      stats.equal += 1;
      return { kind: 'equal', left: submittedParagraphs[row.bi], right: originalParagraphs[row.ai] };
    }
    if (row.kind === 'add') {
      stats.added += 1;
      return { kind: 'add', left: submittedParagraphs[row.bi], right: null };
    }
    if (row.kind === 'del') {
      stats.removed += 1;
      return { kind: 'del', left: null, right: originalParagraphs[row.ai] };
    }
    stats.modified += 1;
    const seg = diffSegments(originalParagraphs[row.ai], submittedParagraphs[row.bi]);
    return {
      kind: 'mod',
      left: submittedParagraphs[row.bi],
      right: originalParagraphs[row.ai],
      leftSeg: seg.submitted,
      rightSeg: seg.original,
    };
  });

  return { rows: out, stats };
}

module.exports = { compareParagraphs, similarity, diffSegments };
