/**
 * DARADORBET — COMBINADAS 2.0 ENGINE (Parlays Lifecycle, Registration, Settlement & Audit)
 *
 * Responsabilidades:
 * - Separar estrictamente OPORTUNIDADES (no jugadas) de APUESTAS REGISTRADAS (dinero/stake real).
 * - Preservar snapshot inmutable de selecciones y cuotas originales al registrar una apuesta.
 * - Manejar dos dimensiones independientes de estado:
 *     A) operationalStatus: OPPORTUNITY | REGISTERED | IN_PROGRESS | AWAITING_SETTLEMENT | SETTLED
 *     B) betResult:         null | WON | LOST | VOID | HALF_WON | HALF_LOST
 *     C) leg.status:        PENDING | IN_PROGRESS | WON | LOST | VOID | HALF_WON | HALF_LOST
 * - Garantizar idempotencia en migración, registro (anti-duplicados) y liquidación.
 * - Separar circuitos operativos: OPERATIVO | CONTRAFACTUAL | RETO_ESCALERA.
 * - Auditar cada transición de estado en auditLog (append-only).
 * - Nunca incluir oportunidades no jugadas en estadísticas económicas ni modificar PredictionEngine/RiskManager/StatsHub.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.join(__dirname, '..', '..');
const DEFAULT_STORAGE_PATH = path.join(ROOT_DIR, 'engine', 'storage_data', 'parlays_ledger.json');
const DEFAULT_PICKS_HOY_PATH = path.join(ROOT_DIR, 'picks_hoy.json');
const DEFAULT_HISTORIAL_PATH = path.join(ROOT_DIR, 'historial_picks.json');

const OPERATIONAL_STATUSES = Object.freeze({
  OPPORTUNITY: 'OPPORTUNITY',
  REGISTERED: 'REGISTERED',
  IN_PROGRESS: 'IN_PROGRESS',
  AWAITING_SETTLEMENT: 'AWAITING_SETTLEMENT',
  SETTLED: 'SETTLED'
});

const BET_RESULTS = Object.freeze({
  WON: 'WON',
  LOST: 'LOST',
  VOID: 'VOID',
  HALF_WON: 'HALF_WON',
  HALF_LOST: 'HALF_LOST'
});

const LEG_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  IN_PROGRESS: 'IN_PROGRESS',
  WON: 'WON',
  LOST: 'LOST',
  VOID: 'VOID',
  HALF_WON: 'HALF_WON',
  HALF_LOST: 'HALF_LOST'
});

const CIRCUITS = Object.freeze({
  OPERATIVO: 'OPERATIVO',
  CONTRAFACTUAL: 'CONTRAFACTUAL',
  RETO_ESCALERA: 'RETO_ESCALERA'
});

const FINAL_LEG_STATUSES = new Set([
  LEG_STATUSES.WON,
  LEG_STATUSES.LOST,
  LEG_STATUSES.VOID,
  LEG_STATUSES.HALF_WON,
  LEG_STATUSES.HALF_LOST
]);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round3(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function normalizeProfile(rawType) {
  const s = String(rawType || '').toLowerCase();
  if (s.includes('conserv')) return 'CONSERVADORA';
  if (s.includes('valor') || s.includes('value') || s.includes('+ev')) return 'VALOR';
  return 'CONSERVADORA';
}

function normalizeCircuit(rawCircuit) {
  const s = String(rawCircuit || 'OPERATIVO').toUpperCase().trim();
  if (s === 'RETO_ESCALERA' || s === 'ESCALERA' || s === 'LADDER') return CIRCUITS.RETO_ESCALERA;
  if (s === 'CONTRAFACTUAL' || s === 'COUNTERFACTUAL' || s === 'SHADOW') return CIRCUITS.CONTRAFACTUAL;
  return CIRCUITS.OPERATIVO;
}

function extractDateFromParlay(p) {
  if (p.date && /^\d{4}-\d{2}-\d{2}$/.test(p.date)) return p.date;
  const idMatch = String(p.id || '').match(/(20\d{2})(\d{2})(\d{2})/);
  if (idMatch) return `${idMatch[1]}-${idMatch[2]}-${idMatch[3]}`;
  const confMatch = String(p.confidence || '').match(/(\d{2})\/(\d{2})\/(20\d{2})/);
  if (confMatch) return `${confMatch[3]}-${confMatch[2]}-${confMatch[1]}`;
  return new Date().toISOString().slice(0, 10);
}

function extractCompetitionFromMatch(matchStr) {
  const m = String(matchStr || '').match(/\(([^)·]+)(?:·|\))/);
  return m ? m[1].trim() : 'Múltiples';
}

function extractCleanMatchName(matchStr) {
  return String(matchStr || '').replace(/\s*\([^)]*\)\s*$/, '').trim() || String(matchStr || '');
}

function extractCompetitionsSummary(legs) {
  const comps = [];
  for (const l of (legs || [])) {
    const c = l.competition || extractCompetitionFromMatch(l.match);
    if (c && !comps.includes(c)) comps.push(c);
  }
  if (comps.length === 0) return 'Multi-competición';
  if (comps.length === 1) return comps[0];
  if (comps.length === 2) return `${comps[0]} + ${comps[1]}`;
  return `${comps[0]} + ${comps.length - 1} más`;
}

function parseLegacyLegStatus(selectionText, parentResult) {
  const txt = String(selectionText || '');
  if (txt.includes('✅')) return LEG_STATUSES.WON;
  if (txt.includes('❌')) return LEG_STATUSES.LOST;
  if (txt.includes('🚫') || /anulada|void/i.test(txt)) return LEG_STATUSES.VOID;
  if (parentResult === BET_RESULTS.WON) return LEG_STATUSES.WON;
  return LEG_STATUSES.PENDING;
}

function cleanSelectionText(selectionText) {
  return String(selectionText || '').replace(/^[✅❌🚫⏳⚡]\s*/, '').trim();
}

function mapLegacyBetResult(rawStatus, rawResult) {
  const v = String(rawResult || rawStatus || '').toUpperCase().trim();
  if (v === 'GANADA' || v === 'WON' || v === 'ACERTADA') return BET_RESULTS.WON;
  if (v === 'PERDIDA' || v === 'LOST' || v === 'FALLADA') return BET_RESULTS.LOST;
  if (v === 'VOID' || v === 'ANULADA' || v === 'NULA') return BET_RESULTS.VOID;
  if (v === 'HALF_WON') return BET_RESULTS.HALF_WON;
  if (v === 'HALF_LOST') return BET_RESULTS.HALF_LOST;
  return null;
}

function normalizeLeg(leg, index, parentResult = null) {
  const rawMatch = leg.match || '';
  const cleanMatch = leg.cleanMatch || extractCleanMatchName(rawMatch);
  const competition = leg.competition || extractCompetitionFromMatch(rawMatch);
  const rawSel = leg.selection || '';
  const parsedStatus = leg.status && LEG_STATUSES[String(leg.status).toUpperCase()]
    ? LEG_STATUSES[String(leg.status).toUpperCase()]
    : parseLegacyLegStatus(rawSel, parentResult);

  // Split selection into player/team & market if formatted with "—"
  const cleanedSel = cleanSelectionText(rawSel);
  const parts = cleanedSel.split(/\s+—\s+/);
  const entity = leg.entity || (parts.length > 1 ? parts[0].trim() : '');
  const marketSelection = leg.marketSelection || (parts.length > 1 ? parts.slice(1).join(' — ').trim() : cleanedSel);

  return {
    legId: leg.legId || `leg_${index + 1}`,
    pickId: leg.pickId || null,
    matchId: leg.matchId || null,
    match: cleanMatch,
    rawMatch,
    competition,
    entity,
    market: leg.market || 'Prop / Mercado',
    selection: cleanedSel,
    marketSelection,
    odds: Number(leg.odds) > 1 ? round2(leg.odds) : 1.0,
    status: parsedStatus,
    actualStat: leg.actualStat || null,
    rationale: leg.rationale || null,
    statsSummary: leg.statsSummary || null,
    updatedAtUtc: leg.updatedAtUtc || null
  };
}

/**
 * Calcula la liquidación económica y el resultado global de una apuesta combinada.
 * Soporta WON, LOST, VOID, HALF_WON y HALF_LOST con precisión determinista.
 */
function calculateParlaySettlement(legs, actualOdds, offeredOdds, stake) {
  const safeStake = Number(stake);
  if (!Number.isFinite(safeStake) || safeStake <= 0) {
    throw new Error('INVALID_STAKE: El stake debe ser mayor a 0.');
  }
  if (!Array.isArray(legs) || legs.length === 0) {
    throw new Error('INVALID_LEGS: La combinada debe tener al menos una selección.');
  }

  const statuses = legs.map(l => String(l.status || LEG_STATUSES.PENDING).toUpperCase());
  const hasPending = statuses.some(s => s === LEG_STATUSES.PENDING || s === LEG_STATUSES.IN_PROGRESS);
  if (hasPending) {
    return {
      canSettle: false,
      reason: 'UNCONFIRMED_LEGS',
      pendingCount: statuses.filter(s => s === LEG_STATUSES.PENDING || s === LEG_STATUSES.IN_PROGRESS).length
    };
  }

  const hasLost = statuses.includes(LEG_STATUSES.LOST);
  if (hasLost) {
    return {
      canSettle: true,
      betResult: BET_RESULTS.LOST,
      effectiveOdds: 0,
      returnAmount: 0,
      netProfit: round2(-safeStake),
      yieldPct: -100
    };
  }

  const allVoid = statuses.every(s => s === LEG_STATUSES.VOID);
  if (allVoid) {
    return {
      canSettle: true,
      betResult: BET_RESULTS.VOID,
      effectiveOdds: 1.0,
      returnAmount: round2(safeStake),
      netProfit: 0,
      yieldPct: 0
    };
  }

  // Factor de ajuste entre cuota real registrada y cuota teórica producto de legs
  const theoreticalFull = legs.reduce((acc, l) => acc * (Number(l.odds) > 1 ? Number(l.odds) : 1), 1);
  const baseActual = Number(actualOdds) > 1 ? Number(actualOdds) : (Number(offeredOdds) > 1 ? Number(offeredOdds) : theoreticalFull);
  const scaleRatio = theoreticalFull > 0 ? (baseActual / theoreticalFull) : 1;

  const hasVoid = statuses.includes(LEG_STATUSES.VOID);
  const hasHalfWon = statuses.includes(LEG_STATUSES.HALF_WON);
  const hasHalfLost = statuses.includes(LEG_STATUSES.HALF_LOST);

  let effectiveOdds;
  if (!hasVoid && !hasHalfWon && !hasHalfLost) {
    // Todas WON -> respetar exactamente la cuota real jugada
    effectiveOdds = round3(baseActual);
  } else {
    // Recalcular multiplicador compuesto por cada pata (aplicando ajuste proporcional de bookmaker en patas no-void)
    const activeFactor = legs.reduce((acc, l) => {
      const o = Number(l.odds) > 1 ? Number(l.odds) : 1;
      const st = String(l.status).toUpperCase();
      if (st === LEG_STATUSES.VOID) return acc * 1.0;
      if (st === LEG_STATUSES.HALF_WON) return acc * ((o + 1) / 2);
      if (st === LEG_STATUSES.HALF_LOST) return acc * 0.5;
      return acc * o;
    }, 1);
    // Si solo hubo legs activos con escala de cuota, aplicar ajuste suave solo si no hay HALF_LOST puro
    const nonVoidCount = statuses.filter(s => s !== LEG_STATUSES.VOID).length;
    const adjustedScale = nonVoidCount === legs.length ? scaleRatio : Math.pow(scaleRatio, nonVoidCount / legs.length);
    effectiveOdds = round3(activeFactor * (Number.isFinite(adjustedScale) ? adjustedScale : 1));
  }

  const returnAmount = round2(safeStake * effectiveOdds);
  const netProfit = round2(returnAmount - safeStake);
  const yieldPct = round2((netProfit / safeStake) * 100);

  let betResult = BET_RESULTS.WON;
  if (hasHalfLost && returnAmount < safeStake) {
    betResult = BET_RESULTS.HALF_LOST;
  } else if (hasHalfWon || hasHalfLost) {
    betResult = returnAmount >= safeStake ? BET_RESULTS.HALF_WON : BET_RESULTS.HALF_LOST;
  }

  return {
    canSettle: true,
    betResult,
    effectiveOdds: round2(effectiveOdds),
    returnAmount,
    netProfit,
    yieldPct
  };
}

class ParlaysEngine {
  constructor(options = {}) {
    this.storagePath = options.storagePath || DEFAULT_STORAGE_PATH;
    this.picksHoyPath = options.picksHoyPath || DEFAULT_PICKS_HOY_PATH;
    this.historialPath = options.historialPath || DEFAULT_HISTORIAL_PATH;
    this.state = this._loadOrInit();
  }

  _createEmptyState() {
    return {
      schemaVersion: '2.0.0',
      updatedAtUtc: new Date().toISOString(),
      opportunities: [],
      bets: [],
      auditLog: []
    };
  }

  _loadOrInit() {
    if (fs.existsSync(this.storagePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8'));
        if (parsed && Array.isArray(parsed.opportunities) && Array.isArray(parsed.bets)) {
          if (!Array.isArray(parsed.auditLog)) parsed.auditLog = [];
          return parsed;
        }
      } catch (err) {
        console.warn('[ParlaysEngine] Error leyendo parlays_ledger.json, inicializando nuevo:', err.message);
      }
    }
    const fresh = this._createEmptyState();
    this._persist(fresh);
    return fresh;
  }

  _persist(stateObj = this.state) {
    stateObj.updatedAtUtc = new Date().toISOString();
    const dir = path.dirname(this.storagePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.storagePath, JSON.stringify(stateObj, null, 2) + '\n', 'utf8');
  }

  _appendAudit(entry) {
    this.state.auditLog.push({
      auditId: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestampUtc: new Date().toISOString(),
      ...entry
    });
  }

  /**
   * Sincroniza de forma no destructiva e idempotente las combinadas de picks_hoy.json:
   * - Las combinadas abiertas (sin resultado) se sincronizan como OPORTUNIDADES (OPPORTUNITY).
   * - Las combinadas históricas previas (02-12 a 08-12 ya liquidadas) se importan una sola vez
   *   como registros históricos compatibles (recordOrigin: 'LEGACY_HISTORICAL') sin duplicarlas nunca.
   * - Nunca altera snapshots inmutables de apuestas ya registradas por el usuario.
   */
  syncFromPicksHoy(picksHoyOverride = null) {
    let picksHoy = picksHoyOverride;
    if (!picksHoy) {
      if (!fs.existsSync(this.picksHoyPath)) return { syncedOpportunities: 0, migratedLegacy: 0 };
      picksHoy = JSON.parse(fs.readFileSync(this.picksHoyPath, 'utf8'));
    }

    const rawParlays = Array.isArray(picksHoy.parlays) ? picksHoy.parlays : [];
    const topPicks = Array.isArray(picksHoy.top_picks) ? picksHoy.top_picks : [];
    const defaultBookmaker = picksHoy.bookmaker || 'bet365';

    let syncedOpportunities = 0;
    let migratedLegacy = 0;

    for (const raw of rawParlays) {
      if (!raw || !raw.id) continue;
      const legacyResult = mapLegacyBetResult(raw.status, raw.result);
      const parlayDate = extractDateFromParlay(raw);
      const profile = normalizeProfile(raw.type);
      const circuit = normalizeCircuit(raw.circuit || CIRCUITS.OPERATIVO);
      const legs = (raw.legs || []).map((l, idx) => {
        const normalized = normalizeLeg(l, idx, legacyResult);
        // Enriquecer con justificación y stats del Daily Board si coincide
        const matchedPick = topPicks.find(tp =>
          tp.date === parlayDate &&
          (
            (normalized.entity && String(tp.player || '').toLowerCase().includes(normalized.entity.toLowerCase())) ||
            (normalized.match && String(tp.match || '').toLowerCase() === normalized.match.toLowerCase() &&
             String(tp.player || '').toLowerCase().includes(normalized.entity.toLowerCase()))
          )
        );
        if (matchedPick) {
          normalized.pickId = normalized.pickId || matchedPick.id;
          normalized.matchId = normalized.matchId || matchedPick.matchId || null;
          normalized.market = matchedPick.market || normalized.market;
          normalized.rationale = normalized.rationale || matchedPick.rationale || null;
          normalized.statsSummary = normalized.statsSummary || `${matchedPick.hit_rate_l10 || ''} · ${matchedPick.hit_rate_l15 || ''} · EV ${matchedPick.ev_pct || ''}`.trim();
          if (matchedPick.actual_stat && !normalized.actualStat) {
            normalized.actualStat = matchedPick.actual_stat;
          }
        }
        return normalized;
      });

      const competition = extractCompetitionsSummary(legs);

      if (legacyResult) {
        // Registro histórico existente en picks_hoy.json -> migrar de forma idempotente y no destructiva
        const legacyBetId = `bet_legacy_${raw.id}`;
        const exists = this.state.bets.some(b => b.betId === legacyBetId || b.opportunityId === raw.id && b.recordOrigin === 'LEGACY_HISTORICAL');
        if (!exists) {
          const offeredOdds = round2(raw.target_odds || legs.reduce((a, b) => a * b.odds, 1));
          const stake = 1; // 1 unidad histórica estándar del ledger previo
          const returnAmount = legacyResult === BET_RESULTS.WON
            ? round2(typeof raw.profit_units === 'number' ? stake + raw.profit_units : stake * offeredOdds)
            : (legacyResult === BET_RESULTS.VOID ? stake : 0);
          const netProfit = round2(returnAmount - stake);
          const yieldPct = round2((netProfit / stake) * 100);

          const migratedBet = {
            betId: legacyBetId,
            opportunityId: raw.id,
            name: raw.name,
            profile,
            circuit,
            recordOrigin: 'LEGACY_HISTORICAL',
            isLegacyHistorical: true,
            bookmaker: raw.bookmaker || defaultBookmaker,
            eventDate: parlayDate,
            competition,
            registeredAtUtc: raw.settled_at || `${parlayDate}T12:00:00.000Z`,
            settledAtUtc: raw.settled_at || `${parlayDate}T23:55:00.000Z`,
            offeredOdds,
            actualOdds: offeredOdds,
            effectiveOdds: legacyResult === BET_RESULTS.WON ? offeredOdds : (legacyResult === BET_RESULTS.VOID ? 1 : 0),
            suggestedStake: raw.suggested_stake || '0.5% - 1%',
            stake,
            potentialReturn: round2(stake * offeredOdds),
            returnAmount,
            netProfit,
            yieldPct,
            operationalStatus: OPERATIONAL_STATUSES.SETTLED,
            betResult: legacyResult,
            approvalStatus: 'APROBADO',
            rationale: raw.rationale || '',
            confidence: raw.confidence || '',
            legs,
            immutableSnapshot: {
              capturedAtUtc: raw.settled_at || `${parlayDate}T12:00:00.000Z`,
              offeredOdds,
              actualOdds: offeredOdds,
              stake,
              bookmaker: raw.bookmaker || defaultBookmaker,
              legs: deepClone(legs)
            }
          };

          this.state.bets.push(migratedBet);
          this._appendAudit({
            eventType: 'LEGACY_PARLAY_MIGRATED',
            entityType: 'BET',
            entityId: legacyBetId,
            opportunityId: raw.id,
            circuit,
            fromState: null,
            toState: OPERATIONAL_STATUSES.SETTLED,
            betResult: legacyResult,
            actor: 'ParlaysEngine.syncFromPicksHoy',
            details: `Migración no destructiva desde picks_hoy.json (${parlayDate}, @${offeredOdds})`
          });
          migratedLegacy++;
        }
      } else {
        // Oportunidad abierta -> sincronizar en opportunities sin tocar apuestas ya registradas
        const existingIdx = this.state.opportunities.findIndex(o => o.opportunityId === raw.id);
        const alreadyRegistered = this.state.bets.some(b => b.opportunityId === raw.id && b.recordOrigin === 'USER_REGISTERED');
        const oppRecord = {
          opportunityId: raw.id,
          name: raw.name,
          profile,
          circuit,
          eventDate: parlayDate,
          competition,
          offeredOdds: round2(raw.target_odds || legs.reduce((a, b) => a * b.odds, 1)),
          bookmaker: raw.bookmaker || defaultBookmaker,
          suggestedStake: raw.suggested_stake || '0.5% - 1%',
          approvalStatus: raw.elena_decision || 'APROBADO',
          operationalStatus: alreadyRegistered ? OPERATIONAL_STATUSES.REGISTERED : OPERATIONAL_STATUSES.OPPORTUNITY,
          confidence: raw.confidence || '',
          rationale: raw.rationale || '',
          legs,
          createdAtUtc: existingIdx >= 0 ? this.state.opportunities[existingIdx].createdAtUtc : new Date().toISOString(),
          updatedAtUtc: new Date().toISOString()
        };

        if (existingIdx >= 0) {
          this.state.opportunities[existingIdx] = oppRecord;
        } else {
          this.state.opportunities.unshift(oppRecord);
          this._appendAudit({
            eventType: 'OPPORTUNITY_SYNCED',
            entityType: 'OPPORTUNITY',
            entityId: raw.id,
            circuit,
            fromState: null,
            toState: oppRecord.operationalStatus,
            actor: 'ParlaysEngine.syncFromPicksHoy',
            details: `Oportunidad sincronizada (${raw.name}, @${oppRecord.offeredOdds})`
          });
        }
        syncedOpportunities++;
      }
    }

    if (syncedOpportunities > 0 || migratedLegacy > 0) {
      this._persist();
    }
    return { syncedOpportunities, migratedLegacy };
  }

  /**
   * Crea una nueva oportunidad de combinada de forma explícita (útil para engine y tests).
   */
  createOpportunity(payload) {
    if (!payload || !payload.name || !Array.isArray(payload.legs) || payload.legs.length < 2) {
      throw new Error('INVALID_OPPORTUNITY: Se requiere name y al menos 2 selecciones.');
    }
    const opportunityId = payload.opportunityId || `opp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    if (this.state.opportunities.some(o => o.opportunityId === opportunityId)) {
      throw new Error(`DUPLICATE_OPPORTUNITY: La oportunidad "${opportunityId}" ya existe.`);
    }

    const legs = payload.legs.map((l, i) => normalizeLeg(l, i, null));
    const offeredOdds = round2(payload.offeredOdds || legs.reduce((acc, l) => acc * l.odds, 1));
    const circuit = normalizeCircuit(payload.circuit || CIRCUITS.OPERATIVO);

    const opp = {
      opportunityId,
      name: String(payload.name).trim(),
      profile: normalizeProfile(payload.profile || payload.type),
      circuit,
      eventDate: payload.eventDate || new Date().toISOString().slice(0, 10),
      competition: payload.competition || extractCompetitionsSummary(legs),
      offeredOdds,
      bookmaker: payload.bookmaker || 'bet365',
      suggestedStake: payload.suggestedStake || '0.5% - 1%',
      approvalStatus: payload.approvalStatus || 'APROBADO',
      operationalStatus: OPERATIONAL_STATUSES.OPPORTUNITY,
      confidence: payload.confidence || 'Aprobado Comité IA',
      rationale: payload.rationale || '',
      legs,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString()
    };

    this.state.opportunities.unshift(opp);
    this._appendAudit({
      eventType: 'OPPORTUNITY_CREATED',
      entityType: 'OPPORTUNITY',
      entityId: opportunityId,
      circuit,
      fromState: null,
      toState: OPERATIONAL_STATUSES.OPPORTUNITY,
      actor: payload.actor || 'system',
      details: `Oportunidad creada: ${opp.name} (@${opp.offeredOdds})`
    });
    this._persist();
    return deepClone(opp);
  }

  /**
   * Genera el texto del cupón para copiar SIN modificar ningún estado ni métrica.
   */
  formatCouponText(id) {
    const opp = this.state.opportunities.find(o => o.opportunityId === id);
    const bet = !opp ? this.state.bets.find(b => b.betId === id || b.opportunityId === id) : null;
    const item = opp || bet;
    if (!item) return null;

    const oddsVal = bet ? bet.actualOdds : item.offeredOdds;
    const lines = [
      `🎟️ ${item.name} (${item.bookmaker || 'bet365'} @${Number(oddsVal).toFixed(2)})`,
      ...item.legs.map(l => `• ${l.match} ➔ ${l.selection} (@${Number(l.odds).toFixed(2)})`),
      bet
        ? `💰 Stake real: ${bet.stake} | Retorno potencial: ${bet.potentialReturn}`
        : `💡 Stake sugerido: ${item.suggestedStake || '0.5% - 1%'}`
    ];
    return lines.join('\n');
  }

  /**
   * Registra una apuesta real a partir de una oportunidad (o carga directa).
   * - Bloquea duplicados accidentales.
   * - Congela una copia inmutable de selecciones y cuotas originales.
   * - Actualiza el estado operativo de la oportunidad a REGISTERED.
   * - Audita la operación.
   */
  registerBet(payload) {
    if (!payload) throw new Error('INVALID_PAYLOAD');
    const opportunityId = payload.opportunityId || null;
    const opp = opportunityId ? this.state.opportunities.find(o => o.opportunityId === opportunityId) : null;
    if (opportunityId && !opp) {
      throw new Error(`OPPORTUNITY_NOT_FOUND: No se encontró la oportunidad "${opportunityId}".`);
    }

    const actualOdds = Number(payload.actualOdds ?? payload.odds);
    const stake = Number(payload.stake);
    if (!Number.isFinite(actualOdds) || actualOdds <= 1.0) {
      throw new Error('INVALID_ODDS: La cuota efectivamente jugada debe ser mayor a 1.00.');
    }
    if (!Number.isFinite(stake) || stake <= 0) {
      throw new Error('INVALID_STAKE: El stake real debe ser mayor a 0.');
    }

    const bookmaker = String(payload.bookmaker || (opp ? opp.bookmaker : 'bet365')).trim();
    const circuit = normalizeCircuit(payload.circuit || (opp ? opp.circuit : CIRCUITS.OPERATIVO));
    const registeredAtUtc = payload.registeredAtUtc && !isNaN(Date.parse(payload.registeredAtUtc))
      ? new Date(payload.registeredAtUtc).toISOString()
      : new Date().toISOString();

    // Clave de idempotencia / anti-duplicado
    const idempotencyKey = payload.idempotencyKey || `${opportunityId || payload.name}|${circuit}|${bookmaker.toLowerCase()}|${round2(actualOdds)}|${round2(stake)}`;
    const duplicate = this.state.bets.find(b =>
      b.recordOrigin === 'USER_REGISTERED' &&
      (
        (b.idempotencyKey && b.idempotencyKey === idempotencyKey) ||
        (opportunityId && b.opportunityId === opportunityId && b.circuit === circuit && b.operationalStatus !== OPERATIONAL_STATUSES.SETTLED)
      )
    );
    if (duplicate && !payload.allowDuplicate) {
      const err = new Error(`DUPLICATE_BET_PREVENTED: Ya existe una apuesta registrada para esta oportunidad (${duplicate.betId}).`);
      err.code = 'DUPLICATE_BET_PREVENTED';
      err.existingBetId = duplicate.betId;
      throw err;
    }

    const rawLegs = opp ? opp.legs : (payload.legs || []);
    if (!Array.isArray(rawLegs) || rawLegs.length === 0) {
      throw new Error('INVALID_LEGS: La apuesta debe incluir al menos una selección.');
    }
    const legs = rawLegs.map((l, idx) => ({
      ...normalizeLeg(l, idx, null),
      status: LEG_STATUSES.PENDING
    }));

    const offeredOdds = round2(payload.offeredOdds ?? (opp ? opp.offeredOdds : actualOdds));
    const betId = `bet_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const potentialReturn = round2(stake * actualOdds);

    const bet = {
      betId,
      idempotencyKey,
      opportunityId,
      name: String(payload.name || (opp ? opp.name : 'Combinada Registrada')).trim(),
      profile: normalizeProfile(payload.profile || (opp ? opp.profile : 'CONSERVADORA')),
      circuit,
      recordOrigin: 'USER_REGISTERED',
      isLegacyHistorical: false,
      bookmaker,
      eventDate: payload.eventDate || (opp ? opp.eventDate : registeredAtUtc.slice(0, 10)),
      competition: payload.competition || (opp ? opp.competition : extractCompetitionsSummary(legs)),
      registeredAtUtc,
      settledAtUtc: null,
      offeredOdds,
      actualOdds: round2(actualOdds),
      effectiveOdds: round2(actualOdds),
      suggestedStake: opp ? opp.suggestedStake : (payload.suggestedStake || null),
      stake: round2(stake),
      potentialReturn,
      returnAmount: null,
      netProfit: null,
      yieldPct: null,
      operationalStatus: OPERATIONAL_STATUSES.REGISTERED,
      betResult: null,
      approvalStatus: opp ? opp.approvalStatus : 'MANUAL',
      rationale: payload.rationale ?? (opp ? opp.rationale : ''),
      confidence: opp ? opp.confidence : '',
      notes: payload.notes ? String(payload.notes).trim() : '',
      legs,
      immutableSnapshot: {
        capturedAtUtc: registeredAtUtc,
        offeredOdds,
        actualOdds: round2(actualOdds),
        stake: round2(stake),
        bookmaker,
        circuit,
        legs: deepClone(legs)
      }
    };

    this.state.bets.unshift(bet);

    if (opp) {
      const prevOppStatus = opp.operationalStatus;
      opp.operationalStatus = OPERATIONAL_STATUSES.REGISTERED;
      opp.registeredBetId = betId;
      opp.updatedAtUtc = new Date().toISOString();
      this._appendAudit({
        eventType: 'OPPORTUNITY_REGISTERED_AS_BET',
        entityType: 'OPPORTUNITY',
        entityId: opp.opportunityId,
        betId,
        circuit,
        fromState: prevOppStatus,
        toState: OPERATIONAL_STATUSES.REGISTERED,
        actor: payload.actor || 'user',
        details: `Apuesta registrada (${bookmaker} @${bet.actualOdds}, stake ${bet.stake})`
      });
    }

    this._appendAudit({
      eventType: 'BET_REGISTERED',
      entityType: 'BET',
      entityId: betId,
      opportunityId,
      circuit,
      fromState: null,
      toState: OPERATIONAL_STATUSES.REGISTERED,
      actor: payload.actor || 'user',
      details: `Bet ${betId} creada: ${bet.name} · ${bookmaker} · Cuota ${bet.actualOdds} (ofrecida ${offeredOdds}) · Stake ${bet.stake} · Retorno pot. ${bet.potentialReturn}`
    });

    this._persist();
    return deepClone(bet);
  }

  /**
   * Actualiza el estado de una selección individual de una apuesta registrada y recalcula
   * automáticamente su estado operativo (REGISTERED -> IN_PROGRESS -> AWAITING_SETTLEMENT).
   * No liquida automáticamente sin confirmación explícita (settleBet).
   */
  updateLegStatus(betId, legId, newStatus, meta = {}) {
    const bet = this.state.bets.find(b => b.betId === betId);
    if (!bet) throw new Error(`BET_NOT_FOUND: Apuesta "${betId}" no encontrada.`);
    if (bet.operationalStatus === OPERATIONAL_STATUSES.SETTLED) {
      throw new Error(`BET_ALREADY_SETTLED: La apuesta "${betId}" ya fue liquidada.`);
    }

    const normStatus = String(newStatus || '').toUpperCase().trim();
    if (!LEG_STATUSES[normStatus]) {
      throw new Error(`INVALID_LEG_STATUS: Estado "${newStatus}" inválido.`);
    }

    const leg = bet.legs.find(l => l.legId === legId);
    if (!leg) throw new Error(`LEG_NOT_FOUND: Selección "${legId}" no encontrada en "${betId}".`);

    const prevLegStatus = leg.status;
    leg.status = normStatus;
    if (meta.actualStat !== undefined) leg.actualStat = meta.actualStat;
    leg.updatedAtUtc = new Date().toISOString();

    const prevOpStatus = bet.operationalStatus;
    bet.operationalStatus = this._deriveOperationalStatus(bet);

    this._appendAudit({
      eventType: 'LEG_STATUS_UPDATED',
      entityType: 'BET',
      entityId: betId,
      legId,
      circuit: bet.circuit,
      fromState: prevLegStatus,
      toState: normStatus,
      operationalTransition: prevOpStatus !== bet.operationalStatus ? `${prevOpStatus} -> ${bet.operationalStatus}` : null,
      actor: meta.actor || 'user',
      details: `Pata ${legId} (${leg.selection}): ${prevLegStatus} -> ${normStatus}${meta.actualStat ? ` (${meta.actualStat})` : ''}`
    });

    this._persist();
    return deepClone(bet);
  }

  _deriveOperationalStatus(bet) {
    if (bet.operationalStatus === OPERATIONAL_STATUSES.SETTLED) {
      return OPERATIONAL_STATUSES.SETTLED;
    }
    const statuses = bet.legs.map(l => l.status);
    const allFinal = statuses.every(s => FINAL_LEG_STATUSES.has(s));
    if (allFinal) return OPERATIONAL_STATUSES.AWAITING_SETTLEMENT;

    const anyStarted = statuses.some(s => s !== LEG_STATUSES.PENDING);
    if (anyStarted) return OPERATIONAL_STATUSES.IN_PROGRESS;

    return OPERATIONAL_STATUSES.REGISTERED;
  }

  /**
   * Liquida una apuesta registrada de manera estrictamente IDEMPOTENTE.
   * - Si ya está SETTLED, no modifica nada ni duplica ganancias/pérdidas.
   * - Rechaza liquidación si hay selecciones sin confirmar (PENDING / IN_PROGRESS).
   */
  settleBet(betId, options = {}) {
    const bet = this.state.bets.find(b => b.betId === betId);
    if (!bet) throw new Error(`BET_NOT_FOUND: Apuesta "${betId}" no encontrada.`);

    if (bet.operationalStatus === OPERATIONAL_STATUSES.SETTLED) {
      return {
        settled: false,
        alreadySettled: true,
        bet: deepClone(bet)
      };
    }

    // Permitir pasar actualizaciones de patas confirmadas en el mismo request
    if (Array.isArray(options.legUpdates)) {
      for (const u of options.legUpdates) {
        const leg = bet.legs.find(l => l.legId === u.legId);
        if (leg && u.status && LEG_STATUSES[String(u.status).toUpperCase()]) {
          leg.status = String(u.status).toUpperCase();
          if (u.actualStat !== undefined) leg.actualStat = u.actualStat;
          leg.updatedAtUtc = new Date().toISOString();
        }
      }
    }

    const calc = calculateParlaySettlement(bet.legs, bet.actualOdds, bet.offeredOdds, bet.stake);
    if (!calc.canSettle) {
      const err = new Error(`UNCONFIRMED_RESULTS: No se puede liquidar "${betId}" porque faltan ${calc.pendingCount} selecciones por confirmar.`);
      err.code = 'UNCONFIRMED_RESULTS';
      throw err;
    }

    const prevOpStatus = bet.operationalStatus;
    bet.operationalStatus = OPERATIONAL_STATUSES.SETTLED;
    bet.betResult = calc.betResult;
    bet.effectiveOdds = calc.effectiveOdds;
    bet.returnAmount = calc.returnAmount;
    bet.netProfit = calc.netProfit;
    bet.yieldPct = calc.yieldPct;
    bet.settledAtUtc = new Date().toISOString();

    this._appendAudit({
      eventType: 'BET_SETTLED',
      entityType: 'BET',
      entityId: betId,
      circuit: bet.circuit,
      fromState: prevOpStatus,
      toState: OPERATIONAL_STATUSES.SETTLED,
      betResult: calc.betResult,
      actor: options.actor || 'user',
      details: `Liquidación confirmada: ${calc.betResult} · Cuota efect. @${calc.effectiveOdds} · Retorno ${calc.returnAmount} · Neto ${calc.netProfit >= 0 ? '+' : ''}${calc.netProfit} (${calc.yieldPct}%)`
    });

    this._persist();
    return {
      settled: true,
      alreadySettled: false,
      bet: deepClone(bet)
    };
  }

  /**
   * Sincroniza resultados de patas contra picks_hoy.json y historial_picks.json (sin llamadas a StatsHub).
   * Solo actualiza patas cuando encuentra resultado confirmado en el ledger oficial.
   * Nunca auto-liquida si falta alguna pata confirmada (pasa a IN_PROGRESS o AWAITING_SETTLEMENT).
   */
  refreshResultsFromLocalLedger() {
    let picksList = [];
    try {
      if (fs.existsSync(this.picksHoyPath)) {
        const ph = JSON.parse(fs.readFileSync(this.picksHoyPath, 'utf8'));
        if (Array.isArray(ph.top_picks)) picksList = picksList.concat(ph.top_picks);
      }
      if (fs.existsSync(this.historialPath)) {
        const hi = JSON.parse(fs.readFileSync(this.historialPath, 'utf8'));
        if (Array.isArray(hi.picks)) picksList = picksList.concat(hi.picks);
      }
    } catch (e) {}

    const byId = new Map();
    for (const p of picksList) {
      if (p && p.id && !byId.has(p.id)) byId.set(p.id, p);
    }

    let updatedLegs = 0;
    let updatedBets = 0;

    for (const bet of this.state.bets) {
      if (bet.operationalStatus === OPERATIONAL_STATUSES.SETTLED) continue;
      let betTouched = false;
      for (const leg of bet.legs) {
        if (FINAL_LEG_STATUSES.has(leg.status)) continue;
        let matched = leg.pickId ? byId.get(leg.pickId) : null;
        if (!matched && leg.entity) {
          matched = picksList.find(p =>
            p.date === bet.eventDate &&
            String(p.player || '').toLowerCase().includes(leg.entity.toLowerCase()) &&
            p.is_settled
          );
        }
        if (!matched) continue;
        const st = String(matched.result || matched.sports_result || matched.status || '').toUpperCase();
        let nextLegStatus = null;
        if (st === 'ACERTADA' || st === 'WON' || st === 'GANADA') nextLegStatus = LEG_STATUSES.WON;
        else if (st === 'FALLADA' || st === 'LOST' || st === 'PERDIDA') nextLegStatus = LEG_STATUSES.LOST;
        else if (st.includes('ANULADA') || st.includes('VOID') || st === 'PUSH') nextLegStatus = LEG_STATUSES.VOID;

        if (nextLegStatus && nextLegStatus !== leg.status) {
          const prev = leg.status;
          leg.status = nextLegStatus;
          leg.actualStat = matched.actual_stat || leg.actualStat;
          leg.updatedAtUtc = new Date().toISOString();
          updatedLegs++;
          betTouched = true;
          this._appendAudit({
            eventType: 'LEG_SYNCED_FROM_LEDGER',
            entityType: 'BET',
            entityId: bet.betId,
            legId: leg.legId,
            circuit: bet.circuit,
            fromState: prev,
            toState: nextLegStatus,
            actor: 'ParlaysEngine.refreshResultsFromLocalLedger',
            details: `Resultado confirmado desde ledger local: ${matched.actual_stat || nextLegStatus}`
          });
        }
      }
      if (betTouched) {
        bet.operationalStatus = this._deriveOperationalStatus(bet);
        updatedBets++;
      }
    }

    if (updatedLegs > 0) this._persist();
    return { updatedLegs, updatedBets };
  }

  /**
   * Calcula KPIs y analítica EXCLUSIVAMENTE sobre apuestas registradas (NUNCA oportunidades).
   */
  computeAnalytics(filters = {}) {
    const circuitFilter = filters.circuit && filters.circuit !== 'ALL'
      ? normalizeCircuit(filters.circuit)
      : null;
    const includeLegacy = filters.includeLegacy !== false;

    const opportunities = this.state.opportunities.filter(o =>
      o.operationalStatus === OPERATIONAL_STATUSES.OPPORTUNITY &&
      (!circuitFilter || o.circuit === circuitFilter)
    );

    const bets = this.state.bets.filter(b => {
      if (circuitFilter && b.circuit !== circuitFilter) return false;
      if (!includeLegacy && b.isLegacyHistorical) return false;
      return true;
    });

    const registered = bets.filter(b => b.operationalStatus === OPERATIONAL_STATUSES.REGISTERED);
    const inProgress = bets.filter(b => b.operationalStatus === OPERATIONAL_STATUSES.IN_PROGRESS);
    const awaiting = bets.filter(b => b.operationalStatus === OPERATIONAL_STATUSES.AWAITING_SETTLEMENT);
    const settled = bets.filter(b => b.operationalStatus === OPERATIONAL_STATUSES.SETTLED);

    let won = 0;
    let lost = 0;
    let voidCount = 0;
    let halfWon = 0;
    let halfLost = 0;
    let totalStakedSettled = 0;
    let totalReturned = 0;
    let totalNetProfit = 0;

    for (const b of settled) {
      const stake = Number(b.stake) || 0;
      const ret = Number(b.returnAmount) || 0;
      const net = Number(b.netProfit) || round2(ret - stake);

      totalStakedSettled += stake;
      totalReturned += ret;
      totalNetProfit += net;

      if (b.betResult === BET_RESULTS.WON) won++;
      else if (b.betResult === BET_RESULTS.LOST) lost++;
      else if (b.betResult === BET_RESULTS.VOID) voidCount++;
      else if (b.betResult === BET_RESULTS.HALF_WON) halfWon++;
      else if (b.betResult === BET_RESULTS.HALF_LOST) halfLost++;
    }

    const totalStakedAllRegistered = bets.reduce((s, b) => s + (Number(b.stake) || 0), 0);
    const activeCapitalAtRisk = [...registered, ...inProgress, ...awaiting].reduce((s, b) => s + (Number(b.stake) || 0), 0);
    const decidedCount = won + lost + halfWon + halfLost;
    const hitRatePct = decidedCount > 0
      ? round2(((won + (halfWon * 0.5)) / decidedCount) * 100)
      : 0;
    const yieldPct = totalStakedSettled > 0
      ? round2((totalNetProfit / totalStakedSettled) * 100)
      : 0;

    // Curva cronológica de beneficio acumulado
    const settledChrono = [...settled].sort((a, b) =>
      String(a.settledAtUtc || a.eventDate).localeCompare(String(b.settledAtUtc || b.eventDate))
    );
    let runningNet = 0;
    const equityCurve = settledChrono.map((b, i) => {
      runningNet = round2(runningNet + (Number(b.netProfit) || 0));
      return {
        index: i + 1,
        date: b.eventDate,
        name: b.name,
        result: b.betResult,
        netProfit: round2(b.netProfit || 0),
        cumulativeNet: runningNet
      };
    });

    return {
      counts: {
        opportunities: opportunities.length,
        registered: registered.length,
        inProgress: inProgress.length,
        awaitingSettlement: awaiting.length,
        history: settled.length,
        totalRegisteredBets: bets.length
      },
      kpis: {
        availableOpportunities: opportunities.length,
        registeredBets: bets.length,
        inProgressBets: inProgress.length,
        wonBets: won,
        lostBets: lost,
        voidBets: voidCount,
        halfWonBets: halfWon,
        halfLostBets: halfLost,
        totalStaked: round2(totalStakedAllRegistered),
        settledStaked: round2(totalStakedSettled),
        activeCapitalAtRisk: round2(activeCapitalAtRisk),
        totalReturned: round2(totalReturned),
        netProfit: round2(totalNetProfit),
        yieldPct,
        hitRatePct
      },
      equityCurve
    };
  }

  getDashboardPayload(filters = {}) {
    const analytics = this.computeAnalytics(filters);
    const circuitFilter = filters.circuit && filters.circuit !== 'ALL'
      ? normalizeCircuit(filters.circuit)
      : null;

    const opportunities = this.state.opportunities.filter(o =>
      o.operationalStatus === OPERATIONAL_STATUSES.OPPORTUNITY &&
      (!circuitFilter || o.circuit === circuitFilter)
    );
    const bets = this.state.bets.filter(b => !circuitFilter || b.circuit === circuitFilter);

    return {
      schemaVersion: this.state.schemaVersion,
      updatedAtUtc: this.state.updatedAtUtc,
      opportunities: deepClone(opportunities),
      bets: deepClone(bets),
      counts: analytics.counts,
      kpis: analytics.kpis,
      equityCurve: analytics.equityCurve,
      auditLog: deepClone(this.state.auditLog.slice(-60).reverse())
    };
  }
}

module.exports = {
  ParlaysEngine,
  OPERATIONAL_STATUSES,
  BET_RESULTS,
  LEG_STATUSES,
  CIRCUITS,
  calculateParlaySettlement,
  DEFAULT_STORAGE_PATH
};
