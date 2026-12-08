import { fields } from './protobuf.mjs';
import { lwwCounter } from './lww.mjs';

export const standardType = Buffer.from('0a00', 'hex');
export const isStandardType = bytes => !bytes.length || bytes.equals(standardType);
const field = (bytes, number) => bytes && fields(Buffer.from(bytes)).find(item => item.number === number)?.value;
const compare = (a, b) => a.position < b.position ? -1 : a.position > b.position ? 1 : a.id.localeCompare(b.id);

export function rowsForDocument(db, document) {
  return db.prepare(`
    SELECT o.* FROM outlines o JOIN pages p ON p.id = o.page_id
    WHERE p.document_id = ? AND p.deleted = 0
  `).all(document).map(row => ({
    id: row.id, pageId: row.page_id, parentId: row.parent_outline_id || null,
    title: row.lww_title == null ? row.title ?? '' : field(row.lww_title, 1)?.toString('utf8') ?? '',
    position: row.position ?? '', source: row.source, deleted: Boolean(row.deleted),
    type: Buffer.from(row.outline_type ?? standardType),
    counters: {
      title: lwwCounter(row.lww_title), position: lwwCounter(row.lww_position),
      parent: lwwCounter(row.lww_parent_outline_id), deleted: lwwCounter(row.lww_deleted), type: lwwCounter(row.lww_outline_type),
    },
  }));
}

export function readOutlines(db, document, includeDeleted = false) {
  const pages = db.prepare('SELECT id FROM pages WHERE document_id = ? AND deleted = 0 ORDER BY position').all(document);
  const pageNumbers = new Map(pages.map((page, index) => [page.id, index + 1]));
  const rows = rowsForDocument(db, document).filter(row => includeDeleted || !row.deleted).sort(compare);
  const byId = new Map(rows.map(row => [row.id, row]));
  const children = new Map();
  for (const row of rows) {
    const parent = byId.has(row.parentId) ? row.parentId : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(row);
  }
  const result = [];
  const seen = new Set();
  const visit = (row, depth) => {
    if (seen.has(row.id)) throw new Error('Cycle in the document outline.');
    seen.add(row.id);
    const { counters, type, ...view } = row;
    result.push({ ...view, page: pageNumbers.get(row.pageId), depth,
      type: isStandardType(type) ? 'standard' : 'other' });
    for (const child of children.get(row.id) ?? []) visit(child, depth + 1);
  };
  for (const root of children.get(null) ?? []) visit(root, 0);
  if (seen.size !== rows.length) throw new Error('Cycle in the document outline.');
  return result;
}
