import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compileStackPath, parseSimpleYAML, stack, writeExportedStackDir} from '../bin/stack.mjs';

test('compileStackPath resolves multi-file YAML directory with relative-path wiring', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cvm-stack-'));
  try {
    writeFileSync(join(dir, 'caveman.yaml'), [
      'name: support-stack',
      'description: Support automation topology',
      'environment: staging',
      'policies:',
      '  max_budget_usd: 25',
      '  max_event_hops: 3',
      '  fail_on_unmitigated_taint: true',
    ].join('\n'));

    mkdirSync(join(dir, 'drives'));
    writeFileSync(join(dir, 'drives/kb.yaml'), 'name: prod-kb\ndescription: Knowledge base\nretention_days: 90\n');

    mkdirSync(join(dir, 'rooms'));
    writeFileSync(join(dir, 'rooms/triage.yaml'), [
      'slug: triage',
      'name: Triage Room',
      'taint_policy: strict',
      'watchers:',
      '  - target_kind: deployment',
      '    target: ../deployments/fixer.yaml',
    ].join('\n'));

    mkdirSync(join(dir, 'pools'));
    writeFileSync(join(dir, 'pools/isolated.yaml'), [
      'name: isolated-workers',
      'network: none',
      'taint_isolation: isolated',
      'min_warm: 0',
      'max_size: 6',
      'warm_follow:',
      '  - room:../rooms/triage.yaml',
      '  - listener:../listeners/stripe.yaml',
    ].join('\n'));

    mkdirSync(join(dir, 'listeners'));
    writeFileSync(join(dir, 'listeners/stripe.yaml'), [
      'name: stripe-disputes',
      'source_kind: webhook',
      'filter_kind: expression',
      'target_kind: room_post',
      'target: ../rooms/triage.yaml',
      'budget_usd: 5',
      'ttl_seconds: 86400',
    ].join('\n'));

    mkdirSync(join(dir, 'deployments'));
    writeFileSync(join(dir, 'deployments/fixer.yaml'), [
      'name: dispute-fixer',
      'pool: ../pools/isolated.yaml',
      'tolerates: [untrusted:webhook]',
      'drives:',
      '  /kb:',
      '    drive: ../drives/kb.yaml',
      '    write: true',
      '    review: true',
    ].join('\n'));

    mkdirSync(join(dir, 'apps'));
    writeFileSync(join(dir, 'apps/review.yaml'), [
      'slug: dispute-review',
      'kind: drive_static',
      'drive: ../drives/kb.yaml',
      'entry_file: index.html',
    ].join('\n'));

    const {manifest} = compileStackPath(dir);
    assert.equal(manifest.schema, 'caveman.stack.v1');
    assert.equal(manifest.name, 'support-stack');
    assert.equal(manifest.environment, 'staging');
    assert.deepEqual(manifest.pools.isolated.warm_follow, ['room:triage', 'listener:stripe-disputes']);
    assert.equal(manifest.rooms.triage.watchers[0].target, 'dispute-fixer');
    assert.equal(manifest.listeners.stripe.target, 'triage');
    assert.equal(manifest.deployments.fixer.pool, 'isolated-workers');
    assert.equal(manifest.deployments.fixer.drives['/kb'].drive, 'prod-kb');
    assert.equal(manifest.deployments.fixer.drives['/kb'].review, true);
    assert.equal(manifest.apps.review.drive, 'prod-kb');

    // Round-trip via writeExportedStackDir -> compileStackPath preserves manifest identically.
    const exportDir = mkdtempSync(join(tmpdir(), 'cvm-stack-export-'));
    try {
      const saved = writeExportedStackDir(exportDir, manifest);
      assert.ok(saved.files.includes('caveman.json'));
      const {manifest: roundTripped} = compileStackPath(exportDir);
      assert.deepEqual(roundTripped, manifest);
    } finally {
      rmSync(exportDir, {recursive: true, force: true});
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('compileStackPath refuses dangling relative path references', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cvm-stack-bad-'));
  try {
    writeFileSync(join(dir, 'caveman.yaml'), 'name: broken\n');
    mkdirSync(join(dir, 'apps'));
    writeFileSync(join(dir, 'apps/ui.yaml'), 'slug: ui\nkind: drive_static\ndrive: ../drives/missing.yaml\n');
    assert.throws(() => compileStackPath(dir), /does not match any resource file/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('cvm stack plan/apply/lockfile/origin-guard round trip over HTTP', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      seen.push({method: req.method, url: req.url, payload});
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/v1/code/stacks/plan') {
        res.end(JSON.stringify({
          stack_name: payload.manifest.name,
          environment: 'production',
          base_activation_epoch: 0,
          active_revision: 0,
          manifest_digest: 'a'.repeat(64),
          plan_digest: 'b'.repeat(64),
          widening: false,
          blocked: false,
          changes: [{action: 'create', kind: 'drive', name: 'kb', ownership: 'managed'}],
          diagnostics: [],
        }));
        return;
      }
      if (req.url === '/api/v1/code/stacks/apply') {
        res.end(JSON.stringify({
          state: 'applied',
          stack: {id: '00000000-0000-0000-0000-000000000010', name: payload.manifest.name, environment: 'production', active_revision: 1, activation_epoch: 1},
          revision: {revision: 1, manifest_digest: 'a'.repeat(64)},
          plan: {blocked: false},
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({error: {code: 'cave_not_found', message: 'not found'}}));
    });
  });

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  const baseURL = `http://127.0.0.1:${addr.port}`;
  const dir = mkdtempSync(join(tmpdir(), 'cvm-stack-http-'));

  try {
    writeFileSync(join(dir, 'caveman.json'), JSON.stringify({
      schema: 'caveman.stack.v1',
      name: 'demo-stack',
      drives: {kb: {name: 'kb'}},
    }));

    const context = async () => ({baseURL, token: 'cave_test_token'});
    const planFile = join(dir, 'plan.json');

    const planCode = await stack(['plan', dir, '--out', planFile, '--format', 'json'], {context});
    assert.equal(planCode, 0);
    const savedPlan = JSON.parse(readFileSync(planFile, 'utf8'));
    assert.equal(savedPlan.plan_digest, 'b'.repeat(64));

    // Apply from dir writes caveman-lock.json.
    const applyCode = await stack(['apply', dir, '--format', 'json'], {context});
    assert.equal(applyCode, 0);
    const lock = JSON.parse(readFileSync(join(dir, 'caveman-lock.json'), 'utf8'));
    assert.equal(lock.activation_epoch, 1);
    assert.equal(lock.origin, baseURL);

    // Second apply automatically sends expected_activation_epoch: 1 from lockfile.
    const applyCode2 = await stack(['apply', dir, '--format', 'json'], {context});
    assert.equal(applyCode2, 0);
    assert.equal(seen.at(-1).payload.expected_activation_epoch, 1);

    // Apply against a different instance origin refuses without --force.
    const badCtx = async () => ({baseURL: 'http://127.0.0.1:9', token: 'cave_test_token'});
    const mismatchCode = await stack(['apply', dir, '--format', 'json'], {context: badCtx});
    assert.equal(mismatchCode, 4);
  } finally {
    rmSync(dir, {recursive: true, force: true});
    server.close();
  }
});

test('parseSimpleYAML handles same-indent lists, quoted #/colons, and rejects trailing garbage', () => {
  const parsed = parseSimpleYAML([
    'name: "demo # not a comment"',
    'count: 3',
    'flag: true',
    'items: [a, "b, c", d]',
    'warm_follow:',
    '- room:triage',
    '- "listener: webhook: prod #1"',
  ].join('\n'));
  assert.deepEqual(parsed, {
    name: 'demo # not a comment',
    count: 3,
    flag: true,
    items: ['a', 'b, c', 'd'],
    warm_follow: ['room:triage', 'listener: webhook: prod #1'],
  });

  // Unconsumed trailing lines after indentation drop must throw, not drop silently.
  assert.throws(() => parseSimpleYAML('  nested: 1\ntop: 2\n'), /unexpected YAML syntax or indentation/);
});

test('compileStackPath refuses symlink escape and wrong-kind relative refs, and resolves inline root refs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cvm-stack-sec-'));
  const outside = mkdtempSync(join(tmpdir(), 'cvm-stack-out-'));
  try {
    writeFileSync(join(outside, 'secret.yaml'), 'name: leaked\n');
    writeFileSync(join(dir, 'caveman.yaml'), [
      'name: inline-ref-stack',
      'apps:',
      '  web:',
      '    slug: web',
      '    kind: drive_static',
      '    drive: ./drives/kb.yaml',
    ].join('\n'));
    mkdirSync(join(dir, 'drives'));
    writeFileSync(join(dir, 'drives/kb.yaml'), 'name: prod-kb\n');
    mkdirSync(join(dir, 'rooms'));
    writeFileSync(join(dir, 'rooms/triage.yaml'), 'slug: triage\n');

    // Inline relative ref in caveman.yaml resolves cleanly!
    const {manifest} = compileStackPath(dir);
    assert.equal(manifest.apps.web.drive, 'prod-kb');

    // Wrong-kind relative ref (pointing drive field at a room file) must fail!
    writeFileSync(join(dir, 'caveman.yaml'), [
      'name: wrong-kind',
      'apps:',
      '  web:',
      '    slug: web',
      '    kind: drive_static',
      '    drive: ./rooms/triage.yaml',
    ].join('\n'));
    assert.throws(() => compileStackPath(dir), /points to a room .*, expected drive/);

    // A room listener's source must be a room file, not a drive file.
    writeFileSync(join(dir, 'caveman.yaml'), [
      'name: room-source',
      'listeners:',
      '  echo:',
      '    name: echo',
      '    source_kind: room',
      '    source_ref: ./drives/kb.yaml',
      '    target_kind: room_post',
      '    target: ./rooms/triage.yaml',
    ].join('\n'));
    assert.throws(() => compileStackPath(dir), /points to a drive .*, expected room/);
    writeFileSync(join(dir, 'caveman.yaml'), [
      'name: room-source',
      'listeners:',
      '  echo:',
      '    name: echo',
      '    source_kind: room',
      '    source_ref: ./rooms/triage.yaml',
      '    target_kind: room_post',
      '    target: ./rooms/triage.yaml',
    ].join('\n'));
    assert.equal(compileStackPath(dir).manifest.listeners.echo.source_ref, 'triage');

    // Symlink escaping rootDir must fail!
    writeFileSync(join(dir, 'caveman.yaml'), 'name: sym-check\n');
    symlinkSync(join(outside, 'secret.yaml'), join(dir, 'drives/escape.yaml'));
    assert.throws(() => compileStackPath(dir), /outside stack root/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
    rmSync(outside, {recursive: true, force: true});
  }
});

test('writeExportedStackDir refuses non-empty directory without --force', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cvm-stack-dirty-'));
  try {
    writeFileSync(join(dir, 'existing.txt'), 'keep me\n');
    assert.throws(() => writeExportedStackDir(dir, {schema: 'caveman.stack.v1', name: 'x'}), /not empty/);
    const res = writeExportedStackDir(dir, {schema: 'caveman.stack.v1', name: 'x'}, {force: true});
    assert.ok(res.files.includes('caveman.json'));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('cvm stack apply fails closed on corrupt lockfile, updates lock on saved plan apply, and preserves 409 diagnostics', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      seen.push({method: req.method, url: req.url, payload});
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/v1/code/stacks/plan') {
        res.end(JSON.stringify({
          stack_name: payload.manifest.name,
          environment: 'production',
          base_activation_epoch: 0,
          active_revision: 0,
          manifest_digest: 'c'.repeat(64),
          plan_digest: 'd'.repeat(64),
          widening: false,
          blocked: false,
          changes: [{action: 'create', kind: 'drive', name: 'kb', ownership: 'managed'}],
          diagnostics: [],
        }));
        return;
      }
      if (req.url === '/api/v1/code/stacks/apply') {
        if (payload.manifest.name === 'blocked-stack') {
          res.statusCode = 409;
          res.end(JSON.stringify({
            error: {
              code: 'cave_code_stack_blocked',
              message: 'Stack plan is blocked by taint-flow errors.',
              details: {
                plan: {
                  stack_name: 'blocked-stack',
                  environment: 'production',
                  blocked: true,
                  widening: false,
                  diagnostics: [{
                    severity: 'error',
                    code: 'stack_taint_pool_isolation',
                    message: 'Internet pool cannot run tainted workload.',
                    flow_path: ['listener:stripe', 'deployment:fixer'],
                    repair_hint: 'Use taint_isolation: isolated with network: none.',
                  }],
                },
              },
            },
          }));
          return;
        }
        res.end(JSON.stringify({
          state: 'applied',
          stack: {id: '00000000-0000-0000-0000-000000000020', name: payload.manifest.name, environment: 'production', active_revision: 1, activation_epoch: 1},
          revision: {revision: 1, manifest_digest: 'c'.repeat(64)},
          plan: {blocked: false},
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({error: {code: 'cave_not_found', message: 'not found'}}));
    });
  });

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const context = async () => ({baseURL, token: 'cave_test_token'});
  const dir = mkdtempSync(join(tmpdir(), 'cvm-stack-lock-'));
  try {
    writeFileSync(join(dir, 'caveman.json'), JSON.stringify({schema: 'caveman.stack.v1', name: 'plan-apply-demo', drives: {kb: {name: 'kb'}}}));
    const planFile = join(dir, 'saved-plan.json');
    assert.equal(await stack(['plan', dir, '--out', planFile, '--format', 'json'], {context}), 0);

    // Saved plan origin guard refuses mismatched instance without --force.
    const wrongOriginCtx = async () => ({baseURL: 'http://127.0.0.1:9', token: 'cave_test_token'});
    assert.equal(await stack(['apply', planFile, '--format', 'json'], {context: wrongOriginCtx}), 4);

    // Applying saved plan updates caveman-lock.json in stack_root!
    assert.equal(await stack(['apply', planFile, '--format', 'json'], {context}), 0);
    const lock = JSON.parse(readFileSync(join(dir, 'caveman-lock.json'), 'utf8'));
    assert.equal(lock.activation_epoch, 1);
    assert.equal(lock.origin, baseURL);

    // Corrupt lockfile fails closed (exit 4) instead of silently dropping fencing.
    writeFileSync(join(dir, 'caveman-lock.json'), '{not-valid-json');
    assert.equal(await stack(['apply', dir, '--format', 'json'], {context}), 4);

    // Blocked 409 apply returns non-zero AND does not lose structured plan diagnostics.
    const blockedDir = mkdtempSync(join(tmpdir(), 'cvm-stack-blocked-'));
    try {
      writeFileSync(join(blockedDir, 'caveman.json'), JSON.stringify({schema: 'caveman.stack.v1', name: 'blocked-stack'}));
      const chunks = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = chunk => { chunks.push(String(chunk)); return true; };
      let code;
      try {
        code = await stack(['apply', blockedDir, '--format', 'json'], {context});
      } finally {
        process.stdout.write = origWrite;
      }
      assert.notEqual(code, 0);
      const parsedOut = JSON.parse(chunks.join(''));
      assert.equal(parsedOut.error.code, 'cave_code_stack_blocked');
      assert.equal(parsedOut.error.details.plan.diagnostics[0].code, 'stack_taint_pool_isolation');
    } finally {
      rmSync(blockedDir, {recursive: true, force: true});
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
    server.close();
  }
});
