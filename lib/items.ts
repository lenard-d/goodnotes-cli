import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openReadOnly } from './library.ts';
import { identityKey, ItemState, localIdentity, type StateRow } from './item-state.ts';
import { writeLabEvents, type EventPlan, type PlannedEvent } from './lab-store.ts';
import { versioned } from './lww.ts';
import { objectKeys, position, title } from './plan.ts';
import { bytesField, integerField } from './protobuf.ts';

/** One unchecked step of a JSON plan. The planner validates every property before it uses it. */
export interface ItemOperation {
  action: string; item?: unknown; name?: unknown; parent?: unknown; position?: unknown; key?: string; color?: unknown; symbol?: unknown; value?: unknown;
}
export interface ItemPlan { root?: string; identity?: string; operations: ItemOperation[] }
export interface ItemResult {
  action: string; id: string; key?: string; kind: string; name: string; parentId: string; rootId: string; descendantsMoved?: number;
}

function styleName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/.test(value)) throw new Error('Use a short color or symbol name, such as orange or compass.');
  return value;
}

function alias(state: ItemState, key: string | undefined, row: StateRow): void {
  if (key === undefined) return;
  if (typeof key !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/i.test(key) || state.aliases.has(key)) throw new Error('Use a unique item key with letters, digits, underscores, or hyphens.');
  state.aliases.set(key, identityKey(row.id));
}

export function buildItemPlan(db: DatabaseSync, plan: ItemPlan): EventPlan<{ operations: ItemResult[] }> & { actor: string } {
  objectKeys(plan, ['root', 'identity', 'operations'], ['operations']);
  if (!Array.isArray(plan.operations) || !plan.operations.length || plan.operations.length > 256) throw new Error('Use 1 to 256 item operations.');
  const actor = localIdentity(db, plan.identity);
  const state = new ItemState(db, actor, plan.root);
  const events: PlannedEvent[] = [];
  const results: ItemResult[] = [];
  const append = (row: StateRow, tag: number, attributes: Buffer[]) => events.push({ aggregate: row.id, tag,
    attributes: [bytesField(1, row.id), ...attributes], tail: integerField(15, 26) });
  const moveAttributes = (row: StateRow) => [bytesField(2, versioned(row, 'parent', row.parentId)),
    bytesField(3, versioned(row, 'position', row.position)), bytesField(4, versioned(row, 'root', row.rootId))];
  for (const operation of plan.operations) {
    objectKeys(operation, ['action', 'item', 'name', 'parent', 'position', 'key', 'color', 'symbol', 'value'], ['action']);
    const { action } = operation;
    if (action === 'create-folder') {
      objectKeys(operation, ['action', 'name', 'parent', 'position', 'key', 'color', 'symbol'], ['name']);
      const parent = state.destination(operation.parent);
      const id = randomUUID().toUpperCase();
      const row: StateRow = { id, name: title(operation.name), parentId: parent.id, rootId: parent.rootId, kind: 'folder', folderType: 0,
        position: position(operation.position ?? state.appendPosition(parent.id)), deleted: false, favorite: false,
        color: styleName(operation.color ?? 'blue'), symbol: styleName(operation.symbol ?? 'none'),
        counters: { name: 0n, parent: 0n, root: 0n, position: 0n, color: 0n, symbol: 0n, deleted: 0n, favorite: 0n } };
      if (state.rows.has(identityKey(id)) || db.prepare('SELECT id FROM folders WHERE upper(id) = ? UNION SELECT id FROM documents WHERE upper(id) = ?').get(id, id)) {
        throw new Error('A generated item ID already exists. Run the plan again.');
      }
      alias(state, operation.key, row);
      state.rows.set(identityKey(id), row);
      append(row, 21, [bytesField(2, versioned(row, 'name', row.name)), bytesField(3, versioned(row, 'parent', row.parentId)),
        bytesField(4, versioned(row, 'position', row.position)), bytesField(5, versioned(row, 'root', row.rootId)),
        bytesField(8, versioned(row, 'color', row.color)), bytesField(9, versioned(row, 'symbol', row.symbol))]);
      results.push({ action, id, ...(operation.key && { key: operation.key }), kind: row.kind, name: row.name, parentId: row.parentId, rootId: row.rootId });
      continue;
    }
    const properties: Record<string, string[]> = { rename: ['name'], move: ['parent', 'position'], favorite: ['value'], style: ['color', 'symbol'], trash: [], restore: [] };
    const allowed = Object.hasOwn(properties, action) && properties[action];
    if (!allowed) throw new Error(`Unknown item action: ${action}`);
    const required = ({ rename: ['name'], move: ['parent'], favorite: ['value'] } as Record<string, string[]>)[action] ?? [];
    objectKeys(operation, ['action', 'item', ...allowed], ['item', ...required]);
    const row = state.resolve(operation.item);
    if (row.kind === 'folder' && row.folderType !== 0) throw new Error('Only ordinary folders have verified write support.');
    if (row.kind === 'document' && row.documentType !== 0) throw new Error('Only notebook documents have verified metadata write support.');
    if (action !== 'restore' && !state.accessible(row)) throw new Error('Restore this item and its parent folders before editing it.');
    const folder = row.kind === 'folder';
    const attributes: Buffer[] = [];
    let movedChildren: StateRow[] = [];
    let tag: number;
    if (action === 'rename') {
      row.name = title(operation.name);
      tag = folder ? 22 : 31;
      attributes.push(bytesField(2, versioned(row, 'name', row.name)));
    } else if (action === 'move') {
      const parent = state.destination(operation.parent);
      state.checkMove(row, parent);
      row.parentId = parent.id;
      row.position = position(operation.position ?? state.appendPosition(parent.id, row));
      movedChildren = state.changeRoot(row, parent.rootId).filter(child => child !== row);
      tag = folder ? 24 : 33;
      attributes.push(...moveAttributes(row));
    } else if (action === 'favorite') {
      if (typeof operation.value !== 'boolean') throw new Error('A favorite value must be true or false.');
      row.favorite = operation.value;
      tag = folder ? 25 : 34;
      attributes.push(bytesField(2, versioned(row, 'favorite', row.favorite)));
    } else if (action === 'style') {
      if (!folder) throw new Error('The style action requires a folder.');
      if (!('color' in operation) && !('symbol' in operation)) throw new Error('A style action needs a color or symbol.');
      tag = 28;
      for (const [property, field] of [['color', 2], ['symbol', 3]] as const) {
        if (!(property in operation)) continue;
        row[property] = styleName(operation[property]);
        attributes.push(bytesField(field, versioned(row, property, row[property])));
      }
    } else {
      if (action === 'restore') {
        if (!row.deleted) throw new Error('This item is already active. Restore its parent if the parent is in the trash.');
        const parent = state.rows.get(identityKey(row.parentId));
        if (parent && !state.accessible(parent)) throw new Error('Restore the parent folder before restoring this item.');
      }
      row.deleted = action === 'trash';
      tag = folder ? (row.deleted ? 23 : 26) : (row.deleted ? 32 : 35);
      attributes.push(bytesField(2, versioned(row, 'deleted', row.deleted)));
    }
    append(row, tag, attributes);
    for (const child of movedChildren) append(child, child.kind === 'folder' ? 24 : 33, moveAttributes(child));
    results.push({ action, id: row.id, kind: row.kind, name: row.name, parentId: row.parentId, rootId: row.rootId,
      ...(movedChildren.length && { descendantsMoved: movedChildren.length }) });
  }
  return { actor, events, result: { operations: results } };
}

export function writeItemPlan(rocks: string, library: string, plan: ItemPlan) {
  return writeLabEvents(rocks, library, db => buildItemPlan(db, plan));
}

export function inspectItem(library: string, selector: string, identity?: string) {
  const db = openReadOnly(join(library, 'Databases/projection.sqlite'));
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN');
    const state = new ItemState(db, localIdentity(db, identity));
    const row = state.resolve(selector);
    const { counters, ...view } = row;
    return { ...view, accessible: state.accessible(row) };
  } finally { db.close(); }
}
