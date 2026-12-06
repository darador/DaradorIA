/**
 * DARADOR IA 2.0 — FASE B (SHADOW / EXPERIMENTAL)
 * run_identity_audit.js
 *
 * Ejecuta la auditoría y reconciliación histórica completa de identidades
 * en modo no destructivo y genera `identity_audit_report.json`.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { runHistoricalIdentityAudit } = require('./identityAudit');

const OUT_PATH = path.join(__dirname, 'identity_audit_report.json');

function main() {
  const t0 = performance.now();
  const report = runHistoricalIdentityAudit();
  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);

  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), 'utf8');

  console.log(`\n=== FASE B: AUDITORÍA DE IDENTIDADES COMPLETADA EN ${elapsedSec}s ===`);
  console.log('Reep Release:', report.reepCapabilitiesAudit.release_tag, '| License:', report.reepCapabilitiesAudit.license);
  console.log('Reep Snapshot en memoria:', report.reepCapabilitiesAudit.loadedEntitiesInMemory, 'entidades |', report.reepCapabilitiesAudit.indexedBridgesInMemory, 'bridges');
  console.log('Conteos históricos auditados:', report.historicalReconciliationCounts);
  console.log('\n--- MÉTRICAS DE CALIDAD (§11) ---');
  console.log('  Benchmark Precision (VERIFIED):', report.qualityMetrics.benchmarkPrecisionVerified);
  console.log('  Benchmark Recall (Verificables):', report.qualityMetrics.benchmarkRecallVerifiable);
  console.log('  Benchmark FPR:', report.qualityMetrics.benchmarkFalsePositiveRate);
  console.log('  Falsos positivos legados evitados:', `${report.qualityMetrics.falsePositivesPrevented}/${report.qualityMetrics.legacyFalsePositivesReproduced}`);
  console.log('  Distribución de estados:', report.qualityMetrics.statusDistributionAllEntities);
  console.log('  Tasa resolución segura automática:', `${report.qualityMetrics.pctVerifiedSafeAuto}%`);
  console.log('  Cobertura Reep (única / cualquier candidato):', `${report.qualityMetrics.reepCoverageUniquePct}% / ${report.qualityMetrics.reepCoverageAnyCandidatePct}%`);
  console.log('  Cobertura Reep por tipo:', JSON.stringify(report.qualityMetrics.reepCoverageByType));
  console.log('  Cobertura StatsHub por tipo:', JSON.stringify(report.qualityMetrics.statshubCoverageByType));
  console.log('  Duplicados detectados:', report.qualityMetrics.duplicatesDetectedCount);
  console.log('  Cola revisión manual:', report.manualReviewQueueSummary.totalItemsNeedingReview, report.manualReviewQueueSummary.byEntityType);
  console.log('  Tiempo medio resolución:', `${report.qualityMetrics.meanResolutionTimeMs} ms`);
  console.log('  Distribución confidence:', report.qualityMetrics.confidenceDistribution);
  console.log('\n--- INTEGRIDAD Y VEREDICTO (§14-15) ---');
  console.log('  Integridad SHA-256:', report.isolationGuarantee.frozenIntegrity116Sha256);
  console.log('  CLASIFICACIÓN FINAL FASE B:', report.finalDecision.classification);
  console.log('  Rationale:', report.finalDecision.rationale);
  console.log(`\nReporte JSON guardado en: ${OUT_PATH}`);
}

if (require.main === module) {
  main();
}

module.exports = { main };
