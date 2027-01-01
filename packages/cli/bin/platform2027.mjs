// `cvm apps`, `cvm listeners`, `cvm workflows`, `cvm pools`, `cvm key quick`,
// and `cvm skills add <primitive|all>` — unbundled 30-second CLI access to
// every Phase 0/1/2 Caveman platform primitive.
import {mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync, renameSync, rmSync, lstatSync, realpathSync, existsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {dirname, join, resolve, sep} from 'node:path';
import {parseArgs} from 'node:util';
import {CloudError, inertJSON} from '../dist/cloud-client.mjs';
import {focusedSkills, skills, skillRoots, installSkill} from './agents.mjs';

const usage = msg => Object.assign(new CloudError('cave_usage', msg, 2), {local: true});
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const WORKFLOW_RUNTIMES = ['declarative', 'typescript', 'python', 'go'];
const cavemanHome = process.env.CAVEMAN_HOME ?? join(homedir(), '.caveman');
const legacyConfigPath = join(homedir(), '.caveman-cloud', 'config.json');
function activeConfigPath() {
  const path = join(cavemanHome, 'cloud.json');
  return existsSync(path) || !existsSync(legacyConfigPath) ? path : legacyConfigPath;
}
export const personalKeyPath = join(cavemanHome, 'code-key');
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export function parseCLIArgs(args, config, helpUsage) {
  const options = {
    format: {type: 'string'},
    help: {type: 'boolean', short: 'h'},
    ...(config.options ?? {}),
  };
  try {
    return parseArgs({
      args,
      strict: true,
      allowPositionals: Boolean(config.allowPositionals),
      options,
    });
  } catch (err) {
    throw usage(`${err.message} Use: ${helpUsage}`);
  }
}

export function resolveFormat(values) {
  const format = values?.format ?? (process.stdout.isTTY ? 'table' : 'json');
  if (!['json', 'table'].includes(format)) {
    throw usage('Format must be json or table.');
  }
  return format;
}

export function parseIntFlag(raw, flagName, {min = 0, max = Number.MAX_SAFE_INTEGER} = {}) {
  const text = String(raw ?? '').trim();
  if (!/^-?\d+$/.test(text)) {
    throw usage(`${flagName} must be an integer${max < Number.MAX_SAFE_INTEGER ? ` between ${min} and ${max}` : min > 0 ? ` >= ${min}` : ' (0 or greater)'}.`);
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw usage(`${flagName} must be an integer${max < Number.MAX_SAFE_INTEGER ? ` between ${min} and ${max}` : min > 0 ? ` >= ${min}` : ' (0 or greater)'}.`);
  }
  return n;
}

export function parseJSONFlag(raw, flagName) {
  try {
    return JSON.parse(String(raw));
  } catch {
    throw usage(`${flagName} must be valid JSON.`);
  }
}

function readTextFileFlag(pathStr, flagName) {
  const trimmed = String(pathStr ?? '').trim();
  if (!trimmed) throw usage(`${flagName} requires a file path.`);
  try {
    return readFileSync(trimmed, 'utf8');
  } catch (err) {
    throw usage(`Could not read ${flagName} file ${trimmed}: ${err?.code || err?.message || 'unreadable'}.`);
  }
}

function renderKVTable(rows) {
  const cleanRows = rows.filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!cleanRows.length) return '';
  const width = cleanRows.reduce((w, [k]) => Math.max(w, String(k).length), 0);
  return cleanRows.map(([k, v]) => `${String(k).padEnd(width)}  ${String(v)}`).join('\n') + '\n';
}

export function canonicalOrigin(raw) {
  try {
    const parsed = new URL(String(raw ?? '').trim());
    return parsed.origin;
  } catch {
    return '';
  }
}

export function validateBaseURL(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new CloudError('cave_endpoint_invalid', 'Cloud endpoint must be HTTPS (plain HTTP only on localhost) without credentials, path, query or fragment.', 2);
  }
  const cleanPath = url.pathname.replace(/\/+$/, '');
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    cleanPath !== '' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback))
  ) {
    throw new CloudError('cave_endpoint_invalid', 'Cloud endpoint must be HTTPS (plain HTTP only on localhost) without credentials, path, query or fragment.', 2);
  }
  return url.origin;
}

export async function readBoundedResponseText(res, maxBytes = MAX_RESPONSE_BYTES) {
  const limitLabel = maxBytes === MAX_RESPONSE_BYTES ? '16 MiB' : `${maxBytes}-byte`;
  const rawLength = res.headers?.get?.('content-length');
  if (rawLength !== null && rawLength !== undefined && rawLength !== '') {
    const contentLength = Number(rawLength);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await Promise.resolve(res.body?.cancel?.()).catch(() => undefined);
      throw new CloudError('cave_result_too_large', `Cloud response exceeded the ${limitLabel} size limit.`, 1);
    }
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new CloudError('cave_result_too_large', `Cloud response exceeded the ${limitLabel} size limit.`, 1);
    }
    return text;
  }
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await Promise.resolve(reader.cancel()).catch(() => undefined);
        throw new CloudError('cave_result_too_large', `Cloud response exceeded the ${limitLabel} size limit.`, 1);
      }
      text += decoder.decode(value, {stream: true});
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

function writePrivateAtomic(path, text) {
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, text, {mode: 0o600, flag: 'wx'});
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

function shellQuotePOSIX(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

async function apiReq(ctx, method, path, body, timeoutMs = 30000) {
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
    signal: AbortSignal.timeout(timeoutMs),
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

function out(data, format, tableText) {
  if (format === 'table' && typeof tableText === 'string') {
    process.stdout.write(tableText);
    return;
  }
  const pretty = format === 'table';
  process.stdout.write(inertJSON(data, pretty ? 2 : undefined) + '\n');
}

function fail(error, format) {
  const code = error instanceof CloudError ? error.code : 'cave_failed';
  const exit = error instanceof CloudError ? error.exitCode : 1;
  if (format === 'table') {
    process.stdout.write(`failed   ${code}: ${error.message}\n`);
  } else {
    process.stdout.write(inertJSON({ok: false, error: {code, message: error.message}}) + '\n');
  }
  return exit;
}

export function writeCachedPersonalKey(baseURL, key, {keyId, serviceAccountId, projectId, owner, keyPath = personalKeyPath} = {}) {
  const boundOrigin = validateBaseURL(baseURL);
  const record = {
    origin: boundOrigin,
    key,
    ...(keyId ? {key_id: keyId} : {}),
    ...(serviceAccountId ? {service_account_id: serviceAccountId} : {}),
    ...(projectId ? {project_id: projectId} : {}),
    ...(owner ? {owner} : {}),
  };
  writePrivateAtomic(keyPath, JSON.stringify(record) + '\n');
}

export function readCachedPersonalKeyRecord(path = personalKeyPath) {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (!raw || !raw.startsWith('{')) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.origin !== 'string' || typeof parsed.key !== 'string' || !parsed.key.startsWith('cave_')) return null;
    const boundOrigin = canonicalOrigin(parsed.origin);
    if (!boundOrigin) return null;
    return {
      origin: boundOrigin,
      key: parsed.key,
      key_id: typeof parsed.key_id === 'string' && parsed.key_id ? parsed.key_id : undefined,
      service_account_id: typeof parsed.service_account_id === 'string' && parsed.service_account_id ? parsed.service_account_id : undefined,
      project_id: typeof parsed.project_id === 'string' && parsed.project_id ? parsed.project_id : undefined,
      ...(typeof parsed.owner === 'string' && parsed.owner ? {owner: parsed.owner} : {}),
    };
  } catch {
    return null;
  }
}

export function readCachedPersonalKey(expectedBaseURL, path = personalKeyPath) {
  const expectedOrigin = canonicalOrigin(expectedBaseURL);
  if (!expectedOrigin) return '';
  const record = readCachedPersonalKeyRecord(path);
  if (!record || record.origin !== expectedOrigin) return '';
  return record.key;
}

export function deleteCachedPersonalKey(path = personalKeyPath) {
  try {
    rmSync(path, {force: true});
  } catch {}
}

export const clearCachedPersonalKey = deleteCachedPersonalKey;

// Who a sign-in's access token is for: its organization and person. A key
// (cave_...) and an older token say neither.
function ownerOf(token) {
  try {
    const {oid, uid} = JSON.parse(Buffer.from(String(token).split('.')[0], 'base64url').toString('utf8'));
    return typeof oid === 'string' && typeof uid === 'string' ? `${oid}/${uid}` : undefined;
  } catch {
    return undefined;
  }
}

// Every sandbox key on this computer: code-key, and code-key-PROJECT for the
// projects used beside its own.
export function personalKeyPaths() {
  try {
    return readdirSync(cavemanHome).filter(name => /^code-key(-[a-f0-9-]+|-account)?$/.test(name)).map(name => join(cavemanHome, name));
  } catch {
    return [];
  }
}

// The credential sandbox commands use. Named explicitly (CAVE_TOKEN, a profile,
// an API key signed in with), it is used as it is. A browser sign-in uses a
// personal code:run key of the same person and project, made once for 30 days;
// one made for another account or project is never used in its place.
export async function personalKeyContext(context) {
  const ctx = await context();
  // Signed out, the saved code-key stands in (keyProject says whose), and it
  // works in its own project only. A key given explicitly is used as it is.
  if (ctx.keyProject && ctx.projectId && ctx.keyProject !== ctx.projectId && (ctx.profile ?? 'default') === 'default') {
    throw Object.assign(new CloudError('cave_project_required', `The key saved on this computer is for project ${ctx.keyProject}, not ${ctx.projectId}. Run cvm login to use another project.`, 2), {local: true});
  }
  if (!ctx.token || ctx.token.startsWith('cave_') || process.env.CAVE_TOKEN || process.env.CAVE_NO_AUTO_KEY || (ctx.profile ?? 'default') !== 'default') return ctx;
  const origin = canonicalOrigin(ctx.baseURL), owner = ownerOf(ctx.token);
  const fits = record => record?.origin === origin
    && (!ctx.projectId || !record.project_id || record.project_id === ctx.projectId)
    && (!record.owner || record.owner === owner);
  const beside = `${personalKeyPath}-${ctx.projectId ?? 'account'}`;
  for (const path of [personalKeyPath, beside]) {
    const record = readCachedPersonalKeyRecord(path);
    if (fits(record)) return {...ctx, token: record.key};
  }
  try {
    // A key already in code-key stays: after an agent's sign-up it is the only
    // credential of that organization.
    const keyPath = readCachedPersonalKeyRecord() ? beside : personalKeyPath;
    const minted = await bootstrapPersonalKey(async () => ctx, {save: true, expiresInDays: 30, projectId: ctx.projectId, keyPath});
    if (minted.full_key) return {...ctx, token: minted.full_key};
  } catch (err) {
    if (err?.httpStatus === 403 || ['cave_forbidden', 'cave_project_forbidden', 'cave_code_personal_key_browser_required'].includes(err?.code)) {
      const detail = err.message ? ` (${err.message})` : '';
      throw Object.assign(new CloudError(err.code || 'cave_forbidden', `Could not auto-bootstrap a personal code:run key${detail}. Ask an org admin with org:update to mint a code:run key or set CAVE_TOKEN=cave_live_....`, 3), {local: true});
    }
    if (err?.code === 'cave_project_required') {
      throw Object.assign(new CloudError('cave_project_required', 'Could not auto-bootstrap a personal code:run key: your account spans multiple projects. Run `cvm key quick --project UUID` or set CAVE_TOKEN=cave_live_....', 2), {local: true});
    }
  }
  return ctx;
}

export async function bootstrapPersonalKey(ctx, {save = true, expiresInDays = 30, projectId, keyPath = personalKeyPath} = {}) {
  const resolved = await ctx();
  validateBaseURL(resolved.baseURL);
  const requestedProjectId = projectId || resolved.projectId || '';
  const res = await apiReq(async () => resolved, 'POST', '/api/v1/code/service-accounts/personal-key', {
    name: 'cvm-quick-key',
    expires_in_days: expiresInDays,
    ...(requestedProjectId ? {project_id: requestedProjectId} : {}),
  });
  const fullKey = res?.key?.full_key || res?.key?.FullKey || '';
  const keyId = res?.key?.id || '';
  const serviceAccountId = res?.service_account?.id || '';
  const resolvedProjectId = res?.service_account?.project_id || requestedProjectId || '';
  if (save && fullKey) {
    writeCachedPersonalKey(resolved.baseURL, fullKey, {keyId, serviceAccountId, projectId: resolvedProjectId, owner: ownerOf(resolved.token), keyPath});
  }
  return {service_account: res.service_account, key_id: keyId || undefined, key_prefix: res?.key?.key_prefix, saved_to: save && fullKey ? keyPath : null, full_key: fullKey};
}

export async function keyCmd(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const sub = argv[0];
  const helpLine = 'cvm key quick [--project UUID] [--days 30] [--print] [--format json|table]';
  try {
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      process.stdout.write(`Usage: ${helpLine}\n`);
      return 0;
    }
    if (sub === 'quick') {
      const {values, positionals} = parseCLIArgs(argv.slice(1), {
        allowPositionals: true,
        options: {days: {type: 'string'}, project: {type: 'string'}, print: {type: 'boolean'}},
      }, helpLine);
      format = resolveFormat(values);
      if (values.help) {
        process.stdout.write(`Usage: ${helpLine}\n`);
        return 0;
      }
      if (positionals.length) throw usage(`Use: ${helpLine}`);
      const expiresInDays = values.days !== undefined ? parseIntFlag(values.days, '--days', {min: 1, max: 365}) : 30;
      if (values.project !== undefined && !UUID_RE.test(values.project)) {
        throw usage('--project must be a valid project UUID.');
      }
      const res = await bootstrapPersonalKey(context, {save: true, expiresInDays, projectId: values.project});
      const shown = values.print ? res : {service_account: res.service_account, key_id: res.key_id, key_prefix: res.key_prefix, saved_to: res.saved_to};
      const tableText = renderKVTable([
        ['key_id', res.key_id],
        ['key_prefix', res.key_prefix],
        ['service_account', res.service_account?.id],
        ['project_id', res.service_account?.project_id],
        ['saved_to', res.saved_to],
        ...(values.print ? [['full_key', res.full_key]] : []),
      ]);
      out(shown, format, tableText);
      return 0;
    }
    throw usage(`Use: ${helpLine}`);
  } catch (err) {
    return fail(err, format);
  }
}

export async function signupCmd(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const helpLine = 'cvm signup [--email you@company.com] [--agent NAME] --accept-terms [--instance URL] [--no-save] [--format json|table]';
  try {
    const {values, positionals} = parseCLIArgs(argv, {
      allowPositionals: true,
      options: {
        email: {type: 'string'},
        agent: {type: 'string'},
        'accept-terms': {type: 'boolean'},
        'terms-version': {type: 'string'},
        instance: {type: 'string'},
        'no-save': {type: 'boolean'},
      },
    }, helpLine);
    format = resolveFormat(values);
    if (values.help) {
      process.stdout.write(`Usage: ${helpLine}\n`);
      return 0;
    }
    if (positionals.length) throw usage(`Use: ${helpLine}`);
    const {baseURL: defaultBase} = await context();
    const baseURL = validateBaseURL(values.instance || process.env.CAVE_API_URL || defaultBase || 'https://api.caveman.so');
    const termsVersion = values['terms-version'] || (values['accept-terms'] ? '2026-10-21.1' : '');
    const res = await fetch(`${baseURL}/api/v1/agent/sign-up`, {
      method: 'POST',
      redirect: 'error',
      headers: {'content-type': 'application/json', 'x-cave-client': 'cvm'},
      body: JSON.stringify({
        ...(values.email ? {human_email: values.email} : {}),
        agent_name: values.agent || 'cvm-agent',
        accept_terms_version: termsVersion,
      }),
      signal: AbortSignal.timeout(30000),
    });
    const text = await readBoundedResponseText(res, MAX_RESPONSE_BYTES);
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = {raw: text}; }
    if (!res.ok) {
      const err = parsed?.error ?? {};
      throw Object.assign(new CloudError(err.code || `http_${res.status}`, err.message || `HTTP ${res.status}`, res.status === 400 ? 2 : res.status === 429 ? 7 : 1), {httpStatus: res.status});
    }
    let savedTo = null;
    if (!values['no-save'] && typeof parsed.api_key === 'string' && parsed.api_key.startsWith('cave_')) {
      writeCachedPersonalKey(baseURL, parsed.api_key, {
        keyId: parsed.key_id,
        serviceAccountId: parsed.service_account_id,
        projectId: parsed.project_id,
      });
      // Persist baseURL and projectId into cloud.json only when no browser login
      // (either tokenStore or legacy inline token, in cloud.json or legacy config.json)
      // owns the config — never hide a legacy login or rebind an inline token across instances.
      const readPath = activeConfigPath();
      const writePath = join(cavemanHome, 'cloud.json');
      let existing = {};
      try { existing = JSON.parse(readFileSync(readPath, 'utf8')); } catch {}
      const hasBrowserLogin = Boolean(
        existing.tokenStore ||
        (typeof existing.token === 'string' && existing.token.trim() !== ''),
      );
      if (!hasBrowserLogin) {
        const {token: _dropLegacyToken, ...cleanExisting} = existing;
        const nextCfg = {...cleanExisting, baseURL};
        if (parsed.project_id) nextCfg.projectId = parsed.project_id;
        else delete nextCfg.projectId;
        writePrivateAtomic(writePath, JSON.stringify(nextCfg, null, 2) + '\n');
      }
      savedTo = personalKeyPath;
    }
    const result = {...parsed, ...(savedTo ? {saved_key_to: savedTo} : {})};
    const tableText = renderKVTable([
      ['organization', parsed.organization_id],
      ['project', parsed.project_id],
      ['service_account', parsed.service_account_id],
      ['key_id', parsed.key_id],
      ['api_key', parsed.api_key],
      ['saved_key_to', savedTo],
      ['gateway_key', parsed.gateway_key ? `${parsed.gateway_key}  (export CAVE_API_KEY; shown once)` : undefined],
      ['status', parsed.status],
      ['claim_url', parsed.claim_url],
    ]);
    out(result, format, tableText);
    return 0;
  } catch (err) {
    return fail(err, format);
  }
}

export async function verifyCmd(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const helpLine = 'cvm verify SIX_DIGIT_OTP [--instance URL] [--format json|table]';
  try {
    const {values, positionals} = parseCLIArgs(argv, {
      allowPositionals: true,
      options: {
        instance: {type: 'string'},
      },
    }, helpLine);
    format = resolveFormat(values);
    if (values.help || !positionals[0]) {
      process.stdout.write(`Usage: ${helpLine}\n`);
      return values.help ? 0 : 2;
    }
    if (positionals.length !== 1) throw usage(`Use: ${helpLine}`);
    const verifyCtx = async () => {
      const ctx = await context();
      // Never route an explicit CAVE_TOKEN to an unrelated cached code-key origin.
      if (process.env.CAVE_TOKEN) {
        const tokenBase = values.instance
          ? validateBaseURL(values.instance)
          : process.env.CAVE_API_URL
            ? validateBaseURL(process.env.CAVE_API_URL)
            : ctx.baseURL;
        return {...ctx, baseURL: tokenBase, token: process.env.CAVE_TOKEN};
      }
      const cachedRecord = readCachedPersonalKeyRecord();
      const targetBase = values.instance
        ? validateBaseURL(values.instance)
        : process.env.CAVE_API_URL
          ? validateBaseURL(process.env.CAVE_API_URL)
          : (cachedRecord?.origin || ctx.baseURL);
      // Prefer the newly signed-up ~/.caveman/code-key for this origin even if a prior cvm login exists.
      const cached = readCachedPersonalKey(targetBase);
      if (cached) {
        return {...ctx, baseURL: targetBase, token: cached};
      }
      const sameOrigin = canonicalOrigin(ctx.baseURL) === canonicalOrigin(targetBase);
      return {...ctx, baseURL: targetBase, token: sameOrigin ? ctx.token : undefined};
    };
    const res = await apiReq(verifyCtx, 'POST', '/api/v1/agent/verify', {otp_code: positionals[0]});
    out(res, format, renderKVTable([['verified', String(Boolean(res.verified))], ['status', res.status], ['organization', res.organization_id]]));
    return 0;
  } catch (err) {
    return fail(err, format);
  }
}

export async function runBoxCmd(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const helpLine = 'cvm run-box [--sandbox ID] [--size 1cpu-2gb] [--network none|internet] [--image IMG] [--timeout 60] [--keep-alive] [--format json|table] [--cmd CMD | -- CMD...]';
  try {
    const {values, positionals} = parseCLIArgs(argv, {
      allowPositionals: true,
      options: {
        cmd: {type: 'string'},
        sandbox: {type: 'string'},
        name: {type: 'string'},
        size: {type: 'string'},
        network: {type: 'string'},
        image: {type: 'string'},
        timeout: {type: 'string'},
        'keep-alive': {type: 'boolean'},
      },
    }, helpLine);
    format = resolveFormat(values);
    // Preserve argument boundaries for multi-token positional commands (e.g.
    // `cvm run-box -- python3 -c 'print(sum(range(100)))'`) while letting a
    // single positional string or --cmd pass raw shell pipelines directly.
    const cmdText = (values.cmd || (positionals.length > 1 ? positionals.map(shellQuotePOSIX).join(' ') : (positionals[0] || ''))).trim();
    if (values.help || !cmdText) {
      process.stdout.write(`Usage: ${helpLine}\n`);
      return values.help ? 0 : 2;
    }
    const timeoutSeconds = values.timeout !== undefined ? parseIntFlag(values.timeout, '--timeout', {min: 1, max: 300}) : undefined;
    const body = {
      cmd: cmdText,
      ...(values.sandbox ? {sandbox_id: values.sandbox} : {}),
      ...(values.name ? {name: values.name} : {}),
      ...(values.size ? {size: values.size} : {}),
      ...(values.network ? {network: values.network} : {}),
      ...(values.image ? {image: values.image} : {}),
      ...(timeoutSeconds !== undefined ? {timeout_seconds: timeoutSeconds} : {}),
      ...(values['keep-alive'] ? {keep_alive: true} : {}),
    };
    // The answer comes when the command ends: its own limit (60 seconds unless
    // --timeout says otherwise), and two minutes for a sandbox to start.
    const res = await apiReq(() => personalKeyContext(context), 'POST', '/api/v1/code/computers/run', body, ((timeoutSeconds ?? 60) + 120) * 1000);
    out(res, format);
    return typeof res.exit_code === 'number' && res.exit_code !== 0 ? res.exit_code : 0;
  } catch (err) {
    return fail(err, format);
  }
}

const SKILL_ALIASES = {
  build: 'caveman-build',
  platform: 'caveman-build',
  sdk: 'caveman-build',
  sandbox: 'caveman-sandbox',
  sandboxes: 'caveman-sandbox',
  drive: 'caveman-drive',
  drives: 'caveman-drive',
  room: 'caveman-rooms',
  rooms: 'caveman-rooms',
  deploy: 'caveman-deploy',
  agents: 'caveman-deploy',
  app: 'caveman-apps',
  apps: 'caveman-apps',
  listener: 'caveman-listeners',
  listeners: 'caveman-listeners',
  workflow: 'caveman-workflows',
  workflows: 'caveman-workflows',
  stack: 'caveman-stacks',
  stacks: 'caveman-stacks',
};

export async function skillsCmd(argv) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const sub = argv[0];
  const helpLine = 'cvm skills list [--format json|table] | cvm skills add <build|sandbox|drive|rooms|deploy|apps|listeners|workflows|stacks|all> [--dir PATH] [--format json|table]';
  try {
    if (!sub || sub === 'list' || sub === '--help' || sub === '-h' || sub === 'help') {
      const {values, positionals} = parseCLIArgs(sub === 'list' ? argv.slice(1) : [], {allowPositionals: true}, helpLine);
      format = resolveFormat(values);
      if (sub === '--help' || sub === '-h' || sub === 'help' || values.help) {
        process.stdout.write(`Usage: ${helpLine}\n`);
        return 0;
      }
      if (positionals.length) throw usage(`Use: ${helpLine}`);
      out({skills: focusedSkills, aliases: SKILL_ALIASES}, format);
      return 0;
    }
    if (sub === 'add') {
      const {values, positionals} = parseCLIArgs(argv.slice(1), {
        allowPositionals: true,
        options: {dir: {type: 'string'}},
      }, 'cvm skills add <build|sandbox|drive|rooms|deploy|apps|listeners|workflows|stacks|all> [--dir PATH] [--format json|table]');
      format = resolveFormat(values);
      if (values.help) {
        process.stdout.write('Usage: cvm skills add <build|sandbox|drive|rooms|deploy|apps|listeners|workflows|stacks|all> [--dir PATH] [--format json|table]\n');
        return 0;
      }
      const target = positionals[0];
      if (!target || positionals.length > 1) throw usage('Use: cvm skills add <build|sandbox|drive|rooms|deploy|apps|listeners|workflows|stacks|all> [--dir PATH]');
      if (/[/\\\0]|\.\./.test(target)) throw usage(`Invalid skill name ${target}.`);
      const resolvedId = Object.hasOwn(SKILL_ALIASES, target) ? SKILL_ALIASES[target] : target;
      const wanted = target === 'all' ? focusedSkills : [resolvedId];
      if (!wanted.every(id => skills.includes(id) && !/[/\\\0]|\.\./.test(id))) {
        throw usage(`Unknown skill ${target}. Available: ${Object.keys(SKILL_ALIASES).join(', ')}, all`);
      }
      if (values.dir !== undefined) {
        if (!values.dir.trim() || values.dir.includes('\0')) throw usage('Invalid --dir path.');
      }
      const targets = values.dir ? [resolve(values.dir)] : Object.values(skillRoots).map(r => resolve(r));
      // The install `cvm setup` makes: marked as cvm's, so an upgrade refreshes
      // it and `cvm setup --remove` takes it back; a folder of that name cvm
      // did not install is left alone.
      const installed = [], refused = [];
      for (const id of wanted) {
        const left = [];
        for (const base of targets) {
          const dest = resolve(base, id);
          if (dest === base || !dest.startsWith(base + sep)) {
            left.push({path: dest, reason: 'target escapes skills directory'});
            continue;
          }
          let destStat = null;
          try {
            destStat = lstatSync(dest);
          } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
          }
          if (destStat?.isSymbolicLink()) {
            left.push({path: dest, reason: 'refusing to overwrite symlink target'});
            continue;
          }
          if (existsSync(base)) {
            const realBase = realpathSync(base);
            if (destStat) {
              const realDest = realpathSync(dest);
              if (realDest === realBase || !realDest.startsWith(realBase + sep)) {
                left.push({path: dest, reason: 'resolved path escapes skills directory'});
                continue;
              }
            }
          }
          const reason = installSkill(dest);
          if (reason) left.push({path: dest, reason});
        }
        refused.push(...left);
        if (!left.length) installed.push(id);
      }
      out({ok: !refused.length, installed, targets, ...(refused.length ? {refused} : {})}, format);
      return refused.length ? 1 : 0;
    }
    throw usage(`Use: ${helpLine}`);
  } catch (err) {
    return fail(err, format);
  }
}

function parseManifestFlag(raw) {
  const text = String(raw ?? '').trim();
  const payload = text.startsWith('@') ? readTextFileFlag(text.slice(1), '--manifest') : text;
  const parsed = parseJSONFlag(payload, '--manifest');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw usage('--manifest must be a JSON object.');
  }
  return parsed;
}

function parseAppBindingsFlag(rawList) {
  const bindings = {};
  for (const raw of rawList ?? []) {
    const eq = String(raw).indexOf('=');
    const rhs = eq > 0 ? String(raw).slice(eq + 1) : '';
    const colon = rhs.indexOf(':');
    const name = eq > 0 ? String(raw).slice(0, eq).trim() : '';
    const connector = colon > 0 ? rhs.slice(0, colon).trim() : '';
    const tool = colon > 0 ? rhs.slice(colon + 1).trim() : '';
    if (!name || !connector || !tool) {
      throw usage(`Invalid --binding ${raw}. Expected NAME=CONNECTOR:TOOL (e.g. zones=cloudflare:list_zones).`);
    }
    bindings[name] = {connector, tool};
  }
  return bindings;
}

export async function appsCmd(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const sub = argv[0], rest = argv.slice(1);
  const topUsage = 'cvm apps list|create|update|permissions|approve|revoke|launch|fork|token|archive [--format json|table]';
  try {
    if (sub === '--help' || sub === '-h' || sub === 'help') {
      process.stdout.write(`Usage: ${topUsage}\n`);
      return 0;
    }
    if (!sub || sub === 'list') {
      const {values, positionals} = parseCLIArgs(sub ? rest : [], {allowPositionals: true}, 'cvm apps list [--format json|table]');
      format = resolveFormat(values);
      if (values.help) { process.stdout.write('Usage: cvm apps list [--format json|table]\n'); return 0; }
      if (positionals.length) throw usage('Use: cvm apps list [--format json|table]');
      out(await apiReq(context, 'GET', '/api/v1/code/apps'), format);
      return 0;
    }
    if (sub === 'create') {
      const line = 'cvm apps create SLUG --kind drive_static|drive_web|sandbox_port|json_ui [--name NAME] [--description TEXT] [--visibility org|private|public] [--drive NAME] [--folder DIR] [--entry FILE] [--runtime bundler] [--pinned-seq N] [--computer ID --port N] [--scope S]... [--binding NAME=CONNECTOR:TOOL]... [--manifest JSON|@FILE] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {
          name: {type: 'string'},
          description: {type: 'string'},
          visibility: {type: 'string'},
          kind: {type: 'string'},
          drive: {type: 'string'},
          folder: {type: 'string'},
          entry: {type: 'string'},
          runtime: {type: 'string'},
          'pinned-seq': {type: 'string'},
          computer: {type: 'string'},
          port: {type: 'string'},
          scope: {type: 'string', multiple: true},
          binding: {type: 'string', multiple: true},
          manifest: {type: 'string'},
        },
      }, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      const port = values.port !== undefined ? parseIntFlag(values.port, '--port', {min: 1, max: 65535}) : undefined;
      const pinnedSeq = values['pinned-seq'] !== undefined ? parseIntFlag(values['pinned-seq'], '--pinned-seq', {min: 1}) : undefined;
      const manifest = values.manifest !== undefined ? parseManifestFlag(values.manifest) : {};
      if (values.binding?.length) {
        manifest.connectors = {...(manifest.connectors ?? {}), ...parseAppBindingsFlag(values.binding)};
      }
      if (values.runtime) manifest.runtime = values.runtime;
      const hasConnectors = Boolean(manifest.connectors && Object.keys(manifest.connectors).length > 0);
      if (values.scope?.length) {
        manifest.scopes = values.scope;
      } else if (!Array.isArray(manifest.scopes) || manifest.scopes.length === 0) {
        manifest.scopes = hasConnectors ? ['drive:read', 'connector:read'] : ['drive:read'];
      }
      out(await apiReq(context, 'POST', '/api/v1/code/apps', {
        slug: positionals[0], name: values.name || positionals[0], kind: values.kind || 'drive_static',
        ...(values.description !== undefined ? {description: values.description} : {}),
        ...(values.visibility !== undefined ? {visibility: values.visibility} : {}),
        drive: values.drive || '', drive_folder: values.folder || '', entry_file: values.entry || '',
        ...(pinnedSeq !== undefined ? {pinned_drive_seq: pinnedSeq} : {}),
        computer_id: values.computer || '', ...(port !== undefined ? {port} : {}),
        manifest,
      }), format);
      return 0;
    }
    if (sub === 'update') {
      const line = 'cvm apps update APP [--name NAME] [--description TEXT] [--visibility org|private|public] [--drive NAME] [--folder DIR] [--entry FILE] [--pinned-seq N] [--pin-latest] [--manifest JSON|@FILE] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {
          name: {type: 'string'},
          description: {type: 'string'},
          visibility: {type: 'string'},
          drive: {type: 'string'},
          folder: {type: 'string'},
          entry: {type: 'string'},
          'pinned-seq': {type: 'string'},
          'pin-latest': {type: 'boolean'},
          manifest: {type: 'string'},
        },
      }, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      const pinnedSeq = values['pinned-seq'] !== undefined ? parseIntFlag(values['pinned-seq'], '--pinned-seq', {min: 1}) : undefined;
      const body = {
        ...(values.name !== undefined ? {name: values.name} : {}),
        ...(values.description !== undefined ? {description: values.description} : {}),
        ...(values.visibility !== undefined ? {visibility: values.visibility} : {}),
        ...(values.drive !== undefined ? {drive: values.drive} : {}),
        ...(values.folder !== undefined ? {drive_folder: values.folder} : {}),
        ...(values.entry !== undefined ? {entry_file: values.entry} : {}),
        ...(pinnedSeq !== undefined ? {pinned_drive_seq: pinnedSeq} : {}),
        ...(values['pin-latest'] ? {pin_latest_drive: true} : {}),
        ...(values.manifest !== undefined ? {manifest: parseManifestFlag(values.manifest)} : {}),
      };
      out(await apiReq(context, 'PATCH', `/api/v1/code/apps/${encodeURIComponent(positionals[0])}`, body), format);
      return 0;
    }
    if (sub === 'permissions') {
      const line = 'cvm apps permissions APP [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      const res = await apiReq(context, 'GET', `/api/v1/code/apps/${encodeURIComponent(positionals[0])}/permissions`);
      const tableText = renderKVTable([
        ['app', res.slug || res.app_id],
        ['revision_id', res.revision_id],
        ['visibility', res.visibility],
        ['pinned_drive_seq', res.pinned_drive_seq ?? 'unpinned'],
        ['needs_approval', String(Boolean(res.needs_approval))],
        ['review_digest', res.review_digest],
        ['bindings', String((res.bindings ?? []).length)],
        ...(res.needs_approval && res.review_digest
          ? [['approve_cmd', `cvm apps approve ${res.slug || positionals[0]} --digest ${res.review_digest}`]]
          : []),
      ]);
      out(res, format, tableText);
      return 0;
    }
    if (sub === 'approve') {
      const line = 'cvm apps approve APP --digest REVIEW_DIGEST [--binding NAME]... [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {digest: {type: 'string'}, binding: {type: 'string', multiple: true}},
      }, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1 || !values.digest?.trim()) throw usage(`Use: ${line}`);
      const body = {
        review_digest: values.digest.trim(),
        ...(values.binding?.length ? {bindings: values.binding} : {}),
      };
      out(await apiReq(context, 'POST', `/api/v1/code/apps/${encodeURIComponent(positionals[0])}/grants`, body), format);
      return 0;
    }
    if (sub === 'revoke') {
      const line = 'cvm apps revoke APP [--binding NAME] [--connector NAME] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {binding: {type: 'string'}, connector: {type: 'string'}},
      }, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      const body = {
        ...(values.binding ? {binding: values.binding} : {}),
        ...(values.connector ? {connector: values.connector} : {}),
      };
      out(await apiReq(context, 'POST', `/api/v1/code/apps/${encodeURIComponent(positionals[0])}/grants/revoke`, body), format);
      return 0;
    }
    if (sub === 'launch') {
      const line = 'cvm apps launch APP [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      out(await apiReq(context, 'POST', `/api/v1/code/apps/${encodeURIComponent(positionals[0])}/launch`, {}), format);
      return 0;
    }
    if (sub === 'fork') {
      const line = 'cvm apps fork SOURCE_APP NEW_SLUG [--name NAME] [--drive NAME] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true, options: {name: {type: 'string'}, drive: {type: 'string'}}}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 2) throw usage(`Use: ${line}`);
      out(await apiReq(context, 'POST', `/api/v1/code/apps/${encodeURIComponent(positionals[0])}/fork`, {
        slug: positionals[1], name: values.name || '', drive_name: values.drive || '',
      }), format);
      return 0;
    }
    if (sub === 'token') {
      const line = 'cvm apps token APP [--ttl 3600] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true, options: {ttl: {type: 'string'}}}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      const ttl = values.ttl !== undefined ? parseIntFlag(values.ttl, '--ttl', {min: 1, max: 31536000}) : undefined;
      out(await apiReq(context, 'POST', `/api/v1/code/apps/${encodeURIComponent(positionals[0])}/token`, ttl !== undefined ? {ttl_seconds: ttl} : {}), format);
      return 0;
    }
    if (sub === 'archive') {
      const line = 'cvm apps archive APP [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      out(await apiReq(context, 'POST', `/api/v1/code/apps/${encodeURIComponent(positionals[0])}/archive`, {}), format);
      return 0;
    }
    throw usage(`Use: ${topUsage}`);
  } catch (err) {
    return fail(err, format);
  }
}

export async function listenersCmd(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const sub = argv[0], rest = argv.slice(1);
  const topUsage = 'cvm listeners list|create|pause|resume|ingest|events|stats|delete [--format json|table]';
  try {
    if (sub === '--help' || sub === '-h' || sub === 'help') {
      process.stdout.write(`Usage: ${topUsage}\n`);
      return 0;
    }
    if (!sub || sub === 'list') {
      const {values, positionals} = parseCLIArgs(sub ? rest : [], {allowPositionals: true}, 'cvm listeners list [--format json|table]');
      format = resolveFormat(values);
      if (values.help) { process.stdout.write('Usage: cvm listeners list [--format json|table]\n'); return 0; }
      if (positionals.length) throw usage('Use: cvm listeners list [--format json|table]');
      out(await apiReq(context, 'GET', '/api/v1/code/listeners'), format);
      return 0;
    }
    if (sub === 'create') {
      const line = 'cvm listeners create NAME --source webhook --target-kind room_post|session_wake|deployment|workflow --target ID [--filter JSON] [--filter-kind KIND] [--ttl SECONDS] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {source: {type: 'string'}, filter: {type: 'string'}, 'filter-kind': {type: 'string'}, target: {type: 'string'}, 'target-kind': {type: 'string'}, ttl: {type: 'string'}},
      }, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1 || !values.target || !values['target-kind']) {
        throw usage(`Use: ${line}`);
      }
      const filterSpec = values.filter !== undefined ? parseJSONFlag(values.filter, '--filter') : {};
      const ttl = values.ttl !== undefined ? parseIntFlag(values.ttl, '--ttl', {min: 1, max: 31536000}) : undefined;
      out(await apiReq(context, 'POST', '/api/v1/code/listeners', {
        name: positionals[0], source_kind: values.source || 'webhook', filter_kind: values['filter-kind'] || 'expression',
        filter_spec: filterSpec,
        target_kind: values['target-kind'], target_id: values.target,
        ...(ttl !== undefined ? {ttl_seconds: ttl} : {}),
      }), format);
      return 0;
    }
    if (sub === 'pause' || sub === 'resume') {
      const line = `cvm listeners ${sub} NAME [--format json|table]`;
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      out(await apiReq(context, 'POST', `/api/v1/code/listeners/${encodeURIComponent(positionals[0])}/${sub}`, {}), format);
      return 0;
    }
    if (sub === 'stats' || sub === 'events') {
      const line = `cvm listeners ${sub} NAME [--format json|table]`;
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      out(await apiReq(context, 'GET', `/api/v1/code/listeners/${encodeURIComponent(positionals[0])}/${sub}`), format);
      return 0;
    }
    if (sub === 'ingest') {
      const line = 'cvm listeners ingest NAME JSON_PAYLOAD [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length < 2) throw usage(`Use: ${line}`);
      const payload = parseJSONFlag(positionals.slice(1).join(' '), 'JSON_PAYLOAD');
      out(await apiReq(context, 'POST', `/api/v1/code/listeners/${encodeURIComponent(positionals[0])}/ingest`, payload), format);
      return 0;
    }
    if (sub === 'delete') {
      const line = 'cvm listeners delete NAME [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      out(await apiReq(context, 'DELETE', `/api/v1/code/listeners/${encodeURIComponent(positionals[0])}`), format);
      return 0;
    }
    throw usage(`Use: ${topUsage}`);
  } catch (err) {
    return fail(err, format);
  }
}

export async function workflowsCmd(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const sub = argv[0], rest = argv.slice(1);
  const topUsage = 'cvm workflows list|create|run|get [--format json|table]\nControl-plane workflow/agent operations: cvm workflows list_agents|create_agent|get_agent|update_agent|update|list_fingerprints';
  try {
    if (sub === '--help' || sub === '-h' || sub === 'help') {
      process.stdout.write(`Usage: ${topUsage}\n`);
      return 0;
    }
    if (!sub || sub === 'list') {
      const {values, positionals} = parseCLIArgs(sub ? rest : [], {allowPositionals: true}, 'cvm workflows list [--format json|table]');
      format = resolveFormat(values);
      if (values.help) { process.stdout.write('Usage: cvm workflows list [--format json|table]\n'); return 0; }
      if (positionals.length) throw usage('Use: cvm workflows list [--format json|table]');
      out(await apiReq(context, 'GET', '/api/v1/code/workflows'), format);
      return 0;
    }
    if (sub === 'create') {
      const line = 'cvm workflows create NAME [--project UUID] [--runtime declarative|typescript|python|go] [--manifest JSON|@FILE] [--entry-code FILE] [--drive NAME --path FILE] [--description TEXT] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {
          project: {type: 'string'},
          runtime: {type: 'string'},
          drive: {type: 'string'},
          path: {type: 'string'},
          description: {type: 'string'},
          manifest: {type: 'string'},
          'entry-code': {type: 'string'},
        },
      }, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      if (values.project !== undefined && !UUID_RE.test(values.project)) {
        throw usage('--project must be a valid project UUID.');
      }
      const runtime = values.runtime || 'declarative';
      if (!WORKFLOW_RUNTIMES.includes(runtime)) {
        throw usage(`--runtime must be one of: ${WORKFLOW_RUNTIMES.join(', ')}.`);
      }
      let manifest;
      if (values.manifest !== undefined) {
        const rawManifest = values.manifest.startsWith('@')
          ? readTextFileFlag(values.manifest.slice(1), '--manifest')
          : values.manifest;
        manifest = parseJSONFlag(rawManifest, '--manifest');
      }
      let entryCode = values['entry-code'] !== undefined ? readTextFileFlag(values['entry-code'], '--entry-code') : undefined;
      // runDeclarativeWorkflow executes steps from entry_code; populate it from --manifest when omitted.
      if (runtime === 'declarative' && entryCode === undefined && manifest !== undefined) {
        entryCode = JSON.stringify(manifest);
      }
      const resolvedCtx = await context();
      const projectId = values.project || resolvedCtx.projectId || '';
      out(await apiReq(async () => resolvedCtx, 'POST', '/api/v1/code/workflows', {
        name: positionals[0],
        runtime,
        ...(projectId ? {project_id: projectId} : {}),
        source_drive: values.drive || '',
        source_path: values.path || '',
        description: values.description || '',
        ...(manifest !== undefined ? {manifest} : {}),
        ...(entryCode !== undefined ? {entry_code: entryCode} : {}),
      }), format);
      return 0;
    }
    if (sub === 'run') {
      const line = 'cvm workflows run NAME [--input JSON] [--idempotency-key KEY] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true, options: {input: {type: 'string'}, 'idempotency-key': {type: 'string'}}}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      const input = values.input !== undefined ? parseJSONFlag(values.input, '--input') : undefined;
      out(await apiReq(context, 'POST', `/api/v1/code/workflows/${encodeURIComponent(positionals[0])}/runs`, {
        ...(input !== undefined ? {input} : {}),
        ...(values['idempotency-key'] ? {idempotency_key: values['idempotency-key']} : {}),
      }), format);
      return 0;
    }
    if (sub === 'get') {
      const line = 'cvm workflows get RUN_ID [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      out(await apiReq(context, 'GET', `/api/v1/code/workflows/runs/${encodeURIComponent(positionals[0])}`), format);
      return 0;
    }
    throw usage(`Use: ${topUsage}`);
  } catch (err) {
    return fail(err, format);
  }
}

export async function poolsCmd(argv, {context}) {
  let format = process.stdout.isTTY ? 'table' : 'json';
  const sub = argv[0], rest = argv.slice(1);
  const topUsage = 'cvm pools list|create|computers|archive [--format json|table]';
  try {
    if (sub === '--help' || sub === '-h' || sub === 'help') {
      process.stdout.write(`Usage: ${topUsage}\n`);
      return 0;
    }
    if (!sub || sub === 'list') {
      const {values, positionals} = parseCLIArgs(sub ? rest : [], {allowPositionals: true}, 'cvm pools list [--format json|table]');
      format = resolveFormat(values);
      if (values.help) { process.stdout.write('Usage: cvm pools list [--format json|table]\n'); return 0; }
      if (positionals.length) throw usage('Use: cvm pools list [--format json|table]');
      out(await apiReq(context, 'GET', '/api/v1/code/computer-pools'), format);
      return 0;
    }
    if (sub === 'create') {
      const line = 'cvm pools create NAME [--size 2cpu-4gb] [--network internet|none] [--min-warm 2] [--max-size 16] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {
        allowPositionals: true,
        options: {size: {type: 'string'}, network: {type: 'string'}, 'min-warm': {type: 'string'}, 'max-size': {type: 'string'}},
      }, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      const minWarm = values['min-warm'] !== undefined ? parseIntFlag(values['min-warm'], '--min-warm', {min: 0, max: 10000}) : 0;
      const maxSize = values['max-size'] !== undefined ? parseIntFlag(values['max-size'], '--max-size', {min: 1, max: 10000}) : 16;
      if (minWarm > maxSize) throw usage('--min-warm cannot exceed --max-size.');
      out(await apiReq(context, 'POST', '/api/v1/code/computer-pools', {
        name: positionals[0], size: values.size || '2cpu-4gb', network: values.network || 'internet',
        min_warm: minWarm,
        max_size: maxSize,
      }), format);
      return 0;
    }
    if (sub === 'computers') {
      const line = 'cvm pools computers [--scope SCOPE] [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true, options: {scope: {type: 'string'}}}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length) throw usage(`Use: ${line}`);
      const qs = values.scope ? `?scope=${encodeURIComponent(values.scope)}` : '';
      out(await apiReq(context, 'GET', `/api/v1/code/computers/unified${qs}`), format);
      return 0;
    }
    if (sub === 'archive') {
      const line = 'cvm pools archive POOL [--format json|table]';
      const {values, positionals} = parseCLIArgs(rest, {allowPositionals: true}, line);
      format = resolveFormat(values);
      if (values.help) { process.stdout.write(`Usage: ${line}\n`); return 0; }
      if (positionals.length !== 1) throw usage(`Use: ${line}`);
      out(await apiReq(context, 'POST', `/api/v1/code/computer-pools/${encodeURIComponent(positionals[0])}/archive`, {}), format);
      return 0;
    }
    throw usage(`Use: ${topUsage}`);
  } catch (err) {
    return fail(err, format);
  }
}
