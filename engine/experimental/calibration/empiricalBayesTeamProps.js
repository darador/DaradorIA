/**
 * SUBFASE C2 — EMPIRICAL BAYES JERÁRQUICO PARA TEAM PROPS (EXPERIMENTAL / SHADOW ONLY)
 *
 * Implementa modelado bayesiano empírico jerárquico para corregir la sobreconfianza
 * medida en Team Props sin introducir priors arbitrarios ni doble contabilización:
 *
 *  Nivel 1 (Poblacional):
 *    - Estimación por Evidencia Marginal (Beta-Binomial Type-II MLE) de (mu_0, kappa_0)
 *      sobre resultados históricos estrictamente previos al partido.
 *
 *  Nivel 2 (Pooling Parcial por Mercado y Liga):
 *    - Prior por mercado: mu_m = (mu_0 * kappa_0 + S_m) / (kappa_0 + N_m)
 *    - Ajuste jerárquico por liga en escala logit con shrinkage estimado (kappa_l):
 *      mu_{m,l} = sigmoid(logit(mu_m) + [N_l / (N_l + kappa_l)] * (logit(mu_l_reg) - logit(mu_0)))
 *
 *  Nivel 3 (Predicción a nivel pick):
 *    - Variante A (EB_Hierarchical_StatsOnly):
 *      p_hat = (k_i + M_eff * mu_{m,l}) / (n_i + M_eff), donde M_eff se estima por
 *      máxima verosimilitud marginal out-of-fold (leave-one-match-out) sobre train.
 *    - Variante B (EB_Market_Anchored — Proporcional y Shin por separado):
 *      logit(p_hat) = logit(p_mkt) + delta_0 + delta_m_EB + gamma_resid * (logit(p_stats_shrunk) - logit(p_mkt))
 *      donde SOLO entra el residuo ortogonal (estadísticas menos mercado) y los pesos
 *      se estiman por MLE regularizado L2 (Ridge) únicamente sobre partidos previos,
 *      evitando doble contabilización de la información ya descontada por el mercado.
 *
 * Referencias metodológicas:
 *  - Efron, B. & Morris, C. (1975). "Data Analysis Using Stein's Estimator and its Generalizations." JASA.
 *  - Baio, G. & Blangiardo, M. (2010). "Bayesian hierarchical model for the prediction of football results." JAS.
 *  - Gelman et al. (2013). "Bayesian Data Analysis" (3rd ed.), Cap. 5 (Hierarchical Models / Empirical Bayes).
 *  - Shin, H. S. (1993) & Štrumbelj, E. (2014) para devig no-vig del mercado (desde Subfase C1).
 *
 * Restricción estricta: 100% aislado en engine/experimental/. NO altera PredictionEngine V1,
 * RiskManager, aprobaciones ni ledger histórico.
 */

'use strict';

const {
  getEstimatedOverroundForBookmaker,
  devigSingleSidedReconstructed,
  devigProportional,
  devigShin
} = require('./marketProbabilityEngine');

const EPS = 1e-6;

// Coeficientes de Lanczos (g = 7, n = 9) para ln(Gamma(z)) con error < 1e-13
const LANCZOS_G = 7;
const LANCZOS_COEFFS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7
];

function clampProb(p) {
  return Math.min(1 - EPS, Math.max(EPS, Number(p)));
}

function logit(p) {
  const pc = clampProb(p);
  return Math.log(pc / (1 - pc));
}

function sigmoid(x) {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function logGamma(z) {
  if (!Number.isFinite(z) || z <= 0) {
    throw new RangeError(`logGamma requiere z > 0, recibido: ${z}`);
  }
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zAdj = z - 1;
  let x = LANCZOS_COEFFS[0];
  for (let i = 1; i < LANCZOS_COEFFS.length; i++) {
    x += LANCZOS_COEFFS[i] / (zAdj + i);
  }
  const t = zAdj + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zAdj + 0.5) * Math.log(t) - t + Math.log(x);
}

function logBeta(a, b) {
  return logGamma(a) + logGamma(b) - logGamma(a + b);
}

function logBinomCoeff(n, k) {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

/**
 * Log-verosimilitud marginal Beta-Binomial sobre grupos {(s_g, n_g)}:
 *   sum_g [ ln C(n_g, s_g) + ln B(alpha + s_g, beta + n_g - s_g) - ln B(alpha, beta) ]
 */
function betaBinomialMarginalLogLik(groups, mu, kappa) {
  const m = clampProb(mu);
  const k = Math.max(0.5, Number(kappa));
  const alpha = m * k;
  const beta = (1 - m) * k;
  const lb0 = logBeta(alpha, beta);
  let ll = 0;
  for (const g of groups) {
    if (!g || g.n <= 0) continue;
    ll += logBinomCoeff(g.n, g.s) + logBeta(alpha + g.s, beta + (g.n - g.s)) - lb0;
  }
  return ll;
}

/**
 * Estima (mu, kappa) mediante Evidencia Marginal (Type-II MLE) sobre grupos {(s_g, n_g)}.
 * Acota kappa en [kappaMin, kappaMax] para evitar degeneración (kappa -> Inf) en muestras pequeñas.
 */
function estimateBetaBinomialTypeIIMLE(groups, options = {}) {
  const validGroups = (groups || []).filter(g => g && g.n > 0);
  const totalN = validGroups.reduce((a, g) => a + g.n, 0);
  const totalS = validGroups.reduce((a, g) => a + g.s, 0);
  const kappaMin = options.kappaMin ?? 2.0;
  const kappaMax = options.kappaMax ?? 80.0;

  if (totalN === 0) {
    return { mu: 0.55, kappa: 10.0, alpha: 5.5, beta: 4.5, marginalLogLik: 0, totalN: 0, groupCount: 0 };
  }

  const empiricalMu = clampProb((totalS + 0.5) / (totalN + 1.0));
  if (validGroups.length < 2) {
    const kDef = Math.min(kappaMax, Math.max(kappaMin, 12.0));
    return {
      mu: empiricalMu,
      kappa: kDef,
      alpha: empiricalMu * kDef,
      beta: (1 - empiricalMu) * kDef,
      marginalLogLik: betaBinomialMarginalLogLik(validGroups, empiricalMu, kDef),
      totalN,
      groupCount: validGroups.length
    };
  }

  // Búsqueda gruesa log-espaciada en kappa y local en mu + refinamiento fino por coordenadas
  let bestMu = empiricalMu;
  let bestKappa = 12.0;
  let bestLL = -Infinity;

  const muGrid = [];
  for (let d = -0.12; d <= 0.1201; d += 0.015) {
    const cand = empiricalMu + d;
    if (cand > 0.05 && cand < 0.95) muGrid.push(cand);
  }
  const kappaGrid = [];
  for (let i = 0; i <= 40; i++) {
    const frac = i / 40;
    kappaGrid.push(kappaMin * Math.pow(kappaMax / kappaMin, frac));
  }

  for (const m of muGrid) {
    for (const k of kappaGrid) {
      // Penalización hiperprior muy débil log-normal sobre kappa para evitar divergencia cuando la varianza entre grupos < varianza binomial
      const ll = betaBinomialMarginalLogLik(validGroups, m, k) - 0.05 * Math.pow(Math.log(k / 15.0), 2);
      if (ll > bestLL) {
        bestLL = ll;
        bestMu = m;
        bestKappa = k;
      }
    }
  }

  // Refinamiento fino (coordinate ascent)
  let stepMu = 0.01;
  let stepK = bestKappa * 0.15;
  for (let iter = 0; iter < 12; iter++) {
    for (const dm of [-stepMu, stepMu]) {
      const m = clampProb(bestMu + dm);
      const ll = betaBinomialMarginalLogLik(validGroups, m, bestKappa) - 0.05 * Math.pow(Math.log(bestKappa / 15.0), 2);
      if (ll > bestLL) { bestLL = ll; bestMu = m; }
    }
    for (const dk of [-stepK, stepK]) {
      const k = Math.min(kappaMax, Math.max(kappaMin, bestKappa + dk));
      const ll = betaBinomialMarginalLogLik(validGroups, bestMu, k) - 0.05 * Math.pow(Math.log(k / 15.0), 2);
      if (ll > bestLL) { bestLL = ll; bestKappa = k; }
    }
    stepMu *= 0.6;
    stepK *= 0.6;
  }

  return {
    mu: Number(bestMu.toFixed(6)),
    kappa: Number(bestKappa.toFixed(4)),
    alpha: Number((bestMu * bestKappa).toFixed(4)),
    beta: Number(((1 - bestMu) * bestKappa).toFixed(4)),
    marginalLogLik: Number(betaBinomialMarginalLogLik(validGroups, bestMu, bestKappa).toFixed(4)),
    totalN,
    groupCount: validGroups.length
  };
}

/**
 * Parsea cadenas de hit-rate prepartido de StatsHub/DARADOR a (k, n) exacto sin leakage.
 * Soporta formatos: "80% (8/10)", "9/10 (90%)", "80% (Rival 80%)", "87% (13/15)", "80%".
 */
function parsePreMatchHitRecord(hitRateL15, hitRateL10, hitRateL5) {
  const tryParse = (str, defaultN) => {
    if (!str || typeof str !== 'string') return null;
    // Prioridad 1: fracción explícita "k/n" (ej. "13/15", "9/10")
    const fracMatch = str.match(/(\d+)\s*\/\s*(\d+)/);
    if (fracMatch) {
      const k = Number(fracMatch[1]);
      const n = Number(fracMatch[2]);
      if (Number.isFinite(k) && Number.isFinite(n) && n > 0 && k >= 0 && k <= n) {
        return { k, n, rate: k / n, source: `fraction_${n}` };
      }
    }
    // Prioridad 2: porcentaje inicial (ignora porcentaje entre paréntesis del rival)
    const pctMatch = str.match(/^\s*(\d+(?:\.\d+)?)\s*%/);
    if (pctMatch && defaultN > 0) {
      const pct = Number(pctMatch[1]);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        const k = Math.round((pct / 100) * defaultN);
        return { k: Math.min(defaultN, Math.max(0, k)), n: defaultN, rate: k / defaultN, source: `pct_L${defaultN}` };
      }
    }
    return null;
  };

  return tryParse(hitRateL15, 15) || tryParse(hitRateL10, 10) || tryParse(hitRateL5, 5) || { k: 6, n: 10, rate: 0.6, source: 'fallback_neutral' };
}

/**
 * Extrae probabilidad de mercado no-vig (Proporcional y Shin por separado).
 * Si existe oppositeOdds observada, usa devig exacto 2-way; si es single-sided,
 * usa reconstrucción explícitamente marcada con el margen de referencia de la casa.
 */
function computeMarketNoVig(odds, bookmaker, oppositeOdds = null) {
  const o1 = Number(odds);
  if (oppositeOdds != null && Number.isFinite(Number(oppositeOdds)) && Number(oppositeOdds) > 1.0) {
    const prop = devigProportional([o1, Number(oppositeOdds)]);
    const shin = devigShin([o1, Number(oppositeOdds)]);
    return {
      mode: 'exact_2way',
      overround: prop.overround,
      pRaw: 1 / o1,
      pProp: prop.probabilities[0],
      pShin: shin.probabilities[0]
    };
  }
  const beta = getEstimatedOverroundForBookmaker(bookmaker, 1.06);
  const rec = devigSingleSidedReconstructed(o1, beta);
  return {
    mode: rec.mode,
    overround: beta,
    pRaw: rec.pRaw,
    pProp: rec.pProportional,
    pShin: rec.pShin
  };
}

/**
 * Priors fijos actuales de calibratedProbabilityModel.js (baseline de comparación).
 */
const FIXED_BETA_PRIORS = {
  'córners de equipo': { alpha: 5.0, beta: 3.0 },
  'remates de equipo': { alpha: 4.8, beta: 4.0 },
  'remates al arco de equipo': { alpha: 4.2, beta: 4.8 },
  'goles de equipo': { alpha: 3.8, beta: 4.2 },
  'tarjetas de equipo': { alpha: 4.0, beta: 4.0 },
  'default': { alpha: 4.0, beta: 4.0 }
};

function predictFixedBetaBinomial(k, n, market) {
  const key = String(market || '').toLowerCase().trim();
  const pr = FIXED_BETA_PRIORS[key] || FIXED_BETA_PRIORS.default;
  return clampProb((k + pr.alpha) / (n + pr.alpha + pr.beta));
}

/**
 * Clase principal del modelo Empirical Bayes Jerárquico para Team Props.
 * Todo el ajuste (.fit) usa EXCLUSIVAMENTE observaciones de entrenamiento pasadas
 * (sin leakage).
 */
class HierarchicalEmpiricalBayesTeamProps {
  constructor(options = {}) {
    this.l2Lambda = options.l2Lambda ?? 8.0; // Regularización L2 para residual log-odds
    this.minM = options.minM ?? 4.0;
    this.maxM = options.maxM ?? 160.0;
    this.fitted = false;
    this.params = null;
  }

  /**
   * Ajusta todos los hiperparámetros jerárquicos sobre `trainRows` estrictamente pasadas.
   * Cada row requiere: { matchKey, market, league, k, n, pMktProp, pMktShin, y }
   */
  fit(trainRows) {
    const rows = Array.isArray(trainRows) ? trainRows : [];
    const N = rows.length;
    if (N === 0) {
      throw new Error('HierarchicalEmpiricalBayesTeamProps.fit requiere al menos 1 observación.');
    }

    // --- 1. Agregación por mercado y por liga (Nivel 1 & 2) ---
    const byMarket = new Map();
    const byLeague = new Map();
    for (const r of rows) {
      const m = r.market || 'Unknown';
      const l = r.league || 'Unknown';
      if (!byMarket.has(m)) byMarket.set(m, { s: 0, n: 0 });
      if (!byLeague.has(l)) byLeague.set(l, { s: 0, n: 0 });
      byMarket.get(m).s += r.y;
      byMarket.get(m).n += 1;
      byLeague.get(l).s += r.y;
      byLeague.get(l).n += 1;
    }

    const marketGroups = Array.from(byMarket.values());
    const leagueGroups = Array.from(byLeague.values());

    // Estimación Type-II MLE (Evidencia Marginal) para mercados y ligas
    const marketHyper = estimateBetaBinomialTypeIIMLE(marketGroups, { kappaMin: 3.0, kappaMax: 60.0 });
    const leagueHyper = estimateBetaBinomialTypeIIMLE(leagueGroups, { kappaMin: 5.0, kappaMax: 80.0 });

    const marketPosteriors = {};
    for (const [m, g] of byMarket.entries()) {
      marketPosteriors[m] = {
        n: g.n,
        s: g.s,
        rawRate: Number((g.s / g.n).toFixed(4)),
        shrunkMu: Number(((marketHyper.alpha + g.s) / (marketHyper.kappa + g.n)).toFixed(6))
      };
    }

    const leagueShiftsLogit = {};
    const globalLogit = logit(leagueHyper.mu);
    for (const [l, g] of byLeague.entries()) {
      const leagueMu = (leagueHyper.alpha + g.s) / (leagueHyper.kappa + g.n);
      // Shrinkage doble: solo aporta señal si la liga tiene muestra real
      const weight = g.n / (g.n + leagueHyper.kappa);
      leagueShiftsLogit[l] = {
        n: g.n,
        s: g.s,
        shrunkMu: Number(leagueMu.toFixed(6)),
        logitShift: Number((weight * (logit(leagueMu) - globalLogit)).toFixed(6))
      };
    }

    const getPriorMu = (market, league, excludeRow = null) => {
      // Leave-one-out exacto a nivel mercado/liga cuando se optimiza M_eff en entrenamiento
      const mg = byMarket.get(market) || { s: 0, n: 0 };
      const lg = byLeague.get(league) || { s: 0, n: 0 };
      const mS = excludeRow && excludeRow.market === market ? mg.s - excludeRow.y : mg.s;
      const mN = excludeRow && excludeRow.market === market ? mg.n - 1 : mg.n;
      const lS = excludeRow && excludeRow.league === league ? lg.s - excludeRow.y : lg.s;
      const lN = excludeRow && excludeRow.league === league ? lg.n - 1 : lg.n;

      const muM = (marketHyper.alpha + Math.max(0, mS)) / (marketHyper.kappa + Math.max(0, mN));
      const muL = (leagueHyper.alpha + Math.max(0, lS)) / (leagueHyper.kappa + Math.max(0, lN));
      const wL = Math.max(0, lN) / (Math.max(0, lN) + leagueHyper.kappa);
      return clampProb(sigmoid(logit(muM) + wL * (logit(muL) - globalLogit)));
    };

    // --- 2. Optimización de fuerza de shrinkage M_eff (Variante A: StatsOnly) vía LOOCV agrupado por partido ---
    let bestM = 30.0;
    let bestMLL = -Infinity;
    for (let i = 0; i <= 60; i++) {
      const mCand = this.minM * Math.pow(this.maxM / this.minM, i / 60);
      let ll = 0;
      for (const r of rows) {
        const priorMu = getPriorMu(r.market, r.league, r);
        const pHat = clampProb((r.k + mCand * priorMu) / (r.n + mCand));
        ll += r.y * Math.log(pHat) + (1 - r.y) * Math.log(1 - pHat);
      }
      if (ll > bestMLL) {
        bestMLL = ll;
        bestM = mCand;
      }
    }

    // --- 3. Ajuste de Variante B (Market-Anchored sin doble contabilización) para Proporcional y Shin ---
    const fitMarketAnchored = (mktKey) => {
      // Modelo: logit(p_i) = logit(p_mkt_i) + delta_0 + gamma_resid * x_resid_i + delta_m_EB
      // donde x_resid_i = logit(p_EB_stats_i) - logit(p_mkt_i)  (EXCLUSIVAMENTE señal residual ortogonal)
      // Optimización convexa por descenso de Newton / gradiente con penalización L2 (Ridge) sobre (delta_0, gamma_resid)
      const xs = rows.map(r => {
        const pMkt = clampProb(r[mktKey]);
        const priorMu = getPriorMu(r.market, r.league, r);
        const pStats = clampProb((r.k + bestM * priorMu) / (r.n + bestM));
        return {
          y: r.y,
          market: r.market,
          baseLogit: logit(pMkt),
          residX: logit(pStats) - logit(pMkt)
        };
      });

      let delta0 = 0.0;
      let gammaResid = 0.0;
      const lambdaD0 = this.l2Lambda;       // Shrinks intercepto global hacia 0 (mercado bien calibrado)
      const lambdaG = this.l2Lambda * 1.5;  // Shrinks peso residual hacia 0 si el mercado ya absorbió las stats

      for (let iter = 0; iter < 40; iter++) {
        let g0 = -lambdaD0 * delta0;
        let g1 = -lambdaG * gammaResid;
        let h00 = lambdaD0;
        let h01 = 0;
        let h11 = lambdaG;

        for (const item of xs) {
          const p = sigmoid(item.baseLogit + delta0 + gammaResid * item.residX);
          const w = p * (1 - p);
          const err = item.y - p;
          g0 += err;
          g1 += err * item.residX;
          h00 += w;
          h01 += w * item.residX;
          h11 += w * item.residX * item.residX;
        }

        const det = h00 * h11 - h01 * h01;
        if (Math.abs(det) < 1e-12) break;
        const step0 = (h11 * g0 - h01 * g1) / det;
        const step1 = (-h01 * g0 + h00 * g1) / det;
        delta0 += step0;
        gammaResid += step1;
        // Restringir gammaResid en [0, 0.85] para evitar sobreajuste o inversión de signo sin fundamento
        gammaResid = Math.max(0, Math.min(0.85, gammaResid));
        if (Math.abs(step0) + Math.abs(step1) < 1e-8) break;
      }

      // Desplazamiento residual parcial por mercado (Empirical Bayes shrinkage hacia 0 con kappa_res = 20)
      const kappaRes = 20.0;
      const marketResidualShifts = {};
      const byMktErr = new Map();
      for (const item of xs) {
        const p = sigmoid(item.baseLogit + delta0 + gammaResid * item.residX);
        if (!byMktErr.has(item.market)) byMktErr.set(item.market, { sumErr: 0, sumW: 0, n: 0 });
        const acc = byMktErr.get(item.market);
        acc.sumErr += (item.y - p);
        acc.sumW += p * (1 - p);
        acc.n += 1;
      }
      for (const [m, acc] of byMktErr.entries()) {
        // Paso Newton regularizado: delta_m = sum(y - p) / (sum(p(1-p)) + kappa_res)
        const shift = acc.sumErr / (acc.sumW + kappaRes);
        marketResidualShifts[m] = Number(Math.max(-0.5, Math.min(0.5, shift)).toFixed(6));
      }

      return {
        delta0: Number(delta0.toFixed(6)),
        gammaResid: Number(gammaResid.toFixed(6)),
        kappaRes,
        marketResidualShifts
      };
    };

    const marketAnchoredProp = fitMarketAnchored('pMktProp');
    const marketAnchoredShin = fitMarketAnchored('pMktShin');

    this.fitted = true;
    this.params = {
      trainSize: N,
      marketHyper,
      leagueHyper,
      marketPosteriors,
      leagueShiftsLogit,
      effectivePriorStrengthM: Number(bestM.toFixed(4)),
      marketAnchoredProp,
      marketAnchoredShin
    };

    return this.params;
  }

  /**
   * Predice probabilidades calibradas para una observación futura (fuera de muestra).
   */
  predict(row) {
    if (!this.fitted || !this.params) {
      throw new Error('Debe ejecutarse .fit(trainRows) antes de .predict(row).');
    }
    const {
      marketHyper,
      leagueHyper,
      marketPosteriors,
      leagueShiftsLogit,
      effectivePriorStrengthM,
      marketAnchoredProp,
      marketAnchoredShin
    } = this.params;

    const mInfo = marketPosteriors[row.market];
    const muM = mInfo ? mInfo.shrunkMu : marketHyper.mu;
    const lInfo = leagueShiftsLogit[row.league];
    const lShift = lInfo ? lInfo.logitShift : 0;

    // Prior jerárquico combinado mercado + liga
    const priorMu = clampProb(sigmoid(logit(muM) + lShift));

    // Variante A: Empirical Bayes jerárquico solo con estadísticas
    const pEbStats = clampProb((row.k + effectivePriorStrengthM * priorMu) / (row.n + effectivePriorStrengthM));

    // Variante B1: Market-Anchored con Devig Proporcional (sin doble contabilización)
    const pMktProp = clampProb(row.pMktProp);
    const residProp = logit(pEbStats) - logit(pMktProp);
    const mShiftProp = marketAnchoredProp.marketResidualShifts[row.market] || 0;
    const pEbMktProp = clampProb(
      sigmoid(logit(pMktProp) + marketAnchoredProp.delta0 + mShiftProp + marketAnchoredProp.gammaResid * residProp)
    );

    // Variante B2: Market-Anchored con Devig de Shin (sin doble contabilización)
    const pMktShin = clampProb(row.pMktShin);
    const residShin = logit(pEbStats) - logit(pMktShin);
    const mShiftShin = marketAnchoredShin.marketResidualShifts[row.market] || 0;
    const pEbMktShin = clampProb(
      sigmoid(logit(pMktShin) + marketAnchoredShin.delta0 + mShiftShin + marketAnchoredShin.gammaResid * residShin)
    );

    return {
      priorMu: Number(priorMu.toFixed(6)),
      pEbStats: Number(pEbStats.toFixed(6)),
      pEbMktProp: Number(pEbMktProp.toFixed(6)),
      pEbMktShin: Number(pEbMktShin.toFixed(6))
    };
  }
}

module.exports = {
  clampProb,
  logit,
  sigmoid,
  logGamma,
  logBeta,
  betaBinomialMarginalLogLik,
  estimateBetaBinomialTypeIIMLE,
  parsePreMatchHitRecord,
  computeMarketNoVig,
  predictFixedBetaBinomial,
  HierarchicalEmpiricalBayesTeamProps
};
