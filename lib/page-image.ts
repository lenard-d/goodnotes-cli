// Renders one notebook page as an image, so that an AI assistant can see formulas and drawings that Goodnotes
// does not recognize as text. Everything runs on this Mac, and the temporary files are removed after each call.
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportInk, type InkLocation } from './ink.ts';
import type { Library } from './library.ts';
import { run } from './native.ts';

const LONGEST_SIDE = 1568; // Pixels. Many vision models scale larger images down.
const MAX_BYTES = 700_000; // Base64 adds a third, and some MCP clients refuse results above 1 MB.

// A client can stop the server in the middle of a call. Then its folder stays until a later call removes it.
function removeLeftovers() {
  for (const name of readdirSync(tmpdir())) {
    if (!/^goodnotes-page-[A-Za-z0-9]{6}$/u.test(name)) continue;
    const path = join(tmpdir(), name);
    try { if (Date.now() - statSync(path).mtimeMs > 3_600_000) rmSync(path, { recursive: true, force: true }); } catch { /* Another call removed it. */ }
  }
}

/** Returns the image of one page and what is missing in it. `location` has the paths that exportInk needs. */
export function pageImage(library: Library, location: InkLocation, selector: string, number: number) {
  const document = library.info(selector);
  if (document.kind !== 'document') throw new Error('This command requires a document path or ID.');
  // Without its document row, nobody knows if the notebook is protected.
  if (library.documentState(document.id).state !== 'active') throw new Error('Goodnotes has no reliable state for this document.');
  if (!Number.isSafeInteger(number) || number < 1 || number > document.pageCount) {
    throw new Error(`Choose one page from 1 to ${document.pageCount}.`);
  }
  removeLeftovers();
  const scratch = mkdtempSync(join(tmpdir(), 'goodnotes-page-'));
  try {
    const pdf = join(scratch, 'page.pdf'), output = join(scratch, 'image');
    const { skippedItems, missingImages, unreadableStrokes, strokes, images, textBoxes, shapes, lines } = exportInk(library, location, document.id, pdf, { skipUnsupported: true, page: number });
    const [mimeType, width, height] = run('/usr/bin/xcrun', ['swift', fileURLToPath(new URL('./page-image.swift', import.meta.url)),
      pdf, output, String(LONGEST_SIDE), String(MAX_BYTES)]).toString().trim().split(' ');
    const missing = { ...(skippedItems && { skippedItems }), ...(missingImages && { missingImages }), ...(unreadableStrokes && { unreadableStrokes }) };
    // Parts that could not be drawn also prove that somebody wrote here.
    const empty = !(strokes || images || textBoxes || shapes || lines || Object.keys(missing).length);
    return { data: readFileSync(output), mimeType, details: { name: document.name, path: document.path, page: number, pageCount: document.pageCount,
      width: Number(width), height: Number(height), ...(Object.keys(missing).length && { missing }),
      ...(empty && { note: 'This Mac has no handwriting for this page. The image shows only its background.' }) } };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
