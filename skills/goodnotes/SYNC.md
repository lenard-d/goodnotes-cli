# PDF sync

Handwriting travels one way: iPad → Goodnotes Auto Backup → WebDAV server → inbox on the Mac → vault PDF. New vault PDFs go the other way once, as an import. A **profile** is the private directory that holds `state.json` and `last-run.json`.

The full guide, with setup, is [PDF-SYNC.md](https://github.com/lenard-d/goodnotes-cli/blob/main/PDF-SYNC.md).

## Diagnose

1. **Find the profile.** A background job names it in its arguments: `grep -l goodnotes ~/Library/LaunchAgents/*.plist`, then `plutil -p` that file. Otherwise ask the user.
2. **Read `PROFILE/last-run.json`.** `at` shows whether the watcher is alive: it should be younger than a few intervals. `ok` and `error` cover the whole cycle. `transfers` lists the downloads of this cycle and `entries` the state of each PDF. `unchanged` and `deleted` are finished. `needs-import-or-link` is a vault PDF without a notebook, often on purpose: compare it with the `autoImport` rule in `goodnotes sync status PROFILE`. Every other entry is waiting, and its `reason` usually names the fix.
3. **Find the station where it stops.** Compare the notebook in `last-run.json` with the table. Done when you can name one station and show the entry or timestamp that proves it.

| Sign | Station | Fix |
| --- | --- | --- |
| `at` is old | Watcher | Check the job with `launchctl print gui/$(id -u)/LABEL`. Lost access to the library means that the job's Node.js binary needs Full Disk Access again. |
| `waiting-server`, `webdav-error` | Server | Check the server, and Tailscale if the connection uses it. |
| `waiting-backup` | iPad | No backup exists at this path. The user opens Goodnotes on the iPad and checks Auto Backup. |
| `unchanged`, but handwriting is missing | iPad | The server still has the older PDF. Same fix. |
| `waiting-stable` | None | Normal. The next cycle publishes it. |
| `hold` with a Git reason | Vault | The old PDF must be committed before it is replaced. |
| `hold` because the page count differs | Mac library | The backup is newer than the library on this Mac, or the reverse. The user opens Goodnotes on the Mac and lets iCloud finish. |
| `importFormat.supported` is `false` in `last-run.json` | Goodnotes update | Imports pause until the CLI supports the version. Backups continue. |
| `Another sync owns this profile` | None | The watcher is in a cycle, which can fill most of its interval. Wait until `at` in `last-run.json` changes, then run the command at once. |

Change a profile only through `goodnotes sync` commands. `state.json` and `profile.flock` protect the user's PDFs from being overwritten.

## Import PDFs

Every import follows [Live writes](SKILL.md#live-writes). `VAULT_FILE` is relative to the vault.

- One PDF: `goodnotes sync import PROFILE VAULT_FILE --direct`
- Several PDFs: `goodnotes sync import-pending PROFILE --direct --include FOLDER --exclude WORD`. It takes every unlinked PDF that matches, so list them first with `goodnotes sync plan PROFILE` (action `needs-import-or-link`).
- Every future PDF: `goodnotes sync auto-import PROFILE --include FOLDER`. This saves a standing permission for live writes, so confirm the folder with the user.

After Goodnotes has started once, the next sync cycle links the new notebook. Done when `goodnotes sync status PROFILE` lists the PDF under `bindings`.

If an import is `delivery-uncertain`: open Goodnotes, close it, and let one cycle run. If the notebook is still missing, run `goodnotes sync release PROFILE VAULT_FILE` with Goodnotes closed. It checks the library for traces before it frees the import.

## Link an existing PDF

`goodnotes sync link PROFILE VAULT_FILE --document UUID --backup BACKUP_FILE` connects a vault PDF to a notebook. From then on, the sync replaces that PDF. Open both and confirm that they show the same material first.
