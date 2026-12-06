/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * teamIdentityResolver.js
 *
 * Resolver determinista y auditable de equipos deportivos.
 * Maneja alias verificados, nombres históricos vs actuales (ej. Steaua -> FCSB,
 * Internazionale -> Inter Milan), separación estricta de género (ej. AS Roma M vs F),
 * y evita colisiones por substring ("Inter" vs "Inter Miami", "Real" vs "Real Sociedad").
 */

'use strict';

const {
  normalizeTeamName,
  normalizeCountryCode,
  parseStatsHubId,
  levenshteinSimilarity,
  tokenJaccardSimilarity
} = require('./identityNormalizer');
const {
  evaluateEvidence,
  buildResolutionResponse
} = require('./identityResolver');

class TeamIdentityResolver {
  constructor(registry, reepAdapter = null) {
    this.registry = registry;
    this.reep = reepAdapter;
  }

  /**
   * @param {Object} query { source, source_team_id, namespace, name, country, competition, gender, season, reep_id, external_bridge, qid }
   */
  resolve(query = {}) {
    const t0 = performance.now();
    const source = query.source || 'statshub';
    const namespace = query.namespace || 'team';
    const sourceId = query.source_team_id || query.teamId || null;
    const norm = normalizeTeamName(query.name || query.official_name || '', query.gender);
    const countryCode = normalizeCountryCode(query.country);
    const expectedGender = norm.genderHint || (query.gender ? (String(query.gender).toUpperCase().startsWith('F') || String(query.gender).toLowerCase() === 'women' ? 'F' : 'M') : null);
    const compNorm = query.competition ? String(query.competition).toLowerCase().trim() : null;

    // ---------------------------------------------------------------------
    // NIVEL 1: Coincidencia exacta de identificador externo verificado
    // ---------------------------------------------------------------------
    if (sourceId) {
      const exactReg = this.registry.lookupByExternalId('team', source, sourceId, namespace);
      if (exactReg) {
        const conflicts = [];
        if (expectedGender && exactReg.gender && expectedGender !== exactReg.gender) {
          conflicts.push({
            code: 'HARD_GENDER_CONFLICT',
            hard: true,
            detail: `Query gender=${expectedGender} difiere de equipo verificado ${exactReg.official_name} (${exactReg.gender})`
          });
        }
        if (countryCode && exactReg.country && countryCode !== exactReg.country) {
          conflicts.push({
            code: 'HARD_COUNTRY_CONFLICT',
            hard: true,
            detail: `Query country=${countryCode} difiere de equipo verificado ${exactReg.official_name} (${exactReg.country})`
          });
        }

        const evidences = [{ code: 'EXACT_VERIFIED_EXTERNAL_ID', detail: `${source}:${namespace}:${sourceId}` }];
        if (countryCode && exactReg.country === countryCode) evidences.push({ code: 'VERIFIED_COUNTRY_MATCH', detail: countryCode });
        if (expectedGender && exactReg.gender === expectedGender) evidences.push({ code: 'VERIFIED_GENDER_MATCH', detail: expectedGender });

        const reepMatch = this._findAuxiliaryReepMatch(exactReg.official_name, exactReg.country, exactReg.gender, query);
        const evaluation = evaluateEvidence({ evidences, conflicts, candidateCount: 1, resolutionTier: 1 });
        return buildResolutionResponse({
          entityType: 'team',
          query,
          canonicalId: exactReg.canonical_team_id,
          source,
          sourceId,
          reepMatch,
          candidates: [{ canonical_id: exactReg.canonical_team_id, name: exactReg.official_name, country: exactReg.country, gender: exactReg.gender }],
          evaluation,
          extra: {
            resolved_name: exactReg.official_name,
            country: exactReg.country,
            gender: exactReg.gender,
            competition: exactReg.competition
          },
          elapsedMs: performance.now() - t0
        });
      }

      // Nivel 1A-bis: Token base36 de StatsHub (por si cambió el slug del club)
      if (source === 'statshub') {
        const parsed = parseStatsHubId(sourceId);
        if (parsed.isValidStatsHubFormat) {
          const tokenHits = [];
          for (const team of this.registry.teams.values()) {
            const hasSameToken = (team.external_ids || []).some(b => {
              if (b.source !== 'statshub' || b.namespace !== namespace) return false;
              const bp = parseStatsHubId(b.source_id);
              return bp.isValidStatsHubFormat && bp.token === parsed.token;
            });
            if (hasSameToken) tokenHits.push(team);
          }
          if (tokenHits.length === 1) {
            const team = tokenHits[0];
            const conflicts = [];
            if (expectedGender && team.gender && expectedGender !== team.gender) {
              conflicts.push({ code: 'HARD_GENDER_CONFLICT', hard: true, detail: `Gender mismatch en token ${parsed.token}` });
            }
            if (countryCode && team.country && countryCode !== team.country) {
              conflicts.push({ code: 'HARD_COUNTRY_CONFLICT', hard: true, detail: `Country mismatch en token ${parsed.token}` });
            }
            const evidences = [{ code: 'EXACT_STATSHUB_TOKEN_MATCH', detail: `token=${parsed.token}` }];
            if (norm.coreName && team.core_name && (norm.coreName === team.core_name || team.aliases.some(a => normalizeTeamName(a, team.gender).coreName === norm.coreName))) {
              evidences.push({ code: 'CORE_NAME_MATCH', detail: norm.coreName });
            }
            if (countryCode && team.country === countryCode) evidences.push({ code: 'VERIFIED_COUNTRY_MATCH', detail: countryCode });
            const reepMatch = this._findAuxiliaryReepMatch(team.official_name, team.country, team.gender, query);
            const evaluation = evaluateEvidence({ evidences, conflicts, candidateCount: 1, resolutionTier: 1 });
            return buildResolutionResponse({
              entityType: 'team',
              query,
              canonicalId: team.canonical_team_id,
              source,
              sourceId,
              reepMatch,
              candidates: [{ canonical_id: team.canonical_team_id, name: team.official_name, country: team.country }],
              evaluation,
              extra: { resolved_name: team.official_name, country: team.country, gender: team.gender, slug_variation_reconciled: true },
              elapsedMs: performance.now() - t0
            });
          }
        }
      }
    }

    // Nivel 1B: Puente externo directo Reep o QID
    if (this.reep && (query.reep_id || query.external_bridge || query.qid)) {
      let reepHit = null;
      if (query.reep_id) {
        reepHit = this.reep.lookupByReepId(query.reep_id)?.entity || null;
      } else if (query.external_bridge) {
        reepHit = this.reep.lookupByBridge(
          query.external_bridge.provider,
          query.external_bridge.namespace || 'team',
          query.external_bridge.external_id
        )?.entity || null;
      } else if (query.qid) {
        const qHits = this.reep.lookupByWikidataQid(query.qid, 'team');
        if (qHits.length === 1) reepHit = qHits[0];
      }
      if (reepHit && reepHit.entity_type === 'team') {
        const regByReep = this.registry.lookupByExternalId('team', 'reep', reepHit.reep_id, 'team');
        const conflicts = [];
        if (countryCode && reepHit.country_code && countryCode !== reepHit.country_code) {
          conflicts.push({ code: 'HARD_COUNTRY_CONFLICT', hard: true, detail: `${countryCode} vs Reep ${reepHit.country_code}` });
        }
        if (expectedGender && reepHit.gender_code && expectedGender !== reepHit.gender_code) {
          conflicts.push({ code: 'HARD_GENDER_CONFLICT', hard: true, detail: `${expectedGender} vs Reep ${reepHit.gender_code}` });
        }
        const evaluation = evaluateEvidence({
          evidences: [{ code: 'EXACT_REEP_BRIDGE_OR_QID', detail: reepHit.reep_id }],
          conflicts,
          candidateCount: 1,
          resolutionTier: 1
        });
        return buildResolutionResponse({
          entityType: 'team',
          query,
          canonicalId: regByReep?.canonical_team_id || null,
          source,
          sourceId,
          reepMatch: reepHit,
          candidates: [{ reep_id: reepHit.reep_id, name: reepHit.canonical_name, country: reepHit.country_code }],
          evaluation,
          extra: { resolved_name: regByReep?.official_name || reepHit.canonical_name, country: reepHit.country_code, gender: reepHit.gender_code },
          elapsedMs: performance.now() - t0
        });
      }
    }

    // ---------------------------------------------------------------------
    // NIVEL 2 y 3: Alias verificado / nombre histórico en registro + contexto independiente
    // ---------------------------------------------------------------------
    const aliasHitsMap = new Map();
    if (norm.normalized) {
      for (const t of this.registry.lookupByVerifiedAlias('team', norm.normalized)) {
        aliasHitsMap.set(t.canonical_team_id, { team: t, matchKind: 'EXACT_VALIDATED_ALIAS' });
      }
    }
    if (norm.coreName) {
      for (const t of this.registry.teams.values()) {
        if (aliasHitsMap.has(t.canonical_team_id)) continue;
        if (t.core_name === norm.coreName || (t.aliases || []).some(a => normalizeTeamName(a, t.gender).coreName === norm.coreName)) {
          aliasHitsMap.set(t.canonical_team_id, { team: t, matchKind: 'CORE_NAME_MATCH' });
        }
      }
    }

    const allRegCandidates = [...aliasHitsMap.values()];
    if (allRegCandidates.length > 0) {
      const compatible = [];
      const hardRejections = [];

      for (const item of allRegCandidates) {
        const t = item.team;
        if (expectedGender && t.gender && expectedGender !== t.gender) {
          hardRejections.push({ code: 'HARD_GENDER_CONFLICT', hard: true, detail: `Query (${expectedGender}) vs ${t.official_name} (${t.gender})` });
          continue;
        }
        if (countryCode && t.country && countryCode !== t.country) {
          hardRejections.push({ code: 'HARD_COUNTRY_CONFLICT', hard: true, detail: `Query (${countryCode}) vs ${t.official_name} (${t.country})` });
          continue;
        }
        if (norm.youthHint && !normalizeTeamName(t.official_name, t.gender).youthHint) {
          hardRejections.push({ code: 'HARD_COMPETITION_CONFLICT', hard: true, detail: `Categoría juvenil '${norm.youthHint}' no coincide con primer equipo ${t.official_name}` });
          continue;
        }
        compatible.push(item);
      }

      // Desempate por competición explícita si hay múltiples compatibles
      let narrowed = compatible;
      if (compatible.length > 1 && compNorm) {
        const byComp = compatible.filter(c => c.team.competition && c.team.competition.toLowerCase() === compNorm);
        if (byComp.length > 0) narrowed = byComp;
      }

      if (narrowed.length === 0 && hardRejections.length > 0) {
        const evaluation = evaluateEvidence({
          evidences: [{ code: 'EXACT_NAME_MATCH', detail: norm.normalized }],
          conflicts: hardRejections,
          candidateCount: 0,
          resolutionTier: 2,
          forceRejected: true
        });
        return buildResolutionResponse({
          entityType: 'team',
          query,
          source,
          sourceId,
          candidates: allRegCandidates.map(c => ({ canonical_id: c.team.canonical_team_id, name: c.team.official_name, country: c.team.country, gender: c.team.gender })),
          evaluation,
          elapsedMs: performance.now() - t0
        });
      }

      if (narrowed.length > 1) {
        const evaluation = evaluateEvidence({
          evidences: [{ code: 'EXACT_VALIDATED_ALIAS', detail: norm.normalized }],
          conflicts: [{ code: 'MULTIPLE_VIABLE_CANDIDATES', hard: false, detail: `${narrowed.length} equipos viables para '${norm.raw}'` }],
          candidateCount: narrowed.length,
          resolutionTier: 2
        });
        return buildResolutionResponse({
          entityType: 'team',
          query,
          source,
          sourceId,
          candidates: narrowed.map(c => ({ canonical_id: c.team.canonical_team_id, name: c.team.official_name, country: c.team.country, gender: c.team.gender })),
          evaluation,
          elapsedMs: performance.now() - t0
        });
      }

      if (narrowed.length === 1) {
        const { team, matchKind } = narrowed[0];
        const evidences = [{
          code: matchKind === 'EXACT_VALIDATED_ALIAS' ? 'EXACT_VALIDATED_ALIAS' : 'CORE_NAME_MATCH',
          detail: `${norm.raw} -> ${team.official_name}`
        }];
        let tier = matchKind === 'EXACT_VALIDATED_ALIAS' ? 2 : 3;

        if (countryCode && team.country === countryCode) {
          evidences.push({ code: 'VERIFIED_COUNTRY_MATCH', detail: countryCode });
          tier = 3;
        }
        if (compNorm && team.competition && team.competition.toLowerCase() === compNorm) {
          evidences.push({ code: 'VERIFIED_COMPETITION_CONTEXT', detail: team.competition });
          tier = 3;
        }
        if (expectedGender && team.gender === expectedGender) {
          evidences.push({ code: 'VERIFIED_GENDER_MATCH', detail: expectedGender });
        }
        if (query.season && team.season && String(query.season) === String(team.season)) {
          evidences.push({ code: 'VERIFIED_SEASON_CONTEXT', detail: String(query.season) });
        }

        const reepMatch = this._findAuxiliaryReepMatch(team.official_name, team.country, team.gender, query);
        if (reepMatch) {
          evidences.push({ code: 'REEP_UNIQUE_BRIDGE_SUPPORT', detail: `${reepMatch.reep_id} (${reepMatch.bridge_count} bridges)` });
        }

        const evaluation = evaluateEvidence({ evidences, conflicts: [], candidateCount: 1, resolutionTier: tier });
        return buildResolutionResponse({
          entityType: 'team',
          query,
          canonicalId: team.canonical_team_id,
          source,
          sourceId,
          reepMatch,
          candidates: [{ canonical_id: team.canonical_team_id, name: team.official_name, country: team.country, gender: team.gender }],
          evaluation,
          extra: {
            resolved_name: team.official_name,
            country: team.country,
            gender: team.gender,
            competition: team.competition,
            matched_historical_name: (team.historical_names || []).some(h => normalizeTeamName(h, team.gender).normalized === norm.normalized)
          },
          elapsedMs: performance.now() - t0
        });
      }
    }

    // ---------------------------------------------------------------------
    // NIVEL 3B / 4: Consulta al registro auxiliar Reep (nunca auto-VERIFIED por nombre solo)
    // ---------------------------------------------------------------------
    const reepCandidates = (this.reep && norm.normalized)
      ? this.reep.searchCandidates({
          entityType: 'team',
          name: norm.cleanedRaw,
          country: countryCode,
          gender: expectedGender || 'M',
          limit: 10
        })
      : [];

    const nonConflicting = reepCandidates.filter(c => !c.genderConflict && !c.countryConflict);
    const exactOrCore = nonConflicting.filter(c => c.matchMode === 'EXACT_NAME_OR_ALIAS' || c.matchMode === 'CORE_NAME_MATCH');
    const exactCountry = countryCode ? exactOrCore.filter(c => c.countryMatch) : exactOrCore;

    if (exactCountry.length === 1 && (countryCode || compNorm)) {
      const hit = exactCountry[0];
      const evidences = [{
        code: hit.matchMode === 'EXACT_NAME_OR_ALIAS' ? 'EXACT_NAME_MATCH' : 'CORE_NAME_MATCH',
        detail: `${norm.cleanedRaw} -> Reep '${hit.entity.canonical_name}'`
      }];
      if (countryCode && hit.countryMatch) evidences.push({ code: 'VERIFIED_COUNTRY_MATCH', detail: countryCode });
      if (compNorm) evidences.push({ code: 'VERIFIED_COMPETITION_CONTEXT', detail: query.competition });
      if (expectedGender && hit.entity.gender_code === expectedGender) evidences.push({ code: 'VERIFIED_GENDER_MATCH', detail: expectedGender });
      if (hit.bridgeCount >= 2) evidences.push({ code: 'REEP_UNIQUE_BRIDGE_SUPPORT', detail: `${hit.entity.reep_id} (${hit.bridgeCount} bridges)` });

      const evaluation = evaluateEvidence({ evidences, conflicts: [], candidateCount: 1, resolutionTier: 3 });
      return buildResolutionResponse({
        entityType: 'team',
        query,
        canonicalId: null,
        source,
        sourceId,
        reepMatch: hit.entity,
        candidates: exactCountry.map(c => ({ reep_id: c.entity.reep_id, name: c.entity.canonical_name, country: c.entity.country_code, bridges: c.bridgeCount })),
        evaluation,
        extra: { resolved_name: hit.entity.canonical_name, country: hit.entity.country_code, gender: hit.entity.gender_code },
        elapsedMs: performance.now() - t0
      });
    }

    if (exactOrCore.length > 1) {
      const evaluation = evaluateEvidence({
        evidences: [{ code: 'EXACT_NAME_MATCH', detail: norm.normalized }],
        conflicts: [{ code: 'MULTIPLE_VIABLE_CANDIDATES', hard: false, detail: `${exactOrCore.length} equipos en Reep para '${norm.cleanedRaw}'` }],
        candidateCount: exactOrCore.length,
        resolutionTier: 4
      });
      return buildResolutionResponse({
        entityType: 'team',
        query,
        source,
        sourceId,
        candidates: exactOrCore.map(c => ({ reep_id: c.entity.reep_id, name: c.entity.canonical_name, country: c.entity.country_code, gender: c.entity.gender_code, bridges: c.bridgeCount })),
        evaluation,
        elapsedMs: performance.now() - t0
      });
    }

    if (exactOrCore.length === 1) {
      // Único en Reep pero sin atributo independiente (país/competición) -> PROBABLE, nunca VERIFIED
      const hit = exactOrCore[0];
      const evaluation = evaluateEvidence({
        evidences: [
          { code: hit.matchMode === 'EXACT_NAME_OR_ALIAS' ? 'EXACT_NAME_MATCH' : 'CORE_NAME_MATCH', detail: hit.entity.canonical_name },
          { code: 'REEP_UNIQUE_BRIDGE_SUPPORT', detail: `${hit.entity.reep_id} (${hit.bridgeCount} bridges)` }
        ],
        conflicts: [],
        candidateCount: 1,
        resolutionTier: 4
      });
      return buildResolutionResponse({
        entityType: 'team',
        query,
        source,
        sourceId,
        reepMatch: hit.entity,
        candidates: [{ reep_id: hit.entity.reep_id, name: hit.entity.canonical_name, country: hit.entity.country_code, bridges: hit.bridgeCount }],
        evaluation,
        elapsedMs: performance.now() - t0
      });
    }

    // Nivel 4: fuzzy shortlist contra registro local
    const fuzzyLocal = [];
    for (const t of this.registry.teams.values()) {
      if (expectedGender && t.gender && expectedGender !== t.gender) continue;
      if (countryCode && t.country && countryCode !== t.country) continue;
      const sim = 0.55 * levenshteinSimilarity(norm.coreName, t.core_name) +
                  0.45 * tokenJaccardSimilarity(norm.coreTokens, t.core_name.split(' '));
      if (sim >= 0.78) {
        fuzzyLocal.push({
          canonical_id: t.canonical_team_id,
          name: t.official_name,
          country: t.country,
          similarity: Number(sim.toFixed(4))
        });
      }
    }
    fuzzyLocal.sort((a, b) => b.similarity - a.similarity);

    if (fuzzyLocal.length > 0 || nonConflicting.length > 0) {
      const shortlist = fuzzyLocal.length > 0
        ? fuzzyLocal
        : nonConflicting.map(c => ({ reep_id: c.entity.reep_id, name: c.entity.canonical_name, country: c.entity.country_code, similarity: c.similarity }));
      const evaluation = evaluateEvidence({
        evidences: [{ code: 'FUZZY_NAME_SHORTLIST', detail: `top=${shortlist[0].name} (sim=${shortlist[0].similarity})` }],
        conflicts: shortlist.length > 1 ? [{ code: 'MULTIPLE_VIABLE_CANDIDATES', hard: false, detail: `${shortlist.length} candidatos fuzzy` }] : [],
        candidateCount: shortlist.length,
        resolutionTier: 4
      });
      return buildResolutionResponse({
        entityType: 'team',
        query,
        source,
        sourceId,
        candidates: shortlist,
        evaluation,
        elapsedMs: performance.now() - t0
      });
    }

    // Nivel 5: UNRESOLVED
    const evaluation = evaluateEvidence({ evidences: [], conflicts: [], candidateCount: 0, resolutionTier: 5 });
    return buildResolutionResponse({
      entityType: 'team',
      query,
      source,
      sourceId,
      candidates: [],
      evaluation,
      elapsedMs: performance.now() - t0
    });
  }

  _findAuxiliaryReepMatch(officialName, country, gender, query) {
    if (!this.reep) return null;
    if (query?.reep_id) {
      const hit = this.reep.lookupByReepId(query.reep_id);
      if (hit) return hit.entity;
    }
    const candidates = this.reep.searchCandidates({
      entityType: 'team',
      name: officialName,
      country,
      gender: gender || 'M',
      limit: 5
    }).filter(c => !c.genderConflict && !c.countryConflict && (c.matchMode === 'EXACT_NAME_OR_ALIAS' || c.matchMode === 'CORE_NAME_MATCH'));

    if (candidates.length === 1) return candidates[0].entity;
    const countryExact = country ? candidates.filter(c => c.countryMatch) : [];
    if (countryExact.length === 1) return countryExact[0].entity;
    return null;
  }
}

module.exports = {
  TeamIdentityResolver
};
