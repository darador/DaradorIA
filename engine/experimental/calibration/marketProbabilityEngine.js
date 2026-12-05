/**
 * SUBFASE C1 — MARKET PROBABILITY ENGINE (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Implementa extracción de probabilidades implícitas sin margen (devigging):
 *  1. Baseline Proporcional (Multiplicativo): p_i = q_i / beta
 *  2. Shin (1993) / Jullien & Salanié (1994) / Štrumbelj (2014):
 *       p_i(z) = (sqrt(z^2 + 4 * (1 - z) * (q_i^2 / beta)) - z) / (2 * (1 - z))
 *     donde q_i = 1 / o_i, beta = sum(q_i), y z in [0, 1) es la fracción única de
 *     apostadores informados (insiders) tal que sum_i p_i(z) = 1.
 *
 * Referencias metodológicas:
 *  - Shin, H. S. (1993). "Measuring the Incidence of Insider Trading in a Market for
 *    State-Contingent Claims." The Economic Journal, 103(420), 1141–1153.
 *  - Jullien, B., & Salanié, B. (1994). "Measuring the Incidence of Insider Trading:
 *    A Comment on Shin." The Economic Journal, 104(427), 1418–1419.
 *  - Štrumbelj, E. (2014). "On Determining Probability Forecasts from Betting Odds."
 *    International Journal of Forecasting, 30(4), 934–943.
 *
 * Restricción estricta: módulo 100% aislado en engine/experimental/. NO altera
 * PredictionEngine V1, RiskManager ni ledger histórico.
 */

'use strict';

const EPS = 1e-13;
const MAX_ITER = 200;

/**
 * Márgenes típicos de referencia por casa (solo para reconstrucción single-sided
 * cuando la pata opuesta no fue registrada en el histórico; siempre declarado explícitamente).
 */
const DEFAULT_BOOKMAKER_OVERROUND = {
  pinnacle: 1.028,
  'betfair exchange': 1.020,
  betfair: 1.030,
  bet365: 1.058,
  'betmgm uk': 1.064,
  'paddy power': 1.068,
  betvictor: 1.062,
  coral: 1.068,
  ladbrokes: 1.068,
  betway: 1.065,
  'all british casino': 1.055,
  betfred: 1.070,
  'sky bet': 1.072,
  default: 1.060
};

function validateOddsVector(oddsVector) {
  if (!Array.isArray(oddsVector) || oddsVector.length < 2) {
    throw new RangeError('Se requiere un vector de al menos 2 cuotas decimales válidas (> 1.0).');
  }
  const clean = oddsVector.map(Number);
  for (let i = 0; i < clean.length; i++) {
    if (!Number.isFinite(clean[i]) || clean[i] <= 1.0) {
      throw new RangeError(`Cuota inválida en índice ${i}: ${oddsVector[i]} (debe ser > 1.0).`);
    }
  }
  return clean;
}

/**
 * Baseline — Devig Proporcional (Multiplicativo): p_i = (1 / o_i) / sum(1 / o_j)
 */
function devigProportional(oddsVector) {
  const odds = validateOddsVector(oddsVector);
  const rawImplied = odds.map(o => 1 / o);
  const beta = rawImplied.reduce((a, b) => a + b, 0);
  const probabilities = rawImplied.map(q => q / beta);

  return {
    method: 'proportional',
    odds,
    rawImplied,
    probabilities,
    overround: beta,
    overroundPct: Number(((beta - 1) * 100).toFixed(4)),
    z: 0
  };
}

/**
 * Evalúa el vector de probabilidades de Shin p(z) para un z in [0, 1).
 */
function shinProbabilitiesAtZ(rawImplied, beta, z) {
  const oneMinusZ = 1 - z;
  if (oneMinusZ <= 0) {
    return rawImplied.map(q => (q * q) / beta);
  }
  return rawImplied.map(q => {
    const disc = z * z + 4 * oneMinusZ * ((q * q) / beta);
    return (Math.sqrt(disc) - z) / (2 * oneMinusZ);
  });
}

/**
 * Devig exacto de Shin (1993) / Štrumbelj (2014) para cualquier mercado n-way (n >= 2).
 *
 * Propiedad demostrada:
 *   f(z) = sum_i p_i(z) - 1 es continua y estrictamente decreciente en [0, 1):
 *   - f(0) = sqrt(beta) - 1 > 0  (para todo beta > 1)
 *   - lim_{z -> 1-} f(z) = sum(q_i^2)/beta - 1 < 0  (pues q_i < 1 => q_i^2 < q_i)
 *   Por lo tanto existe una única raíz z* in (0, 1) hallada por bisección con precisión < 1e-13.
 */
function devigShin(oddsVector, options = {}) {
  const tol = options.tol ?? EPS;
  const maxIter = options.maxIter ?? MAX_ITER;
  const odds = validateOddsVector(oddsVector);
  const rawImplied = odds.map(o => 1 / o);
  const beta = rawImplied.reduce((a, b) => a + b, 0);

  // Si no hay sobreprecio positivo (beta <= 1, ej. arbitraje o mercado sin vig), normalización exacta
  if (beta <= 1 + 1e-12) {
    const probabilities = rawImplied.map(q => q / beta);
    return {
      method: 'shin_1993',
      mode: beta < 1 - 1e-9 ? 'negative_overround_fallback_proportional' : 'zero_overround',
      odds,
      rawImplied,
      probabilities,
      overround: beta,
      overroundPct: Number(((beta - 1) * 100).toFixed(4)),
      z: 0,
      iterations: 0,
      sumProbabilities: probabilities.reduce((a, b) => a + b, 0),
      maxEquilibriumResidual: 0
    };
  }

  let lo = 0.0;
  let hi = 1.0 - 1e-12;
  let mid = 0.0;
  let probs = null;
  let iter = 0;

  for (iter = 1; iter <= maxIter; iter++) {
    mid = 0.5 * (lo + hi);
    probs = shinProbabilitiesAtZ(rawImplied, beta, mid);
    const fMid = probs.reduce((a, b) => a + b, 0) - 1.0;

    if (Math.abs(fMid) <= tol || (hi - lo) <= tol) {
      break;
    }
    if (fMid > 0) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  // Re-normalización infinitesimal de redondeo IEEE-754 (orden 1e-14)
  const sumP = probs.reduce((a, b) => a + b, 0);
  const probabilities = probs.map(p => p / sumP);

  // Verificar residuo de la ecuación de equilibrio de Shin: q_i = sqrt(beta * (z*p_i + (1-z)*p_i^2))
  let maxResidual = 0;
  for (let i = 0; i < probabilities.length; i++) {
    const qHat = Math.sqrt(beta * (mid * probabilities[i] + (1 - mid) * probabilities[i] * probabilities[i]));
    maxResidual = Math.max(maxResidual, Math.abs(qHat - rawImplied[i]));
  }

  return {
    method: 'shin_1993',
    mode: 'exact_full_book',
    odds,
    rawImplied,
    probabilities,
    overround: beta,
    overroundPct: Number(((beta - 1) * 100).toFixed(4)),
    z: mid,
    iterations: iter,
    sumProbabilities: probabilities.reduce((a, b) => a + b, 0),
    maxEquilibriumResidual: maxResidual
  };
}

/**
 * Compara lado a lado Devig Proporcional vs Shin (1993) para un mercado completo.
 */
function compareDevigMethods(oddsVector, labels = null) {
  const prop = devigProportional(oddsVector);
  const shin = devigShin(oddsVector);
  const n = prop.odds.length;

  const outcomes = [];
  let maxAbsDiff = 0;
  for (let i = 0; i < n; i++) {
    const diff = shin.probabilities[i] - prop.probabilities[i];
    maxAbsDiff = Math.max(maxAbsDiff, Math.abs(diff));
    outcomes.push({
      label: Array.isArray(labels) && labels[i] ? labels[i] : `outcome_${i}`,
      odds: prop.odds[i],
      rawImplied: Number(prop.rawImplied[i].toFixed(6)),
      pProportional: Number(prop.probabilities[i].toFixed(6)),
      pShin: Number(shin.probabilities[i].toFixed(6)),
      deltaProb: Number(diff.toFixed(6)),
      deltaPp: Number((diff * 100).toFixed(3))
    });
  }

  const maxOdds = Math.max(...prop.odds);
  const minOdds = Math.min(...prop.odds);

  return {
    outcomeCount: n,
    overround: Number(prop.overround.toFixed(6)),
    overroundPct: Number(((prop.overround - 1) * 100).toFixed(3)),
    shinZ: Number(shin.z.toFixed(6)),
    asymmetryRatio: Number((maxOdds / minOdds).toFixed(3)),
    maxAbsDiffPp: Number((maxAbsDiff * 100).toFixed(3)),
    outcomes
  };
}

/**
 * Resuelve margen de referencia para un bookmaker cuando solo existe cuota de un lado.
 */
function getEstimatedOverroundForBookmaker(bookmakerName, fallbackOverround = 1.06) {
  const norm = String(bookmakerName || '').toLowerCase().trim();
  if (!norm) return fallbackOverround;
  for (const [key, val] of Object.entries(DEFAULT_BOOKMAKER_OVERROUND)) {
    if (key !== 'default' && norm.includes(key)) return val;
  }
  return fallbackOverround;
}

/**
 * Reconstrucción explícitamente etiquetada para mercados 2-way cuando el histórico
 * solo almacenó una pata (single-sided).
 * Dada cuota o_1 y sobreprecio estimado beta > 1:
 *   q_1 = 1 / o_1,  q_2_reconstructed = beta - q_1  =>  o_2_reconstructed = 1 / q_2_reconstructed
 * ADVERTENCIA METODOLÓGICA: NO equivale a una cuota opuesta observada. Se utiliza
 * exclusivamente para auditoría de sensibilidad histórica en Shadow Mode.
 */
function devigSingleSidedReconstructed(odds, estimatedOverround = 1.06) {
  const o1 = Number(odds);
  const beta = Number(estimatedOverround);
  if (!Number.isFinite(o1) || o1 <= 1.0) {
    throw new RangeError(`Cuota inválida: ${odds}`);
  }
  if (!Number.isFinite(beta) || beta <= 1.0) {
    throw new RangeError(`Overround estimado inválido: ${estimatedOverround}`);
  }
  const q1 = 1 / o1;
  const q2 = beta - q1;
  if (q2 <= 1e-4 || q2 >= 1.0) {
    // Cuota demasiado extrema para el beta supuesto: fallback proporcional acotado
    const pProp = Math.min(1 - 1e-6, Math.max(1e-6, q1 / beta));
    return {
      mode: 'single_sided_reconstructed_clamped',
      odds: o1,
      reconstructedOppositeOdds: null,
      estimatedOverround: beta,
      pRaw: q1,
      pProportional: pProp,
      pShin: pProp,
      deltaPp: 0,
      shinZ: 0
    };
  }
  const o2 = 1 / q2;
  const cmp = compareDevigMethods([o1, o2], ['target', 'reconstructed_opposite']);
  return {
    mode: 'single_sided_reconstructed',
    odds: o1,
    reconstructedOppositeOdds: Number(o2.toFixed(4)),
    estimatedOverround: beta,
    pRaw: Number(q1.toFixed(6)),
    pProportional: cmp.outcomes[0].pProportional,
    pShin: cmp.outcomes[0].pShin,
    deltaPp: cmp.outcomes[0].deltaPp,
    shinZ: cmp.shinZ
  };
}

/**
 * Evalúa la cercanía entre un vector estimado pHat y un vector de referencia sharp pRef
 * (ej. Pinnacle): MAE, RMSE, Brier-MSE y Divergencia KL(pRef || pHat).
 */
function evaluateDistanceToSharp(pHat, pRef) {
  if (!Array.isArray(pHat) || !Array.isArray(pRef) || pHat.length !== pRef.length) {
    throw new RangeError('Vectores pHat y pRef deben tener igual longitud.');
  }
  const n = pHat.length;
  let absSum = 0;
  let sqSum = 0;
  let kl = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.min(1 - 1e-9, Math.max(1e-9, pHat[i]));
    const r = Math.min(1 - 1e-9, Math.max(1e-9, pRef[i]));
    absSum += Math.abs(a - r);
    sqSum += (a - r) * (a - r);
    kl += r * Math.log(r / a);
  }
  return {
    mae: absSum / n,
    rmse: Math.sqrt(sqSum / n),
    mse: sqSum / n,
    klDivergence: Math.max(0, kl)
  };
}

module.exports = {
  DEFAULT_BOOKMAKER_OVERROUND,
  devigProportional,
  devigShin,
  compareDevigMethods,
  getEstimatedOverroundForBookmaker,
  devigSingleSidedReconstructed,
  evaluateDistanceToSharp
};
