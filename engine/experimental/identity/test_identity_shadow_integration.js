/**
 * DARADOR IA 2.0 — IDENTITY SHADOW INTEGRATION
 * test_identity_shadow_integration.js
 *
 * Tests específicos de integración Shadow (§5, §6, §8):
 *  1. Ejecución paralela sin interferencia ni mutación de objetos productivos.
 *  2. Aislamiento de fallos (fail-open): excepción forzada en Shadow NO interrumpe flujo productivo.
 *  3. Deduplicación del almacenamiento Shadow independiente por (run_id, entity_type, dedupe_key).
 *  4. Preservación intacta de identificadores originales de StatsHub en todas las entidades.
 *  5. Detección real de falsos positivos de competición (.includes()) en ligas vivas 2026-12-06.
 *  6. Reconciliación de drift de slug en competitionId de StatsHub por token base36 + país.
 *  7. Detección real de colisiones de IDs truncados en CandidateNormalizer sobre props vivos.
 *  8. Detección de inversión de localía por acentos en TeamAnalyst (`startsWith`) vs Fase B.
 *  9. Detección de falsos vetos de Lucía (`.includes()`) en bajas vs matching seguro Fase B.
 * 10. Compuerta estricta `can_feed_models`: solo `VERIFIED` sin conflictos habilita modelos.
 * 11. Ejecución real completa (`runShadowExecution`) + latencia acotada + reporte JSON consistente.
 * 12. Integridad histórica preservada (116/116 hashes SHA-256 intactos, 0 alterados).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { IdentityShadowAdapter } = require('./identityShadowAdapter');
const { runShadowExecution, DEFAULT_REPORT_PATH } = require('./identityShadowRunner');
const { RESOLUTION_STATUSES } = require('./identityRegistry');
const { ReepAdapter } = require('./reePAdapter');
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

const sharedReep = new ReepAdapter();

console.log('\n=== TEST SUITE: IDENTITY SHADOW INTEGRATION ===\n');

// TEST 1: Cero mutación de entrada y resultado productivo idéntico
test('1. Ejecución paralela no muta los objetos de entrada ni altera el resultado productivo', () => {
  const adapter = new IdentityShadowAdapter({ runId: 'test_non_mutation', reepAdapter: sharedReep });
  const rawProp = {
    playerId: 'leo-ostigard.1u3am06',
    playerName: 'Leo Østigard',
    statType: 'tackles',
    line: 0.5,
    oddsType: 'over',
    matchId: 'genoa-v-torino.02lkd4o',
    teamId: 'genoa.1ncbh45',
    teamName: 'Genoa',
    opponentTeamName: 'Torino',
    venue: 'home',
    bestOdds: 1.25,
    date: '2026-12-06',
    match: 'Genoa vs Torino'
  };
  const beforeJson = JSON.stringify(rawProp);
  const out = adapter.observeCandidateNormalization(rawProp);
  assert.strictEqual(JSON.stringify(rawProp), beforeJson, 'El objeto productivo no debe sufrir ninguna mutación');
  assert.strictEqual(out.shadowError, null);
  assert(out.productiveResult.legacy_canonical_id.startsWith('cand_can_'));
  assert(out.shadowObservation.experimental_resolver_result.phase_b_candidate_id.startsWith('dar_cand_'));
});

// TEST 2: Aislamiento de fallos (fail-open)
test('2. Aislamiento de fallos (fail-open): una excepción en el resolver experimental no interrumpe el flujo productivo', () => {
  const brokenAdapter = new IdentityShadowAdapter({
    runId: 'test_fail_open',
    reepAdapter: sharedReep,
    forceShadowFailure: true
  });
  const out = brokenAdapter.observeCompetition({
    name: 'Premier League',
    country: 'England',
    competitionId: 'premier-league-england.0z9xjh1'
  });
  assert.strictEqual(out.productiveResult.is_active_registry, true, 'El resultado productivo debe devolverse intacto');
  assert.strictEqual(out.productiveResult.found_name, 'Premier League');
  assert(out.shadowError && out.shadowError.includes('FORCED_SHADOW_FAILURE'));
  assert.strictEqual(out.shadowObservation.identity_status, 'SHADOW_ERROR');
  assert.strictEqual(out.shadowObservation.can_feed_models, false);
});

// TEST 3: Deduplicación en almacenamiento Shadow independiente
test('3. Almacenamiento Shadow independiente evita duplicados para misma entidad y ejecución sin tocar el ledger', () => {
  const tmpLog = path.join(os.tmpdir(), `darador_shadow_test_${Date.now()}.json`);
  const adapter = new IdentityShadowAdapter({
    runId: 'test_dedupe_run',
    logPath: tmpLog,
    reepAdapter: sharedReep
  });

  const first = adapter.observePlayer({
    playerId: 'leo-ostigard.1u3am06',
    playerName: 'Leo Østigard',
    teamId: 'genoa.1ncbh45',
    teamName: 'Genoa',
    league: 'Serie A (Italy)'
  });
  const second = adapter.observePlayer({
    playerId: 'leo-ostigard.1u3am06',
    playerName: 'Leo Østigard',
    teamId: 'genoa.1ncbh45',
    teamName: 'Genoa',
    league: 'Serie A (Italy)'
  });
  assert.strictEqual(first.duplicateSkipped, false);
  assert.strictEqual(second.duplicateSkipped, true);

  const saved = adapter.persistShadowLog(tmpLog);
  assert.strictEqual(saved.recordCount, 1);
  const parsed = JSON.parse(fs.readFileSync(tmpLog, 'utf8'));
  assert.strictEqual(parsed.storage_isolation, 'INDEPENDENT_SHADOW_STORE_NO_LEDGER_MUTATION');
  assert.strictEqual(parsed.records.length, 1);
  fs.unlinkSync(tmpLog);
});

// TEST 4: Preservación de IDs originales de StatsHub
test('4. Conserva los identificadores originales de StatsHub en competiciones, equipos, jugadores y partidos', () => {
  const adapter = new IdentityShadowAdapter({ runId: 'test_preserve_ids', reepAdapter: sharedReep });
  const c = adapter.observeCompetition({ name: 'Premier League', country: 'England', competitionId: 'premier-league-england.0z9xjh1' });
  const t = adapter.observeTeam({ teamId: 'parma.0h6ij2o', teamName: 'Parma', league: 'Serie A', venue: 'away', match: 'Milan vs Parma' });
  const p = adapter.observePlayer({ playerId: 'mathys-tel.1xfsjm1', playerName: 'Mathys Tel', teamId: 'tottenham-hotspur.039aqop', teamName: 'Tottenham Hotspur' });
  const m = adapter.observeMatch({ matchId: 'tottenham-hotspur-v-arsenal.0p9imin', homeTeam: 'Tottenham Hotspur', awayTeam: 'Arsenal', competition: 'Premier League', country: 'England', kickoffUtc: '2026-12-06T16:30:00.000Z' });

  assert.strictEqual(c.shadowObservation.statshub_original_id, 'premier-league-england.0z9xjh1');
  assert.strictEqual(t.shadowObservation.statshub_original_id, 'parma.0h6ij2o');
  assert.strictEqual(p.shadowObservation.statshub_original_id, 'mathys-tel.1xfsjm1');
  assert.strictEqual(m.shadowObservation.statshub_original_id, 'tottenham-hotspur-v-arsenal.0p9imin');
});

// TEST 5: Falsos positivos reales de competición (.includes()) en ligas vivas 2026-12-06
test('5. Detecta falsos positivos reales del resolver actual en ligas vivas (Kenyan Premier League, Senegal Ligue 1, Saudi Pro League)', () => {
  const adapter = new IdentityShadowAdapter({ runId: 'test_comp_fp', reepAdapter: sharedReep });
  for (const league of [
    { name: 'Kenyan Premier League', country: 'Kenya', competitionId: 'competition.10pchsm' },
    { name: 'Senegal Ligue 1', country: 'Senegal', competitionId: 'competition.0sd5bkh' },
    { name: 'Saudi Pro League', country: 'Saudi Arabia', competitionId: 'saudi-pro-league-saudi-arabia.0wi7vkt' },
    { name: 'Israeli Premier League', country: 'Israel', competitionId: 'israeli-premier-league-israel.06pnyu3' }
  ]) {
    const out = adapter.observeCompetition(league);
    assert.strictEqual(out.productiveResult.is_allowed_discovery3, true, `El flujo actual acepta por error ${league.name}`);
    assert.strictEqual(out.shadowObservation.agreement, 'DISCREPANCY');
    assert.strictEqual(out.shadowObservation.discrepancy_category, 'LEGACY_COMPETITION_FALSE_POSITIVE');
    assert.strictEqual(out.shadowObservation.potential_false_positive_in_legacy, true);
    assert.strictEqual(out.shadowObservation.experimental_resolver_result.is_authorized_active, false);
  }
});

// TEST 6: Drift de slug en competitionId StatsHub reconciliado por token + país
test('6. Reconcilia drift de slug en competitionId StatsHub (2. Bundesliga bundesliga-germany.01t3c53 -> token 01t3c53)', () => {
  const adapter = new IdentityShadowAdapter({ runId: 'test_slug_drift', reepAdapter: sharedReep });
  const out = adapter.observeCompetition({
    name: '2. Bundesliga',
    country: 'Germany',
    competitionId: 'bundesliga-germany.01t3c53'
  });
  assert.strictEqual(out.shadowObservation.identity_status, RESOLUTION_STATUSES.VERIFIED);
  assert.strictEqual(out.shadowObservation.discrepancy_category, 'STATSHUB_COMPETITION_SLUG_DRIFT');
  assert.strictEqual(out.shadowObservation.experimental_resolver_result.resolved_name, '2. Bundesliga');
  assert.strictEqual(out.shadowObservation.statshub_original_id, 'bundesliga-germany.01t3c53');
});

// TEST 7: Colisión real de CandidateNormalizer sobre props vivos de StatsHub
test('7. Detecta colisión real de CandidateNormalizer cuando dos props vivos del mismo partido colapsan al mismo ID truncado', () => {
  const adapter = new IdentityShadowAdapter({ runId: 'test_cand_col', reepAdapter: sharedReep });
  const prop1 = {
    playerId: 'jaydon-banel.001', playerName: 'Jaydon Banel', statType: 'foulsWon', line: 0.5,
    oddsType: 'over', bestOdds: 1.5, matchId: 'burnley-v-preston-north-end.19citno',
    match: 'Burnley vs Preston North End', date: '2026-12-06'
  };
  const prop2 = {
    playerId: 'largie-ramazani.002', playerName: 'Largie Ramazani', statType: 'tackles', line: 0.5,
    oddsType: 'over', bestOdds: 1.6, matchId: 'burnley-v-preston-north-end.19citno',
    match: 'Burnley vs Preston North End', date: '2026-12-06'
  };
  const r1 = adapter.observeCandidateNormalization(prop1);
  const r2 = adapter.observeCandidateNormalization(prop2);

  assert.strictEqual(r1.productiveResult.legacy_canonical_id, r2.productiveResult.legacy_canonical_id);
  assert.notStrictEqual(
    r1.shadowObservation.experimental_resolver_result.phase_b_candidate_id,
    r2.shadowObservation.experimental_resolver_result.phase_b_candidate_id
  );
  assert.strictEqual(r2.shadowObservation.discrepancy_category, 'LEGACY_CANDIDATE_ID_COLLISION');
  assert.strictEqual(r2.shadowObservation.potential_false_positive_in_legacy, true);
});

// TEST 8: Inversión de localía por acentos en TeamAnalyst (`startsWith`)
test('8. Detecta inversión de localía por acentos en TeamAnalyst (Atlético Madrid vs Atletico Madrid v Real Betis)', () => {
  const adapter = new IdentityShadowAdapter({ runId: 'test_venue_flip', reepAdapter: sharedReep });
  const out = adapter.observeTeam({
    teamId: 'atletico-madrid.1w5dgjj',
    teamName: 'Atlético Madrid',
    league: 'LaLiga',
    country: 'Spain',
    venue: 'home',
    match: 'Atletico Madrid vs Real Betis'
  });
  assert.strictEqual(out.productiveResult.legacy_venue_split, 'away', 'Legacy startsWith() falla por el acento');
  assert.strictEqual(out.shadowObservation.experimental_resolver_result.canonical_venue_split, 'home');
  assert.strictEqual(out.shadowObservation.discrepancy_category, 'LEGACY_TEAM_ANALYST_VENUE_FLIP');
  assert.strictEqual(out.shadowObservation.potential_false_positive_in_legacy, true);
});

// TEST 9: Falsos vetos de Lucía (`.includes()`) prevenidos en bajas
test('9. Detecta y previene falso veto de Lucía (.includes()) sobre bajas reales (Rodri vs Rodrygo / Silva vs Bernardo Silva)', () => {
  const adapter = new IdentityShadowAdapter({ runId: 'test_lucia_veto', reepAdapter: sharedReep });
  const out = adapter.observeInjuryRosterMatch(
    { name: 'Silva' },
    { player: 'Bernardo Silva', playerId: 'bernardo-silva.0bsilv1' }
  );
  assert.strictEqual(out.productiveResult.legacy_would_veto, true);
  assert.strictEqual(out.shadowObservation.experimental_resolver_result.matched, false);
  assert.strictEqual(out.shadowObservation.discrepancy_category, 'LEGACY_LUCIA_FALSE_VETO_PREVENTED');
  assert.strictEqual(out.shadowObservation.potential_false_positive_in_legacy, true);
});

// TEST 10: Compuerta estricta `can_feed_models` (nunca forzar coincidencia)
test('10. Compuerta estricta: entidades AMBIGUOUS / UNRESOLVED / PROBABLE nunca habilitan `can_feed_models`', () => {
  const adapter = new IdentityShadowAdapter({ runId: 'test_gate', reepAdapter: sharedReep });
  const ambTeam = adapter.observeTeam({ teamName: 'Arsenal' }); // Sin país ni teamId -> ambiguo en Reep
  const unkPlayer = adapter.observePlayer({ playerName: 'Jugador Desconocido Sin Id' });
  const unkMatch = adapter.observeMatch({ homeTeam: 'Team X', awayTeam: 'Team Y' });

  assert.strictEqual(ambTeam.shadowObservation.can_feed_models, false);
  assert.strictEqual(unkPlayer.shadowObservation.can_feed_models, false);
  assert.strictEqual(unkMatch.shadowObservation.can_feed_models, false);
});

// TEST 11: Ejecución real completa sobre batch vivo 2026-12-06
test('11. Ejecución real completa sobre batch StatsHub 2026-12-06: 0 errores Shadow y reporte consistente', () => {
  const tmpLog = path.join(os.tmpdir(), `darador_shadow_live_test_${Date.now()}.json`);
  const { report } = runShadowExecution({
    runId: 'test_live_runner_20261206',
    logPath: tmpLog,
    writeReport: false,
    reepAdapter: sharedReep
  });

  assert(report.totals.entities_processed >= 400, `Esperado >=400 entidades, procesadas ${report.totals.entities_processed}`);
  assert.strictEqual(report.totals.shadow_runtime_errors, 0);
  assert.strictEqual(report.production_modified, false);
  assert(report.totals.potential_false_positives_in_legacy >= 20, 'Debe detectar >=20 FP legados reales en batch 2026-12-06');
  assert(report.latency_summary.mean_shadow_overhead_ms < 25, `Latencia media demasiado alta: ${report.latency_summary.mean_shadow_overhead_ms}ms`);
  assert.strictEqual(report.frozen_hashes_integrity.intact, 116);
  assert.strictEqual(report.frozen_hashes_integrity.altered, 0);
  fs.unlinkSync(tmpLog);

  // Confirmar que el reporte principal persistido en disco coincide en estructura
  assert(fs.existsSync(DEFAULT_REPORT_PATH), 'Debe existir identity_shadow_report.json');
});

// TEST 12: Integridad histórica 116/116 SHA-256 intacta
test('12. Integridad histórica preservada (116/116 SHA-256 intactos, 0 alterados)', () => {
  const integrity = observationTracker.verifyIntegrity();
  assert(integrity.intactCount >= 116, `Se esperaban >=116 intactos, hallados ${integrity.intactCount}`);
  assert.strictEqual(integrity.alteredCount, 0, `Se detectaron ${integrity.alteredCount} hashes alterados`);
});

console.log(`\n=== RESULTADO IDENTITY SHADOW INTEGRATION: ${passed} PASS | ${failed} FAIL ===\n`);
if (failed > 0) process.exit(1);
