import { constants, copyFileSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Library } from './library.mjs';
import { runNativeOperation } from './lab-native.mjs';
import { run } from './native.mjs';
import { verifyExportContent } from './native-records.mjs';

export function newOutput(path) {
  const output = join(realpathSync(dirname(resolve(path))), basename(path));
  try { lstatSync(output); } catch (error) { if (error.code === 'ENOENT') return output; throw error; }
  throw new Error('The output already exists. Choose a new file.');
}

function pdfFiles(directory) {
  let names;
  try { names = readdirSync(directory); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.flatMap(name => {
    const file = join(directory, name), entry = lstatSync(file);
    if (entry.isSymbolicLink()) throw new Error('The native export contains a symbolic link.');
    return entry.isDirectory() ? pdfFiles(file) : entry.isFile() && name.toLowerCase().endsWith('.pdf') ? [file] : [];
  });
}

export function pdfInfo(runtime, path) {
  return JSON.parse(run(join(runtime.directory, 'pdf-tool'), ['info', path]));
}

export async function exportNativePDF(runtimePath, selector, outputPath) {
  const output = newOutput(outputPath);
  let item, pages, source, pdf, stable;
  return runNativeOperation(runtimePath, {
    mutation: true,
    prepare(runtime) {
      const child = relative(runtime.directory, output);
      if (!child || (!child.startsWith('../') && child !== '..' && !isAbsolute(child))) throw new Error('Save the PDF outside the native test runtime.');
      const library = new Library(join(runtime.library, 'Databases/projection.sqlite'));
      try {
        item = library.info(selector);
        if (item.kind !== 'document' || item.documentType !== 0 || item.passwordProtected) throw new Error('Native PDF export requires an active notebook without password protection.');
        pages = library.pages(item.id);
        if (!pages.length || pages.length !== item.pageCount) throw new Error('The notebook has no complete active page list.');
        if (item.backgrounds.some(background => !background.available)) throw new Error('A notebook background is unavailable locally.');
      } finally { library.close(); }
      return { operation: 'export-pdf', document: item.id, page: pages[0].id };
    },
    poll(runtime, job) {
      if (!readFileSync(join(job, 'app.log'), 'utf8').includes('GN CLI submitted native PDF export')) return false;
      const files = pdfFiles(join(job, 'tmp/Exports'));
      if (files.length > 1) throw new Error('The native exporter produced more than one PDF. Keep the job for inspection.');
      if (!files.length) return false;
      const [file] = files, entry = statSync(file);
      const signature = `${file}:${entry.size}:${entry.mtimeMs}`;
      if (stable?.signature !== signature) { stable = { signature, since: Date.now() }; return false; }
      if (Date.now() - stable.since < 1000) return false;
      try { pdf = pdfInfo(runtime, file); } catch { return false; }
      if (pdf.pageCount !== pages.length) throw new Error(`The native PDF has ${pdf.pageCount} pages; the notebook has ${pages.length}.`);
      source = file;
      return true;
    },
    verifyContent(before, after) {
      verifyExportContent(before, after, item.id);
    },
    finish() {
      // COPYFILE_EXCL also protects a file created after the initial output check.
      copyFileSync(source, output, constants.COPYFILE_EXCL);
      return { output, document: item.id, name: item.name, source: 'Goodnotes native PDF exporter in an altered offline test app',
        expectedPages: pages.map(page => ({ id: page.id, rotationDegrees: page.rotation * 90 })), pdf, normalAppVerified: false };
    },
  });
}
