import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, closeSync, constants, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fields } from './protobuf.ts';
import { readOutlines } from './outline-state.ts';

interface ItemRow {
  id: string; parentId: string | null; rootId: string; name: string; type: number; position: string | null;
  documentType: number | null; deleted: number;
}

/** A folder or notebook with its readable path. */
export interface ItemView {
  id: string; name: string; path: string; kind: 'folder' | 'document';
  parentId: string | null; rootId: string; documentType?: number | null;
}
export interface TreeItem extends ItemView { children?: TreeItem[] }

/** A stored PDF behind the pages of a notebook. */
export interface Background {
  id: string; path: string; available: number; linkedPages: number; firstSourcePage: number | null; lastSourcePage: number | null;
}
export interface FolderInfo extends ItemView { kind: 'folder'; children: number }
export interface DocumentInfo extends ItemView {
  kind: 'document'; pageCount: number; passwordProtected: boolean; backgrounds: Background[];
}
export type ItemInfo = FolderInfo | DocumentInfo;

/** Only an active document has its details. */
export type DocumentState = { id: string; state: 'unavailable' | 'deleted'; rootId?: string; parentId?: string | null; passwordProtected?: undefined }
  | DocumentInfo & { state: 'active' };

export interface Page {
  id: string; groupId: string; position: string; notesUpdatedAt: number | null; backgroundId: string | null;
  sourcePage: number; width: number; height: number; rotation: number;
}

/** Where a page is: its notebook and its 1-based number. */
export interface PageLocation { document: { id: string; name: string; path: string }; number: number }

const itemsQuery = `
  SELECT i.item_id AS id, i.parent_folder_id AS parentId, i.root_folder_id AS rootId,
         i.item_name AS name, i.item_type AS type, i.item_position AS position,
         i.item_document_type AS documentType, i.deleted AS deleted
  FROM folder_to_folder_items i
  WHERE i.item_type IN (0, 1)
`;
const byName = new Intl.Collator(undefined, { numeric: true }).compare;
const nameKey = (name: string) => name.normalize('NFC');

/**
 * Turns SQLite's generic "unable to open database file" into a reason the user can act on.
 * macOS privacy protection (App Data) returns EPERM for other apps' containers.
 */
export function explainOpenError(databasePath: string, error: Error): Error {
  try {
    // stat succeeds even when macOS blocks the container, so test a real read.
    closeSync(openSync(databasePath, 'r'));
  } catch (cause) {
    if (cause.code === 'EPERM' || cause.code === 'EACCES') {
      return new Error(
        `macOS blocked access to the Goodnotes library (${cause.code}). ` +
        'Allow the app that runs this command (for example Terminal or Claude) to access data from other apps ' +
        'in System Settings > Privacy & Security, or accept the system prompt. ' +
        'Alternatively pass a readable copy with --library.'
      );
    }
    if (cause.code === 'ENOENT') {
      return new Error(`No Goodnotes database at ${databasePath}. Check --library or open Goodnotes once.`);
    }
  }
  return error;
}

/** Error code of a path without a matching item. Ambiguous paths and database errors do not have it. */
export const ITEM_NOT_FOUND = 'GOODNOTES_ITEM_NOT_FOUND';

/** Opens a Goodnotes SQLite file read-only and explains macOS access errors. */
export function openReadOnly(databasePath: string): DatabaseSync {
  try {
    return new DatabaseSync(databasePath, { readOnly: true });
  } catch (error) {
    throw explainOpenError(databasePath, error);
  }
}

export class Library {
  #db: DatabaseSync;
  #all: Map<string | undefined, ItemRow>;
  #items: Map<string | undefined, ItemRow>;
  #children = new Map<string | undefined, ItemRow[]>();
  #rootItems: ItemRow[];

  constructor(databasePath: string) {
    this.#db = openReadOnly(databasePath);
    try {
      this.#db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 4000; BEGIN');
      const rows = this.#db.prepare(itemsQuery).all() as unknown as ItemRow[];
      const all = new Map<string | undefined, ItemRow>(rows.map(row => [row.id.toUpperCase(), row]));
      this.#all = all;
      if (all.size !== rows.length) throw new Error('Duplicate Goodnotes item IDs in this database.');
      const visible = rows.filter(row => {
        const seen = new Set<string>();
        for (let current: ItemRow | undefined = row; current; current = all.get(current.parentId?.toUpperCase())) {
          if (seen.has(current.id)) throw new Error('Cycle in Goodnotes folder index.');
          seen.add(current.id);
          if (current.deleted) return false;
        }
        return true;
      });
      this.#items = new Map(visible.map(row => [row.id.toUpperCase(), row]));
      for (const row of visible) {
        const parent = row.parentId?.toUpperCase();
        if (!this.#children.has(parent)) this.#children.set(parent, []);
        this.#children.get(parent)!.push(row);
      }
      this.#rootItems = visible.filter(row => this.#items.get(row.parentId?.toUpperCase())?.type !== 0);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  roots() {
    const roots = new Map<string | null, number>();
    for (const row of this.#rootItems) {
      const parent = row.parentId ?? null;
      roots.set(parent, (roots.get(parent) ?? 0) + 1);
    }
    return [...roots].map(([id, items]) => ({ id, items }));
  }

  identities() {
    return this.#db.prepare(`SELECT DISTINCT identity FROM user_identity
      WHERE isMe = 1 AND isGlobal = 1 AND identity IS NOT NULL AND identity <> '' ORDER BY identity`).all() as unknown as { identity: string }[];
  }

  // A missing projection row is not evidence that a document was deleted.
  documentState(id: string): DocumentState {
    const member = this.#all.get(id.toUpperCase());
    const document = this.#db.prepare('SELECT id, deleted FROM documents WHERE upper(id) = upper(?)').get(id) as { id: string; deleted: number } | undefined;
    if (!member || !document || member.type !== 1) return { id, state: 'unavailable' };
    const common = { id: member.id, rootId: member.rootId, parentId: member.parentId };
    if (member.deleted || document.deleted) return { ...common, state: 'deleted' };
    if (!this.#items.has(member.id.toUpperCase())) return { ...common, state: 'unavailable' };
    return { ...this.info(member.id) as DocumentInfo, state: 'active' };
  }

  #view(row: ItemRow): ItemView {
    return {
      id: row.id, name: row.name, path: this.#path(row), kind: row.type === 0 ? 'folder' : 'document',
      parentId: row.parentId, rootId: row.rootId, ...(row.type === 1 && { documentType: row.documentType }),
    };
  }

  #path(row: ItemRow): string {
    const parts: string[] = [];
    const seen = new Set<string>();
    for (let current: ItemRow | undefined = row; current; current = this.#items.get(current.parentId?.toUpperCase())) {
      if (seen.has(current.id)) throw new Error('Cycle in Goodnotes folder index.');
      seen.add(current.id);
      parts.unshift(current.name.replaceAll('~', '~0').replaceAll('/', '~1'));
    }
    return '/' + parts.join('/');
  }

  #resolve(selector: string, foldersOnly = false): ItemRow {
    const byId = this.#items.get(selector.toUpperCase());
    if (byId) return byId;
    let matches = this.#rootItems;
    const segments = selector.split('/').filter(Boolean);
    if (!segments.length) throw new Error('A Goodnotes item path or ID is required.');
    let item: ItemRow | undefined;
    for (const segment of segments) {
      const key = nameKey(segment.replaceAll('~1', '/').replaceAll('~0', '~'));
      const candidates = matches.filter(row => nameKey(row.name) === key && (!foldersOnly || row.type === 0));
      if (!candidates.length) throw Object.assign(new Error(`Goodnotes item not found: ${selector}`), { code: ITEM_NOT_FOUND });
      if (candidates.length > 1) throw new Error(`Ambiguous Goodnotes path: ${selector}. Use one of these IDs: ${candidates.map(row => row.id).join(', ')}`);
      [item] = candidates;
      matches = this.#children.get(item.id.toUpperCase()) ?? [];
    }
    return item!;
  }

  #inFolder(selector: string, rootId?: string): ItemRow[] {
    if (selector === '/') {
      return this.#rootItems.filter(row => !rootId || row.parentId?.toUpperCase() === rootId.toUpperCase());
    }
    const folder = this.#resolve(selector);
    if (folder.type !== 0) throw new Error('This command requires a folder path or ID.');
    return this.#children.get(folder.id.toUpperCase()) ?? [];
  }

  list(selector = '/', rootId?: string): TreeItem[] {
    return this.#inFolder(selector, rootId).map(row => this.#view(row)).sort((a, b) => byName(a.name, b.name));
  }

  tree(selector = '/', maxDepth = 3, rootId?: string): TreeItem[] {
    const walk = (folder: string, depth: number): TreeItem[] => this.list(folder, depth === 1 ? rootId : undefined).map(item => {
      if (item.kind === 'folder' && depth < maxDepth) item.children = walk(item.id, depth + 1);
      return item;
    });
    return walk(selector, 1);
  }

  find(query: string, limit = 50): ItemView[] {
    const needle = nameKey(query).toLowerCase();
    return [...this.#items.values()].filter(item => nameKey(item.name).toLowerCase().includes(needle))
      .sort((a, b) => byName(a.name, b.name)).slice(0, limit).map(row => this.#view(row));
  }

  /** Finds a folder by path or ID. A notebook with the same name does not count as a match. */
  folder(selector: string): ItemView {
    return this.#view(this.#resolve(selector, true));
  }

  info(selector: string): ItemInfo {
    const row = this.#resolve(selector);
    const item = this.#view(row) as any;
    if (row.type === 0) {
      item.children = this.#inFolder(row.id).length;
      return item;
    }
    item.pageCount = this.#db.prepare('SELECT count(*) AS pages FROM pages WHERE document_id = ? AND deleted = 0').get(row.id)!.pages;
    item.passwordProtected = Boolean(this.#db.prepare('SELECT passwordProtected FROM documents WHERE id = ?').get(row.id)?.passwordProtected);
    item.backgrounds = this.#db.prepare(`
      SELECT a.id, a.path, a.available, count(*) AS linkedPages,
             min(t.page_number) AS firstSourcePage, max(t.page_number) AS lastSourcePage
      FROM pages p JOIN templates t ON p.template_id = t.id
        JOIN attachments a ON t.attachment_id = a.id
      WHERE p.document_id = ? AND p.deleted = 0
      GROUP BY a.id
    `).all(row.id);
    return item;
  }

  pages(selector: string): Page[] {
    const row = this.#resolve(selector);
    if (row.type !== 1) throw new Error('This command requires a document path or ID.');
    return this.#db.prepare(`
      SELECT p.id, p.group_id AS groupId, p.position,
             p.notes_updated_at AS notesUpdatedAt, t.attachment_id AS backgroundId, t.page_number AS sourcePage,
             t.size_width AS width, t.size_height AS height, p.lww_rotation AS rotationData
      FROM pages p LEFT JOIN templates t ON p.template_id = t.id
      WHERE p.document_id = ? AND p.deleted = 0
      ORDER BY p.position
    `).all(row.id).map(({ rotationData, ...page }: any) => {
      const rotation = rotationData && fields(Buffer.from(rotationData)).find(field => field.number === 1);
      return { ...page, rotation: rotation ? Number(rotation.value) : 0 };
    });
  }

  // A notebook without its document row also counts as protected, because nobody knows its state.
  #readable(id: string): boolean {
    const { state, passwordProtected } = this.documentState(id);
    return state === 'active' && !passwordProtected;
  }

  /** Refuses a notebook whose contents must stay closed. Goodnotes stores its recognized text and outlines unprotected. */
  requireReadable(id: string): void {
    if (this.#readable(id)) return;
    throw new Error('This notebook is password protected, or its state is not known. Its contents are not shown.');
  }

  /** True when a page with this ID exists and is not deleted, in any document. */
  isVisiblePage(pageId: string): boolean {
    return Boolean(this.#db.prepare('SELECT 1 FROM pages WHERE upper(id) = upper(?) AND deleted = 0').get(pageId));
  }

  /** Maps page IDs to their visible document and 1-based page number. Skips deleted pages and unreadable notebooks. */
  locatePages(pageIds: Iterable<string>): Map<string, PageLocation> {
    const located = new Map<string, PageLocation>();
    const wanted = new Set(pageIds);
    if (!wanted.size) return located;
    const documents = this.#db.prepare(`SELECT DISTINCT document_id AS id FROM pages
      WHERE deleted = 0 AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...wanted])) as unknown as { id: string }[];
    for (const { id } of documents) {
      const row = this.#items.get(id.toUpperCase());
      if (row?.type !== 1 || !this.#readable(row.id)) continue;
      const document = this.#view(row);
      const ordered = this.#db.prepare('SELECT id FROM pages WHERE document_id = ? AND deleted = 0 ORDER BY position').all(id) as unknown as { id: string }[];
      ordered.forEach((page, index) => {
        if (wanted.has(page.id)) located.set(page.id, { document: { id: document.id, name: document.name, path: document.path }, number: index + 1 });
      });
    }
    return located;
  }

  outlines(selector: string, includeDeleted = false) {
    const row = this.#resolve(selector);
    if (row.type !== 1) throw new Error('This command requires a document path or ID.');
    this.requireReadable(row.id);
    return readOutlines(this.#db, row.id, includeDeleted);
  }

  extractOriginal(selector: string, output: string, attachmentDirectory: string) {
    const item = this.info(selector);
    if (item.kind !== 'document' || item.backgrounds.length !== 1) {
      throw new Error('This command requires a document with exactly one stored background attachment.');
    }
    return this.extractBackground(item.id, item.backgrounds[0].id, output, attachmentDirectory);
  }

  /** Copies one stored background PDF of a document. Checks that it stays inside the attachment folder. */
  extractBackground(selector: string, backgroundId: string, output: string, attachmentDirectory: string) {
    const item = this.info(selector);
    if (item.kind !== 'document') throw new Error('This command requires a document path or ID.');
    if (item.passwordProtected) throw new Error('This document is password protected.');
    const attachment = item.backgrounds.find(background => background.id === backgroundId);
    if (!attachment) throw new Error('The background does not belong to this document.');
    if (!attachment.available || !attachment.path || isAbsolute(attachment.path)) {
      throw new Error('The original background is unavailable locally.');
    }
    const root = realpathSync(attachmentDirectory);
    const source = realpathSync(resolve(root, attachment.path));
    const inside = relative(root, source);
    if (!inside || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) {
      throw new Error('The attachment path is outside the Goodnotes attachment directory.');
    }
    const fd = openSync(source, 'r');
    try {
      const header = Buffer.alloc(5);
      if (readSync(fd, header) !== 5 || header.toString() !== '%PDF-') throw new Error('The stored background is not a PDF.');
    } finally {
      closeSync(fd);
    }
    copyFileSync(source, output, constants.COPYFILE_EXCL);
    return { output, source: 'Goodnotes background PDF', linkedPages: attachment.linkedPages, documentPages: item.pageCount };
  }
}
