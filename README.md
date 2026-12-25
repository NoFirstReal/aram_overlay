# ARAM Comp Overlay

Always-on-top window for League of Legends ARAM champion select. It reads the live champion select from the
League client, scores the team composition, and tells you:

- **Your best picks** – every champion you can get right now (your pick, the bench, trades with your party),
  ranked by how much it improves the team for the selected goal.
- **Team plans** – the best coordinated set of bench swaps and trades for you and the people in your pre-made
  party (solo / duo / any stack). Players outside the party are left alone, unless you enable "ask" trades.
- **Ultimate / kit combos** – generic rules reward any knock-up with Yasuo, any AoE lockdown with channelled or
  AoE ultimates, enchanters with hypercarries, engage with Orianna, Galio/Taric/Shen follow-ups, and so on.
- **Comfort picks** – mastery points of you and your party members are read from the client, so plans prefer
  champions each person is strong on.

## Badges on the League client

Besides its own window, the overlay draws small score badges directly over the League client during champion
select: one per bench champion (your delta, the best one highlighted) and one per team row (what the best plan asks
of that player, or your own best move). This is a transparent, click-through window that follows the client
window, so nothing is injected into the client.

The badge positions are found automatically: at the start of every champion select the overlay takes a
screenshot of the client window, locates the bench and team champion icons in it (template matching against the
icons from the client, in a worker thread, about a second) and derives the positions from where they are. The
result is remembered, so the badges are right from the first second of later champion selects, and it adapts if
Riot moves things. ⚙ has **Auto-calibrate now**, the per-champion-select toggle, a badge size slider, and
**Calibrate by hand** (drag *Bench 1* / *Bench 10* and *Row 1* / *Row 5* onto the client) as a fallback.
In debug mode the log reports how many icons were found and with what confidence.

## Run

```bash
npm install
npm start
```

Start it any time; it connects automatically when the League client is running and shows data in champion select.
To try it without the client:

```bash
npm run demo
```

Tests:

```bash
npm test       # unit tests (node:test) for scoring, matching, augment catalog, Mayhem payload
npm run test:dom   # builds, then smoke-tests the shipped renderer bundle headlessly (jsdom):
                   # offer rows, shared-art disclosure, click-through hover, settings wiring
```

## How it works

| Piece | File |
| --- | --- |
| Champion traits (CC, engage, poke, frontline, sustain, burst, DPS, waveclear, knock-ups, AoE, AD/AP, range, flags) | `src/shared/champion_data.ts` |
| Combo rules | `src/shared/synergies.ts` |
| Composition score and goal profiles | `src/shared/scoring.ts` |
| Optimizer: enumerates what the party can arrange and ranks it | `src/shared/analysis.ts` |
| League client (LCU) discovery and REST calls | `src/main/lcu.ts` |
| Champ select / lobby / mastery / ownership reading | `src/main/state.ts` |
| Electron window, polling, IPC, icons | `src/main/main.ts` |
| UI | `src/renderer/` |

The team score is a weighted sum of team totals per trait (with diminishing returns), balance terms (AD/AP mix,
ranged/melee mix, having a real tank), combo points and comfort points. Goal profiles (Balanced, Max CC,
Poke / Range, Frontline / Tank, Wombo Combo, Protect the Carry) are just weight presets; every weight can be
adjusted with the sliders in ⚙.

**Auto goal (default).** ARAM is random, so the overlay does not assume a goal. For every goal profile it
evaluates the best composition you and your party could reach from the current team plus bench, and rates how well
that composition delivers the terms the goal emphasises (0..10 "fit"). The best fit is used for the rankings and
all fits are shown as chips under the goal selector; click a chip or pick a goal in the dropdown to override.
Touching a weight slider switches to custom weights.

Who counts as "party": you, everyone in your lobby, and any teammate whose name the client shows (the client only
reveals names of premades). Plans only reassign those players. Ownership of bench champions is known exactly for
you (from the client) and assumed for party members unless their mastery says otherwise; such plans are marked.

If a friend's mastery cannot be read, list their comfort picks in ⚙: `Name: Ahri, Lux, Morgana`.

**Teammates' best.** For every player on your team the overlay reads champion mastery and the 20 most recent
games from the client (that is all the client exposes per player, no Riot API key needed), keeps the ARAM games, and
builds a per-champion record: games, win rate, KDA. Comfort = mastery blended with that recent ARAM form. Party
members' comfort feeds the plans; everyone's top champions are shown in the "Teammates' best" card, with a green
border when the champion is currently on the bench or in the team. Trade rows also show what the other player has
done on the champion they would receive.

## ARAM: Mayhem — augment advisor, build and counters

The overlay also helps once the game has started, in ARAM: Mayhem (the augment mode, `gameMode: KIWI`) and it is
useful in plain ARAM as well. A **Mayhem · Augments** card appears in ARAM games (toggle it off in ⚙ if you do not
want it) and stays useful from champion select to the Nexus dying:

- **Offer ranking — read from the screen.** Riot never exposes the three offered augment cards — not through the Live Client Data API, not through the LCU — so, like Blitz/Porofessor/iTero/Hexsight, the overlay captures the League window and recognizes the three card icons by template matching (language-independent — no OCR, no language pack). They are scored for your champion (AD/AP scaling, carry/enchanter/frontline synergies), your team and the enemy lineup (Grievous Wounds into healing, armor/MR into their damage type, CC into a carry), your already-picked augments (shared scaling clusters) and the live game (being behind → gold/XP and survival; ahead → snowballing damage). The best one is highlighted, with a Δ against the next best.
  - Requirements: the game must run in **Borderless** or **Windowed** mode (exclusive fullscreen can't be captured), the League window should be on the **primary monitor**, and the first scan downloads the ~285 augment icons once into the app data folder (they are cached, so it works offline afterwards).
  - A chip in the card shows the detection state (`auto ✓`, `scanning…`, `downloading icons…`, `screen blocked`, `screen off`). If detection can't see anything (e.g. exclusive fullscreen), a manual offer-slot editor appears as a collapsed fallback — open it and type or paste the three augments there; everything else keeps working.
  - Toggle it in ⚙ ("Auto-read augment offers from the screen") if you prefer manual entry only; it scans the primary screen every 3.5 s while an ARAM: Mayhem game is running and never sends pixels anywhere.
- **Best picks overall.** Below the offer slots: a live ranking of the strongest augments for the current context,
  refreshed every second — handy from champion select onwards, before the first offer even appears.
- **Picked tray — read from the HUD.** The icons of the augments you already picked stay visible in your HUD; the overlay matches them the same way and confirms a pick only after it has been seen stably in the same spot across several scans (so nothing is added by accident). Picks persist per game, reset automatically on the next game, and can be cleared with a button. If auto-reading is unavailable, click them in manually in the same fallback editor.
- **Build next.** Item recommendations driven by what you picked and by the enemy lineup (damage type, sustain,
  healing), not generic tier lists.
- **Counter play.** Who to punish — their hypercarry/enchanter, the fed enemy from live K/D/A and levels, whether
  they chain CC, whether you lack lockdown, and how to play from ahead/behind.
- **Live data.** Game time, your level, gold, K/D/A, team kills and level averages come from the read-only Live
  Client Data API (`127.0.0.1:2999`, no key, Riot-sanctioned). Milestones for augment picks (Lv 3 · 7 · 11 · 15)
  are shown with the next one highlighted.

Augment data (names, rarities, descriptions, icons, filter tags) is bundled from CommunityDragon at build time, so
it works offline and updates on every March/November patch. Refresh it with:

```bash
npm run fetch-augments
```

(this also rebuilds `src/shared/data/augment_art_groups.generated.ts`, which groups the Large emblem art by pixel
similarity — Riot ships the same artwork under several paths, so URL-identical grouping misses most shared art.
Requires Python 3 with Pillow; the catalog itself works without it, grouping falls back to URL equality.)

Augment icons are bundled from CommunityDragon at build time for scoring, and cached once at runtime for screen recognition (`<userData>/augment-icons/` and `<userData>/augment-icons-large/`). Ability-augment cards (e.g. "Reaping Slash may deal bonus damage") render your own champion's spell icon, so those are matched against Data Dragon spell icons fetched once per patch into `<userData>/ability-icons/` — also a fetch-once, disk-cached lookup, never per scan. Augment scoring is heuristic (no win-rate data exists for
Mayhem that Riot publishes or the client exposes); treat it as a strong second opinion, not an oracle.

Augments that share indistinguishable emblem art (Riot re-encodes the same artwork under several asset paths) are disclosed in the UI: the offer lists the names of all augments sharing that art, and the reason says the card text decides which one. The pick confirmation itself only fires above the recognition threshold for unambiguous art.

**Kayn forms.** The Mayhem transformation bar is shared; 500 progress unlocks it, and *which* form unlocks is decided by which enemy type you damaged more (ranged hits → Shadow Assassin, melee hits → Rhaast, ties on near-even progress break by the last damage type). The overlay reads the enemy lineup and the augments you picked and tells you which form your game is actually funding — and whom to hit on purpose to fill the side you want.

| Mayhem piece | File |
| --- | --- |
| Augment catalog (bundled, generated) | `src/shared/data/augments.generated.ts` (via `scripts/fetch_augments.mjs`) |
| Same-emblem art groups (generated) | `src/shared/data/augment_art_groups.generated.ts` (via `scripts/build_art_groups.py`) |
| Augment types and search | `src/shared/augments.ts` |
| Scoring, offer ranking, build and counter advice | `src/shared/mayhem.ts` |
| Screen capture + icon template matching (auto offers/picks) | `src/main/augment_scan.ts` (capture, icon cache), `src/main/augment_worker.ts` (matcher) |
| Offer-row / picked-icon decision logic (unit-tested) | `src/shared/augment_classify.ts` |
| Live Client Data API reader | `src/main/live.ts` |
| UI card | `src/renderer/renderer.ts` (`#mayhem`) |

## Notes and limits

- The trait table is hand-curated and opinionated; tweak numbers in `champion_data.ts` to taste. Champions
  missing from the table get rough traits from their role tags and are marked "approx." in the UI.
- Trades with non-party teammates need their acceptance; they are off by default.
- The window is always on top and remembers its position. Drag it by the title bar.
- **Click-through mode** (on by default) makes the overlay fully transparent to the mouse while you play — clicks land in the game, never on the overlay. Hovering a control (buttons, checkboxes, the settings panel) temporarily re-enables mouse input so the controls stay usable. Toggle it in ⚙ or with **Ctrl+Shift+M**.
- **Exclude areas**: in ⚙ you can list screen rectangles (one `x y width height` per line, in pixels, `#` comments allowed) that always count as "do not match here" for augment recognition. Use it to hide third-party overlays whose tier-labelled icons sit on the game screen and fool template matching. Example: `1712 96 207 984`.
- Settings live in `%APPDATA%/aram-overlay/settings.json`.

## Debug mode

```bash
npm run debug
```

Writes two files to `%APPDATA%\aram-overlay\` (the exact path is printed on startup):

- `debug.log` – every client request with status and timing, client discovery, each champion select state
  change with the party/ownership/mastery detection, the analysis summary, and every swap/trade action.
- `debug-lcu-snapshot.json` – the latest raw champion select session, lobby, summoner, mastery availability and
  pickable-champion responses next to the computed state and analysis. Share these two files to debug a wrong
  party detection, missing bench champion, or odd ranking.

## Troubleshooting

- **`Electron failed to install correctly`** – npm skipped Electron's install script, or the extractor failed.
  Run:

  ```bash
  powershell -ExecutionPolicy Bypass -File scripts/fix-electron.ps1
  ```

- **Overlay stays on "League client not running"** – the client is found through the `LeagueClientUx.exe`
  command line or the `lockfile` in the install folder. Set `LCU_LOCKFILE` to the lockfile path if the client
  is installed somewhere unusual.
- **Friends show no mastery** – the client does not always expose other players' mastery; use the comfort pick
  overrides in ⚙.
- **The Mayhem card says "screen blocked"** – exclusive fullscreen cannot be captured by any app. Switch League
  to **Borderless** (recommended) or **Windowed** in the video settings, and keep the game on the **primary
  monitor** (multi-monitor capture is a follow-up). If your own overlay covers the offer cards, move it aside —
  the overlay's own area is excluded from matching.
- **The Mayhem card says "downloading icons…"** – the first run downloads the ~285 augment icons once; leave the
  overlay open for a minute on any screen and it will finish (they are cached offline afterwards). If downloads
  keep failing, check that you can open `raw.communitydragon.org` in a browser — or disable screen reading in ⚙
  and use the manual fallback editor.

## Download

Prebuilt Windows packages are on the [Releases page](https://github.com/ebialobrzeski/aram_overlay/releases):

- `ARAM Comp Overlay-<version>-win-x64.exe` – installer (creates a Start menu and desktop shortcut)
- `ARAM Comp Overlay-<version>-portable.exe` – single file, no installation

The executables are not code-signed, so Windows SmartScreen will warn on first launch; choose "More info" →
"Run anyway". Settings and logs live in `%APPDATA%\aram-overlay\`.

## Releasing

Tag and push (the workflow sets the package version from the tag, so bumping `package.json` is optional but keeps
`main` in sync):

```bash
git tag v0.2.0 && git push origin main --tags
```

`.github/workflows/release.yml` runs on the **self-hosted runner on the NAS** (GitHub-hosted runners are not
available for this account): it installs dependencies, runs the tests, cross-builds the Windows installer and the
portable exe with electron-builder, and attaches both to the GitHub release of the tag.

Fallback when the runner is down: `make release TAG=v0.2.0` builds on the NAS over SSH and publishes the same
files (setup in [deploy/nas/README.md](deploy/nas/README.md)). Local build only: `npm run package` → `release/`.

## Contributing and security

Pull requests run the CI workflow on a self-hosted runner, so workflows from outside contributors wait for a
maintainer's approval before they run. Please do not include client logs or snapshots in issues without removing
summoner names first. Vulnerabilities: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Not affiliated with or endorsed by Riot Games. League of Legends and Riot Games are trademarks or
registered trademarks of Riot Games, Inc.
