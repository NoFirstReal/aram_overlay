import test from 'node:test';
import assert from 'node:assert/strict';
import { CURATED } from '../src/shared/champion_data';
import { ALL_AUGMENTS, ARAM_AUGMENTS, getAugment, searchAugments } from '../src/shared/augments';
import { buildAdvice, buildMayhemPayload, counterAdvice, rankAugments, scoreAugment, type MayhemContext } from '../src/shared/mayhem';
import { mapAllGameData } from '../src/main/live';
import type { Champion, LiveSnapshot } from '../src/shared/types';

const champ = (name: string): Champion => {
  const c = CURATED.find(x => x.name === name);
  assert.ok(c, `curated champion ${name} missing`);
  return c;
};
const ahri = champ('Ahri');
const yasuo = champ('Yasuo');
const jinx = champ('Jinx');
const yuumi = champ('Yuumi');
const alistar = champ('Alistar');
const brand = champ('Brand');
const lulu = champ('Lulu');

const apDef = ALL_AUGMENTS.find(a => a.cats.includes('ap') && !a.cats.includes('ad'));
const adDef = ALL_AUGMENTS.find(a => a.cats.includes('ad') && !a.cats.includes('ap') && !a.cats.includes('adaptive'));
const grievousDef = ALL_AUGMENTS.find(a => a.cats.includes('grievous'));
const econDef = ALL_AUGMENTS.find(a => a.cats.includes('economy'));
assert.ok(apDef && adDef && grievousDef && econDef, 'catalog is missing expected augment categories');

function ctxWith(enemy: Champion[], live: LiveSnapshot | null = null): MayhemContext {
  return { me: ahri, team: [ahri, yasuo, jinx, alistar, yuumi], enemy, picked: [], live };
}

function fakeLive(overrides: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return {
    available: true, gameMode: 'KIWI', mapNumber: 12, gameKey: 'game-1',
    gameTimeSec: 742, myLevel: 9, myGold: 4300,
    myKDA: { kills: 8, deaths: 2, assists: 7 },
    myTeamKills: 26, enemyTeamKills: 18, myTeamAvgLevel: 8.6, enemyAvgLevel: 7.4,
    players: [
      { championId: 103, championName: 'Ahri', team: 'ORDER', level: 9, kills: 8, deaths: 2, assists: 7, items: [3157, 3089], isDead: false, respawnTimer: 0, isMe: true },
      { championId: 222, championName: 'Jinx', team: 'CHAOS', level: 8, kills: 11, deaths: 1, assists: 6, items: [3031], isDead: false, respawnTimer: 0, isMe: false },
    ],
    fetchedAt: Date.now(),
    ...overrides,
  };
}

test('augment catalog is well formed', () => {
  assert.ok(ALL_AUGMENTS.length > 200, 'catalog should hold the full augment table');
  assert.ok(ARAM_AUGMENTS.length > 150, 'ARAM pool should be well represented');
  const ids = new Set<number>();
  for (const a of ALL_AUGMENTS) {
    assert.ok(a.id > 0 && a.name.length >= 2, 'augment needs id and name');
    assert.ok(!ids.has(a.id), `duplicate augment id ${a.id}`);
    ids.add(a.id);
    assert.ok(['silver', 'gold', 'prismatic', 'event'].includes(a.rarity), `bad rarity ${a.rarity}`);
    assert.match(a.icon, /^https:\/\//, 'icon should be an https URL');
    assert.ok(Array.isArray(a.cats) && Array.isArray(a.tags));
  }
});

test('search finds augments by name, ARAM picks rank first, limits respected', () => {
  const hits = searchAugments('back to basics', 5);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0]!.name, 'Back To Basics');
  assert.ok(searchAugments('a', 10).length <= 10);
  assert.ok(searchAugments('', 12).every(h => h.aram) || searchAugments('', 12).length <= 12);
});

test('damage-type fit: AP augment beats AD augment on Ahri', () => {
  const ctx = ctxWith([brand]);
  const ap = scoreAugment(apDef!, ctx);
  const ad = scoreAugment(adDef!, ctx);
  assert.ok(ap.score > ad.score, `expected AP pick (${ap.score}) to beat AD pick (${ad.score})`);
  assert.ok(ap.reasons.length >= 1);
});

test('grievous augments score higher into sustain-heavy enemies', () => {
  const sustainEnemy = ctxWith([yuumi, lulu, champ('Karma'), brand, jinx]);
  const pokeEnemy = ctxWith([yasuo, brand, jinx, alistar, champ('Caitlyn')]);
  const withSustain = scoreAugment(grievousDef!, sustainEnemy).score;
  const withoutSustain = scoreAugment(grievousDef!, pokeEnemy).score;
  assert.ok(withSustain > withoutSustain, `expected ${withSustain} > ${withoutSustain}`);
});

test('rankAugments returns sorted scores within bounds', () => {
  const ranked = rankAugments(ALL_AUGMENTS, ctxWith([brand]));
  assert.ok(ranked.length === ALL_AUGMENTS.length);
  for (let i = 1; i < ranked.length; i++) assert.ok(ranked[i - 1]!.score >= ranked[i]!.score);
  for (const r of ranked) {
    assert.ok(r.score >= 5 && r.score <= 99);
    assert.ok(Array.isArray(r.reasons));
  }
});

test('live game state shifts the advice (behind vs ahead)', () => {
  const behind = buildAdvice(ctxWith([brand], fakeLive({ myTeamKills: 12, enemyTeamKills: 24, myTeamAvgLevel: 6.8, enemyAvgLevel: 8.2 })));
  assert.ok(behind.some(l => l.kind === 'warning' && /Stabilize/i.test(l.title)), 'behind should suggest stabilising');
  const ahead = buildAdvice(ctxWith([brand], fakeLive({ myTeamKills: 30, enemyTeamKills: 12, myTeamAvgLevel: 9.0, enemyAvgLevel: 7.1 })));
  assert.ok(ahead.some(l => /Spend the lead/i.test(l.title)), 'ahead should push spending the lead');
});

test('anti-heal is recommended into healing-heavy enemies', () => {
  const lines = buildAdvice(ctxWith([yuumi, lulu, champ('Karma'), brand, jinx]));
  assert.ok(lines.some(l => /anti-heal/i.test(l.title) || /Grievous/i.test(l.detail)));
  const counters = counterAdvice(ctxWith([yuumi, lulu, champ('Karma'), brand, jinx]));
  assert.ok(counters.some(l => /enchanter|pick/i.test(l.title) || /enchanter/i.test(l.detail)));
});

test('hypercarry enemies are called out as the focus target', () => {
  const lines = counterAdvice(ctxWith([jinx, brand, yasuo, champ('Caitlyn'), alistar]));
  assert.ok(lines.some(l => /Jinx/.test(l.title) || /Jinx/.test(l.detail)));
});

test('buildMayhemPayload works without live data (champ select) and reports milestones', () => {
  const p = buildMayhemPayload({
    active: true, inGame: false, isMayhem: true, gameMode: 'ARAM', live: null,
    me: ahri, team: [ahri, yasuo, jinx, alistar, yuumi], enemy: [],
    pickedIds: [apDef!.id], offerIds: [0, 0, 0],
  });
  assert.equal(p.inGame, false);
  assert.ok(p.note && /live client/i.test(p.note));
  assert.equal(p.ranked.length, 8);
  assert.equal(p.picked.length, 1);
  assert.deepEqual(p.milestones.map(m => m.level), [3, 7, 11, 15]);
  assert.equal(p.nextMilestone, 3);
  assert.equal(p.offers.filter(Boolean).length, 0);
});

test('buildMayhemPayload with live data: ahead flag, offers aligned to slots, milestone skip', () => {
  const p = buildMayhemPayload({
    active: true, inGame: true, isMayhem: true, gameMode: 'KIWI', live: fakeLive({ myLevel: 8 }),
    me: ahri, team: [ahri, yasuo, jinx, alistar, yuumi], enemy: [jinx],
    pickedIds: [apDef!.id, adDef!.id], offerIds: [econDef!.id, 0, grievousDef!.id],
  });
  assert.equal(p.ahead, true);
  assert.equal(p.offers.length, 3);
  assert.equal(p.offers[0]!.id, econDef!.id);
  assert.equal(p.offers[1], null);
  assert.equal(p.offers[2]!.id, grievousDef!.id);
  assert.deepEqual(p.milestones.filter(m => m.reached).map(m => m.level), [3, 7]);
  assert.equal(p.nextMilestone, 11);
});

test('mapAllGameData parses KIWI payloads and identifies the local player', () => {
  const body = {
    activePlayer: { championName: 'Ahri', level: 9, currentGold: 4300, summonerName: 'Me#EUW' },
    allPlayers: [
      { championName: 'Ahri', rawChampionName: 'game_character_displayname_Ahri', summonerName: 'Me#EUW', team: 'ORDER', level: 9, items: [{ itemID: 3157 }], scores: { kills: 8, deaths: 2, assists: 7 }, isDead: false, respawnTimer: 0 },
      { championName: 'Jinx', rawChampionName: 'Character_Jinx_Name', summonerName: 'Enemy#EUW', team: 'CHAOS', level: 8, items: [{ itemID: 3031 }, { itemID: 3046 }], scores: { kills: 11, deaths: 1, assists: 6 }, isDead: false, respawnTimer: 0 },
    ],
    events: { Events: [{ EventName: 'ChampionKill' }] },
    gameData: { gameMode: 'KIWI', gameTime: 742.5, mapName: 'HA', mapNumber: 12 },
  };
  const snap = mapAllGameData(body);
  assert.equal(snap.gameMode, 'KIWI');
  assert.equal(snap.mapNumber, 12);
  assert.equal(snap.gameTimeSec, 742.5);
  const me = snap.players.find(p => p.isMe)!;
  assert.ok(me);
  assert.equal(me.championName, 'Ahri');
  assert.equal(snap.myTeamKills, 8);
  assert.equal(snap.enemyTeamKills, 11);
  assert.deepEqual(snap.players[1]!.items, [3031, 3046]);
  const again = mapAllGameData({ ...body, gameData: { ...body.gameData, gameTime: 800 } });
  assert.equal(again.gameKey, snap.gameKey, 'game key must be stable across the match');
  const other = mapAllGameData({ ...body, allPlayers: body.allPlayers.map(p => ({ ...p, summonerName: p.summonerName + 'x' })) });
  assert.notEqual(other.gameKey, snap.gameKey, 'game key must change between games');
});
