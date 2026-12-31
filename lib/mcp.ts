// Minimal Model Context Protocol (MCP) server over stdio: one JSON-RPC message per line.
// It offers only read tools. Each call opens the library fresh, so new notes show up without a restart.
import { createInterface } from 'node:readline';
import { Library } from './library.ts';
import type { InkLocation } from './ink.ts';
import { pageImage } from './page-image.ts';
import { documentText, searchText, textMarkdown } from './text.ts';

/** The databases that the tools read. */
export interface DatabasePaths { projection: string; text: string; ink: InkLocation }
interface Tool {
  name: string; description: string; inputSchema: object;
  // The client chooses the arguments. The library checks each of them.
  run(library: Library, paths: DatabasePaths, args: any): any;
}
interface Message { id?: string | number | null; method?: string; params?: any }

const PROTOCOL = '2025-06-18';
const string = (description: string) => ({ type: 'string', description });
const integer = (description: string) => ({ type: 'integer', minimum: 1, description });
const schema = (properties: Record<string, object>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const item = string('Goodnotes path such as "/Courses/Biology/Lecture 01" or an item UUID');

/**
 * Tool definitions. `run` gets the open library and the database paths. It returns text or data, or an object
 * with MCP `content`.
 */
export const tools: Tool[] = [
  { name: 'list', description: 'List the folders and notebooks inside a Goodnotes folder.',
    inputSchema: schema({ folder: string('Folder path or UUID; default is the library root') }),
    run: (library, _paths, { folder = '/' }) => library.list(folder) },
  { name: 'tree', description: 'Show nested folders and notebooks below a folder.',
    inputSchema: schema({ folder: string('Folder path or UUID; default is the library root'), depth: integer('Maximum depth, default 3') }),
    run: (library, _paths, { folder = '/', depth = 3 }) => library.tree(folder, depth) },
  { name: 'find', description: 'Find folders and notebooks by name.',
    inputSchema: schema({ query: string('Part of the name'), limit: integer('Maximum results, default 50') }, ['query']),
    run: (library, _paths, { query, limit = 50 }) => library.find(query, limit) },
  { name: 'search', description: 'Find pages by the handwriting and text boxes that Goodnotes recognized. Returns notebook, page and excerpt.',
    inputSchema: schema({ query: string('Words that must all be on the page, case-insensitive; put a phrase in double quotes'),
      folder: string('Limit the search to this folder or notebook, path or UUID'),
      candidates: integer('Above 1, also match other readings of unclear handwriting; such pages are marked uncertain. Default 1'), limit: integer('Maximum results, default 50') }, ['query']),
    // Some assistants send an unused option as an empty string.
    run: (library, paths, { query, limit = 50, folder, candidates }) =>
      searchText(library, paths.text, query, limit, { folder: folder || undefined, candidates }) },
  { name: 'read_text', description: 'Read the recognized handwriting of a notebook as Markdown, one section per page. ' +
      'With candidates > 1, uncertain words list alternatives separated by |; pick the one that fits the context.',
    inputSchema: schema({ document: item, candidates: integer('Alternatives per word, default 1') }, ['document']),
    run: (library, paths, { document, candidates = 1 }) => textMarkdown(documentText(library, paths.text, document, candidates)) },
  { name: 'page_image', description: 'See one notebook page as an image with its handwriting. Use it for formulas, drawings and ' +
      'text that read_text or search returns garbled. Returns only the requested page. It takes some seconds, so find the page first. ' +
      '`missing` counts parts of the page that could not be drawn.',
    inputSchema: schema({ document: item, page: integer('Page number, starting at 1') }, ['document', 'page']),
    run: (library, paths, { document, page }) => {
      const { data, mimeType, details } = pageImage(library, paths.ink, document, page);
      return { content: [{ type: 'image', data: data.toString('base64'), mimeType }, { type: 'text', text: JSON.stringify(details) }] };
    } },
  { name: 'info', description: 'Show details of a folder or notebook, including page count.',
    inputSchema: schema({ item }, ['item']),
    run: (library, _paths, { item: selector }) => library.info(selector) },
  { name: 'outlines', description: 'Read the outline (table of contents) of a notebook.',
    inputSchema: schema({ document: item }, ['document']),
    run: (library, _paths, { document }) => library.outlines(document) },
];

/** Handles one JSON-RPC request and returns the response, or undefined for notifications. */
export function handleMessage(message: Message, paths: DatabasePaths, version: string) {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
  const fail = (code: number, text: string) => ({ jsonrpc: '2.0', id: message.id ?? null, error: { code, message: text } });
  if (message.id === undefined) return undefined; // notification, for example notifications/initialized
  switch (message.method) {
    case 'initialize':
      return reply({ protocolVersion: message.params?.protocolVersion ?? PROTOCOL,
        capabilities: { tools: {} }, serverInfo: { name: 'goodnotes', version } });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: tools.map(({ run: _run, ...tool }) => ({ ...tool, annotations: { readOnlyHint: true } })) });
    case 'tools/call': {
      const tool = tools.find(entry => entry.name === message.params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${message.params?.name}`);
      let library: Library | undefined;
      try {
        library = new Library(paths.projection);
        const result = tool.run(library, paths, message.params.arguments ?? {});
        if (result?.content) return reply(result);
        return reply({ content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] });
      } catch (error) {
        return reply({ content: [{ type: 'text', text: error.message }], isError: true });
      } finally {
        library?.close();
      }
    }
    default:
      return fail(-32601, `Method not found: ${message.method}`);
  }
}

/** Serves MCP on stdin and stdout until stdin closes. Logs go to stderr only. */
export async function serveMCP(paths: DatabasePaths, version = '1.0.0') {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let response;
    try {
      response = handleMessage(JSON.parse(line), paths, version);
    } catch {
      response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
    }
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  }
}
