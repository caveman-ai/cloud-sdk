// Agent Cloud parity & fluent BuildSpec SDK surface for TypeScript.
// Works seamlessly with Sandboxes (code:run keys) against Caveman Cloud's control plane.

export type SandboxPackage = 'standard' | 'browser' | 'desktop' | 'agent_box';
export type SandboxNetworkMode = 'none' | 'internet' | 'allowlist';
export type ComputeClass = 'standard' | 'performance' | 'nested';
export type ExecutionTarget = 'cloud' | 'mac' | 'auto';
export type PortProtocol = 'http' | 'tcp';
export type ForkMode = 'memory' | 'disk';
export type VolumeKind = 'persistent' | 's3' | 'r2' | 'gcs';

export interface CreateAgentSandboxInput {
  name?: string;
  size?: string;
  package?: SandboxPackage;
  compute_class?: ComputeClass;
  execution_target?: ExecutionTarget;
  region?: string;
  nested_kvm?: boolean;
  auto_snapshot_interval_seconds?: number;
  auto_snapshot_keep?: number;
  sleep_after_seconds?: number;
  idle?: { pause_after_seconds: number };
  lifetime_seconds?: number;
  network?: SandboxNetworkMode;
  network_policy?: NetworkPolicySpec;
  end_user_id?: string;
  wake_on_http?: boolean;
  mounts?: MountSpec[];
  image?: string;
  environment?: string;
}

export interface NetworkPolicySpec {
  allow_domains?: string[];
  deny_domains?: string[];
  allow_cidrs?: string[];
  deny_cidrs?: string[];
  audit_logs?: boolean;
}

export interface MountSpec {
  volume_id?: string;
  drive_id?: string;
  mount_path: string;
  read_only?: boolean;
}

export interface BuildSpec {
  base_image: string;
  apt?: string[];
  pip?: string[];
  npm?: string[];
  run?: string[];
  env?: Record<string, string>;
  workdir?: string;
  user?: string;
  files?: Record<string, string>;
  ports?: number[];
  /** Command run once during build to capture a pre-warmed memory+UFFD working-set snapshot (~25-50ms cold start). */
  warmup_command?: string;
  /** Maximum warmup command execution time in seconds (5..300, default 60). */
  warmup_timeout_seconds?: number;
}

/**
 * Fluent declarative custom-image builder compiling deterministically on Caveman Cloud.
 * Example:
 *   ImageBuilder.from('python:3.12-slim').apt('git', 'curl').pip('playwright==1.49.0').workdir('/workspace').build()
 */
export class ImageBuilder {
  private readonly spec: BuildSpec;

  private constructor(baseImage: string) {
    this.spec = { base_image: baseImage };
  }

  static from(baseImage: string): ImageBuilder {
    return new ImageBuilder(baseImage);
  }

  apt(...packages: string[]): this {
    this.spec.apt = [...(this.spec.apt ?? []), ...packages];
    return this;
  }

  pip(...packages: string[]): this {
    this.spec.pip = [...(this.spec.pip ?? []), ...packages];
    return this;
  }

  npm(...packages: string[]): this {
    this.spec.npm = [...(this.spec.npm ?? []), ...packages];
    return this;
  }

  run(...commands: string[]): this {
    this.spec.run = [...(this.spec.run ?? []), ...commands];
    return this;
  }

  env(vars: Record<string, string>): this {
    this.spec.env = { ...(this.spec.env ?? {}), ...vars };
    return this;
  }

  workdir(dir: string): this {
    this.spec.workdir = dir;
    return this;
  }

  user(userSpec: string): this {
    this.spec.user = userSpec;
    return this;
  }

  file(destPath: string, content: string): this {
    this.spec.files = { ...(this.spec.files ?? {}), [destPath]: content };
    return this;
  }

  expose(...ports: number[]): this {
    this.spec.ports = [...(this.spec.ports ?? []), ...ports];
    return this;
  }

  /** Pre-warm this custom image by running command once at build time and snapshotting hot RAM + UFFD working set. */
  warmup(command: string, timeoutSeconds?: number): this {
    this.spec.warmup_command = command;
    if (timeoutSeconds !== undefined) this.spec.warmup_timeout_seconds = timeoutSeconds;
    return this;
  }

  build(): BuildSpec {
    return structuredClone(this.spec);
  }
}

export interface EgressCredentialInput {
  name: string;
  value: string;
  allowed_hosts: string[];
  inject_location?: 'header' | 'basic_auth' | 'query';
  header_name?: string;
}

export interface DesktopActionInput {
  type:
    | 'screenshot'
    | 'click'
    | 'double_click'
    | 'right_click'
    | 'move'
    | 'drag'
    | 'scroll'
    | 'type'
    | 'key'
    | 'clipboard_get'
    | 'clipboard_set'
    | 'ax_snapshot'
    | 'dom_snapshot'
    | 'annotated_screenshot'
    | 'click_ref'
    | 'type_ref'
    | 'wait_for_selector';
  x?: number;
  y?: number;
  to_x?: number;
  to_y?: number;
  delta_y?: number;
  text?: string;
  key?: string;
  delay_ms?: number;
  ref?: number;
  selector?: string;
  timeout_ms?: number;
}

export interface SessionCheckpointInput {
  computer_id: string;
  turn_number: number;
  tool_call_id?: string;
  journal_offset?: number;
  codec?: 'zstd' | 's2' | 'lz4' | 'raw';
  diff_bytes?: number;
  working_set_bytes?: number;
  metadata?: Record<string, unknown>;
}

export interface SessionRewindInput {
  turn_number?: number;
  checkpoint_id?: string;
  fork_new?: boolean;
  name?: string;
}

export interface SessionBranchEvalInput {
  checkpoint_id?: string;
  turn_number?: number;
  variants: Array<{
    name: string;
    model: string;
    prompt_override?: string;
    verify_command?: string;
  }>;
}

export interface VolumeCreateInput {
  name: string;
  kind: VolumeKind;
  size_gib?: number;
  bucket?: string;
  prefix?: string;
  endpoint?: string;
  region?: string;
  credentials?: Record<string, string>;
  end_user_id?: string;
}

export interface EndUserQuotaInput {
  max_sandboxes: number;
  max_awake_sandboxes: number;
  monthly_budget_micros: number;
  allowed_packages?: SandboxPackage[];
  disabled?: boolean;
}

export interface SwarmExecInput {
  name?: string;
  base_snapshot_id?: string;
  fork_mode?: ForkMode;
  package?: SandboxPackage;
  size?: string;
  concurrency?: number;
  end_user_id?: string;
  tasks: Array<{ id?: string; command: string; env?: Record<string, string> }>;
}

/**
 * Typed client for Caveman Cloud Agent Cloud Parity APIs:
 * Live memory fork, zero-secret-in-VM credentials broker, desktop/CDP streaming,
 * direct SSH/SFTP tokens, external S3/R2/GCS volumes, B2B2C end-user isolation,
 * fluent BuildSpec custom images, and 1-call batch/swarm fan-out.
 */
export class AgentCloudClient {
  private readonly base: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(options: { controlURL: string; apiKey: string; fetch?: typeof globalThis.fetch; timeoutMs?: number }) {
    this.base = options.controlURL.replace(/\/+$/, '').replace(/\/api\/v1$/, '') + '/api/v1';
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(this.base + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        if (!res.ok) {
          throw new Error(`cave_request_failed (${res.status}): ${text.slice(0, 200) || 'request failed'}`);
        }
        throw new Error(`cave_invalid_response (${res.status}): expected JSON response`);
      }
    }
    if (!res.ok) {
      const err = (parsed?.error ?? {}) as { code?: string; message?: string };
      throw new Error(`${err.code ?? 'cave_request_failed'} (${res.status}): ${err.message ?? 'request failed'}`);
    }
    return parsed as T;
  }

  liveFork(sandboxId: string, input: { mode?: ForkMode; codec?: 'zstd' | 's2' | 'lz4'; name?: string; size?: string; network?: SandboxNetworkMode; end_user_id?: string; wake_on_http?: boolean } = {}) {
    return this.req<Record<string, unknown>>('POST', `/code/computers/${encodeURIComponent(sandboxId)}/fork`, input);
  }

  addCredential(sandboxId: string, input: EgressCredentialInput) {
    return this.req<Record<string, unknown>>('POST', `/code/computers/${encodeURIComponent(sandboxId)}/credentials`, input);
  }

  listCredentials(sandboxId: string) {
    return this.req<{ credentials: Array<Record<string, unknown>> }>('GET', `/code/computers/${encodeURIComponent(sandboxId)}/credentials`);
  }

  deleteCredential(sandboxId: string, credentialId: string) {
    return this.req<{ revoked: boolean }>('DELETE', `/code/computers/${encodeURIComponent(sandboxId)}/credentials/${encodeURIComponent(credentialId)}`);
  }

  updateNetwork(sandboxId: string, network: SandboxNetworkMode, networkPolicy?: NetworkPolicySpec) {
    return this.req<Record<string, unknown>>('PUT', `/code/computers/${encodeURIComponent(sandboxId)}/network`, { network, ...(networkPolicy ? { network_policy: networkPolicy } : {}) });
  }

  listEgressLogs(sandboxId: string) {
    return this.req<{ logs: Array<Record<string, unknown>> }>('GET', `/code/computers/${encodeURIComponent(sandboxId)}/egress/logs`);
  }

  desktopSession(sandboxId: string, input: { mode?: 'view' | 'control'; ttl_seconds?: number } = {}) {
    return this.req<Record<string, unknown>>('POST', `/code/computers/${encodeURIComponent(sandboxId)}/desktop/session`, input);
  }

  browserCDP(sandboxId: string, ttlSeconds?: number) {
    return this.req<Record<string, unknown>>('POST', `/code/computers/${encodeURIComponent(sandboxId)}/browser/cdp`, ttlSeconds ? { ttl_seconds: ttlSeconds } : {});
  }

  desktopAction(sandboxId: string, action: DesktopActionInput) {
    return this.req<Record<string, unknown>>('POST', `/code/computers/${encodeURIComponent(sandboxId)}/desktop/action`, action);
  }

  sshToken(sandboxId: string, input: { ttl_seconds?: number; allow_sftp?: boolean; allow_port_forward?: boolean } = {}) {
    return this.req<Record<string, unknown>>('POST', `/code/computers/${encodeURIComponent(sandboxId)}/ssh/token`, input);
  }

  createImage(input: { image?: string; dockerfile?: string; context?: string; build_spec?: BuildSpec | ImageBuilder; rebuild?: boolean }) {
    const payload = {
      ...input,
      ...(input.build_spec instanceof ImageBuilder ? { build_spec: input.build_spec.build() } : {}),
    };
    return this.req<Record<string, unknown>>('POST', '/code/environments/images', payload);
  }

  createVolume(input: VolumeCreateInput) {
    return this.req<Record<string, unknown>>('POST', '/code/volumes', input);
  }

  listVolumes(endUserId?: string) {
    const q = endUserId ? `?end_user_id=${encodeURIComponent(endUserId)}` : '';
    return this.req<{ volumes: Array<Record<string, unknown>> }>('GET', `/code/volumes${q}`);
  }

  deleteVolume(volumeId: string) {
    return this.req<{ archived: boolean }>('DELETE', `/code/volumes/${encodeURIComponent(volumeId)}`);
  }

  attachMount(sandboxId: string, mount: MountSpec) {
    return this.req<Record<string, unknown>>('POST', `/code/computers/${encodeURIComponent(sandboxId)}/mounts`, mount);
  }

  listMounts(sandboxId: string) {
    return this.req<{ mounts: Array<Record<string, unknown>> }>('GET', `/code/computers/${encodeURIComponent(sandboxId)}/mounts`);
  }

  putEndUserQuota(endUserId: string, quota: EndUserQuotaInput) {
    return this.req<Record<string, unknown>>('PUT', `/code/end-users/${encodeURIComponent(endUserId)}/quota`, quota);
  }

  getEndUserQuota(endUserId: string) {
    return this.req<Record<string, unknown>>('GET', `/code/end-users/${encodeURIComponent(endUserId)}/quota`);
  }

  createEndUserToken(endUserId: string, input: { scopes?: string[]; ttl_seconds?: number } = {}) {
    return this.req<Record<string, unknown>>('POST', `/code/end-users/${encodeURIComponent(endUserId)}/tokens`, input);
  }

  revokeEndUserToken(endUserId: string, tokenId: string) {
    return this.req<{ revoked: boolean }>('DELETE', `/code/end-users/${encodeURIComponent(endUserId)}/tokens/${encodeURIComponent(tokenId)}`);
  }

  listEndUserSandboxes(endUserId: string) {
    return this.req<{ computers: Array<Record<string, unknown>> }>('GET', `/code/end-users/${encodeURIComponent(endUserId)}/sandboxes`);
  }

  execSwarm(input: SwarmExecInput) {
    return this.req<Record<string, unknown>>('POST', '/code/swarms/exec', input);
  }

  listSwarms() {
    return this.req<{ swarms: Array<Record<string, unknown>> }>('GET', '/code/swarms');
  }

  getSwarm(swarmId: string) {
    return this.req<Record<string, unknown>>('GET', `/code/swarms/${encodeURIComponent(swarmId)}`);
  }

  // Joint LLM-Turn + Live VM-RAM Time-Travel Checkpoints & N-Way Branch Evals.
  createSessionCheckpoint(sessionId: string, input: SessionCheckpointInput) {
    return this.req<Record<string, unknown>>('POST', `/code/sessions/${encodeURIComponent(sessionId)}/checkpoints`, input);
  }

  listSessionCheckpoints(sessionId: string) {
    return this.req<{ checkpoints: Array<Record<string, unknown>> }>('GET', `/code/sessions/${encodeURIComponent(sessionId)}/checkpoints`);
  }

  rewindSession(sessionId: string, input: SessionRewindInput) {
    return this.req<Record<string, unknown>>('POST', `/code/sessions/${encodeURIComponent(sessionId)}/rewind`, input);
  }

  createSessionBranchEval(sessionId: string, input: SessionBranchEvalInput) {
    return this.req<Record<string, unknown>>('POST', `/code/sessions/${encodeURIComponent(sessionId)}/branch-eval`, input);
  }

  getSessionBranchEval(sessionId: string, evalId: string) {
    return this.req<Record<string, unknown>>('GET', `/code/sessions/${encodeURIComponent(sessionId)}/branch-evals/${encodeURIComponent(evalId)}`);
  }

  // Sandbox-Scoped Zero-Secret-in-VM MCP & OAuth2 Connectors.
  addMCPConnector(
    sandboxId: string,
    input: {
      name: string;
      kind?: 'mcp_http' | 'mcp_sse' | 'oauth_api';
      upstream_url: string;
      auth_mode?: 'oauth2' | 'bearer' | 'api_key_header';
      header_name?: string;
      token_url?: string;
      scopes?: string[];
      allowed_tools?: string[];
      denied_tools?: string[];
      access_token?: string;
      refresh_token?: string;
      client_id?: string;
      client_secret?: string;
      api_key?: string;
      expires_in_seconds?: number;
    },
  ) {
    return this.req<Record<string, unknown>>('POST', `/code/computers/${encodeURIComponent(sandboxId)}/mcp-connectors`, input);
  }

  listMCPConnectors(sandboxId: string) {
    return this.req<{ connectors: Array<Record<string, unknown>> }>('GET', `/code/computers/${encodeURIComponent(sandboxId)}/mcp-connectors`);
  }

  deleteMCPConnector(sandboxId: string, connectorId: string) {
    return this.req<{ revoked: boolean }>(
      'DELETE',
      `/code/computers/${encodeURIComponent(sandboxId)}/mcp-connectors/${encodeURIComponent(connectorId)}`,
    );
  }
}
