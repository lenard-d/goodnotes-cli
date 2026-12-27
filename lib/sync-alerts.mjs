import { execFile } from 'node:child_process';

/** Shows a macOS notification. Errors are ignored, because an alert must never stop the sync. */
export function macNotification(title, message) {
  execFile('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)',
    '-e', 'end run', title, message], () => {});
}

/**
 * Tracks watch reports and notifies once when `threshold` cycles in a row fail, and once when a cycle succeeds again.
 * Without a message, a failed sync can stay unnoticed for weeks. This makes such a stop visible.
 */
export function failureAlert({ notify = macNotification, threshold = 3 } = {}) {
  let failures = 0, alerted = false;
  return report => {
    if (report.ok) {
      if (alerted) notify('Goodnotes Sync läuft wieder', `Nach ${failures} fehlgeschlagenen Durchläufen klappt der Sync wieder.`);
      failures = 0; alerted = false;
      return;
    }
    failures += 1;
    if (!alerted && failures >= threshold) {
      alerted = true;
      notify('Goodnotes Sync gestoppt', `${failures} Durchläufe in Folge fehlgeschlagen: ${report.error}`);
    }
  };
}

const failedTransfers = new Set(['waiting-server', 'webdav-error', 'invalid-backup']);

/**
 * Summarizes the operational failures of one sync run, or returns null. Steps report such failures as data, so
 * a run that could not download anything still returns normally. A missing backup (HTTP 404) and a PDF on hold
 * are normal waits. The summary has only counts and status codes, because it goes into logs and notifications.
 */
export function syncFailure({ transfers = [], imports = [], autoImports = [], uncertainImports = 0 }) {
  const parts = [];
  const failed = transfers.filter(entry => failedTransfers.has(entry.action));
  if (failed.length) {
    const kinds = new Set(failed.map(entry => entry.status ? `${entry.action} ${entry.status}` : entry.action));
    parts.push(`${failed.length} of ${transfers.length} PDF transfers failed (${[...kinds].join(', ')}).`);
  }
  // A hold with a path belongs to one PDF. Without a path, the writer refused or lost the whole batch.
  if ([...imports, ...autoImports].some(entry => entry.action === 'import-hold' && !entry.path)) parts.push('The Goodnotes writer failed.');
  if (uncertainImports) parts.push(`${uncertainImports} imports are unconfirmed. Check them with sync status before you import again.`);
  return parts.join(' ') || null;
}
