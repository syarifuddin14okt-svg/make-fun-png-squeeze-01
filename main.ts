// png-squeeze-01 entry: a lossless PNG optimizer for the kit's drawn screenshots.
//
// Strategy, per instance (1280x720 RGBA8):
//  1. Decode the stored PNG to raw RGBA.
//  2. Analyse: all-opaque? all-grey? distinct colours (<=256 -> palette)?
//     A single fully-transparent colour used by no opaque pixel -> tRNS key.
//  3. Pick the smallest colour form: palette (type 3) when <=256 colours,
//     grey (0) / grey+alpha (4) when every pixel is grey, RGB (2) when opaque,
//     RGBA (6) otherwise.
//  4. Per-row filter choice: screen every fixed filter and the minsum /
//     fewest-pairs per-row heuristics at zlib level 6 and keep the smallest
//     whole-image stream (per-row greedy brute force is worse here: it breaks
//     long cross-row matches).
//  5. Compress the winner's filtered stream with zlib level 9 under several
//     and keep the smallest stream; write a minimal PNG (IHDR, PLTE, tRNS,
//     IDAT, IEND only, bit depth 8, no interlace).
//
// Deterministic: no clock, no environment, no randomness. Pure Node built-ins.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zc } from 'node:zlib';
import { deflateCustom } from './deflate.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ---------------- CRC-32 (PNG) ---------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let size = sig.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(sig, 0);
  let at = sig.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/* ---------------- PNG decoding ---------------- */

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80) throw new Error('bad signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (!channels) throw new Error('bad colour type ' + colourType);
  const total = idat.reduce((s, d) => s + d.length, 0);
  const z = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    z.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(z);
  const stride = width * channels;
  const out = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      cur[x] = v;
    }
    // Expand to RGBA.
    const o = y * width * 4;
    if (colourType === 6) {
      out.set(cur, o);
    } else if (colourType === 2) {
      for (let x = 0, s = 0; x < width; x++, s += 3) {
        out[o + x * 4] = cur[s];
        out[o + x * 4 + 1] = cur[s + 1];
        out[o + x * 4 + 2] = cur[s + 2];
        out[o + x * 4 + 3] = 255;
      }
      if (trns) {
        const kr = (trns[0] << 8) | trns[1];
        const kg = (trns[2] << 8) | trns[3];
        const kb = (trns[4] << 8) | trns[5];
        for (let x = 0; x < width; x++) {
          if (out[o + x * 4] === kr && out[o + x * 4 + 1] === kg && out[o + x * 4 + 2] === kb) out[o + x * 4 + 3] = 0;
        }
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        out[o + x * 4] = cur[x];
        out[o + x * 4 + 1] = cur[x];
        out[o + x * 4 + 2] = cur[x];
        out[o + x * 4 + 3] = 255;
      }
      if (trns) {
        const kg = (trns[0] << 8) | trns[1];
        for (let x = 0; x < width; x++) if (out[o + x * 4] === kg) out[o + x * 4 + 3] = 0;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0; x < width; x++, s += 2) {
        out[o + x * 4] = cur[s];
        out[o + x * 4 + 1] = cur[s];
        out[o + x * 4 + 2] = cur[s];
        out[o + x * 4 + 3] = cur[s + 1];
      }
    } else if (colourType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = cur[x];
        out[o + x * 4] = plte[idx * 3];
        out[o + x * 4 + 1] = plte[idx * 3 + 1];
        out[o + x * 4 + 2] = plte[idx * 3 + 2];
        out[o + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev.set(cur);
  }
  return { width, height, rgba: out };
}

/* ---------------- Analysis ---------------- */

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/** The one fully-transparent value the image may key by tRNS instead of alpha. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/* ---------------- Filtering ---------------- */

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v = cur[x];
    if (type === 1) v = (v - a) & 0xff;
    else if (type === 2) v = (v - b) & 0xff;
    else if (type === 3) v = (v - ((a + b) >> 1)) & 0xff;
    else v = (v - paeth(a, b, c)) & 0xff;
    out[x] = v;
  }
}

/** Sum of absolute values of the signed bytes: the PNG spec's filter heuristic. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** The fewest-distinct-pairs heuristic's cost: distinct pairs of neighbouring bytes. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;

/** Filter every row of `samples` (height rows of width*bpp) by one choice:
 * a fixed filter (0..4), a per-row heuristic ('minsum' / 'pairs'), or
 * 'brute' (each row's five filters weighed by a real zlib run at level 4
 * over the preceding 32 KiB — the kit's screen method; only used for grey
 * forms, where it measurably beats the heuristics). */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  const trial5 = [];
  for (let t = 0; t < 5; t++) trial5.push(new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = choice;
    if (typeof choice !== 'number') {
      let best = Infinity;
      if (choice === 'brute') {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        for (let t = 0; t < 5; t++) {
          trial5[t][0] = t;
          filterRow(t, cur, prev, bpp, trial5[t].subarray(1));
          const cost = deflateSync(trial5[t], { level: 4, memLevel: 9, dictionary: before }).length;
          if (cost < best) {
            best = cost;
            type = t;
          }
        }
      } else {
        for (let t = 0; t < 5; t++) {
          filterRow(t, cur, prev, bpp, trial);
          const cost = choice === 'minsum' ? signedSum(trial) : pairsOf(trial, seen, ++stamp);
          if (cost < best) {
            best = cost;
            type = t;
          }
        }
      }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

/* ---------------- Compression ---------------- */

/** Best zlib stream for filtered data: the custom lazy-matching deflate plus
 * zlib level 9 under several strategies, smallest wins. The custom deflate
 * is only kept when it actually beats zlib, so it can never hurt. */
function bestZlib(raw) {
  let best = deflateCustom(raw);
  for (const strategy of [zc.Z_DEFAULT_STRATEGY, zc.Z_FILTERED, zc.Z_HUFFMAN_ONLY, zc.Z_RLE]) {
    const z = deflateSync(raw, { level: 9, memLevel: 9, strategy });
    if (z.length < best.length) best = z;
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [chunk('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) chunks.push(chunk('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', idat));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

/** Compress one decoded image; returns the smallest PNG bytes found. */
function squeeze(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) {
      // Palette holds a non-grey image in a third of the bytes of RGB or less.
      return finishForms(forms, width, height);
    }
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return finishForms(forms, width, height);
}

function finishForms(forms, width, height) {
  // Screen every filter choice at zlib level 6 (fast), keep the smallest
  // whole-image stream, then re-compress the winner at level 9 under several
  // strategies (plus the custom lazy-matching deflate). Per-row greedy brute
  // force is only tried for grey forms: on the other themes it can pick
  // filters that break long cross-row matches and end up larger than
  // leaving rows unfiltered (i007: 77,693 vs 64,285).
  const SCREEN = { level: 6, memLevel: 8, strategy: zc.Z_DEFAULT_STRATEGY };
  let best = null;
  for (const form of forms) {
    // Grey forms also try per-row brute force (it beats the heuristics
    // there); palette forms try the light set; other channel forms the
    // fixed filters plus the two heuristics.
    const choices =
      form.colourType === 3
        ? [0, 'minsum', 'pairs']
        : form.colourType === 0 || form.colourType === 4
          ? [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']
          : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN);
      const bytes = z.length + (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  const z = bestZlib(best.data);
  return pngOfForm(width, height, best.form, z);
}

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = squeeze(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
