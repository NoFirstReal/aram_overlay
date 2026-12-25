import { app, BrowserWindow, globalShortcut, ipcMain, protocol, screen } from 'electron';
import path from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import type { Settings, TeamState, UpdatePayload, Analysis, LivePlayerSnapshot, LiveSnapshot, MayhemPayload, Champion } from '../shared/types';
import { analyze } from '../shared/analysis';
import { ChampionRegistry, normalize } from './champions';
import { DemoState } from './demo';
import { discover, Lcu } from './lcu';
import { StateBuilder } from './state';
import { sanitizeBadges, Store } from './store';
import { BadgeWindow } from './badges';
import { autoCalibrate } from './autocal';
import type { Gray } from '../shared/match';
import type { BadgeAnchors } from '../shared/types';
import { log, safeJson } from './log';
import { LiveClient } from './live';
import { AugmentScanner, type ScanResult } from './augment_scan';
import { buildMayhemPayload } from '../shared/mayhem';
import { parseExcludeAreas, toFractionRects } from '../shared/exclude';
import { getAugment, searchAugments, type AugmentDef } from '../shared/augments';

protocol.registerSchemesAsPrivileged([{ scheme: 'lcu', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true } }]);

let win: BrowserWindow | null = null;
let badges: BadgeWindow | null = null;
let store: Store;
let registry: ChampionRegistry;
let lcu: Lcu | null = null;
let builder: StateBuilder | null = null;
let demo = process.argv.includes('--demo');
const debug = process.argv.includes('--aram-debug') || process.env.ARAM_DEBUG === '1';
const demoState = new DemoState();
let lcuStatus = 'Looking for the League client…';
let lastDiscover = 0;
let registryLoadedFrom: 'none' | 'offline' | 'lcu' = 'none';
let settingsVersion = 0;
let lastKey = '';
let lastAnalysis: Analysis | null = null;
let ticking = false;
/** final champion select of the running game, kept on screen until the next lobby */
let frozenState: TeamState | null = null;
let frozenAnalysis: Analysis | null = null;
let frozenPhaseLogged = '';
let lastState: TeamState = { phase: 'None', isAram: false, players: [], bench: [], rerollsRemaining: 0, connected: false, source: 'lcu' };
let lastFrozenFlag = false;
const iconGrayCache = new Map<number, Gray>();

/** ARAM Mayhem per-game state (picks / offers), persisted so a window reload does not lose them */
const liveClient = new LiveClient();
const augmentScannerHolder: { scanner: AugmentScanner | null; lastScanAt: number } = { scanner: null, lastScanAt: 0 };
const AUGMENT_SCAN_INTERVAL_MS = 3500;
interface MayhemState { gameKey: string; picked: number[]; offers: number[] }
let mayhemState: MayhemState | null = null;
const mayhemFile = () => path.join(app.getPath('userData'), 'mayhem-state.json');
const validAugId = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0 && !!getAugment(n);
const sanitizeAugIds = (v: unknown, max: number): number[] => {
  const out: number[] = [];
  for (const n of Array.isArray(v) ? v : []) { const id = Number(n); if (validAugId(id) && !out.includes(id)) out.push(id); if (out.length >= max) break; }
  return out;
};
function loadMayhemState() {
  try {
    const d = JSON.parse(readFileSync(mayhemFile(), 'utf8')) as Partial<MayhemState>;
    if (d && typeof d.gameKey === 'string') {
      const picked = sanitizeAugIds(d.picked, 4);
      const offersRaw = Array.isArray(d.offers) ? d.offers : [];
      const offers = [0, 1, 2].map(i => { const id = Number(offersRaw[i] ?? 0); return validAugId(id) ? id : 0; });
      mayhemState = { gameKey: d.gameKey, picked, offers };
    }
  } catch { mayhemState = null; }
}
function saveMayhemState() {
  if (!mayhemState) return;
  try { writeFileSync(mayhemFile(), JSON.stringify(mayhemState, null, 2)); } catch { /* ignore */ }
}
let autoCalKey = '';      // champion select for which auto-calibration already ran
let autoCalRunning = false;
let autoCalAttempts = 0;
let autoCalBenchSeen = 0;  // bench size at the last successful run (more icons = better fit, so re-run)
let autoCalLastAt = 0;

/** Screenshot-based calibration: once per champion select, as soon as a few icons are on the table. */
async function maybeAutoCalibrate(state: TeamState, force = false): Promise<string> {
  if (autoCalRunning) return 'already running';
  if (!lcu || demo) return 'needs the League client';
  if (state.phase !== 'ChampSelect' || !state.players.length) return 'no champion select';
  const picked = state.players.filter(p => p.championId > 0).length;
  if (state.bench.length + picked < 3) return 'not enough champions on screen yet';
  const key = state.players.map(p => `${p.cellId}:${p.puuid ?? ''}`).join(',');
  const done = key === autoCalKey && state.bench.length <= autoCalBenchSeen;
  if (!force && (!store.settings.badges.auto || done || autoCalAttempts >= 4 || badges?.calibrating || Date.now() - autoCalLastAt < 4000)) return 'skipped';
  autoCalLastAt = Date.now();
  autoCalRunning = true;
  try {
    const res = await autoCalibrate(lcu, state, iconGrayCache, debug);
    if (!res) { autoCalAttempts++; return 'client could not be captured'; }
    const { fit } = res;
    const okBench = !!fit.bench && fit.bench.matches >= 2 && fit.bench.score >= 0.5;
    const okTeam = !!fit.team && fit.team.matches >= 2 && fit.team.score >= 0.5;
    if (!okBench && !okTeam) { autoCalAttempts++; return `icons not found (${fit.notes.join('; ')})`; }
    const next = { ...store.settings.badges, calibratedBy: 'auto' as const };
    if (okBench && fit.bench) { next.benchFirst = fit.bench.first; next.benchLast = fit.bench.last; next.benchRef = fit.bench.count; next.benchAlign = fit.bench.align; }
    if (okTeam && fit.team) { next.teamFirst = fit.team.first; next.teamLast = fit.team.last; }
    if (sanitizeBadges(next).calibratedBy !== 'auto') { autoCalAttempts++; return `implausible fit rejected (${fit.notes.join('; ') || 'geometry'})`; }
    store.updateSettings({ badges: next });
    settingsVersion++;
    autoCalKey = key; autoCalAttempts = 0;
    if (okBench) autoCalBenchSeen = state.bench.length; else autoCalBenchSeen = Math.max(autoCalBenchSeen, 0);
    const msg = `auto-calibrated: bench ${okBench && fit.bench ? `${fit.bench.matches} icons (${fit.bench.align})` : 'kept'}, team ${okTeam && fit.team ? `${fit.team.matches} icons` : 'kept'} (${res.ms}ms)`;
    log.info(msg);
    return msg;
  } catch (e) {
    log.warn('auto-calibration failed', e);
    return `failed: ${(e as Error).message}`;
  } finally { autoCalRunning = false; }
}
const IN_GAME_PHASES = new Set(['GameStart', 'InProgress', 'Reconnect', 'WaitingForStats', 'PreEndOfGame', 'EndOfGame']);

/** Fold one screen-scan result into the persisted Mayhem state (offers / picked augments). */
function applyAugmentScan(r: ScanResult): void {
  if (!mayhemState) return;
  let changed = false;
  const notes: string[] = [];
  for (const id of r.pickedAdded) {
    if (!mayhemState.picked.includes(id) && mayhemState.picked.length < 4) { mayhemState.picked.push(id); changed = true; notes.push(`picked ${getAugment(id)?.name ?? id}`); }
  }
  if (r.offers.length >= 2) {
    const next: number[] = [r.offers[0] ?? 0, r.offers[1] ?? 0, r.offers[2] ?? 0];
    if (JSON.stringify(next) !== JSON.stringify(mayhemState.offers)) { mayhemState.offers = next; changed = true; notes.push(`offers ${r.offers.map(id => getAugment(id)?.name ?? id).join(' | ')}`); }
  } else if (r.offerClosed && mayhemState.offers.some(id => id > 0)) {
    mayhemState.offers = [0, 0, 0]; changed = true; notes.push('offer screen closed');
  }
  if (changed) { saveMayhemState(); log.info(`mayhem: ${notes.join('; ')}`); }
}

/** Screen reading for Mayhem: on/off via settings, outside games the chip is hidden. Fire-and-forget; the payload picks up the last result. */
let lastAugmentScreen: UpdatePayload['augmentScreen'] = null;
function kickAugmentScan(state: TeamState): void {
  if (demo) { lastAugmentScreen = { status: 'off', note: 'screen reading is paused in demo mode' }; return; }
  if (!store.settings.autoMayhemScreen || !store.settings.showMayhem) { lastAugmentScreen = { status: 'off', note: 'screen reading is disabled in settings' }; return; }
  if (!IN_GAME_PHASES.has(state.phase)) { lastAugmentScreen = null; return; }
  void (async () => {
    const holder = augmentScannerHolder;
    holder.scanner ??= new AugmentScanner(app.getPath('userData'), debug);
    const scanner = holder.scanner;
    let ready = scanner.cachedIconCount() >= 250;
    if (!ready) ready = await scanner.ensureIcons();
    if (!ready) { lastAugmentScreen = { status: 'downloading', note: 'augment icons are downloading once; screen reading starts as soon as they are cached' }; return; }
    if (Date.now() - holder.lastScanAt < AUGMENT_SCAN_INTERVAL_MS) { lastAugmentScreen = scanner.last(); return; }
    holder.lastScanAt = Date.now();
    const exclude = [] as { fx: number; fy: number; fw: number; fh: number }[];
    // user-configured ignore regions (third-party tier-labelled icons) — fractions of the screen
    {
      const primary = screen.getPrimaryDisplay();
      exclude.push(...toFractionRects(parseExcludeAreas(store.settings.excludeAreas), primary.size.width, primary.size.height));
    }
    if (win) { // our own overlay contains small augment icons: keep it out of the matcher (primary screen is what gets captured)
      const bounds = win.getBounds();
      const primary = screen.getPrimaryDisplay();
      const onPrimary = screen.getDisplayMatching(bounds).id === primary.id;
      if (onPrimary) {
        const originX = primary.bounds.x, originY = primary.bounds.y, fullW = primary.size.width, fullH = primary.size.height;
        const pad = 40; // be generous: capture DPI and scaling may differ from window coordinates
        exclude.push({
          fx: Math.max(0, (bounds.x - originX - pad) / fullW),
          fy: Math.max(0, (bounds.y - originY - pad) / fullH),
          fw: Math.min(1, (bounds.width + pad * 2) / fullW),
          fh: Math.min(1, (bounds.height + pad * 2) / fullH),
        });
      }
    }
    // ability-augment detection: the chosen ability's icon is on the card; we need to know which champion that is
    const src = frozenState && !lastFrozenFlag ? frozenState : lastState;
    const meChamp = (src.players ?? []).find(p => p.isLocal);
    const abilityAlias = meChamp ? registry.get(meChamp.championId)?.alias : undefined;
    lastAugmentScreen = { status: 'scanning' };
    const res = await scanner.scan(exclude, abilityAlias);
    applyAugmentScan(res);
    lastAugmentScreen = { status: res.status, note: res.note };
  })().catch(e => { log.warn('augment scan failed', e); lastAugmentScreen = { status: 'unavailable', note: 'screen read failed' }; });
}

/** Build the Mayhem payload: live game data when available, draft-only predictions otherwise. */
async function buildMayhem(state: TeamState, frozen: TeamState | null): Promise<MayhemPayload | null> {
  if (!store.settings.showMayhem) return null;
  const source = frozen?.players.length ? frozen : state;
  const demoMode = demo;
  const live = demoMode ? demoState.getMayhemDemo().live : await liveClient.snapshot();
  const isAram = source.isAram || (!!live && (live.mapNumber === 12 || live.gameMode === 'ARAM' || live.gameMode === 'KIWI'));
  const inGamePhase = IN_GAME_PHASES.has(state.phase);
  if (!(isAram || inGamePhase || demoMode)) return null;
  const isMayhem = live ? live.gameMode === 'KIWI' : isAram;

  let team: Champion[] = [];
  let enemy: Champion[] = [];
  if (demoMode) {
    const d = demoState.getMayhemDemo();
    team = d.team; enemy = d.enemy;
  } else if (source.players.length) {
    team = source.players.map(p => registry.get(p.championId)).filter((c): c is Champion => !!c);
  }

  let players = live?.players;
  if (!demoMode && live?.players.length) {
    const resolved = live.players.map(p => {
      const champ = registry.find(p.championName);
      return champ ? { ...p, championId: champ.id, ref: champ } : { ...p, ref: undefined as Champion | undefined };
    });
    const meTeam = live.players.find(p => p.isMe)?.team ?? '';
    const mine = resolved.filter(r => meTeam ? r.team === meTeam : r.isMe).map(r => r.ref).filter((c): c is Champion => !!c);
    enemy = resolved.filter(r => meTeam ? r.team !== meTeam : !r.isMe).map(r => r.ref).filter((c): c is Champion => !!c);
    if (!team.length) team = mine;
    players = resolved.map(({ ref: _ref, ...p }) => p);
  }

  const localPick = source.players.find(p => p.isLocal);
  const meChamp = localPick ? registry.get(localPick.championId) : team[0];
  const key = live?.gameKey ?? `cs:${source.players.map(p => p.championId).join(',')}`;
  if (!mayhemState || mayhemState.gameKey !== key) {
    const d = demoMode ? demoState.getMayhemDemo() : null;
    mayhemState = { gameKey: key, picked: d ? [...d.picked] : [], offers: d ? [d.offers[0] ?? 0, d.offers[1] ?? 0, d.offers[2] ?? 0] : [0, 0, 0] };
    if (augmentScannerHolder.scanner) augmentScannerHolder.scanner.reset();
    augmentScannerHolder.lastScanAt = 0;
    saveMayhemState();
    log.info(`mayhem: new game context ${key.slice(0, 80)}`);
  }
  const liveForPayload: LiveSnapshot | null = !live ? null : (players === live.players ? live : { ...live, players: players ?? live.players });
  return buildMayhemPayload({
    active: true, inGame: !!live, isMayhem, gameMode: live?.gameMode ?? 'ARAM',
    live: liveForPayload, me: meChamp, team, enemy,
    pickedIds: mayhemState.picked, offerIds: mayhemState.offers,
  });
}

const DISCONNECTED: TeamState = { phase: 'None', isAram: false, players: [], bench: [], rerollsRemaining: 0, connected: false, source: 'lcu' };

function createWindow() {
  const b = store.data.bounds;
  const display = b ? screen.getDisplayMatching(b) : screen.getPrimaryDisplay();
  const inside = b && b.x >= display.bounds.x - 50 && b.y >= display.bounds.y - 50 && b.x < display.bounds.x + display.bounds.width && b.y < display.bounds.y + display.bounds.height;
  win = new BrowserWindow({
    width: b?.width ?? 560, height: b?.height ?? Math.min(980, display.workAreaSize.height - 40),
    x: inside ? b!.x : undefined, y: inside ? b!.y : undefined,
    frame: false, alwaysOnTop: true, backgroundColor: '#0f1319', resizable: true, minWidth: 420, minHeight: 420,
    title: 'ARAM Comp Overlay',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setOpacity(store.settings.opacity);
  applyClickThrough();
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Electron >= 35 passes the details on the event object; older versions pass (level, message) arguments
  const contents = win.webContents as unknown as { on(event: string, listener: (...args: unknown[]) => void): void };
  contents.on('console-message', (...args: unknown[]) => {
    const e = (args[0] ?? {}) as { level?: unknown; message?: string };
    const levelArg = args[1], messageArg = args[2] as string | undefined;
    const message = e.message ?? messageArg ?? '';
    const level = e.level ?? levelArg;
    const serious = typeof level === 'string' ? level === 'warning' || level === 'error' : typeof level === 'number' && level >= 2;
    if (serious) log.warn('[renderer]', message); else log.debug('[renderer]', message);
  });
  let saveTimer: NodeJS.Timeout | null = null;
  const saveBounds = () => { if (saveTimer) clearTimeout(saveTimer); saveTimer = setTimeout(() => win && store.setBounds(win.getBounds()), 400); };
  win.on('move', saveBounds);
  win.on('resize', saveBounds);
  win.on('closed', () => { win = null; });
  badges?.registerOwnWindow(win);
}

/** The overlay must never eat mouse input: click-through everywhere, except that the renderer toggles
 *  ignore-mouse off while the cursor is over an interactive control (button/input/link/summary). */
function applyClickThrough(): void {
  if (!win) return;
  if (store.settings.clickThrough) win.setIgnoreMouseEvents(true, { forward: true });
  else win.setIgnoreMouseEvents(false);
}

function comfortOverrides(state: TeamState): Map<number, Set<number>> {
  const map = new Map<number, Set<number>>();
  for (const line of store.settings.comfortOverrides.split(/\r?\n/)) {
    const [who, list] = line.split(':');
    if (!who || !list) continue;
    const player = state.players.find(p => normalize(p.name) === normalize(who));
    if (!player) continue;
    const set = new Set<number>();
    for (const part of list.split(',')) { const c = registry.find(part.trim()); if (c) set.add(c.id); }
    map.set(player.cellId, set);
  }
  return map;
}

async function connectLcu(): Promise<void> {
  if (lcu || Date.now() - lastDiscover < 4000) return;
  lastDiscover = Date.now();
  const creds = await discover();
  if (!creds) { if (lcuStatus !== 'League client not running') log.info('League client not found (no LeagueClientUx.exe process, no lockfile)'); lcuStatus = 'League client not running'; return; }
  log.info(`League client found on port ${creds.port}`);
  lcu = new Lcu(creds);
  builder = new StateBuilder(lcu);
  lcuStatus = `Connected (${creds.port})`;
  try { await registry.load(lcu); registryLoadedFrom = 'lcu'; log.info(`Champion list loaded from ${registry.source}: ${registry.all().length} champions`); } catch (e) { log.warn('Champion list load failed', e); }
}

async function currentState(): Promise<TeamState> {
  if (demo) return demoState.get();
  await connectLcu();
  if (!builder) return DISCONNECTED;
  try {
    return await builder.build();
  } catch (e) {
    lcu = null; builder = null; lastDiscover = 0;
    lcuStatus = `Lost connection: ${(e as Error).message}`;
    log.warn('Lost connection to the client', e);
    return DISCONNECTED;
  }
}

async function tick() {
  if (ticking || !win) return;
  ticking = true;
  try {
    if (registryLoadedFrom === 'none') { await registry.load(null); registryLoadedFrom = 'offline'; }
    const liveState = await currentState();
    if (!lcu) registry.loadDdragonVersion().catch(() => undefined);

    // keep the last champion select visible while the game runs; drop it once we are back in a lobby / queue
    let frozen = false;
    let state = liveState;
    if (liveState.phase === 'ChampSelect' && liveState.players.length) {
      frozenState = null; frozenAnalysis = null;
    } else if (IN_GAME_PHASES.has(liveState.phase) && frozenState) {
      if (!frozen && liveState.phase !== frozenPhaseLogged) { frozenPhaseLogged = liveState.phase; log.info(`phase=${liveState.phase}: keeping the final champion select on screen`); }
      frozen = true;
      state = { ...frozenState, phase: liveState.phase, timerMs: undefined, message: 'Game in progress: showing the final champion select' };
    } else if (!IN_GAME_PHASES.has(liveState.phase)) {
      frozenState = null; frozenAnalysis = null;
    }

    const key = JSON.stringify([
      settingsVersion, state.source, state.phase,
      state.players.map(p => [p.cellId, p.championId, p.isParty, Object.keys(p.mastery).length, p.owned?.length ?? -1]),
      state.bench,
    ]);
    if (frozen) {
      lastAnalysis = frozenAnalysis;
    } else if (key !== lastKey) {
      lastKey = key;
      const t0 = Date.now();
      lastAnalysis = state.players.length
        ? analyze({ state, lookup: id => registry.get(id), settings: store.settings, comfort: comfortOverrides(state) })
        : null;
      logStateChange(state, Date.now() - t0);
    }
    if (!frozen && state.phase === 'ChampSelect' && state.players.length) { frozenState = state; frozenAnalysis = lastAnalysis; }
    lastState = state; lastFrozenFlag = frozen;
    if (state.phase !== 'ChampSelect') { autoCalKey = ''; autoCalAttempts = 0; autoCalBenchSeen = 0; }
    else if (!frozen) void maybeAutoCalibrate(state);

    kickAugmentScan(lastState);
    const icons: Record<number, string> = {};
    const ids = new Set<number>([...state.players.map(p => p.championId), ...state.bench, ...(lastAnalysis?.plans.flatMap(p => p.assignment) ?? []), ...(lastAnalysis?.teamForm.flatMap(t => t.top.map(e => e.championId)) ?? [])]);
    for (const id of ids) icons[id] = registry.iconUrl(id, !!lcu && !demo);

    const mayhem = await buildMayhem(state, frozenState);
    const payload: UpdatePayload = { state, analysis: lastAnalysis, settings: store.settings, icons, lcuStatus: (demo ? 'Demo mode' : lcuStatus) + (debug ? ' [debug]' : ''), demo, frozen, calibrating: badges?.calibrating ?? false, mayhem, augmentScreen: lastAugmentScreen };
    win.webContents.send('update', payload);
    try { badges?.update(state, lastAnalysis, store.settings.badges, frozen); } catch (e) { log.warn('badge window update failed', e); }
  } catch (e) {
    log.error('tick failed', e);
  } finally {
    ticking = false;
  }
}

function logStateChange(state: TeamState, analysisMs: number) {
  const name = (id: number) => registry.get(id)?.name ?? `#${id}`;
  log.info(`state: phase=${state.phase} aram=${state.isAram} source=${state.source} rerolls=${state.rerollsRemaining}${state.message ? ` msg="${state.message}"` : ''}`);
  for (const p of state.players) {
    log.info(`  ${p.isLocal ? 'YOU  ' : p.isParty ? 'PARTY' : 'other'} cell=${p.cellId} ${p.name}: ${name(p.championId)} mastery=${Object.keys(p.mastery).length} owned=${p.owned ? p.owned.length : 'unknown'} history=${p.historyGames ?? 'n/a'} aram=${p.aramGames ?? 'n/a'}`);
  }
  log.info(`  bench: ${state.bench.map(name).join(', ') || '(empty)'}`);
  if (lastAnalysis) {
    const a = lastAnalysis;
    log.info(`analysis (${analysisMs}ms): profile=${a.effectiveProfile}${store.settings.profile === 'auto' ? ' (auto)' : ''} score=${a.current.total} warnings=[${a.current.warnings.join('; ')}] combos=[${a.current.synergies.map(s => s.label).join('; ')}]`);
    log.info(`  goal fit: ${a.goalSuggestions.map(g => `${g.label} ${g.fit} [${g.highlights.join('+')}]`).join(', ')}`);
    log.info(`  top picks: ${a.myPicks.slice(0, 5).map(p => `${name(p.championId)} ${p.delta >= 0 ? '+' : ''}${p.delta} (${p.source})`).join(', ')}`);
    for (const t of a.teamForm) log.info(`  form ${t.name}: ${t.top.slice(0, 4).map(e => `${name(e.championId)} ${(e.comfort * 100).toFixed(0)}%${e.form ? ` (${e.form.wins}/${e.form.games})` : ''}`).join(', ') || '-'}`);
    log.info(`  plans: ${a.plans.length}${a.plans[0] ? `, best +${a.plans[0].delta}: ${a.plans[0].steps.map(s => `${s.cellId}->${name(s.championId)}`).join(', ')}` : ''}`);
  }
  if (debug && state.players.length) { // only champion select is worth keeping; later phases would overwrite it
    const file = path.join(app.getPath('userData'), 'debug-lcu-snapshot.json');
    try { writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), state, analysis: lastAnalysis, raw: builder?.raw ?? null }, null, 2)); } catch (e) { log.warn('snapshot write failed', e); }
  }
}

app.whenReady().then(() => {
  store = new Store(app.getPath('userData'));
  loadMayhemState();
  registry = new ChampionRegistry(app.getPath('userData'));
  log.init(app.getPath('userData'), debug);
  log.info(`ARAM overlay starting: electron=${process.versions.electron} node=${process.versions.node} demo=${demo} debug=${debug} userData=${app.getPath('userData')}`);
  log.debug('settings', safeJson(store.settings));

  protocol.handle('lcu', async req => {
    const m = /champion-icon\/(\d+)/.exec(req.url);
    if (!m || !lcu) return new Response('', { status: 404 });
    try {
      const { body, type } = await lcu.getBuffer(`/lol-game-data/assets/v1/champion-icons/${m[1]}.png`);
      return new Response(new Uint8Array(body), { headers: { 'Content-Type': type, 'Cache-Control': 'max-age=86400' } });
    } catch { return new Response('', { status: 404 }); }
  });

  ipcMain.handle('settings:get', () => store.settings);
  ipcMain.handle('settings:set', (_e, patch: Partial<Settings>) => {
    log.debug('settings:set', safeJson(patch));
    const s = store.updateSettings(patch);
    settingsVersion++;
    if (patch.opacity !== undefined && win) win.setOpacity(s.opacity);
    if (patch.clickThrough !== undefined) applyClickThrough();
    void tick();
    return s;
  });
  ipcMain.handle('action:benchSwap', async (_e, championId: number) => {
    log.info(`action: bench swap to ${registry.get(championId)?.name ?? championId}`);
    try {
      if (demo) demoState.benchSwap(championId); else if (builder) await builder.benchSwap(championId); else throw new Error('Not connected');
    } catch (e) { log.error('bench swap failed', e); throw e; }
    lastKey = ''; void tick();
  });
  ipcMain.handle('action:trade', async (_e, cellId: number) => {
    log.info(`action: trade request with cell ${cellId}`);
    try {
      if (demo) demoState.trade(cellId); else if (builder) await builder.requestTrade(cellId); else throw new Error('Not connected');
    } catch (e) { log.error('trade request failed', e); throw e; }
    lastKey = ''; void tick();
  });
  ipcMain.handle('demo:toggle', () => { demo = !demo; lastKey = ''; void tick(); return demo; });
  ipcMain.handle('demo:shuffle', () => { demoState.shuffle(); lastKey = ''; void tick(); });
  ipcMain.handle('mayhem:search', (_e, req: { query?: string; limit?: number }) =>
    searchAugments(String(req?.query ?? ''), Math.min(24, Number(req?.limit ?? 14) || 14))
      .map((a: AugmentDef) => ({ id: a.id, name: a.name, rarity: a.rarity, icon: a.icon, aram: a.aram })));
  ipcMain.handle('mayhem:setPicked', (_e, ids: unknown) => {
    if (!mayhemState) return;
    mayhemState.picked = sanitizeAugIds(ids, 4); saveMayhemState(); void tick();
  });
  ipcMain.handle('mayhem:setOffers', (_e, ids: unknown) => {
    if (!mayhemState) return;
    const arr = sanitizeAugIds(ids, 3);
    mayhemState.offers = [arr[0] ?? 0, arr[1] ?? 0, arr[2] ?? 0]; saveMayhemState(); void tick();
  });
  ipcMain.handle('mayhem:clear', () => {
    if (!mayhemState) return;
    mayhemState.picked = []; mayhemState.offers = [0, 0, 0]; saveMayhemState(); void tick();
  });
  ipcMain.handle('badges:calibrate:start', () => { badges?.startCalibration(); void tick(); });
  ipcMain.handle('badges:calibrate:save', (_e, anchors: BadgeAnchors) => {
    // the markers were placed on the bench as it is right now: remember how many champions that was
    const count = Math.max(2, Math.min(10, lastState.bench.length || 10));
    const centerX = (anchors.benchFirst.x + anchors.benchLast.x) / 2;
    store.updateSettings({ badges: { ...store.settings.badges, ...anchors, calibratedBy: 'manual', benchRef: count, benchAlign: Math.abs(centerX - 0.5) < 0.06 ? 'center' : 'left' } });
    log.info('badge anchors saved', safeJson(anchors));
    badges?.endCalibration(); settingsVersion++; void tick();
  });
  ipcMain.handle('badges:calibrate:cancel', () => { badges?.endCalibration(); void tick(); });
  ipcMain.handle('badges:auto', async () => { const r = await maybeAutoCalibrate(lastState, true); void tick(); return r; });
  ipcMain.on('overlay:setIgnoreMouseEvents', (_e, ignore: boolean) => {
    if (!win) return;
    if (store.settings.clickThrough) win.setIgnoreMouseEvents(!!ignore, { forward: true });
    else win.setIgnoreMouseEvents(false);
  });
  ipcMain.on('window:close', () => app.quit());
  ipcMain.on('window:minimize', () => win?.minimize());

  badges = new BadgeWindow(path.join(__dirname, 'preload.js'), path.join(__dirname, 'renderer', 'badges.html'));
  createWindow();
  try {
    globalShortcut.register('CommandOrControl+Shift+M', () => {
      const next = !store.settings.clickThrough;
      store.updateSettings({ clickThrough: next });
      applyClickThrough();
      settingsVersion++;
      log.info(`click-through ${next ? 'enabled' : 'disabled'} (Ctrl+Shift+M)`);
      void tick();
    });
  } catch (e) { log.warn('global shortcut Ctrl+Shift+M unavailable', e); }
  // the badge window follows the client window: cheap Win32 calls, so poll faster than the client API
  setInterval(() => { try { badges?.update(frozenState && !lastFrozenFlag ? frozenState : lastState, lastAnalysis, store.settings.badges, lastFrozenFlag); } catch { /* ignore */ } }, 250);
  setInterval(() => void tick(), 1000);
  void tick();
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { try { globalShortcut.unregisterAll(); } catch { /* ignore */ } badges?.destroy(); });
