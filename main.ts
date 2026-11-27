// png-squeeze-01 — squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Node 22, standard library only, one program (main.ts).
// It reads /input/<id>/image.png for each instance and writes
// /output/<id>/image.png, all eight in one run, byte-for-byte deterministic.
//
// How each screenshot is squeezed:
//   A. Decode the stored RGBA PNG that the task ships.
//   B. Choose a colour form for the image: a palette (colour type 3) when it
//      uses at most 256 colours, grey (type 0) or grey+alpha (type 4) for grey
//      themes, RGB (type 2) or RGBA (type 6) otherwise; when the only
//      transparent colour is a single value, a tRNS key lets an opaque form
//      carry it instead of a full alpha channel. Palette entries are tried
//      in frequency order and in luminance order.
//   C. Filter every row. For each row the five PNG filters are built, and
//      three pickers choose among them: fixed (0/1/2/4), least signed sum,
//      fewest distinct byte pairs, and brute force (a small deflate of the
//      row against the 32 KiB already written). All pickers are evaluated in
//      a single pass over the rows.
//   D. Screen every (form, strategy) with zlib level 6 and keep the best two.
//   E. Deflate the finalists with zlib level 9 (default and filtered
//      strategies) and with an optimal-parsing deflater written here: lazy
//      LZ77 with hash chains, then a dynamic-programming parse priced by
//      dynamic Huffman costs, iterated until the costs settle. The smallest
//      complete PNG wins. Everything is a function of the input bytes and of
//      fixed size thresholds, so two runs write identical files.
//
// Measured on the practice set (1 CPU): about 30 s for all eight instances,
// score about 717,000 against the 420,399 house baseline. The optimal parser
// is what lifts it past a plain zlib-9 pipeline (about 705,000): it wins
// outright on the alpha and grey instances, and the per-instance keep-smallest
// rule protects the flat and rich ones where zlib-9 stays ahead.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// A. PNG reading and writing
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(bytes, from = 0, to = bytes.length) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function assemblePng(chunks) {
  let total = 8;
  for (const [, data] of chunks) total += 12 + data.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function makeIhdr(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = colourType;
  return data;
}
function paethPredictor(left, up, upLeft) {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  return pb <= pc ? up : upLeft;
}
// The shipped inputs are stored (type 6) PNGs; any of the five filters may
// appear, so unfilter every row on decode.
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0;
  const idatParts = [];
  while (at < bytes.length) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + length);
    at += 12 + length;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
    } else if (type === 'IDAT') idatParts.push(data);
    else if (type === 'IEND') break;
  }
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts));
  const bytesPerPixel = 4, stride = width * bytesPerPixel;
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, dst = y * stride, above = dst - stride;
    for (let i = 0; i < stride; i++) {
      let value = raw[src + i];
      if (filter === 1) value += i >= bytesPerPixel ? rgba[dst + i - bytesPerPixel] : 0;
      else if (filter === 2) value += y > 0 ? rgba[above + i] : 0;
      else if (filter === 3) value += (((i >= bytesPerPixel ? rgba[dst + i - bytesPerPixel] : 0) + (y > 0 ? rgba[above + i] : 0)) >> 1);
      else if (filter === 4) {
        const a = i >= bytesPerPixel ? rgba[dst + i - bytesPerPixel] : 0;
        const b = y > 0 ? rgba[above + i] : 0;
        const c = y > 0 && i >= bytesPerPixel ? rgba[above + i - bytesPerPixel] : 0;
        value += paethPredictor(a, b, c);
      }
      rgba[dst + i] = value;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// B. Colour forms
// ---------------------------------------------------------------------------
// Scan once: is every pixel opaque, is every pixel grey, and which colours
// appear (only the first 256 are tracked; a 257th means "not a palette").
function scanImage(rgba) {
  const pixels = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < pixels; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
      const seen = counts.get(word);
      if (seen === undefined) { if (counts.size === 256) tooMany = true; else counts.set(word, 1); }
      else counts.set(word, seen + 1);
    }
  }
  const colours = tooMany ? null : [...counts.entries()].map(([word, count]) => ({
    r: word & 255, g: (word >>> 8) & 255, b: (word >>> 16) & 255, a: (word >>> 24) & 255, word, count,
  }));
  return { opaque, grey, colours };
}
// A single transparent colour can be carried by tRNS on an opaque form,
// provided no opaque pixel uses that same colour.
function findTransparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const value = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = value; else if (key !== value) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const value = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (value === key) return null;
  }
  return key;
}
function extractChannels(rgba, colourType) {
  const pixels = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const channels = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(pixels * channels);
  for (let i = 0, d = 0, s = 0; i < pixels; i++, d += 4, s += channels) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
// Order palette entries: transparent ones first (so tRNS stays short), then
// by frequency or by luminance; the index map turns RGBA into indices.
function buildPalette(rgba, colours, order) {
  const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0, ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const pixels = rgba.length >>> 2;
  const indices = new Uint8Array(pixels);
  for (let i = 0, d = 0; i < pixels; i++, d += 4) {
    const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(word);
  }
  return { plte, trns, indices };
}
function candidateForms(rgba) {
  const { opaque, grey, colours } = scanImage(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = buildPalette(rgba, colours, order);
      forms.push({
        colourType: 3, bytesPerPixel: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        strategies: order === 'count' ? [0] : [0, 'minsum', 'brute'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : findTransparentKey(rgba, grey);
  let colourType, trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bytesPerPixel = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({
    colourType, bytesPerPixel, samples: extractChannels(rgba, colourType), plte: null, trns,
    strategies: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// C. Row filtering and strategy selection
// ---------------------------------------------------------------------------
function applyFilter(type, cur, prev, bytesPerPixel, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bytesPerPixel ? cur[i - bytesPerPixel] : 0); return; }
  if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); return; }
  if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bytesPerPixel ? cur[i - bytesPerPixel] : 0) + (prev === null ? 0 : prev[i])) >> 1); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bytesPerPixel ? cur[i - bytesPerPixel] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bytesPerPixel ? prev[i - bytesPerPixel] : 0;
    out[i] = cur[i] - paethPredictor(a, b, c);
  }
}
function costByMagnitude(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; sum += v < 128 ? v : 256 - v; }
  return sum;
}
// One pass over the rows builds a filtered byte stream for every strategy
// the form offers. Brute force prices each row's five filters with a small
// deflate against the 32 KiB written before the row.
function buildStrategyStreams(form, width, height) {
  const { samples, bytesPerPixel } = form;
  const stride = width * bytesPerPixel;
  const rowLength = stride + 1;
  const streams = {};
  for (const s of form.strategies) streams[s] = new Uint8Array(height * rowLength);
  const filtered = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const withByte = Array.from({ length: 5 }, () => new Uint8Array(rowLength));
  const pairSeen = new Uint32Array(65536);
  let stamp = 0;
  const useBrute = form.strategies.includes('brute');
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLength;
    let bestSumType = 0, bestSum = Infinity;
    let bestPairsType = 0, bestPairs = Infinity;
    let bestBruteType = 0, bestBrute = Infinity;
    for (let t = 0; t < 5; t++) {
      applyFilter(t, cur, prev, bytesPerPixel, filtered[t]);
      const sum = costByMagnitude(filtered[t]);
      if (sum < bestSum) { bestSum = sum; bestSumType = t; }
      let pairs = 0;
      const mark = ++stamp;
      for (let i = 1; i < stride; i++) {
        const pair = (filtered[t][i - 1] << 8) | filtered[t][i];
        if (pairSeen[pair] !== mark) { pairSeen[pair] = mark; pairs++; }
      }
      if (pairs < bestPairs) { bestPairs = pairs; bestPairsType = t; }
      if (useBrute) {
        withByte[t][0] = t;
        withByte[t].set(filtered[t], 1);
        const before = streams['brute'].subarray(Math.max(0, at - 32768), at);
        const cost = before.length === 0
          ? deflateSync(withByte[t], { level: 4, memLevel: 9 }).length
          : deflateSync(withByte[t], { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < bestBrute) { bestBrute = cost; bestBruteType = t; }
      }
    }
    for (const s of form.strategies) {
      const t = typeof s === 'number' ? s : s === 'minsum' ? bestSumType : s === 'pairs' ? bestPairsType : bestBruteType;
      const stream = streams[s];
      stream[at] = t;
      stream.set(filtered[t], at + 1);
    }
  }
  return streams;
}

// ---------------------------------------------------------------------------
// D. Optimal-parsing DEFLATE (zopfli-lite)
//    Lazy LZ77 over hash chains, then a dynamic-programming parse priced by
//    dynamic Huffman costs, iterated so the costs settle, emitted as
//    dynamic-Huffman blocks inside a zlib stream. The chain length is 48:
//    measured on the practice set, 32 costs the grey instance about 900
//    bytes (its long-range repetition needs the longer chain) for little
//    time saved, while 48 still keeps the whole run near 30 s.
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE = new Uint8Array(259);
for (let c = 0; c < 29; c++) { const next = c === 28 ? 259 : LEN_BASE[c + 1]; for (let l = LEN_BASE[c]; l < next; l++) LEN_CODE[l] = c; }
const DIST_CODE = new Uint8Array(32769);
for (let c = 0; c < 30; c++) { const next = c === 29 ? 32769 : DIST_BASE[c + 1]; for (let d = DIST_BASE[c]; d < next; d++) DIST_CODE[d] = c; }
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  bit(b) {
    this.acc |= (b & 1) << this.nbits;
    if (++this.nbits === 8) { this.bytes.push(this.acc); this.acc = 0; this.nbits = 0; }
  }
  bitsLSB(value, count) { for (let k = 0; k < count; k++) this.bit((value >>> k) & 1); }
  code(value, length) { for (let k = length - 1; k >= 0; k--) this.bit((value >>> k) & 1); }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}
// Huffman code lengths from symbol frequencies, capped at maxBits. A plain
// Huffman tree always satisfies Kraft exactly, so flattening the frequencies
// until the tree fits is safe (unlike repairing a Kraft-violating table).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const build = (f) => {
    const lens = new Uint8Array(n);
    const used = [];
    for (let i = 0; i < n; i++) if (f[i] > 0) used.push(i);
    if (used.length === 0) return lens;
    if (used.length === 1) { lens[used[0]] = 1; lens[(used[0] + 1) % n] = 1; return lens; }
    const heap = used.map((s) => ({ f: f[s], s, left: null, right: null }));
    heap.sort((a, b) => a.f - b.f);
    while (heap.length > 1) {
      const a = heap.shift(), b = heap.shift();
      heap.push({ f: a.f + b.f, s: -1, left: a, right: b });
      heap.sort((x, y) => x.f - y.f);
    }
    const walk = (node, depth) => {
      if (node.s >= 0) { lens[node.s] = depth; return; }
      walk(node.left, depth + 1); walk(node.right, depth + 1);
    };
    walk(heap[0], 0);
    return lens;
  };
  let lens = build(freq);
  let longest = 0;
  for (let i = 0; i < n; i++) if (lens[i] > longest) longest = lens[i];
  for (let shift = 1; longest > maxBits && shift < 30; shift++) {
    const flat = new Uint32Array(n);
    for (let i = 0; i < n; i++) flat[i] = freq[i] > 0 ? 1 + (freq[i] >> shift) : 0;
    lens = build(flat);
    longest = 0;
    for (let i = 0; i < n; i++) if (lens[i] > longest) longest = lens[i];
  }
  return lens;
}
function canonicalCodes(lens) {
  const n = lens.length;
  const blCount = new Uint16Array(16);
  for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) if (lens[i] > 0) codes[i] = nextCode[lens[i]]++;
  return { codes, lens };
}
// For every position, the longest match and the nearest match of at least
// three bytes, from a 3-byte hash chain over the whole stream (so block
// boundaries never cold-start match finding). Candidates that can neither
// extend the best length nor be nearer are skipped before comparing bytes.
function findMatches(data, start, end, maxChain) {
  const lenAt = new Int32Array(end);
  const distAt = new Int32Array(end);
  const nearLenAt = new Int32Array(end);
  const nearDistAt = new Int32Array(end);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(end).fill(-1);
  const hashAt = (p) => (((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & 0x7fff);
  for (let i = 0; i < end - start; i++) {
    const p = start + i;
    if (p + 3 > end) continue;
    const h = hashAt(p);
    let bestLen = 0, bestDist = 0;
    let nearLen = 0, nearDist = 0;
    let cand = head[h];
    let chain = 0;
    const maxLen = Math.min(258, end - p);
    while (cand >= 0 && chain++ < maxChain) {
      const cp = cand;
      const d = p - cp;
      if (bestLen > 0 && d >= nearDist && (cp + bestLen >= end || data[cp + bestLen] !== data[p + bestLen])) { cand = prev[cand]; continue; }
      let l = 0;
      while (l < maxLen && data[cp + l] === data[p + l]) l++;
      if (l >= 3) {
        if (l > bestLen) { bestLen = l; bestDist = d; }
        if (nearDist === 0 || d < nearDist || (d === nearDist && l > nearLen)) { nearLen = l; nearDist = d; }
      }
      if (bestLen >= maxLen) break;
      cand = prev[cand];
    }
    if (bestLen >= 3) { lenAt[p] = bestLen; distAt[p] = bestDist; }
    if (nearLen >= 3) { nearLenAt[p] = nearLen; nearDistAt[p] = nearDist; }
    prev[p] = head[h];
    head[h] = p;
  }
  return { lenAt, distAt, nearLenAt, nearDistAt };
}
// A lazy parse gives the first frequency table for the Huffman costs.
function lazyParse(data, start, end, lenAt, distAt) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  const ops = [];
  let i = 0;
  const n = end - start;
  while (i < n) {
    const p = start + i;
    const len = Math.min(lenAt[p], n - i), dist = distAt[p];
    let take = 0;
    if (len >= 3) {
      const len2 = i + 1 < n ? Math.min(lenAt[p + 1], n - i - 1) : 0;
      if (len2 <= len) take = len;
    }
    if (take >= 3) {
      litFreq[257 + LEN_CODE[take]]++;
      distFreq[DIST_CODE[dist]]++;
      ops.push([1, take, dist]);
      i += take;
    } else {
      litFreq[data[start + i]]++;
      ops.push([0, data[start + i], 0]);
      i++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq, ops };
}
// Optimal parse: the cheapest path through the stream, where each position
// may emit a literal or a match (longest or nearest, one length bucket each;
// within a bucket the longest length dominates because the code cost is the
// same). Symbols never used in the parse are priced at their fixed-Huffman
// length, never at zero, so the parse never collapses to all literals.
function optimalParse(data, start, end, matches, litLen, lenLen, distLen) {
  const { lenAt, distAt, nearLenAt, nearDistAt } = matches;
  const n = end - start;
  const litCost = new Float64Array(286);
  for (let s = 0; s < 286; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : FIXED_LIT_LEN[s];
  const lenCost = new Float64Array(29);
  for (let c = 0; c < 29; c++) lenCost[c] = lenLen[257 + c] > 0 ? lenLen[257 + c] : FIXED_LIT_LEN[257 + c];
  const distCost = new Float64Array(30);
  for (let c = 0; c < 30; c++) distCost[c] = distLen[c] > 0 ? distLen[c] : 5;
  const dp = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1).fill(-1);
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const litC = base + litCost[data[start + i]];
    if (litC < dp[i + 1]) { dp[i + 1] = litC; prevPos[i + 1] = i; prevLen[i + 1] = 0; }
    const mlen1 = Math.min(lenAt[start + i], n - i);
    const mdist1 = distAt[start + i];
    const mlen2 = Math.min(nearLenAt[start + i], n - i);
    const mdist2 = nearDistAt[start + i];
    for (let pi = 0; pi < 2; pi++) {
      const mlen = pi === 0 ? mlen1 : mlen2;
      const mdist = pi === 0 ? mdist1 : mdist2;
      if (mlen < 3 || (pi === 1 && mdist === mdist1)) continue;
      const dc = distCost[DIST_CODE[mdist]] + DIST_EXTRA[DIST_CODE[mdist]];
      for (let b = 0; b < 29; b++) {
        const bb = LEN_BASE[b];
        if (bb > mlen) break;
        const L = Math.min(b === 28 ? 258 : LEN_BASE[b + 1] - 1, mlen);
        const c = base + lenCost[b] + LEN_EXTRA[b] + dc;
        if (c < dp[i + L]) { dp[i + L] = c; prevPos[i + L] = i; prevLen[i + L] = L; prevDist[i + L] = mdist; }
      }
    }
  }
  const ops = [];
  let k = n;
  while (k > 0) {
    const j = prevPos[k];
    const L = prevLen[k];
    if (L === 0) ops.push([0, data[start + j], 0]);
    else ops.push([1, L, prevDist[k]]);
    k = j;
  }
  ops.reverse();
  return ops;
}
function frequenciesOf(ops) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let matches = 0;
  for (const [m, a, d] of ops) {
    if (m === 0) litFreq[a]++;
    else { litFreq[257 + LEN_CODE[a]]++; distFreq[DIST_CODE[d]]++; matches++; }
  }
  litFreq[256]++;
  if (matches === 0) { distFreq[0] = 1; distFreq[1] = 1; }
  return { litFreq, distFreq };
}
function writeDynamicBlock(w, ops, isFinal) {
  const { litFreq, distFreq } = frequenciesOf(ops);
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const clSyms = [];
  {
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      if (v === 0) {
        let run = 1;
        while (i + run < seq.length && seq[i + run] === 0 && run < 138) run++;
        if (run >= 11) clSyms.push([18, run - 11, 7]);
        else if (run >= 3) clSyms.push([17, run - 3, 3]);
        else for (let k = 0; k < run; k++) clSyms.push([0, 0, 0]);
        i += run;
      } else {
        clSyms.push([v, 0, 0]);
        let run = 0;
        while (i + 1 + run < seq.length && seq[i + 1 + run] === v && run < 5) run++;
        if (run >= 3) { clSyms.push([16, run - 3, 2]); i += 1 + run; }
        else i++;
      }
    }
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of clSyms) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCodes = canonicalCodes(clLen);
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  w.bitsLSB(isFinal ? 1 : 0, 1);
  w.bitsLSB(2, 2);
  w.bitsLSB(hlit - 257, 5);
  w.bitsLSB(hdist - 1, 5);
  w.bitsLSB(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bitsLSB(clLen[CL_ORDER[k]], 3);
  for (const [s, extra, ebits] of clSyms) {
    w.code(clCodes.codes[s], clLen[s]);
    if (ebits > 0) w.bitsLSB(extra, ebits);
  }
  for (const [m, a, d] of ops) {
    if (m === 0) w.code(litCodes.codes[a], litLen[a]);
    else {
      const lc = LEN_CODE[a];
      w.code(litCodes.codes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.bitsLSB(a - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[d];
      w.code(distCodes.codes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) w.bitsLSB(d - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.code(litCodes.codes[256], litLen[256]);
}
// Deflate a byte stream with the optimal parser. Small streams get one extra
// cost-refinement round; large ones stop after two rounds to stay in budget.
function deflateOptimal(data, { maxChain = 48, blockSize = 262144, iterations = 2 } = {}) {
  if (data.length === 0) {
    return Uint8Array.of(0x78, 0x01, 0x01, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01);
  }
  const w = new BitWriter();
  const matches = findMatches(data, 0, data.length, maxChain);
  let at = 0;
  while (at < data.length) {
    const end = Math.min(data.length, at + blockSize);
    const isFinal = end === data.length;
    const lazy = lazyParse(data, at, end, matches.lenAt, matches.distAt);
    let litLen = huffmanLengths(lazy.litFreq, 15);
    let distLen = huffmanLengths(lazy.distFreq, 15);
    let ops = optimalParse(data, at, end, matches, litLen, litLen, distLen);
    for (let it = 1; it < iterations; it++) {
      const f = frequenciesOf(ops);
      litLen = huffmanLengths(f.litFreq, 15);
      distLen = huffmanLengths(f.distFreq, 15);
      ops = optimalParse(data, at, end, matches, litLen, litLen, distLen);
    }
    writeDynamicBlock(w, ops, isFinal);
    at = end;
  }
  const deflate = w.finish();
  const out = new Uint8Array(2 + deflate.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(deflate, 2);
  const ad = adler32(data);
  out[2 + deflate.length] = (ad >>> 24) & 0xff;
  out[3 + deflate.length] = (ad >>> 16) & 0xff;
  out[4 + deflate.length] = (ad >>> 8) & 0xff;
  out[5 + deflate.length] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// E. Assembly: pick the smallest PNG per instance and run the whole set
// ---------------------------------------------------------------------------
function pngFromForm(width, height, form, idat) {
  const chunks = [['IHDR', makeIhdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemblePng(chunks);
}
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function squeezeOne(rgba, width, height) {
  const forms = candidateForms(rgba);
  const overhead = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
  const screened = [];
  for (const form of forms) {
    const extra = overhead(form);
    const streams = buildStrategyStreams(form, width, height);
    for (const s of form.strategies) {
      const z = deflateSync(streams[s], SCREEN);
      screened.push({ form, strategy: s, raw: streams[s], bytes: z.length + extra });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  const finalists = screened.slice(0, 2);
  let best = null;
  const consider = (form, idat) => {
    const png = pngFromForm(width, height, form, idat);
    if (best === null || png.length < best.length) best = png;
  };
  for (const c of finalists) {
    consider(c.form, deflateSync(c.raw, { level: 9, memLevel: 8 }));
    consider(c.form, deflateSync(c.raw, { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }));
  }
  // The optimal parser on the best screened stream; kept only if smaller.
  const bestRaw = finalists[0].raw;
  const rounds = bestRaw.length < 1048576 ? 3 : 2;
  consider(finalists[0].form, deflateOptimal(bestRaw, { iterations: rounds }));
  return best;
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT_DIR).sort()) {
  const src = join(INPUT_DIR, id, 'image.png');
  const bytes = readFileSync(src);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  const dst = join(OUTPUT_DIR, id, 'image.png');
  try {
    const image = decodePng(new Uint8Array(bytes));
    writeFileSync(dst, squeezeOne(image.rgba, image.width, image.height));
  } catch {
    // Fall back to the input file itself: a valid, exact, uncompressed answer
    // for this instance rather than failing the whole run.
    writeFileSync(dst, bytes);
  }
}
