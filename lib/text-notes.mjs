// Writes the handwriting that Goodnotes recognized as Markdown notes into the vault. Obsidian does not search
// inside PDFs, so these notes make handwriting findable. Each page links to the same page of the synced PDF.
// This module only reads Goodnotes data. In the vault it changes nothing but its own, unedited notes.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Library } from './library.mjs';
import { atomicCreate, atomicWrite, childPath, digest } from './sync-files.mjs';
import { withSync } from './sync-store.mjs';
import { readPageText } from './text.mjs';

const SUFFIX = ' (Handschrift).md';
const CHECKSUM = /^goodnotes-checksum: ([0-9a-f]{64})$/m;
const PROFILE = /^goodnotes-profile: (.+)$/m;
const key = path => path.normalize('NFC').toLowerCase();

// Obsidian rewrites link targets when a PDF is renamed. That is not an edit by the user, so targets do not count.
const checksum = note => digest(note.replace(CHECKSUM, 'goodnotes-checksum:').replace(/\[\[[^\]|\n]*\|/gu, '[[|'));
const isGenerated = note => note.match(CHECKSUM)?.[1] === checksum(note);
// Two sync profiles can use the same folder. Each one changes and removes only its own notes.
const isOwn = (note, profileId) => isGenerated(note) && note.match(PROFILE)?.[1] === profileId;

// Recognized text is plain text. Without escapes, "#1" would become a tag and "$" or "[[" a formula or a link.
const plain = text => text.split('\n').map(line => line.trim()
  .replace(/[\\`*_$[\]<>#|~^%]|==/gu, match => [...match].map(char => '\\' + char).join(''))
  .replace(/^([-+=])/u, '\\$1').replace(/^(\d+)([.)])/u, '$1\\$2')).join('\n');

/** Renders one note, or returns null if no page has recognized text. `pages` is in Goodnotes page order. */
export function renderTextNote(pdf, pages, profileId) {
  const target = pdf.normalize('NFC');
  // Obsidian cannot link to a file name with these characters.
  const link = (anchor, label) => /[[\]|#^]/u.test(target) ? label : `[[${target}${anchor}|${label}]]`;
  const sections = pages.flatMap((page, index) => {
    const body = [...page.handwriting, ...page.textboxes].map(plain).join('\n\n');
    return body.trim() ? [`## ${link(`#page=${index + 1}`, `Seite ${index + 1}`)}\n\n${body}`] : [];
  });
  if (!sections.length) return null;
  const name = target.split('/').at(-1);
  const note = `---\ngoodnotes-checksum: ${'0'.repeat(64)}\n${profileId ? `goodnotes-profile: ${profileId}\n` : ''}---\n\nErkannte Handschrift aus ${link('', name)}. ` +
    `Diese Notiz wird automatisch erneuert, solange du sie nicht bearbeitest.\n\n${sections.join('\n\n')}\n`;
  return note.replace(CHECKSUM, `goodnotes-checksum: ${checksum(note)}`);
}

function readNote(path) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// The user can save the note while the new text is written to disk, so the check runs again just before the rename.
function replaceNote(file, note, current) {
  const temp = join(dirname(file), `.goodnotes-${randomUUID()}.tmp`);
  try {
    atomicWrite(temp, note);
    if (readNote(file) !== current) throw new Error('The note changed during the update. The next run checks it again.');
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

function listNotes(vault, folder) {
  const walk = path => {
    let entries;
    try { entries = readdirSync(childPath(vault, path), { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return entries.flatMap(entry => entry.name.startsWith('.') ? [] : entry.isDirectory() ? walk(path + '/' + entry.name) :
      entry.isFile() && entry.name.normalize('NFC').endsWith(SUFFIX) ? [path + '/' + entry.name] : []);
  };
  return walk(folder);
}

/** Removes the generated notes below `folder` that are not in `keep`. Edited notes and other files stay. */
function removeNotes({ vault, scope, profileId }, folder, keep = new Set()) {
  const removed = [];
  for (const path of listNotes(vault, folder)) {
    const file = childPath(vault, path);
    if (keep.has(key(path)) || !isOwn(readNote(file) ?? '', profileId)) continue;
    rmSync(file);
    removed.push(path);
    // Folders in the PDF scope belong to the user. Other folders were made for the notes.
    for (let parent = dirname(path); folder !== scope && parent.startsWith(folder); parent = dirname(parent)) {
      try { rmdirSync(childPath(vault, parent)); } catch { break; }
    }
  }
  return removed;
}

/** Brings all notes in `folder` up to date with the linked PDFs and the text in the Goodnotes library. */
export function writeTextNotes(state, folder, store) {
  const keep = new Set(), sources = [];
  const notePath = pdf => folder + pdf.slice(state.scope.length).replace(/\.pdf$/iu, '') + SUFFIX;
  const result = { written: [], removed: [], held: [], unchanged: 0 };
  if (!state.bindings.length) return { ...result, reason: 'The profile has no linked PDF. The notes stay as they are.' };
  const library = new Library(join(store, 'Databases/projection.sqlite'));
  try {
    for (const binding of state.bindings) {
      if (binding.status !== 'active') continue;
      const document = library.documentState(binding.documentId);
      // The text of a protected notebook must not appear as plain text in the vault.
      if (document.state === 'deleted' || document.passwordProtected) continue;
      const path = notePath(binding.path);
      // A missing library row is no proof of a deletion, so the existing note stays as it is.
      if (document.state !== 'active') { keep.add(key(path)); continue; }
      sources.push({ path, pdf: binding.path, pages: library.pages(document.id).map(page => page.id) });
    }
  } finally { library.close(); }

  const text = readPageText(join(store, 'Databases/fts.sqlite'), sources.flatMap(source => source.pages));
  if (sources.length && ![...text.values()].some(page => page.handwriting.length || page.textboxes.length)) {
    // Goodnotes can rebuild its text index. An empty index must not remove every note.
    return { ...result, reason: 'Goodnotes has no recognized text for the linked notebooks. The notes stay as they are.' };
  }
  for (const { path, pdf, pages } of sources) {
    const note = renderTextNote(pdf, pages.map(id => text.get(id)), state.profileId);
    // Goodnotes can rebuild its text index notebook by notebook. No text is no proof that the handwriting is gone.
    keep.add(key(path));
    if (note === null) continue;
    try {
      const file = childPath(state.vault, path), current = readNote(file);
      if (current === note) { result.unchanged += 1; continue; }
      if (current !== null && !isGenerated(current)) throw new Error('The note has other contents or was edited. Rename or delete it to get a new one.');
      if (current !== null && !isOwn(current, state.profileId)) throw new Error('The note belongs to another sync profile. Choose another folder, or delete the note.');
      mkdirSync(dirname(file), { recursive: true });
      if (current === null) atomicCreate(file, note); else replaceNote(file, note, current);
      result.written.push(path);
    } catch (error) { result.held.push({ path, reason: error.message }); }
  }
  result.removed = removeNotes(state, folder, keep);
  return result;
}

const settingsPath = directory => join(directory, 'text-notes.json');

function readSettings(directory) {
  const text = readNote(settingsPath(directory));
  return text === null ? null : JSON.parse(text);
}

function noteFolder(vault, value) {
  const folder = value.replace(/\/+$/u, '');
  if (folder.split('/').some(part => part.startsWith('.'))) throw new Error('Choose a visible vault folder for the text notes.');
  childPath(vault, folder);
  return folder;
}

function saveResult(directory, folder, result) {
  const lastRun = { at: new Date().toISOString(), ...result };
  atomicWrite(settingsPath(directory), JSON.stringify({ folder, lastRun }, null, 2) + '\n');
  return { folder, ...lastRun };
}

/** The `sync notes` command: turns the notes on or off, or shows the setting and the last result. */
export function textNotesCommand(args, options, context) {
  if (args.length !== 2 || options.off && options.folder) throw new Error('Use sync notes DIRECTORY [--folder RELATIVE | --off].');
  return withSync(args[1], ({ directory, state }) => {
    const settings = readSettings(directory);
    if (options.off) {
      const removed = settings ? removeNotes(state, settings.folder) : [];
      rmSync(settingsPath(directory), { force: true });
      return { folder: null, removed };
    }
    if (!options.folder) return settings ? { folder: settings.folder, ...settings.lastRun } : { folder: null };
    const folder = noteFolder(state.vault, options.folder);
    // The new folder can be inside the old one, so the old notes go first.
    const moved = settings && settings.folder !== folder ? removeNotes(state, settings.folder) : [];
    const result = writeTextNotes(state, folder, context.store);
    return saveResult(directory, folder, { ...result, removed: [...moved, ...result.removed] });
  });
}

/**
 * Refreshes the notes after a sync cycle. Returns null when they are off. It never throws, because the PDF sync
 * must go on when the text index or the note folder has a problem.
 */
export async function refreshTextNotes(path, context) {
  try {
    if (!readSettings(path)) return null;
    return await withSync(path, ({ directory, state }) => {
      const { folder } = readSettings(directory);
      let result;
      try { result = writeTextNotes(state, noteFolder(state.vault, folder), context.store); }
      catch (error) { result = { error: error.message }; }
      return saveResult(directory, folder, result);
    });
  } catch (error) { return { error: error.message }; }
}
