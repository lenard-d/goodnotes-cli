import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Library } from './library.mjs';
import { writeLabEvents } from './lab-store.mjs';
import { bytesField, integerField } from './protobuf.mjs';
import { isStandardType, rowsForDocument, standardType } from './outline-state.mjs';
import { versioned } from './lww.mjs';
import { objectKeys, position, title } from './plan.mjs';

const compare = (a, b) => a.position < b.position ? -1 : a.position > b.position ? 1 : a.id.localeCompare(b.id);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function checkHierarchy(rows, changed) {
  for (const row of rows.values()) {
    if (row.deleted) continue;
    const path = new Set();
    for (let current = row; current; current = rows.get(current.parentId)) {
      if (path.has(current.id)) throw new Error('An outline cannot be its own ancestor.');
      path.add(current.id);
      if (current.parentId && (!rows.has(current.parentId) || rows.get(current.parentId).deleted)) {
        if (path.has(changed)) throw new Error('Use an active parent outline.');
        break;
      }
    }
    if (path.has(changed) && path.size > 3) throw new Error('Goodnotes supports at most three outline levels.');
  }
}

// Plans use page numbers and optional @keys; all validation precedes the batch write.
export function buildOutlinePlan(db, document, operations) {
  if (!Array.isArray(operations) || !operations.length || operations.length > 256) throw new Error('Use 1 to 256 outline operations.');
  const rows = new Map(rowsForDocument(db, document).map(row => [row.id, row]));
  const pages = db.prepare('SELECT id FROM pages WHERE document_id = ? AND deleted = 0 ORDER BY position').all(document).map(row => row.id);
  if (!pages.length) throw new Error('The document has no active pages.');
  const aliases = new Map();
  const events = [];
  const results = [];
  const resolveId = value => {
    if (typeof value !== 'string') throw new Error('Use an outline UUID or @key.');
    const id = value.startsWith('@') ? aliases.get(value.slice(1)) : value.toUpperCase();
    if (!id || !uuid.test(id)) throw new Error(`Unknown outline UUID or @key: ${value}`);
    return id;
  };
  const parentId = value => {
    if (value === null || value === undefined) return null;
    const id = resolveId(value);
    if (!rows.has(id) || rows.get(id).deleted) throw new Error('Use an active parent outline in the same document.');
    return id;
  };
  const appendPosition = parent => {
    const siblings = [...rows.values()].filter(row => row.parentId === parent).sort(compare);
    return position((siblings.at(-1)?.position ?? '') + 'V');
  };
  const append = (row, attributes, creating = false) => {
    events.push({ aggregate: row.pageId, tag: 65,
      attributes: [bytesField(1, row.pageId), bytesField(2, row.id), ...attributes],
      tail: Buffer.concat([
        ...(creating ? [bytesField(15, versioned(row, 'type', standardType))] : []),
        integerField(16, 26), bytesField(17, document),
      ]),
    });
  };
  for (const operation of operations) {
    objectKeys(operation, ['action', 'id', 'key', 'page', 'title', 'parent', 'position'], ['action']);
    const { action } = operation;
    if (action === 'create') {
      objectKeys(operation, ['action', 'id', 'key', 'page', 'title', 'parent', 'position'], ['page', 'title']);
      const id = operation.id === undefined ? randomUUID().toUpperCase() : resolveId(operation.id);
      if (rows.has(id) || db.prepare('SELECT id FROM outlines WHERE id = ?').get(id)) throw new Error('The outline ID already exists. Use restore for a deleted entry.');
      const pageId = Number.isInteger(operation.page) ? pages[operation.page - 1]
        : typeof operation.page === 'string' ? pages.find(page => page === operation.page.toUpperCase()) : undefined;
      if (!pageId) throw new Error('Use an active page number or page UUID in this document.');
      const parent = parentId(operation.parent);
      const row = { id, pageId, title: title(operation.title), parentId: parent,
        position: operation.position === undefined ? appendPosition(parent) : position(operation.position),
        source: 1, deleted: false, type: standardType,
        counters: { title: 0n, parent: 0n, position: 0n, deleted: 0n, type: 0n } };
      if (operation.key !== undefined) {
        if (typeof operation.key !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/i.test(operation.key) || aliases.has(operation.key)) {
          throw new Error('Use a unique outline key with letters, digits, underscores, or hyphens.');
        }
        aliases.set(operation.key, id);
      }
      rows.set(id, row);
      checkHierarchy(rows, id);
      append(row, [bytesField(3, versioned(row, 'deleted', false)), bytesField(4, versioned(row, 'position', row.position)),
        bytesField(5, versioned(row, 'title', row.title)), bytesField(6, versioned(row, 'parent', parent))], true);
      results.push({ action, id, ...(operation.key && { key: operation.key }), pageId, title: row.title });
      continue;
    }
    const actions = new Map([['rename', ['title']], ['move', ['parent', 'position']], ['delete', []], ['restore', []]]);
    const allowed = actions.get(action);
    if (!allowed) throw new Error(`Unknown outline action: ${action}`);
    objectKeys(operation, ['action', 'id', ...allowed], ['id', ...(action === 'rename' ? ['title'] : [])]);
    const id = resolveId(operation.id);
    const row = rows.get(id);
    if (!row) throw new Error('Outline not found in this document.');
    if (!isStandardType(row.type)) throw new Error('Only standard page outlines have verified write support.');
    if (row.deleted && action !== 'restore') throw new Error('Restore this outline before editing it.');
    const attributes = [];
    if (action === 'rename') {
      row.title = title(operation.title);
      attributes.push(bytesField(5, versioned(row, 'title', row.title)));
    } else if (action === 'move') {
      if (!('parent' in operation) && !('position' in operation)) throw new Error('A move needs a parent or position.');
      if ('parent' in operation) {
        row.parentId = parentId(operation.parent);
        attributes.push(bytesField(6, versioned(row, 'parent', row.parentId)));
      }
      row.position = operation.position === undefined ? appendPosition(row.parentId) : position(operation.position);
      attributes.push(bytesField(4, versioned(row, 'position', row.position)));
      checkHierarchy(rows, id);
    } else {
      if (action === 'restore' && !row.deleted) throw new Error('This outline is already active.');
      if (action === 'delete' && [...rows.values()].some(child => child.parentId === id && !child.deleted)) {
        throw new Error('Delete active child entries before deleting their parent.');
      }
      row.deleted = action === 'delete';
      if (!row.deleted) checkHierarchy(rows, id);
      attributes.push(bytesField(3, versioned(row, 'deleted', row.deleted)));
    }
    append(row, attributes);
    results.push({ action, id, pageId: row.pageId, title: row.title });
  }
  return { events, result: { documentId: document, operations: results } };
}

export function writeOutlinePlan(rocks, library, plan) {
  objectKeys(plan, ['document', 'operations'], ['document', 'operations']);
  if (typeof plan.document !== 'string' || !plan.document) throw new Error('Use a document path or UUID.');
  const lookup = new Library(join(library, 'Databases/projection.sqlite'));
  let document;
  try {
    const item = lookup.info(plan.document);
    if (item.kind !== 'document' || item.passwordProtected) throw new Error('Use an unprotected document.');
    if (item.documentType !== 0) throw new Error('Outline writes are verified only for notebook documents.');
    document = item.id;
  } finally { lookup.close(); }
  return writeLabEvents(rocks, library, db => buildOutlinePlan(db, document, plan.operations));
}
