import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const bin = fileURLToPath(new URL('../bin/cvm.mjs', import.meta.url));
const SESSION_ID = '019a0000-0000-7000-8000-000000000042';

async function runCvm(args, env = {}) {
  const home = await mkdtemp(join(tmpdir(), 'cvm-sessions-'));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [bin, ...args], {
        env: {
          HOME: home,
          USERPROFILE: home,
          CAVEMAN_HOME: join(home, '.caveman'),
          PATH: process.env.PATH,
          CAVE_NO_KEYCHAIN: '1',
          CAVE_NO_BROWSER: '1',
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', reject);
      child.on('close', code => resolve({code, stdout, stderr}));
    });
  } finally {
    await rm(home, {recursive: true, force: true});
  }
}

test('cvm sessions list, get, send, cancel (with user.interrupt fallback), and watch (SSE + poll fallback)', async t => {
  const seen = [];
  let cancelStatus = 200;
  let sseMode = 'stream';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({method: req.method, url: req.url, body});
      if (req.method === 'GET' && req.url.startsWith('/api/v1/code/sessions?')) {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({
          sessions: [{id: SESSION_ID, status: 'active', origin: 'deployment', deployment: {name: 'hello'}, updated_at: '2026-12-03T00:00:00Z'}],
        }));
        return;
      }
      if (req.method === 'GET' && req.url === `/api/v1/code/sessions/${SESSION_ID}`) {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({id: SESSION_ID, status: 'idle', origin: 'deployment', stop_reason: 'end_turn'}));
        return;
      }
      if (req.method === 'POST' && req.url === `/api/v1/code/sessions/${SESSION_ID}/cancel`) {
        res.writeHead(cancelStatus, {'content-type': 'application/json'});
        res.end(JSON.stringify(cancelStatus === 200 ? {id: SESSION_ID, status: 'cancelled'} : {error: {code: 'cave_not_found', message: 'not found'}}));
        return;
      }
      if (req.method === 'POST' && req.url === `/api/v1/code/sessions/${SESSION_ID}/events`) {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({id: 'mail-1', verb: body.type === 'user.interrupt' ? 'interrupt' : 'task'}));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith(`/api/v1/code/sessions/${SESSION_ID}/events/stream`)) {
        if (sseMode === 'stream') {
          res.writeHead(200, {'content-type': 'text/event-stream'});
          res.write(': keepalive\n\n');
          res.write('id: 1\nevent: agent.message\ndata: {"text":"Hello from SSE"}\n\n');
          res.write('id: 2\nevent: session.status\ndata: {"status":"idle","stop_reason":"end_turn"}\n\n');
          res.end();
        } else {
          res.writeHead(404, {'content-type': 'application/json'});
          res.end(JSON.stringify({error: {code: 'cave_not_found', message: 'stream unsupported'}}));
        }
        return;
      }
      if (req.method === 'GET' && req.url.startsWith(`/api/v1/code/sessions/${SESSION_ID}/events?`)) {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({
          events: [
            {seq: 1, type: 'agent.message', data: {text: 'Hello from poll'}},
            {seq: 2, type: 'session.status', data: {status: 'terminated', stop_reason: 'end_turn'}},
          ],
        }));
        return;
      }
      res.writeHead(404, {'content-type': 'application/json'});
      res.end(JSON.stringify({error: {code: 'cave_not_found', message: 'unknown'}}));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const env = {CAVE_API_URL: `http://127.0.0.1:${server.address().port}`, CAVE_TOKEN: 'cave_live_test_sess'};

  // list
  const listRes = await runCvm(['sessions', 'list', '--origin', 'deployment', '--format', 'table'], env);
  assert.equal(listRes.code, 0, listRes.stdout + listRes.stderr);
  assert.match(listRes.stdout, new RegExp(SESSION_ID));
  assert.match(listRes.stdout, /hello/);

  // get
  const getRes = await runCvm(['sessions', 'get', SESSION_ID], env);
  assert.equal(getRes.code, 0, getRes.stdout + getRes.stderr);
  assert.equal(JSON.parse(getRes.stdout).status, 'idle');

  // send
  const sendRes = await runCvm(['sessions', 'send', SESSION_ID, 'Please', 'continue'], env);
  assert.equal(sendRes.code, 0, sendRes.stdout + sendRes.stderr);
  const sendReq = seen.at(-1);
  assert.equal(sendReq.body.type, 'user.message');
  assert.equal(sendReq.body.text, 'Please continue');

  // cancel (direct /cancel)
  const cancelDirect = await runCvm(['sessions', 'cancel', SESSION_ID], env);
  assert.equal(cancelDirect.code, 0, cancelDirect.stdout + cancelDirect.stderr);
  assert.equal(JSON.parse(cancelDirect.stdout).status, 'cancelled');

  // cancel (fallback to user.interrupt on 404)
  cancelStatus = 404;
  const cancelFallback = await runCvm(['sessions', 'cancel', SESSION_ID, '--format', 'table'], env);
  assert.equal(cancelFallback.code, 0, cancelFallback.stdout + cancelFallback.stderr);
  assert.match(cancelFallback.stdout, /user\.interrupt/);
  assert.equal(seen.at(-1).body.type, 'user.interrupt');

  // watch via SSE stream
  const watchSSE = await runCvm(['sessions', 'watch', SESSION_ID, '--format', 'table'], env);
  assert.equal(watchSSE.code, 0, watchSSE.stdout + watchSSE.stderr);
  assert.match(watchSSE.stdout, /Hello from SSE/);
  assert.match(watchSSE.stdout, /status\s+idle \(end_turn\)/);

  // watch graceful fallback to polling when /events/stream returns 404
  sseMode = '404';
  const watchPoll = await runCvm(['sessions', 'watch', SESSION_ID], env);
  assert.equal(watchPoll.code, 0, watchPoll.stdout + watchPoll.stderr);
  const lines = watchPoll.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines[0].data.text, 'Hello from poll');
  assert.equal(lines[1].data.status, 'terminated');

  // Unsupported --untrusted flag must be rejected with exit code 2 (not sent in JSON body).
  const badFlag = await runCvm(['sessions', 'send', SESSION_ID, 'hi', '--untrusted'], env);
  assert.equal(badFlag.code, 2);
});

test('cvm sessions watch handles multi-turn replay without stopping at turn 1, and fails non-zero on premature EOF or timeout', async t => {
  let mode = 'multi-turn';
  let currentStatus = 'running';
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === `/api/v1/code/sessions/${SESSION_ID}`) {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({id: SESSION_ID, status: currentStatus}));
      return;
    }
    if (mode === 'settled-replay' && req.url === `/api/v1/code/sessions/${SESSION_ID}/events?after=2`) {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({events: [
        {seq: 3, type: 'user.message', data: {text: 'Turn 2 prompt'}},
        {seq: 4, type: 'agent.message', data: {text: 'Turn 2 answer'}},
        {seq: 5, type: 'session.status', data: {status: 'idle', stop_reason: 'end_turn'}},
      ]}));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith(`/api/v1/code/sessions/${SESSION_ID}/events/stream`)) {
      if (mode === 'settled-replay') {
        // The whole session is over, and only its first turn has streamed so far.
        res.writeHead(200, {'content-type': 'text/event-stream'});
        res.write('id: 1\nevent: agent.message\ndata: {"text":"Turn 1 answer"}\n\n');
        res.write('id: 2\nevent: session.status\ndata: {"status":"idle","stop_reason":"end_turn"}\n\n');
        return;
      }
      if (mode === 'multi-turn') {
        res.writeHead(200, {'content-type': 'text/event-stream'});
        // Chunk 1: turn 1 finished idle, while session is actively running turn 2.
        res.write('id: 1\nevent: agent.message\ndata: {"text":"Turn 1 answer"}\n\n');
        res.write('id: 2\nevent: session.status\ndata: {"status":"idle","stop_reason":"end_turn"}\n\n');
        setTimeout(() => {
          currentStatus = 'idle';
          res.write('id: 3\nevent: user.message\ndata: {"text":"Turn 2 prompt"}\n\n');
          res.write('id: 4\nevent: agent.message\ndata: {"text":"Turn 2 answer"}\n\n');
          res.write('id: 5\nevent: session.status\ndata: {"status":"idle","stop_reason":"end_turn"}\n\n');
          res.end();
        }, 60);
        return;
      }
      if (mode === 'premature-eof') {
        res.writeHead(200, {'content-type': 'text/event-stream'});
        res.write('id: 1\nevent: agent.message\ndata: {"text":"Still working..."}\n\n');
        res.end();
        return;
      }
      if (mode === 'poll-timeout') {
        res.writeHead(404, {'content-type': 'application/json'});
        res.end(JSON.stringify({error: {code: 'cave_not_found', message: 'no stream'}}));
        return;
      }
    }
    if (req.method === 'GET' && req.url.startsWith(`/api/v1/code/sessions/${SESSION_ID}/events?`)) {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({events: []}));
      return;
    }
    res.writeHead(404, {'content-type': 'application/json'});
    res.end(JSON.stringify({error: {code: 'cave_not_found', message: 'unknown'}}));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const env = {CAVE_API_URL: `http://127.0.0.1:${server.address().port}`, CAVE_TOKEN: 'cave_live_test_sess'};

  // 1. Multi-turn replay continues past historical turn-1 idle and captures turn 2.
  const multi = await runCvm(['sessions', 'watch', SESSION_ID, '--format', 'table'], env);
  assert.equal(multi.code, 0, multi.stdout + multi.stderr);
  assert.match(multi.stdout, /Turn 1 answer/);
  assert.match(multi.stdout, /Turn 2 answer/);

  // A session already over is read to its end, whatever part of it had streamed.
  mode = 'settled-replay';
  currentStatus = 'idle';
  const settled = await runCvm(['sessions', 'watch', SESSION_ID, '--format', 'table'], env);
  assert.equal(settled.code, 0, settled.stdout + settled.stderr);
  assert.match(settled.stdout, /Turn 1 answer[\s\S]*Turn 2 answer/);

  // 2. Premature SSE EOF while still running returns exit code 6 (cave_wait_timeout).
  mode = 'premature-eof';
  currentStatus = 'running';
  const eof = await runCvm(['sessions', 'watch', SESSION_ID], env);
  assert.equal(eof.code, 6, eof.stdout + eof.stderr);
  assert.match(eof.stdout, /cave_wait_timeout/);

  // 3. Polling timeout returns exit code 6 (cave_wait_timeout) instead of exit 0.
  mode = 'poll-timeout';
  currentStatus = 'running';
  const timedOut = await runCvm(['sessions', 'watch', SESSION_ID, '--timeout', '1'], env);
  assert.equal(timedOut.code, 6, timedOut.stdout + timedOut.stderr);
  assert.match(timedOut.stdout, /cave_wait_timeout/);
});
