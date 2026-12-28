import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { handleMessage } from '../lib/mcp.mjs';

function fixture(context) {
  const dir = mkdtempSync(join(tmpdir(), 'goodnotes-mcp-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const databases = join(dir, 'Databases');
  mkdirSync(databases);
  const projection = new DatabaseSync(join(databases, 'projection.sqlite'));
  projection.exec(`
    CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    CREATE TABLE pages (id TEXT, document_id TEXT, template_id TEXT, deleted INTEGER, group_id TEXT,
      position TEXT, notes_updated_at INTEGER, lww_rotation BLOB);
    CREATE TABLE templates (id TEXT, attachment_id TEXT, page_number INTEGER, size_width INTEGER, size_height INTEGER);
    CREATE TABLE documents (id TEXT, passwordProtected INTEGER, deleted INTEGER);
    CREATE TABLE attachments (id TEXT, path TEXT, available INTEGER);
    INSERT INTO documents VALUES ('DOC', 0, 0);
    INSERT INTO folder_to_folder_items VALUES ('DOC', 'ROOT', 'ROOT', 'Notiz', 1, '1', 0, 0);
    INSERT INTO pages VALUES ('P1','DOC',NULL,0,'','001',0,NULL);
  `);
  projection.close();
  const fts = new DatabaseSync(join(databases, 'fts.sqlite'));
  fts.exec(`
    CREATE TABLE annotation_text_content (text_id INTEGER, page_id TEXT, text TEXT, priority TEXT);
    CREATE TABLE textbox_text_content (text_id INTEGER, page_id TEXT, text TEXT);
    INSERT INTO annotation_text_content VALUES (1, 'P1', 'Photo✢Automat', 'primary');
  `);
  fts.close();
  return { dir, paths: { projection: join(databases, 'projection.sqlite'), text: join(databases, 'fts.sqlite') } };
}

test('lists only read-only tools and answers tool calls', context => {
  const { paths } = fixture(context);
  const list = handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, paths, 'test');
  assert.ok(list.result.tools.every(tool => tool.annotations.readOnlyHint && !('run' in tool)));
  const call = handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'read_text', arguments: { document: '/Notiz' } } }, paths, 'test');
  assert.match(call.result.content[0].text, /## Seite 1\n\nPhoto Automat/u);
  const search = handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'search', arguments: { query: 'automat', folder: '' } } }, paths, 'test');
  assert.equal(JSON.parse(search.result.content[0].text).length, 1, 'an empty folder means no limit');
  const missing = handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'read_text', arguments: { document: '/Fehlt' } } }, paths, 'test');
  assert.equal(missing.result.isError, true);
  assert.equal(handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, paths, 'test'), undefined);
  assert.equal(handleMessage({ jsonrpc: '2.0', id: 4, method: 'nope' }, paths, 'test').error.code, -32601);
});

test('serves JSON-RPC lines over stdio through the CLI', context => {
  const { dir } = fixture(context);
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search', arguments: { query: 'automat' } } },
  ].map(message => JSON.stringify(message)).join('\n') + '\n';
  const output = execFileSync(join(import.meta.dirname, '..', 'goodnotes'), ['mcp', '--library', dir], { input, encoding: 'utf8' });
  const [init, search] = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(init.result.serverInfo.name, 'goodnotes');
  assert.equal(JSON.parse(search.result.content[0].text)[0].page, 1);
});
