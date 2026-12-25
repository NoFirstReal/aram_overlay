import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExcludeAreas, toFractionRects } from '../src/shared/exclude';
import { ABILITY_AUGMENTS, ALL_AUGMENTS, getAugment, offerArtGroups } from '../src/shared/augments';
import { buildMayhemPayload, type MayhemContext } from '../src/shared/mayhem';
import { AugmentClassifier } from '../src/shared/augment_classify';
import { CURATED } from '../src/shared/champion_data';
import type { Champion } from '../src/shared/types';

test('parseExcludeAreas: one rect per line, pixels, comments and junk tolerated', () => {
  const parsed = parseExcludeAreas('1712 96 207 984\n\n# third-party tier icons\n100, 200, 300, 400\n999 garbage line\n0 0 -5 10\n');
  assert.deepEqual(parsed, [
    { x: 1712, y: 96, width: 207, height: 984 },
    { x: 100, y: 200, width: 300, height: 400 },
  ]);
  assert.deepEqual(parseExcludeAreas(''), []);
  assert.deepEqual(parseExcludeAreas(undefined), []);
  assert.deepEqual(parseExcludeAreas('1 2 3'), [], 'incomplete rows are dropped');
});

test('toFractionRects converts pixels to 0..1 screen fractions', () => {
  const out = toFractionRects([{ x: 960, y: 540, width: 480, height: 270 }], 1920, 1080);
  assert.deepEqual(out, [{ fx: 0.5, fy: 0.5, fw: 0.25, fh: 0.25 }]);
  const clamped = toFractionRects([{ x: 1900, y: 1000, width: 400, height: 400 }], 1920, 1080);
  assert.equal(clamped[0]!.fx, 1900 / 1920);
  assert.equal(clamped[0]!.fw, 1 / 1 * (400 / 1920));
  assert.ok(clamped[0]!.fh <= 1);
  assert.deepEqual(toFractionRects([], 0, 0), []);
});

test('ability augments exist in the shared catalog with stable ids', () => {
  for (const id of [900001, 900002, 900003, 900004]) {
    const def = getAugment(id);
    assert.ok(def, `ability augment ${id} missing from catalog`);
    assert.match(def.name, /Ability augment/);
  }
  assert.equal(ALL_AUGMENTS.length, new Set(ALL_AUGMENTS.map(a => a.id)).size, 'catalog ids must be unique');
});

test('every large-art group keeps a deterministic representative (lowest id)', () => {
  for (const g of offerArtGroups()) {
    const ids = g.members.map(m => m.id);
    assert.equal(g.rep.id, Math.min(...ids), 'representative must be the lowest id in the group');
    for (const m of g.members) {
      if (g.members.length > 1) assert.ok((m.artIds ?? []).length >= 1, `shared-art augment ${m.id} must list its siblings`);
    }
  }
});

test('shared art discloses siblings in the rendered offer', () => {
  // 2099 (Rite of Ascension) and 1325 (Glass Cannon) ship byte-identical large art in the game data
  const rita = getAugment(2099);
  assert.ok(rita, 'Rite of Ascension (2099) must be in the catalog');
  assert.ok((rita.artIds ?? []).includes(1325), 'Rite of Ascension must list Glass Cannon as same-art sibling');
  const kayn = CURATED.find(c => c.id === 141);
  assert.ok(kayn, 'Kayn (id 141) must be curated');
  const payload = buildMayhemPayload({
    active: true, inGame: true, isMayhem: true, gameMode: 'KIWI', live: null,
    me: kayn, team: [kayn], enemy: [CURATED.find(c => c.name === 'Ahri')!],
    pickedIds: [], offerIds: [2099],
  });
  const offer = payload.offers[0]!;
  assert.ok(offer.name.includes('Rite of Ascension') && offer.name.includes('Glass Cannon'), `shared-art offer should name both, got: ${offer.name}`);
});

test('Kayn form advice steers Shadow Assassin vs ranged-heavy teams, Rhaast vs melee teams', () => {
  const kayn = CURATED.find(c => c.id === 141)!;
  const byName = (n: string): Champion => CURATED.find(c => c.name === n)!;
  const rangedTeam = ['Ahri', 'Jinx', 'Lulu', 'Brand', 'Yuumi'].map(byName);
  const meleeTeam = ['Yasuo', 'Alistar'].map(byName); // only curated melee champs we have loaded cheaply; enough signal (melee > ranged)
  const base = { me: kayn, team: [kayn], pickedIds: [] as number[], offerIds: [] as number[] };
  const vsRanged = buildMayhemPayload({ active: true, inGame: true, isMayhem: true, gameMode: 'KIWI', live: null, ...base, enemy: rangedTeam });
  const vsMelee = buildMayhemPayload({ active: true, inGame: true, isMayhem: true, gameMode: 'KIWI', live: null, ...base, enemy: meleeTeam });
  const saLine = vsRanged.build.find(l => /Shadow Assassin/.test(l.title));
  const rhLine = vsMelee.build.find(l => /Rhaast/.test(l.title));
  assert.ok(saLine, `expected a Shadow Assassin line vs ranged-heavy team, got: ${vsRanged.build.map(l => l.title).join(' | ')}`);
  assert.ok(rhLine, `expected a Rhaast line vs melee-heavy team, got: ${vsMelee.build.map(l => l.title).join(' | ')}`);
});

test('classifier prefers the higher-scoring match at one card location (cross-key suppression)', () => {
  const w = 1280, h = 420;
  const matches = [
    { key: '2099', x: 640, y: 200, size: 66, score: 0.71 }, // Rite of Ascension art (byte-identical to Glass Cannon)
    { key: '1325', x: 641, y: 201, size: 66, score: 0.70 }, // Glass Cannon art
    { key: '1392', x: 400, y: 200, size: 66, score: 0.90 },
    { key: ABILITY_AUGMENTS[1]!.id.toString(), x: 880, y: 200, size: 20, score: 0.92 }, // ability augment on W
  ];
  const res = new AugmentClassifier().classify(matches, w, h);
  assert.deepEqual(res.offers, [1392, 2099, ABILITY_AUGMENTS[1]!.id], 'exactly one id per card, left to right');
});

test('ability augment icons never count as picked HUD augments', () => {
  const w = 1280, h = 420;
  const matches = [
    { key: ABILITY_AUGMENTS[1]!.id.toString(), x: 100, y: 20, size: 18, score: 0.9 }, // ability icon visible high up (HUD-like)
  ];
  const c = new AugmentClassifier();
  for (let i = 0; i < 5; i++) {
    const out = c.classify(matches, w, h, [], 0.65, { picksFresh: true });
    assert.deepEqual(out.pickedAdded, [], 'ability icons must not be confirmed as picks');
  }
});
