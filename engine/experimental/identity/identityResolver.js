/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * identityResolver.js
 *
 * Motor central determinista y auditable de resolución de identidades.
 * Implementa el orden estricto de 5 niveles (§5):
 *   1. Coincidencia exacta de identificador externo verificado (con namespace).
 *   2. Coincidencia exacta de alias previamente validado (con contexto no conflictivo).
 *   3. Coincidencia de atributos independientes y verificables (>=2 señales independientes).
 *   4. Matching probabilístico/fuzzy como candidato a revisión (PROBABLE o AMBIGUOUS).
 *   5. Estado UNRESOLVED cuando no existe evidencia suficiente.
 *
 * Reglas inviolables:
 * - Una coincidencia de nombre por sí sola JAMÁS produce VERIFIED.
 * - Un conflicto duro (género, país, DOB, club en fecha, colisión de ID externo) bloquea VERIFIED
 *   y produce REJECTED o AMBIGUOUS con trazabilidad explícita.
 * - El puntaje de confidence está derivado exclusivamente de evidencia explícita ponderada
 *   (cero porcentajes arbitrarios).
 * - Solo VERIFIED sin conflictos puede alimentar modelos predictivos.
 */

'use strict';

const { RESOLUTION_STATUSES, canFeedPredictiveModels } = require('./identityRegistry');

// Pesos explícitos y auditables de evidencia independiente (no arbitrarios)
const EVIDENCE_WEIGHTS = Object.freeze({
  EXACT_VERIFIED_EXTERNAL_ID: 0.95,      // Nivel 1: ID externo exacto + namespace ya verificado
  EXACT_STATSHUB_TOKEN_MATCH: 0.72,      // Mismo token base36 StatsHub (requiere consistencia adicional)
  EXACT_REEP_BRIDGE_OR_QID: 0.92,        // Puente exacto Reep o Wikidata QID verificado
  EXACT_VALIDATED_ALIAS: 0.55,           // Nivel 2: alias validado previamente (por sí solo < umbral VERIFIED sin contexto)
  EXACT_NAME_MATCH: 0.35,                // Nombre exacto (NUNCA alcanza VERIFIED por sí solo)
  CORE_NAME_MATCH: 0.28,                 // Núcleo de nombre sin prefijos administrativos
  FUZZY_NAME_SHORTLIST: 0.18,            // Coincidencia fuzzy (solo candidato a revisión)
  VERIFIED_DOB_MATCH: 0.45,              // Fecha de nacimiento exacta verificada
  VERIFIED_COUNTRY_MATCH: 0.28,          // País/nacionalidad consistente
  VERIFIED_GENDER_MATCH: 0.12,           // Género explícito consistente (M/F)
  VERIFIED_TEAM_CONTEXT_MATCH: 0.35,     // Equipo en la fecha del partido consistente
  VERIFIED_COMPETITION_CONTEXT: 0.25,    // Competición/liga consistente
  VERIFIED_SEASON_CONTEXT: 0.15,         // Temporada consistente
  VERIFIED_KICKOFF_UTC_MATCH: 0.35,      // Fecha/hora UTC exacta o dentro de tolerancia de reprogramación
  REEP_UNIQUE_BRIDGE_SUPPORT: 0.15       // Candidato único en Reep con puentes multi-proveedor (>1)
});

const CONFLICT_PENALTIES = Object.freeze({
  HARD_GENDER_CONFLICT: -1.00,
  HARD_COUNTRY_CONFLICT: -0.75,
  HARD_DOB_CONFLICT: -1.00,
  HARD_TEAM_AT_DATE_CONFLICT: -0.85,
  HARD_COMPETITION_CONFLICT: -0.80,
  HARD_SEASON_CONFLICT: -0.85,
  HARD_EXTERNAL_ID_COLLISION: -1.00,
  HARD_LEG_OR_FRIENDLY_CONFLICT: -0.90,
  MULTIPLE_VIABLE_CANDIDATES: -0.40
});

// Umbrales auditables
const THRESHOLDS = Object.freeze({
  VERIFIED_MIN_CONFIDENCE: 0.80,
  PROBABLE_MIN_CONFIDENCE: 0.45
});

/**
 * Calcula la confianza determinista y auditable a partir de la lista explícita de evidencias
 * y conflictos detectados, aplicando la guarda estricta contra auto-verificación por nombre solo.
 */
function evaluateEvidence({
  evidences = [],
  conflicts = [],
  candidateCount = 1,
  resolutionTier = 5,
  forceRejected = false
}) {
  const positiveDetails = [];
  let rawPositive = 0;

  // Regla de independencia: sumar pesos únicos por código de evidencia
  const seenCodes = new Set();
  for (const ev of evidences) {
    if (!ev || !ev.code) continue;
    if (seenCodes.has(ev.code)) continue;
    seenCodes.add(ev.code);
    const weight = typeof ev.weight === 'number' ? ev.weight : (EVIDENCE_WEIGHTS[ev.code] ?? 0);
    rawPositive += weight;
    positiveDetails.push({
      code: ev.code,
      weight: Number(weight.toFixed(4)),
      detail: ev.detail || null,
      independent: ev.independent !== false
    });
  }

  const conflictDetails = [];
  let rawPenalty = 0;
  let hasHardConflict = false;
  for (const cf of conflicts) {
    if (!cf || !cf.code) continue;
    const penalty = typeof cf.penalty === 'number' ? cf.penalty : (CONFLICT_PENALTIES[cf.code] ?? -0.5);
    rawPenalty += penalty;
    if (cf.hard === true || String(cf.code).startsWith('HARD_')) {
      hasHardConflict = true;
    }
    conflictDetails.push({
      code: cf.code,
      penalty: Number(penalty.toFixed(4)),
      hard: cf.hard === true || String(cf.code).startsWith('HARD_'),
      detail: cf.detail || null
    });
  }

  // Comprobar si toda la evidencia positiva proviene únicamente de coincidencia de nombre
  const NAME_ONLY_CODES = new Set([
    'EXACT_NAME_MATCH',
    'CORE_NAME_MATCH',
    'FUZZY_NAME_SHORTLIST',
    'REEP_UNIQUE_BRIDGE_SUPPORT'
  ]);
  const hasIndependentNonNameEvidence = positiveDetails.some(e => !NAME_ONLY_CODES.has(e.code));
  const hasExactIdEvidence = positiveDetails.some(e =>
    e.code === 'EXACT_VERIFIED_EXTERNAL_ID' || e.code === 'EXACT_REEP_BRIDGE_OR_QID'
  );
  const hasFuzzyOnly = positiveDetails.some(e => e.code === 'FUZZY_NAME_SHORTLIST') && !hasExactIdEvidence;

  // Confianza acotada en [0, 0.99]
  let confidence = Math.max(0, Math.min(0.99, Number((rawPositive + rawPenalty).toFixed(4))));

  let status = RESOLUTION_STATUSES.UNRESOLVED;
  let decisionReason = 'Evidencia insuficiente para resolver la identidad de forma segura.';

  if (forceRejected || hasHardConflict) {
    status = RESOLUTION_STATUSES.REJECTED;
    confidence = Math.min(confidence, 0.15);
    decisionReason = `Asociación rechazada por conflicto duro verificable (${conflictDetails.filter(c => c.hard).map(c => c.code).join(', ') || 'REJECTED'}).`;
  } else if (candidateCount > 1) {
    status = RESOLUTION_STATUSES.AMBIGUOUS;
    confidence = Math.min(confidence, 0.65);
    decisionReason = `Múltiples candidatos viables (${candidateCount}) sin atributo diferenciador concluyente; requiere revisión manual.`;
  } else if (hasFuzzyOnly) {
    // Nunca aceptar automáticamente una coincidencia fuzzy
    status = confidence >= THRESHOLDS.PROBABLE_MIN_CONFIDENCE
      ? RESOLUTION_STATUSES.PROBABLE
      : RESOLUTION_STATUSES.UNRESOLVED;
    confidence = Math.min(confidence, 0.72);
    decisionReason = 'Coincidencia probabilística/fuzzy bloqueada para auto-verificación; marcada para revisión.';
  } else if (!hasIndependentNonNameEvidence) {
    // Regla inviolable §5: una coincidencia de nombre por sí sola NUNCA produce VERIFIED
    if (confidence >= 0.30 && positiveDetails.length > 0) {
      status = RESOLUTION_STATUSES.PROBABLE;
      confidence = Math.min(confidence, 0.55);
      decisionReason = 'Coincidencia basada solo en nombre sin atributo independiente verificable; bloqueada para VERIFIED (PROBABLE).';
    } else {
      status = RESOLUTION_STATUSES.UNRESOLVED;
      decisionReason = 'Sin evidencia independiente suficiente para resolver identidad.';
    }
  } else if (confidence >= THRESHOLDS.VERIFIED_MIN_CONFIDENCE) {
    status = RESOLUTION_STATUSES.VERIFIED;
    decisionReason = `Identidad confirmada en Nivel ${resolutionTier} mediante evidencia independiente explícita.`;
  } else if (confidence >= THRESHOLDS.PROBABLE_MIN_CONFIDENCE) {
    status = RESOLUTION_STATUSES.PROBABLE;
    decisionReason = 'Evidencia parcial sin alcanzar umbral VERIFIED (0.80); requiere confirmación adicional.';
  } else {
    status = RESOLUTION_STATUSES.UNRESOLVED;
    decisionReason = 'Evidencia insuficiente (< 0.45) para proponer candidato confiable.';
  }

  return {
    resolution_status: status,
    identity_confidence: Number(confidence.toFixed(4)),
    resolution_tier: resolutionTier,
    can_feed_models: status === RESOLUTION_STATUSES.VERIFIED && conflictDetails.length === 0,
    evidences: positiveDetails,
    conflicts: conflictDetails,
    decision_reason: decisionReason
  };
}

/**
 * Helper común para estructurar la respuesta auditable de cualquier resolver especializado.
 */
function buildResolutionResponse({
  entityType,
  query,
  canonicalId = null,
  source = null,
  sourceId = null,
  reepMatch = null,
  candidates = [],
  evaluation,
  extra = {},
  elapsedMs = 0
}) {
  const result = {
    entity_type: entityType,
    canonical_id: evaluation.resolution_status === RESOLUTION_STATUSES.VERIFIED ? canonicalId : (canonicalId || null),
    source: source || query?.source || 'statshub',
    source_id: sourceId !== undefined ? sourceId : (query?.source_id || null),
    reep_id: reepMatch?.reep_id || null,
    reep_qid: reepMatch?.qid || null,
    reep_bridges_count: reepMatch ? (reepMatch.bridge_count || (reepMatch.bridges || []).length) : 0,
    resolution_status: evaluation.resolution_status,
    identity_confidence: evaluation.identity_confidence,
    resolution_tier: evaluation.resolution_tier,
    can_feed_models: canFeedPredictiveModels(evaluation),
    requires_manual_review:
      evaluation.resolution_status === RESOLUTION_STATUSES.PROBABLE ||
      evaluation.resolution_status === RESOLUTION_STATUSES.AMBIGUOUS,
    evidences: evaluation.evidences,
    conflicts: evaluation.conflicts,
    decision_reason: evaluation.decision_reason,
    candidate_shortlist: candidates.slice(0, 5),
    elapsed_ms: Number(elapsedMs.toFixed(3)),
    ...extra
  };
  return result;
}

module.exports = {
  EVIDENCE_WEIGHTS,
  CONFLICT_PENALTIES,
  THRESHOLDS,
  RESOLUTION_STATUSES,
  evaluateEvidence,
  buildResolutionResponse,
  canFeedPredictiveModels
};
