import type { Champion, LiveSnapshot, Player, TeamState } from '../shared/types';
import { CURATED } from '../shared/champion_data';
import { ALL_AUGMENTS } from '../shared/augments';

/** Fake champion select so the overlay can be developed and tested without the League client running. */
export class DemoState {
  private seed = 7;
  private state: TeamState;

  constructor() { this.state = this.generate(); }

  get(): TeamState { return this.state; }
  shuffle(): TeamState { this.seed += 1; this.state = this.generate(); return this.state; }

  /** Mimic a bench swap for the local player. */
  benchSwap(championId: number) {
    const me = this.state.players.find(p => p.isLocal)!;
    const idx = this.state.bench.indexOf(championId);
    if (idx < 0) throw new Error('Champion is not on the bench');
    this.state.bench.splice(idx, 1, me.championId);
    me.championId = championId;
    this.state = { ...this.state };
  }

  /** Mimic an accepted trade. */
  trade(cellId: number) {
    const me = this.state.players.find(p => p.isLocal)!;
    const other = this.state.players.find(p => p.cellId === cellId);
    if (!other) throw new Error('No such player');
    [me.championId, other.championId] = [other.championId, me.championId];
    this.state = { ...this.state };
  }

  /** Fake ARAM Mayhem live state so the panel can be developed without a game. */
  getMayhemDemo(): { live: LiveSnapshot; team: Champion[]; enemy: Champion[]; picked: number[]; offers: number[] } {
    const ids = this.state.players.map(p => p.championId);
    const enemyIds = CURATED.map(c => c.id).filter(id => !ids.includes(id)).slice(0, 5);
    const byId = new Map(CURATED.map(c => [c.id, c]));
    const team = ids.map(id => byId.get(id)!).filter(Boolean);
    const enemy = enemyIds.map(id => byId.get(id)!).filter(Boolean);
    const mkPlayers = (champs: Champion[], side: string, me: boolean): LiveSnapshot['players'] =>
      champs.map((c, i) => ({
        championId: c.id, championName: c.name, team: side, level: 8 + (i % 3),
        kills: 3 + i * 2, deaths: 1 + (i % 4), assists: 5 + i, items: [3157 + i, 3102 + i],
        isDead: false, respawnTimer: 0, isMe: me && i === 0,
      }));
    const players = [...mkPlayers(team, 'ORDER', true), ...mkPlayers(enemy, 'CHAOS', false)];
    const live: LiveSnapshot = {
      available: true, gameMode: 'KIWI', mapNumber: 12, gameKey: 'demo-mayhem',
      gameTimeSec: 742, myLevel: 9, myGold: 4350,
      myKDA: { kills: 8, deaths: 2, assists: 7 },
      myTeamKills: 26, enemyTeamKills: 18, myTeamAvgLevel: 8.6, enemyAvgLevel: 7.4,
      players, fetchedAt: Date.now(),
    };
    const pick = (pred: (a: typeof ALL_AUGMENTS[number]) => boolean) => ALL_AUGMENTS.find(pred)?.id ?? 0;
    const picked = [
      pick(a => a.rarity === 'prismatic' && a.cats.includes('haste')),
      pick(a => a.rarity === 'gold' && a.cats.includes('as')),
      0,
      0,
    ].filter(Boolean);
    const offers = [
      pick(a => a.rarity === 'silver' && a.cats.includes('economy') && a.aram),
      pick(a => a.rarity === 'gold' && a.cats.includes('crit') && a.aram),
      pick(a => a.rarity === 'prismatic' && a.cats.includes('ap') && a.aram),
    ];
    return { live, team, enemy, picked, offers };
  }

  private generate(): TeamState {
    const rnd = mulberry32(this.seed);
    const pool = [...CURATED].sort(() => rnd() - 0.5).map(c => c.id);
    const take = () => pool.pop()!;
    const names = ['You', 'Duo buddy', 'Teammate 1', 'Teammate 2', 'Teammate 3'];
    const players: Player[] = names.map((name, i) => ({
      cellId: i, name, championId: take(), isLocal: i === 0, isParty: i <= 1, mastery: {},
    }));
    const bench = Array.from({ length: 6 }, take);
    // give the two party members mastery on some bench/team champions so comfort picks matter
    for (const p of players.filter(p => p.isParty)) {
      for (const id of [...bench, ...players.map(x => x.championId)]) if (rnd() < 0.4) p.mastery[id] = Math.floor(rnd() * 150_000);
      p.mastery[p.championId] = Math.floor(rnd() * 60_000);
    }
    for (const p of players) {
      p.form = {}; p.historyGames = 20; p.aramGames = 0;
      for (const id of [...bench, ...players.map(x => x.championId), ...pool.slice(0, 8)]) {
        if (rnd() < 0.35) continue;
        const games = 1 + Math.floor(rnd() * 4);
        const wins = Math.round(games * (0.3 + rnd() * 0.5));
        p.form[id] = { games, wins, kills: games * Math.floor(2 + rnd() * 10), deaths: games * Math.floor(2 + rnd() * 6), assists: games * Math.floor(5 + rnd() * 15) };
        p.aramGames += games;
      }
    }
    players[0].owned = [...bench.filter(() => rnd() < 0.85), ...players.map(p => p.championId)];
    return { phase: 'ChampSelect', isAram: true, players, bench, rerollsRemaining: 2, timerMs: 60_000, connected: false, source: 'demo', message: 'Demo data (League client not connected)' };
  }
}

function mulberry32(a: number) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
