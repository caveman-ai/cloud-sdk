// Re-export ComputeSDK drop-in Caveman provider under @caveman-ai/sdk/compat/computesdk.
import {
  Sandbox,
  resolveEasyAuth,
  type EasySandboxAuth,
  type SandboxOpenOptions,
} from '../easy.js';
import { Sandboxes, SandboxError } from '../sandboxes.js';
import type { ComputeClass, SandboxPackage } from '../sandboxes_parity.js';

export interface ComputeCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  provider: 'caveman';
}

export interface ComputeCodeResult {
  output: string;
  stderr: string;
  exitCode: number;
  language: 'python' | 'node';
  provider: 'caveman';
}

export interface ComputeFileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedTime: Date;
}

export interface ComputeCreateSandboxOptions {
  sandboxId?: string;
  name?: string;
  image?: string;
  envs?: Record<string, string>;
  timeout?: number;
  package?: SandboxPackage;
  size?: string;
  region?: string;
  computeClass?: ComputeClass;
  nestedKvm?: boolean;
  desktop?: boolean;
  browser?: boolean;
}

export interface ComputeProviderConfig extends EasySandboxAuth {
  defaultPackage?: SandboxPackage;
  defaultSize?: string;
  defaultRegion?: string;
  defaultComputeClass?: ComputeClass;
}

export interface ComputeSandbox {
  readonly sandboxId: string;
  readonly provider: 'caveman';
  readonly raw: Sandbox;
  runCommand(command: string, options?: { cwd?: string; env?: Record<string, string> }): Promise<ComputeCommandResult>;
  runCode(code: string, runtime?: 'python' | 'node'): Promise<ComputeCodeResult>;
  filesystem: {
    readFile(path: string): Promise<string>;
    writeFile(path: string, content: string): Promise<void>;
    mkdir(path: string): Promise<void>;
    readdir(path: string): Promise<ComputeFileEntry[]>;
    exists(path: string): Promise<boolean>;
    remove(path: string): Promise<void>;
  };
  getUrl(options: { port: number; protocol?: string; public?: boolean }): Promise<string>;
  destroy(): Promise<void>;
}

export interface ComputeProvider {
  readonly name: 'caveman';
  readonly sandbox: {
    create(options?: ComputeCreateSandboxOptions): Promise<ComputeSandbox>;
    getById(sandboxId: string): Promise<ComputeSandbox | null>;
    list(): Promise<ComputeSandbox[]>;
    destroy(sandboxId: string): Promise<void>;
  };
}

function wrapSandbox(box: Sandbox, defaultEnv: Record<string, string> = {}): ComputeSandbox {
  return {
    sandboxId: box.id,
    provider: 'caveman',
    raw: box,
    async runCommand(command, options = {}) {
      const started = Date.now();
      const mergedEnv = { ...defaultEnv, ...(options.env ?? {}) };
      const res = await box.run(command, {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      });
      return {
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        durationMs: Date.now() - started,
        provider: 'caveman',
      };
    },
    async runCode(code, runtime = 'python') {
      const argv = runtime === 'node' ? ['node', '-e', code] : ['python3', '-c', code];
      const res = await box.run(argv, Object.keys(defaultEnv).length > 0 ? { env: defaultEnv } : {});
      return {
        output: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        language: runtime,
        provider: 'caveman',
      };
    },
    filesystem: {
      readFile: (path) => box.files.readText(path),
      writeFile: async (path, content) => {
        await box.files.write(path, content);
      },
      mkdir: (path) => box.files.mkdir(path),
      readdir: async (path) => {
        const items = await box.files.list(path);
        const prefix = path.endsWith('/') ? path : path + '/';
        return items.map((item) => ({
          name: item.name,
          path: prefix + item.name,
          isDirectory: item.type === 'dir',
          size: item.size,
          modifiedTime: new Date(item.mtime),
        }));
      },
      exists: async (path) => (await box.run(['test', '-e', path])).exitCode === 0,
      remove: (path) => box.files.rm(path),
    },
    async getUrl({ port, public: isPublic }) {
      const info = await box.port(port, isPublic !== undefined ? { public: isPublic } : undefined);
      return info.url;
    },
    async destroy() {
      await box.delete();
    },
  };
}

/** Creates a ComputeSDK-compatible Caveman Cloud provider. */
export function cavemanProvider(config: ComputeProviderConfig = {}): ComputeProvider {
  const auth: EasySandboxAuth = {
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.controlURL ? { controlURL: config.controlURL } : {}),
    ...(config.relayURL ? { relayURL: config.relayURL } : {}),
    ...(config.fetch ? { fetch: config.fetch } : {}),
  };

  return {
    name: 'caveman',
    sandbox: {
      async create(options = {}) {
        const pkg = options.package ?? config.defaultPackage;
        const size = options.size ?? config.defaultSize;
        const region = options.region ?? config.defaultRegion;
        const computeClass = options.computeClass ?? config.defaultComputeClass;
        const openOpts: SandboxOpenOptions = {
          ...auth,
          ...(options.name ? { name: options.name } : {}),
          ...(options.image ? { image: options.image } : {}),
          ...(pkg ? { package: pkg } : {}),
          ...(options.desktop ? { desktop: true } : {}),
          ...(options.browser ? { browser: true } : {}),
          ...(size ? { size } : {}),
          ...(region ? { region } : {}),
          ...(computeClass ? { computeClass } : {}),
          ...(options.nestedKvm ? { nestedKvm: true } : {}),
          ...(options.timeout ? { lifetimeSeconds: Math.max(60, Math.ceil(options.timeout / 1000)) } : {}),
          onClose: 'delete',
        };
        const box = await Sandbox.open(openOpts);
        return wrapSandbox(box, options.envs);
      },
      async getById(sandboxId) {
        const box = Sandbox.connect(sandboxId, auth);
        try {
          await box.sandboxes.get(sandboxId);
          return wrapSandbox(box);
        } catch (err) {
          if (err instanceof SandboxError && err.status === 404) {
            return null;
          }
          throw err;
        }
      },
      async list() {
        const resolved = resolveEasyAuth(auth);
        const client = new Sandboxes(resolved);
        const all = [];
        let cursor: string | undefined;
        const seen = new Set<string>();
        for (;;) {
          const page = await client.list(cursor ? { cursor } : {});
          all.push(...(page.computers ?? []));
          if (!page.next_cursor || seen.has(page.next_cursor)) break;
          seen.add(page.next_cursor);
          cursor = page.next_cursor;
        }
        return all.map((c) => wrapSandbox(Sandbox.connect(c.id, auth)));
      },
      async destroy(sandboxId) {
        await Sandbox.connect(sandboxId, auth).delete();
      },
    },
  };
}
