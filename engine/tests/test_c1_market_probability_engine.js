/**
 * SUITE DE PRUEBAS UNITARIAS — SUBFASE C1 (MARKET PROBABILITY ENGINE: SHIN 1993 VS PROPORCIONAL)
 *
 * Verifica:
 * 1. Coherencia de Kolmogorov (suma exacta = 1.0, probabilidades en (0,1)) en libros 2-way, 3-way y 6-way.
 * 2. Exactitud de la ecuación de equilibrio de Shin (1993) / Štrumbelj (2014):
 *      q_i = sqrt(beta * (z * p_i + (1 - z) * p_i^2)), residuo < 1e-11.
 * 3. Propiedad de simetría exacta: cuotas iguales -> Shin === Proporcional === 1/n.
 * 4. Corrección monotónica del sesgo favorite-longshot: favorito sube y underdog baja bajo Shin.
 * 5. Manejo seguro de overround cero/negativo (arbitraje) y validación de entradas inválidas.
 * 6. Reconstrucción single-sided etiquetada explícitamente (sin hacerse pasar por cuota observada).
 * 7. Reproducibilidad exacta del backtest C1 (Benchmark A + Benchmark B) en dos corridas consecutivas.
 * 8. Inmutabilidad del ledger histórico y hashes SHA-256 intactos en observationTracker.
 */

'use strict';

const {
  devigProportional,
  devigShin,
  compareDevigMethods,
  devigSingleSidedReconstructed,
  evaluateDistanceToSharp
} = require('../experimental/calibration/marketProbabilityEngine');
const { runC1Backtest } = require('../experimental/calibration/run_c1_backtest');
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
  console.log('\n=== TEST SUITE SUBFASE C1: MARKET PROBABILITY ENGINE (SHIN 1993) ===\n');

  // 1. Coherencia de Kolmogorov + residuo de equilibrio Shin en 2-way, 3-way y 6-way
  const books = [
    [1.83, 2.03],
    [1.13, 9.0, 15.0],
    [1.40, 2.75],
    [2.50, 3.40, 4.20, 6.50, 11.0, 21.0]
  ];
  let allCoherent = true;
  for (const vec of books) {
    const pProp = devigProportional(vec);
    const pShin = devigShin(vec);
    const sumProp = pProp.probabilities.reduce((a, b) => a + b, 0);
    const sumShin = pShin.probabilities.reduce((a, b) => a + b, 0);
    if (
      Math.abs(sumProp - 1) > 1e-12 ||
      Math.abs(sumShin - 1) > 1e-12 ||
      pShin.maxEquilibriumResidual > 1e-11 ||
      pShin.z <= 0 ||
      pShin.z >= 1 ||
      pShin.probabilities.some(p => p <= 0 || p >= 1)
    ) {
      allCoherent = false;
    }
  }
  assert(allCoherent, '1. Coherencia de Kolmogorov (sum=1) y residuo de equilibrio Shin < 1e-11 en libros 2-way, 3-way y 6-way');

  // 2. Simetría exacta en cuotas iguales
  const sym2 = compareDevigMethods([1.91, 1.91], ['Over', 'Under']);
  const sym3 = compareDevigMethods([2.80, 2.80, 2.80], ['A', 'B', 'C']);
  assert(
    Math.abs(sym2.outcomes[0].pShin - 0.5) < 1e-10 &&
    sym2.maxAbsDiffPp === 0 &&
    Math.abs(sym3.outcomes[0].pShin - 1 / 3) < 1e-6 &&
    sym3.maxAbsDiffPp === 0,
    '2. Simetría exacta: en mercados equiprobables Shin coincide con Proporcional (delta = 0.000 pp)'
  );

  // 3. Corrección favorite-longshot en libro asimétrico real (Barcelona vs Celta Bet365: 1.13 / 9.00 / 15.00)
  const barca = compareDevigMethods([1.13, 9.0, 15.0], ['Barcelona', 'Empate', 'Celta']);
  assert(
    barca.outcomes[0].pShin > barca.outcomes[0].pProportional &&
    barca.outcomes[1].pShin < barca.outcomes[1].pProportional &&
    barca.outcomes[2].pShin < barca.outcomes[2].pProportional &&
    barca.outcomes[0].deltaPp > 1.5,
    `3. Favorite-longshot bias corregido en Barcelona 1X2 (favorito +${barca.outcomes[0].deltaPp} pp, longshot ${barca.outcomes[2].deltaPp} pp, z=${barca.shinZ})`
  );

  // 4. Manejo seguro de overround <= 1 (arbitraje / zero-vig)
  const arb = devigShin([2.10, 2.10]);
  const zeroVig = devigShin([2.0, 2.0]);
  assert(
    arb.z === 0 && Math.abs(arb.probabilities[0] - 0.5) < 1e-12 &&
    zeroVig.z === 0 && Math.abs(zeroVig.probabilities[0] - 0.5) < 1e-12,
    '4. Manejo seguro de overround cero y negativo (z=0, normalización exacta)'
  );

  // 5. Rechazo de entradas inválidas
  let invalidRejected = 0;
  for (const bad of [[1.5], [1.0, 2.0], [NaN, 2.0], [-1.5, 2.0], []]) {
    try { devigShin(bad); } catch { invalidRejected++; }
  }
  assert(invalidRejected === 5, '5. Validación estricta rechaza 5/5 vectores de cuotas inválidos');

  // 6. Reconstrucción single-sided etiquetada explícitamente
  const ss = devigSingleSidedReconstructed(1.23, 1.06);
  assert(
    ss.mode === 'single_sided_reconstructed' &&
    ss.pShin > ss.pProportional &&
    ss.reconstructedOppositeOdds > 3.5,
    `6. Reconstrucción single-sided en cuota Escalera @1.23 (Prop=${(ss.pProportional * 100).toFixed(2)}% vs Shin=${(ss.pShin * 100).toFixed(2)}%, delta=+${ss.deltaPp} pp)`
  );

  // 7. Métricas de distancia a sharp (MAE / KL = 0 cuando pHat === pRef)
  const dist0 = evaluateDistanceToSharp([0.6, 0.4], [0.6, 0.4]);
  const dist1 = evaluateDistanceToSharp([0.55, 0.45], [0.6, 0.4]);
  assert(
    dist0.mae === 0 && dist0.klDivergence === 0 && dist1.mae > 0 && dist1.klDivergence > 0,
    '7. Evaluador de distancia a sharp (MAE, RMSE, KL-Divergence) exacto y no negativo'
  );

  // 8. Reproducibilidad determinista del backtest C1 (sin escribir disco en test)
  const r1 = runC1Backtest(false);
  const r2 = runC1Backtest(false);
  assert(
    r1.benchmarkA_exactFullBook.totalCompleteBookQuotes > 100 &&
    r1.benchmarkB_historicalSingleSidedSensitivity.sampleSize === 161 &&
    JSON.stringify(r1.benchmarkA_exactFullBook) === JSON.stringify(r2.benchmarkA_exactFullBook) &&
    JSON.stringify(r1.benchmarkB_historicalSingleSidedSensitivity) === JSON.stringify(r2.benchmarkB_historicalSingleSidedSensitivity),
    `8. Backtest C1 100% determinista y reproducible (${r1.benchmarkA_exactFullBook.totalCompleteBookQuotes} libros exactos + ${r1.benchmarkB_historicalSingleSidedSensitivity.sampleSize} picks históricos)`
  );

  // 9. Integridad SHA-256 intacta en observationTracker (sin alterar predicciones congeladas)
  const integrity = observationTracker.verifyIntegrity();
  assert(
    integrity.intactCount >= 101 && integrity.alteredCount === 0,
    `9. Integridad de predicciones congeladas preservada (${integrity.intactCount} intactos, ${integrity.alteredCount} alterados)`
  );

  console.log(`\n=== RESULTADO SUBFASE C1: ${passed} PASS | ${failed} FAIL ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
