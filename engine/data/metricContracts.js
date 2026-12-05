/**
 * METRIC CONTRACTS — GOBERNANZA ESTADÍSTICA (FASE A - football-docs)
 *
 * Cargador local en O(1) y validador de engine/data/metric_contracts.json.
 * - Fuente documental: nutmeg-football-docs v0.17.12 (solo offline / sin llamadas en hot-path).
 * - Provee resolución canónica unificada de mercados StatsHub para agentes.
 * - Verifica compatibilidad de métricas/variantes cross-provider (ej. xA vs xAG, xG vs npxG).
 * - NO modifica PredictionEngine V1, RiskManager ni ledger histórico.
 */

const fs = require('fs');
const path = require('path');

const CONTRACTS_PATH = path.join(__dirname, 'metric_contracts.json');

let _cachedContracts = null;
let _aliasIndex = null;

function normalizeKey(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function loadMetricContracts(forceReload = false) {
  if (_cachedContracts && !forceReload) {
    return _cachedContracts;
  }
  const raw = fs.readFileSync(CONTRACTS_PATH, 'utf8');
  _cachedContracts = JSON.parse(raw);
  _aliasIndex = _buildAliasIndex(_cachedContracts);
  return _cachedContracts;
}

function _buildAliasIndex(contracts) {
  const exactMap = new Map();
  const markets = contracts?.daradorMarkets || {};
  for (const [key, contract] of Object.entries(markets)) {
    const canonical = contract.canonicalStatType || key;
    exactMap.set(normalizeKey(key), canonical);
    exactMap.set(normalizeKey(canonical), canonical);
    if (contract.displayNameEs) {
      exactMap.set(normalizeKey(contract.displayNameEs), canonical);
    }
    for (const alias of (contract.aliases || [])) {
      exactMap.set(normalizeKey(alias), canonical);
    }
  }
  return exactMap;
}

/**
 * Resuelve un nombre de mercado o rawStatType a su clave canónica de StatsHub.
 * Orden de prioridad determinista (evita colisiones entre mercados compuestos y simples,
 * ej. "remates al arco" vs "remates", "faltas recibidas" vs "faltas", "gol o asistencia" vs "goles").
 *
 * @param {string} marketName
 * @param {string|null} [rawStatType]
 * @returns {{ statType: string, matched: boolean, matchMethod: string }}
 */
function resolveCanonicalStatTypeDetailed(marketName, rawStatType = null) {
  const contracts = loadMetricContracts();
  const candidates = [rawStatType, marketName].filter(v => v !== null && v !== undefined && String(v).trim() !== '');

  for (const input of candidates) {
    const norm = normalizeKey(input);
    if (!norm) continue;

    // 1. Coincidencia exacta contra índice de aliases verificado
    if (_aliasIndex.has(norm)) {
      return { statType: _aliasIndex.get(norm), matched: true, matchMethod: 'exact_contract_alias' };
    }

    // 2. Coincidencia semántica ordenada de mayor a menor especificidad
    if (norm.includes('scoredorassisted') || norm.includes('scored or assisted') || norm.includes('goalorassist') || norm.includes('goal or assist') || norm.includes('gol o asistencia') || norm.includes('marca o asiste') || norm === 'xgxa') {
      return { statType: 'scoredOrAssisted', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('shotontarget') || norm.includes('shotsontarget') || norm.includes('shots on target') || norm.includes('on target') || norm.includes('al arco') || norm.includes('a puerta')) {
      return { statType: 'shotsOnTarget', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('foulwon') || norm.includes('foulswon') || norm.includes('foul won') || norm.includes('fouls won') || norm.includes('faltas ganadas') || norm.includes('faltas recibidas') || norm.includes('faltas sufridas')) {
      return { statType: 'foulsWon', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('foul') || norm.includes('falta')) {
      return { statType: 'fouls', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('tackle') || norm.includes('entrada')) {
      return { statType: 'tackles', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('card') || norm.includes('tarjet') || norm.includes('yellow') || norm.includes('amonest')) {
      return { statType: 'yellowCards', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('corner') || norm.includes('saque de esquina') || norm.includes('saques de esquina')) {
      return { statType: 'corners', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('bigchancescreated') || norm.includes('big chances created') || norm.includes('grandes ocasiones')) {
      return { statType: 'bigChancesCreated', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('keypass') || norm.includes('key pass') || norm.includes('pases clave')) {
      return { statType: 'keyPasses', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('interception') || norm.includes('intercep')) {
      return { statType: 'interceptions', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('aerial') || norm.includes('aereo')) {
      return { statType: 'aerialsWon', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('duel') || norm.includes('duelo')) {
      return { statType: 'duelsWon', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('cross') || norm.includes('centro')) {
      return { statType: 'crosses', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('assist') || norm.includes('asistencia')) {
      return { statType: 'assists', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('goal') || norm.includes('gol')) {
      return { statType: 'goals', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('pass') || norm.includes('pase')) {
      return { statType: 'passes', matched: true, matchMethod: 'semantic_rule' };
    }
    if (norm.includes('shot') || norm.includes('remate') || norm.includes('tiro')) {
      return { statType: 'shots', matched: true, matchMethod: 'semantic_rule' };
    }
  }

  // Fallback seguro y explícitamente trazado (mantiene retrocompatibilidad sin fallar silenciosamente)
  return { statType: 'shots', matched: false, matchMethod: 'fallback_default' };
}

function resolveCanonicalStatType(marketName, rawStatType = null) {
  return resolveCanonicalStatTypeDetailed(marketName, rawStatType).statType;
}

function getMarketContract(marketOrStatType, rawStatType = null) {
  const contracts = loadMetricContracts();
  const resolved = resolveCanonicalStatTypeDetailed(marketOrStatType, rawStatType);
  const contract = contracts.daradorMarkets?.[resolved.statType] || null;
  return {
    resolvedStatType: resolved.statType,
    matched: resolved.matched,
    matchMethod: resolved.matchMethod,
    contract
  };
}

function getMetricCard(cardId) {
  const contracts = loadMetricContracts();
  if (!cardId) return null;
  const key = String(cardId).toLowerCase().trim();
  return contracts.advancedMetricCards?.[key] || null;
}

/**
 * Evalúa si dos métricas o variantes (ej. "xa.opta" vs "xg_assisted.understat") son comparables.
 */
function checkMetricCompatibility(specA, specB) {
  const contracts = loadMetricContracts();
  const parseSpec = (spec) => {
    const s = String(spec || '').toLowerCase().trim();
    const parts = s.split('.');
    return { raw: s, cardId: parts[0], variantId: parts.length > 1 ? s : null };
  };

  const a = parseSpec(specA);
  const b = parseSpec(specB);
  const cardA = contracts.advancedMetricCards?.[a.cardId];
  const cardB = contracts.advancedMetricCards?.[b.cardId];

  if (!cardA || !cardB) {
    return {
      comparable: false,
      reason: `Métrica no registrada en metric_contracts.json (${!cardA ? a.raw : b.raw}).`
    };
  }

  if (a.cardId !== b.cardId) {
    const blocked = (cardA.nonComparableWith || []).includes(b.cardId) || (cardB.nonComparableWith || []).includes(a.cardId);
    return {
      comparable: false,
      reason: blocked
        ? `INCOMPATIBLE: '${a.cardId}' y '${b.cardId}' miden conceptos distintos según football-docs (no comparables).`
        : `Métricas distintas ('${a.cardId}' vs '${b.cardId}').`
    };
  }

  if (!a.variantId || !b.variantId) {
    return {
      comparable: false,
      reason: `Falta variant_id explícito en '${a.cardId}' (regla rule_variant_id_required).`
    };
  }

  const validVariants = new Set((cardA.variants || []).map(v => v.id));
  if (!validVariants.has(a.variantId) || !validVariants.has(b.variantId)) {
    return {
      comparable: false,
      reason: `variant_id desconocido para '${a.cardId}': ${!validVariants.has(a.variantId) ? a.variantId : b.variantId}.`
    };
  }

  if (a.variantId !== b.variantId) {
    return {
      comparable: false,
      reason: `INCOMPATIBLE CROSS-PROVIDER: '${a.variantId}' y '${b.variantId}' usan fórmulas o modelos distintos en football-docs.`
    };
  }

  return {
    comparable: true,
    reason: `Compatible: misma métrica y misma variante verificada (${a.variantId}).`
  };
}

/**
 * Valida la integridad estructural y documental de metric_contracts.json.
 */
function validateMetricContracts(contracts = null) {
  const data = contracts || loadMetricContracts(true);
  const errors = [];

  if (!data || typeof data !== 'object') {
    return { valid: false, errors: ['Contrato raíz inválido'] };
  }

  if (!data.schemaVersion) errors.push('Falta schemaVersion');
  if (!data.governancePolicy?.sourceMcp) errors.push('Falta governancePolicy.sourceMcp');
  if (!Array.isArray(data.crossProviderRules) || data.crossProviderRules.length < 4) {
    errors.push('crossProviderRules debe contener al menos 4 reglas verificadas');
  }

  const markets = data.daradorMarkets || {};
  const marketKeys = Object.keys(markets);
  if (marketKeys.length < 15) {
    errors.push(`daradorMarkets incompleto (${marketKeys.length} < 15)`);
  }

  const seenAliases = new Map();
  for (const [key, m] of Object.entries(markets)) {
    if (m.canonicalStatType !== key) {
      errors.push(`Clave '${key}' no coincide con canonicalStatType '${m.canonicalStatType}'`);
    }
    if (!m.definition || m.definition.length < 15) {
      errors.push(`Definición ausente o demasiado corta en '${key}'`);
    }
    if (!Array.isArray(m.settlementCaveats) || m.settlementCaveats.length === 0) {
      errors.push(`settlementCaveats vacío en '${key}'`);
    }
    if (!m.footballDocsReference) {
      errors.push(`Falta footballDocsReference en '${key}'`);
    }
    if (!m.providerEquivalence?.opta || !m.providerEquivalence?.statsbomb || !m.providerEquivalence?.wyscout) {
      errors.push(`Falta equivalencia opta/statsbomb/wyscout en '${key}'`);
    }
    for (const alias of (m.aliases || [])) {
      const norm = normalizeKey(alias);
      if (seenAliases.has(norm) && seenAliases.get(norm) !== key) {
        errors.push(`Alias duplicado '${alias}' entre '${seenAliases.get(norm)}' y '${key}'`);
      }
      seenAliases.set(norm, key);
    }
  }

  const cards = data.advancedMetricCards || {};
  const requiredCards = [
    'xg', 'npxg', 'xa', 'xg_assisted', 'field_tilt', 'ppda',
    'pass_completion', 'progressive_passes', 'progressive_carries', 'xt', 'vaep'
  ];
  for (const req of requiredCards) {
    const c = cards[req];
    if (!c) {
      errors.push(`Falta metric card obligatoria de football-docs: '${req}'`);
      continue;
    }
    if (!Array.isArray(c.variants) || c.variants.length === 0) {
      errors.push(`Card '${req}' sin variantes verificadas`);
    }
    if (!Array.isArray(c.caveats) || c.caveats.length === 0) {
      errors.push(`Card '${req}' sin caveats documentados`);
    }
  }

  return {
    valid: errors.length === 0,
    marketCount: marketKeys.length,
    metricCardCount: Object.keys(cards).length,
    aliasCount: seenAliases.size,
    errors
  };
}

module.exports = {
  CONTRACTS_PATH,
  normalizeKey,
  loadMetricContracts,
  resolveCanonicalStatType,
  resolveCanonicalStatTypeDetailed,
  getMarketContract,
  getMetricCard,
  checkMetricCompatibility,
  validateMetricContracts
};
