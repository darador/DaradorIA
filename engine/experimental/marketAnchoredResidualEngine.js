/**
 * SUBFASE C5 — MARKET-ANCHORED RESIDUAL PREDICTION ENGINE (CAPAS A + B + C + D)
 * (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Sistema experimental de cuatro capas que toma M3b_Market_Shin como probabilidad
 * inicial de referencia y aprende un ajuste residual regularizado a partir de
 * información estadística y contextual verificable prepartido:
 *
 *  - Capa A (Market Baseline): M3b_Market_Shin congelada + metadatos de mercado.
 *  - Capa B (Statistical & Contextual Intelligence): features estrictamente prepartido
 *    (`available_at <= prediction_cutoff`) con escalado exclusivo sobre train.
 *  - Capa C (Residual Prediction Engine): regresión logística multinomial regularizada
 *    log(P_final,k / P_final,2) = tau * log(P_mkt,k / P_mkt,2) + delta_k.
 *  - Capa D (Confidence & Evidence): trazabilidad completa por predicción (probabilidad
 *    original, ajustada, delta en pp, contribuciones por variable, cobertura, timestamps,
 *    versión del modelo, advertencias y desactivación automática cuando falta evidencia).
 *
 * Variantes soportadas (Sección 5):
 *  - M3b_Market_Shin      : Benchmark puro sin modificaciones.
 *  - M6A_Market_Calib     : Calibración pura (tau, b0, b1) sin features externas.
 *  - M6B_Market_Stats     : Mercado + variables estadísticas (goles/rating + xG/tiros si disponible).
 *  - M6C_Market_Context   : Mercado + variables contextuales (descanso/congestión/forma/rivales).
 *  - M6D_Market_Full      : Mercado + estadísticas + contexto (regularización estándar).
 *  - M6E_Market_RegRes    : Modelo residual con regularización L2 seleccionable en Validation.
 *  - M6F_Ablation         : Permite excluir cualquier grupo o lista de features para ablation.
 *
 * RESTRICCIÓN INVIOLABLE: 100% aislado en engine/experimental/. NO modifica
 * PredictionEngine V1, RiskManager, aprobaciones, ledger, Daily Board ni Reto Escalera.
 */

'use strict';

const {
  DATA_VERSION,
  FEATURE_GROUPS,
  ELIGIBLE_FEATURE_CONTRACTS
} = require('./marketFeatureContracts');
const {
  fitFeatureScaler,
  transformFeatureVector
} = require('./marketFeaturePipeline');
const {
  applyResidualAdjustment,
  fitMarketCalibrationOnly,
  fitMultinomialResidualModel
} = require('./marketResidualCalibrator');

const ENGINE_VERSION = 'c5_market_anchored_v1.0.0';

function round(v, d = 5) {
  if (!Number.isFinite(v)) return null;
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

/**
 * Devuelve la lista de features correspondientes a una variante de experimento M6.
 */
function getFeatureSetForVariant(variantId, options = {}) {
  const includeXgGroup = options.includeXgGroup === true;
  const excludeGroup = options.excludeGroup || null;
  const excludeFeatures = new Set(options.excludeFeatures || []);

  const allContracts = Object.values(ELIGIBLE_FEATURE_CONTRACTS);
  let selected = [];

  if (variantId === 'M3b_Market_Shin' || variantId === 'M6A_Market_Calib') {
    return [];
  } else if (variantId === 'M6B_Market_Stats') {
    selected = allContracts.filter(c =>
      c.group === FEATURE_GROUPS.STATISTICAL_GOALS_AND_RATING ||
      (includeXgGroup && c.group === FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS)
    );
  } else if (variantId === 'M6C_Market_Context') {
    selected = allContracts.filter(c => c.group === FEATURE_GROUPS.CONTEXTUAL_SCHEDULE_AND_FORM);
  } else if (variantId === 'M6D_Market_Full' || variantId === 'M6E_Market_RegRes' || variantId === 'M6F_Ablation') {
    selected = allContracts.filter(c =>
      c.group === FEATURE_GROUPS.STATISTICAL_GOALS_AND_RATING ||
      c.group === FEATURE_GROUPS.CONTEXTUAL_SCHEDULE_AND_FORM ||
      (includeXgGroup && c.group === FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS)
    );
  } else if (Array.isArray(options.customFeatureNames)) {
    return [...options.customFeatureNames];
  } else {
    throw new Error(`Variante desconocida en C5: ${variantId}`);
  }

  return selected
    .filter(c => c.group !== excludeGroup && !excludeFeatures.has(c.id))
    .map(c => c.id);
}

/**
 * Entrena una variante M6 exclusivamente sobre `trainRows` (cada fila con
 * `marketBaseline`, `features`, `observedIndex`).
 *
 * Garantía anti-leakage: escalador e imputador se ajustan SOLO sobre `trainRows`.
 */
function fitMarketAnchoredModel(variantId, trainRows, options = {}) {
  const validTrain = trainRows.filter(r => r.marketBaseline && r.marketBaseline.marketComplete && Number.isInteger(r.observedIndex));
  const minTrainSamples = options.minTrainSamples ?? 25;
  const l2Lambda = options.l2Lambda ?? 20.0;
  const minFeatureCoverage = options.minFeatureCoverage ?? 0.50;
  const maxLogitShift = options.maxLogitShift ?? 1.25;

  if (variantId === 'M3b_Market_Shin') {
    return {
      variantId,
      engineVersion: ENGINE_VERSION,
      dataVersion: DATA_VERSION,
      featureNames: [],
      scaler: null,
      modelParams: { tau: 1.0, b0: 0.0, b1: 0.0, w0: [], w1: [], fallbackZeroAdjustment: false },
      l2Lambda: 0,
      minFeatureCoverage,
      maxLogitShift,
      nTrain: validTrain.length
    };
  }

  if (variantId === 'M6A_Market_Calib') {
    const samples = validTrain.map(r => ({
      marketProbs: r.marketBaseline.probs1x2.vector,
      observedIndex: r.observedIndex
    }));
    const cal = fitMarketCalibrationOnly(samples, {
      l2Lambda: options.calibrationL2 ?? 8.0,
      minTrainSamples
    });
    return {
      variantId,
      engineVersion: ENGINE_VERSION,
      dataVersion: DATA_VERSION,
      featureNames: [],
      scaler: null,
      modelParams: cal,
      l2Lambda: options.calibrationL2 ?? 8.0,
      minFeatureCoverage,
      maxLogitShift,
      nTrain: validTrain.length
    };
  }

  const featureNames = getFeatureSetForVariant(variantId, options);
  const scaler = fitFeatureScaler(validTrain, featureNames);

  const samples = validTrain.map(r => {
    const tr = transformFeatureVector(r, scaler);
    return {
      marketProbs: r.marketBaseline.probs1x2.vector,
      zVector: tr.vector,
      observedIndex: r.observedIndex
    };
  });

  const fit = fitMultinomialResidualModel(samples, featureNames, {
    l2Lambda,
    interceptL2: options.interceptL2 ?? Math.max(8.0, l2Lambda * 0.5),
    fitTemperature: options.fitTemperature === true,
    minTrainSamples
  });

  return {
    variantId,
    engineVersion: ENGINE_VERSION,
    dataVersion: DATA_VERSION,
    featureNames,
    scaler,
    modelParams: fit,
    l2Lambda,
    minFeatureCoverage,
    maxLogitShift,
    nTrain: validTrain.length
  };
}

/**
 * Genera predicción 1X2 con Capa D (Confidence & Evidence) completamente trazable.
 * Si el mercado está incompleto, faltan datos suficientes o el modelo cayó en fallback,
 * deshabilita el ajuste (delta = 0, P_final = P_market) y lo documenta explícitamente.
 */
function predictMarketAnchored(fittedModel, row, options = {}) {
  const mkt = row.marketBaseline;
  if (!mkt || !mkt.marketComplete) {
    return {
      matchId: row.matchId,
      variantId: fittedModel.variantId,
      engineVersion: fittedModel.engineVersion,
      eligible: false,
      adjustmentDisabled: true,
      disableReason: 'INCOMPLETE_MARKET_BASELINE',
      probs1x2: null,
      evidence: { warnings: ['Mercado 1X2 incompleto; predicción deshabilitada.'] }
    };
  }

  const pMkt = mkt.probs1x2.vector;
  const params = fittedModel.modelParams;
  const warnings = [...(mkt.warnings || [])];

  // Caso M3b puro
  if (fittedModel.variantId === 'M3b_Market_Shin') {
    return {
      matchId: row.matchId,
      variantId: fittedModel.variantId,
      engineVersion: fittedModel.engineVersion,
      eligible: true,
      adjustmentDisabled: true,
      disableReason: 'PURE_MARKET_BENCHMARK',
      marketProbs: [...pMkt],
      probs1x2: [...pMkt],
      deltaPp: [0, 0, 0],
      evidence: {
        modelVersion: fittedModel.engineVersion,
        dataVersion: fittedModel.dataVersion,
        marketTimestampUtc: mkt.oddsTimestampUtc,
        predictionCutoffUtc: mkt.predictionCutoffUtc,
        bookmakersCount: mkt.bookmakersCount,
        featureCoverageRatio: 1.0,
        sourcesCount: 1,
        featureContributions: [],
        warnings
      }
    };
  }

  // Fallback si el modelo no pudo entrenarse o no convergió -> ajuste CERO
  if (params.fallbackZeroAdjustment) {
    warnings.push(`ZERO_ADJUSTMENT_FALLBACK: ${params.fallbackReason}`);
    return {
      matchId: row.matchId,
      variantId: fittedModel.variantId,
      engineVersion: fittedModel.engineVersion,
      eligible: true,
      adjustmentDisabled: true,
      disableReason: params.fallbackReason,
      marketProbs: [...pMkt],
      probs1x2: [...pMkt],
      deltaPp: [0, 0, 0],
      evidence: {
        modelVersion: fittedModel.engineVersion,
        dataVersion: fittedModel.dataVersion,
        marketTimestampUtc: mkt.oddsTimestampUtc,
        predictionCutoffUtc: mkt.predictionCutoffUtc,
        bookmakersCount: mkt.bookmakersCount,
        featureCoverageRatio: 0,
        sourcesCount: 1,
        featureContributions: [],
        warnings
      }
    };
  }

  // M6-A: Calibración pura (tau, b0, b1)
  if (fittedModel.variantId === 'M6A_Market_Calib') {
    const adj = applyResidualAdjustment(pMkt, params.b0, params.b1, {
      tau: params.tau,
      maxLogitShift: fittedModel.maxLogitShift
    });
    return {
      matchId: row.matchId,
      variantId: fittedModel.variantId,
      engineVersion: fittedModel.engineVersion,
      eligible: true,
      adjustmentDisabled: false,
      disableReason: null,
      marketProbs: [...pMkt],
      probs1x2: adj.probs,
      deltaPp: adj.deltaPp,
      deltaLogit: adj.deltaApplied,
      evidence: {
        modelVersion: fittedModel.engineVersion,
        dataVersion: fittedModel.dataVersion,
        marketTimestampUtc: mkt.oddsTimestampUtc,
        predictionCutoffUtc: mkt.predictionCutoffUtc,
        bookmakersCount: mkt.bookmakersCount,
        tauApplied: round(params.tau, 5),
        interceptsApplied: [round(params.b0, 5), round(params.b1, 5)],
        featureCoverageRatio: 1.0,
        sourcesCount: 1,
        featureContributions: [],
        warnings
      }
    };
  }

  // M6-B / C / D / E / F: Modelo residual con features
  const tr = transformFeatureVector(row, fittedModel.scaler);
  const minCov = options.minFeatureCoverage ?? fittedModel.minFeatureCoverage ?? 0.50;

  // Regla de Capa D: si no existe cobertura suficiente, deshabilitar ajuste (delta = 0)
  if (tr.effectiveCoverageRatio < minCov) {
    const reason = `LOW_FEATURE_COVERAGE (${(tr.effectiveCoverageRatio * 100).toFixed(1)}% < ${(minCov * 100).toFixed(1)}%)`;
    warnings.push(`ZERO_ADJUSTMENT_FALLBACK: ${reason}`);
    return {
      matchId: row.matchId,
      variantId: fittedModel.variantId,
      engineVersion: fittedModel.engineVersion,
      eligible: true,
      adjustmentDisabled: true,
      disableReason: reason,
      marketProbs: [...pMkt],
      probs1x2: [...pMkt],
      deltaPp: [0, 0, 0],
      evidence: {
        modelVersion: fittedModel.engineVersion,
        dataVersion: fittedModel.dataVersion,
        marketTimestampUtc: mkt.oddsTimestampUtc,
        predictionCutoffUtc: mkt.predictionCutoffUtc,
        bookmakersCount: mkt.bookmakersCount,
        featureCoverageRatio: tr.effectiveCoverageRatio,
        missingFeatures: tr.missingFeatures,
        sourcesCount: 1,
        featureContributions: [],
        warnings
      }
    };
  }

  let delta0 = params.b0;
  let delta1 = params.b1;
  const contributions = [];
  const sourcesUsed = new Set([mkt.priceSource || 'statshub:1x2']);
  const featureTimestamps = {};

  for (let j = 0; j < fittedModel.featureNames.length; j++) {
    const fname = fittedModel.featureNames[j];
    const zVal = tr.vector[j];
    const c0 = params.w0[j] * zVal;
    const c1 = params.w1[j] * zVal;
    delta0 += c0;
    delta1 += c1;

    const rec = row.features.records[fname];
    if (rec && rec.eligible) {
      sourcesUsed.add(rec.source);
      featureTimestamps[fname] = rec.available_at;
    }

    contributions.push({
      feature: fname,
      group: ELIGIBLE_FEATURE_CONTRACTS[fname]?.group || 'unknown',
      rawValue: row.features.values[fname],
      zValue: round(zVal, 4),
      imputed: tr.missingFeatures.includes(fname),
      coeffHomeVsAway: round(params.w0[j], 5),
      coeffDrawVsAway: round(params.w1[j], 5),
      contribLogitHomeVsAway: round(c0, 5),
      contribLogitDrawVsAway: round(c1, 5),
      absImpact: round(Math.abs(c0) + Math.abs(c1), 5)
    });
  }

  contributions.sort((a, b) => b.absImpact - a.absImpact);

  const adj = applyResidualAdjustment(pMkt, delta0, delta1, {
    tau: params.tau,
    maxLogitShift: fittedModel.maxLogitShift
  });
  if (adj.deltaClipped) warnings.push('EXTREME_LOGIT_DELTA_CLAMPED');
  if (tr.imputedCount > 0) warnings.push(`IMPUTED_MISSING_FEATURES_${tr.imputedCount}`);

  const dataQualityTier = tr.effectiveCoverageRatio >= 0.90
    ? 'HIGH'
    : (tr.effectiveCoverageRatio >= 0.70 ? 'MODERATE' : 'LIMITED');

  return {
    matchId: row.matchId,
    variantId: fittedModel.variantId,
    engineVersion: fittedModel.engineVersion,
    eligible: true,
    adjustmentDisabled: false,
    disableReason: null,
    marketProbs: [...pMkt],
    probs1x2: adj.probs,
    deltaPp: adj.deltaPp,
    deltaLogit: adj.deltaApplied,
    maxAbsShiftPp: round(Math.max(...adj.deltaPp.map(Math.abs)), 3),
    evidence: {
      modelVersion: fittedModel.engineVersion,
      dataVersion: fittedModel.dataVersion,
      l2Lambda: fittedModel.l2Lambda,
      dataQualityTier,
      marketTimestampUtc: mkt.oddsTimestampUtc,
      predictionCutoffUtc: mkt.predictionCutoffUtc,
      bookmakersCount: mkt.bookmakersCount,
      sourcesCount: sourcesUsed.size,
      sources: Array.from(sourcesUsed),
      featureCoverageRatio: tr.effectiveCoverageRatio,
      missingFeatures: tr.missingFeatures,
      featureTimestamps,
      interceptsApplied: [round(params.b0, 5), round(params.b1, 5)],
      topDrivers: contributions.slice(0, 4),
      featureContributions: contributions,
      warnings
    }
  };
}

module.exports = {
  ENGINE_VERSION,
  getFeatureSetForVariant,
  fitMarketAnchoredModel,
  predictMarketAnchored
};
