/**
 * SUBFASE C5 — MARKET FEATURE CONTRACTS & DATA-LEAKAGE GOVERNANCE
 * (EXPERIMENTAL / SHADOW MODE ONLY)
 *
 * Define contratos formales de procedencia, elegibilidad temporal, unidades,
 * cobertura mínima y política de faltantes para todas las variables candidatas
 * de Capa A (Market Baseline) y Capa B (Statistical & Contextual Intelligence).
 *
 * Regla inviolable anti-leakage (Sección 6):
 *   Toda observación de feature debe portar:
 *     { match_id, source, value, observed_at, available_at, prediction_cutoff, data_version }
 *   y solo puede participar si:
 *     Date.parse(available_at) <= Date.parse(prediction_cutoff)
 *
 * Cualquier variable sin timestamp verificable o ausente en fuentes históricas
 * reales queda explícitamente clasificada como NON_ELIGIBLE_HISTORICAL (nunca
 * inventada ni completada con supuestos silenciosos).
 */

'use strict';

const DATA_VERSION = 'c5_snapshot_v1.0.0';

/**
 * Grupos canónicos de variables para Ablation Study (M6-B, M6-C, M6-D, M6-F).
 */
const FEATURE_GROUPS = {
  STATISTICAL_GOALS_AND_RATING: 'statistical_goals_and_rating',
  STATISTICAL_XG_AND_SHOTS: 'statistical_xg_and_shots',
  CONTEXTUAL_SCHEDULE_AND_FORM: 'contextual_schedule_and_form',
  MARKET_MICROSTRUCTURE: 'market_microstructure',
  SQUAD_AND_LINEUPS: 'squad_and_lineups'
};

/**
 * Contratos formales de variables elegibles (100% reconstruibles con timestamp
 * estrictamente prepartido a partir de partidos ya finalizados antes de prediction_cutoff).
 */
const ELIGIBLE_FEATURE_CONTRACTS = {
  // --- GRUPO 1: Rendimiento ofensivo/defensivo basado en goles y rating ajustado por rival ---
  model_vs_market_logit_h: {
    id: 'model_vs_market_logit_h',
    group: FEATURE_GROUPS.STATISTICAL_GOALS_AND_RATING,
    description: 'Desviación log-odds (Local vs Visitante) del modelo Poisson regularizado (xi=0.005, L2) respecto al benchmark M3b_Market_Shin.',
    source: 'derived:c5_regularized_poisson_prematch',
    unit: 'log_odds_diff',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.90,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  },
  model_vs_market_logit_d: {
    id: 'model_vs_market_logit_d',
    group: FEATURE_GROUPS.STATISTICAL_GOALS_AND_RATING,
    description: 'Desviación log-odds (Empate vs Visitante) del modelo Poisson regularizado respecto al benchmark M3b_Market_Shin.',
    source: 'derived:c5_regularized_poisson_prematch',
    unit: 'log_odds_diff',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.90,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  },
  weighted_goal_diff_gap: {
    id: 'weighted_goal_diff_gap',
    group: FEATURE_GROUPS.STATISTICAL_GOALS_AND_RATING,
    description: 'Diferencia entre el diferencial de goles ponderado exponencialmente (xi=0.005) del local y del visitante en partidos previos.',
    source: 'statshub:historical_scores_prematch',
    unit: 'goals_per_match',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.95,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  },
  venue_goal_diff_gap: {
    id: 'venue_goal_diff_gap',
    group: FEATURE_GROUPS.STATISTICAL_GOALS_AND_RATING,
    description: 'Diferencial de goles del local jugando en casa menos diferencial del visitante jugando fuera (con shrinkage hacia 0 por muestra baja).',
    source: 'statshub:historical_scores_prematch',
    unit: 'goals_per_match',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.90,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  },
  elo_sos_gap: {
    id: 'elo_sos_gap',
    group: FEATURE_GROUPS.STATISTICAL_GOALS_AND_RATING,
    description: 'Diferencia de rating Elo ajustado por fuerza del rival (Strength of Schedule) prepartido (local - visitante).',
    source: 'derived:chronological_elo_prematch',
    unit: 'elo_scaled_100',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.95,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  },

  // --- GRUPO 2: Rendimiento subyacente xG, remates y conversión (solo donde existe feed real verificado) ---
  xg_diff_gap: {
    id: 'xg_diff_gap',
    group: FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS,
    description: 'Diferencia de xG diferencial promedio (xG a favor - xG en contra) ponderado temporalmente (local - visitante).',
    source: 'statshub:getTeamPerformance_match_xg',
    variantId: 'statshub_match_xg_v1',
    unit: 'xg_per_match',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.80,
    missingPolicy: 'DISABLE_GROUP_WHEN_UNAVAILABLE'
  },
  finishing_overperf_gap: {
    id: 'finishing_overperf_gap',
    group: FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS,
    description: 'Diferencia de sobre/sub-rendimiento de finalización (Goles - xG) previo (local - visitante) para capturar regresión a la media.',
    source: 'statshub:getTeamPerformance_match_xg',
    variantId: 'statshub_match_xg_v1',
    unit: 'goals_minus_xg_per_match',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.80,
    missingPolicy: 'DISABLE_GROUP_WHEN_UNAVAILABLE'
  },
  sot_diff_gap: {
    id: 'sot_diff_gap',
    group: FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS,
    description: 'Diferencia de balance de remates al arco (SOT a favor - SOT en contra) ponderado temporalmente (local - visitante).',
    source: 'statshub:getTeamPerformance_match_shots',
    variantId: 'statshub_sot_v1',
    unit: 'sot_per_match',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.80,
    missingPolicy: 'DISABLE_GROUP_WHEN_UNAVAILABLE'
  },
  shots_conversion_gap: {
    id: 'shots_conversion_gap',
    group: FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS,
    description: 'Diferencia de eficiencia de tiro (SOT / Remates totales) previa (local - visitante).',
    source: 'statshub:getTeamPerformance_match_shots',
    variantId: 'statshub_shots_v1',
    unit: 'ratio',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.80,
    missingPolicy: 'DISABLE_GROUP_WHEN_UNAVAILABLE'
  },

  // --- GRUPO 3: Rendimiento contextual (descanso, congestión, forma reciente, rivales comparables) ---
  rest_days_diff: {
    id: 'rest_days_diff',
    group: FEATURE_GROUPS.CONTEXTUAL_SCHEDULE_AND_FORM,
    description: 'Diferencia de días de descanso desde el último partido registrado (acotada a [-10, +10] días; local - visitante).',
    source: 'statshub:fixture_timestamps_prematch',
    unit: 'days_clamped',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.90,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  },
  congestion_14d_diff: {
    id: 'congestion_14d_diff',
    group: FEATURE_GROUPS.CONTEXTUAL_SCHEDULE_AND_FORM,
    description: 'Diferencia de carga de calendario: partidos disputados en los últimos 14 días (local - visitante).',
    source: 'statshub:fixture_timestamps_prematch',
    unit: 'matches_in_14d',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.95,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  },
  recent_form_l5_ppg_diff: {
    id: 'recent_form_l5_ppg_diff',
    group: FEATURE_GROUPS.CONTEXTUAL_SCHEDULE_AND_FORM,
    description: 'Diferencia de puntos por partido en los últimos 5 encuentros previos (local - visitante).',
    source: 'statshub:historical_scores_prematch',
    unit: 'points_per_game',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.95,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  },
  comparable_opponent_ppg_diff: {
    id: 'comparable_opponent_ppg_diff',
    group: FEATURE_GROUPS.CONTEXTUAL_SCHEDULE_AND_FORM,
    description: 'Diferencia de rendimiento reciente (PPG) frente a rivales de fuerza Elo comparable a la del oponente actual (local - visitante).',
    source: 'derived:elo_comparable_split_prematch',
    unit: 'points_per_game',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.85,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  },
  draw_rate_tendency: {
    id: 'draw_rate_tendency',
    group: FEATURE_GROUPS.CONTEXTUAL_SCHEDULE_AND_FORM,
    description: 'Promedio histórico reciente de frecuencia de empates de ambos equipos centrado respecto a la tasa base de la liga.',
    source: 'statshub:historical_scores_prematch',
    unit: 'rate_centered',
    verifiablePreMatch: true,
    availabilityLagMinutes: 120,
    minLeagueCoverage: 0.95,
    missingPolicy: 'IMPUTE_ZERO_WITH_FLAG'
  }
};

/**
 * Registro explícito de variables NO ELEGIBLES para el experimento histórico principal
 * por ausencia de timestamp histórico prepartido verificable (Sección 2 y Sección 6).
 */
const NON_ELIGIBLE_HISTORICAL_VARIABLES = [
  {
    id: 'confirmed_lineups_t60',
    group: FEATURE_GROUPS.SQUAD_AND_LINEUPS,
    status: 'NON_ELIGIBLE_HISTORICAL',
    reason: 'StatsHub entrega lineupConfirmed=true tras el partido, pero no provee histórico de timestamp exacto de publicación T-60 min ni cambios tardíos para partidos pasados. Usarla retroactivamente introduciría data leakage.',
    prospectiveEligibility: 'ELIGIBLE_IN_PROSPECTIVE_SHADOW_ONLY (si se captura en vivo en T-45 min con hash).'
  },
  {
    id: 'confirmed_injuries_and_suspensions',
    group: FEATURE_GROUPS.SQUAD_AND_LINEUPS,
    status: 'NON_ELIGIBLE_HISTORICAL',
    reason: 'getTeamNews provee bajas vigentes en tiempo real, pero carece de archivo histórico punto-en-el-tiempo (as-of timestamp) para partidos ya liquidados en Oct-Dic 2026.',
    prospectiveEligibility: 'ELIGIBLE_IN_PROSPECTIVE_SHADOW_ONLY (requiere snapshot prepartido congelado).'
  },
  {
    id: 'big_chances_per_match_historical',
    group: FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS,
    status: 'NON_ELIGIBLE_BULK_HISTORICAL',
    reason: 'getTeamPerformance entrega bigChances únicamente en el bloque agregado totals.stats (no en matches[] por partido); reconstruirlo por partido requeriría consultar getMatchDetails para >800 partidos. Se excluye del backtest histórico para no mezclar agregados post-kickoff.',
    prospectiveEligibility: 'ELIGIBLE_IF_MATCH_DETAILS_CACHED_CHRONOLOGICALLY.'
  },
  {
    id: 'in_play_or_post_match_stats',
    group: FEATURE_GROUPS.STATISTICAL_XG_AND_SHOTS,
    status: 'STRICTLY_FORBIDDEN',
    reason: 'Estadísticas del propio partido evaluado constituyen fuga directa del objetivo.'
  }
];

/**
 * Crea un registro trazable de observación de variable con validación estricta de timestamp.
 * Lanza Error si `available_at > prediction_cutoff` cuando `strict = true`.
 */
function createTimestampedFeatureRecord({
  matchId,
  featureId,
  source,
  value,
  observedAt,
  availableAt,
  predictionCutoff,
  dataVersion = DATA_VERSION,
  strict = true
}) {
  const obsMs = Date.parse(observedAt);
  const availMs = Date.parse(availableAt);
  const cutMs = Date.parse(predictionCutoff);

  if (!matchId || !featureId || !source) {
    throw new Error(`Contrato de feature incompleto: matchId=${matchId}, featureId=${featureId}, source=${source}`);
  }
  if (!Number.isFinite(obsMs) || !Number.isFinite(availMs) || !Number.isFinite(cutMs)) {
    throw new Error(
      `TIMESTAMP_MISSING_OR_INVALID en feature '${featureId}' (${matchId}): ` +
      `observed_at=${observedAt}, available_at=${availableAt}, prediction_cutoff=${predictionCutoff}`
    );
  }
  if (availMs > cutMs) {
    if (strict) {
      throw new Error(
        `FEATURE_TEMPORAL_LEAKAGE_DETECTED: '${featureId}' en ${matchId} tiene ` +
        `available_at (${availableAt}) > prediction_cutoff (${predictionCutoff}).`
      );
    }
    return {
      match_id: matchId,
      feature_id: featureId,
      source,
      value: null,
      observed_at: new Date(obsMs).toISOString(),
      available_at: new Date(availMs).toISOString(),
      prediction_cutoff: new Date(cutMs).toISOString(),
      data_version: dataVersion,
      eligible: false,
      rejection_reason: 'AVAILABLE_AFTER_CUTOFF'
    };
  }

  return {
    match_id: matchId,
    feature_id: featureId,
    source,
    value: Number.isFinite(value) ? value : null,
    observed_at: new Date(obsMs).toISOString(),
    available_at: new Date(availMs).toISOString(),
    prediction_cutoff: new Date(cutMs).toISOString(),
    data_version: dataVersion,
    eligible: Number.isFinite(value),
    rejection_reason: Number.isFinite(value) ? null : 'MISSING_NUMERIC_VALUE'
  };
}

/**
 * Valida un lote completo de registros de features contra el instante de corte.
 */
function assertNoFeatureLeakage(featureRecords, predictionCutoffIso) {
  const cutMs = Date.parse(predictionCutoffIso);
  if (!Number.isFinite(cutMs)) {
    throw new RangeError(`predictionCutoff inválido: ${predictionCutoffIso}`);
  }
  for (const rec of featureRecords) {
    if (!rec || !rec.available_at) {
      throw new Error(`Registro de feature sin available_at verificable: ${JSON.stringify(rec)}`);
    }
    const availMs = Date.parse(rec.available_at);
    if (!Number.isFinite(availMs) || availMs > cutMs) {
      throw new Error(
        `FEATURE_TEMPORAL_LEAKAGE_DETECTED: ${rec.feature_id} (${rec.match_id}) ` +
        `available_at=${rec.available_at} > cutoff=${predictionCutoffIso}`
      );
    }
  }
  return true;
}

module.exports = {
  DATA_VERSION,
  FEATURE_GROUPS,
  ELIGIBLE_FEATURE_CONTRACTS,
  NON_ELIGIBLE_HISTORICAL_VARIABLES,
  createTimestampedFeatureRecord,
  assertNoFeatureLeakage
};
