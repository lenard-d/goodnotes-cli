import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync, linkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './native.ts';
import type { Recovery, Validate } from './sync-types.ts';

export const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function relativePath(value: string): string {
  if (typeof value !== 'string' || !value || isAbsolute(value) || /[\\\u0000-\u001f\u007f]/u.test(value) ||
      value.split('/').some(part => !part || part === '.' || part === '..' || part === '.git')) {
    throw new Error('Use a relative path with no empty, dot, parent, Git, or control-character segments.');
  }
  return value;
}

export function childPath(root: string, value: string): string {
  relativePath(value);
  let current = root;
  for (const part of value.split('/')) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) throw new Error('Sync paths must not contain symbolic links.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return current;
}

export function within(root: string, path: string): boolean {
  const value = relative(root, resolve(path));
  return value !== '' && value !== '..' && !value.startsWith('../') && !isAbsolute(value);
}

export function atomicWrite(path: string, bytes: string | Uint8Array): void {
  const temp = join(dirname(path), `.goodnotes-${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(temp, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temp, { force: true });
  }
}

export function fileHash(path: string): string | null {
  try {
    if (!lstatSync(path).isFile()) throw new Error('The sync file is not an ordinary file.');
    return digest(readFileSync(path));
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// A hard link publishes the complete temporary file without replacing an existing path.
// `beforeLink` runs when the new bytes are safely on disk and only the link is left.
export function atomicCreate(path: string, bytes: string | Uint8Array, beforeLink: () => void = () => {}): void {
  const temp = join(dirname(path), `.goodnotes-${randomUUID()}.tmp`);
  try { atomicWrite(temp, bytes); beforeLink(); linkSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}

/** Puts a displaced file back. It never replaces a file that has appeared at `path` meanwhile. */
export function putBack(path: string, aside: string): void {
  try {
    try { linkSync(aside, path); }
    catch (error) {
      if (error.code === 'EEXIST') throw error;
      // Some file systems have no hard links. An exclusive copy also never replaces a file.
      copyFileSync(aside, path, constants.COPYFILE_EXCL);
    }
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Two versions of ${path} exist. The other one is ${aside}. Keep the version you need, then remove the other.`);
    throw new Error(`The vault PDF ${path} is still in the hidden file ${aside}. Put it back by hand if the next run cannot. ${error.message}`, { cause: error });
  }
  if (fileHash(path) !== fileHash(aside)) throw new Error(`Compare ${path} with ${aside}. Keep the version you need, then remove the other.`);
  rmSync(aside);
}

export function gitNewPath(vault: string, path: string): void {
  if (fileHash(childPath(vault, path)) !== null) throw new Error('A local file already exists.');
  if (run('git', ['-C', vault, 'ls-files', '--stage', '--', path]).length) {
    throw new Error('This missing PDF is tracked by Git. Restore or review it first.');
  }
  let committed = false;
  try { run('git', ['-C', vault, 'cat-file', '-e', `HEAD:${path}`]); committed = true; } catch {}
  if (committed) throw new Error('This missing PDF is committed in Git. Restore or review it first.');
  let ignored = false;
  try { run('git', ['-C', vault, 'check-ignore', '--quiet', '--', path]); ignored = true; } catch {}
  if (ignored) throw new Error('Git ignores this path. It cannot protect the new PDF.');
}

export function listPDFs(root: string, scope: string): string[] {
  const walk = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('The sync scope contains a symbolic link.');
    if (entry.name.startsWith('.')) return [];
    if (entry.isDirectory()) return walk(path);
    return entry.isFile() && entry.name.toLowerCase().endsWith('.pdf') ? [relative(root, path)] : [];
  });
  return walk(childPath(root, scope)).sort();
}

export function gitRecovery(vault: string, path: string, expected: string | null): Recovery {
  const file = childPath(vault, path);
  if (fileHash(file) !== expected) throw new Error('The vault PDF changed during the sync.');
  let saved: Buffer;
  try { saved = run('git', ['-C', vault, 'show', `HEAD:${path}`]); }
  catch { throw new Error('Waiting for Git to commit this PDF before replacement or deletion.'); }
  if (digest(saved) !== expected) throw new Error('Waiting for Git to commit the current PDF contents.');
  try { run('git', ['-C', vault, 'diff', '--cached', '--quiet', '--', path]); }
  catch { throw new Error('The PDF has staged changes. Finish that Git operation first.'); }
  return { sha256: expected!, head: run('git', ['-C', vault, 'rev-parse', 'HEAD']).toString().trim() };
}

export function pdfValidator(directory: string): Validate {
  const source = fileURLToPath(new URL('./native-pdf.swift', import.meta.url));
  const build = join(directory, 'pdf-tool-' + digest(readFileSync(source)).slice(0, 16));
  if (!existsSync(build)) {
    const temp = build + '-' + randomUUID();
    try {
      run('/usr/bin/xcrun', ['swiftc', '-module-cache-path', join(directory, 'swift-modules'), source, '-o', temp]);
      renameSync(temp, build);
    } finally { rmSync(temp, { force: true }); }
  }
  return path => JSON.parse(run(build, ['info', path]) as unknown as string);
}

export function cachePDF(directory: string, bytes: Buffer, validate: Validate) {
  const hash = digest(bytes);
  const cache = join(directory, 'cache'); mkdirSync(cache, { recursive: true, mode: 0o700 });
  const path = join(cache, hash + '.pdf');
  // The name is the hash of the complete bytes. An entry with other contents is a leftover of a crash or a
  // full disk, so these verified bytes replace it. The atomic write never leaves a partial entry.
  if (fileHash(path) !== hash) atomicWrite(path, bytes);
  if (fileHash(path) !== hash) throw new Error('The cached PDF failed its content check.');
  const info = validate(path);
  return { hash, path, pageCount: info.pageCount };
}
