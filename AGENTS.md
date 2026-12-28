# AGENTS.md — VibeGaffer

Primary context for AI agents working on this repo. Keep it lean: this file replaces the old
per-version handover log. Only the latest state and durable conventions live here.

## Overview

- **What**: FPL intelligence engine — xP projections, squad optimisation, transfers, chips,
  captaincy, live GW, league analysis. Static site on GitHub Pages, no backend.
- **Live**: https://vibegaffer.astraiva.app/ (repo NOT linked from the live product).
- **Data**: GitHub Actions fetchers write `docs/data/*.json`; the client reads same-origin JSON.
- **Optimizer**: HiGHS WASM ILP (jsDelivr CDN) with deterministic greedy fallback.
- **Author**: Tushant Sharma (Astraiva).

## Repo map

| Path | Purpose |
|---|---|
| `docs/app.js` (~4900) | Engine: xP model, ILP (draft + multi-period plan), chips, transfers, planner, league, live, renderers |
| `docs/ui.js` (~1060) | UI orchestration: `VG.init`/`VG.run`/`preloadTabs`, delegated clicks, deadline countdown |
| `docs/data.js` (~320) | FPL transport (`VG.fetch` relay chain), cache, enrichment loaders |
| `docs/index.html` | Markup, CSP, 10 tab shells, sidebar. Cache-busters + badge must equal `package.json` |
| `docs/style.css` | All styles |
| `docs/copilot/fpl-copilot.user.js` | **Built Tampermonkey script — the file users install.** Never edit directly |
| `copilot/copilot.js` | Userscript source (engine embedded at build). `npm run build:copilot` after ANY engine change (a test fails if stale) |
| `docs/data/*.json` | `bootstrap-lite.json` preferred / `bootstrap.json` fallback; `fixtures`, `understat`, `odds`, `recent-form`, `history-priors`, `setpieces`, `elite`, `review`, `model-params`, `defcon`, `afdr`, `elo` |
| `.github/workflows/` | `fetch-data` (deadline-aware), `fetch-understat`, `fetch-history-priors`, `fetch-recent-form`, `fetch-odds`, `fetch-defcon`, `fetch-afdr`, `fetch-elo`, `autotune` (Tue/Fri), `test` |
| `tools/` | `autotune.js` (re-fit constants + bias + calib), `review.js` (compounding followed-advice season), `fetch-elite.js`, `backtest.js`/`backtest-worker.js`/`calibrate.js`, `build-copilot.js` |
| `tools/data/` | Per-GW `elite-gw*.json` + `review-gw*.json` snapshots (inputs to `review.js` / backtest) |
| `tests/run.js` | Regression suite (`npm test`, 438 checks) |
| `worker/` | Optional Cloudflare relay (`src/shared-relay.js` shared; `src/cors-proxy.js` private override) |

## Golden rules

1. **Reuse shared helpers** — `VG.esc`, `VG.isAvailable`, `VG.fixtureInfo`, `VG.fixtureFDR`,
   `VG.teamFixtures`, `VG.fixturesForGW`, `VG.teamFixtureRow`, `VG.pickBestXI`,
   `VG.formationLegal`, `VG.topCaptainCandidates`, `VG.playerName`, `VG.fdrColor`,
   `VG.teamColor`, `VG.transferInfo`, `VG.transferBadge`, `VG.foreignLeagueLabel`,
   `VG.congestionMultiplier`, `VG.predictPriceChanges`, `VG.teamRates`, `VG.fixtureLambdas`,
   `VG.minutesModel`, `VG._negBinPmf`, `VG._poissonFloorDiv`, `VG.playerXPEntry`,
   `VG.teamIdOf`, `VG.validateTransferBatch`, `VG._calibMult`.
2. **Escape API-derived strings before `innerHTML`** (`VG.esc`). Strict CSP; actions via
   delegated `data-action` attributes.
3. **Filter injuries** with `VG.isAvailable(p)` everywhere in selection code.
4. **Change a signature → update every call site** (grep `VG.fn(` in `app.js`, `ui.js`,
   `data.js`, `tests/run.js`, `copilot.js`).
5. **Single sources of truth**: prices → `VG.predictPriceChanges`; per-player fixture →
   `VG.fixtureInfo`; formations → `VG.FORMATIONS` (9 legal shapes); club rule → `VG.TEAM_LIMIT`/`teamIdOf`.
6. **`allXP` is xP-sorted and shared.** Never sort in place — sort a copy.
7. **After every change**: `node -c docs/app.js docs/ui.js docs/data.js` + `npm test`.
   Browser smoke (`python -m http.server 8777 --directory docs`) for UI changes.
8. **PowerShell 5.1 `Get-Content`/`Set-Content` mangles UTF-8** (and adds BOM). Use the Edit
   tool, or `[System.IO.File]::ReadAllText/WriteAllText` with UTF8 no-BOM.

## Engine model (v6 match model, condensed)

`computeFixtureXP(pid, oppTeamId, isHome, fdr)` per fixture:
`VG.teamRates()` (attack/defence from this season's results 65% + Understat xG 35%, shrunk
by `teamK`; FPL-xG fallback when Understat missing/stale; optional ClubElo prior
`eloWeight` 0.15) → `VG.fixtureLambdas` (blends toward market 1X2 and the bookmaker goals
total `totals.point` at `marketWeight` 0.7) → `VG.minutesModel` (shrink start rate by
`startK`, recency blend, availability `chance_of_playing_next_round`, congestion;
`scout_risks[].gameweek` zeroes a whole GW) → channels:
goals/assists (shrunk per-90 × xMins/90 × `attFactor` × `clubMult`, optional aFDR nudge
`afdrWeight` 0.15), CS/goals-conceded (negative-binomial r=11 on `lam.ga`), saves
(Poisson floor /3), DEFCON (Poisson tail at 10 DEF / 12 MID-FWD, dispersion mixture;
when `p._dc` from `defcon.json`: `dcRecentWeight` 0.4 last-5 rate + opponent factor),
bonus & cards (shrunk per-90).
Then: early-season `ep_next` anchor (GW1-3 50%, GW4-5 35%); captain ceiling multiplier
(FWD ≥£8.5 1.18×, MID 1.15×); eliteShare nudge (`eliteWeight`, clamp 0.9-1.25);
position × price-band bias table (`biasBands`/`bias`); calibration curve `calib`
(`_calibMult`, piecewise linear). All constants in `VG.MODEL`; tune via `tools/sweep.sh` /
`tools/autotune.js`, never by guessing.
`VG._projGW` is pinned per fixture in `computeMultiGWXP`, `computePlayerGWProjection`,
`predictedLineups` — direct `computeFixtureXP` calls without it run as GW1.
`allXP` entries carry lean `gwDetails` (`[{gw, xp}]`) for per-GW planners.

**Transfer paths**
- `optimizeTransfers(currentSquad, players, bank, freeTransfers, startGW, nGWs, constraints)`:
  Phase 0 forced (unavailable), Phase 1 free upgrades, Phase 2 hits (break-even, up to
  `hitCap` = `maxTransfers` or FT+2). Default min gain `max(1.0, 0.35*nGWs)`. Exact budget
  (tenths). Enforces max 3 per club with live counts (`teamRoomFor`). Honours constraints:
  `maxPrice`, `minPrice`, `maxTransfers`, `maxEO`, `minEO`, `avoidTeams`, `avoidPositions`,
  `banned`, `locked`, `weights`.
- `computeTransferPlan(...)` greedy multi-week planner (Transfer Plan fallback). Uses banked
  FT roll; marks `boughtInPlan`.
- `VG.optimizePlanILP(picks, allXP, bank, ft, startGW, nGWs, constraints, chipOpts)`
  (async): joint MILP over up to 6 GWs — squad per GW, transfers, FT rollover + hits,
  cumulative budget (selling prices), 2/5/5/3, ≤3/club, legal XI + captain, WC/BB/TC
  binaries. Pool = current 15 + top 12 by xP & top 4 by value per position. **Must be
  solved with `{ mip_rel_gap: 0.01, time_limit: 20 }`** — the default exact search corrupts
  the HiGHS WASM heap on these models (RuntimeError). Returns `null` when HiGHS missing.
  Transfer Plan tab tries it first and falls back to `computeTransferPlan`.
- `VG.validateTransferBatch(currentSquad, outs, ins, { bank })` pre-flight: out must be owned,
  balanced, 15 players, 2/5/5/3, ≤3/club, affordable. Used by the Copilot before every POST.
- `VG.planSquad(...)`: shared transfers + lineup + chips path (web transfer mode + Copilot).
- `VG.optimizeDraftILP` (draft/WC/FH): per-player `x` squad, `s` start, `c` captain, `v`
  vice; bench weight 0.1 (`benchWeightGK` 0.03), captain weight 1.0 (`viceWeight` 0.1).

**Chips** (`evaluateChips` → `_applyChipWindow`): windows GW1-19 / GW20-38
(`VG.CHIP_WINDOW_ENDS`); never re-advise a played chip; one chip per GW; trigger picks
outside the window are dropped and re-placed. Thresholds TC 80, BB 80, WC 50, FH 35; the
non-DGW TC exception (capGWXP ≥8.5 & FDR ≤2 → 85, ≥9.0 & FDR ≤3 → 82); `freeHitGain`
measures a free 15 vs your best XI. 3+ dead slots → Wildcard first.

**Calibration & learning** (`tools/autotune.js`): coordinate descent over `GRID`
(startK, teamK, xgWeight, marketWeight, cameoPrior, bonusK, dcK, gaDispersion,
eliteWeight, captainEliteWeight, benchWeight); fits `bias` (pos × price band, clamp
[0.88,1.18]); fits `calib` (xp bins, clamp [0.85,1.22]); accepts only if fit improves and
holdout (last 2 GWs) does not get worse. Publishes `docs/data/model-params.json`.

## Self-improvement (weekly, `autotune.yml` Tue/Fri)

1. `tools/fetch-elite.js`: top 200 of the overall league — own/start/cap shares, chips, transfers → `docs/data/elite.json` (+ `tools/data/elite-gw*.json`).
2. `tools/review.js [entry]`: compounding "followed-advice" season (own squad/bank/FT/chips) scored vs manager, average, top 200; lessons → `docs/data/review.json` (shown in Strategy tab).
3. `tools/autotune.js`: re-fit constants/bias/calib on finished GWs with holdout guard.

## FPL Copilot (Tampermonkey)

- Source `copilot/copilot.js`; build embeds `docs/app.js` + `docs/data.js` unchanged; script
  lives at `docs/copilot/fpl-copilot.user.js`; install/update URL
  `https://vibegaffer.astraiva.app/copilot/fpl-copilot.user.js`; `@version` = package version.
- Runs in the user's signed-in session. FPL API via `unsafeWindow.fetch` (`pageFetch`).
  Reads `/api/me/` + `/api/my-team/{entry}/`; writes `POST /api/my-team/{entry}/`
  `{chip, picks}` and `POST /api/transfers/` `{chip, entry, event, transfers:[...]}`.
- Tabs: Week (Run weekly: last result → top 200 → prices → news → your players → plan →
  one confirmation to apply), Plan, Squad, Review, Auto. Autopilot: lineup/captain always
  on; `autoTransfers`/`autoChips` off by default; acts within last `autoWindowH` hours
  (default 12, max 24), once per GW (`db.done`); WC/FH need 15/6 xP gain; hits limited by
  `maxHits` (default 0).
- A transfer save always re-saves the best XI/bench/captain for the new squad.

## Shared helper reference

`VG.esc(v)` · `VG.isAvailable(p)` · `VG.fixtureInfo(f, teamId)` → `{isHome, oppId, oppName, fdr}` ·
`VG.teamFixtures(fixtures, gw, teamId)` · `VG.fixturesForGW(fixtures, gw)` ·
`VG.teamFixtureRow(teamId, startGW, nGWs, fixtures)` · `VG.pickBestXI(squad, key)` →
`{formation, starting, bench, byPos, startingXP}` · `VG.topCaptainCandidates(starting, key)`
(attackers first + top-200 captain share) · `VG.playerName(p)` · `VG.fdrColor(fdr)` ·
`VG.teamColor(x)` · `VG.transferInfo(p)` · `VG.transferBadge(t)` ·
`VG.computeEffectiveOwnership(allXP)` · `VG.estimateRankImpact(pt, opts)` ·
`VG.clampHorizon(nGWs, startGW)` / `VG.remainingGWs(gw)` · `VG.teamIdOf(x)` ·
`VG.validateTransferBatch(...)` · `VG.optimizePlanILP(...)` async ·
`VG.freeHitGain(squad, allXP, fixtures, gw)`.

## UI tabs (10)

Squad · Briefing · Live · Compare · Prices · Fixtures · Differentials · Transfer Plan ·
League · Strategy. Sidebar "Advanced: transfer limits" sends `maxTransfers`, `maxBuyPrice`,
`minEO`, `avoidTeams`, `playerPrefs` (e.g. `Haaland x1.2, Saka lock, Palmer ban`).
`VG.run` tries `loadSquad` first; 404 pre-deadline → draft mode; other errors retry (3).

## Data fetchers & third-party sources (do NOT remove)

FPL API (`bootstrap-static`, `fixtures`, `event/{gw}/live`, `entry/{id}` (no `history`),
`entry/{id}/history`, picks, `leagues-classic/{id}/standings`, `element-summary/{id}`) ·
The-Odds-API (optional `ODDS_API_KEY`) · Understat (EPL + 4 foreign leagues; headers needed;
if empty keep last good file, exit 0 with `::warning::`; `_staleDays` >14 days → team/
forecast ignored, FPL-xG fallback) · FBref · vaastav history CSVs · **FPL-Core-Insights**
(`data/{season}/playerstats.csv` → `defcon.json`) · **aFDR** from per-GW live points →
`afdr.json` · **ClubElo** (`api.clubelo.com` → `elo.json`; optional, absent = no prior).
Borrowing policy: ideas free, re-implement from public data; cite inspiration; no paywalled
scraping. Relay: `VG.SHARED_RELAY` = `https://vibegaffer-relay.sharma-tushant.workers.dev`
(auto, no consent); private override in localStorage `vg_proxyURL`; free public relays need
one-session consent. FPL team ids change per season; stable key is franchise `code`.

## Testing & release

- `npm test` (438 checks) · `npm run check` (node --check) · `npm run build:copilot`.
- Release: bump `package.json`; bump 4 cache-busters (`app.js?v=`, `data.js?v=`, `ui.js?v=`,
  `style.css?v=`) + header badge in `docs/index.html`; update Handover below; `node -c`;
  `npm test`; rebuild copilot; commit `v{major}.{minor}: desc`; `git pull --rebase origin main`;
  tag `v{major}.{minor}.0`; push main + tag.

## Known issues / gotchas

1. Greedy fallback misses the global optimum when HiGHS fails to load.
2. Tests installing synthetic team strengths must restore by value (undefined → NaN cascade).
3. Pre-season live API returns `elements: []` until the first deadline.
4. `bootstrap-lite.json`/`odds.json` 404 pre-season is expected noise.
5. HiGHS WASM: multi-period plan model needs `mip_rel_gap` (see Engine model).
6. Cache-busters + badge must match `package.json` (CI checks); Git may add CRLF on Windows.
7. After `git pull --rebase`, local data files may lag the remote bot commits (data refreshes
   every few hours); stale `docs/data` can produce stale prices/fixtures in local tests —
   `git pull --rebase origin main` before diagnosing.

## Handover (volatile — current state only)

- **Current version**: v6.9.1 (438 tests). Docs cleanup: README condensed (~5 KB) with the
  Copilot path/install URL at the top; AGENTS.md condensed to this lean file (old
  UPSTREAM_REVIEW.md, worker/README.md and dev-harness.js removed); sidebar now has an
  **Install FPL Copilot (Tampermonkey)** link to `copilot/fpl-copilot.user.js`. Recent
  shipped highlights since v6.0:
  - **v6.9.0**: calibration curve (`fitCalib` → `MODEL.calib`), CBIT DEFCON feed
    (`defcon.json` + `dcRecentWeight` 0.4 + opponent factor), aFDR nudge (`afdr.json`,
    `afdrWeight` 0.15), ClubElo prior (`elo.json`, `eloWeight` 0.15), per-player prefs
    (`banned`/`locked`/`weights`, sidebar `playerPrefs`), multi-period plan ILP
    (`VG.optimizePlanILP`, Transfer Plan tab first choice), `gwDetails` on allXP.
  - **v6.8.0**: `scout_risks[].gameweek` zeroes minutes; ILP vice-captain + benchGK weight.
  - **v6.7.x**: exact budget (no +0.1 tolerance; `validateTransferBatch` bank check);
    chip-window guard (no out-of-window trigger picks); stale Understat ignored;
    formations 5-2-3 & 3-6-1; market goals-line blend; `freeHitGain`; horizon-scaled
    transfer bar; captaincy attackers-first + top-200 share.
  - **v6.5–6.6**: ceiling captaincy, transfer re-saves XI, self-learning card, weekly
    autotune bias table (pos × price band), captainEliteWeight, autotune grid widened.
- **Backlog**: extend plan ILP to Copilot `computePlan` + Free Hit inside it; CBIT split
  DEF vs MID; tune `afdrWeight`/`dcRecentWeight`/`eloWeight` in the autotune GRID once
  feeds have history; per-player prefs in Copilot; GK clean-sheet calibration (CS ratio
  ~0.86) and £6.5-8.5m band.
- **Data notes**: `defcon.json` (366 players, GW ≤17) and `afdr.json` (20 teams, 16 GWs)
  committed; `elo.json` is fetched by the Action when `api.clubelo.com` is reachable.
