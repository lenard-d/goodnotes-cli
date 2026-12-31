# PDF sync

Scope: PDF files and handwriting. Text Documents are excluded.

The intended flow is:

```text
New vault PDF -> one Goodnotes import -> write on iPad
                                        |
                              Goodnotes PDF Auto Backup
                                        |
                              private WebDAV receiver
                                        |
                              Mac downloads and checks
                                        |
                              same PDF path in the vault
```

Goodnotes owns the notes after import. The returned PDF contains flattened handwriting. The sync does not import its own returned PDF again. It keeps private records outside the vault. The transfer mirror and cached PDFs are also outside the vault. There is only one visible PDF per linked vault path.

## What works, and what remains open

| Function | Evidence | Limit |
| --- | --- | --- |
| Private WebDAV receiver | Protocol tests over HTTPS; real PDF round trip; restart persistence; source and login refusal checks; a full folder of notebook PDFs received and parsed | A server inventory does not prove that the whole iPad queue is empty. |
| Read normal installed-library document IDs and deletion state | Read-only SQLite adapter; active, deleted, missing and trashed-parent tests | A missing row or deleted ancestor is not treated as an explicit document deletion. Local cloud state can lag the iPad. |
| Link PDFs, check a plan, download backups, publish stable PDFs, mirror explicit deletions | Live bindings match the backups; existing files updated and new files created; all prior versions recoverable from Git; handwriting visually checked in a published PDF | Real erasing and deletion cycles on the iPad remain untested. Automated tests cover these cases. Reviewed local revisions use the user-selected Goodnotes version after exact Git recovery checks. |
| Avoid downloading unchanged PDFs again | Server tags saved in private state; real HTTP 304 response and later scheduled runs verified | Reuse requires an unchanged local mirror and a valid PDF. Missing or altered mirrors require a full transfer. |
| Recover after an interrupted publication | Persistent operation record and tests before and after replacement | A different local file stops recovery. The kernel releases the profile lock when a process dies. |
| Import a new vault PDF into the normal installed app | `sync import` sends a macOS file-open request and saves its pending record first | Complete the Goodnotes import dialog in the shown folder. For imports without the dialog, use a direct mode. |
| Confirm an import without duplicate retries | Tests require a new document ID, exact source bytes, correct folder and page count | A locally available original attachment is required. Unknown or multiple matches wait. The guessed backup path must be checked against the real iPad backup tree. |

These checks do not establish complete app reverse engineering. Existing `import`, `document create`, and native `export-pdf` commands remain limited to the altered offline test app. By default, sync reads the normal library and sends a standard import request. Only the direct modes below write the event database, and only while Goodnotes is closed. No mode patches or replaces the installed app.

## Write modes

| Command | Changes in the vault | Changes in the Goodnotes library |
| --- | --- | --- |
| `status`, `plan` | None | None |
| `discover`, `link`, `relink` | None | None |
| `fetch` | None. Downloads go to the private inbox. | None |
| `run`, `watch` without a saved rule | Publishes and deletes linked PDFs | None |
| `run`, `watch` with an `auto-import` rule | Publishes and deletes linked PDFs | Writes matching new PDFs while Goodnotes is closed |
| `import` | None | None. Goodnotes imports the PDF after you complete its dialog. |
| `import --direct`, `import-pending --direct` | None | Writes the PDFs while Goodnotes is closed |

`sync status` shows the saved rule under `autoImport`. The value `null` means that automatic import is off.

## Setup

The vault, inbox and state directories must be separate. The scope is an existing folder relative to the vault. The Goodnotes parent must already exist. Only linked PDFs can be replaced or deleted. With `--discover`, each cycle links exact matches and registers new Goodnotes PDFs inside this folder and all nested folders.

```sh
mkdir -p "$HOME/Library/Application Support/GoodnotesSync/inbox"
./goodnotes sync init "$HOME/Library/Application Support/GoodnotesSync/notes" \
  --vault "$HOME/MyVault" \
  --scope 'Courses' \
  --inbox "$HOME/Library/Application Support/GoodnotesSync/inbox" \
  --parent '/Courses' --discover

./goodnotes sync status "$HOME/Library/Application Support/GoodnotesSync/notes"
./goodnotes sync plan "$HOME/Library/Application Support/GoodnotesSync/notes"
```

Inspect the vault PDF, Goodnotes ID and real backup path before linking. `VAULT_FILE` is relative to the vault. `BACKUP_FILE` is relative to the chosen WebDAV destination, not the WebDAV root. For a backup at `/Goodnotes/Courses/.../Script.pdf`, use destination `Goodnotes` and backup `Courses/.../Script.pdf`.

```sh
./goodnotes sync link PROFILE VAULT_FILE --document DOCUMENT_UUID --backup BACKUP_FILE
./goodnotes sync fetch PROFILE --connection PRIVATE_CONNECTION.json
./goodnotes sync plan PROFILE
./goodnotes sync run PROFILE --connection PRIVATE_CONNECTION.json
./goodnotes sync watch PROFILE --connection PRIVATE_CONNECTION.json --interval 60
```

`fetch` downloads and validates linked backups but does not replace vault files. `plan` uses the local mirror and does not change vault files. It can cache a proposed PDF for validation. `run` and `watch` perform replacements and deletions. The default watch interval is 60 seconds. No background job is installed by these commands. Stop `watch` with Ctrl+C.

`sync discover PROFILE` updates private bindings without writing vault PDFs. Automatic discovery requires an exact path and exact stored source or backup bytes for an existing file. Different revisions and ambiguous paths stay on hold. A Goodnotes-only PDF is registered as new. Two stable downloads must agree before it is created. Creation never replaces an existing file or a missing path tracked by Git. New files must then be committed before later updates can replace them.

For a reviewed local revision, use `sync link PROFILE VAULT_FILE --document UUID --backup BACKUP_FILE --accept-goodnotes`. This explicitly makes Goodnotes the current version, even if the local page count differs or an old download is invalid. The exact local bytes must already be in Git HEAD. The binding records that recovery commit. Backup validation, stable observations, and the final Git check still apply. Discovery never selects this policy by itself.

Downloads use at most four concurrent requests. `watch` keeps one Node process alive for protected library reads. It atomically writes only the latest cycle to `PROFILE/last-run.json`. The interval is measured from cycle start; cycles never overlap. If a cycle takes longer than the interval, the next starts after it finishes. The CLI does not grant macOS access itself. An executable without a saved grant can request data access at startup. For a background job, see [Run it as a background job](#run-it-as-a-background-job).

The private connection file must have mode 600. Its fields are:

```json
{
  "server": "https://goodnotes.example.com/",
  "username": "goodnotes",
  "password": "save the private password here",
  "destination": "Goodnotes",
  "address": "100.64.0.1"
}
```

`address` is optional. It pins this connection to a Tailscale IPv4 address when the Mac does not use Tailnet DNS. TLS still checks the server hostname and certificate. The downloader does not follow redirects. Do not place this file in the vault, source tree, command arguments, or Git. A transfer is limited to 256 MiB. The current Git helper can read committed files up to 128 MiB, so larger PDFs will stop before replacement.

The destination name is case-sensitive. Use exactly the folder name that you set in Goodnotes Auto Backup. If the server is only reachable over Tailscale, Tailscale must be active on the iPad.

## New PDFs and uncertain imports

```sh
./goodnotes sync import PROFILE VAULT_FILE
```

Complete the normal import dialog in the folder returned by the command. A later `run` or `fetch` checks the new ID and original PDF before linking. A matching existing title or source hash refuses another import. The watcher lists new PDFs as `needs-import-or-link`. Without an `auto-import` rule, it does not import them. If delivery fails, inspect Goodnotes first. An uncertain request stays recorded and cannot be sent again by accident.

### Direct import without the dialog

```sh
./goodnotes sync import PROFILE VAULT_FILE --direct
./goodnotes sync import-pending PROFILE --direct --include 'Semester 1' --exclude submission --exclude 'old version'
```

`--direct` writes the notebook straight into the stopped Mac library. Goodnotes must be closed, and it must have applied all earlier events. The command appends the events a PDF import creates: document, attachment, one template and one page per PDF page, and the current page. It uses the identity and replica of this Mac's recent local events, and indexes them as local, low-priority events. On its next start, Goodnotes applies them and uploads them to iCloud. The iPad then shows the notebook. `sync run` links it by its known document ID, exact PDF bytes and page count.

`import-pending` writes every selected unlinked PDF in one RocksDB batch, because Goodnotes must start between two separate direct writes. If the exact vault folder does not exist in Goodnotes, the notebook goes to the nearest existing parent folder. A PDF is held when the folder already has a notebook with the same title or PDF bytes, or with the same first page text in any attachment that starts at page 1. PDFs without text fall back to two shared title words. Pages with a rotation of 90, 180 or 270 degrees keep it.

Checked on 19 December 2026 with Goodnotes 7.1.30: a one-page test notebook reached the iPad and accepted handwriting. A lab copy of the real library applied seven notebooks with up to 1,411 pages; page order, page size and attachment bytes matched. Goodnotes stores template sizes in PDF points times 11/6. Back up `Data/Library` before the first direct import on a new Goodnotes version. A direct write stops before it copies or writes anything if recent local events do not use event schema 24. Check a new schema in a lab library first. After a Goodnotes update, open the app once and let it work before the next direct write, because the check can only see events that the new version has written.

If the writer stops before the write, the import is free again and its attachment copies are removed. If the CLI cannot know whether the write arrived, it keeps everything and marks the import `delivery-uncertain`. Automatic imports then wait. Do not edit `state.json`. Follow these steps:

1. Open Goodnotes once, close it and run `sync run PROFILE`. If the write arrived, this links the notebook.
2. If the notebook is missing, keep Goodnotes closed and run `sync release PROFILE VAULT_FILE`.

`release` looks for the saved document ID in the library and in its events. It frees the import only if both have no trace of it. It deletes no file and names the attachment copy that may be left.

If you delete an imported notebook in Goodnotes before sync has linked it, other automatic imports go on, and this PDF stays on hold. `sync release` then allows a new import. An `auto-import` rule imports it again in its next cycle.

### Failure alerts and retired notebooks

`sync watch` shows a macOS notification after three failed cycles in a row, and one more when a cycle succeeds again. It also notifies when another kind of error lasts for three cycles. The same error appears again after 24 hours, or after 3 hours if the sync worked in between. There is at most one failure message per hour. A cycle also fails when the server cannot be reached, refuses a transfer or sends an invalid PDF, when the direct writer fails, or while an import is unconfirmed. A missing backup and a PDF on hold are normal waits. `run`, `fetch` and `import-pending` then print their report with a `failure` text and exit with code 1. A notebook that Goodnotes deletes before its first PDF reaches the vault is retired: its binding becomes a deletion record without a file.

### Goodnotes updates that stop imports

An `auto-import` rule also checks after each Goodnotes session whether direct writes support the data format of the installed app. If an update changes the format, a macOS notification appears at once, without waiting for a new PDF. It repeats once a day, and one more appears when imports work again. Imports wait during this time, and backups continue. The check runs only while Goodnotes is closed, because the new version must first write events. The field `importFormat` in `last-run.json` shows the version and the result.

### Warning about old notes

**This check is off by default.** It reads the column `notes_updated_at` as the time of writing. That is not proven. If the column holds the time when this Mac received a note, warnings can be wrong. Do this read-only test once before you turn the check on. Run the commands in the CLI folder:

1. Open Goodnotes on this Mac, wait until it is up to date, and save the values: `./goodnotes pages NOTEBOOK > /tmp/before.json`
2. Let the Mac sleep. Write one word on one page of this notebook on the iPad and note the time. Close Goodnotes on the iPad after its upload.
3. Wake the Mac an hour later. Open Goodnotes, wait until the word appears, and compare: `./goodnotes pages NOTEBOOK > /tmp/after.json; diff /tmp/before.json /tmp/after.json`
4. Show the new `notesUpdatedAt` value as a time: `node -e 'import("./lib/sync-freshness.mjs").then(m => console.log(String(new Date(m.noteTime(Number(process.argv[1]), Date.now())))))' VALUE`
5. Open another page on the iPad without writing, wait for iCloud and compare again.

The test is passed if only the written page changed, its value is the time of writing and not the time when the Mac woke up, and reading changed nothing. Then turn the check on:

```sh
./goodnotes sync backup-warning PROFILE --on
```

`--off` turns it off and deletes its record. Without an option, the command shows the setting and the open cases. If it reports `Another sync owns this profile`, try again after a few seconds.

The sync can run without an error while no new handwriting arrives. `sync watch` therefore compares the time of the last writing in the Mac library with the backups on the server. It looks for two cases:

- **The backup is missing.** This Mac has newer handwriting than the last backup, and for three days no new backup came. A macOS notification appears. Open Goodnotes on the iPad and check Auto Backup.
- **The Mac library is old.** A changed backup came, but after three days this Mac still has no newer writing for it or for any other notebook. The PDF in the vault is current. Open Goodnotes on the Mac, so that names, deletions and recognized text can follow. This case is only recorded, because an upload without a change looks the same.

It stays silent when there is no proof of a problem:

- Each new backup of a notebook starts the three days again, so daily writing with working backups never warns.
- A server that cannot be reached gives no answer about backups. The failure alert covers that case.
- Protected, moved and untouched notebooks do not count. After a move, only new writing counts.
- If more than ten notebooks and more than half of them seem late at once, Goodnotes probably rebuilt its index. This is only recorded.
- Each case is announced once, with at most one round of messages per day.

The check needs `--connection`. It writes only `PROFILE/freshness.json`.

### Automatic import, Goodnotes moves and folder writes

`sync auto-import PROFILE --include FOLDER --exclude WORD` saves a rule. Each `run` and `watch` cycle then direct-imports matching new vault PDFs while Goodnotes is closed. It waits while earlier direct imports are not yet applied, and each report lists the held PDFs with the reason. It checks a held PDF again after ten minutes. `--off` removes the rule. For example, `--include 'Semester 1' --exclude submission` imports new PDFs in that folder, except files with `submission` in their name.

Goodnotes writes `-` for the characters `& | / ? : + %` in backup names. The sync uses the same names and corrects older bindings by itself.

When a linked notebook is renamed or moved inside the configured Goodnotes folder, the cycle keeps the vault file and updates the Goodnotes path and the Auto Backup path. Publication waits for a backup at the new path. Moves out of the folder stay on hold. A move onto a path that another notebook uses, or used before, also stays on hold, because the backup there can show the other notebook. The same check stops a publication when a second notebook takes the path of a linked one. Rename both notebooks in Goodnotes. The hold continues if you rename or delete only one, because the old backup can show either of them. If you checked the PDF at a formerly used path, confirm it with `sync relink`.

`sync relink` can also move a binding to another vault file of the same notebook: pass the new vault file with `--document` and `--backup`.

`folder create`, `rename` and `move` accept `--direct` for the real stopped library. `items PLAN.json --direct` applies a whole `lab items` plan in one batch, so a new folder and a move into it (`"parent": "@key"`) land together.

If the user cancelled the dialog, keep the pending request while checking the app. There is no automatic retry or pending-request reset command in this pilot. Preserve `state.json`, inspect the target folder and the `beforeIds`, then clear only the confirmed cancelled request under an exclusive profile lock. A dedicated cancel-and-verify command remains a practical CLI gap.

## Searchable handwriting in Obsidian

Obsidian does not search inside PDFs. This command writes the handwriting and text boxes that Goodnotes recognized as Markdown notes into the vault, so the normal Obsidian search finds them:

```sh
./goodnotes sync notes PROFILE --folder 'Courses/Handwriting'
```

Each linked PDF with recognized text gets one note in the same subfolder structure, for example `Courses/Handwriting/Biology/Lecture 01 (Handschrift).md`. The note has one section per page with text. The heading of a section opens the synced PDF at that page. The text of the printed PDF is not included.

The command writes the notes at once and saves the folder. After that, each `run` and `watch` cycle refreshes them. A note is written only when its text changes. `sync notes PROFILE` shows the folder and the last result, including errors. If a command reports `Another sync owns this profile`, the watcher is in a cycle. Try again after a few seconds. `sync notes PROFILE --off` stops the refresh and removes the generated notes.

- Goodnotes data is only read. The local library must be up to date, so new iPad handwriting appears after Goodnotes on this Mac has received and recognized it.
- Each generated note has a checksum. If you edit a note, sync never changes or removes it again and lists it under `held`. Rename or delete it to get a new one. A changed link target, for example after a rename in Obsidian, is not an edit.
- When a notebook is deleted in Goodnotes or its PDF is no longer linked, its unedited note is removed. When the text index has no text for a notebook, the note stays.
- A crash can leave a hidden `.goodnotes-*.tmp` file. The next runs remove such files in the notes folder when they are older than an hour.
- Two profiles can use the same folder. Each one changes only its own notes. If both need the same file name, the second one is listed under `held`.
- Password-protected notebooks get no note, because the text would be readable in the vault and its Git history.
- Page numbers follow the current Goodnotes order. After you insert or move pages, links can open a wrong page until the next backup reaches the vault.
- A problem with the notes never stops the PDF sync and shows no notification.

## Replacement, deletion and conflicts

- The proposed PDF must pass PDFKit validation and match the current Goodnotes page count.
- At first linking, the vault and Goodnotes page counts can differ only when the vault bytes match a complete stored Goodnotes source PDF. This permits added note pages. An unrelated local revision still stops linking.
- Two cycles must see the same PDF hash, at least ten seconds apart. The system's monotonic clock measures this time, so a changed clock setting cannot shorten it. This reduces the risk of taking a file during upload. It does not prove that Goodnotes has finished all queued edits.
- A server error, missing backup or invalid download holds publication. Remote absence never means deletion.
- Before replacement or deletion, `HEAD` must contain exactly the current PDF bytes. Staged changes to that path also stop the operation. Sync does not create commits or change the five-minute vault commit setting.
- An external Mac edit stops the operation. Missing local files do not delete Goodnotes documents.
- Only a linked document's explicit local Goodnotes deletion state can delete its vault PDF. Two observations are required. Missing documents, a missing parent, a changed root, or an uncertain local state hold the operation.
- A deletion record remains after removal. This record prevents the old remote Auto Backup copy from restoring the deleted PDF.
- A vault rename or move inside the scope is followed automatically. Each `run` and `watch` cycle checks linked PDFs whose file is missing. If exactly one unlinked PDF in the scope has the exact bytes of the last published version, the binding moves to that path and the report lists it under `renames`. A renamed file with changed contents, several identical copies, or a move outside the scope stays on hold.
- A Goodnotes rename or move inside the configured folder is followed, see "Automatic import, Goodnotes moves and folder writes". A move out of the folder holds the operation. To link again by hand, restore a deleted vault PDF from Git if needed, check the actual Goodnotes ID and backup path, then use `sync relink PROFILE VAULT_FILE --document DOCUMENT_UUID --backup BACKUP_FILE`. Relinking changes only the private record and requires an existing local PDF. It can also accept an explicitly reviewed Mac revision. It does not import or overwrite a Goodnotes document.

An operation record is saved before the file change. The old PDF is first renamed to a hidden `.goodnotes-*.previous` file in the same folder. Sync then checks the bytes that it really moved and creates the new PDF without replacing any file. It removes the hidden file only when its bytes are the committed old version. If an editor saved in between, sync keeps every version and names the files to compare. After an interruption, the next `run` first looks at the vault file. If the new contents are in place, it records the result. If the old contents are still there, the record expires and the current backup and Goodnotes state are checked again. Any other contents hold only that notebook. `sync status` shows the held operation in the `interrupted` field of its binding. Run only one watcher per profile. Cache cleanup is manual in this pilot; never remove a PDF referenced by a pending operation.

The profile lock is a kernel lock on `PROFILE/profile.flock`. Never remove that file, because two processes could then lock two different files. `PROFILE/lock/owner.json` shows the current owner. A new run replaces it after a crash. Only a lock directory that an older version left without a complete owner file needs a manual check.

Git recovery is local `git show RECOVERY_COMMIT:VAULT_FILE > RESTORED_FILE`. Check that output before replacing a working file. The private binding stores the recovery commit. A five-minute auto-commit setting is not a five-minute end-to-end delivery guarantee. Goodnotes scheduling, an offline iPad, the server connection, local library lag, the Mac watcher and the next commit can add delay.

## Checks and next acceptance steps

Run `node --test test/*.test.mjs`. The PDF sync tests use real temporary Git repositories, valid PDF files, PDFKit parsing, and injected document and network states. They cover same-path publication, erasing handwriting through a later export, exact Git recovery, staged and external edits, explicit deletion, stale remote copies, relinking, interrupted work, locks, unsafe paths, invalid PDFs, ambiguous imports and hidden credentials. Added checks cover exact-source linking after page insertion, several stored backgrounds, conditional downloads, altered mirrors, recursive discovery, new-file creation without replacement, interrupted creation, reviewed revisions with exact Git recovery, and four-request transfer limits.

## Run it as a background job

The CLI installs no background job. You can run `sync watch` from a macOS LaunchAgent. This guide uses the example label `com.example.goodnotes-sync`.

- Run one `sync watch PROFILE --connection PRIVATE_CONNECTION.json` process per profile. Set `KeepAlive`, and an exit timeout of about 45 seconds so that a cycle can finish.
- macOS asks for access to the Goodnotes library for each executable. Use a separate copy of Node.js for the job and grant that copy Full Disk Access in System Settings. Keep its path and binary during CLI updates. A changed binary can need a new grant. It is a general Node.js executable with broad access, not a restricted helper.
- The job runs while the Mac is awake and the user is logged in. The WebDAV server can accept iPad backups while the Mac is offline.
- You can discard standard output. The latest cycle report is `PROFILE/last-run.json`.

Inspect the job:

```sh
launchctl print "gui/$(id -u)/com.example.goodnotes-sync"
cat PROFILE/last-run.json
```

Stop or restart it:

```sh
launchctl bootout "gui/$(id -u)/com.example.goodnotes-sync"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.example.goodnotes-sync.plist"
```

Use `bootout` to unload a KeepAlive job. `disable` alone does not stop an already loaded process. Allow the current cycle to finish before you change profile files or the installed source. Check the owner PID before removing a stale lock.

The job imports new vault PDFs by itself only if its profile has an `auto-import` rule. Check this with `sync status`. A changed local revision stops that file for review. Neither a missing server copy nor a missing library row deletes a file.

Still untested on a real iPad: erasing a mark and checking the next export, and deleting a separate document. Automated tests cover both.
