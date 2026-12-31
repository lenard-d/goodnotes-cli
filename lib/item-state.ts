import type { DatabaseSync } from 'node:sqlite';
import { lwwCounter } from './lww.ts';

/** One folder or notebook with the logical counters of its properties. A plan edits this copy. */
export interface StateRow {
  id: string; kind: 'folder' | 'document'; name: string; parentId: string; rootId: string; position: string; deleted: boolean; favorite: boolean;
  documentType?: number; folderType?: number; color?: string; symbol?: string;
  counters: Record<'name' | 'deleted' | 'favorite' | 'position' | 'parent' | 'root' | 'color' | 'symbol', bigint>;
}
/** A folder or a library root that can hold items. */
export type Destination = Pick<StateRow, 'id' | 'rootId'> & Partial<StateRow>;
type Key = string | undefined;

export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const identityKey = (value: string | null | undefined): Key => value?.toUpperCase();
const sameId = (left: string | null | undefined, right: string | null | undefined) => identityKey(left) === identityKey(right);

export function localIdentity(db: DatabaseSync, preferred?: string): string {
  const rows = db.prepare(`SELECT DISTINCT identity FROM user_identity
    WHERE isMe = 1 AND isGlobal = 1 AND identity IS NOT NULL AND identity <> ''`).all() as unknown as { identity: string }[];
  if (preferred !== undefined) {
    if (!rows.some(row => row.identity === preferred)) throw new Error('The selected identity is not a local global user identity in this test library.');
    return preferred;
  }
  if (rows.length !== 1) throw new Error('Expected one nonempty local global user identity. Run identities and select one with --identity or the plan identity property.');
  return rows[0].identity;
}

function loadItems(db: DatabaseSync, actor: string): Map<Key, StateRow> {
  const entities = [new Map<Key, any>(db.prepare('SELECT * FROM folders').all().map((row: any) => [identityKey(row.id), row])),
    new Map<Key, any>(db.prepare('SELECT * FROM documents').all().map((row: any) => [identityKey(row.id), row]))];
  const favorites = new Map<Key, any>(db.prepare('SELECT documentId, favourited, lwwFavourited FROM user_to_document_favourited WHERE userIdentity = ?')
    .all(actor).map((row: any) => [identityKey(row.documentId), row]));
  const rows = new Map<Key, StateRow>();
  for (const member of db.prepare('SELECT * FROM folder_to_folder_items WHERE item_type IN (0, 1)').all() as any[]) {
    const entity = entities[member.item_type].get(identityKey(member.item_id));
    if (!entity) throw new Error(`Library item has no folder or document row: ${member.item_id}`);
    const favorite = member.item_type === 0 ? entity.lww_favourited : favorites.get(identityKey(entity.id))?.lwwFavourited;
    const row: StateRow = { id: entity.id, kind: member.item_type === 0 ? 'folder' : 'document', name: entity.name,
      parentId: member.parent_folder_id, rootId: member.root_folder_id, position: entity.position ?? member.item_position ?? '',
      deleted: Boolean(entity.deleted || member.deleted), documentType: entity.document_type,
      favorite: member.item_type === 0 ? Boolean(entity.favourited) : Boolean(favorites.get(identityKey(entity.id))?.favourited),
      color: entity.color, symbol: entity.symbol, folderType: entity.folder_type,
      counters: { name: lwwCounter(entity.lww_name), deleted: lwwCounter(entity.lww_deleted), favorite: lwwCounter(favorite),
        position: lwwCounter(entity.lww_position), parent: lwwCounter(member.lww_parent_folder_id), root: lwwCounter(member.lww_root_folder_id),
        color: lwwCounter(entity.lww_color), symbol: lwwCounter(entity.lww_symbol) } };
    const key = identityKey(row.id);
    if (rows.has(key)) throw new Error('Duplicate membership rows in the test library.');
    rows.set(key, row);
  }
  return rows;
}

// The plan edits this in-memory tree. It does not change the SQLite projection.
export class ItemState {
  rows: Map<Key, StateRow>;
  roots: Map<Key, string>;
  root: string | undefined;
  aliases: Map<string, Key>;

  constructor(db: DatabaseSync, actor: string, root?: string) {
    this.rows = loadItems(db, actor);
    this.roots = new Map([...this.rows.values()].filter(row => row.rootId).map(row => [identityKey(row.rootId), row.rootId]));
    if (root !== undefined && (typeof root !== 'string' || !this.roots.has(identityKey(root)))) throw new Error('Use a known library root UUID.');
    this.root = root && this.roots.get(identityKey(root));
    this.aliases = new Map();
  }

  accessible(row: StateRow): boolean {
    const seen = new Set<Key>();
    for (let current: StateRow | undefined = row; current; current = this.rows.get(identityKey(current.parentId))) {
      const key = identityKey(current.id);
      if (seen.has(key)) throw new Error('Cycle in the library folder tree.');
      seen.add(key);
      if (current.deleted) return false;
    }
    return true;
  }

  resolve(selector: unknown): StateRow {
    if (typeof selector !== 'string' || !selector) throw new Error('Use an item path, UUID, or @key.');
    const key = selector.startsWith('@') ? this.aliases.get(selector.slice(1)) : identityKey(selector);
    const direct = this.rows.get(key);
    if (direct) return direct;
    if (selector.startsWith('@') || uuid.test(selector)) throw new Error(`Item not found: ${selector}`);
    const segments = selector.split('/').filter(Boolean);
    if (!segments.length) throw new Error('Use an item path, UUID, or @key.');
    let candidates = [...this.rows.values()].filter(row => !this.rows.has(identityKey(row.parentId)) && (!this.root || sameId(row.rootId, this.root)));
    let item: StateRow | undefined;
    for (const segment of segments) {
      const name = segment.replaceAll('~1', '/').replaceAll('~0', '~').normalize('NFC');
      const matches = candidates.filter(row => this.accessible(row) && row.name.normalize('NFC') === name);
      if (matches.length !== 1) throw new Error(matches.length ? `Ambiguous item path: ${selector}. Use a UUID.` : `Item not found: ${selector}`);
      [item] = matches;
      candidates = [...this.rows.values()].filter(row => sameId(row.parentId, item!.id));
    }
    return item!;
  }

  destination(selector: unknown = '/'): Destination {
    if (selector === '/') {
      const root = this.root ?? (this.roots.size === 1 ? [...this.roots.values()][0] : null);
      if (!root) throw new Error('This library has multiple roots. Set the plan root or use a parent folder UUID.');
      return { id: root, rootId: root };
    }
    if (typeof selector === 'string' && this.roots.has(identityKey(selector)) && !this.rows.has(identityKey(selector))) {
      const root = this.roots.get(identityKey(selector))!;
      return { id: root, rootId: root };
    }
    const parent = this.resolve(selector);
    if (parent.kind !== 'folder' || !this.accessible(parent)) throw new Error('Use an active folder as the destination.');
    if (parent.folderType !== 0) throw new Error('Only ordinary folders have verified write support.');
    return parent;
  }

  checkMove(item: StateRow, parent: Destination): void {
    const seen = new Set([identityKey(item.id)]);
    for (let current: Destination | undefined = parent; current; current = this.rows.get(identityKey(current.parentId))) {
      const key = identityKey(current.id);
      if (seen.has(key)) throw new Error('A folder cannot be its own ancestor.');
      seen.add(key);
    }
  }

  appendPosition(parent: string, item?: StateRow): string {
    const positions = [...this.rows.values()].filter(row => row !== item && sameId(row.parentId, parent))
      .map(row => row.position).sort();
    return (positions.at(-1) ?? '') + 'V';
  }

  changeRoot(item: StateRow, root: string): StateRow[] {
    const descendants = [...this.rows.values()].filter(row => sameId(row.parentId, item.id));
    const changed = sameId(item.rootId, root) ? [] : [item];
    item.rootId = root;
    for (const child of descendants) changed.push(...this.changeRoot(child, root));
    return changed;
  }
}
