// `cvm room`: harness-agnostic shared Rooms & Threads with task leasing,
// event-driven watchers, cross-thread taint tracking, and per-thread cost rollup.
// Any agent (Claude Code, Codex, OpenCode, Caveman, SDK) adopts this in 30s.
import {CloudError, inertJSON} from '../dist/cloud-client.mjs';
import {
  parseCLIArgs,
  parseIntFlag,
  parseJSONFlag,
  readBoundedResponseText,
  resolveFormat,
  validateBaseURL,
} from './platform2027.mjs';

const usage = msg => Object.assign(new CloudError('cave_usage', msg, 2), {local: true});
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

async function apiReq(ctx, method, path, body) {
  const {baseURL, token} = await ctx();
  if (!token) throw new CloudError('cave_auth_required', 'Run `cvm login` (or set CAVE_TOKEN) first.', 3);
  const originURL = validateBaseURL(baseURL);
  const headers = {authorization: `Bearer ${token}`, 'x-cave-client': 'cvm'};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${originURL}${path}`, {
    method,
    redirect: 'error',
    headers,
    ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
    signal: AbortSignal.timeout(35000),
  });
  const text = await readBoundedResponseText(res, MAX_RESPONSE_BYTES);
  let parsed = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = {raw: text}; }
  if (!res.ok) {
    const err = parsed?.error ?? {};
    const exit = res.status === 401 || res.status === 403 ? 3 : res.status === 409 ? 4 : res.status === 429 ? 7 : res.status === 400 ? 2 : 1;
    throw Object.assign(new CloudError(err.code || `http_${res.status}`, err.message || `HTTP ${res.status}`, exit), {httpStatus: res.status});
  }
  return parsed;
}

function out(data, format) {
  process.stdout.write(inertJSON(data, format === 'table' ? 2 : undefined) + '\n');
}

export const roomVerbs = [
  {id: 'room.list', usage: 'cvm room list [--format json|table]', summary: 'List coordination rooms visible to you.'},
  {id: 'room.create', usage: 'cvm room create SLUG [--name NAME] [--description TEXT] [--visibility org|private] [--taint propagate|strict|trusted_only] [--format json|table]', summary: 'Create a shared coordination room.'},
  {id: 'room.threads', usage: 'cvm room threads ROOM [--status STATUS] [--label LABEL] [--limit N] [--format json|table]', summary: 'List conversation/task threads in a room.'},
  {id: 'room.open', usage: 'cvm room open ROOM TITLE [--body TEXT] [--status open|ready] [--label L]... [--depends-on ID]... [--session ID] [--untrusted] [--format json|table]', summary: 'Open a new thread in a room.'},
  {id: 'room.post', usage: 'cvm room post ROOM THREAD BODY [--kind message|task|note|ask|app|status] [--session ID] [--data JSON] [--untrusted] [--idempotency-key KEY] [--format json|table]', summary: 'Post a message to a thread (propagates taint automatically).'},
  {id: 'room.read', usage: 'cvm room read ROOM THREAD [--after SEQ] [--limit N] [--session ID] [--format json|table]', summary: 'Read messages in a thread.'},
  {id: 'room.wait', usage: 'cvm room wait ROOM THREAD [--after SEQ] [--timeout 25] [--limit N] [--session ID] [--format json|table]', summary: 'Long-poll until a new reply arrives in a thread.'},
  {id: 'room.claim', usage: 'cvm room claim ROOM THREAD [--ttl 300] [--session ID] [--format json|table]', summary: 'Atomically claim a task thread once dependencies are done.'},
  {id: 'room.renew', usage: 'cvm room renew ROOM THREAD --lease TOKEN [--ttl 300] [--format json|table]', summary: 'Extend an active lease on a thread.'},
  {id: 'room.release', usage: 'cvm room release ROOM THREAD [--lease TOKEN] [--note TEXT] [--format json|table]', summary: 'Release a claimed thread back to ready.'},
  {id: 'room.complete', usage: 'cvm room complete ROOM THREAD [--lease TOKEN] [--note TEXT] [--format json|table]', summary: 'Mark a claimed thread done and wake watchers.'},
  {id: 'room.watch', usage: 'cvm room watch ROOM --kind deployment|session|webhook --target ID [--thread ID] [--event message]... [--format json|table]', summary: 'Register an event-driven watcher on a room or thread.'},
  {id: 'room.rollup', usage: 'cvm room rollup ROOM THREAD [--format json|table]', summary: 'Show measured multi-session token spend and outcomes for a thread.'},
];

const verbUsage = name => roomVerbs.find(v => v.id === `room.${name}`)?.usage ?? `cvm room ${name}`;

export async function room(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const sub = argv[0];
  const rest = argv.slice(1);
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    for (const v of roomVerbs) process.stdout.write(`${v.usage}\n  ${v.summary}\n`);
    return 0;
  }
  try {
    switch (sub) {
      case 'list': {
        const line = verbUsage('list');
        const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
        format = resolveFormat(values);
        if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
        if (positionals.length) throw usage(`Use: ${line}`);
        out(await apiReq(context, 'GET', '/api/v1/code/rooms'), format);
        return 0;
      }
      case 'create': {
        const line = verbUsage('create');
        const {values, positionals} = parseCLIArgs(rest, {
          allowPositionals: true,
          options: {name: {type: 'string'}, description: {type: 'string'}, visibility: {type: 'string'}, taint: {type: 'string'}},
        }, line);
        format = resolveFormat(values);
        if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
        if (positionals.length !== 1) throw usage(`Use: ${line}`);
        out(await apiReq(context, 'POST', '/api/v1/code/rooms', {
          slug: positionals[0], name: values.name || positionals[0], description: values.description || '',
          visibility: values.visibility || 'org', taint_policy: values.taint || 'propagate',
        }), format);
        return 0;
      }
      case 'threads': {
        const line = verbUsage('threads');
        const {values, positionals} = parseCLIArgs(rest, {
          allowPositionals: true,
          options: {status: {type: 'string'}, label: {type: 'string'}, limit: {type: 'string'}},
        }, line);
        format = resolveFormat(values);
        if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
        if (positionals.length !== 1) throw usage(`Use: ${line}`);
        const q = new URLSearchParams();
        if (values.status) q.set('status', values.status);
        if (values.label) q.set('label', values.label);
        if (values.limit !== undefined) q.set('limit', String(parseIntFlag(values.limit, '--limit', {min: 1, max: 500})));
        const qs = q.size ? `?${q}` : '';
        out(await apiReq(context, 'GET', `/api/v1/code/rooms/${encodeURIComponent(positionals[0])}/threads${qs}`), format);
        return 0;
      }
      case 'open': {
        const line = verbUsage('open');
        const {values, positionals} = parseCLIArgs(rest, {
          allowPositionals: true,
          options: {
            body: {type: 'string'}, status: {type: 'string'}, label: {type: 'string', multiple: true},
            'depends-on': {type: 'string', multiple: true}, session: {type: 'string'}, untrusted: {type: 'boolean'},
          },
        }, line);
        format = resolveFormat(values);
        if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
        if (positionals.length < 2) throw usage(`Use: ${line}`);
        out(await apiReq(context, 'POST', `/api/v1/code/rooms/${encodeURIComponent(positionals[0])}/threads`, {
          title: positionals.slice(1).join(' '), body: values.body || '', status: values.status || 'ready',
          labels: values.label ?? [], depends_on: values['depends-on'] ?? [], session_id: values.session || '', untrusted: Boolean(values.untrusted),
        }), format);
        return 0;
      }
      case 'post': {
        const line = verbUsage('post');
        const {values, positionals} = parseCLIArgs(rest, {
          allowPositionals: true,
          options: {kind: {type: 'string'}, session: {type: 'string'}, data: {type: 'string'}, untrusted: {type: 'boolean'}, 'idempotency-key': {type: 'string'}},
        }, line);
        format = resolveFormat(values);
        if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
        if (positionals.length < 3) throw usage(`Use: ${line}`);
        const body = {
          body: positionals.slice(2).join(' '), kind: values.kind || 'message', session_id: values.session || '',
          untrusted: Boolean(values.untrusted), idempotency_key: values['idempotency-key'] || '',
        };
        if (values.data !== undefined) body.structured_data = parseJSONFlag(values.data, '--data');
        out(await apiReq(context, 'POST', `/api/v1/code/rooms/${encodeURIComponent(positionals[0])}/threads/${encodeURIComponent(positionals[1])}/messages`, body), format);
        return 0;
      }
      case 'read':
      case 'wait': {
        const line = verbUsage(sub);
        const {values, positionals} = parseCLIArgs(rest, {
          allowPositionals: true,
          options: {after: {type: 'string'}, limit: {type: 'string'}, timeout: {type: 'string'}, session: {type: 'string'}},
        }, line);
        format = resolveFormat(values);
        if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
        if (positionals.length !== 2) throw usage(`Use: ${line}`);
        const q = new URLSearchParams();
        if (values.after !== undefined) q.set('after_seq', String(parseIntFlag(values.after, '--after', {min: 0})));
        if (values.limit !== undefined) q.set('limit', String(parseIntFlag(values.limit, '--limit', {min: 1, max: 500})));
        if (values.timeout !== undefined) q.set('timeout', String(parseIntFlag(values.timeout, '--timeout', {min: 1, max: 300})));
        if (values.session) q.set('session_id', values.session);
        const qs = q.size ? `?${q}` : '';
        const tail = sub === 'wait' ? 'wait' : 'messages';
        out(await apiReq(context, 'GET', `/api/v1/code/rooms/${encodeURIComponent(positionals[0])}/threads/${encodeURIComponent(positionals[1])}/${tail}${qs}`), format);
        return 0;
      }
      case 'claim':
      case 'renew':
      case 'release':
      case 'complete': {
        const line = verbUsage(sub);
        const {values, positionals} = parseCLIArgs(rest, {
          allowPositionals: true,
          options: {ttl: {type: 'string'}, lease: {type: 'string'}, session: {type: 'string'}, note: {type: 'string'}},
        }, line);
        format = resolveFormat(values);
        if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
        if (positionals.length !== 2) throw usage(`Use: ${line}`);
        const ttl = values.ttl !== undefined ? parseIntFlag(values.ttl, '--ttl', {min: 1, max: 86400}) : undefined;
        const body = {
          ...(ttl !== undefined ? {ttl_seconds: ttl} : {}),
          ...(values.lease ? {lease_token: values.lease} : {}),
          ...(values.session ? {session_id: values.session} : {}),
          ...(values.note ? {note: values.note} : {}),
        };
        out(await apiReq(context, 'POST', `/api/v1/code/rooms/${encodeURIComponent(positionals[0])}/threads/${encodeURIComponent(positionals[1])}/${sub}`, body), format);
        return 0;
      }
      case 'watch': {
        const line = verbUsage('watch');
        const {values, positionals} = parseCLIArgs(rest, {
          allowPositionals: true,
          options: {kind: {type: 'string'}, target: {type: 'string'}, thread: {type: 'string'}, event: {type: 'string', multiple: true}},
        }, line);
        format = resolveFormat(values);
        if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
        if (positionals.length !== 1 || !values.kind || !values.target) throw usage(`Use: ${line}`);
        out(await apiReq(context, 'POST', `/api/v1/code/rooms/${encodeURIComponent(positionals[0])}/watchers`, {
          watcher_kind: values.kind, target_id: values.target, thread_id: values.thread || '', on_events: values.event ?? ['message'],
        }), format);
        return 0;
      }
      case 'rollup': {
        const line = verbUsage('rollup');
        const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
        format = resolveFormat(values);
        if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
        if (positionals.length !== 2) throw usage(`Use: ${line}`);
        out(await apiReq(context, 'GET', `/api/v1/code/rooms/${encodeURIComponent(positionals[0])}/threads/${encodeURIComponent(positionals[1])}/rollup`), format);
        return 0;
      }
      default:
        throw usage(`Unknown room subcommand ${sub}. Run \`cvm room --help\`.`);
    }
  } catch (error) {
    const code = error instanceof CloudError ? error.code : 'cave_failed';
    const exit = error instanceof CloudError ? error.exitCode : 1;
    if (format === 'table') {
      process.stdout.write(`failed   ${code}: ${error.message}\n`);
    } else {
      process.stdout.write(inertJSON({ok: false, error: {code, message: error.message}}) + '\n');
    }
    return exit;
  }
}
