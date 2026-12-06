/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * identityRegistry.js
 *
 * Registro canónico multi-fuente en memoria (y serializable a snapshot JSON)
 * para las 4 entidades del modelo de DARADOR IA 2.0:
 *   1. Players (con historial temporal de club/competición/posición)
 *   2. Teams (con alias históricos y actualidad)
 *   3. Competitions (con país, tipo, temporada y alias)
 *   4. Matches (con local, visitante, competición, temporada, kickoff_utc y estado)
 *
 * Principios inviolables:
 * - Preserva SIEMPRE los identificadores originales de cada proveedor (StatsHub, Reep, Opta, etc.).
 * - Soporta múltiples fuentes mediante bridges explícitos (source, namespace, source_id).
 * - Control temporal estricto: valid_from / valid_to / season / team_at_match_date.
 * - Solo entidades VERIFIED son aptas para alimentar modelos predictivos.
 */

'use strict';

const {
  normalizePersonName,
  normalizeTeamName,
  normalizeCompetitionName,
  normalizeCountryCode,
  generateCanonicalId
} = require('./identityNormalizer');

const RESOLUTION_STATUSES = Object.freeze({
  VERIFIED: 'VERIFIED',
  PROBABLE: 'PROBABLE',
  AMBIGUOUS: 'AMBIGUOUS',
  UNRESOLVED: 'UNRESOLVED',
  REJECTED: 'REJECTED'
});

const VALID_STATUS_SET = new Set(Object.values(RESOLUTION_STATUSES));

function assertValidStatus(status) {
  if (!VALID_STATUS_SET.has(status)) {
    throw new Error(`Estado de resolución inválido: ${status}. Válidos: ${[...VALID_STATUS_SET].join(', ')}`);
  }
}

function toUtcMs(isoOrDate) {
  if (!isoOrDate) return null;
  const ms = Date.parse(isoOrDate);
  return Number.isFinite(ms) ? ms : null;
}

function dedupeStrings(arr) {
  const seen = new Set();
  const out = [];
  for (const item of (arr || [])) {
    if (!item || typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

class IdentityRegistry {
  constructor(options = {}) {
    this.version = '1.0.0-shadow';
    this.players = new Map();
    this.teams = new Map();
    this.competitions = new Map();
    this.matches = new Map();

    // Índices deterministas por proveedor: `${entityType}:${source}:${namespace}:${sourceId}` -> canonicalId
    this.sourceIndex = new Map();
    // Índices por alias verificado: `${entityType}:${normalizedAlias}` -> Set(canonicalId)
    this.verifiedAliasIndex = new Map();
    // Cola de revisión manual (AMBIGUOUS / PROBABLE / CONFLICT)
    this.reviewQueue = [];
    // Registro de conflictos detectados entre proveedores
    this.conflicts = [];
    this.createdAtUtc = options.createdAtUtc || new Date().toISOString();
  }

  _makeSourceKey(entityType, source, namespace, sourceId) {
    return `${entityType}:${String(source || '').toLowerCase()}:${String(namespace || 'default').toLowerCase()}:${String(sourceId || '').trim().toLowerCase()}`;
  }

  _indexExternalId(entityType, canonicalId, { source, namespace = 'default', sourceId }) {
    if (!source || !sourceId) return { conflict: null };
    const key = this._makeSourceKey(entityType, source, namespace, sourceId);
    const existing = this.sourceIndex.get(key);
    if (existing && existing !== canonicalId) {
      const conflict = {
        type: 'EXTERNAL_ID_COLLISION',
        entityType,
        source,
        namespace,
        sourceId,
        existingCanonicalId: existing,
        incomingCanonicalId: canonicalId
      };
      this.conflicts.push(conflict);
      return { conflict };
    }
    this.sourceIndex.set(key, canonicalId);
    return { conflict: null };
  }

  _indexVerifiedAlias(entityType, canonicalId, normalizedAlias) {
    if (!normalizedAlias) return;
    const key = `${entityType}:${normalizedAlias}`;
    if (!this.verifiedAliasIndex.has(key)) {
      this.verifiedAliasIndex.set(key, new Set());
    }
    this.verifiedAliasIndex.get(key).add(canonicalId);
  }

  lookupByExternalId(entityType, source, sourceId, namespace = 'default') {
    if (!source || !sourceId) return null;
    const key = this._makeSourceKey(entityType, source, namespace, sourceId);
    const canonicalId = this.sourceIndex.get(key);
    if (!canonicalId) return null;
    return this.getEntity(entityType, canonicalId);
  }

  lookupByVerifiedAlias(entityType, normalizedAlias) {
    if (!normalizedAlias) return [];
    const key = `${entityType}:${normalizedAlias}`;
    const ids = this.verifiedAliasIndex.get(key);
    if (!ids) return [];
    return [...ids].map(id => this.getEntity(entityType, id)).filter(Boolean);
  }

  getEntity(entityType, canonicalId) {
    if (entityType === 'player') return this.players.get(canonicalId) || null;
    if (entityType === 'team') return this.teams.get(canonicalId) || null;
    if (entityType === 'competition') return this.competitions.get(canonicalId) || null;
    if (entityType === 'match') return this.matches.get(canonicalId) || null;
    return null;
  }

  // =========================================================================
  // 4.1 PLAYERS (con historial temporal de afiliaciones)
  // =========================================================================
  registerPlayer(input) {
    const norm = normalizePersonName(input.full_name || input.name || '');
    const status = input.resolution_status || RESOLUTION_STATUSES.UNRESOLVED;
    assertValidStatus(status);

    const canonicalId = input.canonical_player_id || generateCanonicalId('player', [
      input.source || 'unknown',
      input.source_player_id || norm.normalized,
      input.date_of_birth || ''
    ]);

    const existing = this.players.get(canonicalId);
    const externalIds = existing ? [...existing.external_ids] : [];
    const addBridge = (source, namespace, sourceId) => {
      if (!source || !sourceId) return;
      const dup = externalIds.some(b => b.source === source && b.namespace === namespace && b.source_id === String(sourceId));
      if (!dup) externalIds.push({ source, namespace, source_id: String(sourceId) });
    };

    if (input.source && input.source_player_id) {
      addBridge(input.source, input.source_namespace || 'player', input.source_player_id);
    }
    for (const b of (input.external_ids || [])) {
      addBridge(b.source, b.namespace || 'player', b.source_id || b.external_id);
    }

    const affiliations = existing ? [...existing.temporal_affiliations] : [];
    const hasExplicitTemporal = Array.isArray(input.temporal_affiliations) && input.temporal_affiliations.length > 0;
    if (!hasExplicitTemporal && (input.current_team_id || input.team_name)) {
      const aff = {
        team_id: input.current_team_id || null,
        team_name: input.team_name || null,
        competition_id: input.competition_id || null,
        season: input.season || null,
        position: input.position || null,
        valid_from: input.valid_from || null,
        valid_to: input.valid_to || null,
        recorded_at_utc: input.recorded_at_utc || this.createdAtUtc
      };
      const alreadyExists = affiliations.some(a =>
        a.team_id === aff.team_id &&
        a.season === aff.season &&
        a.valid_from === aff.valid_from &&
        a.valid_to === aff.valid_to
      );
      if (!alreadyExists) affiliations.push(aff);
    }
    for (const extraAff of (input.temporal_affiliations || [])) {
      const alreadyExists = affiliations.some(a =>
        a.team_id === extraAff.team_id &&
        a.season === extraAff.season &&
        a.valid_from === extraAff.valid_from &&
        a.valid_to === extraAff.valid_to
      );
      if (!alreadyExists) affiliations.push({ ...extraAff });
    }

    const record = {
      canonical_player_id: canonicalId,
      source: existing?.source || input.source || 'statshub',
      source_player_id: existing?.source_player_id || (input.source_player_id ? String(input.source_player_id) : null),
      full_name: input.full_name || existing?.full_name || norm.raw,
      normalized_name: norm.normalized || existing?.normalized_name || '',
      known_aliases: dedupeStrings([...(existing?.known_aliases || []), ...(input.known_aliases || []), input.full_name]),
      date_of_birth: input.date_of_birth || existing?.date_of_birth || null,
      nationality: normalizeCountryCode(input.nationality) || existing?.nationality || null,
      gender: input.gender || existing?.gender || 'M',
      current_team_id: input.current_team_id || existing?.current_team_id || null,
      competition_id: input.competition_id || existing?.competition_id || null,
      season: input.season || existing?.season || null,
      position: input.position || existing?.position || null,
      valid_from: input.valid_from || existing?.valid_from || null,
      valid_to: input.valid_to !== undefined ? input.valid_to : (existing?.valid_to ?? null),
      temporal_affiliations: affiliations,
      external_ids: externalIds,
      identity_confidence: typeof input.identity_confidence === 'number' ? input.identity_confidence : (existing?.identity_confidence ?? 0),
      resolution_status: status,
      verification_source: input.verification_source || existing?.verification_source || null
    };

    this.players.set(canonicalId, record);

    const conflicts = [];
    for (const b of externalIds) {
      const res = this._indexExternalId('player', canonicalId, {
        source: b.source,
        namespace: b.namespace,
        sourceId: b.source_id
      });
      if (res.conflict) conflicts.push(res.conflict);
    }

    if (status === RESOLUTION_STATUSES.VERIFIED) {
      for (const alias of record.known_aliases) {
        const na = normalizePersonName(alias).normalized;
        if (na) this._indexVerifiedAlias('player', canonicalId, na);
      }
    }

    return { record, conflicts };
  }

  /**
   * Reconstruye la afiliación válida de un jugador en una fecha histórica exacta
   * (`matchDateUtc`), respetando estrictamente `recorded_at_utc <= asOfCutoffUtc`
   * cuando se provee un corte temporal anti-leakage.
   */
  resolvePlayerAffiliationAtDate(canonicalPlayerId, matchDateUtc, options = {}) {
    const player = this.players.get(canonicalPlayerId);
    if (!player) return { found: false, reason: 'PLAYER_NOT_FOUND', affiliation: null };

    const targetMs = toUtcMs(matchDateUtc);
    const cutoffMs = options.asOfCutoffUtc ? toUtcMs(options.asOfCutoffUtc) : null;
    if (targetMs === null) {
      return { found: false, reason: 'INVALID_MATCH_DATE', affiliation: null };
    }

    const eligible = [];
    const leakedBlocked = [];

    for (const aff of (player.temporal_affiliations || [])) {
      // Anti-leakage: nunca usar una afiliación registrada después del cutoff histórico
      if (cutoffMs !== null && aff.recorded_at_utc) {
        const recMs = toUtcMs(aff.recorded_at_utc);
        if (recMs !== null && recMs > cutoffMs) {
          leakedBlocked.push(aff);
          continue;
        }
      }
      const fromMs = toUtcMs(aff.valid_from);
      const toMs = toUtcMs(aff.valid_to);
      const afterStart = fromMs === null || targetMs >= fromMs;
      const beforeEnd = toMs === null || targetMs <= toMs;
      if (afterStart && beforeEnd) {
        eligible.push(aff);
      }
    }

    if (eligible.length === 0) {
      return {
        found: false,
        reason: 'NO_AFFILIATION_FOR_DATE',
        affiliation: null,
        leakedBlockedCount: leakedBlocked.length
      };
    }

    // Si hay múltiples válidas (ej. préstamo solapado o sin fecha fin explícita), preferir la de inicio más reciente <= targetMs
    eligible.sort((a, b) => (toUtcMs(b.valid_from) || 0) - (toUtcMs(a.valid_from) || 0));

    // Detectar ambigüedad real si dos clubes distintos cubren exactamente el mismo rango activo
    const activeTeams = new Set(eligible.map(e => e.team_id).filter(Boolean));
    const hasOverlapConflict = activeTeams.size > 1 && eligible.every(e => e.valid_to !== null);

    return {
      found: true,
      team_at_match_date: eligible[0].team_id,
      team_name_at_match_date: eligible[0].team_name,
      competition_at_match_date: eligible[0].competition_id,
      season_at_match_date: eligible[0].season,
      position_at_match_date: eligible[0].position,
      affiliation: eligible[0],
      hasOverlapConflict,
      leakedBlockedCount: leakedBlocked.length
    };
  }

  // =========================================================================
  // 4.2 TEAMS
  // =========================================================================
  registerTeam(input) {
    const norm = normalizeTeamName(input.official_name || input.name || '', input.gender);
    const status = input.resolution_status || RESOLUTION_STATUSES.UNRESOLVED;
    assertValidStatus(status);

    const country = normalizeCountryCode(input.country);
    const canonicalId = input.canonical_team_id || generateCanonicalId('team', [
      input.source || 'unknown',
      input.source_team_id || norm.normalized,
      country || '',
      norm.genderHint || 'M'
    ]);

    const existing = this.teams.get(canonicalId);
    const externalIds = existing ? [...existing.external_ids] : [];
    const addBridge = (source, namespace, sourceId) => {
      if (!source || !sourceId) return;
      const dup = externalIds.some(b => b.source === source && b.namespace === namespace && b.source_id === String(sourceId));
      if (!dup) externalIds.push({ source, namespace, source_id: String(sourceId) });
    };

    if (input.source && input.source_team_id) {
      addBridge(input.source, input.source_namespace || 'team', input.source_team_id);
    }
    for (const b of (input.external_ids || [])) {
      addBridge(b.source, b.namespace || 'team', b.source_id || b.external_id);
    }

    const record = {
      canonical_team_id: canonicalId,
      source: existing?.source || input.source || 'statshub',
      source_team_id: existing?.source_team_id || (input.source_team_id ? String(input.source_team_id) : null),
      official_name: input.official_name || existing?.official_name || norm.cleanedRaw,
      normalized_name: norm.normalized || existing?.normalized_name || '',
      core_name: norm.coreName || existing?.core_name || '',
      aliases: dedupeStrings([...(existing?.aliases || []), ...(input.aliases || []), ...(input.historical_names || []), input.official_name]),
      historical_names: dedupeStrings([...(existing?.historical_names || []), ...(input.historical_names || [])]),
      country: country || existing?.country || null,
      gender: input.gender || norm.genderHint || existing?.gender || 'M',
      competition: input.competition || existing?.competition || null,
      season: input.season || existing?.season || null,
      valid_from: input.valid_from || existing?.valid_from || null,
      valid_to: input.valid_to !== undefined ? input.valid_to : (existing?.valid_to ?? null),
      external_ids: externalIds,
      resolution_status: status,
      identity_confidence: typeof input.identity_confidence === 'number' ? input.identity_confidence : (existing?.identity_confidence ?? 0),
      verification_source: input.verification_source || existing?.verification_source || null
    };

    this.teams.set(canonicalId, record);

    const conflicts = [];
    for (const b of externalIds) {
      const res = this._indexExternalId('team', canonicalId, {
        source: b.source,
        namespace: b.namespace,
        sourceId: b.source_id
      });
      if (res.conflict) conflicts.push(res.conflict);
    }

    if (status === RESOLUTION_STATUSES.VERIFIED) {
      for (const alias of record.aliases) {
        const na = normalizeTeamName(alias, record.gender).normalized;
        if (na) this._indexVerifiedAlias('team', canonicalId, na);
      }
    }

    return { record, conflicts };
  }

  // =========================================================================
  // 4.3 COMPETITIONS
  // =========================================================================
  registerCompetition(input) {
    const norm = normalizeCompetitionName(input.official_name || input.name || '', input.gender);
    const status = input.resolution_status || RESOLUTION_STATUSES.UNRESOLVED;
    assertValidStatus(status);

    const country = normalizeCountryCode(input.country);
    const canonicalId = input.canonical_competition_id || generateCanonicalId('comp', [
      input.source || 'unknown',
      input.source_competition_id || norm.normalized,
      country || '',
      norm.genderHint || 'M'
    ]);

    const existing = this.competitions.get(canonicalId);
    const externalIds = existing ? [...existing.external_ids] : [];
    const addBridge = (source, namespace, sourceId) => {
      if (!source || !sourceId) return;
      const dup = externalIds.some(b => b.source === source && b.namespace === namespace && b.source_id === String(sourceId));
      if (!dup) externalIds.push({ source, namespace, source_id: String(sourceId) });
    };

    if (input.source && input.source_competition_id) {
      addBridge(input.source, input.source_namespace || 'competition', input.source_competition_id);
    }
    for (const b of (input.external_ids || [])) {
      addBridge(b.source, b.namespace || 'competition', b.source_id || b.external_id);
    }

    const record = {
      canonical_competition_id: canonicalId,
      source: existing?.source || input.source || 'statshub',
      source_competition_id: existing?.source_competition_id || (input.source_competition_id ? String(input.source_competition_id) : null),
      official_name: input.official_name || existing?.official_name || norm.raw,
      normalized_name: norm.normalized || existing?.normalized_name || '',
      country: country || existing?.country || null,
      competition_type: input.competition_type || existing?.competition_type || 'league',
      gender: input.gender || norm.genderHint || existing?.gender || 'M',
      tier: input.tier ?? existing?.tier ?? null,
      season: input.season || existing?.season || null,
      aliases: dedupeStrings([...(existing?.aliases || []), ...(input.aliases || []), input.official_name]),
      external_ids: externalIds,
      resolution_status: status,
      identity_confidence: typeof input.identity_confidence === 'number' ? input.identity_confidence : (existing?.identity_confidence ?? 0),
      verification_source: input.verification_source || existing?.verification_source || null
    };

    this.competitions.set(canonicalId, record);

    const conflicts = [];
    for (const b of externalIds) {
      const res = this._indexExternalId('competition', canonicalId, {
        source: b.source,
        namespace: b.namespace,
        sourceId: b.source_id
      });
      if (res.conflict) conflicts.push(res.conflict);
    }

    if (status === RESOLUTION_STATUSES.VERIFIED) {
      for (const alias of record.aliases) {
        const na = normalizeCompetitionName(alias, record.gender).normalized;
        if (na) this._indexVerifiedAlias('competition', canonicalId, na);
      }
    }

    return { record, conflicts };
  }

  // =========================================================================
  // 4.4 MATCHES
  // =========================================================================
  registerMatch(input) {
    const status = input.resolution_status || RESOLUTION_STATUSES.UNRESOLVED;
    assertValidStatus(status);

    const kickoffUtc = input.kickoff_utc || input.kickoffUtc || null;
    const canonicalId = input.canonical_match_id || generateCanonicalId('match', [
      input.competition_id || '',
      input.season || '',
      input.home_team_id || '',
      input.away_team_id || '',
      String(kickoffUtc || '').slice(0, 10),
      input.leg || ''
    ]);

    const existing = this.matches.get(canonicalId);
    const externalIds = existing ? [...existing.external_ids] : [];
    const addBridge = (source, namespace, sourceId) => {
      if (!source || !sourceId) return;
      const dup = externalIds.some(b => b.source === source && b.namespace === namespace && b.source_id === String(sourceId));
      if (!dup) externalIds.push({ source, namespace, source_id: String(sourceId) });
    };

    if (input.source && input.source_match_id) {
      addBridge(input.source, input.source_namespace || 'match', input.source_match_id);
    }
    for (const b of (input.external_ids || [])) {
      addBridge(b.source, b.namespace || 'match', b.source_id || b.external_id);
    }

    const record = {
      canonical_match_id: canonicalId,
      source: existing?.source || input.source || 'statshub',
      source_match_id: existing?.source_match_id || (input.source_match_id ? String(input.source_match_id) : null),
      home_team_id: input.home_team_id || existing?.home_team_id || null,
      away_team_id: input.away_team_id || existing?.away_team_id || null,
      home_team_name: input.home_team_name || existing?.home_team_name || null,
      away_team_name: input.away_team_name || existing?.away_team_name || null,
      competition_id: input.competition_id || existing?.competition_id || null,
      competition_name: input.competition_name || existing?.competition_name || null,
      competition_type: input.competition_type || existing?.competition_type || 'official',
      season: input.season || existing?.season || null,
      round: input.round || existing?.round || null,
      leg: input.leg || existing?.leg || null,
      kickoff_utc: kickoffUtc || existing?.kickoff_utc || null,
      original_kickoff_utc: existing?.original_kickoff_utc || kickoffUtc || null,
      rescheduled: Boolean(input.rescheduled || existing?.rescheduled),
      status: input.status || existing?.status || 'scheduled',
      external_ids: externalIds,
      identity_confidence: typeof input.identity_confidence === 'number' ? input.identity_confidence : (existing?.identity_confidence ?? 0),
      resolution_status: status
    };

    this.matches.set(canonicalId, record);

    const conflicts = [];
    for (const b of externalIds) {
      const res = this._indexExternalId('match', canonicalId, {
        source: b.source,
        namespace: b.namespace,
        sourceId: b.source_id
      });
      if (res.conflict) conflicts.push(res.conflict);
    }

    return { record, conflicts };
  }

  enqueueManualReview(item) {
    this.reviewQueue.push({
      enqueuedAtUtc: new Date().toISOString(),
      ...item
    });
  }

  getStats() {
    return {
      players: this.players.size,
      teams: this.teams.size,
      competitions: this.competitions.size,
      matches: this.matches.size,
      indexedExternalIds: this.sourceIndex.size,
      reviewQueueCount: this.reviewQueue.length,
      conflictsCount: this.conflicts.length
    };
  }
}

function canFeedPredictiveModels(resolutionResult) {
  return Boolean(
    resolutionResult &&
    resolutionResult.resolution_status === RESOLUTION_STATUSES.VERIFIED &&
    (!Array.isArray(resolutionResult.conflicts) || resolutionResult.conflicts.length === 0)
  );
}

module.exports = {
  IdentityRegistry,
  RESOLUTION_STATUSES,
  canFeedPredictiveModels
};
