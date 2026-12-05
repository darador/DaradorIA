/**
 * SUBFASE C3 — CALIBRATION AUDITOR V3 (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Sistema integral de auditoría probabilística para evaluación y diagnóstico de modelos:
 *
 * 1. Mercados Binarios (y in {0, 1}, p in (0, 1)):
 *    - Brier Score + Descomposición de Murphy (1973): BS = REL - RES + UNC
 *    - Log Loss (Cross-Entropy estrictamente propia)
 *    - Expected Calibration Error (ECE) y Maximum Calibration Error (MCE + MCE_{n>=3})
 *    - Reliability Diagrams y Calibración por Buckets con IC 95% Wilson
 *    - Sharpness (Varianza de p, Desvío, Distancia media a 0.5, Entropía media de Shannon)
 *    - Discriminación: ROC AUC exacto (Mann-Whitney U con empates) + guarda de variabilidad,
 *      más Discrimination Slope (E[p|y=1] - E[p|y=0])
 *    - Intervalos de confianza 95% mediante Bootstrap Agrupado por Partido (match-clustered)
 *
 * 2. Mercados Ordinales (K >= 3 resultados ordenados, ej. 1X2 = [Local, Empate, Visitante]):
 *    - Ranked Probability Score (RPS — Epstein 1969; Constantinou & Fenton 2012):
 *        RPS(p, e) = (1 / (K - 1)) * sum_{r=1}^{K-1} (CDF_p(r) - CDF_e(r))^2
 *    - Multiclass Brier Score y Multiclass Log Loss (para contraste con RPS)
 *    - GUARDA ESTRICTA: computeOrdinalRPS rechaza K < 3 para impedir el uso indebido de
 *      RPS en mercados binarios como sustituto de Brier o Log Loss.
 *
 * Referencias:
 *  - Brier, G. W. (1950). Monthly Weather Review, 78(1), 1-3.
 *  - Murphy, A. H. (1973). Journal of Applied Meteorology, 12(4), 595-600.
 *  - Gneiting, T. & Raftery, A. E. (2007). JASA, 102(477), 359-378.
 *  - Gneiting, T., Balabdaoui, F., & Raftery, A. E. (2007). JRSS-B, 69(2), 243-268.
 *  - Constantinou, A. C. & Fenton, N. E. (2012). JQAS, 8(1), 1-14.
 *
 * Restricción absoluta: 100% aislado en engine/experimental/. NO altera PredictionEngine V1,
 * RiskManager, aprobaciones ni ledger histórico.
 */

'use strict';

const EPS = 1e-6;
const DEFAULT_BUCKETS = [
  { label: '<50%', min: 0.0, max: 0.50 },
  { label: '50-59%', min: 0.50, max: 0.60 },
  { label: '60-69%', min: 0.60, max: 0.70 },
  { label: '70-79%', min: 0.70, max: 0.80 },
  { label: '80-89%', min: 0.80, max: 0.90 },
  { label: '>=90%', min: 0.90, max: 1.01 }
];

function round(val, digits = 5) {
  if (!Number.isFinite(val)) return null;
  const f = Math.pow(10, digits);
  return Math.round(val * f) / f;
}

function clampProb(p) {
  return Math.min(1 - EPS, Math.max(EPS, Number(p)));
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

// =========================================================================
// 1. MÉTRICAS FUNDAMENTALES (BINARIAS)
// =========================================================================

function brierPoint(y, p) {
  const pc = clampProb(p);
  return (pc - y) * (pc - y);
}

function logLossPoint(y, p) {
  const pc = clampProb(p);
  return -(y * Math.log(pc) + (1 - y) * Math.log(1 - pc));
}

function binaryEntropy(p) {
  const pc = clampProb(p);
  return -(pc * Math.log(pc) + (1 - pc) * Math.log(1 - pc));
}

/**
 * ROC AUC exacto vía estadístico de Mann-Whitney U (con manejo exacto de empates).
 * Incluye guarda metodológica: solo reporta AUC numérico cuando existen >= minClassCount
 * positivos, >= minClassCount negativos y >= minUniqueProbs probabilidades distintas.
 */
function computeBinaryAUC(items, options = {}) {
  const minClassCount = options.minClassCount ?? 3;
  const minUniqueProbs = options.minUniqueProbs ?? 3;
  const pos = [];
  const neg = [];
  const uniqueRounded = new Set();

  for (const it of items) {
    const p = clampProb(it.p);
    uniqueRounded.add(p.toFixed(4));
    if (it.y === 1) pos.push(p);
    else neg.push(p);
  }

  if (pos.length < minClassCount || neg.length < minClassCount) {
    return {
      auc: null,
      status: 'INSUFFICIENT_CLASS_COUNT',
      nPos: pos.length,
      nNeg: neg.length,
      uniqueProbCount: uniqueRounded.size
    };
  }

  if (uniqueRounded.size < minUniqueProbs) {
    return {
      auc: null,
      status: 'INSUFFICIENT_PROBABILITY_VARIABILITY',
      nPos: pos.length,
      nNeg: neg.length,
      uniqueProbCount: uniqueRounded.size
    };
  }

  let concordant = 0;
  let ties = 0;
  for (let i = 0; i < pos.length; i++) {
    for (let j = 0; j < neg.length; j++) {
      if (pos[i] > neg[j]) concordant += 1;
      else if (Math.abs(pos[i] - neg[j]) <= 1e-12) ties += 1;
    }
  }

  const auc = (concordant + 0.5 * ties) / (pos.length * neg.length);
  return {
    auc: round(auc, 5),
    status: 'OK',
    nPos: pos.length,
    nNeg: neg.length,
    uniqueProbCount: uniqueRounded.size
  };
}

/**
 * Sharpness (Gneiting et al. 2007): mide qué tan concentradas/decisivas son las
 * probabilidades predichas (independiente de los resultados observados).
 */
function computeSharpness(items) {
  const n = items.length;
  if (n === 0) {
    return { variance: null, stdDev: null, meanDistFromHalf: null, meanEntropy: null, minProb: null, maxProb: null, range: null };
  }
  const probs = items.map(it => clampProb(it.p));
  const meanP = probs.reduce((a, b) => a + b, 0) / n;
  const variance = probs.reduce((acc, p) => acc + (p - meanP) * (p - meanP), 0) / n;
  const meanDistFromHalf = probs.reduce((acc, p) => acc + Math.abs(p - 0.5), 0) / n;
  const meanEntropy = probs.reduce((acc, p) => acc + binaryEntropy(p), 0) / n;
  const minProb = Math.min(...probs);
  const maxProb = Math.max(...probs);

  return {
    variance: round(variance, 6),
    stdDev: round(Math.sqrt(variance), 5),
    meanDistFromHalf: round(meanDistFromHalf, 5),
    meanEntropy: round(meanEntropy, 5),
    minProb: round(minProb, 4),
    maxProb: round(maxProb, 4),
    range: round(maxProb - minProb, 4)
  };
}

/**
 * Calibración por buckets, ECE, MCE, Reliability Diagram y Descomposición de Murphy (1973).
 */
function computeBucketsAndMurphy(items, bucketDefs = DEFAULT_BUCKETS) {
  const n = items.length;
  if (n === 0) {
    return {
      ece: null,
      mce: null,
      mceMinN3: null,
      murphyDecomposition: null,
      reliabilityDiagram: []
    };
  }

  const obsBar = items.reduce((a, it) => a + it.y, 0) / n;
  const uncertainty = obsBar * (1 - obsBar);

  const buckets = bucketDefs.map(b => ({ ...b, items: [] }));
  for (const it of items) {
    const p = clampProb(it.p);
    const bk = buckets.find(b => p >= b.min && p < b.max) || buckets[buckets.length - 1];
    bk.items.push({ p, y: it.y });
  }

  let ece = 0;
  let mce = 0;
  let mceMinN3 = null;
  let reliability = 0;
  let resolution = 0;
  const diagram = [];

  for (const b of buckets) {
    if (b.items.length === 0) continue;
    const bn = b.items.length;
    const wins = b.items.reduce((a, x) => a + x.y, 0);
    const meanP = b.items.reduce((a, x) => a + x.p, 0) / bn;
    const obsRate = wins / bn;
    const absGap = Math.abs(meanP - obsRate);

    ece += (bn / n) * absGap;
    if (absGap > mce) mce = absGap;
    if (bn >= 3 && (mceMinN3 === null || absGap > mceMinN3)) mceMinN3 = absGap;

    reliability += (bn / n) * Math.pow(meanP - obsRate, 2);
    resolution += (bn / n) * Math.pow(obsRate - obsBar, 2);

    const ci = wilsonCI95(wins, bn);
    diagram.push({
      bucket: b.label,
      n: bn,
      wins,
      meanPredPct: round(meanP * 100, 1),
      observedWinPct: round(obsRate * 100, 1),
      gapPct: round((meanP - obsRate) * 100, 1),
      absGapPct: round(absGap * 100, 1),
      wilson95Pct: [ci.lowPct, ci.highPct],
      wellCalibratedWithinCI: (meanP * 100) >= ci.lowPct && (meanP * 100) <= ci.highPct
    });
  }

  const brierBucketed = reliability - resolution + uncertainty;

  return {
    ece: round(ece, 5),
    mce: round(mce, 5),
    mceMinN3: mceMinN3 !== null ? round(mceMinN3, 5) : null,
    murphyDecomposition: {
      reliability: round(reliability, 5),
      resolution: round(resolution, 5),
      uncertainty: round(uncertainty, 5),
      brierBucketedCheck: round(brierBucketed, 5)
    },
    reliabilityDiagram: diagram
  };
}

/**
 * Bootstrap agrupado por partido para IC 95% de una métrica escalar sobre items binarios.
 */
function clusteredBootstrapMetricCI(items, metricFn, options = {}) {
  const nBoot = options.nBoot ?? 2000;
  const seed = options.seed ?? 20261205;
  if (!items || items.length === 0) {
    return { estimate: null, ci95Low: null, ci95High: null, nPicks: 0, nClusters: 0 };
  }

  const clusterMap = new Map();
  for (const it of items) {
    const key = it.matchKey || it.id || String(Math.random());
    if (!clusterMap.has(key)) clusterMap.set(key, []);
    clusterMap.get(key).push(it);
  }
  const clusters = Array.from(clusterMap.values());
  const M = clusters.length;
  const obs = metricFn(items);
  if (obs === null || !Number.isFinite(obs)) {
    return { estimate: null, ci95Low: null, ci95High: null, nPicks: items.length, nClusters: M };
  }

  const rng = mulberry32(seed);
  const vals = [];
  for (let b = 0; b < nBoot; b++) {
    const sample = [];
    for (let c = 0; c < M; c++) {
      const cl = clusters[Math.floor(rng() * M)];
      for (let i = 0; i < cl.length; i++) sample.push(cl[i]);
    }
    const v = metricFn(sample);
    if (v !== null && Number.isFinite(v)) vals.push(v);
  }

  if (vals.length < 20) {
    return { estimate: round(obs, 5), ci95Low: null, ci95High: null, nPicks: items.length, nClusters: M };
  }
  vals.sort((a, b) => a - b);
  return {
    estimate: round(obs, 5),
    ci95Low: round(vals[Math.floor(0.025 * vals.length)], 5),
    ci95High: round(vals[Math.floor(0.975 * vals.length)], 5),
    nPicks: items.length,
    nClusters: M
  };
}

/**
 * Auditoría binaria completa sobre un conjunto de predicciones `{ p, y, matchKey, ... }`.
 * NUNCA calcula RPS para mercados binarios.
 */
function auditBinaryPredictions(items, options = {}) {
  const n = Array.isArray(items) ? items.length : 0;
  const withBootstrap = options.withBootstrap !== false;
  const nBoot = options.nBoot ?? 2000;
  const seed = options.seed ?? 20261205;

  if (n === 0) {
    return {
      marketType: 'BINARY',
      rpsApplicable: false,
      rpsNote: 'RPS no aplicable a mercados binarios; se evalúan Brier Score y Log Loss.',
      n: 0,
      nMatches: 0
    };
  }

  const clusters = new Set(items.map(it => it.matchKey || it.id)).size;
  let wins = 0;
  let sumP = 0;
  let sumBrier = 0;
  let sumLL = 0;
  let sumPPos = 0;
  let sumPNeg = 0;
  let extremeLosses = 0;

  for (const it of items) {
    const p = clampProb(it.p);
    const y = it.y === 1 ? 1 : 0;
    wins += y;
    sumP += p;
    sumBrier += brierPoint(y, p);
    sumLL += logLossPoint(y, p);
    if (y === 1) sumPPos += p;
    else {
      sumPNeg += p;
      if (p >= 0.75) extremeLosses++;
    }
  }

  const obsWR = wins / n;
  const meanP = sumP / n;
  const meanPPos = wins > 0 ? sumPPos / wins : null;
  const meanPNeg = (n - wins) > 0 ? sumPNeg / (n - wins) : null;
  const discriminationSlope = (meanPPos !== null && meanPNeg !== null) ? round(meanPPos - meanPNeg, 5) : null;

  const brierVal = sumBrier / n;
  const llVal = sumLL / n;
  const bucketStats = computeBucketsAndMurphy(items, options.buckets || DEFAULT_BUCKETS);
  const sharpness = computeSharpness(items);
  const aucResult = computeBinaryAUC(items);

  let confidenceIntervals95 = null;
  if (withBootstrap) {
    confidenceIntervals95 = {
      method: 'match_clustered_bootstrap',
      nBoot,
      brier: clusteredBootstrapMetricCI(items, arr => arr.reduce((a, x) => a + brierPoint(x.y, x.p), 0) / arr.length, { nBoot, seed: seed + 1 }),
      logLoss: clusteredBootstrapMetricCI(items, arr => arr.reduce((a, x) => a + logLossPoint(x.y, x.p), 0) / arr.length, { nBoot, seed: seed + 2 }),
      ece: clusteredBootstrapMetricCI(items, arr => computeBucketsAndMurphy(arr, options.buckets || DEFAULT_BUCKETS).ece, { nBoot, seed: seed + 3 }),
      auc: aucResult.status === 'OK'
        ? clusteredBootstrapMetricCI(items, arr => computeBinaryAUC(arr).auc, { nBoot, seed: seed + 4 })
        : { estimate: null, ci95Low: null, ci95High: null, status: aucResult.status }
    };
  }

  return {
    marketType: 'BINARY',
    rpsApplicable: false,
    rpsNote: 'RPS excluido por diseño en mercados binarios (usar Brier Score y Log Loss).',
    n,
    nMatches: clusters,
    sampleReliabilityTier: n >= 50 && clusters >= 40 ? 'MODERATE' : (n >= 15 && clusters >= 12 ? 'SMALL_CAUTIOUS' : 'LOW_POWER_EXPLORATORY'),
    wins,
    losses: n - wins,
    observedWinRatePct: round(obsWR * 100, 2),
    meanPredProbPct: round(meanP * 100, 2),
    overconfidenceGapPp: round((meanP - obsWR) * 100, 2),
    brier: round(brierVal, 5),
    logLoss: round(llVal, 5),
    ece: bucketStats.ece,
    mce: bucketStats.mce,
    mceMinN3: bucketStats.mceMinN3,
    extremeLossPenalties: extremeLosses,
    sharpness,
    discrimination: {
      auc: aucResult.auc,
      aucStatus: aucResult.status,
      uniqueProbCount: aucResult.uniqueProbCount,
      discriminationSlope,
      brierResolution: bucketStats.murphyDecomposition.resolution
    },
    murphyDecomposition: bucketStats.murphyDecomposition,
    reliabilityDiagram: bucketStats.reliabilityDiagram,
    confidenceIntervals95
  };
}

// =========================================================================
// 2. MÉTRICAS PARA MERCADOS ORDINALES (K >= 3) — RANKED PROBABILITY SCORE
// =========================================================================

/**
 * Ranked Probability Score (Epstein 1969; Constantinou & Fenton 2012) para un evento
 * con K >= 3 resultados ordenados (ej. 1X2 = [Home, Draw, Away] o bandas ordenadas de goles).
 *
 *   RPS(p, y) = (1 / (K - 1)) * sum_{r=0}^{K-2} (CDF_p(r) - CDF_e(r))^2
 *
 * GUARDA ESTRICTA: rechaza K < 3 para evitar aplicar RPS a mercados binarios.
 */
function computeOrdinalRPS(probsVector, observedIndex) {
  if (!Array.isArray(probsVector) || probsVector.length < 3) {
    throw new RangeError(
      `computeOrdinalRPS requiere K >= 3 resultados ordenados (recibido K=${Array.isArray(probsVector) ? probsVector.length : 0}). ` +
      'No utilizar RPS en mercados binarios; usar Brier Score y Log Loss.'
    );
  }
  const K = probsVector.length;
  if (!Number.isInteger(observedIndex) || observedIndex < 0 || observedIndex >= K) {
    throw new RangeError(`observedIndex inválido (${observedIndex}) para K=${K}.`);
  }

  const probs = probsVector.map(Number);
  const sum = probs.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(sum) || Math.abs(sum - 1.0) > 1e-3 || probs.some(p => !Number.isFinite(p) || p < -1e-9 || p > 1 + 1e-9)) {
    throw new RangeError(`Vector de probabilidades ordinales inválido (suma=${sum}).`);
  }
  const norm = probs.map(p => Math.max(0, p) / sum);

  let cdfP = 0;
  let cdfE = 0;
  let sqDiffSum = 0;
  for (let r = 0; r < K - 1; r++) {
    cdfP += norm[r];
    if (r === observedIndex) cdfE = 1;
    sqDiffSum += (cdfP - cdfE) * (cdfP - cdfE);
  }

  return sqDiffSum / (K - 1);
}

/**
 * Multiclass Brier Score y Multiclass Log Loss para mercados de K >= 3 resultados
 * (para contrastar con RPS en mercados ordinales como 1X2).
 */
function computeOrdinalMulticlassScores(probsVector, observedIndex) {
  const rps = computeOrdinalRPS(probsVector, observedIndex);
  const K = probsVector.length;
  const sum = probsVector.reduce((a, b) => a + Number(b), 0);
  const norm = probsVector.map(p => Math.max(0, Number(p)) / sum);

  let brierSum = 0;
  for (let j = 0; j < K; j++) {
    const e = j === observedIndex ? 1 : 0;
    brierSum += (norm[j] - e) * (norm[j] - e);
  }
  const pObs = clampProb(norm[observedIndex]);
  return {
    rps,
    multiclassBrier: brierSum / K,
    multiclassLogLoss: -Math.log(pObs)
  };
}

/**
 * Evalúa un conjunto de predicciones ordinales `{ probs: number[], observedIndex: number, matchKey? }`.
 */
function auditOrdinalPredictions(items, options = {}) {
  const n = Array.isArray(items) ? items.length : 0;
  const nBoot = options.nBoot ?? 2000;
  const seed = options.seed ?? 20261205;
  if (n === 0) {
    return { marketType: 'ORDINAL', rpsApplicable: true, n: 0, meanRps: null };
  }

  const K = items[0].probs.length;
  const scored = items.map(it => ({
    ...it,
    ...computeOrdinalMulticlassScores(it.probs, it.observedIndex)
  }));

  const meanRps = scored.reduce((a, x) => a + x.rps, 0) / n;
  const meanBrier = scored.reduce((a, x) => a + x.multiclassBrier, 0) / n;
  const meanLL = scored.reduce((a, x) => a + x.multiclassLogLoss, 0) / n;
  const clusters = new Set(scored.map(it => it.matchKey || it.id)).size;

  const rpsCI = options.withBootstrap !== false
    ? clusteredBootstrapMetricCI(scored, arr => arr.reduce((a, x) => a + x.rps, 0) / arr.length, { nBoot, seed: seed + 11 })
    : null;

  // Sharpness ordinal: entropía de Shannon promedio y probabilidad máxima promedio
  const meanEntropy = scored.reduce((acc, x) => {
    const h = x.probs.reduce((s, p) => s - clampProb(p) * Math.log(clampProb(p)), 0);
    return acc + h;
  }, 0) / n;
  const meanMaxProb = scored.reduce((acc, x) => acc + Math.max(...x.probs), 0) / n;

  return {
    marketType: 'ORDINAL',
    rpsApplicable: true,
    outcomeCountK: K,
    n,
    nMatches: clusters,
    meanRps: round(meanRps, 5),
    meanMulticlassBrier: round(meanBrier, 5),
    meanMulticlassLogLoss: round(meanLL, 5),
    ordinalSharpness: {
      meanEntropy: round(meanEntropy, 5),
      maxPossibleEntropy: round(Math.log(K), 5),
      meanMaxOutcomeProb: round(meanMaxProb, 4)
    },
    confidenceIntervals95: rpsCI ? { rps: rpsCI } : null
  };
}

module.exports = {
  DEFAULT_BUCKETS,
  round,
  clampProb,
  mulberry32,
  wilsonCI95,
  brierPoint,
  logLossPoint,
  binaryEntropy,
  computeBinaryAUC,
  computeSharpness,
  computeBucketsAndMurphy,
  clusteredBootstrapMetricCI,
  auditBinaryPredictions,
  computeOrdinalRPS,
  computeOrdinalMulticlassScores,
  auditOrdinalPredictions
};
