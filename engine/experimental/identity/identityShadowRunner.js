/**
 * DARADOR IA 2.0 — IDENTITY SHADOW INTEGRATION
 * identityShadowRunner.js
 *
 * Ejecuta el adaptador Shadow (`IdentityShadowAdapter`) en paralelo sobre
 * entidades reales nuevas de StatsHub (2026-12-06 / 2026-12-07), verificando:
 * - Cero interferencia y cero mutación en el flujo productivo.
 * - Baja latencia adicional.
 * - Integridad intacta de los 116/116 hashes SHA-256 congelados.
 * - Almacenamiento independiente deduplicado (`identity_shadow_log.json`).
 * - Reporte estructurado (`identity_shadow_report.json`).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { IdentityShadowAdapter, DEFAULT_SHADOW_LOG_PATH } = require('./identityShadowAdapter');
const observationTracker = require('../../prediction/observationTracker');

const DEFAULT_LIVE_BATCH_PATH = path.join(__dirname, 'shadow_live_statshub_20261206.json');
const DEFAULT_REPORT_PATH = path.join(__dirname, 'identity_shadow_report.json');

function runShadowExecution(options = {}) {
  const liveBatchPath = options.liveBatchPath || DEFAULT_LIVE_BATCH_PATH;
  const logPath = options.logPath || DEFAULT_SHADOW_LOG_PATH;
  const reportPath = options.reportPath || DEFAULT_REPORT_PATH;

  if (!fs.existsSync(liveBatchPath)) {
    throw new Error(`No se encontró el batch vivo de StatsHub en: ${liveBatchPath}`);
  }

  const liveBatch = JSON.parse(fs.readFileSync(liveBatchPath, 'utf8'));
  const runId = options.runId || 'shadow_live_20261206';
  const adapter = new IdentityShadowAdapter({
    runId,
    logPath,
    reepAdapter: options.reepAdapter
  });

  // 1. Observar TODAS las competiciones vivas (2026-12-06 / 2026-12-07, incluidas notListed)
  for (const comp of (liveBatch.competitions || [])) {
    adapter.observeCompetition({
      name: comp.name,
      country: comp.country,
      competitionId: comp.competitionId
    });
  }

  // 2. Observar TODOS los partidos vivos (2026-12-06 / 2026-12-07)
  for (const m of (liveBatch.matches || [])) {
    adapter.observeMatch({
      matchId: m.matchId,
      homeTeam: m.homeTeam,
      awayTeam: m.awayTeam,
      competition: m.competition,
      country: m.country,
      season: m.season || '2026/27',
      kickoffUtc: m.kickoffUtc,
      status: m.status
    });
  }

  // 3. Observar TODOS los equipos vivos (desde fixtures, teamProps, playerProps y teamNews)
  const teamObservedSet = new Set();
  const pushTeam = (teamObj) => {
    const key = `${teamObj.teamId || teamObj.teamName}::${teamObj.league || ''}::${teamObj.match || ''}`;
    if (teamObservedSet.has(key)) return;
    teamObservedSet.add(key);
    adapter.observeTeam(teamObj);
  };

  for (const tp of (liveBatch.teamProps || [])) {
    const matchStr = tp.venue === 'home'
      ? `${tp.teamName} vs ${tp.opponentTeamName}`
      : `${tp.opponentTeamName} vs ${tp.teamName}`;
    pushTeam({
      teamId: tp.teamId,
      teamName: tp.teamName,
      league: tp.leagueName,
      venue: tp.venue,
      match: matchStr
    });
  }

  for (const pp of (liveBatch.playerProps || [])) {
    const matchStr = pp.venue === 'home'
      ? `${pp.teamName} vs ${pp.opponentTeamName}`
      : `${pp.opponentTeamName} vs ${pp.teamName}`;
    pushTeam({
      teamId: pp.teamId,
      teamName: pp.teamName,
      league: pp.league,
      venue: pp.venue,
      match: matchStr
    });
  }

  for (const news of (liveBatch.teamNews || [])) {
    const fix = news.fixture || {};
    for (const t of (news.teams || [])) {
      pushTeam({
        teamId: t.teamId,
        teamName: t.team,
        league: fix.competition,
        venue: t.side,
        match: `${fix.home} vs ${fix.away}`
      });
    }
  }

  for (const m of (liveBatch.matches || [])) {
    // Observar también equipos de fixtures que no salieron en props (p.ej. filiales Celta Vigo B, Jong PSV)
    pushTeam({
      teamName: m.homeTeam,
      league: m.competition,
      country: m.country,
      venue: 'home',
      match: `${m.homeTeam} vs ${m.awayTeam}`
    });
    pushTeam({
      teamName: m.awayTeam,
      league: m.competition,
      country: m.country,
      venue: 'away',
      match: `${m.homeTeam} vs ${m.awayTeam}`
    });
  }

  // 4. Observar TODOS los jugadores vivos (desde getPropScreener + getTeamNews)
  for (const pp of (liveBatch.playerProps || [])) {
    adapter.observePlayer({
      playerId: pp.playerId,
      playerName: pp.playerName,
      teamId: pp.teamId,
      teamName: pp.teamName,
      league: pp.league,
      matchDateUtc: '2026-12-06T12:00:00.000Z'
    });
  }
  for (const news of (liveBatch.teamNews || [])) {
    const fix = news.fixture || {};
    for (const t of (news.teams || [])) {
      for (const pl of (t.players || [])) {
        adapter.observePlayer({
          playerId: pl.playerId,
          playerName: pl.player,
          teamId: t.teamId,
          teamName: t.team,
          league: fix.competition,
          matchDateUtc: '2026-12-06T16:00:00.000Z'
        });
      }
    }
  }

  // 5. Observar normalización de candidatos vivos (detecta colisiones reales en CandidateNormalizer)
  for (const pp of (liveBatch.playerProps || [])) {
    adapter.observeCandidateNormalization({
      ...pp,
      date: '2026-12-06',
      isPlayerProp: true,
      match: pp.venue === 'home' ? `${pp.teamName} vs ${pp.opponentTeamName}` : `${pp.opponentTeamName} vs ${pp.teamName}`
    });
  }
  for (const tp of (liveBatch.teamProps || [])) {
    adapter.observeCandidateNormalization({
      ...tp,
      date: '2026-12-06',
      isTeamProp: true,
      match: tp.venue === 'home' ? `${tp.teamName} vs ${tp.opponentTeamName}` : `${tp.opponentTeamName} vs ${tp.teamName}`
    });
  }

  // 6. Observar matching de bajas vivas (Lucía .includes() vs Fase B seguro)
  for (const news of (liveBatch.teamNews || [])) {
    const fix = news.fixture || {};
    const matchProps = (liveBatch.playerProps || []).filter(p => p.matchId === fix.matchId);
    const absences = (news.teams || []).flatMap(t => (t.players || []).map(pl => ({ ...pl, teamId: t.teamId })));
    // Comparar cada ausencia real contra props del mismo partido (y contra sí mismo para validar TP exacto)
    for (const abs of absences) {
      adapter.observeInjuryRosterMatch(
        { name: abs.player, playerId: abs.playerId, teamId: abs.teamId },
        abs
      );
      for (const mp of matchProps) {
        adapter.observeInjuryRosterMatch(
          { name: mp.playerName, playerId: mp.playerId, teamId: mp.teamId },
          abs
        );
      }
    }
  }

  // Verificación de integridad de los 116 hashes SHA-256 congelados
  const integrity = observationTracker.verifyIntegrity();

  const logMeta = adapter.persistShadowLog(logPath);
  const report = adapter.buildSummaryReport({
    base_commit: 'ab1e6bd',
    live_batch_source: liveBatch.source,
    live_batch_captured_at_utc: liveBatch.capturedAtUtc,
    live_batch_input_counts: liveBatch.counts,
    shadow_log_path: path.relative(path.resolve(__dirname, '..', '..', '..'), logMeta.path).replace(/\\/g, '/'),
    shadow_log_deduplicated_records: logMeta.recordCount,
    frozen_hashes_integrity: {
      verified_by: 'engine/prediction/observationTracker.js',
      intact: integrity.intactCount,
      altered: integrity.alteredCount
    }
  });

  if (options.writeReport !== false) {
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  }

  return { report, adapter, logMeta };
}

if (require.main === module) {
  const t0 = performance.now();
  const { report } = runShadowExecution();
  const totalSec = ((performance.now() - t0) / 1000).toFixed(2);

  console.log(`\n=== IDENTITY SHADOW INTEGRATION — EJECUCIÓN REAL COMPLETADA EN ${totalSec}s ===`);
  console.log('Fuente viva:', report.live_batch_source, '| Inputs:', report.live_batch_input_counts);
  console.log('Totales Shadow:', report.totals);
  console.log('Latencia:', report.latency_summary);
  console.log('Discrepancias por categoría:', report.discrepancies_by_category);
  console.log('Cobertura por tipo:', JSON.stringify(report.coverage_by_entity_type, null, 2));
  console.log('Integridad 116/116 SHA-256:', report.frozen_hashes_integrity);
  console.log(`Reporte JSON guardado en: ${DEFAULT_REPORT_PATH}`);
}

module.exports = {
  runShadowExecution,
  DEFAULT_LIVE_BATCH_PATH,
  DEFAULT_REPORT_PATH
};
