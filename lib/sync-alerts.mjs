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
