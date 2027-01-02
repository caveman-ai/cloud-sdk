/**
 * Consolidated TypeScript type-contract checks compiled by `tsc --project tsconfig.test.json`.
 * Covers assembly, cloud operations, context-pack, exporter, optimize/cache/receipt,
 * runtime-policy, task-profile, and tool-search public type surfaces.
 */
import type {
  AssembleOptions,
  AssemblyResult,
  AssemblySlot,
  CacheOption,
  Cave,
  CaveReceipt,
  CaveTool,
  CaveTrace,
  ContextPackItem,
  ContextPackResult,
  DecideOptions,
  EmitCacheHints,
  GatewayOptions,
  OTelExporter,
  OTelSpan,
  OptimizeOption,
  PolicyDecision,
  PolicyDecisionReason,
  PolicySpanRecorder,
  PolicySpanSink,
  RuntimePolicyClient,
  RuntimePolicyDoc,
  RuntimePolicyOptions,
  RuntimePolicyRefresh,
  RuntimePolicyState,
  SpanOptions,
  TaskProfile,
  ToolSearchResult,
} from "../src/index.js";
import { policyUnitFraction } from "../src/index.js";
import { Cloud, type CloudOperations, type ResolvedPrompt } from "../src/cloud.js";
import { Eval, type EvalResult } from "../src/evals.js";

// Assembly
{
  const _check = (cave: Cave, slots: AssemblySlot[], emitCacheHints: EmitCacheHints) => {
    const options: AssembleOptions = { provider: "anthropic", model: "claude-test", sessionId: "session-1", slots, emitCacheHints };
    const result: AssemblyResult = cave.assemble(options);
    const _request: Record<string, unknown> = result.request;
    const _header: string = result.headers["x-cave-assembly"];
    const _basis: "inferred" = result.basis;
    const _vbb: true = result.volatileBelowBreakpoint;
    void _request; void _header; void _basis; void _vbb;
  };
  void _check;
}

// Cloud operations + Eval harness
{
  type Assertion = CloudOperations["scenarios.create"]["input"]["assertions"][number];
  const assertion: Assertion = { subject: "output", pointer: "/", operator: "equals", value: "expected" };
  // @ts-expect-error Assertions require subject, pointer, operator and value.
  const missing: Assertion = {};
  // @ts-expect-error An arbitrary string cannot replace a typed assertion.
  const invalid: Assertion = "passed";
  void assertion; void missing; void invalid;

  const auditPage: CloudOperations["audit.list"]["input"] = {
    cursor: "opaque", limit: 50, action: "policy.publish", actor_id: "user-1",
    since: "2026-09-01T00:00:00Z", until: "2026-09-02T00:00:00Z",
  };
  const auditNext: CloudOperations["audit.list"]["output"]["next_cursor"] = "opaque";
  void auditPage; void auditNext;

  const _checkCloud = (cloud: Cloud) => {
    const byId: Promise<{ data: CloudOperations["prompts.get"]["output"] }> = cloud.prompts.get({ prompt_id: "id" });
    const bySlug: Promise<ResolvedPrompt> = cloud.prompts.get("support-reply", { environment: "staging" });
    const evaluated: Promise<EvalResult> = Eval("support", {
      cloud, data: [{ input: "q" }], task: (input) => input, criteria: ["Grounded", ({ output }) => output === "a"],
    });
    void byId; void bySlug; void evaluated;
  };
  void _checkCloud;
}

// Context pack
{
  const _check = (cave: Cave, items: ContextPackItem[], result: ContextPackResult) => {
    const _p: Promise<ContextPackResult> = cave.context.pack("deploy failure", items, { maxTokens: 8_000, reserveTokens: 1_000 });
    const _items: ContextPackItem[] = result.items;
    const _deferred: string[] = result.deferredIds;
    const _basis: "inferred" = result.basis;
    void _p; void _items; void _deferred; void _basis;
  };
  void _check;
}

// OTel exporter
{
  const _check = (cave: Cave) => {
    const exporter: OTelExporter = cave.exporter();
    const _withName: OTelExporter = cave.exporter({ serviceName: "svc" });
    const span: OTelSpan = exporter.recordSpan("chat");
    const _opts: SpanOptions = { provider: "openai", model: "gpt-5.5", inputTokens: 10, status: "ok" };
    const _spanWithOpts: OTelSpan = exporter.recordSpan("chat", _opts);
    const _fields: [string, string, string, number, Record<string, string | number | boolean>] = [
      span.traceId, span.spanId, span.parentSpanId, span.statusCode, span.attributes,
    ];
    const _methods: [number, Promise<Record<string, unknown>>, Promise<Record<string, unknown>>, Record<string, unknown>, string, string] = [
      exporter.pending, exporter.export(), exporter.flush(), exporter.buildPayload(), exporter.newTraceId(), exporter.newSpanId(),
    ];
    void _withName; void _spanWithOpts; void _fields; void _methods;
  };
  void _check;
}

// Optimize, Cache, GatewayOptions, CaveReceipt
{
  const _off: OptimizeOption = "off";
  const _all: OptimizeOption = { compress: false, cacheHints: false, routing: false };
  const _up: OptimizeOption = { compress: true, routing: true, style: "caveman" };
  const _none: OptimizeOption = {};
  const _cond = (flag: boolean): OptimizeOption => ({ compress: flag ? false : undefined });
  // @ts-expect-error — "on" is not an optimize value; "off" is the only string.
  const _bad: OptimizeOption = "on";
  // @ts-expect-error — unknown field, caught at compile time.
  const _typo: OptimizeOption = { compres: false };
  // @ts-expect-error — closed style set.
  const _badStyle: OptimizeOption = { style: "terse" };

  const _c1: CacheOption = "force";
  const _c2: CacheOption = "disable";
  const _c3: CacheOption = { ttlSeconds: 900 };
  const _c4: CacheOption = "semantic";
  const _c5: CacheOption = { ttlSeconds: 900, semantic: true };
  // @ts-expect-error — "respect" is the absent-header default.
  const _badCache: CacheOption = "respect";

  const _gateway: GatewayOptions = {
    apiKey: "cave_live_x", baseURL: "https://gateway.caveman.so", agent: "support-bot", workflow: "refunds",
    optimize: { compress: true, style: "caveman" }, cache: { ttlSeconds: 900 }, cacheKey: "tenant-42",
  };
  const _empty: CaveReceipt = {};
  const _full: CaveReceipt = {
    mode: "optimize", optimizations: ["caveman-compression"], cacheStatus: "hit", optimizeApplied: ["compress"],
    optimizeDenied: { route: "capability_off" }, cacheMode: "force", responseCache: "hit_semantic",
    semanticSimilarity: 0.94, requestId: "req_1", compressionRatio: 0.6, tokensBefore: 1200, tokensAfter: 720,
    recoveryHandle: "ccr_abc",
  };
  void _off; void _all; void _up; void _none; void _cond; void _bad; void _typo; void _badStyle;
  void _c1; void _c2; void _c3; void _c4; void _c5; void _badCache; void _gateway; void _empty; void _full;
}

// Runtime policy
{
  const _check = (
    cave: Cave, options: RuntimePolicyOptions, refreshed: RuntimePolicyRefresh,
    decideOptions: DecideOptions, exporter: OTelExporter, trace: CaveTrace, doc: RuntimePolicyDoc,
  ) => {
    const client: RuntimePolicyClient = cave.runtimePolicy();
    const _pinned: RuntimePolicyClient = cave.runtimePolicy({ publicKey: "IVL4", autoRefreshSeconds: 60, killEnv: "CAVEMAN_POLICY_KILL" });
    const _fromOpts: RuntimePolicyClient = cave.runtimePolicy(options);
    const _refresh: Promise<RuntimePolicyRefresh> = client.refresh();
    const _ok: [boolean, boolean, string | undefined] = [refreshed.ok, refreshed.signed, refreshed.error];
    const decision: PolicyDecision = client.decide("fix_failing_test_with_stacktrace", { unitKey: "task-a", context: { language: "typescript" } });
    const _fromDecide: PolicyDecision = client.decide("f", decideOptions);
    const _kind: "execute" | "fallback" | "baseline" = decision.decision;
    const _reason: PolicyDecisionReason = decision.reason;
    const _state: RuntimePolicyState = client.state();
    const _sink1: PolicySpanRecorder = exporter;
    const _sink2: PolicySpanSink = exporter;
    const _sink3: PolicySpanSink = trace;
    const _traced1: PolicyDecision = client.decide("f", { unitKey: "u", trace: exporter });
    const _traced2: PolicyDecision = client.decide("f", { unitKey: "u", trace });
    const _docFields: [string, string, string, string | undefined, number | undefined, number | undefined] = [
      doc.id, doc.task_family, doc.execute.workflow, doc.applies_when?.[0]?.op, doc.experiment?.arms[0]?.fraction, doc.experiment?.holdout_frac,
    ];
    const _fraction: number = policyUnitFraction("proj-a", "exp-1", "task-1");
    client.kill();
    client.close();
    void _pinned; void _fromOpts; void _refresh; void _ok; void _fromDecide; void _kind; void _reason;
    void _state; void _sink1; void _sink2; void _sink3; void _traced1; void _traced2; void _docFields; void _fraction;
  };
  void _check;
}

// TaskProfile
{
  const _full: TaskProfile = {
    quality_floor: 0.98, alpha: 7, candidate_allowlist: ["anthropic/*"], candidate_denylist: ["openai:gpt-5.5-pro"],
    max_p95_latency_delta_ms: 500, max_error_delta: 0.01, max_cost_ratio: 0.5, cascade_enabled: true,
    cascade_tau: 0.42, max_escalation_rate: 0.2, stickiness: "conversation", cross_provider: true,
    data_residency: ["eu"], trusted_route_hints: ["x-cave-route"],
  };
  const _empty: TaskProfile = {};
  void _full; void _empty;
}

// Tool search
{
  const _check = (cave: Cave, catalog: CaveTool[], r: ToolSearchResult) => {
    const _s: Promise<ToolSearchResult> = cave.tools({ catalog }).search("find customer");
    const _d: Promise<ToolSearchResult> = cave.toolSearch(catalog, "find customer");
    const _o: Promise<ToolSearchResult> = cave.tools({ catalog, strategy: "deferred" }).search("q", {
      maxTools: 5, context: "ctx", workflow: "wf", toolSessionId: "tool-session-1",
    });
    const _fields: [CaveTool[], number, number, number, string, string | undefined, number, number] = [
      r.tools, r.sentSchemaTokens, r.fullSchemaTokens, r.deferredCount, r.method, r.sessionId, r.savedTokens, r.reductionPct,
    ];
    const handle = cave.tools({ catalog, strategy: "deferred", initialToolCount: 4 });
    const _strategy: "all" | "deferred" = handle.strategy;
    const _initial: CaveTool[] = handle.initial;
    void _s; void _d; void _o; void _fields; void _strategy; void _initial;
  };
  void _check;
}

export {};
