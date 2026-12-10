const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 3333;
const HOST = '0.0.0.0';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml'
};

function saveLadderEvidenceDataUrl(dataUrl, stepNum) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    throw new Error('Formato de imagen inválido. Solo se admiten PNG, JPG o WEBP.');
  }
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > 5 * 1024 * 1024) {
    throw new Error('La imagen supera el tamaño máximo permitido (5 MB).');
  }
  const dir = path.join(__dirname, 'assets', 'evidence', 'ladder');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const safeStep = Number.isFinite(Number(stepNum)) ? Number(stepNum) : 0;
  const fileName = `ladder_step_${safeStep}_${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(dir, fileName), buf);
  return `assets/evidence/ladder/${fileName}`;
}

function attachEvidenceToLadderDisk(evidencePath, { step, betId, ladderId }) {
  if (!evidencePath) return null;
  const statePath = path.join(__dirname, 'engine', 'storage_data', 'fase11_prospective_ladder.json');
  const dashPath = path.join(__dirname, 'api', 'fase11_prospective_dashboard.json');
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  let updated = false;

  const matchRecord = (r) => r && (
    (betId && r.betId === betId) ||
    (step != null && Number(r.step) === Number(step))
  );

  if (!ladderId || st.ladderId === ladderId) {
    if (st.openBet && matchRecord(st.openBet)) {
      st.openBet.evidenceImage = evidencePath;
      updated = true;
    }
    if (Array.isArray(st.stepHistory)) {
      for (const h of st.stepHistory) {
        if (matchRecord(h)) {
          h.evidenceImage = evidencePath;
          updated = true;
        }
      }
    }
    if (st.lastSettlement && matchRecord(st.lastSettlement)) {
      st.lastSettlement.evidenceImage = evidencePath;
    }
  }
  if (!updated && Array.isArray(st.archivedLadders)) {
    for (const arch of st.archivedLadders) {
      if (ladderId && arch.ladderId !== ladderId) continue;
      for (const h of (arch.stepHistory || [])) {
        if (matchRecord(h)) {
          h.evidenceImage = evidencePath;
          updated = true;
        }
      }
    }
  }

  if (updated) {
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2) + '\n', 'utf8');
    try {
      const dash = JSON.parse(fs.readFileSync(dashPath, 'utf8'));
      const initCap = Number(st.initialCapital || 50000);
      const tgtCap = Number(st.targetCapital || 1000000);
      const curCap = Number(st.currentCapital || initCap);
      const span = tgtCap - initCap;
      const progressPct = Number(Math.min(100, Math.max(0, span > 0 ? ((curCap - initCap) / span) * 100 : 0)).toFixed(4));
      dash.generatedAtUtc = new Date().toISOString();
      dash.prospectiveLadder = {
        ...dash.prospectiveLadder,
        ...st,
        progressPct
      };
      fs.writeFileSync(dashPath, JSON.stringify(dash, null, 2) + '\n', 'utf8');
    } catch (e) {}
  }
  return { updated, state: st };
}

const server = http.createServer((req, res) => {
  let reqPath = req.url.split('?')[0];

  // Manejo de CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return;
  }

  // API Reto Escalera: Consulta independiente de ciclos (activo + archivados)
  if (reqPath === '/api/ladder/cycles' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    try {
      const { ProspectiveLadderEngine } = require('./engine/experimental/prospective/prospectiveLadderEngine');
      const engine = new ProspectiveLadderEngine();
      const urlParams = new URLSearchParams(req.url.split('?')[1] || '');
      const ladderId = urlParams.get('ladderId');
      if (ladderId) {
        const found = engine.getLadderById(ladderId);
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ status: 'error', message: `Escalera "${ladderId}" no encontrada.` }));
          return;
        }
        res.end(JSON.stringify({ status: 'ok', ladder: found }, null, 2));
        return;
      }
      res.end(JSON.stringify({ status: 'ok', ladders: engine.listAllLadders() }, null, 2));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', message: err.message }));
    }
    return;
  }

  // API Reto Escalera: Liquidación manual de la apuesta abierta
  if (reqPath === '/api/ladder/settle' && req.method === 'POST') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });

    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const { ProspectiveLadderEngine } = require('./engine/experimental/prospective/prospectiveLadderEngine');
        const { ProspectiveAnalyticsExporter } = require('./engine/experimental/prospective/prospectiveAnalyticsExporter');
        const engine = new ProspectiveLadderEngine();
        const state = engine.getState();

        const betId = payload.betId || (state.openBet ? state.openBet.betId : null);
        if (!betId) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ status: 'error', message: 'No hay ninguna apuesta abierta para liquidar en el Reto Escalera.' }));
          return;
        }

        // Verificar si ya fue liquidada
        const alreadySettled = (state.stepHistory || []).find(h => h.betId === betId);
        if (alreadySettled) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            status: 'error',
            message: `El pick ya fue liquidado previamente como ${alreadySettled.status} (${alreadySettled.settlementType || 'AUTOMATIC'}). No se permite doble liquidación.`,
            record: alreadySettled
          }));
          return;
        }

        const outcome = String(payload.outcome || 'WON').toUpperCase();
        if (outcome !== 'WON') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ status: 'error', message: 'Por el momento esta acción solo permite registrar resultado WON.' }));
          return;
        }

        const nowIso = new Date().toISOString();
        const result = engine.settleOpenBet(betId, {
          ladderId: payload.ladderId || null,
          confirmed: true,
          outcome: 'WON',
          settledAtUtc: nowIso,
          source: 'Registro Manual de Usuario',
          settlementType: 'MANUAL',
          settledBy: payload.settledBy || 'Usuario (Manual)',
          manualNotes: payload.notes || 'Liquidación confirmada manualmente por el usuario desde la interfaz del Reto Escalera.'
        });

        // Sincronizar api/fase11_prospective_dashboard.json
        let dashExport = null;
        try {
          const exporter = new ProspectiveAnalyticsExporter();
          dashExport = exporter.export();
        } catch (expErr) {
          console.warn('[Server] Error sincronizando export analítico:', expErr.message);
        }

        res.end(JSON.stringify({
          status: 'ok',
          message: `Pick ${result.record.selection} marcado como GANADO exitosamente. Escalón ${result.record.step} completado. Avanzado al Escalón ${result.state.currentStep}.`,
          result
        }, null, 2));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'error', message: err.message }));
      }
    });
    return;
  }

  // API Reto Escalera: Liquidación manual directa (abre y liquida WON en un paso)
  if (reqPath === '/api/ladder/settle-direct' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const { ProspectiveLadderEngine } = require('./engine/experimental/prospective/prospectiveLadderEngine');
        const { ProspectiveAnalyticsExporter } = require('./engine/experimental/prospective/prospectiveAnalyticsExporter');
        const engine = new ProspectiveLadderEngine();
        const state = engine.getState();

        // Idempotencia: si el escalón solicitado ya fue liquidado en el ciclo actual, responder OK sin duplicar
        const reqStep = Number(payload.step || state.currentStep);
        const existingStep = (state.stepHistory || []).find(
          h => Number(h.step) === reqStep && Number(h.cycle || 1) === Number(state.currentCycle || 1)
        );
        if (existingStep) {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store, no-cache, must-revalidate'
          });
          res.end(JSON.stringify({
            status: 'ok',
            alreadySettled: true,
            message: `Escalón ${reqStep} ya se encontraba liquidado (${existingStep.status}).`,
            record: existingStep,
            state
          }, null, 2));
          return;
        }

        // Sincronizar pasos manuales previos faltantes si el cliente viene adelantado desde localStorage
        if (Array.isArray(payload.stepHistory) && reqStep > Number(state.currentStep || 1)) {
          const missingPrior = payload.stepHistory
            .filter(h => Number(h.step) >= Number(state.currentStep || 1) && Number(h.step) < reqStep && String(h.status || '').toUpperCase() === 'WON')
            .sort((a, b) => Number(a.step) - Number(b.step));
          for (const prev of missingPrior) {
            const openedPrev = engine.openManualBet({
              match: prev.match || `Escalón ${prev.step} (Manual)`,
              competition: prev.competition || 'Manual',
              market: prev.market || 'Otro / En Vivo',
              selection: prev.selection || 'Ganada (Manual)',
              line: prev.line || '',
              odds: Number(prev.odds),
              notes: prev.rationale || prev.manualNotes || 'Sincronizado desde navegador.'
            });
            engine.settleOpenBet(openedPrev.bet.betId, {
              confirmed: true,
              outcome: 'WON',
              settledAtUtc: prev.settledAtUtc || new Date().toISOString(),
              source: prev.source || 'Registro Manual de Usuario',
              settlementType: 'MANUAL',
              settledBy: prev.settledBy || 'Usuario (Manual)',
              manualNotes: prev.rationale || prev.manualNotes || 'Sincronizado desde navegador.'
            });
          }
        }

        // 1. Si no hay apuesta abierta activa, abrirla con los datos enviados
        const latestState = engine.getState();
        let betId = latestState.openBet && latestState.openBet.legacyStatus !== 'LEGACY_OUT_OF_RULES'
          ? latestState.openBet.betId
          : null;

        if (!betId) {
          const opened = engine.openManualBet({
            ladderId: payload.ladderId || null,
            match: payload.match,
            competition: payload.competition || 'Manual',
            market: payload.market || 'Apuesta en Vivo',
            selection: payload.selection,
            line: payload.line || '',
            odds: payload.odds,
            notes: payload.rationale || payload.notes || 'Liquidación manual directa ganada.'
          });
          betId = opened.bet.betId;
        }

        // 2. Liquidar inmediatamente como WON y exportar dashboard JSON
        const nowIso = payload.settledAtUtc || new Date().toISOString();
        const result = engine.settleOpenBet(betId, {
          ladderId: payload.ladderId || null,
          confirmed: true,
          outcome: 'WON',
          settledAtUtc: nowIso,
          source: payload.source || 'Registro Manual Directo de Usuario',
          settlementType: 'MANUAL',
          settledBy: payload.settledBy || 'Usuario (Manual)',
          manualNotes: payload.rationale || payload.notes || 'Liquidación manual directa ganada.'
        });

        let savedEvidencePath = payload.evidenceImage || null;
        if (payload.evidenceDataUrl) {
          savedEvidencePath = saveLadderEvidenceDataUrl(payload.evidenceDataUrl, result.record.step);
        }
        if (savedEvidencePath) {
          attachEvidenceToLadderDisk(savedEvidencePath, {
            step: result.record.step,
            betId: result.record.betId,
            ladderId: payload.ladderId || result.state.ladderId
          });
          result.record.evidenceImage = savedEvidencePath;
        }

        try {
          const exporter = new ProspectiveAnalyticsExporter();
          exporter.export();
        } catch (expErr) {
          console.warn('[Server] Error sincronizando export analítico (settle-direct):', expErr.message);
        }
        if (savedEvidencePath) {
          attachEvidenceToLadderDisk(savedEvidencePath, {
            step: result.record.step,
            betId: result.record.betId,
            ladderId: payload.ladderId || result.state.ladderId
          });
        }

        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store, no-cache, must-revalidate'
        });
        res.end(JSON.stringify({
          status: 'ok',
          message: `Escalón ${result.record.step} conquistado y persistido en disco. Capital: ${result.state.currentCapital}. Avanzado al Escalón ${result.state.currentStep}.`,
          result
        }, null, 2));
      } catch (err) {
        res.writeHead(400, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ status: 'error', message: err.message }));
      }
    });
    return;
  }

  // API Reto Escalera: Agregar pick manual en vivo (corregido writeHead dentro de try/catch + evidencia opcional)
  if (reqPath === '/api/ladder/open-manual' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const { ProspectiveLadderEngine } = require('./engine/experimental/prospective/prospectiveLadderEngine');
        const { ProspectiveAnalyticsExporter } = require('./engine/experimental/prospective/prospectiveAnalyticsExporter');
        const engine = new ProspectiveLadderEngine();

        const result = engine.openManualBet(payload);

        let savedEvidencePath = payload.evidenceImage || null;
        if (payload.evidenceDataUrl) {
          savedEvidencePath = saveLadderEvidenceDataUrl(payload.evidenceDataUrl, result.bet.step);
        }
        if (savedEvidencePath) {
          attachEvidenceToLadderDisk(savedEvidencePath, {
            step: result.bet.step,
            betId: result.bet.betId,
            ladderId: payload.ladderId || result.state.ladderId
          });
          result.bet.evidenceImage = savedEvidencePath;
        }

        try {
          const exporter = new ProspectiveAnalyticsExporter();
          exporter.export();
        } catch (expErr) {
          console.warn('[Server] Error sincronizando export analítico:', expErr.message);
        }
        if (savedEvidencePath) {
          attachEvidenceToLadderDisk(savedEvidencePath, {
            step: result.bet.step,
            betId: result.bet.betId,
            ladderId: payload.ladderId || result.state.ladderId
          });
        }

        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store, no-cache, must-revalidate'
        });
        res.end(JSON.stringify({
          status: 'ok',
          message: `Pick manual abierto con éxito para el Escalón ${result.bet.step}: ${result.bet.match} — ${result.bet.selection} @${result.bet.odds}.`,
          bet: result.bet,
          state: result.state
        }, null, 2));
      } catch (err) {
        res.writeHead(400, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ status: 'error', message: err.message }));
      }
    });
    return;
  }

  // API Reto Escalera: Subir / adjuntar captura de evidencia a un escalón
  if (reqPath === '/api/ladder/upload-evidence' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        if (!payload.dataUrl) {
          throw new Error('Se requiere una imagen en base64 (dataUrl).');
        }
        const evidenceImage = saveLadderEvidenceDataUrl(payload.dataUrl, payload.step);
        const resAttach = attachEvidenceToLadderDisk(evidenceImage, {
          step: payload.step,
          betId: payload.betId || null,
          ladderId: payload.ladderId || null
        });
        if (!resAttach || !resAttach.updated) {
          throw new Error(`No se encontró el Escalón ${payload.step || ''} para asociar la evidencia.`);
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({
          status: 'ok',
          message: `Evidencia guardada en ${evidenceImage}`,
          evidenceImage,
          state: resAttach.state
        }, null, 2));
      } catch (err) {
        res.writeHead(400, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ status: 'error', message: err.message }));
      }
    });
    return;
  }

  // =========================================================================
  // API COMBINADAS 2.0 — Gestión, registro, seguimiento y liquidación
  // =========================================================================
  if (reqPath === '/api/parlays/state' && req.method === 'GET') {
    try {
      const { ParlaysEngine } = require('./engine/parlays/parlaysEngine');
      const engine = new ParlaysEngine();
      engine.syncFromPicksHoy();
      const urlParams = new URLSearchParams(req.url.split('?')[1] || '');
      const circuit = urlParams.get('circuit') || 'ALL';
      const includeLegacy = urlParams.get('includeLegacy') !== 'false';
      const payload = engine.getDashboardPayload({ circuit, includeLegacy });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store, no-cache, must-revalidate'
      });
      res.end(JSON.stringify({ status: 'ok', ...payload }, null, 2));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ status: 'error', message: err.message }));
    }
    return;
  }

  if (reqPath === '/api/parlays/register' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const { ParlaysEngine } = require('./engine/parlays/parlaysEngine');
        const engine = new ParlaysEngine();
        engine.syncFromPicksHoy();
        const bet = engine.registerBet(payload);
        const state = engine.getDashboardPayload({ circuit: 'ALL' });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ status: 'ok', bet, state }, null, 2));
      } catch (err) {
        const code = err.code === 'DUPLICATE_BET_PREVENTED' ? 409 : 400;
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ status: 'error', code: err.code || 'BAD_REQUEST', message: err.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/parlays/update-leg' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const { ParlaysEngine } = require('./engine/parlays/parlaysEngine');
        const engine = new ParlaysEngine();
        const bet = engine.updateLegStatus(payload.betId, payload.legId, payload.status, {
          actualStat: payload.actualStat,
          actor: payload.actor || 'user'
        });
        const state = engine.getDashboardPayload({ circuit: 'ALL' });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ status: 'ok', bet, state }, null, 2));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ status: 'error', message: err.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/parlays/settle' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const { ParlaysEngine } = require('./engine/parlays/parlaysEngine');
        const engine = new ParlaysEngine();
        const result = engine.settleBet(payload.betId, {
          legUpdates: payload.legUpdates,
          actor: payload.actor || 'user'
        });
        const state = engine.getDashboardPayload({ circuit: 'ALL' });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ status: 'ok', ...result, state }, null, 2));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ status: 'error', code: err.code || 'SETTLE_ERROR', message: err.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/parlays/refresh-results' && req.method === 'POST') {
    try {
      const { ParlaysEngine } = require('./engine/parlays/parlaysEngine');
      const engine = new ParlaysEngine();
      engine.syncFromPicksHoy();
      const syncRes = engine.refreshResultsFromLocalLedger();
      const state = engine.getDashboardPayload({ circuit: 'ALL' });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify({ status: 'ok', ...syncRes, state }, null, 2));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ status: 'error', message: err.message }));
    }
    return;
  }

  if (reqPath === '/api/health') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store, no-cache'
    });
    let picksCount = 0;
    try {
      const picks = JSON.parse(fs.readFileSync(path.join(__dirname, 'picks_hoy.json'), 'utf8'));
      picksCount = picks.top_picks ? picks.top_picks.length : 0;
    } catch (e) {}
    res.end(JSON.stringify({ status: 'ok', serverTime: new Date().toISOString(), activePicks: picksCount }));
    return;
  }

  // API de Scheduler Central (Fase 13: Automatización del Motor)
  if (reqPath.startsWith('/api/scheduler/')) {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });

    try {
      const centralScheduler = require('./engine/scheduler/centralScheduler');
      const action = reqPath.replace('/api/scheduler/', '');

      if (action === 'status') {
        res.end(JSON.stringify({ status: 'ok', data: centralScheduler.getState() }, null, 2));
      } else if (action === 'start') {
        const result = centralScheduler.startDaemon();
        res.end(JSON.stringify({ status: 'ok', action: 'start', result }, null, 2));
      } else if (action === 'stop') {
        const result = centralScheduler.stopDaemon();
        res.end(JSON.stringify({ status: 'ok', action: 'stop', result }, null, 2));
      } else if (action === 'trigger') {
        const urlParams = new URLSearchParams(req.url.split('?')[1] || '');
        const task = urlParams.get('task') || 'pipeline';
        if (task === 'discovery') {
          centralScheduler.runDiscoveryJob().then(r => console.log('[API Trigger] Discovery completado:', r));
        } else if (task === 'pipeline') {
          centralScheduler.runPipelineJob().then(r => console.log('[API Trigger] Pipeline completado:', r));
        } else if (task === 'lineups') {
          centralScheduler.runLineupsJob().then(r => console.log('[API Trigger] Lineups completado:', r));
        } else if (task === 'settlement') {
          centralScheduler.runSettlementJob().then(r => console.log('[API Trigger] Settlement completado:', r));
        }
        res.end(JSON.stringify({ status: 'ok', message: `Tarea '${task}' iniciada en segundo plano.` }));
      } else {
        res.end(JSON.stringify({ status: 'ok', data: centralScheduler.getState() }, null, 2));
      }
    } catch (schedErr) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', message: schedErr.message }));
    }
    return;
  }

  // API de monitoreo operativo de procesos y frecuencias
  if (reqPath === '/api/system/processes' || reqPath === '/api/processes' || reqPath === '/api/processes.json') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    try {
      const processMonitor = require('./engine/scheduler/processMonitor');
      const report = processMonitor.auditProcesses();
      res.end(JSON.stringify(report, null, 2));
    } catch (err) {
      const fallbackFile = path.join(__dirname, 'api/processes.json');
      if (fs.existsSync(fallbackFile)) {
        res.end(fs.readFileSync(fallbackFile, 'utf8'));
      } else {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'error', message: err.message }));
      }
    }
    return;
  }

  // API de métricas dinámicas y evaluación
  if (reqPath === '/api/metrics' || reqPath === '/api/metrics.json') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    try {
      const evaluator = require('./engine/evaluation/evaluator');
      const evalMetrics = evaluator.evaluatePerformance();
      let historySummary = null;
      let totalPicksInHistory = 0;
      let historyPicks = [];
      try {
        const histRaw = fs.readFileSync(path.join(__dirname, 'historial_picks.json'), 'utf8');
        const history = JSON.parse(histRaw);
        historySummary = history.summary || null;
        historyPicks = (history.picks || history.history || []).filter(p => !p.id?.startsWith('pick_settle_'));
        totalPicksInHistory = historyPicks.length;
      } catch (e) {}

      // Separación de universos: Métricas predictivas globales vs Portfolio aprobado por Elena
      const elenaPicks = historyPicks.filter(p => p.elena_decision === 'APROBADO' || p.status === 'APROBADO' || !p.status?.includes('RECHAZADO'));
      const elenaSettled = elenaPicks.filter(p => p.status === 'ACERTADA' || p.status === 'FALLADA' || p.status === 'GANADA' || p.status === 'PERDIDA');
      const elenaWon = elenaSettled.filter(p => p.status === 'ACERTADA' || p.status === 'GANADA').length;

      const dynamicMetrics = {
        status: 'ok',
        updatedAt: new Date().toISOString(),
        totalTrackedPicks: totalPicksInHistory,
        summary: historySummary,
        portfolioElena: {
          totalTracked: elenaPicks.length,
          settled: elenaSettled.length,
          won: elenaWon,
          winRatePct: elenaSettled.length > 0 ? Number(((elenaWon / elenaSettled.length) * 100).toFixed(1)) : 0.0
        },
        evaluation: evalMetrics
      };

      // Mantener sincronizado api/metrics.json en disco
      try {
        const staticMetricsPath = path.join(__dirname, 'api/metrics.json');
        fs.writeFileSync(staticMetricsPath, JSON.stringify(dynamicMetrics, null, 2), 'utf8');
      } catch (e) {}

      res.end(JSON.stringify(dynamicMetrics, null, 2));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', message: err.message }));
    }
    return;
  }

  if (reqPath === '/' || reqPath === '') reqPath = '/dashboard.html';

  const filePath = path.join(__dirname, reqPath);

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Archivo no encontrado: ' + reqPath);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0'
    });
    res.end(data);
  });
});

server.on('error', (e) => {
  console.error('[Server Error]', e.message);
});

server.listen(PORT, HOST, () => {
  console.log(`\n======================================================`);
  console.log(`⚡ Servidor DaradorIA / DaradorBET Activo`);
  console.log(`🌐 Acceso local: http://localhost:${PORT}/dashboard.html`);
  console.log(`🌐 Acceso IP:    http://127.0.0.1:${PORT}/dashboard.html`);
  console.log(`📡 Salud API:    http://localhost:${PORT}/api/health`);
  console.log(`📡 Scheduler:    http://localhost:${PORT}/api/scheduler/status`);
  console.log(`======================================================\n`);

  if (process.env.AUTO_START_DAEMON !== 'false') {
    try {
      const centralScheduler = require('./engine/scheduler/centralScheduler');
      centralScheduler.startDaemon();
    } catch (e) {
      console.warn('[Server] No se pudo iniciar el scheduler automáticamente:', e.message);
    }
  }
});
