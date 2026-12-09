/**
 * DARADORBET — TEST SUITE COMBINADAS 2.0 (FASE 8 — 14 TESTS OBLIGATORIOS)
 *
 * Valida en sandbox aislado (sin contaminar producción):
 *  1. Crear una oportunidad.
 *  2. Copiar cupón sin modificar estados ni estadísticas.
 *  3. Registrar una apuesta con snapshot inmutable (inmune a cambios posteriores de la oportunidad).
 *  4. Evitar registros duplicados accidentales.
 *  5. Actualizar estados individuales y bloquear liquidación sin resultados confirmados.
 *  6. Liquidar combinada ganada (WON).
 *  7. Liquidar combinada perdida (LOST).
 *  8. Liquidar combinada anulada (VOID total + VOID de una pata).
 *  9. Procesar liquidaciones parciales (HALF_WON y HALF_LOST).
 * 10. Verificar idempotencia de liquidación.
 * 11. Verificar cálculo exacto de Retorno, Beneficio Neto, Yield y exclusión de oportunidades no jugadas.
 * 12. Verificar separación estricta de circuitos (OPERATIVO, CONTRAFACTUAL, RETO_ESCALERA).
 * 13. Verificar compatibilidad con registros históricos existentes de picks_hoy.json y auditoría.
 * 14. Verificar frontend modular responsive, paridad dashboard.html === index.html y 116 hashes SHA-256.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');

const {
  ParlaysEngine,
  OPERATIONAL_STATUSES,
  BET_RESULTS,
  LEG_STATUSES,
  CIRCUITS
} = require('../parlays/parlaysEngine');
const tracker = require('../prediction/observationTracker');

const ROOT = path.join(__dirname, '..', '..');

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

function createSandboxEngine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'darador_parlays_v2_'));
  return new ParlaysEngine({
    storagePath: path.join(dir, 'parlays_ledger.json'),
    picksHoyPath: path.join(ROOT, 'picks_hoy.json'),
    historialPath: path.join(ROOT, 'historial_picks.json')
  });
}

console.log('\n=== TEST SUITE COMBINADAS 2.0 (14 TESTS OBLIGATORIOS) ===\n');

const sharedEngine = createSandboxEngine();
let opp1 = null;
let bet1 = null;

test('1. Crear una oportunidad con estado OPPORTUNITY sin impactar KPIs económicos', () => {
  opp1 = sharedEngine.createOpportunity({
    opportunityId: 'opp_test_01',
    name: 'Combinada Test Conservadora',
    profile: 'CONSERVADORA',
    circuit: CIRCUITS.OPERATIVO,
    eventDate: '2026-12-09',
    bookmaker: 'bet365',
    offeredOdds: 2.50,
    suggestedStake: '1%',
    legs: [
      { match: 'Arsenal vs Real Madrid (UCL · 17:00 ART)', selection: 'Mbappé — Más de 2.5 Remates', odds: 1.50 },
      { match: 'Dortmund vs Inter (UCL · 17:00 ART)', selection: 'Inter — Más de 3.5 Córners', odds: 1.67 }
    ]
  });

  assert.strictEqual(opp1.operationalStatus, OPERATIONAL_STATUSES.OPPORTUNITY);
  assert.strictEqual(opp1.legs.length, 2);
  const dash = sharedEngine.getDashboardPayload();
  assert.strictEqual(dash.counts.opportunities, 1);
  assert.strictEqual(dash.kpis.registeredBets, 0);
  assert.strictEqual(dash.kpis.totalStaked, 0);
  assert.strictEqual(dash.kpis.netProfit, 0);
});

test('2. Copiar cupón NO modifica estado de la oportunidad ni genera registros económicos', () => {
  const beforeAuditLen = sharedEngine.state.auditLog.length;
  const text = sharedEngine.formatCouponText(opp1.opportunityId);
  assert.ok(text && text.includes('Combinada Test Conservadora') && text.includes('Mbappé'));
  const dash = sharedEngine.getDashboardPayload();
  assert.strictEqual(dash.counts.opportunities, 1);
  assert.strictEqual(dash.counts.registered, 0);
  assert.strictEqual(dash.kpis.totalStaked, 0);
  assert.strictEqual(sharedEngine.state.auditLog.length, beforeAuditLen);
});

test('3. Registrar una apuesta preserva snapshot inmutable aunque cambie la oportunidad', () => {
  bet1 = sharedEngine.registerBet({
    opportunityId: opp1.opportunityId,
    bookmaker: 'BetVictor',
    offeredOdds: 2.50,
    actualOdds: 2.60,
    stake: 100,
    circuit: CIRCUITS.OPERATIVO
  });

  assert.strictEqual(bet1.operationalStatus, OPERATIONAL_STATUSES.REGISTERED);
  assert.strictEqual(bet1.betResult, null);
  assert.strictEqual(bet1.actualOdds, 2.60);
  assert.strictEqual(bet1.stake, 100);
  assert.strictEqual(bet1.potentialReturn, 260);
  assert.strictEqual(bet1.immutableSnapshot.actualOdds, 2.60);
  assert.strictEqual(bet1.immutableSnapshot.legs.length, 2);

  // Mutar oportunidad original en memoria y verificar que la apuesta registrada queda intacta
  const oppRef = sharedEngine.state.opportunities.find(o => o.opportunityId === opp1.opportunityId);
  oppRef.offeredOdds = 9.99;
  oppRef.legs[0].odds = 5.00;

  const savedBet = sharedEngine.state.bets.find(b => b.betId === bet1.betId);
  assert.strictEqual(savedBet.offeredOdds, 2.50);
  assert.strictEqual(savedBet.actualOdds, 2.60);
  assert.strictEqual(savedBet.immutableSnapshot.legs[0].odds, 1.50);
  assert.strictEqual(sharedEngine.getDashboardPayload().counts.opportunities, 0);
  assert.strictEqual(sharedEngine.getDashboardPayload().counts.registered, 1);
});

test('4. Evitar registros duplicados accidentales para la misma oportunidad', () => {
  assert.throws(() => {
    sharedEngine.registerBet({
      opportunityId: opp1.opportunityId,
      bookmaker: 'BetVictor',
      actualOdds: 2.60,
      stake: 100,
      circuit: CIRCUITS.OPERATIVO
    });
  }, /DUPLICATE_BET_PREVENTED/);
});

test('5. Actualizar estados individuales (REGISTERED -> IN_PROGRESS -> AWAITING_SETTLEMENT) y bloquear liquidación sin confirmación', () => {
  const afterLeg1 = sharedEngine.updateLegStatus(bet1.betId, 'leg_1', LEG_STATUSES.IN_PROGRESS);
  assert.strictEqual(afterLeg1.operationalStatus, OPERATIONAL_STATUSES.IN_PROGRESS);

  // No debe liquidar mientras haya selecciones sin confirmar
  assert.throws(() => {
    sharedEngine.settleBet(bet1.betId);
  }, /UNCONFIRMED_RESULTS/);

  sharedEngine.updateLegStatus(bet1.betId, 'leg_1', LEG_STATUSES.WON, { actualStat: '4 remates' });
  const afterLeg2 = sharedEngine.updateLegStatus(bet1.betId, 'leg_2', LEG_STATUSES.WON, { actualStat: '6 córners' });
  assert.strictEqual(afterLeg2.operationalStatus, OPERATIONAL_STATUSES.AWAITING_SETTLEMENT);
});

test('6. Liquidar combinada ganada (WON) con cálculo económico exacto', () => {
  const res = sharedEngine.settleBet(bet1.betId);
  assert.strictEqual(res.settled, true);
  assert.strictEqual(res.alreadySettled, false);
  assert.strictEqual(res.bet.operationalStatus, OPERATIONAL_STATUSES.SETTLED);
  assert.strictEqual(res.bet.betResult, BET_RESULTS.WON);
  assert.strictEqual(res.bet.returnAmount, 260);
  assert.strictEqual(res.bet.netProfit, 160);
  assert.strictEqual(res.bet.yieldPct, 160);
});

test('7. Liquidar combinada perdida (LOST)', () => {
  const oppL = sharedEngine.createOpportunity({
    name: 'Combinada Perdida Test',
    profile: 'VALOR',
    legs: [
      { match: 'A vs B', selection: 'Pick 1', odds: 1.80 },
      { match: 'C vs D', selection: 'Pick 2', odds: 2.00 }
    ]
  });
  const betL = sharedEngine.registerBet({ opportunityId: oppL.opportunityId, actualOdds: 3.60, stake: 50 });
  sharedEngine.updateLegStatus(betL.betId, 'leg_1', LEG_STATUSES.WON);
  sharedEngine.updateLegStatus(betL.betId, 'leg_2', LEG_STATUSES.LOST);
  const res = sharedEngine.settleBet(betL.betId);
  assert.strictEqual(res.bet.operationalStatus, OPERATIONAL_STATUSES.SETTLED);
  assert.strictEqual(res.bet.betResult, BET_RESULTS.LOST);
  assert.strictEqual(res.bet.returnAmount, 0);
  assert.strictEqual(res.bet.netProfit, -50);
  assert.strictEqual(res.bet.yieldPct, -100);
});

test('8. Liquidar combinada anulada (VOID total y VOID de una pata)', () => {
  // 8a. Todas las patas VOID -> resultado VOID, retorno = stake, neto = 0
  const oppV = sharedEngine.createOpportunity({
    name: 'Combinada Void Total',
    legs: [
      { match: 'E vs F', selection: 'P1', odds: 1.50 },
      { match: 'G vs H', selection: 'P2', odds: 1.60 }
    ]
  });
  const betV = sharedEngine.registerBet({ opportunityId: oppV.opportunityId, actualOdds: 2.40, stake: 40 });
  sharedEngine.updateLegStatus(betV.betId, 'leg_1', LEG_STATUSES.VOID);
  sharedEngine.updateLegStatus(betV.betId, 'leg_2', LEG_STATUSES.VOID);
  const resV = sharedEngine.settleBet(betV.betId);
  assert.strictEqual(resV.bet.betResult, BET_RESULTS.VOID);
  assert.strictEqual(resV.bet.returnAmount, 40);
  assert.strictEqual(resV.bet.netProfit, 0);

  // 8b. Una pata WON (@1.50) + una pata VOID (@1.60) -> WON con cuota efectiva @1.50
  const oppPV = sharedEngine.createOpportunity({
    name: 'Combinada Void Parcial',
    legs: [
      { match: 'E vs F', selection: 'P1', odds: 1.50 },
      { match: 'G vs H', selection: 'P2', odds: 1.60 }
    ]
  });
  const betPV = sharedEngine.registerBet({ opportunityId: oppPV.opportunityId, actualOdds: 2.40, stake: 100 });
  sharedEngine.updateLegStatus(betPV.betId, 'leg_1', LEG_STATUSES.WON);
  sharedEngine.updateLegStatus(betPV.betId, 'leg_2', LEG_STATUSES.VOID);
  const resPV = sharedEngine.settleBet(betPV.betId);
  assert.strictEqual(resPV.bet.betResult, BET_RESULTS.WON);
  assert.strictEqual(resPV.bet.effectiveOdds, 1.50);
  assert.strictEqual(resPV.bet.returnAmount, 150);
  assert.strictEqual(resPV.bet.netProfit, 50);
});

test('9. Procesar liquidaciones parciales (HALF_WON y HALF_LOST)', () => {
  const e = createSandboxEngine();

  // HALF_WON: leg1 WON @2.00 + leg2 HALF_WON @2.00 -> mult = 2.0 * ((2.0+1)/2) = 3.00 -> stake 100 => ret 300, net +200
  const oHW = e.createOpportunity({
    name: 'Test Half Won',
    legs: [
      { match: 'M1', selection: 'S1', odds: 2.00 },
      { match: 'M2', selection: 'S2', odds: 2.00 }
    ]
  });
  const bHW = e.registerBet({ opportunityId: oHW.opportunityId, actualOdds: 4.00, stake: 100 });
  e.updateLegStatus(bHW.betId, 'leg_1', LEG_STATUSES.WON);
  e.updateLegStatus(bHW.betId, 'leg_2', LEG_STATUSES.HALF_WON);
  const rHW = e.settleBet(bHW.betId);
  assert.strictEqual(rHW.bet.betResult, BET_RESULTS.HALF_WON);
  assert.strictEqual(rHW.bet.returnAmount, 300);
  assert.strictEqual(rHW.bet.netProfit, 200);

  // HALF_LOST: leg1 @1.50 WON + leg2 HALF_LOST (0.5) -> mult = 0.75 -> stake 100 => ret 75, net -25
  const oHL = e.createOpportunity({
    name: 'Test Half Lost',
    legs: [
      { match: 'M3', selection: 'S3', odds: 1.50 },
      { match: 'M4', selection: 'S4', odds: 1.80 }
    ]
  });
  const bHL = e.registerBet({ opportunityId: oHL.opportunityId, actualOdds: 2.70, stake: 100 });
  e.updateLegStatus(bHL.betId, 'leg_1', LEG_STATUSES.WON);
  e.updateLegStatus(bHL.betId, 'leg_2', LEG_STATUSES.HALF_LOST);
  const rHL = e.settleBet(bHL.betId);
  assert.strictEqual(rHL.bet.betResult, BET_RESULTS.HALF_LOST);
  assert.strictEqual(rHL.bet.returnAmount, 75);
  assert.strictEqual(rHL.bet.netProfit, -25);
});

test('10. Verificar idempotencia de liquidación (sin duplicar ganancias, pérdidas ni auditoría)', () => {
  const auditBefore = sharedEngine.state.auditLog.length;
  const kpisBefore = sharedEngine.getDashboardPayload().kpis;
  const secondCall = sharedEngine.settleBet(bet1.betId);
  assert.strictEqual(secondCall.settled, false);
  assert.strictEqual(secondCall.alreadySettled, true);
  assert.strictEqual(sharedEngine.state.auditLog.length, auditBefore);
  assert.deepStrictEqual(sharedEngine.getDashboardPayload().kpis, kpisBefore);
});

test('11. Verificar cálculo exacto de ROI/Yield y exclusión total de oportunidades no jugadas', () => {
  const e = createSandboxEngine();
  // 2 oportunidades NO jugadas -> deben quedar 100% fuera de KPIs económicos
  e.createOpportunity({ name: 'Opp No Jugada 1', offeredOdds: 3.50, legs: [{ match: 'A', selection: '1', odds: 1.8 }, { match: 'B', selection: '2', odds: 1.94 }] });
  e.createOpportunity({ name: 'Opp No Jugada 2', offeredOdds: 5.00, legs: [{ match: 'C', selection: '3', odds: 2.0 }, { match: 'D', selection: '4', odds: 2.5 }] });

  // 2 apuestas registradas: 1 WON (stake 100 @2.50 -> ret 250, net +150) y 1 LOST (stake 100 -> ret 0, net -100)
  const o1 = e.createOpportunity({ name: 'Jugada 1', offeredOdds: 2.50, legs: [{ match: 'X', selection: '1', odds: 1.5 }, { match: 'Y', selection: '2', odds: 1.67 }] });
  const o2 = e.createOpportunity({ name: 'Jugada 2', offeredOdds: 2.00, legs: [{ match: 'Z', selection: '1', odds: 1.4 }, { match: 'W', selection: '2', odds: 1.43 }] });
  const b1 = e.registerBet({ opportunityId: o1.opportunityId, actualOdds: 2.50, stake: 100 });
  const b2 = e.registerBet({ opportunityId: o2.opportunityId, actualOdds: 2.00, stake: 100 });

  e.settleBet(b1.betId, { legUpdates: [{ legId: 'leg_1', status: 'WON' }, { legId: 'leg_2', status: 'WON' }] });
  e.settleBet(b2.betId, { legUpdates: [{ legId: 'leg_1', status: 'LOST' }, { legId: 'leg_2', status: 'WON' }] });

  const { kpis } = e.getDashboardPayload();
  assert.strictEqual(kpis.availableOpportunities, 2);
  assert.strictEqual(kpis.registeredBets, 2);
  assert.strictEqual(kpis.totalStaked, 200);
  assert.strictEqual(kpis.totalReturned, 250);
  assert.strictEqual(kpis.netProfit, 50); // Retornos (250) - Stakes (200)
  assert.strictEqual(kpis.yieldPct, 25);  // 50 / 200 * 100 = 25%
  assert.strictEqual(kpis.hitRatePct, 50);
});

test('12. Separación estricta de circuitos OPERATIVO, CONTRAFACTUAL y RETO_ESCALERA', () => {
  const e = createSandboxEngine();
  const oOp = e.createOpportunity({ name: 'Op', circuit: CIRCUITS.OPERATIVO, legs: [{ match: 'A', selection: '1', odds: 1.5 }, { match: 'B', selection: '2', odds: 1.5 }] });
  const oCf = e.createOpportunity({ name: 'Cf', circuit: CIRCUITS.CONTRAFACTUAL, legs: [{ match: 'C', selection: '1', odds: 1.5 }, { match: 'D', selection: '2', odds: 1.5 }] });
  const oLd = e.createOpportunity({ name: 'Ld', circuit: CIRCUITS.RETO_ESCALERA, legs: [{ match: 'E', selection: '1', odds: 1.2 }, { match: 'F', selection: '2', odds: 1.2 }] });

  const bOp = e.registerBet({ opportunityId: oOp.opportunityId, actualOdds: 2.25, stake: 10, circuit: CIRCUITS.OPERATIVO });
  const bCf = e.registerBet({ opportunityId: oCf.opportunityId, actualOdds: 2.25, stake: 20, circuit: CIRCUITS.CONTRAFACTUAL });
  const bLd = e.registerBet({ opportunityId: oLd.opportunityId, actualOdds: 1.44, stake: 50000, circuit: CIRCUITS.RETO_ESCALERA });

  e.settleBet(bOp.betId, { legUpdates: [{ legId: 'leg_1', status: 'WON' }, { legId: 'leg_2', status: 'WON' }] });
  e.settleBet(bCf.betId, { legUpdates: [{ legId: 'leg_1', status: 'LOST' }, { legId: 'leg_2', status: 'WON' }] });
  e.settleBet(bLd.betId, { legUpdates: [{ legId: 'leg_1', status: 'WON' }, { legId: 'leg_2', status: 'WON' }] });

  const dOp = e.getDashboardPayload({ circuit: CIRCUITS.OPERATIVO });
  const dCf = e.getDashboardPayload({ circuit: CIRCUITS.CONTRAFACTUAL });
  const dLd = e.getDashboardPayload({ circuit: CIRCUITS.RETO_ESCALERA });

  assert.strictEqual(dOp.kpis.totalStaked, 10);
  assert.strictEqual(dOp.kpis.netProfit, 12.5);
  assert.strictEqual(dCf.kpis.totalStaked, 20);
  assert.strictEqual(dCf.kpis.netProfit, -20);
  assert.strictEqual(dLd.kpis.totalStaked, 50000);
  assert.strictEqual(dLd.kpis.netProfit, 22000);
});

test('13. Compatibilidad con registros históricos existentes de picks_hoy.json y auditoría append-only', () => {
  const e = createSandboxEngine();
  const r1 = e.syncFromPicksHoy();
  assert.ok(r1.migratedLegacy >= 14, 'Debe preservar al menos los 14 registros históricos previos');
  assert.ok(r1.syncedOpportunities + r1.migratedLegacy >= 17, 'Debe sincronizar todas las combinadas de picks_hoy.json');

  // Re-ejecutar sync debe ser idempotente (0 nuevas migraciones legacy)
  const r2 = e.syncFromPicksHoy();
  assert.strictEqual(r2.migratedLegacy, 0);

  const dash = e.getDashboardPayload();
  assert.strictEqual(dash.counts.opportunities, r1.syncedOpportunities);
  assert.strictEqual(dash.counts.history, r1.migratedLegacy);
  assert.ok(dash.kpis.wonBets >= 7);
  assert.ok(dash.kpis.lostBets >= 7);
  assert.ok(Number.isFinite(dash.kpis.netProfit));
  assert.ok(dash.auditLog.length >= 17, 'Debe auditar las migraciones y oportunidades sincronizadas');
});

test('14. Frontend responsive, paridad dashboard.html === index.html, sintaxis JS y 116 hashes SHA-256 intactos', () => {
  const jsPath = path.join(ROOT, 'assets', 'js', 'parlaysModule.js');
  const cssPath = path.join(ROOT, 'assets', 'css', 'parlays-v2.css');
  const jsSrc = fs.readFileSync(jsPath, 'utf8');
  const cssSrc = fs.readFileSync(cssPath, 'utf8');

  // Validar compilación AST de parlaysModule.js
  new vm.Script(jsSrc, { filename: 'parlaysModule.js' });

  // Validar responsive CSS y patrones modernos
  assert.ok(cssSrc.includes('@container'), 'Debe usar @container para tabla responsive');
  assert.ok(cssSrc.includes('overscroll-behavior: contain'), 'Debe contener overscroll-behavior para <dialog>');
  assert.ok(cssSrc.includes('@media (max-width: 560px)'), 'Debe incluir breakpoints mobile');

  const dashHtml = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');
  const idxHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.strictEqual(dashHtml, idxHtml, 'dashboard.html e index.html deben ser idénticos');
  assert.ok(dashHtml.includes('parlays-v2.css?v=2.0'));
  assert.ok(dashHtml.includes('parlaysModule.js?v=2.0'));
  assert.ok(dashHtml.includes('id="parlaysV2Root"'));

  const audit = tracker.verifyIntegrity();
  assert.strictEqual(audit.alteredCount, 0);
  assert.strictEqual(audit.intactCount, 116);
});

console.log(`\n=== RESULTADO COMBINADAS 2.0: ${passed} PASS | ${failed} FAIL ===\n`);
process.exit(failed > 0 ? 1 : 0);
