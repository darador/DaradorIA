/**
 * DARADORBET — COMBINADAS 2.0 FRONTEND MODULE
 * Centro profesional de gestión, registro, seguimiento y analítica de apuestas combinadas.
 *
 * - Conecta a /api/parlays/* cuando server.js está activo y provee fallback local idéntico
 *   basado en window.EMBEDDED_PICKS_DATA + localStorage en modo estático.
 * - Mantiene estrictamente separadas OPORTUNIDADES (no jugadas) de APUESTAS REGISTRADAS.
 * - Usa <dialog> nativo (showModal), <details> nativo y tabla semántica responsive (@container).
 */
(function () {
  'use strict';

  const LOCAL_STORAGE_KEY = 'daradorbet_parlays_v2_offline_v1';
  const BOOKMAKERS = ['bet365', 'BetVictor', 'BetMGM UK', 'Betway', 'Coral', 'Ladbrokes', 'Paddy Power', 'Winamax', 'William Hill', 'Otra'];
  const CIRCUITS = ['OPERATIVO', 'RETO_ESCALERA', 'CONTRAFACTUAL'];
  const LEG_STATUS_OPTIONS = [
    { value: 'PENDING', label: 'Pendiente' },
    { value: 'IN_PROGRESS', label: 'En curso' },
    { value: 'WON', label: 'Ganada' },
    { value: 'LOST', label: 'Perdida' },
    { value: 'VOID', label: 'Anulada (VOID)' },
    { value: 'HALF_WON', label: 'Mitad ganada (HALF_WON)' },
    { value: 'HALF_LOST', label: 'Mitad perdida (HALF_LOST)' }
  ];

  const state = {
    backendAvailable: true,
    activeTab: 'opportunities', // opportunities | registered | in_progress | awaiting | history
    circuitFilter: 'ALL',
    includeLegacy: true,
    historyFilters: {
      date: '',
      competition: 'ALL',
      profile: 'ALL',
      bookmaker: 'ALL',
      circuit: 'ALL',
      origin: 'ALL'
    },
    data: {
      opportunities: [],
      bets: [],
      counts: { opportunities: 0, registered: 0, inProgress: 0, awaitingSettlement: 0, history: 0, totalRegisteredBets: 0 },
      kpis: {
        availableOpportunities: 0, registeredBets: 0, inProgressBets: 0,
        wonBets: 0, lostBets: 0, voidBets: 0, halfWonBets: 0, halfLostBets: 0,
        totalStaked: 0, settledStaked: 0, activeCapitalAtRisk: 0,
        totalReturned: 0, netProfit: 0, yieldPct: 0, hitRatePct: 0
      },
      equityCurve: [],
      auditLog: []
    },
    selectedOppForRegister: null,
    selectedDetailItem: null
  };

  function esc(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function fmtNum(n, dec = 2) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0.00';
    return v.toFixed(dec);
  }

  function fmtSigned(n, suffix = ' U') {
    const v = round2(n);
    const sign = v > 0 ? '+' : '';
    return `${sign}${v.toFixed(2)}${suffix}`;
  }

  function fmtPct(n, signed = false) {
    const v = round2(n);
    const sign = signed && v > 0 ? '+' : '';
    return `${sign}${v.toFixed(1)}%`;
  }

  function notify(msg) {
    if (typeof window.showToast === 'function') {
      window.showToast(msg);
    } else {
      console.log('[Combinadas 2.0]', msg);
    }
  }

  // =========================================================================
  // OFFLINE FALLBACK ENGINE (100% paridad con engine/parlays/parlaysEngine.js)
  // =========================================================================
  function parseLegacyDate(p) {
    if (p.date && /^\d{4}-\d{2}-\d{2}$/.test(p.date)) return p.date;
    const m = String(p.id || '').match(/(20\d{2})(\d{2})(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    return new Date().toISOString().slice(0, 10);
  }

  function extractComp(matchStr) {
    const m = String(matchStr || '').match(/\(([^)·]+)(?:·|\))/);
    return m ? m[1].trim() : 'Múltiples';
  }

  function extractCleanMatch(matchStr) {
    return String(matchStr || '').replace(/\s*\([^)]*\)\s*$/, '').trim() || String(matchStr || '');
  }

  function summarizeComps(legs) {
    const comps = [];
    for (const l of (legs || [])) {
      const c = l.competition || extractComp(l.match);
      if (c && !comps.includes(c)) comps.push(c);
    }
    if (!comps.length) return 'Multi-competición';
    if (comps.length === 1) return comps[0];
    if (comps.length === 2) return `${comps[0]} + ${comps[1]}`;
    return `${comps[0]} + ${comps.length - 1} más`;
  }

  function buildOfflineStateFromEmbedded() {
    let saved = null;
    try {
      const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch (e) {}

    const base = (saved && Array.isArray(saved.opportunities) && Array.isArray(saved.bets))
      ? saved
      : { opportunities: [], bets: [], auditLog: [] };

    const src = (window.globalPicksData || window.EMBEDDED_PICKS_DATA || {});
    const rawParlays = Array.isArray(src.parlays) ? src.parlays : [];
    const defaultBookie = src.bookmaker || 'bet365';

    for (const raw of rawParlays) {
      if (!raw || !raw.id) continue;
      const stRaw = String(raw.result || raw.status || '').toUpperCase();
      const legRes = (stRaw === 'GANADA' || stRaw === 'WON') ? 'WON'
        : (stRaw === 'PERDIDA' || stRaw === 'LOST') ? 'LOST'
        : (stRaw === 'VOID' || stRaw === 'ANULADA') ? 'VOID'
        : null;
      const evDate = parseLegacyDate(raw);
      const profile = String(raw.type || '').toLowerCase().includes('conserv') ? 'CONSERVADORA' : 'VALOR';
      const legs = (raw.legs || []).map((l, idx) => {
        const txt = String(l.selection || '');
        const lStatus = txt.includes('✅') ? 'WON'
          : txt.includes('❌') ? 'LOST'
          : (txt.includes('🚫') || /anulada|void/i.test(txt)) ? 'VOID'
          : (legRes === 'WON' ? 'WON' : 'PENDING');
        const cleanSel = txt.replace(/^[✅❌🚫⏳⚡]\s*/, '').trim();
        return {
          legId: `leg_${idx + 1}`,
          match: extractCleanMatch(l.match),
          rawMatch: l.match || '',
          competition: extractComp(l.match),
          selection: cleanSel,
          odds: round2(l.odds || 1),
          status: lStatus,
          actualStat: null,
          rationale: null
        };
      });
      const competition = summarizeComps(legs);
      if (legRes) {
        const legacyId = `bet_legacy_${raw.id}`;
        if (!base.bets.some(b => b.betId === legacyId)) {
          const offered = round2(raw.target_odds || 1);
          const stake = 1;
          const ret = legRes === 'WON' ? round2(typeof raw.profit_units === 'number' ? stake + raw.profit_units : stake * offered) : (legRes === 'VOID' ? stake : 0);
          const net = round2(ret - stake);
          base.bets.push({
            betId: legacyId,
            opportunityId: raw.id,
            name: raw.name,
            profile,
            circuit: 'OPERATIVO',
            recordOrigin: 'LEGACY_HISTORICAL',
            isLegacyHistorical: true,
            bookmaker: raw.bookmaker || defaultBookie,
            eventDate: evDate,
            competition,
            registeredAtUtc: raw.settled_at || `${evDate}T12:00:00.000Z`,
            settledAtUtc: raw.settled_at || `${evDate}T23:55:00.000Z`,
            offeredOdds: offered,
            actualOdds: offered,
            effectiveOdds: legRes === 'WON' ? offered : (legRes === 'VOID' ? 1 : 0),
            suggestedStake: raw.suggested_stake || '0.5% - 1%',
            stake,
            potentialReturn: round2(stake * offered),
            returnAmount: ret,
            netProfit: net,
            yieldPct: round2((net / stake) * 100),
            operationalStatus: 'SETTLED',
            betResult: legRes,
            approvalStatus: 'APROBADO',
            rationale: raw.rationale || '',
            legs
          });
        }
      } else {
        const alreadyUserReg = base.bets.some(b => b.opportunityId === raw.id && b.recordOrigin === 'USER_REGISTERED');
        const idx = base.opportunities.findIndex(o => o.opportunityId === raw.id);
        const oppObj = {
          opportunityId: raw.id,
          name: raw.name,
          profile,
          circuit: 'OPERATIVO',
          eventDate: evDate,
          competition,
          offeredOdds: round2(raw.target_odds || 1),
          bookmaker: raw.bookmaker || defaultBookie,
          suggestedStake: raw.suggested_stake || '0.5% - 1%',
          approvalStatus: 'APROBADO',
          operationalStatus: alreadyUserReg ? 'REGISTERED' : 'OPPORTUNITY',
          confidence: raw.confidence || '',
          rationale: raw.rationale || '',
          legs
        };
        if (idx >= 0) base.opportunities[idx] = oppObj;
        else base.opportunities.unshift(oppObj);
      }
    }

    return computeClientAnalytics(base);
  }

  function computeClientAnalytics(rawStore) {
    const cf = state.circuitFilter !== 'ALL' ? state.circuitFilter : null;
    const opps = (rawStore.opportunities || []).filter(o => o.operationalStatus === 'OPPORTUNITY' && (!cf || o.circuit === cf));
    const bets = (rawStore.bets || []).filter(b => (!cf || b.circuit === cf) && (state.includeLegacy || !b.isLegacyHistorical));

    const registered = bets.filter(b => b.operationalStatus === 'REGISTERED');
    const inProgress = bets.filter(b => b.operationalStatus === 'IN_PROGRESS');
    const awaiting = bets.filter(b => b.operationalStatus === 'AWAITING_SETTLEMENT');
    const settled = bets.filter(b => b.operationalStatus === 'SETTLED');

    let won = 0, lost = 0, voidBets = 0, halfWon = 0, halfLost = 0;
    let settledStaked = 0, totalReturned = 0, netProfit = 0;
    for (const b of settled) {
      settledStaked += Number(b.stake) || 0;
      totalReturned += Number(b.returnAmount) || 0;
      netProfit += Number(b.netProfit) || 0;
      if (b.betResult === 'WON') won++;
      else if (b.betResult === 'LOST') lost++;
      else if (b.betResult === 'VOID') voidBets++;
      else if (b.betResult === 'HALF_WON') halfWon++;
      else if (b.betResult === 'HALF_LOST') halfLost++;
    }
    const totalStaked = bets.reduce((s, b) => s + (Number(b.stake) || 0), 0);
    const decided = won + lost + halfWon + halfLost;
    const hitRatePct = decided > 0 ? round2(((won + halfWon * 0.5) / decided) * 100) : 0;
    const yieldPct = settledStaked > 0 ? round2((netProfit / settledStaked) * 100) : 0;

    const chrono = [...settled].sort((a, b) => String(a.settledAtUtc || a.eventDate).localeCompare(String(b.settledAtUtc || b.eventDate)));
    let running = 0;
    const equityCurve = chrono.map((b, i) => {
      running = round2(running + (Number(b.netProfit) || 0));
      return { index: i + 1, date: b.eventDate, name: b.name, result: b.betResult, netProfit: round2(b.netProfit || 0), cumulativeNet: running };
    });

    return {
      opportunities: opps,
      bets,
      counts: {
        opportunities: opps.length,
        registered: registered.length,
        inProgress: inProgress.length,
        awaitingSettlement: awaiting.length,
        history: settled.length,
        totalRegisteredBets: bets.length
      },
      kpis: {
        availableOpportunities: opps.length,
        registeredBets: bets.length,
        inProgressBets: inProgress.length,
        wonBets: won,
        lostBets: lost,
        voidBets,
        halfWonBets: halfWon,
        halfLostBets: halfLost,
        totalStaked: round2(totalStaked),
        settledStaked: round2(settledStaked),
        activeCapitalAtRisk: round2([...registered, ...inProgress, ...awaiting].reduce((s, b) => s + (Number(b.stake) || 0), 0)),
        totalReturned: round2(totalReturned),
        netProfit: round2(netProfit),
        yieldPct,
        hitRatePct
      },
      equityCurve,
      auditLog: (rawStore.auditLog || []).slice(-50).reverse(),
      _rawStore: rawStore
    };
  }

  function persistOfflineStore(rawStore) {
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify({
        opportunities: rawStore.opportunities || [],
        bets: rawStore.bets || [],
        auditLog: rawStore.auditLog || []
      }));
    } catch (e) {}
  }

  // =========================================================================
  // API CLIENT (con fallback automático offline)
  // =========================================================================
  async function loadState() {
    const q = `?circuit=${encodeURIComponent(state.circuitFilter)}&includeLegacy=${state.includeLegacy}`;
    try {
      const res = await fetch(`/api/parlays/state${q}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json && json.status === 'ok') {
        state.backendAvailable = true;
        state.data = json;
        syncSidebarBadge();
        return;
      }
      throw new Error('Invalid response');
    } catch (err) {
      state.backendAvailable = false;
      state.data = buildOfflineStateFromEmbedded();
      syncSidebarBadge();
    }
  }

  function syncSidebarBadge() {
    const activeCount = (state.data.counts?.opportunities || 0)
      + (state.data.counts?.registered || 0)
      + (state.data.counts?.inProgress || 0)
      + (state.data.counts?.awaitingSettlement || 0);
    const totalShown = activeCount > 0 ? activeCount : (state.data.counts?.history || 0);
    ['tabParlaysCount', 'mTabParlaysCount'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.textContent = String(totalShown);
        el.classList.toggle('is-zero', totalShown === 0);
      }
    });
  }

  async function apiRegisterBet(payload) {
    if (state.backendAvailable) {
      const res = await fetch('/api/parlays/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const json = await res.json();
      if (!res.ok || json.status !== 'ok') {
        throw new Error(json.message || 'No se pudo registrar la apuesta.');
      }
      await loadState();
      return json.bet;
    }

    // Offline local fallback
    const current = buildOfflineStateFromEmbedded();
    const raw = current._rawStore;
    const opp = raw.opportunities.find(o => o.opportunityId === payload.opportunityId);
    const dup = raw.bets.find(b => b.recordOrigin === 'USER_REGISTERED' && b.opportunityId === payload.opportunityId && b.circuit === payload.circuit && b.operationalStatus !== 'SETTLED');
    if (dup) throw new Error(`Ya existe una apuesta registrada para esta oportunidad (${dup.betId}).`);

    const betId = `bet_local_${Date.now()}`;
    const stake = round2(payload.stake);
    const actualOdds = round2(payload.actualOdds);
    const offeredOdds = round2(payload.offeredOdds || (opp ? opp.offeredOdds : actualOdds));
    const legs = (opp ? opp.legs : []).map((l, idx) => ({ ...l, legId: l.legId || `leg_${idx + 1}`, status: 'PENDING' }));
    const bet = {
      betId,
      opportunityId: payload.opportunityId,
      name: opp ? opp.name : 'Combinada',
      profile: opp ? opp.profile : 'CONSERVADORA',
      circuit: payload.circuit || 'OPERATIVO',
      recordOrigin: 'USER_REGISTERED',
      isLegacyHistorical: false,
      bookmaker: payload.bookmaker,
      eventDate: opp ? opp.eventDate : new Date().toISOString().slice(0, 10),
      competition: opp ? opp.competition : 'Multi-competición',
      registeredAtUtc: payload.registeredAtUtc || new Date().toISOString(),
      settledAtUtc: null,
      offeredOdds,
      actualOdds,
      effectiveOdds: actualOdds,
      suggestedStake: opp ? opp.suggestedStake : '1%',
      stake,
      potentialReturn: round2(stake * actualOdds),
      returnAmount: null,
      netProfit: null,
      yieldPct: null,
      operationalStatus: 'REGISTERED',
      betResult: null,
      approvalStatus: opp ? opp.approvalStatus : 'APROBADO',
      rationale: opp ? opp.rationale : '',
      legs,
      immutableSnapshot: { capturedAtUtc: new Date().toISOString(), offeredOdds, actualOdds, stake, bookmaker: payload.bookmaker, legs: JSON.parse(JSON.stringify(legs)) }
    };
    raw.bets.unshift(bet);
    if (opp) {
      opp.operationalStatus = 'REGISTERED';
      opp.registeredBetId = betId;
    }
    raw.auditLog.push({ timestampUtc: new Date().toISOString(), eventType: 'BET_REGISTERED', entityId: betId, details: `${bet.name} @${actualOdds} stake ${stake}` });
    persistOfflineStore(raw);
    state.data = computeClientAnalytics(raw);
    syncSidebarBadge();
    return bet;
  }

  async function apiUpdateLeg(betId, legId, newStatus) {
    if (state.backendAvailable) {
      const res = await fetch('/api/parlays/update-leg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ betId, legId, status: newStatus })
      });
      const json = await res.json();
      if (!res.ok || json.status !== 'ok') throw new Error(json.message || 'Error actualizando selección.');
      await loadState();
      return json.bet;
    }
    const current = buildOfflineStateFromEmbedded();
    const raw = current._rawStore;
    const bet = raw.bets.find(b => b.betId === betId);
    if (!bet) throw new Error('Apuesta no encontrada');
    const leg = bet.legs.find(l => l.legId === legId);
    if (leg) leg.status = newStatus;
    const finalSet = new Set(['WON', 'LOST', 'VOID', 'HALF_WON', 'HALF_LOST']);
    if (bet.legs.every(l => finalSet.has(l.status))) bet.operationalStatus = 'AWAITING_SETTLEMENT';
    else if (bet.legs.some(l => l.status !== 'PENDING')) bet.operationalStatus = 'IN_PROGRESS';
    else bet.operationalStatus = 'REGISTERED';
    persistOfflineStore(raw);
    state.data = computeClientAnalytics(raw);
    syncSidebarBadge();
    return bet;
  }

  async function apiSettleBet(betId) {
    if (state.backendAvailable) {
      const res = await fetch('/api/parlays/settle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ betId })
      });
      const json = await res.json();
      if (!res.ok || json.status !== 'ok') throw new Error(json.message || 'No se pudo liquidar la apuesta.');
      await loadState();
      return json;
    }
    const current = buildOfflineStateFromEmbedded();
    const raw = current._rawStore;
    const bet = raw.bets.find(b => b.betId === betId);
    if (!bet) throw new Error('Apuesta no encontrada');
    if (bet.operationalStatus === 'SETTLED') return { alreadySettled: true, bet };
    if (bet.legs.some(l => l.status === 'PENDING' || l.status === 'IN_PROGRESS')) {
      throw new Error('Faltan selecciones por confirmar antes de liquidar.');
    }
    let betResult = 'WON', ret = 0, effOdds = bet.actualOdds;
    if (bet.legs.some(l => l.status === 'LOST')) {
      betResult = 'LOST'; effOdds = 0; ret = 0;
    } else if (bet.legs.every(l => l.status === 'VOID')) {
      betResult = 'VOID'; effOdds = 1; ret = bet.stake;
    } else {
      const mult = bet.legs.reduce((a, l) => {
        if (l.status === 'VOID') return a * 1;
        if (l.status === 'HALF_WON') return a * ((l.odds + 1) / 2);
        if (l.status === 'HALF_LOST') return a * 0.5;
        return a * l.odds;
      }, 1);
      const hasPartial = bet.legs.some(l => l.status === 'HALF_WON' || l.status === 'HALF_LOST');
      const hasVoid = bet.legs.some(l => l.status === 'VOID');
      effOdds = (!hasPartial && !hasVoid) ? bet.actualOdds : round2(mult);
      ret = round2(bet.stake * effOdds);
      if (hasPartial) betResult = ret >= bet.stake ? 'HALF_WON' : 'HALF_LOST';
    }
    bet.operationalStatus = 'SETTLED';
    bet.betResult = betResult;
    bet.effectiveOdds = effOdds;
    bet.returnAmount = ret;
    bet.netProfit = round2(ret - bet.stake);
    bet.yieldPct = round2((bet.netProfit / bet.stake) * 100);
    bet.settledAtUtc = new Date().toISOString();
    persistOfflineStore(raw);
    state.data = computeClientAnalytics(raw);
    syncSidebarBadge();
    return { settled: true, bet };
  }

  async function apiRefreshResults() {
    if (state.backendAvailable) {
      const res = await fetch('/api/parlays/refresh-results', { method: 'POST' });
      const json = await res.json();
      if (!res.ok || json.status !== 'ok') throw new Error(json.message || 'Error consultando resultados.');
      await loadState();
      return json;
    }
    await loadState();
    return { updatedLegs: 0, updatedBets: 0 };
  }

  // =========================================================================
  // COPIAR CUPÓN (Estrictamente sin mutación de estado ni métricas)
  // =========================================================================
  function copyCouponById(id) {
    const item = (state.data.opportunities || []).find(o => o.opportunityId === id)
      || (state.data.bets || []).find(b => b.betId === id || b.opportunityId === id);
    if (!item) return;

    const isBet = Boolean(item.betId);
    const odds = isBet ? item.actualOdds : item.offeredOdds;
    const text = [
      `🎟️ ${item.name} (${item.bookmaker || 'bet365'} @${fmtNum(odds)})`,
      ...(item.legs || []).map(l => `• ${l.match} ➔ ${l.selection} (@${fmtNum(l.odds)})`),
      isBet
        ? `💰 Stake: ${item.stake} U · Retorno potencial: ${fmtNum(item.potentialReturn)} U`
        : `💡 Stake sugerido: ${item.suggestedStake || '0.5% - 1%'}`
    ].join('\n');

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)
        .then(() => notify('Cupón copiado al portapapeles (sin registrar apuesta).'))
        .catch(() => notify('Cupón listo para copiar.'));
    } else {
      notify('Cupón generado (portapapeles no disponible en este contexto).');
    }
  }

  // =========================================================================
  // BADGES Y HELPERS VISUALES
  // =========================================================================
  function profileBadge(profile) {
    const p = String(profile || 'CONSERVADORA').toUpperCase();
    return p === 'CONSERVADORA'
      ? '<span class="c2-badge c2-badge-blue">Conservadora</span>'
      : '<span class="c2-badge c2-badge-amber">Valor</span>';
  }

  function circuitBadge(circuit) {
    const c = String(circuit || 'OPERATIVO').toUpperCase();
    if (c === 'RETO_ESCALERA') return '<span class="c2-badge c2-badge-amber">Reto Escalera</span>';
    if (c === 'CONTRAFACTUAL') return '<span class="c2-badge c2-badge-neutral">Contrafactual</span>';
    return '<span class="c2-badge c2-badge-neutral">Operativo</span>';
  }

  function operationalBadge(opStatus, betResult) {
    if (opStatus === 'SETTLED') return resultBadge(betResult);
    if (opStatus === 'OPPORTUNITY') return '<span class="c2-badge c2-badge-blue">Oportunidad</span>';
    if (opStatus === 'REGISTERED') return '<span class="c2-badge c2-badge-neutral">Registrada</span>';
    if (opStatus === 'IN_PROGRESS') return '<span class="c2-badge c2-badge-amber">En curso</span>';
    if (opStatus === 'AWAITING_SETTLEMENT') return '<span class="c2-badge c2-badge-amber">Pend. liquidación</span>';
    return `<span class="c2-badge c2-badge-neutral">${esc(opStatus)}</span>`;
  }

  function resultBadge(res) {
    switch (String(res || '').toUpperCase()) {
      case 'WON': return '<span class="c2-badge c2-badge-green">Ganada</span>';
      case 'LOST': return '<span class="c2-badge c2-badge-red">Perdida</span>';
      case 'VOID': return '<span class="c2-badge c2-badge-neutral">Anulada (VOID)</span>';
      case 'HALF_WON': return '<span class="c2-badge c2-badge-green">Mitad ganada</span>';
      case 'HALF_LOST': return '<span class="c2-badge c2-badge-red">Mitad perdida</span>';
      default: return '<span class="c2-badge c2-badge-neutral">Sin liquidar</span>';
    }
  }

  function legStatusBadge(st) {
    switch (String(st || 'PENDING').toUpperCase()) {
      case 'WON': return '<span class="c2-badge c2-badge-green">Ganada</span>';
      case 'LOST': return '<span class="c2-badge c2-badge-red">Perdida</span>';
      case 'VOID': return '<span class="c2-badge c2-badge-neutral">VOID</span>';
      case 'HALF_WON': return '<span class="c2-badge c2-badge-amber">Half Won</span>';
      case 'HALF_LOST': return '<span class="c2-badge c2-badge-red">Half Lost</span>';
      case 'IN_PROGRESS': return '<span class="c2-badge c2-badge-amber">En curso</span>';
      default: return '<span class="c2-badge c2-badge-neutral">Pendiente</span>';
    }
  }

  // =========================================================================
  // RENDERIZADO PRINCIPAL
  // =========================================================================
  function render() {
    const root = document.getElementById('parlaysV2Root');
    if (!root) return;

    const { kpis, counts } = state.data;
    const netClass = kpis.netProfit > 0 ? 'pos' : (kpis.netProfit < 0 ? 'neg' : '');
    const yieldClass = kpis.yieldPct > 0 ? 'pos' : (kpis.yieldPct < 0 ? 'neg' : '');

    root.innerHTML = `
      <div class="c2-shell">
        <!-- Barra operativa compacta -->
        <div class="c2-toolbar">
          <div class="c2-toolbar-left">
            <h2 class="c2-toolbar-title">Centro de Combinadas 2.0</h2>
            <span class="c2-toolbar-sub">KPIs económicos calculados exclusivamente sobre apuestas registradas · Oportunidades excluidas</span>
          </div>
          <div class="c2-toolbar-controls">
            <label for="c2CircuitSelect" class="c2-toolbar-sub">Circuito:</label>
            <select id="c2CircuitSelect" class="c2-select" aria-label="Filtrar por circuito operativo">
              <option value="ALL" ${state.circuitFilter === 'ALL' ? 'selected' : ''}>Todos los circuitos</option>
              <option value="OPERATIVO" ${state.circuitFilter === 'OPERATIVO' ? 'selected' : ''}>OPERATIVO</option>
              <option value="RETO_ESCALERA" ${state.circuitFilter === 'RETO_ESCALERA' ? 'selected' : ''}>RETO ESCALERA</option>
              <option value="CONTRAFACTUAL" ${state.circuitFilter === 'CONTRAFACTUAL' ? 'selected' : ''}>CONTRAFACTUAL</option>
            </select>
            <button type="button" class="c2-btn c2-btn-secondary" id="c2RefreshBtn" title="Consultar resultados confirmados del ledger">
              Consultar resultados
            </button>
          </div>
        </div>

        <!-- Fila compacta de KPIs (8 indicadores adaptables) -->
        <section class="c2-kpi-strip" aria-label="Indicadores de combinadas">
          <div class="c2-kpi">
            <span class="c2-kpi-label">Oportunidades</span>
            <span class="c2-kpi-val info">${counts.opportunities}</span>
            <span class="c2-kpi-note">No jugadas</span>
          </div>
          <div class="c2-kpi">
            <span class="c2-kpi-label">Registradas</span>
            <span class="c2-kpi-val">${kpis.registeredBets}</span>
            <span class="c2-kpi-note">${counts.registered} por iniciar</span>
          </div>
          <div class="c2-kpi">
            <span class="c2-kpi-label">En curso</span>
            <span class="c2-kpi-val ${counts.inProgress > 0 ? 'warn' : ''}">${counts.inProgress}</span>
            <span class="c2-kpi-note">${counts.awaitingSettlement} pend. liq.</span>
          </div>
          <div class="c2-kpi">
            <span class="c2-kpi-label">Ganadas</span>
            <span class="c2-kpi-val pos">${kpis.wonBets}</span>
            <span class="c2-kpi-note">Hit ${fmtPct(kpis.hitRatePct)}</span>
          </div>
          <div class="c2-kpi">
            <span class="c2-kpi-label">Perdidas</span>
            <span class="c2-kpi-val neg">${kpis.lostBets}</span>
            <span class="c2-kpi-note">${kpis.voidBets} VOID</span>
          </div>
          <div class="c2-kpi">
            <span class="c2-kpi-label">Capital apostado</span>
            <span class="c2-kpi-val">${fmtNum(kpis.totalStaked)} U</span>
            <span class="c2-kpi-note">${fmtNum(kpis.activeCapitalAtRisk)} U activas</span>
          </div>
          <div class="c2-kpi">
            <span class="c2-kpi-label">Resultado neto</span>
            <span class="c2-kpi-val ${netClass}">${fmtSigned(kpis.netProfit)}</span>
            <span class="c2-kpi-note">Ret. ${fmtNum(kpis.totalReturned)} U</span>
          </div>
          <div class="c2-kpi">
            <span class="c2-kpi-label">Yield</span>
            <span class="c2-kpi-val ${yieldClass}">${fmtPct(kpis.yieldPct, true)}</span>
            <span class="c2-kpi-note">Sobre liquidadas</span>
          </div>
        </section>

        <!-- Navegación por estados (5 Tabs con contadores dinámicos) -->
        <div class="c2-tabs-wrap">
          <div class="c2-tablist" role="tablist" aria-label="Estados de combinadas">
            ${renderTabButton('opportunities', 'Oportunidades', counts.opportunities)}
            ${renderTabButton('registered', 'Jugadas', counts.registered)}
            ${renderTabButton('in_progress', 'En curso', counts.inProgress)}
            ${renderTabButton('awaiting', 'Pendientes', counts.awaitingSettlement)}
            ${renderTabButton('history', 'Historial', counts.history)}
          </div>
        </div>

        <!-- Panel activo -->
        <div id="c2TabPanelContainer" role="tabpanel" aria-labelledby="c2-tab-${state.activeTab}">
          <div class="c2-panel-body">
            ${renderActiveTabContent()}
          </div>
        </div>
      </div>

      <!-- Modal nativo <dialog>: Registrar Apuesta -->
      <dialog id="c2RegisterDialog" class="c2-dialog c2-dialog-sm" closedby="any" aria-labelledby="c2RegDialogTitle">
        <div class="c2-dialog-head">
          <h1 id="c2RegDialogTitle" class="c2-dialog-title">Registrar Apuesta Combinada</h1>
          <button type="button" class="c2-dialog-close" data-c2-close="c2RegisterDialog" aria-label="Cerrar">&times;</button>
        </div>
        <form id="c2RegisterForm" class="c2-dialog-body">
          <div id="c2RegisterError" class="c2-error-banner" hidden></div>
          <div id="c2RegisterSummary" style="font-size:0.82rem;color:#cbd5e1;line-height:1.35;"></div>
          <div class="c2-form-grid">
            <div class="c2-field">
              <label for="c2RegBookmaker">Bookmaker</label>
              <select id="c2RegBookmaker" name="bookmaker" required>
                ${BOOKMAKERS.map(b => `<option value="${esc(b)}">${esc(b)}</option>`).join('')}
              </select>
            </div>
            <div class="c2-field">
              <label for="c2RegCircuit">Circuito operativo</label>
              <select id="c2RegCircuit" name="circuit" required>
                ${CIRCUITS.map(c => `<option value="${c}">${c}</option>`).join('')}
              </select>
            </div>
            <div class="c2-field">
              <label for="c2RegOfferedOdds">Cuota ofrecida</label>
              <input id="c2RegOfferedOdds" name="offeredOdds" type="number" step="0.01" readonly>
            </div>
            <div class="c2-field">
              <label for="c2RegActualOdds">Cuota efectivamente jugada</label>
              <input id="c2RegActualOdds" name="actualOdds" type="number" step="0.01" min="1.01" required autofocus>
            </div>
            <div class="c2-field">
              <label for="c2RegStake">Stake real (U / ARS)</label>
              <input id="c2RegStake" name="stake" type="number" step="0.01" min="0.01" value="1" required>
            </div>
            <div class="c2-field">
              <label for="c2RegDateTime">Fecha y hora</label>
              <input id="c2RegDateTime" name="registeredAt" type="datetime-local" required>
            </div>
          </div>
          <div class="c2-preview-strip">
            <div>
              <div class="c2-metric-lbl">Stake real</div>
              <div id="c2PrevStake" class="c2-stake-val">1.00</div>
            </div>
            <div>
              <div class="c2-metric-lbl">Retorno potencial</div>
              <div id="c2PrevReturn" class="c2-return-val">0.00</div>
            </div>
            <div>
              <div class="c2-metric-lbl">Beneficio est.</div>
              <div id="c2PrevProfit" class="c2-return-val">+0.00</div>
            </div>
          </div>
        </form>
        <div class="c2-dialog-foot">
          <button type="button" class="c2-btn c2-btn-ghost" data-c2-close="c2RegisterDialog">Cancelar</button>
          <button type="submit" form="c2RegisterForm" class="c2-btn c2-btn-primary">Confirmar registro</button>
        </div>
      </dialog>

      <!-- Modal nativo <dialog>: Detalle completo de combinada -->
      <dialog id="c2DetailDialog" class="c2-dialog" closedby="any" aria-labelledby="c2DetailDialogTitle">
        <div class="c2-dialog-head">
          <h1 id="c2DetailDialogTitle" class="c2-dialog-title">Detalle de Combinada</h1>
          <button type="button" class="c2-dialog-close" data-c2-close="c2DetailDialog" aria-label="Cerrar">&times;</button>
        </div>
        <div id="c2DetailBody" class="c2-dialog-body"></div>
        <div id="c2DetailFoot" class="c2-dialog-foot"></div>
      </dialog>
    `;

    bindEvents(root);
    setupDialogLightDismissFallback(root);
  }

  function renderTabButton(tabKey, label, count) {
    const selected = state.activeTab === tabKey;
    return `
      <button type="button" class="c2-tab" role="tab" id="c2-tab-${tabKey}"
        data-c2-tab="${tabKey}" aria-selected="${selected ? 'true' : 'false'}">
        <span>${label}</span>
        <span class="c2-tab-count">${count}</span>
      </button>
    `;
  }

  function renderActiveTabContent() {
    switch (state.activeTab) {
      case 'opportunities': return renderOpportunitiesTab();
      case 'registered': return renderBetsListTab('REGISTERED', 'No hay apuestas combinadas registradas pendientes de inicio. Registrá una desde la pestaña Oportunidades.');
      case 'in_progress': return renderBetsListTab('IN_PROGRESS', 'No hay combinadas en curso en este momento.');
      case 'awaiting': return renderBetsListTab('AWAITING_SETTLEMENT', 'No hay combinadas esperando confirmación o liquidación.');
      case 'history': return renderHistoryTab();
      default: return renderOpportunitiesTab();
    }
  }

  function renderOpportunitiesTab() {
    const list = state.data.opportunities || [];
    if (!list.length) {
      return '<div class="c2-empty">No hay oportunidades de combinadas disponibles sin registrar en este circuito.</div>';
    }
    return `<div class="c2-list">${list.map(renderOpportunityRow).join('')}</div>`;
  }

  function renderOpportunityRow(opp) {
    const legs = opp.legs || [];
    return `
      <article class="c2-row-card" data-opp-id="${esc(opp.opportunityId)}">
        <div class="c2-row-main">
          <div class="c2-row-info">
            <div class="c2-line-1">
              <h3 class="c2-name">${esc(opp.name)}</h3>
              ${profileBadge(opp.profile)}
              ${operationalBadge('OPPORTUNITY', null)}
              <span class="c2-badge c2-badge-green">${esc(opp.approvalStatus || 'APROBADO')}</span>
              ${opp.circuit && opp.circuit !== 'OPERATIVO' ? circuitBadge(opp.circuit) : ''}
            </div>
            <div class="c2-line-2">
              <span>${esc(opp.competition)}</span>
              <span class="c2-sep">·</span>
              <span>${esc(opp.eventDate)}</span>
              <span class="c2-sep">·</span>
              <span>${legs.length} selecciones</span>
              <span class="c2-sep">·</span>
              <span>${esc(opp.bookmaker || 'bet365')}</span>
            </div>
          </div>

          <div class="c2-metrics-col">
            <div class="c2-metric-item">
              <span class="c2-metric-lbl">Cuota</span>
              <span class="c2-odds-val">@${fmtNum(opp.offeredOdds)}</span>
            </div>
            <div class="c2-metric-item">
              <span class="c2-metric-lbl">Stake sug.</span>
              <span class="c2-stake-val">${esc(opp.suggestedStake || '0.5% - 1%')}</span>
            </div>
          </div>

          <div class="c2-actions">
            <button type="button" class="c2-btn c2-btn-ghost" data-c2-detail-opp="${esc(opp.opportunityId)}">Ver detalle</button>
            <button type="button" class="c2-btn c2-btn-secondary" data-c2-copy="${esc(opp.opportunityId)}">Copiar cupón</button>
            <button type="button" class="c2-btn c2-btn-primary" data-c2-register="${esc(opp.opportunityId)}">Registrar apuesta</button>
          </div>
        </div>

        <details class="c2-legs-details">
          <summary class="c2-legs-summary">Desplegar ${legs.length} selecciones y justificación</summary>
          <div class="c2-legs-drawer">
            ${legs.map(l => `
              <div class="c2-leg-row">
                <div class="c2-leg-main">
                  <span class="c2-leg-match">${esc(l.match)} · ${esc(l.competition || '')}</span>
                  <span class="c2-leg-sel">${esc(l.selection)}</span>
                  ${l.statsSummary ? `<span class="c2-leg-stat">${esc(l.statsSummary)}</span>` : ''}
                </div>
                <span class="c2-leg-odd">@${fmtNum(l.odds)}</span>
                ${legStatusBadge(l.status)}
              </div>
            `).join('')}
            ${opp.rationale ? `<div class="c2-rationale-box">${esc(opp.rationale)}</div>` : ''}
          </div>
        </details>
      </article>
    `;
  }

  function renderBetsListTab(opStatus, emptyMsg) {
    const list = (state.data.bets || []).filter(b => b.operationalStatus === opStatus);
    if (!list.length) {
      return `<div class="c2-empty">${esc(emptyMsg)}</div>`;
    }
    return `<div class="c2-list">${list.map(renderRegisteredBetRow).join('')}</div>`;
  }

  function renderRegisteredBetRow(bet) {
    const legs = bet.legs || [];
    const wonCount = legs.filter(l => l.status === 'WON' || l.status === 'HALF_WON').length;
    const lostCount = legs.filter(l => l.status === 'LOST' || l.status === 'HALF_LOST').length;
    const liveCount = legs.filter(l => l.status === 'IN_PROGRESS').length;
    const pendCount = legs.filter(l => l.status === 'PENDING').length;
    const doneCount = legs.length - liveCount - pendCount;
    const progressPct = legs.length > 0 ? Math.round((doneCount / legs.length) * 100) : 0;
    const fillClass = lostCount > 0 ? 'has-lost' : (doneCount === legs.length ? 'all-won' : '');
    const regDateStr = bet.registeredAtUtc ? new Date(bet.registeredAtUtc).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' }) : bet.eventDate;

    return `
      <article class="c2-row-card" data-bet-id="${esc(bet.betId)}">
        <div class="c2-row-main">
          <div class="c2-row-info">
            <div class="c2-line-1">
              <h3 class="c2-name">${esc(bet.name)}</h3>
              ${profileBadge(bet.profile)}
              ${operationalBadge(bet.operationalStatus, bet.betResult)}
              ${circuitBadge(bet.circuit)}
            </div>
            <div class="c2-line-2">
              <span>${esc(bet.competition)}</span>
              <span class="c2-sep">·</span>
              <span>${esc(bet.bookmaker)}</span>
              <span class="c2-sep">·</span>
              <span>Reg. ${esc(regDateStr)}</span>
              <span class="c2-sep">·</span>
              <span>${legs.length} selecciones</span>
            </div>
            ${(bet.operationalStatus === 'IN_PROGRESS' || bet.operationalStatus === 'AWAITING_SETTLEMENT') ? `
              <div class="c2-progress-wrap">
                <div class="c2-progress-bar" aria-label="Progreso de selecciones">
                  <div class="c2-progress-fill ${fillClass}" style="width:${progressPct}%"></div>
                </div>
                <span class="c2-progress-meta">${wonCount} ganadas · ${liveCount} en curso · ${pendCount} pendientes${lostCount ? ` · ${lostCount} perdidas` : ''}</span>
              </div>
            ` : ''}
          </div>

          <div class="c2-metrics-col">
            <div class="c2-metric-item">
              <span class="c2-metric-lbl">Cuota real</span>
              <span class="c2-odds-val">@${fmtNum(bet.actualOdds)}</span>
            </div>
            <div class="c2-metric-item">
              <span class="c2-metric-lbl">Stake</span>
              <span class="c2-stake-val">${fmtNum(bet.stake)} U</span>
            </div>
            <div class="c2-metric-item">
              <span class="c2-metric-lbl">Retorno pot.</span>
              <span class="c2-return-val">${fmtNum(bet.potentialReturn)} U</span>
            </div>
          </div>

          <div class="c2-actions">
            <button type="button" class="c2-btn c2-btn-ghost" data-c2-detail-bet="${esc(bet.betId)}">Ver detalle</button>
            <button type="button" class="c2-btn c2-btn-secondary" data-c2-copy="${esc(bet.betId)}">Copiar cupón</button>
            ${bet.operationalStatus === 'AWAITING_SETTLEMENT'
              ? `<button type="button" class="c2-btn c2-btn-primary" data-c2-settle="${esc(bet.betId)}">Confirmar liquidación</button>`
              : `<button type="button" class="c2-btn c2-btn-warn" data-c2-detail-bet="${esc(bet.betId)}">Consultar resultados</button>`}
          </div>
        </div>

        <details class="c2-legs-details">
          <summary class="c2-legs-summary">Selecciones individuales (${doneCount}/${legs.length} definidas)</summary>
          <div class="c2-legs-drawer">
            ${legs.map(l => `
              <div class="c2-leg-row">
                <div class="c2-leg-main">
                  <span class="c2-leg-match">${esc(l.match)}</span>
                  <span class="c2-leg-sel">${esc(l.selection)}</span>
                  ${l.actualStat ? `<span class="c2-leg-stat">${esc(l.actualStat)}</span>` : ''}
                </div>
                <span class="c2-leg-odd">@${fmtNum(l.odds)}</span>
                <div class="c2-leg-controls">
                  ${legStatusBadge(l.status)}
                  <select class="c2-leg-select" aria-label="Estado selección ${esc(l.selection)}" data-c2-leg-bet="${esc(bet.betId)}" data-c2-leg-id="${esc(l.legId)}">
                    ${LEG_STATUS_OPTIONS.map(opt => `<option value="${opt.value}" ${l.status === opt.value ? 'selected' : ''}>${opt.label}</option>`).join('')}
                  </select>
                </div>
              </div>
            `).join('')}
          </div>
        </details>
      </article>
    `;
  }

  // =========================================================================
  // TAB HISTORIAL + ANALÍTICA + GRÁFICO + TABLA RESPONSIVE
  // =========================================================================
  function renderHistoryTab() {
    const allSettled = (state.data.bets || []).filter(b => b.operationalStatus === 'SETTLED');
    const hf = state.historyFilters;

    const competitions = [...new Set(allSettled.map(b => b.competition).filter(Boolean))].sort();
    const bookmakers = [...new Set(allSettled.map(b => b.bookmaker).filter(Boolean))].sort();

    const filtered = allSettled.filter(b => {
      if (hf.date && b.eventDate !== hf.date) return false;
      if (hf.competition !== 'ALL' && b.competition !== hf.competition) return false;
      if (hf.profile !== 'ALL' && b.profile !== hf.profile) return false;
      if (hf.bookmaker !== 'ALL' && b.bookmaker !== hf.bookmaker) return false;
      if (hf.circuit !== 'ALL' && b.circuit !== hf.circuit) return false;
      if (hf.origin === 'USER_ONLY' && b.isLegacyHistorical) return false;
      return true;
    });

    // Resumen estadístico sobre historial filtrado
    let won = 0, lost = 0, voidC = 0, halfW = 0, halfL = 0;
    let staked = 0, returned = 0, net = 0;
    for (const b of filtered) {
      staked += Number(b.stake) || 0;
      returned += Number(b.returnAmount) || 0;
      net += Number(b.netProfit) || 0;
      if (b.betResult === 'WON') won++;
      else if (b.betResult === 'LOST') lost++;
      else if (b.betResult === 'VOID') voidC++;
      else if (b.betResult === 'HALF_WON') halfW++;
      else if (b.betResult === 'HALF_LOST') halfL++;
    }
    const decided = won + lost + halfW + halfL;
    const hitRate = decided > 0 ? round2(((won + halfW * 0.5) / decided) * 100) : 0;
    const yld = staked > 0 ? round2((net / staked) * 100) : 0;

    // Curva filtrada
    const chrono = [...filtered].sort((a, b) => String(a.settledAtUtc || a.eventDate).localeCompare(String(b.settledAtUtc || b.eventDate)));
    let acc = 0;
    const curve = chrono.map((b, i) => {
      acc = round2(acc + (Number(b.netProfit) || 0));
      return { index: i + 1, date: b.eventDate, val: acc };
    });

    return `
      <!-- Filtros de historial -->
      <div class="c2-history-filters" role="search" aria-label="Filtros de historial de combinadas">
        <input type="date" id="c2HistDate" class="c2-input" value="${esc(hf.date)}" aria-label="Filtrar por fecha">
        <select id="c2HistComp" class="c2-select" aria-label="Filtrar por competición">
          <option value="ALL">Todas las competiciones</option>
          ${competitions.map(c => `<option value="${esc(c)}" ${hf.competition === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
        </select>
        <select id="c2HistProfile" class="c2-select" aria-label="Filtrar por perfil">
          <option value="ALL">Todos los perfiles</option>
          <option value="CONSERVADORA" ${hf.profile === 'CONSERVADORA' ? 'selected' : ''}>CONSERVADORA</option>
          <option value="VALOR" ${hf.profile === 'VALOR' ? 'selected' : ''}>VALOR</option>
        </select>
        <select id="c2HistBookie" class="c2-select" aria-label="Filtrar por bookmaker">
          <option value="ALL">Todos los bookmakers</option>
          ${bookmakers.map(bk => `<option value="${esc(bk)}" ${hf.bookmaker === bk ? 'selected' : ''}>${esc(bk)}</option>`).join('')}
        </select>
        <select id="c2HistCircuit" class="c2-select" aria-label="Filtrar por circuito">
          <option value="ALL">Todos los circuitos</option>
          ${CIRCUITS.map(c => `<option value="${c}" ${hf.circuit === c ? 'selected' : ''}>${c}</option>`).join('')}
        </select>
        <select id="c2HistOrigin" class="c2-select" aria-label="Filtrar por origen">
          <option value="ALL" ${hf.origin === 'ALL' ? 'selected' : ''}>Todas (incl. históricas)</option>
          <option value="USER_ONLY" ${hf.origin === 'USER_ONLY' ? 'selected' : ''}>Solo registradas manualmente</option>
        </select>
        <button type="button" class="c2-btn c2-btn-ghost" id="c2HistReset">Limpiar</button>
      </div>

      <!-- Resumen estadístico de 9 métricas -->
      <div class="c2-history-summary">
        <div class="c2-mini-stat"><span class="c2-mini-stat-lbl">Total</span><span class="c2-mini-stat-val">${filtered.length}</span></div>
        <div class="c2-mini-stat"><span class="c2-mini-stat-lbl">Ganadas</span><span class="c2-mini-stat-val pos">${won + halfW}</span></div>
        <div class="c2-mini-stat"><span class="c2-mini-stat-lbl">Perdidas</span><span class="c2-mini-stat-val neg">${lost + halfL}</span></div>
        <div class="c2-mini-stat"><span class="c2-mini-stat-lbl">Anuladas</span><span class="c2-mini-stat-val">${voidC}</span></div>
        <div class="c2-mini-stat"><span class="c2-mini-stat-lbl">Hit Rate</span><span class="c2-mini-stat-val">${fmtPct(hitRate)}</span></div>
        <div class="c2-mini-stat"><span class="c2-mini-stat-lbl">Apostado</span><span class="c2-mini-stat-val">${fmtNum(staked)} U</span></div>
        <div class="c2-mini-stat"><span class="c2-mini-stat-lbl">Retorno total</span><span class="c2-mini-stat-val">${fmtNum(returned)} U</span></div>
        <div class="c2-mini-stat"><span class="c2-mini-stat-lbl">Neto</span><span class="c2-mini-stat-val ${net >= 0 ? 'pos' : 'neg'}">${fmtSigned(net)}</span></div>
        <div class="c2-mini-stat"><span class="c2-mini-stat-lbl">Yield</span><span class="c2-mini-stat-val ${yld >= 0 ? 'pos' : 'neg'}">${fmtPct(yld, true)}</span></div>
      </div>

      ${curve.length >= 2 ? renderEquityChart(curve) : ''}

      ${filtered.length === 0
        ? '<div class="c2-empty">No se encontraron combinadas liquidadas con los filtros actuales.</div>'
        : `
          <div class="c2-table-wrap" tabindex="0" role="region" aria-labelledby="c2HistTableCaption">
            <table class="c2-table">
              <caption id="c2HistTableCaption">Historial de apuestas combinadas liquidadas</caption>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Nombre</th>
                  <th>Perfil</th>
                  <th>Circuito</th>
                  <th>Bookmaker</th>
                  <th class="c2-num">Cuota</th>
                  <th class="c2-num">Stake</th>
                  <th>Resultado</th>
                  <th class="c2-num">Beneficio / Pérdida</th>
                  <th class="c2-num">Yield</th>
                </tr>
              </thead>
              <tbody>
                ${filtered.map(b => {
                  const pClass = b.netProfit > 0 ? 'color:#4ade80;' : (b.netProfit < 0 ? 'color:#f87171;' : 'color:#cbd5e1;');
                  return `
                    <tr data-c2-detail-bet="${esc(b.betId)}">
                      <td data-label="Fecha">${esc(b.eventDate)}</td>
                      <td data-label="Nombre"><strong>${esc(b.name)}</strong></td>
                      <td data-label="Perfil">${profileBadge(b.profile)}</td>
                      <td data-label="Circuito">${circuitBadge(b.circuit)}</td>
                      <td data-label="Bookmaker">${esc(b.bookmaker)}</td>
                      <td data-label="Cuota" class="c2-num">@${fmtNum(b.effectiveOdds || b.actualOdds)}</td>
                      <td data-label="Stake" class="c2-num">${fmtNum(b.stake)} U</td>
                      <td data-label="Resultado">${resultBadge(b.betResult)}</td>
                      <td data-label="Beneficio/Pérdida" class="c2-num" style="${pClass}">${fmtSigned(b.netProfit)}</td>
                      <td data-label="Yield" class="c2-num" style="${pClass}">${fmtPct(b.yieldPct, true)}</td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `
      }
    `;
  }

  function renderEquityChart(points) {
    const w = 680, h = 132, padX = 28, padY = 16;
    const vals = [0, ...points.map(p => p.val)];
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = (maxV - minV) || 1;

    const toX = (idx) => padX + (idx / Math.max(points.length - 1, 1)) * (w - padX * 2);
    const toY = (v) => padY + ((maxV - v) / span) * (h - padY * 2);

    const zeroY = toY(0);
    const polyPts = points.map((p, i) => `${toX(i).toFixed(1)},${toY(p.val).toFixed(1)}`).join(' ');
    const last = points[points.length - 1];
    const stroke = last.val >= 0 ? '#22c55e' : '#ef4444';

    return `
      <div class="c2-chart-card">
        <div class="c2-chart-head">
          <span class="c2-chart-title">Evolución del Beneficio Acumulado (${points.length} combinadas)</span>
          <span class="c2-num" style="color:${stroke};font-size:0.82rem;">${fmtSigned(last.val)}</span>
        </div>
        <svg class="c2-chart-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Curva de beneficio acumulado de combinadas">
          <line x1="${padX}" y1="${zeroY.toFixed(1)}" x2="${w - padX}" y2="${zeroY.toFixed(1)}" stroke="rgba(148,163,184,0.28)" stroke-dasharray="4 4" stroke-width="1"/>
          <polyline fill="none" stroke="${stroke}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" points="${polyPts}"/>
          ${points.map((p, i) => `
            <circle cx="${toX(i).toFixed(1)}" cy="${toY(p.val).toFixed(1)}" r="3.2" fill="${p.val >= 0 ? '#22c55e' : '#ef4444'}">
              <title>${esc(p.date)}: ${fmtSigned(p.val)}</title>
            </circle>
          `).join('')}
          <text x="${padX}" y="12" fill="#94a3b8" font-size="10">${fmtSigned(maxV, 'U')}</text>
          <text x="${padX}" y="${h - 4}" fill="#94a3b8" font-size="10">${fmtSigned(minV, 'U')}</text>
        </svg>
      </div>
    `;
  }

  // =========================================================================
  // MODALES NATIVOS (<dialog> con showModal)
  // =========================================================================
  function openRegisterModal(opportunityId) {
    const opp = (state.data.opportunities || []).find(o => o.opportunityId === opportunityId);
    if (!opp) return;
    state.selectedOppForRegister = opp;

    const dlg = document.getElementById('c2RegisterDialog');
    if (!dlg) return;

    const errBox = document.getElementById('c2RegisterError');
    if (errBox) { errBox.hidden = true; errBox.textContent = ''; }

    const summary = document.getElementById('c2RegisterSummary');
    if (summary) {
      summary.innerHTML = `<strong>${esc(opp.name)}</strong> · ${esc(opp.competition)} · ${opp.legs.length} selecciones (se guardará copia inmutable)`;
    }

    const bkSel = document.getElementById('c2RegBookmaker');
    if (bkSel) {
      const match = Array.from(bkSel.options).find(o => o.value.toLowerCase() === String(opp.bookmaker || 'bet365').toLowerCase());
      bkSel.value = match ? match.value : 'bet365';
    }
    const circSel = document.getElementById('c2RegCircuit');
    if (circSel) circSel.value = opp.circuit || 'OPERATIVO';

    const offEl = document.getElementById('c2RegOfferedOdds');
    const actEl = document.getElementById('c2RegActualOdds');
    const stakeEl = document.getElementById('c2RegStake');
    const dtEl = document.getElementById('c2RegDateTime');

    if (offEl) offEl.value = fmtNum(opp.offeredOdds);
    if (actEl) actEl.value = fmtNum(opp.offeredOdds);
    if (stakeEl) stakeEl.value = '1';
    if (dtEl) {
      const now = new Date();
      const localIso = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      dtEl.value = localIso;
    }

    updateRegisterPreview();
    dlg.showModal();
  }

  function updateRegisterPreview() {
    const odds = Number(document.getElementById('c2RegActualOdds')?.value) || 0;
    const stake = Number(document.getElementById('c2RegStake')?.value) || 0;
    const ret = round2(stake * odds);
    const prof = round2(ret - stake);
    const elS = document.getElementById('c2PrevStake');
    const elR = document.getElementById('c2PrevReturn');
    const elP = document.getElementById('c2PrevProfit');
    if (elS) elS.textContent = `${fmtNum(stake)} U`;
    if (elR) elR.textContent = `${fmtNum(ret)} U`;
    if (elP) elP.textContent = fmtSigned(prof);
  }

  function openDetailModal(item, isBet) {
    state.selectedDetailItem = { item, isBet };
    const dlg = document.getElementById('c2DetailDialog');
    const title = document.getElementById('c2DetailDialogTitle');
    const body = document.getElementById('c2DetailBody');
    const foot = document.getElementById('c2DetailFoot');
    if (!dlg || !body || !foot) return;

    if (title) title.textContent = item.name || 'Detalle de Combinada';

    const idLabel = isBet ? item.betId : item.opportunityId;
    const oddsDisplay = isBet ? item.actualOdds : item.offeredOdds;
    const legs = item.legs || [];

    body.innerHTML = `
      <div class="c2-line-1">
        ${profileBadge(item.profile)}
        ${operationalBadge(item.operationalStatus, item.betResult)}
        ${circuitBadge(item.circuit)}
        <span style="font-size:0.72rem;color:#64748b;margin-left:auto;">ID: ${esc(idLabel)}</span>
      </div>

      <div class="c2-detail-meta-grid">
        <div class="c2-detail-box">
          <span class="c2-metric-lbl">${isBet ? 'Cuota jugada' : 'Cuota ofrecida'}</span>
          <span class="c2-odds-val">@${fmtNum(oddsDisplay)}</span>
          ${isBet && item.offeredOdds !== item.actualOdds ? `<span class="c2-kpi-note">Ofrecida @${fmtNum(item.offeredOdds)}</span>` : ''}
        </div>
        <div class="c2-detail-box">
          <span class="c2-metric-lbl">Bookmaker</span>
          <span class="c2-stake-val">${esc(item.bookmaker || 'bet365')}</span>
          <span class="c2-kpi-note">${esc(item.eventDate || '')}</span>
        </div>
        <div class="c2-detail-box">
          <span class="c2-metric-lbl">${isBet ? 'Stake real' : 'Stake sugerido'}</span>
          <span class="c2-stake-val">${isBet ? `${fmtNum(item.stake)} U` : esc(item.suggestedStake || '1%')}</span>
          ${isBet && item.suggestedStake ? `<span class="c2-kpi-note">Sug. ${esc(item.suggestedStake)}</span>` : ''}
        </div>
        <div class="c2-detail-box">
          <span class="c2-metric-lbl">${item.operationalStatus === 'SETTLED' ? 'Liquidación neta' : 'Retorno pot.'}</span>
          <span class="c2-return-val" style="${item.operationalStatus === 'SETTLED' && item.netProfit < 0 ? 'color:#f87171;' : ''}">
            ${item.operationalStatus === 'SETTLED'
              ? fmtSigned(item.netProfit)
              : (isBet ? `${fmtNum(item.potentialReturn)} U` : 'No registrada')}
          </span>
          ${item.operationalStatus === 'SETTLED' ? `<span class="c2-kpi-note">Ret. ${fmtNum(item.returnAmount)} U · Yield ${fmtPct(item.yieldPct, true)}</span>` : ''}
        </div>
      </div>

      <div>
        <div class="c2-metric-lbl" style="margin-bottom:0.4rem;">Selecciones individuales (${legs.length})</div>
        <div class="c2-list">
          ${legs.map(l => `
            <div class="c2-leg-row">
              <div class="c2-leg-main">
                <span class="c2-leg-match">${esc(l.match)} · ${esc(l.competition || '')} · ${esc(l.market || '')}</span>
                <span class="c2-leg-sel">${esc(l.selection)}</span>
                ${l.actualStat ? `<span class="c2-leg-stat">Resultado: ${esc(l.actualStat)}</span>` : ''}
                ${l.statsSummary ? `<span class="c2-leg-stat">${esc(l.statsSummary)}</span>` : ''}
                ${l.rationale ? `<span class="c2-leg-stat" style="color:#94a3b8;">${esc(l.rationale)}</span>` : ''}
              </div>
              <span class="c2-leg-odd">@${fmtNum(l.odds)}</span>
              <div class="c2-leg-controls">
                ${legStatusBadge(l.status)}
                ${isBet && item.operationalStatus !== 'SETTLED' ? `
                  <select class="c2-leg-select" data-c2-modal-leg-bet="${esc(item.betId)}" data-c2-modal-leg-id="${esc(l.legId)}" aria-label="Cambiar estado de selección">
                    ${LEG_STATUS_OPTIONS.map(opt => `<option value="${opt.value}" ${l.status === opt.value ? 'selected' : ''}>${opt.label}</option>`).join('')}
                  </select>
                ` : ''}
              </div>
            </div>
          `).join('')}
        </div>
      </div>

      ${item.rationale ? `<div class="c2-rationale-box"><strong>Justificación del comité:</strong> ${esc(item.rationale)}</div>` : ''}
    `;

    foot.innerHTML = `
      <button type="button" class="c2-btn c2-btn-secondary" data-c2-modal-copy="${esc(idLabel)}">Copiar cupón</button>
      ${!isBet ? `<button type="button" class="c2-btn c2-btn-primary" data-c2-modal-register="${esc(item.opportunityId)}">Registrar apuesta</button>` : ''}
      ${isBet && item.operationalStatus === 'AWAITING_SETTLEMENT'
        ? `<button type="button" class="c2-btn c2-btn-primary" data-c2-modal-settle="${esc(item.betId)}">Confirmar liquidación</button>`
        : ''}
      <button type="button" class="c2-btn c2-btn-ghost" data-c2-close="c2DetailDialog">Cerrar</button>
    `;

    if (!dlg.open) dlg.showModal();
  }

  // =========================================================================
  // EVENTOS Y FALLBACK LIGHT-DISMISS (<dialog closedby="any">)
  // =========================================================================
  function bindEvents(root) {
    // Filtro de circuito global del módulo
    const circSel = root.querySelector('#c2CircuitSelect');
    if (circSel) {
      circSel.addEventListener('change', async (e) => {
        state.circuitFilter = e.target.value;
        await loadState();
        render();
      });
    }

    // Consultar resultados confirmados
    const refBtn = root.querySelector('#c2RefreshBtn');
    if (refBtn) {
      refBtn.addEventListener('click', async () => {
        try {
          const r = await apiRefreshResults();
          render();
          notify(r.updatedLegs > 0
            ? `Resultados sincronizados: ${r.updatedLegs} selecciones actualizadas en ${r.updatedBets} apuestas.`
            : 'Sin novedades confirmadas todavía en el ledger oficial.');
        } catch (err) {
          notify(err.message);
        }
      });
    }

    // Tabs de estado
    root.querySelectorAll('[data-c2-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.getAttribute('data-c2-tab');
        render();
        const activeBtn = document.getElementById(`c2-tab-${state.activeTab}`);
        if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
          activeBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      });
    });

    // Copiar cupón (nunca altera estados ni KPIs)
    root.querySelectorAll('[data-c2-copy]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyCouponById(btn.getAttribute('data-c2-copy'));
      });
    });

    // Abrir modal Registrar Apuesta
    root.querySelectorAll('[data-c2-register]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openRegisterModal(btn.getAttribute('data-c2-register'));
      });
    });

    // Abrir modal Detalle (oportunidad)
    root.querySelectorAll('[data-c2-detail-opp]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const opp = (state.data.opportunities || []).find(o => o.opportunityId === el.getAttribute('data-c2-detail-opp'));
        if (opp) openDetailModal(opp, false);
      });
    });

    // Abrir modal Detalle (apuesta registrada / historial)
    root.querySelectorAll('[data-c2-detail-bet]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const bet = (state.data.bets || []).find(b => b.betId === el.getAttribute('data-c2-detail-bet'));
        if (bet) openDetailModal(bet, true);
      });
    });

    // Liquidar apuesta desde tarjeta
    root.querySelectorAll('[data-c2-settle]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const r = await apiSettleBet(btn.getAttribute('data-c2-settle'));
          render();
          notify(r.alreadySettled ? 'Esta apuesta ya estaba liquidada.' : `Combinada liquidada: ${r.bet.betResult} (${fmtSigned(r.bet.netProfit)}).`);
        } catch (err) {
          notify(err.message);
        }
      });
    });

    // Actualizar estado individual de pata desde drawer inline
    root.querySelectorAll('[data-c2-leg-bet]').forEach(sel => {
      sel.addEventListener('change', async (e) => {
        const betId = sel.getAttribute('data-c2-leg-bet');
        const legId = sel.getAttribute('data-c2-leg-id');
        try {
          await apiUpdateLeg(betId, legId, e.target.value);
          render();
          notify('Estado de selección actualizado.');
        } catch (err) {
          notify(err.message);
        }
      });
    });

    // Filtros de Historial
    const bindHistFilter = (id, key) => {
      const el = root.querySelector(id);
      if (el) {
        el.addEventListener('change', (e) => {
          state.historyFilters[key] = e.target.value;
          render();
        });
      }
    };
    bindHistFilter('#c2HistDate', 'date');
    bindHistFilter('#c2HistComp', 'competition');
    bindHistFilter('#c2HistProfile', 'profile');
    bindHistFilter('#c2HistBookie', 'bookmaker');
    bindHistFilter('#c2HistCircuit', 'circuit');
    bindHistFilter('#c2HistOrigin', 'origin');

    const resetBtn = root.querySelector('#c2HistReset');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        state.historyFilters = { date: '', competition: 'ALL', profile: 'ALL', bookmaker: 'ALL', circuit: 'ALL', origin: 'ALL' };
        render();
      });
    }

    // Formulario de Registro de Apuesta
    const regForm = root.querySelector('#c2RegisterForm');
    if (regForm) {
      ['#c2RegActualOdds', '#c2RegStake'].forEach(sel => {
        const inp = root.querySelector(sel);
        if (inp) inp.addEventListener('input', updateRegisterPreview);
      });

      regForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const opp = state.selectedOppForRegister;
        if (!opp) return;
        const errBox = document.getElementById('c2RegisterError');
        try {
          const dtVal = document.getElementById('c2RegDateTime').value;
          await apiRegisterBet({
            opportunityId: opp.opportunityId,
            bookmaker: document.getElementById('c2RegBookmaker').value,
            offeredOdds: Number(document.getElementById('c2RegOfferedOdds').value),
            actualOdds: Number(document.getElementById('c2RegActualOdds').value),
            stake: Number(document.getElementById('c2RegStake').value),
            circuit: document.getElementById('c2RegCircuit').value,
            registeredAtUtc: dtVal ? new Date(dtVal).toISOString() : new Date().toISOString()
          });
          document.getElementById('c2RegisterDialog')?.close('registered');
          state.activeTab = 'registered';
          render();
          notify('Apuesta combinada registrada con snapshot inmutable.');
        } catch (err) {
          if (errBox) {
            errBox.textContent = err.message;
            errBox.hidden = false;
          }
        }
      });
    }

    // Delegación dentro del modal Detalle
    const detailDlg = root.querySelector('#c2DetailDialog');
    if (detailDlg) {
      detailDlg.addEventListener('click', async (e) => {
        const copyBtn = e.target.closest('[data-c2-modal-copy]');
        if (copyBtn) {
          copyCouponById(copyBtn.getAttribute('data-c2-modal-copy'));
          return;
        }
        const regBtn = e.target.closest('[data-c2-modal-register]');
        if (regBtn) {
          detailDlg.close();
          openRegisterModal(regBtn.getAttribute('data-c2-modal-register'));
          return;
        }
        const settleBtn = e.target.closest('[data-c2-modal-settle]');
        if (settleBtn) {
          try {
            const r = await apiSettleBet(settleBtn.getAttribute('data-c2-modal-settle'));
            detailDlg.close();
            state.activeTab = 'history';
            render();
            notify(`Combinada liquidada: ${r.bet.betResult} (${fmtSigned(r.bet.netProfit)}).`);
          } catch (err) {
            notify(err.message);
          }
        }
      });

      detailDlg.addEventListener('change', async (e) => {
        const sel = e.target.closest('[data-c2-modal-leg-bet]');
        if (!sel) return;
        const betId = sel.getAttribute('data-c2-modal-leg-bet');
        const legId = sel.getAttribute('data-c2-modal-leg-id');
        try {
          await apiUpdateLeg(betId, legId, sel.value);
          const updated = (state.data.bets || []).find(b => b.betId === betId);
          render();
          if (updated) openDetailModal(updated, true);
          notify('Selección actualizada.');
        } catch (err) {
          notify(err.message);
        }
      });
    }

    // Botones de cierre explícito y limpieza de returnValue (modern-web-guidance: dialog)
    root.querySelectorAll('[data-c2-close]').forEach(btn => {
      btn.addEventListener('click', () => {
        const dlg = document.getElementById(btn.getAttribute('data-c2-close'));
        if (dlg && dlg.open) dlg.close('cancel');
      });
    });

    root.querySelectorAll('dialog.c2-dialog').forEach(dlg => {
      dlg.addEventListener('close', () => {
        dlg.returnValue = '';
      });
    });
  }

  function setupDialogLightDismissFallback(root) {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const isOutside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    root.querySelectorAll('dialog[closedby="any"]').forEach(dialog => {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = isOutside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && isOutside(e, dialog)) dialog.close('dismiss');
      });
    });
  }

  async function initAndRender() {
    await loadState();
    render();
  }

  window.ParlaysModule = {
    render: initAndRender,
    reload: initAndRender,
    copyCoupon: copyCouponById,
    getState: () => state.data
  };
})();
