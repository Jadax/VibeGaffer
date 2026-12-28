// Self-tuning: re-fits the engine's VG.MODEL constants against every finished
// gameweek and publishes them to docs/data/model-params.json, which the app
// and the FPL Copilot load at start-up. Runs weekly in GitHub Actions.
//
// Search: coordinate descent over a small grid per parameter, starting from
// the currently published values. Score per run = mean Spearman rho of
// projected vs actual points + a small team-points term.
// Guard against overfitting: tune on all finished GWs but the last two, then
// keep the new values only if they also score at least as well on those two.
//
// usage: node tools/autotune.js [--dry]
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const out = path.join(root, "docs", "data", "model-params.json");
const lastRun = path.join(__dirname, ".cache", "last-run.json");

// Each grid brackets the hand-tuned v6 value.
const GRID = {
  startK: [2, 3, 5],
  teamK: [2, 4, 8],
  xgWeight: [0.5, 0.65, 0.8],
  marketWeight: [0.3, 0.5, 0.7, 0.85],
  cameoPrior: [0.15, 0.25, 0.35],
  bonusK: [3, 6, 12],
  dcK: [2, 4, 8],
  gaDispersion: [6, 11, 20],
  eliteWeight: [0, 0.15, 0.3, 0.45],
  captainEliteWeight: [0, 0.25, 0.5],
  benchWeight: [0.05, 0.1, 0.2]
};

// Residual-bias fit: how far off is the model for each position x price band?
// The review repeatedly flags the £6.5-8.5m band (and some positions) as
// under-projected. Fit on the FIT window only, shrink toward no bias by
// sample size, clamp to [0.88, 1.18]; the held-out GWs decide whether it ships.
const PRICE_BANDS = [5.5, 7.0, 9.0];
const bandOf = price => price < PRICE_BANDS[0] ? 0 : price < PRICE_BANDS[1] ? 1 : price < PRICE_BANDS[2] ? 2 : 3;
function fitBias(rows) {
  const cells = new Map();
  (rows || []).forEach(r => {
    if (!r || !r.pos || r.proj == null || r.act == null) return;
    if (r.proj <= 0.5 || !(r.actMins > 0)) return;
    if (!(r.own >= 1 || r.minsSoFar >= 90)) return; // regulars/owned only
    const key = r.pos + ":" + bandOf(r.price || 0);
    if (!cells.has(key)) cells.set(key, { p: 0, a: 0, n: 0 });
    const c = cells.get(key);
    c.p += r.proj; c.a += r.act; c.n += 1;
  });
  const bias = { 1: [1, 1, 1, 1], 2: [1, 1, 1, 1], 3: [1, 1, 1, 1], 4: [1, 1, 1, 1] };
  cells.forEach((c, key) => {
    const [pos, band] = key.split(":").map(Number);
    if (c.n < 25 || c.p <= 0) return; // sample floor
    const raw = c.a / c.p;
    const shrunk = 1 + (raw - 1) * (c.n / (c.n + 60));
    bias[pos][band] = +Math.max(0.88, Math.min(1.18, shrunk)).toFixed(3);
  });
  return bias;
}

// Calibration curve: bin the backtest's per-player rows by projected xp and
// fit mean(actual)/mean(projected) per bin, shrunk toward 1 by sample size.
// Returns [[xpMidpoint, multiplier], ...]. The backtest shows the 1.5-3.5 xP
// band under-projected while the 5+ band is over-projected.
const CALIB_EDGES = [0, 1.5, 2.5, 3.5, 5, 7, 12];
function fitCalib(rows) {
  const pts = [];
  for (let i = 0; i < CALIB_EDGES.length - 1; i++) {
    const lo = CALIB_EDGES[i], hi = CALIB_EDGES[i + 1];
    let p = 0, a = 0, n = 0;
    (rows || []).forEach(r => {
      if (!r || r.proj == null || r.act == null || r.proj < 0.5) return;
      if (r.proj < lo || r.proj >= hi) return;
      p += r.proj; a += r.act; n += 1;
    });
    if (n < 20 || p <= 0) continue;
    const raw = a / p;
    const shrunk = 1 + (raw - 1) * (n / (n + 80));
    pts.push([+((lo + hi) / 2).toFixed(1), +Math.max(0.85, Math.min(1.22, shrunk)).toFixed(3)]);
  }
  return pts;
}

const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;

function run(params, from, to) {
  execFileSync(process.execPath, [path.join(__dirname, "backtest.js"), String(from), String(to)], {
    cwd: root, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, VG_MODEL: JSON.stringify(params) }
  });
  const { perGW } = JSON.parse(fs.readFileSync(lastRun, "utf8"));
  return perGW;
}

const score = perGW => mean(perGW.map(r => r.rhoModel)) +
  0.1 * (perGW.reduce((s, r) => s + r.team.model, 0) / Math.max(1, perGW.reduce((s, r) => s + r.avg, 0)) - 1);

const main = async () => {
  const dry = process.argv.includes("--dry");
  const published = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  const base = { ...((published && published.params) || {}) };

  // Finished GWs: backtest skips unfinished ones, so one probe run finds them.
  const all = run(base, 1, 38).map(r => r.gw);
  if (all.length < 4) { console.log("Not enough finished GWs to tune (" + all.length + ")"); return; }
  const fitTo = all[all.length - 3], valFrom = all[all.length - 2], last = all[all.length - 1];
  const fitScore = p => score(run(p, all[0], fitTo));
  const valScore = p => score(run(p, valFrom, last));

  let best = { ...base }, bestScore = fitScore(best);
  const baseFit = bestScore;
  console.log(`fit GW${all[0]}-${fitTo}, validate GW${valFrom}-${last}; baseline fit ${bestScore.toFixed(4)}`);
  for (let pass = 0; pass < 2; pass++) {
    let moved = false;
    for (const [k, values] of Object.entries(GRID)) {
      for (const v of values) {
        if (best[k] === v) continue;
        const s = fitScore({ ...best, [k]: v });
        if (s > bestScore + 0.002) { best = { ...best, [k]: v }; bestScore = s; moved = true; console.log(`  ${k}=${v}  fit ${s.toFixed(4)}`); }
      }
    }
    if (!moved) break;
  }

  const baseVal = valScore(base), newVal = valScore(best);
  const accept = bestScore > baseFit + 0.005 && newVal >= baseVal;
  console.log(`fit ${baseFit.toFixed(4)} -> ${bestScore.toFixed(4)}; validation ${baseVal.toFixed(4)} -> ${newVal.toFixed(4)}: ${accept ? "ACCEPT" : "keep current"}`);
  const params = accept ? best : base;

  // Bias table from the FIT window (rows come from the last backtest run).
  run(params, all[0], fitTo);
  const fitRows = (JSON.parse(fs.readFileSync(lastRun, "utf8")).rows) || [];
  const bias = fitBias(fitRows);
  const valWithBias = valScore({ ...params, bias });
  const valPlain = valScore(params);
  const acceptBias = valWithBias >= valPlain - 0.0005;
  const finalParams = acceptBias ? { ...params, bias } : params;
  const changed = Object.keys(bias).some(pos => bias[pos].some((m, i) => Math.abs(m - 1) >= 0.01));
  console.log(`bias fit ${JSON.stringify(bias)}; validation ${valPlain.toFixed(4)} -> ${valWithBias.toFixed(4)}: ${acceptBias && changed ? "ACCEPT" : "keep none"}`);

  // Level calibration curve from the same fit rows, validated on holdout.
  const calib = fitCalib(fitRows);
  let calParams = finalParams;
  if (calib.length >= 2) {
    const valBase = valScore(finalParams);
    const valCal = valScore({ ...finalParams, calib });
    const acceptCal = valCal >= valBase - 0.0005;
    console.log(`calib ${JSON.stringify(calib)}; validation ${valBase.toFixed(4)} -> ${valCal.toFixed(4)}: ${acceptCal ? "ACCEPT" : "keep none"}`);
    if (acceptCal && calib.some(([, m]) => Math.abs(m - 1) >= 0.01)) calParams = { ...finalParams, calib };
  }
  finalParams.calib = calParams.calib || undefined;

  const fullRun = run(finalParams, all[0], last);
  const record = {
    updated: new Date().toISOString().slice(0, 10),
    gws: [all[0], last],
    meanRho: +mean(fullRun.map(r => r.rhoModel)).toFixed(3),
    meanRhoEpNext: +mean(fullRun.map(r => r.rhoEp)).toFixed(3),
    teamPoints: fullRun.reduce((s, r) => s + r.team.model, 0),
    avgManagerPoints: fullRun.reduce((s, r) => s + r.avg, 0),
    params: finalParams
  };
  console.log(JSON.stringify(record));
  if (!dry) fs.writeFileSync(out, JSON.stringify(record, null, 1) + "\n");
};

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}

// Testable pieces: the residual-bias / calibration fitters are pure given backtest rows.
module.exports = { fitBias, fitCalib };
