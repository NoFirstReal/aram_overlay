/**
 * Pure image matching used for auto-calibration of the client badges: find champion icons (known templates)
 * in a grayscale screenshot of the League client, then turn the found positions into bench / team anchors.
 * No Node or Electron dependencies so it can run in a worker thread and in unit tests.
 */
import type { Anchor } from './types';

export interface RGBPlanes { r: Float32Array; g: Float32Array; b: Float32Array } // width*height each
export interface Gray { width: number; height: number; data: Float32Array; rgb?: RGBPlanes }
export interface Template { key: string; size: number; data: Float32Array; rgb?: RGBPlanes } // square, size*size
export interface Region { x: number; y: number; width: number; height: number }
export interface Match { key: string; x: number; y: number; size: number; score: number } // center, pixels

/** BGRA (or RGBA) bytes -> grayscale float image (RGB planes are carried along for colour-aware matching). */
export function toGray(bytes: Uint8Array, width: number, height: number, order: 'bgra' | 'rgba' = 'bgra'): Gray {
  const data = new Float32Array(width * height);
  const planes: RGBPlanes = { r: new Float32Array(width * height), g: new Float32Array(width * height), b: new Float32Array(width * height) };
  const [ri, gi, bi] = order === 'bgra' ? [2, 1, 0] : [0, 1, 2];
  for (let i = 0, p = 0; i < data.length; i++, p += 4) {
    const r = bytes[p + ri], g = bytes[p + gi], bl = bytes[p + bi];
    data[i] = 0.299 * r + 0.587 * g + 0.114 * bl;
    planes.r[i] = r; planes.g[i] = g; planes.b[i] = bl;
  }
  return { width, height, data, rgb: planes };
}

/** Area-averaging resize (good enough for downscaling icons and screenshots). */
export function resizeGray(src: Gray, width: number, height: number): Gray {
  const out = new Float32Array(width * height);
  const sx = src.width / width, sy = src.height / height;
  const srcRgb = src.rgb;
  const planes: RGBPlanes | undefined = srcRgb ? { r: new Float32Array(width * height), g: new Float32Array(width * height), b: new Float32Array(width * height) } : undefined;
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let s = 0, n = 0, sr = 0, sg = 0, sb = 0;
      for (let yy = y0; yy < y1 && yy < src.height; yy++) for (let xx = x0; xx < x1 && xx < src.width; xx++) {
        const si = yy * src.width + xx;
        s += src.data[si];
        if (planes && srcRgb) { sr += srcRgb.r[si]; sg += srcRgb.g[si]; sb += srcRgb.b[si]; }
        n++;
      }
      out[y * width + x] = n ? s / n : 0;
      if (planes) { planes.r[y * width + x] = n ? sr / n : 0; planes.g[y * width + x] = n ? sg / n : 0; planes.b[y * width + x] = n ? sb / n : 0; }
    }
  }
  return { width, height, data: out, rgb: planes };
}

export function crop(src: Gray, r: Region): Gray {
  const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
  const w = Math.min(src.width - x0, Math.floor(r.width)), h = Math.min(src.height - y0, Math.floor(r.height));
  const data = new Float32Array(Math.max(0, w) * Math.max(0, h));
  for (let y = 0; y < h; y++) data.set(src.data.subarray((y0 + y) * src.width + x0, (y0 + y) * src.width + x0 + w), y * w);
  const cut = (p: Float32Array): Float32Array => {
    const o = new Float32Array(Math.max(0, w) * Math.max(0, h));
    for (let y = 0; y < h; y++) o.set(p.subarray((y0 + y) * src.width + x0, (y0 + y) * src.width + x0 + w), y * w);
    return o;
  };
  return { width: Math.max(0, w), height: Math.max(0, h), data, rgb: src.rgb ? { r: cut(src.rgb.r), g: cut(src.rgb.g), b: cut(src.rgb.b) } : undefined };
}


const MIN_BOX_VAR = 60; // background pre-filter: windows whose square variance is below this cannot contain an icon

interface Integrals { sum: Float64Array; sq: Float64Array; w: number; h: number }

/** Summed-area tables for the image and its square (O(w*h) once, then O(1) box queries). */
function buildIntegrals(img: Gray): Integrals {
  const w = img.width + 1, h = img.height + 1;
  const sum = new Float64Array(w * h), sq = new Float64Array(w * h);
  for (let y = 1; y < h; y++) {
    let row = 0, rowSq = 0;
    for (let x = 1; x < w; x++) {
      const v = img.data[(y - 1) * img.width + (x - 1)]!;
      row += v; rowSq += v * v;
      const i = y * w + x;
      sum[i] = sum[(y - 1) * w + x]! + row;
      sq[i] = sq[(y - 1) * w + x]! + rowSq;
    }
  }
  return { sum, sq, w, h };
}

function boxSum(t: Float64Array, w: number, x: number, y: number, s: number): number {
  const x2 = x + s, y2 = y + s;
  return t[y2 * w + x2]! - t[y * w + x2]! - t[y2 * w + x]! + t[y * w + x]!;
}

/** Variance of the square window [x, y, x+s, y+s); NaN when the window is empty. */
function boxVar(it: Integrals, x: number, y: number, s: number): number {
  const n = s * s;
  const sum = boxSum(it.sum, it.w, x, y, s);
  const sq = boxSum(it.sq, it.w, x, y, s);
  const mean = sum / n;
  return sq / n - mean * mean;
}

interface MaskedTemplate { key: string; size: number; dx: Int32Array; dy: Int32Array; vals: Float32Array }

/** Keep only the inscribed circle of the icon (the client shows icons in round frames), normalised. */
function prepare(t: Template): MaskedTemplate | null {
  const c = (t.size - 1) / 2, r = t.size * 0.42;
  const dx: number[] = [], dy: number[] = [], vals: number[] = [];
  for (let y = 0; y < t.size; y++) for (let x = 0; x < t.size; x++) {
    if ((x - c) ** 2 + (y - c) ** 2 > r * r) continue;
    dx.push(x); dy.push(y); vals.push(t.data[y * t.size + x]);
  }
  const n = vals.length;
  if (n < 16) return null;
  const mean = vals.reduce((a, b) => a + b, 0) / n;
  const std = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  if (std < 1e-3) return null;
  return { key: t.key, size: t.size, dx: Int32Array.from(dx), dy: Int32Array.from(dy), vals: Float32Array.from(vals.map(v => (v - mean) / std)) };
}

/** Normalised cross-correlation of one masked template at (x, y) top-left. */
function ncc(img: Gray, t: MaskedTemplate, x: number, y: number): number {
  const n = t.vals.length;
  const w = img.width;
  const base = y * w + x;
  let sum = 0, sq = 0;
  for (let i = 0; i < n; i++) { const v = img.data[base + t.dy[i]! * w + t.dx[i]!]; sum += v; sq += v * v; }
  const mean = sum / n;
  const variance = sq / n - mean * mean;
  if (variance < 1e-3) return 0;
  const inv = 1 / Math.sqrt(variance);
  let dot = 0;
  for (let i = 0; i < n; i++) dot += (img.data[base + t.dy[i]! * w + t.dx[i]!] - mean) * inv * t.vals[i]!;
  return dot / n;
}

interface MaskedRGBTemplate { key: string; size: number; dx: Int32Array; dy: Int32Array; vals: Float32Array } // vals: 3n (r,g,b blocks), joint-normalised

/** Circle-masked RGB template, normalised jointly across all three channels. */
function prepareRGB(t: Template): MaskedRGBTemplate | null {
  if (!t.rgb) return null;
  const c = (t.size - 1) / 2, r = t.size * 0.46;
  const dx: number[] = [], dy: number[] = [], vals: number[] = [];
  for (let y = 0; y < t.size; y++) for (let x = 0; x < t.size; x++) {
    if ((x - c) ** 2 + (y - c) ** 2 > r * r) continue;
    dx.push(x); dy.push(y);
    const i = y * t.size + x;
    vals.push(t.rgb.r[i]!, t.rgb.g[i]!, t.rgb.b[i]!);
  }
  const n = dx.length;
  if (n < 16) return null;
  const total = vals.length;
  const mean = vals.reduce((a, b) => a + b, 0) / total;
  const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / total;
  if (variance < 1e-3) return null;
  const std = Math.sqrt(variance);
  return { key: t.key, size: t.size, dx: Int32Array.from(dx), dy: Int32Array.from(dy), vals: Float32Array.from(vals.map(v => (v - mean) / std)) };
}

/** Colour-aware NCC of one masked RGB template at (x, y) top-left. Falls back to 0 when the image carries no RGB planes. */
function nccRGB(img: Gray, t: MaskedRGBTemplate, x: number, y: number): number {
  const rgb = img.rgb;
  if (!rgb) return 0;
  const n = t.dx.length;
  const w = img.width;
  const base = y * w + x;
  let sum = 0, sq = 0;
  for (let i = 0; i < n; i++) {
    const o = base + t.dy[i]! * w + t.dx[i]!;
    const r = rgb.r[o], g = rgb.g[o], b = rgb.b[o];
    sum += r + g + b; sq += r * r + g * g + b * b;
  }
  const mean = sum / (3 * n);
  const variance = sq / (3 * n) - mean * mean;
  if (variance < 1e-3) return 0;
  const inv = 1 / Math.sqrt(variance);
  let dot = 0;
  for (let i = 0; i < n; i++) {
    const o = base + t.dy[i]! * w + t.dx[i]!;
    dot += (rgb.r[o] - mean) * t.vals[i * 3]! + (rgb.g[o] - mean) * t.vals[i * 3 + 1]! + (rgb.b[o] - mean) * t.vals[i * 3 + 2]!;
  }
  return (dot * inv) / (3 * n);
}

const PROBE = 24; // thumbnail size for the cheap first pass on larger icons (12 was too coarse for 256px emblems — bright art washed out)

/** Scoring closure so the same engine works in grayscale or colour when both sides carry RGB planes. */
type ScoreFn = (img: Gray, x: number, y: number) => number;

/** Coarse-to-fine matching of one template inside `sub` (region already cropped). Returns full-image matches. */
function matchOne(sub: Gray, t: MaskedTemplate, raw: Template, region: Region, k: number, trgb: MaskedRGBTemplate | null): Match[] {
  const preferRGB = !!(trgb && sub.rgb);
  const scoreAt: ScoreFn = preferRGB
    ? (img, x, y) => nccRGB(img, trgb as MaskedRGBTemplate, x, y)
    : (img, x, y) => ncc(img, t, x, y);
  const full = (x: number, y: number, s: number): Match =>
    ({ key: t.key, x: region.x + x + t.size / 2, y: region.y + y + t.size / 2, size: t.size, score: s });
  if (t.size <= PROBE + 4) {
    // small icons: direct scan with a stride — cheap enough, with the same background pre-filter
    const integ = buildIntegrals(sub);
    const stride = Math.max(3, Math.round(t.size / 4));
    const coarse: { x: number; y: number; s: number }[] = [];
    for (let y = 0; y + t.size <= sub.height; y += stride) for (let x = 0; x + t.size <= sub.width; x += stride) {
      if (boxVar(integ, x, y, t.size) < MIN_BOX_VAR) continue;
      const s = scoreAt(sub, x, y);
      if (coarse.length < 6 || s > coarse[coarse.length - 1]!.s) {
        coarse.push({ x, y, s }); coarse.sort((p, q) => q.s - p.s); if (coarse.length > 6) coarse.pop();
      }
    }
    return refineAll(sub, t.size, coarse, 2, scoreAt, full);
  }
  // large icons: probe on a thumbnail of the image, then refine around the hits at full resolution
  const f = PROBE / t.size;
  const smallW = Math.max(PROBE, Math.round(sub.width * f)), smallH = Math.max(PROBE, Math.round(sub.height * f));
  const small = resizeGray(sub, smallW, smallH);
  const probeRaw = resizeGray({ width: t.size, height: t.size, data: raw.data, rgb: raw.rgb }, PROBE, PROBE);
  const tp = prepare({ key: raw.key, size: PROBE, data: probeRaw.data });
  if (!tp) return [];
  const tpRgb = preferRGB && probeRaw.rgb ? prepareRGB({ key: raw.key, size: PROBE, data: probeRaw.data, rgb: probeRaw.rgb }) : null;
  const probeScore: ScoreFn = tpRgb && small.rgb ? (img, x, y) => nccRGB(img, tpRgb, x, y) : (img, x, y) => ncc(img, tp, x, y);
  const stride = 4; // 24px thumbnail: 4px steps still sit well inside the correlation width of any card-sized art
  const integ = buildIntegrals(small);
  const coarse: { x: number; y: number; s: number }[] = [];
  for (let y = 0; y + tp.size <= small.height; y += stride) for (let x = 0; x + tp.size <= small.width; x += stride) {
    if (boxVar(integ, x, y, tp.size) < MIN_BOX_VAR) continue;
    const s = probeScore(small, x, y);
    if (s < 0.25) continue;
    if (coarse.length < 6 || s > coarse[coarse.length - 1]!.s) {
      coarse.push({ x, y, s }); coarse.sort((p, q) => q.s - p.s); if (coarse.length > 6) coarse.pop();
    }
  }
  // map thumbnail hits back to full resolution and walk uphill to the exact peak (NCC is smooth, so this converges)
  const out: Match[] = [];
  for (const c of coarse) {
    const cx = Math.min(Math.max(0, Math.round(c.x / f)), Math.max(0, sub.width - t.size));
    const cy = Math.min(Math.max(0, Math.round(c.y / f)), Math.max(0, sub.height - t.size));
    let bx = cx, by = cy, bs = scoreAt(sub, bx, by);
    for (let iter = 0; iter < 10; iter++) {
      let moved = false;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const x = Math.min(Math.max(0, bx + dx), sub.width - t.size);
        const y = Math.min(Math.max(0, by + dy), sub.height - t.size);
        const s = scoreAt(sub, x, y);
        if (s > bs) { bs = s; bx = x; by = y; }
      }
      if (!moved) break;
    }
    if (bs >= 0.3) out.push(full(bx, by, bs));
  }
  return out;
}

function refineAll(sub: Gray, tSize: number, coarse: { x: number; y: number; s: number }[], radius: number,
  scoreAt: ScoreFn,
  full: (x: number, y: number, s: number) => Match): Match[] {
  const refined: Match[] = [];
  for (const c of coarse) {
    let bx = Math.min(Math.max(0, c.x), Math.max(0, sub.width - tSize)), by = Math.min(Math.max(0, c.y), Math.max(0, sub.height - tSize)), bs = -1;
    for (let y = Math.max(0, c.y - radius); y <= Math.min(sub.height - tSize, c.y + radius); y++)
      for (let x = Math.max(0, c.x - radius); x <= Math.min(sub.width - tSize, c.x + radius); x++) {
        const s = scoreAt(sub, x, y);
        if (s > bs) { bs = s; bx = x; by = y; }
      }
    refined.push(full(bx, by, bs));
  }
  return refined;
}

/**
 * Up to `k` well-separated candidate positions for every template key inside `region` (all sizes of a key
 * compete together). Coarse-to-fine: larger icons are found on a 12px thumbnail pass first, then refined at
 * full resolution; smaller icons get a direct strided scan.
 */
export function matchCandidates(img: Gray, templates: Template[], region: Region, k = 3): Match[] {
  const sub = crop(img, region);
  const perKey = new Map<string, Match[]>();
  for (const raw of templates) {
    const t = prepare(raw);
    if (!t || sub.width < t.size || sub.height < t.size) continue;
    const trgb = raw.rgb ? prepareRGB(raw) : null;
    const refined = matchOne(sub, t, raw, region, k, trgb);
    const list = perKey.get(t.key) ?? [];
    list.push(...refined);
    perKey.set(t.key, list);
  }
  // non-maximum suppression per key: keep the best, drop anything closer than half an icon
  const out: Match[] = [];
  for (const list of perKey.values()) {
    list.sort((a, b) => b.score - a.score);
    const kept: Match[] = [];
    for (const m of list) {
      if (kept.length >= k) break;
      if (kept.every(o => Math.hypot(o.x - m.x, o.y - m.y) > Math.max(o.size, m.size) * 0.6)) kept.push(m);
    }
    out.push(...kept);
  }
  return out;
}

/** Best single position per key (convenience for tests and simple uses). */
export function matchTemplates(img: Gray, templates: Template[], region: Region): Match[] {
  return matchCandidates(img, templates, region, 1);
}

export interface LineFit { a: number; b: number; resid: number }

function fitLine(points: { i: number; v: number }[]): LineFit {
  const n = points.length;
  if (n === 1) return { a: points[0].v, b: 0, resid: 0 };
  const mi = points.reduce((s, p) => s + p.i, 0) / n, mv = points.reduce((s, p) => s + p.v, 0) / n;
  let num = 0, den = 0;
  for (const p of points) { num += (p.i - mi) * (p.v - mv); den += (p.i - mi) ** 2; }
  const b = den ? num / den : 0;
  const a = mv - b * mi;
  const resid = points.reduce((s, p) => s + Math.abs(a + b * p.i - p.v), 0) / n;
  return { a, b, resid };
}

/** Largest group of matches (distinct keys) whose `coord` values agree within `tol`. */
function bestCluster(ms: Match[], coord: (m: Match) => number, tol: number): Match[] {
  let best: Match[] = [];
  const scoreOf = (g: Match[]) => g.length + g.reduce((s, m) => s + m.score, 0) / 10;
  for (const seed of ms) {
    const byKey = new Map<string, Match>();
    for (const m of ms) {
      if (Math.abs(coord(m) - coord(seed)) > tol) continue;
      const p = byKey.get(m.key);
      if (!p || m.score > p.score) byKey.set(m.key, m);
    }
    const group = [...byKey.values()];
    if (scoreOf(group) > scoreOf(best)) best = group;
  }
  return best;
}

export interface BenchFit { first: Anchor; last: Anchor; count: number; align: 'center' | 'left'; matches: number; score: number }
export interface TeamFit { first: Anchor; last: Anchor; matches: number; score: number }
export interface AnchorFit { bench: BenchFit | null; team: TeamFit | null; notes: string[] }

/**
 * Turn icon candidates into anchors (fractions of the image). The bench is a horizontal evenly spaced row
 * (left-aligned or centred, decided from where the row sits); the team is a vertical column in cell order.
 * `bench` maps key -> slot index among the `benchCount` champions currently on the bench, `team` maps
 * key -> row index. Matches below `minScore` are ignored.
 */
export function deriveAnchors(
  img: { width: number; height: number }, candidates: Match[],
  bench: Map<string, number>, benchCount: number, team: Map<string, number>, rows: number, minScore = 0.45,
): AnchorFit {
  const notes: string[] = [];
  const good = candidates.filter(m => m.score >= minScore);
  const fx = (v: number): number => v / img.width, fy = (v: number): number => v / img.height;
  const clamp = (a: Anchor): Anchor => ({ x: Math.min(1, Math.max(0, a.x)), y: Math.min(1, Math.max(0, a.y)) });
  let benchFit: BenchFit | null = null, teamFit: TeamFit | null = null;

  // ---- bench: the row of icons on one horizontal line
  const b = bestCluster(good.filter(m => bench.has(m.key)), m => m.y, img.height * 0.025);
  if (b.length >= 2) {
    const byIndex = b.map(m => ({ i: bench.get(m.key)!, v: m.x }));
    const byRank = [...b].sort((p, q) => p.x - q.x).map((m, i) => ({ i, v: m.x }));
    let fit = fitLine(byIndex);
    const rank = fitLine(byRank);
    if (rank.resid < fit.resid * 0.7) { fit = rank; notes.push('bench order differs from the list; used left-to-right rank'); }
    const smallest = Math.min(...b.map(m => m.size));
    const spacing = fit.b;
    const fyl = fitLine(b.map(m => ({ i: bench.get(m.key)!, v: m.y })));
    // a real bench is a nearly horizontal row of icons a little wider than the icons themselves
    const plausible = spacing > smallest * 0.8 && spacing > img.width * 0.025 && spacing < img.width * 0.08 && Math.abs(fyl.b) < spacing * 0.15;
    if (plausible && fit.resid < spacing * 0.2) {
      const first = clamp({ x: fx(fit.a), y: fy(fyl.a) });
      const last = clamp({ x: fx(fit.a + spacing * (benchCount - 1)), y: fy(fyl.a + fyl.b * (benchCount - 1)) });
      const centerX = (first.x + last.x) / 2;
      const align: 'center' | 'left' = Math.abs(centerX - 0.5) < 0.06 ? 'center' : 'left';
      benchFit = { first, last, count: benchCount, align, matches: b.length, score: b.reduce((s, m) => s + m.score, 0) / b.length };
    } else notes.push(`bench row inconsistent (spacing ${spacing.toFixed(1)}px, slope ${fyl.b.toFixed(1)}px, residual ${fit.resid.toFixed(1)}px)`);
  } else notes.push(`only ${b.length} bench icon(s) on a common line`);

  // ---- team: a vertical column in cell order
  const t = bestCluster(good.filter(m => team.has(m.key)), m => m.x, img.width * 0.03);
  if (t.length >= 2) {
    const fyl = fitLine(t.map(m => ({ i: team.get(m.key)!, v: m.y })));
    const fxl = fitLine(t.map(m => ({ i: team.get(m.key)!, v: m.x })));
    // a real team column is nearly vertical with rows roughly a tenth of the window apart
    if (fyl.b > img.height * 0.06 && fyl.b < img.height * 0.16 && Math.abs(fxl.b) < fyl.b * 0.15 && fyl.resid < fyl.b * 0.2) {
      teamFit = {
        first: clamp({ x: fx(fxl.a), y: fy(fyl.a) }), last: clamp({ x: fx(fxl.a + fxl.b * (rows - 1)), y: fy(fyl.a + fyl.b * (rows - 1)) }),
        matches: t.length, score: t.reduce((s, m) => s + m.score, 0) / t.length,
      };
    } else notes.push('team column inconsistent');
  } else notes.push(`only ${t.length} team icon(s) in a common column`);

  return { bench: benchFit, team: teamFit, notes };
}
