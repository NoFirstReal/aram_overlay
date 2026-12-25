import type { Champion, LiveSnapshot, ScoredAugment, AdviceLine, MayhemPayload, AugmentRarity } from './types';
import { ALL_AUGMENTS, MILESTONE_LEVELS, getAugment, type AugmentDef } from './augments';
import { computeTerms } from './scoring';

/** Inputs the advisor scores against. Either side can be missing (unknown draft / no live data). */
export interface MayhemContext {
  me?: Champion;
  /** my team, including me; enemy champions resolved for the running game */
  team: Champion[];
  enemy: Champion[];
  picked: AugmentDef[];
  live: LiveSnapshot | null;
}

const RARITY_BASE: Record<AugmentRarity, number> = { silver: 40, gold: 52, prismatic: 63, event: 60 };
const RARITY_ORDER: Record<AugmentRarity, number> = { silver: 1, gold: 2, event: 2.5, prismatic: 3 };

function augmentDamageProfile(def: AugmentDef): 'ap' | 'ad' | 'mixed' | 'adaptive' | 'none' {
  const ap = def.cats.includes('ap'), ad = def.cats.includes('ad');
  if (ap && ad) return 'mixed';
  if (ap) return 'ap';
  if (ad) return 'ad';
  if (def.cats.includes('adaptive')) return 'adaptive';
  return 'none';
}

function typeFit(def: AugmentDef, me?: Champion): { pts: number; reasons: string[] } {
  if (!me) return { pts: 0, reasons: [] };
  const prof = augmentDamageProfile(def);
  const mine = me.traits.dmg;
  if (prof === 'none') return { pts: 6, reasons: ['no damage-type requirement'] };
  if (prof === 'adaptive' || prof === 'mixed') return { pts: 15, reasons: ['scales with your damage'] };
  if (mine === 'mixed') return { pts: 13, reasons: ['fits your mixed damage profile'] };
  if (mine === 'AP' && prof === 'ap') return { pts: 18, reasons: ['AP champion — ability power pays off'] };
  if (mine === 'AD' && prof === 'ad') return { pts: 18, reasons: ['AD champion — attack damage pays off'] };
  return { pts: -16, reasons: [mine === 'AP' ? 'gives AD value, your kit is AP' : 'gives AP value, your kit is AD'] };
}

const has = (def: AugmentDef, ...cats: string[]) => cats.some(c => def.cats.includes(c));

function archetypeFit(def: AugmentDef, me?: Champion): { pts: number; reasons: string[] } {
  if (!me) return { pts: 0, reasons: [] };
  const t = me.traits;
  let pts = 0;
  const reasons: string[] = [];
  if (t.hypercarry) {
    if (has(def, 'as', 'crit', 'onhit')) { pts += 8; reasons.push('scales with your carry kit'); }
    else if (has(def, 'burst', 'execute')) { pts += 4; reasons.push('more one-shot windows'); }
  }
  if (t.dps >= 2) { if (has(def, 'as')) { pts += 5; reasons.push('attack speed feeds your sustained damage'); } if (has(def, 'onhit')) { pts += 4; reasons.push('on-hit damage is your damage'); } }
  if (t.burst >= 2) { if (has(def, 'burst')) { pts += 7; reasons.push('empowers your burst'); } if (has(def, 'execute')) { pts += 5; reasons.push('executes the weakened'); } }
  if (t.dive && has(def, 'mobility')) { pts += 4; reasons.push('reach the backline and get out'); }
  if (t.enchanter) {
    if (has(def, 'heal', 'shield')) { pts += 10; reasons.push('amplifies your support kit'); }
    if (has(def, 'haste')) { pts += 5; reasons.push('more casts per teamfight'); }
    if (has(def, 'support')) pts += 3;
  }
  if (t.frontline >= 2 || (t.cc >= 2 && t.aoeCC >= 1)) {
    if (has(def, 'hp', 'tanky')) { pts += 8; reasons.push('frontline scaling — you are the one standing there'); }
    if (has(def, 'armor', 'mr')) pts += 4;
    if (has(def, 'revive')) { pts += 6; reasons.push('extra revive for the frontline'); }
    if (has(def, 'cc')) { pts += 4; reasons.push('more lockdown for your engage'); }
  }
  if (t.aoeDmg >= 2 && has(def, 'aoe')) { pts += 6; reasons.push('AoE synergy with your ultimate'); }
  if (t.poke >= 2 && has(def, 'aoe', 'mobility')) pts += 3;
  if (t.sustain >= 2 && has(def, 'sustain', 'heal')) pts += 4;
  return { pts, reasons };
}

function teamFit(def: AugmentDef, team: Champion[], enemy: Champion[]): { pts: number; reasons: string[] } {
  let pts = 0;
  const reasons: string[] = [];
  if (team.length) {
    const t = computeTerms(team).aggregates;
    const myAvgFront = t.frontline / team.length;
    const teamLockdown = t.cc + t.aoeCC;
    if (has(def, 'hp', 'armor', 'mr', 'tanky') && myAvgFront < 0.9) { pts += 8; reasons.push('your team is missing a real frontline'); }
    if (has(def, 'cc') && teamLockdown <= 3) { pts += 6; reasons.push('your team needs more lockdown'); }
  }
  if (enemy.length) {
    const avg = (k: (c: Champion) => number) => enemy.reduce((s, e) => s + k(e), 0) / enemy.length;
    const adShare = enemy.reduce((s, e) => s + (e.traits.dmg === 'AD' ? 1 : e.traits.dmg === 'mixed' ? 0.5 : 0), 0) / enemy.length;
    const apShare = enemy.reduce((s, e) => s + (e.traits.dmg === 'AP' ? 1 : e.traits.dmg === 'mixed' ? 0.5 : 0), 0) / enemy.length;
    const enemySustain = enemy.reduce((s, e) => s + e.traits.sustain, 0);
    const enemyBurst = enemy.reduce((s, e) => s + e.traits.burst, 0);
    const enemyFront = avg(e => e.traits.frontline);
    if (has(def, 'grievous')) {
      if (enemySustain >= 5) { pts += 12; reasons.push('Grievous Wounds shreds their sustain-heavy team'); }
      else if (enemySustain >= 2.5) { pts += 8; reasons.push('anti-heal vs their healing'); }
    }
    if (has(def, 'armor') && adShare >= 0.6) { pts += 10; reasons.push('their lineup is AD-heavy'); }
    if (has(def, 'mr') && apShare >= 0.6) { pts += 10; reasons.push('their lineup is AP-heavy'); }
    if (has(def, 'shield', 'revive', 'heal', 'hp') && enemyBurst >= 8) { pts += 7; reasons.push('survives their burst'); }
    if (has(def, 'execute') && enemyFront >= 1.3) { pts += 6; reasons.push('execute shreds health-stacking frontlines'); }
    if (has(def, 'cc') && enemy.some(e => e.traits.hypercarry || e.traits.channelUlt)) { pts += 6; reasons.push('locks down their carry'); }
  }
  return { pts, reasons };
}

const SYNERGY_CLUSTERS = [
  ['as', 'crit', 'onhit'],
  ['ap', 'burst'],
  ['heal', 'shield', 'sustain'],
  ['hp', 'armor', 'mr', 'tanky'],
  ['mobility'],
  ['aoe', 'cc'],
];

function pickedFit(def: AugmentDef, picked: AugmentDef[]): { pts: number; reasons: string[] } {
  if (!picked.length) return { pts: 0, reasons: [] };
  let pts = 0;
  const reasons: string[] = [];
  for (const p of picked) {
    for (const cluster of SYNERGY_CLUSTERS) {
      if (cluster.some(c => def.cats.includes(c)) && cluster.some(c => p.cats.includes(c))) {
        pts += 7;
        if (reasons.length < 2) reasons.push(`scales with your ${p.name}`);
        break; // one cluster bonus per pair of augments
      }
    }
    if (def.cats.includes('haste') && has(p, 'ap', 'ad', 'onhit')) pts += 3;
  }
  return { pts: Math.min(21, pts), reasons };
}

function liveFit(def: AugmentDef, live: LiveSnapshot | null): { pts: number; reasons: string[] } {
  if (!live) return { pts: 0, reasons: [] };
  let pts = 0;
  const reasons: string[] = [];
  const behind = live.enemyTeamKills - live.myTeamKills >= 6 || live.enemyAvgLevel - live.myTeamAvgLevel >= 0.8;
  const ahead = live.myTeamKills - live.enemyTeamKills >= 6 || live.myTeamAvgLevel - live.enemyAvgLevel >= 0.8;
  const greedy = has(def, 'ap', 'ad', 'as', 'crit', 'onhit', 'burst', 'aoe');
  if (behind) {
    if (has(def, 'economy')) { pts += 10; reasons.push('gold and XP while you are behind'); }
    if (has(def, 'tanky', 'shield')) pts += 5;
    if (greedy && !has(def, 'economy')) pts -= 3;
  } else if (ahead) {
    if (greedy) { pts += 8; reasons.push('snowballs your lead'); }
    if (has(def, 'economy')) { pts -= 6; reasons.push('you are ahead — power, not econ'); }
  }
  if (live.myKDA.deaths >= 6 && /sacrifice|current health|percent of your max health/i.test(def.desc)) {
    pts -= 14;
    reasons.push('sacrifices too much health while you are feeding');
  }
  if (live.gameTimeSec >= 1500) { if (has(def, 'damage', 'ap', 'ad')) pts += 3; if (has(def, 'economy')) pts -= 6; }
  else if (live.gameTimeSec <= 180) { if (has(def, 'economy')) pts += 4; }
  return { pts, reasons };
}

function specialFit(def: AugmentDef): { pts: number; reasons: string[] } {
  let pts = 0;
  const reasons: string[] = [];
  if (def.cats.includes('quest')) { pts += 8; reasons.push('quest augments keep paying off in long ARAM fights'); }
  if (def.cats.includes('anvil')) { pts += 5; reasons.push('stat anvils are free stats for the late game'); }
  return { pts, reasons };
}

function clampScore(n: number): number { return Math.max(5, Math.min(99, Math.round(n))); }

export function scoreAugment(def: AugmentDef, ctx: MayhemContext): ScoredAugment {
  let pts = RARITY_BASE[def.rarity];
  const reasons: string[] = [];
  for (const part of [typeFit(def, ctx.me), archetypeFit(def, ctx.me), teamFit(def, ctx.team, ctx.enemy), pickedFit(def, ctx.picked), liveFit(def, ctx.live), specialFit(def)]) {
    pts += part.pts;
    for (const r of part.reasons) if (r && !reasons.includes(r)) reasons.push(r);
  }
  return { id: def.id, name: def.name, rarity: def.rarity, icon: def.icon, aram: def.aram, cats: def.cats, score: clampScore(pts), reasons: reasons.slice(0, 4) };
}

export function rankAugments(defs: AugmentDef[], ctx: MayhemContext): ScoredAugment[] {
  return defs
    .map(d => scoreAugment(d, ctx))
    .sort((a, b) => b.score - a.score || RARITY_ORDER[b.rarity] - RARITY_ORDER[a.rarity] || a.name.localeCompare(b.name));
}

const adShare = (list: Champion[]) => list.length ? list.reduce((s, e) => s + (e.traits.dmg === 'AD' ? 1 : e.traits.dmg === 'mixed' ? 0.5 : 0), 0) / list.length : 0.5;

const KAYN_ID = 141;

/**
 * Mayhem form advice for Kayn (id 141). Since 26.x the transformation bar is shared between both forms and
 * 500 progress unlocks it; *which* form unlocks is decided by which enemy champion type (melee vs ranged)
 * Kayn damaged more. So the actionable advice is not "what is good" but "which side heals with the game you
 * are actually having": the enemy ranged share, your augment lean, and whom to hit on purpose.
 */
function kaynFormAdvice(ctx: MayhemContext): AdviceLine[] {
  const me = ctx.me;
  if (!me || me.id !== KAYN_ID) return [];
  const enemies = ctx.enemy;
  if (!enemies.length) {
    return [{
      title: 'Kayn: the bar is shared — your damage share picks the form',
      detail: 'Damaging ranged champions steers toward Shadow Assassin, damaging melee toward Rhaast. Pick your form when it unlocks (and hit that type on purpose); the other unlocks 4 minutes later.',
      kind: 'info',
    }];
  }
  const ranged = enemies.filter(e => e.traits.rng === 'ranged').length;
  const melee = enemies.length - ranged;
  const sustain = ctx.picked.filter(p => p.cats.some(c => c === 'sustain' || c === 'heal' || c === 'shield' || c === 'hp' || c === 'tanky')).length;
  const burst = ctx.picked.filter(p => p.cats.some(c => c === 'burst' || c === 'execute' || c === 'crit' || c === 'as' || c === 'onhit')).length;
  let shadow = ranged - melee > 0 ? 2 : 0;
  let rhaast = melee - ranged > 0 ? 2 : 0;
  const reasons: string[] = [];
  if (ranged !== melee) reasons.push(`their lineup is ${ranged > melee ? `ranged-heavy (${ranged} of ${enemies.length})` : `melee-heavy (${melee} of ${enemies.length})`}`);
  else reasons.push(`their lineup is mixed (${ranged} ranged, ${melee} melee)`);
  if (burst > sustain) { shadow += 1; reasons.push(`your augments lean burst (${burst})`); }
  else if (sustain > burst) { rhaast += 1; reasons.push(`your augments lean tanky/sustain (${sustain})`); }
  const nearEven = Math.abs(shadow - rhaast) <= 1;
  if (!nearEven && shadow > rhaast) {
    return [{
      title: 'Kayn form: Shadow Assassin looks better',
      detail: `${reasons.join('; ')}. Keep hitting their ranged champions so the shared bar fills on the shadow side — mobility + backline burst, but respect their lockdown: you are the squishiest thing on the map.`,
      kind: 'info',
    }];
  }
  if (!nearEven) {
    return [{
      title: 'Kayn form: Rhaast looks better',
      detail: `${reasons.join('; ')}. Keep hitting their melee champions so the shared bar fills on the Rhaast side — max-health damage and the W knock-up shred frontlines, and your R heals you for a chunk of their missing health. Synergises with HP/heal augments.`,
      kind: 'info',
    }];
  }
  return [{
    title: 'Kayn form: toss-up — your hits decide it',
    detail: `${reasons.join('; ')}. With a mixed picture, steer deliberately: decide which form you want now, then hit only that champion type until the bar fills. ${ranged >= melee ? 'Their ranged carry is the higher-value shadow target; their melee frontline feeds Rhaast.' : 'Their melee frontline feeds Rhaast; their ranged backline feeds Shadow Assassin.'}`,
    kind: 'info',
  }];
}

/** Item and strategy advice driven by the augments actually picked plus the enemy lineup. */
export function buildAdvice(ctx: MayhemContext): AdviceLine[] {
  const lines: AdviceLine[] = [...kaynFormAdvice(ctx)];
  const me = ctx.me;
  const pickedCats = new Set(ctx.picked.flatMap(p => p.cats));
  const isAp = me?.traits.dmg === 'AP';
  const isAd = me?.traits.dmg === 'AD';
  const enchanter = !!me?.traits.enchanter || pickedCats.has('heal') && pickedCats.has('shield');
  const tank = (me?.traits.frontline ?? 0) >= 2;
  const behind = ctx.live ? ctx.live.enemyTeamKills - ctx.live.myTeamKills >= 6 || ctx.live.enemyAvgLevel - ctx.live.myTeamAvgLevel >= 0.8 : false;
  const ahead = ctx.live ? ctx.live.myTeamKills - ctx.live.enemyTeamKills >= 6 || ctx.live.myTeamAvgLevel - ctx.live.enemyAvgLevel >= 0.8 : false;

  if (isAd && (pickedCats.has('crit') || pickedCats.has('as'))) {
    lines.push({ title: pickedCats.has('crit') ? 'Crit core' : 'Attack-speed core', detail: 'Infinity Edge → The Collector, or Wit\'s End / Blade of the Ruined King: your crit/attack-speed augments turn every stat point into real damage.', kind: 'item' });
  } else if (isAd) {
    lines.push({ title: 'AD core', detail: 'Essence Reaver or Sundered Sky into The Collector: AD augments scale best on durable, every-attack champions.', kind: 'item' });
  }
  if (isAp && pickedCats.has('haste')) {
    lines.push({ title: 'Cooldown caster build', detail: 'Luden\'s Companion → Horizon Focus: your cooldown augments and AP all compound on one item line.', kind: 'item' });
  } else if (isAp) {
    lines.push({ title: 'AP core', detail: 'Luden\'s Companion → Rabadon\'s Deathcap: one AP spike beats three small purchases.', kind: 'item' });
  }
  if (enchanter) {
    lines.push({ title: 'Enchanter core', detail: 'Moonstone Renewer → Redemption / Staff of Flowing Water: your heal/shield augments do double duty for the whole team.', kind: 'item' });
  } else if (tank && (pickedCats.has('hp') || pickedCats.has('tanky'))) {
    lines.push({ title: 'Tank core', detail: 'Sunfire Aegis → Heartsteel: bonus-health augments duplicate their own value here.', kind: 'item' });
  } else if (tank) {
    lines.push({ title: 'Tank core', detail: 'Sunfire Aegis → Thornmail / Spirit Visage depending on their damage type.', kind: 'item' });
  }
  if (isAp && pickedCats.has('heal')) {
    lines.push({ title: 'Sustain AP', detail: 'Riftmaker or Spirit Visage: your omnivamp/heal augments scale with ability power.', kind: 'item' });
  }

  if (ctx.enemy.length) {
    const enemySustain = ctx.enemy.reduce((s, e) => s + e.traits.sustain, 0);
    const ad = adShare(ctx.enemy);
    if (enemySustain >= 4) lines.push({ title: 'Anti-heal is mandatory', detail: 'Grievous Wounds on your weapon: Mortal Reminder, Executioner\'s or Bramble/Chempunk — their sustain team loses its edge.', kind: 'item' });
    if (ad >= 0.6) lines.push({ title: 'Armor first', detail: 'Plated Steelcaps into Frozen Heart or Thornmail — most of their damage is physical.', kind: 'item' });
    else if (ad <= 0.4) lines.push({ title: 'Magic resist first', detail: 'Mercury\'s Treads into Banshee\'s Veil or Maw of Malmortius — most of their damage is magical.', kind: 'item' });
  }
  if (behind) lines.push({ title: 'Stabilize, then scale', detail: 'You are behind: finish cheap completed items and keep yourself alive — don\'t save for a luxury purchase.', kind: 'warning' });
  else if (ahead) lines.push({ title: 'Spend the lead', detail: 'You are ahead: finish items, don\'t hold gold, and end the game before they scale.', kind: 'info' });
  return lines.slice(0, 5);
}

/** Threat assessment of the enemy lineup: who to punish and how to play the fight. */
export function counterAdvice(ctx: MayhemContext, enemyPlayers?: { championId: number; kills: number; deaths: number; assists: number; level: number }[]): AdviceLine[] {
  const lines: AdviceLine[] = [];
  const enemy = ctx.enemy;
  if (enemy.length) {
    const carries = enemy.filter(e => e.traits.hypercarry);
    if (carries.length) lines.push({ title: `Shut down ${carries.map(c => c.name).join(', ')}`, detail: 'Their late-game win condition: burst and focus them instead of hitting the frontline.', kind: 'counter' });
    const enchanters = enemy.filter(e => e.traits.enchanter);
    if (enchanters.length) lines.push({ title: `Kill the enchanter first`, detail: `${enchanters.map(e => e.name).join(', ')} keeps their carry alive — focus them in every fight.`, kind: 'counter' });
    const cc = enemy.reduce((s, e) => s + e.traits.cc + e.traits.aoeCC, 0);
    if (cc >= 6) lines.push({ title: 'Do not stack in their engage', detail: 'Their lineup chains crowd control — spread out, hold your spells, fight around their knock-up.', kind: 'counter' });
    const enemySustain = enemy.reduce((s, e) => s + e.traits.sustain, 0);
    if (enemySustain >= 4) lines.push({ title: 'Play for the pick', detail: 'They out-sustain you in 5v5s — catch someone out of position instead of taking the straight fight.', kind: 'warning' });
  }
  if (enemyPlayers?.length) {
    let fed = enemyPlayers[0]!;
    let best = -Infinity;
    for (const p of enemyPlayers) {
      const rating = p.kills * 2 + p.assists * 0.7 - p.deaths + p.level * 0.6;
      if (rating > best) { best = rating; fed = p; }
    }
    const name = enemy.find(e => e.id === fed.championId)?.name ?? 'the fed enemy';
    if (fed.kills >= 6 || (fed.kills + fed.assists) / Math.max(1, fed.deaths) >= 3) {
      lines.push({ title: `${name} is winning their game`, detail: `K/D/A ${fed.kills}/${fed.deaths}/${fed.assists} — mute them in every fight, trade 1 for 1 at worst.`, kind: 'counter' });
    }
  }
  if (ctx.team.length) {
    const t = computeTerms(ctx.team).aggregates;
    if (t.cc + t.aoeCC <= 2.5) lines.push({ title: 'You have no lockdown to speak of', detail: 'No CC means no picks and no setups — play grouped, fight for your carries, don\'t chase.', kind: 'warning' });
  }
  if (ctx.live) {
    const behind = ctx.live.enemyTeamKills - ctx.live.myTeamKills >= 6 || ctx.live.enemyAvgLevel - ctx.live.myTeamAvgLevel >= 0.8;
    const ahead = ctx.live.myTeamKills - ctx.live.enemyTeamKills >= 6 || ctx.live.myTeamAvgLevel - ctx.live.enemyAvgLevel >= 0.8;
    if (behind) lines.push({ title: 'Comeback plan', detail: 'Concede nothing for free, group up, and fight around your turrets — one good 5v5 outscales a deficit.', kind: 'warning' });
    else if (ahead) lines.push({ title: 'Force the issue', detail: 'You are ahead — group, walk down the map, and force fights while they are scared.', kind: 'counter' });
  }
  return lines.slice(0, 5);
}

export const MILESTONES: readonly number[] = MILESTONE_LEVELS;

export function buildMayhemPayload(args: {
  active: boolean;
  inGame: boolean;
  isMayhem: boolean;
  gameMode: string;
  live: LiveSnapshot | null;
  me?: Champion;
  team: Champion[];
  enemy: Champion[];
  pickedIds: number[];
  offerIds: number[];
}): MayhemPayload {
  const { live } = args;
  const isMayhem = args.isMayhem;
  // the game-data registry mixes Arena- and Mayhem-grantable cards; we show the full table so an offer never
  // goes missing. The `aram` flag on each scored augment still marks Mayhem-exclusive cards for the UI.
  const pool = ALL_AUGMENTS;
  const picked = args.pickedIds.map(id => getAugment(id)).filter((a): a is AugmentDef => !!a);
  const ctx: MayhemContext = { me: args.me, team: args.team, enemy: args.enemy, picked, live };
  const ranked = rankAugments(pool, ctx).slice(0, 8);
  const artDisclosure = (s: ScoredAugment, d: AugmentDef): ScoredAugment => {
    if (!d.artIds?.length) return s;
    const names = [...new Set([d.name, ...d.artIds.map(id => getAugment(id)?.name).filter((n): n is string => !!n)])];
    return {
      ...s,
      name: names.join(' / '),
      reasons: [...s.reasons, `card art is shared by ${names.length} augments — the card text decides which one`].slice(0, 4),
    };
  };
  const withArtDisclosure = artDisclosure;
  const pickedScored = picked.map(d => withArtDisclosure(scoreAugment(d, ctx), d));
  const offerDefs = args.offerIds.map(id => (id > 0 ? getAugment(id) : undefined));
  const offers = offerDefs.map(d => (d ? withArtDisclosure(scoreAugment(d, ctx), d) : null));
  const milestones = MILESTONE_LEVELS.map(l => ({ level: l, reached: (live?.myLevel ?? 1) >= l }));
  const nextMilestone = MILESTONE_LEVELS.find(l => (live?.myLevel ?? 1) < l) ?? null;
  const ahead = !!live && (live.myTeamKills - live.enemyTeamKills >= 6 || live.myTeamAvgLevel - live.enemyAvgLevel >= 0.8);
  const behind = !!live && (live.enemyTeamKills - live.myTeamKills >= 6 || live.enemyAvgLevel - live.myTeamAvgLevel >= 0.8);
  const enemyPlayers = live ? live.players.filter(p => !p.isMe && ctx.enemy.some(e => e.id === p.championId)).map(p => ({ championId: p.championId, kills: p.kills, deaths: p.deaths, assists: p.assists, level: p.level })) : undefined;

  return {
    active: args.active,
    inGame: args.inGame,
    isMayhem,
    gameMode: args.gameMode,
    gameTimeSec: live?.gameTimeSec ?? 0,
    myLevel: live?.myLevel ?? 0,
    myGold: live?.myGold ?? 0,
    myKDA: live?.myKDA ?? { kills: 0, deaths: 0, assists: 0 },
    myTeamKills: live?.myTeamKills ?? 0,
    enemyTeamKills: live?.enemyTeamKills ?? 0,
    ahead, behind,
    milestones,
    nextMilestone,
    picked: pickedScored,
    offerIds: args.offerIds,
    offers,
    offersChosen: false,
    ranked,
    build: buildAdvice(ctx),
    counters: counterAdvice(ctx, enemyPlayers),
    poolSize: pool.length,
    note: args.inGame ? undefined : 'Waiting for the live client data (loads a few seconds after the match starts). Ranked picks already use your draft.',
  };
}
