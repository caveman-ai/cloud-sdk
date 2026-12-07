// `cvm stack <export|plan|apply|status|approve|rollback|pause|resume|list|revisions>`:
// Agent Stacks, infrastructure as code for agent systems. Compiles a stack file or folder with
// relative-path wiring into one canonical `caveman.stack.v1` manifest, plans it against live
// state with the server's taint and spend proof, applies it all or nothing behind a
// `caveman-lock.json`, and graduates primitives built one at a time via `export`.
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {basename, dirname, extname, join, resolve, sep} from 'node:path';
import {parseArgs} from 'node:util';
import {CloudClient, CloudError, inertJSON} from '../dist/cloud-client.mjs';
import {clean, failure, table} from './deploy.mjs';

const own = (code, message, exit = 2) => Object.assign(new CloudError(code, message, exit), {local: true});
const usage = message => own('cave_usage', message, 2);
const enc = encodeURIComponent;
const STACK_SCHEMA = 'caveman.stack.v1';
const PLAN_SCHEMA = 'caveman.stack.plan.v1';
const LOCK_SCHEMA = 'caveman.stack.lock.v1';
const LOCK_FILE = 'caveman-lock.json';
const STACK_USAGE = 'cvm stack <export|plan|apply|status|approve|rollback|pause|resume|list|revisions> [ARGS] [--format json|table]';

const RESOURCE_DIRS = [
  ['drives', 'drive', 'name'],
  ['pools', 'pool', 'name'],
  ['rooms', 'room', 'slug'],
  ['listeners', 'listener', 'name'],
  ['apps', 'app', 'slug'],
  ['workflows', 'workflow', 'name'],
  ['deployments', 'deployment', 'name'],
];

// Strips `# ...` YAML comments only when outside single or double quotes.
function stripYAMLComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

// Finds the first unquoted YAML mapping separator (`:` followed by space or EOL).
function splitMappingKeyValue(text) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ':' && (i === text.length - 1 || /\s/.test(text[i + 1]))) {
      const rawKey = text.slice(0, i).trim();
      if (!rawKey) return null;
      const key = ((rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'")))
        ? rawKey.slice(1, -1)
        : rawKey;
      return {key, val: text.slice(i + 1).trim()};
    }
  }
  return null;
}

function isListLine(text) {
  return text === '-' || text.startsWith('- ');
}

// Splits a flow array `[...]` respecting single/double quotes and nested brackets.
function splitFlowItems(inner) {
  const parts = [];
  let cur = '';
  let quote = null;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote === '"') {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          cur += "'";
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '[' || ch === '{') {
      depth++;
      cur += ch;
    } else if (ch === ']' || ch === '}') {
      depth--;
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== '') parts.push(cur);
  return parts;
}

// Minimal deterministic YAML subset parser (objects, nested maps, string/number/boolean scalars,
// inline arrays `[a, b]`, indented & same-indent block lists `- item`) with zero npm deps.
export function parseSimpleYAML(text, filePath = '<inline>') {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      throw usage(`Invalid JSON in ${filePath}: ${err.message}`);
    }
  }
  const rawLines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx];
    if (/^\t/.test(line) || /^ +\t/.test(line)) {
      throw usage(`${filePath}:${idx + 1}: tabs are not allowed in YAML indentation.`);
    }
    const stripped = stripYAMLComment(line);
    if (!stripped.trim()) continue;
    const indent = stripped.match(/^ */)[0].length;
    lines.push({indent, text: stripped.trim(), lineNo: idx + 1});
  }
  if (lines.length === 0) return {};

  const parseScalar = raw => {
    const v = raw.trim();
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (v === 'null' || v === '~') return null;
    if (/^-?\d+$/.test(v)) return Number.parseInt(v, 10);
    if (/^-?\d+\.\d+$/.test(v)) return Number.parseFloat(v);
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      try {
        return JSON.parse(v);
      } catch {
        return v.slice(1, -1);
      }
    }
    if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
      return v.slice(1, -1).replace(/''/g, "'");
    }
    if ((v.startsWith('[') && v.endsWith(']')) || (v.startsWith('{') && v.endsWith('}'))) {
      try {
        return JSON.parse(v);
      } catch {
        if (v.startsWith('[') && v.endsWith(']')) {
          const inner = v.slice(1, -1).trim();
          return inner ? splitFlowItems(inner).map(part => parseScalar(part)) : [];
        }
      }
    }
    return v;
  };

  let pos = 0;
  const parseBlock = minIndent => {
    if (pos >= lines.length) return {};
    if (isListLine(lines[pos].text)) {
      const arr = [];
      const listIndent = lines[pos].indent;
      if (listIndent < minIndent) return arr;
      while (pos < lines.length && lines[pos].indent === listIndent && isListLine(lines[pos].text)) {
        const rest = lines[pos].text === '-' ? '' : lines[pos].text.slice(2).trim();
        const itemLineNo = lines[pos].lineNo;
        pos++;
        if (!rest) {
          if (pos < lines.length && lines[pos].indent > listIndent) {
            arr.push(parseBlock(lines[pos].indent));
          } else {
            arr.push(null);
          }
          continue;
        }
        const kv = splitMappingKeyValue(rest);
        if (kv) {
          const item = {};
          if (kv.val === '') {
            if (pos < lines.length && lines[pos].indent > listIndent) {
              item[kv.key] = parseBlock(lines[pos].indent);
            } else {
              item[kv.key] = {};
            }
          } else {
            item[kv.key] = parseScalar(kv.val);
          }
          while (pos < lines.length && lines[pos].indent > listIndent) {
            const sub = lines[pos];
            const subKV = splitMappingKeyValue(sub.text);
            if (!subKV) throw usage(`${filePath}:${sub.lineNo}: expected key: value inside list item (started at line ${itemLineNo}).`);
            pos++;
            if (subKV.val === '') {
              if (pos < lines.length && (lines[pos].indent > sub.indent || (lines[pos].indent === sub.indent && isListLine(lines[pos].text)))) {
                item[subKV.key] = parseBlock(lines[pos].indent);
              } else {
                item[subKV.key] = {};
              }
            } else {
              item[subKV.key] = parseScalar(subKV.val);
            }
          }
          arr.push(item);
        } else {
          arr.push(parseScalar(rest));
        }
      }
      return arr;
    }
    const obj = {};
    const baseIndent = lines[pos].indent;
    if (baseIndent < minIndent) return obj;
    while (pos < lines.length && lines[pos].indent === baseIndent && !isListLine(lines[pos].text)) {
      const cur = lines[pos];
      const kv = splitMappingKeyValue(cur.text);
      if (!kv) throw usage(`${filePath}:${cur.lineNo}: expected key: value.`);
      pos++;
      if (kv.val === '') {
        if (pos < lines.length && (lines[pos].indent > baseIndent || (lines[pos].indent === baseIndent && isListLine(lines[pos].text)))) {
          obj[kv.key] = parseBlock(lines[pos].indent);
        } else {
          obj[kv.key] = {};
        }
      } else {
        obj[kv.key] = parseScalar(kv.val);
      }
    }
    return obj;
  };
  const result = parseBlock(0);
  if (pos < lines.length) {
    throw usage(`${filePath}:${lines[pos].lineNo}: unexpected YAML syntax or indentation near "${lines[pos].text}".`);
  }
  return result;
}

function assertInsideRoot(realRoot, targetPath, label = targetPath) {
  let realTarget;
  try {
    realTarget = realpathSync(targetPath);
  } catch (err) {
    throw usage(`Cannot resolve ${label}: ${err.message}`);
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw usage(`${label}: path resolves outside stack root (${realRoot}). Symlinks escaping the stack directory are refused.`);
  }
  return realTarget;
}

function readStructuredFile(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const ext = extname(filePath).toLowerCase();
  if (ext === '.json') {
    try {
      return JSON.parse(raw);
    } catch (err) {
      throw usage(`Invalid JSON in ${filePath}: ${err.message}`);
    }
  }
  if (ext === '.md') {
    const cleanText = raw.replace(/^\uFEFF/, '');
    const m = cleanText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) throw usage(`${filePath}: Markdown resource requires YAML frontmatter delimited by ---.`);
    return parseSimpleYAML(m[1], filePath);
  }
  return parseSimpleYAML(raw, filePath);
}

// Resolves relative file paths (e.g. "../drives/kb.yaml" or "room:../rooms/triage.yaml")
// to the target resource's canonical name/slug, verifying the referenced resource kind matches.
function resolveRelativeRef(rawRef, fromFile, fileIndex, expectedKind) {
  if (typeof rawRef !== 'string') return rawRef;
  const trimmed = rawRef.trim();
  if (!trimmed) return trimmed;
  const prefixMatch = trimmed.match(/^(room|listener):(.+)$/);
  if (prefixMatch) {
    const resolved = resolveRelativeRef(prefixMatch[2], fromFile, fileIndex, prefixMatch[1]);
    return `${prefixMatch[1]}:${resolved}`;
  }
  if (!trimmed.startsWith('./') && !trimmed.startsWith('../') && !/\.(yaml|yml|json|md)$/i.test(trimmed)) {
    return trimmed;
  }
  const abs = resolve(dirname(fromFile), trimmed);
  const hit = fileIndex.get(abs);
  if (!hit) {
    throw usage(`${fromFile}: relative reference "${trimmed}" does not match any resource file in this stack.`);
  }
  if (expectedKind && hit.kind !== expectedKind) {
    throw usage(`${fromFile}: relative reference "${trimmed}" points to a ${hit.kind} (${hit.name}), expected ${expectedKind}.`);
  }
  return hit.name;
}

function resolveSpecRefs(dirName, spec, sourceFile, fileIndex) {
  if (!spec || typeof spec !== 'object') return;
  if (dirName === 'pools' && Array.isArray(spec.warm_follow)) {
    spec.warm_follow = spec.warm_follow.map(r => resolveRelativeRef(r, sourceFile, fileIndex));
  }
  if (dirName === 'rooms' && Array.isArray(spec.watchers)) {
    spec.watchers = spec.watchers.map(w => {
      const targetKind = w?.target_kind === 'workflow' ? 'workflow' : 'deployment';
      return {...w, target: resolveRelativeRef(w.target, sourceFile, fileIndex, targetKind)};
    });
  }
  if (dirName === 'listeners') {
    if (spec.target) {
      const targetKind = spec.target_kind === 'room_post' ? 'room' : spec.target_kind === 'workflow' ? 'workflow' : 'deployment';
      spec.target = resolveRelativeRef(spec.target, sourceFile, fileIndex, targetKind);
    }
    if (spec.source_ref) {
      const sourceKind = spec.source_kind === 'room' ? 'room' : spec.source_kind === 'drive_changes' ? 'drive' : undefined;
      spec.source_ref = resolveRelativeRef(spec.source_ref, sourceFile, fileIndex, sourceKind);
    }
  }
  if (dirName === 'apps') {
    if (spec.drive) spec.drive = resolveRelativeRef(spec.drive, sourceFile, fileIndex, 'drive');
    if (spec.manifest?.rooms) spec.manifest.rooms = spec.manifest.rooms.map(r => resolveRelativeRef(r, sourceFile, fileIndex, 'room'));
    if (spec.manifest?.deployments) spec.manifest.deployments = spec.manifest.deployments.map(d => resolveRelativeRef(d, sourceFile, fileIndex, 'deployment'));
  }
  if (dirName === 'workflows' && spec.source_drive) {
    spec.source_drive = resolveRelativeRef(spec.source_drive, sourceFile, fileIndex, 'drive');
  }
  if (dirName === 'deployments') {
    if (spec.pool) spec.pool = resolveRelativeRef(spec.pool, sourceFile, fileIndex, 'pool');
    if (Array.isArray(spec.emits_to_rooms)) {
      spec.emits_to_rooms = spec.emits_to_rooms.map(r => resolveRelativeRef(r, sourceFile, fileIndex, 'room'));
    }
    if (spec.drives && typeof spec.drives === 'object') {
      const nextDrives = {};
      for (const [mountPath, mt] of Object.entries(spec.drives)) {
        if (typeof mt === 'string') {
          nextDrives[mountPath] = {drive: resolveRelativeRef(mt, sourceFile, fileIndex, 'drive')};
        } else {
          nextDrives[mountPath] = {...mt, drive: resolveRelativeRef(mt.drive, sourceFile, fileIndex, 'drive')};
        }
      }
      spec.drives = nextDrives;
    }
  }
}

// Compiles a single stack file or a multi-file directory into one canonical caveman.stack.v1 manifest.
export function compileStackPath(inputPath = '.', {env} = {}) {
  const absTarget = resolve(inputPath || '.');
  if (!existsSync(absTarget)) {
    throw usage(`Stack path does not exist: ${inputPath}`);
  }
  const st = statSync(absTarget);
  let rootDir = absTarget;
  let rootManifestFile = null;
  let manifest = {schema: STACK_SCHEMA};

  if (st.isFile()) {
    rootDir = dirname(absTarget);
    const realRoot = realpathSync(rootDir);
    assertInsideRoot(realRoot, absTarget, inputPath);
    rootManifestFile = absTarget;
    const parsed = readStructuredFile(absTarget);
    if (parsed && typeof parsed === 'object' && parsed.plan_digest && parsed.manifest) {
      if (parsed.schema && parsed.schema !== PLAN_SCHEMA) {
        throw usage(`${inputPath}: unsupported plan schema "${parsed.schema}" (expected ${PLAN_SCHEMA}).`);
      }
      if (env) {
        throw usage('Cannot override --env when applying a saved plan file. Re-run `cvm stack plan` with --env instead.');
      }
      return {
        rootDir,
        manifest: parsed.manifest,
        planFile: parsed,
      };
    }
    manifest = {...manifest, ...parsed};
  } else {
    const realRoot = realpathSync(rootDir);
    const rootCandidates = ['caveman.json', 'caveman.yaml', 'caveman.yml', 'caveman.stack.json'];
    const foundRoot = rootCandidates.map(f => join(rootDir, f)).find(p => existsSync(p));
    if (foundRoot) {
      assertInsideRoot(realRoot, foundRoot, foundRoot);
      rootManifestFile = foundRoot;
      manifest = {...manifest, ...readStructuredFile(foundRoot)};
    }
    if (!manifest.name) {
      manifest.name = basename(rootDir).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'stack';
    }
  }

  const realRoot = realpathSync(rootDir);

  // First pass: load all subfolder resource files (verifying physical containment inside rootDir)
  // and index their paths for relative ref resolution.
  const fileIndex = new Map();
  const loaded = [];
  for (const [dirName, kind, idField] of RESOURCE_DIRS) {
    const subDir = join(rootDir, dirName);
    if (!existsSync(subDir)) continue;
    assertInsideRoot(realRoot, subDir, subDir);
    if (!statSync(subDir).isDirectory()) continue;
    const entries = readdirSync(subDir).sort();
    for (const entry of entries) {
      const full = join(subDir, entry);
      const realFull = assertInsideRoot(realRoot, full, full);
      if (!statSync(full).isFile()) continue;
      const ext = extname(entry).toLowerCase();
      if (!['.json', '.yaml', '.yml', '.md'].includes(ext)) continue;
      const key = basename(entry, ext).toLowerCase();
      const spec = readStructuredFile(full);
      const canonicalName = String(spec?.[idField] || key).toLowerCase();
      spec[idField] = canonicalName;
      const entryMeta = {kind, key, name: canonicalName};
      fileIndex.set(full, entryMeta);
      fileIndex.set(realFull, entryMeta);
      loaded.push({dirName, kind, key, file: full, spec});
    }
  }

  // Second pass: resolve relative path references on inline root resources (from caveman.yaml/json)
  // AND on loaded subfolder resources.
  const rootSourceFile = rootManifestFile || join(rootDir, 'caveman.yaml');
  for (const [dirName] of RESOURCE_DIRS) {
    const bucket = manifest[dirName];
    if (!bucket || typeof bucket !== 'object') continue;
    for (const spec of Object.values(bucket)) {
      resolveSpecRefs(dirName, spec, rootSourceFile, fileIndex);
    }
  }
  for (const item of loaded) {
    const {dirName, key, file, spec} = item;
    if (!manifest[dirName]) manifest[dirName] = {};
    resolveSpecRefs(dirName, spec, file, fileIndex);
    manifest[dirName][key] = spec;
  }

  if (env) manifest.environment = env;
  if (!manifest.schema) manifest.schema = STACK_SCHEMA;
  return {rootDir, manifest, planFile: null};
}

function writeFileAtomic(filePath, content) {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, filePath);
}

// Writes an exported caveman.stack.v1 manifest to a clean, Git-native directory layout.
export function writeExportedStackDir(outDir, manifest, {force = false} = {}) {
  const absOut = resolve(outDir);
  if (existsSync(absOut)) {
    const lst = lstatSync(absOut);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw usage(`Export destination ${absOut} must be a real directory, not a file or symlink.`);
    }
    const existing = readdirSync(absOut);
    if (existing.length > 0 && !force) {
      throw usage(`Export destination ${absOut} is not empty. Choose an empty directory or pass --force.`);
    }
  } else {
    mkdirSync(absOut, {recursive: true});
  }
  const realOut = realpathSync(absOut);

  const rootMeta = {
    schema: manifest.schema || STACK_SCHEMA,
    name: manifest.name,
    ...(manifest.description ? {description: manifest.description} : {}),
    environment: manifest.environment || 'production',
    ...(manifest.policies && Object.keys(manifest.policies).length ? {policies: manifest.policies} : {}),
  };
  const rootFile = join(absOut, 'caveman.json');
  if (existsSync(rootFile) && lstatSync(rootFile).isSymbolicLink()) {
    throw usage(`Refusing to overwrite symlink ${rootFile}.`);
  }
  writeFileAtomic(rootFile, JSON.stringify(rootMeta, null, 2) + '\n');
  const written = ['caveman.json'];
  for (const [dirName] of RESOURCE_DIRS) {
    const bucket = manifest[dirName];
    if (!bucket || typeof bucket !== 'object' || Object.keys(bucket).length === 0) continue;
    const sub = join(absOut, dirName);
    if (existsSync(sub)) {
      const subLst = lstatSync(sub);
      if (subLst.isSymbolicLink() || !subLst.isDirectory()) {
        throw usage(`Refusing to write into non-directory or symlink ${sub}.`);
      }
    } else {
      mkdirSync(sub, {recursive: true});
    }
    assertInsideRoot(realOut, sub, sub);
    for (const [key, spec] of Object.entries(bucket).sort(([a], [b]) => a.localeCompare(b))) {
      if (!/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(key) || key.includes('..')) {
        throw usage(`Refusing to write unsafe resource filename key "${key}" in ${dirName}.`);
      }
      const rel = join(dirName, `${key}.json`);
      const target = join(absOut, rel);
      if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
        throw usage(`Refusing to overwrite symlink ${target}.`);
      }
      writeFileAtomic(target, JSON.stringify(spec, null, 2) + '\n');
      written.push(rel);
    }
  }
  return {outDir: absOut, files: written};
}

// Fail-closed lockfile reader: only ENOENT means "no lock yet". Corrupt or
// unreadable lockfiles abort apply instead of silently dropping epoch/origin fencing.
function readLock(rootDir) {
  const lockPath = join(rootDir, LOCK_FILE);
  let raw;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw own('cave_code_stack_lock_invalid', `Could not read ${lockPath}: ${err.message}`, 4);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw own('cave_code_stack_lock_invalid', `${lockPath} is not valid JSON: ${err.message}. Repair it or pass --force.`, 4);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.schema !== LOCK_SCHEMA ||
    typeof parsed.origin !== 'string' ||
    !parsed.origin ||
    typeof parsed.stack_name !== 'string' ||
    !parsed.stack_name ||
    !Number.isInteger(parsed.activation_epoch) ||
    parsed.activation_epoch < 0
  ) {
    throw own('cave_code_stack_lock_invalid', `${lockPath} is malformed or missing required fields (schema, origin, stack_name, activation_epoch). Repair it or pass --force.`, 4);
  }
  return parsed;
}

function writeLock(rootDir, {origin, stack, revision}) {
  const lockPath = join(rootDir, LOCK_FILE);
  const body = {
    schema: LOCK_SCHEMA,
    origin,
    stack_id: stack.id,
    stack_name: stack.name,
    environment: stack.environment,
    active_revision: stack.active_revision,
    activation_epoch: stack.activation_epoch,
    manifest_digest: revision.manifest_digest,
    updated_at: new Date().toISOString(),
  };
  writeFileAtomic(lockPath, JSON.stringify(body, null, 2) + '\n');
  return lockPath;
}

function gitSource(dir) {
  const run = (...args) => {
    try {
      return execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000}).trim();
    } catch {
      return '';
    }
  };
  const sha = run('rev-parse', '--verify', '--quiet', 'HEAD');
  const branch = run('symbolic-ref', '--quiet', '--short', 'HEAD');
  return {
    ...( /^[0-9a-f]{40}$/.test(sha) ? {commit_sha: sha} : {} ),
    ...( branch && branch.length <= 255 ? {branch} : {} ),
  };
}

function sanitizePlanForFailure(rawPlan) {
  if (!rawPlan || typeof rawPlan !== 'object') return null;
  const diags = Array.isArray(rawPlan.diagnostics)
    ? rawPlan.diagnostics.map(d => ({
      severity: clean(d?.severity || 'error'),
      code: clean(d?.code || ''),
      message: clean(d?.message || ''),
      ...(d?.resource_kind ? {resource_kind: clean(d.resource_kind)} : {}),
      ...(d?.resource_key ? {resource_key: clean(d.resource_key)} : {}),
      ...(Array.isArray(d?.flow_path) ? {flow_path: d.flow_path.map(clean)} : {}),
      ...(d?.repair_hint ? {repair_hint: clean(d.repair_hint)} : {}),
    }))
    : [];
  return {
    stack_name: clean(rawPlan.stack_name || ''),
    environment: clean(rawPlan.environment || ''),
    blocked: Boolean(rawPlan.blocked),
    widening: Boolean(rawPlan.widening),
    diagnostics: diags,
  };
}

function stackFailure(error, what) {
  const safeErr = failure(error, what);
  const rawPlan = error?.details?.error?.details?.plan || error?.details?.details?.plan || error?.details?.plan;
  const safePlan = sanitizePlanForFailure(rawPlan);
  if (safePlan) {
    safeErr.details = {plan: safePlan};
  }
  return safeErr;
}

function printFailure(format, error) {
  const msg = clean(error.message || 'Stack request failed.');
  if (format === 'table') {
    process.stdout.write(`failed   ${error.code || 'cave_failed'}: ${msg}\n`);
    const plan = error.details?.details?.plan || error.details?.plan;
    if (plan?.diagnostics?.length) {
      for (const d of plan.diagnostics) {
        process.stdout.write(`  [${d.severity}] ${d.code}: ${clean(d.message)}\n`);
        if (d.flow_path?.length) process.stdout.write(`    flow:   ${clean(d.flow_path.join(' -> '))}\n`);
        if (d.repair_hint) process.stdout.write(`    repair: ${clean(d.repair_hint)}\n`);
      }
    }
  } else {
    process.stdout.write(inertJSON({schema_version: 1, ok: false, status: 'failed', error: {code: error.code || 'cave_failed', message: msg, ...(error.details ? {details: error.details} : {})}}) + '\n');
  }
  return error.exitCode || 1;
}

function formatPlanTable(plan) {
  let out = `stack      ${clean(plan.stack_name)} (${clean(plan.environment)})\n`;
  out += `epoch      ${plan.base_activation_epoch}   active_revision=${plan.active_revision}   digest=${String(plan.manifest_digest || '').slice(0, 12)}\n`;
  out += `status     ${plan.blocked ? 'BLOCKED' : plan.widening ? 'WIDENING (approval required)' : 'READY'}\n\n`;
  if (plan.changes?.length) {
    const rows = [['ACTION', 'KIND', 'NAME', 'OWNERSHIP', 'RISK', 'DETAIL']];
    for (const ch of plan.changes) {
      const risk = ch.widens ? '+' : '';
      const detail = ch.widening_reasons?.length ? ch.widening_reasons.join('; ') : ch.drift_cause || ch.message || '';
      rows.push([ch.action, ch.kind, ch.name, ch.ownership || '', risk, clean(detail)]);
    }
    out += table(rows) + '\n';
  }
  if (plan.diagnostics?.length) {
    out += 'diagnostics:\n';
    for (const d of plan.diagnostics) {
      out += `  [${d.severity}] ${d.code}: ${clean(d.message)}\n`;
      if (d.flow_path?.length) out += `    flow:   ${clean(d.flow_path.join(' -> '))}\n`;
      if (d.repair_hint) out += `    repair: ${clean(d.repair_hint)}\n`;
    }
  }
  return out;
}

function formatStatusTable(st) {
  let out = `stack      ${clean(st.stack.name)} (${clean(st.stack.environment)})   ready=${st.ready}   rev=${st.stack.active_revision}   epoch=${st.stack.activation_epoch}\n\n`;
  const condRows = [['CONDITION', 'STATUS', 'REASON', 'MESSAGE']];
  for (const c of st.conditions || []) {
    condRows.push([c.type, c.status, c.reason, clean(c.message)]);
  }
  out += table(condRows);
  if (st.pools?.length) {
    out += '\npools:\n';
    const poolRows = [['POOL', 'ISOLATION', 'WARM', 'TARGET', 'MIN..MAX', 'LEASES', 'BACKLOG', 'STATE']];
    for (const p of st.pools) {
      poolRows.push([p.pool_name, `${p.taint_isolation}/${p.network}`, String(p.warm_unleased), String(p.demand_target), `${p.min_warm}..${p.max_size}`, String(p.active_leases), `${p.unclaimed_threads}t/${p.active_listeners}l`, p.condition]);
    }
    out += table(poolRows);
  }
  return out;
}

export async function stack(argv, {context}) {
  const sub = argv[0];
  let format = process.stdout.isTTY ? 'table' : 'json';
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    process.stdout.write(inertJSON({
      usage: STACK_USAGE,
      subcommands: ['export', 'plan', 'apply', 'status', 'approve', 'rollback', 'pause', 'resume', 'list', 'revisions'],
    }, 2) + '\n');
    return 0;
  }
  try {
    const rest = argv.slice(1);
    const {values, positionals} = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        env: {type: 'string'},
        out: {type: 'string'},
        prune: {type: 'boolean'},
        propose: {type: 'boolean'},
        'approve-widening': {type: 'boolean'},
        force: {type: 'boolean'},
        reason: {type: 'string'},
        to: {type: 'string'},
        drives: {type: 'string'},
        pools: {type: 'string'},
        rooms: {type: 'string'},
        listeners: {type: 'string'},
        apps: {type: 'string'},
        workflows: {type: 'string'},
        deployments: {type: 'string'},
        format: {type: 'string'},
        help: {type: 'boolean', short: 'h'},
      },
    });
    if (values.format) {
      if (!['json', 'table'].includes(values.format)) throw usage('Format must be json or table.');
      format = values.format;
    }
    if (values.help) {
      process.stdout.write(inertJSON({usage: STACK_USAGE, subcommand: sub}, 2) + '\n');
      return 0;
    }

    const ctx = await context();
    const api = new CloudClient({...ctx, timeout: 30000});
    const splitCSV = raw => (raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : undefined);

    switch (sub) {
      case 'export': {
        const name = positionals[0] || 'exported-stack';
        const manifest = await api.request('/api/v1/code/stacks/export', {
          method: 'POST',
          body: {
            stack_name: name,
            ...(values.env ? {environment: values.env} : {}),
            ...(values.drives ? {drives: splitCSV(values.drives)} : {}),
            ...(values.pools ? {pools: splitCSV(values.pools)} : {}),
            ...(values.rooms ? {rooms: splitCSV(values.rooms)} : {}),
            ...(values.listeners ? {listeners: splitCSV(values.listeners)} : {}),
            ...(values.apps ? {apps: splitCSV(values.apps)} : {}),
            ...(values.workflows ? {workflows: splitCSV(values.workflows)} : {}),
            ...(values.deployments ? {deployments: splitCSV(values.deployments)} : {}),
          },
        });
        if (values.out) {
          const saved = writeExportedStackDir(values.out, manifest, {force: Boolean(values.force)});
          if (format === 'table') {
            process.stdout.write(`exported ${clean(manifest.name)} -> ${saved.outDir} (${saved.files.length} files)\n`);
            process.stdout.write(`next     cvm stack plan ${values.out}\n`);
          } else {
            process.stdout.write(inertJSON({ok: true, ...saved, manifest}) + '\n');
          }
        } else {
          process.stdout.write(inertJSON(manifest, format === 'table' ? 2 : undefined) + '\n');
        }
        return 0;
      }

      case 'plan': {
        const target = positionals[0] || '.';
        const {rootDir, manifest} = compileStackPath(target, {env: values.env});
        const plan = await api.request('/api/v1/code/stacks/plan', {
          method: 'POST',
          body: {manifest, prune: Boolean(values.prune)},
        });
        if (values.out) {
          const origin = ctx.baseURL ? new URL(ctx.baseURL).origin : '';
          writeFileAtomic(resolve(values.out), JSON.stringify({
            schema: PLAN_SCHEMA,
            origin,
            stack_root: rootDir,
            plan_digest: plan.plan_digest,
            base_activation_epoch: plan.base_activation_epoch,
            prune: Boolean(values.prune),
            manifest,
            plan,
          }, null, 2) + '\n');
        }
        process.stdout.write(format === 'table' ? formatPlanTable(plan) : inertJSON(plan) + '\n');
        return plan.blocked ? 4 : 0;
      }

      case 'apply': {
        const target = positionals[0] || '.';
        const {rootDir, manifest, planFile} = compileStackPath(target, {env: values.env});
        const activeOrigin = ctx.baseURL ? new URL(ctx.baseURL).origin : '';
        if (planFile && !values.force && planFile.origin && activeOrigin && planFile.origin !== activeOrigin) {
          throw own('cave_code_stack_origin_mismatch', `Saved plan is bound to ${planFile.origin}, but active instance is ${activeOrigin}. Pass --force to override.`, 4);
        }
        const lockRoot = planFile?.stack_root && existsSync(planFile.stack_root) ? planFile.stack_root : rootDir;
        let lock = null;
        try {
          lock = readLock(lockRoot);
        } catch (lockErr) {
          if (!values.force || lockErr?.code !== 'cave_code_stack_lock_invalid') {
            throw lockErr;
          }
        }
        if (lock && !values.force && lock.origin && activeOrigin && lock.origin !== activeOrigin) {
          throw own('cave_code_stack_origin_mismatch', `caveman-lock.json is bound to ${lock.origin}, but active instance is ${activeOrigin}. Pass --force to override.`, 4);
        }
        const expectedEpoch = planFile
          ? planFile.base_activation_epoch
          : (!values.force && lock && lock.stack_name === manifest.name ? lock.activation_epoch : undefined);
        const body = {
          manifest,
          prune: planFile ? Boolean(planFile.prune) : Boolean(values.prune),
          propose: Boolean(values.propose),
          approve_widening: Boolean(values['approve-widening']),
          trigger: 'cli',
          ...(expectedEpoch !== undefined ? {expected_activation_epoch: expectedEpoch} : {}),
          ...(planFile?.plan_digest ? {expected_plan_digest: planFile.plan_digest} : {}),
          ...gitSource(lockRoot),
        };
        const res = await api.request('/api/v1/code/stacks/apply', {method: 'POST', body});
        if (res.state === 'applied') {
          writeLock(lockRoot, {origin: activeOrigin, stack: res.stack, revision: res.revision});
        }
        if (format === 'table') {
          if (res.state === 'held') {
            process.stdout.write(`held     stack ${clean(res.stack.name)} revision ${res.revision.revision} awaits person approval.\n`);
            process.stdout.write(`approve  cvm stack approve ${clean(res.stack.name)} ${res.revision.revision}\n`);
          } else {
            process.stdout.write(`applied  stack ${clean(res.stack.name)} revision ${res.revision.revision} (epoch ${res.stack.activation_epoch})\n`);
          }
        } else {
          process.stdout.write(inertJSON(res) + '\n');
        }
        return 0;
      }

      case 'status': {
        const name = positionals[0];
        if (!name) throw usage('Use cvm stack status <NAME>.');
        const st = await api.request(`/api/v1/code/stacks/${enc(name)}/status`);
        process.stdout.write(format === 'table' ? formatStatusTable(st) : inertJSON(st) + '\n');
        return st.ready ? 0 : 1;
      }

      case 'approve': {
        const [name, revStr] = positionals;
        if (!name || !revStr || !/^\d+$/.test(revStr)) throw usage('Use cvm stack approve <NAME> <REVISION>.');
        const res = await api.request(`/api/v1/code/stacks/${enc(name)}/revisions/${revStr}/approve`, {method: 'POST'});
        process.stdout.write(format === 'table'
          ? `approved stack ${clean(res.stack.name)} revision ${res.revision.revision} (epoch ${res.stack.activation_epoch})\n`
          : inertJSON(res) + '\n');
        return 0;
      }

      case 'rollback': {
        const name = positionals[0];
        if (!name || !values.to || !/^\d+$/.test(values.to)) throw usage('Use cvm stack rollback <NAME> --to <REVISION>.');
        const res = await api.request(`/api/v1/code/stacks/${enc(name)}/rollback`, {
          method: 'POST',
          body: {
            revision: Number.parseInt(values.to, 10),
            approve_widening: Boolean(values['approve-widening']),
          },
        });
        process.stdout.write(format === 'table'
          ? `rolled back stack ${clean(res.stack.name)} -> rev ${res.revision.revision} (copy of rev ${values.to}, epoch ${res.stack.activation_epoch})\n`
          : inertJSON(res) + '\n');
        return 0;
      }

      case 'pause': {
        const name = positionals[0];
        if (!name) throw usage('Use cvm stack pause <NAME> [--reason TEXT].');
        const res = await api.request(`/api/v1/code/stacks/${enc(name)}/pause`, {
          method: 'POST',
          body: {reason: values.reason || ''},
        });
        process.stdout.write(format === 'table' ? `paused   stack ${clean(res.name)}\n` : inertJSON(res) + '\n');
        return 0;
      }

      case 'resume': {
        const name = positionals[0];
        if (!name) throw usage('Use cvm stack resume <NAME>.');
        const res = await api.request(`/api/v1/code/stacks/${enc(name)}/resume`, {method: 'POST'});
        process.stdout.write(format === 'table' ? `resumed  stack ${clean(res.name)}\n` : inertJSON(res) + '\n');
        return 0;
      }

      case 'list': {
        const res = await api.request('/api/v1/code/stacks');
        if (format === 'table') {
          const rows = [['NAME', 'ENV', 'STATUS', 'REV', 'EPOCH']];
          for (const s of res.stacks || []) {
            rows.push([s.name, s.environment, s.status, String(s.active_revision), String(s.activation_epoch)]);
          }
          process.stdout.write(table(rows));
        } else {
          process.stdout.write(inertJSON(res) + '\n');
        }
        return 0;
      }

      case 'revisions': {
        const name = positionals[0];
        if (!name) throw usage('Use cvm stack revisions <NAME>.');
        const res = await api.request(`/api/v1/code/stacks/${enc(name)}/revisions`);
        if (format === 'table') {
          const rows = [['REV', 'STATUS', 'WIDENING', 'TRIGGER', 'DIGEST', 'CREATED']];
          for (const r of res.revisions || []) {
            rows.push([String(r.revision), r.status, r.widening ? '+' : '', r.trigger, String(r.manifest_digest || '').slice(0, 12), r.created_at]);
          }
          process.stdout.write(table(rows));
        } else {
          process.stdout.write(inertJSON(res) + '\n');
        }
        return 0;
      }

      default:
        throw usage(`Unknown stack subcommand "${sub}". Use ${STACK_USAGE}.`);
    }
  } catch (error) {
    return printFailure(format, stackFailure(error, `cvm stack ${sub}`));
  }
}
