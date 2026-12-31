import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { openReadOnly } from './library.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cloneLabLibrary, labStatus } from './lab-store.ts';
import { localIdentity } from './item-state.ts';
import { addGuardLoadCommand } from './macho.ts';
import { patchNativeIdentity, patchOfflineLibraryEntry } from './native-identity.ts';
import { verifyPreservedContent } from './native-records.ts';
import type { NativeRecords } from './native-records.ts';
import { readRocks, run, withRocksTool } from './native.ts';

interface NativeHost { version: number; identity: string; literalAddress: string; firstWord: string }
export interface NativeRuntime { directory: string; app: string; fixture: string; library: string; binary: string; nativeHost?: NativeHost }
/** An action that runs inside the guarded test app. */
export interface NativeTask<Result extends object> {
  mutation: boolean;
  prepare(runtime: NativeRuntime, job: string): Record<string, unknown>;
  poll(runtime: NativeRuntime, job: string): boolean;
  verifyContent?(before: NativeRecords, after: NativeRecords): void;
  finish(runtime: NativeRuntime, job: string): Result;
}
interface Exit { code: number | null; signal: NodeJS.Signals | null }

const binaryUUID = '80C72AD1-1503-3B54-8F45-9CD0A904FAF9';
const manifestName = 'goodnotes-runtime.json';
const asset = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const hashFile = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const plist = (path: string) => JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path]) as unknown as string);
const rocksPath = (app: string) => join(app, 'Contents/Frameworks/RocksDB.framework/Versions/A/RocksDB');
const contained = (root: string, path: string) => {
  const child = relative(root, path);
  return child !== '' && child !== '..' && !child.startsWith('../') && !isAbsolute(child);
};

function assertSupportedApp(app: string) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Native labs currently require an Apple silicon Mac.');
  const info = plist(join(app, 'Contents/Info.plist'));
  const binary = join(app, 'Contents/MacOS/Goodnotes');
  const ids = run('/usr/bin/xcrun', ['dwarfdump', '--uuid', binary]).toString();
  if (info.CFBundleExecutable !== 'Goodnotes' || !ids.includes(`UUID: ${binaryUUID} (arm64)`)) {
    throw new Error('This Goodnotes executable is outside the verified native lab build (7.1.30).');
  }
  run('/usr/bin/codesign', ['--verify', '--deep', app]);
  return { info, binary };
}

function compileRuntime(directory: string): void {
  const sdk = run('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path']).toString().trim();
  const flags = ['-target', 'arm64-apple-ios15.0-macabi', '-isysroot', sdk, '-Wall', '-Wextra', '-Werror'];
  run('/usr/bin/xcrun', ['clang', ...flags, asset('./lab-launch.c'), '-o', join(directory, 'launch')]);
  const guard = join(directory, 'Goodnotes Lab.app/Contents/Frameworks/GNCLIStartGuard.dylib');
  run('/usr/bin/xcrun', ['clang', ...flags, '-dynamiclib', asset('./lab-guard.c'), '-o', guard]);
  run('/usr/bin/xcrun', ['clang', ...flags, '-iframework', join(sdk, 'System/iOSSupport/System/Library/Frameworks'),
    '-dynamiclib', '-fobjc-arc', asset('./lab-offline.m'), asset('./native-host.m'),
    '-framework', 'Foundation', '-framework', 'CloudKit', '-framework', 'WebKit', '-framework', 'UIKit', '-o', join(directory, 'offline.dylib')]);
  run('/usr/bin/xcrun', ['swiftc', '-target', 'arm64-apple-ios15.0-macabi', '-sdk', sdk,
    '-emit-library', asset('./native-values.swift'), '-o', join(directory, 'values.dylib')]);
  run('/usr/bin/xcrun', ['swiftc', asset('./native-pdf.swift'), '-o', join(directory, 'pdf-tool')]);
  copyFileSync(asset('./lab-replay.sb'), join(directory, 'replay.sb'));
}

// Per-user temp or cache folder that macOS 27 frameworks write to during app launch.
function userDirectory(name: string): string {
  return realpathSync(run('/usr/bin/getconf', [name]).toString().trim());
}

export function prepareNativeLab(appPath: string, sourcePath: string, outputPath: string, preferredIdentity?: string) {
  const sourceApp = realpathSync(appPath);
  const sourceLibrary = realpathSync(sourcePath);
  const { info } = assertSupportedApp(sourceApp);
  if (info.CFBundleIdentifier !== 'com.goodnotesapp.x') throw new Error('Prepare the native lab from the installed Goodnotes app.');
  const output = resolve(outputPath);
  const directory = join(realpathSync(dirname(output)), basename(output));
  if ([sourceApp, sourceLibrary].some(source => source === directory || contained(source, directory))) {
    throw new Error('Create the native lab outside its source app and library.');
  }
  mkdirSync(directory, { mode: 0o700 });
  try {
    const fixture = join(directory, 'fixture');
    mkdirSync(fixture, { mode: 0o700 });
    const copy = cloneLabLibrary(rocksPath(sourceApp), sourceLibrary, join(fixture, 'Library'));
    const projection = openReadOnly(join(copy.library, 'Databases/projection.sqlite'));
    let actor: string;
    try { actor = localIdentity(projection, preferredIdentity); } finally { projection.close(); }
    const app = join(directory, 'Goodnotes Lab.app');
    run('/bin/cp', ['-cR', sourceApp, app]);
    const binary = join(app, 'Contents/MacOS/Goodnotes');
    const thin = join(directory, 'Goodnotes.arm64');
    run('/usr/bin/lipo', [binary, '-thin', 'arm64', '-output', thin]);
    const patched = patchNativeIdentity(patchOfflineLibraryEntry(addGuardLoadCommand(readFileSync(thin), '@executable_path/../Frameworks/GNCLIStartGuard.dylib')), actor);
    writeFileSync(binary, patched.bytes);
    rmSync(thin);
    const identity = `local.codex.goodnotes.lab.cli.${randomUUID().toLowerCase()}`;
    const metadata = join(app, 'Contents/Info.plist');
    for (const [key, value] of Object.entries({ CFBundleIdentifier: identity, CFBundleName: 'Goodnotes CLI Lab', CFBundleDisplayName: 'Goodnotes CLI Lab' })) {
      run('/usr/bin/plutil', ['-replace', key, '-string', value, metadata]);
    }
    // The lab must not register itself as the user's document or URL handler.
    for (const key of ['CFBundleDocumentTypes', 'CFBundleURLTypes', 'NSUserActivityTypes']) {
      if (Object.hasOwn(info, key)) run('/usr/bin/plutil', ['-remove', key, metadata]);
    }
    compileRuntime(directory);
    run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app]);
    run('/usr/bin/codesign', ['--verify', '--deep', app]);
    const files = ['Goodnotes Lab.app/Contents/MacOS/Goodnotes', 'Goodnotes Lab.app/Contents/Info.plist',
      'Goodnotes Lab.app/Contents/Frameworks/GNCLIStartGuard.dylib', 'launch', 'offline.dylib', 'replay.sb', 'values.dylib', 'pdf-tool'];
    const manifest = { format: 1, directory, app, library: copy.library, bundleId: identity, binaryUUID,
      nativeHost: { version: 1, identity: actor, literalAddress: patched.literalAddress, firstWord: patched.firstWord },
      createdAt: new Date().toISOString(), hashes: Object.fromEntries(files.map(file => [file, hashFile(join(directory, file))])) };
    writeFileSync(join(directory, manifestName), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return { directory, app, library: copy.library, sourceApp, sourceLibrary, copy, replayVerified: false };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function rejectLinks(path: string): void {
  const entry = lstatSync(path);
  if (entry.isSymbolicLink()) throw new Error(`The test fixture must not contain symbolic links: ${path}`);
  if (entry.isDirectory()) for (const name of readdirSync(path)) rejectLinks(join(path, name));
}

function checkedRuntime(path: string): NativeRuntime {
  const directory = realpathSync(path);
  const manifest = join(directory, manifestName);
  if (!lstatSync(manifest).isFile() || lstatSync(manifest).isSymbolicLink()) throw new Error('The runtime manifest must be a regular file.');
  const metadata = JSON.parse(readFileSync(manifest, 'utf8'));
  const app = join(directory, 'Goodnotes Lab.app');
  const fixture = join(directory, 'fixture');
  const library = join(fixture, 'Library');
  if (metadata.format !== 1 || metadata.directory !== directory || metadata.app !== app || metadata.library !== library ||
      metadata.binaryUUID !== binaryUUID || !/^local\.codex\.goodnotes\.lab\.cli\.[0-9a-f-]{36}$/.test(metadata.bundleId)) {
    throw new Error('This runtime marker does not match its directory. Use lab prepare to make a new native lab.');
  }
  const expected = ['Goodnotes Lab.app/Contents/MacOS/Goodnotes', 'Goodnotes Lab.app/Contents/Info.plist',
    'Goodnotes Lab.app/Contents/Frameworks/GNCLIStartGuard.dylib', 'launch', 'offline.dylib', 'replay.sb'];
  if (metadata.nativeHost) {
    if (metadata.nativeHost.version !== 1 || typeof metadata.nativeHost.identity !== 'string' ||
        !/^[0-9]+$/.test(metadata.nativeHost.literalAddress) || !/^[0-9]+$/.test(metadata.nativeHost.firstWord)) throw new Error('Invalid native host marker.');
    expected.push('values.dylib', 'pdf-tool');
  }
  for (const name of expected) {
    const file = join(directory, name);
    if (realpathSync(file) !== file || hashFile(file) !== metadata.hashes?.[name]) throw new Error(`The native lab file changed: ${name}`);
  }
  rejectLinks(fixture);
  const { info, binary } = assertSupportedApp(app);
  if (info.CFBundleIdentifier !== metadata.bundleId) throw new Error('The test app identity does not match its marker.');
  return { directory, app, fixture, library, binary, nativeHost: metadata.nativeHost };
}

function fingerprints(app: string, library: string): Record<string, { records: number; sha256: string }> {
  return withRocksTool('./rocks-reader.c', reader => Object.fromEntries(['events', 'notes'].map(name => {
    const rows = [...readRocks(reader, rocksPath(app), join(library, `Databases/${name}_main.db`), '')];
    const hash = createHash('sha256');
    for (const row of rows) {
      const sizes = Buffer.alloc(8);
      sizes.writeUInt32LE(row.keyBytes.length); sizes.writeUInt32LE(row.value.length, 4);
      hash.update(sizes).update(row.keyBytes).update(row.value);
    }
    return [name, { records: rows.length, sha256: hash.digest('hex') }];
  })));
}

function contentRecords(app: string, library: string): NativeRecords {
  return withRocksTool('./rocks-reader.c', reader => Object.fromEntries(['events', 'notes'].map(name => [name,
    new Map([...readRocks(reader, rocksPath(app), join(library, `Databases/${name}_main.db`), '')]
      .filter(row => name === 'notes' || row.key.startsWith('agg!'))
      .map(row => [row.keyBytes.toString('hex'), Buffer.from(row.value)])),
  ]))) as unknown as NativeRecords;
}

function appliedCounters(library: string, expected: Record<string, { stored: string }>): boolean {
  const db = openReadOnly(join(library, 'Databases/projection.sqlite'));
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF');
    const query = db.prepare('SELECT processedVersionNormalPriority AS normal, processedVersionLowPriority AS low FROM settings');
    query.setReadBigInts(true);
    const rows = query.all();
    return rows.length === 1 && ['normal', 'low'].every(priority => rows[0][priority]?.toString() === expected[priority].stored);
  } finally { db.close(); }
}

async function stopChild(child: ChildProcess, closed: Promise<Exit>): Promise<Exit> {
  if (child.exitCode !== null || child.signalCode !== null) return closed;
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { return await closed; } finally { clearTimeout(timer); }
}

export async function replayNativeLab(path: string) {
  return runNativeOperation(path);
}

// Native actions share the same guarded process, database checks, and cleanup as replay.
export async function runNativeOperation<Result extends object = {}>(path: string, task?: NativeTask<Result>) {
  const runtime = checkedRuntime(path);
  if (task && !runtime.nativeHost) throw new Error('This runtime has no native file host. Use lab prepare to make a new runtime.');
  const { directory, app, fixture, library, binary } = runtime;
  const lock = join(directory, '.active');
  mkdirSync(lock, { mode: 0o700 });
  let child: ChildProcess | undefined;
  let closed: Promise<Exit> | undefined;
  let launchError: Error | undefined;
  let job: string | undefined;
  let interrupted = false;
  const interrupt = () => { interrupted = true; child?.kill('SIGTERM'); };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const before = labStatus(rocksPath(app), library);
    const snapshot = fingerprints(app, library);
    const existing = task?.mutation ? contentRecords(app, library) : undefined;
    job = mkdtempSync(join(directory, task ? 'native-' : 'replay-'));
    mkdirSync(join(job, 'tmp'), { mode: 0o700 });
    if (task) {
      const request = task.prepare(runtime, job);
      writeFileSync(join(job, 'request.json'), JSON.stringify({ ...request, ...runtime.nativeHost }) + '\n', { flag: 'wx', mode: 0o600 });
    }
    const log = join(job, 'app.log');
    const fd = openSync(log, 'wx', 0o600);
    try {
      child = spawn('/usr/bin/sandbox-exec', ['-D', `RUNTIME=${directory}`, '-D', `FIXTURE=${fixture}`, '-D', `JOB=${job}`,
        '-D', `TEMP=${userDirectory('DARWIN_USER_TEMP_DIR')}`, '-D', `CACHE=${userDirectory('DARWIN_USER_CACHE_DIR')}`,
        '-f', join(directory, 'replay.sb'), join(directory, 'launch'), join(directory, 'offline.dylib'), binary], {
        env: { PATH: '/usr/bin:/bin', HOME: fixture, CFFIXED_USER_HOME: fixture, TMPDIR: join(job, 'tmp') + '/',
          LANG: 'en_US.UTF-8', GN_CLI_RUNTIME: directory, GN_CLI_OFFLINE: 'replay', ...(task && { GN_CLI_JOB: job }) },
        stdio: ['ignore', fd, fd],
      });
      closed = new Promise((accept, reject) => {
        child!.once('error', error => { launchError = error; reject(error); });
        child!.once('close', (code, signal) => accept({ code, signal }));
      });
      // Attach a rejection handler before the first poll to handle an exec failure.
      closed.catch(() => {});
    } finally { closeSync(fd); }
    const deadline = Date.now() + 45000;
    let verified = false;
    let stableSince: number | undefined;
    while (Date.now() < deadline) {
      if (interrupted) throw new Error('Native replay was interrupted.');
      if (launchError) throw launchError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('The test app stopped before replay was verified.');
      const text = readFileSync(log, 'utf8');
      if (text.includes('GN CLI startup guard passed') && text.includes('GN CLI offline hooks ready') &&
          appliedCounters(library, before.replay.priorities)) {
        const handles = run('/usr/sbin/lsof', ['-nP', '-p', String(child.pid), '-Fn']).toString();
        if (handles.split('\n').includes(`n${join(library, 'Databases/projection.sqlite')}`)) {
          stableSince ??= Date.now();
          if (Date.now() - stableSince >= 1000) { verified = true; break; }
        }
      } else stableSince = undefined;
      await delay(250);
    }
    if (!verified) throw new Error('The test app did not apply the pending batch within 45 seconds.');
    if (task) {
      writeFileSync(join(job, 'ready'), '', { flag: 'wx', mode: 0o600 });
      const actionDeadline = Date.now() + 125000;
      let done = false;
      while (Date.now() < actionDeadline) {
        if (interrupted) throw new Error('The native operation was interrupted.');
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('The test app stopped before the native operation completed.');
        const failure = join(job, 'failure.txt');
        if (readdirSync(job).includes('failure.txt')) throw new Error(readFileSync(failure, 'utf8'));
        if (task.poll(runtime, job)) { done = true; break; }
        await delay(250);
      }
      if (!done) throw new Error('The native operation did not complete within 125 seconds.');
    }
    const stopped = await stopChild(child, closed);
    const after = labStatus(rocksPath(app), library);
    const saved = fingerprints(app, library);
    if (!after.replay.current) throw new Error('Replay counters are not current after the test app stopped.');
    if (task?.mutation) {
      const content = contentRecords(app, library);
      verifyPreservedContent(existing!, content);
      task.verifyContent?.(existing!, content);
    }
    else if (JSON.stringify(snapshot) !== JSON.stringify(saved)) throw new Error('The app changed event or note records during replay. Keep this test copy for inspection.');
    const result = { directory, library, job, appReplayVerified: true, pendingBefore: !before.replay.current,
      replay: after.replay, audit: after.audit, eventRecordsUnchanged: !task?.mutation,
      ...(task?.mutation ? { existingContentUnchanged: true, noteRecordsBefore: snapshot.notes.records, noteRecordsAfter: saved.notes.records }
        : { noteRecordsUnchanged: saved.notes.records }), stopped };
    if (task) Object.assign(result, task.finish(runtime, job));
    writeFileSync(join(job, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return result;
  } catch (error) {
    if (job) writeFileSync(join(job, 'failure.json'), JSON.stringify({ error: error.message,
      library, operationMayHaveChangedTestData: Boolean(task?.mutation) }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    throw new Error(`${error.message}${job ? ` See ${join(job, 'app.log')}.` : ''}`, { cause: error });
  } finally {
    try {
      if (child && closed) await stopChild(child, closed);
    } finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
      rmSync(lock, { recursive: true });
    }
  }
}
