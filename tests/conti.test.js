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
