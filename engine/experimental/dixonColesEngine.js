/**
 * SUBFASE C4 — DIXON-COLES MLE ENGINE (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Motor experimental de predicción de marcadores y probabilidades 1X2 basado en
 * Dixon & Coles (1997), "Modelling Association Football Scores and Inefficiencies
 * in the Football Betting Market", Journal of the Royal Statistical Society:
 * Series C (Applied Statistics), 46(2), 265–280.
 *
 * Arquitectura matemática implementada:
 * 1. Tasas esperadas de goles:
 *      lambda_k = exp(mu0 + gamma + alpha_home - beta_away)
 *      mu_k     = exp(mu0 + alpha_away - beta_home)
 *    con restricciones de identificación suma-cero:
 *      sum_i alpha_i = 0,  sum_i beta_i = 0
 *    (más modo diagnóstico opcional `venue_split` con alphaH, alphaA, betaH, betaA).
 *
 * 2. Corrección de dependencia para marcadores bajos tau(x, y, lambda, mu, rho):
 *      (0,0): 1 - lambda * mu * rho
 *      (0,1): 1 + lambda * rho
 *      (1,0): 1 + mu * rho
 *      (1,1): 1 - rho
 *      otro : 1
 *    Restricción de positividad estricta:
 *      max(-1/lambda, -1/mu) < rho < min(1/(lambda*mu), 1)
 *
 * 3. Decaimiento temporal exponencial (unidad: días):
 *      w_k(xi) = exp(-xi * days_since_match),  days_since_match >= 0,  xi in [0, 0.03]
 *    Estimación de xi mediante verosimilitud predictiva secuencial cronológica
 *    (Prequential Profile Log-Likelihood, Dixon & Coles 1997 §4.2), evitando el
 *    colapso trivial de maximizar la log-verosimilitud ponderada in-sample sobre xi.
 *
 * 4. Estimación MLE:
 *    - Etapa 1: Poisson independiente (estrictamente cóncava bajo penalización L2 >= 0)
 *      vía L-BFGS con gradiente analítico exacto y búsqueda de línea de Armijo.
 *    - Etapa 2: Dixon-Coles conjunto sobre (alpha, beta, mu0, gamma, rho) con gradientes
 *      analíticos exactos de log(tau), barrera de factibilidad y chequeo multi-start
 *      (rho0 in {0, -0.08, +0.04}) para detectar mínimos locales.
 *
 * 5. Control de calidad y fallback explícito:
 *    - Validación estricta de fechas, marcadores, duplicados, parámetros y normalización.
 *    - Guarda anti-leakage temporal estricta (rechaza partidos con fecha >= referenceDate).
 *    - Fallback explícito documentado cuando una liga carece de historial suficiente.
 *
 * RESTRICCIÓN INVIOLABLE: 100% aislado en engine/experimental/. NO modifica
 * PredictionEngine V1, RiskManager, aprobaciones ni ledger histórico.
 */

'use strict';

const MS_PER_DAY = 86400000;
const EPS_TAU = 1e-7;
const DEFAULT_MAX_GOALS = 10;
const DEFAULT_RHO_BOUNDS = { min: -0.35, max: 0.35 };
const DEFAULT_XI_BOUNDS = { min: 0.0, max: 0.03 };

/**
 * Hiperparámetros y umbrales explícitos de gobernanza (documentados en C4_DIXON_COLES_REPORT.md).
 * - ridgeLambda = 0.05: regularización L2 débil sobre alpha_i y beta_i (equivale a un prior
 *   Gaussiano N(0, sigma^2 = 10) en log-tasa, que evita divergencia de parámetros para equipos
 *   con 0 goles concedidos o muy pocos partidos sin distorsionar el MLE en muestras grandes).
 * - minLeagueMatches = 120, minAvgMatchesPerTeam = 10, minEffectiveSampleSize = 60:
 *   umbrales mínimos para autorizar estimación independiente (rho_L, xi_L) por liga.
 */
const DEFAULT_CONFIG = {
  maxGoals: DEFAULT_MAX_GOALS,
  ridgeLambda: 0.05,
  rhoMin: DEFAULT_RHO_BOUNDS.min,
  rhoMax: DEFAULT_RHO_BOUNDS.max,
  xiMin: DEFAULT_XI_BOUNDS.min,
  xiMax: DEFAULT_XI_BOUNDS.max,
  maxIter: 250,
  gradTol: 1e-7,
  funcTol: 1e-11,
  lbfgsMemory: 10,
  minLeagueMatches: 120,
  minAvgMatchesPerTeam: 10,
  minEffectiveSampleSize: 60,
  minUniqueTeams: 8,
  xiGrid: [0.0, 0.001, 0.002, 0.0035, 0.005, 0.0075, 0.01, 0.015, 0.02]
};

// Precomputar log(k!) para k = 0..40 para precisión y velocidad
const LOG_FACTORIAL = new Float64Array(41);
for (let k = 1; k < LOG_FACTORIAL.length; k++) {
  LOG_FACTORIAL[k] = LOG_FACTORIAL[k - 1] + Math.log(k);
}

function logFactorial(k) {
  if (!Number.isInteger(k) || k < 0) {
    throw new RangeError(`logFactorial requiere entero >= 0, recibido: ${k}`);
  }
  if (k < LOG_FACTORIAL.length) return LOG_FACTORIAL[k];
  let acc = LOG_FACTORIAL[LOG_FACTORIAL.length - 1];
  for (let i = LOG_FACTORIAL.length; i <= k; i++) acc += Math.log(i);
  return acc;
}

function round(val, digits = 6) {
  if (!Number.isFinite(val)) return null;
  const f = Math.pow(10, digits);
  return Math.round(val * f) / f;
}

function parseTimestampMs(dateInput) {
  if (typeof dateInput === 'number' && Number.isFinite(dateInput)) {
    return dateInput;
  }
  if (dateInput instanceof Date) {
    const t = dateInput.getTime();
    return Number.isFinite(t) ? t : NaN;
  }
  if (typeof dateInput === 'string' && dateInput.trim().length > 0) {
    const t = Date.parse(dateInput);
    return Number.isFinite(t) ? t : NaN;
  }
  return NaN;
}

// ============================================================================
// 1. VALIDACIÓN Y SANITIZACIÓN DE PARTIDOS HISTÓRICOS
// ============================================================================

/**
 * Valida y limpia un listado de partidos históricos:
 * - Verifica homeTeam, awayTeam, league, fecha válida, goles enteros >= 0.
 * - Rechaza auto-partidos (home === away).
 * - Detecta y elimina duplicados por matchId o por clave canónica (fecha+liga+home+away).
 * - Si se provee `referenceDate` (anti-leakage), excluye y reporta cualquier partido
 *   con timestamp >= referenceDateMs.
 */
function validateAndSanitizeMatches(rawMatches, options = {}) {
  const referenceMs = options.referenceDate !== undefined && options.referenceDate !== null
    ? parseTimestampMs(options.referenceDate)
    : null;
  const strictAntiLeakage = options.strictAntiLeakage === true;

  if (!Array.isArray(rawMatches)) {
    throw new TypeError('rawMatches debe ser un array de partidos.');
  }

  const valid = [];
  const rejected = [];
  const duplicates = [];
  const futureFiltered = [];
  const seenIds = new Set();
  const seenKeys = new Set();

  for (let idx = 0; idx < rawMatches.length; idx++) {
    const m = rawMatches[idx];
    if (!m || typeof m !== 'object') {
      rejected.push({ idx, reason: 'NON_OBJECT_RECORD' });
      continue;
    }

    const homeTeam = String(m.homeTeam || m.home || '').trim();
    const awayTeam = String(m.awayTeam || m.away || '').trim();
    const league = String(m.league || m.competition || '').trim();
    const dateRaw = m.kickoffUtc || m.date || m.timestamp;
    const tsMs = parseTimestampMs(dateRaw);
    const hg = m.homeGoals !== undefined ? Number(m.homeGoals) : NaN;
    const ag = m.awayGoals !== undefined ? Number(m.awayGoals) : NaN;

    if (!homeTeam || !awayTeam || !league) {
      rejected.push({ idx, matchId: m.matchId || null, reason: 'MISSING_TEAM_OR_LEAGUE' });
      continue;
    }
    if (homeTeam.toLowerCase() === awayTeam.toLowerCase()) {
      rejected.push({ idx, matchId: m.matchId || null, reason: 'IDENTICAL_HOME_AWAY_TEAM' });
      continue;
    }
    if (!Number.isFinite(tsMs)) {
      rejected.push({ idx, matchId: m.matchId || null, reason: 'INVALID_DATE' });
      continue;
    }
    if (!Number.isInteger(hg) || !Number.isInteger(ag) || hg < 0 || ag < 0 || hg > 30 || ag > 30) {
      rejected.push({ idx, matchId: m.matchId || null, reason: 'MISSING_OR_INVALID_GOALS' });
      continue;
    }

    const dateDay = new Date(tsMs).toISOString().slice(0, 10);
    const canonicalKey = `${league.toLowerCase()}|${dateDay}|${homeTeam.toLowerCase()}|${awayTeam.toLowerCase()}`;
    const idKey = m.matchId ? String(m.matchId).trim().toLowerCase() : null;

    if ((idKey && seenIds.has(idKey)) || seenKeys.has(canonicalKey)) {
      duplicates.push({ idx, matchId: m.matchId || null, canonicalKey });
      continue;
    }
    if (idKey) seenIds.add(idKey);
    seenKeys.add(canonicalKey);

    if (referenceMs !== null && Number.isFinite(referenceMs) && tsMs >= referenceMs) {
      if (strictAntiLeakage) {
        throw new Error(
          `TEMPORAL_LEAKAGE_DETECTED: partido ${m.matchId || canonicalKey} (${new Date(tsMs).toISOString()}) ` +
          `no es estrictamente anterior a referenceDate (${new Date(referenceMs).toISOString()}).`
        );
      }
      futureFiltered.push({ idx, matchId: m.matchId || null, kickoffUtc: new Date(tsMs).toISOString() });
      continue;
    }

    valid.push({
      matchId: m.matchId || canonicalKey,
      league,
      season: m.season || null,
      round: m.round ?? null,
      kickoffUtc: new Date(tsMs).toISOString(),
      timestampMs: tsMs,
      homeTeam,
      awayTeam,
      homeGoals: hg,
      awayGoals: ag,
      odds1x2: m.odds1x2 || null
    });
  }

  valid.sort((a, b) => a.timestampMs - b.timestampMs || a.matchId.localeCompare(b.matchId));

  return {
    matches: valid,
    audit: {
      inputCount: rawMatches.length,
      validCount: valid.length,
      rejectedCount: rejected.length,
      duplicatesRemoved: duplicates.length,
      futureFilteredCount: futureFiltered.length,
      rejectedSamples: rejected.slice(0, 10),
      duplicateSamples: duplicates.slice(0, 10)
    }
  };
}

// ============================================================================
// 2. FUNCIÓN TAU(x, y, lambda, mu, rho), MATRIZ DE MARCADORES Y 1X2
// ============================================================================

/**
 * Límites estrictos de factibilidad para rho dado un par (lambda, mu) > 0,
 * garantizando tau(x, y, lambda, mu, rho) > 0 para los 4 marcadores bajos.
 */
function rhoFeasibleBounds(lambda, mu) {
  if (!Number.isFinite(lambda) || !Number.isFinite(mu) || lambda <= 0 || mu <= 0) {
    throw new RangeError(`lambda y mu deben ser positivos y finitos (recibido lambda=${lambda}, mu=${mu}).`);
  }
  const lower = Math.max(-1 / lambda, -1 / mu);
  const upper = Math.min(1 / (lambda * mu), 1.0);
  return { lower, upper };
}

/**
 * Función de corrección de dependencia Dixon-Coles (1997, Eq. 4):
 *   tau(0,0) = 1 - lambda * mu * rho
 *   tau(0,1) = 1 + lambda * rho
 *   tau(1,0) = 1 + mu * rho
 *   tau(1,1) = 1 - rho
 *   tau(x,y) = 1 en cualquier otro caso.
 */
function dixonColesTau(x, y, lambda, mu, rho) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) {
    throw new RangeError(`Marcador inválido (x=${x}, y=${y}).`);
  }
  if (!Number.isFinite(lambda) || !Number.isFinite(mu) || lambda <= 0 || mu <= 0) {
    throw new RangeError(`Tasas esperadas inválidas (lambda=${lambda}, mu=${mu}).`);
  }
  if (!Number.isFinite(rho)) {
    throw new RangeError(`Parámetro rho inválido: ${rho}`);
  }
  if (x === 0 && y === 0) return 1 - lambda * mu * rho;
  if (x === 0 && y === 1) return 1 + lambda * rho;
  if (x === 1 && y === 0) return 1 + mu * rho;
  if (x === 1 && y === 1) return 1 - rho;
  return 1.0;
}

/**
 * PMF Poisson independiente: P(X = k | rate).
 */
function poissonPmf(rate, k) {
  if (!Number.isFinite(rate) || rate < 0) {
    throw new RangeError(`Tasa Poisson inválida: ${rate}`);
  }
  if (!Number.isInteger(k) || k < 0) return 0;
  if (rate === 0) return k === 0 ? 1 : 0;
  return Math.exp(k * Math.log(rate) - rate - logFactorial(k));
}

/**
 * Construye la matriz conjunta de marcadores P(X = x, Y = y) para x, y in 0..maxGoals
 * bajo Dixon-Coles (o Poisson independiente cuando rho = 0) y deriva probabilidades 1X2.
 *
 * Convención ordinal estricta 1X2:
 *   index 0 = Home Win (x > y)
 *   index 1 = Draw     (x === y)
 *   index 2 = Away Win (x < y)
 */
function buildScoreMatrixAnd1X2(lambda, mu, rho = 0, options = {}) {
  const maxGoals = options.maxGoals ?? DEFAULT_MAX_GOALS;
  const clampRhoToFeasible = options.clampRhoToFeasible === true;

  if (!Number.isFinite(lambda) || !Number.isFinite(mu) || lambda <= 0 || mu <= 0) {
    throw new RangeError(`Tasas lambda=${lambda}, mu=${mu} deben ser > 0.`);
  }
  if (!Number.isFinite(rho)) {
    throw new RangeError(`rho inválido: ${rho}`);
  }

  const bounds = rhoFeasibleBounds(lambda, mu);
  let effectiveRho = rho;
  let rhoClamped = false;
  const margin = 1e-6;

  if (effectiveRho <= bounds.lower + margin || effectiveRho >= bounds.upper - margin) {
    if (clampRhoToFeasible) {
      effectiveRho = Math.max(bounds.lower + margin, Math.min(bounds.upper - margin, effectiveRho));
      rhoClamped = true;
    } else {
      throw new RangeError(
        `rho=${rho} viola el dominio factible (${bounds.lower.toFixed(5)}, ${bounds.upper.toFixed(5)}) ` +
        `para lambda=${lambda.toFixed(4)}, mu=${mu.toFixed(4)}.`
      );
    }
  }

  const pHomeGoals = new Float64Array(maxGoals + 1);
  const pAwayGoals = new Float64Array(maxGoals + 1);
  for (let g = 0; g <= maxGoals; g++) {
    pHomeGoals[g] = poissonPmf(lambda, g);
    pAwayGoals[g] = poissonPmf(mu, g);
  }

  const matrix = [];
  let rawSum = 0;
  let minCell = Infinity;

  for (let x = 0; x <= maxGoals; x++) {
    const row = new Array(maxGoals + 1);
    for (let y = 0; y <= maxGoals; y++) {
      const tau = dixonColesTau(x, y, lambda, mu, effectiveRho);
      if (tau < 0) {
        throw new RangeError(`Probabilidad negativa detectada en marcador (${x}-${y}): tau=${tau}`);
      }
      const prob = pHomeGoals[x] * pAwayGoals[y] * tau;
      row[y] = prob;
      rawSum += prob;
      if (prob < minCell) minCell = prob;
    }
    matrix.push(row);
  }

  if (!Number.isFinite(rawSum) || rawSum <= 0) {
    throw new Error(`Suma de matriz inválida: ${rawSum}`);
  }

  let pHome = 0;
  let pDraw = 0;
  let pAway = 0;
  let normSum = 0;

  for (let x = 0; x <= maxGoals; x++) {
    for (let y = 0; y <= maxGoals; y++) {
      const pNorm = matrix[x][y] / rawSum;
      matrix[x][y] = pNorm;
      normSum += pNorm;
      if (x > y) pHome += pNorm;
      else if (x === y) pDraw += pNorm;
      else pAway += pNorm;
    }
  }

  const prob1x2Sum = pHome + pDraw + pAway;
  if (Math.abs(normSum - 1.0) > 1e-9 || Math.abs(prob1x2Sum - 1.0) > 1e-9) {
    throw new Error(`Normalización fallida: matrixSum=${normSum}, prob1x2Sum=${prob1x2Sum}`);
  }

  return {
    lambda,
    mu,
    rhoRequested: rho,
    rhoUsed: effectiveRho,
    rhoClamped,
    feasibleRhoBounds: bounds,
    maxGoals,
    rawTotalMass: rawSum,
    truncationTailMass: Math.max(0, 1 - rawSum),
    normalizedTotalMass: normSum,
    minCellProb: minCell / rawSum,
    matrix,
    probs1x2: {
      home: pHome,
      draw: pDraw,
      away: pAway,
      vector: [pHome, pDraw, pAway], // Orden canónico: Local -> Empate -> Visitante
      sum: prob1x2Sum
    }
  };
}

// ============================================================================
// 3. PESOS TEMPORALES EXPONENCIALES (XI)
// ============================================================================

/**
 * Calcula pesos exponenciales w_k = exp(-xi * days_since_match) respecto a referenceDateMs.
 * Exige estrictamente match.timestampMs < referenceDateMs para prevenir leakage temporal.
 */
function computeTimeWeights(matches, referenceDateMs, xi) {
  if (!Number.isFinite(xi) || xi < DEFAULT_XI_BOUNDS.min || xi > DEFAULT_XI_BOUNDS.max) {
    throw new RangeError(
      `xi=${xi} fuera del dominio permitido [${DEFAULT_XI_BOUNDS.min}, ${DEFAULT_XI_BOUNDS.max}] día^-1.`
    );
  }
  if (!Number.isFinite(referenceDateMs)) {
    throw new RangeError(`referenceDateMs inválido: ${referenceDateMs}`);
  }

  const weights = new Float64Array(matches.length);
  let sumW = 0;
  let sumW2 = 0;
  let minDays = Infinity;
  let maxDays = -Infinity;

  for (let i = 0; i < matches.length; i++) {
    const dtMs = referenceDateMs - matches[i].timestampMs;
    if (dtMs <= 0) {
      throw new Error(
        `TEMPORAL_LEAKAGE_DETECTED en computeTimeWeights: partido ${matches[i].matchId} ` +
        `tiene fecha >= fecha de referencia.`
      );
    }
    const days = dtMs / MS_PER_DAY;
    const w = xi === 0 ? 1.0 : Math.exp(-xi * days);
    weights[i] = w;
    sumW += w;
    sumW2 += w * w;
    if (days < minDays) minDays = days;
    if (days > maxDays) maxDays = days;
  }

  const effectiveSampleSize = sumW2 > 0 ? (sumW * sumW) / sumW2 : 0;

  return {
    weights,
    sumWeights: sumW,
    effectiveSampleSize,
    halfLifeDays: xi > 0 ? Math.LN2 / xi : Infinity,
    minDaysSinceMatch: matches.length > 0 ? minDays : null,
    maxDaysSinceMatch: matches.length > 0 ? maxDays : null
  };
}

// ============================================================================
// 4. OPTIMIZADOR L-BFGS CON PROYECCIÓN DE IDENTIFICABILIDAD Y LÍNEA ARMIJO
// ============================================================================

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function infNorm(v) {
  let m = 0;
  for (let i = 0; i < v.length; i++) {
    const a = Math.abs(v[i]);
    if (a > m) m = a;
  }
  return m;
}

/**
 * Minimiza f(x) con gradiente analítico grad(x), proyección opcional projectX(x)
 * y proyección de gradiente projectGrad(g, x) para restricciones lineales de suma cero.
 * Implementa L-BFGS (Nocedal & Wright, Cap. 7) con respaldo a descenso de gradiente
 * si la curvatura no es positiva.
 */
function runLBFGS(xInit, evalFn, options = {}) {
  const maxIter = options.maxIter ?? DEFAULT_CONFIG.maxIter;
  const gradTol = options.gradTol ?? DEFAULT_CONFIG.gradTol;
  const funcTol = options.funcTol ?? DEFAULT_CONFIG.funcTol;
  const mMem = options.lbfgsMemory ?? DEFAULT_CONFIG.lbfgsMemory;
  const projectX = options.projectX || (x => x);
  const projectGrad = options.projectGrad || (g => g);

  const n = xInit.length;
  let x = Float64Array.from(xInit);
  projectX(x);

  let cur = evalFn(x);
  if (!cur.feasible || !Number.isFinite(cur.value)) {
    return {
      x,
      value: Infinity,
      gradInfNorm: Infinity,
      iterations: 0,
      converged: false,
      status: 'INFEASIBLE_INITIAL_POINT'
    };
  }
  let g = Float64Array.from(cur.grad);
  projectGrad(g, x);

  const sHist = [];
  const yHist = [];
  const rhoHist = [];

  let iter = 0;
  let converged = false;
  let status = 'MAX_ITER_REACHED';

  for (iter = 1; iter <= maxIter; iter++) {
    const gNorm = infNorm(g);
    if (gNorm <= gradTol) {
      converged = true;
      status = 'CONVERGED_GRADIENT';
      break;
    }

    // Dos bucles de L-BFGS para dirección de descenso p = -H_k * g
    const q = Float64Array.from(g);
    const kHist = sHist.length;
    const alpha = new Float64Array(kHist);

    for (let i = kHist - 1; i >= 0; i--) {
      alpha[i] = rhoHist[i] * dot(sHist[i], q);
      const yi = yHist[i];
      for (let j = 0; j < n; j++) q[j] -= alpha[i] * yi[j];
    }

    let gammaScale = 1.0;
    if (kHist > 0) {
      const sLast = sHist[kHist - 1];
      const yLast = yHist[kHist - 1];
      const yy = dot(yLast, yLast);
      if (yy > 1e-18) gammaScale = dot(sLast, yLast) / yy;
      if (!Number.isFinite(gammaScale) || gammaScale <= 1e-8) gammaScale = 1.0;
    }

    const r = new Float64Array(n);
    for (let j = 0; j < n; j++) r[j] = gammaScale * q[j];

    for (let i = 0; i < kHist; i++) {
      const beta = rhoHist[i] * dot(yHist[i], r);
      const si = sHist[i];
      const diff = alpha[i] - beta;
      for (let j = 0; j < n; j++) r[j] += si[j] * diff;
    }

    const dir = new Float64Array(n);
    for (let j = 0; j < n; j++) dir[j] = -r[j];
    projectGrad(dir, x);

    let slope = dot(g, dir);
    if (!Number.isFinite(slope) || slope >= 0) {
      // Resetear memoria L-BFGS y usar steepest descent
      sHist.length = 0;
      yHist.length = 0;
      rhoHist.length = 0;
      for (let j = 0; j < n; j++) dir[j] = -g[j];
      slope = dot(g, dir);
      if (slope >= 0) {
        converged = gNorm < gradTol * 10;
        status = converged ? 'CONVERGED_STATIONARY' : 'NO_DESCENT_DIRECTION';
        break;
      }
    }

    // Búsqueda de línea con backtracking de Armijo respetando factibilidad (tau > 0)
    let step = 1.0;
    const c1 = 1e-4;
    let nextX = null;
    let nextEval = null;
    let accepted = false;

    for (let ls = 0; ls < 40; ls++) {
      const cand = new Float64Array(n);
      for (let j = 0; j < n; j++) cand[j] = x[j] + step * dir[j];
      projectX(cand);
      const ev = evalFn(cand);
      if (ev.feasible && Number.isFinite(ev.value) && ev.value <= cur.value + c1 * step * slope) {
        nextX = cand;
        nextEval = ev;
        accepted = true;
        break;
      }
      step *= 0.5;
    }

    if (!accepted) {
      // Si el paso no reduce la función, verificar si estamos ya en un estacionario numérico
      if (gNorm <= gradTol * 20) {
        converged = true;
        status = 'CONVERGED_LINE_SEARCH_TOL';
      } else {
        status = 'LINE_SEARCH_FAILED';
      }
      break;
    }

    const nextG = Float64Array.from(nextEval.grad);
    projectGrad(nextG, nextX);

    const sVec = new Float64Array(n);
    const yVec = new Float64Array(n);
    for (let j = 0; j < n; j++) {
      sVec[j] = nextX[j] - x[j];
      yVec[j] = nextG[j] - g[j];
    }

    const sy = dot(sVec, yVec);
    if (sy > 1e-12) {
      if (sHist.length >= mMem) {
        sHist.shift();
        yHist.shift();
        rhoHist.shift();
      }
      sHist.push(sVec);
      yHist.push(yVec);
      rhoHist.push(1.0 / sy);
    }

    const fDiff = Math.abs(cur.value - nextEval.value);
    const denom = Math.max(1.0, Math.abs(cur.value));
    x = nextX;
    cur = nextEval;
    g = nextG;

    if (fDiff / denom < funcTol && infNorm(g) <= gradTol * 50) {
      converged = true;
      status = 'CONVERGED_FUNCTION_TOL';
      break;
    }
  }

  return {
    x,
    value: cur.value,
    rawLogLikelihood: cur.rawLogLikelihood,
    gradInfNorm: infNorm(g),
    iterations: iter,
    converged,
    status
  };
}

// ============================================================================
// 5. ESTIMACIÓN MLE: POISSON INDEPENDIENTE Y DIXON-COLES (CANÓNICO Y VENUE-SPLIT)
// ============================================================================

/**
 * Ajusta el modelo de goles (Poisson independiente si estimateRho=false, o
 * Dixon-Coles MLE si estimateRho=true) sobre un conjunto de partidos de UNA liga
 * (o multi-liga cuando se pasa `poolTeamsByLeague: true`).
 *
 * Parametrización canónica (Dixon & Coles 1997):
 *   x = [alpha_0..alpha_{N-1}, beta_0..beta_{N-1}, mu0, gamma, (rho)]
 *   Identificabilidad exacta: sum(alpha) = 0, sum(beta) = 0.
 *
 * Parametrización venue_split (diagnóstico §3.4):
 *   x = [alphaH_0..N-1, alphaA_0..N-1, betaH_0..N-1, betaA_0..N-1, mu0, gamma, (rho)]
 *   Identificabilidad exacta: sum(alphaH)=sum(alphaA)=sum(betaH)=sum(betaA)=0.
 */
function fitSinglePoolMLE(rawMatches, options = {}) {
  const estimateRho = options.estimateRho !== false;
  const fixedRho = options.fixedRho !== undefined ? Number(options.fixedRho) : 0.0;
  const xi = options.xi !== undefined ? Number(options.xi) : 0.0;
  const ridgeLambda = options.ridgeLambda !== undefined ? Number(options.ridgeLambda) : DEFAULT_CONFIG.ridgeLambda;
  const parameterization = options.parameterization === 'venue_split' ? 'venue_split' : 'canonical';
  const rhoMin = options.rhoMin ?? DEFAULT_CONFIG.rhoMin;
  const rhoMax = options.rhoMax ?? DEFAULT_CONFIG.rhoMax;
  const runMultiStart = options.runMultiStart !== false && estimateRho;

  if (!Number.isFinite(ridgeLambda) || ridgeLambda < 0) {
    throw new RangeError(`ridgeLambda debe ser >= 0, recibido: ${ridgeLambda}`);
  }

  const sanitized = validateAndSanitizeMatches(rawMatches, {
    referenceDate: options.referenceDate,
    strictAntiLeakage: options.strictAntiLeakage === true
  });
  const matches = sanitized.matches;

  if (matches.length === 0) {
    return {
      converged: false,
      status: 'NO_VALID_MATCHES',
      warnings: ['No hay partidos históricos válidos para estimar parámetros.'],
      dataAudit: sanitized.audit
    };
  }

  // Fecha de referencia: si no se provee, usar 1 segundo después del último partido de entrenamiento
  const referenceMs = options.referenceDate !== undefined && options.referenceDate !== null
    ? parseTimestampMs(options.referenceDate)
    : matches[matches.length - 1].timestampMs + 1000;

  const timeWeights = computeTimeWeights(matches, referenceMs, xi);
  const weights = timeWeights.weights;

  // Mapear equipos únicos (prefijados por liga si hay varias ligas para evitar colisiones)
  const leaguesSet = new Set(matches.map(m => m.league));
  const multiLeague = leaguesSet.size > 1;
  const teamKeyOf = (league, team) => multiLeague ? `${league}::${team}` : team;

  const teamIndex = new Map();
  const teamNames = [];
  const homeIdx = new Int32Array(matches.length);
  const awayIdx = new Int32Array(matches.length);
  const hGoals = new Int32Array(matches.length);
  const aGoals = new Int32Array(matches.length);
  const logFactConst = new Float64Array(matches.length);

  for (let k = 0; k < matches.length; k++) {
    const m = matches[k];
    const hk = teamKeyOf(m.league, m.homeTeam);
    const ak = teamKeyOf(m.league, m.awayTeam);
    if (!teamIndex.has(hk)) {
      teamIndex.set(hk, teamNames.length);
      teamNames.push(hk);
    }
    if (!teamIndex.has(ak)) {
      teamIndex.set(ak, teamNames.length);
      teamNames.push(ak);
    }
    homeIdx[k] = teamIndex.get(hk);
    awayIdx[k] = teamIndex.get(ak);
    hGoals[k] = m.homeGoals;
    aGoals[k] = m.awayGoals;
    logFactConst[k] = logFactorial(m.homeGoals) + logFactorial(m.awayGoals);
  }

  const N = teamNames.length;
  const isSplit = parameterization === 'venue_split';
  const baseDim = isSplit ? (4 * N + 2) : (2 * N + 2);
  const idxMu0 = isSplit ? 4 * N : 2 * N;
  const idxGamma = idxMu0 + 1;

  // Promedios ponderados para inicialización informada de mu0 y gamma
  let wHomeGoals = 0;
  let wAwayGoals = 0;
  let sumW = 0;
  for (let k = 0; k < matches.length; k++) {
    wHomeGoals += weights[k] * hGoals[k];
    wAwayGoals += weights[k] * aGoals[k];
    sumW += weights[k];
  }
  const avgAway = Math.max(0.2, wAwayGoals / Math.max(1e-9, sumW));
  const avgHome = Math.max(0.2, wHomeGoals / Math.max(1e-9, sumW));

  function makeProjectors(withRho) {
    const projectX = x => {
      if (isSplit) {
        for (let block = 0; block < 4; block++) {
          const off = block * N;
          let s = 0;
          for (let i = 0; i < N; i++) s += x[off + i];
          const mean = s / N;
          for (let i = 0; i < N; i++) x[off + i] = Math.max(-3.0, Math.min(3.0, x[off + i] - mean));
        }
      } else {
        let sA = 0;
        let sB = 0;
        for (let i = 0; i < N; i++) {
          sA += x[i];
          sB += x[N + i];
        }
        const mA = sA / N;
        const mB = sB / N;
        for (let i = 0; i < N; i++) {
          x[i] = Math.max(-3.0, Math.min(3.0, x[i] - mA));
          x[N + i] = Math.max(-3.0, Math.min(3.0, x[N + i] - mB));
        }
      }
      x[idxMu0] = Math.max(-2.5, Math.min(2.5, x[idxMu0]));
      x[idxGamma] = Math.max(-1.5, Math.min(1.5, x[idxGamma]));
      if (withRho) {
        x[baseDim] = Math.max(rhoMin, Math.min(rhoMax, x[baseDim]));
      }
    };

    const projectGrad = (g, x) => {
      if (isSplit) {
        for (let block = 0; block < 4; block++) {
          const off = block * N;
          let s = 0;
          for (let i = 0; i < N; i++) s += g[off + i];
          const mean = s / N;
          for (let i = 0; i < N; i++) g[off + i] -= mean;
        }
      } else {
        let sA = 0;
        let sB = 0;
        for (let i = 0; i < N; i++) {
          sA += g[i];
          sB += g[N + i];
        }
        const mA = sA / N;
        const mB = sB / N;
        for (let i = 0; i < N; i++) {
          g[i] -= mA;
          g[N + i] -= mB;
        }
      }
      if (withRho && x) {
        const rhoVal = x[baseDim];
        if ((rhoVal <= rhoMin + 1e-12 && g[baseDim] > 0) || (rhoVal >= rhoMax - 1e-12 && g[baseDim] < 0)) {
          g[baseDim] = 0;
        }
      }
    };

    return { projectX, projectGrad };
  }

  /**
   * Evalúa la log-verosimilitud negativa penalizada NORMALIZADA por sumW
   * (invariante a escala muestral para convergencia rápida y robusta de L-BFGS)
   * junto con su gradiente analítico exacto.
   */
  const objScale = Math.max(1.0, sumW);

  function evaluateObjective(x, withRho, forcedRho = 0.0) {
    const dim = withRho ? baseDim + 1 : baseDim;
    const grad = new Float64Array(dim);
    const rhoVal = withRho ? x[baseDim] : forcedRho;
    const mu0 = x[idxMu0];
    const gamma = x[idxGamma];

    let rawLL = 0;

    for (let k = 0; k < matches.length; k++) {
      const w = weights[k];
      const hi = homeIdx[k];
      const ai = awayIdx[k];
      const xg = hGoals[k];
      const yg = aGoals[k];

      let logLam;
      let logMu;
      if (isSplit) {
        // alphaH: [0..N-1], alphaA: [N..2N-1], betaH: [2N..3N-1], betaA: [3N..4N-1]
        logLam = mu0 + gamma + x[hi] - x[3 * N + ai];
        logMu = mu0 + x[N + ai] - x[2 * N + hi];
      } else {
        // alpha: [0..N-1], beta: [N..2N-1]
        logLam = mu0 + gamma + x[hi] - x[N + ai];
        logMu = mu0 + x[ai] - x[N + hi];
      }

      if (logLam > 4.5 || logMu > 4.5 || logLam < -6.0 || logMu < -6.0) {
        return { feasible: false, value: Infinity, rawLogLikelihood: -Infinity, grad };
      }

      const lam = Math.exp(logLam);
      const mu = Math.exp(logMu);

      let tau = 1.0;
      let dLogTauDLogLam = 0.0;
      let dLogTauDLogMu = 0.0;
      let dLogTauDRho = 0.0;

      if (rhoVal !== 0.0 || withRho) {
        if (xg === 0 && yg === 0) {
          tau = 1 - lam * mu * rhoVal;
          if (tau <= EPS_TAU) return { feasible: false, value: Infinity, rawLogLikelihood: -Infinity, grad };
          const c = -(lam * mu * rhoVal) / tau;
          dLogTauDLogLam = c;
          dLogTauDLogMu = c;
          dLogTauDRho = -(lam * mu) / tau;
        } else if (xg === 0 && yg === 1) {
          tau = 1 + lam * rhoVal;
          if (tau <= EPS_TAU) return { feasible: false, value: Infinity, rawLogLikelihood: -Infinity, grad };
          dLogTauDLogLam = (lam * rhoVal) / tau;
          dLogTauDRho = lam / tau;
        } else if (xg === 1 && yg === 0) {
          tau = 1 + mu * rhoVal;
          if (tau <= EPS_TAU) return { feasible: false, value: Infinity, rawLogLikelihood: -Infinity, grad };
          dLogTauDLogMu = (mu * rhoVal) / tau;
          dLogTauDRho = mu / tau;
        } else if (xg === 1 && yg === 1) {
          tau = 1 - rhoVal;
          if (tau <= EPS_TAU) return { feasible: false, value: Infinity, rawLogLikelihood: -Infinity, grad };
          dLogTauDRho = -1.0 / tau;
        }
      }

      rawLL += w * (xg * logLam - lam + yg * logMu - mu - logFactConst[k] + Math.log(tau));

      // Gradiente de -logL respecto a logLam y logMu
      const dNegDLogLam = -w * (xg - lam + dLogTauDLogLam);
      const dNegDLogMu = -w * (yg - mu + dLogTauDLogMu);

      grad[idxMu0] += dNegDLogLam + dNegDLogMu;
      grad[idxGamma] += dNegDLogLam;

      if (isSplit) {
        grad[hi] += dNegDLogLam;
        grad[3 * N + ai] -= dNegDLogLam;
        grad[N + ai] += dNegDLogMu;
        grad[2 * N + hi] -= dNegDLogMu;
      } else {
        grad[hi] += dNegDLogLam;
        grad[N + ai] -= dNegDLogLam;
        grad[ai] += dNegDLogMu;
        grad[N + hi] -= dNegDLogMu;
      }

      if (withRho) {
        grad[baseDim] += -w * dLogTauDRho;
      }
    }

    // Penalización L2 (ridge) solo sobre fuerzas de equipo (alpha, beta), nunca sobre mu0/gamma/rho
    let penalty = 0;
    if (ridgeLambda > 0) {
      const teamParamCount = isSplit ? 4 * N : 2 * N;
      for (let i = 0; i < teamParamCount; i++) {
        penalty += 0.5 * ridgeLambda * x[i] * x[i];
        grad[i] += ridgeLambda * x[i];
      }
    }

    const invScale = 1.0 / objScale;
    for (let i = 0; i < dim; i++) grad[i] *= invScale;

    return {
      feasible: true,
      value: (-rawLL + penalty) * invScale,
      rawLogLikelihood: rawLL,
      grad
    };
  }

  // ---- ETAPA 1: Poisson Independiente (estrictamente cóncavo -> óptimo global único) ----
  const x0Stage1 = new Float64Array(baseDim);
  x0Stage1[idxMu0] = Math.log(avgAway);
  x0Stage1[idxGamma] = Math.log(avgHome / avgAway);
  const proj1 = makeProjectors(false);

  const stage1 = runLBFGS(
    x0Stage1,
    x => evaluateObjective(x, false, estimateRho ? 0.0 : fixedRho),
    {
      maxIter: options.maxIter ?? DEFAULT_CONFIG.maxIter,
      gradTol: options.gradTol ?? DEFAULT_CONFIG.gradTol,
      funcTol: options.funcTol ?? DEFAULT_CONFIG.funcTol,
      lbfgsMemory: options.lbfgsMemory ?? DEFAULT_CONFIG.lbfgsMemory,
      projectX: proj1.projectX,
      projectGrad: proj1.projectGrad
    }
  );

  let finalSol = stage1;
  let rhoEstimated = estimateRho ? 0.0 : fixedRho;
  let multiStartReport = null;

  // ---- ETAPA 2: Optimización Conjunta Dixon-Coles sobre (alpha, beta, mu0, gamma, rho) ----
  if (estimateRho) {
    const proj2 = makeProjectors(true);
    const starts = runMultiStart ? [0.0, -0.08, 0.04] : [0.0];
    const startResults = [];

    for (const r0 of starts) {
      const xStart = new Float64Array(baseDim + 1);
      xStart.set(stage1.x, 0);
      xStart[baseDim] = Math.max(rhoMin + 1e-4, Math.min(rhoMax - 1e-4, r0));
      // Si r0 inicial es infactible para algún partido de alto lambda*mu, reducir a 0
      const probe = evaluateObjective(xStart, true);
      if (!probe.feasible) xStart[baseDim] = 0.0;

      const sol = runLBFGS(xStart, x => evaluateObjective(x, true), {
        maxIter: options.maxIter ?? DEFAULT_CONFIG.maxIter,
        gradTol: options.gradTol ?? DEFAULT_CONFIG.gradTol,
        funcTol: options.funcTol ?? DEFAULT_CONFIG.funcTol,
        lbfgsMemory: options.lbfgsMemory ?? DEFAULT_CONFIG.lbfgsMemory,
        projectX: proj2.projectX,
        projectGrad: proj2.projectGrad
      });
      startResults.push({
        rhoInit: r0,
        rhoFinal: sol.x[baseDim],
        negPenalizedLL: sol.value,
        rawLogLikelihood: sol.rawLogLikelihood,
        converged: sol.converged,
        iterations: sol.iterations,
        gradInfNorm: sol.gradInfNorm,
        status: sol.status,
        sol
      });
    }

    startResults.sort((a, b) => a.negPenalizedLL - b.negPenalizedLL);
    const best = startResults[0];
    finalSol = best.sol;
    rhoEstimated = finalSol.x[baseDim];

    const rhos = startResults.filter(s => s.converged).map(s => s.rhoFinal);
    const maxRhoSpread = rhos.length >= 2 ? Math.max(...rhos) - Math.min(...rhos) : 0;
    const vals = startResults.filter(s => s.converged).map(s => s.negPenalizedLL);
    const maxObjSpread = vals.length >= 2 ? Math.max(...vals) - Math.min(...vals) : 0;

    multiStartReport = {
      startsTested: starts,
      maxRhoSpread: round(maxRhoSpread, 6),
      maxObjectiveSpread: round(maxObjSpread, 6),
      localMinimumRisk: maxRhoSpread > 1e-3 || maxObjSpread > 1e-3,
      runs: startResults.map(r => ({
        rhoInit: r.rhoInit,
        rhoFinal: round(r.rhoFinal, 6),
        rawLogLikelihood: round(r.rawLogLikelihood, 5),
        converged: r.converged,
        iterations: r.iterations,
        status: r.status
      }))
    };
  }

  // Extraer parámetros interpretables por equipo
  const teams = {};
  for (let i = 0; i < N; i++) {
    const key = teamNames[i];
    if (isSplit) {
      teams[key] = {
        attackHome: finalSol.x[i],
        attackAway: finalSol.x[N + i],
        defenseHome: finalSol.x[2 * N + i],
        defenseAway: finalSol.x[3 * N + i]
      };
    } else {
      teams[key] = {
        attack: finalSol.x[i],
        defense: finalSol.x[N + i]
      };
    }
  }

  const warnings = [];
  if (!finalSol.converged) {
    warnings.push(`OPTIMIZER_NON_CONVERGENCE: status=${finalSol.status}, gradInfNorm=${finalSol.gradInfNorm.toExponential(2)}`);
  }
  if (estimateRho && (Math.abs(rhoEstimated - rhoMin) < 1e-4 || Math.abs(rhoEstimated - rhoMax) < 1e-4)) {
    warnings.push(`RHO_BOUNDARY_HIT: rho=${rhoEstimated.toFixed(5)} alcanzó límite [${rhoMin}, ${rhoMax}]`);
  }
  if (multiStartReport && multiStartReport.localMinimumRisk) {
    warnings.push(`MULTI_START_DIVERGENCE: spreadRho=${multiStartReport.maxRhoSpread}`);
  }
  const avgMatchesPerTeam = (2 * matches.length) / Math.max(1, N);
  if (avgMatchesPerTeam < DEFAULT_CONFIG.minAvgMatchesPerTeam) {
    warnings.push(`LOW_MATCHES_PER_TEAM: promedio ${avgMatchesPerTeam.toFixed(2)} partidos/equipo`);
  }

  // Número efectivo de parámetros libres: (2N - 2) + 2 + (estimateRho ? 1 : 0)
  const kParams = (isSplit ? (4 * N - 4) : (2 * N - 2)) + 2 + (estimateRho ? 1 : 0);
  const aic = 2 * kParams - 2 * finalSol.rawLogLikelihood;

  return {
    modelType: estimateRho ? 'DIXON_COLES' : (fixedRho === 0 ? 'POISSON_INDEPENDENT' : 'DIXON_COLES_FIXED_RHO'),
    parameterization,
    multiLeague,
    leagues: Array.from(leaguesSet),
    referenceDateUtc: new Date(referenceMs).toISOString(),
    nMatches: matches.length,
    nTeams: N,
    avgMatchesPerTeam: round(avgMatchesPerTeam, 2),
    effectiveSampleSize: round(timeWeights.effectiveSampleSize, 2),
    timeSpanDays: timeWeights.maxDaysSinceMatch !== null ? round(timeWeights.maxDaysSinceMatch - timeWeights.minDaysSinceMatch, 1) : 0,
    xi,
    halfLifeDays: xi > 0 ? round(Math.LN2 / xi, 1) : null,
    ridgeLambda,
    mu0: finalSol.x[idxMu0],
    gamma: finalSol.x[idxGamma],
    homeAdvantageMultiplier: Math.exp(finalSol.x[idxGamma]),
    rho: rhoEstimated,
    poissonStageLogLikelihood: round(stage1.rawLogLikelihood, 5),
    logLikelihood: round(finalSol.rawLogLikelihood, 5),
    penalizedNegLogLikelihood: round(finalSol.value, 5),
    deltaLogLikelihoodVsPoisson: round(finalSol.rawLogLikelihood - stage1.rawLogLikelihood, 5),
    aic: round(aic, 4),
    converged: finalSol.converged,
    optimizerStatus: finalSol.status,
    iterations: finalSol.iterations,
    gradInfNorm: finalSol.gradInfNorm,
    multiStartReport,
    teams,
    warnings,
    dataAudit: sanitized.audit
  };
}

/**
 * Predice tasas (lambda, mu), matriz de marcadores y vector 1X2 para un encuentro dado
 * a partir de un modelo ajustado.
 * Si un equipo no fue observado en entrenamiento (ej. recién ascendido), aplica fuerza neutra
 * (alpha = 0, beta = 0) y lo reporta explícitamente en `unseenTeams`.
 */
function predictMatchFromModel(fittedModel, match, options = {}) {
  if (!fittedModel || !fittedModel.teams) {
    throw new Error('Modelo ajustado inválido o vacío.');
  }
  const homeTeam = String(match.homeTeam || match.home || '').trim();
  const awayTeam = String(match.awayTeam || match.away || '').trim();
  const league = String(match.league || match.competition || (fittedModel.leagues && fittedModel.leagues[0]) || '').trim();

  const keyOf = team => fittedModel.multiLeague ? `${league}::${team}` : team;
  const hKey = keyOf(homeTeam);
  const aKey = keyOf(awayTeam);

  const hParams = fittedModel.teams[hKey];
  const aParams = fittedModel.teams[aKey];
  const unseenTeams = [];
  if (!hParams) unseenTeams.push(homeTeam);
  if (!aParams) unseenTeams.push(awayTeam);

  let logLam;
  let logMu;
  if (fittedModel.parameterization === 'venue_split') {
    const aH = hParams ? hParams.attackHome : 0;
    const dH = hParams ? hParams.defenseHome : 0;
    const aA = aParams ? aParams.attackAway : 0;
    const dA = aParams ? aParams.defenseAway : 0;
    logLam = fittedModel.mu0 + fittedModel.gamma + aH - dA;
    logMu = fittedModel.mu0 + aA - dH;
  } else {
    const aH = hParams ? hParams.attack : 0;
    const dH = hParams ? hParams.defense : 0;
    const aA = aParams ? aParams.attack : 0;
    const dA = aParams ? aParams.defense : 0;
    logLam = fittedModel.mu0 + fittedModel.gamma + aH - dA;
    logMu = fittedModel.mu0 + aA - dH;
  }

  const lambda = Math.exp(logLam);
  const mu = Math.exp(logMu);
  const rho = options.overrideRho !== undefined ? Number(options.overrideRho) : fittedModel.rho;

  const dist = buildScoreMatrixAnd1X2(lambda, mu, rho, {
    maxGoals: options.maxGoals ?? DEFAULT_CONFIG.maxGoals,
    clampRhoToFeasible: true
  });

  return {
    matchId: match.matchId || null,
    league,
    homeTeam,
    awayTeam,
    lambda: round(lambda, 5),
    mu: round(mu, 5),
    rhoUsed: round(dist.rhoUsed, 6),
    rhoClamped: dist.rhoClamped,
    xiUsed: fittedModel.xi,
    unseenTeams,
    hasUnseenTeam: unseenTeams.length > 0,
    truncationTailMass: dist.truncationTailMass,
    probs1x2: dist.probs1x2,
    scoreMatrix: options.includeMatrix ? dist.matrix : undefined
  };
}

// ============================================================================
// 6. ESTIMACIÓN PRECUENCIAL DE XI (DIXON & COLES 1997 §4.2) — CERO LEAKAGE
// ============================================================================

/**
 * Estima xi >= 0 mediante Prequential Profile Log-Likelihood (verosimilitud predictiva
 * secuencial estrictamente fuera de muestra) sobre una ventana de calibración interna
 * [evalStartDate, evalEndDate) utilizando exclusivamente partidos anteriores a cada
 * punto de evaluación.
 *
 * Agrupa evaluaciones por bloques cronológicos (ej. por jornada/bloque de 7 días) para
 * eficiencia computacional manteniendo estricta causalidad temporal (t_train < t_blockStart).
 */
function estimateXiPrequential(historicalMatches, options = {}) {
  const xiGrid = Array.isArray(options.xiGrid) && options.xiGrid.length > 0
    ? options.xiGrid
    : DEFAULT_CONFIG.xiGrid;
  const estimateRho = options.estimateRho !== false;
  const ridgeLambda = options.ridgeLambda ?? DEFAULT_CONFIG.ridgeLambda;
  const blockDays = options.blockDays ?? 7;
  const minTrainMatches = options.minTrainMatches ?? 60;
  const objective = options.objective === '1x2_logloss' ? '1x2_logloss' : 'score_loglik';

  const sanitized = validateAndSanitizeMatches(historicalMatches, {
    referenceDate: options.maxDate || null
  });
  const matches = sanitized.matches;

  if (matches.length < minTrainMatches + 10) {
    return {
      bestXi: 0.0,
      converged: false,
      status: 'INSUFFICIENT_HISTORY_FOR_XI',
      evaluatedMatches: 0,
      gridResults: [],
      warnings: [`Historial insuficiente (${matches.length} < ${minTrainMatches + 10}) para estimar xi; se fija xi=0.`]
    };
  }

  // Determinar ventana de evaluación interna: por defecto el último 30% cronológico de historicalMatches
  const evalStartIdx = options.evalStartDate
    ? matches.findIndex(m => m.timestampMs >= parseTimestampMs(options.evalStartDate))
    : Math.max(minTrainMatches, Math.floor(matches.length * 0.70));

  if (evalStartIdx < minTrainMatches || evalStartIdx >= matches.length) {
    return {
      bestXi: 0.0,
      converged: false,
      status: 'INVALID_EVAL_WINDOW_FOR_XI',
      evaluatedMatches: 0,
      gridResults: [],
      warnings: ['Ventana interna de evaluación de xi vacía o con entrenamiento insuficiente.']
    };
  }

  // Construir bloques cronológicos de `blockDays` días dentro de [evalStartIdx .. end]
  const blocks = [];
  let cursor = evalStartIdx;
  while (cursor < matches.length) {
    const startTs = matches[cursor].timestampMs;
    const endTs = startTs + blockDays * MS_PER_DAY;
    const blockMatches = [];
    while (cursor < matches.length && matches[cursor].timestampMs < endTs) {
      blockMatches.push(matches[cursor]);
      cursor++;
    }
    blocks.push({ startTs, blockMatches });
  }

  const gridResults = [];
  for (const xiCand of xiGrid) {
    if (xiCand < DEFAULT_XI_BOUNDS.min || xiCand > DEFAULT_XI_BOUNDS.max) continue;
    let totalScoreLL = 0;
    let total1x2LL = 0;
    let evalCount = 0;
    let nonConvBlocks = 0;

    for (const blk of blocks) {
      // Entrenar estrictamente con partidos con timestampMs < blk.startTs
      const trainSubset = matches.filter(m => m.timestampMs < blk.startTs);
      if (trainSubset.length < minTrainMatches) continue;

      // Si hay múltiples ligas, ajustar por liga para obtener fuerzas limpias y rho compartido
      const leaguesInBlk = new Set(blk.blockMatches.map(m => m.league));
      const modelsByLeague = new Map();
      let sharedRho = 0.0;

      if (leaguesInBlk.size > 1 && options.sharedGlobalRho === true) {
        const globalFit = fitSinglePoolMLE(trainSubset, {
          estimateRho,
          xi: xiCand,
          ridgeLambda,
          referenceDate: blk.startTs,
          strictAntiLeakage: true,
          runMultiStart: false,
          maxIter: 150
        });
        sharedRho = globalFit.converged ? globalFit.rho : 0.0;
        if (!globalFit.converged) nonConvBlocks++;
        for (const lg of leaguesInBlk) {
          const lgTrain = trainSubset.filter(m => m.league === lg);
          if (lgTrain.length < 15) continue;
          const lgFit = fitSinglePoolMLE(lgTrain, {
            estimateRho: false,
            fixedRho: sharedRho,
            xi: xiCand,
            ridgeLambda,
            referenceDate: blk.startTs,
            strictAntiLeakage: true,
            maxIter: 150
          });
          modelsByLeague.set(lg, lgFit);
        }
      } else {
        for (const lg of leaguesInBlk) {
          const lgTrain = trainSubset.filter(m => m.league === lg);
          if (lgTrain.length < 15) continue;
          const lgFit = fitSinglePoolMLE(lgTrain, {
            estimateRho,
            xi: xiCand,
            ridgeLambda,
            referenceDate: blk.startTs,
            strictAntiLeakage: true,
            runMultiStart: false,
            maxIter: 150
          });
          if (!lgFit.converged) nonConvBlocks++;
          modelsByLeague.set(lg, lgFit);
        }
      }

      for (const m of blk.blockMatches) {
        const fit = modelsByLeague.get(m.league);
        if (!fit || !fit.teams) continue;
        const pred = predictMatchFromModel(fit, m, { includeMatrix: true });
        const xg = Math.min(DEFAULT_MAX_GOALS, m.homeGoals);
        const yg = Math.min(DEFAULT_MAX_GOALS, m.awayGoals);
        const pScore = Math.max(1e-12, pred.scoreMatrix[xg][yg]);
        const obsIdx = m.homeGoals > m.awayGoals ? 0 : (m.homeGoals === m.awayGoals ? 1 : 2);
        const pOutcome = Math.max(1e-12, pred.probs1x2.vector[obsIdx]);
        totalScoreLL += Math.log(pScore);
        total1x2LL += Math.log(pOutcome);
        evalCount++;
      }
    }

    gridResults.push({
      xi: xiCand,
      halfLifeDays: xiCand > 0 ? round(Math.LN2 / xiCand, 1) : null,
      evaluatedMatches: evalCount,
      prequentialScoreLogLik: round(totalScoreLL, 5),
      meanScoreLogLik: evalCount > 0 ? round(totalScoreLL / evalCount, 6) : null,
      prequential1x2LogLik: round(total1x2LL, 5),
      mean1x2LogLoss: evalCount > 0 ? round(-total1x2LL / evalCount, 6) : null,
      nonConvergedBlocks: nonConvBlocks
    });
  }

  const validGrid = gridResults.filter(g => g.evaluatedMatches > 0);
  if (validGrid.length === 0) {
    return {
      bestXi: 0.0,
      converged: false,
      status: 'NO_EVALUABLE_GRID_POINTS',
      evaluatedMatches: 0,
      gridResults,
      warnings: ['Ningún punto de la grilla de xi produjo evaluaciones válidas.']
    };
  }

  validGrid.sort((a, b) => {
    if (objective === '1x2_logloss') return a.mean1x2LogLoss - b.mean1x2LogLoss;
    return b.meanScoreLogLik - a.meanScoreLogLik;
  });

  const best = validGrid[0];
  const baselineZero = gridResults.find(g => g.xi === 0.0) || null;
  const warnings = [];
  if (best.xi === xiGrid[xiGrid.length - 1]) {
    warnings.push(`XI_UPPER_BOUNDARY: mejor xi=${best.xi} en extremo superior de la grilla.`);
  }

  return {
    bestXi: best.xi,
    halfLifeDays: best.halfLifeDays,
    objective,
    converged: true,
    status: 'OK',
    evaluatedMatches: best.evaluatedMatches,
    blocksEvaluated: blocks.length,
    deltaScoreLogLikVsZero: baselineZero ? round(best.prequentialScoreLogLik - baselineZero.prequentialScoreLogLik, 5) : null,
    delta1x2LogLossVsZero: baselineZero ? round(best.mean1x2LogLoss - baselineZero.mean1x2LogLoss, 6) : null,
    gridResults,
    warnings
  };
}

// ============================================================================
// 7. GOBERNANZA DE MODELOS: GLOBAL vs POR LIGA CON FALLBACK EXPLÍCITO
// ============================================================================

/**
 * Ajusta Modelo B (Dixon-Coles Global):
 * - Estima un único rho_global compartido sobre todas las ligas disponibles
 *   (usando un pool multi-liga con nombres de equipo prefijados por liga) y
 *   un xi_global compartido.
 * - Ajusta las fuerzas (alpha, beta, mu0, gamma) de cada liga con esos (rho_global, xi_global).
 */
function fitGlobalDixonColes(historicalMatches, options = {}) {
  const xi = options.xi !== undefined ? Number(options.xi) : 0.0;
  const ridgeLambda = options.ridgeLambda ?? DEFAULT_CONFIG.ridgeLambda;
  const referenceDate = options.referenceDate;

  const globalPoolFit = fitSinglePoolMLE(historicalMatches, {
    estimateRho: true,
    xi,
    ridgeLambda,
    referenceDate,
    strictAntiLeakage: options.strictAntiLeakage === true,
    runMultiStart: options.runMultiStart !== false
  });

  const sanitized = validateAndSanitizeMatches(historicalMatches, {
    referenceDate,
    strictAntiLeakage: options.strictAntiLeakage === true
  });

  const byLeague = new Map();
  for (const m of sanitized.matches) {
    if (!byLeague.has(m.league)) byLeague.set(m.league, []);
    byLeague.get(m.league).push(m);
  }

  const leagueModels = {};
  for (const [league, lgMatches] of byLeague.entries()) {
    leagueModels[league] = fitSinglePoolMLE(lgMatches, {
      estimateRho: false,
      fixedRho: globalPoolFit.converged ? globalPoolFit.rho : 0.0,
      xi,
      ridgeLambda,
      referenceDate,
      strictAntiLeakage: options.strictAntiLeakage === true,
      runMultiStart: false
    });
    leagueModels[league].parameterSource = 'GLOBAL_SHARED_RHO_XI';
    leagueModels[league].usedFallback = false;
  }

  return {
    modelId: 'Modelo_B_DixonColes_Global',
    globalRho: globalPoolFit.converged ? globalPoolFit.rho : 0.0,
    globalXi: xi,
    globalFitSummary: {
      nMatches: globalPoolFit.nMatches,
      nTeams: globalPoolFit.nTeams,
      leagues: globalPoolFit.leagues,
      logLikelihood: globalPoolFit.logLikelihood,
      deltaLogLikelihoodVsPoisson: globalPoolFit.deltaLogLikelihoodVsPoisson,
      converged: globalPoolFit.converged,
      optimizerStatus: globalPoolFit.optimizerStatus,
      iterations: globalPoolFit.iterations,
      multiStartReport: globalPoolFit.multiStartReport,
      warnings: globalPoolFit.warnings
    },
    leagueModels
  };
}

/**
 * Evalúa si una liga cumple los umbrales de suficiencia muestral y ajusta:
 * - Estimación independiente (rho_L, xi_L) si cumple todos los umbrales y converge.
 * - Fallback explícito documentado heredando (rho_global, xi_global) en caso contrario.
 */
function fitLeagueDixonColesWithFallback(leagueName, leagueMatches, globalModel, options = {}) {
  const minLeagueMatches = options.minLeagueMatches ?? DEFAULT_CONFIG.minLeagueMatches;
  const minAvgMatchesPerTeam = options.minAvgMatchesPerTeam ?? DEFAULT_CONFIG.minAvgMatchesPerTeam;
  const minEffectiveN = options.minEffectiveSampleSize ?? DEFAULT_CONFIG.minEffectiveSampleSize;
  const minUniqueTeams = options.minUniqueTeams ?? DEFAULT_CONFIG.minUniqueTeams;
  const ridgeLambda = options.ridgeLambda ?? DEFAULT_CONFIG.ridgeLambda;
  const leagueXi = options.leagueXi !== undefined ? Number(options.leagueXi) : (globalModel ? globalModel.globalXi : 0.0);
  const referenceDate = options.referenceDate;

  const sanitized = validateAndSanitizeMatches(leagueMatches, {
    referenceDate,
    strictAntiLeakage: options.strictAntiLeakage === true
  });
  const matches = sanitized.matches;

  const teamSet = new Set();
  for (const m of matches) {
    teamSet.add(m.homeTeam);
    teamSet.add(m.awayTeam);
  }
  const nTeams = teamSet.size;
  const avgMatchesPerTeam = nTeams > 0 ? (2 * matches.length) / nTeams : 0;

  const fallbackReasons = [];
  if (matches.length < minLeagueMatches) {
    fallbackReasons.push(`nMatches=${matches.length} < minLeagueMatches=${minLeagueMatches}`);
  }
  if (nTeams < minUniqueTeams) {
    fallbackReasons.push(`nTeams=${nTeams} < minUniqueTeams=${minUniqueTeams}`);
  }
  if (avgMatchesPerTeam < minAvgMatchesPerTeam) {
    fallbackReasons.push(`avgMatchesPerTeam=${avgMatchesPerTeam.toFixed(2)} < ${minAvgMatchesPerTeam}`);
  }

  let effectiveNCheck = matches.length;
  if (matches.length > 0 && fallbackReasons.length === 0) {
    const refMs = referenceDate ? parseTimestampMs(referenceDate) : matches[matches.length - 1].timestampMs + 1000;
    const tw = computeTimeWeights(matches, refMs, leagueXi);
    effectiveNCheck = tw.effectiveSampleSize;
    if (effectiveNCheck < minEffectiveN) {
      fallbackReasons.push(`effectiveSampleSize=${effectiveNCheck.toFixed(1)} < ${minEffectiveN}`);
    }
  }

  // Si incumple suficiencia muestral -> FALLBACK EXPLÍCITO sin forzar estimación individual
  if (fallbackReasons.length > 0) {
    const inheritedRho = globalModel ? globalModel.globalRho : 0.0;
    const inheritedXi = globalModel ? globalModel.globalXi : 0.0;
    const inheritedFrom = globalModel ? globalModel.modelId : 'POISSON_NEUTRAL_ZERO';

    const fit = matches.length > 0
      ? fitSinglePoolMLE(matches, {
          estimateRho: false,
          fixedRho: inheritedRho,
          xi: inheritedXi,
          ridgeLambda,
          referenceDate,
          strictAntiLeakage: options.strictAntiLeakage === true,
          runMultiStart: false
        })
      : {
          converged: false,
          status: 'NO_MATCHES',
          teams: {},
          mu0: Math.log(1.2),
          gamma: 0.25,
          rho: inheritedRho,
          xi: inheritedXi,
          warnings: ['Liga sin partidos históricos; predicción neutra no operativa.']
        };

    return {
      ...fit,
      league: leagueName,
      usedFallback: true,
      parameterSource: 'FALLBACK_GLOBAL_RHO_XI',
      inheritedFrom,
      inheritedParams: { rho: round(inheritedRho, 6), xi: round(inheritedXi, 6) },
      fallbackReasons,
      eligibilityThresholds: { minLeagueMatches, minAvgMatchesPerTeam, minEffectiveN, minUniqueTeams }
    };
  }

  // Intentar estimación MLE independiente por liga
  const nativeFit = fitSinglePoolMLE(matches, {
    estimateRho: true,
    xi: leagueXi,
    ridgeLambda,
    referenceDate,
    strictAntiLeakage: options.strictAntiLeakage === true,
    runMultiStart: options.runMultiStart !== false
  });

  // Si el optimizador falla en converger -> fallback explícito seguro
  if (!nativeFit.converged) {
    const inheritedRho = globalModel ? globalModel.globalRho : 0.0;
    const inheritedXi = globalModel ? globalModel.globalXi : 0.0;
    const fallbackFit = fitSinglePoolMLE(matches, {
      estimateRho: false,
      fixedRho: inheritedRho,
      xi: inheritedXi,
      ridgeLambda,
      referenceDate,
      strictAntiLeakage: options.strictAntiLeakage === true,
      runMultiStart: false
    });
    return {
      ...fallbackFit,
      league: leagueName,
      usedFallback: true,
      parameterSource: 'FALLBACK_OPTIMIZER_NON_CONVERGENCE',
      inheritedFrom: globalModel ? globalModel.modelId : 'POISSON_NEUTRAL_ZERO',
      inheritedParams: { rho: round(inheritedRho, 6), xi: round(inheritedXi, 6) },
      fallbackReasons: [`OPTIMIZER_NON_CONVERGENCE: ${nativeFit.optimizerStatus}`],
      eligibilityThresholds: { minLeagueMatches, minAvgMatchesPerTeam, minEffectiveN, minUniqueTeams }
    };
  }

  return {
    ...nativeFit,
    league: leagueName,
    usedFallback: false,
    parameterSource: 'LEAGUE_NATIVE_MLE',
    inheritedFrom: null,
    inheritedParams: null,
    fallbackReasons: [],
    eligibilityThresholds: { minLeagueMatches, minAvgMatchesPerTeam, minEffectiveN, minUniqueTeams }
  };
}

module.exports = {
  DEFAULT_CONFIG,
  DEFAULT_MAX_GOALS,
  DEFAULT_RHO_BOUNDS,
  DEFAULT_XI_BOUNDS,
  MS_PER_DAY,
  round,
  logFactorial,
  parseTimestampMs,
  validateAndSanitizeMatches,
  rhoFeasibleBounds,
  dixonColesTau,
  poissonPmf,
  buildScoreMatrixAnd1X2,
  computeTimeWeights,
  runLBFGS,
  fitSinglePoolMLE,
  predictMatchFromModel,
  estimateXiPrequential,
  fitGlobalDixonColes,
  fitLeagueDixonColesWithFallback
};
