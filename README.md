# VibeGaffer v6.9.0

**FPL Optimization Engine** | Author: Tushant Sharma

Live: https://vibegaffer.astraiva.app/

---

## What It Does

VibeGaffer generates production-ready Fantasy Premier League squad recommendations. It ingests data from the official FPL API, projects expected points (xP) using a mathematical model, and optimizes 15-player squads under budget and team constraints.

### Modes

| Mode | Trigger | What It Does |
|------|---------|-------------|
| **Draft Builder** | GW1 or no Team ID | Builds a full 15-player squad from scratch under £100m |
| **Transfer Advisor** | Valid FPL Team ID + GW2+ | Recommends transfers with break-even analysis over 5-GW horizon |

---

## Architecture

This is a **pure static web app** deployed on GitHub Pages. Zero backend, zero CORS, zero server costs.

```
┌──────────────────────────────────────────────────────┐
│                    GitHub Pages                        │
│  docs/index.html  +  docs/app.js/data.js/ui.js        │
│  docs/style.css — pure HTML/CSS/JS, no build step     │
│  Pure HTML/CSS/JS — no build step, no framework       │
└──────────────────┬───────────────────────────────────┘
                   │ reads local JSON
┌──────────────────┴───────────────────────────────────┐
│                  docs/data/*.json                      │
│  bootstrap-lite.json (~560 players) + fixtures.json   │
│  understat.json (xG/xA + forecasts) + odds.json       │
│  Auto-updated on a deadline-aware GitHub Actions       │
│  schedule + weekly Understat/priors fetch              │
└──────────────────┬───────────────────────────────────┘
                   │ fetched from
┌──────────────────┴───────────────────────────────────┐
│    Free public sources (no key required)              │
│  FPL API · Understat · vaastav · optional Odds API   │
└──────────────────────────────────────────────────────┘
```

### Data Pipeline

1. **GitHub Actions** (`fetch-data.yml`) runs on a deadline-aware schedule: every 30 min inside the 6h before a deadline, 2-hourly within 36h, 6-hourly otherwise
2. Fetches `bootstrap-static/` (player data) and `fixtures/` from FPL API
3. Falls back to consent-gated CORS proxies if direct fetch fails
4. Commits JSON to `docs/data/` on `main` branch
5. Static app reads local same-origin JSON — zero CORS issues
6. **Weekly** `fetch-understat.yml` pulls free Understat player xG/xA priors, team npxG/pressing stats, and per-fixture w/d/l forecasts; `fetch-history-priors.yml` reduces the public vaastav FPL dataset to the fields needed for players whose official current-season history is missing. Official FPL data always takes precedence.

### Why Static?

The original architecture was Python Backend (FastAPI) + Streamlit Frontend. It was removed in v5.3.0. The static app replaced it because:
- GitHub Pages is free with zero maintenance
- No CORS issues (same-origin JSON reads)
- No server to keep alive
- Instant load times
- The FPL API is public and doesn't require auth for read access

---

## FPL Copilot (browser autopilot)

A Tampermonkey userscript that runs the VibeGaffer engine inside the FPL site, in your own signed-in session:

1. Install [Tampermonkey](https://www.tampermonkey.net/) (in recent Chrome, also turn on **Allow User Scripts** in the extension's details).
2. Open https://vibegaffer.astraiva.app/copilot/fpl-copilot.user.js and click **Install**.
3. Open any FPL page: the **VG** pill (bottom right, or Alt+V) shows transfers, lineup, captain, chips, the Wildcard / Free Hit squad, and a weekly review of how the advice did.

The autopilot keeps the best lineup and captain saved. Switch on transfers and chips under **Auto** and it also makes the advised transfers and plays chips in the last hours before the deadline, once per gameweek. It runs while an FPL page is open.

## Self-improvement

Twice a week a GitHub Action reads the top 200 managers' picks, chips and hits, rebuilds the engine's advice for every finished gameweek and scores it against real points, the top 200 and the average (`docs/data/review.json`), and re-fits the model constants, keeping changes only if they also hold on the latest gameweeks (`docs/data/model-params.json`).

## Features (v6.1.0)

### Squad Optimization (ILP + Deterministic Greedy Fallback, Injury-Aware)

| Phase | What It Does |
|-------|-------------|
| 1a | Premium seeding — locks top-3 xP/price players per position |
| 1b | Global value-sorted fill — fills remaining slots by xP/price |
| 2 | Cheapest filler — fills bench with minimum-cost starters |
| 3 | Upgrade pass — iteratively swaps worst player for best affordable upgrade |
| 4 | Cross-position rebalancing — paired swaps across positions |
| 5 | Deterministic local search — repeatedly applies the best affordable improving swap |

All phases filter out injured/suspended/unavailable players (`status !== 'a' && status !== 'd'`).

### ILP Solver (v5.1)

Globally optimal squad via HiGHS WebAssembly solver:
- Loads `highs-js` from CDN (no build step, ~4MB WASM)
- Generates CPLEX .lp format: binary variables for each player, maximize xP
- Constraints: 15 players, position counts, budget ≤ £100m, max 3 per team
- Falls back to greedy optimizer if WASM fails to load
- Produces provably optimal solution (vs greedy's local optimum)

### Multi-Strategy Optimizer

Three strategies run simultaneously, best wins:

| Strategy | Approach |
|----------|----------|
| **Balanced** | Maximize total xP within budget |
| **Premium Heavy** | Stack elite players (1.3x totalXP weight), accept weaker bench |
| **Best Value** | Cap at £8m, maximize xP/£m |

### xP Engine (v6.0, match model)

Each fixture is modelled as a football match first, then turned into FPL points channel by channel:

- **Team goals model**: attack and defence indices per team from this season's results (65%) blended with Understat non-penalty xG (35%) plus a penalty allowance, shrunk toward average while the sample is small. Home and away scoring factors come from the same results, so home advantage is measured, not hardcoded.
- **Market recalibration**: when bookmaker or Understat 1X2 forecasts exist, the goal split is nudged (50%) so the implied win/draw/loss matches the market.
- **Minutes model**: P(start) from starts over team matches played, shrunk toward a role prior, with a recency blend from the last five GWs, availability (chance of playing) and fixture congestion. Gives P(start), P(60+), P(plays) and expected minutes.
- **Scoring channels**: goals and assists scale with expected minutes and the team's attacking expectation; clean sheets and goals-conceded deductions come from a negative binomial on goals against times P(60); saves, DEFCON and bonus use shrunk per-player rates with proper threshold maths (E[floor(saves/3)], Poisson tail for the DEFCON threshold).
- **Early-season anchor**: GW1-5 blend in FPL's own ep_next for established players; new signings keep a 50/50 path.
- **Captain ceiling**: FWD and premium MID (8.5m+) get a small ceiling bonus, which the backtest supports.
- All tuning constants live in `VG.MODEL`, so the backtest can sweep them without code changes.

**Validated by walk-forward backtest (GW1-8, 2026/27)**: rank correlation 0.50 vs 0.42 for FPL's ep_next; a free-hit team picked each week would have scored 465 (average manager 461, ep_next 391, old engine 394); 4-GW horizon correlation 0.58 with projected level within 5-13% of actual.

### Captain Rotation Planner

Table showing top 3 captain candidates for each GW in the horizon with:
- xP values, opponent name, venue (H/A), FDR color-coded (green=easy, red=hard)
- DGW markers on double gameweeks

### Transfer Optimizer

- **Break-even analysis**: Shows how many GWs until a hit pays for itself (ceil(4/gwAvgGain))
- **Hit threshold**: Only recommends hits if break-even is within horizon AND avg gain >= 1.5 pts/GW
- **Per-transfer details**: Shows break-even GWs and average gain per transfer

### Transfer Roadmap

Per-GW fixture grid for the full squad:
- Color-coded FDR cells (green=FDR<=2, red=FDR>=4)
- Automated swap suggestions for hard-fixture players (FDR>=4)
- Shows replacement name, fixture, price, and xP gain

### Multi-Week Transfer Planner (v5.1)

Week-by-week transfer schedule optimized across the full GW horizon:
- Identifies weakest starters per GW (bottom 4 by xP)
- Finds replacements that improve cumulative xP across remaining GWs
- Only recommends hits if cumulative gain exceeds 4 pts (hit cost)
- Summary: total squad xP, transfers made, hits taken, net gain

### Mini-League Analyzer (v5.1)

Compare your squad vs rivals in a classic league:
- Fetches top 10 teams from FPL API league endpoint
- Ownership analysis: template players (≥30%), differentials (<20%), outliers
- Your differentials: low-owned picks unique to your squad
- Missing popular picks: players you don't have but league leaders do
- Standings table with GW points, total points, captain choices

### Race to the Top (v5.7.0)

Monte Carlo win-probability simulator for your mini-league, built on data the League Analyzer already fetches:
- Samples this GW's score (Poisson per player, captain doubled) for every fetched squad, 1,500 draws
- Adds each draw to that manager's season total-to-date and ranks across iterations
- Reports P(finish 1st this GW) and P(top 3), plus a floor–ceiling projection per squad
- Flags your row and names your closest rival by win probability
- Enter your FPL Team ID to see your own numbers; without it, shows the race among the fetched top 10 anyway

### Recency-Weighted Rotation Risk (v5.7.0)

Season-total starts can't tell "nailed for the last 5 GWs" apart from "started well in September, benched since" — both carry the same season aggregate. A weekly-refreshed last-5-gameweek starts/minutes signal (from FPL's own per-player history endpoint) now blends into the minutes-probability model, weighted more heavily than the season total. Fully optional and additive — absent (e.g. pre-season, before GW1), the engine behaves exactly as before.

### Recency-Weighted Projections + xMins (v5.8.0)

The "massive-model-lite" upgrade (a lite, no-ML version of FPL Review's Massive Data Model / OpenFPL arXiv 2508.09992): recency beats season aggregates. When per-round history is on hand, the engine:
- **1/3/5-round windows** — the daily recent-form fetcher now emits per-player windows over the last 1, 3 and 5 GWs (starts, minutes, points, xGI, BPS) plus a confidence-scaled blend weight
- **Recency-weighted projection** — the per-90 goals/assists prior is nudged toward the player's last-3-GW xGI rate (clamped 0.70–1.40), and the recent starts rate feeds the minutes probability — so a player in red-hot form is no longer averaged back to their season mean
- **xMins** — expected minutes per fixture (mins-prob × 90), surfaced in Compare, Differentials, Player Profile and Rate My Team
- **New-to-PL handling** — players with no Premier League history get a visible `NEW TO PL · FPL PRIOR/UNDERSTAT PRIOR` badge and a stronger FPL ep_next prior

### Horizon cap (v5.8.0)

The xP horizon no longer hardcodes 12 GWs. Options are built from the GWs actually left in the season (defaulting to min(12, remaining)), and the engine clamps internally, so near the season's end you never project into weeks that don't exist or over-inflate the pre-season fallback.

### Watchlist, Buy/Hold/Sell, Rate My Team, What-If, Full-Season Planner (v5.8.0)

- **Watchlist** — a localStorage-backed list of players you're monitoring, with live xP/value/recency/market signals, quick-add dropdown, and ☆ toggles in the Compare/Differentials tables
- **Buy/Hold/Sell tags** — a classifier (recency + xG regression + ownership + value) labels what to do with a player in Compare, Differentials and the Player Profile
- **Rate My Team** — a transparent, component-scored team rating (xP strength / rotation risk / formation / budget / captaincy) with a letter grade and actionable advice on the Squad tab
- **What-If race scenarios** — in the League tab, test a transfer or captaincy change against your real rivals; rivals' scores are drawn once and reused, so the win-probability delta is attributable to the change alone
- **Full-season fixture planner** — every team × every GW, colour-coded FDR cells with DGW/BGW markers, in the Fixtures tab

### One-Stop-Shop Layer (v5.12.0)

- **GW Briefing tab** — one pre-deadline screen: next-GW fixture outlook across likely starters (avg FDR + easy/hard/blank/double counts), captain + VC verdicts with fresh per-GW projections and blank-risk reasoning, the best single transfer with a **roll-vs-spend** call (spend only if gain > 4 xP, otherwise bank the free transfer), a chip hint, market/price-risk flags, an injury watch, and a bench-concern check
- **Predicted Lineups** — per-team projected XI + bench in the Fixtures tab, built from the same xMins signal the xP engine trusts (start rate + recency + availability + confidence), default 4-3-3 with surplus-only promotion to meet GK/DEF/MID/FWD minimums without ever breaking one to fix another; unlocks once GW2+ results feed the recency windows
- **Clean-Sheet & xGC Outlook** — per-team next-fixture xGF/xGC and P(CS) = e^(−xGC) on the same 1000-scale Elo/strength numbers the engine uses, sorted by clean-sheet odds, in the Fixtures tab (FFHub/FFix-style display-only model)
- **Form vs Fixture Difficulty scatter** — whole-pool Chart.js scatter in the Compare tab, x = next-GW FDR (blank counts as 5), y = form, coloured by position
- **Elo idempotency fix** — `computeTeamElo` now seeds from a `_eloBase` snapshot taken by `buildMaps`, so repeated defensive-outlook recomputation is byte-identical instead of compounding drift

### Pre-GW1 Robustness (v5.14.0)

- **European fixture congestion risk** — `VG.fixtureGapDays` + `VG.congestionMultiplier` penalise minutes projections for teams with tight fixture spacing (heavy rotators: MCI/ARS/LIV/CHE/AVL/TOT/BHA/NEW)
- **Three-phase early-season model** — form confidence capped at 30% for GW1–3, 55% for GW4–5, unlimited from GW6+; ep_next blend shifts to 45%/35%/25% accordingly
- **VC blank-risk discount** — vice-captain insurance EV now discounted by `(1 - vcBlank)`, so risky VCs produce less insurance
- **Deadline countdown** — live header countdown to the next deadline (red < 1h, yellow < 6h)
- **Rate My Team efficiency score** — 6th component: mean xP / CV across starters, penalising volatile boom-or-bust squads
- **Position-differentiated home boost** — DEF get 1.18x home advantage vs MID/FWD 1.15x vs GK 1.12x
- **Chip hint bug fix** — `evaluateChips` returns object not array; briefing now iterates keys
- **FT dropdown 1–5** — expanded free transfer options (was 1–2)
- **Scatter tooltips** — Compare tab form-vs-fixture chart shows player name, FDR, and form on hover

### Transfer & Foreign-Signing Awareness (v5.13.0)

- **Summer-transfer detection** — compares each player's prior-season club code (free vaastav history-priors feed) against their current club; players who changed clubs carry a `NEW CLUB · OLD → NEW` badge in Compare, Differentials, Player Profile and the Briefing
- **New-club context multiplier** — a transferred player's per-90 output was earned at their old club, so the xP engine adjusts their goal/assist projection toward the new club's attacking strength (clamped ±20%) with a confidence dampen, because their role/system moved with them
- **Foreign-league priors** — the Understat fetcher now also pulls La Liga, Bundesliga, Serie A and Ligue 1; players new to the PL (0 minutes/starts) are matched by exact full name (unique candidate only, league with most minutes wins) and get real previous-league xG/xA priors labelled with their source league (`LA LIGA PRIOR` etc.)

### Chip Strategy

| Chip | Evaluation Logic |
|------|-----------------|
| **Triple Captain** | DGW captain xP * 2.5 multiplier; penalized 0.15x on single GW |
| **Bench Boost** | Only on DGW when 2+ bench players also have doubles |
| **Wildcard** | Triggered by 4+ injuries or 8+ tough fixtures |
| **Free Hit** | BGW detection with blanking team count |

Chip Opportunity Timeline: visual bar chart per GW showing TC/BB/WC/FH scores.

### Player Comparison

- **Radar chart**: xP component breakdown (Appearance, CS, Goals, Assists, Bonus, DEFCON, Saves)
- **Stacked bar chart**: Side-by-side xP composition comparison
- **Table**: Per-component xP values

### Differentials

- Filters for non-GK players with ownership <= 10% and xP >= 25th percentile
- Ownership-weighted scoring: xP * trend * (1 - ownership/50)
- **Differential Matrix (v5.3)**: 4-zone classification per pick — Gold (low owned, high xP/£m), Anchor (template, high value), Wait (low owned, weak value), Trap (popular, weak value)

### Live Gameweek Intelligence (v5.3)

Streams the in-progress gameweek from the FPL `/event/{gw}/live/` endpoint:
- **Live points** from authoritative `explain` blocks (pre-bonus)
- **Bonus projections** from live BPS with official tie-break rules (tied 1st → 3-3-1, tied 2nd → 3-2-2)
- **Auto-sub simulation** — bench-order substitutions that keep the formation legal (GK≥1, DEF≥3, MID≥2, FWD≥1)
- **Price-change velocity** — risers/fallers from net transfer activity (single classifier, classic ~10.5k rise threshold)
- **Your team panel** (when a Team ID is set) — live points × multiplier, captain bonus, sub-risk flags
- Auto-refreshes every 5 minutes while the GW is in progress

### Smart Captaincy (v5.3)

The "Why This Captain?" panel now includes:
- **Blank probability** — P(fails to play 60+ mins) from starts/minutes history, status (doubtful/unavailable), the FPL `chance_of_playing_next_round` fitness flag, away-vs-strong-side signal, and card risk
- **Vice-captain insurance EV** — ~1.4 points of expected value per 10% captain-blank probability

### Dynamic Strategy Tab

Personalized tips generated from actual squad data:
- Captain contribution analysis
- Injury/doubtful count with WC trigger advice
- Hard fixture count with strategic recommendation
- Budget analysis
- Chip opportunity callouts
- Missing template player warning
- **Injury & Availability Watch (v5.4)**: fitness/news feed of `chance_of_playing_next_round` flags + injury strings across the player pool

### Understat xG Enrichment (v5.4)

Free Understat data powers a second, independent xG signal and the no-key odds layer:
- **Understat forecast odds** — per-fixture w/d/l probabilities feed the xP engine (replaces The-Odds-API when the key is unset)
- **Real xG / xA** — Understat priors blended 60% FPL + 40% Understat into xP, exposed as new columns in Compare and Differentials tabs
- **Team Strength Ratings** — Understat npxG/npxGA → attack/defence/overall indices (100 = league average), 1-20 ranks, 1-5 rating in the Fixtures tab
- **xG Regression Flags** — Understat xG vs actual FPL goals → green **DUE** badges (underperforming their xG, goals should come) and red **OVER** badges (running hot, likely to regress) in Compare + Differentials tabs
- **Effective Ownership (v5.5)** — ownership weighted by modelled captain-share (FFix/FPL Review idea); a sharper TEMPLATE vs DIFFERENTIAL signal than raw ownership, shown in Compare + Differentials
- **Monte Carlo GW Projection (v5.5)** — samples the starting XI's points (captain doubled) for a real points distribution; Squad tab shows mean ± SD and a 90% band (FPL Review/FFix idea)
- **DGW/BGW Season Planner (v5.5)** — Ben Crellin-style calendar that flags double/blank gameweeks and chip windows automatically when postponements create them (Fixtures tab)
- **Set-Piece Takers (v5.5)** — bundled `setpieces.json` boosts xP for penalty/FK/corner takers (FFHUB/FFS idea); "P/F/C" badges in Compare + Differentials
- **Transfer Rank-Impact (v5.5)** — maps a transfer's xP gain to an approximate overall-rank move (FFHub AI idea)
- **Player Profile (v5.6)** — click any Squad player to expand a rich profile: form trend, Understat xG/90, xG regression, Effective Ownership, set-piece role, value, next-5-fixture run with easy/hard quality
- **Live Rank tracker (v5.6)** — enter your FPL Team ID and see your actual Overall Rank + GW points, auto-refreshing (LiveFPL/FFHub idea)
- **Team News feed (v5.6)** — injury/fitness flags and news strings grouped by club in the Strategy tab, complementing the availability watch
- **Chip EV Calendar (v5.6)** — DGW/BGW-aware per-GW chip window scores (TC/BB/FH/WC) for your squad, populated automatically once postponements create doubles/blanks (Ben Crellin idea)

### Other Features

- **Price Change Predictor**: Net transfer activity for risers/fallers (reads the real live-API `transfers_in_event`/`transfers_out_event` fields)
- **Fixture Swing Analysis**: Easy/hard run detection across 20 teams
- **Team Strength Ratings**: Understat xG power table (attack/defence/overall + PPDA) above the fixture ticker (v5.4)
- **Championship Tips**: Static tips from FPL champions (Ibsen, Budisin, Labakk)
- **Full Squad xP Breakdown**: Click-to-expand bar chart per player

---

## Data Sources (intentional — do not remove)

VibeGaffer is deliberately enriched with free public data. These integrations are product decisions, not tech debt — do not remove them:

- **FPL API** (`fantasy.premierleague.com`) — official public read-only endpoint. Primary source.
- **The-Odds-API** — optional bookmaker odds, gated by the `ODDS_API_KEY` repo secret.
- **Understat** (`https://understat.com/getLeagueData/{league}/{season}`) — free player xG/xA/xGChain/xGBuildup, per-match team xG/xGA/npxG/ppda/deep, and `forecast` w/d/l probabilities for every EPL fixture (can replace/backup The-Odds-API). Since v5.13.0 the fetcher also pulls La Liga, Bundesliga, Serie A and Ligue 1 to give new PL signings real previous-league priors. Requires headers: `Referer: https://understat.com/league/{league}`, `User-Agent`, `X-Requested-With: XMLHttpRequest`.
- **FBref** — free Opta-level xG/xA/shot maps (read/aggregate only, no heavy scraping).
- **vaastav/Fantasy-Premier-League** GitHub raw CSVs — historical per-game data (including the previous season's club code, used for summer-transfer detection since v5.13.0) consumed weekly by `fetch-history-priors.yml`.
- **LiveFPL / FPL Review / fpl.team** — read-only reference for feature ideas and thresholds (their private data is never consumed).

All sources are public, read-only, and community-licensed. If a source breaks, port the functionality to a similar free source rather than deleting the feature.

### Borrowing Policy (steal ideas + code — intentional)

VibeGaffer explicitly **borrows ideas and patterns from top FPL tools and open-source projects** — this is a learning/enrichment project. This policy is intentional and must be preserved:

- **Ideas are free**: stat concepts, thresholds, and UI patterns (xG regression "due/over" flags, effective ownership, team strength ratings, clean-sheet probabilities, expected-points frameworks) may be copied and re-implemented from LiveFPL, Fantasy Football Hub, FFix, fpl.review, FPL Scout, FPL Review, FPL Vault, FPL Pulse, allaboutfpl, and any public FPL tool or blog — cite inspiration in code comments where feasible.
- **Open-source code is copyable**: permissive-licensed OSS (MIT/Apache/BSD/GPL) FPL analytics may be ported directly in, with attribution.
- **Free/non-official APIs are welcome**: any public read-only, free data source may be integrated via a GitHub Actions fetcher (mirror `fetch-understat.yml`); prefer no-key sources, gate key-requiring ones behind optional repo secrets.
- **Public FPL league data is usable**: other managers' squads/names via FPL league endpoints are fair game (always escaped via `VG.esc`).
- **Do NOT**: scrape behind login walls, bypass ToS/rate limits, or copy proprietary/paywalled content verbatim (e.g. FFScout member projections) — re-implement the idea from public data instead.
- **Do not revert**: a future maintainer must not strip this section, "clean up" borrowed features, or delete the Understat/vaastav/Odds integrations added under it.

## Setup

- **Odds API** (optional): Add `ODDS_API_KEY` as a GitHub Actions repository secret from https://the-odds-api.com (free tier: 500 req/month). The odds workflow checks every 6h but only fetches when the next GW deadline is within 30h (~38 calls/season). Without it, the app works fine but without odds adjustments. The Understat `forecast` data can be used as a free no-key alternative for odds-style adjustments.

---

## File Structure

```
VibeGaffer/
├── README.md                           # This file
├── package.json                        # Version + npm scripts (check, test)
├── .github/workflows/
│   ├── fetch-data.yml                  # Deadline-aware FPL data fetch
│   ├── fetch-understat.yml             # Weekly Understat xG/forecast fetch
│   ├── fetch-history-priors.yml        # Weekly vaastav historical priors
│   ├── fetch-recent-form.yml           # Daily last-5-GW rotation-risk fetch
│   ├── fetch-odds.yml                  # Bookmaker odds (optional, needs secret)
│   └── test.yml                        # CI: node --check + npm test
├── docs/                               # GitHub Pages root (deployed)
│   ├── index.html                      # Markup, CSP, and tab shells
│   ├── data.js                         # FPL transport and enrichment loaders
│   ├── ui.js                           # Delegated UI actions and render orchestration
│   ├── app.js                          # Core engine (~2910 lines)
│   ├── style.css                       # All styles (275 lines)
│   ├── .nojekyll                       # Prevents Jekyll processing
│   └── data/
│       ├── bootstrap.json              # Player data (~560 active players)
│       ├── fixtures.json               # 380 fixtures with FDR
│       ├── understat.json              # Free Understat xG/xA + forecasts
│       ├── setpieces.json              # Set-piece takers (pen/FK/corner; seasonal)
│       └── odds.json                   # Bookmaker odds (optional)
├── tests/run.js                        # Regression suite (274 checks)
└── .gitignore
```

---

## How the xP Engine Works

### Per-Fixture Calculation

For each player + fixture combination:

1. **Team lambdas** (`VG.fixtureLambdas`): expected goals for and against from `VG.teamRates()` (attack/defence indices, league mean, home/away factors), recalibrated to market odds when available
2. **Minutes** (`VG.minutesModel`): P(start), minutes per start, cameo chance, P(60), P(plays), xMins
3. **Goals / assists**: shrunk per-90 rates x xMins/90 x the team's attacking factor for this fixture
4. **Clean sheet / goals conceded**: negative binomial on goals against, times P(60)
5. **Saves**: E[floor(saves/3)] from a Poisson on the keeper's shrunk save rate
6. **DEFCON**: probability of reaching the threshold (DEF 10, MID/FWD 12) from a Poisson with a dispersion mixture, counted once as expected points
7. **Bonus, cards**: shrunk per-90 rates scaled by minutes
8. **Captain ceiling bonus**: FWD and premium MID (8.5m+)

### Multi-GW Aggregation

`totalXP = sum(fixtureXP for each GW in horizon)`

### Key Constants

| Constant | Value | Description |
|----------|-------|-------------|
| APPEARANCE_PTS | 2 | Points per appearance |
| CS_PTS | {GK:4, DEF:4, MID:1, FWD:0} | Clean sheet bonus |
| GOAL_PTS | {GK:10, DEF:6, MID:5, FWD:4} | Goal bonus |
| ASSIST_PTS | 3 | Assist bonus |

---

## How to Run Locally

### Static App (Current)

Just open `docs/index.html` in a browser. The data files are already in `docs/data/`.

To update data manually:
```bash
curl -o docs/data/bootstrap.json "https://fantasy.premierleague.com/api/bootstrap-static/"
curl -o docs/data/fixtures.json "https://fantasy.premierleague.com/api/fixtures/"
```

### Test the Engine

```bash
npm test
```

### Backtest the Engine

The data bot commits `docs/data` several times a day, so git history is a record of what the engine would have seen before each deadline. The backtest replays the current engine on those snapshots and scores it against real results:

```bash
node tools/backtest.js 1 8
```

```bash
node tools/calibrate.js
```

`tools/sweep.sh` reruns the backtest for several `VG.MODEL` overrides, for example `bash tools/sweep.sh '{}' '{"congestion":false}'`. Results are cached in `tools/.cache` (gitignored).

---

## Testing

Tests are committed in `tests/run.js` and run automatically in GitHub Actions. Run locally with:

```bash
npm test
```

**307/307 tests pass.**

Test coverage:
- Optimizer: squad size, formation validity, captain, budget
- Multi-strategy: all 3 strategies produce valid squads
- Transfer optimizer: break-even analysis, hit details
- Captain rotation: 5 GWs, top-3 sorted by xP
- Transfer planner: 5-GW schedule, summary, edge cases
- League analyzer: null/bad input handling
- Chips: all 4 chips, gwScores
- v5.4: Understat blend, xG regression flags/badges, team strength ratings, shared fixture/team helpers
- v5.5: effective ownership, Monte Carlo GW distribution, DGW/BGW planner, set-piece boost, rank-impact estimate
- v5.6: player profiles, live rank tracker, team news feed, chip EV calendar
- v5.7: recency-weighted rotation risk, league race Monte Carlo
- v5.8: horizon cap, new-player priors (isNew/ep_next/understat), recency blend, xMins, market tags, watchlist, rate-my-team, what-if scenarios, full-season planner
- v5.12: briefing builder/render, roll-vs-spend, predicted lineups, clean-sheet outlook, form/FDR scatter
- v5.13: transfer detection (team-code cross-season), new-club context multiplier (direction + clamp + restore), foreign-league priors, priorTeamCode attach, workflow/data-shape guards
- Dynamic tips: analysis, captain, static sections
- xpComponents: all 8 fields, sum matches totalXP
- Reverse maps: GK/DEF/MID/FWD mapping
- Edge cases: empty squads, missing fixtures
- xP engine accuracy: Haaland xP, GK xP
- Transfer roadmap: per-GW fixture grid, recommendations
- Live GW: explain-block points, bonus ties, auto-subs, price velocity (v5.3)
- Captaincy: blank probability, VC EV, reasoning with blank risk (v5.3)
- Differential matrix: all four zones (v5.3)
- Understat: forecast w/d/l, bookmaker fallback, real xG blend, injury feed, team strength ratings (v5.4)

---

## Historical Results Snapshot (v5.0 preseason data)

| Strategy | xP (5 GW) | Formation | Captain |
|----------|-----------|-----------|---------|
| Balanced | ~382 | 5-4-1 | Saka (37.2) |
| Premium | ~375 | 5-4-1 | Saka (37.2) |
| Value | ~380 | 5-4-1 | O'Reilly (38.1) |

**Note**: These numbers reflect preseason data (form=0.0, team strengths all 0). Once the season starts with real match data, xP projections will be significantly more accurate.

---

## Version History

| Version | Commit | Key Changes |
|---------|--------|------------|
| v6.9.0 | - | Backlog delivery from UPSTREAM_REVIEW.md: (1) calibration curve fitted weekly by autotune and applied to xP (the backtest showed the 1.5-3.5 xP band under-projected and 5+ over-projected); (2) per-GW defensive-contribution feed (CBIT/recoveries from FPL-Core-Insights) blended into the DEFCON model with a fixture-difficulty adjustment; (3) alternative FDR by position (points allowed) nudging attacking output; (4) ClubElo ratings as a team-strength prior in teamRates (optional fetcher); (5) per-player transfer prefs — `Name x1.2`, `lock`, `ban` — in the sidebar; (6) a joint multi-period planner ILP (transfers, FT rollover, budget, XI, captain and WC/BB/TC solved together) on the Transfer Plan tab with the greedy fallback; plus per-GW `gwDetails` on allXP (the planner was using season averages). |
| v6.8.0 | - | Ports from the upstream review (UPSTREAM_REVIEW.md): AIrsenal's `scout_risks` now zero a player's minutes in a gameweek the FPL API pre-announces they will miss (e.g. loanee ineligible v parent club); the squad ILP gains a vice-captain variable (open-fpl-solver `vcap_weight`) and a near-zero bench-GK weight; invariant tests for the goal PMF and team-games count. |
| v6.7.4 | - | `computePerGWPicks` built the vice-captain from its own inline "top 2 non-GK" sort instead of the shared ceiling-based `topCaptainCandidates`, so the vice could be a defender (Gabriel in GW17). Now uses the shared helper: attackers only, top-200 captain share applied. |
| v6.7.3 | - | Exact budget maths: the transfer optimizer and planner allowed a "+0.1m tolerance" on buying prices, so with £0.0m bank it recommended Rudoni (sells £5.0m) -> Gomez (£5.1m) — FPL shows budget -£0.1m and rejects it. All affordability checks (optimizer phases, planner, draft budget, roll-value) now use exact tenths; `validateTransferBatch` also checks the bank before the Copilot sends a batch. |
| v6.7.2 | - | Chip-window guard: a trigger recommendation whose week fell outside the current chip window was kept as-is, so the GW16 Copilot advised "Triple Captain GW21" while the first-half Triple Captain expires at GW19. Out-of-window trigger picks are now dropped and the window planner re-places the chip in view. |
| v6.7.1 | - | The formation list was missing two FPL-legal shapes, 5-2-3 and 3-6-1, so the best-XI picker never considered them (a higher-xP third forward was benched behind a lower-xP midfielder) and the alternate-formations advice omitted them. All 9 legal shapes are now listed. |
| v6.7.0 | - | Overhaul from the GW16 review. (1) The fixture model now blends the bookmaker goals total line (over/under) as well as 1X2, so high-total mismatches like MCI vs HUL no longer sit at a flat 2.75-goal projection. (2) Free Hit advice is measured, not guessed: a new `VG.freeHitGain` builds the best free 15 for the squad's value and compares its XI with your own best XI that week, so the "use it or lose it" window recommends the week the chip is actually worth points. (3) Transfer discipline: the default minimum upgrade bar now scales with the horizon (0.35 xP/GW, floor 1.0) so a free transfer isn't burned on a ~1-point move. |
| v6.6.0 | - | Engine depth from the review. (1) Residual-bias correction by position x price band: the weekly autotune now fits (actual - projected) on the fit window, shrinks by sample size, clamps to [0.88, 1.18] and publishes the table only if the held-out GWs do not get worse — aimed squarely at the long-standing £6.5-8.5m under-projection. (2) Captaincy learns from the top 200: the captain pick is nudged (max +30%) toward the top-200 captain share so near-ties follow the managers winning gameweeks, without letting a small xP gap be overridden. Both are re-fitted weekly and visible in the Strategy tab. |
| v6.5.0 | - | Captaincy is now a ceiling bet: defenders no longer lead the armband (the review caught captaining a defender for 1 point in GW12), so MID/FWD candidates are chosen first with a safe fallback. The Copilot's transfer action now also saves the best XI, bench order and captain for the new squad in one go, and a lineup failure no longer hides transfers that already went through. The Strategy tab gains a "Self-Learning Engine" card (weekly re-fit rho vs FPL ep_next, followed-advice totals vs manager/average/top 200, top-200 template signal), and the autotune grid can now search beyond the market weight where it had saturated. |
| v6.4.0 | - | Transfers always respect FPL's max-3-per-club rule (the API rejected batches with transfer_team_limit_reached), the Copilot validates every batch before sending (owned outs, 15 players, positions, club limit) and reports a readable reason instead of a 400, and the Transfer Plan labels a player bought earlier in the plan as "(bought in plan)" so it never reads as selling someone you don't own. |
| v6.3.0 | - | FPL Copilot uses the page's own signed-in session for FPL API calls (it ran read-only before) and shows why if sign-in is not detected; the weekly report lists the starting XI and bench order; a squad with three or more non-playing players plays the Wildcard before Triple Captain or Bench Boost (followed-advice season 603 to 633). |
| v6.2.0 | - | The weekly review now follows the advice as a real season (own squad, bank, free transfers and chips carried forward) and flags advice that was not acted on; GW2-10: following VibeGaffer 603 vs average 513. Understat outage handling: the fetcher keeps the last good file, and team strength falls back to FPL's own xG. Tests 386 to 390. |
| v6.1.0 | - | Self-improving engine and FPL Copilot: chip-expiry planner (chips are lost at GW19/GW38), squad ILP that values the XI and captain (wildcards no longer sell Haaland), top-200 starting signal, refitted price model, GK start prior, weekly review / top-200 study / auto-tune workflow, Tampermonkey Copilot with lineup, transfer and chip autopilot. Backtest team KPI 465 to 527 (avg manager 461). Tests 363 to 384. |
| v6.0.0 | - | Engine rebuilt as a match model after the GW9 review (advisor squad scored 26). Team goals model from results + Understat xG with market recalibration, explicit minutes model (P(start), P(60), xMins), per-channel scoring with negative-binomial clean sheets and goals conceded, proper saves/DEFCON threshold maths. Walk-forward backtest tooling (`tools/`). Backtest GW1-8: rank correlation 0.26 to 0.50 (ep_next 0.42), free-hit team 394 to 465 (average manager 461). Transfer fixes: hits were never advised (hit phase shared the free-transfer cap), dead players now take hit slots before fit ones, optimizer uses the chosen horizon (was fixed at 5), Wildcard trigger counts players unlikely to play, Understat post-match odds no longer read as forecasts. Tests 348 to 363. |
| v5.16.0 | — | Fresh-season small-sample model rebuild (the GW1 45-pointer post-mortem): Bayesian shrinkage of every season-aggregate rate toward positional priors (per-90 xG/xA K=12, per-game CS/bonus/saves/cards K=10, DEFCON K=4, start-rate toward role priors), positional goal/assist caps replace the global 0.85, clean-sheet probability is a weighted average (not additive) capped at 0.55, rate-vs-minutes confidence split, early-season ep_next level anchor, captain-ceiling bonus reinstated, sub-cameo bench priors. GW1 backtest: correlation 0.413, projected top-10 all legitimately ownable; the draft now captains Haaland and its value picks included the GW1 haulers. Tests 300 → 307. |
| v5.15.0 | — | Full-codebase correctness review. Model-output fixes: DEFCON no longer double-counted (defenders/mids were inflated ~2 xP/fixture), heavy-rotator congestion penalty actually fires now (numeric-id vs short-name lookup bug), blank-gameweek teams actually detected (planner/chip calendar), briefing chip hint renders (chip identity from object key), live-GW bench points no longer double-counted on auto-subs, transfer plan no longer ignores injured starters. Plus: allXP xP-order preserved (Compare sort no longer mutates the shared array), fetchTeamRank reads the real entry fields (GW points were permanently 0), _projGW stale-gate leak cleared, recency starts-rate divides by games on record, retry budget resets on success, live refresh timer leak fixed, ticker/planner FDR colours unified, MC percentile helper deduplicated. Tests 286 → 300. |
| v5.14.0 | — | Pre-GW1 robustness: European fixture congestion risk (gap-days + heavy-rotator penalty on minutes), three-phase early-season confidence model (GW1-3/4-5/6+), VC blank-risk discount, deadline countdown timer, chip hint bug fix, FT dropdown 1–5, scatter tooltips, Rate My Team efficiency score (mean xP / CV), position-differentiated home boost (DEF 1.18x, MID/FWD 1.15x, GK 1.12x). Tests 274 → 286. |
| v5.13.0 | — | Transfer & foreign-signing awareness: summer-transfer detection by cross-season club code (vaastav `team_code` vs current element code, stable franchise key, 33 real moves found), new-club attacking-context multiplier on goal/assist projections (old-club per-90 rates adjusted to the new club's strength, clamped ±20%, with a 0.92 confidence dampen), foreign-league priors (Understat fetcher now pulls La Liga/Bundesliga/Serie A/Ligue 1 and matches new-to-PL signings by exact full name, best-minute league wins), `NEW CLUB · OLD → NEW` badges in Compare/Differentials/Profile/Briefing, `priorTeamCode` attached to all elements by `applyHistoryPriors`, and regeneration of history-priors.json (team codes) + understat.json (36 foreign priors). Tests 246 → 274. |
| v5.12.0 | `de17921` | One-stop-shop intelligence layer: new GW Briefing tab (outlook, captain + VC, roll-vs-spend transfer call, chip hint, market/price-risk, injury watch, bench concern), Predicted Lineups (xMins-weighted projected XI per team, surplus-only minimum fix-up), Clean-Sheet & xGC Outlook table (Poisson on the engine's own Elo), and a Form-vs-Fixture scatter in Compare (Chart.js). Plus an Elo idempotency fix (`computeTeamElo` seeds from a `buildMaps` `_eloBase` snapshot so recomputation no longer compounds drift). |
| v5.11.0 | - | Architectural hardening: externalized data transport and UI modules, delegated all UI actions, removed inline script execution from CSP, added compact bootstrap generation with fallback, and expanded release regression coverage. |
| v5.10.0 | `0e08ad7` | Season-adaptive Elo team-strength layer: blends finished FPL results into attack/defence/overall ratings while preserving pre-season fallback behavior; adds ranked Elo diagnostics to Fixtures. |
| v5.9.0 | - | Custom domain (vibegaffer.astraiva.app via docs/CNAME, repo delisted from the live product), Astraiva branding restored in header/footer, design pass (pill-style tab nav with icons, hover motion on all card grids, custom scrollbar, fade transitions, redesigned welcome/onboarding with a 3-step flow), copy pass removing em dashes from all visitor-facing text in docs/app.js and docs/index.html |
| v5.8.1 | - | Post-review fixes on v5.8.0: the League tab's What-If scenario buttons (Make Captain / Transfer In) threw `ReferenceError: el is not defined` on every click and failed silently (no `.catch()` on the async onclick) — `VG.runWhatIf` is a top-level function and can't reach `VG.run`/`preloadTabs`' local `el` closures; fixed to call `document.getElementById` directly. Also fixed a git-push race in three of four secondary data workflows (`fetch-understat.yml`, `fetch-history-priors.yml`, `fetch-odds.yml`, `fetch-recent-form.yml`) that had no retry-on-reject logic, unlike `fetch-data.yml` — caused a real CI failure when two fetchers committed in the same window; all four now retry with `git pull --rebase` |
| v5.8.0 | — | "Massive-model-lite" recency/rotation upgrade + community features: horizon cap (options built from remaining GWs, engine clamps), new-to-PL priors + visible NEW badge, OpenFPL-style 1/3/5-round recency-weighted projections (fetcher now emits s1/s3/s5 windows), xMins surfaced everywhere, Buy/Hold/Sell market tags, localStorage Watchlist (Strategy tab + ☆ toggles), What-If race scenarios (shared rival draws → change-attributable deltas) in League tab, Rate My Team card (Squad tab), full-season FDR planner grid (Fixtures tab) |
| v5.7.0 | — | Mini-League Race Simulator: Monte Carlo win probability (P(1st)/P(top 3)) among fetched league squads for the current GW, built entirely on data VG.analyzeLeague already had (no new API calls); Recency-Weighted Rotation Risk: new fetch-recent-form.yml pulls last-5-GW starts/minutes per player from FPL's own per-player history endpoint, blended into the minutes-probability model (season aggregates alone can't distinguish a player nailed for the last 5 GWs from one benched since September) |
| v5.6.1 | — | Hardening + refactor: fixed a player-profile XSS (unescaped opponent name), removed dead code/params/vars, consolidated shared helpers (`playerName`/`fdrColor`/`hasFitnessFlag`/`setPieceBadge`), removed redundant render init + stray comments, author attribution = Tushant Sharma only |
| v5.6.0 | — | Player Profile (form/xG/EO/set-piece/fixture-run per player), Live Rank tracker (real FPL OR via Team ID), Team News feed grouped by club (Strategy tab), DGW/BGW-aware Chip EV Calendar |
| v5.5.0 | — | Effective Ownership (captain-share-weighted; Compare + Differentials EO column), Monte Carlo GW projection (mean +- SD + 90% band in Squad tab), DGW/BGW Season Planner (Ben Crellin-style, Fixtures tab), Set-Piece Takers xP boost (pen/FK/corner + P/F/C badges; seasonal setpieces.json), transfer rank-impact estimate |
| v5.4.1 | — | Post-review fixes on v5.4.0: escaped the Squad DNA "weaknesses" bullets (inconsistent with the escaped "strengths" bullets next to them), made the Live tab's 5-minute refresh actually recur instead of firing once |
| v5.4.0 | — | Understat forecast odds (free per-fixture w/d/l → xP engine), Real xG/xA columns (60/40 FPL+Understat blend), Injury & Availability Watch (Strategy tab), Team Strength Ratings (npxG/npxGA attack/defence/overall indices + ranks + 1-5 in Fixtures tab), xG regression DUE/OVER badges (Compare + Differentials), weekly Understat + vaastav fetchers, explicit borrowing policy for free FPL ideas/APIs, shared fixture helpers (`fixturesForGW`/`teamFixtureRow`/`teamColor`), TEAM_COLORS keyed by short_name |
| v5.3.0 | — | Live GW tab (live points, bonus projection, auto-sub simulation, price-change velocity), captain blank-risk + VC insurance EV, 4-zone differential matrix, escaped all API-derived HTML (mini-league XSS), SRI + CSP, fixed the HiGHS global so the ILP solver actually runs, horizon-aware pitch xP, compare-by-id, deadline-aware data cron, removed the unused Python/Docker stack, deduped the four XI-selection copies, removed dead params/state, consolidated the two price predictors onto one model (real live-API fields), added shared fixture helpers |
| v5.2.1 | `00bf512` | Correct single-GW lineup/captain projections, DGW detection, strategy routing, exact ILP constraints, deterministic fallback, odds fix, CI tests |
| v5.2 | `498566a` | Lineup intelligence, captain explanations, squad DNA analysis |
| v5.1 | — | Injury-aware optimizer, ILP solver, bookmaker odds, transfer planner, league analyzer |
| v5.0 | `c6cc293` | Bug fixes, pos-badge CSS, edge case guards |
| v4.3 | `39c86c0` | Captain rotation planner, chip timeline, dynamic strategy tab |
| v4.2 | `78d9588` | xpComponents in Compare tab, transfer roadmap |
| v4.1 | `f47ad3a` | Phase 5 local search, transfer break-even |
| v4.0 | `f0983b6` | Core xP engine overhaul (8 improvements) |

---

## Known Limitations

1. **ILP solver WASM**: HiGHS WASM is loaded from CDN on first optimization. Falls back to greedy if the CDN is unavailable or the browser blocks WebAssembly.
2. **Pre-season data**: All team strengths are 0, form is 0.0 — fallback estimates used.
3. **Bookmaker odds**: Requires `ODDS_API_KEY` secret in GitHub Actions (The-Odds-API free tier, 500 req/month). Without key, app works fine without odds.
6. **League race simulator treats squads as independent**: no correlation modelling for rivals who share the same player (a standard first-order approximation for this kind of tool).
7. **Recent-form data lags real minutes by up to a day** and stays empty until each player has at least 2 recorded gameweeks this season (so it's inert through pre-season and GW1).
4. **CSP**: application logic is externalized in `app.js` and `ui.js`; `script-src` no longer permits `'unsafe-inline'`. Inline styles remain for the data-driven dashboard.
5. **CORS proxies require consent**: when the FPL API is unreachable directly, the app asks before sending a request carrying your team/league ID through `allorigins.win` / `corsproxy.io`; declining fails closed.

---

## Remaining Architecture Notes

- Split the remaining analytical `docs/app.js` into smaller testable modules. Its transport and UI layers are already separated into `docs/data.js` and `docs/ui.js`; the remaining extraction is intentionally deferred until the calculation/render boundaries can be moved without changing projections.
- ~~Replace inline `onclick=` handlers with delegated listeners so the CSP can drop `'unsafe-inline'`.~~ Completed: `docs/ui.js` delegates all UI actions and the script CSP is strict.
- ~~Trim `bootstrap.json` to the ~35 fields the engine reads (currently ships 105).~~ The Actions pipeline now emits and the app prefers `bootstrap-lite.json`, with the full snapshot retained as a fallback.
- Move `docs/data/` to its own branch to keep `main` history clean.
- ~~Drop the third-party CORS proxies, or gate them behind explicit user consent.~~ Gated behind a one-session confirmation prompt; declining fails closed.
- ~~Add browser-level smoke tests for the nine UI tabs.~~ Covered by the release smoke run and static nine-tab contract checks in `tests/run.js`.
- Research candidates (free-data feasible, borrowed-pattern friendly): effective ownership columns in the transfer planner, mini-league Monte Carlo win-probability (FPL Pulse-style, ~100k sims), Reddit r/FantasyPL sentiment feed, defensive vulnerability fixture ticker.

---

## Metadata

- **Application**: VibeGaffer v5.16.0
- **Author**: Tushant Sharma
- **License**: Proprietary
- **Live URL**: https://vibegaffer.astraiva.app/
- **Last Updated**: August 2026

<!-- astraiva-footer -->
---

## More from Astraiva

VibeGaffer is part of the [Astraiva](https://astraiva.app/) catalogue by Tushant Sharma.

- Product page: https://astraiva.app/apps/vibegaffer.html
- Live app: https://vibegaffer.astraiva.app/
- All apps, games and tools: https://astraiva.app/
- Support the studio: https://ko-fi.com/jadax
