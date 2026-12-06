/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * test_identity_resolution.js
 *
 * Suite de pruebas obligatorias (§10): verifica los 18 escenarios exigidos + integridad 116/116 SHA-256
 * sobre datos reales (Reep 2026-11-23.1 + histórico DARADOR) y casos sintéticos adversariales:
 *  1. Normalización de nombres.
 *  2. Manejo de acentos y caracteres especiales.
 *  3. Alias verificados.
 *  4. IDs externos duplicados.
 *  5. IDs con prefijos similares (prevención de colisiones).
 *  6. Nombres de jugadores iguales (homónimos).
 *  7. Jugadores que cambian de equipo.
 *  8. Equipos con nombres históricos.
 *  9. Competiciones con nombres similares.
 * 10. Partidos de ida y vuelta.
 * 11. Partidos reprogramados.
 * 12. Colisiones entre temporadas (y amistosos vs oficiales).
 * 13. Coincidencias ambiguas.
 * 14. Identidades sin correspondencia Reep.
 * 15. Prevención de matching automático inseguro (nombre solo, fuzzy, Lucía `.includes()`).
 * 16. Reproducibilidad determinista de resultados.
 * 17. Resolución temporal histórica (sin leakage de transferencias futuras).
 * 18. Detección de conflictos entre proveedores.
 * 19. Integridad histórica preservada (116/116 SHA-256) y validez de identity_audit_report.json.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const norm = require('./identityNormalizer');
const { IdentityRegistry, RESOLUTION_STATUSES, canFeedPredictiveModels } = require('./identityRegistry');
const { ReepAdapter } = require('./reePAdapter');
const { CompetitionIdentityResolver } = require('./competitionIdentityResolver');
const { TeamIdentityResolver } = require('./teamIdentityResolver');
const { PlayerIdentityResolver } = require('./playerIdentityResolver');
const { MatchIdentityResolver } = require('./matchIdentityResolver');
const { runHistoricalIdentityAudit } = require('./identityAudit');
const { candidateNormalizer } = require('../../discovery/candidateNormalizer');
const observationTracker = require('../../prediction/observationTracker');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}\n     ${err.stack || err.message}`);
    failed++;
  }
}

const reep = new ReepAdapter();

console.log('\n=== TEST SUITE FASE B: ENTITY IDENTITY RESOLUTION (REEP INTEGRATION) ===\n');

// TEST 1: Normalización de nombres
test('1. Normalización determinista de nombres de personas, formato "Apellido, Nombre", equipos y competiciones', () => {
  const p1 = norm.normalizePersonName('Ebonog, Simon');
  const p2 = norm.normalizePersonName('Simon Ebonog');
  assert.strictEqual(p1.hasCommaFormat, true);
  assert.strictEqual(p1.normalized, 'simon ebonog');
  assert.strictEqual(p1.normalized, p2.normalized);
  assert.strictEqual(p1.tokenKey, p2.tokenKey);

  const t1 = norm.normalizeTeamName('Red Bull Bragantino (Equipo)');
  assert.strictEqual(t1.cleanedRaw, 'Red Bull Bragantino');
  assert.strictEqual(t1.normalized, 'red bull bragantino');

  const t2 = norm.normalizeTeamName('1. FC Köln');
  assert.strictEqual(t2.coreName, 'koln');

  const c1 = norm.normalizeCompetitionName("UEFA Women's Champions League");
  assert.strictEqual(c1.genderHint, 'F');
  const c2 = norm.normalizeCompetitionName('2. Bundesliga');
  assert.strictEqual(c2.divisionHint, 'TIER_2_PLUS');
});

// TEST 2: Manejo de acentos y caracteres especiales
test('2. Manejo exacto de acentos, diacríticos y transliteraciones especiales (ø, ß, ł, đ, ñ, ã, ü, ç)', () => {
  assert.strictEqual(norm.normalizeBaseText('FC Bayern München'), 'fc bayern munchen');
  assert.strictEqual(norm.normalizeBaseText('Søren Kierkegaard'), 'soren kierkegaard');
  assert.strictEqual(norm.normalizeBaseText('Preußen Münster'), 'preussen munster');
  assert.strictEqual(norm.normalizeBaseText('Łukasz Fabiański'), 'lukasz fabianski');
  assert.strictEqual(norm.normalizeBaseText('Edin Džeko'), 'edin dzeko');
  assert.strictEqual(norm.normalizeBaseText('Brasileirão Série A'), 'brasileirao serie a');
  assert.strictEqual(norm.normalizeBaseText('Trendyol Süper Lig'), 'trendyol super lig');
  assert.strictEqual(norm.normalizeBaseText('Atlético de Madrid'), 'atletico de madrid');
  assert.strictEqual(norm.normalizeBaseText('Đorđe Petrović'), 'dorde petrovic');
});

// TEST 3: Alias verificados
test('3. Alias previamente validados resuelven en Nivel 2/3 con contexto no conflictivo y enriquecen con Reep real', () => {
  const reg = new IdentityRegistry();
  reg.registerTeam({
    canonical_team_id: 'dar_team_bayern',
    source: 'statshub',
    source_team_id: 'bayern-munich.0bay01',
    official_name: 'Bayern Munich',
    country: 'Germany',
    gender: 'M',
    competition: 'Bundesliga',
    aliases: ['FC Bayern München', 'Bayern München', 'FC Bayern'],
    resolution_status: RESOLUTION_STATUSES.VERIFIED,
    identity_confidence: 0.99
  });

  const teamRes = new TeamIdentityResolver(reg, reep);
  const res = teamRes.resolve({ name: 'FC Bayern München', country: 'Germany', competition: 'Bundesliga' });
  assert.strictEqual(res.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(res.canonical_id, 'dar_team_bayern');
  assert.strictEqual(res.can_feed_models, true);
  assert.strictEqual(res.reep_id, 'rte09cffe6a3e617'); // Reep ID real de Bayern München Men
  assert(res.reep_bridges_count >= 10, 'Debe traer puentes reales de Reep');
});

// TEST 4: IDs externos duplicados (colisión + consolidación de slugs StatsHub)
test('4. Detección de colisión de ID externo duplicado y consolidación real de slugs StatsHub (.1pjm7hg y .1rlzdu3)', () => {
  const reg = new IdentityRegistry();
  // Colisión de mismo external_id asignado a dos entidades distintas
  reg.registerTeam({
    canonical_team_id: 'dar_team_a',
    source: 'opta', source_team_id: 't999',
    official_name: 'Club Alpha', country: 'England',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.95
  });
  const dup = reg.registerTeam({
    canonical_team_id: 'dar_team_b',
    source: 'opta', source_team_id: 't999',
    official_name: 'Club Beta', country: 'Spain',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.95
  });
  assert.strictEqual(dup.conflicts.length, 1);
  assert.strictEqual(dup.conflicts[0].type, 'EXTERNAL_ID_COLLISION');

  // Consolidación real de duplicado de slug StatsHub observado en research_candidates.json
  reg.registerPlayer({
    canonical_player_id: 'dar_player_gm',
    source: 'statshub',
    source_player_id: 'gustavo-marques-alves-dos-santos.1pjm7hg',
    full_name: 'Gustavo Marques Alves dos Santos',
    current_team_id: 'dar_team_rbb',
    team_name: 'Red Bull Bragantino',
    resolution_status: RESOLUTION_STATUSES.VERIFIED,
    identity_confidence: 0.95
  });
  const playerRes = new PlayerIdentityResolver(reg, reep);
  const res = playerRes.resolve({
    source: 'statshub',
    source_player_id: 'gustavo-marques.1pjm7hg',
    name: 'Gustavo Marques',
    team_name: 'Red Bull Bragantino'
  });
  assert.strictEqual(res.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(res.canonical_id, 'dar_player_gm');
  assert.strictEqual(res.statshub_slug_duplicate_detected, true);
  assert.strictEqual(res.source_id, 'gustavo-marques.1pjm7hg'); // Preserva ID original entrante
});

// TEST 5: IDs con prefijos similares (prevención de colisiones de CandidateNormalizer)
test('5. IDs canónicos SHA-256 eliminan colisiones de prefijos truncados (Remates vs Remates al arco, Manchester Utd vs City)', () => {
  // Reproducir la colisión real del sistema legado
  const legacyA = candidateNormalizer.generateCanonicalId({
    date: '2026-12-05', match: 'Arsenal vs Chelsea', player: 'Bukayo Saka', market: 'Remates', line: 'Más de 1.5'
  });
  const legacyB = candidateNormalizer.generateCanonicalId({
    date: '2026-12-05', match: 'Arsenal vs Chelsea', player: 'Bukayo Saka', market: 'Remates al arco', line: 'Más de 1.5'
  });
  assert.strictEqual(legacyA, legacyB, 'El sistema legado efectivamente colisiona Remates y Remates al arco');

  // Nuevo generador SHA-256 Fase B: cero colisiones
  const newA = norm.generateCollisionFreeCandidateId({
    dateUtc: '2026-12-05', canonicalMatchId: 'dar_match_001', canonicalEntityId: 'dar_player_saka', canonicalMarket: 'shots', line: 'over 1.5', selection: 'Bukayo Saka Over 1.5'
  });
  const newB = norm.generateCollisionFreeCandidateId({
    dateUtc: '2026-12-05', canonicalMatchId: 'dar_match_001', canonicalEntityId: 'dar_player_saka', canonicalMarket: 'shotsOnTarget', line: 'over 1.5', selection: 'Bukayo Saka Over 1.5'
  });
  assert.notStrictEqual(newA, newB);

  const matchIdUtd = norm.generateCanonicalId('match', ['2026-12-05', 'Manchester United vs Arsenal']);
  const matchIdCity = norm.generateCanonicalId('match', ['2026-12-05', 'Manchester City vs Chelsea']);
  assert.notStrictEqual(matchIdUtd, matchIdCity);
});

// TEST 6: Nombres de jugadores iguales (homónimos)
test('6. Jugadores homónimos exactos se marcan AMBIGUOUS sin atributo diferenciador y se desambiguan con DOB o club', () => {
  const reg = new IdentityRegistry();
  reg.registerPlayer({
    canonical_player_id: 'dar_p_bg1',
    source: 'statshub', source_player_id: 'bruno-gomes.198ch3a',
    full_name: 'Bruno Gomes', nationality: 'Brazil', date_of_birth: '2001-04-04',
    current_team_id: 'dar_team_inter_bra', team_name: 'Internacional',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });
  reg.registerPlayer({
    canonical_player_id: 'dar_p_bg2',
    source: 'statshub', source_player_id: 'bruno-gomes.9other2',
    full_name: 'Bruno Gomes', nationality: 'Brazil', date_of_birth: '1996-07-19',
    current_team_id: 'dar_team_other', team_name: 'Al-Batin',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });

  const playerRes = new PlayerIdentityResolver(reg, reep);

  // Sin DOB ni club -> AMBIGUOUS (bloqueado para modelos)
  const amb = playerRes.resolve({ name: 'Bruno Gomes', nationality: 'Brazil' });
  assert.strictEqual(amb.resolution_status, RESOLUTION_STATUSES.AMBIGUOUS);
  assert.strictEqual(amb.can_feed_models, false);
  assert.strictEqual(amb.candidate_shortlist.length, 2);

  // Con DOB exacta -> VERIFIED al jugador correcto
  const exactDob = playerRes.resolve({ name: 'Bruno Gomes', nationality: 'Brazil', date_of_birth: '2001-04-04' });
  assert.strictEqual(exactDob.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(exactDob.canonical_id, 'dar_p_bg1');
  assert.strictEqual(exactDob.can_feed_models, true);
});

// TEST 7: Jugadores que cambian de equipo
test('7. Jugadores transferidos conservan historial completo y no asignan estadísticas pasadas al club actual', () => {
  const reg = new IdentityRegistry();
  reg.registerPlayer({
    canonical_player_id: 'dar_p_mbappe',
    source: 'statshub', source_player_id: 'kylian-mbappe.0mbap01',
    full_name: 'Kylian Mbappé', nationality: 'France', date_of_birth: '1998-12-20',
    current_team_id: 'dar_team_rma', team_name: 'Real Madrid',
    temporal_affiliations: [
      { team_id: 'dar_team_psg', team_name: 'Paris Saint-Germain', competition_id: 'ligue-1', season: '2023/24', valid_from: '2017-08-31T00:00:00Z', valid_to: '2024-06-30T23:59:59Z', recorded_at_utc: '2017-09-01T00:00:00Z' },
      { team_id: 'dar_team_rma', team_name: 'Real Madrid', competition_id: 'laliga', season: '2024/25', valid_from: '2024-07-01T00:00:00Z', valid_to: null, recorded_at_utc: '2024-07-01T00:00:00Z' }
    ],
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });

  const playerRes = new PlayerIdentityResolver(reg, reep);

  // Partido en febrero 2024 con PSG -> VERIFIED con team_at_match_date = PSG
  const pastPsg = playerRes.resolve({
    name: 'Kylian Mbappe', team_name: 'Paris Saint-Germain', match_date_utc: '2024-02-14T20:00:00Z'
  });
  assert.strictEqual(pastPsg.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(pastPsg.team_at_match_date, 'dar_team_psg');

  // Intentar asignar ese mismo partido de feb 2024 a Real Madrid -> REJECTED por conflicto temporal
  const wrongPastClub = playerRes.resolve({
    name: 'Kylian Mbappe', team_name: 'Real Madrid', match_date_utc: '2024-02-14T20:00:00Z'
  });
  assert.strictEqual(wrongPastClub.resolution_status, RESOLUTION_STATUSES.REJECTED);
  assert(wrongPastClub.conflicts.some(c => c.code === 'HARD_TEAM_AT_DATE_CONFLICT'));
});

// TEST 8: Equipos con nombres históricos
test('8. Equipos con nombres históricos vs actuales (Steaua Bucuresti -> FCSB, Ambrosiana-Inter -> Inter Milan)', () => {
  const reg = new IdentityRegistry();
  reg.registerTeam({
    canonical_team_id: 'dar_team_fcsb',
    source: 'statshub', source_team_id: 'fcsb.0fcsb01',
    official_name: 'FCSB', country: 'ROU', gender: 'M', competition: 'SuperLiga',
    aliases: ['FC FCSB'], historical_names: ['Steaua Bucuresti', 'FC Steaua Bucuresti'],
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });
  reg.registerTeam({
    canonical_team_id: 'dar_team_inter',
    source: 'statshub', source_team_id: 'inter.0inter1',
    official_name: 'Inter Milan', country: 'Italy', gender: 'M', competition: 'Serie A',
    aliases: ['Internazionale', 'Inter'], historical_names: ['Ambrosiana-Inter'],
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });

  const teamRes = new TeamIdentityResolver(reg, reep);
  const fcsb = teamRes.resolve({ name: 'Steaua Bucuresti', country: 'ROU', competition: 'SuperLiga' });
  assert.strictEqual(fcsb.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(fcsb.canonical_id, 'dar_team_fcsb');
  assert.strictEqual(fcsb.matched_historical_name, true);

  const inter = teamRes.resolve({ name: 'Ambrosiana-Inter', country: 'Italy', competition: 'Serie A' });
  assert.strictEqual(inter.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(inter.canonical_id, 'dar_team_inter');
  assert.strictEqual(inter.matched_historical_name, true);
});

// TEST 9: Competiciones con nombres similares y separación de namespaces
test('9. Competiciones similares (Bundesliga vs 2. Bundesliga vs Austrian Bundesliga, Serie A ITA vs BRA, UCL M vs F, namespaces)', () => {
  const reg = new IdentityRegistry();
  reg.registerCompetition({
    canonical_competition_id: 'dar_c_bl1', source: 'statshub', source_competition_id: 'bundesliga.19a8rva',
    official_name: 'Bundesliga', country: 'Germany', gender: 'M', tier: 1,
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });
  reg.registerCompetition({
    canonical_competition_id: 'dar_c_bl2', source: 'statshub', source_competition_id: '2-bundesliga.01t3c53',
    official_name: '2. Bundesliga', country: 'Germany', gender: 'M', tier: 2,
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });
  reg.registerCompetition({
    canonical_competition_id: 'dar_c_sa_it', source: 'statshub', source_competition_id: 'serie-a.17atem7',
    official_name: 'Serie A', country: 'Italy', gender: 'M', tier: 1,
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });
  reg.registerCompetition({
    canonical_competition_id: 'dar_c_sa_br', source: 'statshub', source_competition_id: 'brasileirao-serie-a.1ap1kr4',
    official_name: 'Brasileirão Série A', country: 'Brazil', gender: 'M', tier: 1,
    aliases: ['Serie A'],
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });
  // Verificar separación de namespace: stageId 'laliga.11gsq3d' vs competitionId 'league-one.11gsq3d'
  reg.registerCompetition({
    canonical_competition_id: 'dar_c_l1', source: 'statshub', source_competition_id: 'league-one.11gsq3d',
    source_namespace: 'competition', official_name: 'League One', country: 'England', tier: 3,
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });

  const compRes = new CompetitionIdentityResolver(reg, reep);

  // Austrian Bundesliga JAMÁS debe mapear a Bundesliga alemana
  const aut = compRes.resolve({ name: 'Austrian Bundesliga', country: 'Austria' });
  assert.notStrictEqual(aut.canonical_id, 'dar_c_bl1');

  // Serie A sin país -> AMBIGUOUS (existen Italia y Brasil)
  const saAmb = compRes.resolve({ name: 'Serie A' });
  assert.strictEqual(saAmb.resolution_status, RESOLUTION_STATUSES.AMBIGUOUS);

  // Serie A + Italy -> Italia; Serie A + Brazil -> Brasil
  const saIt = compRes.resolve({ name: 'Serie A', country: 'Italy' });
  assert.strictEqual(saIt.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(saIt.canonical_id, 'dar_c_sa_it');

  const saBr = compRes.resolve({ name: 'Serie A', country: 'Brazil' });
  assert.strictEqual(saBr.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(saBr.canonical_id, 'dar_c_sa_br');

  // Namespace 'stage' NO colisiona con namespace 'competition'
  const stageLookup = compRes.resolve({ source: 'statshub', namespace: 'stage', source_competition_id: 'league-one.11gsq3d' });
  assert.notStrictEqual(stageLookup.resolution_status, RESOLUTION_STATUSES.VERIFIED);
});

// TEST 10: Partidos de ida y vuelta
test('10. Partidos de ida y vuelta (equipos invertidos o distinto leg) se mantienen estrictamente separados', () => {
  const reg = new IdentityRegistry();
  reg.registerMatch({
    canonical_match_id: 'dar_m_ucl_leg1',
    source: 'statshub', source_match_id: 'rma-mci-leg1.001',
    home_team_id: 'dar_team_rma', away_team_id: 'dar_team_mci',
    home_team_name: 'Real Madrid', away_team_name: 'Manchester City',
    competition_id: 'dar_c_ucl', competition_name: 'UEFA Champions League',
    competition_type: 'official', season: '2026/27', round: 'Quarter-Finals', leg: 'leg1',
    kickoff_utc: '2027-04-07T19:00:00Z', status: 'finished',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });

  const matchRes = new MatchIdentityResolver(reg, reep);

  // Mismo partido de ida reportado por otro proveedor (Opta, +15min) -> VERIFIED mismo canonical_match_id
  const crossProvider = matchRes.resolve({
    source: 'opta', source_match_id: 'opta_99881',
    home_team_id: 'dar_team_rma', away_team_id: 'dar_team_mci',
    competition_id: 'dar_c_ucl', competition_type: 'official', season: '2026/27', leg: 'leg1',
    kickoff_utc: '2027-04-07T19:15:00Z'
  });
  assert.strictEqual(crossProvider.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(crossProvider.canonical_id, 'dar_m_ucl_leg1');
  assert.strictEqual(crossProvider.match_relation, 'CROSS_PROVIDER_SAME_MATCH');

  // Partido de vuelta (local/visitante invertidos, 7 días después) -> NO colisiona con la ida
  const leg2 = matchRes.resolve({
    source: 'opta', source_match_id: 'opta_99882',
    home_team_id: 'dar_team_mci', away_team_id: 'dar_team_rma',
    competition_id: 'dar_c_ucl', competition_type: 'official', season: '2026/27', leg: 'leg2',
    kickoff_utc: '2027-04-14T19:00:00Z'
  });
  assert.strictEqual(leg2.resolution_status, RESOLUTION_STATUSES.UNRESOLVED);
  assert.strictEqual(leg2.match_relation, 'NEW_DISTINCT_MATCH');
  assert(leg2.distinct_collisions_prevented.some(x => x.reason.includes('REVERSED_HOME_AWAY')));
});

// TEST 11: Partidos reprogramados
test('11. Partidos reprogramados (postponed -> rescheduled en misma jornada) se vinculan preservando fecha original', () => {
  const reg = new IdentityRegistry();
  reg.registerMatch({
    canonical_match_id: 'dar_m_everton_liv',
    source: 'statshub', source_match_id: 'eve-liv.001',
    home_team_id: 'dar_team_eve', away_team_id: 'dar_team_liv',
    competition_id: 'dar_c_pl', competition_type: 'official',
    season: '2026/27', round: 'Round 15',
    kickoff_utc: '2026-12-07T12:30:00Z', status: 'postponed',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });

  const matchRes = new MatchIdentityResolver(reg, reep);
  const resched = matchRes.resolve({
    source: 'fotmob', source_match_id: 'fm_77441',
    home_team_id: 'dar_team_eve', away_team_id: 'dar_team_liv',
    competition_id: 'dar_c_pl', competition_type: 'official',
    season: '2026/27', round: 'Round 15',
    kickoff_utc: '2026-12-18T19:30:00Z', status: 'rescheduled', is_rescheduled_update: true
  });
  assert.strictEqual(resched.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(resched.canonical_id, 'dar_m_everton_liv');
  assert.strictEqual(resched.match_relation, 'RESCHEDULED_MATCH');
  assert.strictEqual(resched.original_kickoff_utc, '2026-12-07T12:30:00Z');
});

// TEST 12: Colisiones entre temporadas y amistosos vs oficiales
test('12. Prevención de colisiones entre temporadas distintas, amistosos vs oficiales y consultas sin contexto', () => {
  const reg = new IdentityRegistry();
  reg.registerMatch({
    canonical_match_id: 'dar_m_ars_che_2526',
    source: 'statshub', source_match_id: 'ars-che-2526.001',
    home_team_id: 'dar_team_ars', away_team_id: 'dar_team_che',
    competition_id: 'dar_c_pl', competition_type: 'official',
    season: '2025/26', kickoff_utc: '2025-12-05T15:00:00Z', status: 'finished',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });

  const matchRes = new MatchIdentityResolver(reg, reep);

  // Mismo partido en temporada 2026/27 -> distinto partido
  const nextSeason = matchRes.resolve({
    home_team_id: 'dar_team_ars', away_team_id: 'dar_team_che',
    competition_id: 'dar_c_pl', competition_type: 'official',
    season: '2026/27', kickoff_utc: '2026-12-05T15:00:00Z'
  });
  assert.strictEqual(nextSeason.resolution_status, RESOLUTION_STATUSES.UNRESOLVED);
  assert(nextSeason.distinct_collisions_prevented.some(x => x.reason.includes('DIFFERENT_SEASON')));

  // Amistoso entre mismos equipos en misma fecha -> distinto partido
  const friendly = matchRes.resolve({
    home_team_id: 'dar_team_ars', away_team_id: 'dar_team_che',
    competition_id: 'dar_c_pl', competition_type: 'friendly',
    season: '2025/26', kickoff_utc: '2025-12-05T15:00:00Z'
  });
  assert.strictEqual(friendly.resolution_status, RESOLUTION_STATUSES.UNRESOLVED);
  assert(friendly.distinct_collisions_prevented.some(x => x.reason.includes('COMPETITION_TYPE_MISMATCH')));

  // Solo nombres de equipos sin competición/temporada/kickoff -> bloqueado (§7)
  const namesOnly = matchRes.resolve({ home_team_name: 'Arsenal', away_team_name: 'Chelsea' });
  assert.strictEqual(namesOnly.resolution_status, RESOLUTION_STATUSES.UNRESOLVED);
  assert.strictEqual(namesOnly.match_relation, 'INSUFFICIENT_MATCH_CONTEXT');
});

// TEST 13: Coincidencias ambiguas
test('13. Coincidencias ambiguas en Reep real ("Arsenal" sin país -> ENG/BLR/ARG) bloqueadas para modelos predictivos', () => {
  const reg = new IdentityRegistry();
  const teamRes = new TeamIdentityResolver(reg, reep);
  const res = teamRes.resolve({ name: 'Arsenal' }); // Sin país ni competición
  assert.strictEqual(res.resolution_status, RESOLUTION_STATUSES.AMBIGUOUS);
  assert.strictEqual(res.can_feed_models, false);
  assert.strictEqual(res.requires_manual_review, true);
  assert(res.candidate_shortlist.length >= 2, 'Reep real contiene múltiples Arsenal (ENG, ARG, BLR, etc.)');
});

// TEST 14: Identidades sin correspondencia Reep
test('14. Identidades sin correspondencia en Reep preservan StatsHub ID original y nunca inventan reep_id', () => {
  const reg = new IdentityRegistry();
  reg.registerPlayer({
    canonical_player_id: 'dar_p_unlisted',
    source: 'statshub', source_player_id: 'jugador-ficticio-xyz.9abc123',
    full_name: 'Xyzzy Qwertyson', nationality: 'Argentina',
    current_team_id: 'dar_team_local', team_name: 'Club Local Ficticio',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.95
  });

  const playerRes = new PlayerIdentityResolver(reg, reep);
  const byId = playerRes.resolve({ source: 'statshub', source_player_id: 'jugador-ficticio-xyz.9abc123', name: 'Xyzzy Qwertyson' });
  assert.strictEqual(byId.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(byId.source_id, 'jugador-ficticio-xyz.9abc123');
  assert.strictEqual(byId.reep_id, null);

  const unknown = playerRes.resolve({ name: 'Nombre Totalmente Inexistente ZZZ' });
  assert.strictEqual(unknown.resolution_status, RESOLUTION_STATUSES.UNRESOLVED);
  assert.strictEqual(unknown.reep_id, null);
  assert.strictEqual(unknown.can_feed_models, false);
});

// TEST 15: Prevención de matching automático inseguro
test('15. Prevención de matching automático inseguro: nombre solo nunca VERIFIED, fuzzy nunca VERIFIED, Lucía sin .includes()', () => {
  const reg = new IdentityRegistry();
  reg.registerPlayer({
    canonical_player_id: 'dar_p_rice',
    source: 'statshub', source_player_id: 'declan-rice.0rice01',
    full_name: 'Declan Rice', nationality: 'England', date_of_birth: '1999-01-14',
    current_team_id: 'dar_team_ars', team_name: 'Arsenal',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });
  const playerRes = new PlayerIdentityResolver(reg, reep);

  // Nombre solo en registro/Reep sin atributo independiente -> NO puede ser VERIFIED (máx PROBABLE)
  const nameOnlyReep = new PlayerIdentityResolver(new IdentityRegistry(), reep).resolve({ name: 'Declan Rice' });
  assert.notStrictEqual(nameOnlyReep.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(canFeedPredictiveModels(nameOnlyReep), false);

  // Coincidencia fuzzy -> jamás VERIFIED
  const fuzzy = playerRes.resolve({ name: 'Declen Ryce', nationality: 'England' });
  assert.notStrictEqual(fuzzy.resolution_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(fuzzy.can_feed_models, false);

  // Reemplazo seguro de Lucía bloquea falsos vetos por substring
  const silvaCheck = playerRes.matchPlayerAgainstRosterItem({ name: 'Silva' }, { name: 'Bernardo Silva' });
  assert.strictEqual(silvaCheck.matched, false);
  assert.strictEqual(silvaCheck.status, RESOLUTION_STATUSES.AMBIGUOUS);

  const rodriCheck = playerRes.matchPlayerAgainstRosterItem({ name: 'Rodri' }, { name: 'Rodrigo Hernandez' });
  assert.strictEqual(rodriCheck.matched, false);

  // Pero sí permite match exacto por token StatsHub incluso si el nombre varía
  const tokenCheck = playerRes.matchPlayerAgainstRosterItem(
    { name: 'Gustavo Marques', playerId: 'gustavo-marques.1pjm7hg' },
    { name: 'Gustavo Marques Alves dos Santos', playerId: 'gustavo-marques-alves-dos-santos.1pjm7hg' }
  );
  assert.strictEqual(tokenCheck.matched, true);
  assert.strictEqual(tokenCheck.status, RESOLUTION_STATUSES.VERIFIED);
});

// TEST 16: Reproducibilidad de resultados
test('16. Reproducibilidad determinista: dos ejecuciones independientes producen exactamente las mismas métricas y estados', () => {
  const r1 = runHistoricalIdentityAudit({ reepAdapter: reep });
  const r2 = runHistoricalIdentityAudit({ reepAdapter: reep });

  assert.deepStrictEqual(r1.historicalReconciliationCounts, r2.historicalReconciliationCounts);
  assert.deepStrictEqual(r1.qualityMetrics.statusDistributionAllEntities, r2.qualityMetrics.statusDistributionAllEntities);
  assert.deepStrictEqual(r1.qualityMetrics.reepCoverageByType, r2.qualityMetrics.reepCoverageByType);
  assert.deepStrictEqual(r1.qualityMetrics.duplicatesDetected, r2.qualityMetrics.duplicatesDetected);
  assert.strictEqual(r1.finalDecision.classification, r2.finalDecision.classification);
});

// TEST 17: Resolución temporal histórica con protección anti-leakage
test('17. Resolución temporal histórica bloquea transferencias posteriores al cutoff y detecta asignaciones club-jugador inválidas', () => {
  const reg = new IdentityRegistry();
  reg.registerPlayer({
    canonical_player_id: 'dar_p_banzuzi',
    source: 'statshub', source_player_id: 'ezechiel-banzuzi.0banz01',
    full_name: 'Ezechiel Banzuzi', nationality: 'Netherlands',
    current_team_id: 'dar_team_rbl', team_name: 'RB Leipzig',
    temporal_affiliations: [
      { team_id: 'dar_team_ohl', team_name: 'OH Leuven', competition_id: 'pro-league', season: '2024/25', valid_from: '2023-07-01T00:00:00Z', valid_to: '2025-06-30T23:59:59Z', recorded_at_utc: '2023-07-01T00:00:00Z' },
      { team_id: 'dar_team_rbl', team_name: 'RB Leipzig', competition_id: 'bundesliga', season: '2025/26', valid_from: '2025-07-01T00:00:00Z', valid_to: null, recorded_at_utc: '2025-07-01T00:00:00Z' }
    ],
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });

  // Anti-leakage: evaluar predicción con cutoff 2025-01-15 (antes del fichaje de julio 2025)
  const affPast = reg.resolvePlayerAffiliationAtDate('dar_p_banzuzi', '2025-01-15T18:00:00Z', {
    asOfCutoffUtc: '2025-01-15T00:00:00Z'
  });
  assert.strictEqual(affPast.found, true);
  assert.strictEqual(affPast.team_at_match_date, 'dar_team_ohl');
  assert.strictEqual(affPast.leakedBlockedCount, 1, 'La transferencia futura de julio 2025 debe quedar bloqueada por el cutoff');

  // Intentar validar a Banzuzi en RB Leipzig en enero 2025 -> REJECTED
  const playerRes = new PlayerIdentityResolver(reg, reep);
  const badAssign = playerRes.resolve({
    name: 'Ezechiel Banzuzi',
    team_name: 'RB Leipzig',
    match_date_utc: '2025-01-15T18:00:00Z',
    as_of_cutoff_utc: '2025-01-15T00:00:00Z'
  });
  assert.strictEqual(badAssign.resolution_status, RESOLUTION_STATUSES.REJECTED);
  assert(badAssign.conflicts.some(c => c.code === 'HARD_TEAM_AT_DATE_CONFLICT'));
});

// TEST 18: Detección de conflictos entre proveedores
test('18. Detección de conflictos entre proveedores (país, género M vs F, DOB, competición en mismo matchId)', () => {
  const reg = new IdentityRegistry();
  reg.registerTeam({
    canonical_team_id: 'dar_t_roma_m',
    source: 'statshub', source_team_id: 'as-roma.0roma01',
    official_name: 'AS Roma', country: 'Italy', gender: 'M', competition: 'Serie A',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });
  reg.registerPlayer({
    canonical_player_id: 'dar_p_kane',
    source: 'statshub', source_player_id: 'harry-kane.0kane01',
    full_name: 'Harry Kane', nationality: 'England', date_of_birth: '1993-07-28',
    current_team_id: 'dar_team_bayern', team_name: 'Bayern Munich',
    resolution_status: RESOLUTION_STATUSES.VERIFIED, identity_confidence: 0.99
  });

  // Conflicto de género: AS Roma Femenino vs AS Roma Masculino
  const teamRes = new TeamIdentityResolver(reg, reep);
  const genderConflict = teamRes.resolve({
    source: 'statshub', source_team_id: 'as-roma.0roma01', name: 'AS Roma Women', gender: 'F', country: 'Italy'
  });
  assert.strictEqual(genderConflict.resolution_status, RESOLUTION_STATUSES.REJECTED);
  assert(genderConflict.conflicts.some(c => c.code === 'HARD_GENDER_CONFLICT'));

  // Conflicto de fecha de nacimiento entre proveedores
  const playerRes = new PlayerIdentityResolver(reg, reep);
  const dobConflict = playerRes.resolve({
    source: 'statshub', source_player_id: 'harry-kane.0kane01', name: 'Harry Kane', date_of_birth: '1999-01-01'
  });
  assert.strictEqual(dobConflict.resolution_status, RESOLUTION_STATUSES.REJECTED);
  assert(dobConflict.conflicts.some(c => c.code === 'HARD_DOB_CONFLICT'));

  // Conflicto de país en puente Reep directo
  const reepConflict = teamRes.resolve({ reep_id: 'rt13f99514be4cfd', country: 'Argentina' }); // Arsenal ENG vs ARG
  assert.strictEqual(reepConflict.resolution_status, RESOLUTION_STATUSES.REJECTED);
  assert(reepConflict.conflicts.some(c => c.code === 'HARD_COUNTRY_CONFLICT'));
});

// TEST 19: Integridad histórica 116/116 SHA-256 y consistencia de reporte Fase B
test('19. Integridad histórica preservada (116/116 SHA-256 intactos, 0 alterados) y consistencia del reporte Fase B', () => {
  const integrity = observationTracker.verifyIntegrity();
  assert(integrity.intactCount >= 116, `Se esperaban >=116 intactos, hallados ${integrity.intactCount}`);
  assert.strictEqual(integrity.alteredCount, 0, `Se detectaron ${integrity.alteredCount} hashes alterados`);

  const reportPath = path.join(__dirname, 'identity_audit_report.json');
  if (fs.existsSync(reportPath)) {
    const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.strictEqual(rep.isolationGuarantee.productionBlocked, true);
    assert.strictEqual(rep.isolationGuarantee.statshubOriginalIdsPreserved, true);
    assert.strictEqual(rep.precisionRecallBenchmark.precision, 1.0);
    assert.strictEqual(rep.precisionRecallBenchmark.falsePositiveRate, 0.0);
    assert(['PROMISING', 'INCONCLUSIVE', 'REJECTED'].includes(rep.finalDecision.classification));
  }
});

console.log(`\n=== RESULTADO FASE B (IDENTITY RESOLUTION): ${passed} PASS | ${failed} FAIL ===\n`);
if (failed > 0) process.exit(1);
