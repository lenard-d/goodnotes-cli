import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

interface Cursor { offset: number }
interface ByteRange { start: number; tagEnd: number; end: number }
type ArchiveField = ByteRange & ({ number: number; wire: 0; value: bigint } | { number: number; wire: 1 | 2 | 5; value: Buffer });
type BytesField = Extract<ArchiveField, { value: Buffer }>;
type IntegerField = Extract<ArchiveField, { value: bigint }>;
interface Frame { start: number; value: Buffer; end: number }
/** One title event with the fields that a rename replaces. */
interface TitleEvent {
  frame: Frame; event: BytesField; titleEnvelope: BytesField; title: BytesField; revision: bigint; documentId: string; text: string;
}
export interface ArchiveReport {
  path: string; title: string; documentId: string; titleRevision: string; titleEvent: string; eventCount: number;
  eventFields: Record<string, number>; notes: string[]; attachments: string[]; members: string[];
}

const EVENTS_MEMBER = 'index.events.pb';
const SCHEMA_MEMBER = 'schema.pb';
const TITLE_EVENTS: Record<number, string> = { 30: 'create', 31: 'rename' };
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const zipEnvironment = { ...process.env };
for (const key of ['UNZIP', 'UNZIPOPT', 'ZIPINFO', 'ZIPINFOOPT', 'ZIPOPT']) {
  delete zipEnvironment[key];
}

const MEMORY_LIMIT = 64 * 1024 * 1024;

// Standard output can hold note contents, so it never goes into an error. Only a check (`textOutput`) prints
// its diagnosis there. Every diagnosis is cut to a length that fits a log line.
function runZipTool(program: 'zip' | 'unzip', args: string[],
  { cwd, output = 'pipe', textOutput = false }: { cwd?: string; output?: 'pipe' | number; textOutput?: boolean } = {}): Buffer {
  try {
    return execFileSync(`/usr/bin/${program}`, args, {
      cwd,
      env: zipEnvironment,
      maxBuffer: MEMORY_LIMIT,
      stdio: ['ignore', output, 'pipe'],
    });
  } catch (error) {
    const detail = error.code === 'ENOBUFS' ? `The output is larger than ${MEMORY_LIMIT / 1024 / 1024} MiB.`
      : error.stderr?.toString().trim() || (textOutput && error.stdout?.toString().trim()) || `Exit code ${error.status ?? error.code}.`;
    // No cause: the original error object holds the complete output.
    throw new Error(`${program} could not read or update the archive: ${detail.slice(0, 500)}`);
  }
}

function readVarint(bytes: Buffer, cursor: Cursor): bigint {
  let result = 0n;
  for (let shift = 0n; shift <= 63n; shift += 7n) {
    if (cursor.offset >= bytes.length) throw new Error('Truncated Protobuf varint');
    const byte = bytes[cursor.offset++];
    if (shift === 63n && byte > 1) throw new Error('Protobuf varint exceeds 64 bits');
    result |= BigInt(byte & 0x7f) << shift;
    if (byte < 0x80) return result;
  }
  throw new Error('Invalid Protobuf varint');
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value % 0x80) | 0x80);
    value = Math.floor(value / 0x80);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function consumeBytes(bytes: Buffer, cursor: Cursor, length: number): Buffer {
  if (length > bytes.length - cursor.offset) throw new Error('Truncated Protobuf message');
  const start = cursor.offset;
  cursor.offset += length;
  return bytes.subarray(start, cursor.offset);
}

function consumeMessage(bytes: Buffer, cursor: Cursor): Buffer {
  const length = readVarint(bytes, cursor);
  if (length > BigInt(bytes.length - cursor.offset)) throw new Error('Truncated Protobuf message');
  return consumeBytes(bytes, cursor, Number(length));
}

function readFields(bytes: Buffer): ArchiveField[] {
  const fields: ArchiveField[] = [];
  const cursor = { offset: 0 };
  while (cursor.offset < bytes.length) {
    const start = cursor.offset;
    const key = readVarint(bytes, cursor);
    const tagEnd = cursor.offset;
    const number = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (number < 1 || number > 0x1fffffff) throw new Error('Invalid Protobuf field number');
    let value: bigint | Buffer;
    switch (wire) {
      case 0: value = readVarint(bytes, cursor); break;
      case 1: value = consumeBytes(bytes, cursor, 8); break;
      case 2: value = consumeMessage(bytes, cursor); break;
      case 5: value = consumeBytes(bytes, cursor, 4); break;
      default: throw new Error(`Unsupported Protobuf wire type ${wire}`);
    }
    fields.push({ number, wire, value, start, tagEnd, end: cursor.offset } as ArchiveField);
  }
  return fields;
}

function requireField<Wire extends 0 | 2>(fields: ArchiveField[], number: number, wire: Wire): Wire extends 0 ? IntegerField : BytesField {
  const matches = fields.filter((field) => field.number === number);
  if (matches.length !== 1 || matches[0].wire !== wire) {
    throw new Error(`Expected one Protobuf field ${number} with wire type ${wire}`);
  }
  return matches[0] as Wire extends 0 ? IntegerField : BytesField;
}

function readTitle(frame: Frame, fields: ArchiveField[], event: ArchiveField): TitleEvent {
  if (event.wire !== 2) throw new Error('Invalid document title event');
  const payload = readFields(event.value);
  const documentId = utf8.decode(requireField(fields, 1, 2).value);
  if (!UUID.test(documentId) || documentId !== utf8.decode(requireField(payload, 1, 2).value)) {
    throw new Error('Document ID mismatch in title event');
  }
  const titleEnvelope = requireField(payload, 2, 2);
  const titleFields = readFields(titleEnvelope.value);
  const title = requireField(titleFields, 1, 2);
  const revisionEnvelope = requireField(titleFields, 2, 2);
  const revision = requireField(readFields(revisionEnvelope.value), 1, 0).value;
  return { frame, event, titleEnvelope, title, revision, documentId, text: utf8.decode(title.value) };
}

function parseEvents(bytes: Buffer) {
  const titles: TitleEvent[] = [];
  const eventFields: Record<string, number> = {};
  let eventCount = 0;
  const cursor = { offset: 0 };
  while (cursor.offset < bytes.length) {
    const start = cursor.offset;
    const value = consumeMessage(bytes, cursor);
    const frame = { start, value, end: cursor.offset };
    const fields = readFields(value);
    eventCount += 1;
    let hasTitle = false;
    for (const field of fields) {
      if (field.number !== 1) eventFields[field.number] = (eventFields[field.number] ?? 0) + 1;
      if (Object.hasOwn(TITLE_EVENTS, field.number)) {
        if (hasTitle) throw new Error('Multiple title events in one Protobuf frame');
        titles.push(readTitle(frame, fields, field));
        hasTitle = true;
      }
    }
  }
  const current = selectTitle(titles);
  return { current, eventCount, eventFields };
}

function selectTitle(titles: TitleEvent[]): TitleEvent {
  if (!titles.length) throw new Error('No supported document title event in archive');
  const documentId = titles[0].documentId;
  if (titles.some((title) => title.documentId !== documentId)) {
    throw new Error('Multiple document IDs in archive title events');
  }
  const latest = titles.reduce((best, title) => title.revision > best.revision ? title : best);
  if (titles.filter((title) => title.revision === latest.revision).length > 1) {
    throw new Error('Ambiguous latest title revision in archive');
  }
  return latest;
}

function archiveMembers(archive: string): string[] {
  const members = runZipTool('unzip', ['-Z1', archive]).toString('utf8').replace(/\n$/, '').split('\n');
  if (!members.includes(EVENTS_MEMBER) || new Set(members).size !== members.length) {
    throw new Error('Expected one event index and unique member names in a Goodnotes archive');
  }
  return members;
}

// Hashes a member through a private temporary file, so its size does not matter and no content stays in memory.
function hashMember(archive: string, member: string): string {
  const scratch = mkdtempSync(join(tmpdir(), 'goodnotes-archive-'));
  try {
    const descriptor = openSync(join(scratch, 'member'), 'wx+', 0o600);
    try {
      runZipTool('unzip', ['-p', archive, member], { output: descriptor });
      const hash = createHash('sha256'), chunk = Buffer.alloc(1024 * 1024);
      for (let position = 0, read; (read = readSync(descriptor, chunk, 0, chunk.length, position)) > 0; position += read) hash.update(chunk.subarray(0, read));
      return hash.digest('hex');
    } finally { closeSync(descriptor); }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

function readArchive(path: string): { bytes: Buffer; current: TitleEvent; report: ArchiveReport } {
  const archive = resolve(path);
  const members = archiveMembers(archive);
  const bytes = runZipTool('unzip', ['-p', archive, EVENTS_MEMBER]);
  const { current, eventCount, eventFields } = parseEvents(bytes);
  const report = {
    path: archive,
    title: current.text,
    documentId: current.documentId,
    titleRevision: current.revision.toString(),
    titleEvent: TITLE_EVENTS[current.event.number],
    eventCount,
    eventFields,
    notes: members.filter((name) => /^notes\/[^/]+$/.test(name)),
    attachments: members.filter((name) => /^attachments\/[^/]+$/.test(name)),
    members,
  };
  return { bytes, current, report };
}

export function inspectArchive(path: string): ArchiveReport {
  return readArchive(path).report;
}

// The ZIP check proves only that the bytes are intact. A schema member that is not valid Protobuf means that
// this is no archive the CLI understands. The meaning of a readable member is not established, so the report
// calls the version unverified.
function archiveSchema(report: ArchiveReport): string {
  if (!report.members.includes(SCHEMA_MEMBER)) return 'absent';
  try { readFields(runZipTool('unzip', ['-p', report.path, SCHEMA_MEMBER])); }
  catch (error) { throw new Error(`The archive has unreadable schema metadata, so native import does not support it. ${error.message}`); }
  return 'readable, version not verified';
}

/** Checks one notebook archive before a native import. Unknown event fields are allowed and listed in the report. */
export function archiveImportInfo(path: string) {
  const { bytes, report } = readArchive(path);
  runZipTool('unzip', ['-tq', report.path], { textOutput: true });
  if (report.members.some(member => !/^(?:index\.(?:events|notes|search|attachments)\.pb|schema\.pb|thumbnail\.(?:jpg|png)|(?:attachments|notes)\/[0-9a-f-]{36}|(?:attachments|notes)\/)$/i.test(member))) {
    throw new Error('Native import currently supports a single notebook archive with UUID-named notes and attachments.');
  }
  const schema = archiveSchema(report);
  const pages = new Set<string>(), deletion = new Map<string, { revision: bigint; deleted: boolean }>(), cursor = { offset: 0 };
  while (cursor.offset < bytes.length) {
    const event = readFields(consumeMessage(bytes, cursor));
    for (const field of event.filter(field => [54, 56, 59].includes(field.number))) {
      const payload = readFields(field.value as Buffer);
      if (utf8.decode(requireField(payload, 1, 2).value) !== report.documentId) throw new Error('Archive page belongs to another document.');
      const id = utf8.decode(requireField(payload, 2, 2).value);
      if (!UUID.test(id)) throw new Error('Invalid archive page ID.');
      if (field.number === 54) { pages.add(id); continue; }
      const value = readFields(requireField(payload, 3, 2).value);
      const revision = requireField(readFields(requireField(value, 2, 2).value), 1, 0).value;
      const deleted = Boolean(value.find(field => field.number === 1)?.value ?? 0n);
      const previous = deletion.get(id);
      if (previous?.revision === revision && previous.deleted !== deleted) throw new Error('Ambiguous archive page deletion revision.');
      if (!previous || revision > previous.revision) deletion.set(id, { revision, deleted });
    }
  }
  if ([...deletion.keys()].some(id => !pages.has(id))) throw new Error('Archive changes a page without a creation event.');
  const pageCount = [...pages].filter(id => !deletion.get(id)?.deleted).length;
  if (!pageCount) throw new Error('The archive has no supported active notebook pages.');
  const attachments = report.attachments.map(member => ({ member, sha256: hashMember(report.path, member) }));
  return { ...report, schema, pageCount, attachments };
}

function replaceFieldValue(message: Buffer, field: ByteRange, value: Buffer): Buffer {
  return Buffer.concat([
    message.subarray(0, field.tagEnd),
    encodeVarint(value.length),
    value,
    message.subarray(field.end),
  ]);
}

function replaceTitle(bytes: Buffer, current: TitleEvent, newTitle: string): Buffer {
  const { frame, event, titleEnvelope, title } = current;
  const newEnvelope = replaceFieldValue(titleEnvelope.value, title, Buffer.from(newTitle, 'utf8'));
  const newPayload = replaceFieldValue(event.value, titleEnvelope, newEnvelope);
  const newFrame = replaceFieldValue(frame.value, event, newPayload);
  return Buffer.concat([
    bytes.subarray(0, frame.start),
    encodeVarint(newFrame.length),
    newFrame,
    bytes.subarray(frame.end),
  ]);
}

export function renameArchive(input: string, output: string, newTitle: string) {
  if (typeof newTitle !== 'string' || !newTitle.trim()
      || !newTitle.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(newTitle)) {
    throw new Error('Give the document a nonempty title with no control characters');
  }
  const destination = resolve(output);
  const { bytes, current, report } = readArchive(input);
  const scratch = mkdtempSync(join(dirname(destination), '.goodnotes-'));
  try {
    const candidate = join(scratch, 'copy.goodnotes');
    copyFileSync(report.path, candidate);
    chmodSync(candidate, 0o600);
    writeFileSync(join(scratch, EVENTS_MEMBER), replaceTitle(bytes, current, newTitle), { mode: 0o600 });
    runZipTool('zip', ['-q', candidate, EVENTS_MEMBER], { cwd: scratch });
    runZipTool('unzip', ['-tq', candidate], { textOutput: true });
    const verified = inspectArchive(candidate);
    if (verified.title !== newTitle
        || verified.documentId !== report.documentId
        || verified.members.join('\n') !== report.members.join('\n')) {
      throw new Error('Archive rewrite failed verification');
    }
    // Publish only a verified copy. A hard link fails if the destination already exists.
    linkSync(candidate, destination);
    return { ...verified, path: destination, previousTitle: report.title };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function attachmentKind(header: Buffer): 'pdf' | 'png' | 'jpeg' | 'unknown' {
  if (header.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'pdf';
  if (header.equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (header.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpeg';
  return 'unknown';
}

function extractAttachment(archive: string, directory: string, member: string) {
  const id = member.slice('attachments/'.length);
  const temporary = join(directory, id);
  const descriptor = openSync(temporary, 'wx+', 0o600);
  let byteLength: number;
  let kind: ReturnType<typeof attachmentKind>;
  try {
    runZipTool('unzip', ['-p', archive, member], { output: descriptor });
    const header = Buffer.alloc(8);
    const read = readSync(descriptor, header, 0, header.length, 0);
    byteLength = fstatSync(descriptor).size;
    kind = attachmentKind(header.subarray(0, read));
  } finally {
    closeSync(descriptor);
  }
  const extension = kind === 'unknown' ? 'bin' : kind;
  const path = join(directory, `${id}.${extension}`);
  renameSync(temporary, path);
  return { member, path, kind, byteLength };
}

export function extractArchiveAttachments(input: string, output: string) {
  const path = resolve(input);
  const outputDirectory = resolve(output);
  const members = archiveMembers(path)
    .filter((member) => member.startsWith('attachments/') && member !== 'attachments/');
  if (members.some((member) => !UUID.test(member.slice('attachments/'.length)))
      || new Set(members.map((member) => member.toLowerCase())).size !== members.length) {
    throw new Error('Expected attachment members named with unique UUIDs');
  }
  mkdirSync(outputDirectory, { mode: 0o700 });
  try {
    const attachments = members.map((member) => extractAttachment(path, outputDirectory, member));
    return { path, outputDirectory, attachments };
  } catch (error) {
    rmSync(outputDirectory, { recursive: true, force: true });
    throw error;
  }
}
