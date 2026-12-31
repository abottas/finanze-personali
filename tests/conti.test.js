// Archiviare e riattivare un conto.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../src/core/commands.js';
import { runIntegrityChecks } from '../src/core/integrity.js';
import { validateState } from '../src/core/validate.js';
import { createEmptyState } from '../src/core/state.js';
import { ctx, expectError } from './helpers.js';

test('un conto archiviato si può riattivare (tracciato nel registro)', async () => {
  let s = createEmptyState(ctx());
  const r = await C.addAccount(s, ctx(), { name: 'Prova', openingCents: 0, openingDate: '2026-01-01' }); s = r.state;
  s = (await C.archiveAccount(s, ctx(), r.result)).state;
  assert.equal(s.accounts[0].archived, true);
  s = (await C.unarchiveAccount(s, ctx(), r.result)).state;
  assert.equal(s.accounts[0].archived, false);
  assert.deepEqual(validateState(s), []); assert.equal((await runIntegrityChecks(s)).ok, true);
  await expectError(C.unarchiveAccount(s, ctx(), r.result), 'non_archiviato');
});

test('elimina un conto creato per errore; se usato, no', async () => {
  let s = createEmptyState(ctx());
  const mk = async (n, c = 0) => { const r = await C.addAccount(s, ctx(), { name: n, openingCents: c, openingDate: '2026-01-01' }); s = r.state; return r.result; };
  const A = await mk('A', 10000), B = await mk('Sbagliato');
  const t = await C.addTransfer(s, ctx(), { fromAccountId: A, toAccountId: B, cents: 5000 }); s = t.state;
  await expectError(C.deleteAccount(s, ctx(), B), 'conto_usato');                 // trasferimento valido: non si elimina
  s = (await C.voidTransfer(s, ctx(), t.result, 'errore')).state;
  s = (await C.deleteAccount(s, ctx(), B)).state;                                   // annullato: si toglie con il conto
  assert.equal(s.accounts.length, 1); assert.equal(s.transfers.length, 0);
  assert.deepEqual(validateState(s), []); assert.equal((await runIntegrityChecks(s)).ok, true);
  assert.ok(s.audit.some((e) => e.action === 'delete' && e.entity === 'account'));
});
test('fondo: "non serve il bonifico" non muove denaro e non chiede più bonifici', async () => {
  let s = createEmptyState(ctx());
  const mk = async (n, c) => { const r = await C.addAccount(s, ctx(), { name: n, openingCents: c, openingDate: '2026-01-01' }); s = r.state; return r.result; };
  const A = await mk('A', 100000), B = await mk('B', 50000);
  const f = await C.addFund(s, ctx(), { name: 'Viaggio', kind: 'goal', accountId: B, goal: { targetCents: 70000, priority: 1 } }); s = f.state;
  s = (await C.assignToFund(s, ctx(), f.result, 70000, '', A)).state;
  s = (await C.setFundNoTransfer(s, ctx(), f.result, true)).state;
  const { snapshot, pendingTransfers } = await import('../src/core/derive.js');
  assert.deepEqual(pendingTransfers(s, snapshot(s)), []);
  assert.equal(snapshot(s).balances[A], 100000);                                    // nessun denaro mosso
  s = (await C.assignToFund(s, ctx(), f.result, 100, '', B)).state;                  // riserva anche sul conto di destinazione: nessun ping-pong
  assert.deepEqual(pendingTransfers(s, snapshot(s)), []);
  s = (await C.setFundNoTransfer(s, ctx(), f.result, false)).state;
  assert.equal(pendingTransfers(s, snapshot(s)).length, 1);                           // riattivando, il bonifico torna
  assert.deepEqual(validateState(s), []);
});

test('spesa futura senza fondo: non tocca saldi né libero; "Pagato" la registra sul conto scelto', async () => {
  const { snapshot } = await import('../src/core/derive.js');
  let s = createEmptyState(ctx());
  const mk = async (n, c) => { const r = await C.addAccount(s, ctx(), { name: n, openingCents: c, openingDate: '2026-01-01' }); s = r.state; return r.result; };
  const A = await mk('A', 100000), B = await mk('B', 50000);
  const p = await C.addPlanned(s, ctx(), { name: 'Barbiere', kind: 'purchase', cents: 1800, dueDate: '2099-01-10', accountId: A, fundMode: 'none' }); s = p.state;
  assert.equal(s.funds.length, 0);                                                  // nessun fondo creato
  assert.equal(snapshot(s).balances[A], 100000); assert.equal(snapshot(s).freeByAccount[A], 100000);
  s = (await C.completePlanned(s, ctx(), { id: p.result, date: ctx().today, cents: 1700, accountId: B })).state;   // pagata da un altro conto, importo diverso
  assert.equal(snapshot(s).balances[B], 50000 - 1700); assert.equal(snapshot(s).balances[A], 100000);
  assert.deepEqual(validateState(s), []); assert.equal((await runIntegrityChecks(s)).ok, true);
});

test('fondo spalmato su due conti: porto solo una parte sul conto attuale, senza cambiare il conto del fondo', async () => {
  const { snapshot } = await import('../src/core/derive.js');
  let s = createEmptyState(ctx());
  const mk = async (n, c) => { const r = await C.addAccount(s, ctx(), { name: n, openingCents: c, openingDate: '2026-01-01' }); s = r.state; return r.result; };
  const R = await mk('Rev', 100000), B = await mk('Bbva', 100000);
  const f = await C.addFund(s, ctx(), { name: 'Viaggio', kind: 'goal', accountId: R, goal: { targetCents: 100000, priority: 1 } }); s = f.state;
  s = (await C.assignToFund(s, ctx(), f.result, 48000, '', R)).state;
  s = (await C.assignToFund(s, ctx(), f.result, 26000, '', B)).state;
  await expectError(C.relocateFund(s, ctx(), f.result, R), 'nessuna_parte');
  s = (await C.relocateFund(s, ctx(), f.result, R, { onlyFrom: [B] })).state;
  const sn = snapshot(s);
  assert.equal(sn.funds[f.result].byAccount[R], 74000); assert.equal(sn.funds[f.result].byAccount[B] ?? 0, 0);
  assert.equal(sn.balances[B], 100000 - 26000); assert.equal(sn.balances[R], 100000 + 26000);   // un bonifico reale BBVA → Rev
  assert.equal(s.funds[0].accountId, R);
  assert.deepEqual(validateState(s), []); assert.equal((await runIntegrityChecks(s)).ok, true);
});
