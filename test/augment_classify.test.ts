import test from 'node:test';
import assert from 'node:assert/strict';
import { matchCandidates, resizeGray, type Gray, type Template } from '../src/shared/match';
import { AugmentClassifier, mostlyBlack, dedupeLeftToRight } from '../src/shared/augment_classify';

// deterministic PRNG so the synthetic icons/noise are stable between runs
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeIcon(id: number, size: number): Float32Array {
  const rnd = mulberry32(id * 7919 + 13);
  // random smooth 5x5 control grid, bilinearly upsampled with smoothstep — distinct at any scale,
  // like real augment artwork (unlike near-identical sinusoid families)
  const N = 6;
  const grid: number[] = [];
  for (let i = 0; i < (N + 1) * (N + 1); i++) grid.push(rnd());
  const smooth = (t: number) => t * t * (3 - 2 * t);
  const out = new Float32Array(size * size);
  const cx = (size - 1) / 2, r = size * 0.46;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const d = Math.hypot(x - cx, y - cx);
    if (d >= r) { out[y * size + x] = 0; continue; }
    const gx = (x / (size - 1)) * N, gy = (y / (size - 1)) * N;
    const ix = Math.floor(gx), iy = Math.floor(gy);
    const fx = smooth(gx - ix), fy = smooth(gy - iy);
    const i00 = grid[iy * (N + 1) + ix]!, i10 = grid[iy * (N + 1) + ix + 1]!;
    const i01 = grid[(iy + 1) * (N + 1) + ix]!, i11 = grid[(iy + 1) * (N + 1) + ix + 1]!;
    const top = i00 + (i10 - i00) * fx, bot = i01 + (i11 - i01) * fx;
    out[y * size + x] = 30 + 225 * (top + (bot - top) * fy);
  }
  return out;
}

function makeScene(icons: { data: Float32Array; size: number; x: number; y: number }[], w = 1280, h = 720): Gray {
  const rnd = mulberry32(4242);
  const img: Gray = { width: w, height: h, data: new Float32Array(w * h) };
  // smooth background like a real game scene (gradient + gentle waves), not white noise
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    img.data[y * w + x] = 26 + 18 * Math.sin(x * 0.004 + 1.7) + 14 * Math.cos(y * 0.006 + 0.4) + rnd() * 6;
  }
  for (const ic of icons) {
    for (let y = 0; y < ic.size; y++) for (let x = 0; x < ic.size; x++) {
      const px = ic.x - Math.floor(ic.size / 2) + x, py = ic.y - Math.floor(ic.size / 2) + y;
      if (px < 0 || py < 0 || px >= w || py >= h) continue;
      img.data[py * w + px] = Math.min(255, Math.max(0, ic.data[y * ic.size + x] + (rnd() - 0.5) * 10));
    }
  }
  return img;
}

const IDS = [6101, 8001, 2073];
const ICON_PIX = 64;
const icons = IDS.map(id => {
  const data = makeIcon(id, ICON_PIX);
  return { data, size: ICON_PIX };
});
const pickedId = 7777;
const pickedIcon = { data: makeIcon(pickedId, 18), size: 18 };

function templatesAt(sizes: number[]): Template[] {
  const out: Template[] = [];
  for (const id of [...IDS, pickedId]) {
    const icon: Gray = { width: ICON_PIX, height: ICON_PIX, data: makeIcon(id, ICON_PIX) };
    for (const s of sizes) {
      const r = resizeGray(icon, s, s);
      out.push({ key: String(id), size: s, data: r.data });
    }
  }
  return out;
}

test('matcher finds the three offer cards and classifies them left to right', () => {
  const scene = makeScene([
    { data: icons[0]!.data, size: ICON_PIX, x: 320, y: 430 },
    { data: icons[1]!.data, size: ICON_PIX, x: 640, y: 430 },
    { data: icons[2]!.data, size: ICON_PIX, x: 960, y: 430 },
    { data: pickedIcon.data, size: 18, x: 90, y: 36 },
  ]);
  const templates = templatesAt([18, 32, 64]);
  const matches = matchCandidates(scene, templates, { x: 0, y: 0, width: scene.width, height: scene.height }, 2);
  assert.ok(matches.length >= 4, `expected at least 4 icon matches, got ${matches.length}`);

  const classifier = new AugmentClassifier();
  const res = classifier.classify(matches, scene.width, scene.height);
  assert.deepEqual(res.offers, IDS, 'offers must be ranked by x position');
});

test('picked augments confirm only after persisting across scans, then are reported once', () => {
  const scene = makeScene([
    { data: pickedIcon.data, size: 18, x: 90, y: 36 },
  ]);
  const templates = templatesAt([18]);
  const classifier = new AugmentClassifier();
  let added: number[] = [];
  for (let i = 0; i < 4; i++) {
    const matches = matchCandidates(scene, templates, { x: 0, y: 0, width: scene.width, height: scene.height }, 2);
    added = classifier.classify(matches, scene.width, scene.height).pickedAdded;
    if (i < 3) assert.deepEqual(added, [], `scan ${i + 1} should not confirm yet`);
  }
  assert.deepEqual(added, [pickedId], 'stable HUD icon must be reported as picked after 4 scans');
  const again = classifier.classify(matchCandidates(scene, templates, { x: 0, y: 0, width: scene.width, height: scene.height }, 2), scene.width, scene.height).pickedAdded;
  assert.deepEqual(again, [], 'already reported as picked — must not repeat');
});

test('offer screen closing is detected after two empty scans', () => {
  const scene = makeScene([
    { data: icons[0]!.data, size: ICON_PIX, x: 320, y: 430 },
    { data: icons[1]!.data, size: ICON_PIX, x: 640, y: 430 },
    { data: icons[2]!.data, size: ICON_PIX, x: 960, y: 430 },
  ]);
  const templates = templatesAt([32, 64]);
  const classifier = new AugmentClassifier();
  const withCards = classifier.classify(matchCandidates(scene, templates, { x: 0, y: 0, width: scene.width, height: scene.height }, 2), scene.width, scene.height);
  assert.equal(withCards.offers.length, 3);
  const empty = makeScene([], 1280, 720);
  const s1 = classifier.classify([], empty.width, empty.height);
  assert.equal(s1.offerClosed, false);
  const s2 = classifier.classify([], empty.width, empty.height);
  assert.equal(s2.offerClosed, true, 'two consecutive empty scans close the offer');
});

test('excluded regions are ignored (our own overlay must not self-detect)', () => {
  const scene = makeScene([
    { data: pickedIcon.data, size: 18, x: 120, y: 40 }, // sits inside the excluded area
  ]);
  const templates = templatesAt([18]);
  const classifier = new AugmentClassifier();
  const exclude = [{ fx: 0.02, fy: 0.0, fw: 0.25, fh: 0.15 }];
  for (let i = 0; i < 6; i++) {
    const out = classifier.classify(matchCandidates(scene, templates, { x: 0, y: 0, width: scene.width, height: scene.height }, 2), scene.width, scene.height, exclude);
    assert.deepEqual(out.pickedAdded, [], 'icon inside our own window must never be detected');
  }
});

test('mostlyBlack and dedupeLeftToRight helpers', () => {
  assert.equal(mostlyBlack(new Float32Array(40000).fill(0)), true);
  assert.equal(mostlyBlack(new Float32Array(40000).fill(200)), false);
  const ms = [
    { key: '7', x: 900, y: 100, size: 64, score: 0.9 },
    { key: '3', x: 300, y: 100, size: 64, score: 0.8 },
    { key: '7', x: 880, y: 102, size: 64, score: 0.7 },
  ];
  assert.deepEqual(dedupeLeftToRight(ms as never), [3, 7]);
});
