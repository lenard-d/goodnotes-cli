import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { replayNativeLab } from '../lib/lab-native.mjs';

test('refuses a moved or mismatched native runtime before starting an app', async context => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goodnotes-runtime-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'goodnotes-runtime.json'), JSON.stringify({ format: 1, directory: '/a-different-directory' }));
  await assert.rejects(replayNativeLab(directory), /runtime marker does not match/);
});

test('refuses a runtime manifest supplied through a symbolic link', async context => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goodnotes-runtime-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'other.json'), '{}');
  symlinkSync(join(directory, 'other.json'), join(directory, 'goodnotes-runtime.json'));
  await assert.rejects(replayNativeLab(directory), /regular file/);
});
