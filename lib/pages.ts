import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { identityKey, localIdentity } from './item-state.ts';
import { writeLabEvents, type EventPlan, type PlannedEvent } from './lab-store.ts';
import { versioned } from './lww.ts';
import { notebookId, PageState, type PageRow } from './page-state.ts';
import { objectKeys, position, title } from './plan.ts';
import { bytesField, integerField } from './protobuf.ts';

/** One unchecked step of a JSON plan. The planner validates every property before it uses it. */
export interface PageOperation {
  action: string; page?: unknown; background?: unknown; position?: unknown; key?: string; value?: unknown; degrees?: unknown;
}
export interface PagePlan { document: string; operations: PageOperation[] }
export interface PageResult {
  action: string; id: string; key?: string; templateId?: string; position: string; deleted?: boolean; degrees?: number; label?: string; favorite?: boolean;
}

export function buildPagePlan(db: DatabaseSync, document: string, operations: PageOperation[]): EventPlan<{ documentId: string; operations: PageResult[] }> {
  if (!Array.isArray(operations) || !operations.length || operations.length > 256) throw new Error('Use 1 to 256 page operations.');
  const actor = localIdentity(db);
  const state = new PageState(db, document, actor);
  const events: PlannedEvent[] = [];
  const results: PageResult[] = [];
  const append = (row: PageRow, tag: number, attributes: Buffer[]) => events.push({ aggregate: row.id, tag,
    attributes: [bytesField(1, document), bytesField(2, row.id), ...attributes],
    tail: integerField(tag === 63 ? 16 : 15, 26) });
  for (const operation of operations) {
    objectKeys(operation, ['action', 'page', 'background', 'position', 'key', 'value', 'degrees'], ['action']);
    const { action } = operation;
    if (action === 'create') {
      objectKeys(operation, ['action', 'background', 'position', 'key'], ['background']);
      const source = state.resolve(operation.background);
      if (source.deleted || source.templateType !== 0) throw new Error('Use an active PDF page as the background source.');
      const template = db.prepare(`SELECT id FROM templates
        WHERE id = ? AND document_id = ? AND attachment_id IS NOT NULL AND attachment_id <> '' AND page_number > 0`).get(source.templateId, document);
      if (!template) throw new Error('Page creation currently requires an existing PDF background in this notebook.');
      const id = randomUUID().toUpperCase();
      if (state.rows.has(identityKey(id)) || db.prepare('SELECT id FROM pages WHERE upper(id) = ?').get(id)) throw new Error('A generated page ID already exists. Run the plan again.');
      const row: PageRow = { id, templateId: source.templateId, templateType: 0,
        position: position(operation.position ?? state.appendPosition()), deleted: false, rotation: 0, label: '', favorite: false,
        counters: { template: 0n, position: 0n, deleted: 0n, rotation: 0n, label: 0n, favorite: 0n } };
      state.addKey(operation.key, row);
      state.rows.set(identityKey(id), row);
      append(row, 54, [bytesField(3, versioned(row, 'template', row.templateId)), bytesField(4, versioned(row, 'position', row.position))]);
      results.push({ action, id, ...(operation.key && { key: operation.key }), templateId: row.templateId, position: row.position });
      continue;
    }
    const properties: Record<string, string[]> = { label: ['value'], move: ['position'], rotate: ['degrees'], favorite: ['value'], trash: [], restore: [] };
    const allowed = Object.hasOwn(properties, action) && properties[action];
    if (!allowed) throw new Error(`Unknown page action: ${action}`);
    const required = action === 'label' || action === 'favorite' ? ['value'] : action === 'rotate' ? ['degrees'] : [];
    objectKeys(operation, ['action', 'page', ...allowed], ['page', ...required]);
    const row = state.resolve(operation.page);
    if (row.templateType !== 0) throw new Error('Only notebook pages with ordinary templates have verified write support.');
    if (row.deleted && action !== 'restore') throw new Error('Restore this page before editing it.');
    let tag: number;
    let data: Buffer;
    if (action === 'label') {
      row.label = operation.value === '' ? '' : title(operation.value);
      tag = 64;
      data = versioned(row, 'label', row.label);
    } else if (action === 'move') {
      row.position = position(operation.position ?? state.appendPosition(row));
      tag = 55;
      data = versioned(row, 'position', row.position);
    } else if (action === 'rotate') {
      if (![0, 90, 180, 270].includes(operation.degrees as number)) throw new Error('Use a page rotation of 0, 90, 180, or 270 degrees.');
      row.rotation = operation.degrees as number / 90;
      tag = 63;
      data = versioned(row, 'rotation', row.rotation);
    } else if (action === 'favorite') {
      if (typeof operation.value !== 'boolean') throw new Error('A page favorite value must be true or false.');
      row.favorite = operation.value;
      tag = 57;
      data = versioned(row, 'favorite', row.favorite);
    } else {
      if (action === 'restore' && !row.deleted) throw new Error('This page is already active.');
      if (action === 'trash' && state.ordered().length <= 1) throw new Error('Keep at least one active page in the notebook.');
      row.deleted = action === 'trash';
      tag = row.deleted ? 56 : 59;
      data = versioned(row, 'deleted', row.deleted);
    }
    append(row, tag, [bytesField(3, data)]);
    results.push({ action, id: row.id, position: row.position, deleted: row.deleted,
      ...(action === 'rotate' && { degrees: row.rotation * 90 }),
      ...(action === 'label' && { label: row.label }), ...(action === 'favorite' && { favorite: row.favorite }) });
  }
  return { actor, events, result: { documentId: document, operations: results } };
}

export function writePagePlan(rocks: string, library: string, plan: PagePlan) {
  objectKeys(plan, ['document', 'operations'], ['document', 'operations']);
  const document = notebookId(library, plan.document);
  return writeLabEvents(rocks, library, db => buildPagePlan(db, document, plan.operations));
}
