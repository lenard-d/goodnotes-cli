import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { exportNativePDF, newOutput } from '../lib/native-files.mjs';
import { importNativeFile } from '../lib/native-import.mjs';

test('requires a new output and rejects dangling links before it starts a runtime', async context => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gn-native-output-')));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'existing.pdf');
  writeFileSync(output, 'keep');
  await assert.rejects(exportNativePDF('/missing-runtime', 'document', output), /already exists/);
  assert.equal(readFileSync(output, 'utf8'), 'keep');
  const dangling = join(dir, 'dangling.pdf');
  symlinkSync(join(dir, 'missing.pdf'), dangling);
  assert.throws(() => newOutput(dangling), /already exists/);
  assert.equal(newOutput(join(dir, 'new.pdf')), join(dir, 'new.pdf'));
});

test('requires an explicit test runtime and refuses conflicting library options', () => {
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const command = ['--disable-warning=ExperimentalWarning', cli, 'export-pdf', 'document', '/tmp/new.pdf'];
  const missing = spawnSync(process.execPath, command, { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /requires --runtime/);
  const conflicting = spawnSync(process.execPath, [...command, '--runtime', '/missing', '--library', '/production'], { encoding: 'utf8' });
  assert.equal(conflicting.status, 1);
  assert.match(conflicting.stderr, /Omit --app and --library/);
});

test('rejects native writes without a destination, with an unsupported input, or with an empty title', async context => {
  await assert.rejects(importNativeFile('/missing-runtime', '/missing-file'), /requires --parent/);
  await assert.rejects(importNativeFile('/missing-runtime', undefined, { parent: '/', blankName: ' ' }), /title/);
  const dir = mkdtempSync(join(tmpdir(), 'gn-native-import-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'source.zip');
  writeFileSync(input, 'input must remain intact');
  await assert.rejects(importNativeFile('/missing-runtime', input, { parent: '/' }), /supports a PDF or a single/);
  assert.equal(readFileSync(input, 'utf8'), 'input must remain intact');
});

test('requires a marked runtime for import and notebook creation', () => {
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  for (const args of [['import', '/missing.pdf'], ['document', 'create', 'Notes']]) {
    const run = extra => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--parent', '/', ...extra], { encoding: 'utf8' });
    assert.match(run([]).stderr, /require --runtime/);
    for (const flag of ['--library', '--app', '--position', '--identity']) {
      const result = run(['--runtime', '/missing-runtime', flag, 'forbidden']);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /use their marked runtime/);
    }
  }
});
