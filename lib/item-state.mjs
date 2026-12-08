import { lwwCounter } from './lww.mjs';

export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const identityKey = value => value?.toUpperCase();
const sameId = (left, right) => identityKey(left) === identityKey(right);

export function localIdentity(db, preferred) {
  const rows = db.prepare(`SELECT DISTINCT identity FROM user_identity
    WHERE isMe = 1 AND isGlobal = 1 AND identity IS NOT NULL AND identity <> ''`).all();
  if (preferred !== undefined) {
    if (!rows.some(row => row.identity === preferred)) throw new Error('The selected identity is not a local global user identity in this test library.');
    return preferred;
  }
  if (rows.length !== 1) throw new Error('Expected one nonempty local global user identity. Run identities and select one with --identity or the plan identity property.');
  return rows[0].identity;
}

function loadItems(db, actor) {
  const entities = [new Map(db.prepare('SELECT * FROM folders').all().map(row => [identityKey(row.id), row])),
    new Map(db.prepare('SELECT * FROM documents').all().map(row => [identityKey(row.id), row]))];
  const favorites = new Map(db.prepare('SELECT documentId, favourited, lwwFavourited FROM user_to_document_favourited WHERE userIdentity = ?')
    .all(actor).map(row => [identityKey(row.documentId), row]));
  const rows = new Map();
  for (const member of db.prepare('SELECT * FROM folder_to_folder_items WHERE item_type IN (0, 1)').all()) {
    const entity = entities[member.item_type].get(identityKey(member.item_id));
    if (!entity) throw new Error(`Library item has no folder or document row: ${member.item_id}`);
    const favorite = member.item_type === 0 ? entity.lww_favourited : favorites.get(identityKey(entity.id))?.lwwFavourited;
    const row = { id: entity.id, kind: member.item_type === 0 ? 'folder' : 'document', name: entity.name,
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
  constructor(db, actor, root) {
    this.rows = loadItems(db, actor);
    this.roots = new Map([...this.rows.values()].filter(row => row.rootId).map(row => [identityKey(row.rootId), row.rootId]));
    if (root !== undefined && (typeof root !== 'string' || !this.roots.has(identityKey(root)))) throw new Error('Use a known library root UUID.');
    this.root = root && this.roots.get(identityKey(root));
    this.aliases = new Map();
  }

  accessible(row) {
    const seen = new Set();
    for (let current = row; current; current = this.rows.get(identityKey(current.parentId))) {
      const key = identityKey(current.id);
      if (seen.has(key)) throw new Error('Cycle in the library folder tree.');
      seen.add(key);
      if (current.deleted) return false;
    }
    return true;
  }

  resolve(selector) {
    if (typeof selector !== 'string' || !selector) throw new Error('Use an item path, UUID, or @key.');
    const key = selector.startsWith('@') ? this.aliases.get(selector.slice(1)) : identityKey(selector);
    const direct = this.rows.get(key);
    if (direct) return direct;
    if (selector.startsWith('@') || uuid.test(selector)) throw new Error(`Item not found: ${selector}`);
    const segments = selector.split('/').filter(Boolean);
    if (!segments.length) throw new Error('Use an item path, UUID, or @key.');
    let candidates = [...this.rows.values()].filter(row => !this.rows.has(identityKey(row.parentId)) && (!this.root || sameId(row.rootId, this.root)));
    let item;
    for (const segment of segments) {
      const name = segment.replaceAll('~1', '/').replaceAll('~0', '~').normalize('NFC');
      const matches = candidates.filter(row => this.accessible(row) && row.name.normalize('NFC') === name);
      if (matches.length !== 1) throw new Error(matches.length ? `Ambiguous item path: ${selector}. Use a UUID.` : `Item not found: ${selector}`);
      [item] = matches;
      candidates = [...this.rows.values()].filter(row => sameId(row.parentId, item.id));
    }
    return item;
  }

  destination(selector = '/') {
    if (selector === '/') {
      const root = this.root ?? (this.roots.size === 1 ? [...this.roots.values()][0] : null);
      if (!root) throw new Error('This library has multiple roots. Set the plan root or use a parent folder UUID.');
      return { id: root, rootId: root };
    }
    if (typeof selector === 'string' && this.roots.has(identityKey(selector)) && !this.rows.has(identityKey(selector))) {
      const root = this.roots.get(identityKey(selector));
      return { id: root, rootId: root };
    }
    const parent = this.resolve(selector);
    if (parent.kind !== 'folder' || !this.accessible(parent)) throw new Error('Use an active folder as the destination.');
    if (parent.folderType !== 0) throw new Error('Only ordinary folders have verified write support.');
    return parent;
  }

  checkMove(item, parent) {
    const seen = new Set([identityKey(item.id)]);
    for (let current = parent; current; current = this.rows.get(identityKey(current.parentId))) {
      const key = identityKey(current.id);
      if (seen.has(key)) throw new Error('A folder cannot be its own ancestor.');
      seen.add(key);
    }
  }

  appendPosition(parent, item) {
    const positions = [...this.rows.values()].filter(row => row !== item && sameId(row.parentId, parent))
      .map(row => row.position).sort();
    return (positions.at(-1) ?? '') + 'V';
  }

  changeRoot(item, root) {
    const descendants = [...this.rows.values()].filter(row => sameId(row.parentId, item.id));
    const changed = sameId(item.rootId, root) ? [] : [item];
    item.rootId = root;
    for (const child of descendants) changed.push(...this.changeRoot(child, root));
    return changed;
  }
}
