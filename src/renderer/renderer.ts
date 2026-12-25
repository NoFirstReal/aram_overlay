import type { Analysis, ChampForm, MayhemPayload, NumericTrait, Plan, ScoredAugment, Settings, TeamState, UpdatePayload, Weights } from '../shared/types';
import { PROFILES, traitLabel, WEIGHT_LABELS } from '../shared/scoring';
import type { Api, AugmentSearchHit } from '../preload';

declare global { interface Window { api: Api } }
const api = window.api;

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

// dim broken icons (e.g. an icon URL that stopped resolving) without inline handlers, which the CSP forbids
document.addEventListener('error', e => {
  const t = e.target as HTMLElement;
  if (t.tagName === 'IMG') t.style.opacity = '0.15';
}, true);
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

const BAR_TRAITS: NumericTrait[] = ['cc', 'engage', 'frontline', 'poke', 'dps', 'burst', 'sustain', 'waveclear', 'aoeDmg'];
const WEIGHT_KEYS: (keyof Weights)[] = ['cc', 'aoeCC', 'engage', 'poke', 'frontline', 'sustain', 'burst', 'dps', 'waveclear', 'aoeDmg', 'dmgBalance', 'rangeMix', 'rangedCount', 'hasTank', 'synergy', 'mastery'];

let last: UpdatePayload | null = null;
let frozen = false;
let settingsOpen = false;
const sectionKeys: Record<string, string> = {};

function setSection(id: string, key: string, html: () => string) {
  if (sectionKeys[id] === key) return;
  sectionKeys[id] = key;
  $(`#${id}`).innerHTML = html();
}

function fmtDelta(d: number): string {
  const cls = d > 0.05 ? 'pos' : d < -0.05 ? 'neg' : 'zero';
  return `<span class="delta ${cls}">${d > 0 ? '+' : ''}${d.toFixed(1)}</span>`;
}
function fmtPoints(p: number): string { return p >= 1000 ? `${Math.round(p / 1000)}k` : String(p); }
function fmtForm(f: ChampForm | undefined, prefix = 'ARAM'): string {
  if (!f || !f.games) return '';
  const wr = Math.round(100 * f.wins / f.games);
  const kda = ((f.kills + f.assists) / Math.max(1, f.deaths)).toFixed(1);
  return `<span class="chip form ${wr >= 55 ? 'good' : wr < 45 ? 'bad' : ''}" title="${f.wins}W ${f.games - f.wins}L, KDA ${kda}">${prefix} ${f.games}g ${wr}%</span>`;
}
function img(id: number, icons: Record<number, string>, cls = ''): string {
  const url = id > 0 ? icons[id] : '';
  return url ? `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" />` : `<span class="${cls} noimg"></span>`;
}
function champName(a: Analysis | null, id: number): string { return a?.champions[id]?.name ?? `Champion ${id}`; }
function playerName(state: TeamState, cellId: number): string { return state.players.find(p => p.cellId === cellId)?.name ?? `Player ${cellId}`; }
/** Verb agreement for the local player, whose name is shown as "You". */
function verb(state: TeamState, cellId: number, third: string, second: string): string { return state.players.find(p => p.cellId === cellId)?.isLocal ? second : third; }

function render(p: UpdatePayload) {
  last = p;
  const { state, analysis, settings, icons } = p;
  frozen = p.frozen;
  augmentScreen = p.augmentScreen ?? null;
  const status = $('#status');
  status.textContent = p.calibrating ? 'Calibrating badges: drag the markers on the client, then Save' : p.lcuStatus;
  status.classList.toggle('ok', p.lcuStatus.startsWith('Connected'));

  renderInfo(state, settings, p.demo, analysis);
  renderMayhem(p.mayhem);
  renderTeam(state, analysis, icons);
  renderPicks(state, analysis, icons);
  renderForm(state, analysis, icons);
  renderPlans(state, analysis, icons);
  syncSettings(settings);
}

function profileLabel(key: string): string { return key === 'auto' ? 'Auto (suggested)' : key === 'custom' ? 'Custom weights' : PROFILES[key]?.label ?? key; }

function renderInfo(state: TeamState, settings: Settings, demo: boolean, analysis: Analysis | null) {
  const timer = state.timerMs !== undefined ? `${Math.max(0, Math.round(state.timerMs / 1000))}s` : '';
  const key = JSON.stringify([state.phase, timer, state.rerollsRemaining, settings.profile, state.message, demo, state.connected, analysis?.computedAt, frozen]);
  setSection('info', key, () => {
    const keys = ['auto', ...Object.keys(PROFILES), ...(settings.profile === 'custom' ? ['custom'] : [])];
    const profileOpts = keys.map(k => `<option value="${k}" ${k === settings.profile ? 'selected' : ''}>${esc(profileLabel(k))}</option>`).join('');
    const goals = analysis?.goalSuggestions.length ? `<div class="chips goals"><span class="muted">Pool fits:</span>${analysis.goalSuggestions.map((g, i) => `<button class="chip goal ${g.profile === analysis.effectiveProfile ? 'active' : ''}" data-goal="${g.profile}" title="${esc(g.highlights.join(' + '))}; best plan +${g.bestDelta}">${i === 0 ? '★ ' : ''}${esc(g.label)} ${g.fit.toFixed(1)}</button>`).join('')}</div>` : '';
    const using = settings.profile === 'auto' && analysis ? `<div class="note">Auto → using <b>${esc(profileLabel(analysis.effectiveProfile))}</b> (${esc(analysis.goalSuggestions[0]?.highlights.join(' + ') ?? '')})</div>` : '';
    const parts = [
      `<span>Phase <b>${esc(state.phase)}</b></span>`,
      timer ? `<span>Time <b>${timer}</b></span>` : '',
      state.players.length ? `<span>Rerolls <b>${state.rerollsRemaining}</b></span>` : '',
      `<span>Comp goal <select id="profile-quick">${profileOpts}</select></span>`,
    ];
    const msg = state.message ? `<div class="note ${frozen ? 'frozen' : ''}">${esc(state.message)}</div>` : '';
    const idle = !state.players.length && !demo
      ? `<div class="note">${state.connected ? 'Waiting for an ARAM champion select…' : 'Start the League client, or use demo mode from ⚙ to try the overlay.'}</div>` : '';
    return `<div class="info">${parts.join('')}</div>${using}${goals}${msg}${idle}`;
  });
  const sel = document.getElementById('profile-quick') as HTMLSelectElement | null;
  if (sel && !sel.dataset.bound) { sel.dataset.bound = '1'; sel.onchange = () => void api.setSettings({ profile: sel.value }); }
  document.querySelectorAll<HTMLElement>('#info [data-goal]:not([data-bound])').forEach(b => { b.dataset.bound = '1'; b.onclick = () => void api.setSettings({ profile: b.dataset.goal }); });
}

function renderTeam(state: TeamState, analysis: Analysis | null, icons: Record<number, string>) {
  const key = JSON.stringify([state.players.map(p => [p.cellId, p.championId, p.isParty, p.name]), state.bench, analysis?.computedAt, Object.keys(icons).length]);
  setSection('team', key, () => {
    if (!state.players.length) return '<h2>Team</h2><div class="empty">No champion select in progress</div>';
    const members = state.players.map(p => `
      <div class="member ${p.isLocal ? 'local' : p.isParty ? 'party' : ''}" title="${esc(p.name)}">
        ${p.isLocal ? '<span class="badge">YOU</span>' : p.isParty ? '<span class="badge">PARTY</span>' : ''}
        ${img(p.championId, icons)}
        <div class="champ">${esc(champName(analysis, p.championId))}</div>
        <div class="name">${esc(p.name)}</div>
      </div>`).join('');
    const score = analysis ? `<span class="score">${analysis.current.total.toFixed(1)}</span>` : '';
    const bars = analysis ? `<div class="bars">${BAR_TRAITS.map(t => {
      const v = analysis.current.aggregates[t];
      const max = 3 * state.players.length;
      return `<div class="bar"><span>${traitLabel(t)}</span><div class="track"><div class="fill" style="width:${Math.min(100, 100 * v / max)}%"></div></div><span class="val">${v}</span></div>`;
    }).join('')}</div>` : '<div></div>';
    const syn = (analysis?.current.synergies ?? []).map(s => `<span class="chip syn" title="+${s.points}">${esc(s.label)}</span>`).join('');
    const warn = (analysis?.current.warnings ?? []).map(w => `<span class="chip warn">${esc(w)}</span>`).join('');
    const bench = state.bench.length
      ? `<div class="bench"><span class="muted">Bench</span>${state.bench.map(id => `<span title="${esc(champName(analysis, id))}">${img(id, icons)}</span>`).join('')}</div>`
      : '<div class="bench muted">Bench empty</div>';
    return `<h2>Current team ${score}</h2><div class="teamgrid">${members}</div>${bars}<div class="teamfoot">${syn}${warn}${bench}</div>`;
  });
}

function renderPicks(state: TeamState, analysis: Analysis | null, icons: Record<number, string>) {
  const key = JSON.stringify([analysis?.computedAt, Object.keys(icons).length, 'picks', frozen]);
  setSection('picks', key, () => {
    if (!analysis || !state.players.some(p => p.isLocal)) return '<h2>Your best picks</h2><div class="empty">Nothing to rank yet</div>';
    const rows = analysis.myPicks.map(o => {
      const src = o.source === 'current' ? 'current pick'
        : o.source === 'bench' ? 'from bench'
        : o.source === 'trade' ? `trade with ${esc(playerName(state, o.fromCellId!))}`
        : `ask ${esc(playerName(state, o.fromCellId!))} to trade`;
      const action = frozen ? '' : o.source === 'bench' ? `<button class="primary" data-swap="${o.championId}">Swap</button>`
        : o.source === 'trade' || o.source === 'ask' ? `<button data-trade="${o.fromCellId}">Trade</button>` : '';
      const tags = o.tags.slice(0, 4).map(t => `<span class="chip ${t === 'AD' || t === 'AP' || t === 'mixed' ? t : ''}">${esc(t)}</span>`).join('');
      const syn = o.synergies.slice(0, 2).map(s => `<span class="chip syn">${esc(s.label)}</span>`).join('');
      const owned = o.owned === false ? '<span class="chip warn">not owned</span>' : o.owned === undefined ? '<span class="chip">ownership unknown</span>' : '';
      const mastery = o.masteryPoints ? `<span class="chip" title="mastery points">★ ${fmtPoints(o.masteryPoints)}</span>` : '';
      const form = fmtForm(o.form);
      const partner = o.fromCellId !== undefined && o.partnerForm ? fmtForm(o.partnerForm, `${esc(playerName(state, o.fromCellId))} on ${esc(champName(analysis, state.players.find(p => p.isLocal)!.championId))}:`) : '';
      const curated = analysis.champions[o.championId]?.curated === false ? '<span class="chip warn" title="no curated data, traits guessed from role">approx.</span>' : '';
      return `<div class="pick ${o.source === 'current' ? 'current' : ''} ${o.owned === false ? 'unavailable' : ''}">
        ${img(o.championId, icons)}
        <div class="body">
          <div class="title"><b>${esc(champName(analysis, o.championId))}</b><span class="src ${o.source}">${src}</span></div>
          <div class="meta">${tags}${mastery}${form}${partner}${owned}${curated}${syn}</div>
        </div>
        ${fmtDelta(o.delta)}
        ${action}
      </div>`;
    }).join('');
    return `<h2>Your best picks <span class="sub">(others keep their champion)</span></h2>${rows || '<div class="empty">No options</div>'}`;
  });
}

function renderForm(state: TeamState, analysis: Analysis | null, icons: Record<number, string>) {
  const key = JSON.stringify([analysis?.computedAt, Object.keys(icons).length, 'form']);
  setSection('form', key, () => {
    if (!analysis || !state.players.length) return '<h2>Teammates\' best</h2><div class="empty">Nothing to show yet</div>';
    const onTable = new Set<number>([...state.bench, ...state.players.map(p => p.championId)]);
    const rows = analysis.teamForm.map(t => {
      const tops = t.top.map(e => {
        const avail = onTable.has(e.championId) ? 'avail' : '';
        const f = e.form;
        const sub = f && f.games ? `${f.games}g ${Math.round(100 * f.wins / f.games)}%` : e.mastery ? `★${fmtPoints(e.mastery)}` : '';
        return `<span class="formpick ${avail}" title="${esc(champName(analysis, e.championId))}: comfort ${(e.comfort * 100).toFixed(0)}%${f ? `, ${f.wins}W ${f.games - f.wins}L` : ''}${e.mastery ? `, mastery ${fmtPoints(e.mastery)}` : ''}">${img(e.championId, icons)}<span>${sub}</span></span>`;
      }).join('');
      const src = t.hasHistory ? `${t.aramGames} ARAM of last ${t.historyGames}` : t.historyGames ? `only ${t.aramGames} ARAM in last ${t.historyGames}, mastery used` : 'mastery only';
      return `<div class="formrow ${t.isLocal ? 'local' : t.isParty ? 'party' : ''}"><div class="who"><b>${esc(t.name)}</b><span class="note">${src}</span></div><div class="formpicks">${tops || '<span class="muted">no data</span>'}</div></div>`;
    }).join('');
    return `<h2>Teammates\' best <span class="sub">(last 20 games + mastery, green = on the table)</span></h2>${rows}`;
  });
}

function renderPlans(state: TeamState, analysis: Analysis | null, icons: Record<number, string>) {
  const key = JSON.stringify([analysis?.computedAt, Object.keys(icons).length, 'plans']);
  setSection('plans', key, () => {
    const partyCount = state.players.filter(p => p.isParty).length;
    const head = `<h2>Team plans <span class="sub">(you + ${partyCount - 1} in party)</span></h2>`;
    if (!analysis) return `${head}<div class="empty">Nothing to plan yet</div>`;
    if (!analysis.plans.length) return `${head}<div class="empty">Current picks are already the best your party can arrange</div>`;
    const plans = analysis.plans.map((plan, i) => renderPlan(plan, i, state, analysis, icons)).join('');
    return head + plans;
  });
}

function renderPlan(plan: Plan, i: number, state: TeamState, analysis: Analysis, icons: Record<number, string>): string {
  const steps = plan.steps.map(s => {
    const who = esc(playerName(state, s.cellId));
    const champ = esc(champName(analysis, s.championId));
    if (s.kind === 'bench') return `<div class="step">${img(s.championId, icons)}<span><b>${who}</b> ${verb(state, s.cellId, 'takes', 'take')} <b>${champ}</b> from the bench</span></div>`;
    const partner = esc(playerName(state, s.withCellId!));
    const ask = s.needsAsk ? '<span class="ask">(not in party — ask)</span>' : '';
    return `<div class="step">${img(s.championId, icons)}<span><b>${who}</b> ${verb(state, s.cellId, 'trades', 'trade')} with <b>${partner}</b> for <b>${champ}</b> ${ask}</span></div>`;
  }).join('');
  const result = state.players.map((p, idx) => `<span title="${esc(p.name)}: ${esc(champName(analysis, plan.assignment[idx]))}">${img(plan.assignment[idx], icons, plan.assignment[idx] !== p.championId ? 'changed' : '')}</span>`).join('');
  const syn = plan.score.synergies.slice(0, 3).map(s => `<span class="chip syn">${esc(s.label)}</span>`).join('');
  const warn = plan.score.warnings.slice(0, 2).map(w => `<span class="chip warn">${esc(w)}</span>`).join('');
  const own = plan.unverifiedOwnership.length
    ? `<div class="note">Assumes ${plan.unverifiedOwnership.map(c => esc(playerName(state, c))).join(', ')} own${plan.unverifiedOwnership.length === 1 ? 's' : ''} the champion.</div>` : '';
  return `<div class="plan">
    <div class="rank">${i + 1}</div>
    <div class="body">
      <div class="steps">${steps}</div>
      <div class="planfoot"><div class="result">${result}</div>${syn}${warn}</div>${own}
    </div>
    <div><div class="delta pos">+${plan.delta.toFixed(1)}</div><div class="note">${plan.score.total.toFixed(1)}</div></div>
  </div>`;
}

// ---------------- mayhem card ----------------
let lastMayhem: MayhemPayload | null = null;
let augmentScreen: UpdatePayload['augmentScreen'] = null;
const augNameToId = new Map<string, number>();  // lowercased name -> id, filled from search results
const rememberHit = (h: AugmentSearchHit) => { augNameToId.set(h.name.toLowerCase().trim(), h.id); };
const lookupHit = (text: string): number | undefined => augNameToId.get(text.toLowerCase().trim());

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function fmtGold(g: number): string { return g >= 1000 ? `${(g / 1000).toFixed(1)}k` : String(Math.floor(g)); }

function mayhemStrip(m: MayhemPayload): string {
  const ahead = m.ahead ? '<span class="chip good-chip">Ahead</span>' : m.behind ? '<span class="chip warn-chip">Behind</span>' : '';
  return `<span class="livechip">⏱ ${fmtTime(m.gameTimeSec)}</span><span class="livechip">Lv ${m.myLevel || '—'}</span><span class="livechip">${fmtGold(m.myGold)} g</span><span class="livechip">${m.myKDA.kills}/${m.myKDA.deaths}/${m.myKDA.assists} KDA</span><span class="livechip">Kills ${m.myTeamKills}:${m.enemyTeamKills}</span>${ahead}`;
}

/** Shared-art disclosure must never be clipped away by other reasons. */
function showReasons(o: ScoredAugment): string {
  const art = o.reasons.find(r => r.startsWith('card art is shared'));
  const rest = o.reasons.filter(r => r !== art);
  return [...(art ? [art] : []), ...rest].slice(0, 2).join(' · ');
}

function augRow(o: ScoredAugment, rankLabel: string | number, best = false): string {
  return `<div class="augrow ${best ? 'best' : ''}">
    <span class="ranknum">${rankLabel}</span>
    <img src="${esc(o.icon)}" alt="" loading="lazy" />
    <div class="body">
      <div class="title"><b>${esc(o.name)}</b><span class="rar rk-${o.rarity}">${o.rarity}</span>${o.aram ? '<span class="modemini" title="Mayhem-exclusive augment">HAOS</span>' : ''}</div>
      <div class="reasons">${esc(showReasons(o))}</div>
    </div>
    <div class="scorebar" title="${o.score}/99"><div style="width:${o.score}%"></div><span>${o.score}</span></div>
  </div>`;
}

function renderMayhem(m: MayhemPayload | null) {
  const el = $('#mayhem');
  if (!m || !m.active) { el.hidden = true; sectionKeys['mayhem'] = ''; lastMayhem = null; return; }
  el.hidden = false;
  lastMayhem = m;
  const key = JSON.stringify([
    m.inGame, m.isMayhem, m.gameMode,
    m.picked.map(p => [p.id, p.score]), m.offerIds,
    m.ranked.map(r => [r.id, r.score]),
    m.ahead, m.behind, m.milestones.map(x => x.reached), m.nextMilestone,
    m.build.map(l => l.title), m.counters.map(l => l.title), m.note ?? '',
    augmentScreen?.status ?? 'hidden',
  ]);
  setSection('mayhem', key, () => {
    const screenBroken = !augmentScreen || augmentScreen.status === 'unavailable' || augmentScreen.status === 'off';
    const modeChip = m.isMayhem ? '<span class="modechip">ARAM · HAOS</span>' : '<span class="modechip plain">ARAM</span>';
    const strip = mayhemStrip(m);
    const milestones = MILESTONE_LEVELS.map(l => `<span class="ms ${m.myLevel >= l ? 'on' : ''}">Lv ${l}</span>`).join('<span class="ms-sep">·</span>');
    const nextMs = m.nextMilestone ? `<span class="muted">next augment at <b>Lv ${m.nextMilestone}</b></span>` : '<span class="muted">all augment picks done</span>';
    const note = m.note ? `<div class="mayhem-note">${esc(m.note)}</div>` : '';
    let screenChip: string;
    switch (augmentScreen?.status) {
      case 'ok': screenChip = `<span class="screentag ok" title="Augment offers and picks are read from the game screen automatically">screen ✓ auto</span>`; break;
      case 'scanning': screenChip = '<span class="screentag busy" title="Capturing the game screen">screen…</span>'; break;
      case 'downloading': screenChip = `<span class="screentag busy" title="${esc(augmentScreen.note ?? 'downloading augment icons')}">downloading icons…</span>`; break;
      case 'unavailable': screenChip = `<span class="screentag bad" title="${esc(augmentScreen.note ?? 'the game screen is not readable')}">screen blocked</span>`; break;
      case 'off': screenChip = `<span class="screentag off" title="${esc(augmentScreen.note ?? 'screen reading is disabled in settings')}">screen off</span>`; break;
      default: screenChip = '';
    }
    const screenNote = augmentScreen && (augmentScreen.status === 'unavailable' || augmentScreen.status === 'downloading') && augmentScreen.note
      ? `<div class="mayhem-note small">${esc(augmentScreen.note)}</div>` : '';
    const offerValues = m.offers.map(o => o?.name ?? '');
    const offerSlots = [0, 1, 2].map(i => `<input class="offer-input" data-slot="${i}" list="dl-augs" value="${esc(offerValues[i])}" placeholder="Offer ${i + 1}…" autocomplete="off" spellcheck="false" />`).join('');
    const filled = m.offers.filter((o): o is NonNullable<typeof o> => !!o);
    let offerBlock: string;
    if (filled.length) {
      const sorted = [...filled].sort((a, b) => b.score - a.score);
      const bestId = sorted[0]!.id;
      const delta = sorted.length > 1 ? sorted[0]!.score - sorted[1]!.score : 0;
      offerBlock = `<div class="offer-rank">${filled.map(o => augRow(o, o.id === bestId ? '★' : '·', o.id === bestId)).join('')}</div>`
        + (filled.length >= 2 ? `<div class="note">Take <b>${esc(sorted[0]!.name)}</b>${delta > 0 ? ` (+${delta} vs the next best)` : ' (coin flip with the next best)'}</div>` : '');
    } else {
      offerBlock = screenBroken
        ? '<div class="empty small">The game screen cannot be read right now — switch League to Borderless or Windowed and offers will rank automatically. You can still type the three offers below as a fallback.</div>'
        : '<div class="empty small">Reading the game screen — the three offer cards will be ranked here automatically the moment the augment screen appears.</div>';
    }
    const pickedChips = m.picked.length
      ? m.picked.map(p => `<span class="pickchip" title="${esc(p.reasons.join(' · '))}"><img src="${esc(p.icon)}" alt="" /><span>${esc(p.name)}</span><button class="pick-x" data-unpick="${p.id}" title="Remove">×</button></span>`).join('')
      : '<span class="muted">nothing picked yet — read from your HUD automatically</span>';
    const rankedRows = m.ranked.slice(0, 7).map((r, i) => augRow(r, i + 1)).join('');
    const buildLines = m.build.length ? m.build.map(l => `<li class="${esc(l.kind)}"><b>${esc(l.title)}</b><span>${esc(l.detail)}</span></li>`).join('') : '<li class="info"><span>No advice yet</span></li>';
    const counterLines = m.counters.length ? m.counters.map(l => `<li class="${esc(l.kind)}"><b>${esc(l.title)}</b><span>${esc(l.detail)}</span></li>`).join('') : '<li class="info"><span>Not enough data yet</span></li>';
    return `<h2>Mayhem · Augments ${modeChip}${screenChip}<span class="sub"> augment advisor</span></h2>
<div class="mayhem-live" id="mayhem-live">${strip}</div>
<div class="milestones">${milestones}<span class="ms-sep">—</span>${nextMs}</div>
${note}${screenNote}
<div class="mayhem-grid">
  <div class="mcol">
    <div class="mlabel">Your offer <span class="mnote">ranked for ${m.isMayhem ? 'ARAM: Mayhem' : 'this game'}</span></div>
    ${offerBlock}
    <details class="manual" ${screenBroken ? 'open' : ''}><summary>Manual entry (fallback) — no typing needed normally</summary>
      <div class="offer-slots">${offerSlots}</div>
    </details>
    <div class="mlabel mt">Picked <span class="mnote">${m.picked.length}/4 · auto-read from your HUD</span></div>
    <div class="picked-chips">${pickedChips}</div>
    <details class="manual"><summary>Add a picked augment by hand</summary>
      <input class="pick-add" list="dl-augs" placeholder="+ add a picked augment…" autocomplete="off" spellcheck="false" />
    </details>
    <datalist id="dl-augs"></datalist>
    <div class="mlabel mt">Best right now <span class="mnote">your draft + the live game</span></div>
    <div class="ranklist">${rankedRows}</div>
  </div>
  <div class="mcol">
    <div class="mlabel">Build next</div>
    <ul class="adlist">${buildLines}</ul>
    <div class="mlabel mt">Counter play</div>
    <ul class="adlist">${counterLines}</ul>
    <div class="mayhem-note small">Reads the augment screen from your monitor like Blitz/Hexsight do — no APIs (Riot has none), no OCR: it matches the actual augment icons, so it works in any client language. Borderless/Windowed required; exclusive fullscreen cannot be captured.</div>
  </div>
</div>
<div class="mayhem-foot"><button id="mayhem-clear" class="mini" title="Reset the picks and the offer slots for this game">Clear picks &amp; offers</button></div>`;
  });
  bindMayhem();
  const stripEl = document.getElementById('mayhem-live');
  if (stripEl) stripEl.innerHTML = mayhemStrip(m);
}

const MILESTONE_LEVELS = [3, 7, 11, 15];

function bindMayhem() {
  const root = $('#mayhem');
  if (!root || root.hidden) return;
  const list = root.querySelector('#dl-augs') as HTMLDataListElement | null;
  root.querySelectorAll<HTMLInputElement>('.offer-input, .pick-add').forEach(input => {
    if (input.dataset.bound) return;
    input.dataset.bound = '1';
    let debounce: ReturnType<typeof setTimeout> | null = null;
    input.addEventListener('input', () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        void api.mayhemSearch(input.value.trim(), 12).then(hits => {
          for (const h of hits) rememberHit(h);
          if (list) list.innerHTML = hits.map(h => `<option value="${esc(h.name)}"></option>`).join('');
        });
      }, 120);
    });
    input.addEventListener('change', () => {
      const id = lookupHit(input.value);
      if (id === undefined) return;
      if (input.classList.contains('pick-add')) {
        const picked = (lastMayhem?.picked.map(p => p.id) ?? []);
        if (!picked.includes(id)) void api.mayhemSetPicked([...picked, id]);
        input.value = '';
      } else {
        const slot = Number(input.dataset.slot ?? 0);
        const cur = [...(lastMayhem?.offerIds ?? [0, 0, 0])];
        cur[slot] = id;
        void api.mayhemSetOffers(cur);
      }
    });
    input.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Escape') { input.value = ''; input.blur(); } });
  });
  root.querySelectorAll<HTMLElement>('[data-unpick]:not([data-bound])').forEach(b => {
    b.dataset.bound = '1';
    b.onclick = () => {
      const id = Number(b.dataset.unpick);
      void api.mayhemSetPicked((lastMayhem?.picked.map(p => p.id) ?? []).filter(x => x !== id));
    };
  });
  const clearBtn = root.querySelector<HTMLElement>('#mayhem-clear');
  if (clearBtn && !clearBtn.dataset.bound) { clearBtn.dataset.bound = '1'; clearBtn.onclick = () => void api.mayhemClear(); }
}

// ---------------- settings panel ----------------
let settingsBuilt = false;
let weightTimer: ReturnType<typeof setTimeout> | null = null;
const pendingWeights: Partial<Weights> = {};

function buildSettings() {
  if (settingsBuilt) return;
  settingsBuilt = true;
  $('#profiles').innerHTML = [`<button class="chip" data-profile="auto" title="Pick the goal the current pool supports best">Auto</button>`, ...Object.entries(PROFILES).map(([k, v]) => `<button class="chip" data-profile="${k}" title="${esc(v.description)}">${esc(v.label)}</button>`)].join('');
  $('#profiles').addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest('[data-profile]') as HTMLElement | null;
    if (b) void api.setSettings({ profile: b.dataset.profile });
  });
  $('#weights').innerHTML = `<div class="weights">${WEIGHT_KEYS.map(k => `
    <div class="weight"><span>${WEIGHT_LABELS[k]}</span><input type="range" min="0" max="2.5" step="0.1" data-weight="${k}" /><span class="wv" data-wv="${k}"></span></div>`).join('')}</div>`;
  $('#weights').addEventListener('input', e => {
    const input = e.target as HTMLInputElement;
    const k = input.dataset.weight as keyof Weights | undefined;
    if (!k) return;
    pendingWeights[k] = Number(input.value);
    $(`[data-wv="${k}"]`).textContent = input.value;
    if (weightTimer) clearTimeout(weightTimer);
    weightTimer = setTimeout(() => { void api.setSettings({ weights: { ...pendingWeights } as Weights }); }, 250);
  });
  ($('#opt-badges') as HTMLInputElement).onchange = e => void api.setSettings({ badges: { ...last!.settings.badges, enabled: (e.target as HTMLInputElement).checked } });
  ($('#opt-badge-scale') as HTMLInputElement).oninput = e => void api.setSettings({ badges: { ...last!.settings.badges, scale: Number((e.target as HTMLInputElement).value) } });
  $('#btn-calibrate').onclick = () => void api.calibrateStart();
  ($('#opt-badges-auto') as HTMLInputElement).onchange = e => void api.setSettings({ badges: { ...last!.settings.badges, auto: (e.target as HTMLInputElement).checked } });
  $('#btn-autocal').onclick = async () => { $('#autocal-status').textContent = 'working…'; $('#autocal-status').textContent = await api.autoCalibrate(); };
  ($('#opt-nonparty') as HTMLInputElement).onchange = e => void api.setSettings({ includeNonPartyTrades: (e.target as HTMLInputElement).checked });
  ($('#opt-mayhem') as HTMLInputElement).onchange = e => void api.setSettings({ showMayhem: (e.target as HTMLInputElement).checked });
  ($('#opt-mayhem-screen') as HTMLInputElement).onchange = e => void api.setSettings({ autoMayhemScreen: (e.target as HTMLInputElement).checked });
  ($('#opt-clickthrough') as HTMLInputElement).onchange = e => void api.setSettings({ clickThrough: (e.target as HTMLInputElement).checked });
  ($('#opt-exclude-areas') as HTMLTextAreaElement).onchange = e => void api.setSettings({ excludeAreas: (e.target as HTMLTextAreaElement).value });
  ($('#opt-assume-owned') as HTMLInputElement).onchange = e => void api.setSettings({ assumePartyOwnsAll: (e.target as HTMLInputElement).checked });
  ($('#opt-comfort') as HTMLTextAreaElement).onchange = e => void api.setSettings({ comfortOverrides: (e.target as HTMLTextAreaElement).value });
  ($('#opt-plans') as HTMLInputElement).onchange = e => void api.setSettings({ topPlans: Math.max(1, Math.min(10, Number((e.target as HTMLInputElement).value) || 5)) });
  ($('#opt-opacity') as HTMLInputElement).oninput = e => void api.setSettings({ opacity: Number((e.target as HTMLInputElement).value) });
  $('#btn-demo').onclick = () => void api.demoToggle();
  $('#btn-shuffle').onclick = () => void api.demoShuffle();
}

function syncSettings(s: Settings) {
  buildSettings();
  document.querySelectorAll<HTMLElement>('[data-profile]').forEach(b => b.classList.toggle('active', b.dataset.profile === s.profile));
  $('#profile-desc').textContent = s.profile === 'auto' ? 'The goal with the best fit for the reachable pool is used; sliders below show the last preset.' : s.profile === 'custom' ? 'Your own weights.' : PROFILES[s.profile]?.description ?? '';
  const active = document.activeElement as HTMLElement | null;
  for (const k of WEIGHT_KEYS) {
    const input = $<HTMLInputElement>(`[data-weight="${k}"]`);
    if (input !== active) { input.value = String(s.weights[k]); $(`[data-wv="${k}"]`).textContent = String(s.weights[k]); }
  }
  ($('#opt-badges') as HTMLInputElement).checked = s.badges.enabled;
  ($('#opt-badges-auto') as HTMLInputElement).checked = s.badges.auto;
  const cal = $('#autocal-status'); if (!cal.textContent || cal.textContent.startsWith('positions:')) cal.textContent = `positions: ${s.badges.calibratedBy === 'none' ? 'defaults (not calibrated yet)' : s.badges.calibratedBy}`;
  const bs = $('#opt-badge-scale') as HTMLInputElement; if (bs !== active) bs.value = String(s.badges.scale);
  ($('#opt-nonparty') as HTMLInputElement).checked = s.includeNonPartyTrades;
  ($('#opt-assume-owned') as HTMLInputElement).checked = s.assumePartyOwnsAll;
  ($('#opt-mayhem') as HTMLInputElement).checked = s.showMayhem;
  ($('#opt-mayhem-screen') as HTMLInputElement).checked = s.autoMayhemScreen;
  ($('#opt-clickthrough') as HTMLInputElement).checked = s.clickThrough;
  const ex = $('#opt-exclude-areas') as HTMLTextAreaElement; if (ex !== active) ex.value = s.excludeAreas;
  const ta = $('#opt-comfort') as HTMLTextAreaElement; if (ta !== active) ta.value = s.comfortOverrides;
  const pl = $('#opt-plans') as HTMLInputElement; if (pl !== active) pl.value = String(s.topPlans);
  const op = $('#opt-opacity') as HTMLInputElement; if (op !== active) op.value = String(s.opacity);
}

// ---------------- click-through hover ----------------
// The window runs with ignore-mouse forwarding enabled (see settings.clickThrough): hovering any
// interactive control turns ignore-mouse off so the control works; everywhere else the game gets the input.
const INTERACTIVE = 'button, input, textarea, select, a, summary, [role="button"], [data-click]';
let overlayIgnore = true;
function setOverlayIgnore(ignore: boolean) {
  if (overlayIgnore === ignore) return;
  overlayIgnore = ignore;
  api.overlaySetIgnoreMouseEvents(ignore);
}
document.addEventListener('mouseover', e => {
  setOverlayIgnore(!(e.target as HTMLElement).closest(INTERACTIVE));
});
document.addEventListener('mouseout', e => {
  const to = (e as MouseEvent).relatedTarget as HTMLElement | null;
  if (!to || typeof to.closest !== 'function' || !to.closest(INTERACTIVE)) setOverlayIgnore(true);
});

// ---------------- wiring ----------------
$('#btn-settings').onclick = () => { settingsOpen = !settingsOpen; ($('#settings') as HTMLElement).hidden = !settingsOpen; };

// click a card title to fold it; the choice is remembered in this browser profile
const COLLAPSE_KEY = 'collapsedCards';
function loadCollapsed(): Set<string> { try { return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? '[]')); } catch { return new Set(); } }
for (const id of loadCollapsed()) document.getElementById(id)?.classList.add('collapsed');
document.addEventListener('click', e => {
  const h = (e.target as HTMLElement).closest('.card > h2') as HTMLElement | null;
  if (!h || (e.target as HTMLElement).closest('button, select, input')) return;
  const card = h.parentElement as HTMLElement;
  if (card.id === 'settings') return;
  card.classList.toggle('collapsed');
  const set = loadCollapsed();
  if (card.classList.contains('collapsed')) set.add(card.id); else set.delete(card.id);
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...set])); } catch { /* ignore */ }
});
$('#btn-min').onclick = () => api.minimize();
$('#btn-close').onclick = () => api.closeWindow();

document.addEventListener('click', async e => {
  const t = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null;
  if (!t) return;
  try {
    if (t.dataset.swap) { t.disabled = true; await api.benchSwap(Number(t.dataset.swap)); }
    else if (t.dataset.trade) { t.disabled = true; t.textContent = 'Sent'; await api.requestTrade(Number(t.dataset.trade)); }
  } catch (err) {
    t.disabled = false; t.textContent = 'Failed';
    console.error('action failed', String(err));
  }
});

api.onUpdate(render);
void api.getSettings().then(syncSettings);
