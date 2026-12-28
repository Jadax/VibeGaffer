# Upstream review — what we learned from other FPL projects

Reviewed (Dec 2026): the GitHub `fpl-analysis` and `fpl-api` topics, FPL-Core-Insights,
AIrsenal, solpaul/fpl-prediction, open-fpl-solver, spinalwiz/fpl-optimiser,
bentindal/FPL-Auto, cras-py/fantasy-premier-league, fplscrapR, and
amirhosseintavakoli/English-Premier-League-Prediction.

Legend: **IN** = adopted this release (v6.8.0), **LATER** = backlog, **NO** = considered
and rejected / out of scope.

| Source | Idea | Verdict |
|---|---|---|
| **AIrsenal** (alan-turing-institute) | Team model (xG-based attack/defence → goal distribution) + player share model + minutes model + per-component points. | Already our architecture (v6 match model) |
| AIrsenal | `PlayerRisk` / FPL `scout_risks` — the API pre-announces gameweeks a player will miss (e.g. loanee ineligible v parent club). | **IN** — `minutesModel` zeroes those GWs |
| AIrsenal | "Chance of playing ≤ 50% → predict zero minutes." | Kept linear (0.5×EV) — the FPL flag is a genuine probability and the existing expectation test encodes 0.5×; revisit if the review shows flagged starters blanking |
| AIrsenal | Dixon-Coles / Conway-Maxwell-Poisson low-score correction. | NO — public benchmarks show marginal gain vs independent Poisson; our CS channel already uses negative binomial |
| AIrsenal | ILP chip selection per GW (`--wildcard-gameweek` …). | LATER — our `_applyChipWindow` heuristic covers the GW1-19/20-38 expiry; a single-solve multi-period ILP is the real next step |
| AIrsenal | DB sanity checks (`db check`: goals = sum of players' goals, etc.). | **IN** — added PMF + team-games invariants to the test suite (exact goal totals can't be checked mid-season while the bootstrap includes the live GW) |
| **open-fpl-solver** (solioanalytics) | HiGHS ILP squad builder with settings: vice-captain weight, position-specific bench weights, hit limits, chip limits, FT value, horizon decay. | **IN** — vice-captain variable (`v`/`vcap`), GK bench weight 0.03, `viceWeight` 0.1 |
| open-fpl-solver | `ft_value` (1.5 xP) / `decay_base` (0.9) / `itb_value`. | LATER — our transfer bar `max(1.0, 0.35×nGWs)` already approximates FT option value; decay needs a backtest before changing allXP totals |
| open-fpl-solver | `single_solve` multi-period ILP (transfers + chips + bench + captain over N GWs jointly). | LATER — biggest algorithmic gap vs our greedy optimizer/planner; needs a new solver contract in app.js |
| **FPL-Core-Insights** (olbauday) | Per-GW playerstats with CBIT/recoveries/tackles, ClubElo ratings, team history, twice-daily CSV. | LATER — useful for a DEFCON recency model and an external Elo prior; ClubElo API was unreachable at review time |
| **solpaul/fpl-prediction** | Rolling window / lag features (points per game last 5), XGBoost/LSTM, MAE walk-forward. | Already: `recent-form.json` 1/3/5 windows + `_recencyFactors`; ML training infra is out of scope for a static browser app |
| **spinalwiz/fpl-optimiser** | Manual `player_weights` (exclude/prefer), purchase-price tracking, change limits. | Selling prices already via my-team; per-player manual weight is a UX backlog item |
| **bentindal/FPL-Auto** | Gradient-boosted model trained on historical weekly data; fully autonomous manager. | Same note as solpaul — heavy training pipeline; our weekly autotune + bias fit is the lightweight version |
| **cras-py/fantasy-premier-league** | LLM agent (Gemini) and PDF reports. | NO — non-deterministic recommendation layer; our Copilot is deterministic and offline-testable |
| **fplscrapR** | aFDR (alternative FDR by FPL points allowed), Talisman theory, xA model, playing-time charts. | aFDR needs per-GW points by opponent (derivable from FPL-Core-Insights) — LATER; other vignettes already covered by team ratings / Differentials |
| **amirhosseintavakoli/English-Premier-League-Prediction** | Match-outcome ML from football-data.co.uk rolling stats. | Our market odds (1X2 + goals total line) supersede this for outcomes |
| Topics (`fpl-analysis`, `fpl-api`, `premier-league-games`) | vaastav dataset, fpl-ai, BluffBall (bookie odds), FPL-Defence-Rotations. | Already: vaastav priors, bookmaker odds, rotation/congestion model; the rest are dashboards or outdated |

## Shipped in v6.9.0 (the backlog)
1. **Calibration curve**: `tools/autotune.js` `fitCalib` bins backtest rows by projected
   xp (edges 0/1.5/2.5/3.5/5/7/12), fits mean(actual)/mean(projected) shrunk toward 1
   (n/(n+80)), clamps 0.85-1.22, publishes `params.calib` only if the holdout score does
   not worsen. `VG._calibMult` interpolates it; `computeFixtureXP` applies it last.
2. **Per-GW CBIT DEFCON feed**: `.github/workflows/fetch-defcon.yml` reads
   FPL-Core-Insights `playerstats.csv` deltas between GWs and writes
   `docs/data/defcon.json` (per-90 defensive contribution overall + last 5 GWs).
   `VG.loadDefcon` attaches `p._dc`; the DEFCON channel blends `dcRecentWeight` 0.4 of
   the last-5 rate and scales by opponent difficulty `sqrt(lam.ga/lam.gaAvg)` (0.85-1.2).
3. **aFDR by position**: `.github/workflows/fetch-afdr.yml` aggregates per-GW live
   points into `docs/data/afdr.json` (points each team allows to GK/DEF/MID/FWD).
   `computeFixtureXP` nudges `attFactor` by `afdrWeight` 0.15 (clamped 0.85-1.18).
4. **ClubElo prior**: `.github/workflows/fetch-elo.yml` writes `docs/data/elo.json`
   from `api.clubelo.com`; `teamRates` blends the attack/defence index geometrically
   toward Elo (`eloWeight` 0.15). The ClubElo host was unreachable from the dev network —
   the Action populates it. Optional throughout (absent = previous behaviour).
5. **Per-player transfer prefs** (spinalwiz-style): `constraints.banned`, `constraints.locked`
   and `constraints.weights`; sidebar "Player prefs" accepts `Name x1.2, Name lock,
   Name ban` (accent-insensitive name lookup). Honoured by `validTransfer`,
   `optimizeTransfers` (including the best-upgrade sort) and the plan ILP.
6. **Multi-period plan ILP**: `VG.optimizePlanILP` — one MILP over up to 6 GWs: squad
   each GW, transfers in/out, FT rollover + hits, cumulative budget (selling prices),
   2/5/5/3 composition, max 3 per club, legal XI + captain each GW, WC/BB/TC binaries.
   The Transfer Plan tab tries it first and falls back to `computeTransferPlan`.
   Solved with `mip_rel_gap: 0.01, time_limit: 20` (the default exact search crashes
   the HiGHS WASM heap on these models). Also exposed lean `gwDetails` on allXP entries
   — the planner had been falling back to season-average xp per GW.

## Shipped in v6.8.0
1. **Scout-risk gameweeks**: `minutesModel` reads `scout_risks[].gameweek` and zeroes
   P(start)/P(sub) for that GW (e.g. loanee ineligible v parent club, GW27).
2. **ILP vice-captain**: a `v` binary per player with `v_i ≤ s_i`, `v_i + c_i ≤ 1`,
   Σv = 1 and objective weight `viceWeight` (0.1) — the squad now values a genuine
   vice-captain candidate, per open-fpl-solver's `vcap_weight`.
3. **Bench GK weight**: `benchWeightGK` 0.03 (a benched goalkeeper almost never plays).
4. **Invariant tests**: negative-binomial PMF sums to 1; `teamRates().n` equals each
   team's finished-fixture count.
5. This document.

## Backlog (remaining)
1. Extend the plan ILP beyond 6 GWs / into the Copilot `computePlan` (it runs the
   greedy `planSquad` there today) and add Free Hit as a reversible one-week squad.
2. Per-GW CBIT split into CBIT (for DEF) vs recoveries (for MID/FWD) per opponent —
   currently one `dc90` from FPL's official `defensive_contribution`.
3. Per-player weights in the Copilot prefs (the website sidebar has them now).
4. Re-tune the new `afdrWeight` / `dcRecentWeight` / `eloWeight` constants through the
   autotune GRID once the data has been live for a few weeks.
5. Local tuning of the 5–7 xP band: the calibration curve handles levels, but the
   per-channel share (captain vs non-captain) is still unmodelled.
