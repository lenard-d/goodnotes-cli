import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openReadOnly } from './library.ts';
import { identityKey, localIdentity, uuid } from './item-state.ts';
import { Library } from './library.ts';
import { lwwCounter } from './lww.ts';
import { fields } from './protobuf.ts';

export interface PageRow {
  id: string; templateId: string; templateType: number; position: string; deleted: boolean; rotation: number; label: string; favorite: boolean;
  counters: Record<'template' | 'position' | 'deleted' | 'rotation' | 'label' | 'favorite', bigint>;
}
type Key = string | undefined;

const value = (bytes: Uint8Array | null) => bytes ? fields(Buffer.from(bytes)).find(field => field.number === 1)?.value : undefined;
const compare = (left: PageRow, right: PageRow) => left.position < right.position ? -1 : left.position > right.position ? 1 : left.id.localeCompare(right.id);

export function notebookId(library: string, selector: unknown): string {
  if (typeof selector !== 'string' || !selector) throw new Error('Use a document path or UUID.');
  const lookup = new Library(join(library, 'Databases/projection.sqlite'));
  try {
    const item = lookup.info(selector);
    if (item.kind !== 'document' || item.passwordProtected || item.documentType !== 0) throw new Error('Use an active, unprotected notebook document.');
    return item.id;
  } finally { lookup.close(); }
}

// Page numbers follow the current virtual order, including earlier plan operations.
export class PageState {
  rows: Map<Key | false, PageRow>;
  aliases: Map<string, Key>;

  constructor(db: DatabaseSync, document: string, actor: string) {
    this.rows = new Map();
    this.aliases = new Map();
    const favorites = new Map<Key, any>();
    for (const row of db.prepare(`SELECT f.pageId, f.favourited, f.lwwFavourited
      FROM useridentity_to_page_favourited f JOIN pages p ON p.id = f.pageId
      WHERE p.document_id = ? AND f.userIdentity = ?`).all(document, actor) as any[]) {
      const key = identityKey(row.pageId);
      if (favorites.has(key)) throw new Error('Duplicate local page favorite records.');
      favorites.set(key, row);
    }
    const pages = db.prepare(`SELECT id, template_id, position, deleted, template_type,
      lww_template_id, lww_position, lww_deleted, lww_rotation, lww_labels
      FROM pages WHERE document_id = ?`).all(document) as any[];
    for (const page of pages) {
      const favorite = favorites.get(identityKey(page.id));
      const rotation = Number(value(page.lww_rotation) ?? 0n);
      if (!Number.isInteger(rotation) || rotation < 0 || rotation > 3) throw new Error('Unsupported stored page rotation.');
      const row: PageRow = { id: page.id, templateId: page.template_id, position: page.position,
        deleted: Boolean(page.deleted), templateType: page.template_type, rotation,
        label: (value(page.lww_labels) as Buffer | undefined)?.toString('utf8') ?? '', favorite: Boolean(favorite?.favourited),
        counters: { template: lwwCounter(page.lww_template_id), position: lwwCounter(page.lww_position),
          deleted: lwwCounter(page.lww_deleted), rotation: lwwCounter(page.lww_rotation),
          label: lwwCounter(page.lww_labels), favorite: lwwCounter(favorite?.lwwFavourited) } };
      this.rows.set(identityKey(row.id), row);
    }
  }

  ordered(includeDeleted = false) {
    return [...this.rows.values()].filter(row => includeDeleted || !row.deleted).sort(compare);
  }

  resolve(selector: unknown): PageRow {
    let row: PageRow | undefined;
    if (Number.isInteger(selector) && selector as number > 0) row = this.ordered()[selector as number - 1];
    else if (typeof selector === 'string') {
      const key = selector.startsWith('@') ? this.aliases.get(selector.slice(1)) : uuid.test(selector) && identityKey(selector);
      row = this.rows.get(key);
    }
    if (!row) throw new Error('Use a current page number, page UUID in this notebook, or @key.');
    return row;
  }

  appendPosition(exclude?: PageRow): string {
    return (this.ordered(true).filter(row => row !== exclude).at(-1)?.position ?? '') + 'V';
  }

  addKey(key: string | undefined, row: PageRow): void {
    if (key === undefined) return;
    if (typeof key !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/i.test(key) || this.aliases.has(key)) throw new Error('Use a unique page key with letters, digits, underscores, or hyphens.');
    this.aliases.set(key, identityKey(row.id));
  }
}

export function inspectPages(library: string, selector: string, includeDeleted = false, identity?: string) {
  const documentId = notebookId(library, selector);
  const db = openReadOnly(join(library, 'Databases/projection.sqlite'));
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN');
    const state = new PageState(db, documentId, localIdentity(db, identity));
    const numbers = new Map(state.ordered().map((row, index) => [row.id, index + 1]));
    return { documentId, pages: state.ordered(includeDeleted).map(({ counters, templateType, ...row }) => ({
      ...row, page: numbers.get(row.id) ?? null, rotationDegrees: row.rotation * 90,
    })) };
  } finally { db.close(); }
}
