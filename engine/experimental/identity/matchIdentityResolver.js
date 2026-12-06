/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * matchIdentityResolver.js
 *
 * Resolver específico y auditable de partidos (§7).
 * Considera obligatoriamente:
 * - Equipos local y visitante (orden estricto: local != visitante).
 * - Competición y tipo de competición (official vs friendly).
 * - Temporada.
 * - Fecha y hora UTC (`kickoff_utc`).
 * - Identificadores de origen (`source`, `source_match_id`).
 * - Fase/vuelta (`leg`) y estado (`status`: scheduled, postponed, rescheduled, finished).
 *
 * Garantías:
 * - NUNCA resuelve un partido utilizando únicamente los nombres de los equipos.
 * - Diferencia estrictamente: mismo encuentro en distintos proveedores, partidos de ida
 *   y vuelta, amistosos vs oficiales, partidos reprogramados y colisiones entre temporadas.
 */

'use strict';

const { normalizeTeamName, normalizeCompetitionName } = require('./identityNormalizer');
const {
  RESOLUTION_STATUSES,
  evaluateEvidence,
  buildResolutionResponse
} = require('./identityResolver');

const SAME_MATCH_TOLERANCE_HOURS = 4;        // Mismo partido entre proveedores (pequeña diferencia horaria)
const RESCHEDULED_MAX_DAYS = 21;             // Ventana máxima para vincular un partido reprogramado en misma jornada/vuelta

function toMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function sameTeam(idA, nameA, idB, nameB) {
  if (idA && idB) return String(idA).toLowerCase() === String(idB).toLowerCase();
  if (nameA && nameB) {
    const a = normalizeTeamName(nameA);
    const b = normalizeTeamName(nameB);
    return Boolean(a.coreName && b.coreName && (a.normalized === b.normalized || a.coreName === b.coreName));
  }
  return false;
}

function sameCompetition(idA, nameA, idB, nameB) {
  if (idA && idB) return String(idA).toLowerCase() === String(idB).toLowerCase();
  if (nameA && nameB) {
    return normalizeCompetitionName(nameA).normalized === normalizeCompetitionName(nameB).normalized;
  }
  return false;
}

class MatchIdentityResolver {
  constructor(registry, reepAdapter = null) {
    this.registry = registry;
    this.reep = reepAdapter;
  }

  /**
   * @param {Object} query {
   *   source, source_match_id, namespace,
   *   home_team_id, away_team_id, home_team_name, away_team_name,
   *   competition_id, competition_name, competition_type,
   *   season, round, leg, kickoff_utc, status, is_rescheduled_update
   * }
   */
  resolve(query = {}) {
    const t0 = performance.now();
    const source = query.source || 'statshub';
    const namespace = query.namespace || 'match';
    const sourceId = query.source_match_id || query.matchId || null;
    const kickoffMs = toMs(query.kickoff_utc || query.kickoffUtc);

    // ---------------------------------------------------------------------
    // NIVEL 1: Coincidencia exacta de identificador externo verificado
    // ---------------------------------------------------------------------
    if (sourceId) {
      const exactReg = this.registry.lookupByExternalId('match', source, sourceId, namespace);
      if (exactReg) {
        const conflicts = [];
        if (query.season && exactReg.season && String(query.season) !== String(exactReg.season)) {
          conflicts.push({ code: 'HARD_SEASON_CONFLICT', hard: true, detail: `${query.season} vs ${exactReg.season}` });
        }
        if ((query.competition_id || query.competition_name) && (exactReg.competition_id || exactReg.competition_name)) {
          if (!sameCompetition(query.competition_id, query.competition_name, exactReg.competition_id, exactReg.competition_name)) {
            conflicts.push({ code: 'HARD_COMPETITION_CONFLICT', hard: true, detail: `Competición distinta para mismo source_match_id ${sourceId}` });
          }
        }
        const evidences = [{ code: 'EXACT_VERIFIED_EXTERNAL_ID', detail: `${source}:${namespace}:${sourceId}` }];
        const evaluation = evaluateEvidence({ evidences, conflicts, candidateCount: 1, resolutionTier: 1 });
        return buildResolutionResponse({
          entityType: 'match',
          query,
          canonicalId: exactReg.canonical_match_id,
          source,
          sourceId,
          candidates: [{ canonical_id: exactReg.canonical_match_id, kickoff_utc: exactReg.kickoff_utc, season: exactReg.season }],
          evaluation,
          extra: {
            match_relation: 'EXACT_SOURCE_ID',
            home_team_id: exactReg.home_team_id,
            away_team_id: exactReg.away_team_id,
            competition_id: exactReg.competition_id,
            season: exactReg.season,
            kickoff_utc: exactReg.kickoff_utc
          },
          elapsedMs: performance.now() - t0
        });
      }
    }

    // Guarda obligatoria §7: NO resolver un partido usando únicamente los nombres de los equipos
    const hasRequiredContext = Boolean(
      (query.home_team_id || query.home_team_name) &&
      (query.away_team_id || query.away_team_name) &&
      (query.competition_id || query.competition_name) &&
      query.season &&
      kickoffMs !== null
    );

    if (!hasRequiredContext) {
      const evaluation = evaluateEvidence({
        evidences: [],
        conflicts: [],
        candidateCount: 0,
        resolutionTier: 5
      });
      return buildResolutionResponse({
        entityType: 'match',
        query,
        source,
        sourceId,
        candidates: [],
        evaluation: {
          ...evaluation,
          decision_reason: 'Datos insuficientes: la resolución de partidos exige local, visitante, competición, temporada y kickoff_utc (nunca solo nombres de equipos).'
        },
        extra: { match_relation: 'INSUFFICIENT_MATCH_CONTEXT' },
        elapsedMs: performance.now() - t0
      });
    }

    // ---------------------------------------------------------------------
    // NIVEL 3: Matching estructural multi-atributo contra partidos registrados
    // ---------------------------------------------------------------------
    const exactMatches = [];
    const rescheduledCandidates = [];
    const distinctCollisionsPrevented = [];

    const queryType = String(query.competition_type || 'official').toLowerCase();

    for (const m of this.registry.matches.values()) {
      const sameOrderTeams =
        sameTeam(query.home_team_id, query.home_team_name, m.home_team_id, m.home_team_name) &&
        sameTeam(query.away_team_id, query.away_team_name, m.away_team_id, m.away_team_name);

      const reversedOrderTeams =
        sameTeam(query.home_team_id, query.home_team_name, m.away_team_id, m.away_team_name) &&
        sameTeam(query.away_team_id, query.away_team_name, m.home_team_id, m.home_team_name);

      if (!sameOrderTeams && !reversedOrderTeams) continue;

      // 1. Ida y vuelta (equipos invertidos) -> NUNCA son el mismo partido
      if (reversedOrderTeams && !sameOrderTeams) {
        distinctCollisionsPrevented.push({
          canonical_match_id: m.canonical_match_id,
          reason: 'REVERSED_HOME_AWAY_TWO_LEGGED_OR_RETURN_FIXTURE'
        });
        continue;
      }

      // 2. Amistoso vs Oficial -> NUNCA son el mismo partido
      const mType = String(m.competition_type || 'official').toLowerCase();
      if (queryType !== mType) {
        distinctCollisionsPrevented.push({
          canonical_match_id: m.canonical_match_id,
          reason: `COMPETITION_TYPE_MISMATCH_${queryType}_VS_${mType}`
        });
        continue;
      }

      // 3. Competición distinta -> NUNCA son el mismo partido
      if (!sameCompetition(query.competition_id, query.competition_name, m.competition_id, m.competition_name)) {
        distinctCollisionsPrevented.push({
          canonical_match_id: m.canonical_match_id,
          reason: 'DIFFERENT_COMPETITION'
        });
        continue;
      }

      // 4. Temporada distinta -> NUNCA son el mismo partido
      if (String(query.season) !== String(m.season)) {
        distinctCollisionsPrevented.push({
          canonical_match_id: m.canonical_match_id,
          reason: `DIFFERENT_SEASON_${query.season}_VS_${m.season}`
        });
        continue;
      }

      // 5. Ida vs vuelta con mismo local (p.ej. sede neutral) diferenciado por leg
      if (query.leg && m.leg && String(query.leg).toLowerCase() !== String(m.leg).toLowerCase()) {
        distinctCollisionsPrevented.push({
          canonical_match_id: m.canonical_match_id,
          reason: `DIFFERENT_LEG_${query.leg}_VS_${m.leg}`
        });
        continue;
      }

      const mMs = toMs(m.kickoff_utc);
      if (mMs === null) continue;
      const diffHours = Math.abs(kickoffMs - mMs) / 3600000;
      const diffDays = diffHours / 24;

      // Caso A: Mismo partido (mismo kickoff dentro de tolerancia entre proveedores <= 4h)
      if (diffHours <= SAME_MATCH_TOLERANCE_HOURS) {
        exactMatches.push({ match: m, diffHours });
        continue;
      }

      // Caso B: Partido reprogramado (misma jornada/vuelta o estado postponed/rescheduled dentro de <= 21 días)
      const sameRoundOrLeg = Boolean(
        (query.round && m.round && String(query.round).toLowerCase() === String(m.round).toLowerCase()) ||
        (query.leg && m.leg && String(query.leg).toLowerCase() === String(m.leg).toLowerCase())
      );
      const hasRescheduleSignal = Boolean(
        query.is_rescheduled_update === true ||
        String(m.status || '').toLowerCase() === 'postponed' ||
        String(m.status || '').toLowerCase() === 'rescheduled' ||
        String(query.status || '').toLowerCase() === 'rescheduled'
      );

      if (diffDays <= RESCHEDULED_MAX_DAYS && (sameRoundOrLeg || hasRescheduleSignal)) {
        rescheduledCandidates.push({ match: m, diffDays, sameRoundOrLeg, hasRescheduleSignal });
      } else {
        distinctCollisionsPrevented.push({
          canonical_match_id: m.canonical_match_id,
          reason: `SEPARATE_KICKOFF_DATE_${diffDays.toFixed(1)}d`
        });
      }
    }

    if (exactMatches.length === 1) {
      const m = exactMatches[0].match;
      const evidences = [
        { code: 'VERIFIED_TEAM_CONTEXT_MATCH', detail: `Home=${m.home_team_id || m.home_team_name} vs Away=${m.away_team_id || m.away_team_name}` },
        { code: 'VERIFIED_COMPETITION_CONTEXT', detail: m.competition_id || m.competition_name },
        { code: 'VERIFIED_SEASON_CONTEXT', detail: String(m.season) },
        { code: 'VERIFIED_KICKOFF_UTC_MATCH', detail: `delta=${exactMatches[0].diffHours.toFixed(2)}h` }
      ];
      const evaluation = evaluateEvidence({ evidences, conflicts: [], candidateCount: 1, resolutionTier: 3 });
      return buildResolutionResponse({
        entityType: 'match',
        query,
        canonicalId: m.canonical_match_id,
        source,
        sourceId,
        candidates: [{ canonical_id: m.canonical_match_id, kickoff_utc: m.kickoff_utc, season: m.season }],
        evaluation,
        extra: {
          match_relation: 'CROSS_PROVIDER_SAME_MATCH',
          home_team_id: m.home_team_id,
          away_team_id: m.away_team_id,
          competition_id: m.competition_id,
          season: m.season,
          kickoff_utc: m.kickoff_utc,
          distinct_collisions_prevented: distinctCollisionsPrevented
        },
        elapsedMs: performance.now() - t0
      });
    }

    if (rescheduledCandidates.length === 1) {
      const rc = rescheduledCandidates[0];
      const m = rc.match;
      const evidences = [
        { code: 'VERIFIED_TEAM_CONTEXT_MATCH', detail: `Home=${m.home_team_id || m.home_team_name} vs Away=${m.away_team_id || m.away_team_name}` },
        { code: 'VERIFIED_COMPETITION_CONTEXT', detail: m.competition_id || m.competition_name },
        { code: 'VERIFIED_SEASON_CONTEXT', detail: String(m.season) }
      ];
      if (rc.sameRoundOrLeg && rc.hasRescheduleSignal) {
        evidences.push({ code: 'VERIFIED_KICKOFF_UTC_MATCH', weight: 0.25, detail: `Partido reprogramado (${rc.diffDays.toFixed(1)}d, misma jornada/estado)` });
      }
      const evaluation = evaluateEvidence({
        evidences,
        conflicts: [],
        candidateCount: 1,
        resolutionTier: rc.sameRoundOrLeg && rc.hasRescheduleSignal ? 3 : 4
      });
      return buildResolutionResponse({
        entityType: 'match',
        query,
        canonicalId: m.canonical_match_id,
        source,
        sourceId,
        candidates: [{ canonical_id: m.canonical_match_id, original_kickoff_utc: m.kickoff_utc, new_kickoff_utc: query.kickoff_utc, diff_days: Number(rc.diffDays.toFixed(2)) }],
        evaluation,
        extra: {
          match_relation: 'RESCHEDULED_MATCH',
          original_kickoff_utc: m.kickoff_utc,
          new_kickoff_utc: query.kickoff_utc,
          distinct_collisions_prevented: distinctCollisionsPrevented
        },
        elapsedMs: performance.now() - t0
      });
    }

    if (exactMatches.length > 1 || rescheduledCandidates.length > 1) {
      const allCand = [...exactMatches, ...rescheduledCandidates];
      const evaluation = evaluateEvidence({
        evidences: [{ code: 'VERIFIED_TEAM_CONTEXT_MATCH', detail: 'Múltiples partidos candidatos' }],
        conflicts: [{ code: 'MULTIPLE_VIABLE_CANDIDATES', hard: false, detail: `${allCand.length} partidos candidatos en el registro` }],
        candidateCount: allCand.length,
        resolutionTier: 4
      });
      return buildResolutionResponse({
        entityType: 'match',
        query,
        source,
        sourceId,
        candidates: allCand.map(c => ({ canonical_id: c.match.canonical_match_id, kickoff_utc: c.match.kickoff_utc })),
        evaluation,
        extra: { distinct_collisions_prevented: distinctCollisionsPrevented },
        elapsedMs: performance.now() - t0
      });
    }

    // Nivel 5: No existe en el registro (partido nuevo o distinto a los existentes) -> UNRESOLVED
    const evaluation = evaluateEvidence({ evidences: [], conflicts: [], candidateCount: 0, resolutionTier: 5 });
    return buildResolutionResponse({
      entityType: 'match',
      query,
      source,
      sourceId,
      candidates: [],
      evaluation,
      extra: {
        match_relation: distinctCollisionsPrevented.length > 0 ? 'NEW_DISTINCT_MATCH' : 'NOT_FOUND',
        distinct_collisions_prevented: distinctCollisionsPrevented
      },
      elapsedMs: performance.now() - t0
    });
  }
}

module.exports = {
  MatchIdentityResolver,
  SAME_MATCH_TOLERANCE_HOURS,
  RESCHEDULED_MAX_DAYS
};
