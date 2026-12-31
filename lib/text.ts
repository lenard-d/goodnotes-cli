// Reads the text that Goodnotes itself recognized from handwriting and text boxes.
// Goodnotes stores it in Databases/fts.sqlite. This module never writes to that file.
import { openReadOnly, type Library } from './library.ts';

export interface PageText { handwriting: string[]; textboxes: string[] }
export interface DocumentText { id: string; name: string; path: string; pages: ({ number: number; id: string } & PageText)[] }
interface TextRow { pageId: string; text: string | null; source: 'handwriting' | 'textbox' }

const GROUP = '✢';
const CANDIDATE = '┋';
// Recognizer noise such as lone arrows, circled digits or punctuation.
const NOISE = /^[┋✢↑↓←→①-⑳\s.,:;!?\-=~·>)(^[\]]+$/u;

/**
 * Parses one raw recognition string. Words are separated by ✢ and alternatives by ┋,
 * best guess first. Line breaks in the raw text are kept.
 * Returns the best-guess text and, per word, up to `candidates` alternatives.
 */
export function parseRecognized(raw: string | null | undefined, candidates = 1): string {
  const lines = (raw ?? '').split(/\r?\n/u).map(line => line.split(GROUP)
    .map(group => group.split(CANDIDATE).map(word => word.trim()).filter(word => word && !NOISE.test(word)))
    .filter(words => words.length)
    .map(words => words.slice(0, candidates)));
  const render = (word: string[]) => word.length > 1 ? word.join('|') : word[0];
  return lines.map(words => words.map(render).join(' ')).join('\n').replace(/\n{3,}/gu, '\n\n').trim();
}

/** Opens fts.sqlite and returns handwriting and text-box text per page ID. */
export function readPageText(ftsPath: string, pageIds: string[], candidates = 1): Map<string, PageText> {
  const result = new Map<string, PageText>(pageIds.map(id => [id, { handwriting: [], textboxes: [] }]));
  if (!pageIds.length) return result;
  const db = openReadOnly(ftsPath);
  try {
    db.exec('PRAGMA query_only = ON');
    // One JSON parameter instead of one per page, because SQLite limits the number of parameters.
    const wanted = JSON.stringify(pageIds);
    const handwriting = db.prepare(`SELECT page_id AS pageId, text FROM annotation_text_content
      WHERE priority = 'primary' AND page_id IN (SELECT value FROM json_each(?)) ORDER BY text_id`).all(wanted) as unknown as TextRow[];
    for (const row of handwriting) {
      const text = parseRecognized(row.text, candidates);
      if (text) result.get(row.pageId)?.handwriting.push(text);
    }
    const textboxes = db.prepare(`SELECT page_id AS pageId, text FROM textbox_text_content
      WHERE page_id IN (SELECT value FROM json_each(?)) ORDER BY text_id`).all(wanted) as unknown as TextRow[];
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
export function documentText(library: Library, ftsPath: string, selector: string, candidates = 1): DocumentText {
  const document = library.info(selector);
  const pages = library.pages(document.id);
  library.requireReadable(document.id);
  const text = readPageText(ftsPath, pages.map(page => page.id), candidates);
  return {
    id: document.id, name: document.name, path: document.path,
    pages: pages.map((page, index) => ({ number: index + 1, id: page.id, ...text.get(page.id)! })),
  };
}

const fold = (text: string) => text.normalize('NFC').toLocaleLowerCase('de');

/** Splits a query into words. Text in double quotes stays one phrase. */
function searchTerms(query: string): string[] {
  const terms = [...fold(query).matchAll(/"([^"]*)"|[^\s"]+/gu)]
    .map(match => (match[1] ?? match[0]).trim().replace(/\s+/gu, ' ')).filter(Boolean);
  if (!terms.length) throw new Error('A search text is required.');
  return [...new Set(terms)];
}

// Other readings stand as "word|reading" in the text. The words of a phrase can each use another reading.
function matchesReading(text: string, term: string): boolean {
  const words = term.split(' ').map(word => word.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&'));
  return new RegExp(words.join('(?:\\|\\S*)? (?:\\S*\\|)?'), 'u').test(text);
}

// Shows the surroundings of each term once. Terms that are close together share one part.
function searchExcerpt(text: string, terms: string[]): string {
  const lower = fold(text);
  const parts: { start: number; end: number }[] = [];
  for (const at of terms.map(term => [lower.indexOf(term), term.length]).sort((a, b) => a[0] - b[0])) {
    const start = Math.max(0, at[0] - 40), end = at[0] + at[1] + 40, last = parts.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else parts.push({ start, end });
  }
  return parts.map(({ start, end }) => text.slice(start, end).trim()).join(' … ');
}

/**
 * Finds the pages that contain every word of the query, in handwriting or text boxes. Returns document, page and
 * a short excerpt, sorted by path and page. `folder` limits the search to one folder or notebook.
 * With `candidates` above 1, a word also matches the other readings of the recognizer. Pages that need
 * such a reading come last and are marked `uncertain`.
 */
export function searchText(library: Library, ftsPath: string, query: string, limit = 50,
  { folder, candidates = 1 }: { folder?: string; candidates?: number } = {}) {
  const terms = searchTerms(query);
  const scope = folder === undefined || folder === '/' ? null : library.info(folder);
  const db = openReadOnly(ftsPath);
  const pages = new Map<string, TextRow[]>();
  try {
    db.exec('PRAGMA query_only = ON');
    // SQLite folds only ASCII letters and the raw text has separators between words, so matching happens here.
    const rows = db.prepare(`
      SELECT page_id AS pageId, text, 'handwriting' AS source FROM annotation_text_content WHERE priority = 'primary'
      UNION ALL SELECT page_id, text, 'textbox' FROM textbox_text_content
    `).iterate() as unknown as Iterable<TextRow>;
    for (const row of rows) {
      if (!pages.has(row.pageId)) pages.set(row.pageId, []);
      pages.get(row.pageId)!.push(row);
    }
  } finally {
    db.close();
  }
  const flat = (text: string) => text.normalize('NFC').replace(/\s+/gu, ' ').trim();
  const matches = new Map<string, { source: TextRow['source']; excerpt: string; uncertain?: boolean }>();
  for (const [pageId, rows] of pages) {
    const best = rows.map(row => ({ source: row.source, text: flat(row.source === 'handwriting' ? parseRecognized(row.text) : row.text ?? '') }));
    const text = best.map(part => part.text).join(' ');
    const lower = fold(text);
    const found = terms.filter(term => lower.includes(term));
    if (found.length < terms.length) {
      if (candidates < 2) continue;
      const other = fold(flat(rows.map(row => row.source === 'handwriting' ? parseRecognized(row.text, candidates) : '').join(' ')));
      if (!terms.every(term => found.includes(term) || other.includes(term) || term.includes(' ') && matchesReading(other, term))) continue;
    }
    const source = best.find(part => found.some(term => fold(part.text).includes(term)))?.source ?? 'handwriting';
    matches.set(pageId, { source, excerpt: found.length ? searchExcerpt(text, found) : text.slice(0, 80),
      ...(found.length < terms.length && { uncertain: true }) });
  }
  const inScope = (path: string) => !scope || path === scope.path || path.startsWith(scope.path + '/');
  return [...library.locatePages([...matches.keys()])] // Leaves out deleted pages and documents.
    .filter(([, page]) => inScope(page.document.path))
    .map(([pageId, page]) => ({ document: page.document, page: page.number, ...matches.get(pageId)! }))
    .sort((a, b) => Number(a.uncertain ?? false) - Number(b.uncertain ?? false) ||
      a.document.path.localeCompare(b.document.path, 'de', { numeric: true }) || a.page - b.page)
    .slice(0, limit);
}

/** Renders a document's recognized text as Markdown with one section per page. */
export function textMarkdown(document: Pick<DocumentText, 'name'> & { pages: (PageText & { number: number })[] }): string {
  const sections = document.pages.map(page => {
    const body = [...page.handwriting, ...page.textboxes].join('\n\n');
    return `## Seite ${page.number}\n\n${body || '_Kein erkannter Text._'}`;
  });
  return `# ${document.name}\n\n${sections.join('\n\n')}\n`;
}
