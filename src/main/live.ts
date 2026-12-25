import https from 'node:https';
import type { LiveSnapshot, LivePlayerSnapshot } from '../shared/types';
import { log } from './log';

const LIVE_URL = 'https://127.0.0.1:2999/liveclientdata/allgamedata';
const FETCH_TIMEOUT_MS = 2500;
const RETRY_AFTER_FAIL_MS = 2500;
/** keep serving the last good answer briefly: the endpoint hiccups while the game saves/reconnects */
const STALE_OK_MS = 10000;

/**
 * Polls the Live Client Data API (read-only, no auth, self-signed cert) and maps it onto LiveSnapshot.
 * Returns null when the endpoint does not answer (loading screen, no game running, client closed).
 */
export class LiveClient {
  private last: LiveSnapshot | null = null;
  private lastGoodAt = 0;
  private retryAt = 0;
  private polling = false;

  async snapshot(): Promise<LiveSnapshot | null> {
    if (Date.now() < this.retryAt) return this.last;
    if (this.polling) return this.last;
    this.polling = true;
    try {
      const snap = await fetchAllGameData();
      this.last = snap;
      this.lastGoodAt = Date.now();
      this.retryAt = 0;
      return snap;
    } catch (e) {
      this.retryAt = Date.now() + RETRY_AFTER_FAIL_MS;
      if (this.last && Date.now() - this.lastGoodAt <= STALE_OK_MS) return this.last;
      this.last = null;
      log.debug(`live client: ${(e as Error).message}`);
      return null;
    } finally {
      this.polling = false;
    }
  }

  reset() {
    this.last = null;
    this.lastGoodAt = 0;
    this.retryAt = 0;
  }
}

interface RawPlayer {
  championName?: string;
  rawChampionName?: string;
  rawDisplayName?: string;
  summonerName?: string;
  riotId?: string;
  team?: string;
  level?: number;
  isDead?: boolean;
  isBot?: boolean;
  respawnTimer?: number;
  items?: { itemID?: number }[];
  scores?: { kills?: number; deaths?: number; assists?: number; creepScore?: number };
}

function getJson(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { rejectUnauthorized: false, timeout: FETCH_TIMEOUT_MS }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) return reject(new Error(`live client -> ${res.statusCode}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new Error('live client returned invalid JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

const cleanChampionName = (n: unknown) => String(n ?? '').replace(/^(game_character_displayname_|character_)/i, '').replace(/_name$/i, '');

/** Raw payload -> typed snapshot. Exported for unit tests. */
export function mapAllGameData(body: unknown): LiveSnapshot {
  const root = (body ?? {}) as {
    activePlayer?: { championName?: string; level?: number; currentGold?: number; summonerName?: string; riotId?: string };
    allPlayers?: RawPlayer[];
    gameData?: { gameMode?: string; gameTime?: number; mapName?: string; mapNumber?: number };
    events?: { Events?: { EventName?: string }[] };
  };
  const mode = String(root.gameData?.gameMode ?? '').toUpperCase();
  const mapNumber = Number(root.gameData?.mapNumber ?? 0);
  const gameTimeSec = Number(root.gameData?.gameTime ?? 0);
  const raw = Array.isArray(root.allPlayers) ? root.allPlayers : [];

  const players: LivePlayerSnapshot[] = raw.map(p => ({
    championId: 0, // resolved by the caller (needs the champion registry)
    championName: cleanChampionName(p.championName ?? p.rawChampionName ?? '') || 'Unknown',
    team: String(p.team ?? '').toUpperCase(),
    level: Number(p.level ?? 0),
    kills: Number(p.scores?.kills ?? 0),
    deaths: Number(p.scores?.deaths ?? 0),
    assists: Number(p.scores?.assists ?? 0),
    items: (Array.isArray(p.items) ? p.items : []).map(i => Number(i.itemID ?? 0)).filter(n => Number.isFinite(n) && n > 0),
    isDead: !!p.isDead,
    respawnTimer: Number(p.respawnTimer ?? 0),
    isMe: false,
  }));

  // identify the local player: by name when the API gives one, otherwise by champion+level match
  const meName = String(root.activePlayer?.summonerName ?? root.activePlayer?.riotId ?? '').toLowerCase();
  let meIdx = -1;
  if (meName) meIdx = raw.findIndex(p => String(p.summonerName ?? p.riotId ?? '').toLowerCase() === meName);
  if (meIdx < 0 && root.activePlayer?.championName) {
    const champ = String(root.activePlayer.championName).toLowerCase();
    const lvl = Number(root.activePlayer.level ?? -1);
    meIdx = players.findIndex(p => p.championName.toLowerCase() === champ && (lvl < 0 || p.level === lvl));
  }
  if (meIdx < 0 && players.length) meIdx = 0;
  if (meIdx >= 0) players[meIdx]!.isMe = true;

  const me = meIdx >= 0 ? players[meIdx] : undefined;
  const myTeam = me?.team;
  const teamsKnown = players.some(p => p.team);
  const teamOf = (p: LivePlayerSnapshot) => (p.team ? p.team === myTeam : p === me);
  const myTeamPlayers = myTeam ? players.filter(teamOf) : players.slice();
  const enemyPlayers = myTeam ? players.filter(p => !teamOf(p)) : [];
  const sumKills = (l: LivePlayerSnapshot[]) => l.reduce((s, p) => s + p.kills, 0);
  const avgLevel = (l: LivePlayerSnapshot[]) => (l.length ? l.reduce((s, p) => s + p.level, 0) / l.length : 0);
  const splitKnown = teamsKnown && !!myTeam;
  const myKills = sumKills(myTeamPlayers);
  const myAvgLevel = avgLevel(myTeamPlayers);
  // when the API does not split teams, mirror the numbers so ahead/behind heuristics stay neutral instead of lying
  const enemyKills = splitKnown ? sumKills(enemyPlayers) : myKills;
  const enemyAvgLevel = splitKnown ? avgLevel(enemyPlayers) : myAvgLevel;

  // per-game key: stable across the whole match, changes between matches
  const fingerprint = raw.map(p => `${String(p.team ?? '').toUpperCase()}:${String(p.rawChampionName ?? p.championName ?? '')}:${String(p.summonerName ?? p.riotId ?? '')}`).join('|');
  const gameKey = fingerprint || `empty:${mapNumber}:${mode}`;

  return {
    available: true,
    gameMode: mode,
    mapNumber,
    gameKey,
    gameTimeSec,
    myLevel: Number(root.activePlayer?.level ?? me?.level ?? 0),
    myGold: Number(root.activePlayer?.currentGold ?? 0),
    myKDA: { kills: me?.kills ?? 0, deaths: me?.deaths ?? 0, assists: me?.assists ?? 0 },
    myTeamKills: myKills,
    enemyTeamKills: enemyKills,
    myTeamAvgLevel: myAvgLevel,
    enemyAvgLevel,
    players,
    fetchedAt: Date.now(),
  };
}

async function fetchAllGameData(): Promise<LiveSnapshot> {
  const body = await getJson(LIVE_URL);
  return mapAllGameData(body);
}
