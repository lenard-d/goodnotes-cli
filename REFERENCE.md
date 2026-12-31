# Command reference

Details and limits of each command. Start with the [README](README.md). All paths are examples.

The native test commands were checked with Goodnotes 7.1.30 (build 3962760.264631382) on Apple silicon. They use an altered copy of the app and do not prove sync in the normal installed app.

## Read the library

Run these commands from the repository directory, or use `goodnotes` if it is on your `PATH`.

```sh
./goodnotes --help
./goodnotes identities
./goodnotes list '/Courses/Biology'
./goodnotes tree '/Courses' --depth 2
./goodnotes find 'Lecture'
./goodnotes info ITEM_UUID
./goodnotes item-state '/My notebook'
./goodnotes outlines '/My notebook'
./goodnotes history ITEM_UUID
./goodnotes event-types
./goodnotes event-schema
./goodnotes audit-events
```

Use `--json` for machine-readable results. A library path can match more than one root. Use the item ID when the tool reports an ambiguous path. Use `roots` and `list / --root UUID` to inspect one root.

`history` can return an empty list for an item with no events in the current local store. `--raw` includes the original event bytes. Event records can contain private data.

`audit-events` checks the event and sequence indexes. It reports counts and returns a failure status when it finds missing or inconsistent references.

## Read recognized handwriting

Goodnotes recognizes handwriting itself and stores the text in `Databases/fts.sqlite`. These commands only read that file.

```sh
goodnotes search photosynthesis
goodnotes search cell membrane --in '/Courses/Biology'
goodnotes search '"cell membrane"' --candidates 3
goodnotes text '/Courses/Biology/Lecture 01' --markdown > lecture-01.md
goodnotes text '/Courses/Biology/Lecture 01' --candidates 3 --json
```

`search` lists the pages that contain all words, in any order, with notebook, page, and an excerpt. Double quotes keep a phrase together. `--in` limits the search to a folder or notebook. By default it matches the best guess only. `--candidates N` also matches up to N readings per word. Pages that need another reading come last and are marked `unsicher`, or `uncertain` in JSON. `text --candidates N` lists up to N alternatives per word, separated by `|`. Text quality depends on Goodnotes' own recognition. Formulas and drawings usually come out as noise.

To find handwriting from Obsidian, let the PDF sync write it as Markdown notes. See [searchable handwriting in Obsidian](PDF-SYNC.md#searchable-handwriting-in-obsidian).

## MCP server for AI assistants

`goodnotes mcp` serves read-only tools over stdio with the Model Context Protocol (MCP): `list`, `tree`, `find`, `search`, `read_text`, `page_image`, `info`, and `outlines`. It has no write tools. Each call opens the library fresh.

`page_image` shows an assistant one page with its handwriting, for formulas and drawings that text recognition garbles. You can ask, for example: "Look at page 12 of Lecture 03 and explain the diagram." Each call returns exactly one page, at most 1568 pixels on the longer side and at most 700 KB. It uses the renderer of `export-ink`, so the same limits apply. The result counts missing parts and says when this Mac has no handwriting for the page. Password-protected notebooks are refused.

The server itself uses no network and removes its temporary files after each call. If it is stopped during a call, a later `page_image` call removes the rest after an hour. But an assistant that runs in the cloud, such as Claude, receives the text and images of the tools it calls.

```sh
claude mcp add --scope user goodnotes -- goodnotes mcp
```

The contents of password-protected notebooks stay closed. `read_text`, `text` and `outlines` refuse them, and `search` leaves out their pages. Their names stay visible in `list`, `tree`, `find` and `info`.

## Create, rename, and move in a test library

The simple commands use the same verified writer as `lab items`. They require an explicit `--library` with a matching test marker. They refuse a library in use. Only ordinary folders and notebook documents have metadata write support.

Quit the app that uses the source library before `lab prepare`. The test directory must be new. This copies the app and library and keeps the installed app separate.

`identities` lists the source library's local user IDs. If it lists more than one, select the intended identity with `lab prepare DIRECTORY --identity VALUE`. The tool refuses an ambiguous selection. Use the same `--identity VALUE` for direct item writes when the copied library also has more than one identity. Do not treat these IDs as login credentials.

```sh
test_lab=/tmp/goodnotes-test
./goodnotes lab prepare "$test_lab"
test_library="$test_lab/fixture/Library"

./goodnotes folder create 'Exercises' --parent '/Courses/Biology' --library "$test_library"
./goodnotes lab replay "$test_lab"

./goodnotes rename '/Courses/Biology/Exercises' 'Tutorials' --library "$test_library"
./goodnotes lab replay "$test_lab"

./goodnotes move '/Courses/Biology/Exercise 01' --parent '/Courses/Biology/Tutorials' --library "$test_library"
./goodnotes lab replay "$test_lab"
```

Use paths that exist in your source library, or use the IDs from `find` and `info`. A create returns the new folder ID in `operations`. Use IDs when names or paths are ambiguous. `--parent / --root ROOT_UUID` chooses a library root. `folder create` and `move` can also take `--position VALUE`; an omitted position appends the item.

Each write returns `appReplayVerified: false`. The events are saved at that point. `lab replay` applies them through the isolated native app and checks its result. Finish that step before the next write. Moving a folder across roots updates its descendants too. The commands do not write to the normal installed library or verify cloud sync.

## Create and import notebooks

Use the runtime made by `lab prepare`. Its library must be stopped when the command starts. The command then starts only that test app, performs the import, stops it, and runs a second native restart check.

```sh
./goodnotes document create 'Lecture notes' --parent '/Courses/Biology/Exercises' --runtime "$test_lab" --json
./goodnotes import /path/to/lecture.pdf --parent '/Courses/Biology/Exercises' --runtime "$test_lab" --json
./goodnotes import /path/to/notes.goodnotes --parent '/Courses/Biology/Exercises' --runtime "$test_lab" --json
```

The destination must exist. It accepts a folder path, folder UUID, or `/` with `--root ROOT_UUID` if needed. A UUID is a unique identifier. Creation makes one blank white A4 PDF page. The requested title is applied through the shared metadata writer.

Import supports an accessible PDF or a standard `.goodnotes` archive with one active notebook and its local attachments. Folder ZIPs, protected documents, and unknown archive layouts are refused. The result returns the actual new `item.id`, name, path, parent, and page count. Attachment hashes must match the input. `nativeRestartVerified: true` confirms the post-import restart and content checks. Repeating an import creates another notebook; it does not update the previous one.

The offline app has no signed-in account session. Its free three-notebook limit can prevent creation or import. The CLI returns Goodnotes' refusal. It does not bypass that limit. The tested scope is the isolated app copy, even if the normal app has a paid account.

Each native job keeps its request, app log, and `result.json` or `failure.json` inside the runtime. A failure can occur after a notebook was created. Check the job and returned document ID before repeating the command. A final-check error states the new ID when known. `open-import` remains a separate command that sends a macOS request without checking completion.

## Export a PDF

```sh
./goodnotes export-pdf '/Courses/Biology/My lecture' /tmp/lecture-native.pdf --runtime "$test_lab" --json
./goodnotes export-original ITEM_UUID /tmp/lecture-original.pdf
./goodnotes export-ink ITEM_UUID /tmp/lecture-with-ink.pdf
```

`export-pdf` uses Goodnotes' native exporter in the altered offline test app. It exports all active pages with notes in their current order and rotation. It requires a prepared `--runtime`, an active notebook without password protection, and local background files. Save the output outside the runtime. The command refuses an existing output, including a dangling symbolic link. It checks the PDF page count before publishing it. Native tests cover reordered and rotated lesson pages, a pen-ink notebook, and a blank notebook.

The native app adds its watermark in these offline tests. Export keeps the note bytes unchanged. Opening the editor and exporting can add native editor and snapshot events for that notebook; the CLI checks their types and document IDs. Export does not write to the normal installed library. Content types outside the tested notebooks need further checks. For an explicit extra restart check, run `lab replay "$test_lab"` after export.

`export-original` copies the original PDF attachment. `export-ink` draws supported pen and highlighter strokes on the PDF in Goodnotes page order. The original PDF must be stored on this Mac. The ink export supports the classic and the pressure-sensitive stroke formats, pasted PNG and JPEG images, text boxes in both the older RTF format and the current format (with fill and border), shapes (rectangles, ellipses and polygons with their light fill; the outline is a normal stroke), sticky notes (with their handwriting, round corners and author name), straight lines and arrows, pages turned in Goodnotes, notebooks with deleted pages, several PDF backgrounds per notebook (for example inserted paper pages), and PDF pages with a /Rotate entry. Pressure strokes are drawn from their center line with a width per curve. Images that are not downloaded to this Mac are left out and reported as `missingImages`. Rare strokes in an unknown format are left out and reported as `unreadableStrokes`. It stops at unknown item types. `--skip-unsupported` leaves them out and reports their count as `skippedItems`. Rendering uses recovered coordinates, line widths, colors, and stroke order. It is an approximation of the Goodnotes renderer. All PDF commands require a new output path.

## Change a copy or test the storage format

```sh
./goodnotes archive inspect /path/to/source.goodnotes
./goodnotes archive rename /path/to/source.goodnotes /tmp/edited.goodnotes 'Terminal test'
./goodnotes archive extract /tmp/edited.goodnotes /tmp/goodnotes-attachments

lab=$(mktemp -d)
./goodnotes lab folder "$lab/test-store" 'Terminal test' 'Renamed in terminal'
```

`archive rename` changes the latest title field and keeps the document ID. It verifies the new ZIP archive and leaves the input file intact. `archive extract` copies original attachment bytes into a new directory.

The lab creates a new database with the RocksDB library shipped with Goodnotes. It writes nine events that include creation, rename, move, favourite, style, trash, and restore. It also writes 36 index entries in the same batch. It reopens the database and checks each record byte for byte. Goodnotes has not applied these records to its library. `lab folder` rejects any existing destination.

## Write outlines in a native test lab

Quit the app that uses the source library before copying it. The destination must be new. `lab prepare` copies the installed app and the whole source library. It gives the app a separate identity and adds a startup guard. It checks the copied event and note records. Native labs require the verified Apple silicon build and Xcode with the Mac Catalyst headers. The app copy uses APFS file clones.

```sh
test_lab=/tmp/goodnotes-outline-test
./goodnotes lab prepare "$test_lab"
test_library="$test_lab/fixture/Library"
# Set the document path in examples/outline-plan.json before this command.
./goodnotes lab outlines examples/outline-plan.json --library "$test_library"
./goodnotes lab replay "$test_lab"
./goodnotes lab status --library "$test_library"
```

The plan names one document by path or UUID. `page` can be a page number starting at 1 or a page UUID. A creation can set a `key`. Later operations in that plan can use `@key` as an outline ID or parent. The command returns the permanent IDs. Keys apply only within one plan.

| Action | Required properties | Optional properties |
| --- | --- | --- |
| `create` | `page`, `title` | `id`, `key`, `parent`, `position` |
| `rename` | `id`, `title` | |
| `move` | `id`, plus `parent` or `position` | |
| `delete`, `restore` | `id` | |

Set `parent` to `null` to make a root entry. Omitting `position` appends a new entry or a moved entry after its siblings. An explicit position is a string used for sorting, such as `C`, `K`, or `S`. The writer allows up to three levels. Delete active children before their parent. Delete removes the outline entry and keeps the page. Use `outlines DOCUMENT --include-deleted` to find entries for restoration.

The writer requires a matching test marker from `lab clone` or `lab prepare` and unused database files. It validates the whole plan before one synchronous event batch. It checks every saved event and index and confirms that all note records remain unchanged. A second write is refused until Goodnotes has applied the first batch.

`lab replay` starts the isolated app, waits for its database replay counters, and stops that app. It checks SQLite, all event indexes, and every saved event and note record after the app stops. The network is blocked. The app can write only inside its test fixture and the current job folder. Each job retains its app log and a JSON result. A changed runtime file, a missing marker, or a library in use makes the command fail before launch. The runtime must remain at its original path.

The startup guard refuses a normal launch from Finder. Use the native CLI commands to start this app copy. Starting the installed Goodnotes app normally opens its own library. `lab status` reports the stored and applied replay counters for the test copy; `replay.current` becomes true when that copy has been processed. A successful replay verifies database processing. It does not verify an editor view or cloud sync.

The file host also changes the copy's initial local-library entry and missing-identity fallback. Setup checks the executable UUID and original instruction bytes before these changes. It compiles shared native helpers and records their hashes. These changes apply only to the offline app copy. The installed app is not replaced. A runtime from before this file host was added must be prepared again to use import or native PDF export.

`lab clone DIRECTORY` remains available to make a marked library copy without an app. `lab prepare DIRECTORY --library SOURCE_LIBRARY` can use a stopped source copy. `lab replay` takes its app and library paths from its runtime marker, so it does not accept `--app` or `--library`.

The native tests covered creation, rename, parent changes, order, deletion, and restoration. The app retained nesting. Its Editable PDF export kept titles, order, and page links but flattened the hierarchy in these tests. Writes to the active user library and cloud sync are not supported by these commands.

## Change folders and document metadata

Use the same native test lab. Set the `root` in `examples/item-plan.json` to the root where the new folders belong. `roots` lists the available root IDs. The plan creates a test folder and a child folder.

```sh
./goodnotes roots --library "$test_library"
# Replace REPLACE_WITH_ROOT_UUID in examples/item-plan.json.
./goodnotes lab items examples/item-plan.json --library "$test_library"
./goodnotes lab replay "$test_lab"
./goodnotes item-state '/Terminal test/Exercises' --library "$test_library"
```

| Action | Required properties | Optional properties | Item kind |
| --- | --- | --- | --- |
| `create-folder` | `name` | `parent`, `position`, `key`, `color`, `symbol` | New folder |
| `rename` | `item`, `name` | | Folder or document |
| `move` | `item`, `parent` | `position` | Folder or document |
| `favorite` | `item`, boolean `value` | | Folder or document |
| `style` | `item`, at least one of `color` or `symbol` | | Folder |
| `trash`, `restore` | `item` | | Folder or document |

`item` and `parent` accept a path, UUID, or an `@key` for a folder created earlier in the plan. Names in paths use the same `~1` and `~0` escaping as library reads. Paths follow earlier renames and moves within that plan. Each plan can contain up to 256 operations. Unknown properties and folder cycles are refused before writing.

Use `/` as a parent to place an item in the plan's root. It is also the default for folder creation. A library with more than one root needs an explicit plan `root` for this case. A parent folder or root UUID can select a destination directly. An omitted position appends the item after its siblings. Moving a folder to another root also adds move events for descendants whose root changes, including trashed descendants. The result reports `descendantsMoved` when it adds these events.

The item writer reads the library's local user identity. It uses that identity in the events and in document favourite records. `item-state` reads the current name, parent, root, position, local favourite, and trash state. It also reports whether the item is accessible through active parent folders. A trashed item can be inspected or restored by UUID. Restore parent folders before their children. Trash keeps the content. These commands do not permanently remove data.

An item plan can set `identity` when the library has more than one local identity. Simple item commands accept `--identity`, as do `item-state` and `page-state`. The experimental page and outline write plans still require one unambiguous identity.

The native tests covered ordinary folders and notebook metadata. They verified partial style changes with `blue`, `orange`, `none`, and `compass`. Other document kinds and style names still need native checks. Document creation and import use the native file commands above.

## Change pages in a test notebook

```sh
./goodnotes page-state '/My notebook' --library "$test_library"
# Set the document in examples/page-plan.json.
./goodnotes lab pages examples/page-plan.json --library "$test_library"
./goodnotes lab replay "$test_lab"
./goodnotes page-state '/My notebook' --include-deleted --library "$test_library"
```

| Action | Required properties | Optional properties |
| --- | --- | --- |
| `create` | `background` | `key`, `position` |
| `label` | `page`, string `value` | |
| `move` | `page` | `position` |
| `rotate` | `page`, `degrees` | |
| `favorite` | `page`, boolean `value` | |
| `trash`, `restore` | `page` | |

The plan names one unprotected notebook. `page` and `background` accept a page number starting at 1, a page UUID in that notebook, or a creation's `@key`. Page numbers follow earlier moves and trash operations in the same plan. Use the returned UUID for a later restore. At least one page must stay active.

`create` reuses an existing PDF background in the same notebook. It creates a new page without copying the source page's handwriting. A move without `position` appends the page. An explicit position is a visible ASCII sort string. `degrees` sets an absolute clockwise rotation of 0, 90, 180, or 270. An empty label clears it. The same stopped-library checks, full-plan validation, and replay checks apply as for item writes.

`page-state` reports page IDs, current numbers, background IDs, order, labels, rotation, local favourites, and trash state. `--include-deleted` adds trashed pages with a null current number.

## Run the Goodnotes web code in a test profile

Install Playwright CLI and its Chromium browser. You can set `PLAYWRIGHT_CLI` to the absolute path of a Playwright CLI wrapper or use `--chromium PATH` to select a local Chromium executable. [Playwright CLI setup](https://github.com/microsoft/playwright-cli)

```sh
lab=$(mktemp -d)
./goodnotes lab web "$lab/web-test" 'Terminal test' 'Renamed in terminal'
```

The command makes a new browser profile. It loads public Goodnotes assets and switches the browser offline before it creates any data. The Goodnotes web code creates and changes a test folder and a whiteboard. The command checks the app's library state after each operation. It restarts the browser with the same test profile and checks the stored events. `projectionReopened` reports whether Goodnotes also restored the same library state. Goodnotes then exports the whiteboard as a PDF. The test folder contains the browser profile, synthetic `events.json`, and `test-whiteboard.pdf`.

This command uses the private web bridge in `startup-index-D1zGl7ST.js`. A new Goodnotes release can change the file or the interface.

## Send a file to Goodnotes

```sh
./goodnotes app-info
./goodnotes open-import /path/to/file.pdf
```

`app-info` reports the installed build, macOS file associations, URL schemes, and Apple App Intents. `open-import` asks macOS to open the file in Goodnotes. The app controls the destination and confirmation. A successful command confirms the macOS request only.
