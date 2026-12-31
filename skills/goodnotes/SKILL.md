---
name: goodnotes
description: Goodnotes on macOS through the `goodnotes` CLI. Use when the user asks about their handwritten or iPad notes, wants a notebook exported, imported, renamed or moved, or has a Goodnotes PDF sync that is late or failing.
---

`goodnotes --help` lists every command. If the command is missing, install it from <https://github.com/lenard-d/goodnotes-cli>.

Reading and exporting leave the library as it is, so run those commands freely. Two kinds of command need the user's agreement first:

- **Live write**: anything with `--direct`. It changes the user's real library. Follow [Live writes](#live-writes).
- `sync run`, `sync watch` and `sync auto-import`: they replace, delete or import PDFs. See [SYNC.md](SYNC.md).

Without `--direct`, `folder`, `rename`, `move`, `import` and `document` only write to a test copy, so they fail on the real library. `lab` commands also work on test copies.

## Find and read notes

1. **Locate the page.** `goodnotes search WORDS --json` matches handwriting and text boxes and returns notebook and page. `goodnotes find NAME --json` matches notebook and folder names. Search matches exact spellings in the language of the notes, so try inflections, synonyms and single words. If that finds nothing, or if the user needs every place, add `--candidates 3`, which includes other readings of unclear handwriting. Read the excerpts to drop hits where the word means something else.
2. **Read it.** `goodnotes text DOCUMENT --json` returns the recognized text per page. Printed text of an imported PDF is missing there; it is in the PDF from `goodnotes export-original DOCUMENT OUTPUT.pdf`.
3. **Look at it** when the page has formulas or drawings, or when the text is garbled. Recognition turns these into noise. Use the MCP tool `page_image` if this session has it. Otherwise run `goodnotes export-ink DOCUMENT OUTPUT.pdf --skip-unsupported` and render that page as an image, for example with `pdftoppm -r 100 -f PAGE -l PAGE -png`. Page numbers are the same in `search`, `text` and the exported PDF.

Done when every claim in your answer names its notebook and page, and each formula or drawing you describe was seen as an image.

Use the item ID from `--json` when a path is ambiguous. In a path, write `/` inside a name as `~1` and `~` as `~0`.

An empty result does not prove that the user wrote nothing. This Mac only knows notes that Goodnotes here has downloaded and recognized. Password-protected notebooks stay closed.

## Export

- `export-ink`: the pages with handwriting, rebuilt by this tool. The result names `missingImages`, `unreadableStrokes` or `skippedItems` only when something could not be drawn. Tell the user about them.
- `export-original`: the imported PDF without handwriting.

The output path must be new.

## Live writes

The CLI appends events to the closed library. Goodnotes applies them on its next start and then uploads them to iCloud, so a mistake reaches every device.

1. **Resolve the targets.** Get the ID and path of each item and destination with `info`. Done when each one has exactly one ID.
2. **Confirm.** Show the user the exact changes. If this is the first live write on this Goodnotes version, offer a backup of `~/Library/Containers/com.goodnotesapp.x/Data/Library`. Continue when the user has agreed to these changes, and to quitting Goodnotes if it is open.
3. **Write one batch.** The library accepts one batch between two Goodnotes starts, so put related changes into one plan:
   - One change: `goodnotes rename ITEM NAME --direct`, `move ITEM --parent FOLDER --direct`, or `folder create NAME --parent FOLDER --direct`.
   - Several changes, trash or restore: `goodnotes items PLAN.json --direct`, with a plan as below.
   - PDF imports go through a sync profile. See [SYNC.md](SYNC.md).
4. **Verify.** Ask the user to open Goodnotes, then read each item again with `info`. Done when each one shows its new state.

An error that says `Write unconfirmed` means that the change may have arrived. Go to step 4 and repeat the write only if the library shows no trace of it. Any other refusal wrote nothing. A refusal because of an unknown event schema means that this Goodnotes version is unsupported: report it, and make the change in the app.

A plan runs in order, and `@key` names a folder that it created earlier:

```json
{
  "root": "ROOT_UUID",
  "operations": [
    { "action": "create-folder", "key": "new", "name": "Exercises", "parent": "/Courses/Biology" },
    { "action": "move", "item": "ITEM_UUID", "parent": "@new" },
    { "action": "rename", "item": "ITEM_UUID", "name": "Exercise 01" },
    { "action": "trash", "item": "OTHER_UUID" }
  ]
}
```

`restore` takes `item` like `trash`. `favorite` and `style` are in the [reference](https://github.com/lenard-d/goodnotes-cli/blob/main/REFERENCE.md#change-folders-and-document-metadata). A library can have several roots, and `/` alone is then ambiguous. For the top level, take `rootId` from the `info` of a neighbouring item and pass it as `root`, or as `--root` for a single command.

## PDF sync

The sync publishes Goodnotes backups as PDFs into a Git vault. Read [SYNC.md](SYNC.md) to diagnose it, to import PDFs, or to link one.
