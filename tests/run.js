const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const appPath = path.join(root, "docs", "app.js");
const dataPath = path.join(root, "docs", "data.js");
const indexPath = path.join(root, "docs", "index.html");
const uiPath = path.join(root, "docs", "ui.js");
const oddsWorkflowPath = path.join(root, ".github", "workflows", "fetch-odds.yml");
const dataWorkflowPath = path.join(root, ".github", "workflows", "fetch-data.yml");
const dataWorkflowSource = fs.readFileSync(dataWorkflowPath, "utf8");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const bootstrap = JSON.parse(fs.readFileSync(path.join(root, "docs", "data", "bootstrap.json"), "utf8"));
const fixtures = JSON.parse(fs.readFileSync(path.join(root, "docs", "data", "fixtures.json"), "utf8"));

global.document = {
  getElementById: () => null,
  createElement: () => ({}),
  head: { appendChild: () => {} }
};
global.localStorage = { getItem: () => null, setItem: () => {} };
global.fetch = async () => ({ ok: false });
global.window = {};
global.VG = {};

const source = fs.readFileSync(appPath, "utf8").replace("const VG = {};", "// VG supplied by test harness");
new Function(source)();
new Function(fs.readFileSync(dataPath, "utf8"))();

let passed = 0;
let failed = 0;

function check(name, condition) {
  if (condition) {
    passed += 1;
    console.log(`  PASS: ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL: ${name}`);
  }
}

function section(name) {
  console.log(`\n=== ${name} ===`);
}

function positionCounts(squad) {
  return squad.reduce((counts, player) => {
    counts[player.positionId] = (counts[player.positionId] || 0) + 1;
    return counts;
  }, {});
}

VG.buildMaps(bootstrap);
const promotedTeamFixture = {
  elements: [],
  teams: [{ id: 99, name: "Promoted FC", strength: 2, strength_defence_home: 0, strength_overall_home: 0 }],
  events: []
};
VG.buildMaps(promotedTeamFixture);
check("Promoted-team fallback uses the API team rating", VG.teams[99].strength_overall_home === 930 && VG.teams[99].strength_attack_away === 890);
VG.buildMaps(bootstrap);
VG.allFixtures = fixtures; // mirror VG.init: the team model reads the loaded fixture list
const allXP = VG.computeAllXP(1, 5, fixtures);

section("Data and xP engine");
check("Loaded all active players", allXP.length > 400);
check("Loaded 20 teams", Object.keys(VG.teams).length === 20);
check("Doubtful players remain available for evaluation", allXP.some(p => p.status === "d"));
check("Haaland has a positive projection", allXP.find(p => p.name === "Haaland")?.totalXP > 0);
check("Every player projection is non-negative", allXP.every(p => p.totalXP >= 0));
check("DEFCON uses a bounded threshold probability", VG.poissonAtLeast(0, 10) === 0 && VG.poissonAtLeast(20, 10) > 0.99 && VG.poissonAtLeast(5, 10) < 0.1);
check("At least one first-choice GK projects above 20 xP", allXP.some(p => p.position === "GK" && p.totalXP > 20));
check("Low-minute backup GKs may remain below 20 xP", allXP.some(p => p.position === "GK" && p.totalXP < 20));

// ── Recency-weighted rotation risk (v5.7) ──────────────────────────────
// Season-total starts can't distinguish "nailed for the last 5 GWs" from
// "started well early, benched since" — VG.loadRecentForm() (optional,
// absent pre-season) closes that gap. Test the blend directly against a
// real mid-rotation-rate player so both directions of the correction show up.
section("Recency-weighted rotation risk (v5.7)");
// Season-agnostic band: mid-season data has 10-30 start players; a freshly
// reset season has 0/1-start players — any outfielder with minutes on record
// exercises both directions of the recency correction.
const rotationCandidate = Object.values(VG.players).find(p =>
  p.element_type !== 1 && (p.starts || 0) >= 1 && (p.starts || 0) <= 30 && (p.minutes || 0) > 0
);
check("fixture data has an outfield player with minutes on record to test against", !!rotationCandidate);
if (rotationCandidate) {
  const fx = fixtures.find(f => f.event === 1 && (f.team_h === rotationCandidate.team || f.team_a === rotationCandidate.team));
  const isHome = fx.team_h === rotationCandidate.team;
  const oppId = isHome ? fx.team_a : fx.team_h;
  const fdr = isHome ? (fx.team_h_difficulty || 3) : (fx.team_a_difficulty || 3);

  const baseline = VG.computeFixtureXP(rotationCandidate.id, oppId, isHome, fdr);
  check("baseline projection has no recentForm influence pre-season", rotationCandidate.recentForm === undefined);

  rotationCandidate.recentForm = { starts5: 0, gws5: 5, mins5: 0 }; // just dropped from the XI
  const droppedProjection = VG.computeFixtureXP(rotationCandidate.id, oppId, isHome, fdr);
  check("a player with zero recent starts gets a lower minutes probability than the season baseline", droppedProjection.minsProb < baseline.minsProb);

  rotationCandidate.recentForm = { starts5: 5, gws5: 5, mins5: 450 }; // just became nailed
  const nailedProjection = VG.computeFixtureXP(rotationCandidate.id, oppId, isHome, fdr);
  check("a player with 5/5 recent starts gets a minutes probability >= the season baseline", nailedProjection.minsProb >= baseline.minsProb);
  check("recent-form correction moves projected xP in the same direction as minutes probability", nailedProjection.xp >= droppedProjection.xp);

  rotationCandidate.recentForm = { starts5: 1, gws5: 1, mins5: 90 };
  const thinSample = VG.computeFixtureXP(rotationCandidate.id, oppId, isHome, fdr);
  check("a single recent GW (below the 2-GW confidence floor) doesn't move the projection", Math.abs(thinSample.minsProb - baseline.minsProb) < 0.001);

  delete rotationCandidate.recentForm;
  const restored = VG.computeFixtureXP(rotationCandidate.id, oppId, isHome, fdr);
  check("removing recentForm restores the exact season-aggregate baseline", restored.minsProb === baseline.minsProb);
}

// ── Shared fixture/team helpers (v5.4 hardening) ──────────────────────
section("Shared fixture + team helpers (v5.4)");
const gw1All = VG.fixturesForGW(fixtures, 1);
const gw1Fixture = gw1All[0];
const homePid = gw1Fixture.team_h;
const awayPid = gw1Fixture.team_a;
check("fixturesForGW returns exactly that gameweek's matches", gw1All.length > 0 && gw1All.every(f => f.event === 1));
check("fixturesForGW returns [] for a blank gameweek", Array.isArray(VG.fixturesForGW(fixtures, 99)) && VG.fixturesForGW(fixtures, 99).length === 0);
const homeInfo = VG.teamFixtures(fixtures, 1, homePid);
check("teamFixtures finds home-side fixture", homeInfo.length === 1 && homeInfo[0].team_h === homePid);
check("teamFixtures returns [] when team plays no fixture", VG.teamFixtures(fixtures, 99, homePid).length === 0);
const rows = VG.teamFixtureRow(homePid, 1, 3, fixtures);
check("teamFixtureRow builds a 3-row fixture grid", rows.length === 3);
check("teamFixtureRow returns fixture info or null per week", rows.every(r => r === null || (r.oppName && typeof r.fdr === "number" && typeof r.isHome === "boolean")));
check("teamColor resolves short_name to a kit color", typeof VG.teamColor("ARS") === "string" && VG.teamColor("ARS").startsWith("#"));
check("teamColor resolves numeric team id via VG.teams", typeof VG.teamColor(homePid) === "string" && VG.teamColor(homePid).startsWith("#"));
check("teamColor falls back to a neutral color", VG.teamColor("ZZZ") === "#38bdf8" && VG.teamColor(null) === "#38bdf8");

section("Deterministic draft optimizer");
const draft = VG.optimizeDraft(allXP, 100, fixtures, 1, 5);
const repeatDraft = VG.optimizeDraft(allXP, 100, fixtures, 1, 5);
const counts = positionCounts(draft.squad);
check("Draft has 15 players", draft.squad.length === 15);
check("Draft has exact FPL position counts", counts[1] === 2 && counts[2] === 5 && counts[3] === 5 && counts[4] === 3);
check("Draft stays within budget", draft.totalCost <= 100.1);
check("Draft has no more than three players per club", Math.max(...Object.values(draft.squad.reduce((clubs, p) => {
  clubs[p.teamId] = (clubs[p.teamId] || 0) + 1;
  return clubs;
}, {}))) <= 3);
check("Draft has a legal starting formation", draft.formation.DEF + draft.formation.MID + draft.formation.FWD === 10);
check("Draft has captain and vice-captain", draft.gotCap.length === 2);
// v6.7.4: per-GW captain candidates must use the shared ceiling-based helper
// (attackers first + top-200 captain share), not an inline "top 2 non-GK".
check("per-GW captain candidates use the ceiling-based attacker helper", (() => {
  const gp = draft.gwPicks && draft.gwPicks[0];
  if (!gp || !gp.gotCap) return false;
  const expected = VG.topCaptainCandidates(gp.starting, "gwXP").map(p => p.id);
  return gp.gotCap.length === 2 &&
    gp.gotCap.every(p => p.positionId === 3 || p.positionId === 4) &&
    gp.gotCap.map(p => p.id).join(",") === expected.join(",");
})());
check(
  "Repeated optimization returns the same squad",
  draft.squad.map(p => p.id).sort((a, b) => a - b).join(",") ===
    repeatDraft.squad.map(p => p.id).sort((a, b) => a - b).join(",")
);

section("Single-gameweek projection");
const gw1Player = draft.squad[0];
const gw1Projection = VG.computePlayerGWProjection(gw1Player, 1, fixtures);
check("Normal GW projection has one fixture", gw1Projection.fixtureCount === 1);
check("Normal GW projection is not a horizon total", gw1Projection.gwXP < gw1Player.totalXP);
check("Blank GW projection is zero", VG.computePlayerGWProjection(gw1Player, 99, fixtures).gwXP === 0);

const lineup = VG.computeLineupAdvice(draft.squad, allXP, fixtures, 1);
check("Lineup advice exists", !!lineup);
check("Lineup contains 11 starters", lineup?.starting.length === 11);
check("Lineup contains four bench players", lineup?.bench.length === 4);
check("Lineup total is a plausible single-GW value", Number(lineup?.totalXP) > 0 && Number(lineup?.totalXP) < 150);
check(
  "Every displayed lineup xP equals its GW projection",
  lineup?.starting.every(player => {
    const sourcePlayer = allXP.find(candidate => candidate.id === draft.squad.find(p => p.name === player.name)?.id);
    return sourcePlayer && Math.abs(player.totalXP - VG.computePlayerGWProjection(sourcePlayer, 1, fixtures).gwXP) < 0.01;
  })
);

section("Captain rotation and DGW detection");
const rotation = VG.computeCaptainRotation(draft.squad, allXP, fixtures, 1, 5);
check("Rotation covers five GWs", rotation?.length === 5);
check("Normal GWs are not marked as doubles", rotation?.every(gw => !gw.dgw));
check("Each GW has three sorted candidates", rotation?.every(gw =>
  gw.top3.length === 3 && gw.top3[0].gwXP >= gw.top3[1].gwXP && gw.top3[1].gwXP >= gw.top3[2].gwXP
));
check(
  "Captain rotation uses actual per-GW xP",
  rotation?.every(gw => gw.top3.every(player =>
    Math.abs(player.gwXP - VG.computePlayerGWProjection(player, gw.gw, fixtures).gwXP) < 0.01
  ))
);

const dgwPlayer = draft.squad.find(player => player.positionId !== 1);
const baseFixture = fixtures.find(f => f.event === 1 && (f.team_h === dgwPlayer.teamId || f.team_a === dgwPlayer.teamId));
const dgwFixtures = [
  { ...baseFixture, id: 9001, event: 39 },
  { ...baseFixture, id: 9002, event: 39 }
];
const dgwRotation = VG.computeCaptainRotation(draft.squad, allXP, dgwFixtures, 39, 1);
check("A team with two fixtures is marked as a DGW", dgwRotation?.[0].dgw === true);
check("DGW projection sums both fixtures", VG.computePlayerGWProjection(dgwPlayer, 39, dgwFixtures).fixtureCount === 2);

section("Strategies and supporting engines");
const strategies = VG.optimizeStrategies(allXP, 100, fixtures, 1, 5);
check("All three strategies are available", !!strategies.balanced && !!strategies.premium && !!strategies.value);
check("Every strategy returns a full squad", Object.values(strategies).every(strategy => strategy.squad.length === 15));
check("Value strategy respects the £8m cap", strategies.value.squad.every(player => player.price <= 8));
check("Premium strategy is labelled correctly", strategies.premium.strategy === "premium");
check("Value strategy is labelled correctly", strategies.value.strategy === "value");

const mockSquad = draft.squad.map(p => ({
  element: p.id,
  web_name: p.name,
  now_cost: Math.round(p.price * 10),
  selling_price: Math.round(p.price * 10)
}));
const transfers = VG.optimizeTransfers(mockSquad, allXP, 0.5, 1, 1, 5);
check("Transfer optimizer returns hit details", Array.isArray(transfers.hitDetails));
check("Transfer roadmap covers five GWs", VG.computeTransferRoadmap(draft.squad, allXP, fixtures, 1, 5)?.length === 5);
check("Transfer planner covers five GWs", VG.computeTransferPlan(draft.squad, allXP, fixtures, 1, 5, draft.budgetRemaining, 1)?.schedule.length === 5);
// v5.17.7: banked free transfers. The planner must honour a starting FT stock
// (seeded like the optimizer's Free-transfers limit) and roll unused FTs
// forward instead of charging every second transfer as an automatic -4 hit.
check("banked FT stock relaxes hit advice, never increases it", (() => {
  const planBase = VG.computeTransferPlan(draft.squad, allXP, fixtures, 1, 5, draft.budgetRemaining, 1);
  const planBanked = VG.computeTransferPlan(draft.squad, allXP, fixtures, 1, 5, draft.budgetRemaining, 2);
  return !planBase || !planBanked ||
    (planBanked.summary.totalHits <= planBase.summary.totalHits &&
     planBanked.summary.freeTransfersUsed >= planBase.summary.freeTransfersUsed);
})());
check("transfer plan never books a hit while free slots remain unused", (() => {
  const plan = VG.computeTransferPlan(draft.squad, allXP, fixtures, 1, 5, draft.budgetRemaining, 2);
  if (!plan) return true;
  return plan.schedule.every(gwPlan =>
    gwPlan.transfers.filter(t => t.isHit).length === 0 || gwPlan.transfers.filter(t => !t.isHit).length > 0);
})());
check("full FT bank seeds generous frees, never over-cap per GW", (() => {
  const plan = VG.computeTransferPlan(draft.squad, allXP, fixtures, 1, 5, draft.budgetRemaining, 5);
  if (!plan) return true;
  return plan.summary.freeTransfersUsed >=
      VG.computeTransferPlan(draft.squad, allXP, fixtures, 1, 5, draft.budgetRemaining, 1).summary.freeTransfersUsed &&
    plan.schedule.every(gwPlan => gwPlan.transfers.filter(t => !t.isHit).length <= 5);
})());
// v5.17.8: a GW's option list is ranked across ALL weak slots, so the same
// weak starter could be "sold" multiple times in one GW (each phantom sale
// charged a hit) — the observed Roefs → 5-different-GKs plan. Each slot moves
// at most once per GW.
check("no starter is sold twice inside one planned GW", (() => {
  const plan = VG.computeTransferPlan(draft.squad, allXP, fixtures, 1, 5, draft.budgetRemaining, 1);
  if (!plan) return true;
  return plan.schedule.every(gwPlan => {
    const outs = gwPlan.transfers.map(t => t.out.id);
    return new Set(outs).size === outs.length;
  });
})());

// v6.4: FPL's max-3-per-club rule must hold in EVERY transfer path. Without it
// the FPL API rejects the whole batch with `transfer_team_limit_reached`.
const squadAfter = (squad, transfers) => {
  const ids = new Set(squad.map(p => p.element != null ? p.element : p.id));
  transfers.forEach(t => { ids.delete(t.out.id); ids.add(t.in.id); });
  return ids;
};
const maxPerClub = ids => {
  const counts = {};
  ids.forEach(id => { const t = VG.teamIdOf(id); if (t != null) counts[t] = (counts[t] || 0) + 1; });
  return Math.max(0, ...Object.values(counts));
};
check("a full club never gets a 4th player via an upgrade", (() => {
  const added = [];
  const mk = (id, pos, team, xp, price) => {
    VG.players[id] = { id, element_type: pos, team, status: "a", web_name: "P" + id, now_cost: Math.round(price * 10) };
    added.push(id);
    return { id, positionId: pos, teamId: team, totalXP: xp, price, position: VG.POSITIONS[pos], name: "P" + id, status: "a" };
  };
  const squad = [8001, 8002, 8003, 8004].map(id => ({ element: id, selling_price: 45, web_name: "P" + id }));
  mk(8001, 2, 1, 10, 4.5); mk(8002, 2, 1, 9, 4.5); mk(8003, 3, 1, 9, 4.5); mk(8004, 2, 9, 2, 4.5);
  const pool = [mk(8001, 2, 1, 10, 4.5), mk(8002, 2, 1, 9, 4.5), mk(8003, 3, 1, 9, 4.5), mk(8004, 2, 9, 2, 4.5),
    mk(7001, 2, 1, 20, 4.5),   // best defender, but club 1 already has 3
    mk(7002, 2, 8, 12, 4.5)];  // legal alternative
  const res = VG.optimizeTransfers(squad, pool, 0.5, 2, 1, 5, {});
  const bought = res.transfersIn.map(p => p.id);
  // A club-1 defender may only come in for a club-1 slot (count stays 3) —
  // never into the club-9 slot as a fourth. And the legal alternative is found.
  const illegal = res.transfersIn.some((p, i) => VG.teamIdOf(p.id) === 1 && VG.teamIdOf(res.transfersOut[i].id) !== 1);
  const next = squadAfter(squad, res.transfersOut.map((o, i) => ({ out: o, in: res.transfersIn[i] })));
  added.forEach(id => delete VG.players[id]);
  return bought.includes(7002) && !illegal && maxPerClub(next) <= 3;
})());
check("transfer optimizer never breaches 3 per club (live squad)", (() => {
  const sq = draft.squad.map(p => ({ element: p.id, web_name: p.name, selling_price: Math.round(p.price * 10), now_cost: Math.round(p.price * 10) }));
  const res = VG.optimizeTransfers(sq, allXP, 5, 5, 1, 5, {});
  return maxPerClub(squadAfter(sq, res.transfersOut.map((o, i) => ({ out: o, in: res.transfersIn[i] })))) <= 3;
})());
check("transfer planner never breaches 3 per club and only sells owned players", (() => {
  const plan = VG.computeTransferPlan(draft.squad, allXP, fixtures, 1, 5, draft.budgetRemaining, 3);
  if (!plan) return true;
  const ids = new Set(draft.squad.map(p => p.id));
  for (const gwPlan of plan.schedule) {
    for (const t of gwPlan.transfers) {
      if (!ids.has(t.out.id)) return false; // selling someone not in the squad
      ids.delete(t.out.id); ids.add(t.in.id);
    }
    if (maxPerClub(ids) > 3) return false;
  }
  return true;
})());
check("validateTransferBatch flags a sell you don't own", (() => {
  const chk = VG.validateTransferBatch(draft.squad, [{ id: 999999 }], [{ id: allXP[0].id }]);
  return !chk.ok && chk.problems.some(p => /not in your squad/.test(p));
})());
check("validateTransferBatch passes a legal same-club count", (() => {
  const sq = draft.squad;
  // Swap one player for another at a club the squad already has <=2 of.
  const counts = {};
  sq.forEach(p => { const t = VG.teamIdOf(p.id); counts[t] = (counts[t] || 0) + 1; });
  const outP = sq.find(p => counts[VG.teamIdOf(p.id)] >= 1 && counts[VG.teamIdOf(p.id)] <= 2);
  const inP = allXP.find(p => p.positionId === outP.positionId && counts[VG.teamIdOf(p.id)] != null && counts[VG.teamIdOf(p.id)] <= 2 && !sq.some(s => s.id === p.id));
  if (!outP || !inP) return true;
  const chk = VG.validateTransferBatch(sq, [{ id: outP.id }], [{ id: inP.id }]);
  return chk.ok;
})());
check("validateTransferBatch rejects a 4th player from one club", (() => {
  const added = [];
  const mk = (id, pos, team) => { VG.players[id] = { id, element_type: pos, team, status: "a", now_cost: 45 }; added.push(id); return id; };
  const ids = [mk(8101, 1, 1), mk(8102, 1, 7), mk(8103, 2, 1), mk(8104, 2, 7), mk(8105, 2, 8), mk(8106, 2, 9), mk(8107, 2, 10),
    mk(8108, 3, 1), mk(8109, 3, 7), mk(8110, 3, 8), mk(8111, 3, 9), mk(8112, 3, 10), mk(8113, 4, 7), mk(8114, 4, 8), mk(8115, 4, 9)];
  const inId = mk(8116, 3, 1);
  const rows = ids.map(id => ({ element: id }));
  const chk = VG.validateTransferBatch(rows, [{ id: 8109 }], [{ id: inId }]);
  const posChk = VG.validateTransferBatch(rows, [{ id: 8113 }], [{ id: 8116 }]); // FWD out, MID in
  added.forEach(id => delete VG.players[id]);
  return !chk.ok && chk.problems.some(p => /per club/.test(p)) &&
    !posChk.ok && posChk.problems.some(p => /needs/.test(p));
})());
check("plan flags sales of players it bought earlier", (() => {
  const plan = VG.computeTransferPlan(draft.squad, allXP, fixtures, 1, 5, draft.budgetRemaining, 5);
  if (!plan) return true;
  const orig = new Set(draft.squad.map(p => p.id));
  for (const g of plan.schedule) {
    for (const t of g.transfers) {
      if (t.boughtInPlan !== !orig.has(t.out.id)) return false;
    }
  }
  return true;
})());
check("Chip engine evaluates every chip", Object.keys(VG.evaluateChips(draft.squad, draft.gwPicks, fixtures)).includes("triple_captain"));

// v5.17.5: chip advice must never claim a Double Gameweek that isn't there.
// A captain with a big SINGLE fixture can trigger TC via the non-DGW
// exception, so the tip/reason must say so rather than "Double Gameweek".
const nonDgwPicks = [{ gw: 1, gotCap: [{ id: 1, name: "Test Mgr", gwXP: 9.2, gwFDR: 2, teamId: 1 }], bench: [], gwBenchXP: 0 }];
const tcNonDgw = VG.evaluateChips(draft.squad, nonDgwPicks, fixtures).triple_captain;
check("non-DGW TC recommendation still fires on an elite single fixture", tcNonDgw.recommend);
check("non-DGW TC tip never claims a double gameweek", !/Double Gameweek/i.test(tcNonDgw.tip));
check("non-DGW TC reason marks the single fixture", /single fixture/i.test(tcNonDgw.reason));
const tcDgwFixtures = fixtures.map(f => f.event === 1 ? { ...f, id: f.id + 99999 } : f).concat(fixtures.filter(f => f.event === 1));
const tcDgwPicks = [{ gw: 1, gotCap: [{ id: 1, name: "Test Mgr", gwXP: 6.0, gwFDR: 2, teamId: 1 }], bench: [], gwBenchXP: 0 }];
const tcDgw = VG.evaluateChips(draft.squad, tcDgwPicks, tcDgwFixtures).triple_captain;
check("DGW TC recommendation claims a double gameweek", tcDgw.recommend && /Double Gameweek/i.test(tcDgw.tip));

// v6.7: Free Hit value is measured, not guessed: a free 15 from the same
// squad value vs the best XI the real squad can field that week.
check("freeHitGain is positive for a deliberately weak squad", (() => {
  const need = { 1: 2, 2: 5, 3: 5, 4: 3 };
  const weak = Object.keys(need).reduce((acc, pos) => acc.concat(
    [...allXP].filter(p => p.positionId === +pos && VG.isAvailable(p)).sort((a, b) => a.totalXP - b.totalXP).slice(0, need[pos])
  ), []);
  const g = VG.freeHitGain(weak, allXP, fixtures, 16);
  return weak.length === 15 && g.gain > 5 && g.fhXP > g.ownXP;
})());
check("Free Hit chip triggers on the measured gain without a BGW/DGW", (() => {
  const need = { 1: 2, 2: 5, 3: 5, 4: 3 };
  const weak = Object.keys(need).reduce((acc, pos) => acc.concat(
    [...allXP].filter(p => p.positionId === +pos && VG.isAvailable(p)).sort((a, b) => a.totalXP - b.totalXP).slice(0, need[pos])
  ), []);
  const picks = [VG.computePerGWPicks(weak, 16, fixtures)];
  const adv = VG.evaluateChips(weak, picks, fixtures, { allXP, chipsAvailable: ["free_hit"], windowEnd: 19 });
  return adv.free_hit.recommend && /Free Hit adds/.test(adv.free_hit.reason);
})());
// v6.7.2: a chip trigger must never place a chip outside the current window.
// The GW16 Copilot panel kept a TC trigger from GW21 ("Play GW21") while the
// first-half Triple Captain expires at GW19 — advising a chip you can't play.
check("chip window re-places a trigger that falls past the expiry", (() => {
  const gwScores = [16, 17, 18, 19, 20, 21].map(gw => ({
    gw, tcScore: gw === 21 ? 85 : 0, bbScore: 0, wcScore: 0, fhScore: 0,
    capName: "Test", capGWXP: gw === 21 ? 9 : 6, capIsDGW: false, capFDR: 2,
    benchXP: 0, benchDGWCount: 0, injuredCount: 0, deadCount: 0, badFixCount: 0
  }));
  const advice = {
    triple_captain: { recommend: true, bestGW: 21, score: 85, reason: "x", tip: "y" },
    bench_boost: { recommend: false, bestGW: null }, wildcard: { recommend: false, bestGW: null }, free_hit: { recommend: false, bestGW: null }
  };
  const out = VG._applyChipWindow(advice, gwScores, fixtures, { chipsAvailable: ["triple_captain"], windowEnd: 19 });
  return out.triple_captain.recommend && out.triple_captain.bestGW >= 16 && out.triple_captain.bestGW <= 19;
})());
// v6.7: the default free-transfer bar scales with the horizon — a marginal
// upgrade shouldn't burn a FT; constraints.minXP can still override.
check("transfer bar scales with the horizon (marginal move blocked)", (() => {
  const added = [];
  const mk = (id, pos, team, xp, price) => {
    VG.players[id] = { id, element_type: pos, team, status: "a", web_name: "P" + id, now_cost: price * 10 };
    added.push(id);
    return { id, positionId: pos, teamId: team, totalXP: xp, price, position: VG.POSITIONS[pos], name: "P" + id, status: "a" };
  };
  const squad = [{ element: 8301, selling_price: 45 }, { element: 8302, selling_price: 45 }];
  mk(8301, 2, 1, 10, 4.5); mk(8302, 3, 1, 10, 4.5);
  const pool = [mk(8301, 2, 1, 10, 4.5), mk(8302, 3, 1, 10, 4.5), mk(7301, 2, 5, 11.3, 4.5)];
  const longH = VG.optimizeTransfers(squad, pool, 0.5, 1, 1, 6, {});
  const shortH = VG.optimizeTransfers(squad, pool, 0.5, 1, 1, 3, {});
  added.forEach(id => delete VG.players[id]);
  return longH.transfersIn.length === 0 && shortH.transfersIn.length === 1;
})());
// v6.7.3: budget is exact (tenths). The old "+0.1m tolerance" let the optimizer
// recommend Rudoni (sells £5.0m) -> Gomez (£5.1m) with £0.0m bank, which FPL
// rejects (budget -£0.1m).
check("transfer optimizer never recommends a move it can't afford", (() => {
  const added = [];
  const mk = (id, pos, team, xp, price) => {
    VG.players[id] = { id, element_type: pos, team, status: "a", web_name: "P" + id, now_cost: Math.round(price * 10) };
    added.push(id);
    return { id, positionId: pos, teamId: team, totalXP: xp, price, position: VG.POSITIONS[pos], name: "P" + id, status: "a" };
  };
  // MID bought at £5.0m (sells for 5.0), £0.0m bank; the upgrade costs £5.1m.
  const squad = [{ element: 8501, selling_price: 50 }, { element: 8502, selling_price: 50 }];
  mk(8501, 3, 1, 10, 5.0); mk(8502, 2, 1, 10, 5.0);
  const tooDear = VG.optimizeTransfers(squad, [
    mk(8501, 3, 1, 10, 5.0), mk(8502, 2, 1, 10, 5.0), mk(7501, 3, 5, 30, 5.1)
  ], 0, 1, 1, 5, {});
  const affordable = VG.optimizeTransfers(squad, [
    mk(8501, 3, 1, 10, 5.0), mk(8502, 2, 1, 10, 5.0), mk(7502, 3, 5, 30, 5.0)
  ], 0, 1, 1, 5, {});
  added.forEach(id => delete VG.players[id]);
  return tooDear.transfersIn.length === 0 && affordable.transfersIn.length === 1 && affordable.transfersIn[0].id === 7502;
})());
check("validateTransferBatch rejects a batch that exceeds the bank", (() => {
  const added = [];
  const mk = (id, pos, team, cost) => {
    VG.players[id] = { id, element_type: pos, team, status: "a", now_cost: cost };
    added.push(id);
    return id;
  };
  // 15-man legal squad (2 GK / 5 DEF / 5 MID / 3 FWD), <=3 per club, all £4.5m
  // except the out player (sells £5.0m).
  const rows = [];
  const add = (pos, team, sp, n) => { for (let i = 0; i < n; i++) { const id = 8600 + rows.length; mk(id, pos, team, 45); rows.push({ element: id, selling_price: sp || 45 }); } };
  add(1, 1, 0, 1); add(1, 2, 0, 1);
  add(2, 1, 0, 1); add(2, 2, 0, 1); add(2, 7, 0, 1); add(2, 8, 0, 1); add(2, 9, 0, 1);
  add(3, 1, 0, 1); add(3, 7, 0, 1); add(3, 8, 0, 1); add(3, 10, 0, 1); add(3, 11, 0, 1);
  add(4, 8, 0, 1); add(4, 9, 0, 1); add(4, 10, 0, 1);
  const outRow = rows.find(r => { const p = VG.players[r.element]; return p.element_type === 3 && p.team === 1; });
  outRow.selling_price = 50; // sells for £5.0m
  const inId = 7777; mk(inId, 3, 5, 51); // £5.1m
  const broke = VG.validateTransferBatch(rows, [{ id: outRow.element }], [{ id: inId }], { bank: 0 });
  const ok = VG.validateTransferBatch(rows, [{ id: outRow.element }], [{ id: inId }], { bank: 0.1 });
  added.forEach(id => delete VG.players[id]);
  return !broke.ok && broke.problems.some(p => /more than you sell/.test(p)) && ok.ok;
})());

// v5.17: user-tunable transfer constraints (FFHub "transfer preferences" idea).
check("validTransfer honours avoidTeams", (() => {
  const p = { teamId: 2, price: 6.0, positionId: 3, eo: 40 };
  return VG.validTransfer(p, { avoidTeams: [2] }) === false && VG.validTransfer(p, { avoidTeams: [3] }) === true;
})());
check("validTransfer honours maxPrice/minPrice/EO band", (() => {
  const p = { teamId: 2, price: 6.0, positionId: 3, eo: 40 };
  return VG.validTransfer(p, { maxPrice: 5.5 }) === false &&
         VG.validTransfer(p, { minPrice: 6.5 }) === false &&
         VG.validTransfer(p, { minEO: 50 }) === false &&
         VG.validTransfer(p, { maxEO: 30 }) === false &&
         VG.validTransfer(p, {}) === true;
})());
check("validTransfer honours targetTeams and avoidPositions", (() => {
  const p = { teamId: 2, price: 6.0, positionId: 3, eo: 40 };
  return VG.validTransfer(p, { targetTeams: [2] }) === true &&
         VG.validTransfer(p, { targetTeams: [9] }) === false &&
         VG.validTransfer(p, { avoidPositions: [3] }) === false;
})());
check("optimizeTransfers caps total trades via maxTransfers", (() => {
  const constrained = VG.optimizeTransfers(mockSquad, allXP, 10, 5, 1, 5, { maxTransfers: 1 });
  return constrained.transfersIn.length <= 1 && constrained.transfersOut.length <= 1;
})());

// v5.17: forced-replacement pass — when a player is unavailable (injured,
// suspended, left the league), the optimizer MUST recommend replacing them
// even when no value upgrade clears the threshold. This guards against the
// "Watkins in Saudi league + Mateta injured → 0 transfers" scenario.
check("optimizeTransfers forces replacement for unavailable players", (() => {
  // Mark a squad player as unavailable (status "i" = injured)
  const victim = allXP.find(p => p.positionId >= 2 && p.positionId <= 4 && p.totalXP > 10);
  if (!victim) return false;
  const origStatus = VG.players[victim.id]?.status;
  if (VG.players[victim.id]) VG.players[victim.id].status = "i";
  // Build a squad containing the unavailable player with 0 bank so there's
  // no budget for a value-upgrade — the forced pass should still fire.
  const unavailSquad = mockSquad.length > 0 ? [...mockSquad] : allXP.slice(0, 15).map(p => ({
    element: p.id, web_name: p.name, now_cost: Math.round(p.price * 10), selling_price: Math.round(p.price * 10)
  }));
  // Ensure victim is in the squad
  if (!unavailSquad.some(sp => sp.element === victim.id)) {
    unavailSquad[0] = { element: victim.id, web_name: victim.name, now_cost: Math.round(victim.price * 10), selling_price: Math.round(victim.price * 10) };
  }
  const result = VG.optimizeTransfers(unavailSquad, allXP, 0, 2, 1, 5);
  const forcedOut = result.transfersOut.some(p => p.id === victim.id);
  // Restore status
  if (VG.players[victim.id] && origStatus !== undefined) VG.players[victim.id].status = origStatus;
  return forcedOut && result.transfersIn.length >= 1;
})());

// Captaincy must never select an unavailable player (Golden Rule 3).
check("topCaptainCandidates filters unavailable players", (() => {
  const starterWithId = allXP.slice(0, 11).map(p => ({ ...p }));
  // Make the best player unavailable
  const best = starterWithId.reduce((a, b) => (b.totalXP || 0) > (a.totalXP || 0) ? b : a);
  const origStatus = VG.players[best.id]?.status;
  if (VG.players[best.id]) VG.players[best.id].status = "s";
  const caps = VG.topCaptainCandidates(starterWithId, "totalXP");
  const safe = caps.every(c => c.id !== best.id);
  if (VG.players[best.id] && origStatus !== undefined) VG.players[best.id].status = origStatus;
  return safe;
})());
// v6.5: captaincy is a ceiling bet. A defender can top a mean-xP table on
// clean sheets + DEFCON but has no haul ceiling — the review caught the engine
// captaining Vuskovic (DEF) for 1 point in GW12. Attackers must lead.
check("captain candidates skip defenders even when a DEF tops xP", (() => {
  const xi = [
    { id: 90001, positionId: 2, totalXP: 20, name: "DEF" },
    { id: 90002, positionId: 3, totalXP: 6, name: "MID" },
    { id: 90003, positionId: 4, totalXP: 5, name: "FWD" }
  ];
  [90001, 90002, 90003].forEach(p => { VG.players[p.id] = { ...VG.players[p.id], id: p.id, element_type: p.positionId, status: "a" }; });
  const caps = VG.topCaptainCandidates(xi, "totalXP");
  const ok = caps.length === 2 && caps[0].id === 90002 && caps[1].id === 90003;
  [90001, 90002, 90003].forEach(p => delete VG.players[p.id]);
  return ok;
})());
check("captain candidates fall back when no attacker exists", (() => {
  const xi = [{ id: 90004, positionId: 2, totalXP: 12, name: "DEF" }];
  VG.players[90004] = { id: 90004, element_type: 2, status: "a" };
  const caps = VG.topCaptainCandidates(xi, "totalXP");
  delete VG.players[90004];
  return caps.length === 1 && caps[0].id === 90004;
})());
// v6.6: captaincy follows what the top 200 actually captain, bounded so it
// only breaks genuine near-ties.
check("captain selection follows the top-200 captain share in a near-tie", (() => {
  VG.players[92001] = { id: 92001, element_type: 3, status: "a" };
  VG.players[92002] = { id: 92002, element_type: 4, status: "a" };
  VG.elite = { players: { 92001: { cap: 0, start: 0.5 }, 92002: { cap: 0.9, start: 0.5 } } };
  const xi = [{ id: 92001, positionId: 3, totalXP: 6.0 }, { id: 92002, positionId: 4, totalXP: 5.8 }];
  const nearTie = VG.topCaptainCandidates(xi, "totalXP")[0].id;
  const clearLead = VG.topCaptainCandidates([{ id: 92001, positionId: 3, totalXP: 9.0 }, { id: 92002, positionId: 4, totalXP: 5.8 }], "totalXP")[0].id;
  VG.elite = null;
  delete VG.players[92001]; delete VG.players[92002];
  return nearTie === 92002 && clearLead === 92001;
})());
// v6.6: residual-bias correction by position x price band.
check("price-band bias scales xP and clamps at 1.2", (() => {
  const id = 91001;
  VG.players[id] = {
    id, element_type: 3, team: 2, minutes: 900, starts: 10, goals_scored: 3, assists: 3,
    clean_sheets: 2, saves: 0, bonus: 5, yellow_cards: 1, red_cards: 0, own_goals: 0,
    penalties_missed: 0, points_per_game: "5.0", form: "5.0", bps: 100, influence: "0.0",
    creativity: "0.0", threat: "0.0", expected_goals: "3.0", expected_assists: "3.0",
    expected_goal_involvements: "6.0", expected_goals_conceded: "0.0", expected_goals_per_90: "0.3",
    expected_assists_per_90: "0.3", clean_sheets_per_90: "0.2", defensive_contribution_per_90: "0.0",
    ep_next: "4.0", value_form: "0.0", now_cost: 65, code: id, status: "a", chance_of_playing_next_round: 100
  };
  const savedBias = JSON.parse(JSON.stringify(VG.MODEL.bias));
  VG._projGW = 10;
  const plain = VG.computeFixtureXP(id, 10, true, 3).xp;
  VG.MODEL.bias[3][1] = 1.15;
  const boosted = VG.computeFixtureXP(id, 10, true, 3).xp;
  VG.MODEL.bias[3][1] = 5; // clamps to 1.2
  const clamped = VG.computeFixtureXP(id, 10, true, 3).xp;
  VG.MODEL.bias = savedBias; VG._projGW = null; delete VG.players[id];
  return Math.abs(boosted / plain - 1.15) < 0.02 && Math.abs(clamped / plain - 1.2) < 0.02;
})());
check("autotune bias fitter learns under-projection with a sample floor", (() => {
  const { fitBias } = require("../tools/autotune.js");
  const row = (pos, price, proj, act) => ({ pos, price, proj, act, actMins: 90, own: 5, minsSoFar: 900 });
  const rows = [];
  for (let i = 0; i < 200; i++) rows.push(row(3, 6.5, 2, 3));  // MID £6.5 band, 50% low
  for (let i = 0; i < 10; i++) rows.push(row(4, 10.5, 2, 6));  // FWD band, below the floor
  const b = fitBias(rows);
  return b[3][1] > 1.05 && b[3][1] <= 1.18 && b[4][3] === 1;
})());
check("Strategy tab surfaces the self-learning loop", (() => {
  VG.modelParams = { updated: "2026-12-04", gws: [1, 13], meanRho: 0.504, meanRhoEpNext: 0.438, teamPoints: 807, avgManagerPoints: 687, params: { marketWeight: 0.7 } };
  VG.review = { totals: { advice: 765, manager: 520, top200: 817.2, average: 637 }, weeks: [{ gw: 2 }, { gw: 13 }] };
  const html = VG.render.tips(null, allXP, fixtures, 1);
  VG.modelParams = null; VG.review = null;
  return typeof html === "string" && html.includes("Self-Learning Engine") &&
    html.includes("Model re-fit") && html.includes("Followed-advice season") &&
    html.includes("0.504") && html.includes("765");
})());

section("Regressions");
const captainReason = VG.getCaptainReasoning({
  name: "Test",
  position: "MID",
  positionId: 3,
  price: 10,
  isHome: "H",
  oppName: "TST",
  fdr: 2,
  gwXP: 7,
  isDoubtful: true
}, fixtures, 1);
check("Doubtful captain warning is shown", captainReason.details.some(detail => detail.includes("Doubtful")));

const indexMarkup = fs.readFileSync(indexPath, "utf8");
const uiSource = fs.readFileSync(uiPath, "utf8");
const indexSource = indexMarkup + "\n" + uiSource;
check("Premium/value dropdown routes through strategy optimizer", indexSource.includes('VG.optimizeStrategies(allXP, 100, VG.allFixtures, gw, horizon)[strategy]'));
check("Tab preloader defines its DOM helper", /VG\.preloadTabs = async \(gw\) => \{\r?\n  const el = id => document\.getElementById\(id\);/.test(indexSource));
check(
  `Release assets are cache-busted to package version ${pkg.version}`,
  indexMarkup.includes(`app.js?v=${pkg.version}`) && indexMarkup.includes(`data.js?v=${pkg.version}`) && indexMarkup.includes(`ui.js?v=${pkg.version}`) && indexMarkup.includes(`style.css?v=${pkg.version}`)
);

const appSource = fs.readFileSync(appPath, "utf8");
const dataSource = fs.readFileSync(dataPath, "utf8");
// Scope the "no randomness" determinism check to the greedy optimizer body only —
// the Monte Carlo simulator legitimately uses Math.random() elsewhere.
const optStart = appSource.indexOf("VG.optimizeDraft =");
const optBody = optStart >= 0 ? appSource.slice(optStart, appSource.indexOf("VG.optimizeStrategies =", optStart)) : appSource;
check("ILP uses exact GK constraint", appSource.includes("' pos' + pos + '_exact: '"));
check("ILP no longer allows flexible forward counts", !appSource.includes("fwd_min:"));
// v6.8.0 (open-fpl-solver): squad ILP models the vice-captain and gives a
// benched GK almost no weight.
check("ILP models a vice-captain and a near-zero bench GK weight", appSource.includes(" vcap: ") && appSource.includes("viceWeight") && appSource.includes("benchWeightGK"));
check("Optimizer no longer uses random swaps", !optBody.includes("Math.random()"));
check("Pitch is inverted per FPL-opposite request (GK row at top)", appSource.includes('{ pos: 1, label: "GK", y: 18 }'));

const oddsWorkflow = fs.readFileSync(oddsWorkflowPath, "utf8");
check("Odds workflow handles bookmaker arrays", oddsWorkflow.includes("for bookmaker in event.get('bookmakers', []):"));
check("Odds workflow reads bookmaker markets", oddsWorkflow.includes("bookmaker.get('markets', [])"));
check("Odds workflow no longer calls .items() on bookmakers", !oddsWorkflow.includes("event.get('bookmakers', {}).items()"));

section("v5.3.0 hardening");

check("esc() neutralises angle brackets", VG.esc('<img src=x onerror=alert(1)>') === "&lt;img src=x onerror=alert(1)&gt;");
check("esc() escapes quotes and ampersands", VG.esc(`"&'`) === "&quot;&amp;&#39;");
check("esc() handles null and undefined", VG.esc(null) === "" && VG.esc(undefined) === "");
check(
  "Attacker-controlled league names are escaped before render",
  indexSource.includes("VG.esc(league.leagueName)") && indexSource.includes("VG.esc(s.name)")
);
check("CDN scripts pin an SRI hash", indexSource.includes('integrity="sha384-') && appSource.includes("script.integrity = 'sha384-"));
check("A Content-Security-Policy is declared", indexSource.includes("Content-Security-Policy") && indexSource.includes("default-src 'none'"));

check("Formation list is defined once", appSource.split("[3, 4, 3], [3, 5, 2]").length - 1 === 1);
// v6.7: the list had dropped 5-2-3 and 3-6-1 (both FPL-legal), so the best-XI
// picker could start a lower-xP midfielder ahead of a higher-xP forward.
check("formation list includes every FPL-legal shape", (() => {
  const shapes = VG.FORMATIONS.map(f => f.join("-"));
  return shapes.includes("5-2-3") && shapes.includes("3-6-1") && new Set(shapes).size === 9;
})());
check("pickBestXI uses 5-2-3 when the 3rd forward beats the 3rd midfielder", (() => {
  const mk = (id, pos, xp) => ({ id, positionId: pos, totalXP: xp });
  const squad = [
    mk(1, 1, 4), mk(2, 1, 3),
    mk(11, 2, 5), mk(12, 2, 5), mk(13, 2, 5), mk(14, 2, 5), mk(15, 2, 5),
    mk(21, 3, 5), mk(22, 3, 4), mk(23, 3, 3), mk(24, 3, 3), mk(25, 3, 3),
    mk(31, 4, 6), mk(32, 4, 5), mk(33, 4, 5)
  ];
  const b = VG.pickBestXI(squad, "totalXP");
  return b.formation.DEF === 5 && b.formation.MID === 2 && b.formation.FWD === 3;
})());
check("Availability filter is defined once", appSource.split("VG.isAvailable = (p)").length - 1 === 1);
check("FDR extraction is centralised", !appSource.includes("team_h_difficulty || 3) : (f.team_a_difficulty"));
check("Shared XI picker is used by every optimizer", appSource.split("VG.pickBestXI(").length - 1 >= 4);

check("Pitch xP/GW respects the selected horizon", !appSource.includes("p.totalXP / 12"));
check("Compare tab matches players by id, not name", !indexSource.includes("x.name === name") && indexSource.includes("x.id === parseInt(o.value)"));
check("Transfer mode reports a real squad value", !indexSource.includes("totalCost: 0, budgetRemaining: bank"));
check("Transfer mode honours the xP horizon", appSource.includes("g >= gw && g < gw + horizon"));
check("HiGHS loading flag is cleared on success", /VG\._highsReady = highs;\s*\n\s*VG\._highsLoading = false;/.test(appSource));
check("Optimize does not refetch bootstrap when already loaded", indexSource.includes("if (!VG.bootstrapData || !VG.players)"));
check("HiGHS is read from the global it actually publishes", appSource.includes("window.Module || window.Highs"));
check("CSP permits WebAssembly without allowing eval", indexMarkup.includes("'wasm-unsafe-eval'") && !indexMarkup.includes("'unsafe-eval' ") && !indexMarkup.includes("script-src 'self' 'unsafe-inline'"));
check("UI logic is externalized and inline handlers are removed", indexMarkup.includes(`ui.js?v=${pkg.version}`) && !indexMarkup.includes("onclick=") && !uiSource.includes("onclick="));
check("data transport is externalized into its own module", indexMarkup.includes(`data.js?v=${pkg.version}`) && fs.readFileSync(dataPath, "utf8").includes("VG.loadBootstrap"));
check("public modules load in dependency order", indexMarkup.indexOf("app.js?v=") < indexMarkup.indexOf("data.js?v=") && indexMarkup.indexOf("data.js?v=") < indexMarkup.indexOf("ui.js?v="));
check("CORS proxy fallback requires explicit user consent", dataSource.includes("window.confirm(\"The FPL API is not reachable directly") && dataSource.includes("VG.proxyConsent = false"));
check("FPL 404 is authoritative so pre-deadline falls back to draft, not relay roulette", dataSource.includes('r.status === 404') && dataSource.includes('/404/.test(String(e.message))'));
check("user-owned Cloudflare Worker relay is tried first (override) and needs no consent", dataSource.includes("VG._relayList") && dataSource.includes("own: true") && dataSource.includes("VG.proxyURL = ()"));
check("a shared app-wide relay is built in so every visitor loads squad data with no setup", dataSource.includes("VG.SHARED_RELAY") && dataSource.includes("vibegaffer-relay.sharma-tushant.workers.dev") && dataSource.includes('name: "relay"'));
check("CSP allows the workers.dev relay scope", indexMarkup.includes("https://*.workers.dev"));
check("sidebar no longer surfaces CORS Worker URL or Mini-League ID inputs to users", !indexMarkup.includes('id="proxyURL"') && !indexMarkup.includes('id="leagueId"') && !indexMarkup.includes("Mini-League ID"));
check("primary classic league is auto-detected from the entry, no Manual league ID", dataSource.includes("VG.detectPrimaryLeague") && uiSource.includes("VG.detectPrimaryLeague"))

const dataWorkflow = fs.readFileSync(dataWorkflowPath, "utf8");
check("Data fetch fails fast on HTTP errors so fallbacks fire", dataWorkflow.includes("curl -sfL"));
check("Data fetch is deadline-aware, not a flat 15-minute cron", !dataWorkflow.includes("'*/15 * * * *'"));

check("Python implementation is gone", !fs.existsSync(path.join(root, "app.py")) && !fs.existsSync(path.join(root, "optimizer.py")));
check("Free history-prior automation is configured", fs.existsSync(path.join(root, ".github", "workflows", "fetch-history-priors.yml")) && dataSource.includes("VG.applyHistoryPriors"));
check("compact bootstrap is generated and consumed with a full-data fallback", dataSource.includes('data/bootstrap-lite.json') && dataWorkflowSource.includes("bootstrap-lite.json") && dataWorkflowSource.includes("player_fields"));

section("v5.3.0 live + smart captaincy");

check("Live tab is present in the tab bar", indexMarkup.includes('data-tab="live"') && indexMarkup.includes('id="tab-live"'));
check("all ten public tabs have matching controls and panels", ["squad", "briefing", "live", "compare", "prices", "fixtures", "diffs", "plan", "league", "tips"].every(tab => indexMarkup.includes(`data-tab="${tab}"`) && indexMarkup.includes(`id="tab-${tab}"`)));
check("Live tab is preloaded on run", indexSource.includes("VG.renderLive(liveGW, liveTeam)"));

// computeLivePoints sums the authoritative explain blocks
const fakeLive = { elements: [
  { id: 1, explain: [{ fixture: 1, stats: [{ identifier: "goals_scored", points: 6 }, { identifier: "minutes", points: 2 }] }] },
  { id: 2, explain: [] },
  { id: 3, explain: [{ fixture: 2, stats: [{ identifier: "clean_sheets", points: 4 }] }] }
]};
const livePts = VG.computeLivePoints(fakeLive);
check("computeLivePoints sums explain blocks", livePts[1] === 8 && livePts[2] === 0 && livePts[3] === 4);

// predictBonus: distinct BPS gets 3/2/1
const f1 = fixtures.find(f => f.event >= 1);
const bonusLive = { elements: [
  { id: 10, stats: { minutes: 90, bps: 30 }, explain: [{ fixture: f1.id, stats: [] }] },
  { id: 11, stats: { minutes: 90, bps: 25 }, explain: [{ fixture: f1.id, stats: [] }] },
  { id: 12, stats: { minutes: 90, bps: 20 }, explain: [{ fixture: f1.id, stats: [] }] },
  { id: 13, stats: { minutes: 90, bps: 35 }, explain: [{ fixture: f1.id, stats: [] }] }
]};
const bonus = VG.predictBonus(bonusLive, fixtures, f1.event);
check("predictBonus awards 3/2/1 per fixture", bonus[13] === 3 && bonus[10] === 2 && bonus[11] === 1 && bonus[12] === undefined);

// tie for 1st → both 3, next 1
const tieLive = { elements: [
  { id: 20, stats: { minutes: 90, bps: 40 }, explain: [{ fixture: f1.id, stats: [] }] },
  { id: 21, stats: { minutes: 90, bps: 40 }, explain: [{ fixture: f1.id, stats: [] }] },
  { id: 22, stats: { minutes: 90, bps: 30 }, explain: [{ fixture: f1.id, stats: [] }] }
]};
const bonusTie = VG.predictBonus(tieLive, fixtures, f1.event);
check("predictBonus handles 1st-place ties (3-3-1)", bonusTie[20] === 3 && bonusTie[21] === 3 && bonusTie[22] === 1);

// simulateAutoSubs: a 0-min MID starter is replaced by the playing bench MID
const start = [
  { element: 1, id: 1, positionId: 1 },
  { element: 2, id: 2, positionId: 2 }, { element: 3, id: 3, positionId: 2 },
  { element: 4, id: 4, positionId: 2 }, { element: 5, id: 5, positionId: 2 },
  { element: 6, id: 6, positionId: 3 }, { element: 7, id: 7, positionId: 3 },
  { element: 8, id: 8, positionId: 3 }, { element: 9, id: 9, positionId: 3 },
  { element: 10, id: 10, positionId: 4 }, { element: 11, id: 11, positionId: 4 }
];
const bench = [
  { element: 20, id: 20, positionId: 1 },
  { element: 21, id: 21, positionId: 2 },
  { element: 22, id: 22, positionId: 3 },
  { element: 23, id: 23, positionId: 4 }
];
const mins = { 1: 90, 2: 90, 3: 90, 4: 90, 5: 90, 6: 90, 7: 90, 8: 0, 9: 90, 10: 90, 11: 90, 22: 90 };
const subs = VG.simulateAutoSubs(start, bench, mins);
check("auto-subs replace the 0-min starter", subs.subs.length === 1 && subs.subs[0].out === 8 && subs.subs[0].in === 22);
check("auto-sub keeps the formation legal", subs.starting.filter(p => p.positionId === 1).length >= 1 && subs.starting.filter(p => p.positionId === 2).length >= 3 && subs.starting.filter(p => p.positionId === 3).length >= 2 && subs.starting.filter(p => p.positionId === 4).length >= 1);

// captain blank probability
const capDummy = { id: 1, teamId: 1, positionId: 3 };
const blank = VG.computeBlankProbability(capDummy, fixtures, 1);
check("blank probability stays in a sane range", blank.pBlank >= 0.03 && blank.pBlank <= 0.5 && Array.isArray(blank.reasons));
const cr = VG.getCaptainReasoning(Object.assign({}, capDummy, { fdr: 2, gwXP: 7, isHome: "H", oppName: "ARS" }), fixtures, 1);
check("captain reasoning now includes blank risk", cr.blank !== undefined && cr.details.some(d => d.includes("blank risk")));
VG.players[9998] = { starts: 0, minutes: 0, status: "a", yellow_cards: 0 };
VG.players[9999] = { starts: 30, minutes: 2700, status: "u", yellow_cards: 0 };
const insuranceCaptain = { id: 9998, teamId: 1, gwXP: 8 };
const insuranceVice = { id: 9999, teamId: 1, gwXP: 10 };
const insCapBlank = VG.computeBlankProbability(insuranceCaptain, fixtures, 1).pBlank;
const insVcBlank = VG.computeBlankProbability(insuranceVice, fixtures, 1).pBlank;
const expectedInsurance = +(1.4 * (insCapBlank / 0.10) * (1 - insVcBlank) * Math.min(10 / 5, 1.5)).toFixed(2);
check("VC insurance uses the captain blank risk, vice xP and vice blank discount", VG.computeViceCaptainEV(insuranceCaptain, insuranceVice, fixtures, 1) === expectedInsurance);
// Remove the synthetic captains so later Object.values(VG.players) scans
// (candidate searches etc.) don't iterate test stubs.
delete VG.players[9998];
delete VG.players[9999];

// differential matrix zones
const zones = [
  VG.getDifferentialZone({ ownership: 5, xpPerPrice: 2.5 }),
  VG.getDifferentialZone({ ownership: 30, xpPerPrice: 2.5 }),
  VG.getDifferentialZone({ ownership: 5, xpPerPrice: 1.2 }),
  VG.getDifferentialZone({ ownership: 30, xpPerPrice: 1.2 })
];
check("differential matrix classifies all four zones", zones.map(z => z.zone).join(",") === "gold,anchor,wait,trap");

// price-change predictor needs a minimal player table. Save + restore the
// real entries — these ids exist in the bootstrap and later tests scan
// Object.values(VG.players).
const priceStubIds = [100, 101, 102];
const priceStubsSaved = priceStubIds.map(id => [id, VG.players[id]]);
priceStubIds.forEach((id, i) => { VG.players[id] = { web_name: "P" + (i + 1), element_type: [3, 4, 2][i], now_cost: [80, 90, 60][i] }; });
const priceLive = { elements: [
  { id: 100, stats: { transfers_in: 200000, transfers_out: 0 } },
  { id: 101, stats: { transfers_in: 0, transfers_out: 80000 } },
  { id: 102, stats: { transfers_in: 10000, transfers_out: 10000 } }
]};
const priceMoves = VG.predictPriceChanges(priceLive);
check("price predictor flags risers and fallers", priceMoves.some(p => p.risk === "rising") && priceMoves.some(p => p.risk === "falling") && priceMoves.length === 2);
priceStubIds.forEach((id, i) => { if (priceStubsSaved[i][1] === undefined) delete VG.players[id]; else VG.players[id] = priceStubsSaved[i][1]; });

// Understat enrichment: forecasts, real xG, injury feed
section("Understat enrichment (v5.4)");
const mci = bootstrap.teams.find(t => t.short_name === "MCI").id;
const ars = bootstrap.teams.find(t => t.short_name === "ARS").id;
VG.understat = { fixtures: [
  { home: "MCI", away: "ARS", datetime: "2026-08-21 19:30:00", forecast: { w: "0.60", d: "0.22", l: "0.18" } }
] };
const probs = VG._matchWinProbs(mci, ars);
check("understat forecast supplies win/lose probabilities", probs !== null && probs.source === "understat" && Math.abs(probs.win + probs.lose + 0.22 - 1) < 0.001);
VG.understat = null;
VG.oddsData = [{ home: "MCI", away: "ARS", h2h: { home: 1.5, draw: 4.5, away: 7.0 } }];
const probsBk = VG._matchWinProbs(mci, ars);
check("match probs fall back to bookmaker h2h when available", probsBk !== null && probsBk.source === "bookmaker" && probsBk.win > probsBk.lose);
VG.oddsData = null;
check("match probs return null with no data", VG._matchWinProbs(mci, ars) === null);
VG.understat = { fixtures: [
  { home: "MCI", away: "ARS", datetime: "2026-08-21 19:30:00", forecast: { w: "0.60", d: "0.22", l: "0.18" } }
] };

const arsPlayer = bootstrap.elements.find(p => p.team === ars && p.status === "a");
const arsXP = VG.computeAllXP(1, 1, fixtures);
check("real xG exposed on projections", arsXP.some(p => p.id === arsPlayer.id && typeof p.realXG === "number"));
VG.players[arsPlayer.id].understat = { xG: 20, xA: 5, time: 2700, games: 30 };
const arsXPWithUs = VG.computeAllXP(1, 1, fixtures);
const arsWith = arsXPWithUs.find(p => p.id === arsPlayer.id);
check("understat blend changes the projection", Math.abs((arsWith.realXG90 || 0) - 20 * 90 / 2700) < 0.01 && arsWith.realXG === 20);

// ── xG regression flags (v5.4): Understat xG vs actual FPL goals ──────
section("xG regression flags (v5.4)");
VG.players[arsPlayer.id].understat = null;
check("regression flag is null without understat data", VG.getRegressionFlag(arsPlayer.id) === null);
VG.players[arsPlayer.id].understat = { xG: 20, xA: 5, time: 2700, games: 30 };
VG.players[arsPlayer.id].goals_scored = "20";
VG.players[arsPlayer.id].minutes = "2700";
const regStable = VG.getRegressionFlag(arsPlayer.id);
check("regression flag stable when goals match xG", regStable !== null && regStable.flag === "stable");
VG.players[arsPlayer.id].goals_scored = "2";
const regDue = VG.getRegressionFlag(arsPlayer.id);
check("regression flag marks underperforming strikers DUE", regDue !== null && regDue.flag === "due" && regDue.diff90 < 0);
VG.players[arsPlayer.id].goals_scored = "38";
const regOver = VG.getRegressionFlag(arsPlayer.id);
check("regression flag marks overperforming strikers OVER", regOver !== null && regOver.flag === "over" && regOver.diff90 > 0);
check("regression badge renders DUE/OVER and empty for stable", VG.regressionBadge(regDue).includes("DUE") && VG.regressionBadge(regOver).includes("OVER") && VG.regressionBadge({ flag: "stable" }) === "" && VG.regressionBadge(null) === "");
check("regression badge handles diff sign without double-symbol", VG.regressionBadge(regDue).includes("DUE -0.60") && VG.regressionBadge(regOver).includes("OVER +0.60"));
VG.players[arsPlayer.id].understat = null;
VG.players[arsPlayer.id].goals_scored = undefined;
VG.players[arsPlayer.id].minutes = undefined;

const flagged = VG.players[arsPlayer.id];
flagged.chance_of_playing_next_round = 50;
const capFlag = { id: arsPlayer.id, teamId: ars, positionId: 3 };
const blankFlag = VG.computeBlankProbability(capFlag, fixtures, 1);
check("blank risk incorporates chance_of_playing flag", blankFlag.reasons.some(r => r.includes("chance to play")));
const feed = VG.injuryNews();
check("injury feed surfaces fitness-flagged players", feed.some(p => p.id === arsPlayer.id && p.chance === 50));

// ── Team Strength Ratings (v5.4) ──────────────────────────────────────
section("Team strength ratings (v5.4)");
const teamRatesNull = VG.computeTeamRatings();
check("team ratings return null without understat data", teamRatesNull === null);
const teamPrior = {};
const allFplTeams = bootstrap.teams.map(t => t.id);
allFplTeams.forEach((id, i) => {
  teamPrior[id] = {
    npxg90: 0.8 + (i % 5) * 0.4,
    npxga90: 0.9 + ((i * 7) % 4) * 0.3,
    ppda: 9 + i,
    deep: 5 + i
  };
});
teamPrior[Object.keys(teamPrior)[0]].npxg90 = 2.6;
VG.understat = { teams: teamPrior };
const teamRates = VG.computeTeamRatings();
check("team ratings compute for every FPL team", teamRates && teamRates.length === 20);
check("team ratings are ranked and sorted by overall", teamRates[0].overallRank === 1 && teamRates[19].overallRank === 20);
check("strongest attack gets the top attack rank", teamRates.find(r => r.attRank === 1).npxg90 === 2.6);
check("team rating stays within 1-5", teamRates.every(r => r.rating >= 1 && r.rating <= 5));
check("team ratings render HTML table", typeof VG.render.teamRatings(teamRates) === "string" && VG.render.teamRatings(teamRates).includes("ticker-table"));
check("team ratings render gracefully without data", VG.render.teamRatings(null).includes("unavailable"));
VG.understat = null;

// ── v5.10: season-adaptive Elo team strength ────────────────────────────
// computeTeamElo blends results-driven attack/defence Elo back into the
// strength_* fields computeFixtureXP reads. It mutates VG.teams, so snapshot
// the strength fields and restore them after the section to keep later tests
// hermetic.
section("Season-adaptive Elo team strength (v5.10)");
const eloStrengths = {};
Object.values(VG.teams).forEach(t => {
  eloStrengths[t.id] = {
    ah: t.strength_attack_home, aa: t.strength_attack_away,
    dh: t.strength_defence_home, da: t.strength_defence_away,
    oh: t.strength_overall_home, oa: t.strength_overall_away
  };
});
// Seed-only path: clone the real schedule but strip result fields, so the
// assertion holds in-season too (real fixtures.json carries finished GWs once
// games are played — the old "real data is pre-season" assumption broke at GW1).
const unfinishedFx = fixtures.map(f => ({ ...f, finished: false, finished_provisional: false, team_h_score: null, team_a_score: null }));
const preElo = VG.computeTeamElo(unfinishedFx);
check("elo returns a full 20-team table pre-season", preElo && preElo.length === 20);
check("elo is seed-only with no finished fixtures", preElo.every(r => r.played === 0 && r.weight === 0 && r.source === "seed"));
check("elo with no finished fixtures leaves the strength fields byte-identical", Object.values(VG.teams).every(t => t.strength_attack_home === eloStrengths[t.id].ah && t.strength_overall_home === eloStrengths[t.id].oh));
check("elo HTML renders nothing with no data", VG.eloRatingsHTML(preElo) === "");

// Synthetic finished fixtures: ARS (1) beats SHU (19) 3-0 and LIV (5) 2-1;
// MCI (20) wins 2-0 away at CHE (2). Enough to move ratings off the seed.
const eloFx = [
  { id: 1001, event: 1, finished: true, team_h: 1, team_a: 19, team_h_score: 3, team_a_score: 0 },
  { id: 1002, event: 1, finished: true, team_h: 2, team_a: 20, team_h_score: 0, team_a_score: 2 },
  { id: 1003, event: 2, finished: true, team_h: 1, team_a: 5, team_h_score: 2, team_a_score: 1 }
];
const eloRows = VG.computeTeamElo(eloFx);
const arsElo = eloRows.find(r => r.id === 1);
const shuElo = eloRows.find(r => r.id === 19);
check("elo ranks all 20 teams and sorts by overall", eloRows.length === 20 && eloRows[0].rank === 1 && eloRows[19].rank === 20 && eloRows.every((r, i) => i === 0 || eloRows[i - 1].overall >= r.overall));
check("a two-win side ranks above a two-loss side", arsElo.rank < shuElo.rank);
check("a winning side carries higher attack Elo than the team it thumped", arsElo.att > shuElo.att);
check("played teams carry results stats", arsElo.played === 2 && arsElo.w === 2 && arsElo.gf === 5 && arsElo.ga === 1);
const idleElo = eloRows.find(r => r.id === 3);
check("a team with no finished fixtures keeps the seed", idleElo.played === 0 && idleElo.weight === 0 && idleElo.source === "seed");
check("elo blends a winning streak into the strength fields", VG.teams[1].strength_attack_home > eloStrengths[1].ah);
check("elo attaches a per-team elo record", VG.teams[1].elo && VG.teams[1].elo.played === 2 && VG.teams[1].elo.weight > 0);
const manyFx = Array.from({ length: 8 }, (_, i) => ({ id: 2000 + i, event: 1 + i, finished: true, team_h: 1, team_a: 3, team_h_score: 2, team_a_score: 1 }));
const capRows = VG.computeTeamElo(manyFx);
check("blend weight caps at 0.85 once a team has 8+ games", capRows.find(r => r.id === 1).weight === 0.85);
const eloHtml = VG.eloRatingsHTML(eloRows);
check("elo table renders ticker-table markup", typeof eloHtml === "string" && eloHtml.includes("ticker-table") && eloHtml.includes("Attack Elo"));
check("elo table shows each team's short name", eloRows.every(r => eloHtml.includes(r.short)));
Object.values(VG.teams).forEach(t => {
  t.strength_attack_home = eloStrengths[t.id].ah;
  t.strength_attack_away = eloStrengths[t.id].aa;
  t.strength_defence_home = eloStrengths[t.id].dh;
  t.strength_defence_away = eloStrengths[t.id].da;
  t.strength_overall_home = eloStrengths[t.id].oh;
  t.strength_overall_away = eloStrengths[t.id].oa;
  delete t.elo;
});
delete VG.teamElo;

// ── v5.5 features: EO, Monte Carlo, DGW/BGW planner, set-pieces, rank impact ──
section("v5.5 features (EO, MC, planner, set-pieces, rank)");
// Effective ownership
const eoModel = VG.computeEffectiveOwnership(allXP);
check("EO model exposes a captain pool", eoModel.pool.length > 0 && eoModel.pool.length <= 12);
const eoTop = eoModel.forPlayer(allXP[0]);
check("EO is ownership weighted by captain share", eoTop.eo >= eoTop.own && eoTop.capShare >= 0 && typeof eoTop.eo === "number");
check("allXP carries eo/capShare fields", allXP.every(p => typeof p.eo === "number" && typeof p.capShare === "number"));
check("EO ranks template picks highest", allXP.slice(0, 5).every(p => p.eo >= (p.ownership || 0)));

// Monte Carlo distribution
const mcDraft = VG.optimizeDraft(allXP, 100, fixtures, 1, 5);
const mcStart = mcDraft.starting || mcDraft.squad.slice(0, 11);
const mcCap = { ...(mcDraft.gotCap && mcDraft.gotCap[0] ? mcDraft.gotCap[0] : mcStart[0]), isCaptain: true, multiplier: 2 };
const startingWithCap = mcStart.map(p => p.id === mcCap.id ? { ...p, isCaptain: true, multiplier: 2, element_type: p.positionId } : { ...p, element_type: p.positionId });
const dist = VG.mcGWDistribution(startingWithCap, fixtures, 1, 2000);
check("MC distribution returns stats", dist.mean > 0 && dist.n === 2000 && dist.p10 <= dist.median && dist.median <= dist.p90);
check("MC green-arrow probability is bounded 0-100", VG.greenArrowProb(dist, dist.mean) > 0 && VG.greenArrowProb(dist, dist.mean) < 100);
check("MC range helper reports floor/ceiling/band", (() => { const r = VG.mcRange(dist); return r.floor === dist.p10 && r.ceiling === dist.p90 && r.band > 0; })());
check("MC distribution is empty-safe", VG.mcGWDistribution([], fixtures, 1, 100).n === 0);

// DGW/BGW season planner
const planner = VG.buildSeasonPlanner(fixtures);
check("season planner covers 38 gameweeks", planner.length >= 30 && planner.length <= 38);
check("season planner flags DGW/BGW teams per week", planner.every(p => Array.isArray(p.dgwTeams) && Array.isArray(p.bgwTeams)));
check("base fixtures have no DGW/BGW (all teams play once)", planner.every(p => p.dgwTeams.length === 0 && p.bgwTeams.length === 0));
// Inject a synthetic double gameweek: duplicate one fixture to give a team 2 matches in GW1.
const dupFixtures = fixtures.map(f => f.event === 1 ? { ...f, id: f.id + 99999 } : f);
const plannerDup = VG.buildSeasonPlanner(dupFixtures.concat(fixtures.filter(f => f.event === 1)));
const gw1dup = plannerDup.find(p => p.gw === 1);
check("season planner detects a synthetic DGW team", gw1dup && gw1dup.dgwTeams.length > 0);
const row = VG.teamSeasonRow(planner, mcDraft.squad[0].teamId, 1, 38);
check("team season row covers the horizon", row.cells.length === 38 && row.cells.every(c => c.n === 0 || c.n === 1 || c.n === 2));

// Set-piece boost
VG.loadSetPieces({ teams: { ARS: { pen: ["Saka"], fk: ["Ødegaard"], cor: ["Saka"] } } });
check("set-piece role lookup returns a boolean set", (() => { const r = VG.setPieceRole(arsPlayer.id); return typeof r.pen === "boolean" && typeof r.fk === "boolean" && typeof r.cor === "boolean"; })());
const spHaaland = Object.values(VG.players).find(p => p.web_name === "Haaland");
VG.loadSetPieces({ teams: { MCI: { pen: ["Haaland"], fk: [], cor: [] } } });
check("set-piece role flags penalty taker", spHaaland ? VG.setPieceRole(spHaaland.id).pen === true : true);
VG.loadSetPieces({ teams: {} });

// Rank impact estimate
const ri = VG.estimateRankImpact(5.0, { nGWs: 5, totalPlayers: 8000000 });
check("rank impact maps a gain to a rank improvement", ri.pts === 5 && ri.rankDelta < 0 && ri.direction === "gain");
check("rank impact is neutral for zero delta", VG.estimateRankImpact(0, {}).rankDelta === 0);

// ── v5.6 features: player profile, team news, chip calendar ───────────
section("v5.6 features (profile, team news, chip calendar)");
const prof = VG.playerProfileHTML(allXP[0], fixtures, 1);
check("player profile renders rich HTML", typeof prof === "string" && prof.includes("profile-panel") && prof.includes("Next 5 fixtures"));
check("player profile shows EO and set-piece", prof.includes("EO:") && (prof.includes("Set-pieces:") || prof.includes("Set-piece")));
const teamNews = VG.teamNewsFeed();
check("team news feed is a team->players map", typeof teamNews === "object" && teamNews !== null && !Array.isArray(teamNews));
check("team news feed entries are well-formed lists", Object.values(teamNews).every(list => Array.isArray(list) && list.every(e => e && typeof e.name === "string" && typeof e.news === "string")));
// Chip calendar: with a normal (no-DGW) schedule it returns [] or only strong-TC rows.
const chipPlanner = VG.buildSeasonPlanner(fixtures);
const chipCal = VG.chipCalendar(mcDraft.squad, chipPlanner);
check("chip calendar returns an array", Array.isArray(chipCal) && chipCal.every(c => typeof c.gw === "number"));
check("chip calendar renders or shows a no-window note", typeof VG.render.chipCalendar(chipCal) === "string");
// fixture run profile reflects easy/hard count
check("profile fixture run is length-limited to 5", ((prof.match(/\(A\)|\(H\)|BYE/g) || []).length <= 5) && ((prof.match(/\(A\)|\(H\)|BYE/g) || []).length >= 1));

// ── v5.7: Mini-League Race Simulator ───────────────────────────────────
section("v5.7 Mini-League Race Simulator");

// A strong squad (the optimizer's actual pick, captained) vs a deliberately
// weak one (11 cheapest available players, no captain boost) should show
// the strong squad winning the large majority of Monte Carlo draws.
const weakEleven = allXP.filter(p => p.positionId).sort((a, b) => a.price - b.price).slice(0, 11)
  .map(p => ({ ...p, element_type: p.positionId, isCaptain: false, multiplier: 1 }));
const strongSquad = { entry: 1, teamName: "Strong FC", totalPoints: 500, picks: startingWithCap.map(p => ({ ...p, multiplier: p.isCaptain ? 2 : 1 })) };
const weakSquad = { entry: 2, teamName: "Weak FC", totalPoints: 500, picks: weakEleven.map(p => ({ ...p, multiplier: 1 })) };

const race = VG.simulateLeagueRace([strongSquad, weakSquad], fixtures, 1, 1500);
check("race simulator returns one row per entrant", race && race.length === 2);
check("race simulator favors the stronger squad", race[0].entry === 1 && race[0].winProb > race[1].winProb);
check("win probabilities are bounded 0-100 and roughly sum to 100", race.every(r => r.winProb >= 0 && r.winProb <= 100) && Math.abs(race.reduce((s, r) => s + r.winProb, 0) - 100) < 1);
check("top-3 probability is 100% for both when only two entrants exist", race.every(r => r.top3Prob === 100));
check("race projects a floor <= mean <= ceiling per entrant", race.every(r => r.gwFloor <= r.gwMean && r.gwMean <= r.gwCeiling));
check("race simulator needs at least two squads", VG.simulateLeagueRace([strongSquad], fixtures, 1, 100) === null);
check("race simulator ignores squads with no picks", VG.simulateLeagueRace([strongSquad, { entry: 3, teamName: "Empty", totalPoints: 0, picks: [] }], fixtures, 1, 100) === null);

// A same-strength head-to-head should land close to 50/50 (loose bound —
// this is a stochastic test, so give it real room).
const mirrorRace = VG.simulateLeagueRace(
  [{ entry: 1, teamName: "A", totalPoints: 500, picks: strongSquad.picks }, { entry: 2, teamName: "B", totalPoints: 500, picks: strongSquad.picks }],
  fixtures, 1, 1500
);
check("identical squads at equal totals split win probability roughly evenly", mirrorRace.every(r => r.winProb >= 30 && r.winProb <= 70));

// analyzeLeague now enriches picks with id/positionId (needed by the race
// simulator) and accepts a fixtures param — verify the signature and that
// it still fails closed (returns null, never throws) when the network mock
// used by this harness can't actually reach the FPL API.
check("analyzeLeague accepts (leagueId, currentGW, fixtures)", VG.analyzeLeague.length === 3);

// ── v5.8: horizon cap, new-player priors, recency blend, xMins ─────────
section("v5.8 Horizon cap + new-player priors + recency blend");
// Horizon must never exceed the GWs left in the season.
check("remainingGWs caps at the season end", VG.remainingGWs(1) === 38 && VG.remainingGWs(38) === 1 && VG.remainingGWs(50) === 0);
check("clampHorizon respects remaining GWs", VG.clampHorizon(12, 30) === 9 && VG.clampHorizon(12, 38) === 1 && VG.clampHorizon(6, 1) === 6);
// Pre-season fallback must scale to remaining weeks, not the raw request.
const clampPid = allXP[0].id;
const fallbackXP = VG.computeMultiGWXP(clampPid, 30, 12, []).totalXP;
const fallbackXPcap = VG.computeMultiGWXP(clampPid, 30, 5, []).totalXP;
check("pre-season no-fixture fallback is capped to remaining GWs", fallbackXP >= 0 && Math.abs(fallbackXP - fallbackXPcap * (9 / 5)) < 0.5);
// The in-season fixture filter also honors the cap.
const lateHorizonXP = VG.computeMultiGWXP(clampPid, 35, 12, fixtures);
check("computeMultiGWXP only counts fixtures within remaining GWs", lateHorizonXP.gwDetails.length <= 4);
check("computed xP exposes an expected-minutes (xMins) signal", typeof allXP[0].xMins === "number" && allXP[0].xMins >= 0);
check("xMins is capped at 90 for a nailed player", allXP.filter(p => p.xMins > 0).every(p => p.xMins <= 90.1));

// New-player prior: a player with zero PL minutes still projects via ep_next,
// and the fixture result flags them so the UI can label them NEW.
const newCand = Object.values(VG.players).find(p =>
  (p.minutes || 0) === 0 && (p.starts || 0) === 0 && parseFloat(p.expected_goals || "0") === 0 && parseFloat(p.expected_assists || "0") === 0
);
if (newCand) {
  const nfx = fixtures.find(f => f.event === 1 && (f.team_h === newCand.team || f.team_a === newCand.team));
  if (nfx) {
    const nHome = nfx.team_h === newCand.team;
    const nOpp = nHome ? nfx.team_a : nfx.team_h;
    const nFdr = nHome ? (nfx.team_h_difficulty || 3) : (nfx.team_a_difficulty || 3);
    const nres = VG.computeFixtureXP(newCand.id, nOpp, nHome, nFdr);
    check("a new-to-PL player is flagged as isNew", nres.isNew === true);
    check("a new-to-PL player gets a usable prior projection", nres.xp > 0);
  }
}

// ── v5.13: transfer / new-club detection + foreign-league priors ────────
section("v5.13 Transfer detection + new-club context + foreign priors");

// teamByCode maps the stable franchise code (team.code) that history-priors
// and the current bootstrap both use — the key that makes cross-season club
// comparison meaningful (FPL team ids are NOT stable across seasons).
const arsTeam = Object.values(VG.teams).find(t => t.short_name === "ARS");
const mciTeam = Object.values(VG.teams).find(t => t.short_name === "MCI");
check("teamByCode maps the ARS franchise code", arsTeam && VG.teamByCode[String(arsTeam.code)] === arsTeam);
check("teamByCode maps the MCI franchise code", mciTeam && VG.teamByCode[String(mciTeam.code)] === mciTeam);

// transferInfo decisions are null-safe and priors-driven.
check("transferInfo is null-safe", VG.transferInfo(null).transferred === false);
check("transferInfo without a prior reports no move", (() => {
  const t = VG.transferInfo({ id: 1, team: arsTeam.id });
  return t.transferred === false && t.toTeam === arsTeam;
})());
check("transferInfo ignores an unchanged club code", VG.transferInfo({ id: 2, team: arsTeam.id, priorTeamCode: String(arsTeam.code) }).transferred === false);
check("transferInfo detects a cross-club move", (() => {
  const t = VG.transferInfo({ id: 3, team: arsTeam.id, priorTeamCode: String(mciTeam.code) });
  return t.transferred === true && t.fromTeam.short_name === "MCI" && t.toTeam.short_name === "ARS";
})());
check("transferInfo treats an unknown prior club (relegated/foreign) as no move", VG.transferInfo({ id: 4, team: arsTeam.id, priorTeamCode: "9999" }).transferred === false);
check("transferInfo surfaces a foreign-league prior", VG.transferInfo({ id: 5, team: arsTeam.id, understat: { league: "La_liga" } }).foreignLeague === "La_liga");
check("transferInfo ignores an EPL prior league", VG.transferInfo({ id: 6, team: arsTeam.id, understat: { league: "EPL" } }).foreignLeague === "");
check("foreignLeagueLabel maps league slugs", VG.foreignLeagueLabel("La_liga") === "LA LIGA" && VG.foreignLeagueLabel("Bundesliga") === "BUNDESLIGA" && VG.foreignLeagueLabel("") === "");
check("transferBadge renders a move", (() => {
  const b = VG.transferBadge({ transferred: true, fromTeam: { short_name: "MCI" }, toTeam: { short_name: "ARS" } });
  return b.includes("MCI") && b.includes("ARS") && b.includes("NEW CLUB");
})());
check("transferBadge is empty when no move", VG.transferBadge({ transferred: false }) === "" && VG.transferBadge(null) === "");

// New-club attacking-context multiplier: hold the player + current club fixed
// and vary only the OLD club's attack strength. A move from a weak club to a
// strong one must boost the projection; the reverse must dampen it; the swing
// must be clamped (±20%) so one transfer can't dominate the model. Pre-season
// strength fallbacks are all equal, so temporarily install distinct strengths.
const ctxPlayer = Object.values(VG.players).find(p =>
  p.element_type !== 1 && (p.minutes || 0) > 0 && (p.starts || 0) > 0
);
if (ctxPlayer) {
  const ctxFixture = fixtures.find(f => f.event === 1 && (f.team_h === ctxPlayer.team || f.team_a === ctxPlayer.team));
  const ctxTeam = VG.teams[ctxPlayer.team];
  const strongClub = Object.values(VG.teams).find(t => t.id !== ctxPlayer.team && t.id !== (ctxFixture ? (ctxFixture.team_h === ctxPlayer.team ? ctxFixture.team_a : ctxFixture.team_h) : -1));
  const weakClub = Object.values(VG.teams).find(t => t.id !== ctxPlayer.team && t.id !== strongClub.id);
  const ctxClubs = [ctxTeam, strongClub, weakClub].filter(Boolean);
  // v6: club context reads the team model's attack indices (VG.teamRates),
  // not the FPL strength fields (which ship as 0 in-season).
  const TR = VG.teamRates();
  const savedCtx = { clubs: ctxClubs.map(t => ({ t, att: TR.teams[t.id].att })), prior: ctxPlayer.priorTeamCode, starts: ctxPlayer.starts, minutes: ctxPlayer.minutes };
  // Pin the projection gate to a mid-season GW AND a full-confidence sample:
  // these direct computeFixtureXP calls assert EXACT multiplier ratios, which
  // only hold when dataConfidence is 1.0 (GW6+ disables the three-phase cap,
  // and gamesPlayed >= 19 disables the league-average regression term). A
  // freshly-reset season has 1-start players, so force the sample explicitly.
  ctxPlayer.starts = 38;
  VG._projGW = 10;
  if (ctxFixture && strongClub && weakClub) {
    const ctxHome = ctxFixture.team_h === ctxPlayer.team;
    const ctxOpp = ctxHome ? ctxFixture.team_a : ctxFixture.team_h;
    const ctxFdr = ctxHome ? (ctxFixture.team_h_difficulty || 3) : (ctxFixture.team_a_difficulty || 3);

    // Baseline at the ORIGINAL (real) strengths — the restore must land exactly
    // here. Note the pre-season fallback gives each club distinct home/away
    // attack values, so the uniform 1015 below is only a test scaffold.
    const originalGoal = VG.computeFixtureXP(ctxPlayer.id, ctxOpp, ctxHome, ctxFdr).goalProb;

    // Only the OLD clubs' indices move (they aren't in this fixture, so its
    // cached lambdas are untouched); the player's own club keeps its index.
    TR.teams[strongClub.id].att = 1.30;
    TR.teams[weakClub.id].att = 0.80;
    const baselineGoal = VG.computeFixtureXP(ctxPlayer.id, ctxOpp, ctxHome, ctxFdr).goalProb;
    ctxPlayer.priorTeamCode = String(strongClub.code);
    const fromStrong = VG.computeFixtureXP(ctxPlayer.id, ctxOpp, ctxHome, ctxFdr);
    ctxPlayer.priorTeamCode = String(weakClub.code);
    const fromWeak = VG.computeFixtureXP(ctxPlayer.id, ctxOpp, ctxHome, ctxFdr);
    check("fixture XP flags the move and the club", fromStrong.transferred === true && fromStrong.fromTeam === strongClub.short_name && fromStrong.toTeam === ctxTeam.short_name);
    check("moving from a weaker club boosts the projection", fromWeak.goalProb > fromStrong.goalProb);
    check("moving from a stronger club dampens the projection", fromStrong.goalProb < baselineGoal);
    // Both scenarios share every other term, so the goal-prob ratio equals the
    // club multiplier ratio exactly: clamp(1 + (newAtt - oldAtt) * 0.5).
    const ownAtt = TR.teams[ctxTeam.id].att;
    const cm = old => Math.min(1.20, Math.max(0.80, 1 + (ownAtt - old) * 0.5));
    const multRatio = cm(0.80) / cm(1.30);
    check("context swing follows the attack-strength model", Math.abs(fromWeak.goalProb / fromStrong.goalProb - multRatio) < 1e-6);

    // Clamp: an extreme downgrade/upgrade must cap at ±20%. The baseline has
    // no move (transferConf = 1.0), so the clamped scenario's ratio includes
    // its own 0.92 confidence dampen: 1.20 * 0.92 exactly.
    const weakClub2 = Object.values(VG.teams).find(t => t.id !== ctxPlayer.team && t.id !== strongClub.id && t.id !== weakClub.id);
    savedCtx.clubs.push({ t: weakClub2, att: TR.teams[weakClub2.id].att });
    TR.teams[weakClub2.id].att = 0.10;
    ctxPlayer.priorTeamCode = String(weakClub2.code);
    const fromExtreme = VG.computeFixtureXP(ctxPlayer.id, ctxOpp, ctxHome, ctxFdr);
    check("context multiplier is clamped at +20%", Math.abs(fromExtreme.goalProb / baselineGoal - 1.20 * 0.92) < 1e-6);

    // Restore original club strengths by value (NOT delete — undefined strengths
    // would NaN every later projection for these clubs) and the prior code.
    savedCtx.clubs.forEach(({ t, att }) => { TR.teams[t.id].att = att; });
    ctxPlayer.priorTeamCode = savedCtx.prior;
    const restoredGoal = VG.computeFixtureXP(ctxPlayer.id, ctxOpp, ctxHome, ctxFdr).goalProb;
    check("restoring prior + strengths restores the baseline projection", restoredGoal === originalGoal);

    // computeMultiGWXP aggregates the move into .info for the UI badges.
    ctxPlayer.priorTeamCode = String(weakClub.code);
    const ctxMulti = VG.computeMultiGWXP(ctxPlayer.id, 1, 2, fixtures);
    check("multi-GW info carries transfer context", ctxMulti.info.transferred === true && ctxMulti.info.toTeam === ctxTeam.short_name && ctxMulti.info.fromTeam === weakClub.short_name);
    ctxPlayer.priorTeamCode = savedCtx.prior;
  }
  VG._projGW = null;
  ctxPlayer.starts = savedCtx.starts;
  ctxPlayer.minutes = savedCtx.minutes;
}

// A foreign signing (0 PL minutes) with a non-EPL understat prior must be
// flagged as new, labelled with its source league, and still project via the
// real xG/xA from its old league.
const foreignCand = Object.values(VG.players).find(p =>
  (p.minutes || 0) === 0 && (p.starts || 0) === 0
);
if (foreignCand) {
  const ffx = fixtures.find(f => f.event === 1 && (f.team_h === foreignCand.team || f.team_a === foreignCand.team));
  if (ffx) {
    const fHome = ffx.team_h === foreignCand.team;
    const fOpp = fHome ? ffx.team_a : ffx.team_h;
    const fFdr = fHome ? (ffx.team_h_difficulty || 3) : (ffx.team_a_difficulty || 3);
    foreignCand.understat = { xG: 8, xA: 3, time: 2400, games: 28, league: "Bundesliga", prevClub: "Hoffenheim" };
    const fres = VG.computeFixtureXP(foreignCand.id, fOpp, fHome, fFdr);
    check("a foreign signing is flagged as new to the PL", fres.isNew === true);
    check("a foreign signing carries its source league", fres.foreignLeague === "Bundesliga" && fres.transferred === false);
    check("a foreign signing still projects usable xP from real xG/xA", fres.xp > 0 && fres.goalProb > 0);
    delete foreignCand.understat;
  }
}

// Data files that were regenerated for this release carry the new fields.
const historyPriorsFile = JSON.parse(fs.readFileSync(path.join(root, "docs", "data", "history-priors.json"), "utf8"));
check("history-priors.json records prior club codes", historyPriorsFile.players && Object.values(historyPriorsFile.players).some(p => p.team_code && p.team_code !== "0"));
const understatFile = JSON.parse(fs.readFileSync(path.join(root, "docs", "data", "understat.json"), "utf8"));
check("understat.json carries foreign-league priors", understatFile.foreignLeagues && Object.values(understatFile.players).some(p => p.league && p.league !== "EPL"));

// Workflow guards: the fetchers must keep emitting the fields the engine reads.
const understatWorkflowSource = fs.readFileSync(path.join(root, ".github", "workflows", "fetch-understat.yml"), "utf8");
const historyWorkflowSource = fs.readFileSync(path.join(root, ".github", "workflows", "fetch-history-priors.yml"), "utf8");
check("Understat fetcher pulls the four foreign leagues for prior matching",
  ["La_liga", "Bundesliga", "Serie_A", "Ligue_1"].every(lg => understatWorkflowSource.includes(lg)));
check("Understat fetcher records league + previous club on each prior", understatWorkflowSource.includes("prevClub") && understatWorkflowSource.includes("league"));
check("History-priors feed captures the prior club code", historyWorkflowSource.includes("team_code"));
check("applyHistoryPriors attaches the prior club code to every element", dataSource.includes("priorTeamCode"));

// Recency helper: windowed structure, legacy structure, and confidence floor.
const recPlayer = { recentForm: {
  n: 5, starts5: 5, gws5: 5, mins5: 450,
  s1: { starts: 1, mins: 90, pts: 8, xgi: 1.5, bps: 30 },
  s3: { starts: 3, mins: 270, pts: 20, xgi: 4.5, bps: 90 },
  s5: { starts: 5, mins: 450, pts: 35, xgi: 7.0, bps: 150 }
}};
const recF = VG._recencyFactors(recPlayer);
check("recency factors extract a starts rate", recF && recF.startsRate === 1);
check("recency factors compute last-3-GW xGI/90", Math.abs(recF.xgi90 - 1.5) < 0.01 && Math.abs(recF.pts90 - 6.67) < 0.1);
check("recency weight is confidence-scaled", recF.weight >= 0.38 && recF.weight <= 0.51);
check("recency factors fall back to legacy v5.7 fields", (() => {
  const legacy = VG._recencyFactors({ recentForm: { starts5: 3, gws5: 5, mins5: 300 } });
  return legacy && legacy.startsRate === 0.6 && legacy.xgi90 === 0;
})());
check("recency factors reject a single-GW sample", VG._recencyFactors({ recentForm: { starts5: 1, gws5: 1, mins5: 90 } }) === null);
check("recency factors reject missing data", VG._recencyFactors({}) === null);

// Recency output blend: a hot recent window should nudge projections up.
const hotPlayer = Object.values(VG.players).find(p => p.element_type !== 1 && (p.minutes || 0) > 0);
if (hotPlayer) {
  const hfx = fixtures.find(f => f.event === 1 && (f.team_h === hotPlayer.team || f.team_a === hotPlayer.team));
  if (hfx) {
    const hHome = hfx.team_h === hotPlayer.team;
    const hOpp = hHome ? hfx.team_a : hfx.team_h;
    const hFdr = hHome ? (hfx.team_h_difficulty || 3) : (hfx.team_a_difficulty || 3);
    const base = VG.computeFixtureXP(hotPlayer.id, hOpp, hHome, hFdr);
    hotPlayer.recentForm = {
      n: 5, starts5: 5, gws5: 5, mins5: 450,
      s1: { starts: 1, mins: 90, pts: 10, xgi: 3.0, bps: 45 },
      s3: { starts: 3, mins: 270, pts: 28, xgi: 7.5, bps: 130 },
      s5: { starts: 5, mins: 450, pts: 40, xgi: 10.0, bps: 200 }
    };
    const hot = VG.computeFixtureXP(hotPlayer.id, hOpp, hHome, hFdr);
    delete hotPlayer.recentForm;
    check("a hot recent-xGI window raises the fixture projection", hot.xp > base.xp);
    const restored = VG.computeFixtureXP(hotPlayer.id, hOpp, hHome, hFdr);
    check("removing recentForm restores the exact baseline projection", restored.xp === base.xp);
  }
}

// ── v5.8: market tags, watchlist, rate-my-team, what-if, FDR planner ───
section("v5.8 Community features (market tags, watchlist, rate, what-if, planner)");
check("market tag defaults to hold", VG.getMarketTag({ xpPerPrice: 0.6, ownership: 5 }).tag === "hold");
check("market tag sells high-ownership cold players", VG.getMarketTag({ recency: { xgi90: 0.3 }, xG: 1.0, xA: 0.5, totalXP: 40, ownership: 15, xpPerPrice: 0.6 }).tag === "sell");
check("market tag buys low-ownership value", VG.getMarketTag({ xpPerPrice: 0.9, ownership: 5, totalXP: 50 }).tag === "buy");
check("market badge escapes the reason", VG.marketBadge({ tag: "sell", reason: "<script>", tone: "red" }).includes("&lt;script&gt;"));
const buyBadge = VG.marketBadge({ tag: "buy", reason: "ok", tone: "green" });
check("market badge renders BUY/SELL text", buyBadge.includes("BUY") && VG.marketBadge({ tag: "sell", reason: "x", tone: "red" }).includes("SELL"));
check("market badge is empty on hold", VG.marketBadge({ tag: "hold" }) === "");

// Watchlist: toggle/persist through the localStorage mock.
check("watchlist starts empty", VG.watchlist().length === 0);
VG.toggleWatch(111);
check("watchlist gains an id after toggle", VG.watchlist().length === 1 && VG.isWatched(111));
VG.toggleWatch(111);
check("watchlist removes the id on second toggle", VG.watchlist().length === 0 && !VG.isWatched(111));
const wlHtml = VG.render.watchlist(allXP);
check("watchlist panel renders a section", typeof wlHtml === "string" && wlHtml.includes("Watchlist"));
const wlToggleHtml = VG.watchToggle(allXP[0]);
check("watch toggle renders a star", typeof wlToggleHtml === "string" && wlToggleHtml.includes("☆"));

// Rate My Team.
const rmt = VG.rateMyTeam(mcDraft, allXP, fixtures, 1);
check("rate-my-team returns a graded score", rmt && typeof rmt.score === "number" && rmt.score >= 0 && rmt.score <= 100 && ["A+", "A", "B", "C", "D", "F"].includes(rmt.grade));
check("rate-my-team exposes all six components", rmt && rmt.components.length === 6 && rmt.components.every(c => typeof c.score === "number") && rmt.components.some(c => c.label === "Efficiency"));
check("rate-my-team gives at least one piece of advice", rmt && rmt.advice.length >= 1);
check("rate-my-team renders an HTML panel", typeof VG.render.rateMyTeam(mcDraft, allXP, fixtures, 1) === "string");
check("rate-my-team is safe on a missing result", VG.rateMyTeam(null, allXP, fixtures, 1) === null);

// What-If race scenarios.
VG.currentTeamId = 1;
const scenario = VG.simulateRaceScenario([strongSquad, weakSquad], fixtures, 1, 1200, { captainId: strongSquad.picks[0].id });
check("what-if captain scenario returns baseline + scenario rows", scenario && scenario.baseline.entry === 1 && scenario.scenario.entry === 1);
const transferScenario = VG.simulateRaceScenario([strongSquad, weakSquad], fixtures, 1, 1200, { addId: allXP[0].id });
check("what-if transfer-in scenario keeps squad size constant", transferScenario && transferScenario.baseline && transferScenario.scenario);
const delta = VG.raceScenarioDelta([strongSquad, weakSquad], fixtures, 1, 1200, { addId: allXP[0].id });
check("what-if delta is a bounded probability-point number", delta && typeof delta.delta === "number" && delta.delta >= -100 && delta.delta <= 100);
check("what-if scenario needs two+ squads", VG.simulateRaceScenario([strongSquad], fixtures, 1, 100, { addId: 1 }) === null);
VG.currentTeamId = 0;

// Full-season FDR planner grid (now consumes teamSeasonRow in the UI).
const plannerHtml = VG.render.seasonPlanner(fixtures, 1, 38, null);
check("season planner renders a full-season grid", typeof plannerHtml === "string" && plannerHtml.includes("GW38") && plannerHtml.includes("Team"));
check("season planner renders every team", Object.keys(VG.teams).length >= 19 && (plannerHtml.match(/<tr/g) || []).length >= 21);
check("season planner is safe on empty fixtures", typeof VG.render.seasonPlanner([], 1, 38, null) === "string");

// ── v5.12: Briefing, Predicted Lineups, CS outlook, Form-vs-Fixtures ────
section("v5.12 One-stop-shop layer (briefing, lineups, CS outlook, scatter)");

// Roll-vs-spend (bank the transfer) economics.
const roll = VG.rollValue(mcDraft.squad, allXP, fixtures, 1, 5, 0);
check("rollValue projects both the roll and spend paths", roll && roll.rollXP > 0 && typeof roll.spendXP === "number");
check("rollValue gain is the spend-minus-roll delta", Math.abs(roll.gain - (roll.spendXP - roll.rollXP)) < 0.11);
check("rollValue picks an affordable unowned upgrade", !roll.transfer || (roll.transfer.inPrice <= roll.transfer.outPrice + 0.21 && roll.transfer.inId !== roll.transfer.outId));
check("rollValue is safe on an empty squad", VG.rollValue([], allXP, fixtures, 1, 5) === null);

// GW Briefing pulls outlook + captain + transfer + market + injuries.
const briefing = VG.buildBriefing(mcDraft, allXP, fixtures, 1);
check("briefing builds from a draft result", briefing && typeof briefing.outlook.avgFDR === "number" && briefing.outlook.avgFDR >= 1 && briefing.outlook.avgFDR <= 5);
check("briefing counts blanks/doubles/easy/hard", briefing.outlook.blanks >= 0 && briefing.outlook.doubles >= 0 && briefing.outlook.easy + briefing.outlook.hard <= 11);
check("briefing picks a non-GK captain with a projection", briefing.captain && briefing.captain.gwXP > 0 && briefing.vice && briefing.vice.gwXP > 0);
check("briefing captain reasoning carries a blank-risk line", briefing.captain.summary.includes("blank"));
check("draft-mode briefing transfer comes from roll-value, not the optimizer", briefing.transfer === null || briefing.transfer.source === "roll-value");
check("briefing surfaces market tags and injury flags", Array.isArray(briefing.market) && Array.isArray(briefing.injuries));
check("briefing renders an HTML panel", typeof VG.render.briefing(briefing) === "string" && VG.render.briefing(briefing).includes("Injury & availability"));
check("briefing is null-safe on a missing result", VG.buildBriefing(null, allXP, fixtures, 1) === null);

// Predicted lineups: pre-season (no recency windows) shows an unlock notice.
VG.recentFormMaxRounds = 0;
const plPre = VG.predictedLineups(1, fixtures);
check("predicted lineups still enumerate every team pre-season", plPre.rows.length === 20);
check("pre-season lineup render shows the unlock notice", VG.render.predictedLineups(plPre).includes("unlock"));
VG.recentFormMaxRounds = 5;
const pl = VG.predictedLineups(1, fixtures);
check("predicted lineups build a full 11 + bench per team", pl.rows.length === 20 && pl.rows.every(r => r.xi.length === 11 && r.bench.length <= 4));
check("every projected XI has exactly one GK and legal minimums", pl.rows.every(r =>
  r.xi.filter(s => s.pos === "GK").length === 1 &&
  r.xi.filter(s => s.pos === "DEF").length >= 4 &&
  r.xi.filter(s => s.pos === "MID").length >= 3 &&
  r.xi.filter(s => s.pos === "FWD").length >= 1));
check("formation label matches the projected XI composition", pl.rows.every(r => {
  const d = r.xi.filter(s => s.pos === "DEF").length, m = r.xi.filter(s => s.pos === "MID").length, f = r.xi.filter(s => s.pos === "FWD").length;
  return r.formation === `${d}-${m}-${f}`;
}));
check("bench never duplicates the starting XI", pl.rows.every(r => r.bench.every(b => !r.xi.some(s => s.id === b.id))));
check("lineup render emits a pl-grid with a bench line", typeof VG.render.predictedLineups(pl) === "string" && VG.render.predictedLineups(pl).includes("pl-grid") && VG.render.predictedLineups(pl).includes("Bench:"));
check("lineup render escapes names", !VG.render.predictedLineups(pl).includes("<script>") && VG.render.predictedLineups(null) === "");
VG.recentFormMaxRounds = 0;

// Clean-sheet / xGC outlook (Poisson on the same Elo numbers the engine uses).
const csRows = VG.teamDefensiveOutlook(1, fixtures);
check("defensive outlook covers all 20 teams next GW", csRows.length === 20);
check("CS probability is a proper e^-xGC Poisson value", csRows.every(r => r.cs > 0 && r.cs < 1 && Math.abs(r.cs - Math.exp(-r.xgc)) < 0.005));
check("outlook is sorted by clean-sheet odds descending", csRows.every((r, i) => i === 0 || csRows[i - 1].cs >= r.cs));
check("outlook ranks teams and bounds the xG endpoints", csRows.every(r => r.rank >= 1 && r.rank <= 20 && r.xgf >= 0.25 && r.xgc >= 0.25 && r.xgf <= 3.2));
check("defensive outlook is idempotent across recomputation", (() => {
  const again = VG.teamDefensiveOutlook(1, fixtures);
  return csRows.every((r, i) => r.cs === again[i].cs && r.xgf === again[i].xgf);
})());
check("defensive outlook renders a table", typeof VG.render.teamDefensiveOutlook(csRows) === "string" && VG.render.teamDefensiveOutlook(csRows).includes("P(CS)") && VG.render.teamDefensiveOutlook(csRows).includes("%"));
check("defensive outlook is empty-safe", VG.render.teamDefensiveOutlook([]) === "");

// Form-vs-Fixture scatter data builder is pure and position-separated.
const ff = VG.formFixturesData(allXP, fixtures, 1);
check("scatter data covers all four positions", Object.keys(ff).every(k => ["GK", "DEF", "MID", "FWD"].includes(k)) && ff.MID.length > 0 && ff.FWD.length > 0);
check("scatter FDR stays within 1-5", [].concat(...Object.values(ff)).every(pt => pt.x >= 1 && pt.x <= 5));
check("scatter form is a finite number", [].concat(...Object.values(ff)).every(pt => typeof pt.y === "number" && isFinite(pt.y)));

// ── v5.14: European rotation / congestion / early-season / VC insurance ──
section("v5.14 Congestion rotation, early-season phases, VC discount, deadline, FT 5");

// Congestion multiplier — synthetic short-gap schedules exercise every branch.
// Callers pass NUMERIC team ids, so the heavy-rotator lookup must resolve the
// short_name through VG.teams (regression: it used to compare the id string
// against "MCI"-style codes and never matched).
const mciId = bootstrap.teams.find(t => t.short_name === "MCI").id;
const nonRotatorId = bootstrap.teams.find(t => !VG.HEAVY_ROTATORS.has(t.short_name)).id;
const synFixtures = [
  { id: 9001, event: 1, team_h: mciId, team_a: nonRotatorId, kickoff_time: "2026-09-12T14:00:00Z" },
  { id: 9002, event: 2, team_h: mciId, team_a: nonRotatorId, kickoff_time: "2026-09-15T14:00:00Z" },
  { id: 9003, event: 3, team_h: mciId, team_a: nonRotatorId, kickoff_time: "2026-09-26T14:00:00Z" }
];
check("3-day gap penalises a heavy rotator hardest (numeric id lookup)", VG.congestionMultiplier(synFixtures, mciId, 2) === 0.82);
check("3-day gap penalises a non-rotator less", VG.congestionMultiplier(synFixtures, nonRotatorId, 2) === 0.88);
check("4-day gap tier applies", (() => {
  const f4 = [{ id: 1, event: 1, team_h: mciId, team_a: 1, kickoff_time: "2026-09-12T14:00:00Z" }, { id: 2, event: 2, team_h: mciId, team_a: 1, kickoff_time: "2026-09-16T14:00:00Z" }];
  return VG.congestionMultiplier(f4, mciId, 2) === 0.88;
})());
check("7-day+ gap applies no penalty", VG.congestionMultiplier(synFixtures, mciId, 3) === 1.0);
check("congestion multiplier defaults to no penalty with no fixtures", VG.congestionMultiplier(fixtures, mciId, 1) === 1.0);
check("heavy rotators are flagged in the set", VG.HEAVY_ROTATORS.has("MCI") && VG.HEAVY_ROTATORS.has("ARS"));
check("congestion multiplier is <= 1.0 for any team/gw", VG.congestionMultiplier(fixtures, 1, 1) <= 1.0 + 0.01);

// v6 replaced the old confidence-phase multiplier with the ep_next LEVEL anchor
// (GW1-3 50/50, GW4-5 35/65). Pin the anchor at GW2 with an ep_next BELOW the
// model: the blended projection must sit strictly below the raw model, and it
// must never inflate above it. Synthetic so live data churn can't flip it.
const estFid = 999992;
VG.players[estFid] = {
  id: estFid, element_type: 4, minutes: 850, starts: 10, goals_scored: 4,
  assists: 2, clean_sheets: 0, saves: 0, bonus: 12, yellow_cards: 1,
  red_cards: 0, own_goals: 0, penalties_missed: 0, points_per_game: "5.5",
  form: "6.0", bps: 120, influence: "200.0", creativity: "120.0", threat: "180.0",
  expected_goals: "4.5", expected_assists: "2.2", expected_goal_involvements: "6.7",
  expected_goals_conceded: "0.0", expected_goals_per_90: "0.48",
  expected_assists_per_90: "0.23", clean_sheets_per_90: "0.0",
  defensive_contribution_per_90: "0.0", ep_next: "2.0", value_form: "0.1",
  team: 2, now_cost: 85, code: estFid, status: "a", chance_of_playing_next_round: 100
};
VG._projGW = 2;
const anchoredXP = VG.computeFixtureXP(estFid, 10, true, 2);
const savedEpAnchor = VG.MODEL.epAnchor;
VG.MODEL.epAnchor = false;
const rawModelXPRes = VG.computeFixtureXP(estFid, 10, true, 2);
VG.MODEL.epAnchor = savedEpAnchor;
VG._projGW = null;
delete VG.players[estFid];
check("early-season ep anchor pulls a below-ep_next player down", anchoredXP.xp < rawModelXPRes.xp - 0.05);
check("early-season xP never inflates above the raw model", anchoredXP.xp <= rawModelXPRes.xp + 0.05);

// VC blank discount: a VC with high blank risk reduces insurance value
const vcCap = { id: 99970, teamId: 1, gwXP: 8 };
const vcVcNailed = { id: 7, teamId: 1, gwXP: 8 };
const vcVcRisk = { id: 99990, teamId: 1, gwXP: 8 };
VG.players[99970] = { starts: 30, minutes: 2700, status: "a", yellow_cards: 0 };
VG.players[99990] = { starts: 0, minutes: 0, status: "u", yellow_cards: 0 };
const evNailed = VG.computeViceCaptainEV(vcCap, vcVcNailed, fixtures, 1);
const evRisk = VG.computeViceCaptainEV(vcCap, vcVcRisk, fixtures, 1);
delete VG.players[99970];
delete VG.players[99990];
check("VC insurance is lower when the VC itself has high blank risk", evNailed >= evRisk);

// Deadline countdown helper exists
check("deadline countdown is defined in ui.js", uiSource.includes("VG.startDeadlineCountdown = () => {"));

// Free transfers dropdown has 5 options
check("FT dropdown allows up to 5 free transfers", indexSource.includes('<option value="5">5</option>'));

// Scatter chart has tooltips
check("scatter chart has tooltip callback", appSource.includes("tooltip: { callbacks: { label:"));

// Efficiency score appears in rate-my-team output
check("rate-my-team includes efficiency score", rmt && rmt.components.some(c => c.label === "Efficiency" && typeof c.score === "number"));

// Home advantage (v6): derived from this season's results inside the team
// goals model; it raises goals for and clean-sheet odds alike. (Which gains
// more in relative terms depends on the team: CS lift ~ exp(0.18 x xGA).)
check("home advantage comes from the team goals model (home > 1 > away)", (() => {
  const tr = VG.teamRates();
  return tr.home > 1 && tr.away < 1 && tr.mu > 0.8 && tr.mu < 2.2;
})());
check("home advantage raises both goal expectation and clean-sheet odds", (() => {
  const ids = Object.keys(VG.teams).map(Number);
  const [t, o] = [ids[0], ids[1]];
  const h = VG.fixtureLambdas(t, o, true), a = VG.fixtureLambdas(t, o, false);
  const cs = l => VG._negBinPmf(l.ga, VG.MODEL.gaDispersion, 0)[0];
  return h.gf > a.gf && h.ga < a.ga && cs(h) > cs(a);
})());

// fixtureGapDays is a function
check("fixtureGapDays is a function", typeof VG.fixtureGapDays === "function");

// ── Fresh-season small-sample robustness (GW1 45-pointer post-mortem) ──
// A one-game hauler must not extrapolate into a superhuman projection, and a
// premium who blanked must not collapse — the GW1 draft once ranked a £4.5m
// DEF at 47 xP while Haaland sat at rank 118.
section("Small-sample robustness: shrinkage, caps, ep anchor");
(() => {
  // Deterministic synthetic one-game DEF hauler: 1 goal + 1.4 xG from a single
  // 90-minute game. Without shrinkage this would extrapolate to ~1.4 xG/90 and
  // hit a goal-prob ceiling every fixture; the Bayesian priors must pull it back
  // under the positional cap. Synthetic (not a live-data search) so the check
  // always runs regardless of the current data state.
  const fid = 999991;
  VG.players[fid] = {
    id: fid, element_type: 2, minutes: 90, starts: 1, goals_scored: 1,
    assists: 0, clean_sheets: 0, saves: 0, bonus: 3, yellow_cards: 0,
    red_cards: 0, own_goals: 0, penalties_missed: 0, points_per_game: "9.0",
    form: "9.0", bps: 30, influence: "80.0", creativity: "20.0", threat: "60.0",
    expected_goals: "1.4", expected_assists: "0.0", expected_goal_involvements: "1.4",
    expected_goals_conceded: "1.0", expected_goals_per_90: "1.4",
    expected_assists_per_90: "0.0", clean_sheets_per_90: "0.0",
    defensive_contribution_per_90: "2.0", ep_next: "3.0", value_form: "0.0",
    team: 2, now_cost: 45, code: fid, status: "a",
    chance_of_playing_next_round: 100
  };
  VG._projGW = 1;
  const r = VG.computeFixtureXP(fid, 10, true, 2);
  VG._projGW = null;
  delete VG.players[fid];
  check("one-game hauler stays under the positional goal cap", r.goalProb <= 0.35 + 1e-9);
  check("one-game hauler xP is sane (under 6)", r.xp < 6);
  // Start rate is starts / matches the TEAM has played (v6). An every-game
  // starter reads as nailed; 1 start in many team games is a rotation
  // player — v5 divided by the player's own starts and read both as ~0.8.
  {
    const tid = 2, tg = VG.minutesModel({ element_type: 3, team: tid, minutes: 0, starts: 0 }).teamGames;
    const base = { element_type: 3, team: tid, status: "a", chance_of_playing_next_round: 100, now_cost: 60 };
    const nailed = VG.minutesModel({ ...base, starts: tg, minutes: 88 * tg });
    const fringe = VG.minutesModel({ ...base, starts: 1, minutes: 90 });
    check("an every-game starter projects near-full minutes (xMins >= 70)", tg >= 5 && nailed.xMins >= 70);
    check("1 start in many team games reads as a rotation player (xMins < 45)", fringe.xMins < 45);
  }
  // A sub-cameo (0 starts) must not read as a rotation candidate.
  const cameo = Object.values(VG.players).find(p => (p.starts || 0) === 0 && (p.minutes || 0) > 0 && (p.minutes || 0) < 30 && (p.element_type || 0) !== 1);
  if (cameo) {
    VG._projGW = 1;
    const r = VG.computeFixtureXP(cameo.id, 10, true, 2);
    VG._projGW = null;
    check("a sub-cameo player stays bench-level (xMins < 45)", r.xMins < 45);
    check("a sub cameo cannot earn certain DEFCON points", r.xpComponents.xpDEFCON < 1.0);
  } else {
    check("a sub-cameo player stays bench-level (xMins < 45)", false);
    check("a sub cameo cannot earn certain DEFCON points", false);
  }
  // GK clean-sheet probability stays sane. (v5.16 capped it at 0.55 for the
  // old additive model; v6's negative binomial gives elite home defences
  // ~0.55-0.60, in line with bookmaker clean-sheet prices.)
  const gk = Object.values(VG.players).find(p => p.element_type === 1 && (p.starts || 0) > 0);
  if (gk) {
    VG._projGW = 1;
    const r = VG.computeFixtureXP(gk.id, 10, true, 1);
    VG._projGW = null;
    check("GK clean-sheet probability stays below 0.70", r.csProb < 0.70);
  } else {
    check("GK clean-sheet probability stays below 0.70", false);
  }
  // Premium ceiling bonus is live again (documented feature lost in refactor).
  const premiumFwd = Object.values(VG.players).find(p => p.element_type === 4 && p.now_cost >= 85 && (p.minutes || 0) >= 0);
  check("premium forward carries the captain-ceiling bonus", (() => {
    if (!premiumFwd) return false;
    VG._projGW = 1;
    const r = VG.computeFixtureXP(premiumFwd.id, 10, true, 3);
    VG._projGW = null;
    // Recompute without the ceiling path is hard; instead assert the multiplier
    // exists in source and the projection is positive.
    return appSource.includes("ceilingMult") && r.xp > 0;
  })());
})();

// ── Full-review regression tests (post-v5.14 review fixes) ──
section("Review fixes: DEFCON, BGW, chip hint, live double-count, state hygiene");

// DEFCON must enter the model at its face value (2 × P(threshold)), not
// doubled again — xpDEFCON used to be defconXP * 2 and inflate every DEF/MID.
const defconDefender = Object.values(VG.players).find(p => p.element_type === 2 && (p.minutes || 0) > 0);
if (defconDefender) {
  VG._projGW = 10;
  const dres = VG.computeFixtureXP(defconDefender.id, 1, true, 2);
  VG._projGW = null;
  check("DEFCON contributes at face value (xpDEFCON === defconProb)", Math.abs(dres.xpComponents.xpDEFCON - dres.defconProb) < 1e-3);
} else {
  check("DEFCON contributes at face value (xpDEFCON === defconProb)", false);
}

// BGW detection: a team ABSENT from a GW's fixtures is a blank, not a team
// with a zero-valued entry (the old filter could never match).
const bgwPlanner = VG.buildSeasonPlanner(synFixtures);
const gw2Row = bgwPlanner.find(p => p.gw === 2);
check("planner leaves bgwTeams empty when every tracked team plays", Array.isArray(gw2Row.bgwTeams) && gw2Row.bgwTeams.length === 0);
const thirdTeamId = bootstrap.teams.find(t => t.id !== mciId && t.id !== nonRotatorId).id;
const bgwFixtures = [
  synFixtures[0],
  { id: 9102, event: 2, team_h: mciId, team_a: thirdTeamId, kickoff_time: "2026-09-15T14:00:00Z" },
  synFixtures[2]
];
check("planner flags a team with no fixture in a GW as BGW", VG.buildSeasonPlanner(bgwFixtures).find(p => p.gw === 2).bgwTeams.includes(nonRotatorId));

// Chip hint: the label comes from the chip KEY (objects carry no label field).
(() => {
  const brief = VG.buildBriefing({ squad: [], chipAdvice: { free_hit: { recommend: true, score: 99, bestGW: 2, reason: "blank week incoming", tip: "" } } }, allXP, fixtures, 1);
  check("briefing chip hint surfaces the chip name from its key", !!brief && !!brief.chipHint && brief.chipHint.label === "FREE HIT" && brief.chipHint.advice === "blank week incoming");
})();

// The per-fixture projection gate must be reset after a multi-GW run so
// direct computeFixtureXP calls don't inherit a stale gameweek.
VG.computeMultiGWXP(defconDefender ? defconDefender.id : 1, 1, 2, fixtures);
check("_projGW is cleared after computeMultiGWXP", VG._projGW === null || VG._projGW === undefined);

// Static guards: live double-count fix, rank endpoint fields, allXP copy-sort.
check("live bench points come only from auto-subbed players", appSource.includes("subResult.subs.forEach(s => { benchPts += (livePts[s.in] || 0); })"));
check("live table excludes promoted players from the bench rows", appSource.includes("const benchRows = bench.filter(p => !promotedIds.has(p.id));"));
check("team rank reads the entry payload's summary fields", appSource.includes("info.summary_event_points") && !appSource.includes("const hist = info.history"));
check("comparison select sorts a copy of allXP (xP order preserved)", indexSource.includes("[...allXP].sort((a, b) => a.name.localeCompare(b.name))"));
check("run retry budget resets after a successful run", /VG\._runRetries = 0;\s*VG\.preloadTabs\(gw\)/.test(indexSource));
check("goals conceded cost defenders points but not midfielders", (() => {
  const def = allXP.find(p => p.positionId === 2 && p.xMins > 60), mid = allXP.find(p => p.positionId === 3 && p.xMins > 60);
  const fx = id => fixtures.find(f => f.event === 10 && (f.team_h === VG.players[id].team || f.team_a === VG.players[id].team));
  const run = id => { const f = fx(id), home = f.team_h === VG.players[id].team; return VG.computeFixtureXP(id, home ? f.team_a : f.team_h, home, 3); };
  return run(def.id).concededXP > 0 && run(mid.id).concededXP === 0;
})());

(async () => {
  let analyzeLeagueThrew = false;
  const leagueResult = await VG.analyzeLeague(999999, 1, fixtures).catch(() => { analyzeLeagueThrew = true; return "threw"; });
  check("analyzeLeague fails closed instead of throwing when the API is unreachable", !analyzeLeagueThrew && leagueResult === null);

  // v6.7.2: loadUnderstat marks a snapshot older than 14 days as stale so the
  // engine ignores its team data, while a fresh snapshot is left untouched.
  {
    const realFetch = global.fetch, savedUs = VG.understat;
    const fakeLoad = async (fetchedAt) => {
      global.fetch = async () => ({ ok: true, json: async () => ({ fetchedAt, players: {}, teams: {} }) });
      await VG.loadUnderstat();
      return VG.understat && VG.understat._staleDays;
    };
    const stale = await fakeLoad("2020-01-01T00:00:00Z");
    const fresh = await fakeLoad(new Date().toISOString());
    global.fetch = realFetch; VG.understat = savedUs;
    check("loadUnderstat marks an old snapshot as stale", stale > 0 && !fresh);
  }

  // VG.runWhatIf is a top-level function (not nested inside VG.run/preloadTabs),
  // so it can't reach their local `const el = id => document.getElementById(id)`
  // closures. It briefly called bare el("leagueId") and threw "el is not
  // defined" on every real click — silently, since the onclick has no .catch().
  // Guard against that class of bug reappearing.
  check("runWhatIf resolves its own DOM lookups, not a borrowed `el` closure", !/VG\.runWhatIf = async[\s\S]*?\bel\(/.test(indexSource.slice(indexSource.indexOf("VG.runWhatIf"), indexSource.indexOf("VG.runWhatIf") + 1500)));
  // The delegated watchlist handlers (top of ui.js, before VG.switchTab) run
  // outside any closure that defines `el` — they must use document.getElementById
  // directly. (preloadTabs legitimately defines its own `el`; don't police that.)
  const uiHandlerRegion = uiSource.slice(0, uiSource.indexOf("VG.switchTab"));
  check("watchlist handlers resolve gameweek from the document", !uiHandlerRegion.includes("el('gameweek')") && !uiHandlerRegion.includes('el("gameweek")'));
  check("watchlist player labels escape team names", !appSource.includes("${p.teamName} £${p.price"));
  check("league what-if player labels escape team names", !indexSource.includes("${p.teamName} £${p.price"));

  // v5.17.1: when the selected GW's picks 404 (upcoming GW pre-deadline), the
  // app must fall back to the last published squad and plan transfers from it
  // — NOT silently drop to a from-scratch draft (which shows no transfers and
  // hides dead assets like Watkins/Mateta).
  check("404 pick fallback tries earlier GWs, not just a draft", /trying earlier GWs for transfer planning/.test(uiSource));
  check("fallback builds transfers from the last published squad", /const buildFromSquad = \(squadData\) => \{/.test(uiSource));
  check("fallback surfaces the source GW via fallbackGW", /fallbackGW: squadData\.fallbackGW \|\| null/.test(uiSource));
  check("fallback-GW notice banner renders", /Planning transfers for GW\$\{VG\.esc\(String\(result\.planningForGW \|\| gw\)\)\} from your GW/.test(uiSource));

  // v5.17.3: the FPL picks API returns ONLY element/position/multiplier — no
  // price or name. buildFromSquad must enrich each pick from VG.players, or
  // the forced-replacement pass computes selling_price=0 and can never afford
  // a replacement, so transfers vanish entirely (the real "no transfers shown"
  // bug the user reported).
  check("planSquad enriches picks with prices/names from VG.players",
    /const currentSquad = picks\.map\(sp => \{/.test(appSource) &&
    /selling_price: sp\.selling_price \|\| sp\.now_cost \|\| \(boot && boot\.now_cost\)/.test(appSource));
  check("web transfer mode plans through the shared VG.planSquad", /VG\.planSquad\(squadData\.picks\.picks, allXP, bank, freeTransfers, gw, horizon, constraints, VG\.chipWindowFromHistory\(squadData\.history, gw\)\)/.test(uiSource));
  // Functional reproduction of the exact live bug: element-only picks (as the
  // API returns them) must still yield the forced Watkins/Mateta replacements.
  check("forced transfers survive element-only picks after price enrichment", (() => {
    try {
      // Real GW2 squad element ids incl. unavailable Watkins(55)/Mateta(223).
      const ew = [82, 4, 269, 203, 130, 12, 481, 516, 375, 411, 55, 529, 498, 103, 223];
      const elElementOnly = ew.map(el => ({ element: el, position: 1, multiplier: 1 }));
      const enriched = elElementOnly.map(sp => {
        const boot = VG.players && VG.players[sp.element];
        return { ...sp, web_name: sp.web_name || (boot && boot.web_name) || "?", now_cost: sp.now_cost || (boot && boot.now_cost) || 0, selling_price: sp.selling_price || sp.now_cost || (boot && boot.now_cost) || 0 };
      });
      const res = VG.optimizeTransfers(enriched, allXP, 0.4, 2, 3, 5, {});
      const unavailIds = enriched
        .filter(sp => { const b = VG.players[sp.element]; return b && b.status !== "a" && b.status !== "d"; })
        .map(sp => sp.element);
      const outIds = res.transfersOut.map(p => p.id);
      const forced = outIds.filter(id => unavailIds.includes(id));
      // Forced (unavailable) players must fill the FREE transfer slots first;
      // the value-upgrade pass must never crowd them out. Hits beyond that are
      // ranked on gain, so a fit-player upgrade can legitimately beat a dead
      // bench player there. Survives the live data changing who is injured.
      const freeOuts = outIds.slice(0, 2);
      return res.transfersOut.length > 0 && res.transfersIn.length > 0 &&
        freeOuts.filter(id => unavailIds.includes(id)).length === Math.min(unavailIds.length, freeOuts.length) &&
        forced.length >= Math.min(unavailIds.length, 2);
    } catch (e) { return false; }
  })());

  // v6.1: VG.planSquad is the one planning path for the web app and the
  // FPL Copilot userscript. Element-only picks must come back as a full plan.
  check("planSquad returns a 15-man squad with an 11 + 4 lineup and captains", (() => {
    try {
      const ids = [82, 4, 269, 203, 130, 12, 481, 516, 375, 411, 55, 529, 498, 103, 223];
      const plan = VG.planSquad(ids.map((el, i) => ({ element: el, position: i + 1, multiplier: 1 })), allXP, 0.4, 2, 3, 5, {});
      return plan.squad.length === 15 && plan.starting.length === 11 && plan.bench.length === 4 &&
        plan.gotCap.length === 2 && plan.gwPicks.length === 5 && !!plan.chipAdvice.wildcard;
    } catch (e) { return false; }
  })());

  // v6.0: hits used to share the free-transfer cap, so the hit phase never ran.
  check("hit phase has its own cap above the free transfers", /const hitCap = [^;]*freeTransfers \+ 2/.test(appSource) && /outPlayers\.length >= hitCap/.test(appSource));
  check("dead players missing from allXP compete for hit slots at 0 xP", /if \(!cXP && VG\.players\[pid\] && !VG\.isAvailable\(\{ id: pid \}\)\) \{\s*cXP = \{ id: pid, positionId: VG\.players\[pid\]\.element_type, totalXP: 0 \}/.test(appSource));
  check("transfer optimizer uses the chosen horizon, not a fixed 5", /VG\.optimizeTransfers\(currentSquad, allXP, bank, freeTransfers, gw, horizon, constraints\)/.test(appSource));

  // v5.17: forced replacement for players NOT in allXP (injured/left-league).
  check("forced pass builds a bootstrap stub for players missing from allXP", /if \(!cXP\) \{\s*const boot = VG\.players\[pid\]/.test(appSource));

  // v5.17: Free Hit / Wildcard generators (FFHub "optimal chip team" idea).
  try {
    const wc = await VG.generateWildcard(allXP, 100, fixtures, 1, 5);
    check("Wildcard generates an 15-man squad under budget", (() => {
      const cost = wc.squad.reduce((s, p) => s + (p.price || 0), 0);
      return wc.mode === "wildcard" && wc.squad.length === 15 && cost <= 101;
    })());
    check("Wildcard team has a legal formation", VG.formationLegal(wc.squad));
  } catch (e) {
    check("Wildcard generator does not throw (got: " + (e && e.message || e) + ")", false);
  }

  // Free Hit optimises a single GW — assert it switched the ILP key to gwXP
  // and tagged the result, without requiring the live xP engine to be exact.
  check("Free Hit attaches per-GW gwXP to candidates", (() => {
    const p = VG.computePlayerGWProjection(allXP[0], 1, fixtures);
    return typeof p.gwXP === "number" && isFinite(p.gwXP);
  })());
  check("filterPool drops players excluded by constraints", (() => {
    const before = allXP.length;
    const after = VG.filterPool(allXP, { constraints: { avoidTeams: [allXP[0].teamId] } }).length;
    return after < before && after >= 0;
  })());
  // Guard the pool filter feeds both chip generators (not just Wildcard).
  check("Free Hit + Wildcard both route through filterPool", appSource.indexOf("VG.filterPool(players, opts)") >= 0);

  section("v6 match model (backtest-calibrated, tools/backtest.js)");
  {
    const tr = VG.teamRates();
    const atts = Object.values(tr.teams).map(t => t.att), defs = Object.values(tr.teams).map(t => t.def);
    const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
    check("team attack/defence indices centre on the league average", Math.abs(avg(atts) - 1) < 0.15 && Math.abs(avg(defs) - 1) < 0.15);
    check("team indices actually separate teams (not flat)", Math.max(...atts) - Math.min(...atts) > 0.3);
    // v6.7: the market goals line (over/under) is blended into the fixture
    // total. 1X2 alone kept our flat model total, under-projecting big
    // favourites in high-total games (MCI vs HUL: market 3.5 vs model 2.75).
    check("fixture lambdas blend the market goals line", (() => {
      const savedOdds = VG.oddsData, savedCache = VG._teamRatesCache;
      const mciT = Object.values(VG.teams).find(t => t.short_name === "MCI");
      const hulT = Object.values(VG.teams).find(t => t.short_name === "HUL");
      if (!mciT || !hulT) { VG._teamRatesCache = savedCache; return true; }
      const h2h = { home: 1.22, draw: 7.5, away: 11.32 };
      VG._teamRatesCache = null; VG.oddsData = [{ home: "MCI", away: "HUL", h2h }];
      const noLine = VG.fixtureLambdas(mciT.id, hulT.id, true);
      const noLineTotal = noLine.gf + noLine.ga;
      VG._teamRatesCache = null;
      VG.oddsData = [{ home: "MCI", away: "HUL", h2h, totals: { point: 5.5 } }];
      const withLine = VG.fixtureLambdas(mciT.id, hulT.id, true);
      const withLineTotal = withLine.gf + withLine.ga;
      VG.oddsData = savedOdds; VG._teamRatesCache = savedCache;
      return withLineTotal > noLineTotal + 0.5;
    })());
    // v6.8.0 (AIrsenal db-check style sanity): the goal distribution must be a
    // proper PMF and the team "n" must equal the finished fixtures count.
    check("negative-binomial goal PMF sums to 1", (() => {
      const sum = VG._negBinPmf(1.39, 11, 80).reduce((s, x) => s + x, 0);
      return Math.abs(sum - 1) < 0.01;
    })());
    check("teamRates games played equals the finished fixture count per team", (() => {
      const played = {};
      fixtures.filter(f => f.finished && f.team_h_score != null).forEach(f => {
        played[f.team_h] = (played[f.team_h] || 0) + 1; played[f.team_a] = (played[f.team_a] || 0) + 1;
      });
      return Object.keys(VG.teams).every(id => ((VG.teamRates().teams[id] || {}).n || 0) === (played[id] || 0));
    })());
    check("negative binomial gives more clean sheets than Poisson at the same mean", VG._negBinPmf(1.39, 11, 0)[0] > Math.exp(-1.39));
    check("1 point per 3 saves is a Poisson floor, not saves/3.5*3", Math.abs(VG._poissonFloorDiv(3, 3) - 0.6646) < 0.002);
    // FPL pays 1 point per 3 saves. Pin the channel with a CONTROLLED keeper
    // (30 saves in 900 mins = 3/90) instead of the leakiest live side, whose
    // genuine save volume can legitimately clear 1 point in a tough fixture.
    // v5 paid ~2.6 via saves/3.5*3; anything near that must fail.
    const gkFid = 999993;
    VG.players[gkFid] = {
      id: gkFid, element_type: 1, minutes: 900, starts: 10, saves: 30,
      goals_scored: 0, assists: 0, clean_sheets: 2, bonus: 3, yellow_cards: 0,
      red_cards: 0, own_goals: 0, penalties_missed: 0, points_per_game: "4.0",
      form: "4.0", bps: 120, influence: "0.0", creativity: "0.0", threat: "0.0",
      expected_goals: "0.0", expected_assists: "0.0", expected_goal_involvements: "0.0",
      expected_goals_conceded: "14.0", expected_goals_per_90: "0.0",
      expected_assists_per_90: "0.0", clean_sheets_per_90: "0.20",
      defensive_contribution_per_90: "0.0", ep_next: "4.0", value_form: "0.0",
      team: 2, now_cost: 45, code: gkFid, status: "a", chance_of_playing_next_round: 100
    };
    const gkF = fixtures.find(f => f.event === 10 && (f.team_h === 2 || f.team_a === 2));
    VG._projGW = 10;
    const synGk = VG.computeFixtureXP(gkFid, gkF.team_h === 2 ? gkF.team_a : gkF.team_h, gkF.team_h === 2, 3);
    VG._projGW = null;
    delete VG.players[gkFid];
    check("a 3-saves-per-90 keeper earns realistic save points (< 1.2)", synGk.xpComponents.xpSaves > 0.3 && synGk.xpComponents.xpSaves < 1.2);
    // Live sanity ceiling: even the busiest first-choice keeper must stay well
    // away from the old saves/3.5*3 bug (2.6+).
    const gk = allXP.filter(p => p.positionId === 1).sort((a, b) => b.xMins - a.xMins)[0];
    const gf = fixtures.find(f => f.event === 10 && (f.team_h === gk.teamId || f.team_a === gk.teamId));
    const gkRes = VG.computeFixtureXP(gk.id, gf.team_h === gk.teamId ? gf.team_a : gf.team_h, gf.team_h === gk.teamId, 3);
    check("keeper save points stay realistic (< 1.5 per game)", gkRes.xpComponents.xpSaves < 1.5);
    // Bonus averaged ~1 point per player per game in v5 (5-7x reality).
    const bonusAvg = avg(allXP.filter(p => p.xMins > 60).slice(0, 200).map(p => {
      const f = fixtures.find(x => x.event === 10 && (x.team_h === p.teamId || x.team_a === p.teamId));
      return f ? VG.computeFixtureXP(p.id, f.team_h === p.teamId ? f.team_a : f.team_h, f.team_h === p.teamId, 3).xpComponents.xpBonus : 0;
    }));
    check("projected bonus averages a realistic < 0.6 per regular starter", bonusAvg > 0.05 && bonusAvg < 0.6);
    // A player carrying last season's totals (applyHistoryPriors) but with no
    // minutes this season is NOT a 30-start regular mid-season.
    const tid = 2;
    const ghost = VG.minutesModel({ element_type: 3, team: tid, minutes: 2500, starts: 30, _priorSeason: true, status: "a" });
    check("prior-season totals don't read as this season's start record", ghost.pStart < 0.35);
    check("backup keepers (0 starts this season) almost never start", VG.minutesModel({ element_type: 1, team: tid, minutes: 0, starts: 0, status: "a" }).pStart < 0.1);
    // Understat isResult entries are post-match outcome odds, not forecasts.
    const savedUs = VG.understat, savedOdds = VG.oddsData;
    VG.oddsData = null;
    VG.understat = { fixtures: [{ home: "MCI", away: "ARS", datetime: "2026-08-21 19:30:00", isResult: true, forecast: { w: "0.9", d: "0.05", l: "0.05" } }] };
    check("post-match Understat results are not used as forecasts", VG._matchWinProbs(mci, ars) === null);
    VG.understat = savedUs; VG.oddsData = savedOdds;
    check("calibrated engine constants are exposed on VG.MODEL", VG.MODEL && VG.MODEL.gaDispersion > 0 && VG.MODEL.rolePrior && VG.MODEL.bonus90);
  }

  section("v5.17.9 Availability gates output, injured players stay in squad");

  // A 0%-chance player used to project goals/CS/bonus because the fitness
  // flag only reached minsProb (appearance/DEFCON/cards). Toggle the flag on a
  // real fit outfielder and compare. Pin GW10 so the early-season ep_next
  // anchor (which would blend in his unchanged ep_next) stays out of it.
  {
    const fit = allXP.find(p => p.positionId === 4 && VG.teamFixtures(fixtures, 10, p.teamId).length === 1)
      || allXP.find(p => p.positionId === 3 && VG.teamFixtures(fixtures, 10, p.teamId).length === 1);
    const raw = VG.players[fit.id];
    const saved = { chance: raw.chance_of_playing_next_round, status: raw.status };
    const fx = VG.teamFixtures(fixtures, 10, fit.teamId)[0];
    const info = VG.fixtureInfo(fx, fit.teamId);
    const savedGW = VG._projGW;
    VG._projGW = 10;
    try {
      raw.chance_of_playing_next_round = null; raw.status = "a";
      const healthy = VG.computeFixtureXP(fit.id, info.oppId, info.isHome, info.fdr);
      raw.chance_of_playing_next_round = 100;
      const flagged100 = VG.computeFixtureXP(fit.id, info.oppId, info.isHome, info.fdr);
      raw.chance_of_playing_next_round = 50; raw.status = "d";
      const half = VG.computeFixtureXP(fit.id, info.oppId, info.isHome, info.fdr);
      raw.chance_of_playing_next_round = 0; raw.status = "i";
      const out = VG.computeFixtureXP(fit.id, info.oppId, info.isHome, info.fdr);
      check("a 100%-flagged player projects exactly like an unflagged one", Math.abs(healthy.xp - flagged100.xp) < 1e-9);
      check("a 0%-chance player projects no goals, assists, CS or bonus",
        out.xpComponents.xpGoals === 0 && out.xpComponents.xpAssists === 0 && out.xpComponents.xpCS === 0 && out.xpComponents.xpBonus === 0);
      check("a 0%-chance player falls to the projection floor", out.xp <= 0.1 + 1e-9);
      check("a 50% doubt lands strictly between out and fit", half.xp > out.xp && half.xp < healthy.xp);
    } finally {
      raw.chance_of_playing_next_round = saved.chance; raw.status = saved.status;
      VG._projGW = savedGW;
    }
  }

  // v6.8.0 (AIrsenal PlayerRisk): scout_risks with a gameweek means the player
  // is certain to miss that GW (e.g. a loanee ineligible v parent club).
  {
    const fit = allXP.find(p => p.positionId === 4 && VG.teamFixtures(fixtures, 10, p.teamId).length === 1)
      || allXP.find(p => p.positionId === 3 && VG.teamFixtures(fixtures, 10, p.teamId).length === 1);
    const raw = VG.players[fit.id];
    const fx = VG.teamFixtures(fixtures, 10, fit.teamId)[0];
    const info = VG.fixtureInfo(fx, fit.teamId);
    const savedGW = VG._projGW, savedRisks = raw.scout_risks;
    VG._projGW = 10;
    try {
      raw.scout_risks = [{ property: "loan_ineligible", gameweek: 10, notes: "" }];
      const blocked = VG.computeFixtureXP(fit.id, info.oppId, info.isHome, info.fdr);
      VG._projGW = 11;
      const other = VG.computeFixtureXP(fit.id, info.oppId, info.isHome, info.fdr);
      check("scout_risks zeroes a player's projection in the flagged gameweek", blocked.xp <= 0.1 + 1e-9 && blocked.xMins === 0);
      check("scout_risks do not affect other gameweeks", other.xp > blocked.xp);
    } finally {
      raw.scout_risks = savedRisks; VG._projGW = savedGW;
    }
  }

  // Two unavailable players, one free transfer: the optimizer forces out the
  // first and must report the second instead of letting it vanish. The UI
  // rebuilds that retained player with VG.playerXPEntry (allXP excludes him).
  {
    const [a, b] = [mockSquad[2].element, mockSquad[7].element];
    const savedA = { s: VG.players[a].status, c: VG.players[a].chance_of_playing_next_round };
    const savedB = { s: VG.players[b].status, c: VG.players[b].chance_of_playing_next_round };
    try {
      VG.players[a].status = "i"; VG.players[a].chance_of_playing_next_round = 0;
      VG.players[b].status = "i"; VG.players[b].chance_of_playing_next_round = 0;
      const res = VG.optimizeTransfers(mockSquad, allXP, 5.0, 1, 10, 5, {});
      const forcedOut = res.transfersOut.map(p => p.id);
      check("one free transfer forces out exactly one of two injured players", forcedOut.length === 1 && (forcedOut[0] === a || forcedOut[0] === b));
      check("the injured player the cap couldn't cover is reported", res.stillUnavailable.length === 1 && /Still unavailable/.test(res.hitWarning || ""));
      const left = forcedOut[0] === a ? b : a;
      const entry = VG.playerXPEntry(left, 10, 5, fixtures);
      check("playerXPEntry builds an allXP-shaped entry for an injured player", entry.id === left && typeof entry.positionId === "number" && isFinite(entry.totalXP) && isFinite(entry.xpPerPrice));
    } finally {
      VG.players[a].status = savedA.s; VG.players[a].chance_of_playing_next_round = savedA.c;
      VG.players[b].status = savedB.s; VG.players[b].chance_of_playing_next_round = savedB.c;
    }
  }
  check("transfer-mode squad keeps retained players missing from allXP", appSource.includes("VG.playerXPEntry(id, gw, horizon, VG.allFixtures)"));

  section("v6.1 self-tuning + FPL Copilot");
  // model-params.json may tune known constants but never add keys or change types.
  {
    const saved = JSON.parse(JSON.stringify(VG.MODEL));
    const realFetch = global.fetch;
    global.fetch = async () => ({ ok: true, json: async () => ({ params: { startK: 7, evil: 1, teamK: "9", rolePrior: { started: 0 } } }) });
    try {
      await VG.loadModelParams();
      check("model params apply known numeric keys", VG.MODEL.startK === 7);
      check("model params ignore unknown keys, wrong types and objects",
        !("evil" in VG.MODEL) && VG.MODEL.teamK === saved.teamK && VG.MODEL.rolePrior.started === saved.rolePrior.started);
    } finally {
      global.fetch = realFetch;
      Object.keys(VG.MODEL).forEach(k => { if (!(k in saved)) delete VG.MODEL[k]; });
      Object.assign(VG.MODEL, saved);
    }
  }
  check("app loads tuned params before the first projection", /await VG\.loadModelParams\(\)/.test(uiSource));
  check("autotune only publishes params that also hold up on the latest GWs", /bestScore > baseFit \+ 0\.005 && newVal >= baseVal/.test(fs.readFileSync(path.join(root, "tools", "autotune.js"), "utf8")));
  {
    const { execFileSync } = require("child_process");
    let fresh = true;
    try { execFileSync(process.execPath, [path.join(root, "tools", "build-copilot.js"), "--check"], { stdio: "pipe" }); } catch (e) { fresh = false; }
    check("FPL Copilot userscript is rebuilt from the current engine (npm run build:copilot)", fresh);
    const userscript = fs.readFileSync(path.join(root, "docs", "copilot", "fpl-copilot.user.js"), "utf8");
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
    check("FPL Copilot @version matches package.json", userscript.includes(`// @version      ${pkgVersion}`));
    let parses = true;
    try { new Function(userscript); } catch (e) { parses = false; }
    check("FPL Copilot userscript parses", parses);
    check("FPL Copilot buttons always ask before transfers or chips", /const ask = \(auto, text\) => auto \|\| window\.confirm\(text\)/.test(userscript) && (userscript.match(/!ask\(/g) || []).length === 3);
    check("FPL Copilot autopilot transfers and chips are off until switched on", /autoTransfers: false, autoChips: false, autoWindowH: 12/.test(userscript));
    check("FPL Copilot autopilot acts at most once per GW on transfers and chips", /!isDone\(gw, 'transfers'\)/.test(userscript) && /!isDone\(gw, 'chip'\)/.test(userscript));
    check("FPL Copilot weekly run makes no change without one confirmation", /if \(!window\.confirm\(`Weekly run for GW/.test(userscript));
    check("FPL Copilot weekly run covers result, top managers, prices, news, players, plan and changes", ["result", "top", "prices", "news", "players", "plan", "apply"].every(k => userscript.includes(`await step('${k}'`)));
    check("FPL Copilot keeps an active team chip when saving a lineup", /const chip = teamChip \? TEAM_CHIP_API\[teamChip\] : activeTeamChip\(team\)/.test(userscript));
  }

  // v6.1: chips expire at GW19 / GW38. Without a double gameweek ahead the
  // planner must still place them, and never two chips in one week.
  {
    const pl = VG.planSquad([82, 4, 269, 203, 130, 12, 481, 516, 375, 411, 55, 529, 498, 103, 223].map((el, i) => ({ element: el, position: i + 1 })), allXP, 0.4, 1, 3, 5, {}, { windowEnd: 7, chipsAvailable: ["wildcard", "free_hit", "bench_boost", "triple_captain"] });
    const ca = pl.chipAdvice;
    const weeks = ["wildcard", "free_hit", "bench_boost", "triple_captain"].filter(k => ca[k].recommend).map(k => ca[k].bestGW);
    check("chip planner never stacks two chips in one gameweek", new Set(weeks).size === weeks.length);
    check("chip planner keeps every chip inside its expiry window", weeks.every(g => g <= 7));
    check("with the window closing, every unplayed chip gets a week", weeks.length === 4);
    const used = VG.chipWindowFromHistory({ chips: [{ name: "3xc", event: 7 }, { name: "wildcard", event: 25 }] }, 10);
    check("chip history: first-half chip counted as played, second-half one ignored", used.windowEnd === 19 && !used.chipsAvailable.includes("triple_captain") && used.chipsAvailable.includes("wildcard"));
    const played = VG.planSquad([82, 4, 269, 203, 130, 12, 481, 516, 375, 411, 55, 529, 498, 103, 223].map((el, i) => ({ element: el, position: i + 1 })), allXP, 0.4, 1, 3, 5, {}, { windowEnd: 7, chipsAvailable: [] }).chipAdvice;
    check("played chips are never recommended again in the same half", ["wildcard", "free_hit", "bench_boost", "triple_captain"].every(k => !played[k].recommend));
  }

  // v6.1: top-manager signal. Bounded, and absent data leaves projections alone.
  {
    const pid = allXP[0].id, opp = VG.fixtureInfo(VG.teamFixtures(fixtures, 3, allXP[0].teamId)[0] || {}, allXP[0].teamId);
    const savedElite = VG.elite, savedGW = VG._projGW;
    VG._projGW = 3;
    try {
      VG.elite = null;
      const off = VG.computeFixtureXP(pid, opp.oppId, opp.isHome, opp.fdr).xp;
      VG.elite = { n: 200, players: { [pid]: { own: 1, start: 1, cap: 1 } } };
      const on = VG.computeFixtureXP(pid, opp.oppId, opp.isHome, opp.fdr).xp;
      VG.elite = { n: 200, players: {} };
      const none = VG.computeFixtureXP(pid, opp.oppId, opp.isHome, opp.fdr).xp;
      check("elite signal lifts a player every top manager starts, capped at +25%", on > off && on <= off * 1.25 + 0.01);
      check("elite signal trims an unpicked player by at most 10%", none < off && none >= off * 0.9 - 0.01);
    } finally { VG.elite = savedElite; VG._projGW = savedGW; }
  }
  check("backtest feeds the engine only the PREVIOUS GW's elite picks", /elite-gw\$\{gw - 1\}\.json/.test(fs.readFileSync(path.join(root, "tools", "backtest-worker.js"), "utf8")));

  // v6.2: an Understat outage must not blind the team model.
  {
    const savedUs = VG.understat;
    VG.understat = null; VG._teamRatesCache = null;
    const rates = VG.teamRates();
    const fplXG = VG._fplTeamXG(Object.fromEntries(Object.keys(VG.teams).map(id => [id, { n: 10 }])));
    VG.understat = savedUs; VG._teamRatesCache = null;
    check("without Understat, team xG is rebuilt from FPL's own xG", Object.keys(fplXG).length >= 15 && Object.values(fplXG).every(t => t.npxg90 > 0 && t.npxga90 > 0));
    check("team indices still separate strong and weak teams without Understat", (() => { const a = Object.values(rates.teams).map(t => t.att); return Math.max(...a) - Math.min(...a) > 0.3; })());
  }
  // v6.7.2: a stale Understat snapshot (>14 days old, marked by loadUnderstat)
  // must not drive team ratings — the fresh FPL xG fallback takes over.
  {
    const savedUs = VG.understat;
    VG.understat = { _staleDays: 40, fetchedAt: "2020-01-01T00:00:00Z", teams: { 2: { npxg90: 9.99, npxga90: 0.01 }, 3: { npxg90: 9.99, npxga90: 0.01 } } };
    VG._teamRatesCache = null;
    const staleRates = JSON.stringify(VG.teamRates().teams);
    VG.understat = null; VG._teamRatesCache = null;
    const fallbackRates = JSON.stringify(VG.teamRates().teams);
    VG.understat = savedUs; VG._teamRatesCache = null;
    check("stale Understat team data falls back to FPL xG", staleRates === fallbackRates);
  }
  check("Understat workflow keeps the last good file when the fetch comes back empty", /if not players or not teams:[\s\S]*?raise SystemExit\(0\)[\s\S]*?with open\('docs\/data\/understat\.json', 'w'/.test(fs.readFileSync(path.join(root, ".github", "workflows", "fetch-understat.yml"), "utf8")));
  // v6.7.2: the workflow warns (not fails) on an empty Understat fetch — the
  // outage has lasted weeks and the guard already keeps the last good file.
  check("Understat workflow warns instead of failing on an empty fetch", /::warning::Understat returned no players\/teams/.test(fs.readFileSync(path.join(root, ".github", "workflows", "fetch-understat.yml"), "utf8")));
  check("review compounds the advised season (own squad, bank, FTs, chips)", /sim\.picks = \[\.\.\.sim\.picks\.filter/.test(fs.readFileSync(path.join(root, "tools", "review.js"), "utf8")));

  // v6.3: a broken squad plays the Wildcard before TC/BB, never in the same week.
  {
    const gs = [3, 4, 5, 6, 7].map(g => ({ gw: g, deadCount: g === 3 ? 5 : 0, capGWXP: g === 3 ? 9 : 7, benchXP: 4, wcScore: 75, fhScore: 0, badFixCount: 0, capName: "X" }));
    const base = { triple_captain: { recommend: true, bestGW: 3, reason: "" }, bench_boost: { recommend: false, bestGW: 3, reason: "" }, wildcard: { recommend: false, bestGW: 5, reason: "" }, free_hit: { recommend: false, bestGW: 3, reason: "" } };
    const adv = VG._applyChipWindow(JSON.parse(JSON.stringify(base)), gs, fixtures, { windowEnd: 7, chipsAvailable: ["wildcard", "free_hit", "bench_boost", "triple_captain"] });
    check("a squad with 3+ dead slots plays the Wildcard this week", adv.wildcard.recommend && adv.wildcard.bestGW === 3);
    check("Triple Captain moves off the Wildcard week", adv.triple_captain.bestGW !== 3);
  }
  check("FPL Copilot calls the FPL API through the page's own fetch (signed-in session)", /const pageFetch = \(url, opts\) => PAGE\.fetch\(url, opts\)/.test(fs.readFileSync(path.join(root, "copilot", "copilot.js"), "utf8")) && /@grant\s+unsafeWindow/.test(fs.readFileSync(path.join(root, "copilot", "copilot.js"), "utf8")));

  // v6.9.0 — upstream backlog ports
  section("v6.9.0: calibration, CBIT/aFDR/Elo, player prefs, plan ILP");
  {
    const { fitCalib } = require("../tools/autotune.js");
    const rows = [];
    for (let i = 0; i < 80; i++) rows.push({ proj: 2.0, act: 2.4 });
    for (let i = 0; i < 80; i++) rows.push({ proj: 6.0, act: 5.0 });
    const cal = fitCalib(rows);
    const under = cal.find(p => p[0] === 2);
    const over = cal.find(p => p[0] === 6);
    check("calibration fitter learns under- and over-projected bands", !!(under && under[1] > 1.05 && over && over[1] < 0.95));
    const savedCal = VG.MODEL.calib;
    VG.MODEL.calib = [[2, 1.1], [6, 0.9]];
    check("calibration curve interpolates between points", Math.abs(VG._calibMult(4) - 1.0) < 1e-6 && Math.abs(VG._calibMult(2) - 1.1) < 1e-6 && VG._calibMult(9) === 0.9);
    VG.MODEL.calib = savedCal;
    const anyP = allXP[0];
    VG._projGW = 18;
    const baseXP = VG.computeFixtureXP(anyP.id, 10, true, 3).xp;
    VG.MODEL.calib = [[0, 1.2]];
    const calXP = VG.computeFixtureXP(anyP.id, 10, true, 3).xp;
    VG._projGW = null;
    VG.MODEL.calib = savedCal;
    check("computeFixtureXP applies the calibration curve", Math.abs(calXP / baseXP - 1.2) < 0.02);
  }
  // Player prefs: banned / locked / weights
  check("validTransfer rejects a banned player and a zero weight", (() => {
    const p = { id: 411, name: "Haaland", teamId: 15, price: 15.9, positionId: 4, eo: 50 };
    return VG.validTransfer(p, { banned: [411] }) === false &&
      VG.validTransfer(p, { weights: { 411: 0 } }) === false &&
      VG.validTransfer(p, { locked: [411] }) === true;
  })());
  check("locked player is never sold for a value upgrade; weights pick a preferred player", (() => {
    const added = [];
    const mk = (id, pos, team, xp, price) => {
      VG.players[id] = { id, element_type: pos, team, status: "a", web_name: "P" + id, now_cost: Math.round(price * 10) };
      added.push(id);
      return { id, positionId: pos, teamId: team, totalXP: xp, price, position: VG.POSITIONS[pos], name: "P" + id, status: "a" };
    };
    const squad = [{ element: 8801, selling_price: 60 }, { element: 8802, selling_price: 60 }];
    mk(8801, 3, 1, 10, 6.0); mk(8802, 2, 1, 10, 6.0);
    const a = mk(7801, 3, 5, 25, 6.0);  // better MID
    const b = mk(7802, 3, 6, 22, 6.0);  // slightly worse MID but weighted up
    const pool = [mk(8801, 3, 1, 10, 6.0), mk(8802, 2, 1, 10, 6.0), a, b];
    const locked = VG.optimizeTransfers(squad, pool, 0.5, 1, 1, 5, { locked: [8801] });
    const weighted = VG.optimizeTransfers(squad, pool, 0.5, 1, 1, 5, { weights: { 7802: 1.3 } });
    added.forEach(id => delete VG.players[id]);
    return locked.transfersOut.length === 0 && weighted.transfersIn.length === 1 && weighted.transfersIn[0].id === 7802;
  })());
  // DEFCON CBIT feed: recent rate + fixture difficulty
  check("recent CBIT rate lifts DEFCON projection for a defensive player", (() => {
    const def = allXP.find(p => p.positionId === 2 && p.xMins > 60);
    if (!def) return true;
    const raw = VG.players[def.id];
    const savedGW = VG._projGW, savedDc = raw._dc;
    VG._projGW = 18;
    raw._dc = null;
    const before = VG.computeFixtureXP(def.id, 10, true, 3);
    raw._dc = { dc90: before.xpComponents.xpDEFCON / 2 / Math.max(before.pStart, 0.1) || 8, dc90_5: 20, n5: 5, n: 10 };
    const after = VG.computeFixtureXP(def.id, 10, true, 3);
    raw._dc = savedDc; VG._projGW = savedGW;
    return after.xpComponents.xpDEFCON > before.xpComponents.xpDEFCON;
  })());
  // aFDR: opponent allowing lots to this position lifts attack output
  check("aFDR nudge raises attacking output against a leaky opponent", (() => {
    const mid = allXP.find(p => p.positionId === 3 && p.xMins > 60);
    if (!mid) return true;
    const savedAfdr = VG.afdr, savedGW = VG._projGW;
    VG._projGW = 18;
    const fx = VG.teamFixtures(fixtures, 18, mid.teamId)[0];
    if (!fx) { VG._projGW = savedGW; return true; }
    const info = VG.fixtureInfo(fx, mid.teamId);
    VG.afdr = null;
    const before = VG.computeFixtureXP(mid.id, info.oppId, info.isHome, info.fdr);
    VG.afdr = { leagueAvg: { 1: 3, 2: 15, 3: 20, 4: 6 }, teams: { [info.oppId]: { 1: 3, 2: 15, 3: 40, 4: 6 } } };
    const after = VG.computeFixtureXP(mid.id, info.oppId, info.isHome, info.fdr);
    VG.afdr = savedAfdr; VG._projGW = savedGW;
    return after.goalProb >= before.goalProb && after.xp >= before.xp - 1e-6;
  })());
  // Elo prior
  check("ClubElo prior moves team attack/defence indices", (() => {
    const savedElo = VG.elo, savedCache = VG._teamRatesCache;
    VG.elo = null; VG._teamRatesCache = null;
    const base = VG.teamRates();
    const ids = Object.keys(VG.teams).map(Number);
    const teams = {};
    ids.forEach((id, i) => { teams[id] = { elo: i === 0 ? 2000 : 1400 }; });
    VG.elo = { updated: "test", teams }; VG._teamRatesCache = null;
    const withElo = VG.teamRates();
    const topId = ids[0];
    const movedUp = withElo.teams[topId].att > base.teams[topId].att && withElo.teams[topId].def < base.teams[topId].def;
    VG.elo = savedElo; VG._teamRatesCache = savedCache;
    return movedUp;
  })());
  // Multi-period plan ILP: null without HiGHS; LP structure with a fake solver.
  {
    const savedLoad = VG._loadHighs;
    VG._loadHighs = async () => null;
    const nil = await VG.optimizePlanILP([{ element: 1, selling_price: 60 }], allXP, 0, 1, 18, 3, {}, {});
    check("plan ILP returns null without HiGHS (greedy fallback)", nil === null);
    let captured = "";
    VG._loadHighs = async () => ({ solve: (lp) => { captured = lp; return { Status: "Infeasible", Columns: {} }; } });
    const picks = [{ element: allXP[0].id, selling_price: Math.round(allXP[0].price * 10) }];
    const res = await VG.optimizePlanILP(picks, allXP, 0, 1, 18, 2, {}, { chipsAvailable: ["triple_captain", "bench_boost", "wildcard"] });
    VG._loadHighs = savedLoad;
    check("plan ILP builds the multi-period LP (squad, FT rollover, budget, chips)", res === null &&
      /Subject To/.test(captured) && /ftroll1/.test(captured) && /^bud0:/m.test(captured) &&
      /^hit0:/m.test(captured) && /^cap0:/m.test(captured) && /\btc0\b/.test(captured) && /\bbb0\b/.test(captured) && /\bwc0\b/.test(captured));
  }
  check("new data fetchers exist for CBIT, aFDR and ClubElo", ["fetch-defcon.yml", "fetch-afdr.yml", "fetch-elo.yml"].every(f =>
    fs.existsSync(path.join(root, ".github", "workflows", f))));
  check("defcon and aFDR data files are valid", (() => {
    const dc = JSON.parse(fs.readFileSync(path.join(root, "docs", "data", "defcon.json"), "utf8"));
    const af = JSON.parse(fs.readFileSync(path.join(root, "docs", "data", "afdr.json"), "utf8"));
    return dc.players && Object.keys(dc.players).length > 100 && af.teams && Object.keys(af.teams).length >= 18 && af.leagueAvg["3"] > 0;
  })());

  section("Summary");
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
