// Effortless high-level Sandbox client DX for Caveman Cloud.
//
// Zero boilerplate: reads CAVEMAN_API_KEY / CAVE_TOKEN + CAVEMAN_CONTROL_URL automatically,
// supports 1-line local repo auto-setup (`from: '.'`, `envFile: '.env.local'`), hybrid Mac/Cloud
// routing, zero-secret-in-VM credential brokering, hybrid AXTree/Set-of-Marks desktop control,
// live memory forks, and joint LLM-turn + VM-RAM time-travel checkpoints & branch evals.
// Supports `await using box = await Sandbox.open(...)` via Symbol.asyncDispose.
import { Sandboxes, type SandboxFileInfo, type SandboxPortURL, type SandboxURLOptions } from './sandboxes.js';
import {
  AgentCloudClient,
  type ComputeClass,
  type CreateAgentSandboxInput,
  type DesktopActionInput,
  type ExecutionTarget,
  type ForkMode,
  type MountSpec,
  type SandboxNetworkMode,
  type SandboxPackage,
  type SessionBranchEvalInput,
  type SwarmExecInput,
} from './sandboxes_parity.js';
import { detectProjectSetup, loadEnvBrokerPlan, type DetectedProjectSetup, type EnvBrokerPlan } from './auto_setup.js';

export interface EasySandboxAuth {
  /** Caveman Cloud API key (defaults to CAVEMAN_API_KEY, CAVE_TOKEN, or ~/.caveman/code-key). */
  apiKey?: string;
  /** Control API origin (defaults to CAVEMAN_CONTROL_URL, CAVE_API_URL, or https://api.caveman.so). */
  controlURL?: string;
  /** Optional relay origin (defaults to CAVE_RELAY_URL or controlURL). */
  relayURL?: string;
  /** Optional custom fetch implementation for testing or edge runtimes. */
  fetch?: typeof globalThis.fetch;
}

export interface SecretBinding {
  value: string;
  hosts: string[];
  header?: string;
  injectLocation?: 'header' | 'basic_auth' | 'query';
}

export interface SandboxOpenOptions extends EasySandboxAuth {
  /** Auto-detect repo runtime, BuildSpec + warmup, cloud vs Mac target, and .env secrets from this local directory. */
  from?: string;
  /** Optional .env file(s) to auto-broker onto the host egress proxy (0 secrets ever enter the VM). */
  envFile?: string | string[];
  /** Explicit inline zero-secret-in-VM host-brokered secrets. */
  secrets?: Record<string, SecretBinding>;
  /** Shorthand package toggles. */
  desktop?: boolean;
  browser?: boolean;
  agentBox?: boolean;
  package?: SandboxPackage;
  /** Execution target: 'auto' routes Apple/Xcode projects to enrolled Mac runtimes and Linux to Cloud. */
  target?: ExecutionTarget;
  name?: string;
  size?: string;
  region?: string;
  computeClass?: ComputeClass;
  nestedKvm?: boolean;
  wakeOnHttp?: boolean;
  autoSnapshotSeconds?: number;
  autoSnapshotKeep?: number;
  sleepAfterSeconds?: number;
  pauseAfterSeconds?: number;
  lifetimeSeconds?: number;
  network?: SandboxNetworkMode;
  allowDomains?: string[];
  denyDomains?: string[];
  endUserId?: string;
  mounts?: MountSpec[];
  image?: string;
  environment?: string;
  /** Wait until the sandbox is running before resolving (default: true). */
  wait?: boolean;
  /** Lifecycle action on close() / await using exit: 'sleep' (default), 'delete', or 'keep'. */
  onClose?: 'sleep' | 'delete' | 'keep';
}

export interface RunCommandOptions {
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  signal?: AbortSignal;
}

export interface RunCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  ok: boolean;
}

const DEFAULT_CONTROL_URL = 'https://api.caveman.so';

function runtimeEnv(): Record<string, string | undefined> {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

function canonicalOrigin(raw: string | undefined): string {
  try {
    return new URL(String(raw ?? '').trim()).origin;
  } catch {
    return '';
  }
}

function isAllowedOrigin(raw: string): boolean {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    return !u.username && !u.password && !u.search && !u.hash && u.pathname.replace(/\/+$/, '') === '' &&
      (u.protocol === 'https:' || (u.protocol === 'http:' && loopback));
  } catch {
    return false;
  }
}

function readCachedCodeKeyRecord(env: Record<string, string | undefined>): { origin: string; key: string } | null {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const fs = proc?.getBuiltinModule?.('node:fs') as { readFileSync(p: string, enc: 'utf8'): string } | undefined;
    const path = proc?.getBuiltinModule?.('node:path') as { join(...parts: string[]): string } | undefined;
    const os = proc?.getBuiltinModule?.('node:os') as { homedir(): string } | undefined;
    if (!fs || !path || !os) return null;
    const cavemanHome = env.CAVEMAN_HOME || path.join(os.homedir(), '.caveman');
    const raw = fs.readFileSync(path.join(cavemanHome, 'code-key'), 'utf8').trim();
    if (!raw.startsWith('{')) return null;
    const parsed = JSON.parse(raw) as { origin?: unknown; key?: unknown };
    if (typeof parsed?.origin !== 'string' || typeof parsed?.key !== 'string' || !parsed.key.startsWith('cave_')) {
      return null;
    }
    const boundOrigin = canonicalOrigin(parsed.origin);
    if (!boundOrigin || !isAllowedOrigin(boundOrigin)) return null;
    return { origin: boundOrigin, key: parsed.key };
  } catch {
    return null;
  }
}

export function resolveEasyAuth(opts: EasySandboxAuth): { controlURL: string; apiKey: string; relayURL?: string; fetch?: typeof globalThis.fetch } {
  const env = runtimeEnv();
  const explicitURL = opts.controlURL ?? env.CAVEMAN_CONTROL_URL ?? env.CAVE_API_URL;
  let apiKey = opts.apiKey ?? env.CAVEMAN_API_KEY ?? env.CAVE_TOKEN ?? '';
  let controlURL = explicitURL ?? DEFAULT_CONTROL_URL;
  if (!apiKey) {
    const cached = readCachedCodeKeyRecord(env);
    if (cached) {
      if (!explicitURL) {
        apiKey = cached.key;
        controlURL = cached.origin;
      } else if (canonicalOrigin(explicitURL) === cached.origin) {
        apiKey = cached.key;
      }
    }
  }
  const relayURL = opts.relayURL ?? env.CAVE_RELAY_URL;
  if (!apiKey) {
    throw new Error('Caveman API key missing: pass apiKey, set CAVEMAN_API_KEY / CAVE_TOKEN, or run `cvm key quick` / `cvm signup`.');
  }
  return {
    controlURL,
    apiKey,
    ...(relayURL ? { relayURL } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  };
}

const resolveAuth = resolveEasyAuth;

/**
 * Ergonomic, zero-boilerplate handle to a Caveman Cloud (or Hybrid Mac) Sandbox.
 *
 * ```ts
 * await using box = await Sandbox.open({ from: '.', envFile: '.env.local', desktop: true });
 * const res = await box.run('pytest -q');
 * const ax = await box.desktop.axTree();
 * await box.desktop.clickRef(2);
 * ```
 */
export class Sandbox {
  readonly id: string;
  readonly target: ExecutionTarget;
  readonly setup?: DetectedProjectSetup;
  readonly sandboxes: Sandboxes;
  readonly agent: AgentCloudClient;
  private readonly onCloseMode: 'sleep' | 'delete' | 'keep';
  private closed = false;

  readonly files: {
    read: (path: string, opts?: { root?: boolean; signal?: AbortSignal }) => Promise<Uint8Array>;
    readText: (path: string, opts?: { root?: boolean; signal?: AbortSignal }) => Promise<string>;
    write: (path: string, data: string | Uint8Array, opts?: { mode?: number; atomic?: boolean; root?: boolean }) => Promise<SandboxFileInfo>;
    list: (path?: string, opts?: { root?: boolean }) => Promise<SandboxFileInfo[]>;
    mkdir: (path: string) => Promise<void>;
    rm: (path: string) => Promise<void>;
  };

  readonly desktop: {
    liveUrl: (mode?: 'view' | 'control', ttlSeconds?: number) => Promise<Record<string, unknown>>;
    axTree: () => Promise<Record<string, unknown>>;
    domTree: () => Promise<Record<string, unknown>>;
    annotatedScreenshot: () => Promise<Record<string, unknown>>;
    clickRef: (ref: number) => Promise<Record<string, unknown>>;
    typeRef: (ref: number, text: string) => Promise<Record<string, unknown>>;
    waitFor: (selector: string, timeoutMs?: number) => Promise<Record<string, unknown>>;
    click: (x: number, y: number) => Promise<Record<string, unknown>>;
    type: (text: string) => Promise<Record<string, unknown>>;
    key: (key: string) => Promise<Record<string, unknown>>;
    action: (input: DesktopActionInput) => Promise<Record<string, unknown>>;
  };

  readonly browser: {
    cdpUrl: (ttlSeconds?: number) => Promise<Record<string, unknown>>;
  };

  readonly mcp: {
    connect: (input: Parameters<AgentCloudClient['addMCPConnector']>[1]) => Promise<Record<string, unknown>>;
    list: () => Promise<Array<Record<string, unknown>>>;
    revoke: (connectorId: string) => Promise<{ revoked: boolean }>;
  };

  constructor(params: {
    id: string;
    target?: ExecutionTarget;
    setup?: DetectedProjectSetup;
    sandboxes: Sandboxes;
    agent: AgentCloudClient;
    onClose?: 'sleep' | 'delete' | 'keep';
  }) {
    this.id = params.id;
    this.target = params.target ?? 'cloud';
    if (params.setup !== undefined) this.setup = params.setup;
    this.sandboxes = params.sandboxes;
    this.agent = params.agent;
    this.onCloseMode = params.onClose ?? 'sleep';

    this.files = {
      read: (path, opts) => this.sandboxes.readFile(this.id, path, opts),
      readText: async (path, opts) => new TextDecoder().decode(await this.sandboxes.readFile(this.id, path, opts)),
      write: (path, data, opts) => this.sandboxes.writeFile(this.id, path, data, opts),
      list: (path = '/workspace', opts) => this.sandboxes.listFiles(this.id, path, opts),
      mkdir: async (path) => {
        const res = await this.run(['mkdir', '-p', '--', path]);
        if (!res.ok) throw new Error(`mkdir ${path} failed (${res.exitCode}): ${res.stderr}`);
      },
      rm: async (path) => {
        const res = await this.run(['rm', '-rf', '--', path]);
        if (!res.ok) throw new Error(`rm ${path} failed (${res.exitCode}): ${res.stderr}`);
      },
    };

    this.desktop = {
      liveUrl: (mode = 'view', ttlSeconds) =>
        this.agent.desktopSession(this.id, { mode, ...(ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {}) }),
      axTree: () => this.agent.desktopAction(this.id, { type: 'ax_snapshot' }),
      domTree: () => this.agent.desktopAction(this.id, { type: 'dom_snapshot' }),
      annotatedScreenshot: () => this.agent.desktopAction(this.id, { type: 'annotated_screenshot' }),
      clickRef: (ref) => this.agent.desktopAction(this.id, { type: 'click_ref', ref }),
      typeRef: (ref, text) => this.agent.desktopAction(this.id, { type: 'type_ref', ref, text }),
      waitFor: (selector, timeoutMs = 5000) =>
        this.agent.desktopAction(this.id, { type: 'wait_for_selector', selector, timeout_ms: timeoutMs }),
      click: (x, y) => this.agent.desktopAction(this.id, { type: 'click', x, y }),
      type: (text) => this.agent.desktopAction(this.id, { type: 'type', text }),
      key: (key) => this.agent.desktopAction(this.id, { type: 'key', key }),
      action: (input) => this.agent.desktopAction(this.id, input),
    };

    this.browser = {
      cdpUrl: (ttlSeconds) => this.agent.browserCDP(this.id, ttlSeconds),
    };

    this.mcp = {
      connect: (input) => this.agent.addMCPConnector(this.id, input),
      list: async () => (await this.agent.listMCPConnectors(this.id)).connectors ?? [],
      revoke: (connectorId) => this.agent.deleteMCPConnector(this.id, connectorId),
    };
  }

  /**
   * Opens a ready-to-use sandbox in one call. Auto-detects local repo setup and zero-secret `.env`
   * broker bindings when `from` or `envFile` is supplied.
   */
  static async open(opts: SandboxOpenOptions = {}): Promise<Sandbox> {
    const auth = resolveAuth(opts);
    const sandboxes = new Sandboxes(auth);
    const agent = new AgentCloudClient(auth);

    let setup: DetectedProjectSetup | undefined;
    let envPlan: EnvBrokerPlan | undefined;
    const envFiles = opts.envFile ? (Array.isArray(opts.envFile) ? opts.envFile : [opts.envFile]) : undefined;
    if (opts.from !== undefined) {
      setup = detectProjectSetup(opts.from, {
        ...(envFiles ? { envFiles } : {}),
        ...(opts.target ? { target: opts.target } : {}),
      });
      envPlan = setup.envPlan;
    } else if (envFiles && envFiles.length > 0) {
      envPlan = loadEnvBrokerPlan(envFiles);
    }

    const pkg: SandboxPackage =
      opts.package ?? (opts.desktop ? 'desktop' : opts.browser ? 'browser' : opts.agentBox ? 'agent_box' : 'standard');
    const target: ExecutionTarget = opts.target ?? setup?.executionTarget ?? 'cloud';

    const explicitAllow = opts.allowDomains ?? [];
    const explicitDeny = opts.denyDomains ?? [];
    const strictAllowlist = opts.network === 'allowlist' || explicitAllow.length > 0 || explicitDeny.length > 0;
    const allowDomains = new Set<string>(explicitAllow);
    if (strictAllowlist) {
      for (const d of envPlan?.allowDomains ?? []) allowDomains.add(d);
      if (opts.secrets) {
        for (const s of Object.values(opts.secrets)) {
          for (const h of s.hosts) allowDomains.add(h);
        }
      }
    }
    const network: SandboxNetworkMode | undefined = opts.network ?? (strictAllowlist ? 'allowlist' : undefined);
    const wakeOnHttp = opts.wakeOnHttp !== undefined ? opts.wakeOnHttp : Boolean(opts.agentBox);

    const resolvedName = opts.name ?? setup?.name;
    const payload: CreateAgentSandboxInput = {
      ...(resolvedName ? { name: resolvedName } : {}),
      ...(opts.size ? { size: opts.size } : {}),
      package: pkg,
      execution_target: target,
      ...(opts.computeClass ? { compute_class: opts.computeClass } : {}),
      ...(opts.region ? { region: opts.region } : {}),
      ...(opts.nestedKvm ? { nested_kvm: true } : {}),
      ...(wakeOnHttp ? { wake_on_http: true } : opts.wakeOnHttp === false ? { wake_on_http: false } : {}),
      ...(opts.autoSnapshotSeconds !== undefined ? { auto_snapshot_interval_seconds: opts.autoSnapshotSeconds } : {}),
      ...(opts.autoSnapshotKeep !== undefined ? { auto_snapshot_keep: opts.autoSnapshotKeep } : {}),
      ...(opts.sleepAfterSeconds !== undefined ? { sleep_after_seconds: opts.sleepAfterSeconds } : {}),
      ...(opts.pauseAfterSeconds !== undefined ? { idle: { pause_after_seconds: opts.pauseAfterSeconds } } : {}),
      ...(opts.lifetimeSeconds !== undefined ? { lifetime_seconds: opts.lifetimeSeconds } : {}),
      ...(network ? { network } : {}),
      ...(strictAllowlist && (allowDomains.size > 0 || explicitDeny.length > 0)
        ? {
            network_policy: {
              ...(allowDomains.size > 0 ? { allow_domains: [...allowDomains].sort() } : {}),
              ...(explicitDeny.length ? { deny_domains: explicitDeny } : {}),
              audit_logs: true,
            },
          }
        : {}),
      ...(opts.endUserId ? { end_user_id: opts.endUserId } : {}),
      ...(opts.mounts?.length ? { mounts: opts.mounts } : {}),
      ...(opts.image ? { image: opts.image } : {}),
      ...(opts.environment ? { environment: opts.environment } : {}),
    };

    const created = await sandboxes.create(payload as Parameters<Sandboxes['create']>[0]);
    try {
      if (opts.wait !== false) {
        await sandboxes.waitFor(created.id, 'running');
      }

      // Bind zero-secret-in-VM egress credentials automatically onto the host broker.
      const creds = [...(envPlan?.brokerCredentials ?? [])];
      if (opts.secrets) {
        for (const [name, binding] of Object.entries(opts.secrets)) {
          creds.push({
            name,
            value: binding.value,
            allowed_hosts: binding.hosts,
            inject_location: binding.injectLocation ?? 'header',
            header_name: binding.header ?? 'Authorization',
          });
        }
      }
      for (const c of creds) {
        await agent.addCredential(created.id, c);
      }
    } catch (err) {
      await sandboxes.delete(created.id).catch(() => undefined);
      throw err;
    }

    return new Sandbox({
      id: created.id,
      target,
      ...(setup ? { setup } : {}),
      sandboxes,
      agent,
      ...(opts.onClose ? { onClose: opts.onClose } : {}),
    });
  }

  /** Attaches to an existing sandbox by ID with zero boilerplate. */
  static connect(id: string, opts: EasySandboxAuth & { onClose?: 'sleep' | 'delete' | 'keep' } = {}): Sandbox {
    const auth = resolveAuth(opts);
    return new Sandbox({
      id,
      sandboxes: new Sandboxes(auth),
      agent: new AgentCloudClient(auth),
      onClose: opts.onClose ?? 'keep',
    });
  }

  /** Runs up to 256 isolated tasks concurrently in one call. */
  static swarm(input: SwarmExecInput, opts: EasySandboxAuth = {}) {
    const agent = new AgentCloudClient(resolveAuth(opts));
    return agent.execSwarm(input);
  }

  /** Runs a shell string or direct argv command inside the sandbox and collects stdout/stderr. */
  async run(command: string | string[], opts: RunCommandOptions = {}): Promise<RunCommandResult> {
    const argv = typeof command === 'string' ? ['sh', '-lc', command] : command;
    const res = await this.sandboxes.run(this.id, argv, {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.user ? { user: opts.user } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, ok: res.exitCode === 0 };
  }

  /** Exposes a port at its own HTTPS URL (zero-drop wake-on-HTTP enabled at relay & edge). */
  port(port: number, opts?: SandboxURLOptions): Promise<SandboxPortURL> {
    return this.sandboxes.url(this.id, port, opts);
  }

  /** Issues a short-lived Direct SSH / SFTP v3 / SCP token (zero sshd or keys in VM). */
  ssh(opts: { ttlSeconds?: number; allowSftp?: boolean; allowPortForward?: boolean } = {}) {
    return this.agent.sshToken(this.id, {
      ...(opts.ttlSeconds !== undefined ? { ttl_seconds: opts.ttlSeconds } : {}),
      ...(opts.allowSftp !== undefined ? { allow_sftp: opts.allowSftp } : {}),
      ...(opts.allowPortForward !== undefined ? { allow_port_forward: opts.allowPortForward } : {}),
    });
  }

  /** Live-forks this running sandbox (RAM + open processes + disk) into a new Sandbox handle in 1 call. */
  async fork(opts: { mode?: ForkMode; name?: string; size?: string; wait?: boolean } = {}): Promise<Sandbox> {
    const forked = await this.agent.liveFork(this.id, {
      mode: opts.mode ?? 'memory',
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.size ? { size: opts.size } : {}),
    });
    const childId = String((forked.computer as { id?: string } | undefined)?.id ?? forked.id ?? '');
    if (!childId) throw new Error('live fork response missing child sandbox id');
    if (opts.wait !== false) {
      try {
        await this.sandboxes.waitFor(childId, 'running');
      } catch (err) {
        await this.sandboxes.delete(childId).catch(() => undefined);
        throw err;
      }
    }
    return new Sandbox({
      id: childId,
      target: this.target,
      sandboxes: this.sandboxes,
      agent: this.agent,
      onClose: this.onCloseMode,
    });
  }

  /** Captures a tiny (~50 KB XOR-diff) joint LLM-turn + live VM-RAM checkpoint before a tool call. */
  checkpoint(input: {
    sessionId: string;
    turn: number;
    toolCallId?: string;
    journalOffset?: number;
    codec?: 'zstd' | 's2' | 'lz4' | 'raw';
    metadata?: Record<string, unknown>;
  }) {
    return this.agent.createSessionCheckpoint(input.sessionId, {
      computer_id: this.id,
      turn_number: input.turn,
      ...(input.toolCallId ? { tool_call_id: input.toolCallId } : {}),
      ...(input.journalOffset !== undefined ? { journal_offset: input.journalOffset } : {}),
      ...(input.codec ? { codec: input.codec } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    });
  }

  /** Rewinds both conversation state and live sandbox RAM+disk to a prior turn checkpoint. */
  rewind(input: { sessionId: string; checkpointId?: string; turn?: number; forkNew?: boolean; name?: string }) {
    return this.agent.rewindSession(input.sessionId, {
      ...(input.checkpointId ? { checkpoint_id: input.checkpointId } : {}),
      ...(input.turn !== undefined ? { turn_number: input.turn } : {}),
      ...(input.forkNew ? { fork_new: true } : {}),
      ...(input.name ? { name: input.name } : {}),
    });
  }

  /** Forks N parallel branches from a checkpoint across models/prompts to prove cheapest passing variant. */
  branchEval(input: { sessionId: string; checkpointId?: string; turn?: number; variants: SessionBranchEvalInput['variants'] }) {
    return this.agent.createSessionBranchEval(input.sessionId, {
      ...(input.checkpointId ? { checkpoint_id: input.checkpointId } : {}),
      ...(input.turn !== undefined ? { turn_number: input.turn } : {}),
      variants: input.variants,
    });
  }

  sleep() {
    return this.sandboxes.sleep(this.id);
  }

  async resume(wait = true) {
    await this.sandboxes.resume(this.id);
    if (wait) await this.sandboxes.waitFor(this.id, 'running');
  }

  delete() {
    this.closed = true;
    return this.sandboxes.delete(this.id);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.onCloseMode === 'delete') {
      await this.sandboxes.delete(this.id);
    } else if (this.onCloseMode === 'sleep') {
      await this.sandboxes.sleep(this.id);
    }
  }
}

// Enable `await using box = await Sandbox.open(...)` on ES2024+ / Node 22+ runtimes without
// requiring ESNext lib definitions in downstream TypeScript builds.
const asyncDisposeSymbol = (Symbol as unknown as { asyncDispose?: symbol }).asyncDispose;
if (asyncDisposeSymbol) {
  Object.defineProperty(Sandbox.prototype, asyncDisposeSymbol, {
    value(this: Sandbox): Promise<void> {
      return this.close();
    },
    configurable: true,
  });
}

export { Sandbox as SandboxHandle };
export { detectProjectSetup, loadEnvBrokerPlan, type DetectedProjectSetup, type EnvBrokerPlan };
