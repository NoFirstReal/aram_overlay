/**
 * Reads ARAM: Mayhem augment offers — and your already-taken augments — off the game screen.
 *
 * Riot never exposes the offered cards through the LCU or the Live Client Data API, so every serious Mayhem
 * companion captures the screen instead. We use template matching of augment icons: it is language-independent
 * (works with any client language, no OCR) and the icons are byte-identical assets shipped by Riot.
 *
 * Layout assumptions (from the in-game UI):
 *   - the augment selection screen shows three large cards in a horizontal row, centred on screen; cards may be
 *     rerolled at any time, so we keep re-matching while the game runs and update the offers live;
 *   - taken (picked) augments stay in the player's HUD as icons for the rest of the game, so an icon that
 *     persists across scans outside the offer row is a picked augment.
 *
 * The overlay itself is always on top, so its area is excluded from matching (otherwise the small icons in our
 * own tray would match constantly). Exclusive fullscreen usually yields an all-black capture; we detect that and
 * report instead of corrupting picks. Switching the game to Borderless or Windowed fixes it.
 *
 * Icons are downloaded once into <userData>/augment-icons/ on first use, then cached.
 */
import { app, desktopCapturer, nativeImage, screen } from 'electron';
import { Worker } from 'node:worker_threads';
import https from 'node:https';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { resizeGray, toGray, type Gray, type Match, type Region, type Template } from '../shared/match';
import { ALL_AUGMENTS, offerArtGroups, type AugmentDef } from '../shared/augments';
import { AugmentClassifier, mostlyBlack, type ClassifyResult, type ExcludeRegion } from '../shared/augment_classify';
import { log } from './log';

const WORK_HEIGHT = 420;                          // screenshot is downscaled to this height before matching
const PICK_SIZES = [13, 17];                      // HUD (picked) icon sizes at the working resolution
const OFFER_SIZES = [54, 66, 80];                 // offer-card emblem sizes at the working resolution
const ABILITY_SIZES = [23, 26, 30, 34];              // ability icons (chosen-ability art on ability augment cards) at HALF resolution
const ABILITY_MIN = 0.8;                             // ability icons false-positive on bright background blobs below ~0.75; true cards score 0.9+
const ABILITY_REGION = { yFrom: 0.18, yTo: 0.62 }; // ability art never sits in the HUD bar; cards do
const MIN_SCORE = 0.65;                           // template match confidence
const PICK_SCAN_INTERVAL_MS = 8000;                // your own HUD augments change ~4 times per game; check rarely
const TINY_W = 96, TINY_H = 54;                   // static-frame gate thumbnail
const STATIC_DIFF = 1.5;                           // mean abs difference (0..255) below which the frame is "unchanged"

export type ScreenStatus = 'idle' | 'off' | 'ok' | 'scanning' | 'downloading' | 'unavailable';
export type { ExcludeRegion, ClassifyResult };

export interface ScanResult extends ClassifyResult {
  status: ScreenStatus;
  note?: string;
  ms: number;
}

export class AugmentScanner {
  private grayCache = new Map<string, Gray>();
  private largeCache = new Map<string, Gray>();
  private abilityCache = new Map<string, Gray>();
  private templateCache: { offer: Template[]; pick: Template[] } | null = null;
  private abilityTemplateCache = new Map<string, Template[]>();
  private classifier = new AugmentClassifier();
  private iconsDir: string;
  private largeIconsDir: string;
  private abilityIconsDir: string;
  private downloading = false;
  private running = false;
  private offerNow: number[] = [];
  private lastTiny: Float32Array | null = null;
  private lastPickScanAt = 0;
  private ddragonVersion: string | null | undefined;
  private lastResult: ScanResult = { status: 'idle', offers: [], offerClosed: false, pickedAdded: [], ms: 0 };

  constructor(userData: string, private debug: boolean) {
    this.iconsDir = path.join(userData, 'augment-icons');
    this.largeIconsDir = path.join(userData, 'augment-icons-large');
    this.abilityIconsDir = path.join(userData, 'ability-icons');
  }

  cachedIconCount(): number {
    try { return readdirSync(this.iconsDir).filter(f => f.endsWith('.png')).length; } catch { return 0; }
  }

  largeIconCount(): number {
    try { return readdirSync(this.largeIconsDir).filter(f => f.endsWith('.png')).length; } catch { return 0; }
  }

  /** Download missing icons once (small for HUD picks, large for the offer cards); true when enough is cached to scan. */
  async ensureIcons(): Promise<boolean> {
    mkdirSync(this.iconsDir, { recursive: true });
    mkdirSync(this.largeIconsDir, { recursive: true });
    const smallReady = this.cachedIconCount() >= Math.round(ALL_AUGMENTS.length * 0.9);
    const largeReady = this.largeIconCount() >= Math.round(offerArtGroups().length * 0.85);
    if (smallReady && largeReady) return true;
    if (this.downloading) return false;
    this.downloading = true;
    try {
      const queue: { url: string; dest: string }[] = [
        ...ALL_AUGMENTS.filter(a => a.icon && !existsSync(this.iconPath(a.id)))
          .map(a => ({ url: a.icon, dest: this.iconPath(a.id) })),
        ...offerArtGroups().filter(g => g.rep.iconLarge && !existsSync(this.largeIconPath(g.rep.id)))
          .map(g => ({ url: g.rep.iconLarge as string, dest: this.largeIconPath(g.rep.id) })),
      ];
      let done = 0;
      const worker = async () => {
        for (;;) {
          const job = queue.shift();
          if (!job) break;
          try {
            const buf = await fetchBuffer(job.url);
            writeFileSync(job.dest, buf);
            done++;
          } catch (e) {
            log.debug(`augment icon ${job.url} not downloadable`, e);
          }
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      log.info(`augment icons: downloaded ${done}/${queue.length} (small ${this.cachedIconCount()}, large ${this.largeIconCount()})`);
    } finally {
      this.downloading = false;
    }
    this.templateCache = null;
    // the offer pass is useless without the large emblems, but a half-cached large set still beats nothing
    return this.cachedIconCount() >= Math.round(ALL_AUGMENTS.length * 0.5) && this.largeIconCount() >= Math.round(offerArtGroups().length * 0.5);
  }

  last(): ScanResult { return this.lastResult; }

  /** One screening pass. Safe to call often; returns the last result while a pass is running.
   *  `abilityAlias` (Data Dragon champion id, e.g. "Kayn") lets the scanner spot ability augments
   *  on the offer cards — their art is your own ability icon, which cannot clash with augment emblems. */
  async scan(exclude: ExcludeRegion[] = [], abilityAlias?: string): Promise<ScanResult> {
    if (this.running) return { ...this.lastResult, status: 'scanning' };
    this.running = true;
    const started = Date.now();
    try {
      const result = await this.doScan(exclude, started, abilityAlias);
      this.lastResult = result;
      return result;
    } catch (e) {
      const note = (e as Error).message;
      log.warn('augment screen scan failed', e);
      this.lastResult = { status: 'unavailable', note, offers: this.offerNow.slice(), offerClosed: false, pickedAdded: [], ms: Date.now() - started };
      return this.lastResult;
    } finally {
      this.running = false;
    }
  }

  /** Forget transient state (match over / back to champ select). The picked set is owned by the caller. */
  reset() {
    this.classifier.reset();
    this.offerNow = [];
    this.lastTiny = null;
    this.lastPickScanAt = 0;
    this.lastResult = { status: 'idle', offers: [], offerClosed: false, pickedAdded: [], ms: 0 };
  }

  private iconPath(id: number): string { return path.join(this.iconsDir, `${id}.png`); }

  private largeIconPath(id: number): string { return path.join(this.largeIconsDir, `${id}.png`); }

  private async grayIcon(def: AugmentDef): Promise<Gray | null> {
    const hit = this.grayCache.get(String(def.id));
    if (hit) return hit;
    try {
      const buf = readFileSync(this.iconPath(def.id));
      const img = nativeImage.createFromBuffer(buf);
      if (img.isEmpty()) return null;
      const size = img.getSize();
      const g = toGray(new Uint8Array(img.toBitmap()), size.width, size.height, 'bgra');
      this.grayCache.set(String(def.id), g);
      return g;
    } catch { return null; }
  }

  private async largeIcon(def: AugmentDef): Promise<Gray | null> {
    const hit = this.largeCache.get(String(def.id));
    if (hit) return hit;
    try {
      const buf = readFileSync(this.largeIconPath(def.id));
      const img = nativeImage.createFromBuffer(buf);
      if (img.isEmpty()) return null;
      const size = img.getSize();
      const g = toGray(new Uint8Array(img.toBitmap()), size.width, size.height, 'bgra');
      this.largeCache.set(String(def.id), g);
      return g;
    } catch { return null; }
  }

  private async abilityTemplates(alias: string): Promise<Template[]> {
    const key = alias.toLowerCase();
    const hit = this.abilityTemplateCache.get(key);
    if (hit) return hit;
    try {
      const spells = await this.abilitySpells(alias);
      if (!spells) return this.abilityTemplateCache.set(key, []).get(key) as Template[];
      const out: Template[] = [];
      const slotIds: Record<string, number> = { q: 900001, w: 900002, e: 900003, r: 900004 };
      for (const spell of spells) {
        const slot = /([qwer])$/i.exec(spell.image.full.replace(/\.png$/i, ''))?.[1]?.toLowerCase();
        const id = slot ? slotIds[slot] : undefined;
        if (!id) continue;
        const g = await this.abilityGray(alias, spell.image.full, id);
        if (!g) continue;
        for (const s of ABILITY_SIZES) {
          const r = resizeGray(g, s, s);
          out.push({ key: String(id), size: s, data: r.data, rgb: r.rgb });
        }
      }
      log.debug(`ability augment detection: ${out.length / ABILITY_SIZES.length} ability icon(s) for ${alias}`);
      return this.abilityTemplateCache.set(key, out).get(key) as Template[];
    } catch (e) {
      log.warn('ability augment detection unavailable', e);
      return this.abilityTemplateCache.set(key, []).get(key) as Template[];
    }
  }

  /** Data Dragon spell data for a champion; null when the client has no network or the champion is unknown. */
  private async abilitySpells(alias: string): Promise<{ image: { full: string } }[] | null> {
    if (this.ddragonVersion === undefined) {
      try {
        const versions = await fetchJson('https://ddragon.leagueoflegends.com/api/versions.json') as string[];
        this.ddragonVersion = Array.isArray(versions) && versions.length ? String(versions[0]) : null;
      } catch { this.ddragonVersion = null; }
    }
    if (!this.ddragonVersion) return null;
    try {
      const file = alias.replace(/[^a-zA-Z0-9]/g, '');
      const data = await fetchJson(`https://ddragon.leagueoflegends.com/cdn/${this.ddragonVersion}/data/en_US/champion/${file}.json`) as { data?: Record<string, { spells: { image: { full: string } }[] }> };
      const champ = data?.data ? Object.values(data.data)[0] : undefined;
      return champ?.spells ?? null;
    } catch { return null; }
  }

  private async abilityGray(alias: string, file: string, id: number): Promise<Gray | null> {
    const hit = this.abilityCache.get(String(id));
    if (hit) return hit;
    // version in the filename: ddragon bumps per patch and spell icons do change on reworks —
    // an unversioned cache would serve stale art forever
    const dest = path.join(this.abilityIconsDir, `${this.ddragonVersion ?? 'unknown'}-${alias}-${file}`);
    try {
      if (!existsSync(dest)) {
        mkdirSync(this.abilityIconsDir, { recursive: true });
        const buf = await fetchBuffer(`https://ddragon.leagueoflegends.com/cdn/${this.ddragonVersion}/img/spell/${file}`);
        writeFileSync(dest, buf);
      }
      const img = nativeImage.createFromBuffer(readFileSync(dest));
      if (img.isEmpty()) return null;
      const size = img.getSize();
      const g = toGray(new Uint8Array(img.toBitmap()), size.width, size.height, 'bgra');
      this.abilityCache.set(String(id), g);
      return g;
    } catch { return null; }
  }

  private async templates(abilityAlias?: string): Promise<{ offer: Template[]; pick: Template[]; ability: Template[] }> {
    if (!this.templateCache) {
      const offer: Template[] = [], pick: Template[] = [];
      // one template per *distinct* large emblem: many augments ship the same art (byte-identical files),
      // so matching per augment would multiply the work and make the winner nondeterministic
      for (const group of offerArtGroups()) {
        const icon = await this.largeIcon(group.rep);
        if (!icon) continue;
        for (const s of OFFER_SIZES) {
          const r = resizeGray(icon, s, s);
          offer.push({ key: String(group.rep.id), size: s, data: r.data, rgb: r.rgb });
        }
      }
      for (const def of ALL_AUGMENTS) {
        if (def.id >= 900001) continue; // synthetic ability augments are matched through champion spell icons
        const icon = await this.grayIcon(def);
        if (!icon) continue;
        for (const s of PICK_SIZES) {
          const r = resizeGray(icon, s, s);
          pick.push({ key: String(def.id), size: s, data: r.data, rgb: r.rgb });
        }
      }
      this.templateCache = { offer, pick };
    }
    const ability = abilityAlias ? await this.abilityTemplates(abilityAlias) : [];
    return { ...this.templateCache, ability };
  }

  private async doScan(exclude: ExcludeRegion[], started: number, abilityAlias?: string): Promise<ScanResult> {
    const display = screen.getPrimaryDisplay();
    const capW = Math.min(Math.round(display.size.width * display.scaleFactor), 2560);
    const capH = Math.min(Math.round(display.size.height * display.scaleFactor), 1600);
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: capW, height: capH }, fetchWindowIcons: false });
    if (!sources.length) throw new Error('no screen source found');

    let found: { matches: Match[]; width: number; height: number; picksFresh: boolean } | null = null;
    let black = 0;
    for (const src of sources) {
      const thumb = src.thumbnail;
      if (thumb.isEmpty()) continue;
      const size = thumb.getSize();
      const full = toGray(new Uint8Array(thumb.toBitmap()), size.width, size.height, 'bgra');
      if (mostlyBlack(full.data)) { black++; continue; }
      const f = WORK_HEIGHT / size.height;
      const img = resizeGray(full, Math.max(1, Math.round(size.width * f)), WORK_HEIGHT);

      // static-frame gate: a nearly unchanged picture has nothing to re-match
      const tiny = resizeGray(img, TINY_W, TINY_H).data;
      if (this.lastTiny) {
        let diff = 0;
        for (let i = 0; i < tiny.length; i++) diff += Math.abs(tiny[i]! - this.lastTiny[i]!);
        if (diff / tiny.length <= STATIC_DIFF) {
          this.lastResult = { ...this.lastResult, ms: Date.now() - started };
          return this.lastResult;
        }
      }
      this.lastTiny = tiny;

      const templates = await this.templates(abilityAlias);
      const offerTemplates = [...templates.offer, ...templates.ability];
      if (!offerTemplates.length) throw new Error('augment icons are not cached yet');
      const matches: Match[] = [];
      // the three cards sit on one line in the middle band of the screen; the offer scan only needs it.
      // Ability-augment art is matched in a tighter region: champion ability icons also appear in the HUD bar.
      const band = { x: 0, y: Math.round(img.height * 0.15), width: img.width, height: Math.round(img.height * 0.47) }; // the cards sit on one centred row
      const offerRun = await runWorker({ img, templates: templates.offer, region: band, minScore: MIN_SCORE });
      matches.push(...offerRun.matches);
      if (templates.ability.length) {
        // ability art is matched at half resolution (fast, and still far more discriminating than the 420px working image)
        const half = resizeGray(full, Math.max(1, full.width >> 1), Math.max(1, full.height >> 1));
        const f2 = f * 2; // half -> working coordinates
        const aband = { x: 0, y: Math.round(half.height * ABILITY_REGION.yFrom), width: half.width, height: Math.round(half.height * (ABILITY_REGION.yTo - ABILITY_REGION.yFrom)) };
        const abilityRun = await runWorker({ img: half, templates: templates.ability, region: aband, minScore: ABILITY_MIN });
        matches.push(...abilityRun.matches.map(m => ({ ...m, x: m.x * f2, y: m.y * f2, size: m.size * f2 })));
      }
      // your own augments live in the HUD and change a handful of times per game — re-match rarely
      let picksFresh = false;
      if (Date.now() - this.lastPickScanAt >= PICK_SCAN_INTERVAL_MS) {
        this.lastPickScanAt = Date.now();
        picksFresh = true;
        const pickRun = await runWorker({ img, templates: templates.pick, region: { x: 0, y: 0, width: img.width, height: img.height }, minScore: MIN_SCORE });
        matches.push(...pickRun.matches);
      }
      found = { matches, width: img.width, height: img.height, picksFresh };
      if (this.debug) {
        try {
          writeFileSync(path.join(app.getPath('userData'), 'debug-augment-capture.png'), thumb.toPNG());
          writeFileSync(path.join(app.getPath('userData'), 'debug-augment-matches.json'), JSON.stringify({ at: new Date().toISOString(), capture: size, matches: matches.slice(0, 200) }, null, 2));
        } catch (e) { log.debug('debug capture write failed', e); }
      }
      break; // the game is on one screen; multi-monitor is a fine follow-up
    }
    if (!found) {
      const note = black > 0
        ? 'the game screen cannot be captured: exclusive fullscreen is not readable — switch League to Borderless or Windowed'
        : 'no readable screen capture (the game may be on another monitor)';
      this.offerNow = [];
      return { status: 'unavailable', note, offers: [], offerClosed: false, pickedAdded: [], ms: Date.now() - started };
    }

    const out = this.classifier.classify(found.matches, found.width, found.height, exclude, 0.65, { picksFresh: found.picksFresh });
    this.offerNow = out.offers;
    const ms = Date.now() - started;
    log.debug(`augment scan: ${ms}ms, ${found.matches.length} icons matched, offers=[${out.offers}]`);
    return { status: 'ok', ...out, ms };
  }
}

function fetchJson(url: string): Promise<unknown> {
  return fetchBuffer(url).then(buf => JSON.parse(buf.toString('utf8')) as unknown);
}

function fetchBuffer(url: string, redirects = 3): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 12000, headers: { 'User-Agent': 'aram-overlay/1.0' } }, res => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(fetchBuffer(res.headers.location, redirects - 1));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`${url} -> ${res.statusCode}`)); return; }
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject).on('timeout', function (this: ReturnType<typeof https.get>) { this.destroy(new Error('timeout')); });
  });
}

function runWorker(job: { img: Gray; templates: Template[]; region: Region; minScore: number }): Promise<{ matches: Match[]; ms: number }> {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'augment_worker.js'), { workerData: job });
    w.once('message', (m: { matches: Match[]; ms: number }) => { resolve(m); void w.terminate(); });
    w.once('error', reject);
    w.once('exit', code => { if (code !== 0) reject(new Error(`augment matcher exited with ${code}`)); });
  });
}
