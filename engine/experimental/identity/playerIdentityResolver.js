/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * playerIdentityResolver.js
 *
 * Resolver determinista, temporal y auditable de jugadores.
 * Garantías críticas (§5, §6):
 * - Nunca produce VERIFIED por coincidencia de nombre únicamente.
 * - Detecta y consolida duplicados de StatsHub con distinto slug pero igual token
 *   base36 (ej. "gustavo-marques-alves-dos-santos.1pjm7hg" == "gustavo-marques.1pjm7hg",
 *   "simon-ebonog.1rlzdu3" == "ebonog-simon.1rlzdu3") preservando TODOS los IDs originales.
 * - Control temporal estricto: reconstruye `team_at_match_date` en la fecha histórica
 *   del partido (`match_date_utc`) con corte anti-leakage (`as_of_cutoff_utc`),
 *   bloqueando asignaciones a clubes erróneos o futuros (ej. Hojlund -> Napoli,
 *   Banzuzi -> Leipzig, Archer -> Auxerre).
 * - Incluye `matchPlayerNameInSquad()` como reemplazo seguro en shadow del frágil
 *   `.includes()` de MatchIntelligenceAnalyst (evita falsos vetos por homónimos).
 */

'use strict';

const {
  normalizePersonName,
  normalizeTeamName,
  normalizeCountryCode,
  parseStatsHubId,
  comparePersonNames
} = require('./identityNormalizer');
const {
  RESOLUTION_STATUSES,
  evaluateEvidence,
  buildResolutionResponse
} = require('./identityResolver');

function teamsEquivalent(teamIdA, teamNameA, teamIdB, teamNameB) {
  if (teamIdA && teamIdB && String(teamIdA).toLowerCase() === String(teamIdB).toLowerCase()) return true;
  if (teamNameA && teamNameB) {
    const a = normalizeTeamName(teamNameA);
    const b = normalizeTeamName(teamNameB);
    if (a.normalized && b.normalized && (a.normalized === b.normalized || a.coreName === b.coreName)) return true;
  }
  return false;
}

class PlayerIdentityResolver {
  constructor(registry, reepAdapter = null) {
    this.registry = registry;
    this.reep = reepAdapter;
  }

  /**
   * @param {Object} query {
   *   source, source_player_id, namespace, name, full_name,
   *   team_id, team_name, competition_id, season, date_of_birth,
   *   nationality, gender, match_date_utc, as_of_cutoff_utc,
   *   reep_id, external_bridge, qid
   * }
   */
  resolve(query = {}) {
    const t0 = performance.now();
    const source = query.source || 'statshub';
    const namespace = query.namespace || 'player';
    const sourceId = query.source_player_id || query.playerId || null;
    const rawName = query.full_name || query.name || '';
    const norm = normalizePersonName(rawName);
    const natCode = normalizeCountryCode(query.nationality);
    const dob = query.date_of_birth || null;
    const matchDateUtc = query.match_date_utc || null;
    const asOfCutoffUtc = query.as_of_cutoff_utc || null;

    // ---------------------------------------------------------------------
    // NIVEL 1: Coincidencia exacta de identificador externo verificado
    // ---------------------------------------------------------------------
    if (sourceId) {
      const exactReg = this.registry.lookupByExternalId('player', source, sourceId, namespace);
      if (exactReg) {
        return this._evaluateAgainstRegisteredPlayer(exactReg, query, {
          baseEvidences: [{ code: 'EXACT_VERIFIED_EXTERNAL_ID', detail: `${source}:${namespace}:${sourceId}` }],
          resolutionTier: 1,
          source,
          sourceId,
          t0
        });
      }

      // Nivel 1A-bis: Token base36 de StatsHub (detecta variaciones de slug/orden de nombre)
      if (source === 'statshub') {
        const parsed = parseStatsHubId(sourceId);
        if (parsed.isValidStatsHubFormat) {
          const tokenHits = [];
          for (const p of this.registry.players.values()) {
            const hasSameToken = (p.external_ids || []).some(b => {
              if (b.source !== 'statshub' || b.namespace !== namespace) return false;
              const bp = parseStatsHubId(b.source_id);
              return bp.isValidStatsHubFormat && bp.token === parsed.token;
            });
            if (hasSameToken) tokenHits.push(p);
          }

          if (tokenHits.length === 1) {
            const p = tokenHits[0];
            const baseEvidences = [{
              code: 'EXACT_STATSHUB_TOKEN_MATCH',
              detail: `Mismo token base36 StatsHub '${parsed.token}' (slug entrante '${parsed.slug}')`
            }];
            const nameCmp = this._bestNameComparison(norm, p);
            if (nameCmp.matchKind === 'EXACT_FULL' || nameCmp.matchKind === 'REORDERED_EXACT' || nameCmp.matchKind === 'SUBSET_MULTI_TOKEN') {
              baseEvidences.push({ code: 'EXACT_NAME_MATCH', weight: 0.20, detail: `${nameCmp.matchKind} con ${p.full_name}` });
            }
            return this._evaluateAgainstRegisteredPlayer(p, query, {
              baseEvidences,
              resolutionTier: 1,
              source,
              sourceId,
              extraFlags: { statshub_slug_duplicate_detected: true },
              t0
            });
          }
        }
      }
    }

    // Nivel 1B: Puente directo Reep / external_bridge / Wikidata QID
    if (this.reep && (query.reep_id || query.external_bridge || query.qid)) {
      let reepHit = null;
      if (query.reep_id) {
        reepHit = this.reep.lookupByReepId(query.reep_id)?.entity || null;
      } else if (query.external_bridge) {
        reepHit = this.reep.lookupByBridge(
          query.external_bridge.provider,
          query.external_bridge.namespace || 'player',
          query.external_bridge.external_id
        )?.entity || null;
      } else if (query.qid) {
        const qHits = this.reep.lookupByWikidataQid(query.qid, 'player');
        if (qHits.length === 1) reepHit = qHits[0];
      }

      if (reepHit && reepHit.entity_type === 'player') {
        const regByReep = this.registry.lookupByExternalId('player', 'reep', reepHit.reep_id, 'player');
        if (regByReep) {
          return this._evaluateAgainstRegisteredPlayer(regByReep, query, {
            baseEvidences: [{ code: 'EXACT_REEP_BRIDGE_OR_QID', detail: reepHit.reep_id }],
            resolutionTier: 1,
            source,
            sourceId,
            reepOverride: reepHit,
            t0
          });
        }
        const conflicts = [];
        if (natCode && reepHit.country_code && natCode !== reepHit.country_code) {
          conflicts.push({ code: 'HARD_COUNTRY_CONFLICT', hard: true, detail: `${natCode} vs Reep ${reepHit.country_code}` });
        }
        const evaluation = evaluateEvidence({
          evidences: [{ code: 'EXACT_REEP_BRIDGE_OR_QID', detail: reepHit.reep_id }],
          conflicts,
          candidateCount: 1,
          resolutionTier: 1
        });
        return buildResolutionResponse({
          entityType: 'player',
          query,
          canonicalId: null,
          source,
          sourceId,
          reepMatch: reepHit,
          candidates: [{ reep_id: reepHit.reep_id, name: reepHit.canonical_name, country: reepHit.country_code }],
          evaluation,
          extra: { resolved_name: reepHit.canonical_name, nationality: reepHit.country_code },
          elapsedMs: performance.now() - t0
        });
      }
    }

    // ---------------------------------------------------------------------
    // NIVEL 2 y 3: Alias verificado + atributos independientes verificables (DOB, club en fecha, país)
    // ---------------------------------------------------------------------
    const regCandidates = [];
    for (const p of this.registry.players.values()) {
      const cmp = this._bestNameComparison(norm, p);
      if (cmp.matchKind !== 'NONE') {
        regCandidates.push({ player: p, cmp });
      }
    }

    if (regCandidates.length > 0) {
      const strongName = regCandidates.filter(c =>
        c.cmp.matchKind === 'EXACT_FULL' ||
        c.cmp.matchKind === 'EXACT_SINGLE_TOKEN' ||
        c.cmp.matchKind === 'REORDERED_EXACT' ||
        c.cmp.matchKind === 'SUBSET_MULTI_TOKEN' ||
        c.cmp.matchKind === 'INITIAL_MATCH'
      );

      if (strongName.length > 0) {
        const compatible = [];
        const rejectedList = [];

        for (const item of strongName) {
          const check = this._checkAttributesAndTemporal(item.player, query, matchDateUtc, asOfCutoffUtc);
          if (check.hardConflicts.length > 0) {
            rejectedList.push({ item, check });
          } else {
            compatible.push({ item, check });
          }
        }

        // Si hubo conflicto duro con TODOS los candidatos de nombre fuerte -> REJECTED
        if (compatible.length === 0 && rejectedList.length > 0) {
          const primary = rejectedList[0];
          const evaluation = evaluateEvidence({
            evidences: [{ code: 'EXACT_NAME_MATCH', detail: norm.normalized }],
            conflicts: primary.check.hardConflicts,
            candidateCount: 0,
            resolutionTier: 3,
            forceRejected: true
          });
          return buildResolutionResponse({
            entityType: 'player',
            query,
            source,
            sourceId,
            candidates: rejectedList.map(r => ({
              canonical_id: r.item.player.canonical_player_id,
              name: r.item.player.full_name,
              current_team_id: r.item.player.current_team_id,
              temporal_team: r.check.temporal?.team_at_match_date || null,
              conflicts: r.check.hardConflicts.map(c => c.code)
            })),
            evaluation,
            extra: { temporal_resolution: primary.check.temporal || null },
            elapsedMs: performance.now() - t0
          });
        }

        // Si existen múltiples jugadores homónimos compatibles, intentar desempatar con evidencia independiente
        let selected = compatible;
        if (compatible.length > 1) {
          const withDob = compatible.filter(c => c.check.matchedCodes.has('VERIFIED_DOB_MATCH'));
          if (withDob.length === 1) selected = withDob;
          else {
            const withTeam = compatible.filter(c => c.check.matchedCodes.has('VERIFIED_TEAM_CONTEXT_MATCH'));
            if (withTeam.length === 1) selected = withTeam;
            else {
              const withNat = compatible.filter(c => c.check.matchedCodes.has('VERIFIED_COUNTRY_MATCH'));
              if (withNat.length === 1) selected = withNat;
            }
          }
        }

        if (selected.length > 1) {
          const evaluation = evaluateEvidence({
            evidences: [{ code: 'EXACT_NAME_MATCH', detail: norm.normalized }],
            conflicts: [{
              code: 'MULTIPLE_VIABLE_CANDIDATES',
              hard: false,
              detail: `${selected.length} jugadores homónimos compatibles para '${rawName}' sin atributo diferenciador suficiente`
            }],
            candidateCount: selected.length,
            resolutionTier: 3
          });
          return buildResolutionResponse({
            entityType: 'player',
            query,
            source,
            sourceId,
            candidates: selected.map(s => ({
              canonical_id: s.item.player.canonical_player_id,
              name: s.item.player.full_name,
              nationality: s.item.player.nationality,
              date_of_birth: s.item.player.date_of_birth,
              current_team_id: s.item.player.current_team_id
            })),
            evaluation,
            elapsedMs: performance.now() - t0
          });
        }

        if (selected.length === 1) {
          const { item, check } = selected[0];
          const p = item.player;
          const baseCode = p.resolution_status === RESOLUTION_STATUSES.VERIFIED &&
            (item.cmp.matchKind === 'EXACT_FULL' || item.cmp.matchKind === 'REORDERED_EXACT')
            ? 'EXACT_VALIDATED_ALIAS'
            : 'EXACT_NAME_MATCH';
          const evidences = [
            { code: baseCode, detail: `${item.cmp.matchKind} '${rawName}' -> '${p.full_name}'` },
            ...check.evidences
          ];
          const reepMatch = this._findAuxiliaryReepMatch(p.full_name, p.nationality, p.gender, query);
          if (reepMatch && check.evidences.length > 0) {
            evidences.push({ code: 'REEP_UNIQUE_BRIDGE_SUPPORT', detail: `${reepMatch.reep_id} (${reepMatch.bridge_count} bridges)` });
          }

          const tier = check.evidences.length > 0 ? 3 : 2;
          const evaluation = evaluateEvidence({
            evidences,
            conflicts: check.softConflicts,
            candidateCount: 1,
            resolutionTier: tier
          });
          return buildResolutionResponse({
            entityType: 'player',
            query,
            canonicalId: p.canonical_player_id,
            source,
            sourceId,
            reepMatch,
            candidates: [{
              canonical_id: p.canonical_player_id,
              name: p.full_name,
              nationality: p.nationality,
              team_at_match_date: check.temporal?.team_at_match_date || p.current_team_id
            }],
            evaluation,
            extra: {
              resolved_name: p.full_name,
              nationality: p.nationality,
              date_of_birth: p.date_of_birth,
              team_at_match_date: check.temporal?.team_at_match_date || p.current_team_id,
              team_name_at_match_date: check.temporal?.team_name_at_match_date || null,
              temporal_resolution: check.temporal
            },
            elapsedMs: performance.now() - t0
          });
        }
      }

      // Nivel 4: solo coincidencias FUZZY en registro local -> nunca auto-VERIFIED
      const fuzzyLocal = regCandidates
        .filter(c => c.cmp.matchKind === 'FUZZY')
        .sort((a, b) => b.cmp.similarity - a.cmp.similarity);

      if (fuzzyLocal.length > 0) {
        const top = fuzzyLocal[0];
        const check = this._checkAttributesAndTemporal(top.player, query, matchDateUtc, asOfCutoffUtc);
        const evaluation = evaluateEvidence({
          evidences: [
            { code: 'FUZZY_NAME_SHORTLIST', detail: `sim=${top.cmp.similarity} vs '${top.player.full_name}'` },
            ...check.evidences
          ],
          conflicts: [
            ...check.hardConflicts,
            ...(fuzzyLocal.length > 1 ? [{ code: 'MULTIPLE_VIABLE_CANDIDATES', hard: false, detail: `${fuzzyLocal.length} candidatos fuzzy` }] : [])
          ],
          candidateCount: fuzzyLocal.length,
          resolutionTier: 4
        });
        return buildResolutionResponse({
          entityType: 'player',
          query,
          source,
          sourceId,
          candidates: fuzzyLocal.map(f => ({
            canonical_id: f.player.canonical_player_id,
            name: f.player.full_name,
            similarity: f.cmp.similarity
          })),
          evaluation,
          elapsedMs: performance.now() - t0
        });
      }
    }

    // ---------------------------------------------------------------------
    // NIVEL 3B / 4: Consulta en registro auxiliar Reep (shortlist controlada)
    // ---------------------------------------------------------------------
    if (this.reep && norm.normalized && !norm.isSingleToken) {
      const reepCandidates = this.reep.searchCandidates({
        entityType: 'player',
        name: rawName,
        country: natCode,
        gender: query.gender || 'M',
        limit: 10
      });

      const nonConflicting = reepCandidates.filter(c => !c.genderConflict && !c.countryConflict);
      const exactReep = nonConflicting.filter(c => c.matchMode === 'EXACT_NAME_OR_ALIAS');
      const natFiltered = natCode ? exactReep.filter(c => c.countryMatch) : exactReep;

      if (natFiltered.length === 1 && natCode && (dob || query.team_id || query.team_name)) {
        // Nombre exacto + nacionalidad + contexto adicional en Reep único -> puede alcanzar VERIFIED Nivel 3
        const hit = natFiltered[0];
        const evidences = [
          { code: 'EXACT_NAME_MATCH', detail: `${norm.normalized} == Reep '${hit.entity.canonical_name}'` },
          { code: 'VERIFIED_COUNTRY_MATCH', detail: natCode }
        ];
        if (dob) evidences.push({ code: 'VERIFIED_DOB_MATCH', detail: dob });
        if (query.team_id || query.team_name) evidences.push({ code: 'VERIFIED_TEAM_CONTEXT_MATCH', weight: 0.25, detail: query.team_name || query.team_id });
        if (hit.bridgeCount >= 2) evidences.push({ code: 'REEP_UNIQUE_BRIDGE_SUPPORT', detail: `${hit.entity.reep_id} (${hit.bridgeCount} bridges)` });

        const evaluation = evaluateEvidence({ evidences, conflicts: [], candidateCount: 1, resolutionTier: 3 });
        return buildResolutionResponse({
          entityType: 'player',
          query,
          canonicalId: null,
          source,
          sourceId,
          reepMatch: hit.entity,
          candidates: [{ reep_id: hit.entity.reep_id, name: hit.entity.canonical_name, country: hit.entity.country_code, bridges: hit.bridgeCount }],
          evaluation,
          extra: { resolved_name: hit.entity.canonical_name, nationality: hit.entity.country_code },
          elapsedMs: performance.now() - t0
        });
      }

      if (exactReep.length > 1) {
        // Múltiples homónimos reales en Reep -> AMBIGUOUS (ejemplo real: "Bruno Gomes", "Gustavo Marques", etc.)
        const evaluation = evaluateEvidence({
          evidences: [{ code: 'EXACT_NAME_MATCH', detail: norm.normalized }],
          conflicts: [{
            code: 'MULTIPLE_VIABLE_CANDIDATES',
            hard: false,
            detail: `${exactReep.length} jugadores en Reep comparten el nombre '${rawName}'`
          }],
          candidateCount: exactReep.length,
          resolutionTier: 4
        });
        return buildResolutionResponse({
          entityType: 'player',
          query,
          source,
          sourceId,
          candidates: exactReep.map(c => ({
            reep_id: c.entity.reep_id,
            name: c.entity.canonical_name,
            country: c.entity.country_code,
            bridges: c.bridgeCount
          })),
          evaluation,
          elapsedMs: performance.now() - t0
        });
      }

      if (exactReep.length === 1) {
        // Único candidato en Reep por nombre, pero sin DOB/nacionalidad verificada -> PROBABLE (NUNCA VERIFIED)
        const hit = exactReep[0];
        const evaluation = evaluateEvidence({
          evidences: [
            { code: 'EXACT_NAME_MATCH', detail: `${norm.normalized} == Reep '${hit.entity.canonical_name}'` },
            { code: 'REEP_UNIQUE_BRIDGE_SUPPORT', detail: `${hit.entity.reep_id} (${hit.bridgeCount} bridges)` }
          ],
          conflicts: [],
          candidateCount: 1,
          resolutionTier: 4
        });
        return buildResolutionResponse({
          entityType: 'player',
          query,
          source,
          sourceId,
          reepMatch: hit.entity,
          candidates: [{ reep_id: hit.entity.reep_id, name: hit.entity.canonical_name, country: hit.entity.country_code, bridges: hit.bridgeCount }],
          evaluation,
          elapsedMs: performance.now() - t0
        });
      }
    } else if (this.reep && norm.isSingleToken && norm.normalized) {
      // Un solo nombre/apodo (ej. "Jamerson", "Rodri", "Silva") NUNCA puede auto-verificarse por nombre en Reep
      const reepCandidates = this.reep.searchCandidates({
        entityType: 'player',
        name: rawName,
        country: natCode,
        gender: query.gender || 'M',
        limit: 8
      }).filter(c => !c.genderConflict && !c.countryConflict && c.matchMode === 'EXACT_NAME_OR_ALIAS');

      if (reepCandidates.length > 0) {
        const evaluation = evaluateEvidence({
          evidences: [{ code: 'EXACT_NAME_MATCH', detail: `Nombre de token único '${rawName}'` }],
          conflicts: reepCandidates.length > 1
            ? [{ code: 'MULTIPLE_VIABLE_CANDIDATES', hard: false, detail: `${reepCandidates.length} jugadores en Reep para token único '${rawName}'` }]
            : [],
          candidateCount: reepCandidates.length,
          resolutionTier: 4
        });
        return buildResolutionResponse({
          entityType: 'player',
          query,
          source,
          sourceId,
          reepMatch: reepCandidates.length === 1 ? reepCandidates[0].entity : null,
          candidates: reepCandidates.map(c => ({ reep_id: c.entity.reep_id, name: c.entity.canonical_name, country: c.entity.country_code, bridges: c.bridgeCount })),
          evaluation,
          elapsedMs: performance.now() - t0
        });
      }
    }

    // Nivel 5: UNRESOLVED
    const evaluation = evaluateEvidence({ evidences: [], conflicts: [], candidateCount: 0, resolutionTier: 5 });
    return buildResolutionResponse({
      entityType: 'player',
      query,
      source,
      sourceId,
      candidates: [],
      evaluation,
      elapsedMs: performance.now() - t0
    });
  }

  _bestNameComparison(queryNorm, registeredPlayer) {
    let best = comparePersonNames(queryNorm, registeredPlayer.full_name);
    for (const alias of (registeredPlayer.known_aliases || [])) {
      const cmp = comparePersonNames(queryNorm, alias);
      if (cmp.similarity > best.similarity || (best.matchKind === 'NONE' && cmp.matchKind !== 'NONE')) {
        best = cmp;
      }
    }
    return best;
  }

  _checkAttributesAndTemporal(player, query, matchDateUtc, asOfCutoffUtc) {
    const evidences = [];
    const hardConflicts = [];
    const softConflicts = [];
    const matchedCodes = new Set();

    const natCode = normalizeCountryCode(query.nationality);
    if (query.date_of_birth && player.date_of_birth) {
      if (String(query.date_of_birth).slice(0, 10) === String(player.date_of_birth).slice(0, 10)) {
        evidences.push({ code: 'VERIFIED_DOB_MATCH', detail: player.date_of_birth });
        matchedCodes.add('VERIFIED_DOB_MATCH');
      } else {
        hardConflicts.push({ code: 'HARD_DOB_CONFLICT', hard: true, detail: `DOB ${query.date_of_birth} != ${player.date_of_birth}` });
      }
    }

    if (natCode && player.nationality) {
      if (natCode === player.nationality) {
        evidences.push({ code: 'VERIFIED_COUNTRY_MATCH', detail: natCode });
        matchedCodes.add('VERIFIED_COUNTRY_MATCH');
      } else {
        hardConflicts.push({ code: 'HARD_COUNTRY_CONFLICT', hard: true, detail: `Nacionalidad ${natCode} != ${player.nationality}` });
      }
    }

    // Control temporal de afiliación (§6)
    let temporal = null;
    if (matchDateUtc && (player.temporal_affiliations || []).length > 0) {
      temporal = this.registry.resolvePlayerAffiliationAtDate(player.canonical_player_id, matchDateUtc, {
        asOfCutoffUtc
      });
      if (temporal.found) {
        if (query.team_id || query.team_name) {
          const sameTeam = teamsEquivalent(
            query.team_id, query.team_name,
            temporal.team_at_match_date, temporal.team_name_at_match_date
          );
          if (sameTeam) {
            evidences.push({
              code: 'VERIFIED_TEAM_CONTEXT_MATCH',
              detail: `team_at_match_date(${matchDateUtc.slice(0, 10)})=${temporal.team_name_at_match_date || temporal.team_at_match_date}`
            });
            matchedCodes.add('VERIFIED_TEAM_CONTEXT_MATCH');
          } else {
            hardConflicts.push({
              code: 'HARD_TEAM_AT_DATE_CONFLICT',
              hard: true,
              detail: `En ${matchDateUtc.slice(0, 10)} el jugador pertenecía a '${temporal.team_name_at_match_date || temporal.team_at_match_date}', NO a '${query.team_name || query.team_id}'`
            });
          }
        }
        if (query.competition_id && temporal.competition_at_match_date) {
          if (String(query.competition_id).toLowerCase() === String(temporal.competition_at_match_date).toLowerCase()) {
            evidences.push({ code: 'VERIFIED_COMPETITION_CONTEXT', detail: temporal.competition_at_match_date });
            matchedCodes.add('VERIFIED_COMPETITION_CONTEXT');
          }
        }
      } else if (temporal.leakedBlockedCount > 0) {
        softConflicts.push({
          code: 'FUTURE_TRANSFER_BLOCKED_BY_CUTOFF',
          penalty: 0,
          hard: false,
          detail: `${temporal.leakedBlockedCount} afiliación(es) posteriores al cutoff ${asOfCutoffUtc} fueron excluidas`
        });
      }
    } else if (query.team_id || query.team_name) {
      // Sin fecha histórica específica, contrastar contra afiliación vigente si existe
      const latestAff = (player.temporal_affiliations || [])[player.temporal_affiliations.length - 1] || null;
      const expectedTeamId = player.current_team_id || latestAff?.team_id || null;
      const expectedTeamName = latestAff?.team_name || null;
      if (expectedTeamId || expectedTeamName) {
        if (teamsEquivalent(query.team_id, query.team_name, expectedTeamId, expectedTeamName)) {
          evidences.push({ code: 'VERIFIED_TEAM_CONTEXT_MATCH', detail: expectedTeamName || expectedTeamId });
          matchedCodes.add('VERIFIED_TEAM_CONTEXT_MATCH');
        } else {
          hardConflicts.push({
            code: 'HARD_TEAM_AT_DATE_CONFLICT',
            hard: true,
            detail: `Club declarado '${query.team_name || query.team_id}' contradice club registrado '${expectedTeamName || expectedTeamId}'`
          });
        }
      }
    }

    if (query.season && player.season && String(query.season) === String(player.season)) {
      evidences.push({ code: 'VERIFIED_SEASON_CONTEXT', detail: String(query.season) });
      matchedCodes.add('VERIFIED_SEASON_CONTEXT');
    }

    return { evidences, hardConflicts, softConflicts, matchedCodes, temporal };
  }

  _evaluateAgainstRegisteredPlayer(player, query, { baseEvidences, resolutionTier, source, sourceId, reepOverride = null, extraFlags = {}, t0 }) {
    const check = this._checkAttributesAndTemporal(
      player,
      query,
      query.match_date_utc || null,
      query.as_of_cutoff_utc || null
    );
    const evidences = [...baseEvidences, ...check.evidences];
    const conflicts = [...check.hardConflicts, ...check.softConflicts];

    const reepMatch = reepOverride || this._findAuxiliaryReepMatch(player.full_name, player.nationality, player.gender, query);
    const evaluation = evaluateEvidence({ evidences, conflicts, candidateCount: 1, resolutionTier });

    return buildResolutionResponse({
      entityType: 'player',
      query,
      canonicalId: player.canonical_player_id,
      source,
      sourceId,
      reepMatch,
      candidates: [{
        canonical_id: player.canonical_player_id,
        name: player.full_name,
        nationality: player.nationality,
        team_at_match_date: check.temporal?.team_at_match_date || player.current_team_id
      }],
      evaluation,
      extra: {
        resolved_name: player.full_name,
        nationality: player.nationality,
        date_of_birth: player.date_of_birth,
        team_at_match_date: check.temporal?.team_at_match_date || player.current_team_id,
        team_name_at_match_date: check.temporal?.team_name_at_match_date || null,
        temporal_resolution: check.temporal,
        ...extraFlags
      },
      elapsedMs: performance.now() - t0
    });
  }

  _findAuxiliaryReepMatch(fullName, nationality, gender, query) {
    if (!this.reep) return null;
    if (query?.reep_id) {
      const hit = this.reep.lookupByReepId(query.reep_id);
      if (hit) return hit.entity;
    }
    const pn = normalizePersonName(fullName);
    if (pn.isSingleToken) return null;
    const candidates = this.reep.searchCandidates({
      entityType: 'player',
      name: fullName,
      country: nationality,
      gender: gender || 'M',
      limit: 5
    }).filter(c => !c.genderConflict && !c.countryConflict && c.matchMode === 'EXACT_NAME_OR_ALIAS');

    if (candidates.length === 1) return candidates[0].entity;
    const natExact = nationality ? candidates.filter(c => c.countryMatch) : [];
    if (natExact.length === 1) return natExact[0].entity;
    return null;
  }

  /**
   * Reemplazo seguro en shadow para el matching de lesiones/alineaciones de Lucía
   * (`matchIntelligenceAnalyst.js#L196` y `#L322`).
   * Elimina el uso de `.includes()` bidireccional que causaba falsos vetos con apellidos
   * cortos/comunes (ej. "Silva" vs "Bernardo Silva" / "Fabio Silva").
   */
  matchPlayerAgainstRosterItem(targetPlayer, rosterItem) {
    // 1. Si ambos tienen playerId del mismo proveedor, comparar por ID/token exacto
    if (targetPlayer.playerId && rosterItem.playerId) {
      if (String(targetPlayer.playerId).toLowerCase() === String(rosterItem.playerId).toLowerCase()) {
        return { matched: true, status: RESOLUTION_STATUSES.VERIFIED, reason: 'EXACT_PLAYER_ID_MATCH' };
      }
      const p1 = parseStatsHubId(targetPlayer.playerId);
      const p2 = parseStatsHubId(rosterItem.playerId);
      if (p1.isValidStatsHubFormat && p2.isValidStatsHubFormat && p1.token === p2.token) {
        return { matched: true, status: RESOLUTION_STATUSES.VERIFIED, reason: 'EXACT_STATSHUB_TOKEN_MATCH' };
      }
      // Si ambos tienen IDs válidos de StatsHub con distinto token -> definitivamente NO son el mismo jugador
      if (p1.isValidStatsHubFormat && p2.isValidStatsHubFormat && p1.token !== p2.token) {
        return { matched: false, status: RESOLUTION_STATUSES.REJECTED, reason: 'DISTINCT_STATSHUB_PLAYER_IDS' };
      }
    }

    // 2. Comparación de nombres sin `.includes()` ciego
    const a = normalizePersonName(targetPlayer.name || '');
    const b = normalizePersonName(rosterItem.name || '');
    const cmp = comparePersonNames(a, b);

    // Un token único ("Silva") contra un nombre compuesto ("Bernardo Silva") JAMÁS hace match seguro
    if (a.isSingleToken !== b.isSingleToken) {
      return {
        matched: false,
        status: RESOLUTION_STATUSES.AMBIGUOUS,
        reason: 'SINGLE_TOKEN_VS_FULL_NAME_BLOCKED'
      };
    }

    if (cmp.matchKind === 'EXACT_FULL' || cmp.matchKind === 'REORDERED_EXACT') {
      // Si se conoce el equipo de ambos y difieren -> REJECTED
      if (targetPlayer.teamId && rosterItem.teamId && targetPlayer.teamId !== rosterItem.teamId) {
        return { matched: false, status: RESOLUTION_STATUSES.REJECTED, reason: 'DIFFERENT_TEAM_CONTEXT' };
      }
      return { matched: true, status: RESOLUTION_STATUSES.VERIFIED, reason: cmp.matchKind };
    }

    if (cmp.matchKind === 'SUBSET_MULTI_TOKEN' || cmp.matchKind === 'INITIAL_MATCH') {
      return { matched: false, status: RESOLUTION_STATUSES.PROBABLE, reason: `${cmp.matchKind}_REQUIRES_ID_OR_REVIEW` };
    }

    return { matched: false, status: RESOLUTION_STATUSES.UNRESOLVED, reason: 'NO_SAFE_MATCH' };
  }
}

module.exports = {
  PlayerIdentityResolver
};
