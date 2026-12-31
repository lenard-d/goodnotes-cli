import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import type { OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { atomicWrite, cachePDF, childPath, fileHash, relativePath } from './sync-files.ts';
import { saveSync } from './sync-store.ts';
import type { Binding, Profile, SyncResult, Validate } from './sync-types.ts';

export interface Connection { server: URL; username: string; password: string; destination: string; address?: string }
export type WebRequest = (url: URL, options: RequestInit) => Promise<Response>;

export function readConnection(path: string): Connection {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.mode & 0o077) throw new Error('Keep WebDAV credentials in an ordinary private file with mode 600.');
  const connection = JSON.parse(readFileSync(path, 'utf8'));
  const server = new URL(connection.server);
  if (server.protocol !== 'https:' || server.username || server.password || server.search || server.hash ||
      typeof connection.username !== 'string' || !connection.username || /[:\r\n]/u.test(connection.username) ||
      typeof connection.password !== 'string' || !connection.password) throw new Error('Use an HTTPS WebDAV server and a separate username and password.');
  if (connection.address !== undefined && (isIP(connection.address) !== 4 ||
      !/^100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./u.test(connection.address))) {
    throw new Error('The optional private address must be a Tailscale IPv4 address.');
  }
  if (!server.pathname.endsWith('/')) server.pathname += '/';
  relativePath(connection.destination);
  return { ...connection, server };
}

// Pin only this connection when macOS does not use the Tailnet DNS settings.
// TLS still verifies the hostname and certificate. Redirects are returned, never followed.
export function webdavRequest(connection: Connection): WebRequest {
  if (!connection.address) return fetch;
  return (url, options) => new Promise((resolve, reject) => {
    const request = httpsRequest(url, { method: options.method ?? 'GET', headers: options.headers as OutgoingHttpHeaders, agent: false,
      signal: options.signal!,
      // Answer asynchronously like real DNS. A synchronous answer lets a failed connect
      // (for example ENETUNREACH while Tailscale is down) escape as an unhandled socket error.
      lookup: (_host, settings, callback) => process.nextTick(() => settings.all ?
        callback(null, [{ address: connection.address!, family: 4 }]) : callback(null, connection.address!, 4)),
    }, response => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) value.forEach(entry => headers.append(name, entry));
        else if (value !== undefined) headers.set(name, value);
      }
      resolve(new Response([204, 205, 304].includes(response.statusCode!) ? null : Readable.toWeb(response) as ReadableStream, {
        status: response.statusCode, headers,
      }));
    });
    request.on('error', reject);
    request.end(options.body as string | undefined);
  });
}

export async function fetchPDFBackups(profile: Profile, connection: Connection, dependencies: { validate: Validate; request?: WebRequest }): Promise<SyncResult[]> {
  const { directory, state } = profile;
  const { validate, request = webdavRequest(connection) } = dependencies;
  const results: SyncResult[] = [];
  let metadataChanged = false;
  const bindings = state.bindings.filter(binding => ['active', 'new'].includes(binding.status));
  const transfer = async (binding: Binding) => {
    const encoded = [connection.destination, binding.backup].join('/').split('/').map(encodeURIComponent).join('/');
    const url = new URL(encoded, connection.server);
    const target = childPath(state.inbox, binding.backup);
    const remote = binding.remote;
    const conditional = remote && /^(?:W\/)?"[^"\r\n]*"$/u.test(remote.etag) &&
      fileHash(target) === remote.hash;
    let response: Response;
    try {
      response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { Authorization: 'Basic ' + Buffer.from(connection.username + ':' + connection.password).toString('base64'),
          'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache',
          ...(conditional && { 'If-None-Match': remote.etag }) } });
    } catch { results.push({ action: 'waiting-server', path: binding.path }); return; }
    if (response.status === 304 && conditional) {
      try {
        const bytes = readFileSync(target);
        const candidate = cachePDF(directory, bytes, validate);
        if (candidate.hash !== remote.hash) throw new Error('The local mirror changed during the request.');
        results.push({ action: 'downloaded', path: binding.path, sha256: candidate.hash, bytes: bytes.length, cached: true });
      } catch { results.push({ action: 'invalid-backup', path: binding.path }); }
      return;
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      results.push({ action: response.status === 404 ? 'waiting-backup' : 'webdav-error', path: binding.path, status: response.status });
      return;
    }
    try {
      const maximum = 256 * 1024 * 1024;
      const length = response.headers.get('content-length');
      if (length && (!/^\d+$/.test(length) || Number(length) > maximum)) throw new Error('The backup exceeds the 256 MiB transfer limit.');
      const chunks: Uint8Array[] = []; let size = 0;
      for await (const chunk of response.body!) {
        size += chunk.length;
        if (size > maximum) throw new Error('The backup exceeds the 256 MiB transfer limit.');
        chunks.push(chunk);
      }
      if (length && Number(length) !== size) throw new Error('The backup download is incomplete.');
      const bytes = Buffer.concat(chunks);
      const candidate = cachePDF(directory, bytes, validate);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      childPath(state.inbox, binding.backup);
      atomicWrite(target, bytes);
      const etag = response.headers.get('etag');
      if (etag && etag.length <= 1024 && /^(?:W\/)?"[^"\r\n]*"$/u.test(etag)) {
        const modified = Date.parse(response.headers.get('last-modified') ?? '');
        binding.remote = { etag, hash: candidate.hash, ...(modified > 0 && { modified }) };
      }
      else delete binding.remote;
      metadataChanged = true;
      results.push({ action: 'downloaded', path: binding.path, sha256: candidate.hash, bytes: size });
    } catch {
      // Do not expose a request, URL, header, or credential in a transport error.
      results.push({ action: 'invalid-backup', path: binding.path });
    }
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, bindings.length) }, async () => {
    while (next < bindings.length) await transfer(bindings[next++]);
  }));
  const order = new Map(bindings.map((binding, index) => [binding.path, index]));
  results.sort((left, right) => order.get(left.path!)! - order.get(right.path!)!);
  if (metadataChanged) saveSync(directory, state);
  return results;
}
