/**
 * SUBFASE C5 — FEATURE IMPORTANCE, CORRELACIÓN, REDUNDANCIA Y ABLATION (M6-F)
 * (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Implementa Sección 10:
 *  1. Coeficientes estandarizados e importancia compatible con regresión logística
 *     multinomial residual (norma L2 de [w_HomeVsAway, w_DrawVsAway]).
 *  2. Matriz de correlaciones entre features y redundancia con probabilidades del
 *     mercado (correlación de Pearson contra log(pH/pA) y log(pD/pA) de M3b_Market_Shin).
 *  3. Ablation Study OOS (M6-F): elimina grupos de variables individualmente y mide
 *     el impacto OOS real en RPS y Multiclass Log Loss sobre la MISMA muestra.
 *  4. Estabilidad de coeficientes entre ventanas temporales (similitud coseno y
 *     tasa de inversión de signo).
 *
 * Nota metodológica obligatoria: la importancia de coeficientes NO implica prueba
 * causal; la utilidad predictiva se determina exclusivamente fuera de muestra (OOS).
 */

'use strict';

const { FEATURE_GROUPS } = require('./marketFeatureContracts');
const { marketProbsToLogOdds } = require('./marketResidualCalibrator');
const { fitMarketAnchoredModel, predictMarketAnchored } = require('./marketAnchoredResidualEngine');
const { computeOrdinalMulticlassScores, mulberry32, round } = require('./calibration/calibrationAuditorV3');

function pearsonCorrelation(xs, ys) {
  const pairs = [];
  for (let i = 0; i < xs.length; i++) {
    if (Number.isFinite(xs[i]) && Number.isFinite(ys[i])) {
      pairs.push([xs[i], ys[i]]);
    }
  }
  const n = pairs.length;
  if (n < 5) return null;
  const mx = pairs.reduce((s, p) => s + p[0], 0) / n;
  const my = pairs.reduce((s, p) => s + p[1], 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (const [x, y] of pairs) {
    num += (x - mx) * (y - my);
    dx += (x - mx) * (x - mx);
    dy += (y - my) * (y - my);
  }
  const den = Math.sqrt(dx * dy);
  return den > 1e-12 ? round(num / den, 4) : 0;
}

/**
 * Calcula correlaciones entre pares de features y redundancia con log-odds del mercado M3b.
 */
function analyzeFeatureCorrelationsAndRedundancy(rows, featureNames) {
  const series = {};
  const mktLogitH = [];
  const mktLogitD = [];

  for (const name of featureNames) series[name] = [];

  for (const r of rows) {
    if (!r.marketBaseline || !r.marketBaseline.marketComplete) continue;
    const ml = marketProbsToLogOdds(r.marketBaseline.probs1x2.vector);
    mktLogitH.push(ml[0]);
    mktLogitD.push(ml[1]);
    for (const name of featureNames) {
      series[name].push(r.features.values[name]);
    }
  }

  const marketRedundancy = [];
  for (const name of featureNames) {
    const corrH = pearsonCorrelation(series[name], mktLogitH);
    const corrD = pearsonCorrelation(series[name], mktLogitD);
    const maxAbs = Math.max(Math.abs(corrH || 0), Math.abs(corrD || 0));
    marketRedundancy.push({
      feature: name,
      corrMarketLogitHomeVsAway: corrH,
      corrMarketLogitDrawVsAway: corrD,
      maxAbsMarketCorr: round(maxAbs, 4),
      redundancyTier: maxAbs >= 0.70 ? 'HIGH_REDUNDANCY_WITH_MARKET' : (maxAbs >= 0.40 ? 'MODERATE_OVERLAP' : 'LOW_OVERLAP_INDEPENDENT')
    });
  }
  marketRedundancy.sort((a, b) => b.maxAbsMarketCorr - a.maxAbsMarketCorr);

  const highCollinearPairs = [];
  for (let i = 0; i < featureNames.length; i++) {
    for (let j = i + 1; j < featureNames.length; j++) {
      const c = pearsonCorrelation(series[featureNames[i]], series[featureNames[j]]);
      if (c !== null && Math.abs(c) >= 0.60) {
        highCollinearPairs.push({
          featureA: featureNames[i],
          featureB: featureNames[j],
          pearsonR: c
        });
      }
    }
  }
  highCollinearPairs.sort((a, b) => Math.abs(b.pearsonR) - Math.abs(a.pearsonR));

  return {
    nRowsAnalyzed: mktLogitH.length,
    marketRedundancy,
    highCollinearPairs
  };
}

/**
 * Mide estabilidad de coeficientes estandarizados entre dos ventanas de entrenamiento.
 */
function measureCoefficientStability(modelWindow1, modelWindow2) {
  if (!modelWindow1 || !modelWindow2 || !modelWindow1.modelParams?.trained || !modelWindow2.modelParams?.trained) {
    return { comparable: false, reason: 'ONE_OR_BOTH_MODELS_NOT_TRAINED' };
  }
  const names = modelWindow1.featureNames.filter(f => modelWindow2.featureNames.includes(f));
  if (names.length === 0) return { comparable: false, reason: 'NO_COMMON_FEATURES' };

  const v1 = [];
  const v2 = [];
  let signFlips = 0;
  let totalChecked = 0;
  const perFeature = [];

  for (const fname of names) {
    const c1 = modelWindow1.modelParams.coeffSummary[fname];
    const c2 = modelWindow2.modelParams.coeffSummary[fname];
    if (!c1 || !c2) continue;
    v1.push(c1.wHomeVsAway, c1.wDrawVsAway);
    v2.push(c2.wHomeVsAway, c2.wDrawVsAway);

    const flipH = (c1.wHomeVsAway * c2.wHomeVsAway) < -1e-8;
    const flipD = (c1.wDrawVsAway * c2.wDrawVsAway) < -1e-8;
    if (flipH) signFlips++;
    if (flipD) signFlips++;
    totalChecked += 2;

    perFeature.push({
      feature: fname,
      w1_Home: c1.wHomeVsAway,
      w2_Home: c2.wHomeVsAway,
      w1_Draw: c1.wDrawVsAway,
      w2_Draw: c2.wDrawVsAway,
      signFlipHome: flipH,
      signFlipDraw: flipD
    });
  }

  let dot = 0;
  let n1 = 0;
  let n2 = 0;
  for (let i = 0; i < v1.length; i++) {
    dot += v1[i] * v2[i];
    n1 += v1[i] * v1[i];
    n2 += v2[i] * v2[i];
  }
  const cosine = (n1 > 1e-12 && n2 > 1e-12) ? round(dot / Math.sqrt(n1 * n2), 4) : null;

  return {
    comparable: true,
    commonFeatureCount: names.length,
    cosineSimilarity: cosine,
    signFlipRatePct: totalChecked > 0 ? round((signFlips / totalChecked) * 100, 1) : null,
    stabilityVerdict: cosine !== null && cosine >= 0.70 ? 'STABLE' : (cosine !== null && cosine >= 0.35 ? 'MODERATE_DRIFT' : 'UNSTABLE'),
    perFeature
  };
}

/**
 * Ejecuta Ablation Study estrictamente OOS (M6-F) sobre el conjunto de filas
 * `allScoredRows` usando reentrenamiento walk-forward por día UTC.
 */
function runGroupAblationWalkForward({
  trainWarmupRows,
  evalRows,
  l2Lambda = 20.0,
  includeXgGroup = false,
  minTrainSamples = 25,
  seed = 20261205
}) {
  const groupsToAblate = [
    { id: 'FULL_M6D', label: 'Completo (M6-D)', excludeGroup: null },
    { id: 'ABLATE_GOALS_RATING', label: 'Sin Estadísticas Goles/Rating', excludeGroup: FEATURE_GROUPS.STATISTICAL_GOALS_AND_RATING },
    { id: 'ABLATE_CONTEXTUAL', label: 'Sin Contexto (Descanso/Forma/Rivales)', excludeGroup: FEATURE_GROUPS.CONTEXTUAL_SCHEDULE_AND_FORM }
  ];
  if (includeXgGroup) {
    groupsToAblate.push({
      id: 'ABLATE_XG_SHOTS',
      label: 'Sin xG y Remates al Arco',
      excludeGroup: FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS
    });
  }

  const combined = [...trainWarmupRows, ...evalRows].sort((a, b) => a.timestampMs - b.timestampMs);
  const evalDays = Array.from(new Set(evalRows.map(r => r.kickoffUtc.slice(0, 10)))).sort();

  const perConfigScores = {};
  for (const cfg of groupsToAblate) perConfigScores[cfg.id] = [];
  const marketScores = [];

  for (const dayKey of evalDays) {
    const cutMs = Date.parse(`${dayKey}T00:00:00.000Z`);
    const trainFold = combined.filter(r => r.timestampMs < cutMs);
    const dayRows = evalRows.filter(r => r.kickoffUtc.slice(0, 10) === dayKey);

    const fitted = {};
    for (const cfg of groupsToAblate) {
      fitted[cfg.id] = fitMarketAnchoredModel('M6F_Ablation', trainFold, {
        includeXgGroup,
        excludeGroup: cfg.excludeGroup,
        l2Lambda,
        minTrainSamples
      });
    }

    for (const r of dayRows) {
      const mSc = computeOrdinalMulticlassScores(r.marketBaseline.probs1x2.vector, r.observedIndex);
      marketScores.push({ matchId: r.matchId, rps: mSc.rps, ll: mSc.multiclassLogLoss, brier: mSc.multiclassBrier });
      for (const cfg of groupsToAblate) {
        const pred = predictMarketAnchored(fitted[cfg.id], r);
        const sc = computeOrdinalMulticlassScores(pred.probs1x2, r.observedIndex);
        perConfigScores[cfg.id].push({ matchId: r.matchId, rps: sc.rps, ll: sc.multiclassLogLoss, brier: sc.multiclassBrier });
      }
    }
  }

  const n = marketScores.length;
  const meanOf = (arr, k) => arr.length > 0 ? round(arr.reduce((s, x) => s + x[k], 0) / arr.length, 5) : null;

  function pairedBootDiff(arrA, arrB, key, sOff) {
    if (arrA.length === 0) return { meanDiff: null, ci95: [null, null], pVal: null };
    const diffs = arrA.map((a, i) => a[key] - arrB[i][key]);
    const obs = diffs.reduce((s, v) => s + v, 0) / diffs.length;
    const rng = mulberry32(seed + sOff);
    const B = 2000;
    const boots = new Float64Array(B);
    let le = 0, ge = 0;
    for (let b = 0; b < B; b++) {
      let s = 0;
      for (let i = 0; i < diffs.length; i++) s += diffs[Math.floor(rng() * diffs.length)];
      const m = s / diffs.length;
      boots[b] = m;
      if (m <= 0) le++;
      if (m >= 0) ge++;
    }
    boots.sort();
    return {
      meanDiff: round(obs, 5),
      ci95: [round(boots[Math.floor(0.025 * B)], 5), round(boots[Math.floor(0.975 * B)], 5)],
      pVal: round(Math.min(1, (2 * Math.min(le, ge)) / B), 4)
    };
  }

  const fullArr = perConfigScores.FULL_M6D;
  const ablationTable = groupsToAblate.map((cfg, idx) => {
    const arr = perConfigScores[cfg.id];
    const vsMktRps = pairedBootDiff(arr, marketScores, 'rps', 100 + idx * 17);
    const vsMktLL = pairedBootDiff(arr, marketScores, 'll', 200 + idx * 17);
    const vsFullRps = cfg.id === 'FULL_M6D' ? null : pairedBootDiff(arr, fullArr, 'rps', 300 + idx * 17);
    const vsFullLL = cfg.id === 'FULL_M6D' ? null : pairedBootDiff(arr, fullArr, 'll', 400 + idx * 17);
    return {
      configId: cfg.id,
      label: cfg.label,
      excludedGroup: cfg.excludeGroup,
      nMatches: n,
      meanRps: meanOf(arr, 'rps'),
      meanLogLoss: meanOf(arr, 'll'),
      meanBrier: meanOf(arr, 'brier'),
      deltaRpsVsMarket: vsMktRps.meanDiff,
      deltaRpsVsMarketCi95: vsMktRps.ci95,
      deltaLogLossVsMarket: vsMktLL.meanDiff,
      // Positivo en (Ablated - Full) significa que eliminar el grupo EMPEORÓ el modelo (el grupo aportaba señal)
      deltaRpsWhenRemovedVsFull: vsFullRps ? vsFullRps.meanDiff : 0,
      deltaLogLossWhenRemovedVsFull: vsFullLL ? vsFullLL.meanDiff : 0,
      groupHelpsOos: vsFullRps ? (vsFullRps.meanDiff > 0 && vsFullLL.meanDiff > 0) : null
    };
  });

  // Ajustar modelo final en todo train+eval solo para reportar coeficientes estandarizados + estabilidad temporal
  const midIdx = Math.floor(combined.length * 0.6);
  const mEarly = fitMarketAnchoredModel('M6D_Market_Full', combined.slice(0, midIdx), { includeXgGroup, l2Lambda, minTrainSamples: 20 });
  const mFull = fitMarketAnchoredModel('M6D_Market_Full', combined, { includeXgGroup, l2Lambda, minTrainSamples: 20 });

  const featureImportance = mFull.modelParams?.coeffSummary
    ? Object.entries(mFull.modelParams.coeffSummary)
        .map(([feature, s]) => ({ feature, ...s }))
        .sort((a, b) => b.l2Magnitude - a.l2Magnitude)
    : [];

  return {
    nMatchesEvaluatedOos: n,
    includeXgGroup,
    l2Lambda,
    marketBenchmarkRps: meanOf(marketScores, 'rps'),
    marketBenchmarkLogLoss: meanOf(marketScores, 'll'),
    ablationTable,
    standardizedFeatureImportance: featureImportance,
    coefficientStabilityEarlyVsFull: measureCoefficientStability(mEarly, mFull),
    correlationAndRedundancy: analyzeFeatureCorrelationsAndRedundancy(combined, mFull.featureNames),
    causalCaveat: 'La magnitud de coeficientes estandarizados mide peso interno en train, NO causalidad ni garantiza ganancia OOS.'
  };
}

module.exports = {
  pearsonCorrelation,
  analyzeFeatureCorrelationsAndRedundancy,
  measureCoefficientStability,
  runGroupAblationWalkForward
};

if (require.main === module) {
  const { runC5Backtest } = require('./run_c5_backtest');
  const rep = runC5Backtest();
  console.log('\n=== SUBFASE C5 — RESUMEN ABLATION (M6-F) ===');
  console.table(rep.ablationStudyAllLeagues.ablationTable.map(r => ({
    config: r.configId,
    n: r.nMatches,
    RPS: r.meanRps,
    LL: r.meanLogLoss,
    dRPS_vs_Mkt: r.deltaRpsVsMarket,
    dRPS_removed_vs_Full: r.deltaRpsWhenRemovedVsFull
  })));
  if (rep.ablationStudyPremierLeagueXg) {
    console.log('\n=== SUBFASE C5 — RESUMEN ABLATION PREMIER LEAGUE (CON xG/TIROS) ===');
    console.table(rep.ablationStudyPremierLeagueXg.ablationTable.map(r => ({
      config: r.configId,
      n: r.nMatches,
      RPS: r.meanRps,
      LL: r.meanLogLoss,
      dRPS_vs_Mkt: r.deltaRpsVsMarket,
      dRPS_removed_vs_Full: r.deltaRpsWhenRemovedVsFull
    })));
  }
}
