# Goodnotes command-line tool

Work with your local Goodnotes library on macOS from the terminal: browse notebooks, search handwriting, export PDFs, and keep a folder of PDFs in sync with Goodnotes.

This is an unofficial tool. It relies on private Goodnotes data formats, which an app update can change.

## Requirements

- macOS with Goodnotes installed. Tested on Apple silicon.
- Node.js 22.18 or later. It runs the TypeScript sources directly, so there is no build step and nothing to install.
- The macOS development tools (`xcode-select --install`) for reading events and rebuilding handwritten PDFs. The native test lab needs full Xcode.

macOS protects the data of other apps. If a command reports `macOS blocked access to the Goodnotes library`, allow the app that runs it to access data from other apps in System Settings > Privacy & Security.

## Quick start

Run the tool from the repository directory:

```sh
./goodnotes --help
./goodnotes list /
./goodnotes tree '/My folder' --depth 2
./goodnotes find 'Lecture'
./goodnotes search '"cell membrane"'
./goodnotes text '/My folder/My notebook' --markdown > notebook.md
./goodnotes export-ink '/My folder/My notebook' notebook.pdf
```

Add `--json` for machine-readable output. If a path is ambiguous, use the item ID.

## What it can do

| Task | Commands | Details |
| --- | --- | --- |
| Browse the library | `list`, `tree`, `find`, `info`, `pages`, `outlines` | [Read the library](REFERENCE.md#read-the-library) |
| Read recognized handwriting | `search`, `text` | [Handwriting](REFERENCE.md#read-recognized-handwriting) |
| Export PDFs | `export-ink`, `export-original`, `export-pdf` | [Export](REFERENCE.md#export-a-pdf) |
| Give AI assistants read access | `mcp` | [MCP server](REFERENCE.md#mcp-server-for-ai-assistants) |
| Sync PDFs with a vault folder | `sync` | [PDF sync guide](PDF-SYNC.md) |
| Edit `.goodnotes` archives | `archive` | [Archives](REFERENCE.md#change-a-copy-or-test-the-storage-format) |
| Test writes on a copy | `lab` | [Test lab](REFERENCE.md#create-rename-and-move-in-a-test-library) |

To connect the MCP server to Claude Code, put `goodnotes` on your `PATH` and run:

```sh
claude mcp add --scope user goodnotes -- goodnotes mcp
```

The MCP tools are read-only. An assistant that runs in the cloud receives the text and images it asks for.

The [`goodnotes` skill](skills/goodnotes/SKILL.md) teaches an assistant the whole command-line tool: finding and reading notes, exporting, safe changes to the library, and diagnosing the PDF sync. To install it for Claude Code, link it from the repository directory:

```sh
ln -s "$PWD/skills/goodnotes" ~/.claude/skills/goodnotes
```

## Is my library safe?

- Read and export commands do not change your library.
- Metadata commands such as `rename` and `move` write to a marked test copy by default.
- `--direct` and a saved `sync auto-import` rule write to your real library. They only work while Goodnotes is closed, and they stop if the data format is not supported. Back up your library first.
- Password-protected notebooks stay closed. Only their names are visible.

See the [write modes](PDF-SYNC.md#write-modes) for what each sync command changes.

## Tests

```sh
npm test
```

To check the types, install the compiler once with `npm install`, then run `npm run check`. The command-line tool itself has no dependencies.

## License

[MIT](LICENSE). Goodnotes is a trademark of its owner. This project is not affiliated with or endorsed by Goodnotes.
