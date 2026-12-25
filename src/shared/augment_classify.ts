/**
 * Pure decision logic for reading ARAM: Mayhem augments off a screenshot: given icon matches, decide which
 * large icons form the offer row and which small, persistent icons are taken (picked) augments in the HUD.
 * No Electron dependencies, so it is unit-testable.
 */
import type { Match } from './match';

export interface ExcludeRegion { fx: number; fy: number; fw: number; fh: number }
export interface ClassifyResult {
  /** offer ids, left to right (up to 3); empty when no offer row is visible right now */
  offers: number[];
  /** true when the previously visible offer row closed (the player picked) */
  offerClosed: boolean;
  /** newly confirmed picked augments (stable HUD icons) */
  pickedAdded: number[];
}

const STABLE_HITS = 4;
/** Synthetic ids used for the champion-ability augments (see augments.ts). Their slot art is small but is
 *  still an offer, so they bypass the large-icon size gate — and never count as HUD picks. */
export const ABILITY_AUGMENT_IDS = new Set([900001, 900002, 900003, 900004]);
export const isAbilityAugment = (id: number): boolean => ABILITY_AUGMENT_IDS.has(id);

export class AugmentClassifier {
  private offerNow: number[] = [];
  private misses = 0;
  private stable = new Map<number, { count: number; x: number; y: number }>();
  private confirmedPicked = new Set<number>();

  reset() {
    this.offerNow = [];
    this.misses = 0;
    this.stable.clear();
    this.confirmedPicked.clear();
  }

  classify(matches: Match[], imgW: number, imgH: number, exclude: ExcludeRegion[] = [], minScore = 0.65,
    opts: { picksFresh?: boolean } = {}): ClassifyResult {
    const w = imgW, h = imgH;
    const inExclude = (m: Match): boolean =>
      exclude.some(r => m.x >= r.fx * w && m.x <= (r.fx + r.fw) * w && m.y >= r.fy * h && m.y <= (r.fy + r.fh) * h);
    const clean = matches.filter(m => !inExclude(m) && m.score >= minScore);

    // offers: large icons on one horizontal line in the central band (the three cards).
    // Different augments can match at the very same spot (shared emblems, and ability art inside cards):
    // keep only the best per location before clustering, so one card never yields several "augments".
    const centerBand = { from: w * 0.12, to: w * 0.88, top: h * 0.15, bottom: h * 0.9 };
    const offerCandidates = clean
      .filter(m => isAbilityAugment(Number(m.key)) || m.size >= 24)
      .filter(m => m.x >= centerBand.from && m.x <= centerBand.to && m.y >= centerBand.top && m.y <= centerBand.bottom)
      .sort((a, b) => b.score - a.score || Number(a.key) - Number(b.key)); // deterministic tie-break on shared emblems
    const spaced: Match[] = [];
    for (const m of offerCandidates) {
      if (spaced.every(k => Math.hypot(k.x - m.x, k.y - m.y) > Math.max(16, Math.min(k.size, m.size) * 0.85))) spaced.push(m);
    }
    const cluster = bestRowCluster(spaced, h);

    let offers: number[];
    let offerClosed = false;
    if (cluster.length >= 2) {
      const left = cluster[0]!.x, right = cluster[cluster.length - 1]!.x;
      const centroid = cluster.reduce((s, m) => s + m.x, 0) / cluster.length;
      const plausible = right - left >= w * 0.14 && centroid >= w * 0.22 && centroid <= w * 0.78;
      if (plausible) {
        this.misses = 0;
        offers = dedupeLeftToRight(cluster).slice(0, 3);
        this.offerNow = offers;
      } else {
        this.misses += 1;
        offers = [];
        if (this.offerNow.length && this.misses >= 2) { offerClosed = true; this.offerNow = []; }
      }
    } else {
      this.misses += 1;
      offers = [];
      if (this.offerNow.length && this.misses >= 2) { offerClosed = true; this.offerNow = []; }
    }

    // picked: small icons persistently visible outside the offer row (the HUD), same spot across scans
    // (skipped entirely on passes where small icons were not re-matched — stable counts are left untouched)
    const pickedAdded: number[] = [];
    const picksFresh = opts.picksFresh !== false;
    const offered = new Set(cluster.map(m => Number(m.key)));
    const seen = new Set<number>();
    for (const m of picksFresh ? clean : []) {
      if (m.size >= 24) continue;
      const id = Number(m.key);
      if (isAbilityAugment(id)) continue; // ability art lives on the offer cards, not in the HUD
      if (offered.has(id)) continue;
      seen.add(id);
      const s = this.stable.get(id) ?? { count: 0, x: m.x, y: m.y };
      if (Math.abs(s.x - m.x) < 18 && Math.abs(s.y - m.y) < 18) s.count += 1;
      else { s.count = 1; s.x = m.x; s.y = m.y; }
      this.stable.set(id, s);
      if (s.count >= STABLE_HITS && !this.confirmedPicked.has(id)) {
        this.confirmedPicked.add(id);
        pickedAdded.push(id);
      }
    }
    if (picksFresh) for (const [id, s] of this.stable) if (!seen.has(id)) s.count = Math.max(0, s.count - 1);

    return { offers, offerClosed, pickedAdded };
  }
}

export function mostlyBlack(data: Float32Array): boolean {
  let dark = 0, n = 0;
  const step = Math.max(1, Math.floor(data.length / 20000));
  for (let i = 0; i < data.length; i += step) { n++; if (data[i] < 12) dark++; }
  return n > 0 && dark / n > 0.985;
}

/** The offers sit on one horizontal line: largest distinct-icon set sharing a y-line, centred. */
export function bestRowCluster(matches: Match[], h: number): Match[] {
  const byId = new Map<number, Match>();
  for (const m of matches) {
    const id = Number(m.key);
    const hit = byId.get(id);
    if (!hit || m.score > hit.score + 0.02 || (Math.abs(m.score - hit.score) <= 0.02 && m.size > hit.size)) byId.set(id, m);
  }
  const flat = [...byId.values()];
  let best: Match[] = [];
  const scoreOf = (g: Match[]) => g.length + g.reduce((s, m) => s + m.score, 0) / 10;
  for (const seed of flat) {
    const group = flat.filter(e => Math.abs(e.y - seed.y) <= h * 0.055);
    if (group.length > best.length || (group.length === best.length && scoreOf(group) > scoreOf(best))) best = group;
  }
  return best.sort((a, b) => a.x - b.x);
}

export function dedupeLeftToRight(cluster: Match[]): number[] {
  const out: number[] = [];
  for (const m of [...cluster].sort((a, b) => a.x - b.x)) {
    const id = Number(m.key);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}
