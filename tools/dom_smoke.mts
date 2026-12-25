/**
 * Headless smoke test of the shipped renderer bundle (dist/renderer/renderer.js) under jsdom.
 * Stubs the preload `window.api` surface, feeds a Mayhem payload, and checks the parts of the
 * UI contract that used to break silently: offer rows, shared-art disclosure visibility,
 * click-through hover handling, and the settings wiring for clickThrough.
 *
 * Run from the repo root AFTER `node scripts/build.mjs`:  npx tsx /tmp/dom_smoke.mts
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { CURATED } from '../src/shared/champion_data';
import { buildMayhemPayload } from '../src/shared/mayhem';
import { DEFAULT_SETTINGS } from '../src/shared/scoring';
import type { UpdatePayload } from '../src/shared/types';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const html = readFileSync(path.join(ROOT, 'dist/renderer/index.html'), 'utf8')
  .replace(/<script[^>]*><\/script>/g, '');
const bundle = readFileSync(path.join(ROOT, 'dist/renderer/renderer.js'), 'utf8');

const dom = new JSDOM(html, {
  url: 'http://aram-overlay.invalid/',
  pretendToBeVisual: true,
  runScripts: 'outside-only', // lets window.eval execute inside the jsdom global (real DOM)
});
const { window } = dom;

const calls: { api: string; args: unknown[] }[] = [];
const ignoreCalls: boolean[] = [];
let updateCb: ((p: UpdatePayload) => void) | null = null;
const api = {
  onUpdate: (cb: (p: UpdatePayload) => void) => { updateCb = cb; },
  onBadges: () => { /* no badges in this harness */ },
  getSettings: () => Promise.resolve(JSON.parse(JSON.stringify(DEFAULT_SETTINGS))),
  setSettings: (patch: Record<string, unknown>) => {
    calls.push({ api: 'setSettings', args: [patch] });
    return Promise.resolve({ ...DEFAULT_SETTINGS, ...patch });
  },
  benchSwap: () => Promise.resolve(),
  requestTrade: () => Promise.resolve(),
  demoToggle: () => Promise.resolve(true),
  demoShuffle: () => Promise.resolve(),
  mayhemSearch: () => Promise.resolve([]),
  mayhemSetPicked: (ids: number[]) => { calls.push({ api: 'mayhemSetPicked', args: [ids] }); return Promise.resolve(); },
  mayhemSetOffers: (ids: number[]) => { calls.push({ api: 'mayhemSetOffers', args: [ids] }); return Promise.resolve(); },
  mayhemClear: () => { calls.push({ api: 'mayhemClear', args: [] }); return Promise.resolve(); },
  calibrateStart: () => Promise.resolve(),
  calibrateSave: () => Promise.resolve(),
  calibrationCancel: () => Promise.resolve(),
  autoCalibrate: () => Promise.resolve('ok'),
  closeWindow: () => { calls.push({ api: 'closeWindow', args: [] }); },
  minimize: () => { calls.push({ api: 'minimize', args: [] }); },
  overlaySetIgnoreMouseEvents: (ignore: boolean) => { ignoreCalls.push(ignore); },
};
(window as unknown as { api: typeof api }).api = api;

// execute the real shipped bundle inside the window
try {
  (window as unknown as { eval: (s: string) => void }).eval(bundle);
} catch (e) {
  console.error('RENDERER BUNDLE THREW AT INIT:', e);
  process.exit(1);
}

const results: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => results.push({ name, ok, detail });
const doc = window.document;

const byId = (id: string) => doc.getElementById(id);

// ---- fixture: Kayn with a ranged-heavy enemy team (e2e capture frame offers + a glass-cannon pick)
const kayn = CURATED.find(c => c.id === 141)!;
const ahri = CURATED.find(c => c.name === 'Ahri')!;
const byName = (n: string) => {
  const c = CURATED.find(x => x.name === n);
  if (!c) throw new Error(`curated champion ${n} missing`);
  return c;
};
const rangedEnemy = ['Ahri', 'Jinx', 'Brand', 'Lulu', 'Yuumi'].map(byName);
const mkPlayer = (id: number, cellId: number, isLocal: boolean) => ({
  cellId, name: isLocal ? 'You' : `Mate ${cellId}`, championId: id, isLocal, isParty: isLocal, mastery: {},
});
const statePlayers = [kayn, ...rangedEnemy.slice(0, 4)].map((c, i) => mkPlayer(c.id, i, i === 0));
const live = {
  available: true, gameMode: 'KIWI', mapNumber: 12, gameKey: 'smoke-1',
  gameTimeSec: 742, myLevel: 9, myGold: 4350,
  myKDA: { kills: 8, deaths: 2, assists: 7 },
  myTeamKills: 26, enemyTeamKills: 18, myTeamAvgLevel: 8.6, enemyAvgLevel: 7.4,
  players: [], fetchedAt: Date.now(),
};
const mayhem = buildMayhemPayload({
  active: true, inGame: true, isMayhem: true, gameMode: 'KIWI', live,
  me: kayn, team: statePlayers.map(p => CURATED.find(c => c.id === p.championId)!),
  enemy: rangedEnemy, pickedIds: [1325], offerIds: [900002, 1392, 6],
});
const payload: UpdatePayload = {
  state: {
    phase: 'InProgress', isAram: true,
    players: statePlayers, bench: [], rerollsRemaining: 1, connected: true, source: 'demo',
    message: 'Demo mode',
  },
  analysis: null,
  settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
  icons: {},
  lcuStatus: 'Demo mode',
  demo: true,
  frozen: false,
  calibrating: false,
  mayhem,
  augmentScreen: { status: 'ok' },
};

const emit = (p: UpdatePayload) => {
  if (!updateCb) throw new Error('renderer never registered api.onUpdate');
  updateCb(p);
};

// ---- tests
try {
  check('onUpdate registered at init', !!updateCb);
  await new Promise(r => setImmediate(r));

  emit(payload);

  const section = byId('mayhem');
  check('mayhem section rendered', !!section && !(section as HTMLElement).hidden);
  const text = section?.textContent ?? '';
  check('offer row: ability augment (W) shown', text.includes('Ability augment (W)'));
  check('offer row: Holy Snowball shown', text.includes('Holy Snowball'));
  check('offer row: shared-art disclosure lists all art-mates', text.includes('Blade Waltz / Cerberus / Glass Cannon / Rite of Ascension'));
  check('Kayn form advice renders (Shadow Assassin vs ranged team)', text.includes('Shadow Assassin'));
  check('picked tray shows shared-art sibling names', text.includes('Glass Cannon') && text.includes('Rite of Ascension'));
  check('screen chip shows auto-read state', text.includes('auto'));
  const offerRows = section?.querySelectorAll('.offer-rank .augrow') ?? [];
  check('exactly three offer rows', offerRows.length === 3, `got ${offerRows.length}`);
  check('a best row is starred', (section?.querySelectorAll('.augrow.best').length ?? 0) === 1);

  // click-through hover handling (the guard starts at true: only changes produce calls)
  ignoreCalls.length = 0;
  const ct = byId('opt-clickthrough')!;
  ct.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  check('hovering the click-through checkbox disables ignore-mouse', ignoreCalls[0] === false, JSON.stringify(ignoreCalls));
  const mayhemEl = byId('mayhem')!;
  mayhemEl.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  check('leaving controls re-enables ignore-mouse', ignoreCalls[ignoreCalls.length - 1] === true, JSON.stringify(ignoreCalls));

  ct.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  ignoreCalls.length = 0;
  ct.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: doc.body } as MouseEventInit));
  check('mouseout to non-interactive area re-enables ignore-mouse', ignoreCalls[ignoreCalls.length - 1] === true, JSON.stringify(ignoreCalls));

  // settings wiring
  const ctBox = ct as HTMLInputElement;
  calls.length = 0;
  ctBox.checked = false;
  ctBox.dispatchEvent(new window.Event('change'));
  const setPatch = calls.find(c => c.api === 'setSettings');
  check('unchecking click-through persists { clickThrough: false }',
    !!setPatch && (setPatch.args[0] as { clickThrough?: boolean }).clickThrough === false,
    JSON.stringify(calls));

  // exclude areas wiring
  const ex = byId('opt-exclude-areas') as HTMLTextAreaElement;
  calls.length = 0;
  ex.value = '100 200 300 400';
  ex.dispatchEvent(new window.Event('change'));
  const exPatch = calls.find(c => c.api === 'setSettings');
  check('exclude areas persist verbatim',
    !!exPatch && (exPatch.args[0] as { excludeAreas?: string }).excludeAreas === '100 200 300 400',
    JSON.stringify(calls));

  // clear button (rendered inside mayhem section)
  const clearBtn = doc.getElementById('mayhem-clear');
  calls.length = 0;
  clearBtn?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise(r => setImmediate(r));
  check('clear button calls mayhemClear', calls.some(c => c.api === 'mayhemClear'));
} catch (e) {
  results.push({ name: 'harness threw mid-run', ok: false, detail: String(e) });
}

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  if (!r.ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} smoke checks passed`);
process.exit(failed ? 1 : 0);
