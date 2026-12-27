// `cvm end-users`: B2B2B embedded platform control plane for managing your product's
// end users on Caveman Cloud — quotas, monthly USD budget ceilings, measured usage metering,
// scoped cvu_ token mint/list/revoke, sandbox listings, 1-call kill-switch suspend/unsuspend,
// and reusable zero-secret-in-VM credential vaults (secret values read from stdin or --value-file,
// never passed in process argv).
import {readFileSync} from 'node:fs';
import {CloudError, inertJSON} from '../dist/cloud-client.mjs';
import {
  parseCLIArgs,
  parseIntFlag,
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
  const headers = {authorization: `Bearer ${token}`, accept: 'application/json', 'x-cave-client': 'cvm'};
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

function parseMicrosUSD(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw usage(`--budget-usd must be a non-negative number (got "${raw}").`);
  return Math.round(n * 1_000_000);
}

export const endUserVerbs = [
  {id: 'end-users.list', usage: 'cvm end-users list [--tenant ID] [--limit N] [--offset N] [--format json|table]', summary: 'List end users with quotas, sandbox counts, and measured monthly spend.'},
  {id: 'end-users.quota', usage: 'cvm end-users quota END_USER_ID [--set --max-sandboxes N --max-awake N --budget-usd USD --packages a,b --tenant ID] [--format json|table]', summary: 'Read or set per-end-user sandbox limits, package allowlist, and monthly USD budget ceiling.'},
  {id: 'end-users.usage', usage: 'cvm end-users usage END_USER_ID [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--format json|table]', summary: 'Show measured compute usage, per-meter breakdown, and remaining budget for an end user.'},
  {id: 'end-users.token', usage: 'cvm end-users token <mint END_USER_ID [--scopes s1,s2] [--ttl 3600] [--tenant ID] | list END_USER_ID | revoke END_USER_ID TOKEN_ID> [--format json|table]', summary: 'Mint, list, or revoke scoped cvu_ end-user Bearer tokens.'},
  {id: 'end-users.sandboxes', usage: 'cvm end-users sandboxes END_USER_ID [--charges] [--format json|table]', summary: 'List sandboxes owned by an end user (add --charges for measured spend).'},
  {id: 'end-users.suspend', usage: 'cvm end-users suspend END_USER_ID [--no-sleep] [--reason TEXT] [--format json|table]', summary: 'B2B2B kill-switch: disable end user, revoke all cvu_ tokens, and sleep awake sandboxes.'},
  {id: 'end-users.unsuspend', usage: 'cvm end-users unsuspend END_USER_ID [--format json|table]', summary: 'Re-enable a suspended end user.'},
  {id: 'end-users.credentials', usage: 'cvm end-users credentials <list END_USER_ID | add END_USER_ID NAME --host H [--host H...] [--header Authorization] [--location header|basic_auth|query] [--value-file PATH] [--tenant ID] | delete END_USER_ID CRED_ID> [--format json|table]', summary: 'Manage reusable zero-secret-in-VM egress credentials inherited by an end user\'s sandboxes.'},
];

const verbUsage = name => endUserVerbs.find(v => v.id === `end-users.${name}`)?.usage ?? `cvm end-users ${name}`;

export async function endUsers(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const sub = argv[0];
  const rest = argv.slice(1);
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    for (const v of endUserVerbs) process.stdout.write(`${v.usage}\n  ${v.summary}\n`);
    return 0;
  }
  try {
    if (sub === 'list') {
      const {values} = parseCLIArgs(rest, {
        allowPositionals: false,
        options: {
          tenant: {type: 'string'},
          limit: {type: 'string'},
          offset: {type: 'string'},
        },
      }, verbUsage('list'));
      if (values.help) { process.stdout.write(`${verbUsage('list')}\n`); return 0; }
      format = resolveFormat(values);
      const q = new URLSearchParams();
      if (values.tenant) q.set('tenant_id', values.tenant);
      if (values.limit !== undefined) q.set('limit', String(parseIntFlag(values.limit, '--limit', {min: 1, max: 500})));
      if (values.offset !== undefined) q.set('offset', String(parseIntFlag(values.offset, '--offset', {min: 0, max: 100000})));
      const qs = q.size ? `?${q}` : '';
      out(await apiReq(context, 'GET', `/api/v1/code/end-users${qs}`), format);
      return 0;
    }

    if (sub === 'quota') {
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {
          set: {type: 'boolean'},
          tenant: {type: 'string'},
          'max-sandboxes': {type: 'string'},
          'max-awake': {type: 'string'},
          'budget-usd': {type: 'string'},
          packages: {type: 'string'},
        },
      }, verbUsage('quota'));
      if (values.help) { process.stdout.write(`${verbUsage('quota')}\n`); return 0; }
      format = resolveFormat(values);
      const id = positionals[0];
      if (!id) throw usage(`Use ${verbUsage('quota')}`);
      const enc = encodeURIComponent(id);
      if (!values.set && values['max-sandboxes'] === undefined && values['max-awake'] === undefined && values['budget-usd'] === undefined && values.packages === undefined) {
        out(await apiReq(context, 'GET', `/api/v1/code/end-users/${enc}/quota`), format);
        return 0;
      }
      const asked = {
        ...(values['max-sandboxes'] !== undefined ? {max_sandboxes: parseIntFlag(values['max-sandboxes'], '--max-sandboxes', {min: 0, max: 10000})} : {}),
        ...(values['max-awake'] !== undefined ? {max_awake_sandboxes: parseIntFlag(values['max-awake'], '--max-awake', {min: 0, max: 10000})} : {}),
        ...(values['budget-usd'] !== undefined ? {monthly_budget_micros: parseMicrosUSD(values['budget-usd'])} : {}),
        ...(values.tenant ? {tenant_id: values.tenant} : {}),
        ...(values.packages ? {allowed_packages: values.packages.split(',').map(s => s.trim()).filter(Boolean)} : {}),
      };
      // The API replaces the whole quota: what was not named is read and sent
      // back as it is. An end user with no quota yet starts from the defaults.
      let kept = {};
      if (Object.keys(asked).length < 5) {
        try {
          const now = await apiReq(context, 'GET', `/api/v1/code/end-users/${enc}/quota`);
          const quota = now?.quota ?? now;
          kept = Object.fromEntries(['max_sandboxes', 'max_awake_sandboxes', 'monthly_budget_micros', 'tenant_id', 'allowed_packages'].filter(key => quota?.[key] !== undefined && quota[key] !== null).map(key => [key, quota[key]]));
        } catch (error) {
          if (error?.httpStatus !== 404) throw error;
        }
      }
      const body = {max_sandboxes: 5, max_awake_sandboxes: 2, monthly_budget_micros: 0, ...kept, ...asked};
      out(await apiReq(context, 'PUT', `/api/v1/code/end-users/${enc}/quota`, body), format);
      return 0;
    }

    if (sub === 'usage') {
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {
          from: {type: 'string'},
          to: {type: 'string'},
        },
      }, verbUsage('usage'));
      if (values.help) { process.stdout.write(`${verbUsage('usage')}\n`); return 0; }
      format = resolveFormat(values);
      const id = positionals[0];
      if (!id) throw usage(`Use ${verbUsage('usage')}`);
      const q = new URLSearchParams();
      if (values.from) q.set('from', values.from);
      if (values.to) q.set('to', values.to);
      const qs = q.size ? `?${q}` : '';
      out(await apiReq(context, 'GET', `/api/v1/code/end-users/${encodeURIComponent(id)}/usage${qs}`), format);
      return 0;
    }

    if (sub === 'token') {
      const action = rest[0];
      const actionRest = rest.slice(1);
      if (action === 'mint') {
        const {values, positionals} = parseCLIArgs(actionRest, {
          allowPositionals: true,
          options: {
            scopes: {type: 'string'},
            ttl: {type: 'string'},
            tenant: {type: 'string'},
          },
        }, verbUsage('token'));
        if (values.help) { process.stdout.write(`${verbUsage('token')}\n`); return 0; }
        format = resolveFormat(values);
        const id = positionals[0];
        if (!id) throw usage(`Use ${verbUsage('token')}`);
        const body = {};
        if (values.scopes) body.scopes = values.scopes.split(',').map(s => s.trim()).filter(Boolean);
        if (values.ttl !== undefined) body.ttl_seconds = parseIntFlag(values.ttl, '--ttl', {min: 60, max: 86400});
        if (values.tenant) body.tenant_id = values.tenant;
        out(await apiReq(context, 'POST', `/api/v1/code/end-users/${encodeURIComponent(id)}/tokens`, body), format);
        return 0;
      }
      if (action === 'list') {
        const {values, positionals} = parseCLIArgs(actionRest, {allowPositionals: true, options: {}}, verbUsage('token'));
        if (values.help) { process.stdout.write(`${verbUsage('token')}\n`); return 0; }
        format = resolveFormat(values);
        const id = positionals[0];
        if (!id) throw usage(`Use ${verbUsage('token')}`);
        out(await apiReq(context, 'GET', `/api/v1/code/end-users/${encodeURIComponent(id)}/tokens`), format);
        return 0;
      }
      if (action === 'revoke') {
        const {values, positionals} = parseCLIArgs(actionRest, {allowPositionals: true, options: {}}, verbUsage('token'));
        if (values.help) { process.stdout.write(`${verbUsage('token')}\n`); return 0; }
        format = resolveFormat(values);
        const [id, tokenId] = positionals;
        if (!id || !tokenId) throw usage(`Use ${verbUsage('token')}`);
        out(await apiReq(context, 'DELETE', `/api/v1/code/end-users/${encodeURIComponent(id)}/tokens/${encodeURIComponent(tokenId)}`), format);
        return 0;
      }
      throw usage(`Use ${verbUsage('token')}`);
    }

    if (sub === 'sandboxes') {
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {charges: {type: 'boolean'}},
      }, verbUsage('sandboxes'));
      if (values.help) { process.stdout.write(`${verbUsage('sandboxes')}\n`); return 0; }
      format = resolveFormat(values);
      const id = positionals[0];
      if (!id) throw usage(`Use ${verbUsage('sandboxes')}`);
      const qs = values.charges ? '?charges=true' : '';
      out(await apiReq(context, 'GET', `/api/v1/code/end-users/${encodeURIComponent(id)}/sandboxes${qs}`), format);
      return 0;
    }

    if (sub === 'suspend') {
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {
          'no-sleep': {type: 'boolean'},
          reason: {type: 'string'},
        },
      }, verbUsage('suspend'));
      if (values.help) { process.stdout.write(`${verbUsage('suspend')}\n`); return 0; }
      format = resolveFormat(values);
      const id = positionals[0];
      if (!id) throw usage(`Use ${verbUsage('suspend')}`);
      const body = {sleep_sandboxes: !values['no-sleep']};
      if (values.reason) body.reason = values.reason;
      out(await apiReq(context, 'POST', `/api/v1/code/end-users/${encodeURIComponent(id)}/suspend`, body), format);
      return 0;
    }

    if (sub === 'unsuspend') {
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true, options: {}}, verbUsage('unsuspend'));
      if (values.help) { process.stdout.write(`${verbUsage('unsuspend')}\n`); return 0; }
      format = resolveFormat(values);
      const id = positionals[0];
      if (!id) throw usage(`Use ${verbUsage('unsuspend')}`);
      out(await apiReq(context, 'POST', `/api/v1/code/end-users/${encodeURIComponent(id)}/unsuspend`, {}), format);
      return 0;
    }

    if (sub === 'credentials') {
      const action = rest[0];
      const actionRest = rest.slice(1);
      if (action === 'list') {
        const {values, positionals} = parseCLIArgs(actionRest, {allowPositionals: true, options: {}}, verbUsage('credentials'));
        if (values.help) { process.stdout.write(`${verbUsage('credentials')}\n`); return 0; }
        format = resolveFormat(values);
        const id = positionals[0];
        if (!id) throw usage(`Use ${verbUsage('credentials')}`);
        out(await apiReq(context, 'GET', `/api/v1/code/end-users/${encodeURIComponent(id)}/credentials`), format);
        return 0;
      }
      if (action === 'add') {
        const {values, positionals} = parseCLIArgs(actionRest, {
          allowPositionals: true,
          options: {
            host: {type: 'string', multiple: true},
            header: {type: 'string'},
            location: {type: 'string'},
            'value-file': {type: 'string'},
            tenant: {type: 'string'},
          },
        }, verbUsage('credentials'));
        if (values.help) { process.stdout.write(`${verbUsage('credentials')}\n`); return 0; }
        format = resolveFormat(values);
        const [id, name] = positionals;
        const hosts = (values.host ?? []).map(h => h.trim()).filter(Boolean);
        if (!id || !name || !hosts.length) throw usage(`Use ${verbUsage('credentials')}`);
        let secretValue = '';
        if (values['value-file']) {
          secretValue = readFileSync(values['value-file'], 'utf8').replace(/\r?\n$/, '');
        } else if (!process.stdin.isTTY) {
          secretValue = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
        } else {
          throw usage('Pass credential value via stdin or --value-file PATH (never on the command line).');
        }
        if (!secretValue) throw usage('Credential value must not be empty.');
        const body = {
          name,
          value: secretValue,
          allowed_hosts: hosts,
          inject_location: values.location || 'header',
          header_name: values.header || 'Authorization',
        };
        if (values.tenant) body.tenant_id = values.tenant;
        out(await apiReq(context, 'POST', `/api/v1/code/end-users/${encodeURIComponent(id)}/credentials`, body), format);
        return 0;
      }
      if (action === 'delete') {
        const {values, positionals} = parseCLIArgs(actionRest, {allowPositionals: true, options: {}}, verbUsage('credentials'));
        if (values.help) { process.stdout.write(`${verbUsage('credentials')}\n`); return 0; }
        format = resolveFormat(values);
        const [id, credId] = positionals;
        if (!id || !credId) throw usage(`Use ${verbUsage('credentials')}`);
        out(await apiReq(context, 'DELETE', `/api/v1/code/end-users/${encodeURIComponent(id)}/credentials/${encodeURIComponent(credId)}`), format);
        return 0;
      }
      throw usage(`Use ${verbUsage('credentials')}`);
    }

    throw usage(`Unknown end-users subcommand "${sub}". Run \`cvm end-users --help\`.`);
  } catch (error) {
    const code = error instanceof CloudError ? error.code : 'cave_failed';
    const exit = error instanceof CloudError ? error.exitCode : 1;
    out({schema_version: 1, ok: false, status: 'failed', error: {code, message: error?.message ?? 'End-user command failed.'}}, format);
    return exit;
  }
}
