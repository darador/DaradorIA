/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * identityNormalizer.js
 *
 * Normalización determinista, libre de colisiones, para nombres de personas,
 * equipos, competiciones, identificadores de proveedores (StatsHub, Reep, etc.)
 * y generación de IDs canónicos basados en SHA-256 (sin truncamientos frágiles).
 *
 * Restricciones:
 * - No modifica ningún módulo productivo.
 * - Preserva siempre los identificadores originales de cada proveedor.
 * - La similitud textual nunca otorga estado VERIFIED por sí sola.
 */

'use strict';

const crypto = require('crypto');

const CHAR_TRANSLITERATION_MAP = {
  'ø': 'o', 'Ø': 'o',
  'œ': 'oe', 'Œ': 'oe',
  'æ': 'ae', 'Æ': 'ae',
  'ß': 'ss',
  'ł': 'l', 'Ł': 'l',
  'đ': 'd', 'Đ': 'd',
  'ð': 'd', 'Ð': 'd',
  'þ': 'th', 'Þ': 'th',
  'ı': 'i', 'İ': 'i',
  'ş': 's', 'Ş': 's',
  'ğ': 'g', 'Ğ': 'g',
  'č': 'c', 'Č': 'c',
  'ć': 'c', 'Ć': 'c',
  'ž': 'z', 'Ž': 'z',
  'š': 's', 'Š': 's',
  'ř': 'r', 'Ř': 'r',
  'ń': 'n', 'Ń': 'n',
  'ś': 's', 'Ś': 's',
  'ź': 'z', 'Ź': 'z',
  'ż': 'z', 'Ż': 'z'
};

// Prefijos/sufijos administrativos de club que pueden omitirse en coreName
// (NUNCA incluir palabras diferenciadoras como united, city, real, inter, atletico, madrid, milan, women, b, ii)
const CLUB_NOISE_TOKENS = new Set([
  'fc', 'cf', 'sc', 'sv', 'ac', 'as', 'ssc', 'afc', 'cfc', 'bfc', 'rfc',
  'rcd', 'ud', 'sd', 'cd', 'rc', 'ca', 'ec', 'fk', 'sk', 'bk', 'if', 'ik',
  'vfb', 'vfl', 'tsg', 'fsv', 'bv', 'bvb', 'spvgg', 'tsv', 'sg', 'ssv',
  'us', 'uc', 'ss', 'ogc', 'osc', 'aj', 'sm', 'stade', 'club', 'clube',
  'deportivo', 'atletica', 'sport', 'sporting-club', 'calcio', 'balompie',
  'sad', 'srl', 'kgaa', 'ev', '1', '04', '05', '07', '1899', '1900', '1904',
  '1907', '1909', '1910', '1913', '1920', '1846', '1860', '1896', '98'
]);

const GENDER_FEMALE_PATTERNS = [
  /\bwomen'?s?\b/i,
  /\bfemenin[oa]\b/i,
  /\bfemminile\b/i,
  /\bfrauen\b/i,
  /\bfeminine\b/i,
  /\bladies\b/i,
  /\b\(w\)\b/i,
  /\b\(f\)\b/i
];

const YOUTH_RESERVE_PATTERNS = [
  /\bu[-\s]?(14|15|16|17|18|19|20|21|22|23)\b/i,
  /\bunder[-\s]?(14|15|16|17|18|19|20|21|22|23)\b/i,
  /\bsub[-\s]?(14|15|16|17|18|19|20|21|22|23)\b/i,
  /\b(ii|iii|b)\b$/i,
  /\breserves?\b/i,
  /\byouth\b/i,
  /\bprimavera\b/i,
  /\bcastilla\b/i,
  /\bjuniors?\b/i,
  /\bjuvenil\b/i,
  /\batl[eé]tic\s+b\b/i
];

const COUNTRY_ALIASES = {
  'england': 'ENG', 'uk': 'ENG', 'united kingdom': 'ENG', 'eng': 'ENG', 'gb-eng': 'ENG',
  'spain': 'ESP', 'espana': 'ESP', 'españa': 'ESP', 'esp': 'ESP', 'es': 'ESP',
  'italy': 'ITA', 'italia': 'ITA', 'ita': 'ITA', 'it': 'ITA',
  'germany': 'DEU', 'deutschland': 'DEU', 'alemania': 'DEU', 'ger': 'DEU', 'deu': 'DEU', 'de': 'DEU',
  'france': 'FRA', 'francia': 'FRA', 'fra': 'FRA', 'fr': 'FRA',
  'brazil': 'BRA', 'brasil': 'BRA', 'bra': 'BRA', 'br': 'BRA',
  'argentina': 'ARG', 'arg': 'ARG', 'ar': 'ARG',
  'netherlands': 'NLD', 'holland': 'NLD', 'paises bajos': 'NLD', 'ned': 'NLD', 'nld': 'NLD', 'nl': 'NLD',
  'portugal': 'PRT', 'por': 'PRT', 'prt': 'PRT', 'pt': 'PRT',
  'belgium': 'BEL', 'belgica': 'BEL', 'bel': 'BEL', 'be': 'BEL',
  'scotland': 'SCO', 'escocia': 'SCO', 'sco': 'SCO',
  'turkey': 'TUR', 'turkiye': 'TUR', 'türkiye': 'TUR', 'turquia': 'TUR', 'tur': 'TUR', 'tr': 'TUR',
  'austria': 'AUT', 'aut': 'AUT', 'at': 'AUT',
  'mexico': 'MEX', 'méxico': 'MEX', 'mex': 'MEX', 'mx': 'MEX',
  'paraguay': 'PRY', 'par': 'PRY', 'pry': 'PRY', 'py': 'PRY',
  'uruguay': 'URY', 'uru': 'URY', 'ury': 'URY', 'uy': 'URY',
  'algeria': 'DZA', 'argelia': 'DZA', 'alg': 'DZA', 'dza': 'DZA',
  'usa': 'USA', 'united states': 'USA', 'us': 'USA',
  'europe': 'EUR', 'uefa': 'EUR', 'eur': 'EUR', 'international': 'INT',
  'south america': 'SAM', 'conmebol': 'SAM', 'sam': 'SAM',
  'russia': 'RUS', 'rus': 'RUS', 'ru': 'RUS',
  'ukraine': 'UKR', 'ukr': 'UKR', 'ua': 'UKR',
  'switzerland': 'CHE', 'sui': 'CHE', 'che': 'CHE',
  'norway': 'NOR', 'nor': 'NOR',
  'sweden': 'SWE', 'swe': 'SWE',
  'denmark': 'DNK', 'den': 'DNK', 'dnk': 'DNK',
  'poland': 'POL', 'pol': 'POL',
  'greece': 'GRC', 'gre': 'GRC', 'grc': 'GRC',
  'croatia': 'HRV', 'cro': 'HRV', 'hrv': 'HRV',
  'serbia': 'SRB', 'srb': 'SRB',
  'czechia': 'CZE', 'czech republic': 'CZE', 'cze': 'CZE',
  'colombia': 'COL', 'col': 'COL',
  'chile': 'CHL', 'chi': 'CHL', 'chl': 'CHL',
  'ecuador': 'ECU', 'ecu': 'ECU',
  'japan': 'JPN', 'jpn': 'JPN',
  'south korea': 'KOR', 'korea republic': 'KOR', 'kor': 'KOR',
  'morocco': 'MAR', 'mar': 'MAR',
  'senegal': 'SEN', 'sen': 'SEN',
  'nigeria': 'NGA', 'nga': 'NGA',
  'ghana': 'GHA', 'gha': 'GHA',
  'egypt': 'EGY', 'egy': 'EGY',
  'cote d ivoire': 'CIV', 'ivory coast': 'CIV', 'civ': 'CIV',
  'cameroon': 'CMR', 'cmr': 'CMR',
  'dr congo': 'COD', 'congo dr': 'COD', 'cod': 'COD',
  'ireland': 'IRL', 'republic of ireland': 'IRL', 'irl': 'IRL',
  'wales': 'WAL', 'wal': 'WAL',
  'northern ireland': 'NIR', 'nir': 'NIR'
};

/**
 * Normalización Unicode determinista: transliteración + NFD + limpieza de puntuación.
 */
function normalizeBaseText(input) {
  if (input === null || input === undefined) return '';
  let s = String(input).trim();
  if (!s) return '';

  let mapped = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    mapped += CHAR_TRANSLITERATION_MAP[ch] !== undefined ? CHAR_TRANSLITERATION_MAP[ch] : ch;
  }

  return mapped
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`´]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9.\s-]/g, ' ')
    .replace(/[-_./]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCountryCode(country) {
  if (!country) return null;
  const norm = normalizeBaseText(country);
  if (!norm) return null;
  if (COUNTRY_ALIASES[norm]) return COUNTRY_ALIASES[norm];
  if (norm.length === 3 && /^[a-z]{3}$/.test(norm)) return norm.toUpperCase();
  if (norm.length === 2 && /^[a-z]{2}$/.test(norm)) return norm.toUpperCase();
  return norm.toUpperCase();
}

function detectGenderHint(rawText, explicitGender = null) {
  if (explicitGender) {
    const g = String(explicitGender).trim().toUpperCase();
    if (g === 'F' || g === 'FEMALE' || g === 'W' || g === 'WOMEN') return 'F';
    if (g === 'M' || g === 'MALE' || g === 'MEN') return 'M';
  }
  const str = String(rawText || '');
  for (const rx of GENDER_FEMALE_PATTERNS) {
    if (rx.test(str)) return 'F';
  }
  return null;
}

function detectYouthOrReserveHint(rawText) {
  const str = String(rawText || '').trim();
  for (const rx of YOUTH_RESERVE_PATTERNS) {
    const m = str.match(rx);
    if (m) return m[0].toLowerCase();
  }
  return null;
}

/**
 * Normaliza un nombre de jugador / entrenador / árbitro.
 * Maneja formato "Apellido, Nombre" (ej. "Ebonog, Simon" -> "simon ebonog"),
 * iniciales ("J. Bellingham"), acentos y caracteres especiales.
 */
function normalizePersonName(rawName) {
  const raw = String(rawName || '').trim();
  const hasCommaFormat = /^[^,]+,\s*[^,]+$/.test(raw);
  let reordered = raw;
  if (hasCommaFormat) {
    const [lastPart, firstPart] = raw.split(',').map(p => p.trim());
    reordered = `${firstPart} ${lastPart}`.trim();
  }

  const normalized = normalizeBaseText(reordered);
  const rawNormalized = normalizeBaseText(raw);
  const tokens = normalized ? normalized.split(' ').filter(Boolean) : [];
  const sortedTokens = [...tokens].sort();
  const tokenKey = sortedTokens.join(' ');
  const isSingleToken = tokens.length <= 1;
  const hasInitialToken = tokens.some(t => t.length === 1);
  const firstInitial = tokens.length >= 2 ? tokens[0][0] : null;
  const lastToken = tokens.length >= 1 ? tokens[tokens.length - 1] : null;
  const initialPlusLast = (firstInitial && lastToken && tokens.length >= 2)
    ? `${firstInitial} ${lastToken}`
    : null;

  return {
    raw,
    normalized,
    rawNormalized,
    hasCommaFormat,
    tokens,
    tokenKey,
    isSingleToken,
    hasInitialToken,
    firstInitial,
    lastToken,
    initialPlusLast
  };
}

/**
 * Normaliza un nombre de equipo eliminando la etiqueta "(Equipo)" si viene de DARADOR
 * y separando la forma completa (`normalized`) del núcleo sin prefijos administrativos (`coreName`).
 */
function normalizeTeamName(rawName, explicitGender = null) {
  const cleanedRaw = String(rawName || '')
    .replace(/\(\s*equipo\s*\)/ig, '')
    .trim();
  const genderHint = detectGenderHint(cleanedRaw, explicitGender);
  const youthHint = detectYouthOrReserveHint(cleanedRaw);
  const normalized = normalizeBaseText(cleanedRaw);
  const tokens = normalized ? normalized.split(' ').filter(Boolean) : [];

  // Eliminar solo tokens administrativos puros si queda al menos 1 token sustantivo
  const filtered = tokens.filter(t => !CLUB_NOISE_TOKENS.has(t));
  const coreTokens = filtered.length > 0 ? filtered : tokens;
  const coreName = coreTokens.join(' ');

  return {
    raw: String(rawName || '').trim(),
    cleanedRaw,
    normalized,
    coreName,
    tokens,
    coreTokens,
    genderHint,
    youthHint
  };
}

/**
 * Normaliza un nombre de competición conservando diferenciadores críticos
 * (división/número, género femenino, categoría juvenil).
 */
function normalizeCompetitionName(rawName, explicitGender = null) {
  const raw = String(rawName || '').trim();
  const genderHint = detectGenderHint(raw, explicitGender);
  const youthHint = detectYouthOrReserveHint(raw);
  const normalized = normalizeBaseText(raw);
  const tokens = normalized ? normalized.split(' ').filter(Boolean) : [];

  // Detectar si es segunda/tercera división para impedir confusiones (ej. Bundesliga vs 2. Bundesliga, Serie A vs Serie B)
  let divisionHint = null;
  if (/(^|\s)(2|ii|b|two|segunda|championship|federacion)(\s|$)/.test(normalized)) {
    divisionHint = 'TIER_2_PLUS';
  } else if (/(^|\s)(3|iii|three|league one)(\s|$)/.test(normalized)) {
    divisionHint = 'TIER_3';
  }

  return {
    raw,
    normalized,
    tokens,
    genderHint,
    youthHint,
    divisionHint
  };
}

/**
 * Analiza un identificador de StatsHub con formato "<slug>.<base36token>"
 * (ej. "gustavo-marques-alves-dos-santos.1pjm7hg" -> token "1pjm7hg").
 */
function parseStatsHubId(rawId) {
  if (!rawId || typeof rawId !== 'string') {
    return { rawId: rawId || null, slug: null, token: null, isValidStatsHubFormat: false };
  }
  const trimmed = rawId.trim();
  const match = trimmed.match(/^([a-z0-9-]+)\.([a-z0-9]{6,10})$/i);
  if (!match) {
    return { rawId: trimmed, slug: null, token: null, isValidStatsHubFormat: false };
  }
  return {
    rawId: trimmed,
    slug: match[1].toLowerCase(),
    token: match[2].toLowerCase(),
    isValidStatsHubFormat: true
  };
}

/**
 * Genera un identificador canónico determinista libre de colisiones usando SHA-256.
 * Reemplaza los IDs truncados de 6/8 caracteres de CandidateNormalizer.
 */
function generateCanonicalId(entityType, keyParts = []) {
  const typePrefix = normalizeBaseText(entityType || 'entity').replace(/\s+/g, '_') || 'entity';
  const serialized = (Array.isArray(keyParts) ? keyParts : [keyParts])
    .map(p => (p === null || p === undefined) ? '' : String(p).trim().toLowerCase())
    .join('|');
  const digest = crypto.createHash('sha256').update(`${typePrefix}::${serialized}`, 'utf8').digest('hex').slice(0, 16);
  return `dar_${typePrefix}_${digest}`;
}

/**
 * Genera un ID canónico de candidato libre de colisiones (reemplazo seguro en shadow
 * de CandidateNormalizer.generateCanonicalId).
 */
function generateCollisionFreeCandidateId({ dateUtc, canonicalMatchId, canonicalEntityId, canonicalMarket, line, selection }) {
  return generateCanonicalId('cand', [
    String(dateUtc || '').slice(0, 10),
    canonicalMatchId || '',
    canonicalEntityId || '',
    normalizeBaseText(canonicalMarket || ''),
    normalizeBaseText(line || ''),
    normalizeBaseText(selection || '')
  ]);
}

/**
 * Distancia y similitud de Levenshtein normalizada en [0, 1].
 * Uso exclusivo para ranking de candidatos (PROBABLE/AMBIGUOUS), NUNCA auto-VERIFIED.
 */
function levenshteinDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;

  let prev = new Array(t.length + 1);
  let curr = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;

  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    const chS = s.charCodeAt(i - 1);
    for (let j = 1; j <= t.length; j++) {
      const cost = chS === t.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[t.length];
}

function levenshteinSimilarity(a, b) {
  const na = normalizeBaseText(a);
  const nb = normalizeBaseText(b);
  if (!na && !nb) return 1.0;
  if (!na || !nb) return 0.0;
  if (na === nb) return 1.0;
  const maxLen = Math.max(na.length, nb.length);
  return Number((1 - levenshteinDistance(na, nb) / maxLen).toFixed(4));
}

function tokenJaccardSimilarity(tokensA, tokensB) {
  const setA = new Set(Array.isArray(tokensA) ? tokensA : normalizeBaseText(tokensA).split(' ').filter(Boolean));
  const setB = new Set(Array.isArray(tokensB) ? tokensB : normalizeBaseText(tokensB).split(' ').filter(Boolean));
  if (setA.size === 0 && setB.size === 0) return 1.0;
  if (setA.size === 0 || setB.size === 0) return 0.0;
  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return Number((inter / union).toFixed(4));
}

/**
 * Compara dos nombres de persona de forma estricta (sin usar `.includes()` ciego).
 * Devuelve el tipo de coincidencia:
 * - EXACT_FULL: coincidencia exacta de nombre completo (>=2 tokens) o token único idéntico
 * - REORDERED_EXACT: mismos tokens exactos reordenados (ej. "Ebonog, Simon" vs "Simon Ebonog")
 * - INITIAL_MATCH: inicial del primer nombre + mismo apellido exacto (ej. "J. Bellingham" vs "Jude Bellingham")
 * - SUBSET_MULTI_TOKEN: todos los tokens de un nombre >=2 tokens están en el otro (ej. "Gustavo Marques" vs "Gustavo Marques Alves dos Santos")
 * - FUZZY: similitud alta pero no exacta
 * - NONE: sin coincidencia relevante
 */
function comparePersonNames(nameA, nameB) {
  const a = typeof nameA === 'string' ? normalizePersonName(nameA) : nameA;
  const b = typeof nameB === 'string' ? normalizePersonName(nameB) : nameB;

  if (!a.normalized || !b.normalized) {
    return { matchKind: 'NONE', similarity: 0, isSingleTokenOnly: false };
  }
  if (a.normalized === b.normalized) {
    return {
      matchKind: a.isSingleToken ? 'EXACT_SINGLE_TOKEN' : 'EXACT_FULL',
      similarity: 1.0,
      isSingleTokenOnly: a.isSingleToken
    };
  }
  if (a.tokenKey === b.tokenKey && a.tokens.length >= 2) {
    return { matchKind: 'REORDERED_EXACT', similarity: 0.99, isSingleTokenOnly: false };
  }

  // Inicial + apellido exacto (requiere ambos >=2 tokens y mismo último token exacto)
  if (a.tokens.length >= 2 && b.tokens.length >= 2 && a.lastToken === b.lastToken && a.firstInitial === b.firstInitial) {
    if (a.hasInitialToken || b.hasInitialToken) {
      return { matchKind: 'INITIAL_MATCH', similarity: 0.90, isSingleTokenOnly: false };
    }
  }

  // Subconjunto estricto de tokens completos (requiere que el nombre corto tenga >=2 tokens,
  // evitando que un apellido suelto como "Silva" matchee a "Bernardo Silva")
  const shorter = a.tokens.length <= b.tokens.length ? a : b;
  const longer = a.tokens.length <= b.tokens.length ? b : a;
  if (shorter.tokens.length >= 2) {
    const longerSet = new Set(longer.tokens);
    const allInLonger = shorter.tokens.every(t => longerSet.has(t));
    if (allInLonger) {
      return { matchKind: 'SUBSET_MULTI_TOKEN', similarity: 0.93, isSingleTokenOnly: false };
    }
  }

  const lev = levenshteinSimilarity(a.normalized, b.normalized);
  const jac = tokenJaccardSimilarity(a.tokens, b.tokens);
  const blended = Number((0.6 * lev + 0.4 * jac).toFixed(4));
  if (blended >= 0.78) {
    return { matchKind: 'FUZZY', similarity: blended, isSingleTokenOnly: shorter.isSingleToken };
  }
  return { matchKind: 'NONE', similarity: blended, isSingleTokenOnly: shorter.isSingleToken };
}

module.exports = {
  normalizeBaseText,
  normalizeCountryCode,
  detectGenderHint,
  detectYouthOrReserveHint,
  normalizePersonName,
  normalizeTeamName,
  normalizeCompetitionName,
  parseStatsHubId,
  generateCanonicalId,
  generateCollisionFreeCandidateId,
  levenshteinDistance,
  levenshteinSimilarity,
  tokenJaccardSimilarity,
  comparePersonNames
};
