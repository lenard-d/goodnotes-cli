import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { archiveImportInfo, extractArchiveAttachments, inspectArchive, renameArchive } from '../lib/archive.mjs';
import { createHash } from 'node:crypto';

const documentId = '8A3D4E61-2AEB-4F2C-98BF-AE61EB06873B';
const eventIndex = 'index.events.pb';
const note = 'notes/B9F5E2EA-F4AD-4782-A86A-2CE4ED65B4FE';
const attachment = 'attachments/5A5A5A5A-1111-4111-8111-5A5A5A5A5A5A';
const noteBytes = Buffer.from([0, 0x12, 0x34, 0xff]);
const attachmentBytes = Buffer.from('%PDF-1.4\n');

function varint(value) {
  const bytes = [];
  do {
    const remainder = value & 0x7f;
    value >>>= 7;
    bytes.push(value ? remainder | 0x80 : remainder);
  } while (value);
  return Buffer.from(bytes);
}

function frame(payload) {
  return Buffer.concat([varint(payload.length), payload]);
}

function field(number, value) {
  return Buffer.concat([varint(number * 8 + 2), frame(Buffer.from(value))]);
}

function titleEvent(number, title, revision) {
  const revisionData = Buffer.from([8, revision, 16, 17]);
  const titleData = Buffer.concat([field(1, title), field(2, revisionData), field(3, 'keep me')]);
  const payload = Buffer.concat([field(1, documentId), field(2, titleData), field(19, 'opaque')]);
  return frame(Buffer.concat([
    field(1, documentId),
    field(number, payload),
    Buffer.from([29, 0x00, 0x01, 0x02, 0x03]),
  ]));
}

function events(title) {
  return Buffer.concat([
    titleEvent(30, 'Original notebook', 1),
    titleEvent(31, title, 4),
    frame(Buffer.concat([field(1, documentId), field(54, Buffer.from([0xff, 0x00]))])),
    titleEvent(31, 'Old rename', 3),
  ]);
}

function fixture(context, indexBytes) {
  const root = mkdtempSync(join(tmpdir(), 'goodnotes-archive-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'notes'));
  mkdirSync(join(root, 'attachments'));
  writeFileSync(join(root, note), noteBytes);
  writeFileSync(join(root, attachment), attachmentBytes);
  writeFileSync(join(root, eventIndex), indexBytes);
  const input = join(root, 'input.goodnotes');
  execFileSync('/usr/bin/zip', ['-q', input, eventIndex, note, attachment], { cwd: root });
  return { input, output: join(root, 'output.goodnotes') };
}

function member(archive, path) {
  return execFileSync('/usr/bin/unzip', ['-p', archive, path]);
}

test('checks active archive pages and attachment bytes before a native import', context => {
  const page = 'B9F5E2EA-F4AD-4782-A86A-2CE4ED65B4FE';
  const pageEvent = (tag, extra = Buffer.alloc(0)) => frame(field(tag,
    Buffer.concat([field(1, documentId), field(2, page), extra])));
  const deleted = (value, revision) => field(3, Buffer.concat([
    value ? Buffer.from([8, 1]) : Buffer.alloc(0), field(2, Buffer.from([8, revision, 16, 1])),
  ]));
  const { input } = fixture(context, Buffer.concat([
    titleEvent(30, 'Import test', 1), pageEvent(54),
    pageEvent(56, deleted(true, 1)), pageEvent(59, deleted(false, 2)),
  ]));
  const info = archiveImportInfo(input);
  assert.equal(info.pageCount, 1);
  assert.deepEqual(info.notes, [note]);
  assert.deepEqual(info.attachments, [{ member: attachment,
    sha256: createHash('sha256').update(attachmentBytes).digest('hex') }]);
  const empty = fixture(context, Buffer.concat([titleEvent(30, 'Empty', 1), pageEvent(54), pageEvent(56, deleted(true, 1))]));
  assert.throws(() => archiveImportInfo(empty.input), /no supported active/);
});

// A one-page notebook archive with replaced members. The filler compresses well, so the archive stays small.
const sentinel = 'PRIVATE-NOTE-CONTENT';
const large = () => Buffer.alloc(65 * 1024 * 1024, sentinel);
function importable(context, members) {
  const page = frame(field(54, Buffer.concat([field(1, documentId), field(2, note.slice('notes/'.length))])));
  const { input } = fixture(context, Buffer.concat([titleEvent(30, 'Import test', 1), page]));
  const root = join(input, '..');
  for (const [path, bytes] of Object.entries(members)) writeFileSync(join(root, path), bytes);
  if (Object.keys(members).length) execFileSync('/usr/bin/zip', ['-q', '-1', input, ...Object.keys(members)], { cwd: root });
  return input;
}

test('refuses unreadable schema metadata and reports a readable version as unverified', context => {
  assert.throws(() => archiveImportInfo(importable(context, { 'schema.pb': Buffer.of(0xff) })), /unreadable schema metadata/);
  assert.equal(archiveImportInfo(importable(context, { 'schema.pb': Buffer.of(8, 24) })).schema, 'readable, version not verified');
  // Protobuf permits unknown fields, so they alone never stop an import.
  const page = frame(field(54, Buffer.concat([field(1, documentId), field(2, note.slice('notes/'.length))])));
  const extra = importable(context, { [eventIndex]: Buffer.concat([titleEvent(30, 'Import test', 1), page,
    frame(Buffer.concat([field(1, documentId), field(999, 'new')]))]) });
  const info = archiveImportInfo(extra);
  assert.deepEqual([info.schema, info.pageCount, info.eventFields[999]], ['absent', 1, 1]);
});

test('hashes an attachment that is larger than the memory limit', context => {
  const bytes = large();
  const [result] = archiveImportInfo(importable(context, { [attachment]: bytes })).attachments;
  assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
});

test('an error about a large or damaged archive is short and has no note content', context => {
  const input = importable(context, { [eventIndex]: large() });
  assert.throws(() => inspectArchive(input), error => {
    assert.match(error.message, /larger than 64 MiB/);
    assert(error.message.length < 600 && !error.message.includes(sentinel) && error.cause === undefined);
    return true;
  });
  const stored = importable(context, {});
  // Damages stored attachment bytes. The ZIP check must report the member, not its data.
  execFileSync('/usr/bin/zip', ['-q', '-0', stored, attachment], { cwd: join(stored, '..') });
  const bytes = readFileSync(stored), at = bytes.indexOf(attachmentBytes);
  bytes[at + 1] ^= 1;
  writeFileSync(stored, bytes);
  assert.throws(() => archiveImportInfo(stored), error => /bad CRC|testing/i.test(error.message) && error.message.length < 600);
});

test('renames the highest revision and preserves all other bytes', (context) => {
  const { input, output } = fixture(context, events('Current notebook'));
  const original = readFileSync(input);
  const before = inspectArchive(input);
  assert.equal(before.title, 'Current notebook');
  assert.equal(before.titleRevision, '4');
  assert.deepEqual(before.notes, [note]);
  assert.deepEqual(before.attachments, [attachment]);

  const newTitle = 'Zentralübung 🧪 '.repeat(11).trim();
  const result = renameArchive(input, output, newTitle);
  assert.equal(result.previousTitle, 'Current notebook');
  assert.equal(result.title, newTitle);
  assert.equal(result.documentId, documentId);
  assert.deepEqual(member(output, eventIndex), events(newTitle));
  assert.deepEqual(member(output, note), noteBytes);
  assert.deepEqual(member(output, attachment), attachmentBytes);
  assert.deepEqual(readFileSync(input), original);
});

test('refuses to overwrite an existing file', (context) => {
  const { input, output } = fixture(context, events('Current notebook'));
  writeFileSync(output, 'existing data');
  assert.throws(() => renameArchive(input, output, 'New title'), { code: 'EEXIST' });
  assert.equal(readFileSync(output, 'utf8'), 'existing data');
});

test('refuses an index with two title events at the highest revision', (context) => {
  const bytes = Buffer.concat([titleEvent(31, 'First', 4), titleEvent(31, 'Second', 4)]);
  const { input, output } = fixture(context, bytes);
  assert.throws(() => renameArchive(input, output, 'New title'), /Ambiguous latest title revision/);
  assert.throws(() => readFileSync(output), { code: 'ENOENT' });
});

test('extracts original attachment bytes into a new directory', (context) => {
  const { input, output } = fixture(context, events('Current notebook'));
  const result = extractArchiveAttachments(input, output);
  assert.equal(result.outputDirectory, output);
  assert.equal(result.attachments.length, 1);
  const item = result.attachments[0];
  assert.equal(item.member, attachment);
  assert.equal(item.kind, 'pdf');
  assert.equal(item.byteLength, attachmentBytes.length);
  assert.ok(item.path.endsWith('5A5A5A5A-1111-4111-8111-5A5A5A5A5A5A.pdf'));
  assert.deepEqual(readFileSync(item.path), attachmentBytes);
  assert.throws(() => extractArchiveAttachments(input, output), { code: 'EEXIST' });
  assert.deepEqual(readFileSync(item.path), attachmentBytes);
});
