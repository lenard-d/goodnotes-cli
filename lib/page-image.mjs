// Renders one notebook page as an image, so that an AI assistant can see formulas and drawings that Goodnotes
// does not recognize as text. Everything runs on this Mac, and the temporary files are removed after each call.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportInk } from './ink.mjs';
import { run } from './native.mjs';

const LONGEST_SIDE = 1568; // Pixels. Many vision models scale larger images down.
const MAX_BYTES = 700_000; // Base64 adds a third, and some MCP clients refuse results above 1 MB.

/** Returns the image of one page and what is missing in it. `location` has the paths that exportInk needs. */
export function pageImage(library, location, selector, number) {
  const document = library.info(selector);
  if (document.kind !== 'document') throw new Error('This command requires a document path or ID.');
  if (!Number.isSafeInteger(number) || number < 1 || number > document.pageCount) {
    throw new Error(`Choose one page from 1 to ${document.pageCount}.`);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'goodnotes-page-'));
  try {
    const pdf = join(scratch, 'page.pdf'), output = join(scratch, 'image');
    const { skippedItems, missingImages, unreadableStrokes } = exportInk(library, location, document.id, pdf, { skipUnsupported: true, page: number });
    const [mimeType, width, height] = run('/usr/bin/xcrun', ['swift', fileURLToPath(new URL('./page-image.swift', import.meta.url)),
      pdf, output, String(LONGEST_SIDE), String(MAX_BYTES)]).toString().trim().split(' ');
    const missing = { ...(skippedItems && { skippedItems }), ...(missingImages && { missingImages }), ...(unreadableStrokes && { unreadableStrokes }) };
    return { data: readFileSync(output), mimeType, details: { name: document.name, path: document.path, page: number, pageCount: document.pageCount,
      width: Number(width), height: Number(height), ...(Object.keys(missing).length && { missing }) } };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
