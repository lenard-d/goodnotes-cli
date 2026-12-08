import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneLabLibrary, labStatus, writeLabEvents } from '../lib/lab-store.mjs';

function fixture(context) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goodnotes-lab-guard-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const library = join(directory, 'Library');
  mkdirSync(join(library, 'Databases'), { recursive: true });
  return { directory, library };
}

test('refuses writes and lab status for an unmarked library', context => {
  const { library } = fixture(context);
  assert.throws(() => labStatus('unused-framework', library), /Use lab clone/);
  assert.throws(() => writeLabEvents('unused-framework', library, () => {
    throw new Error('The builder must not run');
  }), /Use lab clone/);
});

test('refuses a clone inside its source and refuses symbolic links', context => {
  const { directory, library } = fixture(context);
  assert.throws(() => cloneLabLibrary('unused-framework', library, join(library, 'copy')), /outside its source/);
  symlinkSync(join(directory, 'outside'), join(library, 'link'));
  assert.throws(() => cloneLabLibrary('unused-framework', library, join(directory, 'copy')), /symbolic links/);
});

test('refuses a marked library held open by another process', { skip: process.platform !== 'darwin' }, context => {
  const { directory, library } = fixture(context);
  writeFileSync(join(library, '.goodnotes-cli-lab.json'), JSON.stringify({ format: 1, library, replica: '1' }));
  const db = new DatabaseSync(join(library, 'Databases/projection.sqlite'));
  try {
    db.exec('CREATE TABLE active(id INTEGER); BEGIN; SELECT * FROM active;');
    const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [
      '--disable-warning=ExperimentalWarning', cli, 'lab', 'status', '--library', library, '--app', join(directory, 'unused.app'),
    ], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /library is in use/);
  } finally { db.close(); }
});
