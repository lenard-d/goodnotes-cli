import type { DatabaseSync } from 'node:sqlite';
import { fields } from './protobuf.ts';
import { lwwCounter } from './lww.ts';

export interface OutlineRow {
  id: string; pageId: string; parentId: string | null; title: string; position: string; source: number;
  deleted: boolean; type: Buffer; counters: Record<'title' | 'position' | 'parent' | 'deleted' | 'type', bigint>;
}

export const standardType = Buffer.from('0a00', 'hex');
export const isStandardType = (bytes: Buffer) => !bytes.length || bytes.equals(standardType);
const field = (bytes: Uint8Array | null, number: number) => bytes && fields(Buffer.from(bytes)).find(item => item.number === number)?.value as Buffer | undefined;
const compare = (a: OutlineRow, b: OutlineRow) => a.position < b.position ? -1 : a.position > b.position ? 1 : a.id.localeCompare(b.id);

export function rowsForDocument(db: DatabaseSync, document: string): OutlineRow[] {
  return db.prepare(`
    SELECT o.* FROM outlines o JOIN pages p ON p.id = o.page_id
    WHERE p.document_id = ? AND p.deleted = 0
  `).all(document).map((row: any) => ({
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

export function readOutlines(db: DatabaseSync, document: string, includeDeleted = false) {
  const pages = db.prepare('SELECT id FROM pages WHERE document_id = ? AND deleted = 0 ORDER BY position').all(document) as unknown as { id: string }[];
  const pageNumbers = new Map(pages.map((page, index) => [page.id, index + 1]));
  const rows = rowsForDocument(db, document).filter(row => includeDeleted || !row.deleted).sort(compare);
  const byId = new Map<string | null, OutlineRow>(rows.map(row => [row.id, row]));
  const children = new Map<string | null, OutlineRow[]>();
  for (const row of rows) {
    const parent = byId.has(row.parentId) ? row.parentId : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(row);
  }
  const result: (Omit<OutlineRow, 'counters' | 'type'> & { page: number | undefined; depth: number; type: string })[] = [];
  const seen = new Set<string>();
  const visit = (row: OutlineRow, depth: number) => {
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
