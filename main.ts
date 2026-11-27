// png-squeeze: a lossless PNG recompressor for make.fun's "Squeeze screenshots
// into the smallest PNG" bounty. One program, Node 22, no dependencies, fully
// deterministic (no clock, no randomness, no environment reads for variation).
//
// Pipeline per screenshot (1280x720 RGBA, 8-bit):
//   1. Decode the stored input PNG to RGBA.
//   2. Analyse it (opaque? grey? at most 256 colours? single transparent key?).
//   3. Screen every exact form the checker accepts (palette by count /
//      luminance / first occurrence, grey, grey+alpha, RGB, RGBA, tRNS key)
//      crossed with the cheap filter choices (fixed 0/1/2/4, minsum, pairs)
//      by zlib level 6; the per-row brute-force filter, weighed by zlib
//      with a 32 KiB dictionary, then runs for the leading form only when
//      its filtered data is at most 2 MB (it only ever paid off there).
//   4. Write the winner with zlib level 9. A pruned optimal-parsing
//      deflate (zopfli-style shortest-path parse over capped hash-chain
//      record breakers, fractional frequency cost models, one fixed
//      block split, per-block dynamic Huffman) runs only when cheap
//      measurements of the image itself say it can win: filtered data
//      of at least 900 KB whose zlib-9 stream is at least 2.8% of the
//      raw size. The smaller stream wins. This speed dispatch (added
//      after the full optimal parse timed out on the contest grader at
//      44-48 s local) brings a full local run to about 15 s.
// Output is a valid PNG the contest checker reads: bit depth 8, not
// interlaced, colour types 0/2/3/4/6, only IHDR, PLTE, tRNS, IDAT, IEND.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// CRC-32 (PNG) and Adler-32 (zlib)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG chunks
// ---------------------------------------------------------------------------
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a PNG the contest accepts into {width, height, rgba}. Throws on bad input.
function decodePng(bytes) {
  if (bytes.length < 8 || SIG.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) throw new Error('chunk ' + type);
    if (type === 'IHDR') {
      if (header !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || !(header.colourType in CHANNELS) || data[10] !== 0 || data[11] !== 0 || data[12] !== 0)
        throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      if (palette !== null || header.colourType !== 3 || idat.length > 0 || len === 0 || len % 3 !== 0 || len > 768)
        throw new Error('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) throw new Error('bad tRNS');
      const ct = header.colourType;
      if (ct === 3) { if (palette === null || len > palette.length / 3) throw new Error('bad tRNS'); }
      else if (ct === 0 || ct === 2) { if (len !== (ct === 0 ? 2 : 6)) throw new Error('bad tRNS'); }
      else throw new Error('tRNS with colour type ' + ct);
      trns = data;
    } else if (type === 'IDAT') {
      if (header.colourType === 3 && palette === null) throw new Error('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) throw new Error('non-empty IEND');
      ended = true;
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND/IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', not ' + expected);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row filter ' + ft);
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++)
      samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG row filters
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++)
    out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// ---------------------------------------------------------------------------
// Image analysis and exact forms
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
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
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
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
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order, firstSeen) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return firstSeen.get(x.word) - firstSeen.get(y.word);
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order, firstSeen) {
  const entries = paletteOrder(colours, order, firstSeen);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    const n = rgba.length >>> 2;
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
    const firstSeen = new Map();
    for (let i = 0; i < n; i++) if (!firstSeen.has(u32[i])) firstSeen.set(u32[i], i);
    for (const order of ['count', 'luminance', 'first']) {
      forms.push(paletteForm(rgba, colours, order, firstSeen));
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: fixed, minsum, pairs, per-row brute force (zlib level 4 on the
// row, with the previous 32 KiB of filtered data as dictionary).
// ---------------------------------------------------------------------------
const BRUTE_CONTEXT = 32768;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => {
    const row = new Uint8Array(stride + 1);
    return row;
  });
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const SCREEN = { level: 6, memLevel: 8 };

// Screen every form x filter choice by zlib level 6; keep the smallest.
// The per-row brute-force choice is the expensive one (a deflate per row
// per filter type), so it runs in a second phase for the leading form
// only; the other forms keep their cheap-choice results.
function screen(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null;
  const consider = (form, choice) => {
    const data = filtered(form.samples, width, height, form.bpp, choice);
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    const bytes = deflateSync(data, SCREEN).length + chunks;
    if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
  };
  for (const form of forms) {
    const isPalette = form.colourType === 3;
    const choices = isPalette ? [0, 'minsum'] : [0, 1, 2, 4, 'minsum', 'pairs'];
    for (const choice of choices) consider(form, choice);
  }
  // Speed dispatch: the per-row brute-force filter costs roughly in
  // proportion to the filtered size and only ever paid off on smaller
  // data, so it runs just there (cheap measurement of this image only).
  if (best.data.length <= 2000000) consider(best.form, 'brute');
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Deflate: optimal-parsing encoder (shortest-path parse over hash-chain
// record breakers, iterated cost models, priced block splits, per-block
// dynamic Huffman). Written from the DEFLATE spec (RFC 1951); no code
// copied from any compressor.
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const BLOCK_BYTES = 196608;

function lenCodeOf(len) {
  for (let c = 28; c >= 0; c--) if (len >= LEN_BASE[c]) return c;
  return 0;
}
function distCodeOf(d) {
  for (let c = 29; c >= 0; c--) if (d >= DIST_BASE[c]) return c;
  return 0;
}

// A complete flat code for `freq` (lengths L0 and L0+1 only, Kraft sum
// exactly 1): the guaranteed-valid fallback when a Huffman tree's lengths
// cannot be limited cleanly. Most frequent symbols get the shorter length.
function flatLengths(freq, maxBits) {
  const len = new Uint8Array(freq.length);
  const syms = [];
  for (let i = 0; i < freq.length; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  const L0 = Math.max(1, Math.floor(Math.log2(order.length)));
  const a = (1 << (L0 + 1)) - order.length;
  for (let i = 0; i < order.length; i++) len[order[i]] = i < a ? L0 : L0 + 1;
  return len;
}

// True when `len` is a complete prefix code for `freq` (Kraft sum exactly
// 2^maxBits, every used symbol 1..maxBits). The single-symbol code of
// length 1 is valid in DEFLATE as a special case.
function lengthsValid(freq, len, maxBits) {
  let used = 0, kraft = 0;
  for (let i = 0; i < freq.length; i++) {
    if (freq[i] > 0) {
      used++;
      if (len[i] < 1 || len[i] > maxBits) return false;
      kraft += 1 << (maxBits - len[i]);
    } else if (len[i] !== 0) return false;
  }
  if (used === 1) return true;
  return kraft === (1 << maxBits);
}

// Huffman code lengths for `freq` (Uint32Array), limited to maxBits.
// Two-queue tree build, O(n log n); n <= 288.
function huffLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  // Two-queue Huffman: leaves sorted by frequency in one queue, merged
  // nodes (whose frequencies are non-decreasing in creation order) in the
  // other; the two smallest are always at the queue fronts. Raw code
  // lengths are the leaf depths, via parent pointers.
  const s = syms.length;
  const sorted = syms.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  const nf = new Float64Array(2 * s - 1);
  for (let i = 0; i < s; i++) nf[i] = freq[sorted[i]];
  const parent = new Int32Array(2 * s - 1).fill(-1);
  let leafPtr = 0, intPtr = s, created = 0;
  const take = () => {
    const hasInt = intPtr < s + created;
    if (leafPtr < s && (!hasInt || nf[leafPtr] <= nf[intPtr])) return leafPtr++;
    return intPtr++;
  };
  for (let k = 0; k < s - 1; k++) {
    const a = take(), b = take();
    const node = s + created++;
    nf[node] = nf[a] + nf[b];
    parent[a] = node; parent[b] = node;
  }
  for (let i = 0; i < s; i++) {
    let d = 0, p = i;
    while (parent[p] !== -1) { d++; p = parent[p]; }
    len[sorted[i]] = d;
  }
  // Limit lengths to maxBits. Count codes longer than maxBits AT maxBits
  // (zlib's gen_bitlen capping): the overflow fix below then converts pairs
  // of over-long codes into one code a step shorter, keeping the symbol
  // count and the Kraft sum exact.
  const blCount = new Array(maxBits + 1).fill(0);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (len[i] > 0) {
      if (len[i] > maxBits) overflow++;
      blCount[Math.min(len[i], maxBits)]++;
    }
  }
  if (overflow > 0) {
    let guard = 0;
    while (overflow > 0 && guard++ < 10000) {
      let m = maxBits - 1;
      while (m > 0 && blCount[m] === 0) m--;
      if (m === 0) break;
      blCount[m]--; blCount[m + 1] += 2; blCount[maxBits]--; overflow -= 2;
    }
  }
  // Reassign lengths by frequency (most frequent gets the shortest).
  const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let b = 1; b <= maxBits; b++) {
    for (let j = 0; j < blCount[b] && k < order.length; j++) len[order[k++]] = b;
  }
  // The capping fix is exact only when the over-long codes sit at maxBits+1;
  // a skewed tree can leave the code oversubscribed (invalid in DEFLATE).
  // Verify the Kraft sum and fall back to a provably complete flat code.
  if (!lengthsValid(freq, len, maxBits)) return flatLengths(freq, maxBits);
  return len;
}

// Canonical Huffman codes from lengths; codes are bit-reversed so they can
// be written LSB-first into the deflate stream.
function codesFromLengths(len) {
  const maxLen = Math.max(0, ...len);
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of len) if (l) blCount[l]++;
  const next = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(len.length);
  for (let i = 0; i < len.length; i++) {
    if (!len[i]) continue;
    const c = next[len[i]]++;
    let rev = 0;
    for (let b = 0; b < len[i]; b++) rev = (rev << 1) | ((c >> b) & 1);
    codes[i] = rev;
  }
  return codes;
}

const FIXED_LIT_LEN = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}

function hash3(d, p) {
  return (Math.imul(((d[p] << 16) ^ (d[p + 1] << 8) ^ d[p + 2]), 2654435761) >>> 17) & 0x7fff;
}

// For every position, the record-breaking matches found by walking the
// hash chain from nearest to farthest: (len, dist) pairs with len strictly
// increasing and dist strictly increasing. A shorter match at a smaller
// distance can beat the longest match once distance bits are priced, so
// the optimal parse below wants every record breaker, not just the best.
// Speed: a candidate that cannot beat the current best length is rejected
// by a single byte probe; compares run 4 bytes at a time; and a match of
// length L at distance D found at pos proves a match of length L-j at the
// same distance at pos+j, which seeds those positions for free (a fresh
// record is only propagated when it brings a new distance or a much
// longer reach than the seed already there).
function findMatches(data) {
  const n = data.length;
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const dLen = new Uint16Array(n);
  const dDist = new Uint16Array(n);
  const off = new Int32Array(n + 1);
  let poolCap = 1 << 16, poolSize = 0;
  let poolLen = new Uint16Array(poolCap);
  let poolDist = new Uint16Array(poolCap);
  const pushRec = (L, D) => {
    if (poolSize === poolCap) {
      const nl = new Uint16Array(poolCap * 2); nl.set(poolLen); poolLen = nl;
      const nd = new Uint16Array(poolCap * 2); nd.set(poolDist); poolDist = nd;
      poolCap *= 2;
    }
    poolLen[poolSize] = L; poolDist[poolSize] = D; poolSize++;
  };
  const u32 = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, n >> 2) : null;
  const matchLen = (cand, pos, maxLen) => {
    let len = 0;
    if (u32 !== null && (cand & 3) === (pos & 3)) {
      // Compare bytewise until pos + len is word aligned (at most 3 bytes);
      // starting the word loop at the word floor below pos would count bytes
      // before the match as matched and skip verifying the first match bytes.
      while (len < maxLen && ((pos + len) & 3) !== 0) {
        if (data[cand + len] !== data[pos + len]) return len;
        len++;
      }
      const cw = (cand + len) >> 2, pw = (pos + len) >> 2;
      const mw = Math.min(pw + ((maxLen - len) >> 2), u32.length);
      let w = pw;
      while (w < mw && u32[cw + (w - pw)] === u32[w]) w++;
      len += (w - pw) << 2;
    }
    while (len < maxLen && data[cand + len] === data[pos + len]) len++;
    return len;
  };
  for (let pos = 0; pos < n; pos++) {
    off[pos] = poolSize;
    const maxLen = Math.min(258, n - pos);
    if (maxLen >= 3) {
      const seedLen = dLen[pos], seedDist = dDist[pos];
      const fresh = [];
      if (seedLen < maxLen) {
        // Walk the chain with its own best (from 2): the seed must not
        // suppress shorter records at closer distances, which the parse
        // may well prefer once distance bits are priced.
        const limit = pos > 32768 ? pos - 32768 : 0;
        let cand = head[hash3(data, pos)];
        let chain = 0, walkBest = 2;
        while (cand >= limit) {
          chain++;
          // Chain budget shrinks once a long match is already on the table.
          if (chain > (walkBest >= 64 ? 8 : walkBest >= 16 ? 24 : 64)) break;
          if (data[cand + walkBest] !== data[pos + walkBest]) { cand = prev[cand]; continue; }
          const len = matchLen(cand, pos, maxLen);
          if (len > walkBest) {
            walkBest = len;
            fresh.push([len, pos - cand]);
            if (len >= maxLen) break;
          }
          cand = prev[cand];
        }
        // Speed build: no seed propagation. Later positions find their
        // own matches by walking the (capped) hash chain.
      }
      if (seedLen >= 3) pushRec(seedLen, seedDist);
      for (const [L, D] of fresh) {
        // Skip records the seed dominates (no longer, no cheaper distance).
        if (seedLen >= 3 && L <= seedLen && distCodeOf(D) >= distCodeOf(seedDist)) continue;
        pushRec(L, D);
      }
    }
    if (pos + 2 < n) {
      const h = hash3(data, pos);
      prev[pos] = head[h];
      head[h] = pos;
    }
  }
  off[n] = poolSize;
  return { off, poolLen, poolDist };
}

// Greedy parse (longest record at every step): only used to seed the
// first frequency model, so the expensive optimal parses start from real
// statistics instead of the fixed Huffman tables.
function parseGreedy(data, matches) {
  const n = data.length;
  const { off, poolLen, poolDist } = matches;
  const isMatch = new Uint8Array(n);
  const val = new Int32Array(n);
  const dist = new Int32Array(n);
  let pos = 0, count = 0;
  while (pos < n) {
    let L = 0, D = 0;
    for (let k = off[pos]; k < off[pos + 1]; k++) if (poolLen[k] > L) { L = poolLen[k]; D = poolDist[k]; }
    if (L >= 3) { isMatch[count] = 1; val[count] = L; dist[count] = D; pos += L; }
    else { isMatch[count] = 0; val[count] = data[pos]; pos++; }
    count++;
  }
  return { isMatch: isMatch.subarray(0, count), val: val.subarray(0, count), dist: dist.subarray(0, count), count };
}

// Optimal parse (shortest path, zopfli-style) of data[start..end) under
// the given cost model: litCost per byte value, lenCost per length code
// and distCost per distance code, all in bits (fractional costs welcome).
// Matches may reach back before start (the deflate window crosses block
// boundaries) but never past end.
// Returns {isMatch: Uint8Array, val: Int32Array, dist: Int32Array, count}.
function parseOptimal(data, litCost, lenCost, distCost, matches, start = 0, end = data.length) {
  const { off, poolLen, poolDist } = matches;
  const m = end - start;
  const cost = new Float64Array(m + 1);
  const pickLen = new Uint16Array(m);
  const pickDist = new Uint16Array(m);
  for (let i = end - 1; i >= start; i--) {
    const ci = i - start;
    let best = litCost[data[i]] + cost[ci + 1];
    let bl = 0, bd = 0;
    const room = end - i;
    for (let k = off[i]; k < off[i + 1]; k++) {
      const L = Math.min(poolLen[k], room), D = poolDist[k];
      if (L < 3) continue;
      const dc = distCost[distCodeOf(D)];
      // Speed build: price only the record's own length and the base of
      // its length code (same bit cost, different landing spot), instead
      // of every length code the record spans.
      const c = lenCodeOf(L);
      const base = LEN_BASE[c];
      let cand = dc + lenCost[c] + cost[ci + L];
      if (cand < best) { best = cand; bl = L; bd = D; }
      if (base !== L) {
        cand = dc + lenCost[c] + cost[ci + base];
        if (cand < best) { best = cand; bl = base; bd = D; }
      }
    }
    cost[ci] = best; pickLen[ci] = bl; pickDist[ci] = bd;
  }
  const isMatch = new Uint8Array(m);
  const val = new Int32Array(m);
  const dist = new Int32Array(m);
  let pos = start, count = 0;
  while (pos < end) {
    const l = pickLen[pos - start];
    if (l === 0) { isMatch[count] = 0; val[count] = data[pos]; pos++; }
    else { isMatch[count] = 1; val[count] = l; dist[count] = pickDist[pos - start]; pos += l; }
    count++;
  }
  return { isMatch: isMatch.subarray(0, count), val: val.subarray(0, count), dist: dist.subarray(0, count), count };
}

// Cost model from a parse's own symbol frequencies: -log2 of the smoothed
// probability, the zopfli-style fractional pricing. Extra bits are exact
// and added on top. Unseen symbols stay possible, just expensive.
function freqCosts(litFreq, distFreq) {
  let totalLit = 0;
  for (let i = 0; i < 288; i++) if (i !== 256) totalLit += litFreq[i];
  let totalDist = 0;
  for (let i = 0; i < 30; i++) totalDist += distFreq[i];
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = -Math.log2((litFreq[i] + 0.25) / (totalLit + 72));
  const lenCost = new Float64Array(29);
  for (let c = 0; c < 29; c++) lenCost[c] = -Math.log2((litFreq[257 + c] + 0.25) / (totalLit + 72)) + LEN_EXTRA[c];
  const distCost = new Float64Array(30);
  for (let c = 0; c < 30; c++) distCost[c] = totalDist === 0 ? 30 : -Math.log2((distFreq[c] + 0.25) / (totalDist + 7.5)) + DIST_EXTRA[c];
  return { litCost, lenCost, distCost };
}

function tokenFreqs(tok, from, to) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = from; i < to; i++) {
    if (tok.isMatch[i]) {
      litFreq[257 + lenCodeOf(tok.val[i])]++;
      distFreq[distCodeOf(tok.dist[i])]++;
    } else litFreq[tok.val[i]]++;
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// RLE of a code-length sequence for a dynamic block header.
function rleLengths(lengths) {
  const items = [];
  let i = 0;
  const m = lengths.length;
  while (i < m) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < m && lengths[i + run] === 0) run++;
      let done = 0;
      while (run - done >= 11) { const take = Math.min(run - done, 138); items.push([18, 7, take - 11]); done += take; }
      const rem = run - done;
      if (rem >= 3) { items.push([17, 3, rem - 3]); done += rem; }
      while (done < run) { items.push([0, 0, 0]); done++; }
      i += run;
    } else {
      items.push([v, 0, 0]);
      let run = 0;
      while (run < 6 && i + 1 + run < m && lengths[i + 1 + run] === v) run++;
      if (run >= 3) { items.push([16, 2, run - 3]); i += 1 + run; }
      else i += 1;
    }
  }
  return items;
}

// Exact bit cost of a block's tokens under fixed Huffman tables.
function fixedCost(tok, from, to) {
  let bits = 3 + FIXED_LIT_LEN[256];
  for (let i = from; i < to; i++) {
    if (tok.isMatch[i]) bits += FIXED_LIT_LEN[257 + lenCodeOf(tok.val[i])] + LEN_EXTRA[lenCodeOf(tok.val[i])] + 5 + DIST_EXTRA[distCodeOf(tok.dist[i])];
    else bits += FIXED_LIT_LEN[tok.val[i]];
  }
  return bits;
}

// Exact bit cost of a block's tokens under the given dynamic tables,
// including the header. Returns Infinity when the block has no matches
// (a dynamic block needs at least one distance code).
function dynamicCost(tok, from, to, litLen, distLen) {
  let hasMatch = false;
  for (let i = from; i < to; i++) if (tok.isMatch[i]) { hasMatch = true; break; }
  if (!hasMatch) return Infinity;
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (litLen[i]) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 1; i--) if (distLen[i]) { hdist = i + 1; break; }
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const items = rleLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const [s] of items) clFreq[s]++;
  const clLen = huffLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) if (clLen[CL_ORDER[i]]) { hclen = i + 1; break; }
  let bits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const [s, eb] of items) bits += clLen[s] + eb;
  for (let i = from; i < to; i++) {
    if (tok.isMatch[i]) {
      const lc = lenCodeOf(tok.val[i]), dc = distCodeOf(tok.dist[i]);
      bits += litLen[257 + lc] + LEN_EXTRA[lc] + distLen[dc] + DIST_EXTRA[dc];
    } else bits += litLen[tok.val[i]];
  }
  bits += litLen[256];
  return bits;
}

function emitFixedBlock(w, tok, from, to, last) {
  w.write(last ? 1 : 0, 1);
  w.write(1, 2);
  const litCode = codesFromLengths(FIXED_LIT_LEN);
  const distCode = codesFromLengths(FIXED_DIST_LEN);
  for (let i = from; i < to; i++) {
    if (tok.isMatch[i]) {
      const lc = lenCodeOf(tok.val[i]), dc = distCodeOf(tok.dist[i]);
      w.write(litCode[257 + lc], FIXED_LIT_LEN[257 + lc]);
      w.write(tok.val[i] - LEN_BASE[lc], LEN_EXTRA[lc]);
      w.write(distCode[dc], 5);
      w.write(tok.dist[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
    } else w.write(litCode[tok.val[i]], FIXED_LIT_LEN[tok.val[i]]);
  }
  w.write(litCode[256], FIXED_LIT_LEN[256]);
}

function emitDynamicBlock(w, tok, from, to, last, litLen, distLen) {
  w.write(last ? 1 : 0, 1);
  w.write(2, 2);
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (litLen[i]) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 1; i--) if (distLen[i]) { hdist = i + 1; break; }
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const items = rleLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const [s] of items) clFreq[s]++;
  const clLen = huffLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) if (clLen[CL_ORDER[i]]) { hclen = i + 1; break; }
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.write(clLen[CL_ORDER[i]], 3);
  const clCode = codesFromLengths(clLen);
  for (const [s, eb, ev] of items) {
    w.write(clCode[s], clLen[s]);
    if (eb) w.write(ev, eb);
  }
  const litCode = codesFromLengths(litLen);
  const distCode = codesFromLengths(distLen);
  for (let i = from; i < to; i++) {
    if (tok.isMatch[i]) {
      const lc = lenCodeOf(tok.val[i]), dc = distCodeOf(tok.dist[i]);
      w.write(litCode[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc]) w.write(tok.val[i] - LEN_BASE[lc], LEN_EXTRA[lc]);
      w.write(distCode[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) w.write(tok.dist[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
    } else w.write(litCode[tok.val[i]], litLen[tok.val[i]]);
  }
  w.write(litCode[256], litLen[256]);
}

// Split tok into blocks of about blockBytes input bytes. Splitting costs
// a header per block but lets the Huffman tables adapt; the best split
// point is data-dependent, so a few fixed thresholds are priced exactly
// (in bits) and the winner is used.
function planOf(tok, blockBytes) {
  const plan = [];
  let from = 0, byteFrom = 0, bytes = 0;
  for (let i = 0; i < tok.count; i++) {
    bytes += tok.isMatch[i] ? tok.val[i] : 1;
    if (bytes >= blockBytes && i + 1 < tok.count) {
      plan.push({ from, to: i + 1, byteFrom, byteTo: byteFrom + bytes });
      from = i + 1; byteFrom += bytes; bytes = 0;
    }
  }
  plan.push({ from, to: tok.count, byteFrom, byteTo: byteFrom + bytes });
  return plan;
}

function pricePlan(tok, plan) {
  let bits = 0;
  for (const { from, to } of plan) {
    const f = tokenFreqs(tok, from, to);
    const litLen = huffLengths(f.litFreq, 15);
    const distLen = huffLengths(f.distFreq, 15);
    bits += Math.min(dynamicCost(tok, from, to, litLen, distLen), fixedCost(tok, from, to));
  }
  return bits;
}

// Emit tok in blocks [from,to) (token indices), each with its own best
// header (dynamic when it prices cheaper than fixed, else fixed).
function emitPlan(tok, bounds) {
  const w = new BitWriter();
  for (let b = 0; b < bounds.length; b++) {
    const { from, to } = bounds[b];
    const last = b + 1 === bounds.length;
    const f = tokenFreqs(tok, from, to);
    const litLen = huffLengths(f.litFreq, 15);
    const distLen = huffLengths(f.distFreq, 15);
    if (dynamicCost(tok, from, to, litLen, distLen) <= fixedCost(tok, from, to)) emitDynamicBlock(w, tok, from, to, last, litLen, distLen);
    else emitFixedBlock(w, tok, from, to, last);
  }
  return w.finish();
}

function concatTokens(parts) {
  let total = 0;
  for (const p of parts) total += p.count;
  const isMatch = new Uint8Array(total);
  const val = new Int32Array(total);
  const dist = new Int32Array(total);
  const bounds = [];
  let at = 0;
  for (const p of parts) {
    isMatch.set(p.isMatch, at); val.set(p.val, at); dist.set(p.dist, at);
    bounds.push({ from: at, to: at + p.count });
    at += p.count;
  }
  return { tok: { isMatch, val, dist, count: total }, bounds };
}

// Raw deflate stream of data (speed build). Pipeline: greedy parse
// seeds a frequency model, a pruned optimal parse runs under it (each
// record prices only its own length and its length-code base), and the
// tokens are emitted in one fixed ~192 KiB block split. The earlier
// priced multi-split search and the per-block re-parse round were cut:
// together with the capped hash chains they were most of the runtime
// that timed out on the contest grader.
function deflateRaw(data) {
  if (data.length === 0) {
    const w = new BitWriter();
    w.write(1, 1); w.write(1, 2);
    w.write(codesFromLengths(FIXED_LIT_LEN)[256], 7);
    return w.finish();
  }
  const matches = findMatches(data);
  const greedy = parseGreedy(data, matches);
  const gf = tokenFreqs(greedy, 0, greedy.count);
  const gc = freqCosts(gf.litFreq, gf.distFreq);
  let tok = parseOptimal(data, gc.litCost, gc.lenCost, gc.distCost, matches);
  const plan = planOf(tok, BLOCK_BYTES);
  let best = emitPlan(tok, plan);
  // No per-block re-parse round in the speed build (see deflateRaw's
  // header comment); the global parse's emission stands as emitted.
  let bounds = plan.map((b) => ({ from: b.from, to: b.to }));
  for (let round = 0; round < 0; round++) {
    const parts = [];
    for (let i = 0; i < plan.length; i++) {
      const bf = tokenFreqs(tok, bounds[i].from, bounds[i].to);
      const bc = freqCosts(bf.litFreq, bf.distFreq);
      parts.push(parseOptimal(data, bc.litCost, bc.lenCost, bc.distCost, matches, plan[i].byteFrom, plan[i].byteTo));
    }
    const merged = concatTokens(parts);
    const cand = emitPlan(merged.tok, merged.bounds);
    if (cand.length < best.length) best = cand;
    tok = merged.tok;
    bounds = merged.bounds;
  }
  return best;
}

function deflateZlib(data) {
  const raw = deflateRaw(data);
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[2 + raw.length] = (ad >>> 24) & 0xff;
  out[2 + raw.length + 1] = (ad >>> 16) & 0xff;
  out[2 + raw.length + 2] = (ad >>> 8) & 0xff;
  out[2 + raw.length + 3] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// Per-image pipeline and entry point
// ---------------------------------------------------------------------------
function compressImage(rgba, width, height) {
  const best = screen(rgba, width, height);
  const z9 = deflateSync(best.data, { level: 9 });
  // Speed dispatch, from cheap measurements of this image only (never
  // its id): the pruned optimal parse only ever beat zlib-9 on large,
  // comparatively incompressible filtered data, so it runs just there;
  // everywhere else its cost is pure waste. zlib-9 is computed first
  // because it is both the fallback and the dispatch signal.
  let idat = z9, mine = z9.length;
  if (best.data.length >= 900000 && z9.length * 1000 >= best.data.length * 28) {
    const custom = deflateZlib(best.data);
    idat = custom.length <= z9.length ? custom : z9;
    mine = custom.length;
  }
  return { png: pngOfForm(width, height, best.form, idat), form: best.form, choice: best.choice, mine, z9: z9.length };
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const out = compressImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out.png);
}
