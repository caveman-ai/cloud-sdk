// Zero-port local project auto-detection, Hybrid Mac/Cloud routing, and Zero-Secret-in-VM
// .env Credentials Broker auto-mapping.
//
// Eliminates manual Linux VM porting: inspects any local directory (Dockerfile, devcontainer.json,
// flake.nix, mise.toml, package.json, pyproject.toml, go.mod, Cargo.toml, Package.swift / *.xcodeproj)
// plus .env / .env.local files and emits a deterministic BuildSpec, warmup_command, execution_target
// ('mac' vs 'cloud'), and zero-secret-in-VM broker rules without ever exposing secret values to the VM.
// Zero top-level @types/node imports: uses Node 22.13+ process.getBuiltinModule when reading disk.
import type { BuildSpec, EgressCredentialInput, ExecutionTarget } from './sandboxes_parity.js';

interface NodeFS {
  existsSync(p: string): boolean;
  readdirSync(p: string): string[];
  readFileSync(p: string, enc: 'utf8'): string;
}

interface NodePath {
  basename(p: string): string;
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
}

function getNodeModules(): { fs: NodeFS; path: NodePath } {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const fs = proc?.getBuiltinModule?.('node:fs') as NodeFS | undefined;
  const path = proc?.getBuiltinModule?.('node:path') as NodePath | undefined;
  if (!fs || !path) {
    throw new Error('detectProjectSetup requires Node >= 22.13 filesystem access (use buildEnvBrokerPlan in browser/edge runtimes).');
  }
  return { fs, path };
}

export interface BrokerRuleMapping {
  hosts: string[];
  inject_location: 'header' | 'basic_auth' | 'query';
  header_name: string;
}

/** Well-known developer API keys automatically brokered on the host egress proxy (0 secrets in VM). */
export const KNOWN_SECRET_BROKERS: Record<string, BrokerRuleMapping> = {
  OPENAI_API_KEY: { hosts: ['api.openai.com'], inject_location: 'header', header_name: 'Authorization' },
  ANTHROPIC_API_KEY: { hosts: ['api.anthropic.com'], inject_location: 'header', header_name: 'x-api-key' },
  GEMINI_API_KEY: { hosts: ['generativelanguage.googleapis.com'], inject_location: 'header', header_name: 'x-goog-api-key' },
  GOOGLE_API_KEY: { hosts: ['generativelanguage.googleapis.com'], inject_location: 'header', header_name: 'x-goog-api-key' },
  OPENROUTER_API_KEY: { hosts: ['openrouter.ai'], inject_location: 'header', header_name: 'Authorization' },
  STRIPE_SECRET_KEY: { hosts: ['api.stripe.com'], inject_location: 'header', header_name: 'Authorization' },
  STRIPE_API_KEY: { hosts: ['api.stripe.com'], inject_location: 'header', header_name: 'Authorization' },
  GITHUB_TOKEN: { hosts: ['api.github.com', 'github.com'], inject_location: 'header', header_name: 'Authorization' },
  GH_TOKEN: { hosts: ['api.github.com', 'github.com'], inject_location: 'header', header_name: 'Authorization' },
  SLACK_BOT_TOKEN: { hosts: ['slack.com'], inject_location: 'header', header_name: 'Authorization' },
  SUPABASE_SERVICE_ROLE_KEY: { hosts: ['*.supabase.co'], inject_location: 'header', header_name: 'apikey' },
  RESEND_API_KEY: { hosts: ['api.resend.com'], inject_location: 'header', header_name: 'Authorization' },
  ELEVENLABS_API_KEY: { hosts: ['api.elevenlabs.io'], inject_location: 'header', header_name: 'xi-api-key' },
  LINEAR_API_KEY: { hosts: ['api.linear.app'], inject_location: 'header', header_name: 'Authorization' },
  CLOUDFLARE_API_TOKEN: { hosts: ['api.cloudflare.com'], inject_location: 'header', header_name: 'Authorization' },
  VERCEL_TOKEN: { hosts: ['api.vercel.com'], inject_location: 'header', header_name: 'Authorization' },
  SENTRY_AUTH_TOKEN: { hosts: ['sentry.io', '*.ingest.sentry.io'], inject_location: 'header', header_name: 'Authorization' },
  POSTHOG_API_KEY: { hosts: ['us.i.posthog.com', 'eu.i.posthog.com'], inject_location: 'header', header_name: 'Authorization' },
};

const SECRET_NAME_RE = /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE|WEBHOOK|DSN|DATABASE_URL)(?:$|_)/i;
const PUBLIC_PREFIX_RE = /^(?:NEXT_PUBLIC_|VITE_|PUBLIC_|NUXT_PUBLIC_|EXPO_PUBLIC_|REACT_APP_)/;

export interface EnvBrokerPlan {
  /** Safe non-secret env vars that may enter the VM directly. */
  plainEnv: Record<string, string>;
  /** Known API keys auto-mapped to zero-secret-in-VM host egress broker credentials. */
  brokerCredentials: EgressCredentialInput[];
  /** Hostnames needed by the brokered credentials for allowlist network policies. */
  allowDomains: string[];
  /** Secret-shaped variable names whose target host could not be inferred (NEVER injected into VM!). */
  unmappedSecrets: string[];
}

export interface DetectedProjectSetup {
  name: string;
  rootDir: string;
  stack: string;
  executionTarget: ExecutionTarget;
  targetReason: string;
  detectedFiles: string[];
  buildSpec?: BuildSpec;
  dockerfilePath?: string;
  ports: number[];
  envPlan: EnvBrokerPlan;
}

export interface DetectSetupOptions {
  /** Explicit .env file paths relative to rootDir (default: ['.env', '.env.local', '.env.development']). */
  envFiles?: string[];
  /** Override execution target ('auto' inspects project for Apple/macOS toolchains). */
  target?: ExecutionTarget;
  /** Additional user-supplied secret -> host mappings. */
  secretHosts?: Record<string, string[]>;
}

/** Parses dotenv syntax safely (ignoring comments and blank lines, stripping surrounding quotes). */
export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = stripped.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Splits developer env vars into plain config vs zero-secret-in-VM egress broker credentials.
 * Secret values NEVER leak into plainEnv, BuildSpec, or unmappedSecrets!
 */
export function buildEnvBrokerPlan(
  vars: Record<string, string>,
  extraHosts: Record<string, string[]> = {},
): EnvBrokerPlan {
  const plainEnv: Record<string, string> = {};
  const brokerCredentials: EgressCredentialInput[] = [];
  const allowSet = new Set<string>();
  const unmappedSecrets: string[] = [];

  for (const [name, value] of Object.entries(vars)) {
    if (!value) continue;
    const custom = extraHosts[name];
    if (custom && custom.length > 0) {
      brokerCredentials.push({
        name,
        value,
        allowed_hosts: [...custom],
        inject_location: 'header',
        header_name: 'Authorization',
      });
      for (const h of custom) allowSet.add(h);
      continue;
    }
    const known = KNOWN_SECRET_BROKERS[name];
    if (known) {
      brokerCredentials.push({
        name,
        value,
        allowed_hosts: [...known.hosts],
        inject_location: known.inject_location,
        header_name: known.header_name,
      });
      for (const h of known.hosts) allowSet.add(h);
      continue;
    }
    if (PUBLIC_PREFIX_RE.test(name)) {
      plainEnv[name] = value;
      continue;
    }
    if (SECRET_NAME_RE.test(name) || value.startsWith('sk-') || value.startsWith('ghp_') || value.startsWith('xoxb-')) {
      unmappedSecrets.push(name);
      continue;
    }
    plainEnv[name] = value;
  }

  return {
    plainEnv,
    brokerCredentials,
    allowDomains: [...allowSet].sort(),
    unmappedSecrets: unmappedSecrets.sort(),
  };
}

/**
 * Loads one or more dotenv files directly and builds a zero-secret-in-VM
 * EnvBrokerPlan without requiring full project directory detection.
 */
export function loadEnvBrokerPlan(
  envFiles: string | string[],
  rootDir = '.',
  extraHosts: Record<string, string[]> = {},
): EnvBrokerPlan {
  const { fs: { existsSync, readFileSync }, path: { resolve } } = getNodeModules();
  const absDir = resolve(rootDir);
  const files = Array.isArray(envFiles) ? envFiles : [envFiles];
  const mergedEnv: Record<string, string> = {};
  for (const rel of files) {
    const full = resolve(absDir, rel);
    if (existsSync(full)) {
      Object.assign(mergedEnv, parseDotEnv(readFileSync(full, 'utf8')));
    }
  }
  return buildEnvBrokerPlan(mergedEnv, extraHosts);
}

/**
 * Auto-detects a local repository's runtime stack, BuildSpec + warmup_command, execution target
 * ('mac' for Apple/Xcode projects vs 'cloud' for Linux), ports, and zero-secret .env broker plan.
 */
export function detectProjectSetup(rootDir: string, opts: DetectSetupOptions = {}): DetectedProjectSetup {
  const { fs: { existsSync, readdirSync, readFileSync }, path: { basename, join, resolve } } = getNodeModules();
  const absDir = resolve(rootDir);
  const name = basename(absDir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'sandbox';
  const entries: string[] = existsSync(absDir) ? readdirSync(absDir) : [];
  const entrySet = new Set(entries);
  const detectedFiles: string[] = [];

  // Load .env files in precedence order (later overrides earlier).
  const envFiles = opts.envFiles ?? ['.env', '.env.local', '.env.development'];
  const mergedEnv: Record<string, string> = {};
  for (const rel of envFiles) {
    const full = resolve(absDir, rel);
    if (existsSync(full)) {
      detectedFiles.push(rel);
      Object.assign(mergedEnv, parseDotEnv(readFileSync(full, 'utf8')));
    }
  }
  const envPlan = buildEnvBrokerPlan(mergedEnv, opts.secretHosts);

  // 1. Check for macOS / Apple Silicon native toolchains (Xcode / SwiftPM / CocoaPods).
  const hasXcode = entries.some(e => e.endsWith('.xcodeproj') || e.endsWith('.xcworkspace'));
  const hasSwiftPkg = entrySet.has('Package.swift');
  const hasPodfile = entrySet.has('Podfile') || entrySet.has('project.yml');
  if (hasXcode || hasPodfile || (hasSwiftPkg && !entrySet.has('Dockerfile'))) {
    if (hasXcode) detectedFiles.push(entries.find(e => e.endsWith('.xcodeproj') || e.endsWith('.xcworkspace'))!);
    if (hasSwiftPkg) detectedFiles.push('Package.swift');
    if (hasPodfile) detectedFiles.push(entrySet.has('Podfile') ? 'Podfile' : 'project.yml');
    const target: ExecutionTarget = opts.target && opts.target !== 'auto' ? opts.target : 'mac';
    return {
      name,
      rootDir: absDir,
      stack: 'macos-apple',
      executionTarget: target,
      targetReason: 'Apple/Xcode project detected — automatically routed to your enrolled Mac runtime with zero Linux porting.',
      detectedFiles,
      ports: [],
      envPlan,
    };
  }

  const target: ExecutionTarget = opts.target && opts.target !== 'auto' ? opts.target : 'cloud';
  const ports: number[] = [];

  // 2. Check existing Dockerfile or devcontainer.json.
  if (entrySet.has('Dockerfile')) {
    detectedFiles.push('Dockerfile');
    const df = readFileSync(join(absDir, 'Dockerfile'), 'utf8');
    for (const m of df.matchAll(/^\s*EXPOSE\s+(\d+)/gim)) {
      const p = Number(m[1]);
      if (p > 0 && p <= 65535 && !ports.includes(p)) ports.push(p);
    }
    return {
      name,
      rootDir: absDir,
      stack: 'dockerfile',
      executionTarget: target,
      targetReason: 'Existing Dockerfile detected — compiled directly into a pre-warmed Firecracker snapshot.',
      detectedFiles,
      dockerfilePath: join(absDir, 'Dockerfile'),
      ports,
      envPlan,
    };
  }

  const devcontainerPath = join(absDir, '.devcontainer', 'devcontainer.json');
  if (existsSync(devcontainerPath)) {
    detectedFiles.push('.devcontainer/devcontainer.json');
    try {
      const dc = JSON.parse(readFileSync(devcontainerPath, 'utf8')) as {
        image?: string;
        postCreateCommand?: string | string[];
        forwardPorts?: number[];
      };
      const dcPorts = Array.isArray(dc.forwardPorts) ? dc.forwardPorts.filter(p => Number.isInteger(p) && p > 0) : [];
      const postCmd = Array.isArray(dc.postCreateCommand) ? dc.postCreateCommand.join(' ') : dc.postCreateCommand;
      const spec: BuildSpec = {
        base_image: typeof dc.image === 'string' && dc.image ? dc.image : 'ubuntu:24.04',
        ...(postCmd ? { run: [postCmd] } : {}),
        ...(dcPorts.length > 0 ? { ports: dcPorts } : {}),
        workdir: '/workspace',
        warmup_command: 'true',
      };
      return {
        name,
        rootDir: absDir,
        stack: 'devcontainer',
        executionTarget: target,
        targetReason: 'devcontainer.json detected — converted directly into a pre-warmed BuildSpec.',
        detectedFiles,
        buildSpec: spec,
        ports: dcPorts,
        envPlan,
      };
    } catch {
      // fall through to runtime auto-detection
    }
  }

  // 3. Language/toolchain detection -> deterministic BuildSpec + warmup_command!
  const apt = ['git', 'curl', 'ca-certificates'];
  const run: string[] = [];
  let baseImage = 'ubuntu:24.04';
  let stack = 'generic-linux';
  let warmup = 'true';

  if (entrySet.has('flake.nix')) {
    detectedFiles.push('flake.nix');
    stack = 'nix-flake';
    baseImage = 'nixos/nix:latest';
    run.push('nix --extra-experimental-features "nix-command flakes" flake metadata || true');
    warmup = 'nix --version';
  } else if (entrySet.has('package.json')) {
    detectedFiles.push('package.json');
    stack = 'node';
    baseImage = 'node:22-bookworm-slim';
    if (entrySet.has('pnpm-lock.yaml')) {
      detectedFiles.push('pnpm-lock.yaml');
      run.push('corepack enable && corepack prepare pnpm@latest --activate');
    } else if (entrySet.has('bun.lock') || entrySet.has('bun.lockb')) {
      detectedFiles.push(entrySet.has('bun.lock') ? 'bun.lock' : 'bun.lockb');
      stack = 'bun';
      baseImage = 'oven/bun:1-debian';
    } else if (entrySet.has('yarn.lock')) {
      detectedFiles.push('yarn.lock');
      run.push('corepack enable');
    }
    try {
      const pkg = JSON.parse(readFileSync(join(absDir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      if ('vite' in allDeps) ports.push(5173);
      else if ('next' in allDeps || 'express' in allDeps || 'fastify' in allDeps || 'hono' in allDeps) ports.push(3000);
    } catch {
      // ignore invalid package.json
    }
    warmup = stack === 'bun' ? 'bun --version' : 'node -e "process.exit(0)"';
  } else if (entrySet.has('pyproject.toml') || entrySet.has('requirements.txt')) {
    if (entrySet.has('pyproject.toml')) detectedFiles.push('pyproject.toml');
    if (entrySet.has('requirements.txt')) detectedFiles.push('requirements.txt');
    stack = 'python';
    baseImage = 'python:3.12-slim';
    if (entrySet.has('uv.lock')) {
      detectedFiles.push('uv.lock');
      run.push('pip install --no-cache-dir uv');
      warmup = 'uv --version && python3 -c "import sys; print(sys.version)"';
    } else {
      warmup = 'python3 -c "import sys; print(sys.version)"';
    }
    ports.push(8000);
  } else if (entrySet.has('go.mod')) {
    detectedFiles.push('go.mod');
    stack = 'go';
    baseImage = 'golang:1.24-bookworm';
    warmup = 'go version';
    ports.push(8080);
  } else if (entrySet.has('Cargo.toml')) {
    detectedFiles.push('Cargo.toml');
    stack = 'rust';
    baseImage = 'rust:1.85-slim';
    warmup = 'cargo --version';
    ports.push(8080);
  }

  if (entrySet.has('mise.toml')) {
    detectedFiles.push('mise.toml');
    run.push('curl -fsSL https://mise.run | sh');
  }

  const buildSpec: BuildSpec = {
    base_image: baseImage,
    apt,
    ...(run.length > 0 ? { run } : {}),
    ...(Object.keys(envPlan.plainEnv).length > 0 ? { env: envPlan.plainEnv } : {}),
    workdir: '/workspace',
    ...(ports.length > 0 ? { ports } : {}),
    warmup_command: warmup,
    warmup_timeout_seconds: 120,
  };

  return {
    name,
    rootDir: absDir,
    stack,
    executionTarget: target,
    targetReason: `Detected ${stack} project — compiled into a pre-warmed Firecracker snapshot with ${envPlan.brokerCredentials.length} zero-secret-in-VM brokered credentials.`,
    detectedFiles,
    buildSpec,
    ports,
    envPlan,
  };
}

/** Formats a detected project setup into a clean, zero-secret `.caveman/sandbox.toml` config. */
export function generateCavemanToml(setup: DetectedProjectSetup): string {
  const lines = [
    '# Generated by `cvm sandbox init` — zero secrets stored in this file.',
    `name = ${JSON.stringify(setup.name)}`,
    `stack = ${JSON.stringify(setup.stack)}`,
    `execution_target = ${JSON.stringify(setup.executionTarget)}`,
  ];
  if (setup.buildSpec) {
    lines.push('', '[image]');
    lines.push(`base_image = ${JSON.stringify(setup.buildSpec.base_image)}`);
    if (setup.buildSpec.workdir) lines.push(`workdir = ${JSON.stringify(setup.buildSpec.workdir)}`);
    if (setup.buildSpec.warmup_command) lines.push(`warmup_command = ${JSON.stringify(setup.buildSpec.warmup_command)}`);
    if (setup.ports.length > 0) lines.push(`ports = [${setup.ports.join(', ')}]`);
  }
  if (setup.envPlan.brokerCredentials.length > 0 || setup.envPlan.allowDomains.length > 0) {
    lines.push('', '[network]');
    lines.push('mode = "internet"');
    lines.push('# Set mode = "allowlist" to restrict egress strictly to allow_domains.');
    lines.push(`allow_domains = [${setup.envPlan.allowDomains.map(d => JSON.stringify(d)).join(', ')}]`);
    lines.push('', '# Secrets stay on the host egress broker — never copied into the VM.');
    for (const c of setup.envPlan.brokerCredentials) {
      lines.push(`[[credentials]]`);
      lines.push(`name = ${JSON.stringify(c.name)}`);
      lines.push(`hosts = [${c.allowed_hosts.map(h => JSON.stringify(h)).join(', ')}]`);
      lines.push(`header = ${JSON.stringify(c.header_name ?? 'Authorization')}`);
    }
  }
  return lines.join('\n') + '\n';
}
