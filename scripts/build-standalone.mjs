#!/usr/bin/env node
// Builds what install.sh downloads: one archive per platform with cvm, the
// Node.js it runs on and the drive mount helper, and the SHA-256 list the
// installer checks them against.
//
//   node scripts/build-standalone.mjs [--target darwin-arm64]... [--out dist/standalone]
//
// An archive unpacks to cvm/: bin/cvm (the launcher), node, LICENSE-node and
// cli/ (the npm package's files, and install.sh for cvm upgrade).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

// The Node.js release every archive carries, by the digests nodejs.org lists in
// its SHASUMS256.txt. Update the version and all four together.
const NODE = '24.24.0';
const TARGETS = {
  'darwin-arm64': 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
  'darwin-x64': '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
  'linux-arm64': 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8',
  'linux-x64': 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937',
};

const LAUNCHER = `#!/bin/sh
# Starts cvm on the Node.js beside it, from wherever the link to this file is.
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case "$link" in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
root=$(cd "$(dirname "$self")/.." && pwd -P)
exec "$root/node" "$root/cli/bin/cvm.mjs" "$@"
`;

const root = resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: { target: { type: 'string', multiple: true }, out: { type: 'string', default: 'dist/standalone' } } });
const targets = values.target ?? Object.keys(TARGETS);
for (const target of targets) if (!Object.hasOwn(TARGETS, target)) throw new Error(`--target is one of ${Object.keys(TARGETS).join(', ')}, not ${target}`);
const out = resolve(root, values.out);
const cache = join(root, 'node_modules', '.cache', 'node');
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 64 << 20, ...options });

async function nodeArchive(target) {
  const name = `node-v${NODE}-${target}.tar.gz`, path = join(cache, name);
  if (!existsSync(path)) {
    const response = await fetch(`https://nodejs.org/dist/v${NODE}/${name}`);
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    mkdirSync(cache, { recursive: true });
    writeFileSync(path + '.part', Buffer.from(await response.arrayBuffer()));
    renameSync(path + '.part', path);
  }
  if (sha256(path) !== TARGETS[target]) { rmSync(path); throw new Error(`${name} does not have the digest pinned in this script`); }
  return path;
}

const work = mkdtempSync(join(tmpdir(), 'cvm-standalone-'));
try {
  mkdirSync(out, { recursive: true });
  // The package as npm would publish it: the same files, by the same list.
  run(process.execPath, [join(root, 'packages/cli/scripts/build.mjs')]);
  const [packed] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', work], { cwd: join(root, 'packages/cli') }));
  const sums = [];
  for (const target of targets) {
    const [os, arch] = target.split('-'), stage = join(work, target), cvm = join(stage, 'cvm'), cli = join(cvm, 'cli');
    mkdirSync(join(cvm, 'bin'), { recursive: true });
    mkdirSync(cli);
    run('tar', ['-xzf', join(work, packed.filename), '-C', cli, '--strip-components', '1']);
    copyFileSync(join(root, 'install.sh'), join(cli, 'install.sh'));
    const node = `node-v${NODE}-${target}`;
    run('tar', ['-xzf', await nodeArchive(target), '-C', stage, `${node}/bin/node`, `${node}/LICENSE`]);
    renameSync(join(stage, node, 'bin/node'), join(cvm, 'node'));
    renameSync(join(stage, node, 'LICENSE'), join(cvm, 'LICENSE-node'));
    run('go', ['build', '-trimpath', '-ldflags', '-s -w', '-o', join(cli, 'dist/caveman-drive-mount'), './cmd/caveman-drive-mount'], {
      cwd: join(root, 'drive-mount'),
      env: { ...process.env, CGO_ENABLED: '0', GOOS: os, GOARCH: arch === 'x64' ? 'amd64' : arch },
    });
    writeFileSync(join(cvm, 'bin/cvm'), LAUNCHER);
    for (const file of ['bin/cvm', 'node', 'cli/install.sh', 'cli/dist/caveman-drive-mount']) chmodSync(join(cvm, file), 0o755);
    const archive = `cvm-${target}.tar.gz`;
    // No macOS extended attributes: Linux tar warns about each one.
    run('tar', ['--no-xattrs', '-czf', join(out, archive), '-C', stage, 'cvm'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    sums.push(`${sha256(join(out, archive))}  ${archive}`);
    console.log(`${archive}  cvm ${packed.version}, Node.js ${NODE}`);
  }
  writeFileSync(join(out, 'cvm-SHA256SUMS'), sums.join('\n') + '\n');
} finally {
  rmSync(work, { recursive: true, force: true });
}
