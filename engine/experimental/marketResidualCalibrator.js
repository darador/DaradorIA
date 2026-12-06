/**
 * SUBFASE C5 — MARKET RESIDUAL CALIBRATOR (CAPA C CORE MATH)
 * (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Implementa la formulación multiclase anclada al mercado para 1X2
 * (orden canónico: 0 = Local, 1 = Empate, 2 = Visitante como referencia):
 *
 *   log(P_final,k / P_final,2) = tau * log(P_market,k / P_market,2) + delta_k,   k in {0, 1}
 *   delta_k = b_k + w_k^T * z_i
 *
 * Modos soportados:
 *  1. M6-A (Calibración pura sin features externas): estima (tau, b_0, b_1) con
 *     penalización L2 hacia el punto neutro (tau = 1, b_0 = 0, b_1 = 0).
 *  2. M6-B / C / D / E (Residual Multinomial Regularizado): fija tau = 1 (o libre opcional)
 *     y estima (b_0, b_1, w_0, w_1) minimizando la log-verosimilitud negativa multiclase
 *     con penalización L2 estrictamente convexa -> óptimo global único vía L-BFGS.
 *
 * Garantías matemáticas:
 *  - Probabilidades estrictamente en (EPS_PROB, 1 - 2*EPS_PROB) y suma exacta = 1.
 *  - Control de valores extremos sobre |delta_k| <= maxLogitShift.
 *  - Cuando delta_0 = delta_1 = 0 y tau = 1 -> P_final === P_market con error < 1e-12.
 */

'use strict';

const { runLBFGS } = require('./dixonColesEngine');

const EPS_PROB = 1e-6;
const DEFAULT_MAX_LOGIT_SHIFT = 1.25;

function round(v, d = 6) {
  if (!Number.isFinite(v)) return null;
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

function clampProb(p) {
  return Math.min(1 - EPS_PROB, Math.max(EPS_PROB, Number(p)));
}

/**
 * Convierte vector de probabilidades 1X2 [pH, pD, pA] a log-odds relativos
 * respecto a la categoría de referencia (índice 2 = Visitante):
 *   [ log(pH / pA), log(pD / pA), 0 ]
 */
function marketProbsToLogOdds(probs1x2) {
  if (!Array.isArray(probs1x2) || probs1x2.length !== 3) {
    throw new RangeError('Se requiere vector 1X2 de longitud 3 [pH, pD, pA].');
  }
  const sum = probs1x2[0] + probs1x2[1] + probs1x2[2];
  if (!Number.isFinite(sum) || Math.abs(sum - 1.0) > 1e-3 || probs1x2.some(p => !Number.isFinite(p) || p < -1e-9 || p > 1 + 1e-9)) {
    throw new RangeError(`Vector 1X2 inválido: ${JSON.stringify(probs1x2)} (suma=${sum})`);
  }
  const p0 = clampProb(probs1x2[0] / sum);
  const p1 = clampProb(probs1x2[1] / sum);
  const p2 = clampProb(probs1x2[2] / sum);
  return [Math.log(p0 / p2), Math.log(p1 / p2), 0.0];
}

/**
 * Softmax multiclase estable con guarda de extremos y verificación de suma = 1.
 */
function softmax3(eta0, eta1, eta2 = 0.0, options = {}) {
  const minProb = options.minProb ?? EPS_PROB;
  const m = Math.max(eta0, eta1, eta2);
  const e0 = Math.exp(eta0 - m);
  const e1 = Math.exp(eta1 - m);
  const e2 = Math.exp(eta2 - m);
  const s = e0 + e1 + e2;

  let p0 = Math.max(minProb, e0 / s);
  let p1 = Math.max(minProb, e1 / s);
  let p2 = Math.max(minProb, e2 / s);
  const norm = p0 + p1 + p2;
  p0 /= norm;
  p1 /= norm;
  p2 /= norm;

  return [p0, p1, p2];
}

/**
 * Aplica ajuste residual (delta0, delta1) y escala de temperatura `tau` sobre P_market.
 * Acota |delta_k| <= maxLogitShift para impedir extrapolaciones extremas.
 */
function applyResidualAdjustment(marketProbs, delta0, delta1, options = {}) {
  const tau = options.tau ?? 1.0;
  const maxLogitShift = options.maxLogitShift ?? DEFAULT_MAX_LOGIT_SHIFT;
  const mLog = marketProbsToLogOdds(marketProbs);

  const d0Clamped = Math.max(-maxLogitShift, Math.min(maxLogitShift, Number(delta0) || 0));
  const d1Clamped = Math.max(-maxLogitShift, Math.min(maxLogitShift, Number(delta1) || 0));
  const clipped = (Math.abs(d0Clamped - (Number(delta0) || 0)) > 1e-12) || (Math.abs(d1Clamped - (Number(delta1) || 0)) > 1e-12);

  const eta0 = tau * mLog[0] + d0Clamped;
  const eta1 = tau * mLog[1] + d1Clamped;
  const probs = softmax3(eta0, eta1, 0.0, { minProb: options.minProb ?? EPS_PROB });

  return {
    probs,
    sum: probs[0] + probs[1] + probs[2],
    marketLogOdds: mLog,
    deltaApplied: [d0Clamped, d1Clamped],
    deltaClipped: clipped,
    tauApplied: tau,
    deltaPp: [
      round((probs[0] - marketProbs[0]) * 100, 3),
      round((probs[1] - marketProbs[1]) * 100, 3),
      round((probs[2] - marketProbs[2]) * 100, 3)
    ]
  };
}

/**
 * M6-A: Ajusta calibración pura sobre log-odds del mercado (tau, b0, b1)
 * sin ninguna variable estadística externa. Regularizado L2 hacia (tau=1, b0=0, b1=0).
 */
function fitMarketCalibrationOnly(trainSamples, options = {}) {
  const l2Lambda = options.l2Lambda ?? 5.0;
  const n = Array.isArray(trainSamples) ? trainSamples.length : 0;

  if (n < (options.minTrainSamples ?? 20)) {
    return {
      modelType: 'M6A_MARKET_CALIBRATION',
      trained: false,
      fallbackZeroAdjustment: true,
      fallbackReason: `INSUFFICIENT_TRAIN_SAMPLE (${n} < ${options.minTrainSamples ?? 20})`,
      tau: 1.0,
      b0: 0.0,
      b1: 0.0,
      l2Lambda,
      nTrain: n,
      converged: true
    };
  }

  const mLogs = trainSamples.map(s => marketProbsToLogOdds(s.marketProbs));
  const ys = trainSamples.map(s => s.observedIndex);

  // Parámetros x = [tau, b0, b1]
  const xInit = new Float64Array([1.0, 0.0, 0.0]);
  const invN = 1.0 / n;

  function evalFn(x) {
    const tau = x[0];
    const b0 = x[1];
    const b1 = x[2];
    if (tau < 0.25 || tau > 2.5) {
      return { feasible: false, value: Infinity, rawLogLikelihood: -Infinity, grad: new Float64Array(3) };
    }
    let negLL = 0;
    let gTau = 0;
    let gB0 = 0;
    let gB1 = 0;

    for (let i = 0; i < n; i++) {
      const m0 = mLogs[i][0];
      const m1 = mLogs[i][1];
      const p = softmax3(tau * m0 + b0, tau * m1 + b1, 0.0);
      const y = ys[i];
      negLL -= Math.log(clampProb(p[y]));
      const d0 = p[0] - (y === 0 ? 1 : 0);
      const d1 = p[1] - (y === 1 ? 1 : 0);
      gTau += d0 * m0 + d1 * m1;
      gB0 += d0;
      gB1 += d1;
    }

    const pen = 0.5 * l2Lambda * ((tau - 1.0) * (tau - 1.0) + b0 * b0 + b1 * b1);
    const grad = new Float64Array([
      (gTau + l2Lambda * (tau - 1.0)) * invN,
      (gB0 + l2Lambda * b0) * invN,
      (gB1 + l2Lambda * b1) * invN
    ]);

    return {
      feasible: true,
      value: (negLL + pen) * invN,
      rawLogLikelihood: -negLL,
      grad
    };
  }

  const sol = runLBFGS(xInit, evalFn, {
    maxIter: 200,
    gradTol: 1e-8,
    projectX: x => {
      x[0] = Math.max(0.3, Math.min(2.2, x[0]));
      x[1] = Math.max(-1.0, Math.min(1.0, x[1]));
      x[2] = Math.max(-1.0, Math.min(1.0, x[2]));
    }
  });

  return {
    modelType: 'M6A_MARKET_CALIBRATION',
    trained: sol.converged,
    fallbackZeroAdjustment: !sol.converged,
    fallbackReason: sol.converged ? null : `OPTIMIZER_NON_CONVERGENCE_${sol.status}`,
    tau: sol.converged ? sol.x[0] : 1.0,
    b0: sol.converged ? sol.x[1] : 0.0,
    b1: sol.converged ? sol.x[2] : 0.0,
    l2Lambda,
    nTrain: n,
    trainLogLoss: round(-sol.rawLogLikelihood * invN, 6),
    converged: sol.converged,
    iterations: sol.iterations,
    gradInfNorm: sol.gradInfNorm
  };
}

/**
 * M6-B / M6-C / M6-D / M6-E: Regresión logística multinomial residual anclada al mercado:
 *   eta_0 = tau * log(pH/pA) + b0 + w0^T * z
 *   eta_1 = tau * log(pD/pA) + b1 + w1^T * z
 *   eta_2 = 0
 *
 * Optimización L-BFGS estrictamente convexa con penalización L2 (`l2Lambda`) sobre (w0, w1)
 * y `interceptL2` sobre (b0, b1). Garantiza solución global única y control de sobreajuste.
 */
function fitMultinomialResidualModel(trainSamples, featureNames, options = {}) {
  const l2Lambda = options.l2Lambda ?? 20.0;
  const interceptL2 = options.interceptL2 ?? Math.max(5.0, l2Lambda * 0.5);
  const fitTemperature = options.fitTemperature === true;
  const minTrainSamples = options.minTrainSamples ?? 25;

  const d = Array.isArray(featureNames) ? featureNames.length : 0;
  const n = Array.isArray(trainSamples) ? trainSamples.length : 0;

  if (n < minTrainSamples || d === 0) {
    return {
      modelType: 'MULTINOMIAL_RESIDUAL',
      trained: false,
      fallbackZeroAdjustment: true,
      fallbackReason: n < minTrainSamples ? `INSUFFICIENT_TRAIN_SAMPLE (${n} < ${minTrainSamples})` : 'NO_FEATURES',
      featureNames: [...(featureNames || [])],
      tau: 1.0,
      b0: 0.0,
      b1: 0.0,
      w0: new Array(d).fill(0),
      w1: new Array(d).fill(0),
      l2Lambda,
      interceptL2,
      nTrain: n,
      converged: true
    };
  }

  const mLogs = trainSamples.map(s => marketProbsToLogOdds(s.marketProbs));
  const ys = trainSamples.map(s => s.observedIndex);
  const Z = trainSamples.map(s => s.zVector);

  // Layout x: [b0, b1, w0[0..d-1], w1[0..d-1], (tau si fitTemperature)]
  const dim = 2 + 2 * d + (fitTemperature ? 1 : 0);
  const idxTau = 2 + 2 * d;
  const xInit = new Float64Array(dim);
  if (fitTemperature) xInit[idxTau] = 1.0;

  const invN = 1.0 / n;

  function evalFn(x) {
    const b0 = x[0];
    const b1 = x[1];
    const tau = fitTemperature ? x[idxTau] : 1.0;
    if (tau < 0.3 || tau > 2.2) {
      return { feasible: false, value: Infinity, rawLogLikelihood: -Infinity, grad: new Float64Array(dim) };
    }

    const grad = new Float64Array(dim);
    let negLL = 0;

    for (let i = 0; i < n; i++) {
      const m0 = mLogs[i][0];
      const m1 = mLogs[i][1];
      const zi = Z[i];

      let lin0 = b0;
      let lin1 = b1;
      for (let j = 0; j < d; j++) {
        lin0 += x[2 + j] * zi[j];
        lin1 += x[2 + d + j] * zi[j];
      }

      const p = softmax3(tau * m0 + lin0, tau * m1 + lin1, 0.0);
      const y = ys[i];
      negLL -= Math.log(clampProb(p[y]));

      const err0 = p[0] - (y === 0 ? 1 : 0);
      const err1 = p[1] - (y === 1 ? 1 : 0);

      grad[0] += err0;
      grad[1] += err1;
      for (let j = 0; j < d; j++) {
        grad[2 + j] += err0 * zi[j];
        grad[2 + d + j] += err1 * zi[j];
      }
      if (fitTemperature) {
        grad[idxTau] += err0 * m0 + err1 * m1;
      }
    }

    // Penalización L2 estrictamente convexa
    let pen = 0.5 * interceptL2 * (b0 * b0 + b1 * b1);
    grad[0] += interceptL2 * b0;
    grad[1] += interceptL2 * b1;

    for (let j = 0; j < d; j++) {
      const w0j = x[2 + j];
      const w1j = x[2 + d + j];
      pen += 0.5 * l2Lambda * (w0j * w0j + w1j * w1j);
      grad[2 + j] += l2Lambda * w0j;
      grad[2 + d + j] += l2Lambda * w1j;
    }

    if (fitTemperature) {
      pen += 0.5 * interceptL2 * (tau - 1.0) * (tau - 1.0);
      grad[idxTau] += interceptL2 * (tau - 1.0);
    }

    for (let k = 0; k < dim; k++) grad[k] *= invN;

    return {
      feasible: true,
      value: (negLL + pen) * invN,
      rawLogLikelihood: -negLL,
      grad
    };
  }

  const sol = runLBFGS(xInit, evalFn, {
    maxIter: 250,
    gradTol: 1e-8,
    projectX: x => {
      if (fitTemperature) x[idxTau] = Math.max(0.3, Math.min(2.2, x[idxTau]));
    }
  });

  if (!sol.converged) {
    return {
      modelType: 'MULTINOMIAL_RESIDUAL',
      trained: false,
      fallbackZeroAdjustment: true,
      fallbackReason: `OPTIMIZER_NON_CONVERGENCE_${sol.status}`,
      featureNames: [...featureNames],
      tau: 1.0,
      b0: 0.0,
      b1: 0.0,
      w0: new Array(d).fill(0),
      w1: new Array(d).fill(0),
      l2Lambda,
      interceptL2,
      nTrain: n,
      converged: false
    };
  }

  const w0 = [];
  const w1 = [];
  const coeffSummary = {};
  for (let j = 0; j < d; j++) {
    w0.push(sol.x[2 + j]);
    w1.push(sol.x[2 + d + j]);
    coeffSummary[featureNames[j]] = {
      wHomeVsAway: round(sol.x[2 + j], 5),
      wDrawVsAway: round(sol.x[2 + d + j], 5),
      l2Magnitude: round(Math.sqrt(sol.x[2 + j] * sol.x[2 + j] + sol.x[2 + d + j] * sol.x[2 + d + j]), 5)
    };
  }

  return {
    modelType: 'MULTINOMIAL_RESIDUAL',
    trained: true,
    fallbackZeroAdjustment: false,
    fallbackReason: null,
    featureNames: [...featureNames],
    tau: fitTemperature ? sol.x[idxTau] : 1.0,
    b0: sol.x[0],
    b1: sol.x[1],
    w0,
    w1,
    coeffSummary,
    l2Lambda,
    interceptL2,
    nTrain: n,
    trainLogLoss: round(-sol.rawLogLikelihood * invN, 6),
    converged: true,
    iterations: sol.iterations,
    gradInfNorm: sol.gradInfNorm
  };
}

module.exports = {
  EPS_PROB,
  DEFAULT_MAX_LOGIT_SHIFT,
  marketProbsToLogOdds,
  softmax3,
  applyResidualAdjustment,
  fitMarketCalibrationOnly,
  fitMultinomialResidualModel
};
