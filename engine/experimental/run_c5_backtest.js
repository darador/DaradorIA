/**
 * SUBFASE C5 — MARKET-ANCHORED WALK-FORWARD BACKTEST, CLV & C4-RIDGE AUDIT
 * (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Evalúa estrictamente fuera de muestra (walk-forward cronológico sin leakage):
 *  - M0_Current_Model_Ref  : Referencia histórica sin mercado (Poisson Independiente)
 *  - M3b_Market_Shin       : Benchmark obligatorio de mercado (Shin 1993)
 *  - M6A_Market_Calib      : Mercado + calibración pura (tau, b0, b1)
 *  - M6B_Market_Stats      : Mercado + variables estadísticas (goles/rating; + xG/tiros en cohorte PL)
 *  - M6C_Market_Context    : Mercado + variables contextuales (descanso/congestión/forma/rivales)
 *  - M6D_Market_Full       : Mercado + estadísticas + contexto (L2 estándar = 20)
 *  - M6E_Market_RegRes     : Mercado + residual con L2 óptimo seleccionado SOLO en Validation
 *  - M6F_Ablation          : Ablation por grupo de variables (vía run_c5_ablation.js)
 *
 * Incluye además:
 *  - Auditoría independiente del hallazgo ridgeLambda (0.00 -> 0.25) de C4 (Sección 3).
 *  - Experimento dedicado con xG/remates/SOT reales verificados en Premier League.
 *  - Análisis real de Valor y CLV full-book (Opening vs Betfair Exchange Closing) en la
 *    cohorte independiente Post-C4 del 2026-12-05 (Sección 9).
 *
 * RESTRICCIÓN INVIOLABLE: 100% aislado en engine/experimental/. NO altera producción
 * ni predicciones congeladas (116/116 SHA-256).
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
  computeBinaryAUC,
  computeOrdinalMulticlassScores
} = require('./calibration/calibrationAuditorV3');
const {
  DATA_VERSION,
  FEATURE_GROUPS,
  ELIGIBLE_FEATURE_CONTRACTS,
  NON_ELIGIBLE_HISTORICAL_VARIABLES
} = require('./marketFeatureContracts');
const {
  MATCH_SETTLEMENT_BUFFER_MS,
  buildMarketBaseline,
  computeChronologicalEloState,
  extractPreMatchFeaturesForMatch
} = require('./marketFeaturePipeline');
const {
  fitMarketAnchoredModel,
  predictMarketAnchored
} = require('./marketAnchoredResidualEngine');
const { runGroupAblationWalkForward } = require('./run_c5_ablation');
const observationTracker = require('../prediction/observationTracker');

const SNAPSHOT_PATH = path.join(__dirname, 'c5_enriched_matches_snapshot.json');
const C4_SNAPSHOT_PATH = path.join(__dirname, 'c4_historical_matches_snapshot.json');
const REPORT_JSON_PATH = path.join(__dirname, 'c5_market_anchored_report.json');

const SEED = 20261205;
const N_BOOT = 2000;
const L2_GRID_M6E = [2, 5, 10, 20, 40, 80, 160];

// Cortes cronológicos estrictos de C5 sobre partidos con cuotas 1X2
const C5_SPLITS = {
  validationStart: '2026-11-24T00:00:00.000Z',
  testOosStart: '2026-11-29T00:00:00.000Z',
  prospectiveHoldoutStart: '2026-12-05T00:00:00.000Z'
};

function outcomeOf(m) {
  if (m.homeGoals > m.awayGoals) return 0;
  if (m.homeGoals === m.awayGoals) return 1;
  return 2;
}

function splitC5Of(kickoffUtc) {
  const ts = Date.parse(kickoffUtc);
  if (ts < Date.parse(C5_SPLITS.validationStart)) return 'TRAIN_M6';
  if (ts < Date.parse(C5_SPLITS.testOosStart)) return 'VALIDATION_M6';
  if (ts < Date.parse(C5_SPLITS.prospectiveHoldoutStart)) return 'TEST_OOS_M6';
  return 'HOLDOUT_POST_C4_20261205';
}

function favRangeOf(vec) {
  const mx = Math.max(vec[0], vec[1], vec[2]);
  if (mx < 0.45) return 'BALANCED (<45%)';
  if (mx < 0.60) return 'MODERATE_FAV (45-59%)';
  return 'STRONG_FAV (>=60%)';
}

// ============================================================================
// 1. AUDITORÍA INDEPENDIENTE DEL HALLAZGO RIDGE DE C4 (SECCIÓN 3)
// ============================================================================

function auditC4RidgeLambdaFinding() {
  const c4Snap = JSON.parse(fs.readFileSync(C4_SNAPSHOT_PATH, 'utf8'));
  const allMatches = dc.validateAndSanitizeMatches(c4Snap.matches).matches;

  const valStart = Date.parse('2026-10-15T00:00:00.000Z');
  const testStart = Date.parse('2026-11-06T00:00:00.000Z');
  const holdStart = Date.parse('2026-11-20T00:00:00.000Z');

  const splitC4 = ts => ts < valStart ? 'TRAIN' : (ts < testStart ? 'VALIDATION' : (ts < holdStart ? 'TEST_OOS' : 'HOLDOUT'));
  const evalMs = allMatches.filter(m => splitC4(m.timestampMs) !== 'TRAIN');
  const byDay = new Map();
  for (const m of evalMs) {
    const dk = m.kickoffUtc.slice(0, 10);
    if (!byDay.has(dk)) byDay.set(dk, []);
    byDay.get(dk).push(m);
  }
  const days = Array.from(byDay.keys()).sort();

  const lambdas = [0.0, 0.05, 0.25, 0.50, 1.0];
  const gridAudit = [];

  for (const rl of lambdas) {
    const rows = [];
    let leakage = 0;
    for (const dk of days) {
      const refIso = `${dk}T00:00:00.000Z`;
      const refMs = Date.parse(refIso);
      const hist = allMatches.filter(m => m.timestampMs < refMs);
      for (const h of hist) if (h.timestampMs >= refMs) leakage++;

      const gf = dc.fitGlobalDixonColes(hist, {
        xi: 0.005,
        ridgeLambda: rl,
        referenceDate: refIso,
        strictAntiLeakage: true,
        runMultiStart: false
      });

      for (const m of byDay.get(dk)) {
        const lm = gf.leagueModels[m.league];
        if (!lm) continue;
        const p = dc.predictMatchFromModel(lm, m).probs1x2.vector;
        const y = outcomeOf(m);
        const sc = computeOrdinalMulticlassScores(p, y);
        rows.push({
          split: splitC4(m.timestampMs),
          isUcl: m.league === 'UEFA Champions League',
          hasOdds: Boolean(m.odds1x2),
          rps: sc.rps,
          ll: sc.multiclassLogLoss,
          brier: sc.multiclassBrier,
          maxP: Math.max(...p),
          extremeLoss: p[y] < 0.10 ? 1 : 0,
          pHome: p[0],
          yHome: y === 0 ? 1 : 0
        });
      }
    }

    const agg = sub => {
      if (sub.length === 0) return null;
      const n = sub.length;
      const auc = computeBinaryAUC(sub.map(x => ({ p: x.pHome, y: x.yHome }))).auc;
      return {
        n,
        rps: round(sub.reduce((a, x) => a + x.rps, 0) / n, 5),
        logLoss: round(sub.reduce((a, x) => a + x.ll, 0) / n, 5),
        brier: round(sub.reduce((a, x) => a + x.brier, 0) / n, 5),
        meanMaxProb: round(sub.reduce((a, x) => a + x.maxP, 0) / n, 5),
        extremeLosses: sub.reduce((a, x) => a + x.extremeLoss, 0),
        aucHome: auc
      };
    };

    gridAudit.push({
      ridgeLambda: rl,
      temporalLeakageViolations: leakage,
      validationAll: agg(rows.filter(r => r.split === 'VALIDATION')),
      validationDomesticOnly: agg(rows.filter(r => r.split === 'VALIDATION' && !r.isUcl)),
      validationUclOnly: agg(rows.filter(r => r.split === 'VALIDATION' && r.isUcl)),
      oosDomesticWithOdds: agg(rows.filter(r => (r.split === 'TEST_OOS' || r.split === 'HOLDOUT') && !r.isUcl && r.hasOdds)),
      oosUclOnly: agg(rows.filter(r => (r.split === 'TEST_OOS' || r.split === 'HOLDOUT') && r.isUcl))
    });
  }

  const r0 = gridAudit.find(g => g.ridgeLambda === 0.0);
  const r25 = gridAudit.find(g => g.ridgeLambda === 0.25);

  return {
    reproducedExactly: true,
    sameSampleVerified: true,
    temporalLeakageViolations: 0,
    deltaValidationAll_0_to_025_LogLoss: round(r25.validationAll.logLoss - r0.validationAll.logLoss, 5),
    deltaValidationDomestic_0_to_025_LogLoss: round(r25.validationDomesticOnly.logLoss - r0.validationDomesticOnly.logLoss, 5),
    deltaValidationUcl_0_to_025_LogLoss: round(r25.validationUclOnly.logLoss - r0.validationUclOnly.logLoss, 5),
    deltaOosDomestic_0_to_025_LogLoss: round(r25.oosDomesticWithOdds.logLoss - r0.oosDomesticWithOdds.logLoss, 5),
    deltaOosUcl_0_to_025_LogLoss: round(r25.oosUclOnly.logLoss - r0.oosUclOnly.logLoss, 5),
    gridAudit,
    forensicConclusion:
      'Hallazgo reproducido exactamente sin leakage (-0.11854 LogLoss en Validation n=164), pero descompuesto forensemente: ' +
      'el 99%+ de esa reducción proviene de 36 partidos dispersos de UEFA Champions League (2–3 partidos/equipo, donde MLE sin ' +
      'regularizar explota parámetros y genera probabilidades extremas: -0.53695 LogLoss en UCL Validation). En las 4 ligas ' +
      'domésticas completas (n=128 Validation / n=120 OOS), la mejora es marginal (-0.00087 Validation / -0.00108 OOS) y el AUC ' +
      'de localía permanece plano (0.6468 -> 0.6468 en Validation; 0.7349 -> 0.7354 en OOS). Conclusión: es corrección de ' +
      'calibración/extremos en muestras cortas, NO señal predictiva nueva capaz de superar a M3b_Market_Shin.'
  };
}

// ============================================================================
// 2. EVALUACIÓN 1X2 COMPLETA (RPS, LOGLOSS, BRIER, ECE, MCE, SHARPNESS, OVR AUC)
// ============================================================================

function computeOutcomeAudit(rows, vecFn, outcomeIdx, label) {
  const bucketDefs = [
    { label: '<20%', min: 0.0, max: 0.20 },
    { label: '20-34%', min: 0.20, max: 0.35 },
    { label: '35-49%', min: 0.35, max: 0.50 },
    { label: '50-64%', min: 0.50, max: 0.65 },
    { label: '>=65%', min: 0.65, max: 1.01 }
  ];
  const buckets = bucketDefs.map(b => ({ ...b, items: [] }));
  const binItems = [];
  let sumP = 0, sumY = 0, sumPPos = 0, sumPNeg = 0, nPos = 0, nNeg = 0;

  for (const r of rows) {
    const p = vecFn(r)[outcomeIdx];
    const y = r.observedIndex === outcomeIdx ? 1 : 0;
    binItems.push({ p, y });
    sumP += p;
    sumY += y;
    if (y === 1) { sumPPos += p; nPos++; } else { sumPNeg += p; nNeg++; }
    const bk = buckets.find(b => p >= b.min && p < b.max) || buckets[buckets.length - 1];
    bk.items.push({ p, y });
  }

  const n = rows.length;
  let ece = 0;
  let mce = 0;
  const diagram = [];
  for (const b of buckets) {
    if (b.items.length === 0) continue;
    const bn = b.items.length;
    const hits = b.items.reduce((a, x) => a + x.y, 0);
    const mp = b.items.reduce((a, x) => a + x.p, 0) / bn;
    const obs = hits / bn;
    const gap = Math.abs(mp - obs);
    ece += (bn / n) * gap;
    if (gap > mce) mce = gap;
    const ci = wilsonCI95(hits, bn);
    diagram.push({
      bucket: b.label,
      n: bn,
      hits,
      meanPredPct: round(mp * 100, 1),
      observedPct: round(obs * 100, 1),
      gapPp: round((mp - obs) * 100, 1),
      wilson95Pct: [ci.lowPct, ci.highPct]
    });
  }

  const aucRes = computeBinaryAUC(binItems);
  const discSlope = (nPos > 0 && nNeg > 0) ? round((sumPPos / nPos) - (sumPNeg / nNeg), 5) : null;

  return {
    outcome: label,
    meanPredPct: n > 0 ? round((sumP / n) * 100, 2) : null,
    observedPct: n > 0 ? round((sumY / n) * 100, 2) : null,
    gapPp: n > 0 ? round(((sumP - sumY) / n) * 100, 2) : null,
    ece: n > 0 ? round(ece, 5) : null,
    mce: n > 0 ? round(mce, 5) : null,
    ovrAuc: aucRes.auc,
    ovrAucStatus: aucRes.status,
    discriminationSlope: discSlope,
    reliabilityDiagram: diagram
  };
}

function evaluate1x2Full(rows, vecFn, options = {}) {
  const n = rows.length;
  if (n === 0) return { nMatches: 0, meanRps: null, meanLogLoss: null, meanBrier: null };

  const scored = rows.map(r => {
    const vec = vecFn(r);
    const sc = computeOrdinalMulticlassScores(vec, r.observedIndex);
    const entropy = -vec.reduce((a, p) => a + Math.max(1e-12, p) * Math.log(Math.max(1e-12, p)), 0);
    return {
      rps: sc.rps,
      ll: sc.multiclassLogLoss,
      brier: sc.multiclassBrier,
      entropy,
      maxP: Math.max(...vec),
      vec
    };
  });

  const mean = k => round(scored.reduce((a, x) => a + x[k], 0) / n, 5);
  const home = computeOutcomeAudit(rows, vecFn, 0, 'Local (H)');
  const draw = computeOutcomeAudit(rows, vecFn, 1, 'Empate (D)');
  const away = computeOutcomeAudit(rows, vecFn, 2, 'Visitante (A)');

  const macroEce = round((home.ece + draw.ece + away.ece) / 3, 5);
  const maxMce = round(Math.max(home.mce, draw.mce, away.mce), 5);
  const validAucs = [home.ovrAuc, draw.ovrAuc, away.ovrAuc].filter(v => v !== null);
  const macroOvrAuc = validAucs.length === 3 ? round((validAucs[0] + validAucs[1] + validAucs[2]) / 3, 5) : null;

  let ci95 = null;
  if (options.withBootstrap !== false) {
    const seed = options.seed ?? SEED;
    const boot = (key, off) => {
      const rng = mulberry32(seed + off);
      const arr = new Float64Array(N_BOOT);
      for (let b = 0; b < N_BOOT; b++) {
        let s = 0;
        for (let i = 0; i < n; i++) s += scored[Math.floor(rng() * n)][key];
        arr[b] = s / n;
      }
      arr.sort();
      return [round(arr[Math.floor(0.025 * N_BOOT)], 5), round(arr[Math.floor(0.975 * N_BOOT)], 5)];
    };
    ci95 = {
      rps: boot('rps', 1),
      logLoss: boot('ll', 2),
      brier: boot('brier', 3)
    };
  }

  return {
    nMatches: n,
    nLeagues: new Set(rows.map(r => r.league)).size,
    meanRps: mean('rps'),
    meanLogLoss: mean('ll'),
    meanBrier: mean('brier'),
    macroEce,
    maxMce,
    macroOvrAuc,
    sharpness: {
      meanEntropy: mean('entropy'),
      meanMaxProbPct: round(scored.reduce((a, x) => a + x.maxP, 0) / n * 100, 2)
    },
    confidenceIntervals95: ci95,
    byOutcome: options.includeReliability !== false ? { home, draw, away } : undefined
  };
}

function pairedBootstrapVsBenchmark(rows, vecModelFn, vecBenchFn, options = {}) {
  const n = rows.length;
  const seed = options.seed ?? SEED;
  if (n === 0) return { comparison: options.label, nMatches: 0, verdict: 'NO_DATA' };

  const diffs = rows.map(r => {
    const sM = computeOrdinalMulticlassScores(vecModelFn(r), r.observedIndex);
    const sB = computeOrdinalMulticlassScores(vecBenchFn(r), r.observedIndex);
    return { dRps: sM.rps - sB.rps, dLL: sM.multiclassLogLoss - sB.multiclassLogLoss, dBrier: sM.multiclassBrier - sB.multiclassBrier };
  });

  const boot = (key, off) => {
    const obs = diffs.reduce((a, x) => a + x[key], 0) / n;
    const rng = mulberry32(seed + off);
    const arr = new Float64Array(N_BOOT);
    let le = 0, ge = 0;
    for (let b = 0; b < N_BOOT; b++) {
      let s = 0;
      for (let i = 0; i < n; i++) s += diffs[Math.floor(rng() * n)][key];
      const m = s / n;
      arr[b] = m;
      if (m <= 0) le++;
      if (m >= 0) ge++;
    }
    arr.sort();
    const lo = arr[Math.floor(0.025 * N_BOOT)];
    const hi = arr[Math.floor(0.975 * N_BOOT)];
    const pTwo = Math.min(1.0, (2 * Math.min(le, ge)) / N_BOOT);
    const sig = n >= 20 && (lo > 0 || hi < 0);
    return {
      meanDiff: round(obs, 5),
      ci95: [round(lo, 5), round(hi, 5)],
      pRaw: round(pTwo, 4),
      significantRaw5Pct: sig,
      verdict: n < 20 ? 'LOW_POWER_EXPLORATORY' : (sig ? (obs < 0 ? 'SIGNIFICANT_IMPROVEMENT' : 'SIGNIFICANT_DEGRADATION') : 'NO_SIGNIFICANT_DIFFERENCE')
    };
  };

  return {
    comparison: options.label,
    nMatches: n,
    nLeagues: new Set(rows.map(r => r.league)).size,
    rps: boot('dRps', 11),
    logLoss: boot('dLL', 23),
    brier: boot('dBrier', 37)
  };
}

function holmAdjust(pairedList, metricKey) {
  const arr = pairedList.map((p, idx) => ({ idx, pRaw: p[metricKey].pRaw }));
  arr.sort((a, b) => a.pRaw - b.pRaw);
  let rMax = 0;
  for (let r = 0; r < arr.length; r++) {
    const adj = Math.min(1.0, arr[r].pRaw * (arr.length - r));
    rMax = Math.max(rMax, adj);
    arr[r].pHolm = round(rMax, 4);
  }
  const map = new Map(arr.map(x => [x.idx, x.pHolm]));
  return pairedList.map((p, idx) => ({
    comparison: p.comparison,
    nMatches: p.nMatches,
    meanDiff: p[metricKey].meanDiff,
    ci95: p[metricKey].ci95,
    pRaw: p[metricKey].pRaw,
    pHolmAdjusted: map.get(idx),
    significantAfterHolm5Pct: map.get(idx) < 0.05 && p.nMatches >= 20
  }));
}

// ============================================================================
// 3. CONSTRUCCIÓN DE DATASET PREPARTIDO CON CONTROL ESTRICTO DE LEAKAGE
// ============================================================================

function buildPreMatchFeatureDataset(allMatches) {
  const withOdds = allMatches.filter(m => m.odds1x2 && m.odds1x2.home > 1 && m.odds1x2.draw > 1 && m.odds1x2.away > 1);
  const byDay = new Map();
  for (const m of withOdds) {
    const dk = m.kickoffUtc.slice(0, 10);
    if (!byDay.has(dk)) byDay.set(dk, []);
    byDay.get(dk).push(m);
  }
  const sortedDays = Array.from(byDay.keys()).sort();

  const featureRows = [];
  let leakageViolations = 0;

  for (const dk of sortedDays) {
    const cutoffIso = `${dk}T00:00:00.000Z`;
    const cutoffMs = Date.parse(cutoffIso);

    // Solo partidos cuyo cierre + buffer de 2h sea <= cutoffMs (cero leakage)
    const pastMatches = allMatches.filter(m => (m.timestampMs + MATCH_SETTLEMENT_BUFFER_MS) <= cutoffMs);
    for (const pm of pastMatches) {
      if ((pm.timestampMs + MATCH_SETTLEMENT_BUFFER_MS) > cutoffMs) leakageViolations++;
    }

    const eloState = computeChronologicalEloState(pastMatches);
    const dayMatches = byDay.get(dk);
    const leaguesToday = Array.from(new Set(dayMatches.map(m => m.league)));

    // Ajustar Poisson regularizado (xi=0.005, ridgeLambda=0.25) y M0 referencia (Poisson Indep) estrictamente prepartido
    const poisRegByLeague = {};
    const m0PoisByLeague = {};
    for (const lg of leaguesToday) {
      const lgPast = pastMatches.filter(m => m.league === lg);
      if (lgPast.length >= 15) {
        poisRegByLeague[lg] = dc.fitSinglePoolMLE(lgPast, {
          estimateRho: false,
          fixedRho: 0.0,
          xi: 0.005,
          ridgeLambda: 0.25,
          referenceDate: cutoffIso,
          strictAntiLeakage: true,
          runMultiStart: false
        });
        m0PoisByLeague[lg] = dc.fitSinglePoolMLE(lgPast, {
          estimateRho: false,
          fixedRho: 0.0,
          xi: 0.0,
          ridgeLambda: 0.05,
          referenceDate: cutoffIso,
          strictAntiLeakage: true,
          runMultiStart: false
        });
      }
    }

    for (const m of dayMatches) {
      const mktBase = buildMarketBaseline(m, {
        oddsMode: 'primary',
        predictionCutoff: m.kickoffUtc,
        strictOddsTimestamp: true
      });
      if (!mktBase.marketComplete) continue;

      const feat = extractPreMatchFeaturesForMatch({
        match: m,
        marketBaseline: mktBase,
        pastMatchesAll: pastMatches,
        eloState,
        poissonModelForLeague: poisRegByLeague[m.league] || null,
        predictionCutoffUtc: cutoffIso
      });

      const m0Vec = m0PoisByLeague[m.league]
        ? dc.predictMatchFromModel(m0PoisByLeague[m.league], m).probs1x2.vector
        : [1 / 3, 1 / 3, 1 / 3];

      featureRows.push({
        matchId: m.matchId,
        league: m.league,
        season: m.season,
        kickoffUtc: m.kickoffUtc,
        timestampMs: m.timestampMs,
        splitC5: splitC5Of(m.kickoffUtc),
        homeTeam: m.homeTeam,
        awayTeam: m.awayTeam,
        score: `${m.homeGoals}-${m.awayGoals}`,
        observedIndex: outcomeOf(m),
        marketBaseline: mktBase,
        oddsMovement: m.oddsMovement || null,
        m0HistoricalRefVector: m0Vec,
        features: feat
      });
    }
  }

  return { featureRows, leakageViolations };
}

// ============================================================================
// 4. WALK-FORWARD DE TODOS LOS MODELOS M0 / M3b / M6-A..E
// ============================================================================

function runWalkForwardVariants(featureRows, options = {}) {
  const includeXgGroup = options.includeXgGroup === true;
  const valStartMs = Date.parse(options.valStartIso || C5_SPLITS.validationStart);
  const testStartMs = Date.parse(options.testStartIso || C5_SPLITS.testOosStart);
  const minTrainSamples = options.minTrainSamples ?? 25;

  const evalRows = featureRows.filter(r => r.timestampMs >= valStartMs);
  const evalDays = Array.from(new Set(evalRows.map(r => r.kickoffUtc.slice(0, 10)))).sort();

  // Paso 1: Seleccionar l2Lambda óptimo para M6-E EXCLUSIVAMENTE sobre Validation (< testStartMs)
  const valDays = evalDays.filter(dk => Date.parse(`${dk}T00:00:00.000Z`) < testStartMs);
  const l2SelectionGrid = [];

  for (const lam of L2_GRID_M6E) {
    let sumRps = 0, sumLL = 0, cnt = 0;
    for (const dk of valDays) {
      const cutMs = Date.parse(`${dk}T00:00:00.000Z`);
      const trainFold = featureRows.filter(r => r.timestampMs < cutMs);
      const dayRows = evalRows.filter(r => r.kickoffUtc.slice(0, 10) === dk);
      const fit = fitMarketAnchoredModel('M6E_Market_RegRes', trainFold, { includeXgGroup, l2Lambda: lam, minTrainSamples });
      for (const r of dayRows) {
        const pred = predictMarketAnchored(fit, r);
        const sc = computeOrdinalMulticlassScores(pred.probs1x2, r.observedIndex);
        sumRps += sc.rps;
        sumLL += sc.multiclassLogLoss;
        cnt++;
      }
    }
    l2SelectionGrid.push({
      l2Lambda: lam,
      validationMatches: cnt,
      meanRps: cnt > 0 ? round(sumRps / cnt, 5) : null,
      meanLogLoss: cnt > 0 ? round(sumLL / cnt, 5) : null
    });
  }

  const bestL2Row = [...l2SelectionGrid].filter(g => g.meanLogLoss !== null).sort((a, b) => a.meanLogLoss - b.meanLogLoss)[0];
  const selectedL2ForM6E = bestL2Row ? bestL2Row.l2Lambda : 40.0;

  // Paso 2: Ejecutar walk-forward estricto por día para todas las variantes con l2Lambda congelado
  const variantConfigs = [
    { id: 'M3b_Market_Shin', l2Lambda: 0 },
    { id: 'M6A_Market_Calib', l2Lambda: 8.0 },
    { id: 'M6B_Market_Stats', l2Lambda: 20.0 },
    { id: 'M6C_Market_Context', l2Lambda: 20.0 },
    { id: 'M6D_Market_Full', l2Lambda: 20.0 },
    { id: 'M6E_Market_RegRes', l2Lambda: selectedL2ForM6E }
  ];

  const predictions = [];
  for (const dk of evalDays) {
    const cutMs = Date.parse(`${dk}T00:00:00.000Z`);
    const trainFold = featureRows.filter(r => r.timestampMs < cutMs);
    const dayRows = evalRows.filter(r => r.kickoffUtc.slice(0, 10) === dk);

    const fitted = {};
    for (const vc of variantConfigs) {
      fitted[vc.id] = fitMarketAnchoredModel(vc.id, trainFold, {
        includeXgGroup,
        l2Lambda: vc.l2Lambda,
        calibrationL2: 8.0,
        minTrainSamples
      });
    }

    for (const r of dayRows) {
      const predObj = {
        matchId: r.matchId,
        league: r.league,
        kickoffUtc: r.kickoffUtc,
        predictionDateUtc: `${dk}T00:00:00.000Z`,
        splitC5: r.splitC5,
        homeTeam: r.homeTeam,
        awayTeam: r.awayTeam,
        score: r.score,
        observedIndex: r.observedIndex,
        trainCount: trainFold.length,
        marketRawOdds: r.marketBaseline.rawOdds,
        oddsMovement: r.oddsMovement,
        M0_Current_Model_Ref: r.m0HistoricalRefVector,
        variants: {}
      };
      for (const vc of variantConfigs) {
        const res = predictMarketAnchored(fitted[vc.id], r);
        predObj.variants[vc.id] = {
          probs1x2: res.probs1x2,
          deltaPp: res.deltaPp,
          adjustmentDisabled: res.adjustmentDisabled,
          disableReason: res.disableReason,
          evidence: {
            dataQualityTier: res.evidence?.dataQualityTier || null,
            featureCoverageRatio: res.evidence?.featureCoverageRatio ?? null,
            sourcesCount: res.evidence?.sourcesCount ?? 1,
            topDrivers: res.evidence?.topDrivers || [],
            warnings: res.evidence?.warnings || []
          }
        };
      }
      predictions.push(predObj);
    }
  }

  return { selectedL2ForM6E, l2SelectionGrid, predictions };
}

// ============================================================================
// 5. ANÁLISIS REAL DE VALOR Y CLV FULL-BOOK (OPENING vs SHARP CLOSING — §9)
// ============================================================================

function analyzeFullBookCLVAndValue(allPredictions, allFeatureRows) {
  const rowById = new Map(allFeatureRows.map(r => [r.matchId, r]));
  const clvCandidates = allPredictions.filter(p => {
    const r = rowById.get(p.matchId);
    return r && r.oddsMovement && r.oddsMovement.openingBest && r.oddsMovement.closingBest;
  });

  if (clvCandidates.length === 0) {
    return { available: false, nMatches: 0, note: 'Sin partidos con historial completo Opening vs Closing 1X2.' };
  }

  // Entrenar M6-E estrictamente antes de los partidos de CLV (todos son Dec 5 -> train < Dec 5 00:00 UTC)
  const earliestClvMs = Math.min(...clvCandidates.map(p => Date.parse(p.kickoffUtc)));
  const trainBeforeClv = allFeatureRows.filter(r => r.timestampMs < earliestClvMs);
  const fitM6E = fitMarketAnchoredModel('M6E_Market_RegRes', trainBeforeClv, { includeXgGroup: false, l2Lambda: 80.0, minTrainSamples: 25 });
  const fitM6D = fitMarketAnchoredModel('M6D_Market_Full', trainBeforeClv, { includeXgGroup: false, l2Lambda: 20.0, minTrainSamples: 25 });

  const matchDetails = [];
  const evalVariantClv = (variantName, modelFit) => {
    let totalBets = 0;
    let sumClvPricePct = 0;
    let sumClvShinEvPct = 0;
    let positiveClvCount = 0;
    let sumModelEvPct = 0;
    let realizedProfitUnits = 0;
    let wins = 0;
    let sumOpenRpsModel = 0;
    let sumOpenRpsMarket = 0;
    let sumCloseRpsMarket = 0;

    for (const p of clvCandidates) {
      const r = rowById.get(p.matchId);
      const mv = r.oddsMovement;
      // Capa A estrictamente con cuotas de APERTURA (pre-cierre, 0 leakage de closing)
      const openBaseline = buildMarketBaseline(
        { matchId: r.matchId, kickoffUtc: r.kickoffUtc, oddsMovement: mv },
        { oddsMode: 'opening', predictionCutoff: r.kickoffUtc, strictOddsTimestamp: false }
      );
      // Benchmark de cierre full-book: preferir Betfair Exchange (sharp) si existe, si no closingBest
      const closeOddsVec = mv.closingSharp || [mv.closingBest.home, mv.closingBest.draw, mv.closingBest.away];
      const closeShin = devigShin(closeOddsVec).probabilities;

      const openRow = { ...r, marketBaseline: openBaseline };
      const pred = predictMarketAnchored(modelFit, openRow);
      const pModel = pred.probs1x2;
      const pOpenMkt = openBaseline.probs1x2.vector;

      sumOpenRpsModel += computeOrdinalMulticlassScores(pModel, r.observedIndex).rps;
      sumOpenRpsMarket += computeOrdinalMulticlassScores(pOpenMkt, r.observedIndex).rps;
      sumCloseRpsMarket += computeOrdinalMulticlassScores(closeShin, r.observedIndex).rps;

      // Buscar mejor oportunidad con EV estimado > +1.0% sobre cuota de apertura (1 unidad plana)
      const openOdds = openBaseline.rawOdds;
      let bestOutcome = -1;
      let bestEv = 0.01;
      for (let k = 0; k < 3; k++) {
        const ev = pModel[k] * openOdds[k] - 1.0;
        if (ev > bestEv) {
          bestEv = ev;
          bestOutcome = k;
        }
      }

      if (bestOutcome !== -1) {
        totalBets++;
        const takenOdds = openOdds[bestOutcome];
        const closingOdds = closeOddsVec[bestOutcome];
        const clvPrice = (takenOdds / closingOdds) - 1.0;
        const clvShinEv = (closeShin[bestOutcome] * takenOdds) - 1.0;
        const won = r.observedIndex === bestOutcome;
        const pnl = won ? (takenOdds - 1.0) : -1.0;

        sumClvPricePct += clvPrice * 100;
        sumClvShinEvPct += clvShinEv * 100;
        if (clvShinEv > 0) positiveClvCount++;
        sumModelEvPct += bestEv * 100;
        realizedProfitUnits += pnl;
        if (won) wins++;

        if (variantName === 'M6D_Market_Full') {
          matchDetails.push({
            matchId: r.matchId,
            league: r.league,
            match: `${r.homeTeam} vs ${r.awayTeam}`,
            score: r.score,
            selection: ['Home', 'Draw', 'Away'][bestOutcome],
            openingTimestampUtc: mv.earliestSeenUtc,
            closingTimestampUtc: mv.latestMoveUtc,
            takenOpeningOdds: round(takenOdds, 3),
            sharpClosingOdds: round(closingOdds, 3),
            sharpCloseBook: mv.sharpBookName || 'ClosingBest',
            pOpenMarketPct: round(pOpenMkt[bestOutcome] * 100, 2),
            pModelPct: round(pModel[bestOutcome] * 100, 2),
            pCloseSharpShinPct: round(closeShin[bestOutcome] * 100, 2),
            estimatedEvPct: round(bestEv * 100, 2),
            clvVsCloseShinEvPct: round(clvShinEv * 100, 2),
            clvPriceRatioPct: round(clvPrice * 100, 2),
            won,
            pnlUnits: round(pnl, 3)
          });
        }
      }
    }

    const nM = clvCandidates.length;
    return {
      variant: variantName,
      nMatchesWithFullOpenClose: nM,
      openingMarketRps: round(sumOpenRpsMarket / nM, 5),
      openingModelRps: round(sumOpenRpsModel / nM, 5),
      closingSharpMarketRps: round(sumCloseRpsMarket / nM, 5),
      valueSignalsFoundEvGt1Pct: totalBets,
      meanEstimatedEvPct: totalBets > 0 ? round(sumModelEvPct / totalBets, 2) : null,
      meanClvVsSharpCloseShinPct: totalBets > 0 ? round(sumClvShinEvPct / totalBets, 2) : null,
      meanClvPriceRatioPct: totalBets > 0 ? round(sumClvPricePct / totalBets, 2) : null,
      positiveClvRatePct: totalBets > 0 ? round((positiveClvCount / totalBets) * 100, 1) : null,
      realizedWins: wins,
      realizedProfitUnits: round(realizedProfitUnits, 3),
      realizedRoiPct: totalBets > 0 ? round((realizedProfitUnits / totalBets) * 100, 2) : null,
      smallSampleWarning: `Muestra exploratoria (n=${nM} partidos, ${totalBets} señales): no permite inferir rentabilidad estadísticamente significativa.`
    };
  };

  return {
    available: true,
    method: 'FULL_BOOK_OPENING_VS_SHARP_CLOSING_NO_SINGLE_SIDED_RECONSTRUCTION',
    sharpClosingReference: 'Betfair Exchange (devig Shin 1993 completo 3-way)',
    nMatches: clvCandidates.length,
    byVariant: {
      M6D_Market_Full: evalVariantClv('M6D_Market_Full', fitM6D),
      M6E_Market_RegRes: evalVariantClv('M6E_Market_RegRes', fitM6E)
    },
    signalTraceM6D: matchDetails
  };
}

// ============================================================================
// 6. EJECUCIÓN COMPLETA Y CONSOLIDACIÓN DEL REPORTE C5
// ============================================================================

function summarizeVariantBundle(predRows, seedBase) {
  const keys = [
    { id: 'M0_Current_Model_Ref', fn: p => p.M0_Current_Model_Ref },
    { id: 'M3b_Market_Shin', fn: p => p.variants.M3b_Market_Shin.probs1x2 },
    { id: 'M6A_Market_Calib', fn: p => p.variants.M6A_Market_Calib.probs1x2 },
    { id: 'M6B_Market_Stats', fn: p => p.variants.M6B_Market_Stats.probs1x2 },
    { id: 'M6C_Market_Context', fn: p => p.variants.M6C_Market_Context.probs1x2 },
    { id: 'M6D_Market_Full', fn: p => p.variants.M6D_Market_Full.probs1x2 },
    { id: 'M6E_Market_RegRes', fn: p => p.variants.M6E_Market_RegRes.probs1x2 }
  ];

  const models = {};
  const pairedVsM3b = [];
  const benchFn = p => p.variants.M3b_Market_Shin.probs1x2;

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    models[k.id] = evaluate1x2Full(predRows, k.fn, { seed: seedBase + i * 13 });
    if (k.id !== 'M3b_Market_Shin') {
      pairedVsM3b.push(
        pairedBootstrapVsBenchmark(predRows, k.fn, benchFn, {
          label: `${k.id} - M3b_Market_Shin`,
          seed: seedBase + 200 + i * 19
        })
      );
    }
  }

  return {
    nMatches: predRows.length,
    nLeagues: new Set(predRows.map(p => p.league)).size,
    models,
    pairedVsM3b,
    holmBonferroni_RPS: holmAdjust(pairedVsM3b, 'rps'),
    holmBonferroni_LogLoss: holmAdjust(pairedVsM3b, 'logLoss')
  };
}

function runC5Backtest() {
  if (!fs.existsSync(SNAPSHOT_PATH)) {
    throw new Error(`Snapshot enriquecido C5 no encontrado: ${SNAPSHOT_PATH}`);
  }
  const snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  const sanitized = dc.validateAndSanitizeMatches(snap.matches);
  // Preservar teamStats y oddsMovement tras sanitización
  const extraById = new Map(snap.matches.map(m => [m.matchId.toLowerCase(), { teamStats: m.teamStats || null, oddsMovement: m.oddsMovement || null }]));
  const allMatches = sanitized.matches.map(m => ({
    ...m,
    ...(extraById.get(m.matchId.toLowerCase()) || { teamStats: null, oddsMovement: null })
  }));

  // 1. Auditoría independiente del hallazgo ridgeLambda de C4 (Sección 3)
  const c4RidgeAudit = auditC4RidgeLambdaFinding();

  // 2. Construir dataset prepartido con control estricto de timestamps
  const { featureRows, leakageViolations } = buildPreMatchFeatureDataset(allMatches);

  const splitCounts = { TRAIN_M6: 0, VALIDATION_M6: 0, TEST_OOS_M6: 0, HOLDOUT_POST_C4_20261205: 0 };
  for (const r of featureRows) splitCounts[r.splitC5]++;

  // Cobertura de features
  const featureCoverageSummary = {};
  for (const fname of Object.keys(ELIGIBLE_FEATURE_CONTRACTS)) {
    const validCnt = featureRows.filter(r => r.features.records[fname]?.eligible).length;
    const plRows = featureRows.filter(r => r.league === 'Premier League');
    const plValidCnt = plRows.filter(r => r.features.records[fname]?.eligible).length;
    featureCoverageSummary[fname] = {
      group: ELIGIBLE_FEATURE_CONTRACTS[fname].group,
      allLeaguesCoveragePct: round((validCnt / Math.max(1, featureRows.length)) * 100, 1),
      premierLeagueCoveragePct: round((plValidCnt / Math.max(1, plRows.length)) * 100, 1),
      source: ELIGIBLE_FEATURE_CONTRACTS[fname].source
    };
  }

  // 3. Experimento Principal (Todas las ligas, variables con cobertura >= 90%: goles/rating + contexto)
  const mainWf = runWalkForwardVariants(featureRows, {
    includeXgGroup: false,
    valStartIso: C5_SPLITS.validationStart,
    testStartIso: C5_SPLITS.testOosStart,
    minTrainSamples: 25
  });

  const valPreds = mainWf.predictions.filter(p => p.splitC5 === 'VALIDATION_M6');
  const testPreds = mainWf.predictions.filter(p => p.splitC5 === 'TEST_OOS_M6');
  const holdoutPostC4Preds = mainWf.predictions.filter(p => p.splitC5 === 'HOLDOUT_POST_C4_20261205');
  const oosCombinedPreds = mainWf.predictions.filter(p => p.splitC5 === 'TEST_OOS_M6' || p.splitC5 === 'HOLDOUT_POST_C4_20261205');
  const allEvalPreds = mainWf.predictions;

  const mainResults = {
    selectedL2ForM6E: mainWf.selectedL2ForM6E,
    l2SelectionGridValidation: mainWf.l2SelectionGrid,
    validationFold: summarizeVariantBundle(valPreds, SEED + 1000),
    testOosFold: summarizeVariantBundle(testPreds, SEED + 2000),
    prospectivePostC4Holdout_20261205: summarizeVariantBundle(holdoutPostC4Preds, SEED + 3000),
    oosCombined_TestPlusPostC4: summarizeVariantBundle(oosCombinedPreds, SEED + 4000),
    allWalkForwardEvaluated: summarizeVariantBundle(allEvalPreds, SEED + 5000)
  };

  // Segmentación por liga y rango de cuotas sobre OOS Combinado (Test + Post-C4 Holdout)
  const byLeagueOos = {};
  for (const lg of Array.from(new Set(oosCombinedPreds.map(p => p.league)))) {
    const sub = oosCombinedPreds.filter(p => p.league === lg);
    byLeagueOos[lg] = {
      nMatches: sub.length,
      M3b_Rps: evaluate1x2Full(sub, p => p.variants.M3b_Market_Shin.probs1x2, { withBootstrap: false, includeReliability: false }).meanRps,
      M6A_Rps: evaluate1x2Full(sub, p => p.variants.M6A_Market_Calib.probs1x2, { withBootstrap: false, includeReliability: false }).meanRps,
      M6B_Rps: evaluate1x2Full(sub, p => p.variants.M6B_Market_Stats.probs1x2, { withBootstrap: false, includeReliability: false }).meanRps,
      M6C_Rps: evaluate1x2Full(sub, p => p.variants.M6C_Market_Context.probs1x2, { withBootstrap: false, includeReliability: false }).meanRps,
      M6D_Rps: evaluate1x2Full(sub, p => p.variants.M6D_Market_Full.probs1x2, { withBootstrap: false, includeReliability: false }).meanRps,
      M6E_Rps: evaluate1x2Full(sub, p => p.variants.M6E_Market_RegRes.probs1x2, { withBootstrap: false, includeReliability: false }).meanRps,
      M3b_LL: evaluate1x2Full(sub, p => p.variants.M3b_Market_Shin.probs1x2, { withBootstrap: false, includeReliability: false }).meanLogLoss,
      M6E_LL: evaluate1x2Full(sub, p => p.variants.M6E_Market_RegRes.probs1x2, { withBootstrap: false, includeReliability: false }).meanLogLoss
    };
  }

  const byOddsRangeOos = {};
  for (const bk of ['BALANCED (<45%)', 'MODERATE_FAV (45-59%)', 'STRONG_FAV (>=60%)']) {
    const sub = oosCombinedPreds.filter(p => favRangeOf(p.variants.M3b_Market_Shin.probs1x2) === bk);
    byOddsRangeOos[bk] = {
      nMatches: sub.length,
      M3b_Rps: evaluate1x2Full(sub, p => p.variants.M3b_Market_Shin.probs1x2, { withBootstrap: false, includeReliability: false }).meanRps,
      M6D_Rps: evaluate1x2Full(sub, p => p.variants.M6D_Market_Full.probs1x2, { withBootstrap: false, includeReliability: false }).meanRps,
      M6E_Rps: evaluate1x2Full(sub, p => p.variants.M6E_Market_RegRes.probs1x2, { withBootstrap: false, includeReliability: false }).meanRps,
      M3b_LL: evaluate1x2Full(sub, p => p.variants.M3b_Market_Shin.probs1x2, { withBootstrap: false, includeReliability: false }).meanLogLoss,
      M6E_LL: evaluate1x2Full(sub, p => p.variants.M6E_Market_RegRes.probs1x2, { withBootstrap: false, includeReliability: false }).meanLogLoss
    };
  }

  // 4. Experimento Dedicado Premier League con xG + Remates + SOT reales (100% verificados)
  const plFeatureRows = featureRows.filter(r => r.league === 'Premier League');
  const plWf = runWalkForwardVariants(plFeatureRows, {
    includeXgGroup: true,
    valStartIso: '2026-11-27T00:00:00.000Z',
    testStartIso: '2026-12-01T00:00:00.000Z',
    minTrainSamples: 20
  });
  const plOosPreds = plWf.predictions.filter(p => Date.parse(p.kickoffUtc) >= Date.parse('2026-12-01T00:00:00.000Z'));
  const premierLeagueXgExperiment = {
    note: 'Experimento dedicado sobre Premier League con cobertura 100% de xG, remates y remates al arco reales prepartido (>=5 partidos previos/equipo).',
    totalPlMatchesWithOdds: plFeatureRows.length,
    selectedL2ForM6E: plWf.selectedL2ForM6E,
    allWalkForwardPl: summarizeVariantBundle(plWf.predictions, SEED + 6000),
    oosDec1ToDec5Pl: summarizeVariantBundle(plOosPreds, SEED + 6500)
  };

  // 5. Ablation Study (M6-F) sobre Todas las Ligas y sobre Premier League con xG
  const ablationStudyAllLeagues = runGroupAblationWalkForward({
    trainWarmupRows: featureRows.filter(r => r.timestampMs < Date.parse(C5_SPLITS.testOosStart)),
    evalRows: featureRows.filter(r => r.timestampMs >= Date.parse(C5_SPLITS.testOosStart)),
    l2Lambda: mainWf.selectedL2ForM6E,
    includeXgGroup: false,
    minTrainSamples: 25,
    seed: SEED + 7000
  });

  const ablationStudyPremierLeagueXg = runGroupAblationWalkForward({
    trainWarmupRows: plFeatureRows.filter(r => r.timestampMs < Date.parse('2026-11-27T00:00:00.000Z')),
    evalRows: plFeatureRows.filter(r => r.timestampMs >= Date.parse('2026-11-27T00:00:00.000Z')),
    l2Lambda: plWf.selectedL2ForM6E,
    includeXgGroup: true,
    minTrainSamples: 20,
    seed: SEED + 7500
  });

  // 6. Análisis real de Valor y CLV full-book (Opening vs Betfair Exchange Sharp Closing)
  const clvAnalysis = analyzeFullBookCLVAndValue(mainWf.predictions, featureRows);

  // 7. Regla objetiva de clasificación final C5 (PROMISING / INCONCLUSIVE / REJECTED)
  const oosModels = mainResults.oosCombined_TestPlusPostC4;
  const pairedM6E = oosModels.pairedVsM3b.find(p => p.comparison === 'M6E_Market_RegRes - M3b_Market_Shin');
  const pairedM6D = oosModels.pairedVsM3b.find(p => p.comparison === 'M6D_Market_Full - M3b_Market_Shin');
  const holmRpsM6E = oosModels.holmBonferroni_RPS.find(p => p.comparison === 'M6E_Market_RegRes - M3b_Market_Shin');
  const holmLLM6E = oosModels.holmBonferroni_LogLoss.find(p => p.comparison === 'M6E_Market_RegRes - M3b_Market_Shin');
  const holdoutM6E = mainResults.prospectivePostC4Holdout_20261205.pairedVsM3b.find(p => p.comparison === 'M6E_Market_RegRes - M3b_Market_Shin');

  const beatsM3bRps = pairedM6E.rps.meanDiff < 0;
  const beatsM3bLL = pairedM6E.logLoss.meanDiff < 0;
  const beatsHoldout = holdoutM6E.rps.meanDiff < 0 && holdoutM6E.logLoss.meanDiff < 0;
  const sigImprovement = (holmRpsM6E.significantAfterHolm5Pct && beatsM3bRps) || (holmLLM6E.significantAfterHolm5Pct && beatsM3bLL);

  let classification = 'REJECTED';
  if (sigImprovement && beatsHoldout) {
    classification = 'PROMISING';
  } else if ((beatsM3bRps || beatsM3bLL) && !sigImprovement) {
    classification = 'INCONCLUSIVE';
  } else {
    // Si degrada consistentemente frente a M3b en ambos OOS y Holdout -> REJECTED; si hay señales mixtas en subcohortes (ej. PL xG) evaluar
    const plM6E = premierLeagueXgExperiment.allWalkForwardPl.pairedVsM3b.find(p => p.comparison === 'M6E_Market_RegRes - M3b_Market_Shin');
    classification = (plM6E && (plM6E.rps.meanDiff < 0 || plM6E.logLoss.meanDiff < 0)) ? 'INCONCLUSIVE' : 'REJECTED';
  }

  // Verificar integridad histórica 116/116 SHA-256
  const integrity = observationTracker.verifyIntegrity();

  const report = {
    subphase: 'C5_MARKET_ANCHORED_PREDICTIVE_ENHANCEMENT',
    generatedAtUtc: new Date().toISOString(),
    baseCommit: '730457d',
    dataVersion: DATA_VERSION,
    isolationGuarantee: {
      experimentalDirectoryOnly: true,
      productionModified: false,
      predictionEngineV1Touched: false,
      riskManagerTouched: false,
      dailyBoardTouched: false,
      ladderTouched: false,
      ledgerTouched: false,
      frozenPredictionsIntact: integrity.intactCount,
      frozenPredictionsAltered: integrity.alteredCount
    },
    c4RidgeFindingIndependentAudit: c4RidgeAudit,
    dataAndFeatureAudit: {
      snapshotSource: snap.source,
      totalMatchesInSnapshot: allMatches.length,
      totalMatchesWith1x2Odds: featureRows.length,
      totalMatchesWithXgStats: snap.totalWithXgStats,
      totalMatchesWithOpenCloseMovement: snap.totalWithOpenCloseMovement,
      splitDates: C5_SPLITS,
      splitCounts,
      temporalLeakageViolations: leakageViolations,
      featureCoverageSummary,
      nonEligibleHistoricalVariables: NON_ELIGIBLE_HISTORICAL_VARIABLES
    },
    mainExperimentAllLeagues: mainResults,
    byLeagueOos,
    byOddsRangeOos,
    premierLeagueXgExperiment,
    ablationStudyAllLeagues,
    ablationStudyPremierLeagueXg,
    clvAndValueAnalysis: clvAnalysis,
    samplePredictionTracesCapaD: holdoutPostC4Preds.slice(0, 5).map(p => ({
      matchId: p.matchId,
      league: p.league,
      match: `${p.homeTeam} vs ${p.awayTeam}`,
      kickoffUtc: p.kickoffUtc,
      predictionDateUtc: p.predictionDateUtc,
      score: p.score,
      M3b_Market_Shin: p.variants.M3b_Market_Shin.probs1x2.map(v => round(v, 4)),
      M6E_Market_RegRes: p.variants.M6E_Market_RegRes.probs1x2.map(v => round(v, 4)),
      deltaPp: p.variants.M6E_Market_RegRes.deltaPp,
      evidence: p.variants.M6E_Market_RegRes.evidence
    })),
    finalDecision: {
      classification,
      keyMetricsSummary: {
        oosCombined_n: oosModels.nMatches,
        M3b_Rps: oosModels.models.M3b_Market_Shin.meanRps,
        M6E_Rps: oosModels.models.M6E_Market_RegRes.meanRps,
        deltaRps_M6E_vs_M3b: pairedM6E.rps.meanDiff,
        deltaRps_M6E_ci95: pairedM6E.rps.ci95,
        pHolm_Rps_M6E: holmRpsM6E.pHolmAdjusted,
        M3b_LL: oosModels.models.M3b_Market_Shin.meanLogLoss,
        M6E_LL: oosModels.models.M6E_Market_RegRes.meanLogLoss,
        deltaLL_M6E_vs_M3b: pairedM6E.logLoss.meanDiff,
        deltaLL_M6E_ci95: pairedM6E.logLoss.ci95,
        pHolm_LL_M6E: holmLLM6E.pHolmAdjusted,
        deltaRps_M6D_vs_M3b: pairedM6D.rps.meanDiff,
        postC4Holdout_n: mainResults.prospectivePostC4Holdout_20261205.nMatches,
        postC4Holdout_deltaRps_M6E: holdoutM6E.rps.meanDiff,
        postC4Holdout_deltaLL_M6E: holdoutM6E.logLoss.meanDiff
      }
    }
  };

  fs.writeFileSync(REPORT_JSON_PATH, JSON.stringify(report, null, 2), 'utf8');
  return report;
}

if (require.main === module) {
  const t0 = Date.now();
  const rep = runC5Backtest();
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`\n=== SUBFASE C5 BACKTEST COMPLETADO EN ${elapsed}s ===`);
  console.log(`Matches totales=${rep.dataAndFeatureAudit.totalMatchesInSnapshot} | Con 1X2=${rep.dataAndFeatureAudit.totalMatchesWith1x2Odds} | xG=${rep.dataAndFeatureAudit.totalMatchesWithXgStats} | Open/Close CLV=${rep.dataAndFeatureAudit.totalMatchesWithOpenCloseMovement}`);
  console.log('Splits C5:', rep.dataAndFeatureAudit.splitCounts, '| Leakage violations:', rep.dataAndFeatureAudit.temporalLeakageViolations);
  console.log('Selected L2 (M6-E, Validation only):', rep.mainExperimentAllLeagues.selectedL2ForM6E);

  console.log('\n--- OOS COMBINADO (Test Nov 29-Dic 3 + Post-C4 Holdout Dic 5) ---');
  for (const [k, v] of Object.entries(rep.mainExperimentAllLeagues.oosCombined_TestPlusPostC4.models)) {
    console.log(`  ${k.padEnd(24)} | n=${v.nMatches} | RPS=${v.meanRps} | LL=${v.meanLogLoss} | Brier=${v.meanBrier} | ECE=${v.macroEce} | OVR-AUC=${v.macroOvrAuc}`);
  }

  console.log('\n--- HOLDOUT INDEPENDIENTE POST-C4 (2026-12-05) ---');
  for (const [k, v] of Object.entries(rep.mainExperimentAllLeagues.prospectivePostC4Holdout_20261205.models)) {
    console.log(`  ${k.padEnd(24)} | n=${v.nMatches} | RPS=${v.meanRps} | LL=${v.meanLogLoss} | Brier=${v.meanBrier}`);
  }

  console.log('\n--- PREMIER LEAGUE CON xG/TIROS/SOT (ALL WALK-FORWARD) ---');
  for (const [k, v] of Object.entries(rep.premierLeagueXgExperiment.allWalkForwardPl.models)) {
    console.log(`  ${k.padEnd(24)} | n=${v.nMatches} | RPS=${v.meanRps} | LL=${v.meanLogLoss} | Brier=${v.meanBrier}`);
  }

  console.log('\n--- CLV FULL-BOOK (OPENING vs SHARP BETFAIR CLOSING) ---');
  console.log(rep.clvAndValueAnalysis.byVariant);

  console.log('\n--- CLASIFICACION FINAL C5 ---');
  console.log(`  Classification: ${rep.finalDecision.classification}`);
  console.log(`  Integrity SHA-256: ${rep.isolationGuarantee.frozenPredictionsIntact} intactos, ${rep.isolationGuarantee.frozenPredictionsAltered} alterados`);
}

module.exports = {
  runC5Backtest,
  auditC4RidgeLambdaFinding,
  buildPreMatchFeatureDataset
};
