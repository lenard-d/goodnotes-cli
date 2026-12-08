import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { itemCommandPlan } from '../lib/item-commands.mjs';

const library = '/explicit/test/Library';

test('maps simple file commands to the shared item planner', () => {
  assert.deepEqual(itemCommandPlan('folder', ['create', 'BIO.E Übungen'], { library, parent: '/Courses/BIO' }), {
    operations: [{ action: 'create-folder', name: 'BIO.E Übungen', parent: '/Courses/BIO' }],
  });
  assert.deepEqual(itemCommandPlan('rename', ['/Courses/BIO/Skript', 'Lecture 01'], { library, root: 'ROOT' }), {
    root: 'ROOT', operations: [{ action: 'rename', item: '/Courses/BIO/Skript', name: 'Lecture 01' }],
  });
  assert.deepEqual(itemCommandPlan('move', ['DOCUMENT-ID'], { library, parent: 'FOLDER-ID', position: 'K' }), {
    operations: [{ action: 'move', item: 'DOCUMENT-ID', parent: 'FOLDER-ID', position: 'K' }],
  });
});

test('requires an explicit library and destination and rejects unused location flags', () => {
  assert.throws(() => itemCommandPlan('rename', ['a', 'b'], {}), /explicit stopped test library/);
  assert.throws(() => itemCommandPlan('folder', ['create', 'a'], { library }), /Set --parent/);
  assert.throws(() => itemCommandPlan('move', ['a'], { library }), /Set --parent/);
  assert.throws(() => itemCommandPlan('rename', ['a', 'b'], { library, parent: '/' }), /does not take/);
  assert.throws(() => itemCommandPlan('folder', ['create', 'a', 'extra'], { library, parent: '/' }), /Use: folder create/);
});

test('the executable refuses an implicit production write before it opens a database', () => {
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'rename', 'DOES-NOT-EXIST', 'Changed'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Writes require --library/);
  assert.equal(result.stdout, '');
});
