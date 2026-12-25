export type DamageType = 'AD' | 'AP' | 'mixed';
export type RangeType = 'melee' | 'ranged';

/** Hand-curated composition traits, each 0..3. */
export interface ChampionTraits {
  cc: number;        // hard crowd control amount / reliability
  aoeCC: number;     // multi-target hard CC (teamfight)
  engage: number;    // ability to start a fight
  poke: number;      // long range harass
  frontline: number; // durability / tankiness
  sustain: number;   // team healing / shielding (self-sustain counts a little)
  burst: number;     // one-shot potential
  dps: number;       // sustained damage
  waveclear: number; // important in ARAM
  airborne: number;  // provides knock-ups / knock-backs / pulls (Yasuo R setup)
  aoeDmg: number;    // teamfight AoE damage
  dmg: DamageType;
  rng: RangeType;
  hypercarry: boolean; // scales hard with protection
  enchanter: boolean;  // buffs / protects an ally
  dive: boolean;       // reaches the backline (Orianna ball carrier, Galio/Taric R target)
  channelUlt: boolean; // channelled / stationary ultimate that wants lockdown (Katarina, Miss Fortune, Nunu...)
  allyUlt: boolean;    // ally-targeted follow-up ultimate (Galio, Taric, Shen, Kayle, Zilean)
}

export const NUMERIC_TRAITS = [
  'cc', 'aoeCC', 'engage', 'poke', 'frontline', 'sustain', 'burst', 'dps', 'waveclear', 'airborne', 'aoeDmg',
] as const;
export type NumericTrait = typeof NUMERIC_TRAITS[number];

export interface Champion {
  id: number;
  alias: string; // Data Dragon id, e.g. "MonkeyKing"
  name: string;
  traits: ChampionTraits;
  /** false when traits were derived from tags only (champion missing from the curated table) */
  curated: boolean;
}

/** Per-champion record from recent ARAM games. */
export interface ChampForm { games: number; wins: number; kills: number; deaths: number; assists: number }

export interface Player {
  cellId: number;
  name: string;
  championId: number;
  isLocal: boolean;
  /** true for me and the people in my pre-made party: the only people who will coordinate */
  isParty: boolean;
  puuid?: string;
  summonerId?: number;
  /** championId -> mastery points (empty when unknown) */
  mastery: Record<number, number>;
  /** owned champion ids; undefined = unknown */
  owned?: number[];
  /** championId -> recent ARAM record; undefined = history not available */
  form?: Record<number, ChampForm>;
  /** how many recent games were scanned and how many of them were ARAM */
  historyGames?: number;
  aramGames?: number;
}

export interface TeamState {
  phase: string;           // LCU gameflow phase: ChampSelect, Lobby, InProgress, None...
  isAram: boolean;
  players: Player[];       // my team, in cell order (up to 5)
  bench: number[];         // championIds currently on the shared bench
  rerollsRemaining: number;
  timerMs?: number;
  connected: boolean;
  source: 'lcu' | 'demo';
  message?: string;
}

export interface Weights {
  cc: number; aoeCC: number; engage: number; poke: number; frontline: number; sustain: number;
  burst: number; dps: number; waveclear: number; aoeDmg: number;
  dmgBalance: number;  // reward AD/AP mix
  rangeMix: number;    // reward 2-4 ranged
  rangedCount: number; // reward more ranged (poke comps)
  hasTank: number;     // reward having at least one real frontliner
  synergy: number;     // ultimate / kit combos
  mastery: number;     // comfort picks of party members
}

export interface Anchor { x: number; y: number } // fraction of the client area
export interface BadgeAnchors { benchFirst: Anchor; benchLast: Anchor; teamFirst: Anchor; teamLast: Anchor }
export interface BadgeSettings extends BadgeAnchors {
  enabled: boolean;
  scale: number; // badge size multiplier
  auto: boolean; // find the icons in a screenshot of the client at the start of every champion select
  calibratedBy: 'none' | 'auto' | 'manual';
  benchRef: number;              // benchFirst/benchLast describe a bench of this many champions
  benchAlign: 'left' | 'center'; // how the bench row grows with the number of champions
  layout: number;                // client layout the anchors describe; anchors from another layout are discarded
}
export interface Badge extends Anchor { text: string; kind: 'pos' | 'neg' | 'zero' | 'best' | 'hint' | 'self'; title?: string; align?: 'center' | 'left' }
export interface BadgeModel {
  badges: Badge[];
  calibrating: boolean;
  anchors: BadgeAnchors;
  slots: number;
  rows: number;
  scale: number;
  benchCount: number; // champions on the bench right now (calibration markers refer to them)
}

export interface Settings {
  profile: string;
  badges: BadgeSettings;
  weights: Weights;
  includeNonPartyTrades: boolean;
  assumePartyOwnsAll: boolean;
  /** lines "Name: Champ, Champ" used when mastery for a party member cannot be fetched */
  comfortOverrides: string;
  topPlans: number;
  opacity: number;
  compact: boolean;
  /** show the ARAM: Mayhem augment / build / counter panel */
  showMayhem: boolean;
  /** read augment offers/picks from the game screen instead of typing them by hand */
  autoMayhemScreen: boolean;
  /** click-through mode: mouse clicks pass through the overlay to the game (toggle with Ctrl+Shift+M) */
  clickThrough: boolean;
  /** extra screen areas (one per line: "x y w h" as fractions of the screen) excluded from augment reading, e.g. to ignore another overlay that draws augment icons */
  excludeAreas: string;
}

export interface SynergyHit {
  label: string;      // e.g. "Malphite R → Yasuo R"
  champions: number[];
  points: number;
}

export interface TeamScore {
  total: number;
  breakdown: Record<string, number>; // term -> weighted contribution
  synergies: SynergyHit[];
  aggregates: Record<NumericTrait, number>;
  warnings: string[];
}

export type PickSource = 'current' | 'bench' | 'trade' | 'ask';

export interface PickOption {
  championId: number;
  source: PickSource;
  fromCellId?: number;      // for trade/ask: who holds it now
  score: number;
  delta: number;            // vs. current team
  owned: boolean | undefined;
  masteryPoints: number;
  form?: ChampForm;         // my recent ARAM record on this champion
  partnerForm?: ChampForm;  // for trades: the partner's record on the champion they would receive (mine)
  synergies: SynergyHit[];
  tags: string[];           // short descriptors: "CC", "Poke", ...
}

export interface PlanStep {
  cellId: number;
  kind: 'bench' | 'trade';
  championId: number;        // what the player ends up with after this step
  withCellId?: number;       // trade partner
  needsAsk?: boolean;        // partner is not in the party
}

export interface Plan {
  assignment: number[];      // championId per player index
  score: TeamScore;
  delta: number;
  steps: PlanStep[];
  unverifiedOwnership: number[]; // cellIds whose ownership of the assigned champ is assumed
}

export interface GoalSuggestion {
  profile: string;
  label: string;
  fit: number;         // 0..10-ish: how well the reachable pool supports this goal
  bestDelta: number;   // improvement available under this goal vs the current picks
  highlights: string[]; // the terms that carry the fit, e.g. ["Poke", "Waveclear"]
}

export interface FormEntry { championId: number; comfort: number; mastery: number; form?: ChampForm }
export interface TeamFormEntry {
  cellId: number; name: string; isLocal: boolean; isParty: boolean;
  historyGames: number; aramGames: number; hasHistory: boolean;
  top: FormEntry[];
}

export interface Analysis {
  current: TeamScore;
  teamForm: TeamFormEntry[];
  myPicks: PickOption[];
  plans: Plan[];
  goalSuggestions: GoalSuggestion[]; // sorted best fit first
  effectiveProfile: string;          // profile actually used (resolved when profile is "auto")
  champions: Record<number, { name: string; alias: string; curated: boolean }>;
  computedAt: number;
}

/** One player as reported by the Live Client Data API (port 2999). */
export interface LivePlayerSnapshot {
  championId: number;           // resolved through the champion registry; 0 when unknown
  championName: string;         // raw championName from the API
  team: string;                 // ORDER / CHAOS (may be missing on some builds)
  level: number;
  kills: number;
  deaths: number;
  assists: number;
  items: number[];
  isDead: boolean;
  respawnTimer: number;
  isMe: boolean;
}

/** Snapshot of the running game from the Live Client Data API. Null when the game server has no data (loading screen / not in game / client closed). */
export interface LiveSnapshot {
  available: boolean;
  gameMode: string;             // e.g. ARAM, KIWI (ARAM: Mayhem), CLASSIC
  mapNumber: number;            // 12 = Howling Abyss
  gameKey: string;              // stable per game, used to reset per-game Mayhem state
  gameTimeSec: number;
  myLevel: number;
  myGold: number;
  myKDA: { kills: number; deaths: number; assists: number };
  myTeamKills: number;
  enemyTeamKills: number;
  myTeamAvgLevel: number;
  enemyAvgLevel: number;
  players: LivePlayerSnapshot[];
  fetchedAt: number;
}

export type AugmentRarity = 'silver' | 'gold' | 'prismatic' | 'event';

/** An augment definition from the bundled catalog, after scoring. */
export interface ScoredAugment {
  id: number;
  name: string;
  rarity: AugmentRarity;
  icon: string;
  aram: boolean;
  cats: string[];
  score: number;                // 0..99, higher is better for the current context
  reasons: string[];
}

export interface AdviceLine {
  title: string;                // short headline, e.g. "Anti-heal is urgent"
  detail: string;               // one sentence with the why
  kind: 'item' | 'counter' | 'warning' | 'info';
}

/** Everything the Mayhem panel needs; null outside ARAM / before the game exists. */
export interface MayhemPayload {
  active: boolean;              // false outside ARAM (panel hidden)
  inGame: boolean;              // live client data is flowing
  isMayhem: boolean;            // gameMode === KIWI
  gameMode: string;
  gameTimeSec: number;
  myLevel: number;
  myGold: number;
  myKDA: { kills: number; deaths: number; assists: number };
  myTeamKills: number;
  enemyTeamKills: number;
  ahead: boolean;
  behind: boolean;
  milestones: { level: number; reached: boolean }[];
  nextMilestone: number | null;
  picked: ScoredAugment[];
  offerIds: number[];           // augment ids per offer slot, 0 = empty slot (3 slots)
  offers: (ScoredAugment | null)[]; // one entry per slot; null = empty slot
  offersChosen: boolean;        // true when the player marked an offer pick (offers cleared / locked)
  ranked: ScoredAugment[];      // best picks overall for the current context
  build: AdviceLine[];
  counters: AdviceLine[];
  poolSize: number;
  note?: string;                // e.g. "Waiting for the live client…"
}

export interface UpdatePayload {
  state: TeamState;
  analysis: Analysis | null;
  settings: Settings;
  icons: Record<number, string>;
  lcuStatus: string;
  demo: boolean;
  /** true while showing the final champion select of a game that is already running (actions disabled) */
  frozen: boolean;
  calibrating: boolean;
  /** ARAM: Mayhem advisor (null outside ARAM) */
  mayhem: MayhemPayload | null;
  /** screen-reading state for Mayhem (for the UI chips) */
  augmentScreen: { status: string; note?: string } | null;
}
