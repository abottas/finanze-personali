// Previsione di liquidità PRUDENTE: gli incassi non ancora ricevuti NON sono mai disponibili.
// Le serie "prudent" non li includono; la serie "withExpected" è solo informativa (scenario ottimistico).
// Le previsioni non toccano mai i saldi reali: sono calcolate al volo, mai memorizzate.
import { snapshot } from './derive.js';
import { addDays, addMonths, diffDays, daysInMonth } from './dates.js';
import { budgetStatus, budgetWeeksModel, budgetPrevHold } from './budget.js';
import { mulBp, mulRatio } from './money.js';
import { suggestedSetAside } from './tax.js';

const STEP = { monthly: 1, quarterly: 3, yearly: 12 };

/** Quanto di un incasso previsto NON è liberamente spendibile: riserva fiscale (tua regola, proporzionale se parziale) o regole %. */
function reserveOf(state, remaining, expected, reserveCents) {
  const tp = state.settings.taxProfile;
  if (tp.enabled) {
    if (reserveCents != null) return Math.min(remaining, expected > 0 ? mulRatio(reserveCents, remaining, expected) : 0);
    return suggestedSetAside(remaining, tp).setAside;
  }
  return state.settings.taxRules.reduce((s, rule) => s + mulBp(remaining, rule.bp), 0);
}
const next = (p, cur) => (p.recurrence === 'weekly' ? addDays(cur, 7) : addMonths(cur, STEP[p.recurrence], p.anchorDay));

export function expandPlanned(p, today, horizonEnd) {
  const out = [];
  // Scaduto e non pagato → impegno immediato (oggi).
  let cur = p.dueDate;
  for (let g = 0; g < 400; g++) {
    const eff = cur < today ? today : cur;
    if (eff > horizonEnd) break;
    out.push(eff);
    if (p.recurrence === 'none') break;
    cur = next(p, cur);
  }
  return out;
}

export function forecast(state, today, days = state.settings.forecastDays) {
  const end = addDays(today, days);
  const snap = snapshot(state);
  const events = []; // { date, kind, label, total, free, prudent }

  // Budget settimanale: considerato impegnato a inizio settimana (prudente). Se è FINANZIATO (fondo), la parte già riservata
  // non pesa di nuovo sul libero: pesa solo la parte non ancora finanziata. Sul totale (cassa) esce comunque per intero.
  const bs = budgetStatus(state, today);
  if (bs.baseCents > 0) {
    const bf = state.settings.budget.fundId ? Math.max(0, (snap.funds[state.settings.budget.fundId]?.available ?? 0) - budgetPrevHold(state, today).cents) : 0;   // l'avanzo in attesa non copre la settimana nuova
    const weeks = budgetWeeksModel(state, today, Math.ceil(days / 7) + 1).weeks;
    const needAt = (w) => weeks.find((x) => x.weekStart === w)?.need ?? Math.max(0, bs.baseCents);
    const curNeed = bs.needCents;
    if (bs.started && curNeed > 0) {
      const unfunded = Math.max(0, curNeed - Math.min(bf, curNeed));
      events.push({ date: today, kind: 'budget', label: 'Budget settimana (residuo)', total: -curNeed, free: unfunded ? -unfunded : 0, prudent: true });
    }
    // Settimane già finanziate in anticipo: la parte riservata oltre la settimana corrente non pesa di nuovo sul libero.
    // Ogni settimana pesa per il SUO importo (budget − riduzioni − già speso), non per un importo uguale per tutte.
    let pre = Math.max(0, bf - curNeed);
    let ws = addDays(bs.weekStart, 7);
    while (ws <= end) {
      if (ws >= state.settings.budget.startDate) {
        const need = needAt(ws);
        const cover = Math.min(pre, need); pre -= cover;
        if (need > 0) events.push({ date: ws, kind: 'budget', label: 'Budget settimanale', total: -need, free: -(need - cover), prudent: true });
      }
      ws = addDays(ws, 7);
    }
  }

  // Acquisti programmati: il totale esce per intero; sul libero pesa solo la parte non coperta dal fondo.
  const fundLeft = {};
  for (const f of state.funds) fundLeft[f.id] = snap.funds[f.id].available;
  const occ = [];
  for (const p of state.planned) {
    if (p.status !== 'planned' || p.confirm === 'active') continue;   // "da confermare come attiva": non pesa finché non la confermi
    if (p.weeklyBudget === true) continue;                            // "dal budget settimanale": è già dentro il budget della settimana, non si conta due volte
    for (const d of expandPlanned(p, today, end)) occ.push({ p, d });
  }
  occ.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : a.p.id < b.p.id ? -1 : 1));
  for (const { p, d } of occ) {
    let covered = 0;
    if (p.fundId) {
      covered = Math.min(p.cents, fundLeft[p.fundId] ?? 0);
      fundLeft[p.fundId] -= covered;
    }
    events.push({ date: d, kind: 'planned', label: p.name, total: -p.cents, free: -(p.cents - covered), prudent: true, plannedId: p.id, covered });
  }

  // Incassi attesi: SOLO scenario ottimistico. Al netto degli accantonamenti fiscali configurati.
  const overdue = [];
  for (const r of state.receivables) {
    if (r.status !== 'expected' && r.status !== 'partial') continue;
    const remaining = r.expectedCents - (r.receivedCents ?? 0);
    if (remaining <= 0) continue;
    if (r.expectedDate < today) { overdue.push(r); continue; }
    if (r.expectedDate > end) continue;
    events.push({ date: r.expectedDate, kind: 'receivable', label: r.client, total: remaining, free: remaining - reserveOf(state, remaining, r.expectedCents, r.reserveCents), prudent: false });
  }
  // Fatture ricorrenti OLTRE i mesi già generati: proiettate (non salvate) così la previsione arriva fino all'orizzonte scelto.
  for (const t of state.invoiceTemplates) {
    if (t.active === false) continue;
    for (let i = 0; i <= Math.ceil(days / 28) + 1; i++) {
      const ym = addMonths(today.slice(0, 7) + '-01', i).slice(0, 7);
      if (state.receivables.some((r) => r.templateKey === `${t.id}:${ym}`)) continue;     // già generato (anche se incassato o annullato)
      if (t.createdAt.slice(0, 7) > ym) continue;
      const day = Math.min(t.invoiceDay, daysInMonth(Number(ym.slice(0, 4)), Number(ym.slice(5))));
      const expectedDate = addDays(`${ym}-${String(day).padStart(2, '0')}`, t.collectDays);
      if (expectedDate < today || expectedDate > end) continue;
      events.push({ date: expectedDate, kind: 'receivable', label: t.client, total: t.cents, free: t.cents - reserveOf(state, t.cents, t.cents, t.reserveCents), prudent: false, projected: true });
    }
  }
  events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const points = [];
  let tP = snap.liquid, fP = snap.free, tO = snap.liquid, fO = snap.free;   // la tasca di investimento non è liquidità
  let ei = 0;
  for (let d = 0; d <= days; d++) {
    const date = addDays(today, d);
    while (ei < events.length && events[ei].date <= date) {
      const e = events[ei++];
      tO += e.total; fO += e.free;
      if (e.prudent) { tP += e.total; fP += e.free; }
    }
    points.push({ date, total: tP, free: fP, totalWithExpected: tO, freeWithExpected: fO });
  }

  const issues = [];
  // Con saldi "da aggiornare" i conti sconosciuti valgono 0 nei calcoli: segnalare scoperti sarebbe FALSO.
  // L'app lo dichiara e non emette allarmi di liquidità negativa finché i saldi non sono noti.
  const unknown = state.accounts.filter((a) => a.balanceUnknown && !a.archived);
  if (unknown.length) {
    issues.push({ kind: 'balances_unknown', severity: 'medium', date: today, cents: 0, message: `Previsioni parziali: aggiorna i saldi di ${unknown.map((a) => a.name).join(', ')}.` });
  } else {
    const firstNeg = (key) => points.find((p) => p[key] < 0);
    // Il giudizio prudente NON conta gli incassi attesi; si segnala se, ipoteticamente, li coprirebbero.
    const covered = (key) => points.every((p) => p[key] >= 0);
    const nf = firstNeg('free');
    const note = (c) => (c ? ' Gli incassi attesi la coprirebbero, ma non sono garantiti.' : '');
    if (nf) issues.push({ kind: 'free_negative', severity: covered('freeWithExpected') ? 'medium' : 'high', date: nf.date, cents: nf.free, coveredByExpected: covered('freeWithExpected'), message: 'Senza contare gli incassi attesi, la liquidità libera prevista diventa negativa.' + note(covered('freeWithExpected')) });
    const nt = firstNeg('total');
    if (nt && !(nf && covered('totalWithExpected') && covered('freeWithExpected'))) issues.push({ kind: 'total_negative', severity: covered('totalWithExpected') ? 'medium' : 'high', date: nt.date, cents: nt.total, coveredByExpected: covered('totalWithExpected'), message: 'Senza contare gli incassi attesi, il saldo complessivo previsto diventa negativo.' + note(covered('totalWithExpected')) });
    // Il libero di un conto non copre i vincoli di un altro senza un trasferimento: si controlla conto per conto.
    for (const a of state.accounts) {
      if (snap.freeByAccount[a.id] < 0) issues.push({ kind: 'account_overcommitted', severity: 'high', date: today, cents: snap.freeByAccount[a.id], message: `${a.name}: il denaro vincolato supera il saldo`, refId: a.id });
    }
  }

  for (const r of overdue) issues.push({ kind: 'receivable_overdue', severity: 'medium', date: r.expectedDate, cents: r.expectedCents - (r.receivedCents ?? 0), message: `Incasso in ritardo: ${r.client} (${diffDays(today, r.expectedDate)} gg)`, refId: r.id });

  for (const f of state.funds) {
    if (unknown.length) break;            // con saldi sconosciuti un "obiettivo a rischio" sarebbe un falso allarme
    if (f.archived || f.kind !== 'goal' || !f.goal?.deadline || f.goal.targetCents == null) continue;
    const dl = f.goal.deadline;
    if (dl > end) continue;
    const short = f.goal.targetCents - snap.funds[f.id].available;
    if (short <= 0) continue;
    const idx = Math.min(days, Math.max(0, diffDays(dl, today)));
    const freeAtDl = points[idx].free;
    if (short > Math.max(0, freeAtDl)) issues.push({ kind: 'goal_at_risk', severity: 'medium', date: dl, cents: short, message: `Obiettivo "${f.name}" a rischio: mancano ${short / 100} € e la liquidità libera prevista non basta`, refId: f.id });
  }

  let minFree = points[0]?.free ?? 0, minFreeDate = points[0]?.date ?? today;
  for (const p of points) if (p.free < minFree) { minFree = p.free; minFreeDate = p.date; }
  return { points, events, issues, minFree, minFreeDate, start: { total: snap.liquid, free: snap.free } };
}
