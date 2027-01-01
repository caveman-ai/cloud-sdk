import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const cvmBin = resolve(import.meta.dirname, '..', 'bin', 'cvm.mjs');

// A scratch HOME: cvm refreshes the skills it installed in the real one.
function runCvm(args, env = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cvm-home-'));
  const base = {...process.env};
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'CAVEMAN_CODE_HOME', 'CAVE_TOKEN', 'CAVE_API_URL']) delete base[key];
  return spawnSync(process.execPath, [cvmBin, ...args], {
    encoding: 'utf8',
    env: {...base, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), CAVEMAN_HOME: join(home, '.caveman'), CAVE_NO_KEYCHAIN: '1', ...env},
  });
}

function runCvmAsync(args, env = {}) {
  const home = env.HOME || mkdtempSync(join(tmpdir(), 'cvm-home-async-'));
  const base = {...process.env};
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'CAVEMAN_CODE_HOME', 'CAVE_TOKEN', 'CAVE_API_URL']) delete base[key];
  return new Promise((resolveDone, reject) => {
    const child = spawn(process.execPath, [cvmBin, ...args], {
      env: {...base, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), CAVEMAN_HOME: join(home, '.caveman'), CAVE_NO_KEYCHAIN: '1', ...env},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', status => resolveDone({status, stdout, stderr}));
  });
}

test('cvm skills list shows all standalone 30-second primitive skills', () => {
  const res = runCvm(['skills', 'list']);
  assert.equal(res.status, 0, res.stderr);
  for (const id of [
    'caveman-sandbox',
    'caveman-drive',
    'caveman-rooms',
    'caveman-deploy',
    'caveman-apps',
    'caveman-listeners',
    'caveman-workflows',
    'caveman-stacks',
  ]) {
    assert.match(res.stdout, new RegExp(id));
  }
});

test('cvm skills add installs a standalone skill into an isolated target directory', () => {
  const home = mkdtempSync(join(tmpdir(), 'cvm-skills-test-'));
  const res = runCvm(['skills', 'add', 'rooms', '--dir', join(home, 'skills')]);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(existsSync(join(home, 'skills', 'caveman-rooms', 'SKILL.md')));
  assert.ok(existsSync(join(home, 'skills', 'caveman-rooms', '.cvm-version')), 'marked as cvm\'s');
});

test('cvm room, apps, listeners, workflows, pools help menus succeed without auth', () => {
  for (const sub of ['room', 'apps', 'listeners', 'workflows', 'pools']) {
    const res = runCvm([sub, '--help']);
    assert.equal(res.status, 0, `${sub} --help failed: ${res.stderr}`);
    assert.ok(res.stdout.trim().length > 0);
  }
  for (const args of [
    ['key', 'quick', '--help'],
    ['apps', 'create', '--help'],
    ['apps', 'update', '--help'],
    ['apps', 'permissions', '--help'],
    ['apps', 'approve', '--help'],
    ['apps', 'revoke', '--help'],
    ['apps', 'launch', '--help'],
    ['listeners', 'create', '--help'],
    ['workflows', 'create', '--help'],
    ['pools', 'create', '--help'],
    ['room', 'post', '--help'],
    ['room', 'wait', '--help'],
  ]) {
    const res = runCvm(args);
    assert.equal(res.status, 0, `${args.join(' ')} failed: ${res.stderr}`);
    assert.match(res.stdout, /Usage:/);
  }
});

test('cvm workflows falls through to control-plane operations for non-code verbs and defaults create runtime to declarative', async t => {
  // Control-plane workflows.* verbs must NOT be shadowed by platform2027 workflowsCmd.
  for (const op of ['list_agents', 'create_agent', 'get_agent', 'update_agent', 'update', 'list_fingerprints']) {
    const res = runCvm(['workflows', op, '--help']);
    assert.equal(res.status, 0, `cvm workflows ${op} --help failed: ${res.stdout}${res.stderr}`);
    assert.doesNotMatch(res.stdout, /Usage: cvm workflows list\|create\|run\|get/);
    assert.match(res.stdout, new RegExp(`workflows\\.${op}`));
  }

  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      seen.push({method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined});
      res.writeHead(201, {'content-type': 'application/json'});
      res.end(JSON.stringify({id: 'wf-1', name: 'invoice-close', runtime: 'declarative', version: 1}));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const tmpDir = mkdtempSync(join(tmpdir(), 'cvm-wf-'));
  const manifestPath = join(tmpDir, 'manifest.json');
  const codePath = join(tmpDir, 'entry.ts');
  const PROJECT = '22222222-2222-4222-8222-222222222222';
  const manifestObj = {steps: [{key: 's1', kind: 'set', effect: 'read', output: {ok: true}}]};
  writeFileSync(manifestPath, JSON.stringify(manifestObj));
  writeFileSync(codePath, 'export default async function() { return {ok: true}; }\n');

  // Declarative workflow with --manifest and --project auto-populates entry_code and sends project_id.
  const rDecl = await runCvmAsync(['workflows', 'create', 'invoice-close', '--project', PROJECT, '--manifest', `@${manifestPath}`], {
    CAVE_API_URL: baseURL,
    CAVE_TOKEN: 'cave_live_test_wf',
  });
  assert.equal(rDecl.status, 0, rDecl.stdout + rDecl.stderr);
  assert.equal(seen[0].url, '/api/v1/code/workflows');
  assert.equal(seen[0].body.runtime, 'declarative');
  assert.equal(seen[0].body.project_id, PROJECT);
  assert.deepEqual(seen[0].body.manifest, manifestObj);
  assert.deepEqual(JSON.parse(seen[0].body.entry_code), manifestObj);

  // Explicit --entry-code overrides manifest serialization and ctx.projectId (CAVE_PROJECT_ID) is forwarded.
  const r1 = await runCvmAsync(['workflows', 'create', 'invoice-close', '--manifest', `@${manifestPath}`, '--entry-code', codePath], {
    CAVE_API_URL: baseURL,
    CAVE_TOKEN: 'cave_live_test_wf',
    CAVE_PROJECT_ID: PROJECT,
  });
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.equal(seen[1].body.project_id, PROJECT);
  assert.match(seen[1].body.entry_code, /export default async function/);

  const badRT = await runCvmAsync(['workflows', 'create', 'bad', '--runtime', 'ruby'], {
    CAVE_API_URL: baseURL,
    CAVE_TOKEN: 'cave_live_test_wf',
  });
  assert.equal(badRT.status, 2);
  assert.equal(JSON.parse(badRT.stdout).error.code, 'cave_usage');

  const badProj = await runCvmAsync(['workflows', 'create', 'bad', '--project', 'not-a-uuid'], {
    CAVE_API_URL: baseURL,
    CAVE_TOKEN: 'cave_live_test_wf',
  });
  assert.equal(badProj.status, 2);
  assert.equal(JSON.parse(badProj.stdout).error.code, 'cave_usage');
});

test('cvm key quick accepts --project UUID, validates --days, and cvm sandbox surfaces 403 bootstrap errors', async t => {
  const PROJECT = '11111111-1111-4111-8111-111111111111';
  const seen = [];
  let personalKeyStatus = 201;
  let personalKeyBody = {
    service_account: {id: 'sa_1', project_id: PROJECT},
    key: {id: 'key_1', key_prefix: 'cave_live_', full_key: 'cave_live_quick_secret'},
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      seen.push({method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined});
      if (req.method === 'GET' && req.url === '/api/v1/status/sandboxes') {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({state: 'ok', checked_at: '2026-12-03T00:00:00Z', probes: []}));
        return;
      }
      res.writeHead(personalKeyStatus, {'content-type': 'application/json'});
      res.end(JSON.stringify(personalKeyBody));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const baseURL = `http://127.0.0.1:${server.address().port}`;

  const r1 = await runCvmAsync(['key', 'quick', '--project', PROJECT, '--days', '14'], {
    CAVE_API_URL: baseURL,
    CAVE_TOKEN: 'human_session_token',
  });
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.equal(seen[0].body.project_id, PROJECT);
  assert.equal(seen[0].body.expires_in_days, 14);

  // When signed in via `cvm login` (no CAVE_TOKEN), a 403 on personal-key must NOT be swallowed into a `cvm key quick` loop.
  personalKeyStatus = 403;
  personalKeyBody = {error: {code: 'cave_forbidden', message: 'org:update permission required.'}};
  const home = mkdtempSync(join(tmpdir(), 'cvm-sbx-403-'));
  mkdirSync(join(home, '.caveman'), {recursive: true});
  writeFileSync(join(home, '.caveman', 'cloud.json'), JSON.stringify({baseURL, tokenStore: 'file'}));
  writeFileSync(join(home, '.caveman', 'credentials'), JSON.stringify({access_token: 'device_jwt_token'}), {mode: 0o600});

  const r403 = await runCvmAsync(['sandbox', 'list', '--format', 'json'], {HOME: home});
  assert.equal(r403.status, 3, r403.stdout + r403.stderr);
  const err403 = JSON.parse(r403.stdout).error;
  assert.equal(err403.code, 'cave_forbidden');
  assert.match(err403.message, /org:update/);
  assert.doesNotMatch(err403.message, /Run `cvm key quick`/);

  // Public `cvm sandbox status` must NOT attempt personal-key bootstrap or abort on 403.
  const callsBeforeStatus = seen.length;
  const rStatus = await runCvmAsync(['sandbox', 'status', '--format', 'json'], {HOME: home});
  assert.equal(rStatus.status, 0, rStatus.stdout + rStatus.stderr);
  assert.equal(JSON.parse(rStatus.stdout).state, 'ok');
  assert.deepEqual(seen.slice(callsBeforeStatus).map(s => s.url), ['/api/v1/status/sandboxes']);
});

test('cvm signup persists key_id and surfaces gateway_key cleanly in json and table formats', async t => {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      res.writeHead(201, {'content-type': 'application/json'});
      res.end(JSON.stringify({
        organization_id: 'org_1',
        project_id: 'proj_1',
        service_account_id: 'sa_1',
        key_id: 'key_uuid_1',
        api_key: 'cave_live_signup_secret',
        gateway_key: 'cave_gw_secret_once',
        status: 'pending_verification',
      }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const home = mkdtempSync(join(tmpdir(), 'cvm-signup-keyid-'));

  const res = await runCvmAsync(['signup', '--accept-terms', '--instance', baseURL, '--format', 'table'], {HOME: home});
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /key_id\s+key_uuid_1/);
  assert.match(res.stdout, /gateway_key\s+cave_gw_secret_once/);
  const saved = JSON.parse(readFileSync(join(home, '.caveman', 'code-key'), 'utf8'));
  assert.equal(saved.key_id, 'key_uuid_1');
  assert.equal(saved.service_account_id, 'sa_1');
});

test('platform2027 and room reject unknown flags, bad JSON, bad format, and invalid numbers with cave_usage exit code 2', () => {
  const badCases = [
    ['key', 'quick', '--bogus'],
    ['key', 'quick', '--days', 'abc'],
    ['key', 'quick', '--days', '0'],
    ['key', 'quick', '--project', 'not-a-uuid'],
    ['run-box', '--timeout', 'abc', '--', 'echo', 'hi'],
    ['apps', 'create', 'my-app', '--port', '99999'],
    ['apps', 'create', 'my-app', '--pinned-seq', '0'],
    ['apps', 'create', 'my-app', '--binding', 'badbinding'],
    ['apps', 'approve', 'my-app'],
    ['apps', 'token', 'my-app', '--ttl', 'NaN'],
    ['apps', 'list', '--format', 'xml'],
    ['listeners', 'create', 'l1', '--target-kind', 'workflow', '--target', 'w1', '--filter', '{bad'],
    ['listeners', 'create', 'l1', '--target-kind', 'workflow', '--target', 'w1', '--ttl', '-5'],
    ['listeners', 'ingest', 'l1', '{bad'],
    ['workflows', 'run', 'wf1', '--input', '{bad'],
    ['workflows', 'create', 'wf1', '--manifest', '{bad'],
    ['pools', 'create', 'p1', '--min-warm', '-1'],
    ['pools', 'create', 'p1', '--max-size', '0'],
    ['pools', 'create', 'p1', '--min-warm', '10', '--max-size', '5'],
    ['room', 'create', 'r1', '--unknown-flag'],
    ['room', 'post', 'r1', 't1', 'hello', '--data', '{bad'],
    ['room', 'threads', 'r1', '--limit', 'nope'],
    ['room', 'wait', 'r1', 't1', '--timeout', '0'],
    ['room', 'claim', 'r1', 't1', '--ttl', 'abc'],
    ['room', 'list', '--format', 'yaml'],
  ];
  for (const args of badCases) {
    const res = runCvm(args);
    assert.equal(res.status, 2, `expected exit 2 for ${args.join(' ')}, got ${res.status}: ${res.stdout}${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.error.code, 'cave_usage', `expected cave_usage for ${args.join(' ')}, got ${res.stdout}`);
  }
});

test('cvm apps create --binding, update, permissions, approve, revoke, launch hit expected endpoints', async t => {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      seen.push({method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined});
      if (req.method === 'GET' && req.url === '/api/v1/code/apps/cf-dash/permissions') {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({app_id: 'app-1', slug: 'cf-dash', revision_id: 'rev-1', visibility: 'org', needs_approval: true, review_digest: 'sha256-cli', bindings: []}));
        return;
      }
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true, slug: 'cf-dash', removed: 1}));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const env = {CAVE_API_URL: baseURL, CAVE_TOKEN: 'cave_live_test_apps'};

  const rCreate = await runCvmAsync(['apps', 'create', 'cf-dash', '--drive', 'dash', '--binding', 'zones=cloudflare:list_zones'], env);
  assert.equal(rCreate.status, 0, rCreate.stdout + rCreate.stderr);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, '/api/v1/code/apps');
  assert.deepEqual(seen[0].body.manifest.scopes, ['drive:read', 'connector:read']);
  assert.deepEqual(seen[0].body.manifest.connectors.zones, {connector: 'cloudflare', tool: 'list_zones'});

  const rUpdate = await runCvmAsync(['apps', 'update', 'cf-dash', '--pin-latest'], env);
  assert.equal(rUpdate.status, 0, rUpdate.stdout + rUpdate.stderr);
  assert.equal(seen[1].method, 'PATCH');
  assert.equal(seen[1].url, '/api/v1/code/apps/cf-dash');
  assert.equal(seen[1].body.pin_latest_drive, true);

  const rPerms = await runCvmAsync(['apps', 'permissions', 'cf-dash', '--format', 'table'], env);
  assert.equal(rPerms.status, 0, rPerms.stdout + rPerms.stderr);
  assert.match(rPerms.stdout, /cvm apps approve cf-dash --digest sha256-cli/);

  const rApprove = await runCvmAsync(['apps', 'approve', 'cf-dash', '--digest', 'sha256-cli', '--binding', 'zones'], env);
  assert.equal(rApprove.status, 0, rApprove.stdout + rApprove.stderr);
  assert.equal(seen[3].method, 'POST');
  assert.equal(seen[3].url, '/api/v1/code/apps/cf-dash/grants');
  assert.deepEqual(seen[3].body, {review_digest: 'sha256-cli', bindings: ['zones']});

  const rRevoke = await runCvmAsync(['apps', 'revoke', 'cf-dash', '--connector', 'cloudflare'], env);
  assert.equal(rRevoke.status, 0, rRevoke.stdout + rRevoke.stderr);
  assert.equal(seen[4].url, '/api/v1/code/apps/cf-dash/grants/revoke');
  assert.deepEqual(seen[4].body, {connector: 'cloudflare'});

  const rLaunch = await runCvmAsync(['apps', 'launch', 'cf-dash'], env);
  assert.equal(rLaunch.status, 0, rLaunch.stdout + rLaunch.stderr);
  assert.equal(seen[5].method, 'POST');
  assert.equal(seen[5].url, '/api/v1/code/apps/cf-dash/launch');
});
