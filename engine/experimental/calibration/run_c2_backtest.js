/**
 * SUBFASE C2 — BACKTEST WALK-FORWARD CRONOLÓGICO + BOOTSTRAP AGRUPADO POR PARTIDO
 *
 * Evalúa el modelo Empirical Bayes Jerárquico para Team Props strictly out-of-sample:
 *  - Entrenamiento exclusivo con información estrictamente anterior a la fecha del partido (train.date < testDate).
 *  - Separación explícita Train (warm-up) / Validation (selección de L2) / Test (intocado) + Expanding Walk-Forward.
 *  - Corrección por dependencia intra-partido mediante Bootstrap Agrupado por Partido (cluster = date + match).
 *  - Comparación de 8 modelos:
 *      M0_Current_Model, M1_No_Shrinkage, M2_Fixed_BetaBinomial,
 *      M3a_Market_Prop, M3b_Market_Shin,
 *      M4_EB_Hierarchical_StatsOnly, M5a_EB_Market_Anchored_Prop, M5b_EB_Market_Anchored_Shin.
 *
 * Exporta: engine/experimental/calibration/c2_empirical_bayes_report.json
 * NO modifica PredictionEngine V1, RiskManager, aprobaciones ni ledger histórico.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  clampProb,
  parsePreMatchHitRecord,
  computeMarketNoVig,
  predictFixedBetaBinomial,
  HierarchicalEmpiricalBayesTeamProps
} = require('./empiricalBayesTeamProps');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const REPORT_PATH = path.join(__dirname, 'c2_empirical_bayes_report.json');

const CORE_TEAM_MARKETS = new Set([
  'Córners de equipo',
  'Goles de equipo',
  'Remates al arco de equipo',
  'Remates de equipo',
  'Tarjetas de equipo'
]);

function round(v, d = 5) {
  if (!Number.isFinite(v)) return null;
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

function brier(y, p) {
  const pc = clampProb(p);
  return (pc - y) * (pc - y);
}

function logLoss(y, p) {
  const pc = clampProb(p);
  return -(y * Math.log(pc) + (1 - y) * Math.log(1 - pc));
}

function wilsonCI95(wins, n) {
  if (n <= 0) return { lowPct: null, highPct: null };
  const z = 1.959963984540054;
  const phat = wins / n;
  const denom = 1 + (z * z) / n;
  const center = (phat + (z * z) / (2 * n)) / denom;
  const margin = (z * Math.sqrt((phat * (1 - phat)) / n + (z * z) / (4 * n * n))) / denom;
  return {
    lowPct: round(Math.max(0, center - margin) * 100, 1),
    highPct: round(Math.min(1, center + margin) * 100, 1)
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bootstrap agrupado por partido (cluster-level resampling).
 * Resamplea partidos completos con reemplazo para respetar la correlación entre picks del mismo encuentro.
 */
function matchClusteredBootstrapDiffCI(rows, valFnA, valFnB, nBoot = 2000, seed = 20261205) {
  if (!rows || rows.length === 0) {
    return { meanDiff: null, ci95Low: null, ci95High: null, pValueTwoSided: null, nPicks: 0, nClusters: 0 };
  }
  const clusterMap = new Map();
  for (const r of rows) {
    if (!clusterMap.has(r.matchKey)) clusterMap.set(r.matchKey, []);
    clusterMap.get(r.matchKey).push(valFnA(r) - valFnB(r));
  }
  const clusters = Array.from(clusterMap.values());
  const M = clusters.length;
  const allDiffs = rows.map(r => valFnA(r) - valFnB(r));
  const obsMean = allDiffs.reduce((a, b) => a + b, 0) / allDiffs.length;

  const rng = mulberry32(seed);
  const bootMeans = new Array(nBoot);
  let countLE0 = 0;
  let countGE0 = 0;

  for (let b = 0; b < nBoot; b++) {
    let sum = 0;
    let cnt = 0;
    for (let c = 0; c < M; c++) {
      const arr = clusters[Math.floor(rng() * M)];
      for (let i = 0; i < arr.length; i++) {
        sum += arr[i];
        cnt++;
      }
    }
    const m = sum / cnt;
    bootMeans[b] = m;
    if (m <= 0) countLE0++;
    if (m >= 0) countGE0++;
  }
  bootMeans.sort((a, b) => a - b);
  return {
    meanDiff: round(obsMean, 5),
    ci95Low: round(bootMeans[Math.floor(0.025 * nBoot)], 5),
    ci95High: round(bootMeans[Math.floor(0.975 * nBoot)], 5),
    pValueTwoSided: round(Math.min(1, 2 * Math.min(countLE0, countGE0) / nBoot), 4),
    nPicks: rows.length,
    nClusters: M
  };
}

/**
 * Carga y audita el dataset de Team Props desde historial_picks.json + picks_hoy.json (solo lectura).
 */
function loadTeamPropsDataset() {
  const hist = JSON.parse(fs.readFileSync(path.join(ROOT, 'historial_picks.json'), 'utf8')).picks || [];
  const ph = JSON.parse(fs.readFileSync(path.join(ROOT, 'picks_hoy.json'), 'utf8')).top_picks || [];
  const phMap = new Map(ph.map(p => [p.id, p]));

  const coreRows = [];
  const dobOpRows = [];
  const seenKeys = new Set();
  let duplicateCount = 0;

  for (const h of hist) {
    const st = String(h.status || '').toUpperCase();
    if (!['ACERTADA', 'GANADA', 'FALLADA', 'PERDIDA'].includes(st)) continue;
    const p = phMap.get(h.id) || {};
    const rawMarket = h.market || p.market || 'Unknown';
    const sel = String(h.selection || p.player || '');
    const isTeamLabel = CORE_TEAM_MARKETS.has(rawMarket) || sel.includes('(Equipo)');
    if (!isTeamLabel) continue;

    // Normalizar la única entrada genérica "Tarjetas" de equipo a "Tarjetas de equipo"
    const market = rawMarket === 'Tarjetas' ? 'Tarjetas de equipo' : rawMarket;
    const date = h.date || p.eventDateLocal || p.date || 'unknown';
    const match = h.match || p.match || 'unknown';
    const league = h.league || p.league || 'Unknown';
    const bookmaker = h.bookmaker || p.bookmaker || 'Unknown';
    const odds = Number(h.odds ?? p.odds ?? NaN);
    const rawProbPct = Number(p.real_prob ?? h.real_prob ?? NaN);
    if (!Number.isFinite(odds) || odds <= 1.01 || !Number.isFinite(rawProbPct)) continue;

    const dedupKey = `${date}|${match.toLowerCase()}|${market.toLowerCase()}|${sel.toLowerCase()}|${h.line || p.line || ''}`;
    if (seenKeys.has(dedupKey)) {
      duplicateCount++;
      continue;
    }
    seenKeys.add(dedupKey);

    const hitRec = parsePreMatchHitRecord(p.hit_rate_l15, p.hit_rate_l10, p.hit_rate_l5);
    const mkt = computeMarketNoVig(odds, bookmaker, p.oppositeOdds || p.underOdds || null);
    const y = (st === 'ACERTADA' || st === 'GANADA') ? 1 : 0;

    const row = {
      id: h.id,
      date,
      match,
      matchKey: `${date}::${match.toLowerCase().trim()}`,
      league,
      market,
      selection: sel,
      line: h.line || p.line || '',
      bookmaker,
      odds,
      closingOdds: h.closingOdds || p.closingOdds || null,
      oppositeOdds: p.oppositeOdds || p.underOdds || null,
      y,
      k: hitRec.k,
      n: hitRec.n,
      hitRateSource: hitRec.source,
      pCurrent: clampProb(rawProbPct / 100),
      pNoShrink: clampProb(hitRec.rate),
      pFixedBeta: predictFixedBetaBinomial(hitRec.k, hitRec.n, market),
      pMktProp: clampProb(mkt.pProp),
      pMktShin: clampProb(mkt.pShin),
      overroundEst: mkt.overround,
      noVigMode: mkt.mode
    };

    if (market === 'Doble Oportunidad') {
      dobOpRows.push(row);
    } else if (CORE_TEAM_MARKETS.has(market)) {
      coreRows.push(row);
    }
  }

  // Orden estrictamente cronológico (por fecha y luego id determinista)
  const sortChrono = (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id);
  coreRows.sort(sortChrono);
  dobOpRows.sort(sortChrono);

  const clusterCounts = {};
  for (const r of coreRows) clusterCounts[r.matchKey] = (clusterCounts[r.matchKey] || 0) + 1;
  const clusterSizes = Object.values(clusterCounts);
  const sumSizesSq = clusterSizes.reduce((a, s) => a + s * s, 0);
  // Kish effective sample size approximation assuming worst-case intra-cluster rho ~ 0.5
  const meanClusterSize = coreRows.length / clusterSizes.length;
  const deffRho05 = 1 + (meanClusterSize - 1) * 0.5;
  const nEffConservative = Number((coreRows.length / deffRho05).toFixed(1));

  return {
    coreRows,
    dobOpRows,
    auditSummary: {
      coreTeamPropsCount: coreRows.length,
      coreDistinctMatches: clusterSizes.length,
      coreCorrelatedMatches: clusterSizes.filter(s => s > 1).length,
      maxPicksSameMatch: Math.max(...clusterSizes),
      meanPicksPerMatch: round(meanClusterSize, 3),
      effectiveSampleSizeConservative: nEffConservative,
      dobleOportunidadExcludedFromCore: dobOpRows.length,
      exactDuplicatesRemoved: duplicateCount,
      closingOddsAvailable: coreRows.filter(r => r.closingOdds != null).length,
      oppositeOddsAvailable: coreRows.filter(r => r.oppositeOdds != null).length,
      dateMin: coreRows[0]?.date || null,
      dateMax: coreRows[coreRows.length - 1]?.date || null,
      distinctDates: [...new Set(coreRows.map(r => r.date))].length,
      distinctLeagues: [...new Set(coreRows.map(r => r.league))].length,
      sumClusterSizesSq: sumSizesSq
    }
  };
}

/**
 * Calcula métricas completas de calibración, Reliability Diagram y ROI selectivo.
 */
function evaluateModelOnRows(rows, probGetter) {
  const n = rows.length;
  if (n === 0) return { n: 0 };

  let wins = 0;
  let sumP = 0;
  let sumBrier = 0;
  let sumLL = 0;
  let extremeLosses = 0;
  let profitAll = 0;
  let sumEdgeVsShin = 0;

  // Políticas selectivas de apuesta (solo apostar cuando EV >= umbral)
  const policies = {
    evGe2Pct: { bets: 0, wins: 0, profit: 0 },
    evGe5Pct: { bets: 0, wins: 0, profit: 0 },
    evGe7Pct: { bets: 0, wins: 0, profit: 0 }
  };

  const buckets = [
    { label: '<60%', min: 0, max: 0.60, items: [] },
    { label: '60-69%', min: 0.60, max: 0.70, items: [] },
    { label: '70-79%', min: 0.70, max: 0.80, items: [] },
    { label: '80-89%', min: 0.80, max: 0.90, items: [] },
    { label: '>=90%', min: 0.90, max: 1.01, items: [] }
  ];

  for (const r of rows) {
    const p = clampProb(probGetter(r));
    const y = r.y;
    wins += y;
    sumP += p;
    sumBrier += brier(y, p);
    sumLL += logLoss(y, p);
    if (y === 0 && p >= 0.75) extremeLosses++;
    const pnl = y === 1 ? (r.odds - 1) : -1;
    profitAll += pnl;
    sumEdgeVsShin += (p - r.pMktShin);

    const ev = p * r.odds - 1;
    if (ev >= 0.02) { policies.evGe2Pct.bets++; policies.evGe2Pct.wins += y; policies.evGe2Pct.profit += pnl; }
    if (ev >= 0.05) { policies.evGe5Pct.bets++; policies.evGe5Pct.wins += y; policies.evGe5Pct.profit += pnl; }
    if (ev >= 0.07) { policies.evGe7Pct.bets++; policies.evGe7Pct.wins += y; policies.evGe7Pct.profit += pnl; }

    const bk = buckets.find(b => p >= b.min && p < b.max) || buckets[buckets.length - 1];
    bk.items.push({ p, y });
  }

  let ece = 0;
  const reliabilityDiagram = [];
  for (const b of buckets) {
    if (b.items.length === 0) continue;
    const bn = b.items.length;
    const bWins = b.items.reduce((a, x) => a + x.y, 0);
    const meanPred = b.items.reduce((a, x) => a + x.p, 0) / bn;
    const obsRate = bWins / bn;
    ece += (bn / n) * Math.abs(meanPred - obsRate);
    const ci = wilsonCI95(bWins, bn);
    reliabilityDiagram.push({
      bucket: b.label,
      n: bn,
      meanPredPct: round(meanPred * 100, 1),
      observedWinPct: round(obsRate * 100, 1),
      gapPct: round((meanPred - obsRate) * 100, 1),
      wilson95Pct: [ci.lowPct, ci.highPct]
    });
  }

  const obsWR = wins / n;
  const meanPred = sumP / n;
  const fmtPol = (pol) => ({
    bets: pol.bets,
    wins: pol.wins,
    winRatePct: pol.bets > 0 ? round((pol.wins / pol.bets) * 100, 1) : null,
    profitU: round(pol.profit, 2),
    roiPct: pol.bets > 0 ? round((pol.profit / pol.bets) * 100, 1) : null
  });

  const clusters = new Set(rows.map(r => r.matchKey)).size;

  return {
    n,
    nMatches: clusters,
    wins,
    observedWinRatePct: round(obsWR * 100, 2),
    meanPredProbPct: round(meanPred * 100, 2),
    overconfidenceGapPp: round((meanPred - obsWR) * 100, 2),
    brier: round(sumBrier / n, 5),
    logLoss: round(sumLL / n, 5),
    ece: round(ece, 4),
    extremeLossPenalties: extremeLosses,
    clvStatus: 'N/D (closingOdds = 0 en histórico)',
    meanEdgeVsMarketShinPp: round((sumEdgeVsShin / n) * 100, 2),
    flatRoiAllPicks: {
      profitU: round(profitAll, 2),
      roiPct: round((profitAll / n) * 100, 2)
    },
    selectiveBettingRoi: {
      evGe2Pct: fmtPol(policies.evGe2Pct),
      evGe5Pct: fmtPol(policies.evGe5Pct),
      evGe7Pct: fmtPol(policies.evGe7Pct)
    },
    reliabilityDiagram
  };
}

/**
 * Ejecuta Walk-Forward estrictamente cronológico (por fecha de partido).
 * Para cada fecha `d` en OOS, el modelo entrena EXCLUSIVAMENTE sobre `row.date < d`.
 */
function runExpandingWalkForward(rows, startDateInclusive, options = {}) {
  const l2Lambda = options.l2Lambda ?? 8.0;
  const distinctDates = [...new Set(rows.map(r => r.date))].sort();
  const oosRows = [];
  const stepSnapshots = [];

  for (const d of distinctDates) {
    if (d < startDateInclusive) continue;
    const train = rows.filter(r => r.date < d);
    const test = rows.filter(r => r.date === d);
    if (train.length < 10 || test.length === 0) continue;

    const model = new HierarchicalEmpiricalBayesTeamProps({ l2Lambda });
    const fitted = model.fit(train);

    stepSnapshots.push({
      testDate: d,
      trainSize: train.length,
      testSize: test.length,
      mu0Market: fitted.marketHyper.mu,
      kappaMarket: fitted.marketHyper.kappa,
      kappaLeague: fitted.leagueHyper.kappa,
      effectiveM: fitted.effectivePriorStrengthM,
      delta0Prop: fitted.marketAnchoredProp.delta0,
      gammaResidProp: fitted.marketAnchoredProp.gammaResid,
      delta0Shin: fitted.marketAnchoredShin.delta0,
      gammaResidShin: fitted.marketAnchoredShin.gammaResid
    });

    for (const r of test) {
      const pred = model.predict(r);
      oosRows.push({
        ...r,
        priorMu: pred.priorMu,
        pEbStats: pred.pEbStats,
        pEbMktProp: pred.pEbMktProp,
        pEbMktShin: pred.pEbMktShin
      });
    }
  }

  return { oosRows, stepSnapshots };
}

function compareAllModels(oosRows) {
  const modelMap = {
    M0_Current_Model: r => r.pCurrent,
    M1_No_Shrinkage: r => r.pNoShrink,
    M2_Fixed_BetaBinomial: r => r.pFixedBeta,
    M3a_Market_Prop: r => r.pMktProp,
    M3b_Market_Shin: r => r.pMktShin,
    M4_EB_Hierarchical_StatsOnly: r => r.pEbStats,
    M5a_EB_Market_Anchored_Prop: r => r.pEbMktProp,
    M5b_EB_Market_Anchored_Shin: r => r.pEbMktShin
  };

  const results = {};
  for (const [name, fn] of Object.entries(modelMap)) {
    const metrics = evaluateModelOnRows(oosRows, fn);
    const vsCurrentBrier = name === 'M0_Current_Model'
      ? null
      : matchClusteredBootstrapDiffCI(oosRows, r => brier(r.y, fn(r)), r => brier(r.y, r.pCurrent));
    const vsCurrentLL = name === 'M0_Current_Model'
      ? null
      : matchClusteredBootstrapDiffCI(oosRows, r => logLoss(r.y, fn(r)), r => logLoss(r.y, r.pCurrent));
    const vsMarketShinBrier = name === 'M3b_Market_Shin'
      ? null
      : matchClusteredBootstrapDiffCI(oosRows, r => brier(r.y, fn(r)), r => brier(r.y, r.pMktShin));
    const vsMarketShinLL = name === 'M3b_Market_Shin'
      ? null
      : matchClusteredBootstrapDiffCI(oosRows, r => logLoss(r.y, fn(r)), r => logLoss(r.y, r.pMktShin));

    results[name] = {
      ...metrics,
      pairedClusteredVsCurrentModel: { brierDiff: vsCurrentBrier, logLossDiff: vsCurrentLL },
      pairedClusteredVsMarketShin: { brierDiff: vsMarketShinBrier, logLossDiff: vsMarketShinLL }
    };
  }
  return results;
}

function runC2Backtest(writeFile = true) {
  const { coreRows, dobOpRows, auditSummary } = loadTeamPropsDataset();

  // --- 1. Selección de regularización L2 exclusivamente en Validation (2026-11-24..2026-11-26) ---
  const valStart = '2026-11-24';
  const testStart = '2026-11-29';
  const lambdaSweep = {};
  let bestLambda = 8.0;
  let bestValLL = Infinity;

  for (const lam of [4.0, 8.0, 16.0, 32.0]) {
    const wf = runExpandingWalkForward(coreRows, valStart, { l2Lambda: lam });
    const valOnly = wf.oosRows.filter(r => r.date < testStart);
    const evalShin = evaluateModelOnRows(valOnly, r => r.pEbMktShin);
    const evalProp = evaluateModelOnRows(valOnly, r => r.pEbMktProp);
    lambdaSweep[`l2_${lam}`] = {
      validationN: valOnly.length,
      brierEbMktShin: evalShin.brier,
      logLossEbMktShin: evalShin.logLoss,
      brierEbMktProp: evalProp.brier,
      logLossEbMktProp: evalProp.logLoss
    };
    if (evalShin.logLoss < bestValLL) {
      bestValLL = evalShin.logLoss;
      bestLambda = lam;
    }
  }

  // --- 2. Corrida Walk-Forward definitiva con bestLambda (Validation + Test separados y combinados) ---
  const wfFull = runExpandingWalkForward(coreRows, valStart, { l2Lambda: bestLambda });
  const oosAll = wfFull.oosRows;
  const oosVal = oosAll.filter(r => r.date < testStart);
  const oosTest = oosAll.filter(r => r.date >= testStart);
  const trainWarmup = coreRows.filter(r => r.date < valStart);

  // --- 3. Desglose por mercado colectivo en OOS Completo (Val + Test) ---
  const byMarketOos = {};
  for (const mk of CORE_TEAM_MARKETS) {
    const sub = oosAll.filter(r => r.market === mk);
    if (sub.length >= 3) {
      byMarketOos[mk] = {
        n: sub.length,
        nMatches: new Set(sub.map(r => r.matchKey)).size,
        observedWinRatePct: round((sub.reduce((a, r) => a + r.y, 0) / sub.length) * 100, 1),
        M0_Current: evaluateModelOnRows(sub, r => r.pCurrent),
        M2_FixedBeta: evaluateModelOnRows(sub, r => r.pFixedBeta),
        M3b_MarketShin: evaluateModelOnRows(sub, r => r.pMktShin),
        M4_EB_StatsOnly: evaluateModelOnRows(sub, r => r.pEbStats),
        M5a_EB_MktProp: evaluateModelOnRows(sub, r => r.pEbMktProp),
        M5b_EB_MktShin: evaluateModelOnRows(sub, r => r.pEbMktShin)
      };
    }
  }

  // --- 4. Hiperparámetros estimados sobre toda la muestra Core Team Props (solo diagnóstico informativo) ---
  const fullDiagnosticModel = new HierarchicalEmpiricalBayesTeamProps({ l2Lambda: bestLambda });
  const fullSampleHyperparams = fullDiagnosticModel.fit(coreRows);

  // --- 5. Cohorte de sensibilidad incluyendo Doble Oportunidad (n = 85) ---
  const allTeamRows = [...coreRows, ...dobOpRows].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const wfWithDobOp = runExpandingWalkForward(allTeamRows, valStart, { l2Lambda: bestLambda });

  const report = {
    subphase: 'C2_EMPIRICAL_BAYES_TEAM_PROPS',
    generatedAtUtc: new Date().toISOString(),
    isolationGuarantee: 'EXPERIMENTAL_SHADOW_ONLY — sin cambios en PredictionEngine V1, RiskManager, aprobaciones ni ledger histórico.',
    dataAudit: auditSummary,
    chronologicalSplit: {
      trainWarmup: { dates: `${trainWarmup[0]?.date} -> ${trainWarmup[trainWarmup.length - 1]?.date}`, n: trainWarmup.length, nMatches: new Set(trainWarmup.map(r => r.matchKey)).size },
      validation: { dates: `${oosVal[0]?.date} -> ${oosVal[oosVal.length - 1]?.date}`, n: oosVal.length, nMatches: new Set(oosVal.map(r => r.matchKey)).size },
      testHoldout: { dates: `${oosTest[0]?.date} -> ${oosTest[oosTest.length - 1]?.date}`, n: oosTest.length, nMatches: new Set(oosTest.map(r => r.matchKey)).size },
      expandingOosTotal: { dates: `${oosAll[0]?.date} -> ${oosAll[oosAll.length - 1]?.date}`, n: oosAll.length, nMatches: new Set(oosAll.map(r => r.matchKey)).size }
    },
    validationRegularizationSelection: {
      selectedL2Lambda: bestLambda,
      sweep: lambdaSweep
    },
    outOfSampleExpandingTotal: compareAllModels(oosAll),
    outOfSampleValidationFold: compareAllModels(oosVal),
    outOfSampleTestHoldoutFold: compareAllModels(oosTest),
    outOfSampleByMarket: byMarketOos,
    sensitivityCohortWithDobleOportunidad: {
      nOos: wfWithDobOp.oosRows.length,
      models: compareAllModels(wfWithDobOp.oosRows)
    },
    walkForwardHyperparameterTrajectory: wfFull.stepSnapshots,
    fullSampleDiagnosticHyperparams: fullSampleHyperparams
  };

  if (writeFile) {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return report;
}

if (require.main === module) {
  const rep = runC2Backtest(true);
  console.log('=== C2 DATA AUDIT ===');
  console.log(JSON.stringify(rep.dataAudit, null, 2));
  console.log('\n=== C2 SPLIT ===');
  console.log(JSON.stringify(rep.chronologicalSplit, null, 2));
  console.log('\n=== C2 SELECTED L2 (VALIDATION ONLY) ===');
  console.log(JSON.stringify(rep.validationRegularizationSelection, null, 2));
  console.log('\n=== C2 EXPANDING OOS TOTAL (n=' + rep.chronologicalSplit.expandingOosTotal.n + ') ===');
  for (const [name, m] of Object.entries(rep.outOfSampleExpandingTotal)) {
    const bVsCur = m.pairedClusteredVsCurrentModel?.brierDiff;
    const llVsCur = m.pairedClusteredVsCurrentModel?.logLossDiff;
    const bVsMkt = m.pairedClusteredVsMarketShin?.brierDiff;
    console.log([
      name.padEnd(30),
      `Pred:${String(m.meanPredProbPct).padStart(5)}%`,
      `WR:${String(m.observedWinRatePct).padStart(5)}%`,
      `Gap:${(m.overconfidenceGapPp >= 0 ? '+' : '') + m.overconfidenceGapPp}pp`.padEnd(10),
      `Brier:${m.brier.toFixed(4)}`,
      `LL:${m.logLoss.toFixed(4)}`,
      `ECE:${m.ece.toFixed(4)}`,
      `ExtLoss:${m.extremeLossPenalties}`,
      bVsCur ? `dB_cur:${bVsCur.meanDiff}(p=${bVsCur.pValueTwoSided})` : '',
      bVsMkt ? `dB_mkt:${bVsMkt.meanDiff}(p=${bVsMkt.pValueTwoSided})` : ''
    ].join(' | '));
  }
  console.log('\n=== C2 TEST HOLDOUT ONLY (n=' + rep.chronologicalSplit.testHoldout.n + ') ===');
  for (const [name, m] of Object.entries(rep.outOfSampleTestHoldoutFold)) {
    console.log([
      name.padEnd(30),
      `Pred:${String(m.meanPredProbPct).padStart(5)}%`,
      `WR:${String(m.observedWinRatePct).padStart(5)}%`,
      `Gap:${(m.overconfidenceGapPp >= 0 ? '+' : '') + m.overconfidenceGapPp}pp`.padEnd(10),
      `Brier:${m.brier.toFixed(4)}`,
      `LL:${m.logLoss.toFixed(4)}`,
      `ECE:${m.ece.toFixed(4)}`
    ].join(' | '));
  }
}

module.exports = { runC2Backtest, loadTeamPropsDataset };
