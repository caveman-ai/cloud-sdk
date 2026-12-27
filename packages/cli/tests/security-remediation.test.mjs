import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile, spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createAgentDevHandler} from '../bin/agent-dev.mjs';
import {parseWinCmdShim, resolveWinExec} from '../bin/agents.mjs';
import {
  bootstrapPersonalKey,
  deleteCachedPersonalKey,
  readBoundedResponseText,
  readCachedPersonalKey,
  readCachedPersonalKeyRecord,
  validateBaseURL,
} from '../bin/platform2027.mjs';

const cvmBin = resolve(import.meta.dirname, '..', 'bin', 'cvm.mjs');

function runCvm(args, env = {}, homeDir = null) {
  const home = homeDir ?? mkdtempSync(join(tmpdir(), 'cvm-sec-home-'));
  const base = {...process.env};
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'CAVEMAN_CODE_HOME', 'CAVE_TOKEN', 'CAVE_API_URL']) delete base[key];
  return spawnSync(process.execPath, [cvmBin, ...args], {
    encoding: 'utf8',
    env: {
      ...base,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      CAVEMAN_HOME: join(home, '.caveman'),
      CAVE_NO_KEYCHAIN: '1',
      ...env,
    },
  });
}

test('security: agent-dev enforces Bearer auth, Host/Origin checks, JSON Content-Type, and body cap', async (t) => {
  const token = 'a'.repeat(64);
  const current = {name: 'demo<script>', digest: '0'.repeat(64), count: 1, manifest: {skills: [], tools: []}};
  let port = 0;
  const server = createServer(createAgentDevHandler({
    getCurrent: () => current,
    getDrives: () => ({}),
    rootDir: tmpdir(),
    authToken: token,
    getPort: () => port,
    maxBodyBytes: 256,
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  t.after(() => server.close());
  const base = `http://127.0.0.1:${port}`;

  // 1. Missing Bearer token -> 401
  const noAuth = await fetch(`${base}/api/manifest`);
  assert.equal(noAuth.status, 401);

  // 2. Wrong Bearer token -> 401
  const badAuth = await fetch(`${base}/api/manifest`, {headers: {authorization: `Bearer ${'b'.repeat(64)}`}});
  assert.equal(badAuth.status, 401);

  // 3. Cross-origin Origin header -> 403
  const badOrigin = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      origin: 'https://evil.example',
      'content-type': 'application/json',
    },
    body: JSON.stringify({message: 'hi'}),
  });
  assert.equal(badOrigin.status, 403);

  // 4. DNS rebinding Host header -> 403 (using raw HTTP request)
  const {request: httpReq} = await import('node:http');
  const rebindStatus = await new Promise((resolveStatus, reject) => {
    const req = httpReq({
      hostname: '127.0.0.1',
      port,
      path: '/api/manifest',
      method: 'GET',
      headers: {host: `evil.rebind:${port}`, authorization: `Bearer ${token}`},
    }, (res) => {
      res.resume();
      resolveStatus(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(rebindStatus, 403);

  // 5. text/plain CSRF content-type -> 415
  const textPlain = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`, 'content-type': 'text/plain'},
    body: JSON.stringify({message: 'csrf'}),
  });
  assert.equal(textPlain.status, 415);

  // 6. Oversized body (> maxBodyBytes) -> 413
  const big = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
    body: JSON.stringify({message: 'x'.repeat(500)}),
  });
  assert.equal(big.status, 413);

  // 7. Legitimate authenticated JSON request succeeds & HTML escapes agent name
  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(!html.includes('<script>demo'), 'must escape agent name');
  assert.ok(html.includes('demo&lt;script&gt;'));

  const okChat = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      origin: `http://127.0.0.1:${port}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({message: 'hello'}),
  });
  assert.equal(okChat.status, 200);
  const data = await okChat.json();
  assert.match(data.reply, /Received: "hello"/);

  // The page keeps the launch link's token for its tab: a reload (no #token) still signs requests,
  // the token leaves the address bar, and a stale token shows how to recover instead of failing silently.
  const {runInNewContext} = await import('node:vm');
  const pageScript = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'));
  const storage = new Map();
  const load = async (hash, answer) => {
    const sent = [], replaced = [], elements = {};
    const element = (id) => (elements[id] ??= {textContent: '', appendChild() {}, scrollTop: 0, scrollHeight: 0, value: ''});
    runInNewContext(pageScript, {
      location: {hash, pathname: '/', search: ''},
      history: {replaceState: (...args) => replaced.push(args)},
      sessionStorage: {getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v))},
      document: {getElementById: element, createElement: () => ({})},
      fetch: async (url, init) => { sent.push({url, headers: init?.headers ?? {}}); return {status: answer, ok: answer === 200, json: async () => ({agent: 'demo', sha256: '0'.repeat(64), file_count: 1, manifest: {}, drives: {}})}; },
      setInterval: () => 0,
      URLSearchParams,
    });
    await new Promise((r) => setImmediate(r));
    return {sent, replaced, status: element('status').textContent};
  };
  const first = await load(`#token=${token}`, 200);
  assert.equal(first.sent[0].url, '/api/manifest');
  assert.equal(first.sent[0].headers.authorization, `Bearer ${token}`);
  assert.equal(first.replaced.length, 1, 'the token leaves the address bar');
  const reload = await load('', 200);
  assert.equal(reload.sent[0].headers.authorization, `Bearer ${token}`, 'a reload keeps signing requests');
  const stale = await load('', 401);
  assert.match(stale.status, /open the link cvm agent dev printed/);
});

test('security: ~/.caveman/code-key is origin-bound and deleted + best-effort revoked on cvm logout', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cvm-codekey-'));
  const keyFile = join(dir, 'code-key');

  // Legacy plain-text origin-unbound code-key is refused fail-closed.
  writeFileSync(keyFile, 'cave_legacy_unbound_key\n', {mode: 0o600});
  assert.equal(readCachedPersonalKey('https://api.caveman.so', keyFile), '');

  // Fake local server to mint and verify logout revocation.
  const revokedReqs = [];
  let deleteStatus = 200;
  const srv = createServer((req, res) => {
    if (req.url === '/api/v1/code/service-accounts/personal-key' && req.method === 'POST') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({
        service_account: {id: 'sa_1', project_id: 'proj_from_sa'},
        key: {id: 'key_personal_1', key_prefix: 'cave_live_', full_key: 'cave_live_bound_secret'},
      }));
      return;
    }
    if (
      (req.method === 'DELETE' && req.url?.startsWith('/api/v1/code/service-accounts/')) ||
      req.url?.endsWith('/revoke') ||
      req.url === '/api/v1/auth/logout'
    ) {
      revokedReqs.push(`${req.method} ${req.url}`);
      res.writeHead(req.method === 'DELETE' ? deleteStatus : 200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true}));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const localOrigin = `http://127.0.0.1:${srv.address().port}`;

  // Even when resolved.projectId is omitted, bootstrapPersonalKey saves service_account_id and project_id from response.
  await bootstrapPersonalKey(
    async () => ({baseURL: localOrigin, token: 'sess_tok'}),
    {save: true, keyPath: keyFile},
  );
  // Exact origin reads the key; any different CAVE_API_URL origin gets empty string.
  assert.equal(readCachedPersonalKey(localOrigin, keyFile), 'cave_live_bound_secret');
  assert.equal(readCachedPersonalKey('https://evil.example', keyFile), '');
  assert.equal(readCachedPersonalKey('http://127.0.0.1:9999', keyFile), '');
  const savedRecord = readCachedPersonalKeyRecord(keyFile);
  assert.equal(savedRecord?.key_id, 'key_personal_1');
  assert.equal(savedRecord?.service_account_id, 'sa_1');
  assert.equal(savedRecord?.project_id, 'proj_from_sa');

  // Verify `cvm logout` revokes via DELETE /api/v1/code/service-accounts/{sa}/keys/{key}
  // even when cloud.json has no projectId, and deletes ~/.caveman/code-key.
  const home = mkdtempSync(join(tmpdir(), 'cvm-logout-home-'));
  const cavemanDir = join(home, '.caveman');
  mkdirSync(cavemanDir, {recursive: true});
  writeFileSync(join(cavemanDir, 'cloud.json'), JSON.stringify({
    baseURL: localOrigin,
    tokenStore: 'file',
  }));
  writeFileSync(join(cavemanDir, 'credentials'), JSON.stringify({access_token: 'sess_tok'}), {mode: 0o600});
  const homeKeyFile = join(cavemanDir, 'code-key');
  writeFileSync(homeKeyFile, JSON.stringify({
    origin: localOrigin,
    key: 'cave_live_bound_secret',
    key_id: 'key_personal_1',
    service_account_id: 'sa_1',
    project_id: 'proj_from_sa',
  }), {mode: 0o600});

  const seed = () => {
    writeFileSync(join(cavemanDir, 'cloud.json'), JSON.stringify({baseURL: localOrigin, tokenStore: 'file'}));
    writeFileSync(join(cavemanDir, 'credentials'), JSON.stringify({access_token: 'sess_tok'}), {mode: 0o600});
    writeFileSync(homeKeyFile, JSON.stringify({origin: localOrigin, key: 'cave_live_bound_secret', key_id: 'key_personal_1', service_account_id: 'sa_1', project_id: 'proj_from_sa'}), {mode: 0o600});
  };
  const logout = () => new Promise((resolveRun) => {
    const base = {...process.env};
    for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'CAVEMAN_CODE_HOME', 'CAVE_TOKEN', 'CAVE_API_URL']) delete base[key];
    execFile(process.execPath, [cvmBin, 'logout'], {
      encoding: 'utf8',
      env: {
        ...base,
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, 'AppData', 'Roaming'),
        CAVEMAN_HOME: join(home, '.caveman'),
        CAVE_NO_KEYCHAIN: '1',
      },
    }, (error, stdout, stderr) => {
      resolveRun({status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr});
    });
  });
  const logoutRes = await logout();
  assert.equal(logoutRes.status, 0, logoutRes.stderr || logoutRes.stdout);
  assert.doesNotMatch(logoutRes.stderr, /Could not revoke the sandbox key/);
  assert.equal(existsSync(homeKeyFile), false, 'code-key must be deleted on logout');
  assert.ok(
    revokedReqs.includes('DELETE /api/v1/code/service-accounts/sa_1/keys/key_personal_1'),
    `expected DELETE service-account key revoke, got ${JSON.stringify(revokedReqs)}`,
  );
  // A revocation the server refuses still signs out and removes the local key, and names the key to revoke.
  deleteStatus = 500;
  seed();
  const refused = await logout();
  assert.equal(refused.status, 0, refused.stderr || refused.stdout);
  assert.equal(existsSync(homeKeyFile), false);
  assert.match(refused.stderr, /Could not revoke the sandbox key key_personal_1 on the server/);
  deleteCachedPersonalKey(keyFile);
  assert.equal(existsSync(keyFile), false);
});

test('security: validateBaseURL blocks cleartext remote HTTP and cvm skills add blocks path traversal, symlinks, and dangling symlinks', () => {
  assert.equal(validateBaseURL('https://api.caveman.so'), 'https://api.caveman.so');
  assert.equal(validateBaseURL('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  // URL.hostname keeps IPv6 brackets, so the [::1] loopback entry matches.
  assert.equal(validateBaseURL('http://[::1]:8080'), 'http://[::1]:8080');
  assert.throws(() => validateBaseURL('http://api.caveman.so'), /HTTPS/);
  assert.throws(() => validateBaseURL('https://user:pass@api.caveman.so'), /HTTPS/);
  assert.throws(() => validateBaseURL('https://api.caveman.so/extra'), /HTTPS/);

  // Path traversal and prototype-pollution skill names are refused.
  for (const bad of ['../escape', 'rooms/../../evil', 'toString', '__proto__']) {
    const res = runCvm(['skills', 'add', bad]);
    assert.notEqual(res.status, 0, `expected failure for ${bad}`);
  }

  // Symlink target inside --dir is refused.
  const base = mkdtempSync(join(tmpdir(), 'cvm-skill-sym-'));
  const outside = mkdtempSync(join(tmpdir(), 'cvm-skill-out-'));
  symlinkSync(outside, join(base, 'caveman-rooms'));
  const symRes = runCvm(['skills', 'add', 'rooms', '--dir', base]);
  assert.notEqual(symRes.status, 0);
  assert.match(symRes.stdout, /symlink/i);

  // Dangling symlink (target does not exist -> existsSync returns false) must also be refused.
  const danglingBase = mkdtempSync(join(tmpdir(), 'cvm-skill-dangling-'));
  symlinkSync(join(outside, 'does-not-exist-target'), join(danglingBase, 'caveman-rooms'));
  const danglingRes = runCvm(['skills', 'add', 'rooms', '--dir', danglingBase]);
  assert.notEqual(danglingRes.status, 0);
  assert.match(danglingRes.stdout, /symlink/i);
});

test('security: Windows .cmd shims resolve to node + JS entry without cmd.exe; ci.mjs does not invoke cmd.exe', () => {
  const npmDir = '/win/npm';
  const claudeCmd = `${npmDir}/claude.cmd`;
  const claudeEntry = `${npmDir}/node_modules/@anthropic-ai/claude-code/cli.js`;
  const cvmCmd = `${npmDir}/cvm.cmd`;
  const cvmEntry = `${npmDir}/node_modules/@caveman-ai/cloud/bin/cvm.mjs`;
  const badBat = `${npmDir}/custom.cmd`;
  const fakeNode = '/win/node/node.exe';

  const files = {
    [claudeCmd]: '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
    [cvmCmd]: '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@caveman-ai\\cloud\\bin\\cvm.mjs" %*\r\n',
    [badBat]: '@ECHO off\r\necho hello %*\r\n',
  };
  const exists = (p) => p in files || p === claudeEntry || p === cvmEntry;
  const read = (p) => files[p];

  assert.equal(parseWinCmdShim(claudeCmd, {exists, read}), claudeEntry);
  assert.deepEqual(
    resolveWinExec('claude', ['mcp', 'add', 'caveman-cloud'], {platform: 'win32', envObj: {PATH: npmDir}, exists, read, execPath: fakeNode}),
    [fakeNode, [claudeEntry, 'mcp', 'add', 'caveman-cloud']],
  );
  // Direct .cmd path (as returned by globalCvm() in setup.mjs) resolves to node + cvm.mjs.
  assert.deepEqual(
    resolveWinExec(cvmCmd, ['--version'], {platform: 'win32', envObj: {PATH: npmDir}, exists, read, execPath: fakeNode}),
    [fakeNode, [cvmEntry, '--version']],
  );
  // Non-Node batch shim fails closed rather than spawning cmd.exe or throwing EINVAL later.
  assert.throws(
    () => resolveWinExec('custom', ['arg&calc'], {platform: 'win32', envObj: {PATH: npmDir}, exists, read, execPath: fakeNode}),
    /Cannot safely execute Windows batch shim/,
  );

  // Verify ci.mjs never invokes cmd.exe.
  const ciCode = readFileSync(resolve(import.meta.dirname, '..', 'bin', 'ci.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(ciCode, /cmd\.exe|ComSpec|windowsVerbatimArguments/);
});

test('security: readBoundedResponseText cancels oversized chunked stream without buffering full payload', async () => {
  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(64));
    },
  });
  const res = new Response(stream, {status: 200});
  await assert.rejects(
    () => readBoundedResponseText(res, 128),
    (err) => err.code === 'cave_result_too_large',
  );
  assert.ok(pulled <= 4, `expected early stream cancel, got ${pulled} pulls`);

  // Content-Length pre-check rejects before reading any chunk.
  let prePulled = 0;
  const preRes = new Response(new ReadableStream({
    pull(controller) {
      prePulled++;
      controller.enqueue(new Uint8Array(64));
    },
  }, {highWaterMark: 0}), {status: 200, headers: {'content-length': '999999'}});
  await assert.rejects(
    () => readBoundedResponseText(preRes, 128),
    (err) => err.code === 'cave_result_too_large',
  );
  assert.equal(prePulled, 0);
});

test('security: agent-dev returns 400 on malformed URL target and drains >64 KiB runtime stderr without deadlock', async (t) => {
  const token = 'c'.repeat(64);
  const current = {name: 'demo', digest: '0'.repeat(64), count: 1, manifest: {skills: [], tools: []}};
  const stubDir = mkdtempSync(join(tmpdir(), 'agent-dev-stderr-'));
  const runtimeStub = join(stubDir, 'runtime.mjs');
  // Runtime writes 128 KiB to stderr (exceeding 64 KiB pipe buffer) before writing stdout.
  writeFileSync(runtimeStub, "process.stderr.write('E'.repeat(131072)); process.stdout.write('ok-after-stderr');\n");

  let port = 4317;
  const handler = createAgentDevHandler({
    getCurrent: () => current,
    getDrives: () => ({}),
    runtimeBin: runtimeStub,
    rootDir: stubDir,
    authToken: token,
    getPort: () => port,
  });

  // Malformed req.url returns 400 cleanly instead of throwing an unhandled rejection.
  let status = 0;
  let body = '';
  await handler(
    {
      method: 'GET',
      url: 'http://[::1',
      headers: {host: '127.0.0.1:4317'},
    },
    {
      writeHead(code) { status = code; },
      end(chunk) { body = String(chunk ?? ''); },
    },
  );
  assert.equal(status, 400);
  assert.match(body, /invalid_url/);

  // Real HTTP request to /api/chat with runtime writing >64 KiB to stderr completes without deadlocking.
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  t.after(() => server.close());

  const chatRes = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({message: 'run'}),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(chatRes.status, 200);
  const json = await chatRes.json();
  assert.equal(json.reply, 'ok-after-stderr');
});
