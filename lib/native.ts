import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** One RocksDB entry. */
export interface Entry { key: string; value: Buffer }

/** A failure of a child process or of the file system, as Node.js reports it. */
export type SystemError = NodeJS.ErrnoException & { status?: number | null; stderr?: Buffer | string };

/** Time limit for the RocksDB helpers and their build. Without it, a hanging helper would stop the watcher silently. */
export const HELPER_LIMIT = { timeout: 5 * 60 * 1000, killSignal: 'SIGKILL' } as const;

export function run(file: string, args: string[], options: ExecFileSyncOptions & { encoding: 'utf8' }): string;
export function run(file: string, args: string[], options?: ExecFileSyncOptions): Buffer;
export function run(file: string, args: string[], options: ExecFileSyncOptions = {}): string | Buffer {
  try {
    return execFileSync(file, args, {
      maxBuffer: 1024 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    });
  } catch (error) {
    const detail = error.code === 'ETIMEDOUT' ? `Stopped after ${options.timeout! / 1000} seconds without a result.`
      : error.stderr?.toString().trim() || error.message;
    throw new Error(`${file}: ${detail}`, { cause: error });
  }
}

export function withRocksTool<Result>(source: string, callback: (binary: string) => Result): Result {
  const directory = mkdtempSync(join(tmpdir(), 'goodnotes-cli-'));
  try {
    const sdk = run('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path'], HELPER_LIMIT).toString().trim();
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const binary = join(directory, 'rocks-tool');
    run('/usr/bin/xcrun', [
      'clang', '-Wall', '-Wextra', '-Werror',
      '-target', `${arch}-apple-ios15.0-macabi`, '-isysroot', sdk,
      fileURLToPath(new URL(source, import.meta.url)), '-o', binary,
    ], HELPER_LIMIT);
    return callback(binary);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

export function* records(bytes: Buffer): Generator<Entry & { keyBytes: Buffer }> {
  for (let offset = 0; offset < bytes.length;) {
    if (bytes.length - offset < 8) throw new Error('Truncated RocksDB record header');
    const keyLength = bytes.readUInt32LE(offset);
    const valueLength = bytes.readUInt32LE(offset + 4);
    const keyStart = offset + 8;
    const valueStart = keyStart + keyLength;
    offset = valueStart + valueLength;
    if (offset > bytes.length) throw new Error('Truncated RocksDB record');
    yield {
      key: bytes.toString('utf8', keyStart, valueStart),
      keyBytes: bytes.subarray(keyStart, valueStart),
      value: bytes.subarray(valueStart, offset),
    };
  }
}

/** Encodes a batch for rocks-append.c: the number of records, then each key and value with their lengths. */
export function appendInput(entries: Entry[]): Buffer {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(entries.length);
  return Buffer.concat([count, ...entries.flatMap(({ key, value }) => {
    const name = Buffer.from(key), lengths = Buffer.alloc(8);
    lengths.writeUInt32LE(name.length);
    lengths.writeUInt32LE(value.length, 4);
    return [lengths, name, value];
  })]);
}

export function readRocks(binary: string, library: string, database: string, ...prefixes: string[]) {
  return records(run(binary, [library, database, ...prefixes], HELPER_LIMIT));
}
