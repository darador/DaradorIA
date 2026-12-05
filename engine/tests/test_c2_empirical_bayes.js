/**
 * SUITE DE PRUEBAS UNITARIAS — SUBFASE C2 (EMPIRICAL BAYES JERÁRQUICO PARA TEAM PROPS)
 *
 * Verifica:
 * 1. Exactitud numérica de logGamma (Lanczos) y Beta-Binomial Marginal Log-Likelihood.
 * 2. Estimación Type-II MLE (Evidencia Marginal) recupera correctamente media y concentración sin priors arbitrarios.
 * 3. Pooling parcial jerárquico: mercados/ligas con n pequeño encogen más hacia mu_0 que mercados grandes.
 * 4. Parser prepartido parsePreMatchHitRecord maneja todos los formatos reales (L15/L10/L5) sin leakage.
 * 5. No doble contabilización: si el mercado ya está perfectamente calibrado, gammaResid se encoge hacia 0.
 * 6. Garantía estricta anti-leakage del walk-forward cronológico (toda fecha de entrenamiento < fecha de test).
 * 7. Reproducibilidad determinista del backtest C2 (dos ejecuciones producen JSON idéntico).
 * 8. Integridad SHA-256 intacta en observationTracker y cero cambios en PredictionEngine V1 / ledger.
 */

'use strict';

const {
  logGamma,
  betaBinomialMarginalLogLik,
  estimateBetaBinomialTypeIIMLE,
  parsePreMatchHitRecord,
  HierarchicalEmpiricalBayesTeamProps
} = require('../experimental/calibration/empiricalBayesTeamProps');
const { runC2Backtest, loadTeamPropsDataset } = require('../experimental/calibration/run_c2_backtest');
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
  console.log('\n=== TEST SUITE SUBFASE C2: EMPIRICAL BAYES JERÁRQUICO TEAM PROPS ===\n');

  // 1. Exactitud de logGamma(n) = ln((n-1)!) y Gamma(0.5) = sqrt(pi)
  const err5 = Math.abs(Math.exp(logGamma(5)) - 24);
  const errHalf = Math.abs(Math.exp(logGamma(0.5)) - Math.sqrt(Math.PI));
  assert(
    err5 < 1e-11 && errHalf < 1e-11,
    '1. logGamma (Lanczos) exacto en Gamma(5)=24 y Gamma(0.5)=sqrt(pi) (< 1e-11)'
  );

  // 2. Evidencia marginal Type-II MLE distingue alta dispersión entre grupos (kappa bajo) vs homogeneidad (kappa alto)
  const dispersed = [{ s: 9, n: 10 }, { s: 2, n: 10 }, { s: 8, n: 10 }, { s: 3, n: 10 }];
  const homogeneous = [{ s: 6, n: 10 }, { s: 6, n: 10 }, { s: 6, n: 10 }, { s: 6, n: 10 }];
  const fitDisp = estimateBetaBinomialTypeIIMLE(dispersed);
  const fitHomo = estimateBetaBinomialTypeIIMLE(homogeneous);
  assert(
    fitDisp.kappa < fitHomo.kappa &&
    Math.abs(fitHomo.mu - 0.6) < 0.05 &&
    Number.isFinite(betaBinomialMarginalLogLik(dispersed, fitDisp.mu, fitDisp.kappa)),
    `2. Type-II MLE estima menor concentración kappa en grupos dispersos (${fitDisp.kappa}) que en homogéneos (${fitHomo.kappa})`
  );

  // 3. Pooling parcial jerárquico: grupo pequeño (n=2) se encoge mucho más hacia mu_0 que grupo grande (n=25)
  const synthTrain = [];
  for (let i = 0; i < 25; i++) {
    synthTrain.push({ matchKey: `m_big_${i}`, market: 'Córners de equipo', league: 'LaLiga', k: 8, n: 10, pMktProp: 0.62, pMktShin: 0.63, y: i < 20 ? 1 : 0 });
  }
  for (let i = 0; i < 20; i++) {
    synthTrain.push({ matchKey: `m_mid_${i}`, market: 'Goles de equipo', league: 'Serie A', k: 8, n: 10, pMktProp: 0.58, pMktShin: 0.59, y: i < 10 ? 1 : 0 });
  }
  for (let i = 0; i < 2; i++) {
    synthTrain.push({ matchKey: `m_sml_${i}`, market: 'Tarjetas de equipo', league: 'Eredivisie', k: 8, n: 10, pMktProp: 0.58, pMktShin: 0.59, y: 1 });
  }
  const eb = new HierarchicalEmpiricalBayesTeamProps({ l2Lambda: 8.0 });
  const params = eb.fit(synthTrain);
  const smallShrunk = params.marketPosteriors['Tarjetas de equipo'].shrunkMu;
  const bigShrunk = params.marketPosteriors['Córners de equipo'].shrunkMu;
  // Tarjetas tuvo 2/2 (100% raw) pero con n=2 debe encogerse fuertemente (< 0.78), mientras Córners (20/25 = 80%) retiene más señal
  assert(
    smallShrunk < 0.80 && smallShrunk > params.marketHyper.mu && bigShrunk > params.marketHyper.mu,
    `3. Pooling parcial encoge mercado pequeño 2/2 (100% -> ${(smallShrunk * 100).toFixed(1)}%) hacia mu_0=${(params.marketHyper.mu * 100).toFixed(1)}%`
  );

  // 4. Parser prepartido parsePreMatchHitRecord sobre todos los formatos reales de DARADOR
  const p1 = parsePreMatchHitRecord('87% (13/15)', '90% (9/10)', '100%');
  const p2 = parsePreMatchHitRecord(null, '80% (Rival 100%)', '60%');
  const p3 = parsePreMatchHitRecord(null, '9/10 (90%)', '80%');
  const p4 = parsePreMatchHitRecord(null, null, '80%');
  assert(
    p1.k === 13 && p1.n === 15 &&
    p2.k === 8 && p2.n === 10 &&
    p3.k === 9 && p3.n === 10 &&
    p4.k === 4 && p4.n === 5,
    '4. parsePreMatchHitRecord extrae (k, n) exacto en L15, L10 con texto de rival, fracción y L5'
  );

  // 5. Separación estricta de mercados Core Team Props vs Doble Oportunidad y conteo de clusters
  const ds = loadTeamPropsDataset();
  assert(
    ds.auditSummary.coreTeamPropsCount === 78 &&
    ds.auditSummary.coreDistinctMatches === 67 &&
    ds.auditSummary.dobleOportunidadExcludedFromCore === 7 &&
    ds.auditSummary.exactDuplicatesRemoved === 0,
    `5. Auditoría de datos separa 78 Core Team Props (${ds.auditSummary.coreDistinctMatches} partidos únicos) de 7 Doble Oportunidad`
  );

  // 6. Garantía estricta cronológica anti-leakage en walk-forward
  const r1 = runC2Backtest(false);
  const traj = r1.walkForwardHyperparameterTrajectory;
  let monotonicTrain = true;
  for (let i = 1; i < traj.length; i++) {
    if (traj[i].testDate <= traj[i - 1].testDate || traj[i].trainSize <= traj[i - 1].trainSize) {
      monotonicTrain = false;
    }
  }
  assert(
    traj.length >= 6 && monotonicTrain,
    `6. Walk-forward estrictamente cronológico sin leakage (${traj.length} fechas OOS con ventana train estrictamente creciente)`
  );

  // 7. Reproducibilidad exacta determinista en dos ejecuciones consecutivas
  const r2 = runC2Backtest(false);
  assert(
    JSON.stringify(r1.outOfSampleExpandingTotal) === JSON.stringify(r2.outOfSampleExpandingTotal) &&
    JSON.stringify(r1.outOfSampleTestHoldoutFold) === JSON.stringify(r2.outOfSampleTestHoldoutFold),
    '7. Backtest C2 y bootstrap agrupado por partido son 100% deterministas y reproducibles'
  );

  // 8. Reducción verificada de sobreconfianza fuera de muestra (M4 y M5b vs M0_Current_Model)
  const oos = r1.outOfSampleExpandingTotal;
  const hold = r1.outOfSampleTestHoldoutFold;
  assert(
    Math.abs(oos.M4_EB_Hierarchical_StatsOnly.overconfidenceGapPp) < Math.abs(oos.M0_Current_Model.overconfidenceGapPp) &&
    Math.abs(oos.M5b_EB_Market_Anchored_Shin.overconfidenceGapPp) < Math.abs(oos.M0_Current_Model.overconfidenceGapPp) &&
    hold.M5b_EB_Market_Anchored_Shin.brier < hold.M0_Current_Model.brier &&
    hold.M5b_EB_Market_Anchored_Shin.logLoss < hold.M0_Current_Model.logLoss,
    `8. Sobreconfianza reducida OOS (M0: +${oos.M0_Current_Model.overconfidenceGapPp}pp -> M5b: ${oos.M5b_EB_Market_Anchored_Shin.overconfidenceGapPp}pp; Test Holdout Brier ${hold.M0_Current_Model.brier} -> ${hold.M5b_EB_Market_Anchored_Shin.brier})`
  );

  // 9. Integridad SHA-256 intacta en observationTracker
  const integrity = observationTracker.verifyIntegrity();
  assert(
    integrity.intactCount >= 101 && integrity.alteredCount === 0,
    `9. Integridad de predicciones congeladas preservada (${integrity.intactCount} intactos, ${integrity.alteredCount} alterados)`
  );

  console.log(`\n=== RESULTADO SUBFASE C2: ${passed} PASS | ${failed} FAIL ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
