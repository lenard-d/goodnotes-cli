import { execFile } from 'node:child_process';
import type { Notify, SyncResult, WatchReport } from './sync-types.ts';

/** Shows a macOS notification. Errors are ignored, because an alert must never stop the sync. */
export function macNotification(title: string, message: string): void {
  execFile('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)',
    '-e', 'end run', title, message], () => {});
}

const HOUR = 60 * 60 * 1000;

// The kind of an error: its text without counts, IDs and temporary paths, which change from cycle to cycle.
const errorKind = (error: unknown) => String(error).replace(/\b\d+ (?:of \d+|imports)/g, '#').replace(/\S*goodnotes-(?:cli-)?[\w-]+\S*/g, '#')
  .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '#');

/**
 * Tracks watch reports. Notifies when `threshold` cycles in a row fail, and once when a cycle succeeds again.
 * If another kind of error then lasts for `threshold` cycles, it notifies again, so a small lasting error
 * cannot hide a complete stop. The limits keep an unstable connection from flooding the user: at most one
 * failure per hour, and the same kind again after 3 hours in a new outage or after 24 hours in the same one.
 * Without a message, a failed sync can stay unnoticed for weeks. This makes such a stop visible.
 */
export function failureAlert({ notify = macNotification, threshold = 3, now = Date.now }: { notify?: Notify; threshold?: number; now?: () => number } = {}) {
  let failures = 0, alerted = false, kind: string | undefined, sameKind = 0, last = -Infinity;
  const shown = new Map<string, { time: number; outage: number }>(); // Kind of error to the time and outage of its last notification.
  let outage = 0;
  return (report: Pick<WatchReport, 'ok' | 'error'>) => {
    if (report.ok) {
      if (alerted) notify('Goodnotes Sync läuft wieder', `Nach ${failures} fehlgeschlagenen Durchläufen klappt der Sync wieder.`);
      failures = 0; alerted = false; sameKind = 0; kind = undefined; outage += 1;
      return;
    }
    failures += 1;
    const current = errorKind(report.error);
    sameKind = current === kind ? sameKind + 1 : 1;
    kind = current;
    if ((alerted ? sameKind : failures) < threshold) return;
    const time = now(), previous = shown.get(kind);
    if (time - last < HOUR || previous && time - previous.time < (previous.outage === outage ? 24 : 3) * HOUR) return;
    alerted = true; last = time;
    shown.set(kind, { time, outage });
    notify('Goodnotes Sync gestoppt', `${failures} Durchläufe in Folge fehlgeschlagen: ${report.error}`);
  };
}

/**
 * Notifies at once when the installed Goodnotes writes a data format that direct imports do not support, usually
 * after an update. It repeats this once a day and tells the user when imports work again. Backups are not affected.
 * A report without `importFormat` says nothing about the format.
 */
export function formatAlert({ notify = macNotification, now = Date.now }: { notify?: Notify; now?: () => number } = {}) {
  let last: number | null = null;
  return ({ importFormat }: Pick<WatchReport, 'importFormat'>) => {
    if (!importFormat) return;
    if (importFormat.supported) {
      if (last !== null) notify('Goodnotes-Import läuft wieder', `Goodnotes ${importFormat.goodnotes} wird unterstützt. Neue PDFs werden wieder importiert.`);
      last = null;
    } else if (last === null || now() - last >= 24 * HOUR) {
      last = now();
      notify('Goodnotes-Import gestoppt', `Goodnotes ${importFormat.goodnotes} nutzt ein neues Datenformat. Neue PDFs werden nicht importiert, bis das CLI angepasst ist. Backups laufen weiter.`);
    }
  };
}

const failedTransfers = new Set(['waiting-server', 'webdav-error', 'invalid-backup']);

/**
 * Summarizes the operational failures of one sync run, or returns null. Steps report such failures as data, so
 * a run that could not download anything still returns normally. A missing backup (HTTP 404) and a PDF on hold
 * are normal waits. The summary has only counts and status codes, because it goes into logs and notifications.
 */
export function syncFailure({ transfers = [], imports = [], autoImports = [], uncertainImports = 0 }:
  { transfers?: SyncResult[]; imports?: SyncResult[]; autoImports?: SyncResult[]; uncertainImports?: number }): string | null {
  const parts: string[] = [];
  const failed = transfers.filter(entry => failedTransfers.has(entry.action));
  if (failed.length) {
    const kinds = new Set(failed.map(entry => entry.status ? `${entry.action} ${entry.status}` : entry.action));
    parts.push(`${failed.length} of ${transfers.length} PDF transfers failed (${[...kinds].join(', ')}).`);
  }
  // An unsupported data format has its own message, because backups still work.
  // A hold with a path belongs to one PDF. Without a path, the writer refused or lost the whole batch.
  if ([...imports, ...autoImports].some(entry => entry.action === 'import-hold' && !entry.path && !entry.unsupportedFormat)) parts.push('The Goodnotes writer failed.');
  if (uncertainImports) parts.push(`${uncertainImports} imports are unconfirmed. Check them with sync status before you import again.`);
  return parts.join(' ') || null;
}
