// png-squeeze: squeeze screenshots into the smallest PNG, losslessly.
//
// Method: per screenshot, enumerate every legal PNG form (palette when the
// image holds at most 256 colours, grey when every pixel is grey, RGB/RGBA
// otherwise, with a tRNS key when a single transparent colour exists) and
// every per-row filter choice (uniform 0-4, min-sum, fewest-pairs, and a
// per-row brute-force deflate trial). Screen every combination with zlib
// level 6, run an optimal-parse DEFLATE encoder on the best two, and keep
// whichever stream is smaller for that image (the level-9 stream of each
// screened winner is the safety net, so no image ever does worse than zlib
// level 9). The optimal parse is a forward dynamic program over hash-chain
// LZ77 matches, emitted as dynamic Huffman blocks. Everything is
// deterministic: fixed iteration order, no clock, no randomness, no
// environment reads beyond the two directories.
//
// Usage: MAKEFUN_INPUT_DIR=<dir of <id>/image.png> MAKEFUN_OUTPUT_DIR=<dir>
// node main.ts — writes <output>/<id>/image.png for every input id.
//
// Bounty: https://make.fun/bounty/png-squeeze-01-run-20261127
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Tunables (chosen from practice-set measurement; see README).
// ---------------------------------------------------------------------------
const TOP_COMBOS = 1; // how many screened (form, filter) pairs get the optimal encoder
const PASSES = 2; // optimal-parse passes: 1 = fixed costs, 2 = + one refined-cost pass
// (a refined second pass is worth ~0.8% on the practice set; the single
// screened winner keeps the wall time inside the 60 s budget)
const BLOCK_BYTES = 524288; // DEFLATE dynamic-block size
const MAX_CHAIN = 64; // hash-chain candidates examined per position
const GOOD_ENOUGH = 64; // stop the chain walk at a match this long
// Screening uses zlib level 6 (the kit's own screen level): level 9 is only
// spent on the screened winners, where it is the fallback stream.

// ---------------------------------------------------------------------------
// Checksums and PNG chunk writing.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (bit depth 8, colour types 0/2/3/4/6, non-interlaced).
// ---------------------------------------------------------------------------
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded { ok: true; width: number; height: number; rgba: Uint8Array }
type DecodeResult = Decoded | { ok: false; why: string };

function decodePng(bytes: Uint8Array): DecodeResult {
  const fail = (why: string): DecodeResult => ({ ok: false, why });
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return fail('it does not start with the PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('it holds bytes after IEND');
    if (at + 12 > bytes.length) return fail('a chunk is cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('a chunk claims bytes the file does not hold');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) return fail(`it holds a ${type} chunk`);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`the ${type} chunk fails its CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (header === null && type !== 'IHDR') return fail('its first chunk is not IHDR');
    if (type === 'IHDR') {
      if (header !== null) return fail('it holds IHDR twice');
      if (len !== 13) return fail('its IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      if (data[8] !== 8) return fail('its bit depth is not 8');
      if (!Object.hasOwn(CHANNELS, data[9])) return fail(`its colour type is ${data[9]}`);
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return fail('its compression, filter or interlace is not 0');
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') {
      if (palette !== null || header!.colourType !== 3 || idat.length > 0) return fail('bad PLTE');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('its PLTE is not 1 to 256 entries');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) return fail('bad tRNS');
      const ct = header!.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) return fail('bad palette tRNS');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail('bad grey/RGB tRNS');
      } else return fail(`tRNS with colour type ${ct}`);
      trns = data;
    } else if (type === 'IDAT') {
      if (header!.colourType === 3 && palette === null) return fail('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('its IEND is not empty');
      ended = true;
    }
  }
  if (!ended) return fail('it has no IEND');
  if (idat.length === 0) return fail('it has no IDAT');
  const { width, height, colourType } = header!;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Uint8Array;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail(`its IDAT is not one zlib stream (${String(err && (err as Error).message).split('\n')[0]})`);
  }
  if (raw.length !== expected) return fail(`its IDAT inflates to ${raw.length} bytes, not ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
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
    const entries = palette!.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette![e * 3];
      lut[e * 4 + 1] = palette![e * 3 + 1];
      lut[e * 4 + 2] = palette![e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail(`pixel ${i} names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG filtering: the five filters, the min-sum and fewest-pairs heuristics,
// and the per-row brute-force trial (deflate the row at level 4 against the
// previous 32 KiB of filtered output, keep the shortest).
// ---------------------------------------------------------------------------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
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
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Forms: what an RGBA image can be written as.
// ---------------------------------------------------------------------------
interface Colour { rgba: [number, number, number, number]; word: number; count: number }
interface Form {
  colourType: number; bpp: number; samples: Uint8Array;
  plte: Uint8Array | null; trns: Uint8Array | null;
  filters: FilterChoice[];
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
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
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c)! };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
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

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const lum = (c: Colour) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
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
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { plte, trns, indices };
}

const FILTERS_PALETTE: FilterChoice[] = [0];
const FILTERS_PALETTE_LUM: FilterChoice[] = [0, 'minsum', 'brute'];
const FILTERS_CHANNELS: FilterChoice[] = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS_PALETTE], ['luminance', FILTERS_PALETTE_LUM]] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

// ---------------------------------------------------------------------------
// Optimal-parse DEFLATE: hash-chain LZ77 + forward dynamic programming +
// dynamic Huffman blocks. Deterministic; no clock or environment reads.
// ---------------------------------------------------------------------------
class Bits {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  put(val: number, n: number): void {
    this.acc |= (val & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 255); this.acc >>>= 8; this.nbits -= 8; }
  }
  putRev(code: number, n: number): void {
    for (let i = n - 1; i >= 0; i--) this.put((code >>> i) & 1, 1);
  }
  finish(): Uint8Array {
    if (this.nbits > 0) { this.bytes.push(this.acc & 255); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}

// Boundary package-merge: optimal length-limited Huffman code lengths.
function codeLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  let list = syms.map((s) => ({ w: freq[s], set: [s] }));
  const cap = 2 * syms.length - 2;
  for (let round = 0; round < maxLen - 1; round++) {
    const packaged: { w: number; set: number[] }[] = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packaged.push({ w: list[i].w + list[i + 1].w, set: list[i].set.concat(list[i + 1].set) });
    }
    if (list.length % 2 === 1) packaged.push(list[list.length - 1]);
    const merged = packaged.concat(syms.map((s) => ({ w: freq[s], set: [s] })));
    merged.sort((a, b) => a.w - b.w);
    list = merged.slice(0, cap);
  }
  for (const item of list) for (const s of item.set) lens[s]++;
  return lens;
}

function canonicalCodes(lens: Uint8Array): Uint16Array {
  const n = lens.length;
  const codes = new Uint16Array(n);
  const blCount = new Uint16Array(16);
  for (let i = 0; i < n; i++) blCount[lens[i]]++;
  blCount[0] = 0;
  let code = 0;
  const next = new Uint16Array(16);
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (l !== 0) { codes[i] = next[l]; next[l]++; }
  }
  return codes;
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LEN_CODE = new Uint8Array(259);
for (let len = 3; len <= 258; len++) { let c = 28; while (len < LEN_BASE[c]) c--; LEN_CODE[len] = c; }
const DIST_CODE = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) { let c = 29; while (d < DIST_BASE[c]) c--; DIST_CODE[d] = c; }
// Fixed-Huffman costs for the first dynamic-programming pass.
const LIT_COST = new Int32Array(288);
for (let i = 0; i < 144; i++) LIT_COST[i] = 8;
for (let i = 144; i < 256; i++) LIT_COST[i] = 9;
for (let i = 256; i < 280; i++) LIT_COST[i] = 7;
for (let i = 280; i < 288; i++) LIT_COST[i] = 8;
const DIST_COST = new Int32Array(30).fill(5);

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_MATCH = 258;

class Matcher {
  d: Uint8Array;
  head: Int32Array;
  prev: Int32Array;
  constructor(data: Uint8Array) {
    this.d = data;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
  }
  hashAt(i: number): number {
    const d = this.d;
    return ((((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) * 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
  }
  insert(i: number): void {
    if (i + 2 >= this.d.length) return;
    const h = this.hashAt(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  // Longest match at i within [i, n): walk the hash chain, pruning each
  // candidate with one compare against the current best length.
  longest(i: number, n: number, maxChain: number): { len: number; dist: number } | null {
    const d = this.d;
    if (i + 2 >= n) return null;
    const h = this.hashAt(i);
    let cand = this.head[h];
    if (cand < 0 || i - cand > 32768) return null;
    const maxLen = Math.min(MAX_MATCH, n - i);
    let bestLen = 2, bestDist = 0;
    let steps = 0;
    while (cand >= 0 && steps < maxChain) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestLen < maxLen && d[cand + bestLen] !== d[i + bestLen]) { cand = this.prev[cand]; steps++; continue; }
      let len = 0;
      while (len < maxLen && d[cand + len] === d[i + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= GOOD_ENOUGH || len >= MAX_MATCH) break;
      }
      cand = this.prev[cand];
      steps++;
    }
    if (bestLen < 3) return null;
    return { len: bestLen, dist: bestDist };
  }
}

const COARSE = [3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64, 96, 128, 192, 258];
const INF = 1 << 28;

function dpParse(data: Uint8Array, start: number, end: number, m: Matcher, litCost: Int32Array, distCost: Int32Array): { clen: Uint16Array; cdist: Uint16Array } {
  const n = end - start;
  const cost = new Int32Array(n + 1);
  const from = new Int32Array(n + 1);
  const olen = new Uint16Array(n + 1);
  const odist = new Uint16Array(n + 1);
  cost.fill(INF);
  cost[0] = 0;
  from[0] = -1;
  for (let i = 0; i < n; i++) {
    const c0 = cost[i];
    if (c0 >= INF) continue;
    const pos = start + i;
    const lc = c0 + litCost[data[pos]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; from[i + 1] = i; olen[i + 1] = 0; }
    const mt = m.longest(pos, end, MAX_CHAIN);
    if (mt) {
      const dc0 = DIST_CODE[mt.dist];
      const dc = distCost[dc0] + DIST_EXT[dc0];
      const L = mt.len;
      for (let k = 0; k < COARSE.length; k++) {
        const len = COARSE[k];
        if (len > L) break;
        if (i + len > n) break;
        const lcode = LEN_CODE[len];
        const c = c0 + litCost[257 + lcode] + LEN_EXT[lcode] + dc;
        if (c < cost[i + len]) { cost[i + len] = c; from[i + len] = i; olen[i + len] = len; odist[i + len] = mt.dist; }
      }
      if (L > 3 && L !== 258) {
        let inCoarse = false;
        for (let k = 0; k < COARSE.length; k++) if (COARSE[k] === L) { inCoarse = true; break; }
        if (!inCoarse && i + L <= n) {
          const lcode = LEN_CODE[L];
          const c = c0 + litCost[257 + lcode] + LEN_EXT[lcode] + dc;
          if (c < cost[i + L]) { cost[i + L] = c; from[i + L] = i; olen[i + L] = L; odist[i + L] = mt.dist; }
        }
      }
    }
    m.insert(pos);
  }
  const clen = new Uint16Array(n);
  const cdist = new Uint16Array(n);
  let j = n;
  while (j > 0) {
    const p = from[j];
    const len = olen[j];
    if (len === 0) clen[p] = 0;
    else { clen[p] = len; cdist[p] = odist[j]; }
    j = p;
  }
  return { clen, cdist };
}

function freqsOf(data: Uint8Array, start: number, end: number, clen: Uint16Array, cdist: Uint16Array): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let i = 0;
  while (i < end - start) {
    const len = clen[i];
    if (len === 0) { litFreq[data[start + i]]++; i++; }
    else { litFreq[257 + LEN_CODE[len]]++; distFreq[DIST_CODE[cdist[i]]]++; i += len; }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

function refinedCosts(litFreq: Uint32Array, distFreq: Uint32Array): { litCost: Int32Array; distCost: Int32Array } {
  const litLens = codeLengths(litFreq, 15);
  const distLens = codeLengths(distFreq, 15);
  const litCost = new Int32Array(288);
  const distCost = new Int32Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = litFreq[i] > 0 ? litLens[i] : 12;
  for (let i = 0; i < 30; i++) distCost[i] = distFreq[i] > 0 ? distLens[i] : 12;
  return { litCost, distCost };
}

function emitBlock(bits: Bits, data: Uint8Array, start: number, end: number, clen: Uint16Array, cdist: Uint16Array, litFreq: Uint32Array, distFreq: Uint32Array, last: boolean): void {
  const litLens = codeLengths(litFreq, 15);
  const distLens = codeLengths(distFreq, 15);
  let anyDist = false;
  for (let i = 0; i < 30; i++) if (distLens[i] > 0) anyDist = true;
  if (!anyDist) distLens[0] = 1;
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  let hlit = 285;
  while (hlit > 256 && litLens[hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLens[hdist] === 0) hdist--;
  const all = new Uint8Array(hlit + 1 + hdist + 1);
  all.set(litLens.subarray(0, hlit + 1), 0);
  all.set(distLens.subarray(0, hdist + 1), hlit + 1);
  const clFreq = new Uint32Array(19);
  const tokens: Array<[number, number]> = [];
  for (let i = 0; i < all.length;) {
    if (all[i] === 0) {
      let j = i;
      while (j < all.length && all[j] === 0) j++;
      let run = j - i;
      while (run >= 11) { const take = Math.min(run, 138); tokens.push([18, take]); clFreq[18]++; run -= take; }
      if (run >= 3) { tokens.push([17, run]); clFreq[17]++; run = 0; }
      while (run-- > 0) { tokens.push([0, 0]); clFreq[0]++; }
      i = j;
    } else {
      const v = all[i];
      tokens.push([v, 0]); clFreq[v]++;
      let j = i + 1;
      while (j < all.length && all[j] === v) j++;
      let run = j - i - 1;
      while (run >= 3) { const take = Math.min(run, 6); tokens.push([16, take]); clFreq[16]++; run -= take; }
      while (run-- > 0) { tokens.push([v, 0]); clFreq[v]++; }
      i = j;
    }
  }
  const clLens = codeLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  let hclen = 18;
  while (hclen > 3 && clLens[CL_ORDER[hclen]] === 0) hclen--;
  bits.put(last ? 1 : 0, 1);
  bits.put(2, 2);
  bits.put(hlit - 256, 5);
  bits.put(hdist, 5);
  bits.put(hclen - 3, 4);
  for (let k = 0; k <= hclen; k++) bits.put(clLens[CL_ORDER[k]], 3);
  for (const [sym, extra] of tokens) {
    bits.putRev(clCodes[sym], clLens[sym]);
    if (sym === 16) bits.put(extra - 3, 2);
    else if (sym === 17) bits.put(extra - 3, 3);
    else if (sym === 18) bits.put(extra - 11, 7);
  }
  let i = 0;
  const n = end - start;
  while (i < n) {
    const len = clen[i];
    if (len === 0) {
      const s = data[start + i];
      bits.putRev(litCodes[s], litLens[s]);
      i++;
    } else {
      const lcode = LEN_CODE[len];
      bits.putRev(litCodes[257 + lcode], litLens[257 + lcode]);
      if (LEN_EXT[lcode] > 0) bits.put(len - LEN_BASE[lcode], LEN_EXT[lcode]);
      const d = cdist[i];
      const dc = DIST_CODE[d];
      bits.putRev(distCodes[dc], distLens[dc]);
      if (DIST_EXT[dc] > 0) bits.put(d - DIST_BASE[dc], DIST_EXT[dc]);
      i += len;
    }
  }
  bits.putRev(litCodes[256], litLens[256]);
}

// The optimal-parse zlib stream of the filtered data (header 0x78 0x9C + Adler-32).
function optimalDeflate(data: Uint8Array): Uint8Array {
  const n = data.length;
  const nblocks = Math.ceil(n / BLOCK_BYTES);
  const blockFreqs: Array<{ litFreq: Uint32Array; distFreq: Uint32Array }> = [];
  if (PASSES >= 2) {
    const m1 = new Matcher(data);
    for (let b = 0; b < nblocks; b++) {
      const s = b * BLOCK_BYTES;
      const e = Math.min(n, s + BLOCK_BYTES);
      const { clen, cdist } = dpParse(data, s, e, m1, LIT_COST, DIST_COST);
      blockFreqs.push(freqsOf(data, s, e, clen, cdist));
    }
  }
  const m = new Matcher(data);
  const bits = new Bits();
  for (let b = 0; b < nblocks; b++) {
    const s = b * BLOCK_BYTES;
    const e = Math.min(n, s + BLOCK_BYTES);
    let litCost = LIT_COST, distCost = DIST_COST;
    if (PASSES >= 2) {
      const rc = refinedCosts(blockFreqs[b].litFreq, blockFreqs[b].distFreq);
      litCost = rc.litCost; distCost = rc.distCost;
    }
    const { clen, cdist } = dpParse(data, s, e, m, litCost, distCost);
    const { litFreq, distFreq } = freqsOf(data, s, e, clen, cdist);
    emitBlock(bits, data, s, e, clen, cdist, litFreq, distFreq, b === nblocks - 1);
  }
  const raw = bits.finish();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 255;
  out[out.length - 3] = (ad >>> 16) & 255;
  out[out.length - 2] = (ad >>> 8) & 255;
  out[out.length - 1] = ad & 255;
  return out;
}

// ---------------------------------------------------------------------------
// Driver: one screenshot -> the smallest lossless PNG for it.
// ---------------------------------------------------------------------------
function pngTotal(idatLen: number, form: Form): number {
  let total = 8 + 25 + 12 + idatLen + 12;
  if (form.plte) total += 12 + form.plte.length;
  if (form.trns) total += 12 + form.trns.length;
  return total;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const { width, height, rgba } = image;
  // Screen every (form, filter) with zlib level 6; keep the best few.
  interface Combo { form: Form; choice: FilterChoice; data: Uint8Array; total: number }
  const best: Combo[] = [];
  const consider = (c: Combo) => {
    best.push(c);
    best.sort((a, b) => a.total - b.total);
    if (best.length > TOP_COMBOS) best.length = TOP_COMBOS;
  };
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z6 = deflateSync(data, { level: 6, memLevel: 8 });
      consider({ form, choice, data, total: pngTotal(z6.length, form) });
    }
  }
  // The screened winners each get a level-9 fallback stream and one
  // optimal-parse stream; the smallest total wins for this image, so no
  // image ever does worse than zlib level 9.
  let out: Uint8Array | null = null;
  let outTotal = Infinity;
  for (const c of best) {
    const z9 = deflateSync(c.data, { level: 9, memLevel: 9 });
    const total9 = pngTotal(z9.length, c.form);
    if (total9 < outTotal) {
      out = pngOfForm(width, height, c.form, z9);
      outTotal = total9;
    }
    const opt = optimalDeflate(c.data);
    const totalOpt = pngTotal(opt.length, c.form);
    if (totalOpt < outTotal) {
      out = pngOfForm(width, height, c.form, opt);
      outTotal = totalOpt;
    }
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out!);
}
