#!/usr/bin/env node
// Installs the archive build-standalone.mjs made with install.sh, over HTTP,
// into an empty home, and runs it with no Node.js on the PATH.
//
//   node scripts/check-standalone.mjs --target linux-x64 [--out dist/standalone]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: { target: { type: 'string' }, out: { type: 'string', default: 'dist/standalone' } } });
assert.equal(values.target, `${process.platform}-${process.arch}`, 'an archive is checked on its own platform');
const { version } = JSON.parse(readFileSync(join(root, 'packages/cli/package.json'), 'utf8'));
const server = createServer((req, res) => {
  const path = join(root, values.out, basename(req.url));
  if (!req.url.startsWith('/latest/download/') || !existsSync(path)) { res.writeHead(404).end(); return; }
  createReadStream(path).pipe(res);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const home = mkdtempSync(join(tmpdir(), 'cvm-check-'));
const env = { HOME: home, SHELL: '/bin/bash', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CVM_RELEASES_URL: `http://127.0.0.1:${server.address().port}`, CAVE_NO_BROWSER: '1', CAVE_NO_KEYCHAIN: '1' };
const run = (command, args) => new Promise((done) => execFile(command, args, { env }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr })));
try {
  const cvm = join(home, '.local/bin/cvm');
  const installed = await run('/bin/sh', [join(root, 'install.sh')]);
  assert.equal(installed.code, 0, installed.stdout + installed.stderr);
  assert.equal(installed.stderr, '', 'the install is quiet');
  assert.equal((await run(cvm, ['--version'])).stdout, `${version}\n`);
  assert.ok(JSON.parse((await run(cvm, ['tools', 'list', '--format', 'json'])).stdout), 'the client loads');
  assert.equal((await run(cvm, ['whoami'])).code, 3, 'signed out is exit 3');
  assert.match((await run(join(home, '.caveman/cvm/cli/dist/caveman-drive-mount'), ['--help'])).stderr, /-drive/);
  const upgraded = await run(cvm, ['upgrade']);
  assert.equal(upgraded.code, 0, upgraded.stderr);
  assert.match(upgraded.stdout, new RegExp(`cvm ${version.replaceAll('.', '\\.')} is the newest`));
  assert.equal((await run('/bin/sh', [join(root, 'install.sh'), '--uninstall'])).code, 0);
  assert.ok(!existsSync(cvm) && !existsSync(join(home, '.caveman/cvm')));
  console.log(`cvm ${version} for ${values.target}: installs, runs, upgrades and uninstalls`);
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true });
}
