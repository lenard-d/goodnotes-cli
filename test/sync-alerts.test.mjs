import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failureAlert } from '../lib/sync-alerts.mjs';

test('notifies once after three failed cycles in a row and once when the sync recovers', () => {
  const sent = [];
  const alert = failureAlert({ notify: (title, message) => sent.push({ title, message }) });
  alert({ ok: false, error: 'Lock' }); alert({ ok: true }); alert({ ok: false, error: 'Lock' }); alert({ ok: false, error: 'Lock' });
  assert.equal(sent.length, 0);
  alert({ ok: false, error: 'Another sync owns this profile.' });
  alert({ ok: false, error: 'Another sync owns this profile.' });
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /3 Durchläufe.*Another sync/);
  alert({ ok: true }); alert({ ok: true });
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /läuft wieder/);
});
