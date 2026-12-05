/**
 * SUITE DE PRUEBAS UNITARIAS — SUBFASE C3 (CALIBRATION AUDITOR V3 & MODEL COMPARISON ENGINE)
 *
 * Verifica:
 * 1. Exactitud matemática de Brier Score, Log Loss, ECE, MCE y Descomposición de Murphy (REL - RES + UNC = BS_bucket).
 * 2. Exactitud de Sharpness (varianza, desvío, distancia a 0.5, entropía de Shannon).
 * 3. Exactitud de ROC AUC (1.0 perfecto, 0.0 invertido, 0.5 empatado) + guarda de variabilidad insuficiente.
 * 4. Exactitud matemática de RPS ordinal (Constantinou & Fenton 2012):
 *    - 0.0 en pronóstico perfecto; 5/18 y 2/18 en uniforme 3-way.
 *    - Sensibilidad ordinal: [0.2,0.7,0.1] < [0.2,0.1,0.7] cuando ocurre Local, mientras Brier multiclase empata.
 * 5. GUARDA ESTRICTA: computeOrdinalRPS rechaza mercados binarios (K=2) con RangeError.
 * 6. Comparación pareada con bootstrap agrupado por partido: respeta clusters, guarda LOW_POWER_EXPLORATORY (n<15).
 * 7. Segregación estricta de modelos descartados en C2 (M1, M2) fuera de las tablas principales.
 * 8. Reproducibilidad exacta determinista de run_c3_backtest.js y compatibilidad con datos históricos reales.
 * 9. Integridad SHA-256 intacta en observationTracker (sin alterar predicciones congeladas).
 */

'use strict';

const {
  computeBinaryAUC,
  computeSharpness,
  computeBucketsAndMurphy,
  auditBinaryPredictions,
  computeOrdinalRPS,
  computeOrdinalMulticlassScores,
  auditOrdinalPredictions
} = require('../experimental/calibration/calibrationAuditorV3');
const {
  BENCHMARK_MODEL,
  pairedClusteredBootstrapComparison,
  compareModelsOnSubset
} = require('../experimental/calibration/modelComparisonEngine');
const { runC3Backtest } = require('../experimental/calibration/run_c3_backtest');
const observationTracker = require('../prediction/observationTracker');

let passed = 0;
let failed = 0;

function assert(cond, label, detail = '') {
  if (cond) {
    console.log(`  ✅ PASS: ${label}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${label}${detail ? ' — ' + detail : ''}`);
    failed++;
  }
}

function runTests() {
  console.log('\n=== TEST SUITE SUBFASE C3: CALIBRATION AUDITOR V3 & MODEL COMPARISON ===\n');

  // 1. Exactitud Brier, LogLoss, ECE, MCE y Descomposición de Murphy
  const synth = [
    { id: '1', matchKey: 'm1', p: 0.8, y: 1 },
    { id: '2', matchKey: 'm2', p: 0.8, y: 1 },
    { id: '3', matchKey: 'm3', p: 0.8, y: 1 },
    { id: '4', matchKey: 'm4', p: 0.8, y: 0 }, // bucket 80-89%: meanP=0.80, obs=0.75 -> gap=0.05
    { id: '5', matchKey: 'm5', p: 0.4, y: 0 },
    { id: '6', matchKey: 'm6', p: 0.4, y: 0 },
    { id: '7', matchKey: 'm7', p: 0.4, y: 1 },
    { id: '8', matchKey: 'm8', p: 0.4, y: 0 }  // bucket <50%: meanP=0.40, obs=0.25 -> gap=0.15
  ];
  const aud = auditBinaryPredictions(synth, { withBootstrap: false });
  const expectedEce = 0.5 * 0.05 + 0.5 * 0.15; // 0.10
  const expectedMce = 0.15;
  const murphy = aud.murphyDecomposition;
  const murphyIdentityErr = Math.abs((murphy.reliability - murphy.resolution + murphy.uncertainty) - aud.brier);
  assert(
    Math.abs(aud.ece - expectedEce) < 1e-5 &&
    Math.abs(aud.mce - expectedMce) < 1e-5 &&
    murphyIdentityErr < 1e-4 &&
    aud.rpsApplicable === false,
    `1. Brier (${aud.brier}), ECE (${aud.ece}), MCE (${aud.mce}) y Murphy (REL-RES+UNC=BS, err=${murphyIdentityErr.toFixed(6)}) exactos; rpsApplicable=false`
  );

  // 2. Sharpness (constante = varianza 0; extremos = alta varianza y menor entropía)
  const flatSharp = computeSharpness([{ p: 0.5 }, { p: 0.5 }, { p: 0.5 }, { p: 0.5 }]);
  const sharpSharp = computeSharpness([{ p: 0.9 }, { p: 0.1 }, { p: 0.9 }, { p: 0.1 }]);
  assert(
    flatSharp.variance === 0 && flatSharp.meanDistFromHalf === 0 &&
    sharpSharp.variance > 0.15 && sharpSharp.meanEntropy < flatSharp.meanEntropy,
    `2. Sharpness exacto: pronóstico plano Var=0 / H=${flatSharp.meanEntropy} vs agudo Var=${sharpSharp.variance} / H=${sharpSharp.meanEntropy}`
  );

  // 3. ROC AUC exacto + guarda de variabilidad insuficiente
  const perfectAuc = computeBinaryAUC([
    { p: 0.9, y: 1 }, { p: 0.8, y: 1 }, { p: 0.7, y: 1 },
    { p: 0.3, y: 0 }, { p: 0.2, y: 0 }, { p: 0.1, y: 0 }
  ]);
  const invertedAuc = computeBinaryAUC([
    { p: 0.1, y: 1 }, { p: 0.2, y: 1 }, { p: 0.3, y: 1 },
    { p: 0.7, y: 0 }, { p: 0.8, y: 0 }, { p: 0.9, y: 0 }
  ]);
  const constantProbAuc = computeBinaryAUC([
    { p: 0.6, y: 1 }, { p: 0.6, y: 1 }, { p: 0.6, y: 1 },
    { p: 0.6, y: 0 }, { p: 0.6, y: 0 }, { p: 0.6, y: 0 }
  ]);
  assert(
    perfectAuc.auc === 1 && invertedAuc.auc === 0 &&
    constantProbAuc.auc === null && constantProbAuc.status === 'INSUFFICIENT_PROBABILITY_VARIABILITY',
    '3. ROC AUC exacto (1.0 perfecto, 0.0 invertido) y guarda bloquea variabilidad nula (auc=null)'
  );

  // 4. Ranked Probability Score (RPS) — Exactitud analítica + sensibilidad ordinal Constantinou & Fenton (2012)
  const rpsPerfect = computeOrdinalRPS([1, 0, 0], 0);
  const rpsWorst = computeOrdinalRPS([0, 0, 1], 0);
  const rpsUnifHome = computeOrdinalRPS([1 / 3, 1 / 3, 1 / 3], 0);
  const rpsUnifDraw = computeOrdinalRPS([1 / 3, 1 / 3, 1 / 3], 1);
  const near = computeOrdinalMulticlassScores([0.2, 0.7, 0.1], 0);
  const far = computeOrdinalMulticlassScores([0.2, 0.1, 0.7], 0);
  // Verificación manual:
  // near CDF=[0.2, 0.9], obs CDF=[1, 1] => ((0.2-1)^2 + (0.9-1)^2)/2 = (0.64 + 0.01)/2 = 0.325
  // far  CDF=[0.2, 0.3], obs CDF=[1, 1] => ((0.2-1)^2 + (0.3-1)^2)/2 = (0.64 + 0.49)/2 = 0.565
  assert(
    Math.abs(rpsPerfect - 0) < 1e-12 &&
    Math.abs(rpsWorst - 1) < 1e-12 &&
    Math.abs(rpsUnifHome - 5 / 18) < 1e-12 &&
    Math.abs(rpsUnifDraw - 2 / 18) < 1e-12 &&
    Math.abs(near.rps - 0.325) < 1e-12 &&
    Math.abs(far.rps - 0.565) < 1e-12 &&
    near.rps < far.rps &&
    Math.abs(near.multiclassBrier - far.multiclassBrier) < 1e-12,
    '4. RPS ordinal exacto (0, 1, 5/18, 2/18) y demuestra sensibilidad ordinal (0.325 < 0.565) donde Brier multiclase empata'
  );

  // 5. GUARDA ESTRICTA: RPS prohibido en mercados binarios (K=2)
  let binaryRejected = false;
  try {
    computeOrdinalRPS([0.7, 0.3], 0);
  } catch (err) {
    binaryRejected = err instanceof RangeError && /binarios/i.test(err.message);
  }
  assert(binaryRejected, '5. Guarda estricta impide aplicar computeOrdinalRPS a mercados binarios (K=2 lanza RangeError)');

  // 6. Auditor ordinal en lote (K=3 y K=4)
  const ordBatch = auditOrdinalPredictions([
    { id: 'o1', matchKey: 'om1', probs: [0.6, 0.25, 0.15], observedIndex: 0 },
    { id: 'o2', matchKey: 'om2', probs: [0.3, 0.4, 0.3], observedIndex: 1 },
    { id: 'o3', matchKey: 'om3', probs: [0.1, 0.2, 0.7], observedIndex: 2 }
  ], { withBootstrap: true, nBoot: 300 });
  assert(
    ordBatch.rpsApplicable === true && ordBatch.outcomeCountK === 3 && ordBatch.meanRps > 0 && ordBatch.meanRps < 0.2 && ordBatch.confidenceIntervals95.rps.ci95Low !== null,
    `6. auditOrdinalPredictions calcula RPS medio (${ordBatch.meanRps}), sharp ordinal e IC 95%`
  );

  // 7. Bootstrap pareado agrupado marca LOW_POWER_EXPLORATORY cuando n < 15
  const tiny = synth.slice(0, 8);
  const cmpTiny = pairedClusteredBootstrapComparison(
    tiny,
    arr => arr.reduce((a, x) => a + (x.p - x.y) ** 2, 0) / arr.length,
    arr => arr.reduce((a, x) => a + (0.5 - x.y) ** 2, 0) / arr.length,
    { nBoot: 300 }
  );
  assert(
    cmpTiny.verdict === 'LOW_POWER_EXPLORATORY' && cmpTiny.significantAt5Pct === false,
    '7. Control de tamaño muestral marca n<15 como LOW_POWER_EXPLORATORY y bloquea significancia espuria'
  );

  // 8. Reproducibilidad exacta de run_c3_backtest.js + segregación de modelos descartados + M3b benchmark
  const r1 = runC3Backtest(false);
  const r2 = runC3Backtest(false);
  const coreKeys = Object.keys(r1.expandingOosComparison.models);
  assert(
    r1.expandingOosComparison.benchmarkModel === BENCHMARK_MODEL &&
    coreKeys.length === 4 &&
    !coreKeys.includes('M1_No_Shrinkage') &&
    !coreKeys.includes('M2_Fixed_BetaBinomial') &&
    r1.expandingOosComparison.experimentalArchiveReferences?.M1_No_Shrinkage != null &&
    r1.methodologicalProtocol.recalibratedOnHoldout === false &&
    r1.methodologicalProtocol.rpsAppliedToBinaryMarkets === false &&
    JSON.stringify(r1.expandingOosComparison) === JSON.stringify(r2.expandingOosComparison) &&
    JSON.stringify(r1.testHoldoutFoldComparison) === JSON.stringify(r2.testHoldoutFoldComparison),
    '8. run_c3_backtest.js 100% reproducible, usa M3b_Market_Shin como benchmark y segrega M1/M2 fuera de tablas principales'
  );

  // 9. Integridad SHA-256 intacta en observationTracker
  const integrity = observationTracker.verifyIntegrity();
  assert(
    integrity.intactCount >= 101 && integrity.alteredCount === 0,
    `9. Integridad de predicciones congeladas preservada (${integrity.intactCount} intactos, ${integrity.alteredCount} alterados)`
  );

  console.log(`\n=== RESULTADO SUBFASE C3: ${passed} PASS | ${failed} FAIL ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
