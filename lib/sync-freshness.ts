// Warns when handwriting does not reach the vault although the sync itself runs without an error: Goodnotes on
// the iPad stopped uploading backups, or Goodnotes on this Mac no longer receives the notes from iCloud.
// Every doubt means silence. A warning that is often wrong is soon ignored. The check is off until the user turns it
// on, because the meaning of the Goodnotes column `notes_updated_at` is not documented.
import { readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Library } from './library.ts';
import { macNotification } from './sync-alerts.ts';
import { atomicWrite, childPath, digest } from './sync-files.ts';
import { withSync } from './sync-store.ts';
import type { Notify, SyncContext, SyncOptions, SyncResult, SyncState } from './sync-types.ts';

/** The upload time and contents of a backup. `time` is null when the server has no file. */
interface BackupVersion { time: number | null; hash?: string }
/** A wait for a newer backup, or for newer notes on this Mac. */
interface Wait { since: number; notified?: boolean; after?: number; uploaded?: number; pages?: string }
interface NotebookRecord { location: string; seen: number; backup: BackupVersion | null; pages: string; behind?: Wait; mac?: Wait }
type Records = Record<string, NotebookRecord>;
interface NotebookState {
  id: string; path: string; isNew: boolean; location: string; backup: BackupVersion; writtenAt: number | null; pages: string;
}
interface LateNotebook { kind: 'backup' | 'mac'; id: string; path: string; since: number; record: Wait }
interface SavedFreshness { late: { kind: string; path: string; since: string }[]; ignored?: string[]; notifiedAt?: number; records?: Records }

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const MARGIN = 5 * MINUTE; // Clock differences, and writing while an upload runs.
const BACKUP_WAIT = 3 * DAY; // Goodnotes uploads only while it is open. Notes from Friday can wait on a closed iPad until Monday.
const MAC_WAIT = 3 * DAY; // The PDF is already in the vault. Only the recognized text and new names are late.

/**
 * Converts a stored Goodnotes time to Unix milliseconds. The unit of the column is not documented. The ranges of
 * the usual units do not overlap for dates since 2015, so the value itself shows its unit. Otherwise null.
 */
export function noteTime(value: number | null, now: number): number | null {
  if (!Number.isFinite(value) || value! <= 0) return null;
  const cocoa = Date.UTC(2001, 0, 1);
  const readings = [value!, value! * 1000, value! / 1000, cocoa + value!, cocoa + value! * 1000, cocoa + value! / 1000];
  return readings.find(time => time >= Date.UTC(2015, 0, 1) && time <= now + DAY) ?? null;
}

/**
 * Compares notebooks with their backups and returns the next records and the late notebooks.
 * `backup.time` is the upload time, or null when the server has no file at this path.
 */
export function checkFreshness(notebooks: NotebookState[], previous: Records, now: number) {
  const records: Records = {}, late: LateNotebook[] = [];
  const newest = Math.max(0, ...notebooks.map(notebook => notebook.writtenAt ?? 0));
  for (const { id, path, isNew, location, backup, writtenAt, pages } of notebooks) {
    let record = previous[id];
    // A move changes the backup path. The missing file there is no proof of a problem, so waiting starts again.
    if (record?.location !== location || record.seen > now) record = { location, seen: now, backup: null, pages };
    const { behind, mac, ...base } = record;
    const next: NotebookRecord = { ...base, backup, pages };
    const uploaded = backup.time ?? (isNew ? 0 : record.seen);
    if (writtenAt !== null && writtenAt > uploaded + MARGIN) {
      // Each upload proves that backups work, so the waiting starts again with it.
      next.behind = behind && record.backup?.time === backup.time && behind.since <= now ? behind : { since: now };
      if (now - next.behind.since >= BACKUP_WAIT) late.push({ kind: 'backup', id, path, since: next.behind.since, record: next.behind });
    }
    // New bytes in the backup without any newer writing or page here: the iPad has notes that this Mac does not have.
    // An upload can also follow without a change. So this counts only while nothing newer arrives in any notebook.
    const changed = record.backup?.time && backup.time && record.backup.hash !== backup.hash;
    const expected: Wait | null = mac ?? (changed ? { since: now, after: record.backup!.time!, uploaded: backup.time!, pages: record.pages } : null);
    if (expected && expected.since <= now && writtenAt !== null && writtenAt <= expected.after! && newest <= expected.uploaded! && pages === expected.pages) {
      next.mac = expected;
      if (now - expected.since >= MAC_WAIT) late.push({ kind: 'mac', id, path, since: expected.since, record: expected });
    }
    records[id] = next;
  }
  // Nobody writes in most notebooks at once. Then Goodnotes rebuilt its index or exported everything again.
  const suspicious = (kind: string) => late.filter(entry => entry.kind === kind).length > Math.max(10, notebooks.length / 2);
  const ignored = new Set(['backup', 'mac'].filter(suspicious));
  return { records, late: late.filter(entry => !ignored.has(entry.kind)), ignored: [...ignored] };
}

function names(entries: LateNotebook[]): string {
  const list = entries.slice(0, 3).map(entry => basename(entry.path, '.pdf')).join(', ');
  return entries.length > 3 ? `${list} und ${entries.length - 3} weitere` : list;
}

/** Each late notebook is announced once. New ones wait until a day after the last message. */
export function announce(late: LateNotebook[], notifiedAt: number, now: number, notify: Notify): number {
  // An upload without a change looks the same as an old Mac library, so the kind `mac` is only recorded.
  const open = late.filter(entry => entry.kind === 'backup' && !entry.record.notified);
  if (!open.length || notifiedAt <= now && now - notifiedAt < DAY) return notifiedAt;
  notify('Goodnotes-Backup fehlt', `Neue Handschrift ist seit über drei Tagen nicht im Backup: ${names(open)}. Öffne Goodnotes auf dem iPad und prüfe das automatische Backup.`);
  for (const entry of open) entry.record.notified = true;
  return now;
}

function readNotebooks(state: SyncState, transfers: SyncResult[], store: string, now: number) {
  const checked = new Map(transfers.filter(entry => ['downloaded', 'waiting-backup'].includes(entry.action)).map(entry => [entry.path, entry.action]));
  const notebooks: NotebookState[] = [], unknown: string[] = [];
  const library = new Library(join(store, 'Databases/projection.sqlite'));
  try {
    for (const binding of state.bindings) {
      if (!['active', 'new'].includes(binding.status)) continue;
      const document = library.documentState(binding.documentId);
      // Without an answer from the server or a reliable library row, the old record stays as it is.
      if (!checked.has(binding.path) || document.state === 'unavailable') { unknown.push(binding.documentId); continue; }
      if (document.state !== 'active' || document.passwordProtected || document.path !== binding.goodnotesPath) continue;
      const pages = library.pages(document.id);
      const times = pages.map(page => noteTime(page.notesUpdatedAt, now)).filter((time): time is number => time !== null);
      let backup: BackupVersion = { time: null };
      if (checked.get(binding.path) === 'downloaded') {
        // Without a server time, the download time counts. It is later than the upload, so it can only hide a warning.
        backup = { time: binding.remote?.modified ?? Math.round(statSync(childPath(state.inbox, binding.backup)).mtimeMs), hash: binding.remote?.hash };
      }
      notebooks.push({ id: binding.documentId, path: binding.path, isNew: binding.status === 'new', location: binding.backup, backup,
        writtenAt: times.length ? Math.max(...times) : null,
        pages: digest(JSON.stringify(pages.map(page => [page.id, page.position, page.rotation, page.backgroundId, page.sourcePage]))) });
    }
  } finally { library.close(); }
  return { notebooks, unknown };
}

function readRecords(file: string): SavedFreshness | null {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const settingsFile = (directory: string) => join(directory, 'freshness.json');

/** The `sync backup-warning` command: turns the check on or off, or shows the setting and the open cases. */
export function backupWarningCommand(args: string[], options: SyncOptions) {
  if (args.length !== 2 || options.on && options.off) throw new Error('Use sync backup-warning DIRECTORY [--on | --off].');
  return withSync(args[1], ({ directory }) => {
    const file = settingsFile(directory);
    if (options.off) rmSync(file, { force: true });
    let saved: SavedFreshness | null = null;
    // A second --on keeps the running waits. It also repairs a damaged file.
    try { saved = readRecords(file); } catch (error) { if (!options.on) throw error; }
    if (options.on && !saved) atomicWrite(file, JSON.stringify({ late: [], notifiedAt: 0, records: {} }, null, 2) + '\n');
    if (options.on) saved = readRecords(file);
    return { enabled: saved !== null, ...(saved && { late: saved.late }) };
  });
}

/**
 * Runs after a watch cycle with its transfer results, if the check is on. It writes only `freshness.json` in the
 * profile, which also is the switch. It never throws, because the PDF sync must go on. A cycle without server
 * access checks nothing.
 */
export async function warnAboutOldNotes(path: string, { transfers }: { transfers?: SyncResult[] }, context: Pick<SyncContext, 'store' | 'now' | 'notify'>) {
  if (!transfers?.length) return null;
  try {
    if (readRecords(settingsFile(path)) === null) return null;
    return await withSync(path, ({ directory, state }) => {
      const now = (context.now ?? Date.now)(), file = settingsFile(directory);
      const saved = readRecords(file);
      if (saved === null) return null;
      const previous = saved.records ?? {};
      const { notebooks, unknown } = readNotebooks(state, transfers, context.store, now);
      const { records, late, ignored } = checkFreshness(notebooks, previous, now);
      for (const id of unknown) if (previous[id]) records[id] = previous[id];
      const notifiedAt = announce(late, saved.notifiedAt ?? 0, now, context.notify ?? macNotification);
      const result = { late: late.map(({ kind, path: pdf, since }) => ({ kind, path: pdf, since: new Date(since).toISOString() })), ...(ignored.length && { ignored }) };
      const text = JSON.stringify({ ...result, notifiedAt, records }, null, 2) + '\n';
      if (text !== JSON.stringify(saved, null, 2) + '\n') atomicWrite(file, text);
      return result;
    });
  } catch (error) { return { error: error.message }; }
}
