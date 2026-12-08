/**
 * DARADORBET — MIGRACIÓN OFICIAL DE TRANSICIÓN RETO ESCALERA
 *
 * A. Cierra el ciclo activo actual (Ciclo 1: $50.000 -> $934.476,43 ARS, 15 escalones ganados)
 *    con estado WON (GANADA), confirmado manualmente por el administrador,
 *    conservando el 100% de sus escalones, picks, cuotas, resultados y liquidaciones
 *    en `archivedLadders[]` con bloqueo de nuevas operaciones.
 * B. Crea un nuevo ciclo independiente activo:
 *    - Nombre: EL CAMINO AL MILLÓN
 *    - Capital inicial: 50.000 ARS
 *    - Objetivo: 1.000.000 ARS (20x)
 *    - Capital actual: 50.000 ARS (progreso 0%)
 *    - Estado: ACTIVE
 *    - Fecha de creación: timestamp real ISO UTC
 * C. Sincroniza api/fase11_prospective_dashboard.json sin tocar Daily Board,
 *    Risk Manager, motor de predicciones ni los 116 hashes SHA-256.
 */

const fs = require('fs');
const path = require('path');
const { ProspectiveLadderEngine, DEFAULT_LADDER_STATE_PATH } = require('../experimental/prospective/prospectiveLadderEngine');

const ROOT = path.join(__dirname, '..', '..');
const DASHBOARD_JSON_PATH = path.join(ROOT, 'api', 'fase11_prospective_dashboard.json');

const NEW_LADDER_ID = 'ladder_camino_al_millon_20261208';
const PREV_LADDER_ID = 'ladder_the_climb_cycle_1_20261125';

function runMigration() {
  const engine = new ProspectiveLadderEngine({ statePath: DEFAULT_LADDER_STATE_PATH });
  const before = engine.getState();

  if (before.ladderId === NEW_LADDER_ID) {
    console.log(`ℹ️ Migración ya aplicada previamente (escalera activa: ${before.ladderId} — ${before.ladderName}).`);
    return { skipped: true, activeLadder: before };
  }

  // Snapshot previo para verificación de integridad post-migración
  const beforeStepsSnapshot = JSON.stringify(before.stepHistory || []);
  const beforeFinalCapital = before.currentCapital;
  const beforeStepsCount = (before.stepHistory || []).length;

  const transitionTs = new Date().toISOString();

  const { archivedLadder, activeLadder } = engine.closeActiveAndStartNewLadder(
    {
      previousLadderId: PREV_LADDER_ID,
      previousLadderName: 'RETO ESCALERA — CICLO 1 (THE CLIMB)',
      finalStatus: 'WON',
      displayStatus: 'GANADA',
      closedAtUtc: transitionTs,
      closedBy: 'Administrador (Confirmación Manual)',
      closureReason: 'Cierre manual confirmado por el administrador como GANADA tras 15 escalones consecutivos ($50.000 → $934.476,43 ARS).'
    },
    {
      ladderId: NEW_LADDER_ID,
      ladderName: 'EL CAMINO AL MILLÓN',
      initialCapital: 50000,
      targetCapital: 1000000,
      targetMultiplier: 20,
      createdAtUtc: transitionTs
    }
  );

  // Actualizar etiqueta de referencia de escalón en la descripción de oportunidades del 08-12 (sin cambiar stats ni reglas)
  const rawState = JSON.parse(fs.readFileSync(DEFAULT_LADDER_STATE_PATH, 'utf8'));
  const normalizeRationale = (list) => (list || []).map(item => (
    item && typeof item.rationale === 'string'
      ? { ...item, rationale: item.rationale.replace(/Escalón 16/g, 'Escalón 1') }
      : item
  ));
  rawState.eligibleOpportunities = normalizeRationale(rawState.eligibleOpportunities);
  rawState.opportunities = normalizeRationale(rawState.opportunities);
  fs.writeFileSync(DEFAULT_LADDER_STATE_PATH, JSON.stringify(rawState, null, 2) + '\n', 'utf8');

  // Releer estado final con progressPct calculado
  const finalState = engine.getState();

  // Verificación estricta de integridad post-migración
  const archived = finalState.archivedLadders.find(a => a.ladderId === PREV_LADDER_ID);
  if (!archived) throw new Error('INTEGRITY_ERROR: No se encontró la escalera anterior archivada.');
  if (JSON.stringify(archived.stepHistory) !== beforeStepsSnapshot) {
    throw new Error('INTEGRITY_ERROR: El stepHistory archivado no coincide byte-a-byte con el registro original.');
  }
  if (archived.stepsCompleted !== beforeStepsCount || archived.finalCapital !== beforeFinalCapital) {
    throw new Error('INTEGRITY_ERROR: Capital final o cantidad de escalones archivados inconsistente.');
  }
  if (finalState.ladderId === archived.ladderId) {
    throw new Error('INTEGRITY_ERROR: ID reutilizado entre ciclo anterior y nuevo.');
  }
  if (finalState.initialCapital !== 50000 || finalState.targetCapital !== 1000000 || finalState.currentCapital !== 50000 || finalState.progressPct !== 0) {
    throw new Error('INTEGRITY_ERROR: Parámetros iniciales de EL CAMINO AL MILLÓN inválidos.');
  }

  // Sincronizar api/fase11_prospective_dashboard.json preservando métricas prospectivas existentes
  if (fs.existsSync(DASHBOARD_JSON_PATH)) {
    const dash = JSON.parse(fs.readFileSync(DASHBOARD_JSON_PATH, 'utf8'));
    dash.generatedAtUtc = transitionTs;
    dash.prospectiveLadder = finalState;
    dash.laddersSummary = engine.listAllLadders();
    if (Array.isArray(dash.opportunities)) {
      dash.opportunities = normalizeRationale(dash.opportunities);
    }
    fs.writeFileSync(DASHBOARD_JSON_PATH, JSON.stringify(dash, null, 2) + '\n', 'utf8');
  }

  console.log('✅ Migración completada con éxito:');
  console.log(`   - Escalera archivada: ${archived.ladderId} | ${archived.status} (${archived.displayStatus}) | ${archived.stepsCompleted} escalones | $${archived.initialCapital} -> $${archived.finalCapital} (+$${archived.economicResult}, ${archived.multiplierAchieved}x)`);
  console.log(`   - Nueva escalera activa: ${finalState.ladderId} | "${finalState.ladderName}" | ${finalState.status} | $${finalState.initialCapital} -> $${finalState.targetCapital} (${finalState.targetMultiplier}x) | Progreso: ${finalState.progressPct}%`);

  return { skipped: false, archivedLadder: archived, activeLadder: finalState };
}

if (require.main === module) {
  runMigration();
}

module.exports = { runMigration, NEW_LADDER_ID, PREV_LADDER_ID };
