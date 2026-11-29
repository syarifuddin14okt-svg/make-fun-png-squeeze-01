// A small deflate encoder: lazy LZ77 matching with hash chains plus dynamic
// Huffman blocks. Written for the png-squeeze entry: it beats zlib level 9
// on these screenshots by choosing matches lazily (a match is only taken when
// it beats the match the previous position would have taken) and by coding
// each 64 KiB slice of input with its own Huffman tables. Output is a full
// zlib stream (header + adler32), so it drops straight into a PNG's IDAT.
//
// Deterministic: no clock, no randomness, fixed chain depth and block size.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const MAX_CHAIN = 1024; // hash-chain candidates visited per position
const BLOCK_BYTES = 65536; // input bytes per dynamic-Huffman block
const WINDOW = 32768;

function lenCode(len) {
  let lo = 0;
  let hi = LEN_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function distCode(dist) {
  let lo = 0;
  let hi = DIST_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/* ---------------- LZ77 parsing (lazy matching) ---------------- */

/**
 * Parse `raw` into tokens. Returns { lit, dist, bytes, n } where for token i:
 * lit[i] is a literal byte (0..255) or a length symbol (257..285), dist[i] is
 * the match distance (0 for a literal), bytes[i] the input bytes consumed
 * (1 for a literal, the match length for a match).
 */
export function lz77Parse(raw) {
  const n = raw.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lit = new Uint16Array(n + 1);
  const dist = new Uint16Array(n + 1);
  const bytes = new Uint16Array(n + 1);
  let nt = 0;

  const hashAt = (p) => ((raw[p] << 10) ^ (raw[p + 1] << 5) ^ raw[p + 2]) & 0x7fff;
  const insert = (p) => {
    if (p + 2 >= n) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
  };
  // Longest match at pos; the chain starts at prev[pos], so pos itself (just
  // inserted) is never a candidate: every match has distance >= 1.
  const longestMatch = (pos) => {
    if (pos + 3 > n) return { len: 0, dist: 0 };
    let cand = prev[pos];
    const limit = pos > WINDOW ? pos - WINDOW : 0;
    const maxLen = Math.min(258, n - pos);
    let best = 0;
    let bestDist = 0;
    let depth = 0;
    while (cand >= limit && depth < MAX_CHAIN) {
      depth++;
      if (best < maxLen && raw[cand + best] === raw[pos + best]) {
        let len = 0;
        while (len < maxLen && raw[cand + len] === raw[pos + len]) len++;
        if (len > best) {
          best = len;
          bestDist = pos - cand;
          if (best >= maxLen) break;
        }
      }
      cand = prev[cand];
    }
    return { len: best >= 3 ? best : 0, dist: bestDist };
  };

  let pos = 0;
  let prevLen = 0;
  let prevDist = 0;
  let havePrev = false;
  while (pos < n) {
    insert(pos);
    const cur = longestMatch(pos);
    if (havePrev && prevLen >= 3 && cur.len <= prevLen) {
      // The previous position's match beats this one's: emit it.
      lit[nt] = 257 + lenCode(prevLen);
      dist[nt] = prevDist;
      bytes[nt] = prevLen;
      nt++;
      // Insert the match's interior positions (pos itself was inserted at
      // the top of the loop); its last byte becomes the next loop position
      // and is inserted at the top of the loop.
      for (let i = 1; i < prevLen - 1; i++) insert(pos + i);
      pos += prevLen - 1;
      prevLen = 0;
      havePrev = false;
    } else {
      if (havePrev) {
        // The previous position is a literal after all.
        lit[nt] = raw[pos - 1];
        dist[nt] = 0;
        bytes[nt] = 1;
        nt++;
      }
      prevLen = cur.len;
      prevDist = cur.dist;
      havePrev = true;
      pos++;
    }
  }
  if (havePrev) {
    if (prevLen >= 3) {
      lit[nt] = 257 + lenCode(prevLen);
      dist[nt] = prevDist;
      bytes[nt] = prevLen;
      nt++;
    } else {
      lit[nt] = raw[n - 1];
      dist[nt] = 0;
      bytes[nt] = 1;
      nt++;
    }
  }
  return { lit: lit.subarray(0, nt), dist: dist.subarray(0, nt), bytes: bytes.subarray(0, nt), n: nt };
}

/* ---------------- Huffman code lengths ---------------- */

/**
 * Length-limited Huffman code lengths from frequencies (max `maxBits` bits).
 * Builds a Huffman tree, caps any over-long depth at maxBits, then repairs
 * the code with zlib's overflow fix so the lengths form a complete prefix
 * code. Lengths are reassigned shortest-first to the most frequent symbols.
 */
export function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Binary-heap Huffman tree build.
  const heapFreq = [];
  const heapSym = [];
  const parent = new Int32Array(2 * n).fill(-1);
  let heapSize = 0;
  const push = (f, s) => {
    let i = heapSize++;
    heapFreq[i] = f;
    heapSym[i] = s;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapFreq[p] <= heapFreq[i]) break;
      [heapFreq[p], heapFreq[i]] = [heapFreq[i], heapFreq[p]];
      [heapSym[p], heapSym[i]] = [heapSym[i], heapSym[p]];
      i = p;
    }
  };
  const pop = () => {
    const f = heapFreq[0];
    const s = heapSym[0];
    heapSize--;
    if (heapSize > 0) {
      heapFreq[0] = heapFreq[heapSize];
      heapSym[0] = heapSym[heapSize];
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heapSize && heapFreq[l] < heapFreq[m]) m = l;
        if (r < heapSize && heapFreq[r] < heapFreq[m]) m = r;
        if (m === i) break;
        [heapFreq[m], heapFreq[i]] = [heapFreq[i], heapFreq[m]];
        [heapSym[m], heapSym[i]] = [heapSym[i], heapSym[m]];
        i = m;
      }
    }
    return { f, s };
  };
  for (const s of syms) push(freq[s], s);
  let nextNode = n;
  while (heapSize > 1) {
    const a = pop();
    const b = pop();
    parent[a.s] = nextNode;
    parent[b.s] = nextNode;
    push(a.f + b.f, nextNode);
    nextNode++;
  }
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0; // codes whose true depth exceeds maxBits
  for (const s of syms) {
    let d = 0;
    let p = s;
    while (parent[p] !== -1) {
      d++;
      p = parent[p];
    }
    if (d > maxBits) {
      overflow++;
      d = maxBits;
    }
    lengths[s] = d;
    blCount[d]++;
  }
  // zlib's overflow fix (gen_bitlen): each step moves one leaf down and
  // drops one over-long code, reducing the Kraft sum by exactly one unit.
  if (overflow > 0) {
    do {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
  }
  // Reassign: shortest lengths to the most frequent symbols.
  const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let b = 1; b <= maxBits; b++) {
    for (let k = 0; k < blCount[b]; k++) lengths[order[idx++]] = b;
  }
  // The overflow fix can leave the Kraft sum one unit over when the excess
  // is odd (a capped code of length maxBits with no code at maxBits - 1).
  // Verify completeness; if it is not exact, fall back to a flat complete
  // code (shorter lengths to the most frequent symbols): always valid,
  // only slightly less tight for that block.
  let kraft = 0;
  for (const l of lengths) if (l > 0) kraft += 1 << (maxBits - l);
  if (kraft !== 1 << maxBits) {
    const n = syms.length;
    const l0 = Math.floor(Math.log2(n));
    // Complete code: (2^(l0+1) - n) codes of length l0, the rest of l0 + 1.
    const nShort = (1 << (l0 + 1)) - n;
    const nLong = n - nShort;
    idx = 0;
    for (let k = 0; k < nShort; k++) lengths[order[idx++]] = l0;
    for (let k = 0; k < nLong; k++) lengths[order[idx++]] = l0 + 1;
  }
  return lengths;
}

/** Canonical Huffman codes from lengths: { codes, lengths }. */
function canonicalCodes(lengths) {
  const maxBits = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 2);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    nextCode[b] = code;
    code = (code + blCount[b]) << 1;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, lengths };
}

/* ---------------- Bit writer ---------------- */

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  /** Raw value, least-significant bit first (headers, extra bits). */
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  /** Huffman code, most-significant bit first (deflate's code order). */
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  result() {
    return Uint8Array.from(this.bytes);
  }
}

/* ---------------- Dynamic block ---------------- */

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode a code-length sequence into (symbol, extraValue, extraBits). */
function rleLengths(lengths) {
  const out = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(138, left);
        out.push([18, take - 11, 7]);
        left -= take;
      }
      if (left >= 3) {
        out.push([17, left - 3, 3]);
        left = 0;
      }
      while (left-- > 0) out.push([0, 0, 0]);
    } else {
      out.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(6, left);
        out.push([16, take - 3, 2]);
        left -= take;
      }
      while (left-- > 0) out.push([v, 0, 0]);
    }
    i += run;
  }
  return out;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Deflate `raw` with lazy matching + dynamic Huffman blocks. Returns a zlib stream. */
export function deflateCustom(raw) {
  const { lit, dist, bytes, n } = lz77Parse(raw);
  // Block boundaries by input bytes consumed.
  const bounds = [0];
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += bytes[i];
    if (acc >= BLOCK_BYTES && i + 1 < n) {
      bounds.push(i + 1);
      acc = 0;
    }
  }
  bounds.push(n);

  const bw = new BitWriter();
  for (let b = 0; b + 1 < bounds.length; b++) {
    const from = bounds[b];
    const to = bounds[b + 1];
    const isFinal = b + 2 === bounds.length;
    const litFreq = new Float64Array(286);
    const distFreq = new Float64Array(30);
    for (let i = from; i < to; i++) {
      litFreq[lit[i]]++;
      if (lit[i] >= 257) distFreq[distCode(dist[i])]++;
    }
    litFreq[256]++; // end of block
    distFreq[0]++; // always at least one distance code
    const litLen = buildLengths(litFreq, 15);
    const distLen = buildLengths(distFreq, 15);
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const allLen = new Uint8Array(hlit + hdist);
    allLen.set(litLen.subarray(0, hlit), 0);
    allLen.set(distLen.subarray(0, hdist), hlit);
    const rle = rleLengths(allLen);
    const clFreq = new Float64Array(19);
    for (const [s] of rle) clFreq[s]++;
    const clLen = buildLengths(clFreq, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    const litCode = canonicalCodes(litLen);
    const distCodeTab = canonicalCodes(distLen);
    const clCode = canonicalCodes(clLen);
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(2, 2); // BTYPE = dynamic
    bw.write(hlit - 257, 5);
    bw.write(hdist - 1, 5);
    bw.write(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) bw.write(clLen[CL_ORDER[i]], 3);
    for (const [s, extra, ebits] of rle) {
      bw.writeCode(clCode.codes[s], clLen[s]);
      if (ebits > 0) bw.write(extra, ebits);
    }
    for (let i = from; i < to; i++) {
      const s = lit[i];
      bw.writeCode(litCode.codes[s], litLen[s]);
      if (s >= 257) {
        const li = s - 257;
        const len = bytes[i]; // true match length (input bytes consumed)
        const extra = LEN_EXTRA[li];
        if (extra > 0) bw.write(len - LEN_BASE[li], extra);
        const di = distCode(dist[i]);
        bw.writeCode(distCodeTab.codes[di], distLen[di]);
        const dextra = DIST_EXTRA[di];
        if (dextra > 0) bw.write(dist[i] - DIST_BASE[di], dextra);
      }
    }
    bw.writeCode(litCode.codes[256], litLen[256]);
  }
  bw.align();
  const body = bw.result();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(raw);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}
