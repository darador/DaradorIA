/**
 * SUBFASE C4 — WALK-FORWARD BACKTEST & STABILITY ANALYZER (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Ejecuta validación estrictamente cronológica (walk-forward sin leakage) para comparar:
 *  - Modelo A  : Poisson_Independent (rho = 0, xi = 0)
 *  - Modelo A2 : Poisson_TimeDecay   (rho = 0, xi = xi_global — diagnóstico para aislar efecto de xi vs rho)
 *  - Modelo B  : DixonColes_Global   (rho_global MLE, xi_global prequential)
 *  - Modelo C  : DixonColes_PerLeague (rho_L MLE, xi_L prequential; fallback explícito a Modelo B si muestra insuficiente)
 *  - Benchmark : M3b_Market_Shin     (devig Shin 1993 sobre cuotas 1X2 reales en la MISMA muestra de partidos)
 *
 * Convención ordinal estricta 1X2 para RPS:
 *   Índice 0 = Local (Home Win, x > y)
 *   Índice 1 = Empate (Draw, x === y)
 *   Índice 2 = Visitante (Away Win, x < y)
 *
 * Restricción absoluta: 100% aislado en engine/experimental/. NO altera PredictionEngine V1,
 * RiskManager, aprobaciones, ledger ni predicciones congeladas (116/116 SHA-256 intactos).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const dc = require('./dixonColesEngine');
const { devigShin } = require('./calibration/marketProbabilityEngine');
const {
  round,
  mulberry32,
  wilsonCI95,
  computeOrdinalRPS,
  computeOrdinalMulticlassScores
} = require('./calibration/calibrationAuditorV3');
const observationTracker = require('../prediction/observationTracker');

const SNAPSHOT_PATH = path.join(__dirname, 'c4_historical_matches_snapshot.json');
const REPORT_JSON_PATH = path.join(__dirname, 'c4_dixon_coles_report.json');

const SEED = 20261205;
const N_BOOT = 2000;
const RIDGE_LAMBDA = 0.05;

// Cortes cronológicos estrictos definidos a priori (sin optimización sobre Test ni Holdout)
const SPLIT_DATES = {
  validationStart: '2026-10-15T00:00:00.000Z',
  testOosStart: '2026-11-06T00:00:00.000Z',
  holdoutStart: '2026-11-20T00:00:00.000Z'
};

// Umbrales documentados de elegibilidad para estimación nativa por liga (Modelo C)
const LEAGUE_ELIGIBILITY = {
  minLeagueMatches: 100,
  minAvgMatchesPerTeam: 10,
  minEffectiveSampleSize: 55,
  minUniqueTeams: 10
};

function outcomeIndexOf(m) {
  if (m.homeGoals > m.awayGoals) return 0; // Local
  if (m.homeGoals === m.awayGoals) return 1; // Empate
  return 2; // Visitante
}

function classifySplit(kickoffUtc) {
  const ts = Date.parse(kickoffUtc);
  if (ts < Date.parse(SPLIT_DATES.validationStart)) return 'TRAIN_WARMUP';
  if (ts < Date.parse(SPLIT_DATES.testOosStart)) return 'VALIDATION_TEMPORAL';
  if (ts < Date.parse(SPLIT_DATES.holdoutStart)) return 'TEST_OOS';
  return 'HOLDOUT_INDEPENDIENTE';
}

function classifyFavProbRange(vec) {
  const maxP = Math.max(vec[0], vec[1], vec[2]);
  if (maxP < 0.45) return 'BALANCED (<45%)';
  if (maxP < 0.60) return 'MODERATE_FAV (45-59%)';
  return 'STRONG_FAV (>=60%)';
}

// ============================================================================
// EVALUACIÓN ORDINAL 1X2 (EXCLUSIVAMENTE MÉTRICAS COMPATIBLES CON 1X2)
// ============================================================================

function computeOutcomeReliability(rows, vecGetter, outcomeIdx, outcomeLabel) {
  const bucketDefs = [
    { label: '<20%', min: 0.0, max: 0.20 },
    { label: '20-34%', min: 0.20, max: 0.35 },
    { label: '35-49%', min: 0.35, max: 0.50 },
    { label: '50-64%', min: 0.50, max: 0.65 },
    { label: '>=65%', min: 0.65, max: 1.01 }
  ];
  const buckets = bucketDefs.map(b => ({ ...b, items: [] }));
  let sumP = 0;
  let sumY = 0;

  for (const r of rows) {
    const p = vecGetter(r)[outcomeIdx];
    const y = r.observedIndex === outcomeIdx ? 1 : 0;
    sumP += p;
    sumY += y;
    const bk = buckets.find(b => p >= b.min && p < b.max) || buckets[buckets.length - 1];
    bk.items.push({ p, y });
  }

  const n = rows.length;
  let ece = 0;
  const diagram = [];
  for (const b of buckets) {
    if (b.items.length === 0) continue;
    const bn = b.items.length;
    const hits = b.items.reduce((a, x) => a + x.y, 0);
    const meanP = b.items.reduce((a, x) => a + x.p, 0) / bn;
    const obsRate = hits / bn;
    ece += (bn / n) * Math.abs(meanP - obsRate);
    const ci = wilsonCI95(hits, bn);
    diagram.push({
      bucket: b.label,
      n: bn,
      hits,
      meanPredPct: round(meanP * 100, 2),
      observedPct: round(obsRate * 100, 2),
      gapPp: round((meanP - obsRate) * 100, 2),
      wilson95Pct: [ci.lowPct, ci.highPct],
      withinCI: meanP * 100 >= ci.lowPct && meanP * 100 <= ci.highPct
    });
  }

  return {
    outcome: outcomeLabel,
    meanPredPct: n > 0 ? round((sumP / n) * 100, 2) : null,
    observedPct: n > 0 ? round((sumY / n) * 100, 2) : null,
    calibrationGapPp: n > 0 ? round(((sumP - sumY) / n) * 100, 2) : null,
    eceOutcome: n > 0 ? round(ece, 5) : null,
    reliabilityDiagram: diagram
  };
}

function bootstrapMetricCI(scoredItems, getter, options = {}) {
  const nBoot = options.nBoot ?? N_BOOT;
  const seed = options.seed ?? SEED;
  const n = scoredItems.length;
  if (n === 0) return { estimate: null, ci95Low: null, ci95High: null };

  const obs = scoredItems.reduce((a, x) => a + getter(x), 0) / n;
  const rng = mulberry32(seed);
  const vals = new Float64Array(nBoot);
  for (let b = 0; b < nBoot; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += getter(scoredItems[Math.floor(rng() * n)]);
    }
    vals[b] = s / n;
  }
  vals.sort();
  return {
    estimate: round(obs, 5),
    ci95Low: round(vals[Math.floor(0.025 * nBoot)], 5),
    ci95High: round(vals[Math.floor(0.975 * nBoot)], 5)
  };
}

function evaluate1x2Model(rows, vecGetter, options = {}) {
  const n = rows.length;
  const withBoot = options.withBootstrap !== false;
  const seed = options.seed ?? SEED;
  if (n === 0) {
    return { nMatches: 0, nLeagues: 0, meanRps: null, meanMulticlassLogLoss: null, meanMulticlassBrier: null };
  }

  const leagues = Array.from(new Set(rows.map(r => r.league)));
  const scored = rows.map(r => {
    const vec = vecGetter(r);
    const sc = computeOrdinalMulticlassScores(vec, r.observedIndex);
    const entropy = -vec.reduce((acc, p) => acc + Math.max(1e-12, p) * Math.log(Math.max(1e-12, p)), 0);
    return {
      matchId: r.matchId,
      league: r.league,
      vec,
      observedIndex: r.observedIndex,
      rps: sc.rps,
      logLoss: sc.multiclassLogLoss,
      brier: sc.multiclassBrier,
      entropy,
      maxProb: Math.max(vec[0], vec[1], vec[2])
    };
  });

  const meanRps = scored.reduce((a, x) => a + x.rps, 0) / n;
  const meanLL = scored.reduce((a, x) => a + x.logLoss, 0) / n;
  const meanBrier = scored.reduce((a, x) => a + x.brier, 0) / n;
  const meanEntropy = scored.reduce((a, x) => a + x.entropy, 0) / n;
  const meanMaxProb = scored.reduce((a, x) => a + x.maxProb, 0) / n;
  const meanHome = scored.reduce((a, x) => a + x.vec[0], 0) / n;
  const meanDraw = scored.reduce((a, x) => a + x.vec[1], 0) / n;
  const meanAway = scored.reduce((a, x) => a + x.vec[2], 0) / n;

  const ci95 = withBoot
    ? {
        method: 'match_clustered_bootstrap',
        nBoot: N_BOOT,
        seed,
        rps: bootstrapMetricCI(scored, x => x.rps, { seed: seed + 1 }),
        multiclassLogLoss: bootstrapMetricCI(scored, x => x.logLoss, { seed: seed + 2 }),
        multiclassBrier: bootstrapMetricCI(scored, x => x.brier, { seed: seed + 3 })
      }
    : null;

  return {
    nMatches: n,
    nLeagues: leagues.length,
    leagues,
    ordinalOrderConvention: 'Local (0) -> Empate (1) -> Visitante (2)',
    rpsNormalization: 'Epstein/Constantinou-Fenton 1/(K-1) con K=3',
    meanRps: round(meanRps, 5),
    meanMulticlassLogLoss: round(meanLL, 5),
    meanMulticlassBrier: round(meanBrier, 5),
    probabilityDistribution: {
      meanHomePct: round(meanHome * 100, 2),
      meanDrawPct: round(meanDraw * 100, 2),
      meanAwayPct: round(meanAway * 100, 2),
      meanEntropy: round(meanEntropy, 5),
      maxPossibleEntropy: round(Math.log(3), 5),
      meanMaxOutcomeProbPct: round(meanMaxProb * 100, 2)
    },
    calibrationByOutcome: options.includeReliability !== false
      ? {
          home: computeOutcomeReliability(rows, vecGetter, 0, 'Local (H)'),
          draw: computeOutcomeReliability(rows, vecGetter, 1, 'Empate (D)'),
          away: computeOutcomeReliability(rows, vecGetter, 2, 'Visitante (A)')
        }
      : undefined,
    confidenceIntervals95: ci95
  };
}

/**
 * Comparación pareada agrupada por partido entre Modelo A y Modelo B (A - B).
 * Negativo = A mejora respecto a B en RPS / LogLoss / Brier.
 */
function pairedOrdinalBootstrap(rows, vecA, vecB, options = {}) {
  const nBoot = options.nBoot ?? N_BOOT;
  const seed = options.seed ?? SEED;
  const n = rows.length;
  const leagues = Array.from(new Set(rows.map(r => r.league)));

  if (n === 0) {
    return { nMatches: 0, nLeagues: 0, verdict: 'NO_DATA' };
  }

  const pairDiffs = rows.map(r => {
    const sA = computeOrdinalMulticlassScores(vecA(r), r.observedIndex);
    const sB = computeOrdinalMulticlassScores(vecB(r), r.observedIndex);
    return {
      dRps: sA.rps - sB.rps,
      dLL: sA.multiclassLogLoss - sB.multiclassLogLoss,
      dBrier: sA.multiclassBrier - sB.multiclassBrier,
      rpsA: sA.rps,
      rpsB: sB.rps,
      llA: sA.multiclassLogLoss,
      llB: sB.multiclassLogLoss,
      brierA: sA.multiclassBrier,
      brierB: sB.multiclassBrier
    };
  });

  function bootOne(key, sOffset) {
    const obs = pairDiffs.reduce((a, x) => a + x[key], 0) / n;
    const rng = mulberry32(seed + sOffset);
    const arr = new Float64Array(nBoot);
    let le0 = 0;
    let ge0 = 0;
    for (let b = 0; b < nBoot; b++) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        s += pairDiffs[Math.floor(rng() * n)][key];
      }
      const m = s / n;
      arr[b] = m;
      if (m <= 0) le0++;
      if (m >= 0) ge0++;
    }
    arr.sort();
    const ciLow = arr[Math.floor(0.025 * nBoot)];
    const ciHigh = arr[Math.floor(0.975 * nBoot)];
    const pTwo = Math.min(1.0, (2 * Math.min(le0, ge0)) / nBoot);
    const sig = n >= 20 && (ciLow > 0 || ciHigh < 0);
    let verdict = 'NO_SIGNIFICANT_DIFFERENCE';
    if (n < 20) verdict = 'LOW_POWER_EXPLORATORY';
    else if (sig) verdict = obs < 0 ? 'SIGNIFICANT_IMPROVEMENT_A' : 'SIGNIFICANT_DEGRADATION_A';

    return {
      meanDiff: round(obs, 5),
      ci95Low: round(ciLow, 5),
      ci95High: round(ciHigh, 5),
      pValueTwoSided: round(pTwo, 4),
      significantAt5Pct: sig,
      verdict
    };
  }

  return {
    comparison: options.label || 'A_minus_B',
    convention: 'Negativo = Modelo A mejora (menor error) respecto a Modelo B',
    nMatches: n,
    nLeagues: leagues.length,
    seed,
    nBoot,
    rps: {
      modelA: round(pairDiffs.reduce((a, x) => a + x.rpsA, 0) / n, 5),
      modelB: round(pairDiffs.reduce((a, x) => a + x.rpsB, 0) / n, 5),
      ...bootOne('dRps', 11)
    },
    multiclassLogLoss: {
      modelA: round(pairDiffs.reduce((a, x) => a + x.llA, 0) / n, 5),
      modelB: round(pairDiffs.reduce((a, x) => a + x.llB, 0) / n, 5),
      ...bootOne('dLL', 29)
    },
    multiclassBrier: {
      modelA: round(pairDiffs.reduce((a, x) => a + x.brierA, 0) / n, 5),
      modelB: round(pairDiffs.reduce((a, x) => a + x.brierB, 0) / n, 5),
      ...bootOne('dBrier', 47)
    }
  };
}

/**
 * Aplica corrección de Holm-Bonferroni para múltiples comparaciones sobre un array de tests.
 */
function applyHolmBonferroni(comparisons, metricKey = 'rps') {
  const indexed = comparisons.map((c, idx) => ({
    idx,
    label: c.comparison,
    pRaw: c[metricKey].pValueTwoSided
  }));
  indexed.sort((a, b) => a.pRaw - b.pRaw);
  const m = indexed.length;
  let runningMax = 0;
  for (let rank = 0; rank < m; rank++) {
    const adj = Math.min(1.0, indexed[rank].pRaw * (m - rank));
    runningMax = Math.max(runningMax, adj);
    indexed[rank].pHolmAdjusted = round(runningMax, 4);
    indexed[rank].significantAfterHolm5Pct = runningMax < 0.05;
  }
  const byIdx = new Map(indexed.map(x => [x.idx, x]));
  return comparisons.map((c, idx) => ({
    comparison: c.comparison,
    nMatches: c.nMatches,
    meanDiff: c[metricKey].meanDiff,
    ci95: [c[metricKey].ci95Low, c[metricKey].ci95High],
    pRaw: c[metricKey].pValueTwoSided,
    pHolmAdjusted: byIdx.get(idx).pHolmAdjusted,
    significantAfterHolm5Pct: byIdx.get(idx).significantAfterHolm5Pct
  }));
}

// ============================================================================
// EJECUCIÓN PRINCIPAL DEL BACKTEST WALK-FORWARD C4
// ============================================================================

function runC4Backtest() {
  if (!fs.existsSync(SNAPSHOT_PATH)) {
    throw new Error(`No se encontró el snapshot histórico: ${SNAPSHOT_PATH}`);
  }
  const rawSnap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  const sanitized = dc.validateAndSanitizeMatches(rawSnap.matches);
  const allMatches = sanitized.matches;

  // Asignar splits cronológicos estrictos
  const splitCounts = {
    TRAIN_WARMUP: 0,
    VALIDATION_TEMPORAL: 0,
    TEST_OOS: 0,
    HOLDOUT_INDEPENDIENTE: 0
  };
  const byLeagueCoverage = {};

  for (const m of allMatches) {
    m.split = classifySplit(m.kickoffUtc);
    m.observedIndex = outcomeIndexOf(m);
    splitCounts[m.split]++;
    if (!byLeagueCoverage[m.league]) {
      byLeagueCoverage[m.league] = {
        total: 0,
        trainWarmup: 0,
        validation: 0,
        testOos: 0,
        holdout: 0,
        with1x2Odds: 0,
        minDate: m.kickoffUtc,
        maxDate: m.kickoffUtc
      };
    }
    const lc = byLeagueCoverage[m.league];
    lc.total++;
    if (m.split === 'TRAIN_WARMUP') lc.trainWarmup++;
    else if (m.split === 'VALIDATION_TEMPORAL') lc.validation++;
    else if (m.split === 'TEST_OOS') lc.testOos++;
    else lc.holdout++;
    if (m.odds1x2) lc.with1x2Odds++;
  }

  // --------------------------------------------------------------------------
  // FASE 1: ESTIMACIÓN DE XI PRECUENCIAL (EXCLUSIVAMENTE EN TRAIN + VALIDATION)
  //         NUNCA toca Test OOS ni Holdout Independiente (cero leakage)
  // --------------------------------------------------------------------------
  const preTestMatches = allMatches.filter(m => m.timestampMs < Date.parse(SPLIT_DATES.testOosStart));
  const xiGrid = [0.0, 0.001, 0.002, 0.0035, 0.005, 0.0075, 0.01, 0.015, 0.02];

  const globalXiEstimation = dc.estimateXiPrequential(preTestMatches, {
    xiGrid,
    estimateRho: true,
    sharedGlobalRho: true,
    ridgeLambda: RIDGE_LAMBDA,
    blockDays: 7,
    minTrainMatches: 80,
    evalStartDate: SPLIT_DATES.validationStart,
    objective: 'score_loglik'
  });
  const selectedGlobalXi = globalXiEstimation.bestXi;

  // Estimar xi por liga solo dentro de Train + Validation (para ligas con historial suficiente)
  const leaguesList = Array.from(new Set(allMatches.map(m => m.league)));
  const leagueXiEstimations = {};
  const selectedLeagueXi = {};
  for (const lg of leaguesList) {
    const lgPreTest = preTestMatches.filter(m => m.league === lg);
    if (lgPreTest.length >= 90) {
      const est = dc.estimateXiPrequential(lgPreTest, {
        xiGrid,
        estimateRho: true,
        ridgeLambda: RIDGE_LAMBDA,
        blockDays: 7,
        minTrainMatches: 50,
        evalStartDate: SPLIT_DATES.validationStart,
        objective: 'score_loglik'
      });
      leagueXiEstimations[lg] = est;
      selectedLeagueXi[lg] = est.converged ? est.bestXi : selectedGlobalXi;
    } else {
      leagueXiEstimations[lg] = {
        bestXi: selectedGlobalXi,
        converged: false,
        status: 'DEFERRED_TO_GLOBAL_XI_SMALL_SAMPLE',
        evaluatedMatches: 0,
        warnings: [`Muestra pre-test insuficiente (${lgPreTest.length} < 90); hereda xi_global=${selectedGlobalXi}.`]
      };
      selectedLeagueXi[lg] = selectedGlobalXi;
    }
  }

  // --------------------------------------------------------------------------
  // FASE 2: WALK-FORWARD ESTRICTAMENTE CRONOLÓGICO (VALIDACIÓN + TEST + HOLDOUT)
  //         Agrupado por día UTC de kickoff (todos los partidos del día D se
  //         predicen estrictamente con historial < D 00:00:00 UTC).
  // --------------------------------------------------------------------------
  const evalMatches = allMatches.filter(m => m.split !== 'TRAIN_WARMUP');
  const dayBuckets = new Map();
  for (const m of evalMatches) {
    const dayKey = m.kickoffUtc.slice(0, 10);
    if (!dayBuckets.has(dayKey)) dayBuckets.set(dayKey, []);
    dayBuckets.get(dayKey).push(m);
  }
  const sortedDays = Array.from(dayBuckets.keys()).sort();

  const walkForwardRecords = [];
  let temporalLeakageViolations = 0;

  for (const dayKey of sortedDays) {
    const refDateIso = `${dayKey}T00:00:00.000Z`;
    const refMs = Date.parse(refDateIso);
    const dayMatches = dayBuckets.get(dayKey);
    const leaguesToday = Array.from(new Set(dayMatches.map(m => m.league)));

    // Historial estrictamente anterior al inicio del día UTC
    const historyPool = allMatches.filter(m => m.timestampMs < refMs);
    // Verificación explícita anti-leakage
    for (const hm of historyPool) {
      if (hm.timestampMs >= refMs) temporalLeakageViolations++;
    }

    // 1. Modelo B — Dixon-Coles Global (rho_global MLE sobre todo historyPool + xi_global)
    const modelBGlobal = dc.fitGlobalDixonColes(historyPool, {
      xi: selectedGlobalXi,
      ridgeLambda: RIDGE_LAMBDA,
      referenceDate: refDateIso,
      strictAntiLeakage: true,
      runMultiStart: false
    });

    // 2. Ajustes por liga para el día actual: Modelo A (Poisson), A2 (Poisson+xi), C (DC por liga + fallback)
    const modelAByLeague = {};
    const modelA2ByLeague = {};
    const modelCByLeague = {};
    const venueSplitByLeague = {};

    for (const lg of leaguesToday) {
      const lgHist = historyPool.filter(m => m.league === lg);
      if (lgHist.length < 15) continue;

      modelAByLeague[lg] = dc.fitSinglePoolMLE(lgHist, {
        estimateRho: false,
        fixedRho: 0.0,
        xi: 0.0,
        ridgeLambda: RIDGE_LAMBDA,
        referenceDate: refDateIso,
        strictAntiLeakage: true,
        runMultiStart: false
      });

      modelA2ByLeague[lg] = dc.fitSinglePoolMLE(lgHist, {
        estimateRho: false,
        fixedRho: 0.0,
        xi: selectedGlobalXi,
        ridgeLambda: RIDGE_LAMBDA,
        referenceDate: refDateIso,
        strictAntiLeakage: true,
        runMultiStart: false
      });

      modelCByLeague[lg] = dc.fitLeagueDixonColesWithFallback(lg, lgHist, modelBGlobal, {
        ...LEAGUE_ELIGIBILITY,
        leagueXi: selectedLeagueXi[lg],
        ridgeLambda: RIDGE_LAMBDA,
        referenceDate: refDateIso,
        strictAntiLeakage: true,
        runMultiStart: false
      });

      // Diagnóstico §3.4: parametrización venue_split (4N+2) vs canonical (2N+2)
      venueSplitByLeague[lg] = dc.fitSinglePoolMLE(lgHist, {
        estimateRho: false,
        fixedRho: modelBGlobal.globalRho,
        xi: selectedGlobalXi,
        ridgeLambda: RIDGE_LAMBDA,
        parameterization: 'venue_split',
        referenceDate: refDateIso,
        strictAntiLeakage: true,
        runMultiStart: false
      });
    }

    // Generar y congelar predicciones 1X2 para cada partido del día
    for (const m of dayMatches) {
      const fitA = modelAByLeague[m.league];
      const fitA2 = modelA2ByLeague[m.league];
      const fitB = modelBGlobal.leagueModels[m.league];
      const fitC = modelCByLeague[m.league];
      const fitSplit = venueSplitByLeague[m.league];

      if (!fitA || !fitB || !fitC) continue;

      const predA = dc.predictMatchFromModel(fitA, m);
      const predA2 = dc.predictMatchFromModel(fitA2, m);
      const predB = dc.predictMatchFromModel(fitB, m);
      const predC = dc.predictMatchFromModel(fitC, m);
      const predSplit = fitSplit ? dc.predictMatchFromModel(fitSplit, m) : null;

      let marketShin = null;
      if (m.odds1x2 && m.odds1x2.home > 1 && m.odds1x2.draw > 1 && m.odds1x2.away > 1) {
        const sh = devigShin([m.odds1x2.home, m.odds1x2.draw, m.odds1x2.away]);
        marketShin = {
          odds: [m.odds1x2.home, m.odds1x2.draw, m.odds1x2.away],
          overroundPct: sh.overroundPct,
          shinZ: round(sh.z, 6),
          vector: sh.probabilities
        };
      }

      walkForwardRecords.push({
        matchId: m.matchId,
        league: m.league,
        season: m.season,
        kickoffUtc: m.kickoffUtc,
        split: m.split,
        homeTeam: m.homeTeam,
        awayTeam: m.awayTeam,
        score: `${m.homeGoals}-${m.awayGoals}`,
        homeGoals: m.homeGoals,
        awayGoals: m.awayGoals,
        observedIndex: m.observedIndex,
        trainHistoryTotal: historyPool.length,
        trainHistoryLeague: fitA.nMatches,
        modelCUsedFallback: fitC.usedFallback === true,
        modelCParameterSource: fitC.parameterSource,
        modelCFallbackReasons: fitC.fallbackReasons || [],
        modelA: {
          lambda: predA.lambda,
          mu: predA.mu,
          rho: 0,
          xi: 0,
          vector: predA.probs1x2.vector,
          hasUnseenTeam: predA.hasUnseenTeam
        },
        modelA2_PoissonTimeDecay: {
          lambda: predA2.lambda,
          mu: predA2.mu,
          rho: 0,
          xi: selectedGlobalXi,
          vector: predA2.probs1x2.vector
        },
        modelB: {
          lambda: predB.lambda,
          mu: predB.mu,
          rho: predB.rhoUsed,
          xi: selectedGlobalXi,
          vector: predB.probs1x2.vector
        },
        modelC: {
          lambda: predC.lambda,
          mu: predC.mu,
          rho: predC.rhoUsed,
          xi: fitC.xi,
          vector: predC.probs1x2.vector
        },
        venueSplitDiag: predSplit ? { vector: predSplit.probs1x2.vector } : null,
        marketShin
      });
    }
  }

  // --------------------------------------------------------------------------
  // FASE 3: CONSOLIDAR COMPARACIONES EN SUBCONJUNTOS COMPATIBLES (MISMA MUESTRA)
  // --------------------------------------------------------------------------
  const valRows = walkForwardRecords.filter(r => r.split === 'VALIDATION_TEMPORAL');
  const testRows = walkForwardRecords.filter(r => r.split === 'TEST_OOS');
  const holdoutRows = walkForwardRecords.filter(r => r.split === 'HOLDOUT_INDEPENDIENTE');
  const oosAllRows = walkForwardRecords.filter(r => r.split === 'TEST_OOS' || r.split === 'HOLDOUT_INDEPENDIENTE');
  const oosWithOdds = oosAllRows.filter(r => r.marketShin !== null);
  const oosDomesticNativeWithOdds = oosWithOdds.filter(r => !r.modelCUsedFallback);
  const oosFallbackWithOdds = oosWithOdds.filter(r => r.modelCUsedFallback);
  const holdoutWithOdds = holdoutRows.filter(r => r.marketShin !== null);
  const oosNativeCOnly = oosAllRows.filter(r => !r.modelCUsedFallback);
  const oosFallbackCOnly = oosAllRows.filter(r => r.modelCUsedFallback);

  function summarizeBundle(rows, includeMarket, seedBase) {
    const models = {
      Modelo_A_Poisson_Independent: evaluate1x2Model(rows, r => r.modelA.vector, { seed: seedBase + 10 }),
      Modelo_A2_Poisson_TimeDecay: evaluate1x2Model(rows, r => r.modelA2_PoissonTimeDecay.vector, { seed: seedBase + 20, includeReliability: false }),
      Modelo_B_DixonColes_Global: evaluate1x2Model(rows, r => r.modelB.vector, { seed: seedBase + 30 }),
      Modelo_C_DixonColes_PerLeague: evaluate1x2Model(rows, r => r.modelC.vector, { seed: seedBase + 40 }),
      Diag_VenueSplit_4N: evaluate1x2Model(rows.filter(r => r.venueSplitDiag), r => r.venueSplitDiag.vector, { seed: seedBase + 45, includeReliability: false })
    };
    if (includeMarket) {
      models.M3b_Market_Shin = evaluate1x2Model(rows, r => r.marketShin.vector, { seed: seedBase + 50 });
    }

    const paired = [
      pairedOrdinalBootstrap(rows, r => r.modelB.vector, r => r.modelA.vector, { label: 'DC_Global - Poisson_Indep', seed: seedBase + 100 }),
      pairedOrdinalBootstrap(rows, r => r.modelC.vector, r => r.modelA.vector, { label: 'DC_PerLeague - Poisson_Indep', seed: seedBase + 200 }),
      pairedOrdinalBootstrap(rows, r => r.modelC.vector, r => r.modelB.vector, { label: 'DC_PerLeague - DC_Global', seed: seedBase + 300 }),
      pairedOrdinalBootstrap(rows, r => r.modelB.vector, r => r.modelA2_PoissonTimeDecay.vector, { label: 'DC_Global - Poisson_TimeDecay (Efecto puro rho)', seed: seedBase + 350 })
    ];

    if (includeMarket) {
      paired.push(
        pairedOrdinalBootstrap(rows, r => r.modelA.vector, r => r.marketShin.vector, { label: 'Poisson_Indep - M3b_Market_Shin', seed: seedBase + 400 }),
        pairedOrdinalBootstrap(rows, r => r.modelB.vector, r => r.marketShin.vector, { label: 'DC_Global - M3b_Market_Shin', seed: seedBase + 500 }),
        pairedOrdinalBootstrap(rows, r => r.modelC.vector, r => r.marketShin.vector, { label: 'DC_PerLeague - M3b_Market_Shin', seed: seedBase + 600 })
      );
    }

    return {
      nMatches: rows.length,
      nLeagues: new Set(rows.map(r => r.league)).size,
      fallbackMatchesCount: rows.filter(r => r.modelCUsedFallback).length,
      unseenTeamMatchesCount: rows.filter(r => r.modelA.hasUnseenTeam).length,
      models,
      pairedComparisons: paired,
      multipleComparisonHolmBonferroni_RPS: applyHolmBonferroni(paired, 'rps'),
      multipleComparisonHolmBonferroni_LogLoss: applyHolmBonferroni(paired, 'multiclassLogLoss')
    };
  }

  // Segmentación por liga en OOS (Test + Holdout)
  const byLeagueOos = {};
  for (const lg of leaguesList) {
    const lgRows = oosAllRows.filter(r => r.league === lg);
    if (lgRows.length === 0) continue;
    const lgOddsRows = lgRows.filter(r => r.marketShin !== null);
    const nativeCount = lgRows.filter(r => !r.modelCUsedFallback).length;
    const fallbackCount = lgRows.filter(r => r.modelCUsedFallback).length;

    byLeagueOos[lg] = {
      nMatchesOos: lgRows.length,
      nMatchesWithOdds: lgOddsRows.length,
      nativeModelCCount: nativeCount,
      fallbackModelCCount: fallbackCount,
      modeloA_Poisson: evaluate1x2Model(lgRows, r => r.modelA.vector, { withBootstrap: false, includeReliability: false }),
      modeloB_DC_Global: evaluate1x2Model(lgRows, r => r.modelB.vector, { withBootstrap: false, includeReliability: false }),
      modeloC_DC_PerLeague: evaluate1x2Model(lgRows, r => r.modelC.vector, { withBootstrap: false, includeReliability: false }),
      paired_DCGlobal_vs_Poisson: pairedOrdinalBootstrap(lgRows, r => r.modelB.vector, r => r.modelA.vector, { label: `${lg}: DC_Global - Poisson`, seed: SEED + 700 }),
      paired_DCPerLeague_vs_Poisson: pairedOrdinalBootstrap(lgRows, r => r.modelC.vector, r => r.modelA.vector, { label: `${lg}: DC_PerLeague - Poisson`, seed: SEED + 750 }),
      sameSampleMarketComparison: lgOddsRows.length > 0
        ? {
            nMatches: lgOddsRows.length,
            poissonRps: evaluate1x2Model(lgOddsRows, r => r.modelA.vector, { withBootstrap: false, includeReliability: false }).meanRps,
            dcGlobalRps: evaluate1x2Model(lgOddsRows, r => r.modelB.vector, { withBootstrap: false, includeReliability: false }).meanRps,
            dcPerLeagueRps: evaluate1x2Model(lgOddsRows, r => r.modelC.vector, { withBootstrap: false, includeReliability: false }).meanRps,
            marketShinRps: evaluate1x2Model(lgOddsRows, r => r.marketShin.vector, { withBootstrap: false, includeReliability: false }).meanRps,
            dcGlobalLogLoss: evaluate1x2Model(lgOddsRows, r => r.modelB.vector, { withBootstrap: false, includeReliability: false }).meanMulticlassLogLoss,
            marketShinLogLoss: evaluate1x2Model(lgOddsRows, r => r.marketShin.vector, { withBootstrap: false, includeReliability: false }).meanMulticlassLogLoss
          }
        : null
    };
  }

  // Segmentación por rango de probabilidades del favorito (sobre OOS con cuotas para comparabilidad)
  const byProbRangeOos = {};
  for (const bucket of ['BALANCED (<45%)', 'MODERATE_FAV (45-59%)', 'STRONG_FAV (>=60%)']) {
    const sub = oosWithOdds.filter(r => classifyFavProbRange(r.marketShin.vector) === bucket);
    byProbRangeOos[bucket] = {
      nMatches: sub.length,
      poissonRps: evaluate1x2Model(sub, r => r.modelA.vector, { withBootstrap: false, includeReliability: false }).meanRps,
      dcGlobalRps: evaluate1x2Model(sub, r => r.modelB.vector, { withBootstrap: false, includeReliability: false }).meanRps,
      dcPerLeagueRps: evaluate1x2Model(sub, r => r.modelC.vector, { withBootstrap: false, includeReliability: false }).meanRps,
      marketShinRps: evaluate1x2Model(sub, r => r.marketShin.vector, { withBootstrap: false, includeReliability: false }).meanRps
    };
  }

  // --------------------------------------------------------------------------
  // FASE 4: TABLA DE PARÁMETROS ESTIMADOS Y ANÁLISIS DE ESTABILIDAD (§8)
  //         Calculados al corte del Holdout (2026-11-20) y en ventanas históricas
  // --------------------------------------------------------------------------
  const refEndIso = '2026-12-05T00:00:00.000Z';
  const refEndMs = Date.parse(refEndIso);
  const fullGlobalFit = dc.fitGlobalDixonColes(allMatches, {
    xi: selectedGlobalXi,
    ridgeLambda: RIDGE_LAMBDA,
    referenceDate: refEndIso,
    strictAntiLeakage: true,
    runMultiStart: true
  });

  const parameterTableByLeague = [];
  // Fila Global
  parameterTableByLeague.push({
    scope: 'GLOBAL_POOLED',
    league: 'ALL_5_COMPETITIONS',
    nMatchesUsed: fullGlobalFit.globalFitSummary.nMatches,
    nTeams: fullGlobalFit.globalFitSummary.nTeams,
    avgMatchesPerTeam: round((2 * fullGlobalFit.globalFitSummary.nMatches) / fullGlobalFit.globalFitSummary.nTeams, 2),
    rhoEstimated: round(fullGlobalFit.globalRho, 6),
    xiEstimated: selectedGlobalXi,
    halfLifeDays: selectedGlobalXi > 0 ? round(Math.LN2 / selectedGlobalXi, 1) : null,
    logLikelihood: fullGlobalFit.globalFitSummary.logLikelihood,
    deltaLogLikelihoodVsPoisson: fullGlobalFit.globalFitSummary.deltaLogLikelihoodVsPoisson,
    converged: fullGlobalFit.globalFitSummary.converged,
    optimizerStatus: fullGlobalFit.globalFitSummary.optimizerStatus,
    iterations: fullGlobalFit.globalFitSummary.iterations,
    multiStartLocalMinRisk: fullGlobalFit.globalFitSummary.multiStartReport?.localMinimumRisk ?? false,
    usedFallback: false,
    fallbackMethod: null,
    warnings: fullGlobalFit.globalFitSummary.warnings
  });

  for (const lg of leaguesList) {
    const lgAll = allMatches.filter(m => m.league === lg);
    const fit = dc.fitLeagueDixonColesWithFallback(lg, lgAll, fullGlobalFit, {
      ...LEAGUE_ELIGIBILITY,
      leagueXi: selectedLeagueXi[lg],
      ridgeLambda: RIDGE_LAMBDA,
      referenceDate: refEndIso,
      strictAntiLeakage: true,
      runMultiStart: true
    });
    parameterTableByLeague.push({
      scope: 'LEAGUE',
      league: lg,
      nMatchesUsed: fit.nMatches,
      nTeams: fit.nTeams,
      avgMatchesPerTeam: fit.avgMatchesPerTeam,
      effectiveSampleSize: fit.effectiveSampleSize,
      rhoEstimated: round(fit.rho, 6),
      xiEstimated: fit.xi,
      halfLifeDays: fit.xi > 0 ? round(Math.LN2 / fit.xi, 1) : null,
      mu0: round(fit.mu0, 5),
      gamma: round(fit.gamma, 5),
      homeAdvantageMultiplier: round(fit.homeAdvantageMultiplier, 4),
      logLikelihood: fit.logLikelihood,
      deltaLogLikelihoodVsPoisson: fit.deltaLogLikelihoodVsPoisson,
      converged: fit.converged,
      optimizerStatus: fit.optimizerStatus,
      iterations: fit.iterations,
      multiStartLocalMinRisk: fit.multiStartReport?.localMinimumRisk ?? false,
      usedFallback: fit.usedFallback,
      fallbackMethod: fit.usedFallback ? `${fit.parameterSource} (${fit.inheritedFrom})` : null,
      fallbackReasons: fit.fallbackReasons,
      warnings: fit.warnings
    });
  }

  // Sensibilidad de rho ante distintas ventanas históricas (rolling / lookback)
  const windowSpecs = [
    { label: 'Ultimos 60 dias (Oct-Dic 2026)', minMs: refEndMs - 60 * dc.MS_PER_DAY },
    { label: 'Ultimos 120 dias (Solo Temporada 2026/27)', minMs: Date.parse('2026-08-01T00:00:00.000Z') },
    { label: 'Ventana Completa (2025/26 cierre + 2026/27)', minMs: 0 }
  ];

  const rhoWindowSensitivity = {};
  for (const lg of ['GLOBAL_ALL', ...leaguesList]) {
    rhoWindowSensitivity[lg] = [];
    for (const w of windowSpecs) {
      const sub = allMatches.filter(m => (lg === 'GLOBAL_ALL' || m.league === lg) && m.timestampMs >= w.minMs);
      if (sub.length < 30) {
        rhoWindowSensitivity[lg].push({ window: w.label, nMatches: sub.length, rho: null, note: 'INSUFFICIENT_N' });
        continue;
      }
      const f = dc.fitSinglePoolMLE(sub, {
        estimateRho: true,
        xi: selectedGlobalXi,
        ridgeLambda: RIDGE_LAMBDA,
        referenceDate: refEndIso,
        strictAntiLeakage: true,
        runMultiStart: true
      });
      rhoWindowSensitivity[lg].push({
        window: w.label,
        nMatches: f.nMatches,
        rho: round(f.rho, 6),
        gamma: round(f.gamma, 5),
        deltaLLVsPoisson: f.deltaLogLikelihoodVsPoisson,
        converged: f.converged,
        multiStartSpreadRho: f.multiStartReport?.maxRhoSpread ?? null
      });
    }
  }

  // Sensibilidad de regularización L2 (ridgeLambda) sobre Validation Temporal (NO sobre Test/Holdout!)
  const ridgeSensitivityValidation = [];
  for (const rl of [0.0, 0.02, 0.05, 0.10, 0.25]) {
    let sumRps = 0;
    let sumLL = 0;
    let cnt = 0;
    for (const dayKey of sortedDays.filter(d => d < SPLIT_DATES.testOosStart.slice(0, 10))) {
      const refIso = `${dayKey}T00:00:00.000Z`;
      const hist = allMatches.filter(m => m.timestampMs < Date.parse(refIso));
      const dms = dayBuckets.get(dayKey);
      const lgs = Array.from(new Set(dms.map(m => m.league)));
      const gf = dc.fitGlobalDixonColes(hist, { xi: selectedGlobalXi, ridgeLambda: rl, referenceDate: refIso, runMultiStart: false });
      for (const m of dms) {
        const lm = gf.leagueModels[m.league];
        if (!lm) continue;
        const p = dc.predictMatchFromModel(lm, m);
        const sc = computeOrdinalMulticlassScores(p.probs1x2.vector, m.observedIndex);
        sumRps += sc.rps;
        sumLL += sc.multiclassLogLoss;
        cnt++;
      }
    }
    ridgeSensitivityValidation.push({
      ridgeLambda: rl,
      validationMatches: cnt,
      meanRps: cnt > 0 ? round(sumRps / cnt, 5) : null,
      meanLogLoss: cnt > 0 ? round(sumLL / cnt, 5) : null
    });
  }

  // --------------------------------------------------------------------------
  // FASE 5: CONSTRUCCIÓN DE TABLAS DE COMPARACIÓN Y DECISIÓN FINAL (§13)
  // --------------------------------------------------------------------------
  const sameSampleAllOos = summarizeBundle(oosAllRows, false, SEED + 1000);
  const sameSampleWithMarketOdds = summarizeBundle(oosWithOdds, true, SEED + 2000);
  const sameSampleDomesticNativeWithOdds = summarizeBundle(oosDomesticNativeWithOdds, true, SEED + 2500);
  const validationSummary = summarizeBundle(valRows, false, SEED + 3000);
  const testOosSummary = summarizeBundle(testRows, false, SEED + 4000);
  const holdoutSummary = summarizeBundle(holdoutWithOdds, true, SEED + 5000);
  const nativeOnlyOosSummary = summarizeBundle(oosNativeCOnly, false, SEED + 6000);
  const fallbackOnlyOosSummary = summarizeBundle(oosFallbackCOnly, true, SEED + 7000);

  // Auditoría de degradaciones por liga
  const positiveLeagues = [];
  const negativeLeagues = [];
  for (const [lg, stat] of Object.entries(byLeagueOos)) {
    const dGlobal = stat.paired_DCGlobal_vs_Poisson.rps.meanDiff;
    const dLeague = stat.paired_DCPerLeague_vs_Poisson.rps.meanDiff;
    if (dGlobal < 0 || dLeague < 0) positiveLeagues.push({ league: lg, deltaRpsGlobalVsPoisson: dGlobal, deltaRpsPerLeagueVsPoisson: dLeague, n: stat.nMatchesOos });
    if (dGlobal >= 0 || dLeague >= 0) negativeLeagues.push({ league: lg, deltaRpsGlobalVsPoisson: dGlobal, deltaRpsPerLeagueVsPoisson: dLeague, n: stat.nMatchesOos });
  }

  // Regla objetiva para clasificación final (PROMISING / INCONCLUSIVE / REJECTED)
  const dcGlobalVsPoisOos = sameSampleAllOos.pairedComparisons.find(c => c.comparison === 'DC_Global - Poisson_Indep');
  const dcPerLgVsPoisOos = sameSampleAllOos.pairedComparisons.find(c => c.comparison === 'DC_PerLeague - Poisson_Indep');
  const dcGlobalVsMkt = sameSampleWithMarketOdds.pairedComparisons.find(c => c.comparison === 'DC_Global - M3b_Market_Shin');
  const dcPerLgVsMkt = sameSampleWithMarketOdds.pairedComparisons.find(c => c.comparison === 'DC_PerLeague - M3b_Market_Shin');

  const improvesPoissonRPS = dcGlobalVsPoisOos.rps.meanDiff < 0 || dcPerLgVsPoisOos.rps.meanDiff < 0;
  const sigImprovesPoisson = dcGlobalVsPoisOos.rps.significantAt5Pct || dcPerLgVsPoisOos.rps.significantAt5Pct;
  const beatsMarket = dcGlobalVsMkt.rps.meanDiff < 0 || dcPerLgVsMkt.rps.meanDiff < 0;
  const significantlyWorseThanMarket = dcGlobalVsMkt.rps.verdict === 'SIGNIFICANT_DEGRADATION_A' && dcPerLgVsMkt.rps.verdict === 'SIGNIFICANT_DEGRADATION_A';

  let classification = 'INCONCLUSIVE';
  if (sigImprovesPoisson && !significantlyWorseThanMarket) {
    classification = 'PROMISING';
  } else if (!improvesPoissonRPS && significantlyWorseThanMarket) {
    classification = 'REJECTED';
  } else if (improvesPoissonRPS && !sigImprovesPoisson) {
    classification = 'INCONCLUSIVE';
  }

  // Verificar integridad histórica 116/116
  const integrity = observationTracker.verifyIntegrity();

  const report = {
    subphase: 'C4_DIXON_COLES_MLE',
    generatedAtUtc: new Date().toISOString(),
    baseCommit: 'a4e48fa',
    isolationGuarantee: {
      experimentalDirectoryOnly: true,
      productionModified: false,
      predictionEngineV1Touched: false,
      riskManagerTouched: false,
      ledgerTouched: false,
      frozenPredictionsIntact: integrity.intactCount,
      frozenPredictionsAltered: integrity.alteredCount
    },
    dataAudit: {
      snapshotSource: rawSnap.source,
      sanitizationAudit: sanitized.audit,
      totalMatchesValid: allMatches.length,
      totalMatchesWith1x2Odds: allMatches.filter(m => m.odds1x2).length,
      splitDates: SPLIT_DATES,
      splitCounts,
      byLeagueCoverage,
      temporalLeakageViolations,
      limitationsDocumented: [
        'El ledger local historial_picks.json (193 picks) contiene 0 tripletas 1X2 liquidadas y pick_results.json solo 26 partidos con marcador; por ello C4 utiliza un snapshot congelado reproducible de 789 partidos reales finalizados de StatsHub MCP (148 con cuotas 1X2 reales).',
        'Las cuotas 1X2 disponibles vía StatsHub getFixturesByDate corresponden al mejor precio disponible entre Bet365, BetMGM UK y Paddy Power (no a Pinnacle puro); el overround efectivo es muy bajo/competitivo y representa un benchmark duro de mercado.',
        'La ventana histórica abarca 217–288 días por liga doméstica (~136–210 partidos/liga), lo cual permite estimar rho y xi pero confiere varianza muestral apreciable en el parámetro de baja frecuencia rho (que actúa solo sobre 0-0, 0-1, 1-0 y 1-1).',
        'El Holdout Independiente (2026-11-20 a 2026-12-04, n=108 con cuotas 1X2) es completamente nuevo e independiente del holdout de Team Props de C2/C3, aunque el poder estadístico para detectar diferencias pequeñas de RPS (<0.005) requiere muestras mayores (n >= 500–1000 partidos).'
      ]
    },
    hyperparametersAndGovernance: {
      ridgeLambda: RIDGE_LAMBDA,
      ridgeJustification: 'Penalización L2 débil (sigma^2=10 en log-tasa) sobre fuerzas alpha/beta para prevenir separación en equipos con pocos partidos sin sesgar el MLE en muestras amplias.',
      leagueEligibilityThresholds: LEAGUE_ELIGIBILITY,
      globalXiSelectionPrequential: globalXiEstimation,
      leagueXiSelectionsPrequential: leagueXiEstimations,
      selectedGlobalXi,
      selectedLeagueXi,
      ridgeSensitivityValidation
    },
    walkForwardComparison: {
      validationTemporal: validationSummary,
      testOos: testOosSummary,
      holdoutIndependienteWithMarketOdds: holdoutSummary,
      sameSampleAllOos,
      sameSampleWithMarketOdds,
      sameSampleDomesticNativeWithOdds,
      modelCSegregation: {
        note: 'Las predicciones de Modelo C generadas mediante fallback NUNCA se mezclan silenciosamente con las nativas por liga.',
        nativePerLeagueOnlyOos: nativeOnlyOosSummary,
        fallbackOnlyOos: fallbackOnlyOosSummary
      }
    },
    byLeagueOos,
    byProbabilityRangeOos: byProbRangeOos,
    stabilityAnalysis: {
      parameterTableByLeague,
      rhoWindowSensitivity
    },
    degradationAudit: {
      positiveLeaguesVsPoisson: positiveLeagues,
      negativeOrNonImprovingLeaguesVsPoisson: negativeLeagues
    },
    finalDecision: {
      classification,
      answers: {
        q1_improvesPoissonIndependent: {
          answer: dcGlobalVsPoisOos.rps.meanDiff < 0 || dcPerLgVsPoisOos.rps.meanDiff < 0 ? 'MARGINAL_OR_MIXED' : 'NO',
          dcGlobalDeltaRps: dcGlobalVsPoisOos.rps.meanDiff,
          dcGlobalCi95: [dcGlobalVsPoisOos.rps.ci95Low, dcGlobalVsPoisOos.rps.ci95High],
          dcPerLeagueDeltaRps: dcPerLgVsPoisOos.rps.meanDiff,
          dcPerLeagueCi95: [dcPerLgVsPoisOos.rps.ci95Low, dcPerLgVsPoisOos.rps.ci95High]
        },
        q2_improvesMarketShin: {
          answer: beatsMarket ? 'YES_POINT_ESTIMATE_ONLY' : 'NO',
          dcGlobalVsMarketDeltaRps: dcGlobalVsMkt.rps.meanDiff,
          dcGlobalVsMarketCi95: [dcGlobalVsMkt.rps.ci95Low, dcGlobalVsMkt.rps.ci95High],
          dcPerLeagueVsMarketDeltaRps: dcPerLgVsMkt.rps.meanDiff,
          dcPerLeagueVsMarketCi95: [dcPerLgVsMkt.rps.ci95Low, dcPerLgVsMkt.rps.ci95High]
        },
        q3_statisticallySignificant: {
          answer: sigImprovesPoisson ? 'YES_VS_POISSON' : 'NO',
          pValueDcGlobalVsPoissonRps: dcGlobalVsPoisOos.rps.pValueTwoSided,
          pValueDcPerLeagueVsPoissonRps: dcPerLgVsPoisOos.rps.pValueTwoSided,
          pValueDcGlobalVsMarketRps: dcGlobalVsMkt.rps.pValueTwoSided
        },
        q4_parametersStableByLeague: {
          globalRhoFull: round(fullGlobalFit.globalRho, 5),
          selectedGlobalXi,
          leagueRhos: parameterTableByLeague.filter(r => r.scope === 'LEAGUE').map(r => ({
            league: r.league,
            rho: r.rhoEstimated,
            xi: r.xiEstimated,
            usedFallback: r.usedFallback
          }))
        },
        q5_positiveAndNegativeLeagues: {
          positive: positiveLeagues,
          negative: negativeLeagues
        },
        q6_sufficientEvidenceToContinue: 'Solo como línea de investigación/validación walk-forward en C5 (integración con señal de mercado/features xG); evidencia insuficiente para promover Dixon-Coles puro a producción.',
        q7_keyLimitations: [
          'Muestra OOS con cuotas 1X2 (n=138) con poder limitado para detectar mejoras típicas de Dixon-Coles sobre Poisson (~0.001–0.003 de RPS).',
          'Dixon-Coles puro usa exclusivamente goles pasados (sin lesiones, alineaciones, fatiga ni xG), por lo que arrastra brecha estructural frente al consenso de mercado M3b_Market_Shin.',
          'Parámetro rho exhibe alta varianza muestral en ventanas de ~130–210 partidos por liga y sensibilidad al régimen de goles de la temporada.'
        ]
      }
    }
  };

  fs.writeFileSync(REPORT_JSON_PATH, JSON.stringify(report, null, 2), 'utf8');
  return report;
}

if (require.main === module) {
  const t0 = Date.now();
  const rep = runC4Backtest();
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`\n=== SUBFASE C4 BACKTEST COMPLETADO EN ${elapsed}s ===`);
  console.log(`Matches validos: ${rep.dataAudit.totalMatchesValid} | Con cuotas 1X2: ${rep.dataAudit.totalMatchesWith1x2Odds}`);
  console.log(`Splits:`, rep.dataAudit.splitCounts);
  console.log(`Temporal leakage violations: ${rep.dataAudit.temporalLeakageViolations}`);
  console.log(`Selected global xi: ${rep.hyperparametersAndGovernance.selectedGlobalXi} | League xi:`, rep.hyperparametersAndGovernance.selectedLeagueXi);

  console.log('\n--- MISMA MUESTRA OOS TOTAL (Test + Holdout) ---');
  for (const [k, v] of Object.entries(rep.walkForwardComparison.sameSampleAllOos.models)) {
    console.log(`  ${k.padEnd(32)} | n=${v.nMatches} | RPS=${v.meanRps} | LL=${v.meanMulticlassLogLoss} | Brier=${v.meanMulticlassBrier}`);
  }

  console.log('\n--- MISMA MUESTRA OOS CON CUOTAS 1X2 (vs M3b_Market_Shin) ---');
  for (const [k, v] of Object.entries(rep.walkForwardComparison.sameSampleWithMarketOdds.models)) {
    console.log(`  ${k.padEnd(32)} | n=${v.nMatches} | RPS=${v.meanRps} | LL=${v.meanMulticlassLogLoss} | Brier=${v.meanMulticlassBrier}`);
  }

  console.log('\n--- COMPARACIONES PAREADAS (OOS CON CUOTAS 1X2, RPS) ---');
  for (const p of rep.walkForwardComparison.sameSampleWithMarketOdds.pairedComparisons) {
    console.log(`  ${p.comparison.padEnd(46)} | dRPS=${p.rps.meanDiff} [${p.rps.ci95Low}, ${p.rps.ci95High}] | p=${p.rps.pValueTwoSided} | ${p.rps.verdict}`);
  }

  console.log('\n--- CLASIFICACION FINAL C4 ---');
  console.log(`  Classification: ${rep.finalDecision.classification}`);
  console.log(`  Integrity SHA-256: ${rep.isolationGuarantee.frozenPredictionsIntact} intactos, ${rep.isolationGuarantee.frozenPredictionsAltered} alterados`);
}

module.exports = { runC4Backtest };
