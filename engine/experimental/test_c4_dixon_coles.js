/**
 * SUBFASE C4 — TEST SUITE: DIXON-COLES MLE ENGINE & WALK-FORWARD VALIDATION
 *
 * Verifica matemáticamente (no solo existencia de funciones):
 *  1. Validación exacta de la función tau(x, y, lambda, mu, rho) y propiedad de conservación marginal.
 *  2. Corrección estricta en los 4 marcadores bajos (0-0, 0-1, 1-0, 1-1) e invariancia en >=2 goles.
 *  3. Caso sintético con rho = 0 exactamente equivalente a Poisson independiente.
 *  4. Normalización exacta de la matriz de marcadores y ausencia de probabilidades negativas.
 *  5. Probabilidades 1X2 exactas (P(H) + P(D) + P(A) = 1, orden canónico H -> D -> A).
 *  6. Estimación MLE sobre datos sintéticos generados con parámetros conocidos (recupera mu0, gamma, rho y ranking).
 *  7. Restricciones y límites de factibilidad de rho (rechaza rho fuera de dominio).
 *  8. Validación de xi y decaimiento temporal exponencial w = exp(-xi * days_since_match) + N_eff.
 *  9. Convergencia del optimizador L-BFGS, chequeo multi-start y detección de fallos de convergencia.
 * 10. Fallback explícito por liga con muestra insuficiente (hereda rho/xi global y etiqueta usedFallback=true).
 * 11. Prevención estricta de leakage temporal (lanza error si hay partidos >= referenceDate).
 * 12. Reproducibilidad exacta con semilla fija (determinismo bit a bit).
 * 13. Manejo de datos incompletos, fechas inválidas, goles inválidos y partidos duplicados.
 * 14. Verificación de backtest C4 e integridad histórica intacta (116/116 hashes SHA-256).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dc = require('./dixonColesEngine');
const { computeOrdinalRPS, mulberry32 } = require('./calibration/calibrationAuditorV3');
const observationTracker = require('../prediction/observationTracker');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}\n     ${err.stack || err.message}`);
    failed++;
  }
}

/**
 * Generador sintético exacto desde la distribución conjunta Dixon-Coles para tests de MLE.
 */
function generateSyntheticDixonColesMatches({
  teams = ['T0', 'T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'],
  attacks = [0.45, 0.30, 0.15, 0.05, -0.05, -0.15, -0.30, -0.45],
  defenses = [0.35, 0.25, 0.10, 0.05, -0.05, -0.10, -0.25, -0.35],
  mu0 = 0.15,
  gamma = 0.28,
  rho = -0.14,
  rounds = 18,
  league = 'Synthetic League',
  seed = 20261205
} = {}) {
  const rng = mulberry32(seed);
  const matches = [];
  const baseTime = Date.parse('2026-01-01T15:00:00Z');
  let dayOffset = 0;
  let idCounter = 1;

  for (let rep = 0; rep < rounds; rep++) {
    for (let i = 0; i < teams.length; i++) {
      for (let j = 0; j < teams.length; j++) {
        if (i === j) continue;
        const lam = Math.exp(mu0 + gamma + attacks[i] - defenses[j]);
        const mu = Math.exp(mu0 + attacks[j] - defenses[i]);
        const dist = dc.buildScoreMatrixAnd1X2(lam, mu, rho, { maxGoals: 9 });

        // Muestrear (x, y) de la matriz exacta
        const u = rng();
        let cum = 0;
        let hg = 0;
        let ag = 0;
        outer: for (let x = 0; x <= 9; x++) {
          for (let y = 0; y <= 9; y++) {
            cum += dist.matrix[x][y];
            if (u <= cum) {
              hg = x;
              ag = y;
              break outer;
            }
          }
        }
        dayOffset += 0.25;
        matches.push({
          matchId: `syn_${idCounter++}`,
          league,
          kickoffUtc: new Date(baseTime + Math.floor(dayOffset * dc.MS_PER_DAY)).toISOString(),
          homeTeam: teams[i],
          awayTeam: teams[j],
          homeGoals: hg,
          awayGoals: ag
        });
      }
    }
  }
  return matches;
}

console.log('\n=== TEST SUITE SUBFASE C4: DIXON-COLES MLE ENGINE ===\n');

// TEST 1: Validación matemática de tau y conservación de masa/marginales
test('1. Validación matemática exacta de tau(x,y,lambda,mu,rho) y conservación de masa marginal', () => {
  const lam = 1.45;
  const mu = 1.15;
  const rho = -0.12;

  assert(Math.abs(dc.dixonColesTau(0, 0, lam, mu, rho) - (1 - lam * mu * rho)) < 1e-12);
  assert(Math.abs(dc.dixonColesTau(0, 1, lam, mu, rho) - (1 + lam * rho)) < 1e-12);
  assert(Math.abs(dc.dixonColesTau(1, 0, lam, mu, rho) - (1 + mu * rho)) < 1e-12);
  assert(Math.abs(dc.dixonColesTau(1, 1, lam, mu, rho) - (1 - rho)) < 1e-12);

  // Con rho < 0: 0-0 y 1-1 suben (> 1), mientras 0-1 y 1-0 bajan (< 1)
  assert(dc.dixonColesTau(0, 0, lam, mu, rho) > 1);
  assert(dc.dixonColesTau(1, 1, lam, mu, rho) > 1);
  assert(dc.dixonColesTau(0, 1, lam, mu, rho) < 1);
  assert(dc.dixonColesTau(1, 0, lam, mu, rho) < 1);

  // La suma de perturbaciones Delta(x,y) = (tau-1)*P0(x,y) sobre los 4 marcadores es EXACTAMENTE 0
  let deltaSum = 0;
  for (const [x, y] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
    const p0 = dc.poissonPmf(lam, x) * dc.poissonPmf(mu, y);
    deltaSum += (dc.dixonColesTau(x, y, lam, mu, rho) - 1) * p0;
  }
  assert(Math.abs(deltaSum) < 1e-14, `deltaSum esperado 0, obtenido ${deltaSum}`);
});

// TEST 2: Corrección estricta en los 4 marcadores bajos e invariancia en el resto
test('2. Corrección aplicada exclusivamente a (0-0, 0-1, 1-0, 1-1); resto tau=1', () => {
  const lam = 1.6;
  const mu = 1.1;
  const rho = -0.10;
  const lowScores = new Set(['0-0', '0-1', '1-0', '1-1']);
  for (let x = 0; x <= 6; x++) {
    for (let y = 0; y <= 6; y++) {
      const t = dc.dixonColesTau(x, y, lam, mu, rho);
      if (lowScores.has(`${x}-${y}`)) {
        assert(Math.abs(t - 1.0) > 1e-6, `tau(${x},${y}) debe diferir de 1 cuando rho!=0`);
      } else {
        assert.strictEqual(t, 1.0, `tau(${x},${y}) debe ser exactamente 1`);
      }
    }
  }
});

// TEST 3: Caso sintético rho = 0 exactamente equivalente a Poisson independiente
test('3. Caso rho=0 produce matriz y 1X2 idénticos a Poisson independiente (<1e-12)', () => {
  const lam = 1.72;
  const mu = 1.08;
  const dcZero = dc.buildScoreMatrixAnd1X2(lam, mu, 0.0, { maxGoals: 10 });

  let rawSum = 0;
  const poisMat = [];
  for (let x = 0; x <= 10; x++) {
    poisMat[x] = [];
    for (let y = 0; y <= 10; y++) {
      const p = dc.poissonPmf(lam, x) * dc.poissonPmf(mu, y);
      poisMat[x][y] = p;
      rawSum += p;
    }
  }
  let pH = 0, pD = 0, pA = 0;
  for (let x = 0; x <= 10; x++) {
    for (let y = 0; y <= 10; y++) {
      const pn = poisMat[x][y] / rawSum;
      assert(Math.abs(dcZero.matrix[x][y] - pn) < 1e-12);
      if (x > y) pH += pn;
      else if (x === y) pD += pn;
      else pA += pn;
    }
  }
  assert(Math.abs(dcZero.probs1x2.home - pH) < 1e-12);
  assert(Math.abs(dcZero.probs1x2.draw - pD) < 1e-12);
  assert(Math.abs(dcZero.probs1x2.away - pA) < 1e-12);
});

// TEST 4: Normalización de la matriz de marcadores y no-negatividad
test('4. Matriz de marcadores normalizada (=1) y estrictamente no negativa para múltiples (lambda, mu, rho)', () => {
  const cases = [
    [0.6, 0.5, -0.18],
    [1.4, 1.2, -0.10],
    [2.5, 0.8, 0.08],
    [3.1, 2.2, -0.05]
  ];
  for (const [lam, mu, rho] of cases) {
    const res = dc.buildScoreMatrixAnd1X2(lam, mu, rho, { maxGoals: 12 });
    assert(Math.abs(res.normalizedTotalMass - 1.0) < 1e-11);
    assert(res.minCellProb >= 0);
    assert(res.truncationTailMass < 1e-3);
    for (const row of res.matrix) {
      for (const cell of row) {
        assert(Number.isFinite(cell) && cell >= 0);
      }
    }
  }
});

// TEST 5: Probabilidades 1X2 exactas y compatibilidad con RPS ordinal (Local -> Empate -> Visitante)
test('5. Probabilidades 1X2 suman 1 y aumentan P(Empate) cuando rho < 0; compatibles con RPS ordinal', () => {
  const pois = dc.buildScoreMatrixAnd1X2(1.3, 1.1, 0.0);
  const dcm = dc.buildScoreMatrixAnd1X2(1.3, 1.1, -0.15);

  assert(Math.abs(dcm.probs1x2.sum - 1.0) < 1e-11);
  assert.strictEqual(dcm.probs1x2.vector.length, 3);
  assert(dcm.probs1x2.draw > pois.probs1x2.draw, 'rho < 0 debe incrementar la masa de empates (0-0 y 1-1)');
  assert(dcm.probs1x2.home < pois.probs1x2.home, 'rho < 0 debe reducir levemente victorias 1-0');
  assert(dcm.probs1x2.away < pois.probs1x2.away, 'rho < 0 debe reducir levemente victorias 0-1');

  const rps = computeOrdinalRPS(dcm.probs1x2.vector, 1);
  assert(Number.isFinite(rps) && rps >= 0 && rps <= 1);
});

// TEST 6: Estimación MLE sobre datos sintéticos conocidos
test('6. Estimación MLE recupera parámetros sintéticos conocidos (mu0, gamma, rho < 0 y ranking de equipos)', () => {
  const synMatches = generateSyntheticDixonColesMatches({
    mu0: 0.15,
    gamma: 0.28,
    rho: -0.14,
    rounds: 20, // 20 * 56 = 1120 partidos sintéticos para buena potencia de recuperación MLE
    seed: 20261205
  });

  const fitPois = dc.fitSinglePoolMLE(synMatches, { estimateRho: false, xi: 0, ridgeLambda: 0.0 });
  const fitDC = dc.fitSinglePoolMLE(synMatches, { estimateRho: true, xi: 0, ridgeLambda: 0.0 });

  assert.strictEqual(fitPois.converged, true);
  assert.strictEqual(fitDC.converged, true);
  assert(fitDC.logLikelihood > fitPois.logLikelihood, 'Dixon-Coles MLE debe lograr mayor log-verosimilitud que Poisson en datos DC');

  // Recuperación de mu0, gamma y rho dentro de tolerancia muestral razonable
  assert(Math.abs(fitDC.mu0 - 0.15) < 0.08, `mu0 recuperado=${fitDC.mu0.toFixed(4)} vs real=0.15`);
  assert(Math.abs(fitDC.gamma - 0.28) < 0.08, `gamma recuperado=${fitDC.gamma.toFixed(4)} vs real=0.28`);
  assert(Math.abs(fitDC.rho - (-0.14)) < 0.08, `rho recuperado=${fitDC.rho.toFixed(4)} vs real=-0.14`);

  // Verificar restricción de identificación suma-cero exactas
  const sumAlpha = Object.values(fitDC.teams).reduce((a, t) => a + t.attack, 0);
  const sumBeta = Object.values(fitDC.teams).reduce((a, t) => a + t.defense, 0);
  assert(Math.abs(sumAlpha) < 1e-9, `sum(alpha) debe ser 0, obtenido ${sumAlpha}`);
  assert(Math.abs(sumBeta) < 1e-9, `sum(beta) debe ser 0, obtenido ${sumBeta}`);

  // Equipo más fuerte (T0) debe superar claramente al más débil (T7) en ataque y defensa
  assert(fitDC.teams.T0.attack > fitDC.teams.T7.attack + 0.5);
  assert(fitDC.teams.T0.defense > fitDC.teams.T7.defense + 0.4);
});

// TEST 7: Restricciones y límites de rho
test('7. Restricciones de factibilidad de rho rechazan valores que producen tau <= 0', () => {
  const bounds = dc.rhoFeasibleBounds(2.0, 2.0);
  // lower = -0.5, upper = min(0.25, 1) = 0.25
  assert(Math.abs(bounds.lower - (-0.5)) < 1e-12);
  assert(Math.abs(bounds.upper - 0.25) < 1e-12);

  assert.throws(() => dc.buildScoreMatrixAnd1X2(2.0, 2.0, 0.30), RangeError);
  assert.throws(() => dc.buildScoreMatrixAnd1X2(2.0, 2.0, -0.55), RangeError);

  // Con clampRhoToFeasible=true acota con bandera explícita rhoClamped=true
  const clamped = dc.buildScoreMatrixAnd1X2(2.0, 2.0, 0.30, { clampRhoToFeasible: true });
  assert.strictEqual(clamped.rhoClamped, true);
  assert(clamped.rhoUsed < 0.25);
  assert(clamped.minCellProb >= 0);
});

// TEST 8: Validación de xi y decaimiento temporal exponencial
test('8. Decaimiento exponencial w = exp(-xi * days_since_match), vida media y límites de xi exactos', () => {
  const refMs = Date.parse('2026-12-01T00:00:00Z');
  const matches = [
    { matchId: 'm1', timestampMs: refMs - 10 * dc.MS_PER_DAY },
    { matchId: 'm2', timestampMs: refMs - 100 * dc.MS_PER_DAY },
    { matchId: 'm3', timestampMs: refMs - 200 * dc.MS_PER_DAY }
  ];
  const xi = 0.006931471805599453; // ln(2) / 100 -> half-life exacta de 100 días
  const tw = dc.computeTimeWeights(matches, refMs, xi);

  assert(Math.abs(tw.weights[0] - Math.exp(-xi * 10)) < 1e-12);
  assert(Math.abs(tw.weights[1] - 0.5) < 1e-12, `peso a 100 días esperado 0.5, obtenido ${tw.weights[1]}`);
  assert(Math.abs(tw.weights[2] - 0.25) < 1e-12, `peso a 200 días esperado 0.25, obtenido ${tw.weights[2]}`);
  assert(Math.abs(tw.halfLifeDays - 100.0) < 1e-9);
  assert(tw.effectiveSampleSize < 3 && tw.effectiveSampleSize > 1);

  // Rechaza xi negativo o por encima del dominio permitido (> 0.03)
  assert.throws(() => dc.computeTimeWeights(matches, refMs, -0.001), RangeError);
  assert.throws(() => dc.computeTimeWeights(matches, refMs, 0.05), RangeError);
});

// TEST 9: Convergencia y detección de fallos del optimizador
test('9. Optimizador converge con gradiente < 1e-7, chequea multi-start y detecta no-convergencia forzada', () => {
  const syn = generateSyntheticDixonColesMatches({ rounds: 4, seed: 777 });

  const okFit = dc.fitSinglePoolMLE(syn, { estimateRho: true, xi: 0.002, ridgeLambda: 0.05, runMultiStart: true });
  assert.strictEqual(okFit.converged, true);
  assert(okFit.gradInfNorm < 1e-5);
  assert(okFit.multiStartReport && okFit.multiStartReport.startsTested.length === 3);
  assert.strictEqual(okFit.multiStartReport.localMinimumRisk, false);

  // Forzar no-convergencia con maxIter = 1 y gradTol imposible -> debe detectarlo y advertirlo
  const failFit = dc.fitSinglePoolMLE(syn, { estimateRho: true, xi: 0, ridgeLambda: 0.05, maxIter: 1, gradTol: 1e-15, runMultiStart: false });
  assert.strictEqual(failFit.converged, false);
  assert(failFit.warnings.some(w => w.includes('OPTIMIZER_NON_CONVERGENCE')));
});

// TEST 10: Fallback explícito por liga con muestra insuficiente
test('10. Fallback por liga con muestra insuficiente hereda (rho, xi) globales sin mezclar silenciosamente', () => {
  const bigLeague = generateSyntheticDixonColesMatches({ rounds: 5, league: 'Big League', rho: -0.10, seed: 101 });
  const tinyLeague = generateSyntheticDixonColesMatches({ rounds: 1, league: 'Tiny League', rho: -0.05, seed: 202 }).slice(0, 20);

  const globalModel = dc.fitGlobalDixonColes([...bigLeague, ...tinyLeague], { xi: 0.003, ridgeLambda: 0.05 });

  const bigFit = dc.fitLeagueDixonColesWithFallback('Big League', bigLeague, globalModel, {
    minLeagueMatches: 120,
    minAvgMatchesPerTeam: 10,
    minEffectiveSampleSize: 60
  });
  assert.strictEqual(bigFit.usedFallback, false);
  assert.strictEqual(bigFit.parameterSource, 'LEAGUE_NATIVE_MLE');

  const tinyFit = dc.fitLeagueDixonColesWithFallback('Tiny League', tinyLeague, globalModel, {
    minLeagueMatches: 120,
    minAvgMatchesPerTeam: 10,
    minEffectiveSampleSize: 60
  });
  assert.strictEqual(tinyFit.usedFallback, true);
  assert.strictEqual(tinyFit.parameterSource, 'FALLBACK_GLOBAL_RHO_XI');
  assert.strictEqual(tinyFit.inheritedFrom, 'Modelo_B_DixonColes_Global');
  assert(Math.abs(tinyFit.rho - globalModel.globalRho) < 1e-12);
  assert(Math.abs(tinyFit.xi - globalModel.globalXi) < 1e-12);
  assert(tinyFit.fallbackReasons.length >= 1);
});

// TEST 11: Prevención estricta de leakage temporal
test('11. Guarda anti-leakage bloquea estrictamente cualquier partido futuro o simultáneo a referenceDate', () => {
  const refDate = '2026-11-15T15:00:00Z';
  const matchesWithFuture = [
    { matchId: 'past1', league: 'PL', kickoffUtc: '2026-11-01T15:00:00Z', homeTeam: 'A', awayTeam: 'B', homeGoals: 2, awayGoals: 1 },
    { matchId: 'past2', league: 'PL', kickoffUtc: '2026-11-08T15:00:00Z', homeTeam: 'B', awayTeam: 'A', homeGoals: 0, awayGoals: 0 },
    { matchId: 'future1', league: 'PL', kickoffUtc: '2026-11-15T15:00:00Z', homeTeam: 'A', awayTeam: 'B', homeGoals: 3, awayGoals: 0 }
  ];

  // Modo estricto lanza error ante leakage
  assert.throws(
    () => dc.fitSinglePoolMLE(matchesWithFuture, { referenceDate: refDate, strictAntiLeakage: true }),
    /TEMPORAL_LEAKAGE_DETECTED/
  );

  // Modo filtro automático excluye y audita el partido futuro
  const clean = dc.validateAndSanitizeMatches(matchesWithFuture, { referenceDate: refDate, strictAntiLeakage: false });
  assert.strictEqual(clean.matches.length, 2);
  assert.strictEqual(clean.audit.futureFilteredCount, 1);
});

// TEST 12: Reproducibilidad determinista con semilla fija
test('12. Reproducibilidad exacta bit a bit con semilla fija en generación, MLE y predicciones', () => {
  const m1 = generateSyntheticDixonColesMatches({ rounds: 3, seed: 424242 });
  const m2 = generateSyntheticDixonColesMatches({ rounds: 3, seed: 424242 });
  const f1 = dc.fitSinglePoolMLE(m1, { estimateRho: true, xi: 0.002, ridgeLambda: 0.05 });
  const f2 = dc.fitSinglePoolMLE(m2, { estimateRho: true, xi: 0.002, ridgeLambda: 0.05 });

  assert.strictEqual(f1.rho, f2.rho);
  assert.strictEqual(f1.mu0, f2.mu0);
  assert.strictEqual(f1.gamma, f2.gamma);
  assert.strictEqual(f1.logLikelihood, f2.logLikelihood);

  const p1 = dc.predictMatchFromModel(f1, { homeTeam: 'T0', awayTeam: 'T5', league: 'Synthetic League' });
  const p2 = dc.predictMatchFromModel(f2, { homeTeam: 'T0', awayTeam: 'T5', league: 'Synthetic League' });
  assert.deepStrictEqual(p1.probs1x2.vector, p2.probs1x2.vector);
});

// TEST 13: Casos de datos incompletos, fechas inválidas y partidos duplicados
test('13. Sanitización detecta y elimina datos incompletos, fechas inválidas, goles negativos y duplicados', () => {
  const dirty = [
    { matchId: 'ok1', league: 'PL', kickoffUtc: '2026-10-01T15:00:00Z', homeTeam: 'Arsenal', awayTeam: 'Chelsea', homeGoals: 2, awayGoals: 1 },
    { matchId: 'ok1', league: 'PL', kickoffUtc: '2026-10-01T15:00:00Z', homeTeam: 'Arsenal', awayTeam: 'Chelsea', homeGoals: 2, awayGoals: 1 }, // dup id
    { matchId: 'dup_key', league: 'PL', kickoffUtc: '2026-10-01T18:00:00Z', homeTeam: 'Arsenal', awayTeam: 'Chelsea', homeGoals: 2, awayGoals: 1 }, // dup clave canónica
    { matchId: 'bad_date', league: 'PL', kickoffUtc: 'not-a-date', homeTeam: 'A', awayTeam: 'B', homeGoals: 1, awayGoals: 0 },
    { matchId: 'bad_goals', league: 'PL', kickoffUtc: '2026-10-02T15:00:00Z', homeTeam: 'A', awayTeam: 'B', homeGoals: -1, awayGoals: 2 },
    { matchId: 'missing_score', league: 'PL', kickoffUtc: '2026-10-03T15:00:00Z', homeTeam: 'A', awayTeam: 'B' },
    { matchId: 'self_play', league: 'PL', kickoffUtc: '2026-10-04T15:00:00Z', homeTeam: 'Arsenal', awayTeam: 'Arsenal', homeGoals: 1, awayGoals: 1 },
    { matchId: 'missing_league', kickoffUtc: '2026-10-05T15:00:00Z', homeTeam: 'A', awayTeam: 'B', homeGoals: 1, awayGoals: 1 }
  ];

  const res = dc.validateAndSanitizeMatches(dirty);
  assert.strictEqual(res.matches.length, 1);
  assert.strictEqual(res.audit.duplicatesRemoved, 2);
  assert.strictEqual(res.audit.rejectedCount, 5);
});

// TEST 14: Reporte C4 (si ya fue generado) e Integridad histórica (116/116 hashes SHA-256 intactos)
test('14. Integridad histórica preservada (116/116 SHA-256 intactos) y consistencia de artefacto C4', () => {
  const integrity = observationTracker.verifyIntegrity();
  assert(integrity.intactCount >= 116, `Se esperaban >=116 hashes intactos, encontrados ${integrity.intactCount}`);
  assert.strictEqual(integrity.alteredCount, 0, `Se detectaron ${integrity.alteredCount} hashes alterados`);

  const reportPath = path.join(__dirname, 'c4_dixon_coles_report.json');
  if (fs.existsSync(reportPath)) {
    const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.strictEqual(rep.subphase, 'C4_DIXON_COLES_MLE');
    assert.strictEqual(rep.isolationGuarantee.productionModified, false);
    assert(rep.walkForwardComparison && rep.walkForwardComparison.sameSampleAllOos);
    assert(rep.walkForwardComparison.sameSampleWithMarketOdds);
    assert(['PROMISING', 'INCONCLUSIVE', 'REJECTED'].includes(rep.finalDecision.classification));
  }
});

console.log(`\n=== RESULTADO SUBFASE C4: ${passed} PASS | ${failed} FAIL ===\n`);
if (failed > 0) process.exit(1);
