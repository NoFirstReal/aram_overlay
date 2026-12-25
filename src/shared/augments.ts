import { AUGMENTS } from './data/augments.generated';
import type { AugmentRarity } from './types';

export interface AugmentDef {
  id: number;
  apiName: string;
  name: string;
  rarity: AugmentRarity;
  /** filter tags from the client registry (kDamage, kAlly, kQuest...) when known */
  tags: string[];
  /** derived heuristic categories, see scripts/fetch_augments.mjs */
  cats: string[];
  desc: string;
  icon: string;
  /** full-color framed emblem used on offer cards (matched by the offer scanner); absent on hand-written entries */
  iconLarge?: string;
  /** ids of other augments that ship the *same* large artwork (Riot reuses emblems across registrations and a
   *  few genuinely different augments). Art can never tell them apart — the card's name and text can. Empty when unique. */
  artIds?: number[];
  /** true when the augment is eligible in ARAM: Mayhem (KIWI pool) */
  aram: boolean;
  data: Record<string, number[]>;
}

/**
 * Synthetic placeholders for "ability augments": Mayhem offers bound to one of your champion's abilities.
 * The game renders the icon of the *chosen ability* on the card (for example Kayn's W), so the augment's
 * effect text — which is the only part that tells Overloaded from CRIMSON COBALT — can only be read in-game.
 * The scanner matches the champion's ability icons and produces these ids; they are listed here so the
 * renderer, the manual-entry search and the ranker all treat them as ordinary (if unnamed) offers.
 */
export const ABILITY_AUGMENTS: AugmentDef[] = [
  { id: 900001, apiName: 'ABILITY_Q', name: 'Ability augment (Q)', rarity: 'event', tags: [], cats: ['general'], aram: true, data: {},
    icon: 'https://raw.communitydragon.org/latest/game/assets/ux/kiwi/augments/icons/genericabilityaugmenticon_silver.png', desc: "Ability augment bound to your Q. The chosen ability's icon is shown on the card, so the effect cannot be read from the screen — check the in-game text to see which one it is." },
  { id: 900002, apiName: 'ABILITY_W', name: 'Ability augment (W)', rarity: 'event', tags: [], cats: ['general'], aram: true, data: {},
    icon: 'https://raw.communitydragon.org/latest/game/assets/ux/kiwi/augments/icons/genericabilityaugmenticon_silver.png', desc: "Ability augment bound to your W. The chosen ability's icon is shown on the card, so the effect cannot be read from the screen — check the in-game text to see which one it is." },
  { id: 900003, apiName: 'ABILITY_E', name: 'Ability augment (E)', rarity: 'event', tags: [], cats: ['general'], aram: true, data: {},
    icon: 'https://raw.communitydragon.org/latest/game/assets/ux/kiwi/augments/icons/genericabilityaugmenticon_silver.png', desc: "Ability augment bound to your E. The chosen ability's icon is shown on the card, so the effect cannot be read from the screen — check the in-game text to see which one it is." },
  { id: 900004, apiName: 'ABILITY_R', name: 'Ability augment (R)', rarity: 'event', tags: [], cats: ['general'], aram: true, data: {},
    icon: 'https://raw.communitydragon.org/latest/game/assets/ux/kiwi/augments/icons/genericabilityaugmenticon_silver.png', desc: "Ability augment bound to your R. The chosen ability's icon is shown on the card, so the effect cannot be read from the screen — check the in-game text to see which one it is." },
];

import { ART_GROUPS } from './data/augment_art_groups.generated';

export const ALL_AUGMENTS: AugmentDef[] = [...(AUGMENTS as AugmentDef[]), ...ABILITY_AUGMENTS];

// Same-art sibling information. Riot re-encodes the same emblem under separate KIWI/CHERRY paths,
// so grouping by URL misses most shared art; the pixel-level grouping (ART_GROUPS, produced by
// scripts/build_art_groups.py from mean absolute difference <= 1.0 on 32x32 grayscale) is the source
// of truth. The URL-based grouping remains as a fallback when the generated file is absent/empty.
const isGenericAbilityEmblem = (def: AugmentDef): boolean => (def.iconLarge ?? def.icon ?? '').includes('genericabilityaugmenticon');

function artGroupsFromFile(): Map<number, number[]> | null {
  if (!ART_GROUPS.length) return null;
  const byRep = new Map<number, number[]>();
  for (const g of ART_GROUPS) {
    const members = [...new Set(g.members)].filter(id => id < 900001); // ability placeholders carry no art
    if (members.length < 2) continue;
    for (const id of members) byRep.set(id, members);
  }
  return byRep;
}

{
  const fromFile = artGroupsFromFile();
  if (fromFile) {
    for (const def of ALL_AUGMENTS) {
      // generic ability emblems are never rendered verbatim in-game (the game shows your own spell art),
      // so listing a 15-way sibling set of ability augments on an ability card helps nobody
      if (isGenericAbilityEmblem(def)) continue;
      const members = fromFile.get(def.id);
      if (!members) continue;
      const siblings = members.filter(i => i !== def.id);
      if (siblings.length) def.artIds = siblings;
    }
  } else {
    // fallback: byte-identical URL grouping
    const byArt = new Map<string, AugmentDef[]>();
    for (const def of ALL_AUGMENTS) {
      const key = def.iconLarge || def.icon;
      if (!key || isGenericAbilityEmblem(def)) continue;
      const group = byArt.get(key) ?? [];
      group.push(def);
      byArt.set(key, group);
    }
    for (const group of byArt.values()) {
      if (group.length < 2) continue;
      const ids = group.map(d => d.id);
      for (const d of group) d.artIds = ids.filter(i => i !== d.id).sort((a, b) => a - b);
    }
  }
}

export interface ArtGroup {
  /** representative augment for the shared emblem: the lowest id (deterministic) */
  rep: AugmentDef;
  /** every augment that uses this exact emblem, including rep */
  members: AugmentDef[];
}

let artGroups: ArtGroup[] | null = null;

/** One group per distinct large emblem; what the offer scanner builds its templates from. */
export function offerArtGroups(): ArtGroup[] {
  if (artGroups) return artGroups;
  const usable = (def: AugmentDef) => def.id < 900001 && !isGenericAbilityEmblem(def);
  const fromFile = ART_GROUPS
    .map(g => [...new Set(g.members)].map(id => byIdResolve(id)).filter((d): d is AugmentDef => !!d && usable(d)))
    .filter(members => members.length >= 2)
    .map(members => [...members].sort((a, b) => a.id - b.id));
  const seen = new Set<number>(ART_GROUPS.flatMap(g => g.members));
  if (fromFile.length) {
    // ART_GROUPS is a union-find over artwork, so each component's member list is complete as generated
    artGroups = fromFile.map(members => ({ rep: members[0]!, members }));
    // augments not present in any shared group get their own singleton group so the matcher sees every emblem
    for (const def of ALL_AUGMENTS) {
      if (!usable(def) || seen.has(def.id)) continue;
      artGroups.push({ rep: def, members: [def] });
    }
    return artGroups;
  }
  const byArt = new Map<string, AugmentDef[]>();
  for (const def of ALL_AUGMENTS) {
    if (!usable(def)) continue;
    const key = def.iconLarge || def.icon;
    if (!key) continue;
    const group = byArt.get(key) ?? [];
    group.push(def);
    byArt.set(key, group);
  }
  artGroups = [...byArt.values()].map(members => {
    const sorted = [...members].sort((a, b) => a.id - b.id);
    return { rep: sorted[0]!, members: sorted };
  });
  return artGroups;
}

const defById = new Map<number, AugmentDef>(ALL_AUGMENTS.map(a => [a.id, a]));
function byIdResolve(id: number): AugmentDef | undefined {
  return defById.get(id);
}
export const ARAM_AUGMENTS: AugmentDef[] = ALL_AUGMENTS.filter(a => a.aram);

const byId = new Map<number, AugmentDef>(ALL_AUGMENTS.map(a => [a.id, a]));
const byName = new Map<string, AugmentDef>(ALL_AUGMENTS.map(a => [normalize(a.name), a]));

export function getAugment(id: number): AugmentDef | undefined { return byId.get(id); }

export function findAugment(text: string): AugmentDef | undefined {
  const key = normalize(text);
  return byId.get(Number(text)) ?? byName.get(key);
}

export function normalize(s: string): string { return (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

const RARITY_WEIGHT: Record<AugmentRarity, number> = { prismatic: 3, event: 3, gold: 2, silver: 1 };

/** Lightweight search used by the renderer's pickers: ARAM-eligible augments first, then stronger rarities. */
export function searchAugments(query: string, limit = 12): AugmentDef[] {
  const q = normalize(query);
  const rank = (a: AugmentDef) =>
    (a.aram ? 1000 : 0) + RARITY_WEIGHT[a.rarity] * 100 +
    (normalize(a.name).startsWith(q) ? 50 : normalize(a.apiName).startsWith(q) ? 40 : 0) -
    normalize(a.name).length / 1000;
  const hits = q
    ? ALL_AUGMENTS.filter(a => normalize(a.name).includes(q) || normalize(a.apiName).includes(q) || String(a.id) === q)
    : ALL_AUGMENTS.filter(a => a.aram);
  return hits.sort((a, b) => rank(b) - rank(a)).slice(0, limit);
}

export const MILESTONE_LEVELS = [3, 7, 11, 15] as const;
