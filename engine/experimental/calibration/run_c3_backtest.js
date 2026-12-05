/**
 * SUBFASE C3 — BACKTEST INTEGRAL DE CALIBRACIÓN, DISCRIMINACIÓN Y COMPARACIÓN DE MODELOS
 *
 * Ejecuta la auditoría completa del Calibration Auditor V3 y Model Comparison Engine
 * respetando todas las reglas metodológicas de Subfase C3:
 *  - Separación estricta Train / Validation / Test Holdout (sin recalibrar sobre Holdout).
 *  - Modelos principales: M0_Current_Model, M3b_Market_Shin (benchmark), M4_EB_StatsOnly, M5b_EB_Market_Shin.
 *  - Modelos descartados en C2 (M1, M2) aislados fuera de las comparaciones principales.
 *  - Métricas binarias: Brier, Murphy (REL/RES/UNC), LogLoss, ECE, MCE, Reliability Diagrams,
 *    Sharpness, ROC AUC (con guarda de variabilidad), Discrimination Slope, IC 95% agrupados por partido.
 *  - RPS aplicado EXCLUSIVAMENTE a mercados ordinales (K >= 3): audita disponibilidad real en histórico
 *    (0 registros 1X2 completos liquidados) y verifica compatibilidad estructural con matchOutcomeModel.js
 *    y el snapshot 1X2 real de Subfase C1 (listo para Subfase C4 Dixon-Coles).
 *
 * Exporta: engine/experimental/calibration/c3_calibration_report.json
 * NO modifica PredictionEngine V1, RiskManager, aprobaciones ni ledger histórico.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  round,
  computeOrdinalRPS,
  computeOrdinalMulticlassScores,
  auditOrdinalPredictions
} = require('./calibrationAuditorV3');
const {
  compareModelsOnSubset,
  runStratifiedComparison,
  analyzeTemporalStability
} = require('./modelComparisonEngine');
const { loadTeamPropsDataset } = require('./run_c2_backtest');
const { HierarchicalEmpiricalBayesTeamProps } = require('./empiricalBayesTeamProps');
const { devigShin } = require('./marketProbabilityEngine');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const REPORT_PATH = path.join(__dirname, 'c3_calibration_report.json');
const C1_SNAPSHOT_PATH = path.join(__dirname, 'c1_multibook_snapshot_20261205.json');

// Hiperparámetro congelado desde el fold de Validation en C2 (NUNCA re-optimizado en Holdout)
const FROZEN_L2_LAMBDA_FROM_C2_VALIDATION = 4.0;
const VALIDATION_START_DATE = '2026-11-24';
const TEST_HOLDOUT_START_DATE = '2026-11-29';

/**
 * Genera predicciones OOS estrictamente cronológicas sin recalibrar sobre Holdout.
 */
function buildChronologicalOosDataset(coreRows) {
  const distinctDates = [...new Set(coreRows.map(r => r.date))].sort();
  const oosRows = [];

  for (const d of distinctDates) {
    if (d < VALIDATION_START_DATE) continue;
    const train = coreRows.filter(r => r.date < d);
    const test = coreRows.filter(r => r.date === d);
    if (train.length < 10 || test.length === 0) continue;

    // Verificación anti-leakage en tiempo de ejecución
    const maxTrainDate = train[train.length - 1].date;
    if (maxTrainDate >= d) {
      throw new Error(`LEAKAGE DETECTED: maxTrainDate (${maxTrainDate}) >= testDate (${d})`);
    }

    const model = new HierarchicalEmpiricalBayesTeamProps({ l2Lambda: FROZEN_L2_LAMBDA_FROM_C2_VALIDATION });
    model.fit(train);

    for (const r of test) {
      const pred = model.predict(r);
      oosRows.push({
        ...r,
        fold: d < TEST_HOLDOUT_START_DATE ? 'VALIDATION' : 'TEST_HOLDOUT',
        priorMu: pred.priorMu,
        pEbStats: pred.pEbStats,
        pEbMktProp: pred.pEbMktProp,
        pEbMktShin: pred.pEbMktShin
      });
    }
  }

  return oosRows;
}

/**
 * Auditoría de compatibilidad ordinal (RPS) sobre datos reales disponibles + verificación analítica.
 * Verifica explícitamente si el ledger histórico posee tripletas 1X2 liquidadas (0 actualmente)
 * y valida compatibilidad de vector ordinal con el snapshot real C1 (6 partidos 1X2) y matchOutcomeModel.js.
 */
function runOrdinalRpsReadinessAudit() {
  const hist = JSON.parse(fs.readFileSync(path.join(ROOT, 'historial_picks.json'), 'utf8')).picks || [];
  const settledOrdinal1x2InLedger = hist.filter(h =>
    Array.isArray(h.probs1x2) && h.probs1x2.length === 3 && Number.isInteger(h.observedIndex1x2)
  ).length;

  // 1. Verificación analítica de sensibilidad ordinal (Constantinou & Fenton 2012)
  // Resultado observado: Local (index 0).
  // Modelo A inclinado hacia Empate [0.2, 0.7, 0.1] vs Modelo B inclinado hacia Visitante [0.2, 0.1, 0.7]
  const scoreNear = computeOrdinalMulticlassScores([0.2, 0.7, 0.1], 0);
  const scoreFar = computeOrdinalMulticlassScores([0.2, 0.1, 0.7], 0);
  const uniformHome = computeOrdinalRPS([1 / 3, 1 / 3, 1 / 3], 0);
  const uniformDraw = computeOrdinalRPS([1 / 3, 1 / 3, 1 / 3], 1);

  // 2. Compatibilidad con snapshot real 1X2 de Subfase C1 (6 partidos reales con Pinnacle devig Shin)
  const snap = JSON.parse(fs.readFileSync(C1_SNAPSHOT_PATH, 'utf8'));
  const real1x2Vectors = [];
  for (const m of snap.matches) {
    const toWin = (m.markets || []).find(mk => mk.market === 'To Win');
    if (!toWin || !toWin.byBookmaker?.Pinnacle) continue;
    const shin = devigShin(toWin.byBookmaker.Pinnacle);
    // Verificación de compatibilidad de forma [P(Home), P(Draw), P(Away)] (sin inventar resultado futuro!)
    real1x2Vectors.push({
      match: m.match,
      league: m.league,
      pinnacleOdds1x2: toWin.byBookmaker.Pinnacle,
      pinnacleShin1x2: shin.probabilities.map(p => round(p, 5)),
      sumCheck: round(shin.probabilities.reduce((a, b) => a + b, 0), 6),
      expectedRpsUnderOwnTruth: round(
        shin.probabilities.reduce((acc, pk, idx) => acc + pk * computeOrdinalRPS(shin.probabilities, idx), 0),
        5
      )
    });
  }

  return {
    settledOrdinal1x2InHistorialLedger: settledOrdinal1x2InLedger,
    historicalOrdinalEvaluationStatus: settledOrdinal1x2InLedger === 0
      ? 'NO_SETTLED_1X2_TRIPLETS_IN_LEDGER — RPS no aplicado a props binarios por restricción metodológica; listo para Subfase C4 (Dixon-Coles sobre partidos 1X2).'
      : 'AVAILABLE',
    analyticalOrdinalityProof: {
      observedOutcome: 'Home (index 0)',
      forecastNearDraw: { probs: [0.2, 0.7, 0.1], rps: round(scoreNear.rps, 5), multiclassBrier: round(scoreNear.multiclassBrier, 5) },
      forecastFarAway: { probs: [0.2, 0.1, 0.7], rps: round(scoreFar.rps, 5), multiclassBrier: round(scoreFar.multiclassBrier, 5) },
      rpsStrictlyPrefersNearMiss: scoreNear.rps < scoreFar.rps,
      multiclassBrierBlindToOrder: Math.abs(scoreNear.multiclassBrier - scoreFar.multiclassBrier) < 1e-12,
      uniformBenchmarkHomeRps: round(uniformHome, 5),
      uniformBenchmarkDrawRps: round(uniformDraw, 5)
    },
    c1Snapshot1x2Compatibility: {
      fixturesVerified: real1x2Vectors.length,
      note: 'Partidos futuros del 2026-12-05: se verifica compatibilidad de formato y RPS esperado teórico sin inventar resultados observados.',
      fixtures: real1x2Vectors
    }
  };
}

function runC3Backtest(writeFile = true) {
  const { coreRows, auditSummary } = loadTeamPropsDataset();
  const oosRows = buildChronologicalOosDataset(coreRows);

  const trainWarmup = coreRows.filter(r => r.date < VALIDATION_START_DATE);
  const valRows = oosRows.filter(r => r.fold === 'VALIDATION');
  const holdoutRows = oosRows.filter(r => r.fold === 'TEST_HOLDOUT');

  const expandingOos = compareModelsOnSubset(oosRows, { withBootstrap: true, nBoot: 2000, seed: 20261205, includeArchived: true });
  const validationFold = compareModelsOnSubset(valRows, { withBootstrap: true, nBoot: 2000, seed: 20261215, includeArchived: false });
  const testHoldoutFold = compareModelsOnSubset(holdoutRows, { withBootstrap: true, nBoot: 2000, seed: 20261225, includeArchived: false });

  const stratifiedOos = runStratifiedComparison(oosRows, { nBoot: 1500, seed: 20261235 });
  const temporalStability = analyzeTemporalStability(oosRows, TEST_HOLDOUT_START_DATE);
  const ordinalRpsAudit = runOrdinalRpsReadinessAudit();

  const report = {
    subphase: 'C3_CALIBRATION_AUDITOR_AND_MODEL_COMPARISON',
    generatedAtUtc: new Date().toISOString(),
    isolationGuarantee: 'EXPERIMENTAL_SHADOW_ONLY — sin cambios en PredictionEngine V1, RiskManager, aprobaciones, ledger ni predicciones congeladas.',
    methodologicalProtocol: {
      benchmarkModel: 'M3b_Market_Shin',
      coreModelsCompared: ['M0_Current_Model', 'M3b_Market_Shin', 'M4_EB_StatsOnly', 'M5b_EB_Market_Shin'],
      discardedModelsSegregated: ['M1_No_Shrinkage', 'M2_Fixed_BetaBinomial'],
      frozenRegularizationFromC2Validation: FROZEN_L2_LAMBDA_FROM_C2_VALIDATION,
      recalibratedOnHoldout: false,
      rpsAppliedToBinaryMarkets: false,
      bootstrapClusteringUnit: 'matchKey (date::match)'
    },
    dataSplitSummary: {
      sourceAudit: auditSummary,
      trainWarmup: { dates: `${trainWarmup[0]?.date} -> ${trainWarmup[trainWarmup.length - 1]?.date}`, n: trainWarmup.length, nMatches: new Set(trainWarmup.map(r => r.matchKey)).size },
      validation: { dates: `${valRows[0]?.date} -> ${valRows[valRows.length - 1]?.date}`, n: valRows.length, nMatches: new Set(valRows.map(r => r.matchKey)).size },
      testHoldout: { dates: `${holdoutRows[0]?.date} -> ${holdoutRows[holdoutRows.length - 1]?.date}`, n: holdoutRows.length, nMatches: new Set(holdoutRows.map(r => r.matchKey)).size },
      expandingOosTotal: { dates: `${oosRows[0]?.date} -> ${oosRows[oosRows.length - 1]?.date}`, n: oosRows.length, nMatches: new Set(oosRows.map(r => r.matchKey)).size }
    },
    expandingOosComparison: expandingOos,
    validationFoldComparison: validationFold,
    testHoldoutFoldComparison: testHoldoutFold,
    stratifiedComparisonOos: stratifiedOos,
    temporalStability,
    ordinalRpsAudit
  };

  if (writeFile) {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return report;
}

if (require.main === module) {
  const rep = runC3Backtest(true);
  console.log('=== C3 EXPANDING OOS TOTAL (n=' + rep.expandingOosComparison.n + ', matches=' + rep.expandingOosComparison.nMatches + ') ===');
  for (const [id, m] of Object.entries(rep.expandingOosComparison.models)) {
    const pv = rep.expandingOosComparison.pairedVsBenchmark[id];
    console.log([
      id.padEnd(20),
      `Brier:${m.brier.toFixed(4)}[${m.confidenceIntervals95.brier.ci95Low.toFixed(3)},${m.confidenceIntervals95.brier.ci95High.toFixed(3)}]`,
      `LL:${m.logLoss.toFixed(4)}`,
      `ECE:${m.ece.toFixed(4)}`,
      `MCE:${m.mce.toFixed(4)}`,
      `SharpSD:${m.sharpness.stdDev.toFixed(4)}`,
      `AUC:${m.discrimination.auc !== null ? m.discrimination.auc.toFixed(4) : 'N/A'}`,
      `Slope:${m.discrimination.discriminationSlope.toFixed(4)}`,
      pv ? `vsM3b_Brier:${pv.brierDiff.meanDiff}(${pv.brierDiff.verdict})` : '(BENCHMARK)'
    ].join(' | '));
  }
  console.log('\n=== C3 TEST HOLDOUT INTOCADO (n=' + rep.testHoldoutFoldComparison.n + ', matches=' + rep.testHoldoutFoldComparison.nMatches + ') ===');
  for (const [id, m] of Object.entries(rep.testHoldoutFoldComparison.models)) {
    console.log([
      id.padEnd(20),
      `Brier:${m.brier.toFixed(4)}`,
      `LL:${m.logLoss.toFixed(4)}`,
      `ECE:${m.ece.toFixed(4)}`,
      `MCE:${m.mce.toFixed(4)}`,
      `SharpSD:${m.sharpness.stdDev.toFixed(4)}`,
      `AUC:${m.discrimination.auc !== null ? m.discrimination.auc.toFixed(4) : 'N/A'}`,
      `Gap:${m.overconfidenceGapPp >= 0 ? '+' : ''}${m.overconfidenceGapPp}pp`
    ].join(' | '));
  }
  console.log('\n=== C3 DEGRADATIONS VS BENCHMARK (TOP 8) ===');
  for (const d of rep.stratifiedComparisonOos.degradationTransparencyAudit.worstDegradationsVsBenchmark.slice(0, 8)) {
    console.log(`${d.dimension}:${d.segment} (n=${d.n}) | ${d.model} Brier=${d.brier} vs Bench=${d.benchmarkBrier} (d=${d.deltaBrierVsBenchmark >= 0 ? '+' : ''}${d.deltaBrierVsBenchmark}) vs M0=${d.currentBrier}`);
  }
  console.log('\n=== C3 ORDINAL RPS AUDIT ===');
  console.log(JSON.stringify(rep.ordinalRpsAudit.analyticalOrdinalityProof, null, 2));
}

module.exports = { runC3Backtest };
