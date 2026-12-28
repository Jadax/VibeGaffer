# VibeGaffer v6.9.1

**Fantasy Premier League intelligence engine** · Author: Tushant Sharma

Live app: **https://vibegaffer.astraiva.app/** — static site, no login, no setup.

---

## FPL Copilot (the Tampermonkey script)

The engine also runs **inside the FPL website** as a userscript: it reads your signed-in
session, makes transfers, sets the lineup, captain and chips, and can do it automatically
in the last hours before the deadline.

| What | Where |
|---|---|
| **Tampermonkey script (the one you install)** | **`docs/copilot/fpl-copilot.user.js`** |
| Install URL (also the auto-update URL) | `https://vibegaffer.astraiva.app/copilot/fpl-copilot.user.js` |
| Userscript source (UI + actions) | `copilot/copilot.js` |
| Build after any engine change | `npm run build:copilot` (embeds `docs/app.js` + `docs/data.js`) |

**Install:** install [Tampermonkey](https://www.tampermonkey.net/) → open
`https://vibegaffer.astraiva.app/copilot/fpl-copilot.user.js` → **Install** → open any FPL
page → click the **VG** pill (bottom-right, or `Alt+V`).

**Use:** the **Week** tab's *Run weekly* button reads last week, the top 200 managers,
prices, injuries and your squad, then applies the plan after one confirmation. The
**Auto** tab can keep the lineup/captain saved (on by default) and optionally make
transfers and play chips inside a deadline window. Updates itself from the install URL.

---

## What the web app does

Ten tabs, one engine: **Squad** (pitch, captaincy, Rate My Team, transfer advice),
**Briefing**, **Live**, **Compare**, **Prices**, **Fixtures** (ratings, ticker, predicted
lineups, CS/xGC outlook, season planner), **Differentials**, **Transfer Plan**,
**League** (race simulator, What-If), **Strategy** (tips, news, watchlist, self-learning
status).

- **xP engine:** per-fixture match model — team attack/defence rates (results + xG),
  market odds (1X2 + goals line), minutes model, and per-channel scoring (goals, assists,
  clean sheets, saves, DEFCON, bonus, cards). Calibrated weekly (bias by position × price
  band + level curve) from real GW results.
- **Squad & transfer optimisation:** HiGHS WASM ILP (draft/wildcard/free-hit squads), a
  joint multi-gameweek plan ILP (transfers + FT rollover + budget + chips), and a
  deterministic greedy planner as fallback.
- **Self-improving:** GitHub Actions re-fit model constants on finished GWs (holdout-
  guarded), score a compounding "followed-advice" season against the manager, the field
  average and the top 200, and publish the top-200 picks/chips as a projection signal.
- **External data:** FPL API, Understat xG (with stale-outage fallback), bookmaker odds,
  vaastav history priors, per-GW defensive contribution (FPL-Core-Insights), points-allowed
  by position (aFDR from live GWs), ClubElo ratings.

Everything is static: `docs/` is the GitHub Pages root. Data JSON in `docs/data/` is
refreshed by workflows in `.github/workflows/` (FPL, Understat, history priors, recent
form, odds, CBIT/defcon, aFDR, ClubElo, weekly autotune, tests).

---

## Local development

```bash
python -m http.server 8777 --directory docs   # then open http://localhost:8777
npm test                                      # regression suite (438 checks)
npm run check                                 # node --check on the JS
npm run build:copilot                         # rebuild docs/copilot/fpl-copilot.user.js (test fails if stale)
```

No dependencies to install. `npm i --no-save highs@1.8.0` enables the real ILP solver in
Node for experiments; the browser loads HiGHS from jsDelivr.

**Release:** bump `package.json` → the four `?v=` cache-busters + badge in
`docs/index.html` → update `AGENTS.md` Handover → `node -c` + `npm test` → commit
`v{major}.{minor}: …` → `git pull --rebase origin main` → tag `v{major}.{minor}.0` → push.

---

## Repo map

```
docs/                  GitHub Pages root (deployed)
  index.html           markup, CSP, 10 tab shells, sidebar
  app.js               engine: xP model, optimiser ILPs, chips, transfer planners
  ui.js                UI orchestration, delegated actions, tab preloaders
  data.js              FPL transport (relay chain), enrichment loaders
  style.css
  copilot/fpl-copilot.user.js   built Tampermonkey script (do not edit by hand)
  data/*.json          bootstrap-lite (preferred) / bootstrap, fixtures, understat,
                       odds, recent-form, history-priors, setpieces, elite, review,
                       model-params, defcon, afdr, elo
copilot/copilot.js     userscript source (UI, autopilot, FPL writes)
tools/                 autotune.js, review.js, fetch-elite.js, backtest*.js, calibrate.js,
                       build-copilot.js
tests/run.js           regression suite
worker/                optional Cloudflare CORS relay (shared + private)
.github/workflows/     data fetchers, weekly self-tune, test CI
AGENTS.md              agent/developer notes: rules, engine model, conventions
```

### CORS relay worker (optional to redeploy)

`worker/src/shared-relay.js` → `vibegaffer-relay.sharma-tushant.workers.dev` is used
automatically by every visitor (no setup). `worker/src/cors-proxy.js` is the author's
override. Deploy with `wrangler deploy -c worker/wrangler.shared.toml` or paste the file
into a Cloudflare Worker. It only relays `https://fantasy.premierleague.com/api/*`.

---

## Data sources & credits

FPL API (fantasy.premierleague.com) · Understat · The-Odds-API (optional `ODDS_API_KEY`) ·
FBref · vaastav/Fantasy-Premier-League · olbauday/FPL-Core-Insights · ClubElo.

Built by Tushant Sharma · [Astraiva](https://astraiva.app).
