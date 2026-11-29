// solve.js — a faster drop-in for makefun-diff 1.0.0.
//
// It answers exactly as makefun-diff 1.0.0 does for every input { old, new }:
// the house patch of the two texts, as one string. The rule, restated here so
// this file stands on its own:
//
// Lines. A text is cut after every "\n" (the only separator; a "\r" is part of
// its line), and a last line with no "\n" is a line too. The empty text has no
// lines; "\n" has one, an empty line. Two lines are equal when they are the
// same code units, their "\n" (or its absence) included.
//
// The edit script. The lines both texts share at their start are kept (the
// longest common prefix), then the lines both share at their end, of the lines
// left (the longest common suffix). Between them, Myers's greedy search runs
// from the first lines: for d = 0, 1, 2, ... edits and each diagonal
// k = x - y from -d to d in steps of 2 (x old lines and y new lines consumed),
// the furthest point a path of d edits reaches on k is either one old line
// past the furthest (d-1)-point on diagonal k - 1 (a deletion) or one new line
// past the furthest (d-1)-point on diagonal k + 1 (an insertion), whichever
// lies further into the old text, and the deletion when both reach the same
// point; a move past the end of either text is no candidate, and the search
// prunes no edge diagonal. From that point the path keeps every line equal in
// both texts as far as it can. The first path to reach the ends of both texts
// is the edit script, with the path it extends (and its own history) as its
// history.
//
// The patch. A first line "makefun-diff/1 old=<N> new=<M> hunks=<H>
// deleted=<D> inserted=<I>" (the texts' line counts, the hunks and the deleted
// and inserted lines), then each hunk: a line "@ <os> <ol> <ns> <nl>", where os
// is one more than the old lines before the hunk and ol the old lines it covers
// (ns and nl the same in the new text), then one line per line it covers: "="
// and the line for a kept line, "-" for a deleted one, "+" for an inserted one.
// Each run of changes between two kept lines lists its deletions, then its
// insertions. A hunk holds every change run with up to 3 kept lines before and
// after it, and two runs with at most 6 kept lines between them share a hunk,
// every kept line between them shown. A line that ends its file without a
// newline is written with one and followed by a line "%". Identical texts are
// the first line alone, hunks=0.
//
// How this file is faster than the house baseline: the baseline builds a linked
// list of path objects, one allocation per search step, and compares whole
// strings line by line. This file instead tokenizes each text once into line
// parts with a precomputed 32-bit hash per line, compares lines by hash (a
// whole-string compare only when two hashes agree, so a hash collision can
// never change an answer), and keeps the search's trace in a single flat
// Int32Array — row d at offset d*d — so the hot loop allocates nothing at all.
// The search order, the tie-break and the backtrack re-derive the same
// decisions the baseline's path objects record, so the script is identical.

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/**
 * The search's trace buffer, reused across run() calls in one process: the
 * buffer is only ever written at rows the current search fills before it reads
 * them, so an earlier case's rows can never leak into a later one.
 */
let traceBuf = null;
let traceCap = 0;

/** Run kinds inside this file: kept, deleted, inserted. */
const KEEP = 0;
const DEL = 1;
const INS = 2;

/** FNV-1a, 32-bit, over a line's code units, mixed with whether it ends in "\n". */
function lineHash(s, hasNL) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h ^ (hasNL ? 0x9e3779b9 : 0)) >>> 0;
}

/**
 * A text's lines: the parts text.split("\n") gives, each line's hash and its
 * length with its "\n" counted when it has one. Line i is parts[i]; it ends in
 * "\n" exactly when i is not the last part. The line count is the parts less
 * one, plus one when the last part is not empty (the empty text has no lines).
 */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const n = last + (parts[last] !== '' ? 1 : 0);
  const hash = new Uint32Array(n);
  const len = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const hasNL = i < last;
    hash[i] = lineHash(parts[i], hasNL);
    len[i] = parts[i].length + (hasNL ? 1 : 0);
  }
  return { parts, n, hash, len, last };
}

/** Two lines, one of each text, are the same line: same hash, same part, same length. */
function linesEqual(a, i, b, j) {
  return a.hash[i] === b.hash[j] && a.parts[i] === b.parts[j] && a.len[i] === b.len[j];
}

/**
 * Myers's greedy search on the middle slices, as the header states it, with
 * the trace in one flat Int32Array: row d starts at d*d and holds the furthest
 * old-lines-consumed x per diagonal k at index k + d, or -1 where no path
 * reached. Returns the edit runs [{ kind, count }] of the middle slices, in
 * order, kinds alternating. The caller adds the trimmed prefix and suffix.
 */
function myersRuns(a, o0, n, b, p0, m) {
  // Middle slices as views, so the search works in 0-based middle coordinates.
  const hA = a.hash.subarray(o0, o0 + n);
  const lA = a.len.subarray(o0, o0 + n);
  const pA = a.parts.slice(o0, o0 + n);
  const hB = b.hash.subarray(p0, p0 + m);
  const lB = b.len.subarray(p0, p0 + m);
  const pB = b.parts.slice(p0, p0 + m);

  // The search's first snake, on diagonal 0 at d = 0. The trace needs one row
  // per edit step, row d holding 2d+1 entries at offset d*d, so the buffer is
  // sized by the edit distance D, not by the text length: D is ~4,000 here
  // while n + m is ~54,000, and a (n+m)^2 buffer would be 11 GB. The buffer
  // starts at 4,096 rows and doubles if a case ever needs more.
  let cap = 4096;
  let trace;
  if (traceBuf !== null && traceCap >= cap) {
    trace = traceBuf;
  } else {
    trace = new Int32Array(cap * cap);
    traceBuf = trace;
    traceCap = cap;
  }
  let x = 0;
  let y = 0;
  while (x < n && y < m && hA[x] === hB[y] && pA[x] === pB[y] && lA[x] === lB[y]) {
    x++;
    y++;
  }
  trace[0] = x;
  if (x === n && y === m) return [];

  let D = -1;
  let kEnd = 0;
  outer: for (let d = 1; d <= n + m; d++) {
    if (d >= cap) {
      const nc = cap * 2;
      const nt = new Int32Array(nc * nc);
      nt.set(trace.subarray(0, cap * cap));
      trace = nt;
      traceBuf = trace;
      traceCap = nc;
      cap = nc;
    }
    const base = d * d;
    const pbase = (d - 1) * (d - 1);
    for (let k = -d; k <= d; k += 2) {
      // The (d-1)-points on diagonals k-1 (a deletion's) and k+1 (an
      // insertion's). A diagonal outside [-d+1, d-1] was never reached at d-1,
      // so it holds no candidate; reading its slot would read another row.
      const xd = k > -d ? trace[pbase + k + d - 2] : -1;
      const xi = k < d ? trace[pbase + k + d] : -1;
      let xDel = -1;
      let xIns = -1;
      if (xd >= 0 && xd < n) xDel = xd + 1;
      if (xi >= 0 && xi - k <= m) xIns = xi;
      // The deletion wins ties: byDeletion = xd, byInsertion = xi - 1, so
      // deletion wins exactly when xd + 1 >= xi, which is xDel >= xIns; an
      // invalid side reads -1 and loses to any valid one, and -1 vs -1 means
      // neither move was possible at all.
      const nx0 = xDel >= xIns ? xDel : xIns;
      if (nx0 < 0) {
        trace[base + k + d] = -1;
        continue;
      }
      let nx = nx0;
      let ny = nx - k;
      while (nx < n && ny < m && hA[nx] === hB[ny] && pA[nx] === pB[ny] && lA[nx] === lB[ny]) {
        nx++;
        ny++;
      }
      trace[base + k + d] = nx;
      if (nx === n && ny === m) {
        D = d;
        kEnd = k;
        break outer;
      }
    }
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');

  // Backtrack: re-derive each step's move from the row below, exactly as the
  // forward pass chose it, and read each step's snake off the x it reached.
  const rev = [];
  let k = kEnd;
  x = n;
  for (let d = D; d >= 1; d--) {
    const pbase = (d - 1) * (d - 1);
    const xd = k > -d ? trace[pbase + k + d - 2] : -1;
    const xi = k < d ? trace[pbase + k + d] : -1;
    let xDel = -1;
    let xIns = -1;
    if (xd >= 0 && xd < n) xDel = xd + 1;
    if (xi >= 0 && xi - k <= m) xIns = xi;
    let move;
    let xAfter;
    if (xDel >= 0 && (xIns < 0 || xDel >= xIns)) {
      move = DEL;
      xAfter = xDel;
    } else if (xIns >= 0) {
      move = INS;
      xAfter = xIns;
    } else {
      throw new Error('diff: the backtrack found no move the search took');
    }
    const snake = x - xAfter;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([move, 1]);
    if (move === DEL) {
      k = k - 1;
      x = xAfter - 1;
    } else {
      k = k + 1;
      x = xAfter;
    }
  }
  const x0 = trace[0];
  if (x0 > 0) rev.push([KEEP, x0]);
  rev.reverse();
  const runs = [];
  for (let i = 0; i < rev.length; i++) {
    const kind = rev[i][0];
    const count = rev[i][1];
    const lastRun = runs[runs.length - 1];
    if (lastRun !== undefined && lastRun[0] === kind) lastRun[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** A patch line: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(out, op, part, hasNL) {
  out.push(op, part);
  if (hasNL) out.push('\n');
  else out.push('\n%\n');
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.n;
  const m = b.n;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && linesEqual(a, prefix, b, prefix)) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && linesEqual(a, n - 1 - suffix, b, m - 1 - suffix)) suffix++;

  // The runs of the middle slices: all of one kind when a side is empty.
  const o0 = prefix;
  const o1 = n - suffix;
  const p0 = prefix;
  const p1 = m - suffix;
  const nMid = o1 - o0;
  const mMid = p1 - p0;
  let mid;
  if (nMid === 0 && mMid === 0) mid = [];
  else if (nMid === 0) mid = [[INS, mMid]];
  else if (mMid === 0) mid = [[DEL, nMid]];
  else mid = myersRuns(a, o0, nMid, b, p0, mMid);

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const aLast = a.parts.length - 1;
  const bLast = b.parts.length - 1;
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) written(out, '=', a.parts[at], at < aLast);
      for (let i = 0; i < c.dels; i++) written(out, '-', a.parts[c.o + i], c.o + i < aLast);
      for (let i = 0; i < c.ins; i++) written(out, '+', b.parts[c.p + i], c.p + i < bLast);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written(out, '=', a.parts[at], at < aLast);
  }
  return out.join('');
}
