/**
 * DARADORBET — TEST SUITE DE TRANSICIÓN RETO ESCALERA (EL CAMINO AL MILLÓN)
 *
 * Valida las secciones A, B, C, D y E de la transición:
 * - Cierre de Ciclo 1 como WON (GANADA) con preservación íntegra de los 15 escalones.
 * - Bloqueo estricto de nuevas operaciones sobre la escalera archivada.
 * - Creación independiente de EL CAMINO AL MILLÓN ($50.000 -> $1.000.000, 20x, 0%, ACTIVE).
 * - Unicidad de escalera activa (exactamente 1 activa) y no reutilización de IDs.
 * - Operación normal del nuevo ciclo con el mismo ProspectiveLadderEngine hasta OBJECTIVE_REACHED ($1M).
 * - Integridad de Daily Board, historial_picks.json, dashboard.html/index.html y 116 hashes SHA-256.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { ProspectiveLadderEngine, DEFAULT_LADDER_STATE_PATH } = require('../experimental/prospective/prospectiveLadderEngine');
const { NEW_LADDER_ID, PREV_LADDER_ID } = require('../scripts/migrate_ladder_camino_al_millon');
const tracker = require('../prediction/observationTracker');

const ROOT = path.join(__dirname, '..', '..');
const DASHBOARD_JSON = path.join(ROOT, 'api', 'fase11_prospective_dashboard.json');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}\n     ${err.message}`);
    failed++;
  }
}

console.log('\n=== TEST SUITE TRANSICIÓN RETO ESCALERA: EL CAMINO AL MILLÓN ===\n');

const liveEngine = new ProspectiveLadderEngine({ statePath: DEFAULT_LADDER_STATE_PATH });
const liveState = liveEngine.getState();
const allLadders = liveEngine.listAllLadders();

test('1. Escalera anterior cerrada como WON (GANADA), archivada y bloqueada', () => {
  assert.ok(Array.isArray(liveState.archivedLadders) && liveState.archivedLadders.length >= 1);
  const prev = liveState.archivedLadders.find(a => a.ladderId === PREV_LADDER_ID);
  assert.ok(prev, 'Debe existir la escalera anterior archivada');
  assert.strictEqual(prev.status, 'WON');
  assert.strictEqual(prev.displayStatus, 'GANADA');
  assert.strictEqual(prev.locked, true);
  assert.strictEqual(prev.allowOperations, false);
  assert.ok(prev.closedAtUtc && !isNaN(Date.parse(prev.closedAtUtc)), 'Debe registrar fecha/hora real de cierre');
  assert.strictEqual(prev.initialCapital, 50000);
  assert.strictEqual(prev.finalCapital, 934476.43);
  assert.strictEqual(prev.economicResult, 884476.43);
  assert.strictEqual(prev.multiplierAchieved, 18.69);
});

test('2. Escalera anterior conserva intactos los 15 escalones, picks, cuotas y liquidaciones', () => {
  const prev = liveEngine.getLadderById(PREV_LADDER_ID);
  assert.ok(prev);
  assert.strictEqual(prev.stepsCompleted, 15);
  assert.strictEqual(prev.stepsWon, 15);
  assert.strictEqual(prev.stepsLost, 0);
  assert.strictEqual(prev.hitRatePct, 100);
  assert.strictEqual(prev.stepHistory.length, 15);

  const stepNums = prev.stepHistory.map(s => s.step);
  assert.deepStrictEqual(stepNums, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.strictEqual(prev.stepHistory[0].capBefore, 50000);
  assert.strictEqual(prev.stepHistory[14].capAfter, 934476.43);
  assert.ok(prev.lastSettlement && prev.lastSettlement.step === 15);
  assert.ok(prev.stepHistory.every(s => s.betId && s.match && s.odds > 1 && s.settledAtUtc));
});

test('3. Nueva escalera EL CAMINO AL MILLÓN creada con parámetros exactos e ID independiente', () => {
  assert.strictEqual(liveState.ladderId, NEW_LADDER_ID);
  assert.notStrictEqual(liveState.ladderId, PREV_LADDER_ID);
  assert.strictEqual(liveState.ladderName, 'EL CAMINO AL MILLÓN');
  assert.strictEqual(liveState.initialCapital, 50000);
  assert.strictEqual(liveState.targetCapital, 1000000);
  assert.strictEqual(liveState.targetMultiplier, 20);
  assert.ok(liveState.currentCapital >= 50000, 'El capital actual debe ser >= capital inicial');
  assert.ok(liveState.progressPct >= 0 && liveState.progressPct <= 100);
  assert.strictEqual(liveState.status, 'ACTIVE');
  assert.strictEqual(liveState.locked, false);
  assert.ok(liveState.currentStep >= 1);
  assert.strictEqual(liveState.currentCycle, 2);
  assert.strictEqual(liveState.stepHistory.length, liveState.currentStep - 1);
  assert.strictEqual(liveState.openBet, null);
  assert.ok(liveState.stepHistory.every(s => s.betId && s.match && s.odds > 1 && s.evidenceImage));
  assert.ok(liveState.createdAtUtc && !isNaN(Date.parse(liveState.createdAtUtc)));
});

test('4. Invariante de unicidad: existe exactamente UNA escalera activa y ambos ciclos son consultables', () => {
  const activeLadders = allLadders.filter(l => l.isActive || l.status === 'ACTIVE');
  assert.strictEqual(activeLadders.length, 1, 'Debe existir una única escalera activa');
  assert.strictEqual(activeLadders[0].ladderId, NEW_LADDER_ID);

  const qActive = liveEngine.getLadderById(NEW_LADDER_ID);
  const qArchived = liveEngine.getLadderById(PREV_LADDER_ID);
  assert.ok(qActive && qActive.isActive === true);
  assert.ok(qArchived && qArchived.isActive === false && qArchived.status === 'WON');
});

test('5. Bloqueo estricto de operaciones sobre la escalera archivada (sandbox aislado)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darador_lock_'));
  const tmpPath = path.join(tmpDir, 'ladder.json');
  fs.copyFileSync(DEFAULT_LADDER_STATE_PATH, tmpPath);
  const sandbox = new ProspectiveLadderEngine({ statePath: tmpPath });

  assert.throws(() => {
    sandbox.openManualBet({
      ladderId: PREV_LADDER_ID,
      match: 'Test Match',
      selection: 'Test Pick',
      odds: 1.20
    });
  }, /ARCHIVED_LADDER_LOCKED/);

  const check = sandbox.validateOpportunity({
    ladderId: PREV_LADDER_ID,
    snapshotId: 'snap_test',
    opportunityKey: 'opp_test',
    match: 'Test Match',
    market: 'Córners de equipo',
    selection: 'Team A',
    odds: 1.20,
    modelProbability: 0.92,
    expectedValuePct: 10.4,
    elenaDecision: 'APROBADO',
    riskManagerDecision: 'APROBADO'
  });
  assert.strictEqual(check.valid, false);
  assert.ok(check.reasons.some(r => r.includes('ARCHIVED_LADDER_LOCKED')));

  assert.throws(() => {
    sandbox.settleOpenBet('ladder_bet_1795628640000_1', {
      ladderId: PREV_LADDER_ID,
      outcome: 'WON',
      confirmed: true
    });
  }, /ARCHIVED_LADDER_LOCKED/);
});

test('6. Nuevo ciclo opera con el mismo motor sin reutilizar IDs y bloquea al alcanzar $1.000.000', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darador_new_'));
  const tmpPath = path.join(tmpDir, 'ladder.json');
  fs.copyFileSync(DEFAULT_LADDER_STATE_PATH, tmpPath);
  const sandbox = new ProspectiveLadderEngine({ statePath: tmpPath });

  const prevBetIds = new Set(sandbox.getLadderById(PREV_LADDER_ID).stepHistory.map(s => s.betId));

  // Siguiente paso en EL CAMINO AL MILLÓN (sandbox aislado)
  const capBefore = sandbox.getState().currentCapital;
  const stepBefore = sandbox.getState().currentStep;
  const histBefore = sandbox.getState().stepHistory.length;
  const opened = sandbox.openManualBet({
    ladderId: NEW_LADDER_ID,
    match: 'Blackburn Rovers vs Norwich City',
    competition: 'Championship',
    market: 'Remates totales',
    selection: 'Andri Guðjohnsen +0.5',
    odds: 1.20
  });
  assert.strictEqual(opened.entered, true);
  assert.strictEqual(opened.bet.stake, capBefore);
  assert.strictEqual(opened.bet.potentialReturn, Number((capBefore * 1.20).toFixed(2)));
  assert.strictEqual(opened.bet.cycle, 2);
  assert.strictEqual(opened.bet.step, stepBefore);
  assert.strictEqual(opened.bet.ladderId, NEW_LADDER_ID);
  assert.strictEqual(prevBetIds.has(opened.bet.betId), false, 'No debe reutilizar betIds del ciclo anterior');

  const settled = sandbox.settleOpenBet(opened.bet.betId, { outcome: 'WON', confirmed: true });
  assert.strictEqual(settled.settled, true);
  assert.strictEqual(settled.state.currentCapital, Number((capBefore * 1.20).toFixed(2)));
  assert.strictEqual(settled.state.currentStep, stepBefore + 1);
  assert.strictEqual(settled.state.stepHistory.length, histBefore + 1);
  // Verificar que el ciclo archivado sigue intacto con exactamente 15 escalones
  assert.strictEqual(settled.state.archivedLadders[0].stepHistory.length, 15);
  assert.strictEqual(settled.state.archivedLadders[0].finalCapital, 934476.43);

  // Simular cierre en meta $1.000.000
  const nearGoalPath = path.join(tmpDir, 'near_goal.json');
  const nearGoalEngine = new ProspectiveLadderEngine({
    statePath: nearGoalPath,
    ladderId: 'ladder_goal_test',
    ladderName: 'EL CAMINO AL MILLÓN',
    initialCapital: 900000,
    targetCapital: 1000000
  });
  const op2 = nearGoalEngine.openManualBet({ match: 'Final Match', selection: 'Pick', odds: 1.15 });
  const fin = nearGoalEngine.settleOpenBet(op2.bet.betId, { outcome: 'WON', confirmed: true });
  assert.strictEqual(fin.state.objectiveStatus, 'OBJECTIVE_REACHED');
  assert.strictEqual(fin.state.progressPct, 100);
  assert.throws(() => {
    nearGoalEngine.openManualBet({ match: 'Extra', selection: 'Blocked', odds: 1.15 });
  }, /OBJECTIVE_REACHED_LOCKED/);
});

test('7. Sincronización de api/fase11_prospective_dashboard.json y frontend (dashboard.html === index.html)', () => {
  const dashJson = JSON.parse(fs.readFileSync(DASHBOARD_JSON, 'utf8'));
  assert.strictEqual(dashJson.prospectiveLadder.ladderId, NEW_LADDER_ID);
  assert.strictEqual(dashJson.prospectiveLadder.ladderName, 'EL CAMINO AL MILLÓN');
  assert.strictEqual(dashJson.prospectiveLadder.initialCapital, 50000);
  assert.strictEqual(dashJson.prospectiveLadder.targetCapital, 1000000);
  assert.strictEqual(dashJson.prospectiveLadder.currentCapital, liveState.currentCapital);
  assert.strictEqual(dashJson.prospectiveLadder.currentStep, liveState.currentStep);
  assert.strictEqual(dashJson.prospectiveLadder.stepHistory.length, liveState.stepHistory.length);
  assert.strictEqual(dashJson.prospectiveLadder.status, 'ACTIVE');
  assert.strictEqual(dashJson.prospectiveLadder.archivedLadders.length, 1);
  assert.strictEqual(dashJson.prospectiveLadder.archivedLadders[0].status, 'WON');

  const dashHtml = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');
  const idxHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.strictEqual(dashHtml, idxHtml, 'dashboard.html e index.html deben ser idénticos');
  assert.ok(/assets\/js\/ladderModule\.js\?v=2\.\d+/.test(dashHtml), 'Debe cargar ladderModule.js actualizado');
});

test('8. Daily Board intacto y 116 hashes SHA-256 sin alteraciones', () => {
  const picksHoy = JSON.parse(fs.readFileSync(path.join(ROOT, 'picks_hoy.json'), 'utf8'));
  const historial = JSON.parse(fs.readFileSync(path.join(ROOT, 'historial_picks.json'), 'utf8'));
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(picksHoy.date), 'picks_hoy.json debe tener fecha YYYY-MM-DD válida');
  assert.ok(picksHoy.top_picks.filter(p => p.date === '2026-12-08').length >= 12);
  assert.ok(historial.summary.total_bets >= 219, 'El historial de Daily Board debe conservar al menos los 219 registros previos');
  assert.ok(Number.isFinite(historial.summary.net_profit_units), 'El beneficio neto histórico debe ser numérico');

  const audit = tracker.verifyIntegrity();
  assert.strictEqual(audit.alteredCount, 0);
  assert.strictEqual(audit.violations.length, 0);
  assert.strictEqual(audit.intactCount, 116);
});

console.log(`\n=== RESULTADO TRANSICIÓN ESCALERA: ${passed} PASS | ${failed} FAIL ===\n`);
process.exit(failed > 0 ? 1 : 0);
