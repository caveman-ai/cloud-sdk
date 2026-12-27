import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import test from 'node:test';

const CVM = new URL('../bin/cvm.mjs', import.meta.url).pathname;

function startStub() {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: raw ? JSON.parse(raw) : undefined,
      });
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true, path: req.url}));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const {port} = server.address();
    resolve({server, baseURL: `http://127.0.0.1:${port}`, seen});
  }));
}

function runCVM(args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CVM, ...args], {
      env: {...process.env, ...env},
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', status => resolve({status, stdout, stderr}));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

test('cvm end-users covers full B2B2B lifecycle and keeps credential values out of argv', async () => {
  const {server, baseURL, seen} = await startStub();
  const dir = mkdtempSync(join(tmpdir(), 'cvm-eu-'));
  const secretFile = join(dir, 'gh.token');
  writeFileSync(secretFile, 'ghp_example_secret_123\n', {mode: 0o600});
  const env = {CAVE_API_URL: baseURL, CAVE_TOKEN: 'cave_live_cli_test', CAVEMAN_HOME: dir};

  try {
    const help = await runCVM(['end-users', '--help'], env);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /cvm end-users suspend/);

    for (const args of [
      ['end-users', 'list', '--tenant', 'acme', '--limit', '10'],
      ['end-users', 'quota', 'user_1', '--set', '--max-sandboxes', '5', '--max-awake', '2', '--budget-usd', '25.5', '--packages', 'standard,browser', '--tenant', 'acme'],
      ['end-users', 'quota', 'user_1'],
      ['end-users', 'usage', 'user_1', '--from', '2026-12-01', '--to', '2026-12-31'],
      ['end-users', 'token', 'mint', 'user_1', '--scopes', 'sandbox:read,sandbox:exec', '--ttl', '1800'],
      ['end-users', 'token', 'list', 'user_1'],
      ['end-users', 'token', 'revoke', 'user_1', 'tok_1'],
      ['end-users', 'sandboxes', 'user_1', '--charges'],
      ['end-users', 'suspend', 'user_1', '--reason', 'billing_hold'],
      ['end-users', 'unsuspend', 'user_1'],
      ['end-users', 'credentials', 'add', 'user_1', 'GITHUB_TOKEN', '--host', 'api.github.com', '--value-file', secretFile],
      ['end-users', 'credentials', 'list', 'user_1'],
      ['end-users', 'credentials', 'delete', 'user_1', 'cred_1'],
    ]) {
      const res = await runCVM(args, env);
      assert.equal(res.status, 0, `${args.join(' ')} failed: ${res.stdout} ${res.stderr}`);
    }

    assert.deepEqual(
      seen.map(s => `${s.method} ${s.url}`),
      [
        'GET /api/v1/code/end-users?tenant_id=acme&limit=10',
        'PUT /api/v1/code/end-users/user_1/quota',
        'GET /api/v1/code/end-users/user_1/quota',
        'GET /api/v1/code/end-users/user_1/usage?from=2026-12-01&to=2026-12-31',
        'POST /api/v1/code/end-users/user_1/tokens',
        'GET /api/v1/code/end-users/user_1/tokens',
        'DELETE /api/v1/code/end-users/user_1/tokens/tok_1',
        'GET /api/v1/code/end-users/user_1/sandboxes?charges=true',
        'POST /api/v1/code/end-users/user_1/suspend',
        'POST /api/v1/code/end-users/user_1/unsuspend',
        'POST /api/v1/code/end-users/user_1/credentials',
        'GET /api/v1/code/end-users/user_1/credentials',
        'DELETE /api/v1/code/end-users/user_1/credentials/cred_1',
      ],
    );
    assert.equal(seen[1].body.monthly_budget_micros, 25_500_000);
    assert.deepEqual(seen[1].body.allowed_packages, ['standard', 'browser']);
    assert.equal(seen[8].body.sleep_sandboxes, true);
    assert.equal(seen[10].body.value, 'ghp_example_secret_123');
    assert.deepEqual(seen[10].body.allowed_hosts, ['api.github.com']);
  } finally {
    server.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
