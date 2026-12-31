// Budget settimanale PER SETTIMANA. Può essere solo un TETTO DI SPESA oppure — se lo finanzi — un FONDO vero.
// Ogni settimana ha il suo importo (budget settimanale − riduzioni decise da te) e le sue spese; le settimane sono INDIPENDENTI:
// niente riporto (l'avanzo torna libero, uno sforo non pesa sulla settimana dopo). Una spesa può essere ripartita su più settimane.
// Conta solo: uscite effettive, non annullate, in categorie "nel budget", NON legate a una scadenza programmata
// (affitto, abbonamenti… sono impegni a parte) e non pagate da un altro fondo.
import { addDays, addMonths, weekStart } from './dates.js';

/**
 * Una spesa CONTA nel budget settimanale? Fonte unica per il calcolo e per le etichette.
 *  • flag esplicito (t.weeklyBudget): true = conta (da qualsiasi conto o categoria), false = non conta;
 *  • senza flag (automatico): conta se la categoria è "nel budget" e, con il budget finanziato, se esce dal CONTO SPESE
 *    (senza finanziamento il budget è un semplice tetto e vale per tutti i conti);
 *  • mai: scadenze programmate e spese pagate da un altro fondo.
 */
export function countsInWeeklyBudget(state, t) {
  if (t.status !== 'posted' || t.kind !== 'expense') return false;
  if (t.plannedId && t.weeklyBudget !== true) return false;     // le scadenze sono impegni a parte, salvo quelle segnate "dal budget settimanale"
  const b = state.settings.budget;
  if (t.fundId && t.fundId !== b.fundId) return false;
  if (t.weeklyBudget === true) return true;
  if (t.weeklyBudget === false) return false;
  if (state.categories.find((c) => c.id === t.categoryId)?.inBudget === false) return false;
  return !b.accountId || t.accountId === b.accountId;
}

const STEP = { monthly: 1, quarterly: 3, yearly: 12 };

/** Quote per settimana di una spesa/trasferimento che conta nel budget: ripartite (budgetParts) oppure tutto nella settimana della data. */
export function budgetPartsOf(state, t, amountCents) {
  const startsOn = state.settings.weekStartsOn;
  if (Array.isArray(t.budgetParts) && t.budgetParts.length && t.budgetParts.reduce((x, q) => x + q.cents, 0) === amountCents) return t.budgetParts.map((q) => ({ week: q.week, cents: q.cents }));
  return [{ week: weekStart(t.date, startsOn), cents: amountCents }];
}
/** Controllo delle quote scelte dall'utente: settimane valide, importi positivi, somma = importo. */
export function checkBudgetParts(state, parts, amountCents) {
  const startsOn = state.settings.weekStartsOn;
  if (!Array.isArray(parts) || !parts.length) return 'Scegli almeno una settimana';
  const seen = new Set();
  for (const q of parts) {
    if (!q || typeof q.week !== 'string' || weekStart(q.week, startsOn) !== q.week) return 'Settimana non valida';
    if (!Number.isInteger(q.cents) || q.cents <= 0) return 'Importo per settimana non valido';
    if (seen.has(q.week)) return 'Settimana ripetuta';
    seen.add(q.week);
  }
  if (parts.reduce((x, q) => x + q.cents, 0) !== amountCents) return 'La somma delle settimane deve essere uguale all\'importo';
  return null;
}

/** Quote delle voci programmate "dal budget settimanale" ANCORA DA PAGARE, per settimana (solo da `fromWeek` in poi, entro `to`). */
function plannedAssigned(state, today, toDate) {
  const startsOn = state.settings.weekStartsOn;
  const cur = weekStart(today, startsOn);
  const out = new Map();
  const add = (w, c) => out.set(w, (out.get(w) ?? 0) + c);
  for (const p of state.planned) {
    if (p.status !== 'planned' || p.weeklyBudget !== true || p.confirm === 'active') continue;
    if (p.recurrence === 'none') {
      const parts = Array.isArray(p.budgetParts) && p.budgetParts.length ? p.budgetParts : [{ week: weekStart(p.dueDate, startsOn), cents: p.cents }];
      for (const q of parts) add(q.week < cur ? cur : q.week, q.cents);              // una voce in ritardo pesa sulla settimana corrente
    } else {
      let d = p.dueDate;
      for (let g = 0; g < 200 && d <= toDate; g++) {
        const w = weekStart(d, startsOn);
        add(w < cur ? cur : w, p.cents);
        d = p.recurrence === 'weekly' ? addDays(d, 7) : addMonths(d, STEP[p.recurrence], p.anchorDay);
      }
    }
  }
  return out;
}

/**
 * Modello PER SETTIMANA (dalla prima settimana del budget fino a `futureWeeks` settimane dopo quella corrente):
 *  base      = budget settimanale − riduzioni decise da te per quella settimana (Rilascia con settimana)
 *  paid      = spese già registrate (anche di oggi) assegnate a quella settimana (anche future, se ripartite)
 *  need      = base − paid          → quanto deve restare RISERVATO per quella settimana
 *  planned   = voci programmate "dal budget" ancora da pagare in quella settimana
 *  remaining = need − planned       → quanto puoi ancora spendere
 */
export function budgetWeeksModel(state, today, futureWeeks = 8) {
  const b = state.settings.budget;
  const startsOn = state.settings.weekStartsOn;
  const cur = weekStart(today, startsOn);
  const out = { started: false, current: cur, weeks: [] };
  if (b.weeklyCents <= 0 || today < b.startDate) return out;
  out.started = true;
  const paid = new Map(), adj = new Map();
  const add = (m, w, c) => m.set(w, (m.get(w) ?? 0) + c);
  for (const t of state.transactions) {
    if (!countsInWeeklyBudget(state, t) || t.date < b.startDate || t.date > today) continue;
    for (const q of budgetPartsOf(state, t, -t.cents)) add(paid, q.week, q.cents);
  }
  for (const t of state.transfers) {
    if (t.status !== 'posted' || t.weeklyBudget !== true || t.date < b.startDate || t.date > today) continue;
    for (const q of budgetPartsOf(state, t, t.cents)) add(paid, q.week, q.cents);
  }
  const restored = new Set(state.allocations.filter((x) => x.restores).map((x) => x.restores));   // rilasci poi "rimessi": non riducono più la settimana
  if (b.fundId) for (const a of state.allocations) {
    if (a.fundId !== b.fundId || a.kind !== 'release' || !a.manual || restored.has(a.id)) continue;       // solo il "Rilascia" dell'utente riduce una settimana
    const w = a.budgetWeek ?? weekStart(a.date, startsOn);
    if (a.date < b.startDate) continue;
    add(adj, w, -a.cents);
  }
  const lastWeek = addDays(cur, 7 * futureWeeks);
  const planned = plannedAssigned(state, today, addDays(lastWeek, 6));
  for (let w = weekStart(b.startDate, startsOn), guard = 0; w <= lastWeek && guard < 1200; w = addDays(w, 7), guard++) {
    const base0 = b.weeklyCents;
    const reduction = Math.min(adj.get(w) ?? 0, base0);
    const base = base0 - reduction;
    const spent = paid.get(w) ?? 0;
    const need = Math.max(0, base - spent);
    const pl = planned.get(w) ?? 0;
    out.weeks.push({ weekStart: w, weekEnd: addDays(w, 6), baseWeekly: base0, reduction, base, paid: spent, need, planned: pl, remaining: base - spent - pl, overspent: Math.max(0, spent - base), current: w === cur });
  }
  return out;
}

export function budgetStatus(state, today) {
  const b = state.settings.budget;
  const startsOn = state.settings.weekStartsOn;
  const out = { started: false, weekStart: weekStart(today, startsOn), weekEnd: null, baseCents: b.weeklyCents, carryCents: 0, spentCents: 0, givenUpCents: 0, plannedCents: 0, needCents: 0, remainingCents: 0, prevWeekRemainingCents: 0, weeks: [] };
  out.weekEnd = addDays(out.weekStart, 6);
  const m = budgetWeeksModel(state, today, 0);
  if (!m.started) return out;
  out.started = true;
  for (const w of m.weeks) out.weeks.push({ weekStart: w.weekStart, base: w.base, carry: 0, spent: w.paid, givenUp: w.reduction, planned: w.planned, remaining: w.remaining });
  const cur = m.weeks.find((w) => w.current), prev = m.weeks.find((w) => addDays(w.weekStart, 7) === out.weekStart);
  if (cur) { out.spentCents = cur.paid; out.givenUpCents = cur.reduction; out.plannedCents = cur.planned; out.needCents = cur.need; out.remainingCents = cur.remaining; }
  if (prev) out.prevWeekRemainingCents = prev.need;
  return out;
}

/**
 * Quanto deve esserci ORA nel fondo per la settimana corrente: ciò che RESTA da spendere + le voci programmate ancora da pagare
 * in quella settimana (il loro denaro serve), cioè base − già speso. Mai meno di zero.
 */
export function budgetFundLevel(state, today) {
  return budgetStatus(state, today).needCents;
}
/** Compatibilità: livello a inizio settimana. */
export const budgetTargetLevel = (state, today) => (budgetStatus(state, today).started ? Math.max(0, budgetStatus(state, today).baseCents) : 0);

/**
 * Vista a calendario: per le prossime `n` settimane, quali sono FINANZIATE e con quale importo. Il denaro riservato (conto spese + altri conti)
 * copre le settimane IN ORDINE, ciascuna col suo importo (base − riduzioni − già speso).
 */
export function budgetWeeksCoverage(state, today, n = 8) {
  const b = state.settings.budget;
  if (!b.fundId || b.weeklyCents <= 0) return [];
  const m = budgetWeeksModel(state, today, n);
  if (!m.started) return [];
  const { haveAcc: haveAll, pool } = snapshotLite(state, b);
  const haveAcc = Math.max(0, haveAll - budgetPrevHold(state, today).cents);          // l'avanzo in attesa non copre la settimana nuova
  let cum = 0;
  const out = [];
  for (const w of m.weeks) {
    if (w.weekStart < m.current) continue;
    cum += w.need;
    out.push({ ...w, funded: haveAcc + pool >= cum, cumulativeNeed: cum, onSpendingAccountCents: w.current ? haveAcc : 0 });
    if (out.length >= n) break;
  }
  return out;
}
function snapshotLite(state, b) {
  let haveAcc = 0, pool = 0;
  for (const a of state.allocations) if (a.fundId === b.fundId) { if (a.accountId === b.accountId) haveAcc += a.cents; else pool += a.cents; }
  for (const t of state.transactions) if (t.status === 'posted' && t.fundId === b.fundId) { if (t.accountId === b.accountId) haveAcc += t.cents; else pool += t.cents; }
  return { haveAcc: Math.max(0, haveAcc), pool: Math.max(0, pool) };
}

/**
 * Dove sta, SETTIMANA PER SETTIMANA, il denaro riservato al budget: per ogni conto le righe {week, cents} in ordine.
 * Il denaro del conto spese copre prima la settimana corrente; gli altri conti coprono ciò che manca e poi le settimane future, in ordine.
 * `partial` = la settimana non è coperta del tutto (tratteggiata nella Panoramica). Riserve oltre i bisogni → riga senza settimana.
 */
export function budgetWeekLayout(state, today, weeksAhead = 12) {
  const b = state.settings.budget;
  if (!b.fundId || b.weeklyCents <= 0) return null;
  const m = budgetWeeksModel(state, today, weeksAhead);
  if (!m.started) return null;
  const by = {};
  for (const a of state.allocations) if (a.fundId === b.fundId) by[a.accountId] = (by[a.accountId] ?? 0) + a.cents;
  for (const t of state.transactions) if (t.status === 'posted' && t.fundId === b.fundId) by[t.accountId] = (by[t.accountId] ?? 0) + t.cents;
  const weeks = m.weeks.filter((w) => w.weekStart >= m.current).map((w) => ({ ...w, left: w.need }));
  const rows = {};
  const put = (acc, w, cents) => {
    const list = (rows[acc] ??= []);
    const key = w ? w.weekStart : null;
    const ex = list.find((r) => r.week === key);
    if (ex) ex.cents += cents; else list.push({ week: key, weekEnd: w?.weekEnd ?? null, current: !!w?.current, cents, need: w?.need ?? 0 });
  };
  const fill = (acc, amount) => {
    let rem = amount;
    for (const w of weeks) { if (rem <= 0) break; if (w.left <= 0) continue; const c = Math.min(rem, w.left); put(acc, w, c); w.left -= c; rem -= c; }
    if (rem > 0) put(acc, null, rem);
  };
  let accRes = Math.max(0, by[b.accountId] ?? 0);
  const hold = budgetPrevHold(state, today);
  if (hold.cents > 0) {                                                               // avanzo della settimana scorsa ancora in attesa di chiusura
    (rows[b.accountId] ??= []).push({ week: hold.week, weekEnd: addDays(hold.week, 6), current: false, hold: true, cents: hold.cents, need: hold.cents, partial: false });
    accRes -= hold.cents;
  }
  if (accRes > 0) fill(b.accountId, accRes);
  for (const [acc, c] of Object.entries(by).filter(([id, c]) => id !== b.accountId && c > 0).sort((x, y) => y[1] - x[1])) fill(acc, c);
  const left = Object.fromEntries(weeks.map((w) => [w.weekStart, w.left]));
  for (const list of Object.values(rows)) {
    for (const r of list) r.partial = r.week != null && left[r.week] > 0;
    list.sort((x, y) => (x.week == null ? 1 : y.week == null ? -1 : x.week < y.week ? -1 : 1));
  }
  return { rows, weeks: weeks.map((w) => ({ weekStart: w.weekStart, need: w.need, uncovered: w.left })) };
}

/**
 * AVANZO DELLA SETTIMANA SCORSA "in attesa": a cavallo di due settimane le spese dell'ultimo giorno si registrano spesso dopo la mezzanotte.
 * Finché non chiudi la settimana (o non finanzi la nuova), ciò che resta riservato sul conto spese per la settimana PRECEDENTE
 * (al massimo il suo budget non ancora speso) è "in attesa": non conta per la settimana nuova e può ancora essere consumato dalle spese di quella data.
 */
export function budgetPrevHold(state, today) {
  const b = state.settings.budget;
  const none = { week: null, cents: 0 };
  if (!b.fundId || !b.accountId || b.weeklyCents <= 0) return none;
  const m = budgetWeeksModel(state, today, 0);
  if (!m.started) return none;
  const prev = addDays(m.current, -7);
  if (b.closedWeek && b.closedWeek >= prev) return { week: prev, cents: 0 };
  const w = m.weeks.find((x) => x.weekStart === prev);
  if (!w) return none;
  const { haveAcc } = snapshotLite(state, b);
  return { week: prev, cents: Math.max(0, Math.min(haveAcc, w.need)) };
}

/** Ultimi "Rilascia" fatti a mano dal fondo budget e non ancora rimessi (per l'azione veloce "Rimetti"). */
export function budgetManualReleases(state, n = 5) {
  const b = state.settings.budget;
  if (!b.fundId) return [];
  const restored = new Set(state.allocations.filter((x) => x.restores).map((x) => x.restores));
  return state.allocations.filter((a) => a.fundId === b.fundId && a.kind === 'release' && a.manual && !restored.has(a.id))
    .sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1)).slice(0, n)
    .map((a) => ({ id: a.id, cents: -a.cents, accountId: a.accountId, week: a.budgetWeek ?? weekStart(a.date, state.settings.weekStartsOn), date: a.date }));
}
