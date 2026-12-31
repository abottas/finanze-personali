// Unico punto di mutazione dello stato. Ogni comando:
//   1. lavora su una COPIA dello stato (l'originale non viene mai toccato);
//   2. verifica le regole contabili e gli invarianti duri (validateState);
//   3. aggiunge voci allo storico a catena di hash;
//   4. restituisce { state, result }. Se qualcosa fallisce, lancia AppError e nulla cambia.
import { AppError, req } from './errors.js';
import { assertCents, formatEuro, isCents, mulRatio } from './money.js';
import { suggestedSetAside } from './tax.js';
import { isDate, addMonths, addDays, diffDays, weekStart } from './dates.js';
import { COLOR_KEYS, BANKS } from './palette.js';
import { snapshot, balanceOf } from './derive.js';
import { validateState } from './validate.js';
import { appendAudit } from './audit.js';
import { budgetFundLevel, budgetStatus, countsInWeeklyBudget, checkBudgetParts, budgetWeeksModel, budgetPrevHold } from './budget.js';
import { validateProfile } from './profile.js';

async function mutate(state, ctx, fn) {
  const next = structuredClone(state);
  const logs = [];
  // Le voci dello storico contengono COPIE congelate: mai riferimenti a oggetti dello stato,
  // altrimenti una modifica successiva altererebbe retroattivamente la storia (e la catena di hash).
  const log = (action, entity, entityId, before, after, note = '') =>
    logs.push({ action, entity, entityId, before: before == null ? null : structuredClone(before), after: after == null ? null : structuredClone(after), note });
  const result = await fn(next, log);
  const problems = validateState(next);
  if (problems.length) throw new AppError('stato_non_valido', `Operazione rifiutata: ${problems[0]}`);
  for (const l of logs) await appendAudit(next, l, ctx);
  return { state: next, result };
}

const find = (arr, id, what) => {
  const x = arr.find((e) => e.id === id);
  if (!x) throw new AppError('non_trovato', `${what} non trovato`);
  return x;
};
const clean = (s, max = 80) => String(s ?? '').trim().slice(0, max);
const cleanNote = (s) => clean(s, 500);
const needName = (s) => { const n = clean(s); req(n.length >= 1, 'nome_mancante', 'Inserisci un nome'); return n; };
const needReason = (s) => { const r = clean(s, 300); req(r.length >= 3, 'motivo_mancante', 'Indica il motivo (almeno 3 caratteri)'); return r; };
const copy = (o) => structuredClone(o);

// ───────────────────────────── Conti ─────────────────────────────
const look = (o) => ({ color: o.color && COLOR_KEYS.includes(o.color) ? o.color : null, emoji: o.emoji ? String(o.emoji).slice(0, 12) : null });
export function addAccount(state, ctx, { name, type = 'checking', openingCents = 0, openingDate = ctx.today, bank = null, color = null, emoji = null, logo = null, role = null, balanceUnknown = false, origin = null }) {
  return mutate(state, ctx, (s, log) => {
    const a = { id: ctx.newId(), name: needName(name), type, openingCents: assertCents(openingCents, 'Saldo iniziale'), openingDate, archived: false, createdAt: ctx.nowIso, bank: bank && BANKS[bank] ? bank : null, ...look({ color, emoji }), logo: logo || null, role: role ? clean(role, 80) : null, balanceUnknown: !!balanceUnknown, origin };
    req(isDate(openingDate), 'data_non_valida', 'Data non valida');
    s.accounts.push(a);
    log('create', 'account', a.id, null, a);
    return a.id;
  });
}
export function updateAccount(state, ctx, id, { name, type, bank, color, emoji, logo, role }) {
  return mutate(state, ctx, (s, log) => {
    const a = find(s.accounts, id, 'Conto');
    const before = copy(a);
    if (name !== undefined) a.name = needName(name);
    if (type !== undefined) a.type = type;
    if (bank !== undefined) a.bank = bank && BANKS[bank] ? bank : null;
    if (color !== undefined) a.color = color && COLOR_KEYS.includes(color) ? color : null;
    if (emoji !== undefined) a.emoji = emoji ? String(emoji).slice(0, 12) : null;
    if (logo !== undefined) a.logo = logo || null;
    if (role !== undefined) a.role = role ? clean(role, 80) : null;
    log('update', 'account', id, before, copy(a));
  });
}
export function archiveAccount(state, ctx, id) {
  return mutate(state, ctx, (s, log) => {
    const a = find(s.accounts, id, 'Conto');
    const snap = snapshot(s);
    req(snap.balances[id] === 0, 'saldo_non_zero', 'Si può archiviare solo un conto con saldo zero');
    req(!s.funds.some((f) => f.accountId === id && !f.archived), 'fondi_attivi', 'Il conto ha fondi attivi');
    const before = copy(a);
    a.archived = true;
    log('archive', 'account', id, before, copy(a));
  });
}
/** Elimina un conto creato per errore. Solo se non ha movimenti validi, fondi, riserve, scadenze o incassi collegati: altrimenti si archivia.
 *  I movimenti già ANNULLATI che lo riguardano vengono tolti con lui; ogni rimozione resta nel registro. */
export function deleteAccount(state, ctx, id) {
  return mutate(state, ctx, (s, log) => {
    const a = find(s.accounts, id, 'Conto');
    const b = s.settings.budget;
    req(b.accountId !== id && b.sourceAccountId !== id, 'conto_budget', 'È il conto del budget settimanale: cambialo prima in Budget');
    const live = (arr, f) => arr.filter(f).length;
    const blockers = [
      [live(s.transactions, (t) => t.accountId === id && t.status === 'posted'), 'movimenti'],
      [live(s.transfers, (t) => (t.fromAccountId === id || t.toAccountId === id) && t.status === 'posted'), 'trasferimenti'],
      [live(s.funds, (f) => f.accountId === id), 'fondi'],
      [live(s.allocations, (x) => x.accountId === id), 'riserve'],
      [live(s.planned, (p) => (p.accountId === id || p.toAccountId === id) && p.status === 'planned'), 'scadenze'],
      [live(s.receivables, (r) => r.accountId === id), 'incassi'],
      [live(s.invoiceTemplates, (t) => t.accountId === id), 'fatture ricorrenti'],
    ].filter(([n]) => n > 0);
    req(!blockers.length, 'conto_usato', `Il conto ha ancora ${blockers.map(([n, w]) => `${n} ${w}`).join(', ')}: non si può eliminare. Annulla quei movimenti oppure archivia il conto`);
    const drop = (key, f) => { s[key] = s[key].filter((x) => { if (!f(x)) return true; log('delete', key, x.id, copy(x), null, `Tolto insieme al conto "${a.name}"`); return false; }); };
    drop('transactions', (t) => t.accountId === id);
    drop('transfers', (t) => t.fromAccountId === id || t.toAccountId === id);
    drop('planned', (p) => p.accountId === id || p.toAccountId === id);
    drop('reconciliations', (r) => r.accountId === id);
    log('delete', 'account', id, copy(a), null, `Conto "${a.name}" eliminato`);
    s.accounts = s.accounts.filter((x) => x.id !== id);
  });
}
/** Riattiva un conto archiviato (tracciato nel registro). */
export function unarchiveAccount(state, ctx, id) {
  return mutate(state, ctx, (s, log) => {
    const a = find(s.accounts, id, 'Conto');
    req(a.archived, 'non_archiviato', 'Il conto non è archiviato');
    const before = copy(a);
    a.archived = false;
    log('unarchive', 'account', id, before, copy(a), 'Conto riattivato');
  });
}

// ─────────────────────────── Movimenti ───────────────────────────
function checkTxFields(s, ctx, t, snapExcludingId = null) {
  const acc = find(s.accounts, t.accountId, 'Conto');
  req(!acc.archived, 'conto_archiviato', 'Il conto è archiviato');
  req(isDate(t.date), 'data_non_valida', 'Data non valida');
  req(t.date <= ctx.today, 'data_futura', 'I movimenti effettivi non possono avere data futura (usa Incassi o Pianificazione per il futuro)');
  req(t.date >= acc.openingDate, 'data_prima_apertura', 'La data precede il saldo iniziale del conto');
  assertCents(t.cents);
  req(t.cents !== 0, 'importo_zero', 'L\'importo non può essere zero');
  if (t.kind === 'income') req(t.cents > 0, 'segno', 'Un\'entrata deve essere positiva');
  if (t.kind === 'expense' || t.kind === 'investment') req(t.cents < 0, 'segno', 'Un\'uscita deve essere negativa');
  if (t.categoryId != null) find(s.categories, t.categoryId, 'Categoria');
  if (t.fundId != null) {
    const f = find(s.funds, t.fundId, 'Fondo');
    req(t.kind === 'expense', 'fondo_solo_uscite', 'Solo le uscite possono attingere a un fondo');
    const snap = snapExcludingId ?? snapshot(s);
    const avail = snap.funds[f.id].byAccount[t.accountId] ?? 0;   // la spesa esce da QUESTO conto: serve riserva qui
    req(-t.cents <= avail, 'fondo_insufficiente', `Il fondo "${f.name}" ha solo ${formatEuro(avail)} riservati su ${acc.name}`);
  }
}

/**
 * Reintegro: se un fondo è collegato a un fondo "di reintegro" (refillFundId), ogni spesa PAGATA da quel fondo
 * (denaro anticipato) alza di pari importo l'obiettivo del fondo di reintegro. Il valore applicato è memorizzato sul
 * movimento (refillFundId/refillCents): modifica o annullamento lo riportano indietro esattamente.
 */
function syncRefill(s, t, log) {
  const f = t.status === 'posted' && t.kind === 'expense' && t.fundId ? s.funds.find((x) => x.id === t.fundId) : null;
  const wantId = f?.refillFundId ?? null;
  const want = wantId ? -t.cents : 0;
  const haveId = t.refillFundId ?? null, have = t.refillCents ?? 0;
  if (haveId === wantId && have === want) return;
  const bump = (id, delta, note) => {
    const rf = s.funds.find((x) => x.id === id);
    if (!rf || rf.kind !== 'goal' || !rf.goal || delta === 0) return;
    const before = copy(rf);
    rf.goal.targetCents = Math.max(0, (rf.goal.targetCents ?? 0) + delta);
    log('update', 'fund', rf.id, before, copy(rf), note);
  };
  if (haveId && have) bump(haveId, -have, 'Reintegro ricalcolato: movimento modificato o annullato');
  if (wantId && want) bump(wantId, want, `Reintegro: pagato dal fondo "${f.name}"`);
  if (wantId) { t.refillFundId = wantId; t.refillCents = want; } else { delete t.refillFundId; delete t.refillCents; }
}

export function addTransaction(state, ctx, { accountId, date = ctx.today, cents, kind, categoryId = null, fundId = null, note = '', receivableId = null, plannedId = null, weeklyBudget = null, budgetParts = null }) {
  return mutate(state, ctx, (s, log) => {
    req(['income', 'expense', 'investment', 'adjustment'].includes(kind), 'tipo', 'Tipo di movimento non valido');
    const t = { id: ctx.newId(), accountId, date, cents, kind, categoryId, fundId, receivableId, plannedId, note: cleanNote(note), status: 'posted', voidReason: null, createdAt: ctx.nowIso, updatedAt: ctx.nowIso, weeklyBudget: kind === 'expense' && typeof weeklyBudget === 'boolean' ? weeklyBudget : null };
    if (kind === 'expense' && budgetParts) { const why = checkBudgetParts(s, budgetParts, -cents); req(!why, 'ripartizione', why); t.budgetParts = budgetParts.map((q) => ({ week: q.week, cents: q.cents })); if (t.weeklyBudget == null) t.weeklyBudget = true; }
    checkTxFields(s, ctx, t);
    s.transactions.push(t);
    syncRefill(s, t, log);
    log('create', 'transaction', t.id, null, t);
    linkBudget(s, ctx, t, log);
    return t.id;
  });
}

/**
 * Se il budget è FINANZIATO (fondo), una spesa del budget attinge dal fondo:
 *  • il fondo copre tutto → la spesa è pagata dal fondo (il libero non cambia);
 *  • il fondo non basta (SFORO) → si usa quello che resta nel fondo e il resto esce dal libero: la settimana dopo il
 *    finanziamento si riduce dello sforo (regola di riporto del disavanzo).
 * Solo spese del conto budget, in categorie "nel budget", non legate a scadenze, dalla settimana corrente in poi.
 */
function linkBudget(s, ctx, t, log) {
  const b = s.settings.budget;
  if (!b.fundId || !b.accountId || b.weeklyCents <= 0 || t.kind !== 'expense' || t.fundId || (t.plannedId && t.weeklyBudget !== true)) return;
  if (t.date < b.startDate) return;
  if (!countsInWeeklyBudget(s, t)) return;
  const fund = s.funds.find((f) => f.id === b.fundId);
  if (!fund || fund.archived) return;
  const amount = -t.cents;
  const curWeek = weekStart(ctx.today, s.settings.weekStartsOn);
  const split = Array.isArray(t.budgetParts) && t.budgetParts.length > 0;
  const reserveAt = (accountId) => snapshot(s).funds[fund.id].byAccount[accountId] ?? 0;
  if (!split) {
    // Le spese dell'ULTIMA settimana (registrate dopo la mezzanotte) consumano ancora l'avanzo in attesa di quella settimana.
    if (t.date < curWeek && !(budgetPrevHold(s, ctx.today).cents > 0 && weekStart(t.date, s.settings.weekStartsOn) === addDays(curWeek, -7))) return;
    const avail = reserveAt(b.accountId);
    if (t.accountId !== b.accountId) {
      // Spesa di un ALTRO conto segnata come "budget settimanale": il fondo non può pagarla (il denaro esce da un altro conto),
      // ma la settimana la conta: si libera la riserva sul conto spese (quel denaro resta lì, ora libero). Reversibile.
      const rel = Math.min(avail, amount);
      if (rel > 0) {
        const al = pushAllocation(s, ctx, fund.id, -rel, 'release', 'Spesa budget da un altro conto', null, b.accountId);
        t.budgetReleaseCents = rel;
        log('release', 'allocation', al.id, null, al, `Spesa del budget pagata da un altro conto: liberati ${formatEuro(rel)} sul conto spese`);
      }
      return;
    }
    if (avail >= amount) { t.fundId = fund.id; return; }
    if (avail > 0) {
      // Sforo: la parte coperta dal fondo viene "consumata" liberandola, il resto era già libero.
      const al = pushAllocation(s, ctx, fund.id, -avail, 'release', 'Budget esaurito: sforo', null, b.accountId);
      log('release', 'allocation', al.id, null, al, `Sforo del budget: usati ${formatEuro(avail)} del fondo, ${formatEuro(amount - avail)} dal denaro libero`);
    }
    return;
  }
  // SPESA RIPARTITA su più settimane: per ogni quota si libera la riserva giusta (settimana corrente → conto spese, settimane future → altri conti).
  const released = {};
  const take = (accountId, cents, note) => {
    const rel = Math.min(reserveAt(accountId), cents);
    if (rel <= 0) return 0;
    const al = pushAllocation(s, ctx, fund.id, -rel, 'release', note, null, accountId);
    log('release', 'allocation', al.id, null, al, `${note}: liberati ${formatEuro(rel)}`);
    released[accountId] = (released[accountId] ?? 0) + rel;
    return rel;
  };
  for (const q of t.budgetParts) {
    if (q.week < curWeek) continue;                                   // settimana passata: conta nello storico, nessuna riserva da muovere
    let left = q.cents;
    if (q.week === curWeek) left -= take(b.accountId, left, 'Spesa budget (quota della settimana corrente)');
    else {
      const others = Object.entries(snapshot(s).funds[fund.id].byAccount).filter(([id, c]) => id !== b.accountId && c > 0).sort((x, y) => y[1] - x[1]);
      for (const [id] of others) { if (left <= 0) break; left -= take(id, left, `Spesa budget (quota della settimana ${q.week})`); }
    }
  }
  const list = Object.entries(released).map(([accountId, cents]) => ({ accountId, cents }));
  if (list.length) t.budgetReleased = list;
}
/** Chiude la settimana scorsa: l'avanzo ancora riservato sul conto spese torna libero. Da fare quando hai registrato anche le ultime spese. */
export function closeBudgetWeek(state, ctx) {
  return mutate(state, ctx, (s, log) => {
    const b = s.settings.budget;
    req(b.fundId && b.accountId, 'non_attivo', 'Il budget non è finanziato');
    const hold = budgetPrevHold(s, ctx.today);
    req(hold.week, 'nessuna_settimana', 'Non c\'è una settimana da chiudere');
    const bb = copy(b);
    b.closedWeek = hold.week;
    if (hold.cents > 0) {
      const al = pushAllocation(s, ctx, b.fundId, -hold.cents, 'release', 'Budget: avanzo della settimana scorsa tornato libero', null, b.accountId);
      log('release', 'allocation', al.id, null, al, `Avanzo della settimana del ${hold.week} rilasciato: ${formatEuro(hold.cents)}`);
    }
    log('update', 'budget', 'budget', bb, copy(b), `Settimana del ${hold.week} chiusa`);
    return { released: hold.cents, week: hold.week };
  });
}
/** Corregge A QUALE settimana si riferisce un "Rilascia" fatto a mano sul fondo budget (importo e denaro non cambiano). Tracciato nel registro. */
export function setBudgetReleaseWeek(state, ctx, allocationId, week) {
  return mutate(state, ctx, (s, log) => {
    const b = s.settings.budget;
    const al = find(s.allocations, allocationId, 'Allocazione');
    req(b.fundId && al.fundId === b.fundId && al.kind === 'release' && al.manual, 'non_applicabile', 'Vale solo per un rilascio fatto a mano dal fondo budget');
    req(isDate(week) && weekStart(week, s.settings.weekStartsOn) === week, 'settimana', 'Settimana non valida');
    req(week >= weekStart(b.startDate, s.settings.weekStartsOn), 'settimana', 'La settimana precede l\'inizio del budget');
    const before = copy(al);
    al.budgetWeek = week;
    log('update', 'allocation', al.id, before, copy(al), `Rilascio di ${formatEuro(-al.cents)} riferito alla settimana del ${week}`);
  });
}
/** Annulla/ricalcola una spesa che aveva liberato riserve del budget: le riserve tornano (nei limiti del libero di ciascun conto). */
function unreleaseBudget(s, ctx, t, log) {
  const list = [...(t.budgetReleased ?? [])];
  if (t.budgetReleaseCents) list.push({ accountId: s.settings.budget.accountId, cents: t.budgetReleaseCents });
  delete t.budgetReleased; delete t.budgetReleaseCents;
  const b = s.settings.budget;
  if (!list.length || !b.fundId || !s.funds.some((f) => f.id === b.fundId && !f.archived)) return;
  for (const { accountId, cents } of list) {
    const back = Math.min(cents, Math.max(0, snapshot(s).freeByAccount[accountId] ?? 0));
    if (back > 0) {
      const al = pushAllocation(s, ctx, b.fundId, back, 'assign', 'Spesa budget modificata o annullata: riserva ripristinata', null, accountId);
      log('allocate', 'allocation', al.id, null, al, `Riserva del budget ripristinata: ${formatEuro(back)}`);
    }
  }
}

export function updateTransaction(state, ctx, id, patch) {
  return mutate(state, ctx, (s, log) => {
    const t = find(s.transactions, id, 'Movimento');
    req(t.status === 'posted', 'annullato', 'Il movimento è annullato e non modificabile');
    const before = copy(t);
    const allowed = ['accountId', 'date', 'cents', 'categoryId', 'fundId', 'note', 'weeklyBudget', 'budgetParts'];
    for (const k of Object.keys(patch)) {
      req(allowed.includes(k), 'campo_non_modificabile', `Campo non modificabile: ${k}`);
    }
    if (patch.weeklyBudget !== undefined) req(patch.weeklyBudget === null || typeof patch.weeklyBudget === 'boolean', 'flag', 'Valore del flag budget non valido');
    unreleaseBudget(s, ctx, t, log);
    // Un collegamento AUTOMATICO al fondo budget viene rifatto dopo la modifica (importo/conto/categoria possono cambiare).
    const budgetLinked = t.fundId && t.fundId === s.settings.budget.fundId && patch.fundId === undefined;
    if (budgetLinked) t.fundId = null;
    // Per verificare la disponibilità del fondo escludiamo il movimento stesso.
    t.status = 'void';
    const snapWithout = snapshot(s);
    t.status = 'posted';
    Object.assign(t, patch);
    if (patch.budgetParts !== undefined) {
      if (patch.budgetParts === null) delete t.budgetParts;
      else { const why = checkBudgetParts(s, patch.budgetParts, -t.cents); req(!why, 'ripartizione', why); t.budgetParts = patch.budgetParts.map((q) => ({ week: q.week, cents: q.cents })); }
    } else if (patch.cents !== undefined && t.budgetParts) delete t.budgetParts;   // importo cambiato: la ripartizione non vale più
    if (patch.note !== undefined) t.note = cleanNote(patch.note);
    t.updatedAt = ctx.nowIso;
    checkTxFields(s, ctx, t, snapWithout);
    if (t.receivableId) {
      const r = find(s.receivables, t.receivableId, 'Incasso');
      r.receivedCents = t.cents; r.receivedDate = t.date; r.accountId = t.accountId;
    }
    syncRefill(s, t, log);
    log('update', 'transaction', id, before, copy(t));
    if (budgetLinked || (!t.fundId && ['cents', 'weeklyBudget', 'accountId', 'categoryId', 'date', 'budgetParts'].some((k) => patch[k] !== undefined))) linkBudget(s, ctx, t, log);
  });
}

/** Annullando un movimento di una scadenza RICORRENTE già eseguita, la scadenza torna alla data che era stata chiusa (se non è stata cambiata nel frattempo). */
function reopenRecurringPlanned(s, t, log) {
  if (!t.plannedId || !t.plannedDueDate) return;
  const p = s.planned.find((x) => x.id === t.plannedId);
  if (!p || p.status !== 'planned' || p.recurrence === 'none') return;
  const step = { monthly: 1, quarterly: 3, yearly: 12 };
  const after = p.recurrence === 'weekly' ? addDays(t.plannedDueDate, 7) : addMonths(t.plannedDueDate, step[p.recurrence], p.anchorDay);
  if (p.dueDate !== after) return;
  const pb = copy(p);
  p.dueDate = t.plannedDueDate;
  log('reopen', 'planned', p.id, pb, copy(p), 'Movimento annullato: la scadenza torna alla data originale');
}
/** Le correzioni non cancellano: il movimento resta nello storico come "annullato" con motivo. */
export function voidTransaction(state, ctx, id, reason) {
  return mutate(state, ctx, (s, log) => {
    const t = find(s.transactions, id, 'Movimento');
    req(t.status === 'posted', 'annullato', 'Movimento già annullato');
    const before = copy(t);
    t.status = 'void';
    t.voidReason = needReason(reason);
    t.updatedAt = ctx.nowIso;
    unreleaseBudget(s, ctx, t, log);
    syncRefill(s, t, log);
    log('void', 'transaction', id, before, copy(t), t.voidReason);
    if (t.receivableId) {
      const r = s.receivables.find((x) => x.id === t.receivableId);
      if (r && (r.status === 'received' || r.status === 'partial')) {
        const rb = copy(r);
        const rest = s.transactions.filter((x) => x.receivableId === r.id && x.status === 'posted' && x.id !== t.id);
        const got = rest.reduce((a, x) => a + x.cents, 0);
        if (!rest.length) { r.status = 'expected'; r.receivedTxId = null; r.receivedCents = null; r.receivedDate = null; }
        else { r.status = got >= r.expectedCents ? 'received' : 'partial'; r.receivedCents = got; r.receivedTxId = rest.at(-1).id; r.receivedDate = rest.at(-1).date; }
        log('reopen', 'receivable', r.id, rb, copy(r), 'Movimento di incasso annullato');
      }
    }
    if (t.plannedId) {
      const p = s.planned.find((x) => x.id === t.plannedId);
      if (p && p.status === 'done') {
        const pb = copy(p);
        p.status = 'planned';
        const f = p.fundId && s.funds.find((x) => x.id === p.fundId);
        if (f && f.archived && f.plannedId === p.id) f.archived = false;
        log('reopen', 'planned', p.id, pb, copy(p), 'Movimento di acquisto annullato');
      }
    }
    reopenRecurringPlanned(s, t, log);
  });
}

// ───────────────────────── Trasferimenti ─────────────────────────
// Un trasferimento NON è un'entrata né un'uscita: vive in una collezione separata e sposta solo denaro tra conti.
export function addTransfer(state, ctx, { fromAccountId, toAccountId, cents, date = ctx.today, note = '', purpose = null, weeklyBudget = false }) {
  return mutate(state, ctx, (s, log) => {
    const a = find(s.accounts, fromAccountId, 'Conto di origine');
    const b = find(s.accounts, toAccountId, 'Conto di destinazione');
    req(a.id !== b.id, 'stesso_conto', 'Origine e destinazione devono essere diverse');
    req(!a.archived && !b.archived, 'conto_archiviato', 'Un conto è archiviato');
    assertCents(cents);
    req(cents > 0, 'importo', 'L\'importo deve essere positivo');
    req(isDate(date) && date <= ctx.today, 'data_non_valida', 'Data non valida o futura');
    req(date >= a.openingDate && date >= b.openingDate, 'data_prima_apertura', 'La data precede il saldo iniziale di un conto');
    const t = { id: ctx.newId(), fromAccountId, toAccountId, cents, date, note: cleanNote(note), purpose: ['fund', 'saving', 'investment'].includes(purpose) ? purpose : null, fundId: null, plannedId: null, status: 'posted', voidReason: null, createdAt: ctx.nowIso };
    s.transfers.push(t);
    // "Prendili dal budget settimanale": il trasferimento conta come SPESO della settimana e la riserva del budget sul conto spese scende
    // della stessa cifra (il denaro esce dal conto). Solo dal conto spese del budget finanziato. Reversibile (annullando il trasferimento).
    if (weeklyBudget === true) {
      const bu = s.settings.budget;
      req(bu.fundId && bu.accountId === fromAccountId && bu.weeklyCents > 0, 'budget_non_applicabile', 'Il budget settimanale si può usare solo per un trasferimento dal conto spese del budget finanziato');
      t.weeklyBudget = true;
      if (date >= weekStart(ctx.today, s.settings.weekStartsOn) && date >= bu.startDate) {
        const avail = snapshot(s).funds[bu.fundId].byAccount[bu.accountId] ?? 0;
        const rel = Math.min(avail, cents);
        if (rel > 0) {
          const al = pushAllocation(s, ctx, bu.fundId, -rel, 'release', 'Trasferimento preso dal budget settimanale', null, bu.accountId);
          t.budgetReleaseCents = rel;
          log('release', 'allocation', al.id, null, al, `Trasferimento preso dal budget: liberati ${formatEuro(rel)} sul conto spese`);
        }
      }
    }
    log('create', 'transfer', t.id, null, t);
    return t.id;
  });
}
export function voidTransfer(state, ctx, id, reason) {
  return mutate(state, ctx, (s, log) => {
    const t = find(s.transfers, id, 'Trasferimento');
    req(t.status === 'posted', 'annullato', 'Trasferimento già annullato');
    const before = copy(t);
    t.status = 'void';
    t.voidReason = needReason(reason);
    log('void', 'transfer', id, before, copy(t), t.voidReason);
    reopenRecurringPlanned(s, t, log);
    if (t.budgetReleaseCents) {                         // trasferimento preso dal budget: la riserva torna (nei limiti del libero)
      const bu = s.settings.budget, rel = t.budgetReleaseCents;
      delete t.budgetReleaseCents;
      if (bu.fundId && bu.accountId === t.fromAccountId) {
        const back = Math.min(rel, Math.max(0, snapshot(s).freeByAccount[bu.accountId] ?? 0));
        if (back > 0) { const al = pushAllocation(s, ctx, bu.fundId, back, 'assign', 'Trasferimento annullato: riserva del budget ripristinata', null, bu.accountId); log('allocate', 'allocation', al.id, null, al, `Riserva del budget ripristinata: ${formatEuro(back)}`); }
      }
    }
    // Un bonifico fatto per un fondo ha spostato anche la riserva: annullandolo, la riserva torna sul conto di origine
    // (dove sono di nuovo i soldi). Senza questo il vincolo resterebbe sul conto di destinazione, che non ha più il denaro.
    if (t.purpose === 'fund' && t.fundId) {
      const f = s.funds.find((x) => x.id === t.fundId);
      if (f) {
        const back = Math.min(t.cents, Math.max(0, reserveAt(s, f.id, t.toAccountId)));
        if (back > 0) {
          const moveId = ctx.newId();
          const o = pushAllocation(s, ctx, f.id, -back, 'move', 'Bonifico annullato', moveId, t.toAccountId);
          const i = pushAllocation(s, ctx, f.id, back, 'move', 'Bonifico annullato', moveId, t.fromAccountId);
          log('move', 'allocation', moveId, o, i, `Bonifico annullato: la riserva di "${f.name}" torna sul conto di origine`);
        }
      }
    }
  });
}
/** Un bonifico non può togliere a un conto più di quanto ha: quasi sempre indica un errore (es. un bonifico mai fatto o già annullato). */
function assertCovered(s, from, cents) {
  if (from.balanceUnknown) return;
  const bal = snapshot(s).balances[from.id];
  req(bal >= cents, 'saldo_insufficiente', `Su ${from.name} risultano solo ${formatEuro(bal)}: il bonifico di ${formatEuro(cents)} non può essere registrato. Controlla il saldo reale del conto o annulla l'operazione precedente.`);
}

// ───────────────────── Fondi virtuali e allocazioni ─────────────────────
// Le allocazioni NON muovono denaro in banca: sono vincoli contabili interni a un conto.
const DEF_FUND_LOOK = { tax: ['amber', '🧾'], goal: ['indigo', '⭐'], planned: ['purple', '🛍️'], reserve: ['gray', '💰'] };
export function addFund(state, ctx, { name, kind = 'reserve', accountId, goal = null, color = null, icon = null, parentId = null, provisional = false, origin = null, refillFundId = null }) {
  return mutate(state, ctx, (s, log) => {
    req(['goal', 'tax', 'reserve'].includes(kind), 'tipo_fondo', 'Tipo di fondo non valido');
    const acc = find(s.accounts, accountId, 'Conto');
    req(!acc.archived, 'conto_archiviato', 'Il conto è archiviato');
    const f = { id: ctx.newId(), name: needName(name), kind, accountId, goal: kind === 'goal' ? (goal ? { minCents: null, ...goal } : null) : null, plannedId: null, archived: false, createdAt: ctx.nowIso, parentId, provisional: !!provisional, origin, refillFundId: refillFundId ?? null, color: color && COLOR_KEYS.includes(color) ? color : DEF_FUND_LOOK[kind][0], icon: icon ? String(icon).slice(0, 12) : DEF_FUND_LOOK[kind][1] };
    s.funds.push(f);
    log('create', 'fund', f.id, null, f);
    return f.id;
  });
}
export function updateFund(state, ctx, id, { name, goal, color, icon, refillFundId }) {
  return mutate(state, ctx, (s, log) => {
    const f = find(s.funds, id, 'Fondo');
    const before = copy(f);
    if (name !== undefined) f.name = needName(name);
    if (color !== undefined && COLOR_KEYS.includes(color)) f.color = color;
    if (icon !== undefined && icon) f.icon = String(icon).slice(0, 12);
    if (goal !== undefined) { req(f.kind === 'goal', 'non_obiettivo', 'Solo gli obiettivi hanno un importo target'); f.goal = goal; }
    if (refillFundId !== undefined) {
      if (refillFundId) { const rf = find(s.funds, refillFundId, 'Fondo di reintegro'); req(rf.kind === 'goal' && !rf.archived && rf.id !== f.id, 'reintegro_non_valido', 'Il fondo di reintegro deve essere un obiettivo attivo, diverso da questo fondo'); }
      f.refillFundId = refillFundId || null;
    }
    log('update', 'fund', id, before, copy(f));
  });
}

function pushAllocation(s, ctx, fundId, cents, kind, note, moveId = null, accountId = null, receivableId = null) {
  const f = s.funds.find((x) => x.id === fundId);
  const al = { id: ctx.newId(), fundId, accountId: accountId ?? f.accountId, cents, date: ctx.today, kind, moveId, note: cleanNote(note), createdAt: ctx.nowIso, receivableId };
  s.allocations.push(al);
  return al;
}
const reserveAt = (s, fundId, accountId) => snapshot(s).funds[fundId].byAccount[accountId] ?? 0;
/** Rilascia al denaro libero tutta la riserva del fondo, conto per conto. */
function releaseAll(s, ctx, f, log, note) {
  const by = snapshot(s).funds[f.id].byAccount;
  for (const [acc, c] of Object.entries(by)) {
    if (c <= 0) continue;
    const al = pushAllocation(s, ctx, f.id, -c, 'release', note, null, acc);
    log('release', 'allocation', al.id, null, al, `Rilasciati ${formatEuro(c)} da "${f.name}" (${note})`);
  }
}
const accName = (s, id) => s.accounts.find((a) => a.id === id)?.name ?? '—';

/**
 * Assegna denaro LIBERO di un conto a un fondo. È un vincolo VIRTUALE: non muove nulla in banca.
 * `accountId` = conto che contiene il denaro (di default il conto di riferimento del fondo).
 */
export function assignToFund(state, ctx, fundId, cents, note = '', accountId = null) {
  return mutate(state, ctx, (s, log) => {
    const f = find(s.funds, fundId, 'Fondo');
    req(!f.archived, 'fondo_archiviato', 'Il fondo è archiviato');
    const acc = find(s.accounts, accountId ?? f.accountId, 'Conto');
    req(acc.type !== 'investment', 'conto_investimento', 'Non si riserva denaro su un conto di investimento: non è liquidità');
    assertCents(cents);
    req(cents > 0, 'importo', 'L\'importo deve essere positivo');
    const free = snapshot(s).freeByAccount[acc.id];
    req(cents <= free, 'libero_insufficiente', `Denaro libero insufficiente su ${acc.name}: disponibili ${formatEuro(free)}`);
    const al = pushAllocation(s, ctx, fundId, cents, 'assign', note, null, acc.id);
    log('allocate', 'allocation', al.id, null, al, `Assegnati ${formatEuro(cents)} a "${f.name}" su ${acc.name} (movimento virtuale, nessun bonifico)`);
  });
}
export function releaseFromFund(state, ctx, fundId, cents, note = '', accountId = null, { budgetWeek = null } = {}) {
  return mutate(state, ctx, (s, log) => {
    const f = find(s.funds, fundId, 'Fondo');
    assertCents(cents);
    req(cents > 0, 'importo', 'L\'importo deve essere positivo');
    const by = snapshot(s).funds[fundId].byAccount;
    // Senza conto indicato: preferisce il conto di riferimento, poi quello con più riserva.
    const acc = accountId ?? ((by[f.accountId] ?? 0) >= cents ? f.accountId : Object.entries(by).sort((x, y) => y[1] - x[1])[0]?.[0]);
    const avail = acc ? (by[acc] ?? 0) : 0;
    req(cents <= avail, 'disponibile_insufficiente', `Su quel conto il fondo ha riservato solo ${formatEuro(avail)}`);
    const al = pushAllocation(s, ctx, fundId, -cents, 'release', note, null, acc);
    al.manual = true;                                   // rilascio fatto dall'utente: sul fondo budget riduce il budget di UNA settimana
    if (fundId === s.settings.budget.fundId) {
      const w = budgetWeek ?? weekStart(ctx.today, s.settings.weekStartsOn);
      req(weekStart(w, s.settings.weekStartsOn) === w && w >= weekStart(ctx.today, s.settings.weekStartsOn), 'settimana', 'Scegli la settimana corrente o una futura');
      al.budgetWeek = w;
    }
    log('release', 'allocation', al.id, null, al, `Rilasciati ${formatEuro(cents)} da "${f.name}" al denaro libero di ${accName(s, acc)}`);
  });
}
/** Rimette nel budget un "Rilascia" fatto per errore: riserva di nuovo la stessa cifra (dal libero di quel conto) e la settimana torna com'era. Non rifinanzia altro. */
export function restoreBudgetRelease(state, ctx, allocationId) {
  return mutate(state, ctx, (s, log) => {
    const o = find(s.allocations, allocationId, 'Rilascio');
    req(o.fundId === s.settings.budget.fundId && o.kind === 'release' && o.manual, 'non_rilascio', 'Non è un rilascio del budget fatto a mano');
    req(!s.allocations.some((x) => x.restores === o.id), 'gia_rimesso', 'Questo rilascio è già stato rimesso');
    const cents = -o.cents;
    const free = snapshot(s).freeByAccount[o.accountId] ?? 0;
    req(cents <= free, 'libero_insufficiente', `Su ${accName(s, o.accountId)} il libero è ${formatEuro(Math.max(0, free))}: non bastano per rimettere ${formatEuro(cents)}`);
    const al = pushAllocation(s, ctx, o.fundId, cents, 'assign', 'Budget: rilascio rimesso', null, o.accountId);
    al.restores = o.id;
    log('allocate', 'allocation', al.id, null, al, `Rimessi ${formatEuro(cents)} nel budget (rilascio del ${o.date} annullato)`);
  });
}
/** Sposta riserva da un fondo a un altro SULLO STESSO CONTO (virtuale). */
export function moveBetweenFunds(state, ctx, fromFundId, toFundId, cents, note = '', accountId = null) {
  return mutate(state, ctx, (s, log) => {
    const a = find(s.funds, fromFundId, 'Fondo di origine');
    const b = find(s.funds, toFundId, 'Fondo di destinazione');
    req(a.id !== b.id, 'stesso_fondo', 'Scegli due fondi diversi');
    req(!b.archived, 'fondo_archiviato', 'Il fondo di destinazione è archiviato');
    assertCents(cents);
    req(cents > 0, 'importo', 'L\'importo deve essere positivo');
    const by = snapshot(s).funds[a.id].byAccount;
    const acc = accountId ?? ((by[a.accountId] ?? 0) >= cents ? a.accountId : Object.entries(by).sort((x, y) => y[1] - x[1])[0]?.[0]);
    const avail = acc ? (by[acc] ?? 0) : 0;
    req(cents <= avail, 'disponibile_insufficiente', `Nel fondo di origine, su quel conto, sono riservati solo ${formatEuro(avail)}`);
    const moveId = ctx.newId();
    const o = pushAllocation(s, ctx, a.id, -cents, 'move', note, moveId, acc);
    const i = pushAllocation(s, ctx, b.id, cents, 'move', note, moveId, acc);
    log('move', 'allocation', moveId, o, i, `Spostati ${formatEuro(cents)} da "${a.name}" a "${b.name}" su ${accName(s, acc)}`);
  });
}
/**
 * Applica in blocco (atomico) un piano di allocazione: o tutto o niente.
 * Ogni voce è {fundId, cents, accountId}: assegna denaro libero di `accountId` al fondo.
 * NON crea mai trasferimenti bancari: se il fondo "abita" su un altro conto, il bonifico resta da confermare.
 */
export function applyAllocationPlan(state, ctx, items, note = 'Allocazione suggerita') {
  return mutate(state, ctx, (s, log) => {
    req(Array.isArray(items), 'piano', 'Piano non valido');
    for (const it of items) {
      if (!it.cents) continue;
      const f = find(s.funds, it.fundId, 'Fondo');
      req(!f.archived, 'fondo_archiviato', `Il fondo "${f.name}" è archiviato`);
      assertCents(it.cents);
      req(it.cents > 0, 'importo', 'Importo non valido nel piano');
      const acc = find(s.accounts, it.accountId ?? it.fromAccountId ?? f.accountId, 'Conto');
      const free = snapshot(s).freeByAccount[acc.id];
      req(it.cents <= free, 'libero_insufficiente', `Denaro libero insufficiente su ${acc.name} per "${f.name}": disponibili ${formatEuro(free)}`);
      if (it.receivableId) find(s.receivables, it.receivableId, 'Incasso');
      const al = pushAllocation(s, ctx, f.id, it.cents, 'assign', note, null, acc.id, it.receivableId ?? null);
      log('allocate', 'allocation', al.id, null, al, `Assegnati ${formatEuro(it.cents)} a "${f.name}" su ${acc.name} (virtuale${acc.id !== f.accountId ? `: bonifico verso ${accName(s, f.accountId)} da confermare` : ''})`);
    }
  });
}
/**
 * L'utente CONFERMA di aver eseguito il bonifico in banca: solo ora nasce il trasferimento reale
 * (collezione `transfers`, scopo "fondo") e la riserva segue il denaro sul conto di destinazione.
 */
export function confirmFundTransfer(state, ctx, { fundId, fromAccountId, toAccountId, cents, date = ctx.today }) {
  return mutate(state, ctx, (s, log) => {
    const f = find(s.funds, fundId, 'Fondo');
    const from = find(s.accounts, fromAccountId, 'Conto di origine');
    const to = find(s.accounts, toAccountId, 'Conto di destinazione');
    req(from.id !== to.id, 'stesso_conto', 'Origine e destinazione devono essere diverse');
    assertCents(cents);
    req(cents > 0, 'importo', 'L\'importo deve essere positivo');
    req(isDate(date) && date <= ctx.today, 'data_non_valida', 'Data non valida o futura');
    req(date >= from.openingDate && date >= to.openingDate, 'data_prima_apertura', 'La data precede il saldo iniziale di un conto');
    assertCovered(s, from, cents);
    const reserved = reserveAt(s, f.id, from.id);
    req(cents <= reserved, 'riserva_insufficiente', `Su ${from.name} il fondo "${f.name}" ha riservato solo ${formatEuro(reserved)}`);
    const tr = { id: ctx.newId(), fromAccountId: from.id, toAccountId: to.id, cents, date, note: `Bonifico per "${f.name}"`, purpose: 'fund', fundId: f.id, plannedId: null, status: 'posted', voidReason: null, createdAt: ctx.nowIso };
    s.transfers.push(tr);
    log('create', 'transfer', tr.id, null, tr, `Bonifico CONFERMATO dall'utente: ${from.name} → ${to.name}`);
    const moveId = ctx.newId();
    const o = pushAllocation(s, ctx, f.id, -cents, 'move', `Bonifico verso ${to.name}`, moveId, from.id);
    const i = pushAllocation(s, ctx, f.id, cents, 'move', `Bonifico da ${from.name}`, moveId, to.id);
    log('move', 'allocation', moveId, o, i, `La riserva di "${f.name}" segue il denaro su ${to.name}`);
    return tr.id;
  });
}
export function closeFund(state, ctx, id) {
  return mutate(state, ctx, (s, log) => {
    const f = find(s.funds, id, 'Fondo');
    const p = f.plannedId && s.planned.find((x) => x.id === f.plannedId);
    req(!(p && p.status === 'planned'), 'fondo_collegato', 'Il fondo è collegato a un acquisto programmato attivo');
    req(!s.settings.taxRules.some((r) => r.fundId === id), 'fondo_in_regola', 'Il fondo è usato da una regola fiscale');
    req(s.settings.taxProfile.fundId !== id, 'fondo_in_regola', 'Il fondo è usato dal profilo fiscale');
    req(s.settings.budget.fundId !== id, 'fondo_in_regola', 'Il fondo è il budget settimanale: disattivalo dalle impostazioni del budget');
    releaseAll(s, ctx, f, log, 'chiusura fondo');
    const before = copy(f);
    f.archived = true;
    log('archive', 'fund', id, before, copy(f));
  });
}
/** Cambia il conto di riferimento del fondo e, con un bonifico confermato, sposta tutta la riserva esistente. */
/** "Il denaro è già dove deve stare": cambia SOLO il conto di destinazione del fondo, senza muovere denaro (le riserve sono virtuali). */
export function setFundAccount(state, ctx, id, accountId) {
  return mutate(state, ctx, (s, log) => {
    const f = find(s.funds, id, 'Fondo');
    const to = find(s.accounts, accountId, 'Conto');
    req(f.id !== s.settings.budget.fundId, 'fondo_budget', 'Per il budget usa "Cambia" conto spese');
    req(!to.archived && to.type !== 'investment', 'conto', 'Scegli un conto attivo (non di investimento)');
    req(f.accountId !== to.id, 'stesso_conto', 'Il fondo è già su questo conto');
    const before = copy(f);
    f.accountId = to.id;
    log('update', 'fund', id, before, copy(f), `Destinazione del fondo spostata su ${to.name} (nessun denaro mosso)`);
  });
}
/** "Non serve il bonifico": il fondo può restare spalmato su più conti (le riserve sono virtuali). Non si muove denaro e l'app non propone più bonifici per questo fondo. */
export function setFundNoTransfer(state, ctx, id, on) {
  return mutate(state, ctx, (s, log) => {
    const f = find(s.funds, id, 'Fondo');
    req(f.id !== s.settings.budget.fundId, 'fondo_budget', 'Per il budget usa "Cambia" conto spese');
    const before = copy(f);
    f.noTransfer = !!on;
    log('update', 'fund', id, before, copy(f), on ? 'Bonifici non richiesti: il fondo resta sui conti dove sono le riserve' : 'Bonifici di nuovo richiesti per questo fondo');
  });
}
export function relocateFund(state, ctx, id, newAccountId, { onlyFrom = null } = {}) {
  return mutate(state, ctx, (s, log) => {
    const f = find(s.funds, id, 'Fondo');
    const to = find(s.accounts, newAccountId, 'Conto di destinazione');
    const same = f.accountId === to.id;                  // stesso conto del fondo: si portano qui solo le parti spuntate (il conto di riferimento non cambia)
    req(!to.archived, 'conto', 'Scegli un conto attivo');
    req(!same || (onlyFrom && onlyFrom.length), 'nessuna_parte', 'Spunta almeno una parte da portare su questo conto');
    const b = s.settings.budget;
    const isBudget = f.id === b.fundId && !same;
    let moved = 0;
    // Si sposta (con un bonifico registrato PER CIASCUN conto) solo la parte riservata su conti diversi dalla destinazione e, se indicato, tra quelli scelti.
    for (const [acc, c] of Object.entries(snapshot(s).funds[id].byAccount)) {
      if (acc === to.id || c <= 0) continue;
      if (onlyFrom && !onlyFrom.includes(acc)) continue;
      const from = find(s.accounts, acc, 'Conto di origine');
      req(ctx.today >= to.openingDate && ctx.today >= from.openingDate, 'data_prima_apertura', 'Un conto non era ancora aperto');
      assertCovered(s, from, c);
      const tr = { id: ctx.newId(), fromAccountId: acc, toAccountId: to.id, cents: c, date: ctx.today, note: `Spostamento fondo "${f.name}"`, purpose: 'fund', fundId: f.id, plannedId: null, status: 'posted', voidReason: null, createdAt: ctx.nowIso };
      s.transfers.push(tr); moved++;
      log('create', 'transfer', tr.id, null, tr, 'Bonifico confermato dall\'utente collegato allo spostamento del fondo');
      const moveId = ctx.newId();
      pushAllocation(s, ctx, f.id, -c, 'move', 'Spostamento fondo', moveId, acc);
      pushAllocation(s, ctx, f.id, c, 'move', 'Spostamento fondo', moveId, to.id);
    }
    if (same) { req(moved > 0, 'nessuna_parte', 'Le parti scelte non hanno nulla da spostare su questo conto'); return; }
    const before = copy(f);
    f.accountId = to.id;
    log('relocate', 'fund', id, before, copy(f));
    if (isBudget) {                                      // il conto spese del budget segue il fondo, altrimenti le spese non lo consumerebbero
      const bb = copy(b);
      b.accountId = to.id;
      if (b.sourceAccountId === to.id) b.sourceAccountId = null;
      log('update', 'budget', 'budget', bb, copy(b), 'Conto spese del budget cambiato');
    }
  });
}

// ───────────────────────── Incassi professionali ─────────────────────────
export function addReceivable(state, ctx, { client, description = '', expectedCents, expectedDate, accountId, reserveCents = null }) {
  return mutate(state, ctx, (s, log) => {
    find(s.accounts, accountId, 'Conto');
    assertCents(expectedCents);
    req(expectedCents > 0, 'importo', 'L\'importo atteso deve essere positivo');
    req(isDate(expectedDate), 'data_non_valida', 'Data non valida');
    const r = { id: ctx.newId(), client: needName(client), description: clean(description, 200), expectedCents, expectedDate, accountId, status: 'expected', receivedTxId: null, receivedCents: null, receivedDate: null, cancelReason: null, createdAt: ctx.nowIso, templateKey: null, invoiceDate: null, reserveCents: reserveCents ?? null };
    s.receivables.push(r);
    log('create', 'receivable', r.id, null, r);
    return r.id;
  });
}
/**
 * Modifica di un incasso atteso/parziale. Se cambia l'IMPORTO DEFINITIVO della fattura e c'è una riserva fissa,
 * `reserveMode` decide: 'keep' (mantiene la riserva fissa, predefinito) · 'proportional' (stessa percentuale sul nuovo
 * importo) · 'theoretical' (stima del profilo fiscale). Cambia SOLO questa fattura: la regola futura del cliente
 * (fattura ricorrente) non viene mai modificata da qui.
 */
export function updateReceivable(state, ctx, id, patch) {
  return mutate(state, ctx, (s, log) => {
    const r = find(s.receivables, id, 'Incasso');
    req(r.status === 'expected' || r.status === 'partial', 'non_modificabile', 'Si possono modificare solo gli incassi ancora attesi o parziali');
    const before = copy(r);
    const oldExpected = r.expectedCents;
    if (patch.client !== undefined) r.client = needName(patch.client);
    if (patch.description !== undefined) r.description = clean(patch.description, 200);
    if (patch.expectedDate !== undefined) r.expectedDate = patch.expectedDate;
    if (patch.accountId !== undefined && r.status === 'expected') r.accountId = patch.accountId;
    if (patch.expectedCents !== undefined && patch.expectedCents !== oldExpected) {
      assertCents(patch.expectedCents);
      req(patch.expectedCents > 0, 'importo', 'L\'importo deve essere positivo');
      if (r.status === 'partial') req(patch.expectedCents > (r.receivedCents ?? 0), 'sotto_incassato', 'Il nuovo importo non supera quanto già incassato: usa "Chiudi con quanto incassato"');
      r.expectedCents = patch.expectedCents;
      if (patch.reserveCents === undefined && r.reserveCents != null) {
        const mode = patch.reserveMode ?? 'keep';
        req(['keep', 'proportional', 'theoretical'].includes(mode), 'modo', 'Scelta non valida per la riserva');
        if (mode === 'proportional') r.reserveCents = mulRatio(r.reserveCents, patch.expectedCents, oldExpected);
        else if (mode === 'theoretical') {
          const tp = s.settings.taxProfile;
          r.reserveCents = tp.enabled ? suggestedSetAside(patch.expectedCents, tp).setAside : mulRatio(r.reserveCents, patch.expectedCents, oldExpected);
        }
        r.reserveCents = Math.min(r.reserveCents, r.expectedCents);
      }
    }
    if (patch.reserveCents !== undefined) r.reserveCents = patch.reserveCents;
    log('update', 'receivable', id, before, copy(r), r.expectedCents !== oldExpected ? `Importo definitivo cambiato da ${formatEuro(oldExpected)} a ${formatEuro(r.expectedCents)}; riserva ${r.reserveCents == null ? 'non impostata' : formatEuro(r.reserveCents)} (${patch.reserveMode ?? 'keep'})` : '');
  });
}
export function cancelReceivable(state, ctx, id, reason) {
  return mutate(state, ctx, (s, log) => {
    const r = find(s.receivables, id, 'Incasso');
    req(r.status === 'expected', 'non_modificabile', 'Solo un incasso senza pagamenti può essere annullato (se è parziale usa "Chiudi con quanto incassato")');
    const before = copy(r);
    r.status = 'cancelled';
    r.cancelReason = needReason(reason);
    log('cancel', 'receivable', id, before, copy(r), r.cancelReason);
  });
}
/**
 * Registra un incasso (anche PARZIALE) con l'importo EFFETTIVO. Resta "parziale" finché il totale incassato
 * non raggiunge il previsto o finché non lo chiudi (`close`: saldo definitivo anche se inferiore).
 */
export function receiveReceivable(state, ctx, { id, date = ctx.today, cents, accountId, close = false }) {
  return mutate(state, ctx, (s, log) => {
    const r = find(s.receivables, id, 'Incasso');
    req(r.status === 'expected' || r.status === 'partial', 'non_atteso', 'L\'incasso è già chiuso o annullato');
    const accId = accountId ?? r.accountId;
    const prior = r.receivedCents ?? 0;
    const t = { id: ctx.newId(), accountId: accId, date, cents, kind: 'income', categoryId: 'cat_pro', fundId: null, receivableId: r.id, plannedId: null, note: cleanNote(`${r.client}${r.description ? ' — ' + r.description : ''}`), status: 'posted', voidReason: null, createdAt: ctx.nowIso, updatedAt: ctx.nowIso };
    checkTxFields(s, ctx, t);
    s.transactions.push(t);
    const before = copy(r);
    const total = prior + cents;
    r.status = close || total >= r.expectedCents ? 'received' : 'partial';
    r.receivedTxId = t.id; r.receivedCents = total; r.receivedDate = date;
    log('create', 'transaction', t.id, null, t, r.status === 'partial' ? 'Incasso professionale PARZIALE' : 'Incasso professionale ricevuto');
    const diff = total - r.expectedCents;
    log('receive', 'receivable', id, before, copy(r), r.status === 'partial' ? `Incassati ${formatEuro(total)} di ${formatEuro(r.expectedCents)}: restano ${formatEuro(r.expectedCents - total)}` : diff === 0 ? 'Importo come previsto' : `Importo definitivo diverso dal previsto: ${formatEuro(diff, { plus: true })}`);
    return t.id;
  });
}
/** Chiude una fattura parziale con quanto effettivamente incassato (importo definitivo inferiore). */
export function closeReceivable(state, ctx, id, note = '') {
  return mutate(state, ctx, (s, log) => {
    const r = find(s.receivables, id, 'Incasso');
    req(r.status === 'partial', 'non_parziale', 'Solo un incasso parziale può essere chiuso così');
    const before = copy(r);
    r.status = 'received';
    log('close', 'receivable', id, before, copy(r), `Chiusa con ${formatEuro(r.receivedCents)} su ${formatEuro(r.expectedCents)} previsti${note ? ': ' + clean(note, 200) : ''}`);
  });
}

// ───────────────────── Acquisti programmati / spese straordinarie ─────────────────────
export function addPlanned(state, ctx, { name, kind = 'purchase', cents, dueDate, priority = 2, accountId, fundMode = 'new', fundId = null, recurrence = 'none', categoryId = 'cat_other', autoPay = false, remindDays = 2, confirm = null, origin = null, toAccountId = null, autoExecute = false, fundingAccountId = null, leadDays = 0, weeklyBudget = false, budgetParts = null }) {
  return mutate(state, ctx, (s, log) => {
    find(s.accounts, accountId, 'Conto');
    if (weeklyBudget) req(s.settings.budget.fundId && kind !== 'investment' && !toAccountId, 'budget_non_applicabile', 'Il budget settimanale vale solo per una spesa e con il budget finanziato');
    if (fundingAccountId) find(s.accounts, fundingAccountId, 'Conto di accantonamento');
    req(Number.isInteger(leadDays) && leadDays >= 0 && leadDays <= 14, 'giorni', 'Giorni di anticipo da 0 a 14');
    assertCents(cents);
    req(cents > 0, 'importo', 'L\'importo deve essere positivo');
    req(isDate(dueDate), 'data_non_valida', 'Data non valida');
    const p = { id: ctx.newId(), name: needName(name), kind, cents, dueDate, anchorDay: Number(dueDate.slice(8)), priority, accountId, fundId: null, recurrence, status: 'planned', createdAt: ctx.nowIso, categoryId, autoPay: !!autoPay, remindDays, confirm, origin, toAccountId, autoExecute: !!autoExecute && !!toAccountId, fundingAccountId: fundingAccountId || null, leadDays, weeklyBudget: weeklyBudget === true ? true : null };
    if (p.weeklyBudget && budgetParts) { req(recurrence === 'none', 'ripartizione', 'La ripartizione su più settimane vale per una spesa singola'); const why = checkBudgetParts(s, budgetParts, cents); req(!why, 'ripartizione', why); p.budgetParts = budgetParts.map((q) => ({ week: q.week, cents: q.cents })); }
    if (fundMode === 'new' && !p.weeklyBudget) {
      const f = { id: ctx.newId(), name: `Per: ${p.name}`.slice(0, 80), kind: 'planned', accountId, goal: null, plannedId: p.id, archived: false, createdAt: ctx.nowIso, color: 'purple', icon: '🛍️', parentId: null, provisional: false, origin: null };
      s.funds.push(f);
      p.fundId = f.id;
      log('create', 'fund', f.id, null, f, 'Fondo creato automaticamente per l\'acquisto programmato');
    } else if (fundMode === 'existing') {
      const f = find(s.funds, fundId, 'Fondo');
      req(f.accountId === accountId, 'fondo_altro_conto', 'Il fondo appartiene a un altro conto');
      p.fundId = f.id;
    }
    s.planned.push(p);
    log('create', 'planned', p.id, null, p);
    return p.id;
  });
}
export function updatePlanned(state, ctx, id, patch) {
  return mutate(state, ctx, (s, log) => {
    const p = find(s.planned, id, 'Acquisto');
    req(p.status === 'planned', 'non_modificabile', 'Acquisto non più attivo');
    const before = copy(p);
    if (patch.name !== undefined) p.name = needName(patch.name);
    if (patch.cents !== undefined) p.cents = assertCents(patch.cents);
    if (patch.dueDate !== undefined) { p.dueDate = patch.dueDate; p.anchorDay = Number(patch.dueDate.slice(8)); if (p.confirm === 'date') p.confirm = null; }
    if (patch.priority !== undefined) p.priority = patch.priority;
    if (patch.categoryId !== undefined) p.categoryId = patch.categoryId;
    if (patch.autoPay !== undefined) p.autoPay = !!patch.autoPay;
    if (patch.remindDays !== undefined) p.remindDays = patch.remindDays;
    if (patch.recurrence !== undefined) p.recurrence = patch.recurrence;
    if (patch.toAccountId !== undefined) p.toAccountId = patch.toAccountId || null;
    if (patch.autoExecute !== undefined) p.autoExecute = !!patch.autoExecute && !!p.toAccountId;
    if (patch.accountId !== undefined && patch.accountId !== p.accountId) {   // cambia il conto da cui si paga: il fondo della voce lo segue
      const na = find(s.accounts, patch.accountId, 'Conto di pagamento');
      req(!na.archived && na.type !== 'investment', 'conto_non_valido', 'Scegli un conto liquido');
      const pf = p.fundId ? s.funds.find((x) => x.id === p.fundId && x.kind === 'planned' && x.plannedId === p.id) : null;
      if (pf) { const fb = copy(pf); pf.accountId = na.id; log('update', 'fund', pf.id, fb, copy(pf), 'Conto di pagamento della scadenza cambiato'); }
      p.accountId = na.id;
    }
    if (patch.fundingAccountId !== undefined) { if (patch.fundingAccountId) find(s.accounts, patch.fundingAccountId, 'Conto di accantonamento'); p.fundingAccountId = patch.fundingAccountId || null; }
    if (patch.weeklyBudget !== undefined) {
      req(patch.weeklyBudget === null || typeof patch.weeklyBudget === 'boolean', 'flag', 'Valore non valido');
      if (patch.weeklyBudget === true) req(s.settings.budget.fundId && p.kind !== 'investment' && !p.toAccountId && !p.fundId, 'budget_non_applicabile', 'Serve il budget finanziato, una spesa senza fondo collegato');
      p.weeklyBudget = patch.weeklyBudget === true ? true : null;
      if (!p.weeklyBudget) delete p.budgetParts;
    }
    if (patch.budgetParts !== undefined) {
      if (patch.budgetParts === null) delete p.budgetParts;
      else { req(p.weeklyBudget === true && p.recurrence === 'none', 'ripartizione', 'Serve una spesa singola "dal budget settimanale"'); const why = checkBudgetParts(s, patch.budgetParts, patch.cents ?? p.cents); req(!why, 'ripartizione', why); p.budgetParts = patch.budgetParts.map((q) => ({ week: q.week, cents: q.cents })); }
    } else if (patch.cents !== undefined && p.budgetParts) delete p.budgetParts;      // importo cambiato: la ripartizione non vale più
    if (patch.leadDays !== undefined) { req(Number.isInteger(patch.leadDays) && patch.leadDays >= 0 && patch.leadDays <= 14, 'giorni', 'Giorni di anticipo da 0 a 14'); p.leadDays = patch.leadDays; }
    if (!p.toAccountId) p.autoExecute = false;
    log('update', 'planned', id, before, copy(p));
  });
}
export function cancelPlanned(state, ctx, id, reason) {
  return mutate(state, ctx, (s, log) => {
    const p = find(s.planned, id, 'Acquisto');
    req(p.status === 'planned', 'non_modificabile', 'Acquisto non più attivo');
    const before = copy(p);
    p.status = 'cancelled';
    log('cancel', 'planned', id, before, copy(p), needReason(reason));
    const f = p.fundId && s.funds.find((x) => x.id === p.fundId);
    if (f && f.plannedId === p.id && !f.archived) {
      releaseAll(s, ctx, f, log, 'acquisto annullato');
      const fb = copy(f);
      f.archived = true;
      log('archive', 'fund', f.id, fb, copy(f));
    }
  });
}
const MONTHS_STEP = { monthly: 1, quarterly: 3, yearly: 12 };
export function completePlanned(state, ctx, { id, date = ctx.today, cents, accountId, categoryId = null, useFund = true, auto = false }) {
  return mutate(state, ctx, (s, log) => {
    const p = find(s.planned, id, 'Acquisto');
    req(p.status === 'planned', 'non_modificabile', 'Acquisto non più attivo');
    const amount = cents ?? p.cents;
    assertCents(amount);
    req(amount > 0, 'importo', 'Importo non valido');
    const before = copy(p);
    const tag = auto ? ' · eseguito automaticamente alla scadenza' : '';
    let doneId;
    if (p.toAccountId) {
      // Trasferimento INTERNO verso una tasca di investimento (es. PAC): non è una spesa e non è una entrata.
      const from = find(s.accounts, accountId ?? p.accountId, 'Conto di origine');
      const to = find(s.accounts, p.toAccountId, 'Conto di destinazione');
      req(to.type === 'investment', 'destinazione', 'La destinazione non è un conto di investimento');
      req(isDate(date) && date <= ctx.today, 'data_non_valida', 'Data non valida o futura');
      req(date >= from.openingDate && date >= to.openingDate, 'data_prima_apertura', 'La data precede il saldo iniziale di un conto');
      const pf0 = p.fundId ? s.funds.find((x) => x.id === p.fundId && x.kind === 'planned') : null;
      if (pf0) {                                           // la riserva destinata a questa scadenza viene consumata dal versamento
        const r = Math.min(snapshot(s).funds[pf0.id].byAccount[from.id] ?? 0, amount);
        if (r > 0) { const al = pushAllocation(s, ctx, pf0.id, -r, 'release', `Versamento eseguito: ${p.name}`, null, from.id); log('release', 'allocation', al.id, null, al, 'Riserva della scadenza consumata dal versamento'); }
      }
      const t = { id: ctx.newId(), fromAccountId: from.id, toAccountId: to.id, cents: amount, date, note: cleanNote(p.name), purpose: 'investment', fundId: null, plannedId: p.id, plannedDueDate: p.dueDate, status: 'posted', voidReason: null, createdAt: ctx.nowIso };
      s.transfers.push(t);
      doneId = t.id;
      log('create', 'transfer', t.id, null, t, `Versamento in investimento ${from.name} → ${to.name}: ${p.name}${tag}`);
    } else {
      const isInvest = p.kind === 'investment';          // un PAC senza destinazione è un movimento di investimento, non una spesa
      const f = !isInvest && useFund && p.fundId ? s.funds.find((x) => x.id === p.fundId) : null;
      const t = { id: ctx.newId(), accountId: accountId ?? p.accountId, date, cents: -amount, kind: isInvest ? 'investment' : 'expense', categoryId: categoryId ?? p.categoryId ?? (isInvest ? 'cat_invest' : 'cat_other'), fundId: f ? f.id : null, receivableId: null, plannedId: p.id, plannedDueDate: p.dueDate, weeklyBudget: !isInvest && p.weeklyBudget === true ? true : null, ...(!isInvest && p.weeklyBudget === true && p.recurrence === 'none' && Array.isArray(p.budgetParts) && p.budgetParts.reduce((x, q) => x + q.cents, 0) === amount ? { budgetParts: p.budgetParts.map((q) => ({ week: q.week, cents: q.cents })) } : {}), note: cleanNote(p.name), status: 'posted', voidReason: null, createdAt: ctx.nowIso, updatedAt: ctx.nowIso };
      checkTxFields(s, ctx, t);
      s.transactions.push(t);
      doneId = t.id;
      log('create', 'transaction', t.id, null, t, `Acquisto programmato eseguito: ${p.name}${tag}`);
      if (t.weeklyBudget === true) linkBudget(s, ctx, t, log);          // voce "dal budget settimanale": consuma la settimana come una spesa normale
      // Investimento senza tasca di destinazione: la riserva destinata a questa voce viene comunque consumata (altrimenti resterebbe vincolata oltre il saldo).
      const pf1 = isInvest && p.fundId ? s.funds.find((x) => x.id === p.fundId && x.kind === 'planned') : null;
      if (pf1) {
        const r = Math.min(snapshot(s).funds[pf1.id].byAccount[t.accountId] ?? 0, amount);
        if (r > 0) { const al = pushAllocation(s, ctx, pf1.id, -r, 'release', `Investimento eseguito: ${p.name}`, null, t.accountId); log('release', 'allocation', al.id, null, al, 'Riserva della scadenza consumata dall\'investimento'); }
      }
      if (p.recurrence === 'none' && f && f.plannedId === p.id) {
        releaseAll(s, ctx, f, log, 'acquisto concluso: residuo rilasciato');
        const fb = copy(f);
        f.archived = true;
        log('archive', 'fund', f.id, fb, copy(f));
      }
    }
    if (p.recurrence === 'none') p.status = 'done';
    else p.dueDate = p.recurrence === 'weekly' ? addDays(p.dueDate, 7) : addMonths(p.dueDate, MONTHS_STEP[p.recurrence], p.anchorDay);
    log('complete', 'planned', id, before, copy(p));
    return doneId;
  });
}
/**
 * Esegue da sé i versamenti interni (es. PAC dalla tasca Tasse alla tasca PAC) arrivati a scadenza, SOLO per le voci che
 * hai configurato con "esegui automaticamente". Si ferma se sul conto di origine non c'è abbastanza denaro libero:
 * in quel caso la voce resta da confermare a mano. Ogni esecuzione è tracciata nello storico come automatica.
 */
export async function runAutoPlanned(state, ctx) {
  let cur = state, done = 0;
  for (const p0 of state.planned) {
    for (let guard = 0; guard < 36; guard++) {
      const p = cur.planned.find((x) => x.id === p0.id);
      if (!p || p.status !== 'planned' || !p.autoExecute || !p.toAccountId || p.confirm || p.dueDate > ctx.today) break;
      const sn = snapshot(cur);
      const reserved = p.fundId ? sn.funds[p.fundId]?.byAccount[p.accountId] ?? 0 : 0;   // denaro già RISERVATO a questa scadenza e arrivato sul conto (bonifico confermato)
      if (sn.freeByAccount[p.accountId] + Math.max(0, reserved) < p.cents) break;       // non c'è ancora: resta da confermare
      const from = cur.accounts.find((a) => a.id === p.accountId), to = cur.accounts.find((a) => a.id === p.toAccountId);
      const date = p.dueDate >= from.openingDate && p.dueDate >= to.openingDate ? p.dueDate : ctx.today;
      cur = (await completePlanned(cur, ctx, { id: p.id, date, auto: true })).state;
      done++;
    }
  }
  return { state: cur, result: done };
}


/** Impostazioni del finanziamento anticipato delle scadenze. */
export function setPlannedFunding(state, ctx, { enabled, horizonDays, sourceAccountId }) {
  return mutate(state, ctx, (s, log) => {
    const before = copy(s.settings.plannedFunding);
    const pf = s.settings.plannedFunding;
    if (enabled !== undefined) pf.enabled = !!enabled;
    if (horizonDays !== undefined) { req(Number.isInteger(horizonDays) && horizonDays >= 7 && horizonDays <= 120, 'orizzonte', 'Orizzonte da 7 a 120 giorni'); pf.horizonDays = horizonDays; }
    if (sourceAccountId !== undefined) { if (sourceAccountId) { const a = find(s.accounts, sourceAccountId, 'Conto'); req(a.type !== 'investment', 'conto_non_valido', 'Scegli un conto liquido'); } pf.sourceAccountId = sourceAccountId || null; }
    pf.lastRunDate = null;
    log('update', 'settings', 'plannedFunding', before, copy(pf), pf.enabled ? 'Finanziamento anticipato delle scadenze' : 'Finanziamento anticipato delle scadenze disattivato');
  });
}
/**
 * Riserva in anticipo il denaro delle scadenze dei prossimi `horizonDays` giorni, in ordine di data, dal conto scelto per ogni voce
 * (altrimenti dal conto predefinito, altrimenti dal conto di pagamento). Crea da solo il fondo di ogni scadenza.
 * Il denaro riservato su un conto diverso da quello di pagamento diventa un "bonifico da confermare". Mai oltre il libero.
 * @returns result {funded, created, shortfalls:[{plannedId,name,cents,dueDate,reason}], skipped}
 */
export function runPlannedFunding(state, ctx, { force = false } = {}) {
  return mutate(state, ctx, (s, log) => {
    const pf = s.settings.plannedFunding;
    const res = { funded: 0, created: 0, shortfalls: [], skipped: null };
    if (!pf.enabled) { res.skipped = 'non_attivo'; return res; }
    if (!force && pf.lastRunDate === ctx.today) { res.skipped = 'gia_fatto'; return res; }
    const horizon = addDays(ctx.today, pf.horizonDays);
    const items = s.planned.filter((p) => p.status === 'planned' && !p.confirm && p.weeklyBudget !== true && p.dueDate <= horizon).sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.priority - b.priority));
    let snap = snapshot(s);
    for (const p of items) {
      let f = p.fundId ? s.funds.find((x) => x.id === p.fundId) : null;
      if (f && f.kind !== 'planned') continue;             // coperta da un fondo scelto da te (obiettivo): non lo tocco
      if (!f) {
        f = { id: ctx.newId(), name: `Per: ${p.name}`.slice(0, 80), kind: 'planned', accountId: p.accountId, goal: null, plannedId: p.id, archived: false, createdAt: ctx.nowIso, color: 'purple', icon: '🛍️', parentId: null, provisional: false, origin: null, refillFundId: null };
        s.funds.push(f); p.fundId = f.id; res.created++;
        log('create', 'fund', f.id, null, f, 'Fondo creato per il finanziamento anticipato della scadenza');
        snap = snapshot(s);
      }
      const need = Math.max(0, p.cents - (snap.funds[f.id]?.available ?? 0));
      if (need === 0) continue;
      const srcId = p.fundingAccountId ?? pf.sourceAccountId ?? p.accountId;
      const src = s.accounts.find((a) => a.id === srcId && !a.archived);
      if (!src || src.balanceUnknown) { res.shortfalls.push({ plannedId: p.id, name: p.name, cents: need, dueDate: p.dueDate, reason: src ? 'saldo_da_aggiornare' : 'conto_mancante' }); continue; }
      const g = Math.min(need, Math.max(0, snap.freeByAccount[src.id]));
      if (g > 0) {
        const al = pushAllocation(s, ctx, f.id, g, 'assign', 'Scadenza finanziata in anticipo', null, src.id);
        log('allocate', 'allocation', al.id, null, al, `Scadenza "${p.name}" (${p.dueDate}) finanziata: ${formatEuro(g)} da ${src.name}`);
        snap.freeByAccount[src.id] -= g; snap.funds[f.id].available += g; res.funded += g;
      }
      if (need - g > 0) res.shortfalls.push({ plannedId: p.id, name: p.name, cents: need - g, dueDate: p.dueDate, reason: 'libero_insufficiente' });
    }
    if (pf.lastRunDate !== ctx.today) { const b = copy(pf); pf.lastRunDate = ctx.today; log('update', 'settings', 'plannedFunding', b, copy(pf), 'Scadenze finanziate'); }
    return res;
  });
}

// ───────────────────────── Impostazioni ─────────────────────────
export function updateSettings(state, ctx, patch) {
  return mutate(state, ctx, (s, log) => {
    const before = copy(s.settings);
    for (const [k, v] of Object.entries(patch)) {
      req(k in s.settings && k !== 'budget' && k !== 'taxRules', 'impostazione', `Impostazione sconosciuta: ${k}`);
      s.settings[k] = v;
    }
    log('update', 'settings', 'settings', before, copy(s.settings));
  });
}
export function updateBudget(state, ctx, { weeklyCents, startDate, carryOver, carryDeficit }) {
  return mutate(state, ctx, (s, log) => {
    const before = copy(s.settings.budget);
    const b = s.settings.budget;
    if (weeklyCents !== undefined) b.weeklyCents = assertCents(weeklyCents);
    if (startDate !== undefined) b.startDate = startDate;
    if (carryOver !== undefined) b.carryOver = !!carryOver;
    if (carryDeficit !== undefined) b.carryDeficit = !!carryDeficit;
    log('update', 'budget', 'budget', before, copy(b));
  });
}
export function setTaxRules(state, ctx, rules) {
  return mutate(state, ctx, (s, log) => {
    const before = copy(s.settings.taxRules);
    s.settings.taxRules = rules.map((r) => {
      const f = find(s.funds, r.fundId, 'Fondo fiscale');
      req(!f.archived, 'fondo_archiviato', 'Il fondo fiscale è archiviato');
      req(Number.isInteger(r.bp) && r.bp >= 0 && r.bp <= 10000, 'aliquota', 'Aliquota non valida');
      return { id: r.id ?? ctx.newId(), name: needName(r.name), bp: r.bp, fundId: r.fundId };
    });
    log('update', 'tax_rules', 'tax_rules', before, copy(s.settings.taxRules));
  });
}
export function addCategory(state, ctx, { name, kind = 'expense', inBudget = true, icon = '🏷️', color = 'gray', parentId = null }) {
  return mutate(state, ctx, (s, log) => {
    req(['expense', 'income'].includes(kind), 'tipo', 'Tipo non valido');
    const c = { id: ctx.newId(), name: needName(name), kind, inBudget: !!inBudget, icon: String(icon || '🏷️').slice(0, 12), color: COLOR_KEYS.includes(color) ? color : 'gray', parentId };
    s.categories.push(c);
    log('create', 'category', c.id, null, c);
    return c.id;
  });
}
export function updateCategory(state, ctx, id, { name, inBudget, icon, color }) {
  return mutate(state, ctx, (s, log) => {
    const c = find(s.categories, id, 'Categoria');
    req(c.kind !== 'adjustment', 'categoria', 'Categoria di sistema non modificabile');
    const before = copy(c);
    if (name !== undefined) c.name = needName(name);
    if (inBudget !== undefined) c.inBudget = !!inBudget;
    if (icon) c.icon = String(icon).slice(0, 12);
    if (color && COLOR_KEYS.includes(color)) c.color = color;
    log('update', 'category', id, before, copy(c));
  });
}

// ───────────────────────── Profilo fiscale (autonomo forfettario) ─────────────────────────
export function setTaxProfile(state, ctx, patch) {
  return mutate(state, ctx, (s, log) => {
    const before = copy(s.settings.taxProfile);
    const tp = s.settings.taxProfile;
    for (const k of ['enabled', 'coefficientBp', 'inpsBp', 'taxBp', 'roundStepCents', 'fundId', 'inpsDeduction']) if (patch[k] !== undefined) tp[k] = patch[k];
    req(['accrued', 'paid'].includes(tp.inpsDeduction), 'metodo', 'Metodo di deduzione non valido');
    if (tp.enabled) { const f = find(s.funds, tp.fundId, 'Fondo per le tasse'); req(!f.archived, 'fondo_archiviato', 'Il fondo per le tasse è archiviato'); }
    log('update', 'tax_profile', 'tax_profile', before, copy(tp), tp.enabled ? 'Profilo fiscale attivo' : 'Profilo fiscale disattivato');
  });
}
/**
 * Dati dell'anno già maturati PRIMA di usare l'app (incassato, contributi e acconti già versati), a mano.
 * Valgono dal 1° gennaio a `untilDate`: i movimenti dell'app fino a quel giorno non si contano due volte.
 * `null` = rimuove i dati iniziali. Si possono rimodificare quando vuoi: ogni cambio resta nel registro.
 */
export function setTaxOpening(state, ctx, opening) {
  return mutate(state, ctx, (s, log) => {
    const tp = s.settings.taxProfile;
    const before = copy(tp.opening);
    if (opening === null) tp.opening = null;
    else {
      const { year, untilDate, ricaviCents = 0, inpsPaidCents = 0, impostaPaidCents = 0 } = opening;
      req(Number.isInteger(year) && year >= 2000 && year <= 2100, 'anno', 'Anno non valido');
      req(isDate(untilDate) && untilDate.startsWith(String(year)), 'data_non_valida', "La data deve cadere nell'anno indicato");
      req(untilDate <= ctx.today, 'data_futura', 'La data non può essere futura');
      for (const c of [ricaviCents, inpsPaidCents, impostaPaidCents]) { assertCents(c); req(c >= 0, 'importo', 'Gli importi non possono essere negativi'); }
      tp.opening = { year, untilDate, ricaviCents, inpsPaidCents, impostaPaidCents };
    }
    log('update', 'tax_profile', 'tax_profile', { opening: before }, { opening: copy(tp.opening) }, 'Dati fiscali iniziali (inseriti a mano)');
  });
}
/** Configurazione guidata: fondo tasse sul conto scelto + profilo fiscale attivo + budget settimanale. */
export function setupFreelanceProfile(state, ctx, { taxAccountId, weeklyBudgetCents = 0 }) {
  return mutate(state, ctx, (s, log) => {
    find(s.accounts, taxAccountId, 'Conto');
    const f = { id: ctx.newId(), name: 'Tasse e contributi', kind: 'tax', accountId: taxAccountId, goal: null, plannedId: null, archived: false, createdAt: ctx.nowIso, color: 'amber', icon: '🧾', parentId: null, provisional: false, origin: null };
    s.funds.push(f);
    log('create', 'fund', f.id, null, f);
    const before = copy(s.settings.taxProfile);
    s.settings.taxProfile = { ...s.settings.taxProfile, enabled: true, fundId: f.id };
    log('update', 'tax_profile', 'tax_profile', before, copy(s.settings.taxProfile), 'Profilo forfettario / Gestione Separata attivato');
    if (weeklyBudgetCents > 0) {
      const bb = copy(s.settings.budget);
      s.settings.budget.weeklyCents = assertCents(weeklyBudgetCents);
      s.settings.budget.startDate = ctx.today;
      log('update', 'budget', 'budget', bb, copy(s.settings.budget));
    }
    return f.id;
  });
}

// ───────────────────────── Fatture ricorrenti ─────────────────────────
export function addInvoiceTemplate(state, ctx, { client, cents, invoiceDay = 27, collectDays = 12, accountId, reserveCents = null, review = false, note = '', origin = null }) {
  return mutate(state, ctx, (s, log) => {
    find(s.accounts, accountId, 'Conto');
    assertCents(cents); req(cents > 0, 'importo', 'Importo non valido');
    req(Number.isInteger(invoiceDay) && invoiceDay >= 1 && invoiceDay <= 28, 'giorno', 'Il giorno di fatturazione deve essere tra 1 e 28');
    req(Number.isInteger(collectDays) && collectDays >= 0 && collectDays <= 180, 'giorni', 'Giorni di incasso non validi');
    const t = { id: ctx.newId(), client: needName(client), cents, invoiceDay, collectDays, accountId, reserveCents: reserveCents ?? null, active: true, createdAt: ctx.nowIso, review: !!review, note: clean(note, 300), origin };
    s.invoiceTemplates.push(t);
    log('create', 'invoice_template', t.id, null, t);
    materialize(s, ctx, log);
    return t.id;
  });
}
export function updateInvoiceTemplate(state, ctx, id, patch) {
  return mutate(state, ctx, (s, log) => {
    const t = find(s.invoiceTemplates, id, 'Fattura ricorrente');
    const before = copy(t);
    for (const k of ['client', 'cents', 'invoiceDay', 'collectDays', 'accountId', 'active', 'reserveCents', 'review']) if (patch[k] !== undefined) t[k] = k === 'client' ? needName(patch[k]) : patch[k];
    log('update', 'invoice_template', id, before, copy(t));
    // Le future fatture ATTESE non ancora incassate adottano i nuovi valori.
    for (const r of s.receivables) {
      if (r.templateKey?.startsWith(id + ':') && r.status === 'expected') {
        const rb = copy(r); r.expectedCents = t.cents; r.accountId = t.accountId; r.client = t.client; r.reserveCents = t.reserveCents;
        log('update', 'receivable', r.id, rb, copy(r), 'Aggiornato dalla fattura ricorrente');
      }
    }
    if (t.active) materialize(s, ctx, log);
  });
}
function materialize(s, ctx, log) {
  const made = [];
  for (const t of s.invoiceTemplates) {
    if (t.active === false) continue;
    for (let i = -1; i <= 2; i++) {
      const monthStart = addMonths(ctx.today.slice(0, 7) + '-01', i);
      const ym = monthStart.slice(0, 7);
      const key = `${t.id}:${ym}`;
      if (s.receivables.some((r) => r.templateKey === key)) continue;
      const day = Math.min(t.invoiceDay, new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5), 0)).getUTCDate());
      const invoiceDate = `${ym}-${String(day).padStart(2, '0')}`;
      const expectedDate = addDays(invoiceDate, t.collectDays);
      if (expectedDate < addDays(ctx.today, -20)) continue;      // niente storico retroattivo
      if (t.createdAt.slice(0, 7) > ym) continue;
      const r = { id: ctx.newId(), client: t.client, description: `Fattura del ${invoiceDate.slice(8)}/${ym.slice(5)}`, expectedCents: t.cents, expectedDate, accountId: t.accountId, status: 'expected', receivedTxId: null, receivedCents: null, receivedDate: null, cancelReason: null, createdAt: ctx.nowIso, templateKey: key, invoiceDate, reserveCents: t.reserveCents ?? null };
      s.receivables.push(r);
      log('create', 'receivable', r.id, null, r, 'Generato dalla fattura ricorrente');
      made.push(r.id);
    }
  }
  return made;
}
/** Idempotente: crea gli incassi attesi dei prossimi mesi per ogni fattura ricorrente. Da chiamare all'avvio. */
export function materializeInvoices(state, ctx) {
  return mutate(state, ctx, (s, log) => materialize(s, ctx, log).length);
}


// ───────────────────────── Budget settimanale FINANZIATO ─────────────────────────
/** Attiva il finanziamento del budget: crea il fondo "Budget settimanale" sul conto spese (il finanziamento avviene a parte). */
export function setupBudgetFund(state, ctx, { accountId }) {
  return mutate(state, ctx, (s, log) => {
    const acc = find(s.accounts, accountId, 'Conto spese');
    req(acc.type !== 'investment', 'conto_investimento', 'Scegli un conto liquido');
    req(s.settings.budget.weeklyCents > 0, 'budget_zero', 'Imposta prima l\'importo del budget settimanale');
    req(!s.settings.budget.fundId, 'gia_attivo', 'Il budget è già finanziato come fondo');
    const f = { id: ctx.newId(), name: 'Budget settimanale', kind: 'budget', accountId: acc.id, goal: null, plannedId: null, archived: false, createdAt: ctx.nowIso, color: 'green', icon: '🧺', parentId: null, provisional: false, origin: null };
    s.funds.push(f);
    const before = copy(s.settings.budget);
    s.settings.budget.fundId = f.id; s.settings.budget.accountId = acc.id; s.settings.budget.lastFundedWeek = null;
    log('create', 'fund', f.id, null, f, 'Budget settimanale finanziato come fondo');
    log('update', 'budget', 'budget', before, copy(s.settings.budget));
    return f.id;
  });
}
/** Disattiva il finanziamento: il denaro riservato torna libero e il budget torna un semplice tetto di spesa. */
export function disableBudgetFund(state, ctx) {
  return mutate(state, ctx, (s, log) => {
    const b = s.settings.budget;
    req(b.fundId, 'non_attivo', 'Il budget non è finanziato');
    const f = find(s.funds, b.fundId, 'Fondo budget');
    releaseAll(s, ctx, f, log, 'budget disattivato');
    const fb = copy(f), bb = copy(b);
    f.archived = true; b.fundId = null; b.accountId = null; b.lastFundedWeek = null; b.advanceWeeks = 0; b.sourceAccountId = null;
    log('archive', 'fund', f.id, fb, copy(f), 'Finanziamento del budget disattivato');
    log('update', 'budget', 'budget', bb, copy(b));
  });
}
/**
 * Finanzia la SETTIMANA CORRENTE sul conto spese: il fondo budget sul conto spese deve valere ciò che RESTA del budget della
 * settimana (settimanale + eventuale riporto − già speso).
 *  • se le settimane riservate in anticipo su altri conti coprono già quella cifra, non serve altro: compare il "bonifico da fare";
 *  • altrimenti si riserva dal denaro LIBERO DEL CONTO SPESE (mai da altri conti) e si dichiara quanto manca;
 *  • se il conto spese ha riservato più del dovuto (avanzo non riportato), l'eccedenza torna libera.
 * Non rinnova mai da sola le settimane in anticipo: quelle le riservi tu (fundAdvanceWeeks).
 * @returns result {level, funded, released, shortfall, pool, skipped}
 */
export function runBudgetFunding(state, ctx, { force = false, releaseOnly = false } = {}) {
  return mutate(state, ctx, (s, log) => {
    const b = s.settings.budget;
    const res = { level: 0, funded: 0, released: 0, shortfall: 0, pool: 0, skipped: null };
    if (!b.fundId || !b.accountId || b.weeklyCents <= 0) { res.skipped = 'non_attivo'; return res; }
    const acc = find(s.accounts, b.accountId, 'Conto spese');
    const f = find(s.funds, b.fundId, 'Fondo budget');
    const wk = weekStart(ctx.today, s.settings.weekStartsOn);
    if (!force && b.lastFundedWeek && b.lastFundedWeek >= wk) { res.skipped = 'gia_fatto'; return res; }
    if (acc.balanceUnknown) { res.skipped = 'saldo_da_aggiornare'; return res; }
    if (ctx.today < b.startDate) { res.skipped = 'non_iniziato'; return res; }
    const bs = budgetStatus(s, ctx.today);
    const cur = bs.needCents;                                    // quanto deve restare riservato per la settimana corrente (base − riduzioni − già speso) → sul conto spese
    const snap = snapshot(s);
    const by = snap.funds[f.id].byAccount;
    let haveAcc = by[acc.id] ?? 0;
    // Avanzo della settimana scorsa "in attesa": lo si libera solo quando lo decidi tu ("Chiudi la settimana" / "Finanzia la settimana"),
    // non all'apertura dell'app, così le spese dell'ultimo giorno registrate dopo la mezzanotte contano ancora su quella settimana.
    const hold = budgetPrevHold(s, ctx.today);
    if (hold.cents > 0) {
      if (!releaseOnly) {
        const al = pushAllocation(s, ctx, f.id, -hold.cents, 'release', 'Budget: avanzo della settimana scorsa tornato libero', null, acc.id);
        log('release', 'allocation', al.id, null, al, `Avanzo della settimana scorsa rilasciato: ${formatEuro(hold.cents)} su ${acc.name}`);
        const bb0 = copy(b); b.closedWeek = hold.week; log('update', 'budget', 'budget', bb0, copy(b), `Settimana del ${hold.week} chiusa`);
        haveAcc -= hold.cents; by[acc.id] = haveAcc; snap.freeByAccount[acc.id] += hold.cents; res.released += hold.cents;
      } else haveAcc -= hold.cents;                                // in attesa: non conta per la settimana nuova
    }
    const pool = Object.entries(by).filter(([id, c]) => id !== acc.id && c > 0).reduce((t, [, c]) => t + c, 0);   // settimane già riservate su altri conti
    res.level = cur; res.pool = pool;
    if (haveAcc < cur) {
      if (releaseOnly) {                                          // all'apertura non si riserva nulla da soli: lo decidi tu ("Finanzia la settimana")
        if (b.lastFundedWeek !== wk) { const bb = copy(b); b.lastFundedWeek = wk; log('update', 'budget', 'budget', bb, copy(b), `Settimana del ${wk} controllata (nessuna riserva automatica)`); }
        res.skipped = 'solo_rilascio'; return res;
      }
      const need = cur - haveAcc;
      const stillNeeded = Math.max(0, need - pool);               // la parte non coperta dalle settimane già riservate altrove
      const g = Math.min(stillNeeded, Math.max(0, snap.freeByAccount[acc.id]));
      if (g > 0) {
        const al = pushAllocation(s, ctx, f.id, g, 'assign', 'Finanziamento del budget', null, acc.id);
        log('allocate', 'allocation', al.id, null, al, `Budget della settimana finanziato: ${formatEuro(g)} dal libero di ${acc.name} (dovuto ${formatEuro(cur)})`);
      }
      res.funded = g; res.shortfall = stillNeeded - g;
    } else if (haveAcc > cur) {
      const out = haveAcc - cur;                                  // avanzo non riportato (o budget ridotto): torna libero
      const al = pushAllocation(s, ctx, f.id, -out, 'release', 'Budget: eccedenza rilasciata', null, acc.id);
      log('release', 'allocation', al.id, null, al, `Eccedenza del budget rilasciata: ${formatEuro(out)}`);
      res.released = out;
    }
    if (!force || !b.lastFundedWeek || b.lastFundedWeek < wk) { const bb = copy(b); b.lastFundedWeek = wk; log('update', 'budget', 'budget', bb, copy(b), `Settimana del ${wk} finanziata`); }
    return res;
  });
}
/**
 * Cambia il CONTO SPESE del budget (dove sta la settimana corrente e da cui spendi) senza registrare bonifici:
 * cambia solo il conto di riferimento del fondo. Le riserve già presenti su altri conti restano dove sono
 * (la parte che serve alla settimana corrente comparirà come "bonifico da fare").
 */
export function setBudgetAccount(state, ctx, { accountId }) {
  return mutate(state, ctx, (s, log) => {
    const b = s.settings.budget;
    req(b.fundId, 'non_attivo', 'Attiva prima il finanziamento del budget');
    const acc = find(s.accounts, accountId, 'Conto spese');
    req(!acc.archived && acc.type !== 'investment', 'conto_non_valido', 'Scegli un conto liquido');
    req(acc.id !== b.accountId, 'conto', 'È già il conto spese del budget');
    const f = find(s.funds, b.fundId, 'Fondo budget');
    const fb = copy(f), bb = copy(b);
    f.accountId = acc.id; b.accountId = acc.id;
    if (b.sourceAccountId === acc.id) b.sourceAccountId = null;
    log('update', 'fund', f.id, fb, copy(f), 'Conto spese del budget cambiato (nessun bonifico registrato)');
    log('update', 'budget', 'budget', bb, copy(b), 'Conto spese del budget cambiato');
  });
}
/**
 * Riserva SUBITO N settimane future (N × budget settimanale) dal denaro libero di un conto che scegli tu. Azione esplicita:
 * l'app non la ripete e non rinnova da sola le settimane. Il denaro resta dov'è (vincolo virtuale); quando la settimana scatta,
 * compare il "bonifico da fare" verso il conto spese. Riserva solo ciò che c'è di libero e dichiara quanto manca.
 */
export function fundAdvanceWeeks(state, ctx, { weeks, accountId }) {
  return mutate(state, ctx, (s, log) => {
    const b = s.settings.budget;
    req(b.fundId, 'non_attivo', 'Attiva prima il finanziamento del budget');
    req(Number.isInteger(weeks) && weeks >= 1 && weeks <= 12, 'settimane', 'Scegli da 1 a 12 settimane');
    const src = find(s.accounts, accountId, 'Conto');
    req(!src.archived && src.type !== 'investment', 'conto_non_valido', 'Scegli un conto liquido');
    req(src.id !== b.accountId, 'conto_non_valido', 'Scegli un conto diverso dal conto spese');
    req(!src.balanceUnknown, 'saldo_da_aggiornare', `Aggiorna prima il saldo di ${src.name}`);
    // Si estende la copertura di N settimane in più, IN ORDINE, ciascuna col suo importo (base − riduzioni − già speso).
    const m = budgetWeeksModel(s, ctx.today, 40);
    const by = snapshot(s).funds[b.fundId].byAccount;
    const R = Math.max(0, Object.values(by).reduce((t, c) => t + Math.max(0, c), 0) - budgetPrevHold(s, ctx.today).cents);
    let cum = 0, lastFunded = -1;
    const wk = m.weeks.filter((w) => w.weekStart >= m.current);
    wk.forEach((w, i) => { cum += w.need; if (R >= cum) lastFunded = i; });
    const target = wk.slice(0, lastFunded + 1 + weeks).reduce((t, w) => t + w.need, 0);
    const want = Math.max(0, target - R);
    const give = Math.min(want, Math.max(0, snapshot(s).freeByAccount[src.id]));
    const before = copy(b);
    b.sourceAccountId = src.id;                                    // conto proposto la volta dopo
    if (give > 0) {
      const al = pushAllocation(s, ctx, b.fundId, give, 'assign', 'Settimane di budget riservate in anticipo', null, src.id);
      log('allocate', 'allocation', al.id, null, al, `Settimane in anticipo riservate: ${formatEuro(give)} su ${src.name} (richiesti ${formatEuro(want)})`);
    }
    log('update', 'budget', 'budget', before, copy(b));
    return { reserved: give, shortfall: want - give, wanted: want, weeksTargeted: wk.slice(lastFunded + 1, lastFunded + 1 + weeks).map((w) => w.weekStart) };
  });
}

// ───────────────────────── Voci da confermare, saldi da aggiornare ─────────────────────────
/** Conferma (o scarta) una voce configurata ma "da confermare come attiva". */
export function confirmPlanned(state, ctx, id, active) {
  return mutate(state, ctx, (s, log) => {
    const p = find(s.planned, id, 'Scadenza');
    req(p.confirm === 'active', 'nessuna_conferma', 'La voce non è in attesa di conferma');
    const before = copy(p);
    if (active) { p.confirm = null; log('confirm', 'planned', id, before, copy(p), 'Confermata come attiva'); }
    else { p.status = 'cancelled'; log('cancel', 'planned', id, before, copy(p), 'Non attiva'); }
  });
}
/**
 * Imposta il saldo di un conto il cui saldo era "da aggiornare". Calibra il saldo iniziale in modo che il saldo
 * di oggi coincida con quello dichiarato, senza toccare i movimenti già registrati.
 */
export function setAccountBalance(state, ctx, accountId, targetCents) {
  return mutate(state, ctx, (s, log) => {
    const a = find(s.accounts, accountId, 'Conto');
    req(a.balanceUnknown, 'saldo_noto', 'Il saldo di questo conto è già noto: usa la quadratura con la banca per eventuali differenze');
    assertCents(targetCents);
    const before = copy(a);
    const movements = balanceOf(s, a.id, ctx.today) - a.openingCents;
    a.openingCents = targetCents - movements;
    assertCents(a.openingCents, 'Saldo iniziale');
    a.balanceUnknown = false;
    log('set_balance', 'account', a.id, before, copy(a), `Saldo dichiarato dall'utente: ${formatEuro(targetCents)}`);
  });
}
/**
 * Aggiorna i saldi di uno o più conti con il saldo REALE di oggi (quello che mostra la banca), anche se non apri l'app
 * da giorni. Non riscrive mai la storia:
 *  • saldo "da aggiornare" → calibra il saldo iniziale;
 *  • conto SENZA movimenti → corregge il saldo iniziale (un errore di battitura non lascia rettifiche);
 *  • conto CON movimenti → registra una rettifica tracciata di oggi (categoria "Rettifica di quadratura") per la differenza.
 * Atomico: o si aggiornano tutti i conti indicati o nessuno.
 */
export function updateBalances(state, ctx, items) {
  return mutate(state, ctx, (s, log) => {
    req(Array.isArray(items) && items.length > 0, 'vuoto', 'Nessun saldo da aggiornare');
    const changed = [];
    for (const it of items) {
      const a = find(s.accounts, it.accountId, 'Conto');
      assertCents(it.balanceCents, 'Saldo');
      const before = copy(a);
      const current = balanceOf(s, a.id, ctx.today);
      const diff = it.balanceCents - current;
      if (a.balanceUnknown) {
        a.openingCents = it.balanceCents - (current - a.openingCents);
        assertCents(a.openingCents, 'Saldo iniziale');
        a.balanceUnknown = false;
        log('set_balance', 'account', a.id, before, copy(a), `Saldo dichiarato dall'utente: ${formatEuro(it.balanceCents)}`);
        changed.push({ accountId: a.id, how: 'initial', diff: it.balanceCents - current });
        continue;
      }
      if (diff === 0) continue;
      const hasMovements = s.transactions.some((t) => t.accountId === a.id && t.status === 'posted')
        || s.transfers.some((t) => t.status === 'posted' && (t.fromAccountId === a.id || t.toAccountId === a.id));
      if (!hasMovements) {
        a.openingCents = it.balanceCents;
        assertCents(a.openingCents, 'Saldo iniziale');
        log('set_balance', 'account', a.id, before, copy(a), `Saldo iniziale corretto a ${formatEuro(it.balanceCents)} (nessun movimento sul conto)`);
        changed.push({ accountId: a.id, how: 'initial', diff });
        continue;
      }
      req(!a.archived, 'conto_archiviato', `${a.name} è archiviato`);
      req(ctx.today >= a.openingDate, 'data_prima_apertura', 'La data precede il saldo iniziale del conto');
      const t = { id: ctx.newId(), accountId: a.id, date: ctx.today, cents: diff, kind: 'adjustment', categoryId: 'cat_adj', fundId: null, receivableId: null, plannedId: null, note: `Aggiornamento saldo: la banca indica ${formatEuro(it.balanceCents)}`, status: 'posted', voidReason: null, createdAt: ctx.nowIso, updatedAt: ctx.nowIso };
      s.transactions.push(t);
      const rec = { id: ctx.newId(), accountId: a.id, date: ctx.today, bankCents: it.balanceCents, resolvedTxId: t.id, createdAt: ctx.nowIso };
      s.reconciliations.push(rec);
      log('create', 'transaction', t.id, null, t, `Rettifica di ${formatEuro(diff, { plus: true })} per allineare ${a.name} al saldo dichiarato`);
      log('create', 'reconciliation', rec.id, null, rec, `Saldo di ${a.name} dichiarato dall'utente: ${formatEuro(it.balanceCents)}`);
      changed.push({ accountId: a.id, how: 'adjustment', diff });
    }
    return changed;
  });
}
export function verifyTaxRates(state, ctx, year) {
  return mutate(state, ctx, (s, log) => {
    req(Number.isInteger(year), 'anno', 'Anno non valido');
    const before = copy(s.settings.taxProfile);
    s.settings.taxProfile.verifiedYear = year;
    log('update', 'tax_profile', 'tax_profile', before, copy(s.settings.taxProfile), `Aliquote verificate dall'utente per il ${year}`);
  });
}

// ───────────────────────── Profilo personale iniziale ─────────────────────────
/**
 * Costruisce in UN'unica operazione atomica la configurazione iniziale descritta da un file di profilo.
 * Non registra movimenti, non finanzia fondi, non inventa saldi (i conti restano "da aggiornare").
 * Si applica solo a un archivio senza conti: dopo, tutto si modifica dall'app senza perdere lo storico.
 */
export function applyProfile(state, ctx, profile) {
  return mutate(state, ctx, (s, log) => {
    const problems = validateProfile(profile);
    req(problems.length === 0, 'profilo_non_valido', 'Profilo non valido: ' + problems[0]);
    req(s.accounts.length === 0 && s.funds.length === 0, 'archivio_non_vuoto', 'Il profilo si applica solo a un archivio senza conti');
    const accId = {}, fundId = {};
    for (const a of profile.accounts) {
      const preset = BANKS[a.bank];
      const acc = { id: ctx.newId(), name: needName(a.name), type: a.type ?? preset?.type ?? 'checking', openingCents: a.openingCents ?? 0, openingDate: ctx.today, archived: false, createdAt: ctx.nowIso, bank: a.bank ?? null, color: a.color ?? null, emoji: a.emoji ?? null, logo: null, role: a.role ? clean(a.role, 80) : null, balanceUnknown: a.openingCents == null, origin: 'profile' };
      s.accounts.push(acc); accId[a.key] = acc.id;
      log('create', 'account', acc.id, null, acc, 'Dal profilo personale' + (acc.balanceUnknown ? ' · saldo da aggiornare' : ''));
    }
    // I fondi madre prima dei figli
    const order = [...profile.funds ?? []].sort((x, y) => (x.parentKey ? 1 : 0) - (y.parentKey ? 1 : 0));
    for (const f of order) {
      const look = { tax: ['amber', '🧾'], goal: ['indigo', '⭐'], reserve: ['gray', '💰'] }[f.kind];
      const g = f.kind === 'goal' ? { targetCents: f.goal?.targetCents ?? null, minCents: f.goal?.minCents ?? null, priority: f.goal?.priority ?? 2, deadline: f.goal?.deadline ?? null } : null;
      const fund = { id: ctx.newId(), name: needName(f.name), kind: f.kind, accountId: accId[f.accountKey], goal: g, plannedId: null, archived: false, createdAt: ctx.nowIso, color: f.color && COLOR_KEYS.includes(f.color) ? f.color : look[0], icon: f.icon ? String(f.icon).slice(0, 12) : look[1], parentId: f.parentKey ? fundId[f.parentKey] : null, provisional: !!f.provisional, origin: 'profile' };
      s.funds.push(fund); fundId[f.key] = fund.id;
      log('create', 'fund', fund.id, null, fund, 'Dal profilo personale · non finanziato');
    }
    for (const f of profile.funds ?? []) { if (f.refillKey) s.funds.find((x) => x.id === fundId[f.key]).refillFundId = fundId[f.refillKey] ?? null; }
    if (profile.taxProfile) {
      const before = copy(s.settings.taxProfile);
      const t = profile.taxProfile;
      s.settings.taxProfile = { ...s.settings.taxProfile, enabled: true, coefficientBp: t.coefficientBp, inpsBp: t.inpsBp, taxBp: t.taxBp, roundStepCents: t.roundStepCents ?? 1000, fundId: fundId[t.fundKey], verifiedYear: null };
      log('update', 'tax_profile', 'tax_profile', before, copy(s.settings.taxProfile), 'Dal profilo personale · aliquote da verificare');
    }
    if (profile.budget?.weeklyCents > 0) {
      const bb = copy(s.settings.budget);
      s.settings.budget = { ...s.settings.budget, weeklyCents: profile.budget.weeklyCents, startDate: ctx.today };
      if (profile.budget.accountKey) {                    // budget FINANZIATO: il fondo nasce vuoto e si finanzia da solo quando il saldo è noto
        const bf = { id: ctx.newId(), name: 'Budget settimanale', kind: 'budget', accountId: accId[profile.budget.accountKey], goal: null, plannedId: null, archived: false, createdAt: ctx.nowIso, color: 'green', icon: '🧺', parentId: null, provisional: false, origin: 'profile' };
        s.funds.push(bf);
        s.settings.budget.fundId = bf.id; s.settings.budget.accountId = bf.accountId;
        log('create', 'fund', bf.id, null, bf, 'Dal profilo personale · budget finanziato, non ancora finanziato');
      }
      log('update', 'budget', 'budget', bb, copy(s.settings.budget));
    }
    for (const t of profile.invoiceTemplates ?? []) {
      const tpl = { id: ctx.newId(), client: needName(t.client), cents: t.cents, invoiceDay: t.invoiceDay, collectDays: t.collectDays, accountId: accId[t.accountKey], reserveCents: t.reserveCents ?? null, active: true, createdAt: ctx.nowIso, review: !!t.review, note: clean(t.note, 300), origin: 'profile' };
      s.invoiceTemplates.push(tpl);
      log('create', 'invoice_template', tpl.id, null, tpl, 'Dal profilo personale · configurazione di pianificazione, non una fattura emessa');
    }
    materialize(s, ctx, log);
    for (const x of profile.planned ?? []) {
      // Senza giorno noto la data NON si inventa: si usa un segnaposto e la voce resta "da confermare".
      const day = x.dueDay ?? 1;
      const base = x.dueDay ? (ctx.today.slice(8) <= String(day).padStart(2, '0') ? ctx.today.slice(0, 7) : addMonths(ctx.today.slice(0, 7) + '-01', 1).slice(0, 7)) : addMonths(ctx.today.slice(0, 7) + '-01', 1).slice(0, 7);
      const dueDate = `${base}-${String(day).padStart(2, '0')}`;
      const p = { id: ctx.newId(), name: needName(x.name), kind: x.kind, cents: x.cents, dueDate, anchorDay: day, priority: 2, accountId: accId[x.accountKey], fundId: null, recurrence: x.recurrence, status: 'planned', createdAt: ctx.nowIso, categoryId: x.categoryId ?? (x.kind === 'investment' ? 'cat_invest' : 'cat_other'), autoPay: !!x.autoPay, remindDays: 2, confirm: x.confirm ?? (x.dueDay ? null : 'date'), origin: 'profile', toAccountId: x.toAccountKey ? accId[x.toAccountKey] : null, autoExecute: !!x.autoExecute };
      find(s.categories, p.categoryId, 'Categoria');
      s.planned.push(p);
      log('create', 'planned', p.id, null, p, 'Dal profilo personale · NON segnata come pagata' + (p.confirm ? ` · da confermare (${p.confirm === 'date' ? 'data' : 'attiva'})` : ''));
    }
    log('apply_profile', 'meta', 'meta', null, null, `Profilo personale applicato: ${s.accounts.length} conti, ${s.funds.length} fondi, ${s.invoiceTemplates.length} fatture ricorrenti, ${s.planned.length} scadenze. Nessun movimento registrato.`);
  });
}

// ───────────────────────── Quadratura con la banca ─────────────────────────
export function addReconciliation(state, ctx, { accountId, date = ctx.today, bankCents }) {
  return mutate(state, ctx, (s, log) => {
    find(s.accounts, accountId, 'Conto');
    req(isDate(date) && date <= ctx.today, 'data_non_valida', 'Data non valida o futura');
    assertCents(bankCents);
    const r = { id: ctx.newId(), accountId, date, bankCents, resolvedTxId: null, createdAt: ctx.nowIso };
    s.reconciliations.push(r);
    log('create', 'reconciliation', r.id, null, r, `Saldo dichiarato dalla banca: ${formatEuro(bankCents)}`);
    return r.id;
  });
}
/** Chiude una differenza con una rettifica esplicita e tracciata (mai modificando i movimenti). */
export function resolveReconciliation(state, ctx, id) {
  return mutate(state, ctx, (s, log) => {
    const r = find(s.reconciliations, id, 'Quadratura');
    req(!r.resolvedTxId, 'gia_risolta', 'Quadratura già risolta');
    const diff = r.bankCents - balanceOf(s, r.accountId, r.date);
    req(diff !== 0, 'nessuna_differenza', 'Nessuna differenza da rettificare');
    req(isCents(diff), 'importo', 'Differenza non valida');
    const t = { id: ctx.newId(), accountId: r.accountId, date: r.date, cents: diff, kind: 'adjustment', categoryId: 'cat_adj', fundId: null, receivableId: null, plannedId: null, note: 'Rettifica di quadratura con saldo bancario', status: 'posted', voidReason: null, createdAt: ctx.nowIso, updatedAt: ctx.nowIso };
    s.transactions.push(t);
    const before = copy(r);
    r.resolvedTxId = t.id;
    log('create', 'transaction', t.id, null, t, `Rettifica di ${formatEuro(diff, { plus: true })}`);
    log('resolve', 'reconciliation', id, before, copy(r));
  });
}

// ───────────────────────── Backup / ripristino ─────────────────────────
export function markBackup(state, ctx) {
  return mutate(state, ctx, (s, log) => {
    s.meta.lastBackupAt = ctx.nowIso;
    s.meta.lastBackupSeq = s.audit.length + 1;
    log('backup', 'meta', 'meta', null, { at: ctx.nowIso }, 'Backup cifrato esportato');
  });
}
export function finalizeRestore(restored, ctx, note) {
  return mutate(restored, ctx, (s, log) => {
    log('restore', 'meta', 'meta', null, { at: ctx.nowIso }, note);
  });
}
export function clearDemoData(state, ctx) {
  // Riparte da uno stato vuoto mantenendo lo storico come prova dell'operazione.
  return mutate(state, ctx, (s, log) => {
    req(s.meta.demo, 'non_demo', 'I dati non sono dimostrativi');
    const keep = s.audit;
    const fresh = {
      ...s, accounts: [], transactions: [], transfers: [], funds: [], allocations: [], receivables: [], planned: [], reconciliations: [],
      meta: { ...s.meta, demo: false },
      invoiceTemplates: [],
      settings: { ...s.settings, taxRules: [], taxProfile: { ...s.settings.taxProfile, enabled: false, fundId: null }, budget: { ...s.settings.budget, weeklyCents: 0, startDate: ctx.today } },
      audit: keep,
    };
    Object.keys(s).forEach((k) => delete s[k]);
    Object.assign(s, fresh);
    log('clear_demo', 'meta', 'meta', null, null, 'Dati dimostrativi eliminati');
  });
}

export const _internal = { diffDays };
