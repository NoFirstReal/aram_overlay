#!/usr/bin/env node
/**
 * Builds the bundled augment catalog used by the Mayhem advisor.
 *
 * Sources (all read-only, fetched at build/refresh time, never at game time):
 *   - https://github.com/communitydragon/docs — CommunityDragon mirror of Riot's game data
 *   - cherry-augments.json       — the KIWI (ARAM: Mayhem) augment pool: all 600 eligible augments,
 *                                  names, rarities, filter tags, icons (this is the source of truth)
 *   - cdragon/arena/en_us.json   — Arena table; used only to enrich shared augments with descriptions/values
 *
 * Output: src/shared/data/augments.generated.ts (committed to the repo so the app works offline).
 *
 * Usage:  node scripts/fetch_augments.mjs
 * Re-run after every patch that touches augments.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ARENA_URL = process.env.AUGMENTS_ARENA_URL ?? 'https://raw.communitydragon.org/latest/cdragon/arena/en_us.json';
const CHERRY_URL = process.env.AUGMENTS_CHERRY_URL ?? 'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/cherry-augments.json';
const ICON_BASE = 'https://raw.communitydragon.org/latest/game/';
const OUT = path.resolve('src/shared/data/augments.generated.ts');

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'aram-overlay-augments/1.0' } });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

const RARITY_BY_INDEX = ['silver', 'gold', 'prismatic', 'event', 'event'];
const RARITY_BY_CODE = { kSilver: 'silver', kGold: 'gold', kPrismatic: 'prismatic', kEventChoice: 'event' };
const norm = s => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const stripHtml = s => (s ?? '')
  .replace(/<br\s*\/?>/gi, ' ')
  .replace(/<[^>]+>/g, '')
  .replace(/@\w+(\*[^@]*)?@/g, 'X')     // Riot value placeholders
  .replace(/%i:(\w+)%/g, '$1')          // inline icon refs
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ')
  .trim();

/** Heuristic category tags derived from the raw data. Used by the scoring engine; when in doubt we add */
const cat = new Set();
const hasKey = (dv, keys) => keys.some(k => dv && Object.prototype.hasOwnProperty.call(dv, k));
function classify(raw) {
  const cats = new Set();
  const desc = `${raw.desc ?? ''} ${raw.tooltip ?? ''}`;
  const dv = raw.dataValues ?? {};
  const tags = raw.tags ?? [];
  const d = desc.toLowerCase();
  const push = (...cs) => cs.forEach(c => cats.add(c));
  const anyKey = keys => hasKey(dv, keys);
  const anyRe = re => re.test(d);

  if (anyKey(['APRatio', 'APAmp', 'AP']) || anyRe(/ability power/)) push('ap');
  if (anyKey(['BonusADRatio', 'ADRatio', 'ADAmp', 'BADRatio']) || anyRe(/attack damage/)) push('ad');
  if (anyKey(['AdaptiveForce', 'AdaptiveForceAmp']) || anyRe(/adaptive force/)) push('adaptive');
  if (anyKey(['AttackSpeed']) || anyRe(/attack speed/)) push('as');
  if (anyKey(['CritChance', 'CritDamage']) || anyRe(/crit/)) push('crit');
  if (anyRe(/on-?hit/)) push('onhit');
  if (anyKey(['Haste', 'AbilityHaste', 'ItemHaste', 'TooltipCDR']) || anyRe(/haste/) || anyRe(/ability haste/) || anyRe(/cooldown/)) push('haste');
  if (anyRe(/\bburst\b|\bnuke\b|one.?shot/)) push('burst');
  if (anyKey(['ExplosionRadius', 'Radius']) || anyRe(/nearby enemies|enemies around|around you|all enemies|area( of effect)?|splash|explod|wave of/)) push('aoe');
  if (anyKey(['HealPercentage', 'HealingAmp', 'HealthRestorePercent', 'Omnivamp', 'HealPotential']) || anyRe(/\bheal\b|omnivamp|restore .* health/)) push('heal');
  if (anyKey(['ShieldDuration']) || anyRe(/shield/)) push('shield');
  if (anyKey(['RevivesToGain']) || anyRe(/revive/)) push('revive');
  if (anyRe(/grevious wounds|grievous wounds/i) || norm(desc).includes('greviouswounds')) push('grievous');
  if (anyKey(['SlowAmount', 'SlowDuration', 'CurseCounter']) || anyRe(/slow|stun|root|immobil|knock|charm|fear|taunt|sleep|silence|blind|polymorph/)) push('cc');
  if (anyKey(['MaxHealthDamage', 'HealthAmp', 'HealthScalar', 'PercentMaxHPDamage', 'BonusHealth']) || anyRe(/max health|bonus health/)) push('hp');
  if (anyRe(/\barmor\b/)) push('armor');
  if (anyRe(/magic resist/)) push('mr');
  if (anyRe(/tenacity/)) push('tenacity');
  if (anyKey(['MoveSpeed', 'MSBoost', 'MovementSpeed', 'MSDuration', 'MoveSpeedAmp']) || anyRe(/movement speed|move speed/)) push('mobility');
  if (anyKey(['GoldToGrant']) || anyRe(/\bgold\b|experience|\bXP\b/)) push('economy');
  if (anyRe(/summoner spell/)) push('summoner');
  if (anyKey(['AnvilType', 'AnvilsGranted', 'AmountOfStatAnvils', 'PercentStatAmp']) || tags.includes('kStatAnvil')) push('anvil');
  if (tags.includes('kQuest') || tags.includes('kQuestline') || anyRe(/quest/)) push('quest');
  if (anyRe(/\bpet\b|creature|poro|boom bot|tibbers/)) push('pets');
  if (anyRe(/execute/)) push('execute');
  if (anyRe(/item/)) push('items');
  if (anyRe(/attack(ing|s)?\b/)) push('attacking');
  if (anyRe(/attack\b/) || Object.keys(dv).some(k => /damage/i.test(k)) || anyRe(/\bdamage\b/)) push('damage');
  // synthesized groupings
  if (cats.has('heal') || cats.has('shield') || cats.has('revive')) push('sustain');
  if (cats.has('hp') || cats.has('armor') || cats.has('mr') || cats.has('shield') || cats.has('revive')) push('tanky');
  if (tags.includes('kDamage')) push('damage');
  if (tags.includes('kAlly')) push('support');
  if (tags.includes('kGeneral')) push('general');
  return [...cats];
}

function cherryIcon(p) {
  if (!p) return '';
  const rel = String(p).replace(/^\/lol-game-data\/assets\//, '').replace(/^ASSETS\//, 'assets/');
  return ICON_BASE + rel.toLowerCase();
}

const arena = await getJson(ARENA_URL);
const arenaList = Array.isArray(arena) ? arena : (arena.augments ?? Object.values(arena));
const cherry = await getJson(CHERRY_URL);
const cherryList = Array.isArray(cherry) ? cherry : Object.values(cherry);

// The KIWI (ARAM: Mayhem) pool: every augment that can appear in Mayhem. Arena is only used to enrich shared
// augments with descriptions/values; the arena list alone misses Mayhem-only augments (Holy Snowball and the
// other KIWI exclusives live here), and a plain arena∩kiwi intersection would drop them.
const arenaByName = new Map();
for (const a of arenaList) {
  const key = norm(a.name);
  if (key && !arenaByName.has(key)) arenaByName.set(key, a);
}
const arenaRarity = a => RARITY_BY_INDEX[a?.rarity] ?? 'silver';
const kiwi = cherryList.filter(x => x && (x.id ?? 0) > 0);

const out = [];
const seen = new Set();
for (const c of kiwi) {
  const name = c.nameTRA || c.simpleNameTRA || c.augmentNameId;
  if (!name || !name.trim()) continue;
  const key = norm(name);
  const a = arenaByName.get(key) ?? arenaByName.get(norm((c.augmentNameId ?? '').replace(/^(ARAM_|GoH_)/, '')));
  const tags = c.augmentDisplayTags ?? a?.tags ?? [];
  const rarity = RARITY_BY_CODE[c.rarity] ?? (a ? arenaRarity(a) : 'silver');
  const iconPath = a?.iconSmall && a.iconSmall.startsWith('assets/') ? ICON_BASE + a.iconSmall : cherryIcon(c.augmentSmallIconPath);
  const desc = stripHtml(a?.desc || a?.tooltip || '') ||
    (tags.includes('kQuest') || tags.includes('kQuestline') ? 'ARAM: Mayhem quest augment.' : 'ARAM: Mayhem exclusive augment.');
  const entry = {
    id: c.id,
    apiName: c.augmentNameId,
    name,
    rarity,
    tags,
    cats: a ? classify({ ...a, tags }) : classify({ desc: '', tooltip: '', dataValues: {}, tags }),
    desc,
    icon: iconPath || cherryIcon(c.augmentSmallIconPath),
    /** full-color framed emblem used on offer cards; matched by the offer scanner (falls back to the small icon when absent) */
    iconLarge: cherryIcon(c.augmentLargeIconPath) || iconPath || cherryIcon(c.augmentSmallIconPath),
    aram: true,
    data: Object.fromEntries(Object.entries(a?.dataValues ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v : [v]])),
  };
  if (seen.has(entry.id)) continue;
  seen.add(entry.id);
  out.push(entry);
}

out.sort((a, b) => (b.aram - a.aram) || a.rarity.localeCompare(b.rarity) || a.name.localeCompare(b.name));

mkdirSync(path.dirname(OUT), { recursive: true });
const header = `// AUTO-GENERATED by scripts/fetch_augments.mjs — do not edit by hand.
// Sources: CommunityDragon (cdragon/arena + cherry-augments). Re-run: node scripts/fetch_augments.mjs
import type { AugmentDef } from '../augments';

export const AUGMENTS: AugmentDef[] = ${JSON.stringify(out, null, 2)};
`;
writeFileSync(OUT, header);
const nAram = out.filter(o => o.aram).length;
console.log(`wrote ${OUT}`);
console.log(`total ${out.length} augments, ${nAram} eligible for ARAM: Mayhem`);
const byRarity = out.reduce((m, o) => ((m[o.rarity] = (m[o.rarity] || 0) + 1), m), {});
console.log('rarity split:', byRarity);
