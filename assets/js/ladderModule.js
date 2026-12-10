/**
 * DARADORBET 2.0 — RETO ESCALERA: THE CLIMB («La magia del interés compuesto»)
 * Conectado directamente al estado persistido de prospectiveLadderEngine.js
 * vía ./api/fase11_prospective_dashboard.json (sin datos DEMO ni fallback ficticio).
 */
(function (global) {
  'use strict';

  const OFFICIAL = Object.freeze({
    initialCapital: 50000,
    targetCapital: 1000000,
    targetMultiplier: 20,
    minOdds: 1.10,
    targetOdds: 1.20,
    maxOdds: 1.25,
    minEvPct: 7.0,
    reinvestmentPct: 100
  });

  const PROPOSAL_STORAGE_KEY = 'darador_reto_escalera_selected_proposal_v1';
  const LOCAL_OVERRIDE_STORAGE_KEY = 'darador_reto_escalera_local_override_v1';
  const PARLAY_BUILDER_STORAGE_KEY = 'darador_reto_escalera_parlay_builder_v1';
  const TIMEZONE_ART = 'America/Argentina/Buenos_Aires';

  const arsFmt = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function formatArs(val) {
    if (val === null || val === undefined || isNaN(Number(val))) return '—';
    return '$ ' + arsFmt.format(Number(val)) + ' ARS';
  }

  function formatArsCompact(val) {
    if (val === null || val === undefined || isNaN(Number(val))) return '—';
    const n = Number(val);
    if (n >= 1000000) return '$ ' + (n / 1000000).toFixed(2).replace('.', ',') + 'M';
    if (n >= 100000) return '$ ' + Math.round(n).toLocaleString('es-AR');
    return '$ ' + arsFmt.format(n);
  }

  function formatKickoffArt(kickoffUtc) {
    if (!kickoffUtc) return 'Horario pendiente';
    const d = new Date(kickoffUtc);
    if (isNaN(d.getTime())) return 'Horario pendiente';
    const datePart = new Intl.DateTimeFormat('es-AR', {
      timeZone: TIMEZONE_ART, day: '2-digit', month: '2-digit', year: 'numeric'
    }).format(d);
    const timePart = new Intl.DateTimeFormat('es-AR', {
      timeZone: TIMEZONE_ART, hour: '2-digit', minute: '2-digit', hour12: false
    }).format(d);
    return `${datePart} · ${timePart} ART`;
  }

  let activeTab = 'principal'; // 'principal' | 'historial' | 'reglas'
  let oppFilter = 'all'; // 'all' | 'eligible' | 'investigating' | 'rejected'
  let cachedPayload = null;
  let loadError = null;
  let uiNotice = null; // { type: 'ok' | 'err', text: string }
  let pendingManualSettle = null;
  let isSettlingManual = false;
  let showManualBetModal = false;
  let evidenceLightbox = null; // { src, step, match, selection, betId, ladderId }
  let manualBetForm = {
    match: '',
    competition: '',
    market: 'Córners de equipo',
    selection: '',
    line: '',
    odds: '',
    notes: '',
    evidenceDataUrl: '',
    evidenceName: ''
  };

  function loadSelectedProposal() {
    try {
      const raw = global.localStorage ? global.localStorage.getItem(PROPOSAL_STORAGE_KEY) : null;
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function saveSelectedProposal(proposal) {
    try {
      if (!global.localStorage) return;
      if (!proposal) global.localStorage.removeItem(PROPOSAL_STORAGE_KEY);
      else global.localStorage.setItem(PROPOSAL_STORAGE_KEY, JSON.stringify(proposal));
    } catch {}
  }

  let selectedProposal = loadSelectedProposal();

  function loadParlayBuilder() {
    try {
      const raw = global.localStorage ? global.localStorage.getItem(PARLAY_BUILDER_STORAGE_KEY) : null;
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && Array.isArray(parsed.legs)) return parsed;
    } catch {}
    return { ladderId: null, legs: [], finalOdds: '', customOddsEdited: false, notes: '' };
  }

  function saveParlayBuilder(state) {
    try {
      if (!global.localStorage) return;
      if (!state || !state.legs || state.legs.length === 0) {
        global.localStorage.removeItem(PARLAY_BUILDER_STORAGE_KEY);
      } else {
        global.localStorage.setItem(PARLAY_BUILDER_STORAGE_KEY, JSON.stringify(state));
      }
    } catch {}
  }

  let parlayBuilder = loadParlayBuilder();

  function computeParlayProductOdds(legs) {
    if (!Array.isArray(legs) || legs.length === 0) return 0;
    const prod = legs.reduce((acc, item) => acc * (Number(item.odds) || 1), 1);
    return Number(prod.toFixed(2));
  }

  function sanitizeParlayBuilderForLadder(l) {
    if (!l || !parlayBuilder || !Array.isArray(parlayBuilder.legs)) return;
    if (l.ladderId && parlayBuilder.ladderId && parlayBuilder.ladderId !== l.ladderId) {
      parlayBuilder = { ladderId: l.ladderId, legs: [], finalOdds: '', customOddsEdited: false, notes: '' };
      saveParlayBuilder(parlayBuilder);
    }
  }

  function loadLocalOverride() {
    try {
      const raw = global.localStorage ? global.localStorage.getItem(LOCAL_OVERRIDE_STORAGE_KEY) : null;
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function saveLocalOverride(data) {
    try {
      if (!global.localStorage) return;
      if (!data) global.localStorage.removeItem(LOCAL_OVERRIDE_STORAGE_KEY);
      else global.localStorage.setItem(LOCAL_OVERRIDE_STORAGE_KEY, JSON.stringify(data));
    } catch {}
  }

  function applyLocalOverride(l) {
    if (!l) return l;
    sanitizeParlayBuilderForLadder(l);

    if (selectedProposal) {
      const sameLadder = !l.ladderId || !selectedProposal.ladderId || selectedProposal.ladderId === l.ladderId;
      const alreadyInHistory = l.stepHistory && l.stepHistory.some(h =>
        (h.snapshotId && h.snapshotId === selectedProposal.snapshotId) ||
        (h.opportunityKey && h.opportunityKey === selectedProposal.opportunityKey) ||
        (h.match === selectedProposal.match && h.selection === selectedProposal.selection)
      );
      if (!sameLadder || alreadyInHistory) {
        selectedProposal = null;
        saveSelectedProposal(null);
      }
    }

    const ov = loadLocalOverride();
    if (!ov) return l;

    // Si cambió el ciclo o el identificador de la escalera activa (p. ej. nueva escalera EL CAMINO AL MILLÓN),
    // descartar inmediatamente cualquier override local del ciclo anterior para nunca contaminar la nueva escalera.
    if (
      (l.ladderId && ov.ladderId !== l.ladderId) ||
      Number(ov.currentCycle || 1) !== Number(l.currentCycle || 1)
    ) {
      saveLocalOverride(null);
      return l;
    }

    const srvStep = Number(l.currentStep || 1);
    const ovStep = Number(ov.currentStep || 0);
    const srvHist = Array.isArray(l.stepHistory) ? l.stepHistory : [];
    const ovHist = Array.isArray(ov.stepHistory) ? ov.stepHistory : [];

    // Solo limpiar el override local cuando el servidor ya alcanzó o superó el paso y el historial local
    if (ovStep > 0 && (
      srvStep > ovStep ||
      (srvStep === ovStep && srvHist.length >= ovHist.length && (!ov.openBet || l.openBet))
    )) {
      saveLocalOverride(null);
      return l;
    }

    // Fusión segura del historial por número de escalón (preserva tanto lo del servidor como lo local)
    const byStep = new Map();
    for (const h of srvHist) {
      if (h && h.step != null) byStep.set(Number(h.step), h);
    }
    for (const h of ovHist) {
      if (h && h.step != null && !byStep.has(Number(h.step))) {
        byStep.set(Number(h.step), h);
      }
    }
    const mergedHistory = Array.from(byStep.values()).sort((a, b) => Number(a.step) - Number(b.step));

    const merged = { ...l, ...ov };
    if (ovStep <= 0) {
      merged.currentStep = srvStep;
      merged.currentCapital = l.currentCapital;
      merged.cumulativeProfit = l.cumulativeProfit;
    }

    if (ov.openBet) {
      merged.openBet = ov.openBet;
      merged.committedStake = ov.openBet.stake || ov.committedStake || merged.currentCapital;
    } else {
      merged.openBet = null;
      merged.committedStake = 0;
    }

    if (mergedHistory.length > 0) {
      merged.stepHistory = mergedHistory;
    }

    return merged;
  }

  async function fetchLiveState() {
    try {
      const res = await fetch('./api/fase11_prospective_dashboard.json?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (data && data.prospectiveLadder) {
        data.prospectiveLadder = applyLocalOverride(data.prospectiveLadder);
      }
      cachedPayload = data;
      loadError = null;
    } catch (err) {
      loadError = err.message || 'No se pudo cargar el estado persistido de RETO ESCALERA.';
    }
  }

  function revalidateCandidate(opp, l, nowMs = Date.now()) {
    const reasons = [];
    if (!opp) return { ok: false, reasons: ['Oportunidad no encontrada.'] };
    const minO = l.minOdds || OFFICIAL.minOdds;
    const maxO = l.maxOdds || OFFICIAL.maxOdds;
    const minEv = l.minEvPct || OFFICIAL.minEvPct;

    if (l.status && l.status !== 'ACTIVE') {
      reasons.push(`Esta escalera se encuentra cerrada (${l.status}) y bloqueada para nuevas operaciones.`);
    }
    if (l.objectiveStatus === 'OBJECTIVE_REACHED') {
      reasons.push(`El objetivo de ${formatArs(l.targetCapital || OFFICIAL.targetCapital)} ya fue alcanzado.`);
    }
    if (l.openBet && l.openBet.legacyStatus !== 'LEGACY_OUT_OF_RULES') {
      reasons.push('Ya existe una apuesta abierta en el ciclo vigente.');
    }
    const odds = Number(opp.odds);
    if (!Number.isFinite(odds) || odds < minO || odds > maxO) {
      reasons.push(`Cuota ${odds || 'N/D'} fuera del rango oficial [${minO.toFixed(2)}, ${maxO.toFixed(2)}].`);
    }
    const ev = Number(opp.expectedValuePct);
    if (!Number.isFinite(ev) || ev < minEv) {
      reasons.push(`EV (${Number.isFinite(ev) ? '+' + ev + '%' : 'N/D'}) inferior al mínimo oficial (+${minEv}%).`);
    }
    const prob = Number(opp.modelProbability);
    if (!Number.isFinite(prob) || prob <= (1 / odds)) {
      reasons.push('Probabilidad estimada insuficiente frente al punto de equilibrio.');
    }
    if (String(opp.elenaDecision || '').toUpperCase() !== 'APROBADO') {
      reasons.push(`Elena no aprueba esta selección (${opp.elenaDecision || 'PENDIENTE'}).`);
    }
    if (['RECHAZADO', 'VETADO'].includes(String(opp.riskManagerDecision || '').toUpperCase())) {
      reasons.push(`Veto activo de Risk Manager (${opp.riskManagerDecision}).`);
    }
    if (opp.kickoffUtc) {
      const koTs = new Date(opp.kickoffUtc).getTime();
      if (!isNaN(koTs) && nowMs >= koTs) {
        reasons.push('El partido ya comenzó o superó su horario de kickoff.');
      }
    }
    return { ok: reasons.length === 0, reasons };
  }

  // ================= GAMIFICATION, AVATARS & EXISTING RANKS =================
  const AVATAR_STORAGE_KEY = 'darador_ladder_avatar_v1';
  const AVATARS = [
    { id: 'elena', name: 'Elena', role: 'Risk Boss', img: 'assets/agents/elena.png', title: 'Comandante de Riesgo', badge: 'BOSS', unlockStep: 1 },
    { id: 'sofia', name: 'Sofía', role: 'Player Hunter', img: 'assets/agents/sofia.png', title: 'Cazadora de Props', badge: 'SNIPER', unlockStep: 1 },
    { id: 'renata', name: 'Renata', role: 'Odds Master', img: 'assets/agents/renata.png', title: 'Maestra de Cuotas', badge: 'SHARP', unlockStep: 1 },
    { id: 'valentina', name: 'Valentina', role: 'Team Tactician', img: 'assets/agents/valentina.png', title: 'Estratega de Equipos', badge: 'TACTIC', unlockStep: 2 },
    { id: 'lucia', name: 'Lucía', role: 'Match Intel', img: 'assets/agents/lucia.png', title: 'Espía de Líneas', badge: 'INTEL', unlockStep: 3 },
    { id: 'camila', name: 'Camila', role: 'Context Scout', img: 'assets/agents/camila.png', title: 'Exploradora de Contexto', badge: 'SCOUT', unlockStep: 4 }
  ];

  // Rangos oficiales adaptados dinámicamente a la meta de la escalera vigente
  function getRankTiers(targetCap) {
    const tgt = Number(targetCap || OFFICIAL.targetCapital);
    if (tgt <= 1000000) {
      return [
        { id: 'bronze', minStep: 1, maxStep: 1, stepLabel: 'E1', name: 'Bronce', title: 'Punto de Partida', desc: 'Completar el 1er escalón ($50K)' },
        { id: 'silver', minStep: 2, maxStep: 2, stepLabel: 'E2', name: 'Plata', title: 'Paso Firme', desc: 'Avatar Valentina desbloqueada' },
        { id: 'gold', minStep: 3, maxStep: 3, stepLabel: 'E3', name: 'Oro', title: 'Racha Dorada', desc: 'Avatar Lucía desbloqueada' },
        { id: 'platinum', minStep: 4, maxStep: 5, stepLabel: 'E4–E5', name: 'Platino', title: 'Especialista en Valor', desc: 'Avatar Camila · Superar $100K' },
        { id: 'diamond', minStep: 6, maxStep: 9, stepLabel: 'E6–E9', name: 'Diamante', title: 'Zona de Despegue', desc: 'Camino a los $250.000 ARS' },
        { id: 'master', minStep: 10, maxStep: 14, stepLabel: 'E10–E14', name: 'Maestro', title: 'Recta Final', desc: 'Superar $500.000 ARS (10x)' },
        { id: 'titan', minStep: 15, maxStep: 99, stepLabel: 'E15+', name: 'Titán', title: 'Club del Millón', desc: 'Meta $1.000.000 ARS (20x)' }
      ];
    }
    return [
      { id: 'bronze', minStep: 1, maxStep: 1, stepLabel: 'E1', name: 'Bronce', title: 'Bautismo de Fuego', desc: 'Completar el 1er escalón' },
      { id: 'silver', minStep: 2, maxStep: 2, stepLabel: 'E2', name: 'Plata', title: 'Paso Firme', desc: 'Avatar Valentina desbloqueada' },
      { id: 'gold', minStep: 3, maxStep: 3, stepLabel: 'E3', name: 'Oro', title: 'Racha Dorada', desc: 'Avatar Lucía desbloqueada' },
      { id: 'platinum', minStep: 4, maxStep: 5, stepLabel: 'E4–E5', name: 'Platino', title: 'Especialista en Valor', desc: 'Avatar Camila desbloqueada' },
      { id: 'diamond', minStep: 6, maxStep: 10, stepLabel: 'E6–E10', name: 'Diamante', title: 'Club del Millón', desc: 'Camino a los $1.000.000 ARS' },
      { id: 'master', minStep: 11, maxStep: 20, stepLabel: 'E11–E20', name: 'Maestro', title: 'Maestro del Compuesto', desc: 'Superar $5.000.000 ARS' },
      { id: 'titan', minStep: 21, maxStep: 99, stepLabel: 'E21+', name: 'Titán', title: 'Leyenda de los $10M', desc: 'Meta $10.000.000 ARS' }
    ];
  }

  let currentAvatarId = 'elena';
  try {
    const savedAv = global.localStorage ? global.localStorage.getItem(AVATAR_STORAGE_KEY) : null;
    if (savedAv && AVATARS.some(a => a.id === savedAv)) currentAvatarId = savedAv;
  } catch {}

  let showAvatarSelector = false;
  let showFullLadderModal = false;
  let activeDetailStep = null;
  let stairsWindowOffset = 0; // Desplazamiento manual sobre la escalera ascendente
  let lastWonStepAnim = null;
  let expandedArchivedIds = {}; // { [ladderId]: boolean } para consultar ciclos archivados independientemente

  function toggleArchivedLadder(ladderId) {
    expandedArchivedIds[ladderId] = !expandedArchivedIds[ladderId];
    paint();
  }

  function toggleStepDetail(stepNum) {
    activeDetailStep = Number(stepNum);
    paint();
  }

  function shiftStairsWindow(delta) {
    stairsWindowOffset += delta;
    paint();
  }

  function focusActiveStep() {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    stairsWindowOffset = 0;
    activeDetailStep = l ? (l.currentStep || 1) : 1;
    paint();
  }

  function jumpToStep(stepNum) {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    const currentStep = l ? (l.currentStep || 1) : 1;
    const defaultStart = Math.max(0, currentStep - 3);
    const targetStart = Math.max(0, Number(stepNum) - 3);
    stairsWindowOffset = targetStart - defaultStart;
    activeDetailStep = Number(stepNum);
    showFullLadderModal = false;
    activeTab = 'principal';
    paint();
  }

  function selectAvatar(id) {
    if (!AVATARS.some(a => a.id === id)) return;
    currentAvatarId = id;
    try {
      if (global.localStorage) global.localStorage.setItem(AVATAR_STORAGE_KEY, id);
    } catch {}
    showAvatarSelector = false;
    paint();
  }

  function toggleAvatarSelector() {
    showAvatarSelector = !showAvatarSelector;
    paint();
  }

  function toggleFullLadderModal() {
    showFullLadderModal = !showFullLadderModal;
    paint();
  }

  function getAvatar(id) {
    return AVATARS.find(a => a.id === id) || AVATARS[0];
  }

  function getMilestoneReward(step, targetCap = OFFICIAL.targetCapital) {
    const tiers = getRankTiers(targetCap);
    const match = tiers.find(t => step >= t.minStep && step <= t.maxStep) || tiers[tiers.length - 1];
    return { title: match.title, desc: match.desc, badge: `Rango ${match.name}` };
  }

  function calculateTargetProjections(initialCap, targetCap, targetOdds = 1.20) {
    const list = [];
    let c = initialCap;
    let s = 1;
    while (c < targetCap && s <= 45) {
      const nextCap = Math.round(c * targetOdds);
      list.push({
        step: s,
        capital: c,
        targetOdds: targetOdds,
        potentialCapital: nextCap,
        potentialProfit: nextCap - c
      });
      c = nextCap;
      s++;
    }
    return list;
  }

  /**
   * Construye la secuencia real + proyectada desde el capital real actual hacia los $10M
   * sin alterar ningún registro histórico ni fórmula de capital.
   */
  function buildProgressionRoute(l) {
    const currentStep = l.currentStep || 1;
    const initialCap = l.initialCapital ?? OFFICIAL.initialCapital;
    const currentCap = l.currentCapital ?? initialCap;
    const targetCap = l.targetCapital ?? OFFICIAL.targetCapital;
    const targetOdds = Number((l.referenceOdds || OFFICIAL.targetOdds || 1.20).toFixed(2));
    const history = l.stepHistory || [];
    const currentCycle = l.currentCycle || 1;
    const cycleHistMap = new Map();
    history.filter(h => (h.cycle || 1) === currentCycle).forEach(h => cycleHistMap.set(h.step, h));

    const route = [];
    // 1. Escalones ya recorridos (1 .. currentStep - 1)
    let fallbackCap = initialCap;
    for (let s = 1; s < currentStep; s++) {
      const h = cycleHistMap.get(s) || history.find(x => x.step === s);
      if (h) {
        const capIn = Number(h.capBefore ?? h.stake ?? fallbackCap);
        const capOut = Number(h.capAfter ?? h.returnCapital ?? h.potentialReturn ?? Math.round(capIn * Number(h.odds || targetOdds)));
        route.push({
          step: s,
          state: 'won',
          capital: capIn,
          potentialCapital: capOut,
          potentialProfit: Number((h.profitDelta ?? (capOut - capIn)).toFixed(2)),
          targetOdds: Number(h.odds || targetOdds),
          histItem: h
        });
        fallbackCap = capOut;
      } else {
        const nextCap = Number((fallbackCap * targetOdds).toFixed(2));
        route.push({
          step: s,
          state: 'won',
          capital: fallbackCap,
          potentialCapital: nextCap,
          potentialProfit: Number((nextCap - fallbackCap).toFixed(2)),
          targetOdds,
          histItem: null
        });
        fallbackCap = nextCap;
      }
    }

    // 2. Escalón activo y futuros proyectados desde el capital real vigente hasta alcanzar la meta
    let c = currentCap;
    let s = currentStep;
    let safety = 0;
    while ((s === currentStep || c < targetCap) && safety < 40) {
      const isCurrent = s === currentStep;
      const effOdds = (isCurrent && l.openBet && l.openBet.odds) ? Number(l.openBet.odds) : targetOdds;
      const nextCap = (isCurrent && l.openBet && l.openBet.potentialReturn)
        ? Number(l.openBet.potentialReturn)
        : Number((c * effOdds).toFixed(2));
      route.push({
        step: s,
        state: isCurrent ? 'active' : 'future',
        capital: c,
        potentialCapital: nextCap,
        potentialProfit: Number((nextCap - c).toFixed(2)),
        targetOdds: effOdds,
        isSummit: nextCap >= targetCap,
        histItem: null
      });
      if (nextCap >= targetCap && !isCurrent) break;
      c = nextCap;
      s++;
      safety++;
    }

    return route;
  }

  function computeRealProgressPct(l) {
    const initial = Number(l.initialCapital ?? OFFICIAL.initialCapital);
    const cap = Number(l.currentCapital ?? initial);
    const target = Number(l.targetCapital ?? OFFICIAL.targetCapital);
    const span = target - initial;
    if (span <= 0) return cap >= target ? 100 : 0;
    return Math.min(100, Math.max(0, ((cap - initial) / span) * 100));
  }

  function getProgressMilestones(initialCap, target) {
    const base = Number(initialCap || 50000);
    const top = Number(target || 1000000);
    if (top <= 1000000) {
      return {
        m1: 250000,
        m2: 500000,
        labels: [
          `Base $${Math.round(base / 1000)}K`,
          '$250K · 5x',
          '$500K · 10x',
          'Cima $1M (20x)'
        ]
      };
    }
    return {
      m1: 1000000,
      m2: 5000000,
      labels: [
        `Base $${Math.round(base / 1000)}K`,
        '$1M Club del Millón',
        '$5M Maestro',
        `Cima $${Math.round(top / 1000000)}M`
      ]
    };
  }

  // Escala visual alineada exactamente con los hitos de la barra
  function computeMilestoneBarWidthPct(cap, initialCap, target) {
    const c = Number(cap || 0);
    const base = Number(initialCap || 50000);
    const top = Number(target || 1000000);
    if (c <= base) return 0;
    if (c >= top) return 100;

    const { m1, m2 } = getProgressMilestones(base, top);
    if (c <= m1) {
      const ratio = (c - base) / Math.max(1, m1 - base);
      return Math.max(1.5, ratio * 25.5);
    }
    if (c <= m2) {
      const ratio = (c - m1) / Math.max(1, m2 - m1);
      return 25.5 + ratio * (50.5 - 25.5);
    }
    const ratio = (c - m2) / Math.max(1, top - m2);
    return 50.5 + ratio * (100 - 50.5);
  }

  // ================= FASE 1: HERO CONSOLIDADO + 3 INDICADORES COMPACTOS =================
  function renderHero(l) {
    const av = getAvatar(currentAvatarId);
    const step = l.currentStep || 1;
    const cycle = l.currentCycle || 1;
    const initialCap = Number(l.initialCapital ?? OFFICIAL.initialCapital);
    const target = Number(l.targetCapital ?? OFFICIAL.targetCapital);
    const multiplier = Number(l.targetMultiplier ?? (initialCap > 0 ? (target / initialCap).toFixed(0) : OFFICIAL.targetMultiplier));
    const ladderTitle = l.ladderName || 'EL CAMINO AL MILLÓN';
    const cap = Number(l.currentCapital ?? initialCap);
    const progress = computeRealProgressPct(l);
    const barWidthPct = computeMilestoneBarWidthPct(cap, initialCap, target);
    const milestones = getProgressMilestones(initialCap, target);
    const compoundPct = (cap > initialCap && target > initialCap)
      ? Math.min(100, Math.max(0, (Math.log(cap / initialCap) / Math.log(target / initialCap)) * 100))
      : 0;
    const isCompleted = l.objectiveStatus === 'OBJECTIVE_REACHED' || cap >= target;
    const targetCompactLabel = target >= 1000000 ? `$${(target / 1000000).toFixed(target % 1000000 === 0 ? 0 : 1)}M` : formatArsCompact(target);
    const archivedCount = (l.archivedLadders || []).length;
    const wonStepsCount = (l.stepHistory || []).filter(h => h.status === 'WON' || h.outcome === 'WON').length;

    const confirmedLocal = !l.openBet && selectedProposal && selectedProposal.status === 'CONFIRMED';
    const committed = Number(l.committedStake ?? (l.openBet ? l.openBet.stake : (confirmedLocal ? (selectedProposal.stake || cap) : 0)));
    const profit = Number(l.cumulativeProfit ?? (cap - initialCap));
    const remaining = Math.max(0, target - cap);

    return `
      <section class="climb-hero climb-hero--compact" aria-label="Resumen de ${ladderTitle}">
        <div class="climb-hero-accent-line" aria-hidden="true"></div>
        <div class="climb-hero-body climb-hero-body--compact">
          <div class="climb-hero-top climb-hero-top--compact">
            <div class="climb-player-block climb-player-block--compact">
              <button type="button" class="climb-avatar-trigger climb-avatar-trigger--sm" onclick="window.LadderModule.toggleAvatarSelector()" title="Cambiar Avatar (${av.name})">
                <img src="${av.img}" alt="${av.name}" class="climb-avatar-img">
                <span class="climb-avatar-tag">${av.badge}</span>
              </button>

              <div class="climb-player-info">
                <div class="climb-badges-row">
                  <span class="climb-cycle-pill">● ${l.status === 'ACTIVE' ? 'ACTIVA' : (l.status || 'ACTIVA')} · Ciclo ${cycle}</span>
                  <span class="climb-rank-pill">Meta ${multiplier}x</span>
                  ${isCompleted ? '<span class="climb-complete-pill">✓ Objetivo Alcanzado</span>' : ''}
                  ${archivedCount > 0 ? `<button type="button" class="climb-link-btn climb-link-inline" onclick="window.LadderModule.setTab('historial')">🏆 ${archivedCount} ganada${archivedCount > 1 ? 's' : ''}</button>` : ''}
                </div>
                <h2 class="climb-hero-title climb-hero-title--compact">
                  <span>${ladderTitle}</span>
                  <span class="climb-hero-subtitle-tag">RETO ESCALERA</span>
                </h2>
              </div>
            </div>

            <div class="climb-hero-actions">
              <button type="button" class="climb-btn climb-btn-gold climb-btn-sm" onclick="window.LadderModule.toggleFullLadderModal()">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg>
                <span>Mapa (${targetCompactLabel})</span>
              </button>
              <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.reload()" title="Sincronizar estado persistido">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
                <span>Sincronizar</span>
              </button>
            </div>
          </div>

          <!-- Bloque financiero consolidado: Capital actual + Objetivo + Progreso + Restante -->
          <div class="climb-summit-box climb-summit-box--compact">
            <div class="climb-summit-header">
              <div class="climb-capital-display">
                <span class="climb-capital-now">${formatArs(cap)}</span>
                <span class="climb-capital-goal">de <strong>${formatArs(target)}</strong></span>
              </div>
              <div class="climb-summit-right">
                <span class="climb-remaining-inline">Restante: <strong>${formatArs(remaining)}</strong></span>
                <span class="climb-progress-pct-pill" title="Progreso compuesto por escalones: ${compoundPct.toFixed(1)}%">${progress.toFixed(2)}%</span>
              </div>
            </div>

            <div class="climb-bar-track climb-bar-track--slim" role="progressbar" aria-valuenow="${progress.toFixed(2)}" aria-valuemin="0" aria-valuemax="100" aria-label="Progreso hacia ${formatArs(target)}">
              <div class="climb-bar-fill" style="width:${barWidthPct.toFixed(2)}%;"></div>
              <span class="climb-bar-tick" style="left:25.5%;" aria-hidden="true"></span>
              <span class="climb-bar-tick" style="left:50.5%;" aria-hidden="true"></span>
            </div>

            <div class="climb-bar-markers climb-bar-markers--compact">
              <div class="climb-bar-marker ${cap >= initialCap ? 'reached' : ''}">
                <span class="climb-bar-marker-dot"></span>
                <span>${milestones.labels[0]}</span>
              </div>
              <div class="climb-bar-marker ${cap >= milestones.m1 ? 'reached' : ''}">
                <span class="climb-bar-marker-dot"></span>
                <span>${milestones.labels[1]}</span>
              </div>
              <div class="climb-bar-marker ${cap >= milestones.m2 ? 'reached' : ''}">
                <span class="climb-bar-marker-dot"></span>
                <span>${milestones.labels[2]}</span>
              </div>
              <div class="climb-bar-marker summit ${cap >= target ? 'reached' : ''}">
                <span class="climb-bar-marker-dot"></span>
                <span>${milestones.labels[3]}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 3 Indicadores Compactos sin redundancia -->
        <div class="climb-metrics-band climb-metrics-band--three">
          <div class="climb-metric-cell">
            <span class="climb-metric-lbl">Escalón Actual</span>
            <span class="climb-metric-val gold">Escalón ${step} <span class="climb-metric-sub">· ${wonStepsCount} ganados</span></span>
          </div>
          <div class="climb-metric-cell">
            <span class="climb-metric-lbl">Comprometido Activo</span>
            <span class="climb-metric-val ${committed > 0 ? 'gold' : ''}">${formatArs(committed)}</span>
          </div>
          <div class="climb-metric-cell">
            <span class="climb-metric-lbl">Beneficio Neto Ciclo</span>
            <span class="climb-metric-val ${profit >= 0 ? 'pos' : 'neg'}">${profit >= 0 ? '+' : ''}${formatArs(profit)}</span>
          </div>
        </div>
      </section>
    `;
  }

  // ================= FASE 2: ESCALERA ASCENDENTE COMPACTA =================
  function renderVisualStairs(l) {
    const currentStep = l.currentStep || 1;
    const route = buildProgressionRoute(l);
    const av = getAvatar(currentAvatarId);

    if (activeDetailStep === null) {
      activeDetailStep = currentStep;
    }

    const windowSize = 6;
    const defaultStart = Math.max(0, currentStep - 3);
    const maxStart = Math.max(0, route.length - windowSize);
    const startIdx = Math.min(maxStart, Math.max(0, defaultStart + stairsWindowOffset));
    const visibleSteps = route.slice(startIdx, startIdx + windowSize);
    const canPrev = startIdx > 0;
    const canNext = startIdx + windowSize < route.length;

    const wonBanner = lastWonStepAnim ? `
      <div class="climb-victory-banner">
        <div>
          <div style="font-family:var(--ds-font-display); font-size:14px; font-weight:700; color:#38B987;">
            ✓ ¡Escalón ${lastWonStepAnim} conquistado con éxito!
          </div>
          <div style="font-size:12px; color:var(--ds-muted); margin-top:2px;">
            Capital acumulado actualizado · Avance al <strong style="color:var(--ds-fg);">Escalón ${currentStep}</strong>.
          </div>
        </div>
        <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.dismissWonAnim()">Cerrar</button>
      </div>
    ` : '';

    const stairsHtml = `
      <div class="climb-stairs-stage climb-stairs-stage--compact">
        <div class="climb-stairs-grid climb-stairs-grid--compact">
          ${visibleSteps.map((st, idx) => {
            const isWon = st.state === 'won';
            const isActive = st.state === 'active';
            const isSelected = activeDetailStep === st.step;
            const stateClass = isWon ? 'is-won' : (isActive ? 'is-active' : 'is-future');
            const risePx = idx * 6;

            const badgeHtml = isWon
              ? `<span class="climb-rung-state won">✓ Ganado</span>`
              : (isActive
                ? `<span class="climb-rung-state active"><span class="climb-beacon"></span>Activo</span>`
                : `<span class="climb-rung-state future">${st.isSummit ? '★ Cima' : 'Futuro'}</span>`);

            return `
              <div class="climb-rung-col ${stateClass}">
                ${isActive ? `
                  <div class="climb-player-marker climb-player-marker--sm" title="Escalón activo">
                    <img src="${av.img}" alt="${av.name}">
                    <span>Activo</span>
                  </div>
                ` : ''}
                <button type="button" class="climb-rung climb-rung--compact ${stateClass} ${isSelected ? 'is-selected' : ''}" onclick="window.LadderModule.toggleStepDetail(${st.step})">
                  <div class="climb-rung-head">
                    <span class="climb-rung-num">E${st.step}</span>
                    ${badgeHtml}
                  </div>
                  <div class="climb-rung-cap">${formatArsCompact(st.capital)}</div>
                  <div class="climb-rung-foot">
                    <span>Salida</span>
                    <strong>${formatArsCompact(st.potentialCapital)}</strong>
                  </div>
                </button>
                <div class="climb-rung-riser" style="--rung-rise:${risePx}px;" aria-hidden="true"></div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;

    const selectedStepNum = activeDetailStep || currentStep;
    const selectedNode = route.find(r => r.step === selectedStepNum) || route.find(r => r.step === currentStep) || route[0];
    const detailHtml = renderStepDetailPanel(l, selectedNode);

    return `
      <section class="climb-stairs-panel climb-stairs-panel--compact" aria-label="Escalera visual ascendente">
        <div class="climb-panel-head">
          <div class="climb-panel-title-wrap">
            <h3 class="climb-panel-title">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#D5A64B" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/></svg>
              <span>Escalera Ascendente · E${visibleSteps[0]?.step || 1}–E${visibleSteps[visibleSteps.length - 1]?.step || currentStep}</span>
            </h3>
          </div>

          <div class="climb-stairs-controls">
            <button type="button" class="climb-btn climb-btn-sm" ${!canPrev ? 'disabled' : ''} onclick="window.LadderModule.shiftStairsWindow(-3)">← Ant.</button>
            <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.focusActiveStep()">E${currentStep}</button>
            <button type="button" class="climb-btn climb-btn-sm" ${!canNext ? 'disabled' : ''} onclick="window.LadderModule.shiftStairsWindow(3)">Sig. →</button>
          </div>
        </div>

        ${wonBanner}
        ${stairsHtml}
        ${detailHtml}
      </section>
    `;
  }

  function renderStepDetailPanel(l, node) {
    if (!node) return '';
    const currentStep = l.currentStep || 1;
    const targetOdds = Number((l.referenceOdds || OFFICIAL.targetOdds || 1.20).toFixed(2));

    // CASO 1: ESCALÓN ACTIVO (sin duplicar los KPIs ya mostrados en el Hero)
    if (node.state === 'active') {
      const bet = l.openBet;

      if (l.objectiveStatus === 'OBJECTIVE_REACHED') {
        return `
          <div class="climb-detail-card is-won climb-detail-card--slim">
            <div class="climb-detail-top">
              <div>
                <span class="climb-detail-kicker won">★ Objetivo Alcanzado</span>
                <h4 class="climb-detail-heading">Meta de ${formatArs(l.targetCapital)} conquistada</h4>
                <p class="climb-detail-copy">Nuevas apuestas bloqueadas automáticamente. Capital preservado: <strong>${formatArs(l.currentCapital)}</strong>.</p>
              </div>
            </div>
          </div>
        `;
      }

      if (bet) {
        return `
          <div class="climb-detail-card is-active climb-detail-card--slim">
            <div class="climb-detail-top">
              <div>
                <span class="climb-detail-kicker active">Apuesta Activa · Escalón ${bet.step}</span>
                <h4 class="climb-detail-heading">${bet.match}</h4>
                <p class="climb-detail-copy"><strong style="color:#F3D48B;">${bet.selection}</strong> · ${bet.market}${bet.line ? ' (' + bet.line + ')' : ''} · <strong style="font-family:var(--ds-font-mono); color:#F3D48B;">@${Number(bet.odds).toFixed(2)}</strong> · Retorno potencial <strong style="font-family:var(--ds-font-mono); color:#38B987;">${formatArs(bet.potentialReturn)}</strong></p>
              </div>
              <div class="climb-detail-btn-group">
                <button type="button" class="climb-btn climb-btn-primary climb-btn-sm" onclick="window.LadderModule.requestManualSettleWon('${bet.betId}')">
                  ✓ Marcar Escalón GANADO
                </button>
              </div>
            </div>
          </div>
        `;
      }

      if (selectedProposal) {
        const isConfirmed = selectedProposal.status === 'CONFIRMED';
        const cap = selectedProposal.stake ?? l.currentCapital ?? OFFICIAL.initialCapital;
        const potReturn = selectedProposal.potentialReturn ?? Number((cap * Number(selectedProposal.odds)).toFixed(2));
        return `
          <div class="climb-detail-card ${isConfirmed ? 'is-won' : 'is-active'} climb-detail-card--slim">
            <div class="climb-detail-top">
              <div>
                <span class="climb-detail-kicker ${isConfirmed ? 'won' : 'active'}">
                  ${isConfirmed ? `✓ APROBADA · Escalón ${currentStep}` : `Selección en Revisión · Escalón ${currentStep}`}
                </span>
                <h4 class="climb-detail-heading">${selectedProposal.match}</h4>
                <p class="climb-detail-copy">
                  <strong style="color:#F3D48B;">${selectedProposal.selection}</strong> · ${selectedProposal.market} · <strong style="font-family:var(--ds-font-mono);">@${Number(selectedProposal.odds).toFixed(2)}</strong> · EV <strong style="color:#38B987;">+${selectedProposal.expectedValuePct}%</strong> · Salida <strong style="font-family:var(--ds-font-mono); color:#38B987;">${formatArs(potReturn)}</strong>
                </p>
              </div>
              <div class="climb-detail-btn-group">
                ${isConfirmed ? `<button type="button" class="climb-btn climb-btn-primary climb-btn-sm" onclick="window.LadderModule.openManualBetModalWith('${selectedProposal.snapshotId}')">Abrir / Liquidar</button>` : '<button type="button" class="climb-btn climb-btn-primary climb-btn-sm" onclick="window.LadderModule.confirmSelection()">✓ Aprobar selección</button>'}
                <button type="button" class="climb-btn climb-btn-danger climb-btn-sm" onclick="window.LadderModule.cancelSelection()">✕ Liberar</button>
              </div>
            </div>
          </div>
        `;
      }

      // Barra operativa compacta de 1 línea (evita duplicar Capital Disponible ya visible en el Hero)
      const capAvail = Number(l.currentCapital ?? OFFICIAL.initialCapital);
      const stepTarget = Number((capAvail * targetOdds).toFixed(2));
      const diffNeeded = Number((stepTarget - capAvail).toFixed(2));

      return `
        <div class="climb-op-strip">
          <div class="climb-op-strip-info">
            <span class="climb-detail-kicker active" style="margin:0;">Escalón ${currentStep} Listo</span>
            <span class="climb-op-strip-text">
              Meta nivel (@${targetOdds.toFixed(2)}): <strong style="font-family:var(--ds-font-mono); color:#F3D48B;">${formatArs(stepTarget)}</strong>
              <span style="color:#38B987; font-family:var(--ds-font-mono);">(+${formatArsCompact(diffNeeded)})</span>
              <span class="climb-op-strip-rule">· Rango ${(l.minOdds || OFFICIAL.minOdds).toFixed(2)}–${(l.maxOdds || OFFICIAL.maxOdds).toFixed(2)}</span>
            </span>
          </div>
          <div class="climb-detail-btn-group">
            <button type="button" class="climb-btn climb-btn-gold climb-btn-sm" onclick="window.LadderModule.openManualBetModal()">+ Cargar Pick en Vivo</button>
            <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.openDirectSettleModal(${currentStep})">Liquidar Manual</button>
          </div>
        </div>
      `;
    }

    // CASO 2: ESCALÓN CONQUISTADO (HISTÓRICO REAL — inspección compacta + evidencia)
    if (node.state === 'won') {
      const h = node.histItem;
      const capBefore = h ? (h.capBefore ?? h.stake ?? node.capital) : node.capital;
      const capAfter = h ? (h.capAfter ?? h.returnCapital ?? node.potentialCapital) : node.potentialCapital;
      const profit = h ? (h.profitDelta ?? (capAfter - capBefore)) : node.potentialProfit;
      const evImg = h && h.evidenceImage ? h.evidenceImage : null;
      const safeBetId = h && h.betId ? String(h.betId).replace(/'/g, "\\'") : '';
      const safeLadderId = (l && l.ladderId) ? String(l.ladderId).replace(/'/g, "\\'") : '';

      return `
        <div class="climb-detail-card is-won climb-detail-card--slim">
          <div class="climb-detail-top">
            <div>
              <span class="climb-detail-kicker won">✓ Escalón ${node.step} · Conquistado</span>
              <h4 class="climb-detail-heading">${h ? h.match : 'Escalón completado'}</h4>
              <p class="climb-detail-copy">
                ${h ? `<strong style="color:#38B987;">${h.selection}</strong> · ${h.market || ''} @<strong>${Number(h.odds || node.targetOdds).toFixed(2)}</strong> · ` : ''}
                ${formatArs(capBefore)} → <strong style="color:#38B987;">${formatArs(capAfter)}</strong> (+${formatArs(profit)})
                ${h && h.settledAtUtc ? ' · ' + formatKickoffArt(h.settledAtUtc) : ''}
              </p>
            </div>
            <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.focusActiveStep()">Volver a E${currentStep}</button>
          </div>
          ${h ? `
            <div class="climb-ev-strip">
              ${evImg
                ? `<img src="${evImg}" alt="Comprobante Escalón ${node.step}" class="climb-ev-thumb" onclick="window.LadderModule.openEvidenceLightbox('${node.step}', '${safeBetId}', '${safeLadderId}')" title="Ver comprobante completo">
                   <button type="button" class="climb-ev-btn" onclick="window.LadderModule.openEvidenceLightbox('${node.step}', '${safeBetId}', '${safeLadderId}')">📎 Ver comprobante</button>
                   <button type="button" class="climb-ev-btn is-upload" onclick="window.LadderModule.triggerStepEvidenceUpload(${node.step}, '${safeBetId}', '${safeLadderId}')">Cambiar foto</button>`
                : `<button type="button" class="climb-ev-btn is-upload" onclick="window.LadderModule.triggerStepEvidenceUpload(${node.step}, '${safeBetId}', '${safeLadderId}')">📎 Subir evidencia del cupón</button>`
              }
            </div>
          ` : ''}
        </div>
      `;
    }

    // CASO 3: ESCALÓN FUTURO (inspección discreta)
    const targetDisplay = formatArs(l.targetCapital || OFFICIAL.targetCapital);
    return `
      <div class="climb-detail-card is-future climb-detail-card--slim">
        <div class="climb-detail-top">
          <div>
            <span class="climb-detail-kicker future">Escalón ${node.step} · Proyección Futura</span>
            <h4 class="climb-detail-heading">${node.isSummit ? `Cima del Desafío — ${targetDisplay}` : `Nivel ${node.step} proyectado (@${Number(node.targetOdds).toFixed(2)})`}</h4>
            <p class="climb-detail-copy">
              Entrada prevista: <strong>${formatArs(node.capital)}</strong> → Salida: <strong style="color:#F3D48B;">${formatArs(node.potentialCapital)}</strong> (<span style="color:#38B987;">+${formatArs(node.potentialProfit)}</span>)
            </p>
          </div>
          <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.focusActiveStep()">Volver a E${currentStep}</button>
        </div>
      </div>
    `;
  }

  // ================= FASE 4A: RANGOS Y RECOMPENSAS REALES =================
  function renderRanksPanel(l) {
    const step = l.currentStep || 1;
    const cap = Number(l.currentCapital ?? OFFICIAL.initialCapital);
    const target = Number(l.targetCapital ?? OFFICIAL.targetCapital);
    const isCompleted = l.objectiveStatus === 'OBJECTIVE_REACHED' || cap >= target;

    return `
      <section class="climb-ranks-panel" aria-label="Rangos y recompensas del Reto Escalera">
        <div class="climb-ranks-head">
          <div class="climb-panel-title" style="font-size:13.5px;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#D5A64B" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/></svg>
            <span>Rangos y Recompensas — Hitos de Progresión</span>
          </div>
          <span style="font-size:11.5px; color:var(--ds-muted);">Desbloqueo automático según escalón oficial alcanzado</span>
        </div>
        <div class="climb-ranks-grid">
          ${getRankTiers(target).map(t => {
            const isCurrent = !isCompleted && step >= t.minStep && step <= t.maxStep;
            const isUnlocked = isCompleted || step > t.maxStep;
            const cls = isCurrent ? 'current' : (isUnlocked ? 'unlocked' : 'locked');
            const statusText = isCurrent ? '★ Rango actual' : (isUnlocked ? '✓ Desbloqueado' : 'Pendiente');
            return `
              <div class="climb-rank-node ${cls}">
                <span class="climb-rank-step">${t.stepLabel}</span>
                <span class="climb-rank-name">${t.name}</span>
                <span class="climb-rank-desc">${t.title} · ${t.desc}</span>
                <span class="climb-rank-status ${cls}">${statusText}</span>
              </div>
            `;
          }).join('')}
        </div>
      </section>
    `;
  }

  function renderPrincipal(l) {
    let noticeHtml = '';
    if (uiNotice) {
      noticeHtml = `
        <div class="climb-notice ${uiNotice.type === 'ok' ? 'ok' : 'err'}">
          <span>${uiNotice.text}</span>
          <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.dismissNotice()">✕</button>
        </div>
      `;
    }

    return noticeHtml + renderVisualStairs(l) + renderOportunidades(l);
  }

  // Cruza datos reales del Daily Board ya cargados en memoria (sin inventar datos)
  function findRelatedDailyPick(opp) {
    try {
      const picks = (global.EMBEDDED_PICKS_DATA && Array.isArray(global.EMBEDDED_PICKS_DATA.top_picks))
        ? global.EMBEDDED_PICKS_DATA.top_picks
        : [];
      if (!opp || picks.length === 0) return null;
      const mNorm = String(opp.match || '').toLowerCase();
      const sNorm = String(opp.selection || '').toLowerCase();
      return picks.find(p => {
        if (!p || !p.match) return false;
        const sameMatch = String(p.match).toLowerCase() === mNorm;
        if (!sameMatch) return false;
        const pPlayer = String(p.player || '').toLowerCase().split('(')[0].trim();
        const pTeam = String(p.team || '').toLowerCase();
        return (pPlayer && sNorm.includes(pPlayer)) || (pTeam && sNorm.includes(pTeam));
      }) || null;
    } catch {
      return null;
    }
  }

  function resolveOpportunityState(item, l) {
    const isOpenBet = Boolean(l.openBet && (
      (l.openBet.snapshotId && l.openBet.snapshotId === item.snapshotId) ||
      (l.openBet.opportunityKey && l.openBet.opportunityKey === item.opportunityKey)
    ));
    const isConfirmedSel = Boolean(selectedProposal && selectedProposal.status === 'CONFIRMED' && selectedProposal.snapshotId === item.snapshotId);
    const isPendingSel = Boolean(selectedProposal && selectedProposal.status !== 'CONFIRMED' && selectedProposal.snapshotId === item.snapshotId);

    if (isOpenBet || isConfirmedSel) {
      return { code: 'APROBADA', label: 'APROBADA', cls: 'is-approved', detail: isOpenBet ? 'Apuesta activa en el escalón vigente' : 'Aprobada y confirmada manualmente para el escalón' };
    }
    if (item._sourceState === 'REJECTED') {
      return { code: 'RECHAZADA', label: 'RECHAZADA', cls: 'is-rejected', detail: (item.reasons && item.reasons.length) ? item.reasons.join(' · ') : 'Descartada por criterios del motor o Risk Manager' };
    }
    if (item._sourceState === 'INVESTIGATING' || isPendingSel) {
      return { code: 'EN INVESTIGACIÓN', label: 'EN INVESTIGACIÓN', cls: 'is-investigating', detail: isPendingSel ? 'Seleccionada para revisión — pendiente de confirmación final' : 'Esperando confirmación oficial de alineación (T-60)' };
    }
    if (item._sourceState === 'DETECTED') {
      return { code: 'DETECTADA', label: 'DETECTADA', cls: 'is-detected', detail: 'Detectada por el motor — pendiente de evaluación completa' };
    }
    return { code: 'ELEGIBLE', label: 'ELEGIBLE', cls: 'is-eligible', detail: 'Cumple reglas del motor, Elena y Risk Manager — pendiente de aprobación manual' };
  }

  function renderParlayBuilderPanel(l) {
    const legs = (parlayBuilder && Array.isArray(parlayBuilder.legs)) ? parlayBuilder.legs : [];
    if (legs.length === 0) return '';

    const currentCap = Number(l.currentCapital ?? OFFICIAL.initialCapital);
    const currentStep = l.currentStep || 1;
    const prodOdds = computeParlayProductOdds(legs);
    const rawFinal = parlayBuilder.customOddsEdited ? parlayBuilder.finalOdds : String(prodOdds.toFixed(2));
    const effOdds = Number(String(rawFinal).replace(',', '.'));
    const validOdds = Number.isFinite(effOdds) && effOdds >= 1.01;
    const potReturn = validOdds ? Number((currentCap * effOdds).toFixed(2)) : null;
    const potProfit = validOdds ? Number((potReturn - currentCap).toFixed(2)) : null;
    const hasOpenBet = Boolean(l.openBet && l.openBet.legacyStatus !== 'LEGACY_OUT_OF_RULES');

    return `
      <div id="climbParlayBuilder" class="climb-parlay-builder" role="region" aria-label="Armador de Combinada Reto Escalera">
        <div class="climb-parlay-head">
          <div>
            <div class="climb-parlay-kicker">Armador de Combinada · Escalón ${currentStep}</div>
            <div class="climb-parlay-title">${legs.length} ${legs.length === 1 ? 'selección agregada' : 'selecciones combinadas'}</div>
          </div>
          <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.clearParlayBuilder()">Limpiar</button>
        </div>

        <div class="climb-parlay-legs">
          ${legs.map((leg, i) => `
            <div class="climb-parlay-leg">
              <span class="climb-parlay-leg-idx">${i + 1}</span>
              <div class="climb-parlay-leg-info">
                <strong>${leg.selection}</strong>
                <span>${leg.match} · ${leg.market}${leg.line ? ' (' + leg.line + ')' : ''}</span>
              </div>
              <span class="climb-parlay-leg-odds">@${Number(leg.odds || 0).toFixed(2)}</span>
              <button type="button" class="climb-parlay-leg-rm" aria-label="Quitar ${leg.selection}" onclick="window.LadderModule.toggleParlayLeg('${leg.snapshotId}')">&times;</button>
            </div>
          `).join('')}
        </div>

        <div class="climb-parlay-calc">
          <div class="climb-parlay-odds-field">
            <label class="climb-field-label" for="parlayFinalOddsInput">Cuota final real * (ref. @${prodOdds.toFixed(2)})</label>
            <input
              type="text"
              inputmode="decimal"
              id="parlayFinalOddsInput"
              class="climb-input climb-parlay-odds-input"
              placeholder="${prodOdds.toFixed(2)}"
              value="${rawFinal}"
              oninput="window.LadderModule.updateParlayFinalOdds(this.value)"
            >
          </div>

          <div class="climb-parlay-preview-grid">
            <div class="climb-parlay-preview-item">
              <span>Stake E${currentStep} (100%)</span>
              <strong>${formatArs(currentCap)}</strong>
            </div>
            <div class="climb-parlay-preview-item">
              <span>Retorno Potencial</span>
              <strong id="parlayReturnPreview" style="color:#38B987;">${potReturn != null ? formatArs(potReturn) : 'Ingresá cuota'}</strong>
            </div>
            <div class="climb-parlay-preview-item">
              <span>Ganancia Estimada</span>
              <strong id="parlayProfitPreview" style="color:#F3D48B;">${potProfit != null ? '+' + formatArs(potProfit) : '—'}</strong>
            </div>
          </div>
        </div>

        <div class="climb-parlay-footer">
          <span class="climb-parlay-hint">
            ${legs.length < 2
              ? 'Sumá al menos 1 pick más para armar combinada (o podés abrir igual editando la cuota final).'
              : (hasOpenBet ? 'Ya tenés una apuesta activa en este escalón.' : 'Ingresá la cuota final exacta de tu casa de apuestas antes de abrir o liquidar.')}
          </span>
          <div class="climb-detail-btn-group">
            <button type="button" class="climb-btn climb-btn-gold climb-btn-sm" ${hasOpenBet ? 'disabled' : ''} onclick="window.LadderModule.submitParlayBet(false)">
              Abrir Combinada (E${currentStep})
            </button>
            <button type="button" class="climb-btn climb-btn-primary climb-btn-sm" ${hasOpenBet ? 'disabled' : ''} onclick="window.LadderModule.submitParlayBet(true)">
              ✓ Combinada GANADA Directo
            </button>
          </div>
        </div>
      </div>
    `;
  }

  // ================= FASE 3: OPORTUNIDADES PARA EL PRÓXIMO ESCALÓN (EN PANTALLA PRINCIPAL) =================
  function renderOportunidades(l) {
    const minO = l.minOdds || OFFICIAL.minOdds;
    const maxO = l.maxOdds || OFFICIAL.maxOdds;
    const minEv = l.minEvPct || OFFICIAL.minEvPct;
    const currentCap = Number(l.currentCapital ?? OFFICIAL.initialCapital);
    const currentStep = l.currentStep || 1;
    const cov = l.searchCoverageByMarket || {};

    const nowOppsMs = Date.now();
    const isUpcoming = item => !item.kickoffUtc || new Date(item.kickoffUtc).getTime() > nowOppsMs;
    const rawOpps = (l.eligibleOpportunities && l.eligibleOpportunities.length > 0)
      ? l.eligibleOpportunities
      : (l.opportunities || []);

    // Mantener el orden exacto de calidad del motor existente (rank / compositeScore), sin inventar rankings nuevos
    const eligible = rawOpps
      .filter(e => isUpcoming(e) &&
        Number.isFinite(Number(e.odds)) && Number(e.odds) >= minO && Number(e.odds) <= maxO &&
        (e.expectedValuePct == null || Number(e.expectedValuePct) >= (minEv > 3 ? 0.5 : minEv))
      )
      .slice()
      .sort((a, b) => {
        if (a.rank != null && b.rank != null) return Number(a.rank) - Number(b.rank);
        return Number(b.compositeScore ?? b.safetyScore ?? 0) - Number(a.compositeScore ?? a.safetyScore ?? 0);
      })
      .map(e => ({ ...e, _sourceState: 'ELIGIBLE' }));

    const investigating = (l.pendingLineupOpportunities || [])
      .filter(e => isUpcoming(e) && Number.isFinite(Number(e.odds)) && Number(e.odds) >= minO && Number(e.odds) <= maxO)
      .map(e => ({ ...e, _sourceState: 'INVESTIGATING' }));

    const rejected = (l.evaluatedOpportunities || [])
      .filter(e => e && e.enteredLadder === false)
      .slice(-8)
      .reverse()
      .map((e, idx) => ({
        snapshotId: e.snapshotId || `rej_${idx}`,
        opportunityKey: e.opportunityKey || `rej_key_${idx}`,
        match: e.match || 'Evento evaluado',
        competition: e.competition || 'Evaluación previa',
        market: e.market || 'Mercado',
        selection: e.selection || '—',
        odds: e.odds,
        expectedValuePct: e.evPct ?? null,
        elenaDecision: 'RECHAZADO',
        riskManagerDecision: 'DESCARTE_REGLAS',
        reasons: e.reasons || [],
        _sourceState: 'REJECTED'
      }));

    const coverageAnalyzed = Object.values(cov).reduce((sum, info) => sum + Number(info?.opportunitiesAnalyzed || 0), 0);
    const detectedCount = Math.max(eligible.length + investigating.length + rejected.length, coverageAnalyzed);
    const researchStatusText = eligible.length > 0
      ? (investigating.length > 0 ? 'Investigación activa · T-60 en curso' : 'Evaluación completa · Listas para revisión')
      : (investigating.length > 0 ? 'Esperando alineaciones T-60' : 'Sin candidatos vigentes en ventana');

    const allCombined = [...eligible, ...investigating, ...rejected];
    const visibleRows = allCombined.filter(item => {
      if (oppFilter === 'eligible') return item._sourceState === 'ELIGIBLE';
      if (oppFilter === 'investigating') return item._sourceState === 'INVESTIGATING';
      if (oppFilter === 'rejected') return item._sourceState === 'REJECTED';
      return item._sourceState !== 'REJECTED'; // Por defecto "Todas activas" muestra elegibles + en investigación; Rechazadas en su filtro dedicado
    });

    const filterBtns = [
      ['all', `Activas (${eligible.length + investigating.length})`],
      ['eligible', `Elegibles (${eligible.length})`],
      ...(investigating.length > 0 ? [['investigating', `En investigación (${investigating.length})`]] : []),
      ...(rejected.length > 0 ? [['rejected', `Rechazadas (${rejected.length})`]] : [])
    ];

    const listHtml = visibleRows.length === 0
      ? `
        <div class="climb-detail-card is-future climb-detail-card--slim">
          <span class="climb-detail-kicker future">Esperando Oportunidad Válida</span>
          <h4 class="climb-detail-heading">Sin candidatos en este filtro</h4>
          <p class="climb-detail-copy">
            Reglas vigentes: cuota <strong>${minO.toFixed(2)}–${maxO.toFixed(2)}</strong>, Elena APROBADO y sin veto de Risk Manager. Podés cargar un pick en vivo desde el botón superior.
          </p>
        </div>
      `
      : `
        <div class="climb-opps-grid" role="list">
          ${visibleRows.map((e, idx) => {
            const st = resolveOpportunityState(e, l);
            const isApproved = st.code === 'APROBADA';
            const isInvestigating = st.code === 'EN INVESTIGACIÓN';
            const isRejected = st.code === 'RECHAZADA';
            const isPendingSel = Boolean(selectedProposal && selectedProposal.status !== 'CONFIRMED' && selectedProposal.snapshotId === e.snapshotId);
            const oddsNum = Number(e.odds);
            const potReturn = Number.isFinite(oddsNum) ? Number((currentCap * oddsNum).toFixed(2)) : null;
            const breakevenPct = (Number.isFinite(oddsNum) && oddsNum > 1) ? ((1 / oddsNum) * 100).toFixed(1) : null;
            const scoreVal = Number.isFinite(Number(e.safetyScore))
              ? Math.round(Number(e.safetyScore))
              : (e.modelProbability ? Math.min(99, Math.round(Number(e.modelProbability) * 100)) : null);
            const probPct = e.modelProbability ? (Number(e.modelProbability) * 100).toFixed(1) + '%' : (scoreVal ? scoreVal + '%' : 'N/D');
            const relatedDaily = findRelatedDailyPick(e);
            const agentReports = relatedDaily && relatedDaily.agent_reports ? relatedDaily.agent_reports : null;
            const marketCov = cov[e.market] || null;
            const isPlayerMarket = ['Remates totales', 'Entradas (Tackles)', 'Faltas cometidas', 'Faltas ganadas', 'Remates al arco'].includes(e.market);

            const risksList = [];
            if (isRejected && Array.isArray(e.reasons) && e.reasons.length) {
              e.reasons.forEach(r => risksList.push(r));
            } else {
              if (isPlayerMarket) {
                risksList.push('Mercado de jugador: validar titularidad oficial T-60 antes de comprometer capital.');
              } else {
                risksList.push('Mercado colectivo de equipo: inmune a rotaciones individuales; sujeto a guion de partido.');
              }
              if (e.kickoffUtc) {
                risksList.push(`Ventana de ejecución previa al inicio (${formatKickoffArt(e.kickoffUtc)}).`);
              }
              risksList.push('Una apuesta abierta a la vez; aprobación manual obligatoria (sin ejecución automática).');
            }

            const elenaStatus = e.elenaDecision || e.elenaVerdict || 'PENDIENTE';
            const rmStatus = e.riskManagerDecision || 'PENDIENTE';
            const inParlay = Boolean(parlayBuilder && Array.isArray(parlayBuilder.legs) && parlayBuilder.legs.some(leg => leg.snapshotId === e.snapshotId));

            return `
              <article class="climb-opp-item ${st.cls} ${e.isTopRecommended && !isRejected ? 'is-top' : ''} ${inParlay ? 'is-in-parlay' : ''}" role="listitem">
                <div class="climb-opp-item-shell">
                <details class="climb-opp-details">
                  <summary class="climb-opp-summary">
                    <span class="climb-opp-summary-main">
                      <span class="climb-opp-row-top">
                        <span class="climb-status-badge ${st.cls}">${st.label}</span>
                        ${inParlay ? '<span class="climb-parlay-tag">✓ En combinada</span>' : ''}
                        ${e.rank && !isRejected ? `<span class="climb-rank-mini">#${e.rank}</span>` : ''}
                        <span class="climb-opp-comp">${e.competition || 'Competición'}</span>
                        ${e.kickoffUtc ? `<span class="climb-opp-time">· ${formatKickoffArt(e.kickoffUtc)}</span>` : ''}
                      </span>
                      <span class="climb-opp-title-line">${e.match || '—'}</span>
                      <span class="climb-opp-sel-line">
                        <strong>${e.selection || '—'}</strong>
                        <span class="climb-opp-mkt">· ${e.market || ''}${e.line ? ' (' + e.line + ')' : ''}</span>
                      </span>
                    </span>

                    <span class="climb-opp-summary-kpis">
                      <span class="climb-opp-kpi">
                        <span class="climb-opp-kpi-lbl">Cuota</span>
                        <strong class="climb-opp-kpi-val gold">${Number.isFinite(oddsNum) ? '@' + oddsNum.toFixed(2) : '—'}</strong>
                      </span>
                      <span class="climb-opp-kpi">
                        <span class="climb-opp-kpi-lbl">EV</span>
                        <strong class="climb-opp-kpi-val green">${e.expectedValuePct != null ? '+' + Number(e.expectedValuePct).toFixed(1) + '%' : 'N/D'}</strong>
                      </span>
                      <span class="climb-opp-kpi">
                        <span class="climb-opp-kpi-lbl">Score</span>
                        <strong class="climb-opp-kpi-val">${scoreVal != null ? scoreVal + '/100' : probPct}</strong>
                      </span>
                      <span class="climb-opp-expand-hint">Ver análisis</span>
                    </span>
                  </summary>

                  <div class="climb-opp-expanded">
                    <div class="climb-opp-detail-grid">
                      <div class="climb-opp-detail-block">
                        <span class="climb-opp-detail-lbl">Análisis Estadístico</span>
                        <p class="climb-opp-detail-text">${e.rationale || (relatedDaily && relatedDaily.rationale) || 'Sin detalle estadístico adicional en snapshot.'}</p>
                        <div class="climb-opp-mini-chips">
                          <span>Prob. modelo: <strong>${probPct}</strong></span>
                          ${breakevenPct ? `<span>Breakeven: <strong>${breakevenPct}%</strong></span>` : ''}
                          ${e.bookmaker ? `<span>Casa: <strong>${e.bookmaker}</strong></span>` : ''}
                          ${potReturn ? `<span>Salida E${currentStep}: <strong style="color:#38B987;">${formatArs(potReturn)}</strong></span>` : ''}
                        </div>
                      </div>

                      <div class="climb-opp-detail-block">
                        <span class="climb-opp-detail-lbl">Rendimiento & Contexto Táctico</span>
                        <p class="climb-opp-detail-text">
                          ${agentReports?.teamAnalyst?.tacticalSummary ? `<strong>Equipos:</strong> ${agentReports.teamAnalyst.tacticalSummary}<br>` : ''}
                          ${agentReports?.matchContext?.contextSummary ? `<strong>Contexto:</strong> ${agentReports.matchContext.contextSummary}` : `<strong>Mercado (${e.market || '—'}):</strong> ${marketCov ? `${marketCov.eligibleCount} elegibles sobre ${marketCov.opportunitiesAnalyzed} analizadas en cobertura.` : 'Partido verificado en ventana prepartido oficial.'}`}
                        </p>
                      </div>

                      <div class="climb-opp-detail-block">
                        <span class="climb-opp-detail-lbl">Argumentos de los Agentes</span>
                        ${agentReports ? `
                          <ul class="climb-opp-agent-list">
                            ${agentReports.playerAnalyst?.summary ? `<li><strong>Sofía:</strong> ${agentReports.playerAnalyst.summary}</li>` : ''}
                            ${agentReports.oddsAnalyst?.marketAnalysis ? `<li><strong>Renata:</strong> ${agentReports.oddsAnalyst.marketAnalysis}</li>` : ''}
                            ${agentReports.matchIntel?.summary ? `<li><strong>Lucía:</strong> ${agentReports.matchIntel.summary}</li>` : ''}
                          </ul>
                        ` : `
                          <ul class="climb-opp-agent-list">
                            <li><strong>Motor Calibrado:</strong> Score compuesto ${e.compositeScore ?? 'N/D'} (orden oficial del motor).</li>
                            <li><strong>Evaluación Elena:</strong> ${elenaStatus} · <strong>Risk Manager:</strong> ${rmStatus}.</li>
                          </ul>
                        `}
                      </div>

                      <div class="climb-opp-detail-block">
                        <span class="climb-opp-detail-lbl">Riesgos & Decisión Final</span>
                        <ul class="climb-opp-risk-list">
                          ${risksList.map(rk => `<li>${rk}</li>`).join('')}
                        </ul>
                        <div class="climb-opp-verdict-bar">
                          <span>Elena: <strong style="color:${elenaStatus === 'APROBADO' ? '#38B987' : '#F2A3A3'};">${elenaStatus}</strong></span>
                          <span>Risk Manager: <strong style="color:${rmStatus === 'APROBADO' ? '#38B987' : '#F2A3A3'};">${rmStatus}</strong></span>
                          <span>Decisión: <strong class="climb-verdict-tag ${st.cls}">${st.label}</strong></span>
                        </div>
                      </div>
                    </div>

                    <div class="climb-opp-detail-footer">
                      <span class="climb-opp-footer-note">${st.detail}</span>
                      <div class="climb-detail-btn-group">
                        ${isRejected ? '' : (isInvestigating && !isPendingSel ? `
                          <button type="button" class="climb-btn climb-btn-sm" disabled title="Esperando alineación oficial T-60">Gated T-60</button>
                        ` : (isApproved ? `
                          <button type="button" class="climb-btn climb-btn-gold climb-btn-sm" onclick="window.LadderModule.openManualBetModalWith('${e.snapshotId}')">Abrir / Liquidar en Escalón ${currentStep}</button>
                          <button type="button" class="climb-btn climb-btn-danger climb-btn-sm" onclick="window.LadderModule.cancelSelection()">✕ Liberar</button>
                        ` : (isPendingSel ? `
                          <button type="button" class="climb-btn climb-btn-primary climb-btn-sm" onclick="window.LadderModule.confirmSelection()">✓ Aprobar para Escalón ${currentStep}</button>
                          <button type="button" class="climb-btn climb-btn-danger climb-btn-sm" onclick="window.LadderModule.cancelSelection()">✕ Rechazar</button>
                        ` : `
                          <button type="button" class="climb-btn ${inParlay ? 'climb-btn-gold' : ''} climb-btn-sm" onclick="window.LadderModule.toggleParlayLeg('${e.snapshotId}')">${inParlay ? '✓ Quitar de Combinada' : '+ Sumar a Combinada'}</button>
                          <button type="button" class="climb-btn climb-btn-primary climb-btn-sm" onclick="window.LadderModule.selectOpportunity('${e.snapshotId}')">Elegir Simple (E${currentStep})</button>
                          <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.openManualBetModalWith('${e.snapshotId}')">Cargar en Vivo</button>
                        `)))}
                      </div>
                    </div>
                  </div>
                </details>
                ${!isRejected && !(isInvestigating && !isPendingSel) ? `
                  <div class="climb-opp-parlay-rail">
                    <button
                      type="button"
                      class="climb-parlay-toggle-btn ${inParlay ? 'is-added' : ''}"
                      aria-pressed="${inParlay ? 'true' : 'false'}"
                      title="${inParlay ? 'Quitar de la combinada' : 'Sumar este pick a la combinada del escalón'}"
                      onclick="window.LadderModule.toggleParlayLeg('${e.snapshotId}')"
                    >${inParlay ? '✓ En comb.' : '+ Combinada'}</button>
                  </div>
                ` : ''}
                </div>
              </article>
            `;
          }).join('')}
        </div>
      `;

    return `
      <section id="climbOpportunitiesSection" class="climb-opps-section" aria-labelledby="climbOppsHeading">
        <div class="climb-opps-head">
          <div class="climb-opps-title-block">
            <h3 id="climbOppsHeading" class="climb-opps-title">OPORTUNIDADES PARA EL PRÓXIMO ESCALÓN</h3>
            <div class="climb-opps-meta">
              <span class="climb-opps-stat">Detectadas: <strong>${detectedCount}</strong></span>
              <span class="climb-opps-stat">Elegibles: <strong style="color:#38B987;">${eligible.length}</strong></span>
              <span class="climb-opps-research-pill">${researchStatusText}</span>
            </div>
          </div>

          <div class="climb-opps-controls">
            <div class="climb-filter-pills" role="group" aria-label="Filtrar oportunidades por estado">
              ${filterBtns.map(([id, label]) => `
                <button type="button" class="climb-filter-pill ${oppFilter === id ? 'active' : ''}" onclick="window.LadderModule.setOppFilter('${id}')">${label}</button>
              `).join('')}
            </div>
          </div>
        </div>

        <div class="climb-state-legend" aria-label="Leyenda de estados del análisis">
          <span class="climb-status-badge is-detected">DETECTADA</span>
          <span class="climb-status-badge is-investigating">EN INVESTIGACIÓN</span>
          <span class="climb-status-badge is-eligible">ELEGIBLE</span>
          <span class="climb-status-badge is-approved">APROBADA</span>
          <span class="climb-status-badge is-rejected">RECHAZADA</span>
          <span class="climb-legend-note">Desplegá cualquier tarjeta o sumá 2+ picks con <strong>+ Combinada</strong> y cargá tu cuota final.</span>
        </div>

        ${renderParlayBuilderPanel(l)}
        ${listHtml}
      </section>
    `;
  }

  // ================= FASE 4B: HISTORIAL DE AVENTURA (ACTIVO + ESCALERAS FINALIZADAS) =================
  function renderArchivedLadderCard(arch) {
    const isExpanded = expandedArchivedIds[arch.ladderId] !== false; // Abierto por defecto para inspección inmediata
    const steps = (arch.stepHistory || []).slice().reverse();
    const closedStr = arch.closedAtUtc ? formatKickoffArt(arch.closedAtUtc) : '—';
    const createdStr = arch.createdAtUtc ? formatKickoffArt(arch.createdAtUtc) : '—';
    const econ = Number(arch.economicResult ?? arch.cumulativeProfit ?? (Number(arch.finalCapital || 0) - Number(arch.initialCapital || 0)));

    return `
      <section class="climb-detail-card is-won" style="margin-top:14px; border-color:rgba(56,185,135,0.42);">
        <div class="climb-detail-top" style="align-items:flex-start;">
          <div>
            <div style="display:flex; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:6px;">
              <span class="climb-complete-pill">✓ ${arch.displayStatus || 'GANADA'} (${arch.status || 'WON'})</span>
              <span class="climb-cycle-pill">Ciclo ${arch.cycleNumber || 1}</span>
              <span class="climb-rank-pill" title="Escalera archivada y bloqueada para nuevas operaciones">🔒 Archivada · Solo Lectura</span>
            </div>
            <h4 class="climb-detail-heading" style="margin-bottom:4px;">${arch.name || 'RETO ESCALERA — CICLO ANTERIOR'}</h4>
            <p class="climb-detail-copy" style="margin:0;">
              ID: <code style="font-family:var(--ds-font-mono); font-size:11px; color:var(--ds-fg);">${arch.ladderId}</code> · Inicio: ${createdStr} · Cierre: <strong style="color:var(--ds-fg);">${closedStr}</strong>
            </p>
            ${arch.closureReason ? `<p class="climb-detail-copy" style="margin:4px 0 0; font-size:12px; color:#38B987;">${arch.closureReason}</p>` : ''}
          </div>
          <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.toggleArchivedLadder('${arch.ladderId}')">
            ${isExpanded ? 'Ocultar escalones ▲' : `Ver ${steps.length} escalones ▼`}
          </button>
        </div>

        <div class="climb-detail-stats-grid" style="margin-top:12px;">
          <div class="climb-detail-stat">
            <span class="climb-detail-stat-lbl">Capital Inicial → Final</span>
            <span class="climb-detail-stat-val green">${formatArs(arch.initialCapital)} → ${formatArs(arch.finalCapital)}</span>
          </div>
          <div class="climb-detail-stat">
            <span class="climb-detail-stat-lbl">Resultado Económico</span>
            <span class="climb-detail-stat-val green">${econ >= 0 ? '+' : ''}${formatArs(econ)}</span>
          </div>
          <div class="climb-detail-stat">
            <span class="climb-detail-stat-lbl">Multiplicador · ROI</span>
            <span class="climb-detail-stat-val gold">${Number(arch.multiplierAchieved || 0).toFixed(2)}x · +${Number(arch.roiPct || 0).toLocaleString('es-AR', { maximumFractionDigits: 2 })}%</span>
          </div>
          <div class="climb-detail-stat">
            <span class="climb-detail-stat-lbl">Escalones · Efectividad</span>
            <span class="climb-detail-stat-val">${arch.stepsWon || steps.length}/${arch.stepsCompleted || steps.length} (${arch.hitRatePct ?? 100}% · @${Number(arch.avgOdds || 0).toFixed(2)} prom.)</span>
          </div>
        </div>

        ${isExpanded ? `
          <div style="margin-top:14px; padding-top:12px; border-top:1px solid var(--ds-border-subtle);">
            <div style="font-size:11.5px; color:var(--ds-muted); margin-bottom:8px;">
              Registro inmutable preservado de los <strong style="color:var(--ds-fg);">${steps.length} escalones</strong> de esta escalera finalizada:
            </div>
            <div class="climb-history-list">
              ${steps.map(h => {
                const st = String(h.status || h.outcome || 'WON').toUpperCase();
                const isWon = st === 'WON';
                const capBefore = Number(h.capBefore ?? h.stake ?? 0);
                const capAfter = Number(h.capAfter ?? h.returnCapital ?? 0);
                const delta = Number(h.profitDelta ?? (capAfter - capBefore));
                const settleDateStr = h.settledAtUtc ? formatKickoffArt(h.settledAtUtc) : '—';
                return `
                  <article class="climb-hist-row">
                    <div class="climb-hist-level">
                      <span class="climb-hist-step-num">Escalón ${h.step}</span>
                      <span class="climb-hist-cycle">Ciclo ${h.cycle || arch.cycleNumber || 1}</span>
                    </div>
                    <div style="min-width:0;">
                      <div style="font-family:var(--ds-font-display); font-size:13px; font-weight:700; color:var(--ds-fg);">${h.match || '—'}</div>
                      <div style="font-size:12px; color:var(--ds-muted); margin-top:2px;">
                        <strong style="color:var(--ds-fg);">${h.selection || '—'}</strong>${h.market ? ' · ' + h.market : ''}${h.line ? ' (' + h.line + ')' : ''}
                      </div>
                      <div style="font-family:var(--ds-font-mono); font-size:10.5px; color:var(--ds-muted); margin-top:3px;">${settleDateStr} · ${h.settlementType || 'OFICIAL'}</div>
                    </div>
                    <div class="climb-hist-cap">
                      <div class="climb-hist-cap-flow">
                        <span class="climb-hist-cap-before">${formatArs(capBefore)}</span>
                        <span class="climb-hist-cap-arrow" aria-hidden="true">→</span>
                        <strong class="climb-hist-cap-after is-won">${formatArs(capAfter)}</strong>
                      </div>
                      <div class="climb-hist-cap-meta">
                        <span class="climb-hist-delta is-pos">+${formatArs(delta)}</span>
                        <span class="climb-hist-odds-badge">Cuota <strong>@${Number(h.odds || 0).toFixed(2)}</strong></span>
                      </div>
                    </div>
                    <div style="text-align:right;">
                      <span class="climb-cycle-pill" style="padding:3px 9px; font-size:10.5px;">${isWon ? '✓ WON' : st}</span>
                    </div>
                  </article>
                `;
              }).join('')}
            </div>
          </div>
        ` : ''}
      </section>
    `;
  }

  function renderHistorial(l) {
    const hist = (l.stepHistory || []).slice().reverse();
    const archived = Array.isArray(l.archivedLadders) ? l.archivedLadders : [];
    const ladderName = l.ladderName || 'EL CAMINO AL MILLÓN';

    const activeSection = hist.length === 0
      ? `
        <div class="climb-detail-card is-active">
          <span class="climb-detail-kicker active">Ciclo Activo · ${ladderName}</span>
          <h4 class="climb-detail-heading">Sin escalones liquidados aún en ${ladderName}</h4>
          <p class="climb-detail-copy">
            Capital inicial: <strong>${formatArs(l.initialCapital ?? OFFICIAL.initialCapital)}</strong> · Objetivo: <strong>${formatArs(l.targetCapital ?? OFFICIAL.targetCapital)}</strong> (${l.targetMultiplier || 20}x). A medida que conquistes niveles del ciclo vigente, aparecerán aquí de forma independiente al historial archivado.
          </p>
        </div>
      `
      : (() => {
        const wonTotal = hist.filter(h => (h.status || h.outcome) === 'WON').length;
        return `
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px; font-size:12px; color:var(--ds-muted);">
            <span>Ciclo Activo (${ladderName}) · <strong style="color:#38B987; font-family:var(--ds-font-mono);">${wonTotal}/${hist.length}</strong> escalones conquistados</span>
            <span>Hacé clic en cualquier registro para inspeccionarlo en la escalera</span>
          </div>
          <div class="climb-history-list">
            ${hist.map(h => {
              const st = String(h.status || h.outcome || 'WON').toUpperCase();
              const isWon = st === 'WON';
              const isLost = st === 'LOST';
              const rowCls = isWon ? '' : (isLost ? 'is-lost' : 'is-void');
              const capBefore = Number(h.capBefore ?? h.stake ?? 0);
              const capAfter = Number(h.capAfter ?? h.returnCapital ?? 0);
              const delta = Number(h.profitDelta ?? (capAfter - capBefore));
              const settleDateStr = h.settledAtUtc ? formatKickoffArt(h.settledAtUtc) : (h.dateFormatted || '—');

              return `
                <article class="climb-hist-row ${rowCls}" style="cursor:pointer;" onclick="window.LadderModule.jumpToStep(${h.step})">
                  <div class="climb-hist-level">
                    <span class="climb-hist-step-num">Escalón ${h.step}</span>
                    <span class="climb-hist-cycle">Ciclo ${h.cycle || l.currentCycle || 1}</span>
                  </div>

                  <div style="min-width:0;">
                    <div style="font-family:var(--ds-font-display); font-size:13.5px; font-weight:700; color:var(--ds-fg);">${h.match || '—'}</div>
                    <div style="font-size:12px; color:var(--ds-muted); margin-top:2px;">
                      <strong style="color:var(--ds-fg);">${h.selection || '—'}</strong>${h.market ? ' · ' + h.market : ''}${h.line ? ' (' + h.line + ')' : ''}
                    </div>
                    <div style="font-family:var(--ds-font-mono); font-size:10.5px; color:var(--ds-muted); margin-top:3px;">${settleDateStr} · ${h.settlementType || 'AUTO'}</div>
                  </div>

                  <div class="climb-hist-cap">
                    <div class="climb-hist-cap-flow">
                      <span class="climb-hist-cap-before">${formatArs(capBefore)}</span>
                      <span class="climb-hist-cap-arrow" aria-hidden="true">→</span>
                      <strong class="climb-hist-cap-after ${isWon ? 'is-won' : (isLost ? 'is-lost' : '')}">${formatArs(capAfter)}</strong>
                    </div>
                    <div class="climb-hist-cap-meta">
                      <span class="climb-hist-delta ${delta >= 0 ? 'is-pos' : 'is-neg'}">${delta >= 0 ? '+' : ''}${formatArs(delta)}</span>
                      <span class="climb-hist-odds-badge">Cuota <strong>@${Number(h.odds || 0).toFixed(2)}</strong></span>
                    </div>
                  </div>

                  <div style="text-align:right; display:flex; flex-direction:column; align-items:flex-end; gap:6px;">
                    <span class="${isWon ? 'climb-cycle-pill' : (isLost ? 'climb-notice err' : 'climb-rank-pill')}" style="padding:3px 9px; font-size:10.5px;">
                      ${isWon ? '✓ WON' : st}
                    </span>
                    ${h.evidenceImage
                      ? `<div style="display:flex; align-items:center; gap:6px;" onclick="event.stopPropagation()">
                           <img src="${h.evidenceImage}" alt="Cupón Escalón ${h.step}" class="climb-ev-thumb" onclick="window.LadderModule.openEvidenceLightbox('${h.step}', '${String(h.betId || '').replace(/'/g, "\\'")}', '${String(l.ladderId || '').replace(/'/g, "\\'")}')" title="Ver comprobante">
                           <button type="button" class="climb-ev-btn" onclick="window.LadderModule.openEvidenceLightbox('${h.step}', '${String(h.betId || '').replace(/'/g, "\\'")}', '${String(l.ladderId || '').replace(/'/g, "\\'")}')">📎 Ver</button>
                         </div>`
                      : `<button type="button" class="climb-ev-btn is-upload" onclick="event.stopPropagation(); window.LadderModule.triggerStepEvidenceUpload(${h.step}, '${String(h.betId || '').replace(/'/g, "\\'")}', '${String(l.ladderId || '').replace(/'/g, "\\'")}')">📎 Evidencia</button>`
                    }
                  </div>
                </article>
              `;
            }).join('')}
          </div>
        `;
      })();

    const archivedSection = archived.length > 0
      ? `
        <div style="margin-top:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:6px;">
            <h3 style="margin:0; font-family:var(--ds-font-display); font-size:15px; font-weight:700; color:var(--ds-fg);">
              🏆 Historial de Escaleras Finalizadas (${archived.length})
            </h3>
            <span style="font-size:11.5px; color:var(--ds-muted);">Ciclos cerrados e inmutables — consulta independiente</span>
          </div>
          ${archived.map(renderArchivedLadderCard).join('')}
        </div>
      `
      : '';

    return activeSection + archivedSection;
  }

  function renderReglas(l) {
    const ladderName = (l && l.ladderName) ? l.ladderName : 'EL CAMINO AL MILLÓN';
    const initCap = (l && l.initialCapital) ? l.initialCapital : OFFICIAL.initialCapital;
    const tgtCap = (l && l.targetCapital) ? l.targetCapital : OFFICIAL.targetCapital;
    const mult = (l && l.targetMultiplier) ? l.targetMultiplier : OFFICIAL.targetMultiplier;
    const minO = (l && l.minOdds) ? Number(l.minOdds).toFixed(2) : OFFICIAL.minOdds.toFixed(2);
    const maxO = (l && l.maxOdds) ? Number(l.maxOdds).toFixed(2) : OFFICIAL.maxOdds.toFixed(2);
    const refO = (l && l.referenceOdds) ? Number(l.referenceOdds).toFixed(2) : OFFICIAL.targetOdds.toFixed(2);
    const minEv = (l && l.minEvPct != null) ? Number(l.minEvPct).toFixed(1) : OFFICIAL.minEvPct.toFixed(1);
    return `
      <div class="climb-rules-box">
        <strong style="font-family:var(--ds-font-display); font-size:15px;">Reglas Oficiales — ${ladderName} (RETO ESCALERA)</strong>
        <ul>
          <li>Capital inicial: <strong>${formatArs(initCap)}</strong> · Objetivo oficial: <strong>${formatArs(tgtCap)}</strong> (multiplicador <strong>${mult}x</strong>, reinversión 100%).</li>
          <li>Rango oficial de cuotas inclusivo: <strong>${minO} a ${maxO}</strong> (referencia ${refO}) · EV mínimo: <strong>+${minEv}%</strong>.</li>
          <li>Mercados elegibles: Remates totales (con XI T-60 confirmado), Córners de equipo, Ganador 1X2, Doble oportunidad, Entradas y Faltas.</li>
          <li>Máximo <strong>1 apuesta abierta a la vez</strong> y una única escalera activa simultánea, sin obligación de apostar diariamente.</li>
          <li>Aprobación obligatoria de Elena (CRO) y ausencia de veto del Risk Manager.</li>
          <li>Una pérdida reinicia un nuevo ciclo en ${formatArs(initCap)} preservando el historial completo; VOID conserva el capital; al alcanzar ${formatArs(tgtCap)} pasa a <code>OBJECTIVE_REACHED</code> y bloquea nuevas apuestas automáticamente.</li>
        </ul>
      </div>
      <div style="margin-top:14px;">
        ${renderRanksPanel(l)}
      </div>
    `;
  }

  // ================= FASE 4C: MODALES (AVATAR, MAPA $10M, PICK EN VIVO, CONFIRMACIÓN) =================
  function renderAvatarModal(l) {
    if (!showAvatarSelector) return '';
    const currentStep = l ? (l.currentStep || 1) : 1;

    return `
      <div class="climb-modal-backdrop" onclick="if(event.target === this) window.LadderModule.toggleAvatarSelector()">
        <div class="climb-modal">
          <div class="climb-modal-head">
            <div>
              <h3 class="climb-modal-title">Elegir Avatar del Reto</h3>
              <p class="climb-modal-sub">Seleccioná tu perfil táctico para representarte en la escalera.</p>
            </div>
            <button type="button" class="climb-modal-close" onclick="window.LadderModule.toggleAvatarSelector()" aria-label="Cerrar">&times;</button>
          </div>
          <div class="climb-modal-body">
            <div class="climb-avatar-grid">
              ${AVATARS.map(a => {
                const isSelected = a.id === currentAvatarId;
                const isUnlocked = currentStep >= a.unlockStep;
                return `
                  <button type="button" class="climb-avatar-option ${isSelected ? 'selected' : ''}" onclick="window.LadderModule.selectAvatar('${a.id}')">
                    <img src="${a.img}" alt="${a.name}">
                    <span style="font-family:var(--ds-font-display); font-size:13px; font-weight:700;">${a.name}</span>
                    <span style="font-size:10.5px; color:#F3D48B; font-weight:600;">${a.role} · ${a.badge}</span>
                    <span style="font-size:10.5px; color:var(--ds-muted);">${a.title}</span>
                    <span style="font-size:10px; font-weight:700; color:${isSelected ? '#F3D48B' : (isUnlocked ? '#38B987' : 'var(--ds-muted)')};">
                      ${isSelected ? '✓ Seleccionado' : (isUnlocked ? 'Disponible' : 'Desbloqueo E' + a.unlockStep)}
                    </span>
                  </button>
                `;
              }).join('')}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderFullLadderMapModal(l) {
    if (!showFullLadderModal) return '';
    const route = buildProgressionRoute(l);
    const currentStep = l.currentStep || 1;
    const targetCap = Number(l.targetCapital ?? OFFICIAL.targetCapital);
    const ladderTitle = l.ladderName || 'EL CAMINO AL MILLÓN';
    const targetShort = targetCap >= 1000000 ? `$${(targetCap / 1000000).toFixed(targetCap % 1000000 === 0 ? 0 : 1)}M` : formatArsCompact(targetCap);
    const targetOdds = Number((l.referenceOdds || OFFICIAL.targetOdds || 1.20).toFixed(2));

    return `
      <div class="climb-modal-backdrop" onclick="if(event.target === this) window.LadderModule.toggleFullLadderModal()">
        <div class="climb-modal wide">
          <div class="climb-modal-head">
            <div>
              <h3 class="climb-modal-title">Mapa Completo — ${ladderTitle} (Meta ${formatArs(targetCap)})</h3>
              <p class="climb-modal-sub">
                ${currentStep > 1 ? `Escalones reales conquistados (E1–E${currentStep - 1}) y proyección` : 'Proyección secuencial desde el Escalón 1'} desde tu capital vigente a cuota @${targetOdds.toFixed(2)}. Hacé clic en cualquier nivel para ir a su detalle.
              </p>
            </div>
            <button type="button" class="climb-modal-close" onclick="window.LadderModule.toggleFullLadderModal()" aria-label="Cerrar">&times;</button>
          </div>

          <div class="climb-modal-body">
            <div class="climb-map-grid">
              ${route.map(node => {
                const isWon = node.state === 'won';
                const isActive = node.state === 'active';
                const isSummit = Boolean(node.isSummit);
                const cls = isActive ? 'active' : (isWon ? 'won' : (isSummit ? 'summit' : ''));
                const rank = getMilestoneReward(node.step, targetCap);
                const stateLabel = isWon ? '✓ Conquistado' : (isActive ? '★ En juego' : (isSummit ? `★ Cima ${targetShort}` : 'Próximo'));
                const stateColor = isWon ? '#38B987' : (isActive || isSummit ? '#F3D48B' : 'var(--ds-muted)');

                return `
                  <button type="button" class="climb-map-node ${cls}" onclick="window.LadderModule.jumpToStep(${node.step})">
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; width:100%;">
                      <span style="font-family:var(--ds-font-display); font-size:13px; font-weight:700;">Escalón ${node.step}</span>
                      <span style="font-size:10px; font-weight:700; color:${stateColor}; text-transform:uppercase;">${stateLabel}</span>
                    </div>
                    <div style="font-size:11px; color:var(--ds-muted);">
                      Entrada: <strong style="font-family:var(--ds-font-mono); color:var(--ds-fg);">${formatArs(node.capital)}</strong>
                    </div>
                    <div style="font-family:var(--ds-font-mono); font-size:12.5px; font-weight:700; color:${isSummit ? '#F3D48B' : '#38B987'};">
                      → ${formatArs(node.potentialCapital)}
                    </div>
                    <div style="font-size:10.5px; color:var(--ds-muted); display:flex; justify-content:space-between; width:100%;">
                      <span>+${formatArsCompact(node.potentialProfit)}</span>
                      <span>${rank.badge}</span>
                    </div>
                  </button>
                `;
              }).join('')}
            </div>
          </div>

          <div class="climb-modal-foot">
            <span style="font-size:12px; color:var(--ds-muted);">Ruta total: <strong style="color:var(--ds-fg); font-family:var(--ds-font-mono);">${route.length} escalones</strong> hacia la cima de ${formatArs(targetCap)}</span>
            <button type="button" class="climb-btn climb-btn-primary climb-btn-sm" onclick="window.LadderModule.toggleFullLadderModal()">Cerrar Mapa</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderManualBetModal(l) {
    if (!showManualBetModal) return '';
    const cap = (l ? l.currentCapital : OFFICIAL.initialCapital);
    const step = (l ? l.currentStep : 1);
    const oddsNum = Number(manualBetForm.odds);
    const potReturn = (Number.isFinite(oddsNum) && oddsNum > 0) ? Number((cap * oddsNum).toFixed(2)) : null;

    return `
      <div id="ladderManualBetModal" class="climb-modal-backdrop" onclick="if(event.target === this) window.LadderModule.closeManualBetModal()">
        <div class="climb-modal">
          <div class="climb-modal-head">
            <div>
              <h3 class="climb-modal-title">Cargar Pick en Vivo / Liquidar — Escalón ${step}</h3>
              <p class="climb-modal-sub">Stake automático al 100% del capital del Escalón ${step}: <strong style="color:#38B987; font-family:var(--ds-font-mono);">${formatArs(cap)}</strong></p>
            </div>
            <button type="button" class="climb-modal-close" onclick="window.LadderModule.closeManualBetModal()" aria-label="Cerrar">&times;</button>
          </div>

          <div class="climb-modal-body">
            <form onsubmit="window.LadderModule.submitManualBet(event)" style="display:flex; flex-direction:column; gap:12px;">
              <div>
                <label class="climb-field-label" for="manual_match">Partido / Evento *</label>
                <input type="text" id="manual_match" class="climb-input" required placeholder="Ej: Flamengo vs Mirassol" value="${manualBetForm.match}" oninput="window.LadderModule.updateManualField('match', this.value)">
              </div>

              <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                <div>
                  <label class="climb-field-label" for="manual_market">Mercado *</label>
                  <select id="manual_market" class="climb-input" onchange="window.LadderModule.updateManualField('market', this.value)">
                    <option value="Córners de equipo" ${manualBetForm.market === 'Córners de equipo' ? 'selected' : ''}>Córners de equipo</option>
                    <option value="Remates totales" ${manualBetForm.market === 'Remates totales' ? 'selected' : ''}>Remates totales</option>
                    <option value="Faltas cometidas" ${manualBetForm.market === 'Faltas cometidas' ? 'selected' : ''}>Faltas cometidas</option>
                    <option value="Faltas ganadas" ${manualBetForm.market === 'Faltas ganadas' ? 'selected' : ''}>Faltas ganadas</option>
                    <option value="Entradas (Tackles)" ${manualBetForm.market === 'Entradas (Tackles)' ? 'selected' : ''}>Entradas (Tackles)</option>
                    <option value="Ganador del partido (1X2)" ${manualBetForm.market === 'Ganador del partido (1X2)' ? 'selected' : ''}>Ganador 1X2</option>
                    <option value="Doble oportunidad" ${manualBetForm.market === 'Doble oportunidad' ? 'selected' : ''}>Doble oportunidad</option>
                    <option value="Otro / En Vivo" ${manualBetForm.market === 'Otro / En Vivo' ? 'selected' : ''}>Otro / En Vivo</option>
                  </select>
                </div>
                <div>
                  <label class="climb-field-label" for="manual_competition">Competición (Opcional)</label>
                  <input type="text" id="manual_competition" class="climb-input" placeholder="Ej: Premier League" value="${manualBetForm.competition}" oninput="window.LadderModule.updateManualField('competition', this.value)">
                </div>
              </div>

              <div style="display:grid; grid-template-columns:1.4fr 1fr; gap:10px;">
                <div>
                  <label class="climb-field-label" for="manual_selection">Selección (Equipo / Jugador) *</label>
                  <input type="text" id="manual_selection" class="climb-input" required placeholder="Ej: Flamengo o Empate (1X)" value="${manualBetForm.selection}" oninput="window.LadderModule.updateManualField('selection', this.value)">
                </div>
                <div>
                  <label class="climb-field-label" for="manual_line">Línea</label>
                  <input type="text" id="manual_line" class="climb-input" placeholder="Ej: Más de 0.5" value="${manualBetForm.line}" oninput="window.LadderModule.updateManualField('line', this.value)">
                </div>
              </div>

              <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                <div>
                  <label class="climb-field-label" for="manual_odds">Cuota * (Oficial ${(l && l.minOdds ? Number(l.minOdds) : OFFICIAL.minOdds).toFixed(2)} – ${(l && l.maxOdds ? Number(l.maxOdds) : OFFICIAL.maxOdds).toFixed(2)})</label>
                  <input type="number" step="0.01" min="1.01" max="10.0" id="manual_odds" class="climb-input" style="font-family:var(--ds-font-mono); color:#F3D48B; font-weight:700;" required placeholder="Ej: 1.20" value="${manualBetForm.odds}" oninput="window.LadderModule.updateManualField('odds', this.value)">
                </div>
                <div>
                  <label class="climb-field-label">Retorno Calculado</label>
                  <div class="climb-input" style="font-family:var(--ds-font-mono); color:#38B987; font-weight:700; display:flex; align-items:center;">
                    ${potReturn ? formatArs(potReturn) : '—'}
                  </div>
                </div>
              </div>

              <div>
                <label class="climb-field-label" for="manual_notes">Observaciones / Contexto</label>
                <input type="text" id="manual_notes" class="climb-input" placeholder="Ej: Dominio territorial y volumen de remates en vivo" value="${manualBetForm.notes}" oninput="window.LadderModule.updateManualField('notes', this.value)">
              </div>

              <div>
                <label class="climb-field-label" for="manual_evidence_file">Evidencia / Captura del cupón (Opcional · PNG/JPG/WEBP)</label>
                <div class="climb-ev-upload-box">
                  <input type="file" id="manual_evidence_file" accept="image/png,image/jpeg,image/webp" onchange="window.LadderModule.onManualEvidenceFile(this)" style="font-size:11.5px; color:var(--ds-muted); max-width:240px;">
                  ${manualBetForm.evidenceDataUrl
                    ? `<img src="${manualBetForm.evidenceDataUrl}" alt="Vista previa" class="climb-ev-thumb">
                       <span style="font-size:11px; color:#6ee7b7;">${manualBetForm.evidenceName || 'Imagen lista'}</span>
                       <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.clearManualEvidence()">Quitar</button>`
                    : `<span style="font-size:11px; color:var(--ds-muted);">Adjuntá captura del boleto para dejar trazabilidad visual</span>`
                  }
                </div>
              </div>

              <div style="display:flex; justify-content:flex-end; gap:8px; flex-wrap:wrap; padding-top:8px; border-top:1px solid var(--ds-border-subtle);">
                <button type="button" class="climb-btn" onclick="window.LadderModule.closeManualBetModal()">Cancelar</button>
                <button type="submit" class="climb-btn climb-btn-gold">Abrir como Apuesta Activa</button>
                <button type="button" class="climb-btn climb-btn-primary" onclick="window.LadderModule.submitDirectSettleWon()">✓ Marcar GANADO Directo</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    `;
  }

  function renderConfirmModal() {
    if (!pendingManualSettle) return '';
    const p = pendingManualSettle;
    return `
      <div id="ladderConfirmModal" class="climb-modal-backdrop" onclick="if(event.target === this) window.LadderModule.cancelManualSettle()">
        <div class="climb-modal" style="max-width:500px;">
          <div class="climb-modal-head">
            <div>
              <h3 class="climb-modal-title">Confirmar Escalón GANADO</h3>
              <p class="climb-modal-sub">Escalón ${p.step} · Ciclo ${p.cycle}</p>
            </div>
            <button type="button" class="climb-modal-close" onclick="window.LadderModule.cancelManualSettle()" aria-label="Cerrar">&times;</button>
          </div>
          <div class="climb-modal-body" style="display:flex; flex-direction:column; gap:12px;">
            <p style="margin:0; font-size:13px; color:var(--ds-muted); line-height:1.5;">
              ¿Confirmás que la selección del <strong style="color:var(--ds-fg);">Escalón ${p.step}</strong> resultó acertada en el evento oficial?
            </p>
            <div style="background:var(--ds-bg); border:1px solid var(--ds-border-subtle); border-radius:9px; padding:12px;">
              <div style="font-family:var(--ds-font-display); font-weight:700; color:var(--ds-fg);">${p.match}</div>
              <div style="font-size:12.5px; color:var(--ds-muted); margin-top:2px;">${p.selection} — ${p.market}${p.line ? ' · ' + p.line : ''}</div>
              <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-top:10px; padding-top:8px; border-top:1px dashed var(--ds-border-subtle); font-family:var(--ds-font-mono); font-size:12px;">
                <span>Cuota: <strong style="color:#F3D48B;">@${Number(p.odds).toFixed(2)}</strong></span>
                <span>Stake: <strong>${formatArs(p.stake)}</strong></span>
                <span>Retorno: <strong style="color:#38B987;">${formatArs(p.potentialReturn)}</strong></span>
              </div>
            </div>
            <div style="font-size:12px; color:#38B987;">
              → Nuevo capital: <strong style="font-family:var(--ds-font-mono);">${formatArs(p.potentialReturn)}</strong> · Avance inmediato al <strong>Escalón ${p.step + 1}</strong>.
            </div>
          </div>
          <div class="climb-modal-foot" style="justify-content:flex-end;">
            <button type="button" class="climb-btn" onclick="window.LadderModule.cancelManualSettle()" ${isSettlingManual ? 'disabled' : ''}>Cancelar</button>
            <button type="button" class="climb-btn climb-btn-primary" onclick="window.LadderModule.executeManualSettle()" ${isSettlingManual ? 'disabled' : ''}>
              ${isSettlingManual ? 'Registrando...' : '✓ Confirmar GANADO'}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  // ================= MAIN RENDER ORCHESTRATOR =================
  function paint() {
    const root = document.getElementById('viewLadder');
    if (!root) return;

    if (loadError) {
      root.innerHTML = `
        <div class="climb-detail-card" style="border-color:rgba(214,91,91,0.45);">
          <h4 class="climb-detail-heading" style="color:#F2A3A3;">No se pudo cargar el estado real de RETO ESCALERA</h4>
          <p class="climb-detail-copy">${loadError} (No se muestran datos ficticios como respaldo).</p>
          <div><button type="button" class="climb-btn climb-btn-primary climb-btn-sm" onclick="window.LadderModule.reload()">Reintentar</button></div>
        </div>
      `;
      return;
    }

    const l = (cachedPayload && cachedPayload.prospectiveLadder) ? cachedPayload.prospectiveLadder : null;
    if (!l) {
      root.innerHTML = '<div style="padding:1.25rem; color:var(--ds-muted);">Cargando estado oficial de RETO ESCALERA...</div>';
      return;
    }

    // Sanitización de propuesta local si ya fue liquidada
    if (selectedProposal) {
      const isAlreadySettled = (l.stepHistory || []).some(h =>
        (h.betId && selectedProposal.betId && h.betId === selectedProposal.betId) ||
        (h.snapshotId && selectedProposal.snapshotId && h.snapshotId === selectedProposal.snapshotId) ||
        (h.opportunityKey && selectedProposal.opportunityKey && h.opportunityKey === selectedProposal.opportunityKey) ||
        (h.match === selectedProposal.match && h.selection === selectedProposal.selection)
      );
      if (isAlreadySettled || (selectedProposal.step && selectedProposal.step < (l.currentStep || 1))) {
        selectedProposal = null;
        saveSelectedProposal(null);
      }
    }

    const nowMs = Date.now();
    const isFuture = item => !item.kickoffUtc || new Date(item.kickoffUtc).getTime() > nowMs;
    const oppCount = (l.eligibleOpportunities || []).filter(isFuture).length + (l.pendingLineupOpportunities || []).filter(isFuture).length;
    const archivedStepsTotal = (l.archivedLadders || []).reduce((sum, a) => sum + ((a.stepHistory || []).length), 0);
    const histCount = (l.stepHistory || []).length + archivedStepsTotal;

    const tabs = [
      ['principal', 'La Escalera', oppCount],
      ['historial', 'Historial de Aventura', histCount],
      ['reglas', 'Reglas Oficiales', null]
    ];

    let bodyHtml = '';
    if (activeTab === 'principal') bodyHtml = renderPrincipal(l);
    else if (activeTab === 'historial') bodyHtml = renderHistorial(l);
    else bodyHtml = renderReglas(l);

    root.innerHTML = `
      <div class="climb-shell">
        ${renderHero(l)}
        <div class="climb-tabs-bar" role="tablist" aria-label="Secciones de Reto Escalera">
          <div class="climb-tabs-group">
            ${tabs.map(([id, label, count]) => `
              <button type="button" role="tab" aria-selected="${activeTab === id ? 'true' : 'false'}" class="climb-tab-btn ${activeTab === id ? 'active' : ''}" onclick="window.LadderModule.setTab('${id}')">
                <span>${label}</span>
                ${count !== null ? `<span class="climb-tab-count">${count}</span>` : ''}
              </button>
            `).join('')}
          </div>
        </div>
        ${bodyHtml}
      </div>
      ${renderAvatarModal(l)}
      ${renderFullLadderMapModal(l)}
      ${renderConfirmModal()}
      ${renderManualBetModal(l)}
      ${renderEvidenceLightboxModal()}
    `;
  }

  function renderEvidenceLightboxModal() {
    if (!evidenceLightbox) return '';
    const ev = evidenceLightbox;
    const safeBetId = String(ev.betId || '').replace(/'/g, "\\'");
    const safeLadderId = String(ev.ladderId || '').replace(/'/g, "\\'");
    return `
      <div id="ladderEvidenceLightbox" class="climb-modal-backdrop" onclick="if(event.target === this) window.LadderModule.closeEvidenceLightbox()">
        <div class="climb-modal" style="max-width:640px;">
          <div class="climb-modal-head">
            <div>
              <h3 class="climb-modal-title">Comprobante Oficial — Escalón ${ev.step}</h3>
              <p class="climb-modal-sub">${ev.match || ''}${ev.selection ? ' · ' + ev.selection : ''}</p>
            </div>
            <button type="button" class="climb-modal-close" onclick="window.LadderModule.closeEvidenceLightbox()" aria-label="Cerrar">&times;</button>
          </div>
          <div class="climb-modal-body" style="display:flex; flex-direction:column; gap:12px; align-items:center;">
            <img src="${ev.src}" alt="Comprobante Escalón ${ev.step}" class="climb-ev-lightbox-img">
            <div style="display:flex; justify-content:flex-end; width:100%; gap:8px; padding-top:8px; border-top:1px solid var(--ds-border-subtle);">
              <button type="button" class="climb-ev-btn is-upload" onclick="window.LadderModule.triggerStepEvidenceUpload(${ev.step}, '${safeBetId}', '${safeLadderId}')">📎 Reemplazar evidencia</button>
              <button type="button" class="climb-btn climb-btn-sm" onclick="window.LadderModule.closeEvidenceLightbox()">Cerrar</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function onManualEvidenceFile(inputEl) {
    const file = inputEl && inputEl.files && inputEl.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      uiNotice = { type: 'err', text: 'La imagen supera los 5 MB permitidos.' };
      paint();
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      manualBetForm.evidenceDataUrl = String(reader.result || '');
      manualBetForm.evidenceName = file.name;
      paint();
    };
    reader.readAsDataURL(file);
  }

  function clearManualEvidence() {
    manualBetForm.evidenceDataUrl = '';
    manualBetForm.evidenceName = '';
    paint();
  }

  function openEvidenceLightbox(step, betId, ladderId) {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    if (!l) return;
    let rec = (l.stepHistory || []).find(h => (betId && h.betId === betId) || Number(h.step) === Number(step));
    if (!rec && Array.isArray(l.archivedLadders)) {
      for (const a of l.archivedLadders) {
        if (ladderId && a.ladderId !== ladderId) continue;
        const found = (a.stepHistory || []).find(h => (betId && h.betId === betId) || Number(h.step) === Number(step));
        if (found) { rec = found; break; }
      }
    }
    if (!rec || !rec.evidenceImage) return;
    evidenceLightbox = {
      src: rec.evidenceImage,
      step: rec.step || step,
      match: rec.match || '',
      selection: rec.selection || '',
      betId: rec.betId || betId || '',
      ladderId: ladderId || l.ladderId || ''
    };
    paint();
  }

  function closeEvidenceLightbox() {
    evidenceLightbox = null;
    paint();
  }

  function triggerStepEvidenceUpload(step, betId, ladderId) {
    if (typeof document === 'undefined') return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp';
    input.onchange = () => {
      const file = input.files && input.files[0];
      if (!file) return;
      if (file.size > 5 * 1024 * 1024) {
        uiNotice = { type: 'err', text: 'La imagen supera el límite de 5 MB.' };
        paint();
        return;
      }
      const reader = new FileReader();
      reader.onload = async () => {
        const dataUrl = String(reader.result || '');
        let savedOnServer = false;
        let finalSrc = dataUrl;
        try {
          const resp = await fetch('/api/ladder/upload-evidence', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ladderId, step, betId, dataUrl })
          });
          if (resp && resp.ok) {
            const json = await resp.json().catch(() => null);
            if (json && json.status === 'ok') {
              savedOnServer = true;
              finalSrc = json.evidenceImage || dataUrl;
            }
          }
        } catch (e) {}

        if (!savedOnServer) {
          const l = cachedPayload && cachedPayload.prospectiveLadder;
          if (l && Array.isArray(l.stepHistory)) {
            const nextHist = l.stepHistory.map(h =>
              ((betId && h.betId === betId) || Number(h.step) === Number(step))
                ? { ...h, evidenceImage: finalSrc }
                : h
            );
            const ov = loadLocalOverride() || {};
            saveLocalOverride({
              ...ov,
              ladderId: l.ladderId,
              currentCycle: l.currentCycle,
              currentStep: l.currentStep,
              currentCapital: l.currentCapital,
              cumulativeProfit: l.cumulativeProfit,
              stepHistory: nextHist
            });
          }
        }

        if (evidenceLightbox && Number(evidenceLightbox.step) === Number(step)) {
          evidenceLightbox.src = finalSrc;
        }
        uiNotice = {
          type: 'ok',
          text: savedOnServer
            ? `✓ Evidencia del Escalón ${step} guardada en servidor (${finalSrc}).`
            : `✓ Evidencia del Escalón ${step} guardada en este navegador (sin backend activo).`
        };
        await fetchLiveState();
        paint();
      };
      reader.readAsDataURL(file);
    };
    input.click();
  }

  // ================= ACTIONS (100% PRESERVED ENGINE / API / STORAGE LOGIC) =================
  async function submitDirectSettleWon() {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    const oddsNum = Number(manualBetForm.odds);
    if (!Number.isFinite(oddsNum) || oddsNum < 1.01) {
      uiNotice = { type: 'err', text: 'La cuota ingresada debe ser un número válido mayor a 1.00.' };
      paint();
      return;
    }
    if (!manualBetForm.match || !manualBetForm.selection) {
      uiNotice = { type: 'err', text: 'Por favor completá los campos obligatorios (Partido y Selección).' };
      paint();
      return;
    }

    const currentCap = (l ? l.currentCapital : OFFICIAL.initialCapital);
    const stepNum = (l ? l.currentStep : 1);
    const cycleNum = (l ? l.currentCycle : 1);
    const returnCap = Number((currentCap * oddsNum).toFixed(2));
    const profit = Number((returnCap - currentCap).toFixed(2));
    const nowIso = new Date().toISOString();

    const wonItem = {
      betId: `bet_manual_won_${Date.now()}`,
      step: stepNum,
      cycle: cycleNum,
      match: manualBetForm.match,
      competition: manualBetForm.competition || 'Manual',
      market: manualBetForm.market || 'Manual',
      selection: manualBetForm.selection,
      line: manualBetForm.line || 'Manual',
      odds: oddsNum,
      stake: currentCap,
      capBefore: currentCap,
      capAfter: returnCap,
      profitDelta: profit,
      potentialReturn: returnCap,
      returnCapital: returnCap,
      profit: profit,
      status: 'WON',
      outcome: 'WON',
      settlementType: 'MANUAL',
      settledAtUtc: nowIso,
      rationale: manualBetForm.notes || 'Liquidación manual directa ganada.',
      evidenceImage: manualBetForm.evidenceDataUrl || null
    };

    const prevHistory = (l && l.stepHistory) ? l.stepHistory.slice() : [];
    const nextHistory = [...prevHistory.filter(h => Number(h.step) !== Number(stepNum)), wonItem]
      .sort((a, b) => Number(a.step) - Number(b.step));
    const newStep = stepNum + 1;
    const newCap = returnCap;
    const newCumulative = Number(((l ? l.cumulativeProfit : 0) + profit).toFixed(2));
    const newTarget = (l && l.targetCapital) ? l.targetCapital : OFFICIAL.targetCapital;
    const newObjectiveStatus = newCap >= newTarget ? 'OBJECTIVE_REACHED' : 'IN_PROGRESS';

    saveLocalOverride({
      ladderId: l ? l.ladderId : null,
      currentCycle: cycleNum,
      currentStep: newStep,
      currentCapital: newCap,
      cumulativeProfit: newCumulative,
      committedStake: 0,
      openBet: null,
      objectiveStatus: newObjectiveStatus,
      lastSettlement: wonItem,
      stepHistory: nextHistory
    });

    let persistedOnServer = false;
    try {
      const resp = await fetch('/api/ladder/settle-direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...wonItem,
          ladderId: l ? l.ladderId : null,
          stepHistory: nextHistory,
          currentStep: newStep,
          currentCapital: newCap,
          cumulativeProfit: newCumulative,
          evidenceDataUrl: manualBetForm.evidenceDataUrl || null
        })
      });
      if (resp && resp.ok) {
        const ct = resp.headers.get('content-type') || '';
        if (ct.includes('application/json')) {
          const json = await resp.json().catch(() => null);
          const srvStep = Number(json?.result?.state?.currentStep ?? json?.state?.currentStep ?? 0);
          if (json && json.status === 'ok' && srvStep >= newStep) {
            persistedOnServer = true;
            // Solo limpiar override local cuando el servidor confirmó en disco el nuevo escalón
            saveLocalOverride(null);
          }
        }
      }
    } catch (e) {}

    showManualBetModal = false;
    manualBetForm = { match: '', competition: '', market: 'Córners de equipo', selection: '', line: '', odds: '', notes: '', evidenceDataUrl: '', evidenceName: '' };
    lastWonStepAnim = stepNum;
    activeDetailStep = newStep;
    stairsWindowOffset = 0;
    uiNotice = {
      type: 'ok',
      text: persistedOnServer
        ? `✓ Escalón ${stepNum} conquistado y guardado en servidor. Capital: ${formatArs(newCap)} (+${formatArs(profit)}). Avanzando al Escalón ${newStep}.`
        : `✓ Escalón ${stepNum} guardado en este navegador (sin backend activo). Capital: ${formatArs(newCap)} (+${formatArs(profit)}). Avanzando al Escalón ${newStep}.`
    };

    await fetchLiveState();
    paint();
  }

  function openDirectSettleModal(stepNum) {
    // Reutiliza limpiamente el modal de carga/liquidación manual sin arrojar ReferenceError
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    if (!manualBetForm.match && l && l.eligibleOpportunities && l.eligibleOpportunities[0]) {
      const top = l.eligibleOpportunities[0];
      manualBetForm = {
        match: top.match || '',
        competition: top.competition || '',
        market: top.market || 'Córners de equipo',
        selection: top.selection || '',
        line: top.line || '',
        odds: top.odds ? String(top.odds) : '',
        notes: ''
      };
    }
    showManualBetModal = true;
    paint();
  }

  function openManualBetModal() {
    showManualBetModal = true;
    paint();
  }

  function openManualBetModalWith(snapshotId) {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    const pool = [
      ...((l && l.eligibleOpportunities) || []),
      ...((l && l.opportunities) || []),
      ...(selectedProposal ? [selectedProposal] : [])
    ];
    const opp = pool.find(o => o && o.snapshotId === snapshotId);
    if (opp) {
      manualBetForm = {
        match: opp.match || '',
        competition: opp.competition || '',
        market: opp.market || 'Remates totales',
        selection: opp.selection || '',
        line: opp.line || '',
        odds: opp.odds ? String(opp.odds) : '',
        notes: opp.rationale || ''
      };
    }
    showManualBetModal = true;
    paint();
  }

  function setOppFilter(filter) {
    oppFilter = filter || 'all';
    paint();
  }

  function toggleParlayLeg(snapshotId) {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    if (!l) return;
    const pool = [
      ...((l.eligibleOpportunities) || []),
      ...((l.opportunities) || [])
    ];
    const opp = pool.find(o => o && o.snapshotId === snapshotId);
    const legs = Array.isArray(parlayBuilder.legs) ? parlayBuilder.legs.slice() : [];
    const idx = legs.findIndex(x => x.snapshotId === snapshotId);

    if (idx >= 0) {
      legs.splice(idx, 1);
    } else {
      if (!opp) return;
      legs.push({
        snapshotId: opp.snapshotId,
        opportunityKey: opp.opportunityKey || opp.snapshotId,
        match: opp.match || 'Partido',
        competition: opp.competition || 'Competición',
        market: opp.market || 'Mercado',
        selection: opp.selection || 'Selección',
        line: opp.line || '',
        odds: Number(opp.odds || 1)
      });
    }

    const nextProd = computeParlayProductOdds(legs);
    parlayBuilder = {
      ladderId: l.ladderId || null,
      legs,
      finalOdds: legs.length > 0 ? nextProd.toFixed(2) : '',
      customOddsEdited: false,
      notes: parlayBuilder.notes || ''
    };
    saveParlayBuilder(parlayBuilder);
    paint();
  }

  function clearParlayBuilder() {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    parlayBuilder = { ladderId: l ? l.ladderId : null, legs: [], finalOdds: '', customOddsEdited: false, notes: '' };
    saveParlayBuilder(parlayBuilder);
    paint();
  }

  function updateParlayFinalOdds(rawValue) {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    parlayBuilder.finalOdds = String(rawValue ?? '');
    parlayBuilder.customOddsEdited = true;
    saveParlayBuilder(parlayBuilder);

    // Actualización directa del preview sin re-renderizar todo el DOM (conserva el foco del input al escribir)
    const cap = Number(l ? l.currentCapital : OFFICIAL.initialCapital);
    const parsed = Number(String(rawValue || '').replace(',', '.'));
    const retEl = typeof document !== 'undefined' ? document.getElementById('parlayReturnPreview') : null;
    const profEl = typeof document !== 'undefined' ? document.getElementById('parlayProfitPreview') : null;
    if (Number.isFinite(parsed) && parsed >= 1.01) {
      const potRet = Number((cap * parsed).toFixed(2));
      const potProf = Number((potRet - cap).toFixed(2));
      if (retEl) retEl.textContent = formatArs(potRet);
      if (profEl) profEl.textContent = '+' + formatArs(potProf);
    } else {
      if (retEl) retEl.textContent = 'Cuota inválida';
      if (profEl) profEl.textContent = '—';
    }
  }

  async function submitParlayBet(settleDirectWon = false) {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    if (!l) return;
    const legs = (parlayBuilder && Array.isArray(parlayBuilder.legs)) ? parlayBuilder.legs : [];
    if (legs.length === 0) {
      uiNotice = { type: 'err', text: 'Agregá al menos una selección para armar tu combinada.' };
      paint();
      return;
    }

    const rawOdds = parlayBuilder.customOddsEdited
      ? parlayBuilder.finalOdds
      : String(computeParlayProductOdds(legs).toFixed(2));
    const finalOdds = Number(String(rawOdds || '').replace(',', '.'));
    if (!Number.isFinite(finalOdds) || finalOdds < 1.01) {
      uiNotice = { type: 'err', text: 'Ingresá una cuota final válida mayor a 1.00 (ej: 1.38).' };
      paint();
      return;
    }

    const uniqueMatches = [...new Set(legs.map(x => x.match))];
    const uniqueComps = [...new Set(legs.map(x => x.competition).filter(Boolean))];
    const matchTitle = legs.length === 1
      ? legs[0].match
      : `Combinada (${legs.length} picks): ${uniqueMatches.slice(0, 2).join(' + ')}${uniqueMatches.length > 2 ? ` (+${uniqueMatches.length - 2})` : ''}`;
    const selectionSummary = legs
      .map((leg, i) => `${i + 1}) ${leg.selection} (@${Number(leg.odds).toFixed(2)})`)
      .join(' + ');
    const marketLabel = legs.length === 1 ? legs[0].market : `Combinada (${legs.length} selecciones)`;
    const lineLabel = `${legs.length} ${legs.length === 1 ? 'selección' : 'patas'} · Cuota final @${finalOdds.toFixed(2)}`;
    const notesText = `Combinada armada por el usuario (${legs.length} selecciones · ref. @${computeParlayProductOdds(legs).toFixed(2)} · cuota final real @${finalOdds.toFixed(2)}): ${legs.map(x => `${x.match} [${x.selection} @${Number(x.odds).toFixed(2)}]`).join(' | ')}`;

    manualBetForm = {
      match: matchTitle,
      competition: uniqueComps.join(' / ') || 'Combinada Reto Escalera',
      market: marketLabel,
      selection: selectionSummary,
      line: lineLabel,
      odds: finalOdds.toFixed(2),
      notes: notesText
    };

    // Limpiar el armador antes de ejecutar para dejar la vista lista
    parlayBuilder = { ladderId: l.ladderId || null, legs: [], finalOdds: '', customOddsEdited: false, notes: '' };
    saveParlayBuilder(parlayBuilder);

    if (settleDirectWon) {
      await submitDirectSettleWon();
    } else {
      await submitManualBet(null);
    }
  }

  function closeManualBetModal() {
    showManualBetModal = false;
    paint();
  }

  function updateManualField(field, value) {
    manualBetForm[field] = value;
    if (field === 'odds') {
      const modal = document.getElementById('ladderManualBetModal');
      if (modal) paint();
    }
  }

  async function submitManualBet(event) {
    if (event) event.preventDefault();
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    const oddsNum = Number(manualBetForm.odds);
    if (!Number.isFinite(oddsNum) || oddsNum < 1.01) {
      uiNotice = { type: 'err', text: 'La cuota ingresada debe ser un número válido mayor a 1.00.' };
      paint();
      return;
    }
    if (!manualBetForm.match || !manualBetForm.selection) {
      uiNotice = { type: 'err', text: 'Por favor completá los campos obligatorios (Partido y Selección).' };
      paint();
      return;
    }

    try {
      const payload = {
        ladderId: l ? l.ladderId : null,
        match: manualBetForm.match,
        competition: manualBetForm.competition || 'En Vivo',
        market: manualBetForm.market,
        selection: manualBetForm.selection,
        line: manualBetForm.line,
        odds: oddsNum,
        notes: manualBetForm.notes,
        evidenceDataUrl: manualBetForm.evidenceDataUrl || null
      };

      let serverOk = false;
      try {
        const res = await fetch('/api/ladder/open-manual', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (res.ok) serverOk = true;
      } catch (e) {}

      if (!serverOk) {
        const cap = (l ? l.currentCapital : OFFICIAL.initialCapital);
        const potReturn = Number((cap * oddsNum).toFixed(2));
        const nowIso = new Date().toISOString();
        const betId = `ladder_manual_${Date.now()}_step${l ? l.currentStep : 1}`;

        const manualBet = {
          betId,
          cycle: l ? l.currentCycle : 1,
          step: l ? l.currentStep : 1,
          snapshotId: `manual_live_${Date.now()}`,
          opportunityKey: `manual_${Date.now()}`,
          match: manualBetForm.match,
          competition: manualBetForm.competition || 'En Vivo',
          market: manualBetForm.market,
          selection: manualBetForm.selection,
          line: manualBetForm.line,
          odds: oddsNum,
          modelProbability: 0.85,
          expectedValuePct: 8.0,
          elenaDecision: 'APROBADO_MANUAL',
          riskManagerDecision: 'APROBADO_MANUAL',
          origin: 'MANUAL_LIVE',
          stake: cap,
          potentialReturn: potReturn,
          openedAtUtc: nowIso,
          status: 'OPEN'
        };

        const ov = loadLocalOverride() || {};
        ov.ladderId = l ? l.ladderId : ov.ladderId;
        ov.currentCycle = ov.currentCycle || (l ? l.currentCycle : 1);
        ov.currentStep = ov.currentStep || (l ? l.currentStep : 1);
        ov.currentCapital = ov.currentCapital || cap;
        ov.cumulativeProfit = ov.cumulativeProfit ?? (l ? (l.cumulativeProfit || 0) : 0);
        ov.stepHistory = (ov.stepHistory && ov.stepHistory.length > 0)
          ? ov.stepHistory
          : ((l && Array.isArray(l.stepHistory)) ? [...l.stepHistory] : []);
        ov.openBet = manualBet;
        ov.committedStake = cap;
        saveLocalOverride(ov);
      }

      showManualBetModal = false;
      manualBetForm = { match: '', competition: '', market: 'Córners de equipo', selection: '', line: '', odds: '', notes: '', evidenceDataUrl: '', evidenceName: '' };
      uiNotice = {
        type: 'ok',
        text: `✓ Pick en vivo cargado para el Escalón ${l ? l.currentStep : 1}: ${payload.match} — ${payload.selection} @${oddsNum.toFixed(2)}.`
      };
      await reload();
    } catch (err) {
      uiNotice = { type: 'err', text: 'Error al abrir el pick en vivo: ' + err.message };
      paint();
    }
  }

  function requestManualSettleWon(betId) {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    if (!l) return;
    const bet = l.openBet;
    if (!bet || bet.betId !== betId) {
      uiNotice = { type: 'err', text: 'No se encontró la apuesta abierta activa para liquidar.' };
      paint();
      return;
    }
    const already = (l.stepHistory || []).find(h => h.betId === betId);
    if (already) {
      uiNotice = { type: 'err', text: `Este pick ya fue liquidado como ${already.status}. No se permite liquidación duplicada.` };
      paint();
      return;
    }
    pendingManualSettle = {
      betId: bet.betId,
      match: bet.match,
      selection: bet.selection,
      market: bet.market,
      line: bet.line,
      odds: bet.odds,
      stake: bet.stake,
      potentialReturn: bet.potentialReturn,
      step: bet.step,
      cycle: bet.cycle
    };
    paint();
  }

  function cancelManualSettle() {
    if (isSettlingManual) return;
    pendingManualSettle = null;
    paint();
  }

  async function executeManualSettle() {
    if (!pendingManualSettle || isSettlingManual) return;
    const bet = pendingManualSettle;
    isSettlingManual = true;
    paint();

    let persistedOnServer = false;
    const lPre = (cachedPayload && cachedPayload.prospectiveLadder) ? cachedPayload.prospectiveLadder : null;
    try {
      const resp = await fetch('/api/ladder/settle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ladderId: lPre ? lPre.ladderId : null,
          betId: bet.betId,
          outcome: 'WON',
          settledBy: 'Usuario (Manual)'
        })
      });
      if (resp && resp.ok) {
        const json = await resp.json().catch(() => null);
        if (json && json.status === 'ok') persistedOnServer = true;
      }
    } catch (netErr) {}

    const l = (cachedPayload && cachedPayload.prospectiveLadder) ? cachedPayload.prospectiveLadder : null;
    const capBefore = bet.stake || (l ? l.currentCapital : OFFICIAL.initialCapital);
    const capAfter = Number((capBefore * Number(bet.odds)).toFixed(2));
    const profitDelta = Number((capAfter - capBefore).toFixed(2));
    const nowIso = new Date().toISOString();

    const settledRecord = {
      ...bet,
      status: 'WON',
      capBefore,
      capAfter,
      profitDelta,
      settledAtUtc: nowIso,
      source: 'Registro Manual de Usuario',
      settlementType: 'MANUAL',
      settledBy: 'Usuario (Manual)',
      manualNotes: 'Liquidación confirmada manualmente por el usuario desde la interfaz del Reto Escalera.'
    };

    const nextStep = (bet.step || (l ? l.currentStep : 1)) + 1;
    const currentHist = (l && l.stepHistory) ? [...l.stepHistory] : [];
    if (!currentHist.some(h => h.betId === bet.betId)) {
      currentHist.push(settledRecord);
    }

    const newTarget = (l && l.targetCapital) ? l.targetCapital : OFFICIAL.targetCapital;
    const newObjectiveStatus = capAfter >= newTarget ? 'OBJECTIVE_REACHED' : 'IN_PROGRESS';

    if (persistedOnServer) {
      saveLocalOverride(null);
    } else {
      saveLocalOverride({
        ladderId: l ? l.ladderId : null,
        currentCapital: capAfter,
        currentStep: nextStep,
        currentCycle: bet.cycle || (l ? l.currentCycle : 1),
        committedStake: 0,
        openBet: null,
        lastSettlement: settledRecord,
        stepHistory: currentHist,
        objectiveStatus: newObjectiveStatus,
        cumulativeProfit: Number(((l ? (l.cumulativeProfit || 0) : 0) + profitDelta).toFixed(2))
      });
    }

    pendingManualSettle = null;
    isSettlingManual = false;
    selectedProposal = null;
    saveSelectedProposal(null);

    uiNotice = {
      type: 'ok',
      text: persistedOnServer
        ? `✓ Pick ${bet.selection} marcado como GANADO y guardado en servidor. Escalón ${bet.step} completado · Capital: ${formatArs(capAfter)} · Escalón ${nextStep} activo.`
        : `✓ Pick ${bet.selection} marcado como GANADO en este navegador (sin backend activo). Escalón ${bet.step} completado · Capital: ${formatArs(capAfter)} · Escalón ${nextStep} activo.`
    };

    lastWonStepAnim = bet.step;
    activeDetailStep = nextStep;
    stairsWindowOffset = 0;
    await reload();
  }

  function selectOpportunity(snapshotId) {
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    if (!l) return;
    if (selectedProposal && selectedProposal.status === 'CONFIRMED') {
      uiNotice = { type: 'err', text: 'Ya tenés una apuesta elegida y confirmada para el escalón actual. Liberalá primero si querés cambiarla.' };
      activeTab = 'principal';
      paint();
      return;
    }
    const opp = (l.eligibleOpportunities || []).find(o => o.snapshotId === snapshotId);
    const check = revalidateCandidate(opp, l);
    if (!check.ok) {
      uiNotice = { type: 'err', text: 'Selección bloqueada: ' + check.reasons.join(' | ') };
      activeTab = 'principal';
      paint();
      return;
    }
    selectedProposal = { ...opp, ladderId: l.ladderId || null, status: 'PENDING_CONFIRMATION', selectedAtUtc: new Date().toISOString() };
    saveSelectedProposal(selectedProposal);
    uiNotice = { type: 'ok', text: `✓ Propuesta guardada para el Escalón ${l.currentStep || 1}: ${opp.match} (${opp.selection} @${Number(opp.odds).toFixed(2)}). Pendiente de confirmación.` };
    activeDetailStep = l.currentStep || 1;
    stairsWindowOffset = 0;
    activeTab = 'principal';
    paint();
  }

  async function confirmSelection() {
    await fetchLiveState();
    const l = cachedPayload && cachedPayload.prospectiveLadder;
    if (!l || !selectedProposal) return;
    const latestOpp = (l.eligibleOpportunities || []).find(o => o.snapshotId === selectedProposal.snapshotId);
    const check = revalidateCandidate(latestOpp || selectedProposal, l);
    if (!latestOpp) {
      uiNotice = { type: 'err', text: 'Confirmación bloqueada: la oportunidad ya no está disponible en la bandeja elegible.' };
      paint();
      return;
    }
    if (!check.ok) {
      uiNotice = { type: 'err', text: 'Confirmación bloqueada: ' + check.reasons.join(' | ') };
      paint();
      return;
    }
    const cap = l.currentCapital ?? OFFICIAL.initialCapital;
    const potReturn = Number((cap * Number(latestOpp.odds)).toFixed(2));
    selectedProposal = {
      ...latestOpp,
      ladderId: l.ladderId || null,
      status: 'CONFIRMED',
      step: l.currentStep || 1,
      cycle: l.currentCycle || 1,
      stake: cap,
      potentialReturn: potReturn,
      selectedAtUtc: selectedProposal.selectedAtUtc || new Date().toISOString(),
      confirmedAtUtc: new Date().toISOString()
    };
    saveSelectedProposal(selectedProposal);
    uiNotice = {
      type: 'ok',
      text: `✓ Apuesta confirmada para el Escalón ${selectedProposal.step} (Ciclo ${selectedProposal.cycle}): ${latestOpp.match} — ${latestOpp.selection} @${Number(latestOpp.odds).toFixed(2)}.`
    };
    activeTab = 'principal';
    paint();
  }

  function cancelSelection() {
    selectedProposal = null;
    saveSelectedProposal(null);
    uiNotice = { type: 'ok', text: 'Selección liberada. Podés elegir otra oportunidad en la pestaña Oportunidades.' };
    paint();
  }

  function backToOpportunities() {
    uiNotice = null;
    activeTab = 'principal';
    paint();
    const sec = document.getElementById('climbOpportunitiesSection');
    if (sec && typeof sec.scrollIntoView === 'function') {
      sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function dismissWonAnim() {
    lastWonStepAnim = null;
    paint();
  }

  function dismissNotice() {
    uiNotice = null;
    paint();
  }

  async function render() {
    paint();
    if (!cachedPayload) {
      await fetchLiveState();
      paint();
    }
  }

  async function reload() {
    cachedPayload = null;
    uiNotice = null;
    await fetchLiveState();
    paint();
  }

  function setTab(tab) {
    if (tab === 'oportunidades') {
      activeTab = 'principal';
      paint();
      const sec = document.getElementById('climbOpportunitiesSection');
      if (sec && typeof sec.scrollIntoView === 'function') {
        sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }
    activeTab = tab;
    paint();
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (showAvatarSelector || showFullLadderModal || showManualBetModal || evidenceLightbox || (pendingManualSettle && !isSettlingManual)) {
        showAvatarSelector = false;
        showFullLadderModal = false;
        showManualBetModal = false;
        evidenceLightbox = null;
        if (!isSettlingManual) pendingManualSettle = null;
        paint();
      }
    });
  }

  global.LadderModule = {
    toggleStepDetail,
    toggleArchivedLadder,
    shiftStairsWindow,
    focusActiveStep,
    jumpToStep,
    dismissWonAnim,
    dismissNotice,

    selectAvatar,
    toggleAvatarSelector,
    toggleFullLadderModal,

    render,
    reload,
    setTab,
    selectOpportunity,
    confirmSelection,
    cancelSelection,
    backToOpportunities,
    requestManualSettleWon,
    cancelManualSettle,
    executeManualSettle,
    openManualBetModal,
    openManualBetModalWith,
    closeManualBetModal,
    openDirectSettleModal,
    setOppFilter,
    toggleParlayLeg,
    clearParlayBuilder,
    updateParlayFinalOdds,
    submitParlayBet,
    submitDirectSettleWon,
    updateManualField,
    submitManualBet,
    onManualEvidenceFile,
    clearManualEvidence,
    openEvidenceLightbox,
    closeEvidenceLightbox,
    triggerStepEvidenceUpload,
    _formatKickoffArt: formatKickoffArt,
    _revalidateCandidate: revalidateCandidate
  };
})(window);
