import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { run } from './native.ts';

export function appInfo(app: string) {
  const contents = join(app, 'Contents');
  const plist = JSON.parse(run('/usr/bin/plutil', [
    '-convert', 'json', '-o', '-', join(contents, 'Info.plist'),
  ]) as unknown as string);
  const metadata = join(contents, 'Resources', 'Metadata.appintents', 'extract.actionsdata');
  const intents = existsSync(metadata) ? JSON.parse(readFileSync(metadata, 'utf8')) : null;
  return {
    app,
    bundleId: plist.CFBundleIdentifier,
    version: plist.CFBundleShortVersionString,
    build: plist.CFBundleVersion,
    urlSchemes: (plist.CFBundleURLTypes ?? []).flatMap((type: { CFBundleURLSchemes?: string[] }) => type.CFBundleURLSchemes ?? []),
    activityTypes: plist.NSUserActivityTypes ?? [],
    documentTypes: (plist.CFBundleDocumentTypes ?? []).map((type: Record<string, unknown>) => ({
      name: type.CFBundleTypeName,
      types: type.LSItemContentTypes,
      role: type.CFBundleTypeRole,
    })),
    intents,
  };
}

export function requestImport(app: string, input: string) {
  const file = resolve(input);
  if (!statSync(file).isFile() || !['.pdf', '.goodnotes', '.goodnotescollection'].includes(extname(file).toLowerCase())) {
    throw new Error('Enter the path to a PDF, Goodnotes document, or Goodnotes collection.');
  }
  run('/usr/bin/open', ['-a', app, file]);
  return { status: 'sent-to-macos', file, app, importVerified: false };
}
