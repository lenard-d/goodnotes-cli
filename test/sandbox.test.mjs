import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../lib/native.mjs';

test('native policy blocks outside writes, app writes, and network access', { skip: process.platform !== 'darwin' }, context => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goodnotes-sandbox-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const runtime = join(directory, 'runtime');
  const fixture = join(runtime, 'fixture');
  const job = join(runtime, 'job');
  mkdirSync(fixture, { recursive: true }); mkdirSync(job);
  const outside = join(directory, 'outside');
  const appFile = join(runtime, 'app-file');
  writeFileSync(outside, 'private'); writeFileSync(appFile, 'read-only');
  const source = join(runtime, 'probe.c');
  writeFileSync(source, `
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/socket.h>
#include <unistd.h>
int main(int argc, char **argv) {
    if (argc != 5) return 64;
    // macOS 27 frameworks need broad reads, so the policy only blocks writes outside the lab.
    errno = 0;
    int fd = open(argv[1], O_WRONLY);
    if (fd >= 0 || errno != EPERM) return 2;
    errno = 0;
    fd = open(argv[2], O_WRONLY);
    if (fd >= 0 || errno != EPERM) return 3;
    fd = open(argv[2], O_RDONLY);
    if (fd < 0) return 4;
    close(fd);
    for (int index = 3; index < 5; index++) {
        fd = open(argv[index], O_WRONLY | O_CREAT | O_EXCL, 0600);
        if (fd < 0) return 5;
        close(fd);
    }
    int connection = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in address = { .sin_family = AF_INET, .sin_port = htons(9) };
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    errno = 0;
    int connected = connect(connection, (struct sockaddr *)&address, sizeof(address));
    if (connected != -1 || errno != EPERM) return 6;
    close(connection);
    puts("outside-write=blocked app-write=blocked network=blocked fixture-write=allowed job-write=allowed");
    return 0;
}
`);
  const binary = join(runtime, 'probe');
  run('/usr/bin/xcrun', ['clang', '-Wall', '-Wextra', '-Werror', source, '-o', binary]);
  const policy = fileURLToPath(new URL('../lib/lab-replay.sb', import.meta.url));
  const temp = join(directory, 'temp'), cache = join(directory, 'cache');
  mkdirSync(temp); mkdirSync(cache);
  const output = run('/usr/bin/sandbox-exec', ['-D', `RUNTIME=${runtime}`, '-D', `FIXTURE=${fixture}`, '-D', `JOB=${job}`,
    '-D', `TEMP=${temp}`, '-D', `CACHE=${cache}`, '-f', policy, binary, outside, appFile, join(fixture, 'new-file'), join(job, 'new-file')]);
  assert.match(output.toString(), /network=blocked fixture-write=allowed job-write=allowed/);
});
