import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from './native.ts';

// Goodnotes and Playwright publish no types for these objects, and this project does not depend on Playwright.
type Untyped = any;
interface WebLabSettings {
  origin: string; bridgePath: string; name: string; newName: string; userId: string; folderId: string; targetId: string; documentId: string; reopen: boolean;
}

const origin = 'https://web.goodnotes.com';
const bridgePath = '/assets/startup-index-D1zGl7ST.js';

async function bootstrapWebLab(page: Untyped, settings: WebLabSettings) {
  const context = page.context();
  await context.route('**/*', (route: Untyped) => {
    const request = route.request();
    const url = new URL(request.url());
    const publicResource = url.pathname === '/' || url.pathname === '/login' || url.pathname.startsWith('/assets/');
    return url.origin === settings.origin && publicResource && request.method() === 'GET'
      ? route.continue() : route.abort();
  });
  await context.routeWebSocket('**/*', (socket: Untyped) => socket.close());
  await page.goto(settings.origin, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(
    () => location.pathname === '/login' && typeof (window as Untyped).goodNotesWasmApi?.editor?.updateSyncData === 'function',
    undefined,
    { timeout: 45000 },
  );
  await page.evaluate(async ({ bridgePath, reopen }: WebLabSettings) => {
    if ((await navigator.serviceWorker.getRegistrations()).length) {
      throw new Error('Expected a test profile without service workers');
    }
    const { xF: api, S: RootServiceLocator } = await import(bridgePath);
    await Promise.race([
      api.waitForInitialization(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Goodnotes web did not initialize')), 20000)),
    ]);
    if (reopen) {
      await Promise.race([
        RootServiceLocator.instance.pdfium.config.workerFactory.getPDFiumWorker(false),
        new Promise((_, reject) => setTimeout(() => reject(new Error('The PDF worker did not initialize')), 30000)),
      ]);
    }
  }, settings);
  await context.setOffline(true);
}

async function exerciseWebLab(settings: WebLabSettings) {
  if (navigator.onLine || location.origin !== settings.origin || location.pathname !== '/login') {
    throw new Error('Expected the offline Goodnotes login page');
  }
  const { xF: api, S: RootServiceLocator } = await import(settings.bridgePath);
  await api.updateSyncData({
    userId: settings.userId, username: 'Goodnotes CLI lab',
    hasAcceptedTnc: false, usesGnCloudOnIos: false, replicaId: 1n,
  });

  const { folderId, targetId, documentId } = settings;
  async function item(collection: string, id: string) {
    return (await api.getLatestLibrary())?.[collection]?.[id];
  }
  async function verify(label: string, collection: string, id: string, field: string, expected: unknown) {
    if ((await item(collection, id))?.[field]?.value !== expected) {
      throw new Error(`Goodnotes did not apply ${label}`);
    }
  }

  const operations: string[] = [];
  if (!settings.reopen) {
    const folder = (id: string, name: string, parent: string | null = null) => ({
      folderId: id, folderTitle: name, folderColor: 'blue', folderSymbol: 'none', currentFolderId: parent,
    });
    const root = '3C519D51-0664-4FD2-9135-081230F39773';
    const folderSteps: [string, string, unknown[], string, string, unknown][] = [
      ['create test parent', 'createFolder', [folder(targetId, 'Goodnotes CLI lab')], targetId, 'name', 'Goodnotes CLI lab'],
      ['create test folder', 'createFolder', [folder(folderId, settings.name)], folderId, 'name', settings.name],
      ['rename folder', 'renameFolder', [folderId, settings.newName], folderId, 'name', settings.newName],
      ['move folder', 'moveFolder', [folderId, targetId, ''], folderId, 'parentID', targetId],
      ['style folder', 'stylizeFolder', [folderId, 'orange', 'compass'], folderId, 'color', 'orange'],
      ['favourite folder', 'favouriteFolder', [folderId, true], folderId, 'favourited', true],
      ['trash folder', 'deleteFolder', [folderId], folderId, 'deleted', true],
      ['restore folder', 'recoverFolder', [folderId], folderId, 'deleted', false],
    ];
    for (const [label, method, args, id, field, expected] of folderSteps) {
      await api[method](...args);
      await verify(label, 'foldersByID', id, field, expected);
      operations.push(label);
    }
    await verify('folder symbol', 'foldersByID', folderId, 'symbol', 'compass');

    const document = {
      id: documentId, schemaVersion: api.getSchemaVersion(), documentType: 4,
      title: 'Goodnotes CLI test whiteboard', theme: 0, pattern: 1, folderId,
      languageCode: 'en_US', pageLabel: 'Board', rootFolderId: root,
    };
    const documentSteps: [string, string, unknown[], string, unknown][] = [
      ['create whiteboard', 'createDocument', [document], 'parentID', folderId],
      ['rename whiteboard', 'renameDocument', [documentId, 'Renamed test whiteboard'], 'name', 'Renamed test whiteboard'],
      ['move whiteboard', 'moveDocument', [documentId, targetId, ''], 'parentID', targetId],
      ['favourite whiteboard', 'favouriteDocument', [documentId, true], 'favourited', true],
      ['trash whiteboard', 'deleteDocument', [documentId], 'deleted', true],
      ['restore whiteboard', 'recoverDocument', [documentId], 'deleted', false],
    ];
    for (const [label, method, args, field, expected] of documentSteps) {
      await api[method](...args);
      await verify(label, 'documentsByID', documentId, field, expected);
      operations.push(label);
    }
  }

  function getResult<Result>(request: IDBRequest<Result>): Promise<Result> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  const database = await getResult(indexedDB.open('events'));
  let stored: Untyped[];
  try {
    stored = await getResult(database.transaction('sync-events-v2').objectStore('sync-events-v2').getAll());
  } finally {
    database.close();
  }
  const events = stored.map(event => ({
    eventId: event.eventId, stream: event.documentId, version: String(event.version),
    descriptorHex: Array.from(event.eventDescriptor as Uint8Array, byte => byte.toString(16).padStart(2, '0')).join(''),
  }));
  const folder = await item('foldersByID', folderId);
  const document = await item('documentsByID', documentId);
  const describe = (item: Untyped) => item && ({
    name: item.name.value, parent: item.parentID.value, favourite: item.favourited.value,
    deleted: item.deleted.value, color: item.color?.value, symbol: item.symbol?.value,
  });
  const state = { folder: describe(folder), document: describe(document) };
  let pdf;
  if (settings.reopen && document) {
    const shareLinkId = 'LOCAL_DOCUMENT_ALIAS';
    const documentToken = {
      userId: settings.userId, documentId, shareId: -1, shareLinkId,
      documentToken: { encoded: '', expiresAt: 0 },
    };
    if (await api.loadDocument({ documentToken, shareLinkId }) !== 'success') {
      throw new Error('Goodnotes could not load the reopened test whiteboard');
    }
    const { fileId, numberOfPages } = await api.exportDocumentToPDF(documentId, [], false, false, 'editable', 1);
    const { data } = await RootServiceLocator.instance.pendingOfflineExportingDocuments.read(fileId);
    const bytes = new Uint8Array(data);
    const base64 = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
    pdf = { base64, size: bytes.length, pages: numberOfPages };
  }
  return JSON.stringify({ operations, events, state, pdf });
}

export function testWebLibrary(directory: string, name: string, newName: string, chromium?: string) {
  mkdirSync(directory, { mode: 0o700 });
  const playwright = process.env.PLAYWRIGHT_CLI || 'playwright-cli';
  const session = `-s=goodnotes-lab-${randomUUID()}`;
  const profile = join(directory, 'profile');
  const config = join(directory, 'browser.json');
  const script = join(directory, 'exercise.js');
  const settings = {
    origin, bridgePath, name, newName, userId: randomUUID(),
    folderId: randomUUID().toUpperCase(), targetId: randomUUID().toUpperCase(),
    documentId: randomUUID().toUpperCase(),
  };
  writeFileSync(config, JSON.stringify({
    browser: {
      browserName: 'chromium',
      launchOptions: chromium ? { executablePath: chromium } : {},
    },
  }));
  const browser = (...args: string[]) => run(playwright, [session, ...args], { cwd: directory, timeout: 150000 }).toString();
  function exercise(reopen: boolean) {
    const parameters = JSON.stringify({ ...settings, reopen });
    writeFileSync(script, `async page => {
      const settings = ${parameters};
      await (${bootstrapWebLab})(page, settings);
      return await page.evaluate(${exerciseWebLab}, settings);
    }\n`);
    browser('open', 'about:blank', '--config', config, '--persistent', '--profile', profile);
    try {
      let output: string;
      try {
        output = browser('--json', 'run-code', '--filename', script);
      } catch (error) {
        const diagnostic = error.cause?.stdout?.toString().trim();
        if (diagnostic) throw new Error(`Goodnotes web lab failed. ${diagnostic}`, { cause: error });
        throw error;
      }
      const response = JSON.parse(output);
      // The CLI wraps a string result in JSON once more.
      return JSON.parse(JSON.parse(response.result));
    } finally {
      browser('close');
    }
  }
  const before = exercise(false);
  const after = exercise(true);
  if (before.events.length < before.operations.length || JSON.stringify(before.events) !== JSON.stringify(after.events)) {
    throw new Error('The Goodnotes web event store did not retain the expected records after reopening.');
  }
  const projectionReopened = JSON.stringify(before.state) === JSON.stringify(after.state);
  const pdfPath = join(directory, 'test-whiteboard.pdf');
  const pdfBytes = Buffer.from(after.pdf?.base64 ?? '', 'base64');
  if (after.pdf?.pages !== 1 || pdfBytes.length !== after.pdf.size || pdfBytes.toString('ascii', 0, 5) !== '%PDF-') {
    throw new Error('Goodnotes did not produce the expected one-page test PDF.');
  }
  writeFileSync(pdfPath, pdfBytes, { flag: 'wx' });
  writeFileSync(join(directory, 'events.json'), JSON.stringify(after.events, null, 2) + '\n');
  return {
    directory, folderId: settings.folderId, documentId: settings.documentId,
    operationsVerified: before.operations, eventRecordsReopened: after.events.length, projectionReopened,
    pdf: { path: pdfPath, pages: after.pdf.pages, size: pdfBytes.length },
  };
}
