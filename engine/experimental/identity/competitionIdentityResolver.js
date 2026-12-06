/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * competitionIdentityResolver.js
 *
 * Resolver determinista y auditable de competiciones deportivas.
 * Corrige los defectos del sistema anterior (`.includes()` en competitionRegistry.js
 * y discoveryEngine3.js, mezcla de competitionId y stageId, falta de país/género).
 */

'use strict';

const {
  normalizeCompetitionName,
  normalizeCountryCode,
  levenshteinSimilarity,
  tokenJaccardSimilarity
} = require('./identityNormalizer');
const {
  EVIDENCE_WEIGHTS,
  CONFLICT_PENALTIES,
  RESOLUTION_STATUSES,
  evaluateEvidence,
  buildResolutionResponse
} = require('./identityResolver');

class CompetitionIdentityResolver {
  constructor(registry, reepAdapter = null) {
    this.registry = registry;
    this.reep = reepAdapter;
  }

  /**
   * Resuelve una competición siguiendo estrictamente los 5 niveles del resolver.
   * @param {Object} query { source, source_competition_id, namespace, name, country, gender, tier, season, reep_id, external_bridge, qid }
   */
  resolve(query = {}) {
    const t0 = performance.now();
    const source = query.source || 'statshub';
    const namespace = query.namespace || 'competition';
    const sourceId = query.source_competition_id || query.competitionId || null;
    const norm = normalizeCompetitionName(query.name || query.official_name || '', query.gender);
    const countryCode = normalizeCountryCode(query.country);
    const expectedGender = norm.genderHint || (query.gender ? (String(query.gender).toUpperCase().startsWith('F') || String(query.gender).toLowerCase() === 'women' ? 'F' : 'M') : null);

    // ---------------------------------------------------------------------
    // NIVEL 1: Coincidencia exacta de identificador externo verificado (con namespace)
    // ---------------------------------------------------------------------
    if (sourceId) {
      const exactReg = this.registry.lookupByExternalId('competition', source, sourceId, namespace);
      if (exactReg) {
        const conflicts = [];
        if (countryCode && exactReg.country && countryCode !== exactReg.country) {
          conflicts.push({
            code: 'HARD_COUNTRY_CONFLICT',
            hard: true,
            detail: `Query country=${countryCode} difiere de registro verificado country=${exactReg.country}`
          });
        }
        if (expectedGender && exactReg.gender && expectedGender !== exactReg.gender) {
          conflicts.push({
            code: 'HARD_GENDER_CONFLICT',
            hard: true,
            detail: `Query gender=${expectedGender} difiere de registro verificado gender=${exactReg.gender}`
          });
        }

        const evidences = [{
          code: 'EXACT_VERIFIED_EXTERNAL_ID',
          detail: `${source}:${namespace}:${sourceId}`
        }];
        if (countryCode && exactReg.country === countryCode) {
          evidences.push({ code: 'VERIFIED_COUNTRY_MATCH', detail: countryCode });
        }
        if (expectedGender && exactReg.gender === expectedGender) {
          evidences.push({ code: 'VERIFIED_GENDER_MATCH', detail: expectedGender });
        }

        const reepMatch = this._findAuxiliaryReepMatch(exactReg.official_name, exactReg.country, exactReg.gender, query);
        const evaluation = evaluateEvidence({ evidences, conflicts, candidateCount: 1, resolutionTier: 1 });
        return buildResolutionResponse({
          entityType: 'competition',
          query,
          canonicalId: exactReg.canonical_competition_id,
          source,
          sourceId,
          reepMatch,
          candidates: [{ canonical_id: exactReg.canonical_competition_id, name: exactReg.official_name, country: exactReg.country, gender: exactReg.gender }],
          evaluation,
          extra: {
            resolved_name: exactReg.official_name,
            country: exactReg.country,
            gender: exactReg.gender,
            tier: exactReg.tier
          },
          elapsedMs: performance.now() - t0
        });
      }
    }

    // Nivel 1B: Puente externo directo Reep o Wikidata QID
    if (this.reep && (query.reep_id || query.external_bridge || query.qid)) {
      let reepHit = null;
      if (query.reep_id) {
        reepHit = this.reep.lookupByReepId(query.reep_id)?.entity || null;
      } else if (query.external_bridge) {
        reepHit = this.reep.lookupByBridge(
          query.external_bridge.provider,
          query.external_bridge.namespace || 'competition',
          query.external_bridge.external_id
        )?.entity || null;
      } else if (query.qid) {
        const qHits = this.reep.lookupByWikidataQid(query.qid, 'competition');
        if (qHits.length === 1) reepHit = qHits[0];
      }

      if (reepHit && reepHit.entity_type === 'competition') {
        const regByReep = this.registry.lookupByExternalId('competition', 'reep', reepHit.reep_id, 'competition');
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
          entityType: 'competition',
          query,
          canonicalId: regByReep?.canonical_competition_id || null,
          source,
          sourceId,
          reepMatch: reepHit,
          candidates: [{ reep_id: reepHit.reep_id, name: reepHit.canonical_name, country: reepHit.country_code }],
          evaluation,
          extra: {
            resolved_name: regByReep?.official_name || reepHit.canonical_name,
            country: reepHit.country_code,
            gender: reepHit.gender_code
          },
          elapsedMs: performance.now() - t0
        });
      }
    }

    // ---------------------------------------------------------------------
    // NIVEL 2 y 3: Alias verificado en registro + atributos independientes (país, género, división)
    // ---------------------------------------------------------------------
    const aliasMatches = norm.normalized ? this.registry.lookupByVerifiedAlias('competition', norm.normalized) : [];
    if (aliasMatches.length > 0) {
      const compatible = [];
      const rejectedReasons = [];

      for (const comp of aliasMatches) {
        const compNorm = normalizeCompetitionName(comp.official_name, comp.gender);
        if (expectedGender && comp.gender && expectedGender !== comp.gender) {
          rejectedReasons.push({ code: 'HARD_GENDER_CONFLICT', hard: true, detail: `${expectedGender} vs ${comp.official_name} (${comp.gender})` });
          continue;
        }
        if (countryCode && comp.country && countryCode !== comp.country) {
          rejectedReasons.push({ code: 'HARD_COUNTRY_CONFLICT', hard: true, detail: `${countryCode} vs ${comp.official_name} (${comp.country})` });
          continue;
        }
        if (norm.divisionHint && compNorm.divisionHint && norm.divisionHint !== compNorm.divisionHint) {
          rejectedReasons.push({ code: 'HARD_COMPETITION_CONFLICT', hard: true, detail: `División distinta: ${norm.raw} vs ${comp.official_name}` });
          continue;
        }
        compatible.push(comp);
      }

      if (compatible.length === 0 && rejectedReasons.length > 0) {
        const evaluation = evaluateEvidence({
          evidences: [{ code: 'EXACT_NAME_MATCH', detail: norm.normalized }],
          conflicts: rejectedReasons,
          candidateCount: 0,
          resolutionTier: 2,
          forceRejected: true
        });
        return buildResolutionResponse({
          entityType: 'competition',
          query,
          source,
          sourceId,
          candidates: aliasMatches.map(c => ({ canonical_id: c.canonical_competition_id, name: c.official_name, country: c.country, gender: c.gender })),
          evaluation,
          elapsedMs: performance.now() - t0
        });
      }

      if (compatible.length > 1) {
        const evaluation = evaluateEvidence({
          evidences: [{ code: 'EXACT_VALIDATED_ALIAS', detail: norm.normalized }],
          conflicts: [{ code: 'MULTIPLE_VIABLE_CANDIDATES', hard: false, detail: `${compatible.length} competiciones comparten alias '${norm.normalized}' sin país diferenciador` }],
          candidateCount: compatible.length,
          resolutionTier: 2
        });
        return buildResolutionResponse({
          entityType: 'competition',
          query,
          source,
          sourceId,
          candidates: compatible.map(c => ({ canonical_id: c.canonical_competition_id, name: c.official_name, country: c.country, gender: c.gender })),
          evaluation,
          elapsedMs: performance.now() - t0
        });
      }

      if (compatible.length === 1) {
        const comp = compatible[0];
        const evidences = [{ code: 'EXACT_VALIDATED_ALIAS', detail: `${norm.normalized} -> ${comp.official_name}` }];
        let tier = 2;
        if (countryCode && comp.country === countryCode) {
          evidences.push({ code: 'VERIFIED_COUNTRY_MATCH', detail: countryCode });
          tier = 3;
        }
        if (expectedGender && comp.gender === expectedGender) {
          evidences.push({ code: 'VERIFIED_GENDER_MATCH', detail: expectedGender });
        }
        if (query.season && comp.season && String(query.season) === String(comp.season)) {
          evidences.push({ code: 'VERIFIED_SEASON_CONTEXT', detail: String(query.season) });
        }
        if (query.tier !== undefined && comp.tier !== null && Number(query.tier) === Number(comp.tier)) {
          evidences.push({ code: 'VERIFIED_COMPETITION_CONTEXT', weight: 0.20, detail: `tier=${comp.tier}` });
        }

        const reepMatch = this._findAuxiliaryReepMatch(comp.official_name, comp.country, comp.gender, query);
        if (reepMatch && countryCode && reepMatch.country_code === countryCode) {
          evidences.push({ code: 'REEP_UNIQUE_BRIDGE_SUPPORT', detail: `${reepMatch.reep_id} (${reepMatch.bridge_count} bridges)` });
        }

        const evaluation = evaluateEvidence({ evidences, conflicts: [], candidateCount: 1, resolutionTier: tier });
        return buildResolutionResponse({
          entityType: 'competition',
          query,
          canonicalId: comp.canonical_competition_id,
          source,
          sourceId,
          reepMatch,
          candidates: [{ canonical_id: comp.canonical_competition_id, name: comp.official_name, country: comp.country, gender: comp.gender }],
          evaluation,
          extra: {
            resolved_name: comp.official_name,
            country: comp.country,
            gender: comp.gender,
            tier: comp.tier
          },
          elapsedMs: performance.now() - t0
        });
      }
    }

    // ---------------------------------------------------------------------
    // NIVEL 3B / 4: Búsqueda en registro auxiliar Reep y en registro local (fuzzy shortlist)
    // ---------------------------------------------------------------------
    const reepCandidates = (this.reep && norm.normalized)
      ? this.reep.searchCandidates({
          entityType: 'competition',
          name: query.name || query.official_name,
          country: countryCode,
          gender: expectedGender || 'M',
          limit: 8
        })
      : [];

    const validReep = reepCandidates.filter(c => !c.genderConflict && !c.countryConflict && c.matchMode === 'EXACT_NAME_OR_ALIAS');
    const exactCountryReep = countryCode ? validReep.filter(c => c.countryMatch) : validReep;

    if (exactCountryReep.length === 1 && countryCode) {
      const hit = exactCountryReep[0];
      const evidences = [
        { code: 'EXACT_NAME_MATCH', detail: `${norm.normalized} == Reep '${hit.entity.canonical_name}'` },
        { code: 'VERIFIED_COUNTRY_MATCH', detail: countryCode },
        { code: 'VERIFIED_GENDER_MATCH', detail: hit.entity.gender_code || expectedGender || 'M' }
      ];
      if (hit.bridgeCount >= 2) {
        evidences.push({ code: 'REEP_UNIQUE_BRIDGE_SUPPORT', detail: `${hit.entity.reep_id} (${hit.bridgeCount} bridges)` });
      }
      const evaluation = evaluateEvidence({ evidences, conflicts: [], candidateCount: 1, resolutionTier: 3 });
      return buildResolutionResponse({
        entityType: 'competition',
        query,
        canonicalId: null,
        source,
        sourceId,
        reepMatch: hit.entity,
        candidates: exactCountryReep.map(c => ({ reep_id: c.entity.reep_id, name: c.entity.canonical_name, country: c.entity.country_code, bridges: c.bridgeCount })),
        evaluation,
        extra: {
          resolved_name: hit.entity.canonical_name,
          country: hit.entity.country_code,
          gender: hit.entity.gender_code
        },
        elapsedMs: performance.now() - t0
      });
    }

    if (validReep.length > 1) {
      const evaluation = evaluateEvidence({
        evidences: [{ code: 'EXACT_NAME_MATCH', detail: norm.normalized }],
        conflicts: [{ code: 'MULTIPLE_VIABLE_CANDIDATES', hard: false, detail: `${validReep.length} competiciones en Reep comparten nombre '${norm.normalized}'` }],
        candidateCount: validReep.length,
        resolutionTier: 4
      });
      return buildResolutionResponse({
        entityType: 'competition',
        query,
        source,
        sourceId,
        candidates: validReep.map(c => ({ reep_id: c.entity.reep_id, name: c.entity.canonical_name, country: c.entity.country_code, bridges: c.bridgeCount })),
        evaluation,
        elapsedMs: performance.now() - t0
      });
    }

    if (validReep.length === 1 && !countryCode) {
      // Nombre exacto único en Reep pero SIN país verificable -> PROBABLE (nunca VERIFIED por nombre solo)
      const hit = validReep[0];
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
        entityType: 'competition',
        query,
        source,
        sourceId,
        reepMatch: hit.entity,
        candidates: [{ reep_id: hit.entity.reep_id, name: hit.entity.canonical_name, country: hit.entity.country_code, bridges: hit.bridgeCount }],
        evaluation,
        elapsedMs: performance.now() - t0
      });
    }

    // Nivel 4: fuzzy local contra registro (nunca auto-VERIFIED)
    const fuzzyCandidates = [];
    for (const comp of this.registry.competitions.values()) {
      if (expectedGender && comp.gender && expectedGender !== comp.gender) continue;
      if (countryCode && comp.country && countryCode !== comp.country) continue;
      const sim = 0.55 * levenshteinSimilarity(norm.normalized, comp.normalized_name) +
                  0.45 * tokenJaccardSimilarity(norm.tokens, comp.normalized_name.split(' '));
      if (sim >= 0.72) {
        fuzzyCandidates.push({
          canonical_id: comp.canonical_competition_id,
          name: comp.official_name,
          country: comp.country,
          similarity: Number(sim.toFixed(4))
        });
      }
    }
    fuzzyCandidates.sort((a, b) => b.similarity - a.similarity);

    if (fuzzyCandidates.length > 0) {
      const evidences = [{ code: 'FUZZY_NAME_SHORTLIST', detail: `sim=${fuzzyCandidates[0].similarity} vs ${fuzzyCandidates[0].name}` }];
      if (countryCode) evidences.push({ code: 'VERIFIED_COUNTRY_MATCH', detail: countryCode });
      const evaluation = evaluateEvidence({
        evidences,
        conflicts: fuzzyCandidates.length > 1 ? [{ code: 'MULTIPLE_VIABLE_CANDIDATES', hard: false, detail: `${fuzzyCandidates.length} candidatos fuzzy` }] : [],
        candidateCount: fuzzyCandidates.length,
        resolutionTier: 4
      });
      return buildResolutionResponse({
        entityType: 'competition',
        query,
        source,
        sourceId,
        candidates: fuzzyCandidates,
        evaluation,
        elapsedMs: performance.now() - t0
      });
    }

    // Nivel 5: UNRESOLVED
    const evaluation = evaluateEvidence({ evidences: [], conflicts: [], candidateCount: 0, resolutionTier: 5 });
    return buildResolutionResponse({
      entityType: 'competition',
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
      entityType: 'competition',
      name: officialName,
      country,
      gender: gender || 'M',
      limit: 5
    }).filter(c => !c.genderConflict && !c.countryConflict && c.matchMode === 'EXACT_NAME_OR_ALIAS');

    if (candidates.length === 1) return candidates[0].entity;
    const countryExact = country ? candidates.filter(c => c.countryMatch) : [];
    if (countryExact.length === 1) return countryExact[0].entity;
    return null;
  }
}

module.exports = {
  CompetitionIdentityResolver
};
