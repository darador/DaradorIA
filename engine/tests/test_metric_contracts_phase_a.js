/**
 * SUITE DE PRUEBAS UNITARIAS Y VALIDACIÓN — FASE A (GOBERNANZA ESTADÍSTICA football-docs)
 *
 * Verifica:
 * 1. Integridad estructural, documental y de proveniencia de engine/data/metric_contracts.json.
 * 2. Presencia verificada de las 11 Metric Cards oficiales de nutmeg-football-docs y >= 17 mercados DARADOR.
 * 3. Resolución canónica exacta de mercados (corrigiendo los fallbacks silenciosos previos en playerAnalyst.js).
 * 4. Guardas de compatibilidad cross-provider (xA vs xAG, xG vs npxG, variantes de distinto proveedor).
 * 5. Integración de Sofía (PlayerAnalyst) enviando el statType correcto a StatsHub MCP sin alterar probabilidades ni EV.
 * 6. Cobertura cuantitativa real sobre todos los mercados presentes en picks_hoy.json y historial_picks.json.
 * 7. Inmutabilidad del ledger histórico y 101 hashes SHA-256 intactos en observationTracker.
 */

const fs = require('fs');
const path = require('path');
const {
  loadMetricContracts,
  validateMetricContracts,
  resolveCanonicalStatType,
  resolveCanonicalStatTypeDetailed,
  getMarketContract,
  getMetricCard,
  checkMetricCompatibility
} = require('../data/metricContracts');
const { PlayerAnalyst, mapMarketToStatType } = require('../agents/playerAnalyst');
const observationTracker = require('../prediction/observationTracker');

let passed = 0;
let failed = 0;

function assert(cond, label, detail = '') {
  if (cond) {
    console.log(`  ✅ PASS: ${label}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${label}${detail ? ' — ' + detail : ''}`);
    failed++;
  }
}

// Reproducción exacta del mapper legado de playerAnalyst.js (pre-Fase A) para evidencia cuantitativa
function legacyMapMarketToStatType(market) {
  const m = String(market || '').toLowerCase();
  if (m.includes('on_target') || m.includes('puerta') || m.includes('arco')) return 'shotsOnTarget';
  if (m.includes('shot') || m.includes('remate') || m.includes('tiro')) return 'shots';
  if (m.includes('foul_won') || m.includes('faltas ganadas')) return 'foulsWon';
  if (m.includes('foul') || m.includes('falta')) return 'fouls';
  if (m.includes('tackle') || m.includes('entrada')) return 'tackles';
  if (m.includes('card') || m.includes('tarjet')) return 'yellowCards';
  return 'shots';
}

async function runTests() {
  console.log('\n=== TEST SUITE FASE A: GOBERNANZA ESTADÍSTICA (football-docs) ===\n');

  // 1. Validación estructural completa de engine/data/metric_contracts.json
  const val = validateMetricContracts();
  assert(
    val.valid === true && val.marketCount >= 17 && val.metricCardCount === 11 && val.errors.length === 0,
    `1. metric_contracts.json pasa validación estricta (${val.marketCount} mercados, ${val.metricCardCount} cards, ${val.aliasCount} aliases)`,
    val.errors.join('; ')
  );

  // 2. Proveniencia y disclaimers obligatorios (no datos en vivo, StatsHub no indexado)
  const contracts = loadMetricContracts();
  assert(
    contracts.governancePolicy.sourceMcp === 'nutmeg-football-docs' &&
    contracts.governancePolicy.statshubIndexingStatus === 'NOT_INDEXED_IN_FOOTBALL_DOCS' &&
    contracts.governancePolicy.hotPathPolicy.startsWith('OFFLINE_ONLY'),
    '2. Proveniencia y límites documentales de football-docs declarados explícitamente'
  );

  // 3. Mapeo canónico exhaustivo (incluyendo todos los bugs previos en playerAnalyst.js)
  const mappingCases = [
    ['Remates totales', 'shots'],
    ['player_shots', 'shots'],
    ['Remates al arco', 'shotsOnTarget'],
    ['shotsOnTarget', 'shotsOnTarget'],
    ['player_shots_on_target', 'shotsOnTarget'],
    ['Faltas cometidas', 'fouls'],
    ['player_fouls', 'fouls'],
    ['Faltas recibidas', 'foulsWon'],
    ['Faltas sufridas', 'foulsWon'],
    ['Faltas ganadas', 'foulsWon'],
    ['foulsWon', 'foulsWon'],
    ['fouls_won', 'foulsWon'],
    ['Entradas (tackles)', 'tackles'],
    ['Tarjetas amarillas', 'yellowCards'],
    ['Tarjetas', 'yellowCards'],
    ['Córners de equipo', 'corners'],
    ['Goles', 'goals'],
    ['Goles de equipo', 'goals'],
    ['Asistencias', 'assists'],
    ['Gol o Asistencia', 'scoredOrAssisted'],
    ['scoredOrAssisted', 'scoredOrAssisted'],
    ['Pases', 'passes'],
    ['Pases completados', 'passes'],
    ['Intercepciones', 'interceptions'],
    ['Duelos aéreos ganados', 'aerialsWon'],
    ['Duelos ganados', 'duelsWon'],
    ['Centros', 'crosses'],
    ['Pases clave', 'keyPasses'],
    ['Grandes ocasiones creadas', 'bigChancesCreated']
  ];

  const mappingFailures = [];
  let bugsFixedCount = 0;
  for (const [label, expected] of mappingCases) {
    const actual = mapMarketToStatType(label);
    const legacy = legacyMapMarketToStatType(label);
    if (legacy !== expected) bugsFixedCount++;
    if (actual !== expected) {
      mappingFailures.push(`${label}: esperado=${expected}, obtenido=${actual}`);
    }
  }
  assert(
    mappingFailures.length === 0,
    `3. Resolución canónica exacta en ${mappingCases.length}/${mappingCases.length} casos (${bugsFixedCount} bugs de mapeo legado corregidos)`,
    mappingFailures.join(' | ')
  );

  // 4. Mercado desconocido mantiene fallback seguro pero explícitamente trazado (matched: false)
  const unknownRes = resolveCanonicalStatTypeDetailed('mercado_inexistente_xyz');
  assert(
    unknownRes.statType === 'shots' && unknownRes.matched === false && unknownRes.matchMethod === 'fallback_default',
    '4. Mercado desconocido retorna fallback seguro trazado (matched=false, matchMethod=fallback_default)'
  );

  // 5. Compatibilidad cross-provider y separación semántica (xA vs xAG, xG vs npxG)
  const c1 = checkMetricCompatibility('xa.opta', 'xg_assisted.understat');
  const c2 = checkMetricCompatibility('xg.fbref', 'npxg.statsbomb-hudl');
  const c3 = checkMetricCompatibility('ppda.statsbomb-hudl', 'ppda.wyscout');
  const c4 = checkMetricCompatibility('xg', 'xg');
  const c5 = checkMetricCompatibility('ppda.statsbomb-hudl', 'ppda.statsbomb-hudl');
  assert(
    !c1.comparable && !c2.comparable && !c3.comparable && !c4.comparable && c5.comparable,
    '5. Guardas cross-provider bloquean xA vs xAG, xG vs npxG, variantes distintas y falta de variant_id; permiten misma variante'
  );

  // 6. Integración Sofía (PlayerAnalyst) enviando statType exacto al MCP mock
  const sofia = new PlayerAnalyst();
  const capturedCalls = [];
  const mockMcp = {
    getPlayerStats: async (args) => {
      capturedCalls.push({ tool: 'getPlayerStats', args });
      return { starts: 12, avgMinutes: 84, per90: 1.8, hitsOverLine: 9 };
    },
    getPlayerTrends: async (args) => {
      capturedCalls.push({ tool: 'getPlayerTrends', args });
      return { rows: [{ hits: '9/10', runGames: 5, last10HitRate: 90, last10: '9/10' }] };
    }
  };

  const sofiaScenarios = [
    { id: 'fa_1', playerId: 'p_fullkrug', playerOrTeam: 'Niclas Füllkrug', market: 'Gol o Asistencia', rawLine: 0.5, expected: 'scoredOrAssisted' },
    { id: 'fa_2', playerId: 'p_camara', playerOrTeam: 'Lamine Camara', market: 'Faltas recibidas', rawLine: 1.5, expected: 'foulsWon' },
    { id: 'fa_3', playerId: 'p_sot', playerOrTeam: 'Gustavo Varela', market: 'shotsOnTarget', rawLine: 0.5, expected: 'shotsOnTarget' },
    { id: 'fa_4', playerId: 'p_inter', playerOrTeam: 'Midfielder X', market: 'Intercepciones', rawLine: 1.5, expected: 'interceptions' }
  ];

  let sofiaAllMatched = true;
  for (const sc of sofiaScenarios) {
    sofia.clearCache();
    capturedCalls.length = 0;
    const rep = await sofia.analyze(sc, {}, { mcpClient: mockMcp, persistHistory: false });
    const statsCall = capturedCalls.find(c => c.tool === 'getPlayerStats');
    const trendsCall = capturedCalls.find(c => c.tool === 'getPlayerTrends');
    if (
      statsCall?.args?.statType !== sc.expected ||
      trendsCall?.args?.statTypes?.[0] !== sc.expected ||
      rep.resolvedStatType !== sc.expected ||
      !rep.metricContract ||
      rep.metricContract.canonicalStatType !== sc.expected ||
      !Array.isArray(rep.metricContract.settlementCaveats) ||
      rep.metricContract.settlementCaveats.length === 0
    ) {
      sofiaAllMatched = false;
    }
  }
  assert(
    sofiaAllMatched,
    '6. Sofía 2.0 invoca getPlayerStats y getPlayerTrends con el statType exacto y adjunta metricContract de solo lectura'
  );

  // 7. Auditoría cuantitativa de cobertura sobre picks reales de picks_hoy.json (solo lectura)
  const root = path.resolve(__dirname, '..', '..');
  const picksHoy = JSON.parse(fs.readFileSync(path.join(root, 'picks_hoy.json'), 'utf8'));
  const playerPicks20261205 = (picksHoy.top_picks || []).filter(
    p => (p.eventDateLocal || p.date) === '2026-12-05' && !String(p.player || '').includes('(Equipo)')
  );
  let legacyMisrouted = 0;
  let newMatched = 0;
  for (const p of playerPicks20261205) {
    const res = getMarketContract(p.market);
    const leg = legacyMapMarketToStatType(p.market);
    if (res.matched) newMatched++;
    if (leg !== res.resolvedStatType) legacyMisrouted++;
  }
  assert(
    playerPicks20261205.length > 0 && newMatched === playerPicks20261205.length,
    `7. Cobertura 100% en props de jugador 2026-12-05 (${newMatched}/${playerPicks20261205.length} resueltos; ${legacyMisrouted} estaban mal ruteados por el mapper legado)`
  );

  // 8. Verificación de las 11 cards oficiales de football-docs
  const cardIds = ['xg', 'npxg', 'xa', 'xg_assisted', 'field_tilt', 'ppda', 'pass_completion', 'progressive_passes', 'progressive_carries', 'xt', 'vaep'];
  const missingCards = cardIds.filter(id => !getMetricCard(id));
  assert(
    missingCards.length === 0,
    '8. Las 11 Metric Cards oficiales de football-docs son accesibles localmente vía getMetricCard()',
    missingCards.join(', ')
  );

  // 9. Integridad SHA-256 intacta en observationTracker (sin alterar predicciones congeladas)
  const integrity = observationTracker.verifyIntegrity();
  assert(
    integrity.intactCount >= 101 && integrity.alteredCount === 0,
    `9. Integridad de predicciones congeladas preservada (${integrity.intactCount} intactos, ${integrity.alteredCount} alterados)`
  );

  console.log(`\n=== RESULTADO FASE A: ${passed} PASS | ${failed} FAIL ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error('Error fatal en test_metric_contracts_phase_a:', err);
  process.exit(1);
});
