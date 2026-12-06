/**
 * SUBFASE C5 — MARKET FEATURE PIPELINE (CAPA A + CAPA B, ANTI-LEAKAGE ESTRICTO)
 * (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Implementa:
 *  - Capa A (Market Baseline): congela M3b_Market_Shin (P(H), P(D), P(A)),
 *    overround, parámetro z de Shin, metadatos de casas, timestamp y spread Soft vs Sharp.
 *  - Capa B (Statistical & Contextual Intelligence): extrae variables estrictamente
 *    prepartido a partir de partidos ya finalizados con `available_at <= prediction_cutoff`
 *    (usando buffer de +2h post-kickoff para finalización y liquidación de estadísticas).
 *  - Estandarización e imputación ajustadas EXCLUSIVAMENTE en el conjunto de entrenamiento
 *    (cero normalización global sobre el dataset completo).
 */

'use strict';

const { devigShin } = require('./calibration/marketProbabilityEngine');
const dc = require('./dixonColesEngine');
const {
  DATA_VERSION,
  FEATURE_GROUPS,
  ELIGIBLE_FEATURE_CONTRACTS,
  createTimestampedFeatureRecord,
  assertNoFeatureLeakage
} = require('./marketFeatureContracts');

const MS_PER_HOUR = 3600000;
const MS_PER_DAY = 86400000;
const MATCH_SETTLEMENT_BUFFER_MS = 2 * MS_PER_HOUR; // +2h tras kickoff para resultado y stats finales
const EPS_PROB = 1e-6;

function clampProb(p) {
  return Math.min(1 - EPS_PROB, Math.max(EPS_PROB, Number(p)));
}

function round(v, d = 6) {
  if (!Number.isFinite(v)) return null;
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

// ============================================================================
// CAPA A — MARKET BASELINE (M3b_Market_Shin)
// ============================================================================

/**
 * Construye y congela la probabilidad de referencia M3b_Market_Shin para un partido.
 * Soporta cuotas de apertura (`opening`), cierre/pre-kickoff (`closing`) o snapshot principal.
 * Nunca mezcla cuotas de diferentes momentos como si fueran simultáneas.
 */
function buildMarketBaseline(match, options = {}) {
  const mode = options.oddsMode || 'primary'; // 'opening' | 'closing' | 'primary'
  const predictionCutoffIso = options.predictionCutoff || match.kickoffUtc;
  const cutMs = Date.parse(predictionCutoffIso);

  let oddsTriplet = null;
  let oddsTimestampUtc = null;
  let bookmakers = [];
  let priceSource = null;
  let softVsSharpSpread = null;
  const warnings = [];

  if (mode === 'opening' && match.oddsMovement && match.oddsMovement.openingBest) {
    const ob = match.oddsMovement.openingBest;
    oddsTriplet = [ob.home, ob.draw, ob.away];
    oddsTimestampUtc = ob.timestampUtc || match.oddsMovement.earliestSeenUtc;
    bookmakers = ob.bookmakers || match.oddsMovement.bookmakers || [];
    priceSource = 'statshub:getMatchOdds_opening';
    if (match.oddsMovement.openingSharp && match.oddsMovement.openingSoft) {
      const shSharp = devigShin(match.oddsMovement.openingSharp).probabilities;
      const shSoft = devigShin(match.oddsMovement.openingSoft).probabilities;
      softVsSharpSpread = {
        sharpBook: match.oddsMovement.sharpBookName || 'Betfair Exchange',
        maxAbsProbDiff: round(Math.max(
          Math.abs(shSoft[0] - shSharp[0]),
          Math.abs(shSoft[1] - shSharp[1]),
          Math.abs(shSoft[2] - shSharp[2])
        ), 5),
        homeDiffPp: round((shSoft[0] - shSharp[0]) * 100, 2),
        drawDiffPp: round((shSoft[1] - shSharp[1]) * 100, 2),
        awayDiffPp: round((shSoft[2] - shSharp[2]) * 100, 2)
      };
    }
  } else if (mode === 'closing' && match.oddsMovement && match.oddsMovement.closingBest) {
    const cb = match.oddsMovement.closingBest;
    oddsTriplet = [cb.home, cb.draw, cb.away];
    oddsTimestampUtc = cb.timestampUtc || match.oddsMovement.latestMoveUtc;
    bookmakers = cb.bookmakers || match.oddsMovement.bookmakers || [];
    priceSource = 'statshub:getMatchOdds_closing';
  } else if (match.odds1x2 && match.odds1x2.home > 1 && match.odds1x2.draw > 1 && match.odds1x2.away > 1) {
    oddsTriplet = [match.odds1x2.home, match.odds1x2.draw, match.odds1x2.away];
    // Cuota pre-kickoff congelada (disponible antes del comienzo del encuentro)
    oddsTimestampUtc = match.odds1x2.capturedAtUtc || new Date(Date.parse(match.kickoffUtc) - 15 * 60000).toISOString();
    bookmakers = Array.from(new Set([
      match.odds1x2.homeBookmaker,
      match.odds1x2.drawBookmaker,
      match.odds1x2.awayBookmaker
    ].filter(Boolean)));
    priceSource = match.odds1x2.priceType || 'statshub:getFixturesByDate_best_1x2';
  }

  // Verificar integridad y anti-leakage de timestamp de cuotas
  if (!oddsTriplet || oddsTriplet.some(o => !Number.isFinite(o) || o <= 1.0)) {
    return {
      marketComplete: false,
      matchId: match.matchId,
      oddsMode: mode,
      probs1x2: null,
      warnings: ['INCOMPLETE_1X2_MARKET']
    };
  }

  const oddsTsMs = Date.parse(oddsTimestampUtc);
  if (options.strictOddsTimestamp !== false && Number.isFinite(oddsTsMs) && Number.isFinite(cutMs) && oddsTsMs > cutMs) {
    throw new Error(
      `ODDS_TEMPORAL_LEAKAGE_DETECTED en ${match.matchId}: oddsTimestamp (${oddsTimestampUtc}) > predictionCutoff (${predictionCutoffIso}).`
    );
  }

  const shin = devigShin(oddsTriplet);
  if (shin.overround < 0.98 || shin.overround > 1.20) {
    warnings.push(`UNUSUAL_OVERROUND_${shin.overroundPct}pct`);
  }

  // Congelar objeto inmutable
  return Object.freeze({
    marketComplete: true,
    matchId: match.matchId,
    oddsMode: mode,
    priceSource,
    oddsTimestampUtc,
    predictionCutoffUtc: predictionCutoffIso,
    bookmakers,
    bookmakersCount: bookmakers.length,
    rawOdds: Object.freeze([...oddsTriplet]),
    overround: round(shin.overround, 6),
    overroundPct: shin.overroundPct,
    shinZ: round(shin.z, 6),
    softVsSharpSpread,
    probs1x2: Object.freeze({
      home: shin.probabilities[0],
      draw: shin.probabilities[1],
      away: shin.probabilities[2],
      vector: Object.freeze([...shin.probabilities])
    }),
    warnings
  });
}

// ============================================================================
// CÁLCULO CRONOLÓGICO DE ELO PREPARTIDO (STRENGTH OF SCHEDULE)
// ============================================================================

/**
 * Calcula ratings Elo secuenciales estrictamente sobre partidos finalizados
 * antes de `cutoffMs`. Cada liga mantiene su propio pool para evitar colisiones.
 */
function computeChronologicalEloState(pastMatches, options = {}) {
  const kFactor = options.kFactor ?? 24;
  const homeAdv = options.homeAdv ?? 55;
  const baseElo = 1500;
  const ratings = new Map();
  const teamMatchHistory = new Map(); // key -> [{ tsMs, oppElo, points, gd, xgFor, xgAg, sotFor, sotAg, shotsFor, isHome, isDraw }]

  const sorted = [...pastMatches].sort((a, b) => a.timestampMs - b.timestampMs || a.matchId.localeCompare(b.matchId));

  for (const m of sorted) {
    const hKey = `${m.league}::${m.homeTeam}`;
    const aKey = `${m.league}::${m.awayTeam}`;
    const rH = ratings.has(hKey) ? ratings.get(hKey) : baseElo;
    const rA = ratings.has(aKey) ? ratings.get(aKey) : baseElo;

    const expH = 1 / (1 + Math.pow(10, -(rH + homeAdv - rA) / 400));
    const scoreH = m.homeGoals > m.awayGoals ? 1.0 : (m.homeGoals === m.awayGoals ? 0.5 : 0.0);
    const scoreA = 1.0 - scoreH;
    const ptsH = m.homeGoals > m.awayGoals ? 3 : (m.homeGoals === m.awayGoals ? 1 : 0);
    const ptsA = m.awayGoals > m.homeGoals ? 3 : (m.homeGoals === m.awayGoals ? 1 : 0);
    const gdH = m.homeGoals - m.awayGoals;
    const isDraw = m.homeGoals === m.awayGoals ? 1 : 0;

    // Registrar historial del partido con Elo PRE-partido del rival
    if (!teamMatchHistory.has(hKey)) teamMatchHistory.set(hKey, []);
    if (!teamMatchHistory.has(aKey)) teamMatchHistory.set(aKey, []);

    const st = m.teamStats || null;
    teamMatchHistory.get(hKey).push({
      matchId: m.matchId,
      tsMs: m.timestampMs,
      availableAtMs: m.timestampMs + MATCH_SETTLEMENT_BUFFER_MS,
      oppElo: rA,
      points: ptsH,
      gd: gdH,
      goalsFor: m.homeGoals,
      goalsAgainst: m.awayGoals,
      isHome: true,
      isDraw,
      hasXg: Boolean(st && Number.isFinite(st.homeXg) && Number.isFinite(st.awayXg)),
      xgFor: st ? st.homeXg : null,
      xgAgainst: st ? st.awayXg : null,
      shotsFor: st ? st.homeShots : null,
      shotsAgainst: st ? st.awayShots : null,
      sotFor: st ? st.homeSot : null,
      sotAgainst: st ? st.awaySot : null
    });

    teamMatchHistory.get(aKey).push({
      matchId: m.matchId,
      tsMs: m.timestampMs,
      availableAtMs: m.timestampMs + MATCH_SETTLEMENT_BUFFER_MS,
      oppElo: rH,
      points: ptsA,
      gd: -gdH,
      goalsFor: m.awayGoals,
      goalsAgainst: m.homeGoals,
      isHome: false,
      isDraw,
      hasXg: Boolean(st && Number.isFinite(st.homeXg) && Number.isFinite(st.awayXg)),
      xgFor: st ? st.awayXg : null,
      xgAgainst: st ? st.homeXg : null,
      shotsFor: st ? st.awayShots : null,
      shotsAgainst: st ? st.homeShots : null,
      sotFor: st ? st.awaySot : null,
      sotAgainst: st ? st.homeSot : null
    });

    // Actualizar Elo tras el partido (escalado suave por diferencia de goles)
    const movMult = Math.log(Math.abs(gdH) + 1) * 0.5 + 1.0;
    const delta = kFactor * movMult * (scoreH - expH);
    ratings.set(hKey, rH + delta);
    ratings.set(aKey, rA - delta);
  }

  return { ratings, teamMatchHistory, baseElo };
}

// ============================================================================
// CAPA B — EXTRACCIÓN DE FEATURES PREPARTIDO CON TRAZABILIDAD DE TIMESTAMPS
// ============================================================================

function weightedAvg(rows, valFn, refMs, xi = 0.005) {
  let num = 0;
  let den = 0;
  for (const r of rows) {
    const v = valFn(r);
    if (!Number.isFinite(v)) continue;
    const days = Math.max(0, (refMs - r.tsMs) / MS_PER_DAY);
    const w = Math.exp(-xi * days);
    num += w * v;
    den += w;
  }
  return den > 0 ? num / den : null;
}

/**
 * Extrae el vector completo de features prepartido con registros auditables
 * `{ match_id, source, value, observed_at, available_at, prediction_cutoff, data_version }`
 * garantizando estrictamente `available_at <= prediction_cutoff`.
 */
function extractPreMatchFeaturesForMatch({
  match,
  marketBaseline,
  pastMatchesAll,
  eloState,
  poissonModelForLeague,
  predictionCutoffUtc,
  xiDecay = 0.005
}) {
  const cutIso = predictionCutoffUtc || match.kickoffUtc;
  const cutMs = Date.parse(cutIso);
  if (!Number.isFinite(cutMs)) {
    throw new RangeError(`predictionCutoffUtc inválido: ${cutIso}`);
  }

  // Garantizar que solo se consuman partidos cuyo cierre + buffer sea <= predictionCutoff
  const hKey = `${match.league}::${match.homeTeam}`;
  const aKey = `${match.league}::${match.awayTeam}`;

  const hAllHist = (eloState.teamMatchHistory.get(hKey) || []).filter(r => r.availableAtMs <= cutMs);
  const aAllHist = (eloState.teamMatchHistory.get(aKey) || []).filter(r => r.availableAtMs <= cutMs);

  // Último timestamp disponible de datos históricos usados
  const latestAvailMs = Math.max(
    hAllHist.length > 0 ? hAllHist[hAllHist.length - 1].availableAtMs : cutMs - MS_PER_DAY,
    aAllHist.length > 0 ? aAllHist[aAllHist.length - 1].availableAtMs : cutMs - MS_PER_DAY
  );
  const latestObsIso = new Date(Math.min(latestAvailMs - MATCH_SETTLEMENT_BUFFER_MS, cutMs - 1000)).toISOString();
  const latestAvailIso = new Date(Math.min(latestAvailMs, cutMs)).toISOString();

  const records = {};
  const values = {};
  const missingFlags = {};

  function addFeat(featureId, val, customAvailIso = latestAvailIso, customObsIso = latestObsIso) {
    const contract = ELIGIBLE_FEATURE_CONTRACTS[featureId];
    const rec = createTimestampedFeatureRecord({
      matchId: match.matchId,
      featureId,
      source: contract.source,
      value: val,
      observedAt: customObsIso,
      availableAt: customAvailIso,
      predictionCutoff: cutIso,
      dataVersion: DATA_VERSION,
      strict: true
    });
    records[featureId] = rec;
    values[featureId] = rec.value;
    missingFlags[featureId] = !rec.eligible;
  }

  // ---- GRUPO 1: STATISTICAL_GOALS_AND_RATING ----
  let modelLogitH = null;
  let modelLogitD = null;
  if (poissonModelForLeague && marketBaseline && marketBaseline.marketComplete) {
    const pMod = dc.predictMatchFromModel(poissonModelForLeague, match).probs1x2.vector;
    const pMkt = marketBaseline.probs1x2.vector;
    const modH = Math.log(clampProb(pMod[0]) / clampProb(pMod[2]));
    const mktH = Math.log(clampProb(pMkt[0]) / clampProb(pMkt[2]));
    const modD = Math.log(clampProb(pMod[1]) / clampProb(pMod[2]));
    const mktD = Math.log(clampProb(pMkt[1]) / clampProb(pMkt[2]));
    modelLogitH = modH - mktH;
    modelLogitD = modD - mktD;
  }
  addFeat('model_vs_market_logit_h', modelLogitH);
  addFeat('model_vs_market_logit_d', modelLogitD);

  const hWgd = weightedAvg(hAllHist, r => r.gd, cutMs, xiDecay);
  const aWgd = weightedAvg(aAllHist, r => r.gd, cutMs, xiDecay);
  addFeat('weighted_goal_diff_gap', (hWgd !== null && aWgd !== null) ? (hWgd - aWgd) : null);

  const hHomeOnly = hAllHist.filter(r => r.isHome);
  const aAwayOnly = aAllHist.filter(r => !r.isHome);
  const hVenueGd = hHomeOnly.length > 0
    ? (weightedAvg(hHomeOnly, r => r.gd, cutMs, xiDecay) * (hHomeOnly.length / (hHomeOnly.length + 4)))
    : null;
  const aVenueGd = aAwayOnly.length > 0
    ? (weightedAvg(aAwayOnly, r => r.gd, cutMs, xiDecay) * (aAwayOnly.length / (aAwayOnly.length + 4)))
    : null;
  addFeat('venue_goal_diff_gap', (hVenueGd !== null && aVenueGd !== null) ? (hVenueGd - aVenueGd) : null);

  const rH = eloState.ratings.has(hKey) ? eloState.ratings.get(hKey) : eloState.baseElo;
  const rA = eloState.ratings.has(aKey) ? eloState.ratings.get(aKey) : eloState.baseElo;
  const hasBothElo = hAllHist.length >= 2 && aAllHist.length >= 2;
  addFeat('elo_sos_gap', hasBothElo ? (rH - rA) / 100.0 : null);

  // ---- GRUPO 2: STATISTICAL_XG_AND_SHOTS (solo donde hay feed real >= 3 partidos prepartido por equipo) ----
  const hXgHist = hAllHist.filter(r => r.hasXg);
  const aXgHist = aAllHist.filter(r => r.hasXg);
  const xgEligible = hXgHist.length >= 3 && aXgHist.length >= 3;

  if (xgEligible) {
    const xgAvailMs = Math.max(hXgHist[hXgHist.length - 1].availableAtMs, aXgHist[aXgHist.length - 1].availableAtMs);
    const xgAvailIso = new Date(Math.min(xgAvailMs, cutMs)).toISOString();
    const xgObsIso = new Date(Math.min(xgAvailMs - MATCH_SETTLEMENT_BUFFER_MS, cutMs - 1000)).toISOString();

    const hXgDiff = weightedAvg(hXgHist, r => r.xgFor - r.xgAgainst, cutMs, xiDecay);
    const aXgDiff = weightedAvg(aXgHist, r => r.xgFor - r.xgAgainst, cutMs, xiDecay);
    addFeat('xg_diff_gap', hXgDiff - aXgDiff, xgAvailIso, xgObsIso);

    const hOverperf = weightedAvg(hXgHist, r => (r.goalsFor - r.xgFor) - (r.goalsAgainst - r.xgAgainst), cutMs, xiDecay);
    const aOverperf = weightedAvg(aXgHist, r => (r.goalsFor - r.xgFor) - (r.goalsAgainst - r.xgAgainst), cutMs, xiDecay);
    addFeat('finishing_overperf_gap', hOverperf - aOverperf, xgAvailIso, xgObsIso);

    const hSotDiff = weightedAvg(hXgHist, r => r.sotFor - r.sotAgainst, cutMs, xiDecay);
    const aSotDiff = weightedAvg(aXgHist, r => r.sotFor - r.sotAgainst, cutMs, xiDecay);
    addFeat('sot_diff_gap', hSotDiff - aSotDiff, xgAvailIso, xgObsIso);

    const hConv = weightedAvg(hXgHist, r => r.shotsFor > 0 ? r.sotFor / r.shotsFor : null, cutMs, xiDecay);
    const aConv = weightedAvg(aXgHist, r => r.shotsFor > 0 ? r.sotFor / r.shotsFor : null, cutMs, xiDecay);
    addFeat('shots_conversion_gap', (hConv !== null && aConv !== null) ? (hConv - aConv) : null, xgAvailIso, xgObsIso);
  } else {
    addFeat('xg_diff_gap', null);
    addFeat('finishing_overperf_gap', null);
    addFeat('sot_diff_gap', null);
    addFeat('shots_conversion_gap', null);
  }

  // ---- GRUPO 3: CONTEXTUAL_SCHEDULE_AND_FORM ----
  // Descanso y congestión usando TODOS los partidos previos del equipo (incl. copas/UCL si figuran en pastMatchesAll)
  const teamDatesAll = (teamName) => pastMatchesAll
    .filter(pm => (pm.homeTeam === teamName || pm.awayTeam === teamName) && (pm.timestampMs + MATCH_SETTLEMENT_BUFFER_MS) <= cutMs)
    .map(pm => pm.timestampMs)
    .sort((a, b) => a - b);

  const hDates = teamDatesAll(match.homeTeam);
  const aDates = teamDatesAll(match.awayTeam);
  const hRest = hDates.length > 0 ? Math.min(21, (cutMs - hDates[hDates.length - 1]) / MS_PER_DAY) : null;
  const aRest = aDates.length > 0 ? Math.min(21, (cutMs - aDates[aDates.length - 1]) / MS_PER_DAY) : null;
  const restDiff = (hRest !== null && aRest !== null) ? Math.max(-10, Math.min(10, hRest - aRest)) : null;
  addFeat('rest_days_diff', restDiff);

  const win14Start = cutMs - 14 * MS_PER_DAY;
  const hCong14 = hDates.filter(t => t >= win14Start).length;
  const aCong14 = aDates.filter(t => t >= win14Start).length;
  addFeat('congestion_14d_diff', (hDates.length > 0 && aDates.length > 0) ? (hCong14 - aCong14) : null);

  const hL5 = hAllHist.slice(-5);
  const aL5 = aAllHist.slice(-5);
  const hPpg5 = hL5.length >= 2 ? hL5.reduce((s, r) => s + r.points, 0) / hL5.length : null;
  const aPpg5 = aL5.length >= 2 ? aL5.reduce((s, r) => s + r.points, 0) / aL5.length : null;
  addFeat('recent_form_l5_ppg_diff', (hPpg5 !== null && aPpg5 !== null) ? (hPpg5 - aPpg5) : null);

  // Rendimiento reciente contra rivales de fuerza comparable (±120 Elo del oponente actual)
  const hComp = hAllHist.filter(r => Math.abs(r.oppElo - rA) <= 120);
  const aComp = aAllHist.filter(r => Math.abs(r.oppElo - rH) <= 120);
  const hCompPpg = hComp.length >= 2 ? (hComp.reduce((s, r) => s + r.points, 0) / hComp.length) * (hComp.length / (hComp.length + 2)) : null;
  const aCompPpg = aComp.length >= 2 ? (aComp.reduce((s, r) => s + r.points, 0) / aComp.length) * (aComp.length / (aComp.length + 2)) : null;
  addFeat('comparable_opponent_ppg_diff', (hCompPpg !== null && aCompPpg !== null) ? (hCompPpg - aCompPpg) : null);

  const hDraw = hAllHist.length >= 3 ? hAllHist.slice(-8).reduce((s, r) => s + r.isDraw, 0) / Math.min(8, hAllHist.length) : null;
  const aDraw = aAllHist.length >= 3 ? aAllHist.slice(-8).reduce((s, r) => s + r.isDraw, 0) / Math.min(8, aAllHist.length) : null;
  addFeat('draw_rate_tendency', (hDraw !== null && aDraw !== null) ? (0.5 * (hDraw + aDraw) - 0.25) : null);

  // Auditoría estricta de cero leakage en todos los registros generados
  assertNoFeatureLeakage(Object.values(records), cutIso);

  const allKeys = Object.keys(records);
  const eligibleCount = allKeys.filter(k => records[k].eligible).length;
  const coreKeys = allKeys.filter(k => ELIGIBLE_FEATURE_CONTRACTS[k].group !== FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS);
  const coreEligibleCount = coreKeys.filter(k => records[k].eligible).length;

  return {
    matchId: match.matchId,
    predictionCutoffUtc: cutIso,
    values,
    records,
    missingFlags,
    coverage: {
      totalFeatures: allKeys.length,
      eligibleFeatures: eligibleCount,
      coverageRatio: round(eligibleCount / allKeys.length, 4),
      coreCoverageRatio: round(coreEligibleCount / coreKeys.length, 4),
      xgGroupAvailable: xgEligible,
      homeHistoryMatches: hAllHist.length,
      awayHistoryMatches: aAllHist.length,
      homeXgMatches: hXgHist.length,
      awayXgMatches: aXgHist.length
    }
  };
}

// ============================================================================
// ESCALADOR E IMPUTADOR ESTRICTAMENTE AJUSTADO EN TRAIN (ZERO GLOBAL LEAKAGE)
// ============================================================================

/**
 * Ajusta media y desvío estándar exclusivamente sobre las filas de entrenamiento
 * para la lista `featureNames`. Nunca accede a validación ni test.
 */
function fitFeatureScaler(trainRows, featureNames) {
  const stats = {};
  for (const name of featureNames) {
    const vals = [];
    for (const r of trainRows) {
      const v = r.features.values[name];
      if (Number.isFinite(v)) vals.push(v);
    }
    const n = vals.length;
    const mean = n > 0 ? vals.reduce((a, b) => a + b, 0) / n : 0;
    const variance = n > 1 ? vals.reduce((a, v) => a + (v - mean) * (v - mean), 0) / n : 1;
    const std = Math.sqrt(variance) > 1e-8 ? Math.sqrt(variance) : 1.0;
    stats[name] = {
      mean,
      std,
      trainCoverage: trainRows.length > 0 ? round(n / trainRows.length, 4) : 0,
      trainValidCount: n
    };
  }
  return {
    featureNames: [...featureNames],
    trainRowCount: trainRows.length,
    stats
  };
}

/**
 * Transforma una fila a vector estandarizado usando exclusivamente los parámetros
 * de `scaler` (ajustados en train). Imputa faltantes a 0 en escala z (media de train)
 * y reporta explícitamente `imputedCount` y `missingFeatures`.
 */
function transformFeatureVector(row, scaler, clipZ = 4.0) {
  const vec = new Float64Array(scaler.featureNames.length);
  const missingFeatures = [];
  for (let i = 0; i < scaler.featureNames.length; i++) {
    const name = scaler.featureNames[i];
    const raw = row.features.values[name];
    const st = scaler.stats[name];
    if (!Number.isFinite(raw) || !st || st.trainValidCount < 5) {
      vec[i] = 0.0;
      missingFeatures.push(name);
    } else {
      const z = (raw - st.mean) / st.std;
      vec[i] = Math.max(-clipZ, Math.min(clipZ, z));
    }
  }
  return {
    vector: vec,
    missingFeatures,
    imputedCount: missingFeatures.length,
    effectiveCoverageRatio: scaler.featureNames.length > 0
      ? round((scaler.featureNames.length - missingFeatures.length) / scaler.featureNames.length, 4)
      : 1.0
  };
}

module.exports = {
  MATCH_SETTLEMENT_BUFFER_MS,
  buildMarketBaseline,
  computeChronologicalEloState,
  extractPreMatchFeaturesForMatch,
  fitFeatureScaler,
  transformFeatureVector
};
