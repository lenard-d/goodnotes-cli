// Reads the text that Goodnotes itself recognized from handwriting and text boxes.
// Goodnotes stores it in Databases/fts.sqlite. This module never writes to that file.
import { openReadOnly } from './library.mjs';

const GROUP = '✢';
const CANDIDATE = '┋';
// Recognizer noise such as lone arrows, circled digits or punctuation.
const NOISE = /^[┋✢↑↓←→①-⑳\s.,:;!?\-=~·>)(^[\]]+$/u;

/**
 * Parses one raw recognition string. Words are separated by ✢ and alternatives by ┋,
 * best guess first. Line breaks in the raw text are kept.
 * Returns the best-guess text and, per word, up to `candidates` alternatives.
 */
export function parseRecognized(raw, candidates = 1) {
  const lines = (raw ?? '').split(/\r?\n/u).map(line => line.split(GROUP)
    .map(group => group.split(CANDIDATE).map(word => word.trim()).filter(word => word && !NOISE.test(word)))
    .filter(words => words.length)
    .map(words => words.slice(0, candidates)));
  const render = word => word.length > 1 ? word.join('|') : word[0];
  return lines.map(words => words.map(render).join(' ')).join('\n').replace(/\n{3,}/gu, '\n\n').trim();
}

/** Opens fts.sqlite and returns handwriting and text-box text per page ID. */
export function readPageText(ftsPath, pageIds, candidates = 1) {
  const result = new Map(pageIds.map(id => [id, { handwriting: [], textboxes: [] }]));
  if (!pageIds.length) return result;
  const db = openReadOnly(ftsPath);
  try {
    db.exec('PRAGMA query_only = ON');
    // One JSON parameter instead of one per page, because SQLite limits the number of parameters.
    const wanted = JSON.stringify(pageIds);
    const handwriting = db.prepare(`SELECT page_id AS pageId, text FROM annotation_text_content
      WHERE priority = 'primary' AND page_id IN (SELECT value FROM json_each(?)) ORDER BY text_id`).all(wanted);
    for (const row of handwriting) {
      const text = parseRecognized(row.text, candidates);
      if (text) result.get(row.pageId)?.handwriting.push(text);
    }
    const textboxes = db.prepare(`SELECT page_id AS pageId, text FROM textbox_text_content
      WHERE page_id IN (SELECT value FROM json_each(?)) ORDER BY text_id`).all(wanted);
    for (const row of textboxes) {
      const text = row.text?.trim();
      if (text) result.get(row.pageId)?.textboxes.push(text);
    }
  } finally {
    db.close();
  }
  return result;
}

/** Collects the recognized text of every page of one document. */
export function documentText(library, ftsPath, selector, candidates = 1) {
  const document = library.info(selector);
  const pages = library.pages(document.id);
  const text = readPageText(ftsPath, pages.map(page => page.id), candidates);
  return {
    id: document.id, name: document.name, path: document.path,
    pages: pages.map((page, index) => ({ number: index + 1, id: page.id, ...text.get(page.id) })),
  };
}

/** Searches recognized handwriting and text boxes. Returns document, page and a short excerpt. */
export function searchText(library, ftsPath, query, limit = 50) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) throw new Error('A search text is required.');
  const db = openReadOnly(ftsPath);
  let rows;
  try {
    db.exec('PRAGMA query_only = ON');
    const pattern = '%' + needle.replace(/[\\%_]/gu, '\\$&') + '%';
    rows = db.prepare(`
      SELECT page_id AS pageId, text, 'handwriting' AS source FROM annotation_text_content
        WHERE priority = 'primary' AND lower(text) LIKE ? ESCAPE '\\'
      UNION ALL
      SELECT page_id, text, 'textbox' FROM textbox_text_content WHERE lower(text) LIKE ? ESCAPE '\\'
    `).all(pattern, pattern);
  } finally {
    db.close();
  }
  const hits = [];
  const located = library.locatePages(rows.map(row => row.pageId));
  for (const row of rows) {
    const page = located.get(row.pageId);
    if (!page) continue; // deleted page or document
    const text = row.source === 'handwriting' ? parseRecognized(row.text) : row.text.trim();
    const at = text.toLocaleLowerCase().indexOf(needle);
    if (at < 0) continue; // matched only an alternative, not the best guess
    const excerpt = text.slice(Math.max(0, at - 40), at + needle.length + 40).replace(/\s+/gu, ' ');
    hits.push({ document: page.document, page: page.number, source: row.source, excerpt });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** Renders a document's recognized text as Markdown with one section per page. */
export function textMarkdown(document) {
  const sections = document.pages.map(page => {
    const body = [...page.handwriting, ...page.textboxes].join('\n\n');
    return `## Seite ${page.number}\n\n${body || '_Kein erkannter Text._'}`;
  });
  return `# ${document.name}\n\n${sections.join('\n\n')}\n`;
}
