// deflate.ts — a small zopfli-style optimal-parse DEFLATE encoder in pure JS.
// Written from RFC 1951 + the standard optimal-parse idea (DP over
// literal/match choices with exact Huffman bit costs, iterated cost model,
// per-block Huffman tables). No dependency on node:zlib for the payload.
// Output is a single zlib stream (header 0x78 0xDA + adler32 trailer).
// Deterministic: fixed block size, fixed chain limits, no clock/env reads.

// ---- RFC 1951 tables ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Length symbol for a match length (29 symbols, 257..285).
function lenSym(len) {
  let lo = 0;
  let hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distSym(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

export function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- bit writer (LSB-first, as DEFLATE requires) ----
class BitWriter {
  constructor(cap) {
    this.out = new Uint8Array(cap);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  write(value, n) {
    this.bitBuf |= (value & ((1 << n) - 1)) << this.bitCnt;
    this.bitCnt += n;
    while (this.bitCnt >= 8) {
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeRev(code, n) {
    // Write an n-bit Huffman code MSB-first into the LSB-first bit stream:
    // bit-reverse `code` so the writer's LSB-first emission sends the
    // code's most significant bit first.
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | ((code >> i) & 1);
    this.write(v, n);
  }
  finish() {
    if (this.bitCnt > 0) { this.out[this.pos++] = this.bitBuf & 0xff; this.bitBuf = 0; this.bitCnt = 0; }
    return this.out.subarray(0, this.pos);
  }
}

// ---- Huffman code lengths, length-limited (zlib-style gen_bitlen) ----
// Returns Uint8Array lengths (0 = unused), or null if the Kraft check fails.
export function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  let lastNonZero = -1;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { used++; lastNonZero = i; }
  if (used === 0) return lengths;
  if (used === 1) { lengths[lastNonZero] = 1; return lengths; }
  // Build a Huffman tree with a binary heap of node indices.
  // Nodes 0..n-1 are leaves; nodes n.. hold internal nodes (freq, left, right).
  const maxNodes = 2 * n;
  const nodeFreq = new Float64Array(maxNodes);
  const left = new Int32Array(maxNodes);
  const right = new Int32Array(maxNodes);
  for (let i = 0; i < n; i++) nodeFreq[i] = freq[i];
  const heap = new Int32Array(n + 1);
  let heapLen = 0;
  const heapPush = (v) => {
    let i = ++heapLen;
    while (i > 1) {
      const p = i >> 1;
      if (nodeFreq[heap[p]] <= nodeFreq[v]) break;
      heap[i] = heap[p]; i = p;
    }
    heap[i] = v;
  };
  const heapPop = () => {
    const top = heap[1];
    const v = heap[heapLen--];
    let i = 1;
    for (;;) {
      let c = i << 1;
      if (c > heapLen) break;
      if (c + 1 <= heapLen && nodeFreq[heap[c + 1]] < nodeFreq[heap[c]]) c++;
      if (nodeFreq[v] <= nodeFreq[heap[c]]) break;
      heap[i] = heap[c]; i = c;
    }
    heap[i] = v;
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) heapPush(i);
  let next = n;
  const depth = new Int32Array(maxNodes);
  while (heapLen >= 2) {
    const a = heapPop();
    const b = heapPop();
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    left[next] = a; right[next] = b;
    depth[next] = 0;
    heapPush(next);
    next++;
  }
  const root = heap[1];
  // Depths by walking down from the root.
  const stack = [root];
  const stackDepth = [0];
  while (stack.length > 0) {
    const node = stack.pop();
    const d = stackDepth.pop();
    if (node < n) { lengths[node] = d; continue; }
    stack.push(left[node]); stackDepth.push(d + 1);
    stack.push(right[node]); stackDepth.push(d + 1);
  }
  // Count codes per length. If some length exceeds maxBits, rebuild the
  // lengths greedily instead: start every used symbol at maxBits, then
  // shorten the most frequent symbols first, one step at a time, while
  // the Kraft sum (kept as an exact integer over 2^maxBits) stays <= 1.
  // The result is a complete prefix code (Kraft == 1) with every length
  // <= maxBits, and near-optimal bit cost.
  let maxDepth = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxDepth) maxDepth = lengths[i];
  if (maxDepth > maxBits) {
    const order = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
    order.sort((a, b) => freq[b] - freq[a] || a - b);
    lengths.fill(0);
    for (const s of order) lengths[s] = maxBits;
    let kraftNum = order.length; // each symbol at maxBits contributes 1 unit of 2^-maxBits
    const total = 1 << maxBits;
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of order) {
        const l = lengths[s];
        if (l <= 1) continue;
        const add = 1 << (maxBits - l); // shortening l -> l-1 adds 2^-l
        if (kraftNum + add <= total) {
          lengths[s] = l - 1;
          kraftNum += add;
          changed = true;
        }
      }
    }
    // Complete the code: the greedy can stop exactly 1 unit short of
    // Kraft 1 (all lengths <= maxBits-1, deficit 1). Give an unused
    // symbol (frequency 0, never emitted) length maxBits: +1 unit.
    // If no unused symbol exists, give up (caller falls back to fixed).
    while (kraftNum < total) {
      let dummy = -1;
      for (let i = 0; i < n; i++) if (freq[i] === 0 && lengths[i] === 0) { dummy = i; break; }
      if (dummy < 0) return null;
      lengths[dummy] = maxBits;
      kraftNum += 1;
    }
    if (kraftNum !== total) return null;
    return lengths;
  }
  // Kraft equality check: sum 2^-len must be exactly 1 (in dyadic rationals).
  let kraftNum = 0;
  const kraftDen = 1 << maxBits;
  for (let i = 0; i < n; i++) if (lengths[i] > 0) kraftNum += 1 << (maxBits - lengths[i]);
  if (kraftNum !== kraftDen) return null;
  return lengths;
}

// Canonical codes from lengths: returns Int32Array of codes (MSB-first ints).
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

// Fixed Huffman tables (RFC 1951).
const FIXED_LIT_LEN = new Uint8Array(288);
const FIXED_DIST_LEN = new Uint8Array(30);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
for (let i = 0; i < 30; i++) FIXED_DIST_LEN[i] = 5;
const FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);

// ---- token stream ----
// tokLit: literal byte (0..255) or match length (3..258); tokDist: 0 or distance.
const BLOCK = 131072;
const CHAIN_LIMIT = 128;
const GOOD_LEN = 64;

// Candidate match lengths for a longest match of L: 3, each length-symbol's
// maximum length <= L, and L itself (precomputed; shorter lengths inside one
// symbol are dominated by its maximum).
const CAND = [];
for (let L = 0; L <= 258; L++) {
  const list = [];
  if (L >= 3) {
    list.push(3);
    for (let s = 0; s < 29; s++) {
      const mx = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
      if (mx <= L && mx !== 3) list.push(mx);
    }
    if (L !== 3 && !list.includes(L)) list.push(L);
  }
  CAND.push(list);
}

// ---- dynamic / fixed block encoder ----
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function encodeTokens(w, tokLit, tokDist, count, litLen, litCode, distLen, distCode, isFinal, useFixed) {
  if (useFixed) {
    w.write(isFinal ? 1 : 0, 1);
    w.write(1, 2); // BTYPE 01
    for (let i = 0; i < count; i++) {
      const v = tokLit[i];
      if (tokDist[i] === 0) w.writeRev(FIXED_LIT_CODE[v], FIXED_LIT_LEN[v]);
      else {
        const s = lenSym(v);
        w.writeRev(FIXED_LIT_CODE[257 + s], FIXED_LIT_LEN[257 + s]);
        if (LEN_EXTRA[s] > 0) w.write(v - LEN_BASE[s], LEN_EXTRA[s]);
        const ds = distSym(tokDist[i]);
        w.writeRev(FIXED_DIST_CODE[ds], 5);
        if (DIST_EXTRA[ds] > 0) w.write(tokDist[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.writeRev(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);
    return;
  }
  // Frequencies.
  const freqLit = new Int32Array(288);
  const freqDist = new Int32Array(30);
  for (let i = 0; i < count; i++) {
    const v = tokLit[i];
    if (tokDist[i] === 0) freqLit[v]++;
    else { freqLit[257 + lenSym(v)]++; freqDist[distSym(tokDist[i])]++; }
  }
  freqLit[256] = 1;
  const ll = codeLengths(freqLit, 15);
  const dl = codeLengths(freqDist, 15);
  if (ll === null || dl === null) {
    encodeTokens(w, tokLit, tokDist, count, null, null, null, null, isFinal, true);
    return;
  }
  let hlit = 257;
  for (let i = 285; i >= 257; i--) if (ll[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (dl[i] > 0) { hdist = i + 1; break; }
  const lc = canonicalCodes(ll);
  const dc = canonicalCodes(dl);
  // RLE of the code-length sequence.
  const seqLen = hlit + hdist;
  const seq = new Uint8Array(seqLen);
  seq.set(ll.subarray(0, hlit), 0);
  seq.set(dl.subarray(0, hdist), hlit);
  const pairs = []; // [symbol, extra, extraBits]
  const freqCL = new Int32Array(19);
  {
    let i = 0;
    while (i < seqLen) {
      const v = seq[i];
      let run = 1;
      while (i + run < seqLen && seq[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) { const t = Math.min(r, 138); pairs.push([18, t - 11, 7]); freqCL[18]++; r -= t; }
        if (r >= 3) { pairs.push([17, r - 3, 3]); freqCL[17]++; r = 0; }
        while (r-- > 0) { pairs.push([0, 0, 0]); freqCL[0]++; }
      } else {
        pairs.push([v, 0, 0]); freqCL[v]++;
        let r = run - 1;
        while (r >= 3) { const t = Math.min(r, 6); pairs.push([16, t - 3, 2]); freqCL[16]++; r -= t; }
        while (r-- > 0) { pairs.push([v, 0, 0]); freqCL[v]++; }
      }
      i += run;
    }
  }
  const cl = codeLengths(freqCL, 7);
  if (cl === null) {
    encodeTokens(w, tokLit, tokDist, count, null, null, null, null, isFinal, true);
    return;
  }
  const cc = canonicalCodes(cl);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) if (cl[CL_ORDER[i]] > 0) { hclen = i + 1; break; }
  w.write(isFinal ? 1 : 0, 1);
  w.write(2, 2); // BTYPE 10
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.write(cl[CL_ORDER[i]], 3);
  for (const [s, e, eb] of pairs) {
    w.writeRev(cc[s], cl[s]);
    if (eb > 0) w.write(e, eb);
  }
  for (let i = 0; i < count; i++) {
    const v = tokLit[i];
    if (tokDist[i] === 0) w.writeRev(lc[v], ll[v]);
    else {
      const s = lenSym(v);
      w.writeRev(lc[257 + s], ll[257 + s]);
      if (LEN_EXTRA[s] > 0) w.write(v - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSym(tokDist[i]);
      w.writeRev(dc[ds], dl[ds]);
      if (DIST_EXTRA[ds] > 0) w.write(tokDist[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeRev(lc[256], ll[256]);
}

// ---- match finder: hash chains, one best (longest) match per position ----
// `stride` is the filtered row length (width*bpp + 1): screenshot rows
// repeat vertically, so when the hash chain is flooded (a very common
// 3-byte sequence, e.g. runs of palette index 0) and finds only a short
// match, also try exact row-stride distances stride, 2*stride, ... —
// the 2D-stride matches. Those are the matches the chain never reaches.
export function findMatches(data, off, n, bestLen, bestDist, stride = 0, bestLen2 = null, bestDist2 = null, bestLen3 = null, bestDist3 = null, bestLen4 = null, bestDist4 = null) {
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (i + 2 >= n) { bestLen[i] = 0; bestDist[i] = 0; if (bestLen2) { bestLen2[i] = 0; bestDist2[i] = 0; } if (bestLen3) { bestLen3[i] = 0; bestDist3[i] = 0; } if (bestLen4) { bestLen4[i] = 0; bestDist4[i] = 0; } continue; }
    const b0 = data[off + i];
    const b1 = data[off + i + 1];
    const b2 = data[off + i + 2];
    const h = ((b0 << 10) ^ (b1 << 5) ^ b2) & 32767;
    let cand = head[h];
    let best = 0;
    let bd = 0;
    let bestNear = 0;
    let bdNear = 0;
    let bestVeryNear = 0;
    let bdVeryNear = 0;
    let bestTiny = 0;
    let bdTiny = 0;
    let chain = CHAIN_LIMIT;
    while (cand >= 0 && chain-- > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      let len = 0;
      const maxLen = Math.min(258, n - i);
      while (len < maxLen && data[off + cand + len] === data[off + i + len]) len++;
      if (len > best) {
        best = len; bd = dist;
        if (len >= 258 || len >= GOOD_LEN) break;
      }
      if (dist <= 2048 && len > bestNear) { bestNear = len; bdNear = dist; }
      if (dist <= 256 && len > bestVeryNear) { bestVeryNear = len; bdVeryNear = dist; }
      if (dist <= 32 && len > bestTiny) { bestTiny = len; bdTiny = dist; }
      cand = prev[cand];
    }
    if (best < GOOD_LEN && stride > 0) {
      const maxLen = Math.min(258, n - i);
      for (let dist = stride; dist <= 32768 && dist <= i; dist += stride) {
        const c = i - dist;
        let len = 0;
        while (len < maxLen && data[off + c + len] === data[off + i + len]) len++;
        if (len > best) {
          best = len; bd = dist;
          if (len >= 258) break;
        }
        if (dist <= 2048 && len > bestNear) { bestNear = len; bdNear = dist; }
        if (dist <= 256 && len > bestVeryNear) { bestVeryNear = len; bdVeryNear = dist; }
        if (dist <= 32 && len > bestTiny) { bestTiny = len; bdTiny = dist; }
        }
    }
    bestLen[i] = best >= 3 ? best : 0;
    bestDist[i] = best >= 3 ? bd : 0;
    if (bestLen2) {
      bestLen2[i] = bestNear >= 3 && bdNear !== bd ? bestNear : 0;
      bestDist2[i] = bestNear >= 3 && bdNear !== bd ? bdNear : 0;
    }
    if (bestLen3) {
      bestLen3[i] = bestVeryNear >= 3 && bdVeryNear !== bd && bdVeryNear !== bdNear ? bestVeryNear : 0;
      bestDist3[i] = bestVeryNear >= 3 && bdVeryNear !== bd && bdVeryNear !== bdNear ? bdVeryNear : 0;
    }
    if (bestLen4) {
      bestLen4[i] = bestTiny >= 3 && bdTiny !== bd && bdTiny !== bdNear && bdTiny !== bdVeryNear ? bestTiny : 0;
      bestDist4[i] = bestTiny >= 3 && bdTiny !== bd && bdTiny !== bdNear && bdTiny !== bdVeryNear ? bdTiny : 0;
    }
    prev[i] = head[h];
    head[h] = i;
  }
}

// ---- optimal parse (DP) over one block ----
function optimalParse(data, off, n, bestLen, bestDist, litCost, matchLenCost, distCostArr, tokLit, tokDist, bestLen2 = null, bestDist2 = null, bestLen3 = null, bestDist3 = null, bestLen4 = null, bestDist4 = null) {
  const cost = new Float64Array(n + 1).fill(Infinity);
  const tokLenAt = new Int16Array(n + 1);
  const tokDistAt = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lc = ci + litCost[data[off + i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; tokLenAt[i + 1] = 1; }
    for (let m = 0; m < 4; m++) {
      const L = m === 0 ? bestLen[i] : m === 1 ? (bestLen2 ? bestLen2[i] : 0) : m === 2 ? (bestLen3 ? bestLen3[i] : 0) : (bestLen4 ? bestLen4[i] : 0);
      if (L < 3) continue;
      const D = m === 0 ? bestDist[i] : m === 1 ? bestDist2[i] : m === 2 ? bestDist3[i] : bestDist4[i];
      const dc = distCostArr[D];
      const cands = CAND[L];
      for (let k = 0; k < cands.length; k++) {
        const len = cands[k];
        const c = ci + matchLenCost[len] + dc;
        const j = i + len;
        if (c < cost[j]) { cost[j] = c; tokLenAt[j] = len; tokDistAt[j] = D; }
      }
    }
  }
  let count = 0;
  let j = n;
  while (j > 0) {
    const l = tokLenAt[j];
    if (l === 1) { tokLit[count] = data[off + j - 1]; tokDist[count] = 0; }
    else { tokLit[count] = l; tokDist[count] = tokDistAt[j]; }
    count++;
    j -= l;
  }
  // Reverse in place (tokens were collected backwards).
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    const tl = tokLit[a]; tokLit[a] = tokLit[b]; tokLit[b] = tl;
    const td = tokDist[a]; tokDist[a] = tokDist[b]; tokDist[b] = td;
  }
  return count;
}

function costsFromLengths(litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] === 0 ? 12 : litLen[i];
  const matchLenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const s = lenSym(len);
    matchLenCost[len] = litLen[257 + s] + LEN_EXTRA[s];
  }
  const distCostArr = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = distSym(d);
    distCostArr[d] = (distLen[s] === 0 ? 12 : distLen[s]) + DIST_EXTRA[s];
  }
  return { litCost, matchLenCost, distCostArr };
}

function freqsOf(tokLit, tokDist, count) {
  const freqLit = new Int32Array(288);
  const freqDist = new Int32Array(30);
  for (let i = 0; i < count; i++) {
    const v = tokLit[i];
    if (tokDist[i] === 0) freqLit[v]++;
    else { freqLit[257 + lenSym(v)]++; freqDist[distSym(tokDist[i])]++; }
  }
  freqLit[256] = 1;
  return { freqLit, freqDist };
}

// ---- debug: full-file tokens + per-block Huffman lengths ----
export function optimalTokensFull(data) {
  const n = data.length;
  const bestLen = new Int16Array(n);
  const bestDist = new Int32Array(n);
  findMatches(data, 0, n, bestLen, bestDist);
  const tokLit = new Int32Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  const c0 = costsFromLengths(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let count = optimalParse(data, 0, n, bestLen, bestDist, c0.litCost, c0.matchLenCost, c0.distCostArr, tokLit, tokDist, bestLen2, bestDist2, bestLen3, bestDist3, bestLen4, bestDist4);
  const f = freqsOf(tokLit, tokDist, count);
  const ll = codeLengths(f.freqLit, 15);
  const dl = codeLengths(f.freqDist, 15);
  if (ll !== null && dl !== null) {
    const c1 = costsFromLengths(ll, dl);
    count = optimalParse(data, 0, n, bestLen, bestDist, c1.litCost, c1.matchLenCost, c1.distCostArr, tokLit, tokDist, bestLen2, bestDist2, bestLen3, bestDist3, bestLen4, bestDist4);
  }
  // Split into blocks by covered bytes, compute per-block lengths.
  const blocks = [];
  let start = 0;
  let covered = 0;
  for (let i = 0; i <= count; i++) {
    const isEnd = i === count;
    if (!isEnd) covered += tokDist[i] === 0 ? 1 : tokLit[i];
    if (isEnd || (covered >= BLOCK && i + 1 < count)) {
      const bf = freqsOf(tokLit.subarray(start, i), tokDist.subarray(start, i), i - start);
      const bll = codeLengths(bf.freqLit, 15);
      const bdl = codeLengths(bf.freqDist, 15);
      blocks.push({ start, end: i, litLen: bll ? [...bll] : null, distLen: bdl ? [...bdl] : null });
      start = i;
      covered = 0;
    }
  }
  return { lit: [...tokLit.subarray(0, count)], dist: [...tokDist.subarray(0, count)], count, blocks };
}

// ---- debug: tokens of the first block (after 2 DP passes) ----
export function optimalTokens(data) {
  const n = Math.min(BLOCK, data.length);
  const bestLen = new Int16Array(n);
  const bestDist = new Int32Array(n);
  findMatches(data, 0, n, bestLen, bestDist);
  const tokLit = new Int32Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  const c0 = costsFromLengths(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let count = optimalParse(data, 0, n, bestLen, bestDist, c0.litCost, c0.matchLenCost, c0.distCostArr, tokLit, tokDist, bestLen2, bestDist2, bestLen3, bestDist3, bestLen4, bestDist4);
  const f = freqsOf(tokLit, tokDist, count);
  const ll = codeLengths(f.freqLit, 15);
  const dl = codeLengths(f.freqDist, 15);
  if (ll !== null && dl !== null) {
    const c1 = costsFromLengths(ll, dl);
    count = optimalParse(data, 0, n, bestLen, bestDist, c1.litCost, c1.matchLenCost, c1.distCostArr, tokLit, tokDist, bestLen2, bestDist2, bestLen3, bestDist3, bestLen4, bestDist4);
  }
  return { lit: tokLit.subarray(0, count), dist: tokDist.subarray(0, count), count };
}

// ---- debug stats: token counts and DP cost for the first block ----
export function optimalStats(data) {
  const n = Math.min(BLOCK, data.length);
  const bestLen = new Int16Array(n);
  const bestDist = new Int32Array(n);
  findMatches(data, 0, n, bestLen, bestDist);
  const tokLit = new Int32Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  const c0 = costsFromLengths(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let count = optimalParse(data, 0, n, bestLen, bestDist, c0.litCost, c0.matchLenCost, c0.distCostArr, tokLit, tokDist, bestLen2, bestDist2, bestLen3, bestDist3, bestLen4, bestDist4);
  let matches = 0;
  let matchBytes = 0;
  for (let i = 0; i < count; i++) if (tokDist[i] !== 0) { matches++; matchBytes += tokLit[i]; }
  const f = freqsOf(tokLit, tokDist, count);
  const ll = codeLengths(f.freqLit, 15);
  const dl = codeLengths(f.freqDist, 15);
  // DP-estimated cost of these tokens under the final Huffman lengths.
  let dpBits = 0;
  if (ll !== null && dl !== null) {
    for (let i = 0; i < count; i++) {
      if (tokDist[i] === 0) dpBits += ll[tokLit[i]];
      else {
        const s = lenSym(tokLit[i]);
        dpBits += ll[257 + s] + LEN_EXTRA[s];
        const ds = distSym(tokDist[i]);
        dpBits += dl[ds] + DIST_EXTRA[ds];
      }
    }
    dpBits += ll[256];
  }
  return { block: n, tokens: count, matches, matchBytes, litTokens: count - matches, llNull: ll === null, dlNull: dl === null, dpBits };
}

export const LAST_BLOCK_STATS = [];
// ---- entry point: optimal-parse zlib stream of `data` (Uint8Array) ----
// Tokenize the WHOLE input first (matches may span what will become block
// boundaries: a DEFLATE block never resets the 32 KiB window), then split
// the token stream into blocks of ~BLOCK covered bytes so each block gets
// its own Huffman tables. This is the shape of zopfli's pipeline.
export function compressOptimal(data, stride = 0) {
  const w = new BitWriter(data.length + 65536);
  const n = data.length;
  const bestLen = new Int16Array(n);
  const bestDist = new Int32Array(n);
  const bestLen2 = new Int16Array(n);
  const bestDist2 = new Int32Array(n);
  const bestLen3 = new Int16Array(n);
  const bestDist3 = new Int32Array(n);
  const bestLen4 = new Int16Array(n);
  const bestDist4 = new Int32Array(n);
  findMatches(data, 0, n, bestLen, bestDist, stride, bestLen2, bestDist2, bestLen3, bestDist3, bestLen4, bestDist4);
  const tokLit = new Int32Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  // Pass 0: fixed-Huffman costs.
  const c0 = costsFromLengths(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let count = optimalParse(data, 0, n, bestLen, bestDist, c0.litCost, c0.matchLenCost, c0.distCostArr, tokLit, tokDist, bestLen2, bestDist2, bestLen3, bestDist3, bestLen4, bestDist4);
  // Pass 1: costs from pass-0 token statistics.
  const f = freqsOf(tokLit, tokDist, count);
  const ll = codeLengths(f.freqLit, 15);
  const dl = codeLengths(f.freqDist, 15);
  if (ll !== null && dl !== null) {
    const c1 = costsFromLengths(ll, dl);
    count = optimalParse(data, 0, n, bestLen, bestDist, c1.litCost, c1.matchLenCost, c1.distCostArr, tokLit, tokDist, bestLen2, bestDist2, bestLen3, bestDist3, bestLen4, bestDist4);
  }
  // Split the token stream into blocks by covered input bytes.
  LAST_BLOCK_STATS.length = 0;
  let start = 0;
  let covered = 0;
  for (let i = 0; i <= count; i++) {
    const isEnd = i === count;
    const cov = isEnd ? 0 : (tokDist[i] === 0 ? 1 : tokLit[i]);
    if (!isEnd) covered += cov;
    if (isEnd || (covered >= BLOCK && i + 1 < count)) {
      const posBefore = w.pos * 8 + w.bitCnt;
      encodeTokens(w, tokLit.subarray(start, i), tokDist.subarray(start, i), i - start, null, null, null, null, isEnd, false);
      let m = 0;
      for (let k = start; k < i; k++) if (tokDist[k] !== 0) m++;
      LAST_BLOCK_STATS.push({ tokens: i - start, matches: m, bytes: Math.ceil((w.pos * 8 + w.bitCnt - posBefore) / 8) });
      start = i;
      covered = 0;
    }
  }
  const deflate = w.finish();
  if (w.pos >= w.out.length) return null;
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(deflate, 2);
  new DataView(out.buffer).setUint32(deflate.length + 2, adler32(data));
  return out;
}
