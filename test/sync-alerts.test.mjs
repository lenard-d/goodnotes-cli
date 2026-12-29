import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failureAlert, formatAlert, syncFailure } from '../lib/sync-alerts.mjs';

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

// Feeds one report per simulated minute and returns the minutes with a notification.
function simulate(minutes, reportAt) {
  const sent = [];
  let minute = 0;
  const alert = failureAlert({ notify: (title, message) => sent.push({ minute, title, message }), now: () => minute * 60000 });
  for (; minute < minutes; minute++) alert(reportAt(minute));
  return sent;
}
const failed = error => ({ ok: false, error });

test('a lasting small error does not hide a later stop', () => {
  const sent = simulate(200, minute => failed(minute < 100 ? '1 of 70 PDF transfers failed (invalid-backup).' : 'No Goodnotes database.'));
  assert.deepEqual(sent.map(item => item.minute), [2, 102]);
  assert.match(sent[1].message, /No Goodnotes database/);
  // A single different cycle is not a new lasting error.
  assert.equal(simulate(200, minute => failed(minute === 100 ? 'Lock' : 'Disk')).length, 1);
});

test('the same kind of error is recognized although its details change', () => {
  const day = 24 * 60;
  const sent = simulate(3 * day, minute => failed(`${1 + minute % 9} of 70 PDF transfers failed (waiting-server). /tmp/goodnotes-cli-a${minute}/rocks-tool`));
  assert.deepEqual(sent.map(item => item.minute), [2, 2 + day, 2 + 2 * day]);
});

test('an unstable connection does not flood the user', () => {
  const sent = simulate(24 * 60, minute => minute % 4 === 3 ? { ok: true } : failed('waiting-server'));
  assert.equal(sent.length, 16); // Every three hours one failure and its recovery.
  // Changing errors stay below one failure per hour.
  const changing = simulate(24 * 60, minute => failed(`Error ${String.fromCharCode(65 + Math.floor(minute / 3) % 26)}${Math.floor(minute / 78)}`));
  assert(changing.length <= 24);
});

test('an unsupported Goodnotes format is announced at once, daily, and when it ends', () => {
  const sent = [];
  let hour = 0;
  const alert = formatAlert({ notify: (title, message) => sent.push({ hour, title, message }), now: () => hour * 3600000 });
  alert({ importFormat: { goodnotes: '7.2', supported: true } });
  assert.equal(sent.length, 0);
  for (; hour < 30; hour++) alert(hour % 5 ? { importFormat: { goodnotes: '8.0', supported: false } } : { ok: false });
  assert.deepEqual(sent.map(item => item.hour), [1, 26]);
  assert.match(sent[0].title, /Import gestoppt/); assert.match(sent[0].message, /8\.0/);
  alert({ importFormat: { goodnotes: '8.0', supported: true } });
  assert.match(sent[2].title, /Import läuft wieder/);
});

test('an unsupported format does not count as a failed sync', () => {
  assert.equal(syncFailure({ autoImports: [{ action: 'import-hold', reason: 'schema', unsupportedFormat: true }] }), null);
  assert.match(syncFailure({ autoImports: [{ action: 'import-hold', reason: 'other' }] }), /writer failed/);
});
