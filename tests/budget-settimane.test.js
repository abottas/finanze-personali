// Budget PER SETTIMANA: ogni settimana ha il suo importo; riduzioni e spese si assegnano a settimane precise, anche ripartite.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../src/core/commands.js';
import { snapshot, pendingTransfers } from '../src/core/derive.js';
import { budgetStatus, budgetWeeksCoverage, budgetWeeksModel } from '../src/core/budget.js';
import { forecast } from '../src/core/forecast.js';
import { runIntegrityChecks } from '../src/core/integrity.js';
import { validateState } from '../src/core/validate.js';
import { createEmptyState } from '../src/core/state.js';
import { ctx, expectError, TODAY } from './helpers.js';

const W1 = TODAY, W2 = '2026-06-22', W3 = '2026-06-29', W4 = '2026-07-06';
const at = (d) => ctx({ today: d });
const byAcc = (s, f, a) => snapshot(s).funds[f].byAccount[a] ?? 0;

// Il caso dell'utente: conto spese Revolut con la settimana corrente (220), BBVA con 2 settimane in anticipo (440).
async function world() {
  let s = createEmptyState(ctx());
  const mk = async (n, c) => { const r = await C.addAccount(s, ctx(), { name: n, openingCents: c, openingDate: '2026-01-01' }); s = r.state; return r.result; };
  const rev = await mk('Revolut', 22000), bbva = await mk('BBVA', 200000);
  s = (await C.updateBudget(s, ctx(), { weeklyCents: 22000, startDate: W1 })).state;
  const f = await C.setupBudgetFund(s, ctx(), { accountId: rev }); s = f.state;
  s = (await C.runBudgetFunding(s, ctx(), { force: true })).state;
  s = (await C.fundAdvanceWeeks(s, ctx(), { weeks: 2, accountId: bbva })).state;
  return { s, rev, bbva, f: f.result };
}
const weekOf = (s, w, t = W1) => budgetWeeksModel(s, t, 8).weeks.find((x) => x.weekStart === w);

test('"Rilascia" scegliendo la settimana la riduce SOLO lei: 220 → 180 e il calendario copre 180 poi 220', async () => {
  let { s, bbva, f } = await world();
  assert.deepEqual(budgetWeeksCoverage(s, W1, 5).map((w) => w.funded), [true, true, true, false, false]);   // corrente + 2 in anticipo
  s = (await C.releaseFromFund(s, ctx(), f, 4000, '', bbva, { budgetWeek: W2 })).state;                     // 40 € tolti dalla settimana 2 (poi vanno al tennis)
  assert.equal(weekOf(s, W2).base, 18000); assert.equal(weekOf(s, W3).base, 22000); assert.equal(weekOf(s, W1).base, 22000);
  assert.equal(byAcc(s, f, bbva), 40000);                                                                    // 400 € = 180 + 220
  assert.deepEqual(budgetWeeksCoverage(s, W1, 5).map((w) => w.funded), [true, true, true, false, false]);   // niente "non finanziata" per la seconda
  assert.deepEqual(budgetWeeksCoverage(s, W1, 4).map((w) => w.need), [22000, 18000, 22000, 22000]);
  await expectError(C.releaseFromFund(s, ctx(), f, 100, '', bbva, { budgetWeek: '2026-06-08' }), 'settimana');   // una settimana passata non si riduce
});

test('spesa ripartita su più settimane: 10 dalla corrente e 8 dalla prossima, pagata da Revolut', async () => {
  let { s, rev, bbva, f } = await world();
  s = (await C.releaseFromFund(s, ctx(), f, 4000, '', bbva, { budgetWeek: W2 })).state;
  const r = await C.addTransaction(s, ctx(), { accountId: rev, cents: -1800, kind: 'expense', categoryId: 'cat_other', budgetParts: [{ week: W1, cents: 1000 }, { week: W2, cents: 800 }] }); s = r.state;
  assert.equal(weekOf(s, W1).paid, 1000); assert.equal(weekOf(s, W2).paid, 800);
  assert.equal(weekOf(s, W1).remaining, 22000 - 1000); assert.equal(weekOf(s, W2).remaining, 18000 - 800);
  assert.equal(byAcc(s, f, rev), 22000 - 1000); assert.equal(byAcc(s, f, bbva), 40000 - 800);                // le due riserve scendono ciascuna della propria quota
  assert.deepEqual(budgetWeeksCoverage(s, W1, 4).map((w) => w.funded), [true, true, true, false]);          // resta tutto finanziato
  const t = s.transactions.find((x) => x.id === r.result); assert.equal(t.fundId, null); assert.equal(t.budgetReleased.length, 2);
  // annullandola tutto torna com'era
  s = (await C.voidTransaction(s, ctx(), r.result, 'errore')).state;
  assert.equal(byAcc(s, f, rev), 22000); assert.equal(byAcc(s, f, bbva), 40000); assert.equal(weekOf(s, W2).paid, 0);
  assert.deepEqual(validateState(s), []); assert.equal((await runIntegrityChecks(s)).ok, true);
});

test('ripartizione: somma uguale all\'importo, settimane valide e senza ripetizioni', async () => {
  const { s, rev } = await world();
  const add = (parts) => C.addTransaction(s, ctx(), { accountId: rev, cents: -1800, kind: 'expense', categoryId: 'cat_other', budgetParts: parts });
  await expectError(add([{ week: W1, cents: 1000 }, { week: W2, cents: 700 }]), 'ripartizione');   // 17 ≠ 18
  await expectError(add([{ week: '2026-06-23', cents: 1800 }]), 'ripartizione');                    // non è un lunedì
  await expectError(add([{ week: W1, cents: 900 }, { week: W1, cents: 900 }]), 'ripartizione');     // ripetuta
});

test('voce programmata "dal budget" con ripartizione: la settimana mostra 162 disponibili, i 180 restano riservati', async () => {
  let { s, rev, bbva, f } = await world();
  s = (await C.releaseFromFund(s, ctx(), f, 4000, '', bbva, { budgetWeek: W2 })).state;                      // settimana 2 = 180
  const r = await C.addPlanned(s, ctx(), { name: 'Barbiere', kind: 'purchase', cents: 1800, dueDate: '2026-06-23', accountId: rev, fundMode: 'none', recurrence: 'none', categoryId: 'cat_other', weeklyBudget: true, budgetParts: [{ week: W2, cents: 1800 }] }); s = r.state;
  assert.equal(weekOf(s, W2).planned, 1800); assert.equal(weekOf(s, W2).remaining, 18000 - 1800);              // 162 disponibili
  assert.equal(weekOf(s, W2).need, 18000);                                                                    // ma 180 restano riservati per la settimana
  assert.deepEqual(budgetWeeksCoverage(s, W1, 4).map((w) => w.funded), [true, true, true, false]);
  assert.equal(forecast(s, W1, 30).events.some((e) => e.kind === 'planned' && e.label === 'Barbiere'), false);   // non si conta due volte in previsione
  // pagata (nella settimana 2): consuma il budget di quella settimana
  const done = await C.completePlanned(s, ctx({ today: '2026-06-23' }), { id: r.result, date: '2026-06-23' }); s = done.state;
  assert.equal(weekOf(s, W2, '2026-06-23').paid, 1800); assert.equal(weekOf(s, W2, '2026-06-23').need, 18000 - 1800);
  assert.deepEqual(validateState(s), []);
});

test('una spesa che consuma tutta la settimana 3 la azzera e libera la sua riserva (la copertura delle altre non cambia)', async () => {
  let { s, rev, bbva, f } = await world();
  s = (await C.addTransaction(s, ctx(), { accountId: rev, cents: -22000, kind: 'expense', categoryId: 'cat_other', budgetParts: [{ week: W3, cents: 22000 }] })).state;   // l'intera settimana 3 spesa subito
  assert.equal(weekOf(s, W3).need, 0);
  assert.equal(byAcc(s, f, bbva), 22000);                                                                    // la riserva della settimana 3 è stata liberata
  assert.deepEqual(budgetWeeksCoverage(s, W1, 5).map((w) => w.funded), [true, true, true, false, false]);
});

test('settimane in anticipo: "N settimane in più" riempie le settimane IN ORDINE, ciascuna col suo importo', async () => {
  let { s, rev, bbva, f } = await world();
  s = (await C.releaseFromFund(s, ctx(), f, 4000, '', bbva, { budgetWeek: W2 })).state;                      // 180 · 220
  const r = await C.fundAdvanceWeeks(s, ctx(), { weeks: 1, accountId: bbva }); s = r.state;                    // un'altra settimana (la 4ª, da 220)
  assert.deepEqual([r.result.reserved, r.result.shortfall], [22000, 0]); assert.deepEqual(r.result.weeksTargeted, [W4]);
  assert.deepEqual(budgetWeeksCoverage(s, W1, 5).map((w) => w.funded), [true, true, true, true, false]);
});

test('settimane indipendenti: nessun riporto e il rilascio manuale non riporta nulla', async () => {
  let { s, rev, f } = await world();
  s = (await C.addTransaction(s, ctx(), { accountId: rev, cents: -5000, kind: 'expense', categoryId: 'cat_other' })).state;
  const st2 = budgetStatus(s, W2);
  assert.equal(st2.carryCents, 0); assert.equal(st2.prevWeekRemainingCents, 22000 - 5000);                    // l'avanzo di ieri torna libero, non si somma
});

test('rilascio fatto PRIMA della v0.20 (senza settimana): conta sulla settimana in cui è stato fatto; si può riassegnare', async () => {
  let { s, rev, bbva, f } = await world();
  s = (await C.releaseFromFund(s, ctx(), f, 4000, '', bbva, { budgetWeek: W1 })).state;
  const al = s.allocations.at(-1); delete al.budgetWeek;                                   // come i rilasci vecchi: nessuna settimana indicata
  assert.equal(weekOf(s, W1).reduction, 4000); assert.equal(weekOf(s, W2).reduction, 0);   // finisce sulla settimana corrente
  s = (await C.setBudgetReleaseWeek(s, ctx(), al.id, W2)).state;
  assert.equal(weekOf(s, W1).reduction, 0); assert.equal(weekOf(s, W2).reduction, 4000); assert.equal(weekOf(s, W2).base, 18000);
  assert.ok(s.audit.some((e) => e.entity === 'allocation' && /riferito alla settimana/.test(e.note)));   // tracciato
  assert.equal(byAcc(s, f, bbva), 40000);                                                  // il denaro non si è mosso
  await expectError(C.setBudgetReleaseWeek(s, ctx(), al.id, '2026-06-23'), 'settimana');   // non è un lunedì
  const assign = s.allocations.find((a) => a.kind === 'assign');
  await expectError(C.setBudgetReleaseWeek(s, ctx(), assign.id, W2), 'non_applicabile');   // solo i rilasci manuali
  assert.deepEqual(validateState(s), []);
});

import { budgetWeekLayout } from '../src/core/budget.js';
test('mappa per settimana: Revolut = settimana corrente; BBVA = 180 poi 220; un conto che non basta lascia una riga "parziale"', async () => {
  let { s, rev, bbva, f } = await world();
  s = (await C.releaseFromFund(s, ctx(), f, 4000, '', bbva, { budgetWeek: W2 })).state;                      // 180 · 220
  let L = budgetWeekLayout(s, W1);
  assert.deepEqual(L.rows[rev].map((r) => [r.week, r.cents, r.partial]), [[W1, 22000, false]]);
  assert.deepEqual(L.rows[bbva].map((r) => [r.week, r.cents, r.partial]), [[W2, 18000, false], [W3, 22000, false]]);
  // tolgo 100 € di riserva da BBVA a mano senza ridurre la settimana (è una riserva che manca): l'ultima settimana risulta parziale
  const sNo = await C.releaseFromFund(s, ctx(), f, 10000, '', bbva, { budgetWeek: W3 });                      // riduce la settimana 3 di 100 (budget 120)
  assert.equal(budgetWeekLayout(sNo.state, W1).rows[bbva].at(-1).cents, 12000);
  // BBVA ha meno del dovuto: settimana 3 coperta solo in parte
  const s2 = structuredClone(s); s2.allocations.push({ id: 'x1', fundId: f, accountId: bbva, cents: -10000, date: W1, kind: 'release', moveId: null, note: '', createdAt: s.meta.createdAt, receivableId: null });
  L = budgetWeekLayout(s2, W1);
  assert.deepEqual(L.rows[bbva].map((r) => [r.week, r.cents, r.partial]), [[W2, 18000, false], [W3, 12000, true]]);
  assert.equal(L.rows[bbva].at(-1).need, 22000);
});
