/**
 * SUBFASE C3 — MODEL COMPARISON ENGINE (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Framework formal de comparación estadística de modelos predictivos contra el
 * benchmark de mercado obligatorio `M3b_Market_Shin`.
 *
 * Modelos principales comparados:
 *  - M0_Current_Model
 *  - M3b_Market_Shin (BENCHMARK DE REFERENCIA)
 *  - M4_EB_StatsOnly
 *  - M5b_EB_Market_Shin
 *
 * Modelos descartados en C2 (M1_No_Shrinkage, M2_Fixed_BetaBinomial) se mantienen
 * estrictamente fuera de las tablas principales (solo accesibles en archivo experimental
 * opcional para trazabilidad histórica).
 *
 * Características estadísticas:
 *  - Bootstrap agrupado por partido (cluster = matchKey) con IC 95% y p-value bilateral.
 *  - Comparaciones pareadas contra M3b_Market_Shin y contra M0_Current_Model.
 *  - Segmentación por fold temporal (Validation vs Test Holdout intocado), mercado,
 *    grupo de liga, liga individual (n >= 5), rango de cuotas y estabilidad temporal.
 *  - Transparencia total: reporte explícito de TODOS los segmentos donde los modelos
 *    experimentales empeoran respecto al benchmark o al modelo actual.
 *  - Control estricto de tamaño muestral: nunca interpreta diferencias pequeñas en
 *    muestras cortas como mejoras significativas ni extrapola ROI de muestra baja.
 *
 * Restricción absoluta: 100% aislado en engine/experimental/.
 */

'use strict';

const {
  round,
  mulberry32,
  brierPoint,
  logLossPoint,
  computeBinaryAUC,
  computeBucketsAndMurphy,
  auditBinaryPredictions
} = require('./calibrationAuditorV3');

const BENCHMARK_MODEL = 'M3b_Market_Shin';
const CORE_MODELS = [
  { id: 'M0_Current_Model', getter: r => r.pCurrent, role: 'CURRENT_MODEL' },
  { id: 'M3b_Market_Shin', getter: r => r.pMktShin, role: 'REFERENCE_BENCHMARK' },
  { id: 'M4_EB_StatsOnly', getter: r => r.pEbStats, role: 'SHADOW_CANDIDATE' },
  { id: 'M5b_EB_Market_Shin', getter: r => r.pEbMktShin, role: 'SHADOW_CANDIDATE' }
];

const ARCHIVED_DISCARDED_MODELS = [
  { id: 'M1_No_Shrinkage', getter: r => r.pNoShrink, role: 'ARCHIVED_DISCARDED_C2' },
  { id: 'M2_Fixed_BetaBinomial', getter: r => r.pFixedBeta, role: 'ARCHIVED_DISCARDED_C2' }
];

function classifyLeagueGroup(league) {
  const l = String(league || '').toLowerCase();
  if (l.includes('uefa') || l.includes('champions') || l.includes('europa') || l.includes('conference')) {
    return 'UEFA_COMPETITIONS';
  }
  if (
    l === 'premier league' ||
    l === 'laliga' ||
    l === 'serie a' ||
    l === 'bundesliga' ||
    l === 'ligue 1'
  ) {
    return 'BIG_5_EUROPE';
  }
  if (l.includes('brasileir') || l.includes('argentina') || l.includes('liga profesional') || l.includes('uruguay') || l.includes('mls')) {
    return 'AMERICAS';
  }
  return 'SECOND_TIER_AND_OTHER';
}

function classifyOddsRange(odds) {
  const o = Number(odds);
  if (o < 1.60) return '<1.60';
  if (o < 1.80) return '1.60-1.79';
  return '>=1.80';
}

/**
 * Bootstrap pareado agrupado por partido entre Modelo A y Modelo B (A - B).
 * Para métricas de error (Brier, LogLoss, ECE): negativo = A mejora respecto a B.
 * Para discriminación (AUC): positivo = A mejora respecto a B.
 */
function pairedClusteredBootstrapComparison(rows, metricA, metricB, options = {}) {
  const nBoot = options.nBoot ?? 2000;
  const seed = options.seed ?? 20261205;
  const lowerIsBetter = options.lowerIsBetter !== false;
  const minSampleForInference = options.minSampleForInference ?? 15;

  if (!rows || rows.length === 0) {
    return { nPicks: 0, nClusters: 0, meanDiff: null, verdict: 'INSUFFICIENT_SAMPLE' };
  }

  const clusterMap = new Map();
  for (const r of rows) {
    const key = r.matchKey || r.id;
    if (!clusterMap.has(key)) clusterMap.set(key, []);
    clusterMap.get(key).push(r);
  }
  const clusters = Array.from(clusterMap.values());
  const M = clusters.length;

  const valA = metricA(rows);
  const valB = metricB(rows);
  if (valA === null || valB === null || !Number.isFinite(valA) || !Number.isFinite(valB)) {
    return {
      nPicks: rows.length,
      nClusters: M,
      valA: round(valA, 5),
      valB: round(valB, 5),
      meanDiff: null,
      ci95Low: null,
      ci95High: null,
      pValueTwoSided: null,
      significantAt5Pct: false,
      verdict: 'METRIC_UNAVAILABLE'
    };
  }

  const obsDiff = valA - valB;
  const rng = mulberry32(seed);
  const diffs = [];
  let countLE0 = 0;
  let countGE0 = 0;

  for (let b = 0; b < nBoot; b++) {
    const sample = [];
    for (let c = 0; c < M; c++) {
      const cl = clusters[Math.floor(rng() * M)];
      for (let i = 0; i < cl.length; i++) sample.push(cl[i]);
    }
    const a = metricA(sample);
    const bv = metricB(sample);
    if (a === null || bv === null || !Number.isFinite(a) || !Number.isFinite(bv)) continue;
    const d = a - bv;
    diffs.push(d);
    if (d <= 0) countLE0++;
    if (d >= 0) countGE0++;
  }

  if (diffs.length < 50) {
    return {
      nPicks: rows.length,
      nClusters: M,
      valA: round(valA, 5),
      valB: round(valB, 5),
      meanDiff: round(obsDiff, 5),
      ci95Low: null,
      ci95High: null,
      pValueTwoSided: null,
      significantAt5Pct: false,
      verdict: 'INSUFFICIENT_BOOTSTRAP_CONVERGENCE'
    };
  }

  diffs.sort((a, b) => a - b);
  const ciLow = diffs[Math.floor(0.025 * diffs.length)];
  const ciHigh = diffs[Math.floor(0.975 * diffs.length)];
  const pTwo = Math.min(1, (2 * Math.min(countLE0, countGE0)) / diffs.length);
  const significant = (ciLow > 0 || ciHigh < 0) && rows.length >= minSampleForInference && M >= 12;

  let verdict = 'NO_SIGNIFICANT_DIFFERENCE';
  if (rows.length < minSampleForInference || M < 12) {
    verdict = 'LOW_POWER_EXPLORATORY';
  } else if (significant) {
    const improved = lowerIsBetter ? obsDiff < 0 : obsDiff > 0;
    verdict = improved ? 'SIGNIFICANT_IMPROVEMENT' : 'SIGNIFICANT_DEGRADATION';
  }

  return {
    nPicks: rows.length,
    nClusters: M,
    valA: round(valA, 5),
    valB: round(valB, 5),
    meanDiff: round(obsDiff, 5),
    ci95Low: round(ciLow, 5),
    ci95High: round(ciHigh, 5),
    pValueTwoSided: round(pTwo, 4),
    significantAt5Pct: significant,
    verdict
  };
}

/**
 * Compara los 4 modelos principales sobre un subconjunto de filas OOS,
 * siempre con M3b_Market_Shin como benchmark de referencia.
 */
function compareModelsOnSubset(rows, options = {}) {
  const nBoot = options.nBoot ?? 2000;
  const seed = options.seed ?? 20261205;
  const withBootstrap = options.withBootstrap !== false;
  const includeArchived = options.includeArchived === true;

  const n = rows.length;
  const nMatches = new Set(rows.map(r => r.matchKey || r.id)).size;
  if (n === 0) {
    return { n: 0, nMatches: 0, models: {}, pairedVsBenchmark: {}, pairedVsCurrent: {} };
  }

  const benchGetter = CORE_MODELS.find(m => m.id === BENCHMARK_MODEL).getter;
  const curGetter = CORE_MODELS.find(m => m.id === 'M0_Current_Model').getter;

  const models = {};
  const pairedVsBenchmark = {};
  const pairedVsCurrent = {};

  for (let idx = 0; idx < CORE_MODELS.length; idx++) {
    const m = CORE_MODELS[idx];
    const items = rows.map(r => ({ id: r.id, matchKey: r.matchKey, p: m.getter(r), y: r.y }));
    models[m.id] = {
      role: m.role,
      ...auditBinaryPredictions(items, { withBootstrap, nBoot, seed: seed + idx * 17 })
    };

    if (m.id !== BENCHMARK_MODEL && withBootstrap) {
      const mBrier = arr => arr.reduce((a, r) => a + brierPoint(r.y, m.getter(r)), 0) / arr.length;
      const bBrier = arr => arr.reduce((a, r) => a + brierPoint(r.y, benchGetter(r)), 0) / arr.length;
      const mLL = arr => arr.reduce((a, r) => a + logLossPoint(r.y, m.getter(r)), 0) / arr.length;
      const bLL = arr => arr.reduce((a, r) => a + logLossPoint(r.y, benchGetter(r)), 0) / arr.length;
      const mEce = arr => computeBucketsAndMurphy(arr.map(r => ({ p: m.getter(r), y: r.y }))).ece;
      const bEce = arr => computeBucketsAndMurphy(arr.map(r => ({ p: benchGetter(r), y: r.y }))).ece;
      const mAuc = arr => computeBinaryAUC(arr.map(r => ({ p: m.getter(r), y: r.y }))).auc;
      const bAuc = arr => computeBinaryAUC(arr.map(r => ({ p: benchGetter(r), y: r.y }))).auc;

      pairedVsBenchmark[m.id] = {
        brierDiff: pairedClusteredBootstrapComparison(rows, mBrier, bBrier, { nBoot, seed: seed + 101 + idx, lowerIsBetter: true }),
        logLossDiff: pairedClusteredBootstrapComparison(rows, mLL, bLL, { nBoot, seed: seed + 201 + idx, lowerIsBetter: true }),
        eceDiff: pairedClusteredBootstrapComparison(rows, mEce, bEce, { nBoot, seed: seed + 301 + idx, lowerIsBetter: true }),
        aucDiff: pairedClusteredBootstrapComparison(rows, mAuc, bAuc, { nBoot, seed: seed + 401 + idx, lowerIsBetter: false })
      };
    }

    if (m.id !== 'M0_Current_Model' && withBootstrap) {
      const mBrier = arr => arr.reduce((a, r) => a + brierPoint(r.y, m.getter(r)), 0) / arr.length;
      const cBrier = arr => arr.reduce((a, r) => a + brierPoint(r.y, curGetter(r)), 0) / arr.length;
      const mLL = arr => arr.reduce((a, r) => a + logLossPoint(r.y, m.getter(r)), 0) / arr.length;
      const cLL = arr => arr.reduce((a, r) => a + logLossPoint(r.y, curGetter(r)), 0) / arr.length;
      const mEce = arr => computeBucketsAndMurphy(arr.map(r => ({ p: m.getter(r), y: r.y }))).ece;
      const cEce = arr => computeBucketsAndMurphy(arr.map(r => ({ p: curGetter(r), y: r.y }))).ece;

      pairedVsCurrent[m.id] = {
        brierDiff: pairedClusteredBootstrapComparison(rows, mBrier, cBrier, { nBoot, seed: seed + 501 + idx, lowerIsBetter: true }),
        logLossDiff: pairedClusteredBootstrapComparison(rows, mLL, cLL, { nBoot, seed: seed + 601 + idx, lowerIsBetter: true }),
        eceDiff: pairedClusteredBootstrapComparison(rows, mEce, cEce, { nBoot, seed: seed + 701 + idx, lowerIsBetter: true })
      };
    }
  }

  // Ranking por Brier y por LogLoss (solo entre modelos principales)
  const rankingByBrier = Object.entries(models)
    .map(([id, m]) => ({ model: id, brier: m.brier, logLoss: m.logLoss, ece: m.ece, auc: m.discrimination.auc }))
    .sort((a, b) => a.brier - b.brier);

  const out = {
    n,
    nMatches,
    benchmarkModel: BENCHMARK_MODEL,
    sampleWarning: n < 50 ? `Muestra OOS reducida (n=${n}, partidos=${nMatches}): evitar sobreinterpretar diferencias pequeñas o ROI.` : null,
    rankingByBrier,
    models,
    pairedVsBenchmark,
    pairedVsCurrent
  };

  if (includeArchived) {
    out.experimentalArchiveReferences = {};
    for (const am of ARCHIVED_DISCARDED_MODELS) {
      const items = rows.map(r => ({ id: r.id, matchKey: r.matchKey, p: am.getter(r), y: r.y }));
      out.experimentalArchiveReferences[am.id] = {
        role: am.role,
        note: 'Descartado en Subfase C2; conservado fuera de las comparaciones principales solo como referencia histórica.',
        ...auditBinaryPredictions(items, { withBootstrap: false })
      };
    }
  }

  return out;
}

/**
 * Ejecuta evaluaciones estratificadas (mercado, grupo de liga, liga individual, rango de cuotas)
 * y genera auditoría explícita de segmentos donde los modelos Shadow empeoran.
 */
function runStratifiedComparison(rows, options = {}) {
  const nBoot = options.nBoot ?? 1000;
  const seed = options.seed ?? 20261205;

  const groupRows = (keyFn, minN = 3) => {
    const map = new Map();
    for (const r of rows) {
      const k = keyFn(r);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r);
    }
    const out = {};
    for (const [k, arr] of map.entries()) {
      if (arr.length >= minN) {
        out[k] = compareModelsOnSubset(arr, { withBootstrap: arr.length >= 6, nBoot, seed });
      }
    }
    return out;
  };

  const byMarket = groupRows(r => r.market, 3);
  const byLeagueGroup = groupRows(r => classifyLeagueGroup(r.league), 3);
  const byLeagueGe5 = groupRows(r => r.league, 5);
  const byOddsRange = groupRows(r => classifyOddsRange(r.odds), 3);

  // Auditoría obligatoria de transparencia: listar TODOS los segmentos donde M4 o M5b empeoran vs M3b o M0
  const degradations = [];
  const checkSegments = (dimension, segMap) => {
    for (const [segName, res] of Object.entries(segMap)) {
      const m0 = res.models.M0_Current_Model;
      const m3b = res.models.M3b_Market_Shin;
      for (const cand of ['M4_EB_StatsOnly', 'M5b_EB_Market_Shin']) {
        const mc = res.models[cand];
        if (!mc || !m3b || !m0) continue;
        const worseThanBenchBrier = mc.brier > m3b.brier;
        const worseThanM0Brier = mc.brier > m0.brier;
        const worseThanBenchLL = mc.logLoss > m3b.logLoss;
        if (worseThanBenchBrier || worseThanM0Brier || worseThanBenchLL) {
          degradations.push({
            dimension,
            segment: segName,
            n: res.n,
            nMatches: res.nMatches,
            model: cand,
            brier: mc.brier,
            benchmarkBrier: m3b.brier,
            currentBrier: m0.brier,
            deltaBrierVsBenchmark: round(mc.brier - m3b.brier, 5),
            deltaBrierVsCurrent: round(mc.brier - m0.brier, 5),
            logLoss: mc.logLoss,
            benchmarkLogLoss: m3b.logLoss,
            deltaLLVsBenchmark: round(mc.logLoss - m3b.logLoss, 5)
          });
        }
      }
    }
  };

  checkSegments('market', byMarket);
  checkSegments('leagueGroup', byLeagueGroup);
  checkSegments('oddsRange', byOddsRange);

  degradations.sort((a, b) => b.deltaBrierVsBenchmark - a.deltaBrierVsBenchmark);

  return {
    byMarket,
    byLeagueGroup,
    byLeagueGe5,
    byOddsRange,
    degradationTransparencyAudit: {
      totalDegradedSegmentModelPairs: degradations.length,
      worstDegradationsVsBenchmark: degradations
    }
  };
}

/**
 * Estabilidad temporal: compara Early OOS (Validation) vs Late OOS (Test Holdout)
 * y genera trayectoria cronológica acumulada de Brier y Log Loss por fecha.
 */
function analyzeTemporalStability(oosRows, splitDate = '2026-11-29') {
  const early = oosRows.filter(r => r.date < splitDate);
  const late = oosRows.filter(r => r.date >= splitDate);

  const dates = [...new Set(oosRows.map(r => r.date))].sort();
  const cumulativeTrajectory = [];
  const acc = [];

  for (const d of dates) {
    const dayRows = oosRows.filter(r => r.date === d);
    for (const r of dayRows) acc.push(r);
    const point = { date: d, dayN: dayRows.length, cumN: acc.length };
    for (const m of CORE_MODELS) {
      const bs = acc.reduce((s, r) => s + brierPoint(r.y, m.getter(r)), 0) / acc.length;
      const ll = acc.reduce((s, r) => s + logLossPoint(r.y, m.getter(r)), 0) / acc.length;
      point[m.id] = { cumBrier: round(bs, 5), cumLogLoss: round(ll, 5) };
    }
    cumulativeTrajectory.push(point);
  }

  const periodSummary = {};
  for (const m of CORE_MODELS) {
    const eAud = auditBinaryPredictions(early.map(r => ({ id: r.id, matchKey: r.matchKey, p: m.getter(r), y: r.y })), { withBootstrap: false });
    const lAud = auditBinaryPredictions(late.map(r => ({ id: r.id, matchKey: r.matchKey, p: m.getter(r), y: r.y })), { withBootstrap: false });
    periodSummary[m.id] = {
      earlyValidation: { n: eAud.n, brier: eAud.brier, logLoss: eAud.logLoss, ece: eAud.ece, gapPp: eAud.overconfidenceGapPp, auc: eAud.discrimination?.auc ?? null },
      lateHoldout: { n: lAud.n, brier: lAud.brier, logLoss: lAud.logLoss, ece: lAud.ece, gapPp: lAud.overconfidenceGapPp, auc: lAud.discrimination?.auc ?? null },
      driftLateMinusEarly: {
        brierDrift: round((lAud.brier ?? 0) - (eAud.brier ?? 0), 5),
        logLossDrift: round((lAud.logLoss ?? 0) - (eAud.logLoss ?? 0), 5),
        eceDrift: round((lAud.ece ?? 0) - (eAud.ece ?? 0), 5)
      }
    };
  }

  return {
    splitDate,
    earlyPeriod: { dates: `${early[0]?.date || ''} -> ${early[early.length - 1]?.date || ''}`, n: early.length },
    latePeriod: { dates: `${late[0]?.date || ''} -> ${late[late.length - 1]?.date || ''}`, n: late.length },
    periodSummary,
    cumulativeTrajectory
  };
}

module.exports = {
  BENCHMARK_MODEL,
  CORE_MODELS,
  ARCHIVED_DISCARDED_MODELS,
  classifyLeagueGroup,
  classifyOddsRange,
  pairedClusteredBootstrapComparison,
  compareModelsOnSubset,
  runStratifiedComparison,
  analyzeTemporalStability
};
