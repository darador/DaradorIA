/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * reePAdapter.js
 *
 * Adaptador offline auditable para el registro público Reep (CC0-1.0,
 * release 2026-11-23.1, esquema reep-public-register/5).
 *
 * Principios de diseño:
 * - Reep actúa exclusivamente como REGISTRO AUXILIAR, nunca como autoridad absoluta.
 * - StatsHub NO tiene puente nativo en Reep (0 bridges en los 29 proveedores oficiales);
 *   por lo tanto, los resultados por nombre desde Reep son siempre listas cortas
 *   de candidatos ("shortlist"), nunca equivalencias automáticas por nombre solo.
 * - Soporta resolución de redirects (perfiles fusionados), búsqueda exacta por
 *   (provider, namespace, external_id), búsqueda por reep_id, por Wikidata QID
 *   y búsqueda normalizada sobre canonical_name + provider_aliases + overlay_aliases.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  normalizeBaseText,
  normalizePersonName,
  normalizeTeamName,
  normalizeCompetitionName,
  normalizeCountryCode,
  detectYouthOrReserveHint,
  comparePersonNames,
  levenshteinSimilarity,
  tokenJaccardSimilarity
} = require('./identityNormalizer');

const DEFAULT_SNAPSHOT_PATH = path.join(__dirname, 'reep_local_snapshot.json');

function normalizeReepGender(rawGender) {
  if (!rawGender) return null;
  const g = String(rawGender).trim().toLowerCase();
  if (g === 'women' || g === 'female' || g === 'f' || g === 'w') return 'F';
  if (g === 'men' || g === 'male' || g === 'm') return 'M';
  return null;
}

class ReepAdapter {
  constructor(options = {}) {
    this.snapshotPath = options.snapshotPath || DEFAULT_SNAPSHOT_PATH;
    this.meta = null;
    this.redirects = new Map();
    this.byId = new Map();
    this.byBridge = new Map();       // `${provider}:${namespace}:${external_id}` -> reep_id
    this.byQid = new Map();          // `Q...` -> Set(reep_id)
    this.byTypeAndName = new Map();  // `${entity_type}:${normalized_name}` -> Set(reep_id)
    this.byTypeAndCore = new Map();  // `team:${core_name}` -> Set(reep_id)
    this.byTypeList = {
      player: [],
      team: [],
      competition: []
    };

    if (options.snapshotData) {
      this._loadFromObject(options.snapshotData);
    } else if (fs.existsSync(this.snapshotPath)) {
      const parsed = JSON.parse(fs.readFileSync(this.snapshotPath, 'utf8'));
      this._loadFromObject(parsed);
    } else {
      this.meta = {
        loaded: false,
        reason: 'SNAPSHOT_NOT_FOUND',
        snapshotPath: this.snapshotPath
      };
    }
  }

  _loadFromObject(snapshot) {
    this.meta = {
      loaded: true,
      ...(snapshot.meta || {})
    };
    const redirectsObj = snapshot.redirects || {};
    for (const [fromId, toId] of Object.entries(redirectsObj)) {
      this.redirects.set(fromId, toId);
    }

    for (const raw of (snapshot.entities || [])) {
      const entity = {
        ...raw,
        gender_code: normalizeReepGender(raw.gender),
        country_code: normalizeCountryCode(raw.country),
        all_aliases: Array.from(new Set([
          raw.canonical_name,
          ...(raw.provider_aliases || []),
          ...(raw.overlay_aliases || [])
        ].filter(Boolean)))
      };

      this.byId.set(entity.reep_id, entity);
      if (this.byTypeList[entity.entity_type]) {
        this.byTypeList[entity.entity_type].push(entity);
      }

      if (entity.qid) {
        if (!this.byQid.has(entity.qid)) this.byQid.set(entity.qid, new Set());
        this.byQid.get(entity.qid).add(entity.reep_id);
      }

      for (const b of (entity.bridges || [])) {
        const key = `${String(b.provider).toLowerCase()}:${String(b.namespace || 'default').toLowerCase()}:${String(b.external_id).trim().toLowerCase()}`;
        this.byBridge.set(key, entity.reep_id);
      }

      for (const alias of entity.all_aliases) {
        let normStr = '';
        let coreStr = '';
        if (entity.entity_type === 'player') {
          normStr = normalizePersonName(alias).normalized;
        } else if (entity.entity_type === 'team') {
          const tn = normalizeTeamName(alias, entity.gender_code);
          normStr = tn.normalized;
          coreStr = tn.coreName;
        } else if (entity.entity_type === 'competition') {
          normStr = normalizeCompetitionName(alias, entity.gender_code).normalized;
        } else {
          normStr = normalizeBaseText(alias);
        }

        if (normStr) {
          const k = `${entity.entity_type}:${normStr}`;
          if (!this.byTypeAndName.has(k)) this.byTypeAndName.set(k, new Set());
          this.byTypeAndName.get(k).add(entity.reep_id);
        }
        if (entity.entity_type === 'team' && coreStr) {
          const ck = `team:${coreStr}`;
          if (!this.byTypeAndCore.has(ck)) this.byTypeAndCore.set(ck, new Set());
          this.byTypeAndCore.get(ck).add(entity.reep_id);
        }
      }
    }
  }

  getMetadata() {
    return {
      ...this.meta,
      loadedEntitiesInMemory: this.byId.size,
      indexedBridgesInMemory: this.byBridge.size,
      redirectsInMemory: this.redirects.size
    };
  }

  /**
   * Resuelve cadenas de redirects (perfiles fusionados en Reep) con protección contra ciclos.
   */
  followRedirect(reepId) {
    let cur = reepId;
    const visited = new Set();
    const chain = [];
    while (cur && this.redirects.has(cur) && !visited.has(cur)) {
      visited.add(cur);
      chain.push(cur);
      cur = this.redirects.get(cur);
    }
    return { canonicalReepId: cur, redirected: chain.length > 0, chain };
  }

  lookupByReepId(reepId) {
    if (!reepId) return null;
    const redir = this.followRedirect(reepId);
    const entity = this.byId.get(redir.canonicalReepId) || null;
    if (!entity) return null;
    return { entity, redirectInfo: redir };
  }

  lookupByBridge(provider, namespace, externalId) {
    if (!provider || !externalId) return null;
    const key = `${String(provider).toLowerCase()}:${String(namespace || 'default').toLowerCase()}:${String(externalId).trim().toLowerCase()}`;
    const reepId = this.byBridge.get(key);
    if (!reepId) return null;
    return this.lookupByReepId(reepId);
  }

  lookupByWikidataQid(qid, expectedType = null) {
    if (!qid) return [];
    const ids = this.byQid.get(String(qid).trim().toUpperCase());
    if (!ids) return [];
    const out = [];
    for (const id of ids) {
      const res = this.lookupByReepId(id);
      if (res && (!expectedType || res.entity.entity_type === expectedType)) {
        out.push(res.entity);
      }
    }
    return out;
  }

  /**
   * Busca candidatos en Reep para una entidad dada (player | team | competition).
   * Devuelve candidatos ordenados por coincidencia exacta -> núcleo -> fuzzy,
   * junto con señales verificables (país, género, bridge_count).
   * NUNCA declara una coincidencia por nombre como VERIFIED por sí sola.
   */
  searchCandidates({ entityType, name, country = null, gender = null, limit = 10 }) {
    if (!entityType || !name) return [];
    const countryCode = normalizeCountryCode(country);
    const expectedGender = normalizeReepGender(gender);

    const exactIds = new Set();
    const coreIds = new Set();

    if (entityType === 'player') {
      const pn = normalizePersonName(name);
      const set = this.byTypeAndName.get(`player:${pn.normalized}`);
      if (set) for (const id of set) exactIds.add(id);
    } else if (entityType === 'team') {
      const tn = normalizeTeamName(name, expectedGender);
      const set = this.byTypeAndName.get(`team:${tn.normalized}`);
      if (set) for (const id of set) exactIds.add(id);
      const coreSet = this.byTypeAndCore.get(`team:${tn.coreName}`);
      if (coreSet) for (const id of coreSet) coreIds.add(id);
    } else if (entityType === 'competition') {
      const cn = normalizeCompetitionName(name, expectedGender);
      const set = this.byTypeAndName.get(`competition:${cn.normalized}`);
      if (set) for (const id of set) exactIds.add(id);
    }

    const queryYouth = entityType === 'team' ? detectYouthOrReserveHint(name) : null;
    const queryDiv = entityType === 'competition' ? normalizeCompetitionName(name, expectedGender).divisionHint : null;

    const candidatesMap = new Map();
    const addCandidate = (id, matchMode, similarity) => {
      const resolved = this.lookupByReepId(id);
      if (!resolved || !resolved.entity) return;
      const ent = resolved.entity;
      if (ent.entity_type !== entityType) return;

      const entYouth = entityType === 'team' ? detectYouthOrReserveHint(ent.canonical_name) : null;
      const youthConflict = Boolean(entityType === 'team' && Boolean(queryYouth) !== Boolean(entYouth));
      const entDiv = entityType === 'competition' ? normalizeCompetitionName(ent.canonical_name, ent.gender_code).divisionHint : null;
      const divisionConflict = Boolean(entityType === 'competition' && Boolean(queryDiv) !== Boolean(entDiv));

      const genderConflict = Boolean(expectedGender && ent.gender_code && expectedGender !== ent.gender_code);
      const countryMatch = Boolean(countryCode && ent.country_code && countryCode === ent.country_code);
      const countryConflict = Boolean(countryCode && ent.country_code && countryCode !== ent.country_code);

      const prev = candidatesMap.get(ent.reep_id);
      if (!prev || similarity > prev.similarity) {
        candidatesMap.set(ent.reep_id, {
          entity: ent,
          matchMode,
          similarity,
          countryMatch,
          countryConflict,
          genderConflict,
          youthConflict,
          divisionConflict,
          bridgeCount: ent.bridge_count || (ent.bridges || []).length
        });
      }
    };

    for (const id of exactIds) addCandidate(id, 'EXACT_NAME_OR_ALIAS', 1.0);
    for (const id of coreIds) {
      if (!exactIds.has(id)) addCandidate(id, 'CORE_NAME_MATCH', 0.94);
    }

    // Si no hubo coincidencia exacta ni de núcleo, buscar candidatos fuzzy de respaldo (SOLO shortlist)
    if (candidatesMap.size === 0 && this.byTypeList[entityType]) {
      const normQuery = entityType === 'player'
        ? normalizePersonName(name)
        : (entityType === 'team' ? normalizeTeamName(name, expectedGender) : normalizeCompetitionName(name, expectedGender));

      for (const ent of this.byTypeList[entityType]) {
        const target = entityType === 'team' ? normQuery.coreName : normQuery.normalized;
        if (!target) break;
        let bestSim = 0;
        let bestMode = 'NONE';

        for (const alias of ent.all_aliases) {
          if (entityType === 'player') {
            const normAlias = normalizeBaseText(alias);
            if (!normAlias || Math.abs(normAlias.length - target.length) > 5) continue;
            if (normAlias[0] !== target[0] && !normAlias.includes(target.slice(0, 3))) continue;
            const cmp = comparePersonNames(normQuery, alias);
            if (cmp.matchKind !== 'NONE' && cmp.similarity > bestSim) {
              bestSim = cmp.similarity;
              bestMode = cmp.matchKind;
            }
          } else {
            const na = entityType === 'team'
              ? normalizeTeamName(alias, ent.gender_code).coreName
              : normalizeCompetitionName(alias, ent.gender_code).normalized;
            if (!na || Math.abs(na.length - target.length) > 5) continue;
            if (na[0] !== target[0] && !na.includes(target.slice(0, 3))) continue;
            const lev = levenshteinSimilarity(target, na);
            const jac = tokenJaccardSimilarity(target, na);
            const blended = Number((0.55 * lev + 0.45 * jac).toFixed(4));
            if (blended >= 0.80 && blended > bestSim) {
              bestSim = blended;
              bestMode = 'FUZZY_SHORTLIST';
            }
          }
        }

        if (bestSim >= 0.80) {
          addCandidate(ent.reep_id, bestMode, bestSim);
        }
      }
    }

    const list = [...candidatesMap.values()].filter(c => !c.youthConflict && !c.divisionConflict);
    // Orden determinista: sin conflicto de género/país -> coincidencia de país -> similitud -> bridgeCount -> reep_id
    list.sort((a, b) => {
      if (a.genderConflict !== b.genderConflict) return a.genderConflict ? 1 : -1;
      if (a.countryConflict !== b.countryConflict) return a.countryConflict ? 1 : -1;
      if (a.countryMatch !== b.countryMatch) return a.countryMatch ? -1 : 1;
      if (b.similarity !== a.similarity) return b.similarity - a.similarity;
      if (b.bridgeCount !== a.bridgeCount) return b.bridgeCount - a.bridgeCount;
      return a.entity.reep_id.localeCompare(b.entity.reep_id);
    });

    return list.slice(0, limit);
  }
}

module.exports = {
  ReepAdapter,
  DEFAULT_SNAPSHOT_PATH,
  normalizeReepGender
};
