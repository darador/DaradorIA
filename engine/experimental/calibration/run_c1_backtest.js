/**
 * SUBFASE C1 — BACKTEST Y BENCHMARK REPRODUCIBLE (SHIN 1993 VS PROPORCIONAL)
 *
 * Evalúa dos ejes complementarios y 100% reproducibles (solo lectura):
 *  1. BENCHMARK A (Exact Full-Book Multi-Bookmaker):
 *     Sobre engine/experimental/calibration/c1_multibook_snapshot_20261205.json
 *     (6 partidos reales de 6 ligas europeas con libros completos 2-way y 3-way
 *     en Pinnacle, Bet365, Paddy Power, BetMGM UK, Coral, Betway):
 *     - Comparación Shin vs Proporcional por mercado y por bookmaker (delta pp, z de Shin, overround).
 *     - Test de recuperación de probabilidad Sharp (distancia MAE, RMSE y KL-Divergence
 *       de libros soft deviggeados con Proporcional vs Shin frente al referente sharp Pinnacle,
 *       estratificado en mercados balanceados vs asimétricos).
 *
 *  2. BENCHMARK B (Histórico Real — 161 picks liquidados en historial_picks.json):
 *     Dado que el histórico almacenó cuotas single-sided (sin pata opuesta observada),
 *     se realiza una auditoría de sensibilidad explícitamente etiquetada
 *     (`single_sided_reconstructed`) bajo overround ∈ {1.04, 1.06, 1.08} y margen por casa,
 *     comparando Brier Score y Log Loss (con IC 95% por bootstrap determinista) por bucket
 *     de cuota, por mercado y por bookmaker.
 *
 * Exporta: engine/experimental/calibration/c1_market_probability_report.json
 * NO modifica ningún archivo productivo, ledger ni PredictionEngine V1.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  devigProportional,
  devigShin,
  compareDevigMethods,
  getEstimatedOverroundForBookmaker,
  devigSingleSidedReconstructed,
  evaluateDistanceToSharp
} = require('./marketProbabilityEngine');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SNAPSHOT_PATH = path.join(__dirname, 'c1_multibook_snapshot_20261205.json');
const REPORT_PATH = path.join(__dirname, 'c1_market_probability_report.json');

function round(v, d = 6) {
  if (!Number.isFinite(v)) return null;
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

function clampProb(p) {
  return Math.min(1 - 1e-6, Math.max(1e-6, p));
}

function brierScore(y, p) {
  return (p - y) * (p - y);
}

function logLoss(y, p) {
  const pc = clampProb(p);
  return -(y * Math.log(pc) + (1 - y) * Math.log(1 - pc));
}

/**
 * PRNG determinista (Mulberry32) para bootstrap 100% reproducible.
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pairedBootstrapCI(diffs, nBoot = 2000, seed = 20261205) {
  const n = diffs.length;
  if (n === 0) return { mean: null, ci95Low: null, ci95High: null, pValueTwoSided: null };
  const mean = diffs.reduce((a, b) => a + b, 0) / n;
  const rng = mulberry32(seed);
  const samples = new Array(nBoot);
  let countLE0 = 0;
  let countGE0 = 0;
  for (let b = 0; b < nBoot; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += diffs[Math.floor(rng() * n)];
    }
    const m = s / n;
    samples[b] = m;
    if (m <= 0) countLE0++;
    if (m >= 0) countGE0++;
  }
  samples.sort((a, b) => a - b);
  const low = samples[Math.floor(0.025 * nBoot)];
  const high = samples[Math.floor(0.975 * nBoot)];
  const pTwo = Math.min(1, 2 * Math.min(countLE0, countGE0) / nBoot);
  return {
    mean: round(mean, 6),
    ci95Low: round(low, 6),
    ci95High: round(high, 6),
    pValueTwoSided: round(pTwo, 4)
  };
}

function runBenchmarkA() {
  const snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  const records = [];
  const byMarket = {};
  const byBookmaker = {};
  const sharpComparisons = [];

  for (const match of snap.matches) {
    for (const mk of match.markets) {
      const pinnacleOdds = mk.byBookmaker?.Pinnacle || null;
      // Referente sharp: Pinnacle deviggeado por Shin (y verificamos también contra Pinnacle Proporcional)
      const pinnacleShin = pinnacleOdds ? devigShin(pinnacleOdds).probabilities : null;
      const pinnacleProp = pinnacleOdds ? devigProportional(pinnacleOdds).probabilities : null;

      for (const [bookmaker, oddsVec] of Object.entries(mk.byBookmaker)) {
        const cmp = compareDevigMethods(oddsVec, mk.labels);
        const rec = {
          match: match.match,
          league: match.league,
          market: mk.market,
          outcomeCount: mk.outcomeCount,
          bookmaker,
          overroundPct: cmp.overroundPct,
          shinZ: cmp.shinZ,
          asymmetryRatio: cmp.asymmetryRatio,
          maxAbsDiffPp: cmp.maxAbsDiffPp,
          outcomes: cmp.outcomes
        };
        records.push(rec);

        if (!byMarket[mk.market]) byMarket[mk.market] = [];
        byMarket[mk.market].push(rec);

        if (!byBookmaker[bookmaker]) byBookmaker[bookmaker] = [];
        byBookmaker[bookmaker].push(rec);

        // Comparación Soft Book -> Sharp Pinnacle (excluyendo a Pinnacle contra sí mismo)
        if (pinnacleOdds && bookmaker !== 'Pinnacle') {
          const pProp = cmp.outcomes.map(o => o.pProportional);
          const pShin = cmp.outcomes.map(o => o.pShin);
          const dPropVsPinShin = evaluateDistanceToSharp(pProp, pinnacleShin);
          const dShinVsPinShin = evaluateDistanceToSharp(pShin, pinnacleShin);
          const dPropVsPinProp = evaluateDistanceToSharp(pProp, pinnacleProp);
          const dShinVsPinProp = evaluateDistanceToSharp(pShin, pinnacleProp);

          sharpComparisons.push({
            match: match.match,
            market: mk.market,
            bookmaker,
            outcomeCount: mk.outcomeCount,
            asymmetryRatio: cmp.asymmetryRatio,
            overroundPct: cmp.overroundPct,
            vsPinnacleShin: {
              propMae: dPropVsPinShin.mae,
              shinMae: dShinVsPinShin.mae,
              maeDeltaShinMinusProp: dShinVsPinShin.mae - dPropVsPinShin.mae,
              propKl: dPropVsPinShin.klDivergence,
              shinKl: dShinVsPinShin.klDivergence,
              klDeltaShinMinusProp: dShinVsPinShin.klDivergence - dPropVsPinShin.klDivergence
            },
            vsPinnacleProp: {
              propMae: dPropVsPinProp.mae,
              shinMae: dShinVsPinProp.mae,
              maeDeltaShinMinusProp: dShinVsPinProp.mae - dPropVsPinProp.mae,
              propKl: dPropVsPinProp.klDivergence,
              shinKl: dShinVsPinProp.klDivergence,
              klDeltaShinMinusProp: dShinVsPinProp.klDivergence - dPropVsPinProp.klDivergence
            }
          });
        }
      }
    }
  }

  const summarizeGroup = (map) => {
    const out = {};
    for (const [k, arr] of Object.entries(map)) {
      const n = arr.length;
      const avgOverround = arr.reduce((a, r) => a + r.overroundPct, 0) / n;
      const avgZ = arr.reduce((a, r) => a + r.shinZ, 0) / n;
      const avgMaxDiffPp = arr.reduce((a, r) => a + r.maxAbsDiffPp, 0) / n;
      const peakMaxDiffPp = Math.max(...arr.map(r => r.maxAbsDiffPp));
      out[k] = {
        nQuotes: n,
        avgOverroundPct: round(avgOverround, 3),
        avgShinZ: round(avgZ, 5),
        avgMaxAbsDiffPp: round(avgMaxDiffPp, 3),
        peakMaxAbsDiffPp: round(peakMaxDiffPp, 3)
      };
    }
    return out;
  };

  const summarizeSharp = (subset) => {
    const n = subset.length;
    if (n === 0) return { nPairs: 0 };
    const mean = (fn) => subset.reduce((a, x) => a + fn(x), 0) / n;
    const winsVsPinShinMae = subset.filter(x => x.vsPinnacleShin.shinMae < x.vsPinnacleShin.propMae).length;
    const winsVsPinPropMae = subset.filter(x => x.vsPinnacleProp.shinMae < x.vsPinnacleProp.propMae).length;
    return {
      nPairs: n,
      vsPinnacleShin: {
        propMeanMae: round(mean(x => x.vsPinnacleShin.propMae), 6),
        shinMeanMae: round(mean(x => x.vsPinnacleShin.shinMae), 6),
        propMeanKl: round(mean(x => x.vsPinnacleShin.propKl), 6),
        shinMeanKl: round(mean(x => x.vsPinnacleShin.shinKl), 6),
        shinWinRateMaePct: round((winsVsPinShinMae / n) * 100, 1),
        maeDiffCI95: pairedBootstrapCI(subset.map(x => x.vsPinnacleShin.maeDeltaShinMinusProp)),
        klDiffCI95: pairedBootstrapCI(subset.map(x => x.vsPinnacleShin.klDeltaShinMinusProp))
      },
      vsPinnacleProp: {
        propMeanMae: round(mean(x => x.vsPinnacleProp.propMae), 6),
        shinMeanMae: round(mean(x => x.vsPinnacleProp.shinMae), 6),
        propMeanKl: round(mean(x => x.vsPinnacleProp.propKl), 6),
        shinMeanKl: round(mean(x => x.vsPinnacleProp.shinKl), 6),
        shinWinRateMaePct: round((winsVsPinPropMae / n) * 100, 1),
        maeDiffCI95: pairedBootstrapCI(subset.map(x => x.vsPinnacleProp.maeDeltaShinMinusProp)),
        klDiffCI95: pairedBootstrapCI(subset.map(x => x.vsPinnacleProp.klDeltaShinMinusProp))
      }
    };
  };

  const asymmetric = sharpComparisons.filter(x => x.asymmetryRatio >= 2.5);
  const balanced = sharpComparisons.filter(x => x.asymmetryRatio < 2.5);

  return {
    snapshotSource: snap.source,
    capturedAtUtc: snap.capturedAtUtc,
    totalCompleteBookQuotes: records.length,
    byMarket: summarizeGroup(byMarket),
    byBookmaker: summarizeGroup(byBookmaker),
    sharpBenchmarkPinnacle: {
      overall: summarizeSharp(sharpComparisons),
      asymmetricMarketsRatioGe2_5: summarizeSharp(asymmetric),
      balancedMarketsRatioLt2_5: summarizeSharp(balanced)
    },
    topDivergenceExamples: [...records]
      .sort((a, b) => b.maxAbsDiffPp - a.maxAbsDiffPp)
      .slice(0, 8)
      .map(r => ({
        match: r.match,
        market: r.market,
        bookmaker: r.bookmaker,
        overroundPct: r.overroundPct,
        shinZ: r.shinZ,
        asymmetryRatio: r.asymmetryRatio,
        maxAbsDiffPp: r.maxAbsDiffPp,
        outcomes: r.outcomes
      }))
  };
}

function getOddsBucket(odds) {
  if (odds < 1.40) return '<1.40';
  if (odds < 1.60) return '1.40-1.59';
  if (odds < 1.80) return '1.60-1.79';
  if (odds < 2.00) return '1.80-1.99';
  return '>=2.00';
}

function runBenchmarkB() {
  const hist = JSON.parse(fs.readFileSync(path.join(ROOT, 'historial_picks.json'), 'utf8')).picks || [];
  const ph = JSON.parse(fs.readFileSync(path.join(ROOT, 'picks_hoy.json'), 'utf8')).top_picks || [];
  const phMap = new Map(ph.map(p => [p.id, p]));

  const rows = [];
  for (const h of hist) {
    const st = String(h.status || '').toUpperCase();
    if (!['ACERTADA', 'GANADA', 'FALLADA', 'PERDIDA'].includes(st)) continue;
    const p = phMap.get(h.id) || {};
    const odds = Number(h.odds ?? p.odds);
    if (!Number.isFinite(odds) || odds <= 1.01) continue;
    const y = (st === 'ACERTADA' || st === 'GANADA') ? 1 : 0;
    const bookmaker = h.bookmaker || p.bookmaker || 'Unknown';
    const market = h.market || p.market || 'Unknown';
    rows.push({
      id: h.id,
      date: h.date || p.eventDateLocal || null,
      match: h.match || p.match,
      market,
      bookmaker,
      odds,
      bucket: getOddsBucket(odds),
      y
    });
  }

  const evalUnderScenario = (scenarioName, overroundFn) => {
    const evaluated = rows.map(r => {
      const beta = overroundFn(r);
      const dev = devigSingleSidedReconstructed(r.odds, beta);
      const bRaw = brierScore(r.y, dev.pRaw);
      const bProp = brierScore(r.y, dev.pProportional);
      const bShin = brierScore(r.y, dev.pShin);
      const llRaw = logLoss(r.y, dev.pRaw);
      const llProp = logLoss(r.y, dev.pProportional);
      const llShin = logLoss(r.y, dev.pShin);
      return {
        ...r,
        beta,
        pRaw: dev.pRaw,
        pProp: dev.pProportional,
        pShin: dev.pShin,
        deltaPp: dev.deltaPp,
        bRaw, bProp, bShin,
        llRaw, llProp, llShin,
        bDiff: bShin - bProp,
        llDiff: llShin - llProp
      };
    });

    const agg = (arr) => {
      const n = arr.length;
      if (n === 0) return { n: 0 };
      const mean = (fn) => arr.reduce((a, x) => a + fn(x), 0) / n;
      return {
        n,
        observedWinRatePct: round(mean(x => x.y) * 100, 2),
        meanRawPct: round(mean(x => x.pRaw) * 100, 2),
        meanPropPct: round(mean(x => x.pProp) * 100, 2),
        meanShinPct: round(mean(x => x.pShin) * 100, 2),
        meanDeltaPp: round(mean(x => x.deltaPp), 3),
        brierRaw: round(mean(x => x.bRaw), 5),
        brierProp: round(mean(x => x.bProp), 5),
        brierShin: round(mean(x => x.bShin), 5),
        brierDeltaShinMinusProp: pairedBootstrapCI(arr.map(x => x.bDiff)),
        logLossRaw: round(mean(x => x.llRaw), 5),
        logLossProp: round(mean(x => x.llProp), 5),
        logLossShin: round(mean(x => x.llShin), 5),
        logLossDeltaShinMinusProp: pairedBootstrapCI(arr.map(x => x.llDiff))
      };
    };

    const groupBy = (key) => {
      const map = {};
      for (const x of evaluated) {
        if (!map[x[key]]) map[x[key]] = [];
        map[x[key]].push(x);
      }
      const out = {};
      for (const [k, arr] of Object.entries(map)) {
        if (arr.length >= 5) out[k] = agg(arr);
      }
      return out;
    };

    return {
      scenario: scenarioName,
      overall: agg(evaluated),
      byOddsBucket: groupBy('bucket'),
      byMarketGe5: groupBy('market'),
      byBookmakerGe5: groupBy('bookmaker')
    };
  };

  return {
    methodologicalWarning: 'historial_picks.json almacena únicamente la cuota apostada (single-sided, 0 patas opuestas registradas). Los resultados de este bloque evalúan reconstrucción de sensibilidad 2-way; NO equivalen a cuotas opuestas observadas.',
    sampleSize: rows.length,
    dateRange: {
      minDate: rows.map(r => r.date).filter(Boolean).sort()[0] || null,
      maxDate: rows.map(r => r.date).filter(Boolean).sort().slice(-1)[0] || null
    },
    scenarios: {
      bookmakerEstimatedMargin: evalUnderScenario('bookmaker_estimated_margin', r => getEstimatedOverroundForBookmaker(r.bookmaker, 1.06)),
      fixedOverround104: evalUnderScenario('fixed_overround_1.04', () => 1.04),
      fixedOverround106: evalUnderScenario('fixed_overround_1.06', () => 1.06),
      fixedOverround108: evalUnderScenario('fixed_overround_1.08', () => 1.08)
    }
  };
}

function runC1Backtest(writeFile = true) {
  const benchmarkA = runBenchmarkA();
  const benchmarkB = runBenchmarkB();
  const report = {
    subphase: 'C1_MARKET_PROBABILITY_ENGINE',
    generatedAtUtc: new Date().toISOString(),
    isolationGuarantee: 'EXPERIMENTAL_SHADOW_ONLY — sin cambios en PredictionEngine V1, RiskManager ni ledger histórico.',
    benchmarkA_exactFullBook: benchmarkA,
    benchmarkB_historicalSingleSidedSensitivity: benchmarkB
  };
  if (writeFile) {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return report;
}

if (require.main === module) {
  const rep = runC1Backtest(true);
  console.log('=== C1 BENCHMARK A (EXACT FULL-BOOK) ===');
  console.log('Total quotes:', rep.benchmarkA_exactFullBook.totalCompleteBookQuotes);
  console.log('Sharp Benchmark (Overall):', JSON.stringify(rep.benchmarkA_exactFullBook.sharpBenchmarkPinnacle.overall, null, 2));
  console.log('Sharp Benchmark (Asymmetric ratio >= 2.5):', JSON.stringify(rep.benchmarkA_exactFullBook.sharpBenchmarkPinnacle.asymmetricMarketsRatioGe2_5, null, 2));
  console.log('Sharp Benchmark (Balanced ratio < 2.5):', JSON.stringify(rep.benchmarkA_exactFullBook.sharpBenchmarkPinnacle.balancedMarketsRatioLt2_5, null, 2));
  console.log('\n=== C1 BENCHMARK B (161 SETTLED PICKS — BOOKMAKER MARGIN) ===');
  console.log('Overall:', JSON.stringify(rep.benchmarkB_historicalSingleSidedSensitivity.scenarios.bookmakerEstimatedMargin.overall, null, 2));
  console.log('By Odds Bucket:', JSON.stringify(rep.benchmarkB_historicalSingleSidedSensitivity.scenarios.bookmakerEstimatedMargin.byOddsBucket, null, 2));
}

module.exports = { runC1Backtest };
