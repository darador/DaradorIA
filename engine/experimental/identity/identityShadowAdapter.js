/**
 * DARADOR IA 2.0 — IDENTITY SHADOW INTEGRATION
 * identityShadowAdapter.js
 *
 * Adaptador Shadow de ejecución paralela que conecta el flujo productivo actual
 * (solo lectura, sin mutaciones) con el resolver experimental de Fase B ya existente en
 * `engine/experimental/identity/`.
 *
 * Garantías inviolables (§2, §5, §7):
 * - Reutiliza directamente los módulos existentes de Fase B sin duplicarlos.
 * - El resolver productivo conserva 100% de las decisiones; el resolver experimental
 *   corre estrictamente en paralelo y nunca muta candidatos, picks, probabilidades ni IDs.
 * - Aislamiento de fallos (fail-open): si el resolver experimental lanza una excepción,
 *   el flujo productivo continúa intacto y la incidencia queda trazada en el log Shadow.
 * - Almacenamiento Shadow independiente y deduplicado por (run_id, entity_type, dedupe_key).
 * - Preserva siempre los identificadores originales de StatsHub.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// Módulos existentes de Fase B (reutilización directa)
const { IdentityRegistry, RESOLUTION_STATUSES, canFeedPredictiveModels } = require('./identityRegistry');
const { ReepAdapter } = require('./reePAdapter');
const { CompetitionIdentityResolver } = require('./competitionIdentityResolver');
const { TeamIdentityResolver } = require('./teamIdentityResolver');
const { PlayerIdentityResolver } = require('./playerIdentityResolver');
const { MatchIdentityResolver } = require('./matchIdentityResolver');
const {
  normalizeCompetitionName,
  normalizeTeamName,
  normalizePersonName,
  normalizeCountryCode,
  parseStatsHubId,
  generateCollisionFreeCandidateId
} = require('./identityNormalizer');

// Módulos productivos consultados EXCLUSIVAMENTE en modo solo lectura para comparar resultados
const { candidateNormalizer } = require('../../discovery/candidateNormalizer');
const competitionRegistryProd = require('../../data/competitionRegistry');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_SHADOW_LOG_PATH = path.join(__dirname, 'identity_shadow_log.json');
const COMPETITIONS_CONFIG_PATH = path.join(ROOT, 'engine', 'storage_data', 'competitions_config.json');
const C5_SNAPSHOT_PATH = path.join(ROOT, 'engine', 'experimental', 'c5_enriched_matches_snapshot.json');

const LEAGUE_COUNTRY_HINT = {
  'premier league': 'ENG',
  'championship': 'ENG',
  'league one': 'ENG',
  'league two': 'ENG',
  'fa cup': 'ENG',
  'laliga': 'ESP',
  'laliga 2': 'ESP',
  'primera federacion': 'ESP',
  'serie a': 'ITA',
  'serie b': 'ITA',
  'bundesliga': 'DEU',
  '2 bundesliga': 'DEU',
  'ligue 1': 'FRA',
  'ligue 2': 'FRA',
  'eredivisie': 'NLD',
  'eerste divisie': 'NLD',
  'mls': 'USA',
  'scottish premiership': 'SCO',
  'pro league': 'BEL',
  'liga portugal betclic': 'PRT',
  'liga portugal 2': 'PRT',
  'trendyol super lig': 'TUR',
  'brasileirao serie a': 'BRA',
  'liga profesional de futbol': 'ARG',
  'liga mx': 'MEX',
  'uefa champions league': 'EUR',
  'uefa europa league': 'EUR',
  'uefa conference league': 'EUR'
};

function parseLeagueAndCountry(rawLeague, explicitCountry = null) {
  const raw = String(rawLeague || '').trim();
  let cleanName = raw;
  let country = explicitCountry ? normalizeCountryCode(explicitCountry) : null;

  // Detectar sufijo de país entre paréntesis: ej. "Serie A (Italy)" -> name="Serie A", country="ITA"
  const parenM = raw.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  if (parenM) {
    cleanName = parenM[1].trim();
    if (!country) {
      const inner = parenM[2].replace(/\s+amateur$/i, '').trim();
      country = normalizeCountryCode(inner);
    }
  }
  if (!country) {
    const norm = normalizeCompetitionName(cleanName).normalized;
    country = LEAGUE_COUNTRY_HINT[norm] || null;
  }
  return { raw, cleanName, country };
}

class IdentityShadowAdapter {
  constructor(options = {}) {
    this.version = '1.0.0-shadow';
    this.runId = options.runId || `shadow_${new Date().toISOString().replace(/[:.]/g, '-')}`;
    this.logPath = options.logPath || DEFAULT_SHADOW_LOG_PATH;
    this.forceShadowFailure = options.forceShadowFailure === true;

    this.reep = options.reepAdapter || new ReepAdapter();
    this.registry = options.registry || new IdentityRegistry({ createdAtUtc: new Date().toISOString() });

    this.compResolver = new CompetitionIdentityResolver(this.registry, this.reep);
    this.teamResolver = new TeamIdentityResolver(this.registry, this.reep);
    this.playerResolver = new PlayerIdentityResolver(this.registry, this.reep);
    this.matchResolver = new MatchIdentityResolver(this.registry, this.reep);

    // Registro deduplicado de observaciones de esta ejecución: Map(dedupeKey -> record)
    this.observations = new Map();
    // Seguimiento de colisiones de IDs truncados de CandidateNormalizer dentro del run
    this._legacyCandIdMap = new Map();
    this._phaseBCandIdMap = new Map();
    // Seguimiento de tokens StatsHub de competiciones activas (solo para reconciliar slugs con sufijo de país)
    this._activeCompTokenMap = new Map();

    if (options.seedFromDarador !== false) {
      this._seedReadOnlyUniverse();
    }
  }

  /**
   * Pobla el registro Shadow en memoria leyendo exclusivamente archivos existentes (read-only)
   * sin escribir ni modificar ningún archivo productivo.
   */
  _seedReadOnlyUniverse() {
    if (fs.existsSync(COMPETITIONS_CONFIG_PATH)) {
      const cfg = JSON.parse(fs.readFileSync(COMPETITIONS_CONFIG_PATH, 'utf8'));
      for (const c of (cfg.competitions || [])) {
        const country = normalizeCountryCode(c.country) || parseLeagueAndCountry(c.name).country;
        const parsedId = parseStatsHubId(c.competitionId);
        const externalIds = [];
        if (c.competitionId) {
          externalIds.push({ source: 'statshub', namespace: 'competition', source_id: c.competitionId });
        }
        // Registrar también alias con país en el slug si StatsHub cambia formato (ej. premier-league-england.0z9xjh1)
        const { record } = this.registry.registerCompetition({
          source: 'statshub',
          source_competition_id: c.competitionId || null,
          source_namespace: 'competition',
          official_name: c.name,
          country,
          tier: c.tier ?? null,
          season: '2026/27',
          external_ids: externalIds,
          resolution_status: c.competitionId ? RESOLUTION_STATUSES.VERIFIED : RESOLUTION_STATUSES.PROBABLE,
          identity_confidence: c.competitionId ? 0.95 : 0.50,
          verification_source: c.competitionId ? 'competitions_config_official_id' : 'competitions_config_no_id'
        });
        if (parsedId.isValidStatsHubFormat) {
          this._activeCompTokenMap.set(parsedId.token, {
            canonical_competition_id: record.canonical_competition_id,
            official_name: record.official_name,
            country: record.country,
            configCompetitionId: c.competitionId,
            status: c.status
          });
        }
      }
    }

    // Sembrar equipos conocidos del snapshot C5 (read-only) para enriquecer contexto sin mutar nada
    if (fs.existsSync(C5_SNAPSHOT_PATH)) {
      const c5 = JSON.parse(fs.readFileSync(C5_SNAPSHOT_PATH, 'utf8'));
      const seenTeams = new Set();
      for (const m of (c5.matches || [])) {
        const compInfo = parseLeagueAndCountry(m.league);
        for (const side of [m.homeTeam, m.awayTeam]) {
          if (!side || !side.name) continue;
          const key = side.id || `${normalizeTeamName(side.name).coreName}::${compInfo.country || ''}`;
          if (seenTeams.has(key)) continue;
          seenTeams.add(key);
          this.registry.registerTeam({
            source: 'statshub',
            source_team_id: side.id || null,
            official_name: side.name,
            country: compInfo.country && compInfo.country !== 'EUR' ? compInfo.country : null,
            competition: compInfo.cleanName,
            season: m.season || '2026/27',
            resolution_status: side.id ? RESOLUTION_STATUSES.VERIFIED : RESOLUTION_STATUSES.PROBABLE,
            identity_confidence: side.id ? 0.95 : 0.50
          });
        }
      }
    }
  }

  _recordObservation(dedupeKey, payload) {
    const fullKey = `${this.runId}::${payload.entity_type}::${dedupeKey}`;
    if (this.observations.has(fullKey)) {
      return { stored: false, duplicateSkipped: true, record: this.observations.get(fullKey) };
    }
    const record = {
      timestamp_utc: new Date().toISOString(),
      run_id: this.runId,
      dedupe_key: dedupeKey,
      ...payload
    };
    this.observations.set(fullKey, record);
    return { stored: true, duplicateSkipped: false, record };
  }

  /**
   * Wrapper fail-open: garantiza que un error del resolver experimental JAMÁS afecte
   * ni interrumpa el resultado productivo.
   */
  _runFailOpen(entityType, dedupeKey, statshubOriginalId, label, productiveFn, shadowFn) {
    const tProd0 = performance.now();
    const productiveResult = productiveFn();
    const productiveMs = performance.now() - tProd0;

    const tSh0 = performance.now();
    try {
      if (this.forceShadowFailure) {
        throw new Error('FORCED_SHADOW_FAILURE_FOR_ISOLATION_TEST');
      }
      const shadowOutcome = shadowFn(productiveResult);
      const shadowMs = performance.now() - tSh0;

      const obsPayload = {
        entity_type: entityType,
        source: 'statshub',
        statshub_original_id: statshubOriginalId || null,
        entity_label: label,
        current_resolver_result: productiveResult,
        experimental_resolver_result: shadowOutcome.experimentalResult,
        identity_status: shadowOutcome.identityStatus,
        can_feed_models: shadowOutcome.canFeedModels,
        identity_confidence: shadowOutcome.identityConfidence,
        evidences: shadowOutcome.evidences || [],
        conflicts: shadowOutcome.conflicts || [],
        agreement: shadowOutcome.agreement,
        discrepancy_category: shadowOutcome.discrepancyCategory || null,
        discrepancy_reason: shadowOutcome.discrepancyReason || null,
        potential_false_positive_in_legacy: Boolean(shadowOutcome.potentialFalsePositiveInLegacy),
        latency_ms: {
          productive_ms: Number(productiveMs.toFixed(4)),
          shadow_ms: Number(shadowMs.toFixed(4)),
          overhead_ms: Number(shadowMs.toFixed(4))
        }
      };

      const logged = this._recordObservation(dedupeKey, obsPayload);
      return {
        productiveResult,
        shadowObservation: logged.record,
        duplicateSkipped: logged.duplicateSkipped,
        shadowError: null
      };
    } catch (err) {
      const shadowMs = performance.now() - tSh0;
      const logged = this._recordObservation(dedupeKey, {
        entity_type: entityType,
        source: 'statshub',
        statshub_original_id: statshubOriginalId || null,
        entity_label: label,
        current_resolver_result: productiveResult,
        experimental_resolver_result: null,
        identity_status: 'SHADOW_ERROR',
        can_feed_models: false,
        identity_confidence: 0,
        evidences: [],
        conflicts: [{ code: 'SHADOW_RUNTIME_EXCEPTION', hard: false, detail: err.message }],
        agreement: 'SHADOW_ERROR',
        discrepancy_category: 'SHADOW_EXECUTION_ERROR',
        discrepancy_reason: `Excepción aislada en Shadow (flujo productivo intacto): ${err.message}`,
        potential_false_positive_in_legacy: false,
        latency_ms: {
          productive_ms: Number(productiveMs.toFixed(4)),
          shadow_ms: Number(shadowMs.toFixed(4)),
          overhead_ms: Number(shadowMs.toFixed(4))
        }
      });
      return {
        productiveResult,
        shadowObservation: logged.record,
        duplicateSkipped: logged.duplicateSkipped,
        shadowError: err.message
      };
    }
  }

  // =========================================================================
  // 1. OBSERVADOR DE COMPETICIONES (vs competitionRegistry.js + discoveryEngine3)
  // =========================================================================
  observeCompetition(input) {
    const compInfo = parseLeagueAndCountry(input.name || input.competition, input.country);
    const statshubId = input.competitionId || input.source_competition_id || null;
    const dedupeKey = `${statshubId || compInfo.cleanName.toLowerCase()}::${compInfo.country || 'NA'}`;

    return this._runFailOpen(
      'competition',
      dedupeKey,
      statshubId,
      `${compInfo.cleanName}${compInfo.country ? ` (${compInfo.country})` : ''}`,
      // Flujo productivo actual (read-only)
      () => {
        const activeComps = competitionRegistryProd.getActiveCompetitions();
        const prodFound = competitionRegistryProd.findCompetition(compInfo.cleanName);
        const prodActive = competitionRegistryProd.isCompetitionActive(compInfo.cleanName);
        // Reproducir exactamente el filtro de discoveryEngine3.js L95-98
        const discoveryAllowed = activeComps.some(c =>
          (c.name && compInfo.raw && compInfo.raw.toLowerCase().includes(c.name.toLowerCase())) ||
          (c.id && statshubId && statshubId.toLowerCase() === c.id.toLowerCase())
        );
        return {
          found_name: prodFound ? prodFound.name : null,
          found_id: prodFound ? prodFound.id : null,
          is_active_registry: prodActive,
          is_allowed_discovery3: discoveryAllowed
        };
      },
      // Resolver experimental Fase B (en paralelo)
      (prod) => {
        const parsedId = parseStatsHubId(statshubId);
        // Comprobar si el token base36 de StatsHub coincide con una competición ya registrada cuyo slug cambió
        // (ej. "premier-league-england.0z9xjh1" vs "premier-league.0z9xjh1", o "bundesliga-germany.01t3c53" vs "2-bundesliga.01t3c53")
        let tokenMatchComp = null;
        if (parsedId.isValidStatsHubFormat && this._activeCompTokenMap.has(parsedId.token)) {
          const candidate = this._activeCompTokenMap.get(parsedId.token);
          if (!compInfo.country || !candidate.country || compInfo.country === candidate.country) {
            tokenMatchComp = candidate;
          }
        }

        const res = this.compResolver.resolve({
          source: 'statshub',
          namespace: 'competition',
          source_competition_id: tokenMatchComp ? tokenMatchComp.configCompetitionId : statshubId,
          name: compInfo.cleanName,
          country: compInfo.country,
          gender: normalizeCompetitionName(compInfo.raw).genderHint || 'M'
        });

        // Preservar siempre el ID original entrante de StatsHub en el resultado
        const experimentalResult = {
          canonical_id: res.canonical_id,
          resolved_name: res.resolved_name || null,
          country: res.country || compInfo.country,
          statshub_original_id: statshubId,
          statshub_slug_variation: Boolean(tokenMatchComp && tokenMatchComp.configCompetitionId !== statshubId),
          reep_id: res.reep_id,
          reep_bridges_count: res.reep_bridges_count,
          is_authorized_active: Boolean(tokenMatchComp && (tokenMatchComp.status === 'ENABLED' || tokenMatchComp.status === 'TRIAL')) ||
            (res.resolution_status === RESOLUTION_STATUSES.VERIFIED && Boolean(res.canonical_id))
        };

        const prodAccepted = Boolean(prod.is_active_registry || prod.is_allowed_discovery3);
        const expAcceptedActive = experimentalResult.is_authorized_active;

        let agreement = 'MATCH';
        let discrepancyCategory = null;
        let discrepancyReason = null;
        let potentialFalsePositiveInLegacy = false;

        if (prodAccepted && !expAcceptedActive) {
          agreement = 'DISCREPANCY';
          // Distinguir entre falso positivo real por .includes() (liga NO habilitada)
          // vs liga habilitada en competitions_config.json a la que le falta competitionId/país
          const exactEnabledInConfig = Boolean(
            prod.found_name &&
            (normalizeCompetitionName(prod.found_name).normalized === normalizeCompetitionName(compInfo.cleanName).normalized ||
             normalizeCompetitionName(compInfo.cleanName).normalized.startsWith(normalizeCompetitionName(prod.found_name).normalized + ' '))
          );
          if (exactEnabledInConfig) {
            discrepancyCategory = 'LEGACY_CONFIG_MISSING_COMPETITION_ID';
            discrepancyReason =
              `Competición '${compInfo.raw}' está habilitada en competitions_config.json ('${prod.found_name}'), pero carece de competitionId/país oficial; ` +
              `StatsHub envió '${statshubId}' y Fase B la resolvió como ${res.resolution_status} sin forzar autorización automática.`;
          } else {
            discrepancyCategory = 'LEGACY_COMPETITION_FALSE_POSITIVE';
            discrepancyReason =
              `El resolver actual aceptó '${compInfo.raw}' (match indebido por .includes() con '${prod.found_name || 'targetCompetitions'}'), ` +
              `pero NO es una competición autorizada para país=${compInfo.country || 'N/D'} (Fase B estado=${res.resolution_status}).`;
            potentialFalsePositiveInLegacy = true;
          }
        } else if (prod.found_name && experimentalResult.resolved_name &&
                   normalizeCompetitionName(prod.found_name).normalized !== normalizeCompetitionName(experimentalResult.resolved_name).normalized) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = 'LEGACY_COMPETITION_WRONG_TARGET';
          discrepancyReason =
            `El resolver actual mapeó '${compInfo.raw}' a '${prod.found_name}', mientras Fase B resolvió '${experimentalResult.resolved_name}' (${experimentalResult.country}).`;
          potentialFalsePositiveInLegacy = true;
        } else if (experimentalResult.statshub_slug_variation) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = 'STATSHUB_COMPETITION_SLUG_DRIFT';
          discrepancyReason =
            `StatsHub envió competitionId '${statshubId}' (con sufijo de país/slug distinto a '${tokenMatchComp.configCompetitionId}' en competitions_config.json); ` +
            `Fase B reconcilió por token base36 '${parsedId.token}' + país=${compInfo.country} preservando el ID original.`;
        } else if (res.resolution_status !== RESOLUTION_STATUSES.VERIFIED) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = 'COMPETITION_OUT_OF_CATALOG_OR_UNVERIFIED';
          discrepancyReason = res.decision_reason;
        }

        return {
          experimentalResult,
          identityStatus: res.resolution_status,
          canFeedModels: res.can_feed_models,
          identityConfidence: res.identity_confidence,
          evidences: res.evidences,
          conflicts: res.conflicts,
          agreement,
          discrepancyCategory,
          discrepancyReason,
          potentialFalsePositiveInLegacy
        };
      }
    );
  }

  // =========================================================================
  // 2. OBSERVADOR DE EQUIPOS (vs normalización simple + localía de Valentina)
  // =========================================================================
  observeTeam(input) {
    const rawName = input.teamName || input.name || '';
    const statshubId = input.teamId || input.source_team_id || null;
    const compInfo = parseLeagueAndCountry(input.league || input.competition, input.country);
    const tn = normalizeTeamName(rawName, input.gender);
    const dedupeKey = `${statshubId || tn.normalized}::${compInfo.country || 'NA'}::${input.match || ''}`;

    return this._runFailOpen(
      'team',
      dedupeKey,
      statshubId,
      `${tn.cleanedRaw}${compInfo.cleanName ? ` [${compInfo.cleanName}]` : ''}`,
      // Flujo productivo actual (read-only): nombre crudo + detección de localía de teamAnalyst.js L103
      () => {
        const prodIsHome = input.match ? Boolean(String(input.match).startsWith(rawName)) : null;
        return {
          raw_team_name: rawName,
          statshub_team_id: statshubId,
          legacy_venue_split: prodIsHome === null ? null : (prodIsHome ? 'home' : 'away')
        };
      },
      // Resolver experimental Fase B
      (prod) => {
        let res = this.teamResolver.resolve({
          source: 'statshub',
          namespace: 'team',
          source_team_id: statshubId,
          name: tn.cleanedRaw,
          country: compInfo.country && compInfo.country !== 'EUR' ? compInfo.country : null,
          competition: compInfo.cleanName || null,
          gender: tn.genderHint || normalizeCompetitionName(compInfo.raw).genderHint || 'M'
        });

        // Si es un equipo nuevo con teamId oficial de StatsHub no sembrado en el snapshot C5,
        // registrarlo en el registro Shadow aislado preservando su ID original (sin forzar puente Reep)
        const parsedTeamId = parseStatsHubId(statshubId);
        if (parsedTeamId.isValidStatsHubFormat && !res.canonical_id && res.resolution_status !== RESOLUTION_STATUSES.REJECTED) {
          this.registry.registerTeam({
            source: 'statshub',
            source_team_id: statshubId,
            official_name: tn.cleanedRaw,
            country: compInfo.country && compInfo.country !== 'EUR' ? compInfo.country : null,
            competition: compInfo.cleanName || null,
            gender: tn.genderHint || normalizeCompetitionName(compInfo.raw).genderHint || 'M',
            season: '2026/27',
            resolution_status: RESOLUTION_STATUSES.VERIFIED,
            identity_confidence: 0.95,
            verification_source: 'statshub_official_team_id_live'
          });
          res = this.teamResolver.resolve({
            source: 'statshub',
            namespace: 'team',
            source_team_id: statshubId,
            name: tn.cleanedRaw,
            country: compInfo.country && compInfo.country !== 'EUR' ? compInfo.country : null,
            competition: compInfo.cleanName || null,
            gender: tn.genderHint || normalizeCompetitionName(compInfo.raw).genderHint || 'M'
          });
        }

        // Verificar localía canónica si se proveyó match ("Home vs Away") y/o venue oficial de StatsHub
        let expVenueSplit = null;
        if (input.venue === 'home' || input.venue === 'away') {
          expVenueSplit = input.venue;
        } else if (input.match && (input.match.includes(' vs ') || input.match.includes(' v '))) {
          const parts = input.match.split(/\s+vs?\s+/i);
          const homeNorm = normalizeTeamName(parts[0]).coreName;
          expVenueSplit = homeNorm === tn.coreName ? 'home' : 'away';
        }

        const experimentalResult = {
          canonical_id: res.canonical_id,
          resolved_name: res.resolved_name || null,
          country: res.country || compInfo.country,
          statshub_original_id: statshubId,
          reep_id: res.reep_id,
          reep_bridges_count: res.reep_bridges_count,
          canonical_venue_split: expVenueSplit,
          is_youth_or_reserve: Boolean(tn.youthHint)
        };

        let agreement = 'MATCH';
        let discrepancyCategory = null;
        let discrepancyReason = null;
        let potentialFalsePositiveInLegacy = false;

        if (prod.legacy_venue_split && expVenueSplit && prod.legacy_venue_split !== expVenueSplit) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = 'LEGACY_TEAM_ANALYST_VENUE_FLIP';
          discrepancyReason =
            `TeamAnalyst.startsWith() asignó venue='${prod.legacy_venue_split}' para '${rawName}' en '${input.match}', ` +
            `pero el equipo es '${expVenueSplit}' (fallo por acento/alias).`;
          potentialFalsePositiveInLegacy = true;
        } else if (tn.youthHint && res.resolution_status !== RESOLUTION_STATUSES.VERIFIED) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = 'RESERVE_OR_YOUTH_TEAM_ISOLATED';
          discrepancyReason =
            `Equipo filial/juvenil '${rawName}' (${tn.youthHint}) aislado por Fase B para evitar mezclarlo con el primer equipo (estado=${res.resolution_status}).`;
        } else if (res.resolution_status === RESOLUTION_STATUSES.AMBIGUOUS || res.resolution_status === RESOLUTION_STATUSES.UNRESOLVED || res.resolution_status === RESOLUTION_STATUSES.PROBABLE) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = `TEAM_${res.resolution_status}_NEEDS_REVIEW`;
          discrepancyReason = res.decision_reason;
        } else if (res.resolution_status === RESOLUTION_STATUSES.REJECTED) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = 'TEAM_CONFLICT_REJECTED';
          discrepancyReason = res.decision_reason;
          potentialFalsePositiveInLegacy = true;
        }

        return {
          experimentalResult,
          identityStatus: res.resolution_status,
          canFeedModels: res.can_feed_models,
          identityConfidence: res.identity_confidence,
          evidences: res.evidences,
          conflicts: res.conflicts,
          agreement,
          discrepancyCategory,
          discrepancyReason,
          potentialFalsePositiveInLegacy
        };
      }
    );
  }

  // =========================================================================
  // 3. OBSERVADOR DE JUGADORES (vs playerId/nombre actual + registro Reep)
  // =========================================================================
  observePlayer(input) {
    const rawName = input.playerName || input.player || input.name || '';
    const statshubId = input.playerId || input.source_player_id || null;
    const teamName = input.teamName || input.team || null;
    const teamId = input.teamId || null;
    const compInfo = parseLeagueAndCountry(input.league || input.competition, input.country);
    const pn = normalizePersonName(rawName);
    const dedupeKey = `${statshubId || pn.normalized}::${teamId || teamName || 'NA'}`;

    return this._runFailOpen(
      'player',
      dedupeKey,
      statshubId,
      `${rawName}${teamName ? ` (${teamName})` : ''}`,
      // Flujo productivo actual (read-only)
      () => ({
        raw_player_name: rawName,
        statshub_player_id: statshubId,
        team_name: teamName,
        accepted_blindly_by_legacy: Boolean(rawName)
      }),
      // Resolver experimental Fase B
      () => {
        // Si es un jugador nuevo con ID oficial StatsHub no visto aún en el registro Shadow,
        // primero intentamos resolverlo (para detectar duplicados de slug o coincidencias existentes)
        let res = this.playerResolver.resolve({
          source: 'statshub',
          namespace: 'player',
          source_player_id: statshubId,
          name: rawName,
          team_id: teamId,
          team_name: teamName,
          nationality: input.nationality || null,
          date_of_birth: input.date_of_birth || null,
          match_date_utc: input.kickoffUtc || input.matchDateUtc || null
        });

        // Si trae StatsHub playerId válido y aún no estaba registrado en memoria,
        // registrarlo en el registro Shadow aislado conservando ID original y auditar shortlist Reep
        let newlyRegisteredWithOfficialId = false;
        let reepShortlistCount = res.candidate_shortlist ? res.candidate_shortlist.length : 0;
        let reepCandidateId = res.reep_id || null;
        let reepCandidateBridges = res.reep_bridges_count || 0;

        const parsedId = parseStatsHubId(statshubId);
        if (parsedId.isValidStatsHubFormat && !res.canonical_id && res.resolution_status !== RESOLUTION_STATUSES.REJECTED) {
          newlyRegisteredWithOfficialId = true;
          const reepCands = this.reep.searchCandidates({ entityType: 'player', name: rawName, gender: 'M', limit: 6 })
            .filter(c => !c.genderConflict && c.matchMode === 'EXACT_NAME_OR_ALIAS');
          reepShortlistCount = reepCands.length;
          if (!pn.isSingleToken && reepCands.length === 1) {
            reepCandidateId = reepCands[0].entity.reep_id;
            reepCandidateBridges = reepCands[0].bridgeCount;
          }

          this.registry.registerPlayer({
            source: 'statshub',
            source_player_id: statshubId,
            full_name: rawName,
            current_team_id: teamId,
            team_name: teamName,
            season: '2026/27',
            valid_from: '2025-07-01T00:00:00Z',
            resolution_status: RESOLUTION_STATUSES.VERIFIED,
            identity_confidence: 0.95,
            verification_source: 'statshub_official_player_id_live'
          });

          res = this.playerResolver.resolve({
            source: 'statshub',
            namespace: 'player',
            source_player_id: statshubId,
            name: rawName,
            team_id: teamId,
            team_name: teamName
          });
        }

        const experimentalResult = {
          canonical_id: res.canonical_id,
          resolved_name: res.resolved_name || rawName,
          normalized_name: pn.normalized,
          statshub_original_id: statshubId,
          statshub_token: parsedId.token,
          statshub_slug_duplicate_detected: Boolean(res.statshub_slug_duplicate_detected),
          newly_registered_in_shadow: newlyRegisteredWithOfficialId,
          reep_id_candidate: reepCandidateId || res.reep_id,
          reep_bridges_count: reepCandidateBridges || res.reep_bridges_count,
          reep_shortlist_count: reepShortlistCount,
          single_token_name: pn.isSingleToken
        };

        let agreement = 'MATCH';
        let discrepancyCategory = null;
        let discrepancyReason = null;
        let potentialFalsePositiveInLegacy = false;

        if (res.resolution_status === RESOLUTION_STATUSES.REJECTED) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = 'PLAYER_CONFLICT_REJECTED';
          discrepancyReason = res.decision_reason;
          potentialFalsePositiveInLegacy = true;
        } else if (res.statshub_slug_duplicate_detected) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = 'STATSHUB_PLAYER_SLUG_DUPLICATE_CONSOLIDATED';
          discrepancyReason = `Duplicado de slug StatsHub consolidado por token '${parsedId.token}' preservando '${statshubId}'.`;
        } else if (res.resolution_status !== RESOLUTION_STATUSES.VERIFIED) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = `PLAYER_${res.resolution_status}_BLOCKED_FROM_MODELS`;
          discrepancyReason =
            `Flujo actual acepta '${rawName}' sin verificación de identidad; Fase B lo retiene como ${res.resolution_status} (${res.decision_reason}).`;
          potentialFalsePositiveInLegacy = !statshubId;
        } else if (pn.isSingleToken || reepShortlistCount > 1) {
          // Jugador verificado por ID oficial StatsHub, pero puente a Reep requiere revisión por homónimos/token único
          agreement = 'MATCH';
          discrepancyCategory = 'REEP_PLAYER_BRIDGE_HELD_FOR_REVIEW';
          discrepancyReason = pn.isSingleToken
            ? `Verificado por StatsHub ID '${statshubId}', pero nombre de token único ('${rawName}') no se auto-enlaza a Reep.`
            : `Verificado por StatsHub ID '${statshubId}', pero existen ${reepShortlistCount} homónimos en Reep que requieren DOB/nacionalidad.`;
        }

        return {
          experimentalResult,
          identityStatus: res.resolution_status,
          canFeedModels: res.can_feed_models,
          identityConfidence: res.identity_confidence,
          evidences: res.evidences,
          conflicts: res.conflicts,
          agreement,
          discrepancyCategory,
          discrepancyReason,
          potentialFalsePositiveInLegacy
        };
      }
    );
  }

  // =========================================================================
  // 4. OBSERVADOR DE PARTIDOS (vs matchId / fallback de nombres actual)
  // =========================================================================
  observeMatch(input) {
    const statshubId = input.matchId || input.source_match_id || null;
    const home = input.homeTeam || '';
    const away = input.awayTeam || '';
    const compInfo = parseLeagueAndCountry(input.competition || input.league, input.country);
    const kickoffUtc = input.kickoffUtc || input.kickoff_utc || null;
    const dedupeKey = statshubId || `${normalizeTeamName(home).coreName}_v_${normalizeTeamName(away).coreName}::${String(kickoffUtc || '').slice(0, 10)}`;

    return this._runFailOpen(
      'match',
      dedupeKey,
      statshubId,
      `${home} vs ${away} (${compInfo.cleanName}, ${String(kickoffUtc || '').slice(0, 10)})`,
      // Flujo productivo actual (CandidateNormalizer L53 fallback)
      () => ({
        legacy_match_id: statshubId || `${home}_vs_${away}`.toLowerCase().replace(/\s+/g, '_'),
        used_fragile_name_fallback: !statshubId
      }),
      // Resolver experimental Fase B
      (prod) => {
        let res = this.matchResolver.resolve({
          source: 'statshub',
          source_match_id: statshubId,
          home_team_name: home,
          away_team_name: away,
          competition_name: compInfo.cleanName,
          competition_type: input.competition_type || 'official',
          season: input.season || '2026/27',
          kickoff_utc: kickoffUtc,
          status: input.status || 'scheduled'
        });

        let newlyRegistered = false;
        // Si es un partido nuevo legítimo con matchId oficial + equipos + competición + temporada + kickoff_utc, registrarlo en Shadow
        if (statshubId && home && away && compInfo.cleanName && kickoffUtc && res.resolution_status === RESOLUTION_STATUSES.UNRESOLVED) {
          newlyRegistered = true;
          this.registry.registerMatch({
            source: 'statshub',
            source_match_id: statshubId,
            home_team_name: home,
            away_team_name: away,
            competition_name: compInfo.cleanName,
            competition_type: input.competition_type || 'official',
            season: input.season || '2026/27',
            kickoff_utc: kickoffUtc,
            status: input.status || 'scheduled',
            resolution_status: RESOLUTION_STATUSES.VERIFIED,
            identity_confidence: 0.95
          });
          res = this.matchResolver.resolve({
            source: 'statshub',
            source_match_id: statshubId,
            home_team_name: home,
            away_team_name: away,
            competition_name: compInfo.cleanName,
            season: input.season || '2026/27',
            kickoff_utc: kickoffUtc
          });
        }

        const experimentalResult = {
          canonical_id: res.canonical_id,
          statshub_original_id: statshubId,
          match_relation: res.match_relation,
          kickoff_utc: kickoffUtc,
          season: input.season || '2026/27',
          newly_registered_in_shadow: newlyRegistered
        };

        let agreement = 'MATCH';
        let discrepancyCategory = null;
        let discrepancyReason = null;
        let potentialFalsePositiveInLegacy = false;

        if (prod.used_fragile_name_fallback && res.resolution_status !== RESOLUTION_STATUSES.VERIFIED) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = 'LEGACY_MATCH_NAME_ONLY_FALLBACK';
          discrepancyReason =
            `CandidateNormalizer generó matchId sintético sin fecha/competición/temporada ('${prod.legacy_match_id}'); ` +
            `Fase B bloquea resolución sin contexto completo (${res.decision_reason}).`;
          potentialFalsePositiveInLegacy = true;
        } else if (res.resolution_status !== RESOLUTION_STATUSES.VERIFIED) {
          agreement = 'DISCREPANCY';
          discrepancyCategory = `MATCH_${res.resolution_status}`;
          discrepancyReason = res.decision_reason;
        }

        return {
          experimentalResult,
          identityStatus: res.resolution_status,
          canFeedModels: res.can_feed_models,
          identityConfidence: res.identity_confidence,
          evidences: res.evidences,
          conflicts: res.conflicts,
          agreement,
          discrepancyCategory,
          discrepancyReason,
          potentialFalsePositiveInLegacy
        };
      }
    );
  }

  // =========================================================================
  // 5. OBSERVADOR DE CANDIDATO (detecta colisiones reales de CandidateNormalizer)
  // =========================================================================
  observeCandidateNormalization(rawCandidate) {
    // Clonar para garantizar 0 mutaciones al objeto productivo
    const rawClone = JSON.parse(JSON.stringify(rawCandidate));
    const dateKey = String(rawClone.date || rawClone.kickoffUtc || '').slice(0, 10);
    const statshubEntityId = rawClone.playerId || rawClone.teamId || null;
    const market = rawClone.statType || rawClone.market || '';
    const line = String(rawClone.line ?? '');
    const dedupeKey = `${dateKey}::${rawClone.matchId || rawClone.match}::${statshubEntityId || rawClone.playerName || rawClone.teamName}::${market}::${line}::${rawClone.oddsType || ''}`;

    return this._runFailOpen(
      'candidate_id',
      dedupeKey,
      statshubEntityId,
      `${rawClone.playerName || rawClone.teamName} · ${market} ${rawClone.oddsType || ''} ${line} (${rawClone.match || rawClone.matchId})`,
      // Flujo productivo actual (read-only)
      () => {
        const normalized = candidateNormalizer.normalize({
          ...rawClone,
          odds: rawClone.odds ?? rawClone.bestOdds ?? 1.5,
          date: dateKey
        });
        return {
          legacy_canonical_id: normalized ? normalized.candidateId : null,
          legacy_market_label: normalized ? normalized.market : null
        };
      },
      // Generador SHA-256 Fase B (sin truncamientos)
      (prod) => {
        const phaseBId = generateCollisionFreeCandidateId({
          dateUtc: dateKey,
          canonicalMatchId: rawClone.matchId || rawClone.match,
          canonicalEntityId: statshubEntityId || rawClone.playerName || rawClone.teamName,
          canonicalMarket: market,
          line: `${rawClone.oddsType || ''} ${line}`.trim(),
          selection: `${rawClone.playerName || rawClone.teamName} ${rawClone.oddsType || ''} ${line}`.trim()
        });

        const prevLegacy = prod.legacy_canonical_id ? this._legacyCandIdMap.get(prod.legacy_canonical_id) : null;
        const legacyCollided = Boolean(prevLegacy && prevLegacy.dedupeKey !== dedupeKey);
        if (prod.legacy_canonical_id && !prevLegacy) {
          this._legacyCandIdMap.set(prod.legacy_canonical_id, { dedupeKey, label: `${rawClone.playerName || rawClone.teamName} · ${market} ${line}` });
        }

        const prevPhaseB = this._phaseBCandIdMap.get(phaseBId);
        const phaseBCollided = Boolean(prevPhaseB && prevPhaseB.dedupeKey !== dedupeKey);
        if (!prevPhaseB) {
          this._phaseBCandIdMap.set(phaseBId, { dedupeKey });
        }

        const agreement = legacyCollided ? 'DISCREPANCY' : 'MATCH';
        return {
          experimentalResult: {
            phase_b_candidate_id: phaseBId,
            legacy_truncated_collision_detected: legacyCollided,
            collided_with: legacyCollided ? prevLegacy.label : null,
            phase_b_collision_detected: phaseBCollided
          },
          identityStatus: RESOLUTION_STATUSES.VERIFIED,
          canFeedModels: !phaseBCollided,
          identityConfidence: 0.99,
          evidences: [{ code: 'EXACT_VERIFIED_EXTERNAL_ID', detail: `SHA-256 candidato=${phaseBId}` }],
          conflicts: legacyCollided ? [{ code: 'LEGACY_TRUNCATED_ID_COLLISION', hard: false, detail: `Colisión en legado '${prod.legacy_canonical_id}' con '${prevLegacy.label}'` }] : [],
          agreement,
          discrepancyCategory: legacyCollided ? 'LEGACY_CANDIDATE_ID_COLLISION' : null,
          discrepancyReason: legacyCollided
            ? `CandidateNormalizer truncado generó el mismo ID '${prod.legacy_canonical_id}' para dos mercados/entidades distintas ('${prevLegacy.label}' vs '${rawClone.playerName || rawClone.teamName} · ${market} ${line}'); Fase B los separó con SHA-256.`
            : null,
          potentialFalsePositiveInLegacy: legacyCollided
        };
      }
    );
  }

  // =========================================================================
  // 6. OBSERVADOR DE MATCHING DE BAJAS (vs MatchIntelligenceAnalyst .includes())
  // =========================================================================
  observeInjuryRosterMatch(targetPlayer, injuredItem) {
    const dedupeKey = `${targetPlayer.playerId || targetPlayer.name}::vs::${injuredItem.playerId || injuredItem.player || injuredItem.name}`;
    return this._runFailOpen(
      'injury_match',
      dedupeKey,
      targetPlayer.playerId || null,
      `Target='${targetPlayer.name}' vs Absence='${injuredItem.player || injuredItem.name}'`,
      // Lógica actual exacta de matchIntelligenceAnalyst.js L196
      () => {
        const tNorm = normalizePersonName(targetPlayer.name || '').rawNormalized;
        const eNorm = normalizePersonName(injuredItem.player || injuredItem.name || '').rawNormalized;
        const legacyMatched = Boolean(tNorm && eNorm && (eNorm.includes(tNorm) || tNorm.includes(eNorm)));
        return {
          legacy_matched_absence: legacyMatched,
          legacy_would_veto: legacyMatched
        };
      },
      // Reemplazo seguro Fase B
      (prod) => {
        const safe = this.playerResolver.matchPlayerAgainstRosterItem(
          { name: targetPlayer.name, playerId: targetPlayer.playerId, teamId: targetPlayer.teamId },
          { name: injuredItem.player || injuredItem.name, playerId: injuredItem.playerId, teamId: injuredItem.teamId }
        );
        const agreement = prod.legacy_matched_absence === safe.matched ? 'MATCH' : 'DISCREPANCY';
        let discrepancyCategory = null;
        let discrepancyReason = null;
        let potentialFalsePositiveInLegacy = false;

        if (prod.legacy_matched_absence && !safe.matched) {
          discrepancyCategory = 'LEGACY_LUCIA_FALSE_VETO_PREVENTED';
          discrepancyReason = `Lucía (.includes()) habría vetado a '${targetPlayer.name}' por la baja de '${injuredItem.player || injuredItem.name}'; Fase B lo bloqueó (${safe.reason}).`;
          potentialFalsePositiveInLegacy = true;
        } else if (!prod.legacy_matched_absence && safe.matched) {
          discrepancyCategory = 'LEGACY_LUCIA_FALSE_NEGATIVE_CAUGHT';
          discrepancyReason = `Lucía (.includes()) omitió la baja real de '${injuredItem.player || injuredItem.name}' para '${targetPlayer.name}'; Fase B la detectó (${safe.reason}).`;
        }

        return {
          experimentalResult: safe,
          identityStatus: safe.status,
          canFeedModels: safe.status === RESOLUTION_STATUSES.VERIFIED,
          identityConfidence: safe.status === RESOLUTION_STATUSES.VERIFIED ? 0.95 : (safe.status === RESOLUTION_STATUSES.AMBIGUOUS ? 0.50 : 0.15),
          evidences: [{ code: safe.matched ? 'EXACT_VERIFIED_EXTERNAL_ID' : 'EXACT_NAME_MATCH', detail: safe.reason }],
          conflicts: discrepancyCategory ? [{ code: discrepancyCategory, hard: false, detail: discrepancyReason }] : [],
          agreement,
          discrepancyCategory,
          discrepancyReason,
          potentialFalsePositiveInLegacy
        };
      }
    );
  }

  /**
   * Genera resumen estructurado de todas las observaciones registradas en el run.
   */
  buildSummaryReport(extraMeta = {}) {
    const records = [...this.observations.values()];
    const byType = {};
    const statusCounts = {
      VERIFIED: 0, PROBABLE: 0, AMBIGUOUS: 0, UNRESOLVED: 0, REJECTED: 0, SHADOW_ERROR: 0
    };
    const discrepanciesByCategory = {};

    let matchesCount = 0;
    let discrepanciesCount = 0;
    let shadowErrorsCount = 0;
    let legacyPotentialFalsePositives = 0;
    let totalProdMs = 0;
    let totalShadowMs = 0;

    for (const r of records) {
      if (!byType[r.entity_type]) {
        byType[r.entity_type] = {
          total: 0, matches: 0, discrepancies: 0, shadowErrors: 0,
          VERIFIED: 0, PROBABLE: 0, AMBIGUOUS: 0, UNRESOLVED: 0, REJECTED: 0,
          legacyPotentialFalsePositives: 0, withStatsHubId: 0, withReepCandidate: 0
        };
      }
      const bucket = byType[r.entity_type];
      bucket.total++;
      if (r.statshub_original_id) bucket.withStatsHubId++;
      if (r.experimental_resolver_result?.reep_id || r.experimental_resolver_result?.reep_id_candidate) {
        bucket.withReepCandidate++;
      }

      if (statusCounts[r.identity_status] !== undefined) statusCounts[r.identity_status]++;
      if (bucket[r.identity_status] !== undefined) bucket[r.identity_status]++;

      if (r.agreement === 'MATCH') { matchesCount++; bucket.matches++; }
      else if (r.agreement === 'DISCREPANCY') { discrepanciesCount++; bucket.discrepancies++; }
      else if (r.agreement === 'SHADOW_ERROR') { shadowErrorsCount++; bucket.shadowErrors++; }

      if (r.potential_false_positive_in_legacy) {
        legacyPotentialFalsePositives++;
        bucket.legacyPotentialFalsePositives++;
      }

      if (r.discrepancy_category) {
        discrepanciesByCategory[r.discrepancy_category] = (discrepanciesByCategory[r.discrepancy_category] || 0) + 1;
      }

      totalProdMs += r.latency_ms?.productive_ms || 0;
      totalShadowMs += r.latency_ms?.shadow_ms || 0;
    }

    const n = records.length || 1;
    const coverageByEntityType = {};
    for (const [t, b] of Object.entries(byType)) {
      coverageByEntityType[t] = {
        total: b.total,
        verifiedCount: b.VERIFIED,
        verifiedPct: Number(((b.VERIFIED / b.total) * 100).toFixed(2)),
        statshubIdPct: Number(((b.withStatsHubId / b.total) * 100).toFixed(2)),
        reepCandidatePct: Number(((b.withReepCandidate / b.total) * 100).toFixed(2)),
        discrepancies: b.discrepancies,
        legacyPotentialFalsePositives: b.legacyPotentialFalsePositives
      };
    }

    return {
      phase: 'IDENTITY SHADOW INTEGRATION',
      mode: 'SHADOW_PARALLEL_READ_ONLY',
      run_id: this.runId,
      generated_at_utc: new Date().toISOString(),
      production_modified: false,
      ...extraMeta,
      totals: {
        entities_processed: records.length,
        agreements_between_resolvers: matchesCount,
        discrepancies_found: discrepanciesCount,
        shadow_runtime_errors: shadowErrorsCount,
        potential_false_positives_in_legacy: legacyPotentialFalsePositives,
        status_breakdown: statusCounts
      },
      latency_summary: {
        total_productive_ms: Number(totalProdMs.toFixed(3)),
        total_shadow_ms: Number(totalShadowMs.toFixed(3)),
        mean_productive_ms: Number((totalProdMs / n).toFixed(4)),
        mean_shadow_overhead_ms: Number((totalShadowMs / n).toFixed(4))
      },
      discrepancies_by_category: discrepanciesByCategory,
      coverage_by_entity_type: coverageByEntityType,
      discrepancy_samples: records.filter(r => r.agreement !== 'MATCH')
    };
  }

  /**
   * Guarda el log Shadow en su almacenamiento independiente (sin tocar el ledger).
   * Evita duplicados por (run_id, entity_type, dedupe_key).
   */
  persistShadowLog(customPath = null) {
    const targetPath = customPath || this.logPath;
    const records = [...this.observations.values()];
    const payload = {
      schema_version: '1.0.0-shadow',
      storage_isolation: 'INDEPENDENT_SHADOW_STORE_NO_LEDGER_MUTATION',
      run_id: this.runId,
      updated_at_utc: new Date().toISOString(),
      record_count: records.length,
      records
    };
    fs.writeFileSync(targetPath, JSON.stringify(payload, null, 2), 'utf8');
    return { path: targetPath, recordCount: records.length };
  }
}

module.exports = {
  IdentityShadowAdapter,
  DEFAULT_SHADOW_LOG_PATH,
  parseLeagueAndCountry
};
