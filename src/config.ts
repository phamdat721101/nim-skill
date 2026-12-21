/**
 * src/config.ts
 * -------------
 * Zod-validated nim.json loader + resolver. Absent (or `false`) block ⇒ that
 * layer resolves to `null` = disabled = no-op passthrough in the runtime
 * (byte-identical bare run — the rollback contract). Present block ⇒ defaults
 * filled. Single responsibility: parse + validate + resolve. No I/O beyond an
 * optional file read gated behind existsSync.
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { deriveOffStackByPath } from './workspace/rules.js';
import { basePricePerToken } from './cache/roi.js';
import { throttleSchema, resolveThrottleConfig } from './throttle/schema.js';
import type { ResolvedThrottleConfig } from './throttle/types.js';
import type {
  HarnessConfig,
  GuardConfig,
  ErrorHandlerConfig,
  EnforcerConfig,
  MonitorConfig,
  ContextConfig,
  MemoryConfig,
  ExecutionConfig,
  CacheConfig,
  CacheProvider,
  LessonsConfig,
  LogCompactConfig,
  GrillConfig,
  CompactConfig,
  SearchConfig,
  VerifyStrategy,
  EnforceMode,
} from './harness/types.js';
import type { DeliveryConfig } from './deliver/index.js';
import type { GlobalMemoryDeclaration } from './globalmem/types.js';
import type { HooksConfig } from './hooks/types.js';
import type { ResolvedGraphSourcesConfig } from './search/graph-sources/config-types.js';
import { DEFAULT_HOOKS } from './hooks/default-profile.js';
import { knowledgeConfigSchema, type ResolvedKnowledgeConfig } from './knowledge/schema.js';

// ─── Zod schemas ─────────────────────────────────────────────────────────

const verifyStrategySchema: z.ZodType<VerifyStrategy> = z.union([
  z.object({ kind: z.literal('nonempty') }),
  z.object({ kind: z.literal('json') }),
  z.object({ kind: z.literal('schema'), required: z.array(z.string()) }),
  z.object({
    kind: z.literal('math'),
    check: z.literal('invoice-sum'),
    itemsField: z.string(),
    totalField: z.string(),
  }),
  z.object({ kind: z.literal('test'), command: z.string() }),
  z.object({ kind: z.literal('lint'), command: z.string() }),
  z.object({ kind: z.literal('command'), command: z.string() }),
  z.object({ kind: z.literal('result'), successPath: z.string().min(1), successValue: z.boolean(), requiredPath: z.string().min(1).optional() }),
  z.object({ kind: z.literal('evidence'), claimField: z.string().min(1), evidenceField: z.string().min(1), forbiddenSource: z.string().min(1).optional() }),
  z.object({ kind: z.literal('envContract'), contract: z.string().min(1), configFiles: z.array(z.string().min(1)).optional(), root: z.string().min(1).optional() }),
  z.object({ kind: z.literal('spec-envelope'), knownSymbols: z.array(z.string()), workspaceRoot: z.string().min(1).optional(), specField: z.string().min(1).optional() }),
]);

const strategyName = z.enum(['nonempty', 'json', 'schema', 'math', 'test', 'lint', 'command', 'result']);

const costGateSchema = z.object({
  tools: z.array(z.string().min(1)).min(1),
  lookbackHours: z.number().int().positive().optional(),
  mode: z.enum(['strict', 'warn']).optional(),
});

const proposeSchema = z.object({
  require: z.boolean().optional(),
  approvalTtlMs: z.number().int().positive().optional(),
  proposalsDir: z.string().optional(),
});

const guardSchema = z
  .object({
    maxCostUsd: z.number().nonnegative().optional(),
    ratePerMin: z.number().int().positive().optional(),
    allowTools: z.array(z.string()).optional(),
    injection: z.enum(['off', 'strict']).optional(),
    taskBudgetUsd: z.number().positive().optional(),
    taskBudgetTokens: z.number().int().positive().optional(),
    maxDurationMs: z.number().int().positive().optional(),
    weeklyTokenBudget: z.number().int().positive().optional(),
    weeklyBudgetStore: z.string().optional(),
    propose: proposeSchema.optional(),
    costGate: z.union([costGateSchema, z.literal(false)]).optional(),
  })
  .refine((c) => !(c.taskBudgetUsd !== undefined && c.taskBudgetTokens !== undefined), {
    message: 'guard: taskBudgetUsd and taskBudgetTokens are mutually exclusive — set at most one',
    path: ['taskBudgetTokens'],
  });

const circuitBreakerSchema = z.object({
  failN: z.number().int().positive().optional(),
  cooldownMs: z.number().int().nonnegative().optional(),
  windowSize: z.number().int().positive().optional(),
});

const errorHandlerSchema = z.object({
  retries: z.number().int().nonnegative().optional(),
  backoff: z.enum(['exp-jitter', 'fixed', 'none']).optional(),
  baseDelayMs: z.number().int().nonnegative().optional(),
  circuitBreaker: z.union([circuitBreakerSchema, z.literal(false)]).optional(),
  expectedErrorPatterns: z.array(z.string().min(1)).optional(),
});

const enforcerSchema = z.object({
  strategies: z.array(z.union([verifyStrategySchema, strategyName])).optional(),
  maxHeals: z.number().int().optional(),
  mode: z.enum(['strict', 'warn', 'off']).optional(),
  strict: z.boolean().optional(),
  healFeedback: z.enum(['minimal', 'full']).optional(),
});

const monitorSchema = z.object({
  exporters: z.array(z.enum(['console', 'file', 'sentry'])).optional(),
  traceFile: z.string().optional(),
  tokenAccounting: z.boolean().optional(),
});

const contextSchema = z.object({
  progressive: z.boolean().optional(),
  maxInputTokens: z.number().int().positive().optional(),
  onExceed: z.enum(['compact', 'warn', 'block']).optional(),
  lean: z.boolean().optional(),
});

const memorySchema = z.object({
  verifyCache: z.boolean().optional(),
  priors: z.boolean().optional(),
  ttlMs: z.number().int().nonnegative().optional(),
  store: z.string().optional(),
  sessionStore: z.string().optional(),
});

const executionSchema = z.object({
  isolate: z.boolean().optional(),
  isolateOnRetry: z.boolean().optional(),
});

const cacheProviderSchema = z.enum([
  'auto', 'anthropic', 'minimax', 'qwen', 'openai', 'glm', 'gemini', 'deepseek',
]);

const cacheSchema = z.object({
  provider: cacheProviderSchema.optional(),
  strategy: z.enum(['prefix', 'explicit']).optional(),
  ttl: z.enum(['5m', '1h']).optional(),
  minTokens: z.number().int().positive().optional(),
  roi: z.boolean().optional(),
  breakEvenReads: z.number().positive().optional(),
  prices: z
    .record(z.object({ base: z.number().nonnegative(), cachedRead: z.number().nonnegative() }))
    .optional(),
});

/**
 * `lessons` is NESTED inside `harnessSchema` (unlike `workspace`, a top-level
 * sibling key) — `ctx.lessons` is a per-`runHarnessed()`-call concern, same
 * category as `cache`/`context`/`memory`, not a build-time/hook-native
 * concern like `workspace`/`baseline`/`profile`.
 */
const lessonsSchema = z.object({
  store: z.string().optional(),
  ttlMs: z.number().int().nonnegative().optional(),
});

/**
 * `logCompact` is NESTED inside `harnessSchema`, same category/reasoning as
 * `lessons` above — `ctx.logCompact` is a per-`runHarnessed()`-call concern.
 */
const logCompactSchema = z.object({
  maxLines: z.number().int().positive().optional(),
  strategy: z.enum(['cap', 'errors-only', 'incremental']).optional(),
  escalateOnEmpty: z.boolean().optional(),
  artifactDir: z.string().optional(),
});

const compactSchema = z.object({ outputSuffix: z.string().optional(), maxInvariants: z.number().int().positive().optional() });
const searchSchema = z.object({ topK: z.number().int().positive().optional(), minScore: z.number().nonnegative().optional() });

/**
 * AS-SCP context-graph ingestion sources — a sibling top-level nim.json key
 * (`harness.search.graph`), resolved independently via
 * `resolveSearchGraphConfig()` rather than folded into `resolveSearch()`/
 * `ResolvedSearchConfig` (src/search/types.ts's `SearchConfig` stays
 * byte-unmutated per the ground truth constraint). Every credential field is
 * an env-var NAME string, never a secret literal — the real secret is read
 * from `process.env[...]` only at ingest() call time inside each source.
 */
const gitGraphSourceSchema = z.object({ enabled: z.boolean().optional() });
const jiraGraphSourceSchema = z.object({ enabled: z.boolean().optional(), baseUrlEnv: z.string().min(1).optional(), tokenEnv: z.string().min(1).optional() });
const slackGraphSourceSchema = z.object({ enabled: z.boolean().optional(), baseUrlEnv: z.string().min(1).optional(), tokenEnv: z.string().min(1).optional() });
const githubGraphSourceSchema = z.object({ enabled: z.boolean().optional(), baseUrlEnv: z.string().min(1).optional(), tokenEnv: z.string().min(1).optional() });
const mcpGraphSourceSchema = z.object({ enabled: z.boolean().optional(), serverName: z.string().min(1).nullable().optional() });

const searchGraphSchema = z.object({
  git: gitGraphSourceSchema.optional(),
  jira: jiraGraphSourceSchema.optional(),
  slack: slackGraphSourceSchema.optional(),
  github: githubGraphSourceSchema.optional(),
  mcp: mcpGraphSourceSchema.optional(),
});

/**
 * `grill` is NESTED inside `harnessSchema` (same category/reasoning as
 * `lessons`/`logCompact` above) — `ctx.grill` is a per-`runHarnessed()`-call
 * concern for the compile step. CLI-native for start/next/answer/status.
 */
const grillSchema = z.object({
  store: z.string().optional(),
  domain: z.string().optional(),
  questionsPerBatch: z.number().int().min(1).max(10).optional(),
  minResolved: z.number().int().min(1).optional(),
});

const harnessSchema = z.object({
  guard: z.union([guardSchema, z.literal(false)]).optional(),
  errorHandler: z.union([errorHandlerSchema, z.literal(false)]).optional(),
  enforcer: z.union([enforcerSchema, z.literal(false)]).optional(),
  monitor: z.union([monitorSchema, z.literal(false)]).optional(),
  context: z.union([contextSchema, z.literal(false)]).optional(),
  memory: z.union([memorySchema, z.literal(false)]).optional(),
  knowledge: z.union([knowledgeConfigSchema, z.literal(false)]).optional(),
  execution: z.union([executionSchema, z.literal(false)]).optional(),
  cache: z.union([cacheSchema, z.literal(false)]).optional(),
  lessons: z.union([lessonsSchema, z.literal(false)]).optional(),
  logCompact: z.union([logCompactSchema, z.literal(false)]).optional(),
  compact: z.union([compactSchema, z.literal(false)]).optional(),
  search: z.union([searchSchema, z.literal(false)]).optional(),
  grill: z.union([grillSchema, z.literal(false)]).optional(),
  /** v0.16 nim-throttle — Token-Thrift & Trajectory-Budget Protocol (PRD 26/27). */
  throttle: z.union([throttleSchema, z.literal(false)]).optional(),
});

/**
 * `baseline` is a top-level nim.json sibling of `harness`, not nested under
 * it — linting a memory file is a CI/build-time concern, not a per-call
 * runHarnessed() concern (see docs/prd/12-final-prd-v04.md §6, P4-04).
 */
const baselineSchema = z.object({
  maxLines: z.number().int().positive().optional(),
  blockLines: z.number().int().positive().optional(),
  maxInstructions: z.number().int().positive().optional(),
  mode: z.enum(['warn', 'strict', 'off']).optional(),
  detailDir: z.string().optional(),
});

/**
 * `profile` is a top-level nim.json sibling of `harness` and `baseline` —
 * same sibling-key scoping, same reason: it is a config-resolution input,
 * not a per-call runHarnessed() concern by itself (applyProfile() is called
 * by the project, not injected as a 6th pipeline step).
 */
const profileSchema = z.object({
  tier: z.enum(['frontier', 'open-weight-verified', 'open-weight-untested']).optional(),
  modelHint: z.string().optional(),
  verifiedModelPatterns: z.array(z.string()).optional(),
});

/**
 * `workspace` is a top-level nim.json sibling of `harness`/`baseline`/`profile`
 * — same sibling-key scoping, same reason: it gates a raw Write/Edit tool
 * call from OUTSIDE runHarnessed() entirely (04 §2.4), not a per-call
 * runHarnessed() concern.
 */
export const workspaceSchema = z.object({
  stack: z.array(z.string()).optional(),
  offStackSignalTerms: z.record(z.array(z.string())).optional(),
  clusterWindow: z.number().int().positive().optional(),
  clusterThreshold: z.number().int().positive().optional(),
  existenceOverlapThresholds: z
    .object({ extend: z.number(), compose: z.number(), iterate: z.number() })
    .optional(),
  livenessFile: z.string().optional(),
  livenessCadence: z.string().optional(),
  mode: z.enum(['warn', 'strict', 'off']).optional(),
  deliver: z.object({
    mode: z.enum(['warn', 'strict', 'off']).optional(),
    briefDir: z.string().optional(),
    requireWorkrule: z.boolean().optional(),
    profiles: z.record(z.object({ contract: z.string(), configFiles: z.array(z.string()).optional(), commands: z.array(z.string()).optional(), evidenceFile: z.string().optional() })).optional(),
    e2e: z.object({
      enabled: z.boolean().optional(),
      featureId: z.string().min(1).optional(),
      mapDir: z.string().min(1).optional(),
      codePaths: z.array(z.string().min(1)).optional(),
    }).optional(),
  }).optional(),
  /**
   * v0.13 nim-workspace strict plan mode — opt-in mutex + no-backtrack
   * enforcement on `docs/state/active_session.md`. Absent entirely, or
   * `enabled: false` (the default), ⇒ `checkPlanMutex`/`checkNoBacktrack`
   * are never invoked (rollback contract, same precedent as `deliver`).
   */
  strictPlanMode: z.object({
    enabled: z.boolean().optional(),
    maxConcurrentActive: z.number().int().positive().optional(),
    requireOverrideOnReopen: z.boolean().optional(),
  }).optional(),
});

/**
 * `workrule` is a top-level nim.json sibling of `harness`/`baseline`/
 * `profile`/`workspace` — same reason as the others: it gates/logs an
 * agent's OWN editing session, not a per-call runHarnessed() concern.
 */
const workruleSchema = z.object({
  logFile: z.string().optional(),
});

const globalmemSchema = z.object({ declarations: z.array(z.object({ name: z.string().min(1), paths: z.array(z.string().min(1)).min(1) })).optional() });
const hooksSchema = z.object({
  enabled: z.boolean().optional(),
  profile: z.literal('default').optional(),
  memoryFiles: z.array(z.string().min(1)).length(2).optional(),
  search: z.object({ topK: z.number().int().min(1).max(3).optional(), maxTokens: z.number().int().positive().optional() }).optional(),
  auditor: z.object({ enabled: z.boolean().optional(), threshold: z.literal(4).optional(), mode: z.enum(['strict', 'warn', 'off']).optional(), store: z.string().min(1).optional() }).optional(),
});

const nimJsonSchema = z.object({
  harness: harnessSchema.optional(),
  baseline: baselineSchema.optional(),
  profile: profileSchema.optional(),
  workspace: workspaceSchema.optional(),
  workrule: workruleSchema.optional(),
  globalmem: globalmemSchema.optional(),
  hooks: hooksSchema.optional(),
  /** nim-harness (PRD 31): validated by src/jobs/schema.ts resolveHarnessdConfig; absent ⇒ feature off. */
  harnessd: z.unknown().optional(),
});

/** Absent means no lifecycle integration for an existing project. */
export function resolveHooksConfig(input: unknown): HooksConfig | null {
  if (input === undefined || input === null) return null;
  const parsed = hooksSchema.parse(input);
  return {
    enabled: parsed.enabled ?? DEFAULT_HOOKS.enabled,
    profile: parsed.profile ?? 'default',
    memoryFiles: parsed.memoryFiles ?? [...DEFAULT_HOOKS.memoryFiles],
    search: { topK: parsed.search?.topK ?? 3, maxTokens: parsed.search?.maxTokens ?? DEFAULT_HOOKS.search.maxTokens },
    auditor: { enabled: parsed.auditor?.enabled ?? true, threshold: 4, mode: parsed.auditor?.mode ?? 'strict', store: parsed.auditor?.store ?? '.nim/auditor' },
  };
}

/** Validate + fill defaults for the `baseline` nim.json block. Never folded into harnessSchema. */
export function resolveBaselineConfig(input: unknown = {}): {
  maxLines: number;
  blockLines: number;
  maxInstructions: number;
  mode: 'warn' | 'strict' | 'off';
  detailDir: string;
} {
  const parsed = baselineSchema.parse(input ?? {});
  return {
    maxLines: parsed.maxLines ?? 100,
    blockLines: parsed.blockLines ?? 150,
    maxInstructions: parsed.maxInstructions ?? 100,
    mode: parsed.mode ?? 'warn',
    detailDir: parsed.detailDir ?? 'agent_docs',
  };
}

/**
 * Resolved `workspace` shape — `offStackByPath` is derived (not user-facing)
 * from `offStackSignalTerms`'s keys, giving `checkLocationMatch` a
 * path-prefix -> allowed-stack-names RegExp map. `research/` is the one
 * seeded default prefix (matches the Jul-17-incident-shaped location); a
 * project can extend coverage by declaring more `offStackSignalTerms` keys,
 * but nim-skill does not invent additional path prefixes on its own.
 */
export interface ResolvedWorkspaceConfig {
  stack: string[];
  offStackSignalTerms: Record<string, string[]>;
  offStackByPath?: Record<string, RegExp>;
  clusterWindow: number;
  clusterThreshold: number;
  existenceOverlapThresholds: { extend: number; compose: number; iterate: number };
  livenessFile: string;
  livenessCadence: string[];
  mode: 'warn' | 'strict' | 'off';
  deliver: DeliveryConfig | null;
  deliveryGate: { featureId: string; mapDir: string; codePaths: string[] } | null;
  /** v0.13 — null when `strictPlanMode.enabled` is absent/false (rollback contract: never invoked). */
  strictPlanMode: { maxConcurrentActive: number; requireOverrideOnReopen: boolean } | null;
}

/**
 * Validate + fill defaults for the `workspace` nim.json block. Absent
 * `stack` softens `mode` to `'warn'`-only regardless of the configured mode
 * (04 §2.4's deliberate never-loosen-on-absence asymmetry) — enforced by the
 * hook-adapter/guard layer reading `stack.length === 0`, not by silently
 * rewriting `mode` here (this resolver reports the config as declared).
 */
export function resolveWorkspaceConfig(input: unknown = {}): ResolvedWorkspaceConfig {
  const parsed = workspaceSchema.parse(input ?? {});
  const stack = parsed.stack ?? [];
  const offStackSignalTerms = parsed.offStackSignalTerms ?? {};
  return {
    stack,
    offStackSignalTerms,
    offStackByPath: deriveOffStackByPath(stack),
    clusterWindow: parsed.clusterWindow ?? 8,
    clusterThreshold: parsed.clusterThreshold ?? 3,
    existenceOverlapThresholds: parsed.existenceOverlapThresholds ?? { extend: 50, compose: 80, iterate: 20 },
    livenessFile: parsed.livenessFile ?? '',
    livenessCadence: parsed.livenessCadence ? parsed.livenessCadence.split(',').map((s) => s.trim()) : [],
    mode: parsed.mode ?? 'warn',
    deliver: parsed.deliver ? {
      mode: parsed.deliver.mode ?? 'strict',
      briefDir: parsed.deliver.briefDir ?? 'docs/features',
      requireWorkrule: parsed.deliver.requireWorkrule ?? true,
      profiles: parsed.deliver.profiles ?? {},
    } satisfies DeliveryConfig : null,
    deliveryGate: parsed.deliver?.e2e?.enabled && parsed.deliver.e2e.featureId ? {
      featureId: parsed.deliver.e2e.featureId,
      mapDir: parsed.deliver.e2e.mapDir ?? parsed.deliver.briefDir ?? 'docs/features',
      codePaths: parsed.deliver.e2e.codePaths ?? ['src/'],
    } : null,
    strictPlanMode: parsed.strictPlanMode?.enabled ? {
      maxConcurrentActive: parsed.strictPlanMode.maxConcurrentActive ?? 1,
      requireOverrideOnReopen: parsed.strictPlanMode.requireOverrideOnReopen ?? true,
    } : null,
  };
}

// ─── Resolved (defaults-filled) shapes ───────────────────────────────────

export interface ResolvedGuard {
  maxCostUsd: number;
  ratePerMin: number;
  allowTools: string[];
  injection: 'off' | 'strict';
  /** v0.8 — resolved per-task budget, always normalized to BOTH units (decision 6) via the shared cache pricing table. null when no cap was configured (Infinity-equivalent). */
  taskBudget: { usd: number; tokens: number } | null;
  /** v0.8 — resolved wall-clock duration cap in ms. null when disabled (no timer installed). */
  maxDurationMs: number | null;
  weeklyTokenBudget: number | null;
  weeklyBudgetStore: string;
  /** v0.9 — resolved propose gate. null when `propose.require` is not true (rollback contract — no check at all). */
  propose: { approvalTtlMs: number; proposalsDir: string } | null;
  costGate: { tools: string[]; lookbackHours: number; mode: 'strict' | 'warn' } | null;
}

export interface ResolvedErrorHandler {
  retries: number;
  backoff: ErrorHandlerConfig['backoff'];
  baseDelayMs: number;
  circuitBreaker: { failN: number; cooldownMs: number; windowSize: number } | null;
  expectedErrorPatterns: RegExp[] | null;
}

export interface ResolvedEnforcer {
  strategies: VerifyStrategy[];
  maxHeals: number;
  mode: EnforceMode;
  healFeedback: 'minimal' | 'full';
}

export interface ResolvedMonitor {
  exporters: MonitorConfig['exporters'];
  traceFile: string;
  tokenAccounting: boolean;
}

export interface ResolvedContext {
  progressive: boolean;
  maxInputTokens: number;
  onExceed: 'compact' | 'warn' | 'block';
  lean: boolean;
}

export interface ResolvedMemory {
  verifyCache: boolean;
  priors: boolean;
  ttlMs: number;
  store: string;
  sessionStore: string;
}

export interface ResolvedExecution {
  isolate: boolean;
  isolateOnRetry: boolean;
}

export interface ResolvedCache {
  provider: CacheProvider;
  strategy: 'prefix' | 'explicit';
  ttl: '5m' | '1h';
  minTokens: number;
  roi: boolean;
  breakEvenReads: number;
  prices: Record<string, { base: number; cachedRead: number }>;
}

export interface ResolvedLessons {
  store: string;
  ttlMs: number;
}

export interface ResolvedLogCompact {
  maxLines: number;
  strategy: 'cap' | 'errors-only' | 'incremental';
  escalateOnEmpty: boolean;
  artifactDir?: string;
}

export interface ResolvedCompactConfig { outputSuffix: string; maxInvariants: number; }
export interface ResolvedSearchConfig { topK: number; minScore: number; }
export interface ResolvedGlobalMemConfig { declarations: GlobalMemoryDeclaration[]; }

export interface ResolvedGrillConfig {
  store: string;
  domain: string;
  questionsPerBatch: number;
  minResolved: number;
}

export interface ResolvedHarnessConfig {
  guard: ResolvedGuard | null;
  errorHandler: ResolvedErrorHandler | null;
  enforcer: ResolvedEnforcer | null;
  monitor: ResolvedMonitor | null;
  context: ResolvedContext | null;
  memory: ResolvedMemory | null;
  knowledge: ResolvedKnowledgeConfig | null;
  execution: ResolvedExecution | null;
  cache: ResolvedCache | null;
  lessons: ResolvedLessons | null;
  logCompact: ResolvedLogCompact | null;
  grill: ResolvedGrillConfig | null;
  compact: ResolvedCompactConfig | null;
  search: ResolvedSearchConfig | null;
  /** Lessons storage used by costGate even when the runtime lessons helper is not injected. */
  costGateLessons: ResolvedLessons | null;
  /** v0.16 nim-throttle. null when the `throttle` block is absent or `false` (rollback contract — no trajectory gate, no read clamping). */
  throttle: ResolvedThrottleConfig | null;
}

// ─── Defaults ─────────────────────────────────────────────────────────────

const DEFAULT_TRACE_FILE = process.env.NIM_TRACE_FILE ?? '.nim/traces.jsonl';

function normalizeStrategy(s: VerifyStrategy | string): VerifyStrategy {
  if (typeof s !== 'string') return s;
  // Bare-string shorthand — only param-less kinds are meaningful; others fall
  // through as a minimal object the enforcer runner reports as failing (with a
  // clear reason) rather than silently passing.
  return { kind: s } as VerifyStrategy;
}

function resolveGuard(c: GuardConfig): ResolvedGuard {
  const rate = c.taskBudgetTokens === undefined && c.taskBudgetUsd === undefined ? 5 : c.taskBudgetUsd;
  const provider = basePricePerToken('anthropic'); // generic reference rate; only used for USD<->token reporting, never billed
  const taskBudget =
    c.taskBudgetTokens !== undefined
      ? { usd: Number((c.taskBudgetTokens * provider).toFixed(6)), tokens: c.taskBudgetTokens }
      : rate !== undefined
        ? { usd: rate, tokens: Math.round(rate / provider) }
        : null;
  return {
    maxCostUsd: c.maxCostUsd ?? Infinity,
    ratePerMin: c.ratePerMin ?? 60,
    allowTools: c.allowTools ?? ['*'],
    injection: c.injection ?? 'strict',
    taskBudget,
    maxDurationMs: c.maxDurationMs ?? 300_000,
    weeklyTokenBudget: c.weeklyTokenBudget ?? null,
    weeklyBudgetStore: c.weeklyBudgetStore ?? '.nim/weekly-token-budget.jsonl',
    propose:
      c.propose?.require
        ? {
            approvalTtlMs: c.propose.approvalTtlMs ?? 24 * 60 * 60 * 1000,
            proposalsDir: c.propose.proposalsDir ?? '.nim/proposals',
          }
        : null,
    costGate:
      c.costGate
        ? {
            tools: c.costGate.tools,
            lookbackHours: c.costGate.lookbackHours ?? 24,
            mode: c.costGate.mode ?? 'warn',
          }
        : null,
  };
}

function resolveErrorHandler(c: ErrorHandlerConfig): ResolvedErrorHandler {
  const cb = c.circuitBreaker;
  return {
    retries: c.retries ?? 3,
    backoff: c.backoff ?? 'exp-jitter',
    baseDelayMs: c.baseDelayMs ?? 100,
    circuitBreaker:
      cb === false
        ? null
        : {
            failN: cb?.failN ?? 5,
            cooldownMs: cb?.cooldownMs ?? 60_000,
            windowSize: cb?.windowSize ?? 20,
          },
    expectedErrorPatterns: c.expectedErrorPatterns?.map((pattern) => new RegExp(pattern)) ?? null,
  };
}

function resolveEnforcer(c: EnforcerConfig): ResolvedEnforcer {
  const mode: EnforceMode = c.mode ?? (c.strict === false ? 'warn' : 'strict');
  return {
    strategies: (c.strategies ?? [{ kind: 'nonempty' }]).map(normalizeStrategy),
    maxHeals: Math.min(Math.max(c.maxHeals ?? 3, 0), 5),
    mode,
    healFeedback: c.healFeedback ?? 'full',
  };
}

function resolveMonitor(c: MonitorConfig): ResolvedMonitor {
  return {
    exporters: c.exporters ?? ['console'],
    traceFile: c.traceFile ?? DEFAULT_TRACE_FILE,
    tokenAccounting: c.tokenAccounting ?? false,
  };
}

function resolveContext(c: ContextConfig): ResolvedContext {
  return {
    progressive: c.progressive ?? true,
    maxInputTokens: c.maxInputTokens ?? Infinity,
    onExceed: c.onExceed ?? 'warn',
    lean: c.lean ?? false,
  };
}

function resolveMemory(c: MemoryConfig): ResolvedMemory {
  return {
    verifyCache: c.verifyCache ?? true,
    priors: c.priors ?? false,
    ttlMs: c.ttlMs ?? 24 * 60 * 60 * 1000,
    store: c.store ?? (process.env.NIM_MEMORY_FILE ?? '.nim/memory.jsonl'),
    sessionStore: c.sessionStore ?? '.nim/sessions.jsonl',
  };
}

function resolveExecution(c: ExecutionConfig): ResolvedExecution {
  return {
    isolate: c.isolate ?? false,
    isolateOnRetry: c.isolateOnRetry ?? false,
  };
}

/** Provider min-token floors (Qwen/OpenAI 1024, GLM 512, else 1024). */
const MIN_TOKENS: Partial<Record<CacheProvider, number>> = { glm: 512 };

function resolveCache(c: CacheConfig): ResolvedCache {
  const provider = c.provider ?? 'auto';
  return {
    provider,
    strategy: c.strategy ?? 'prefix',
    ttl: c.ttl ?? '5m',
    minTokens: c.minTokens ?? MIN_TOKENS[provider] ?? 1024,
    roi: c.roi ?? true,
    breakEvenReads: c.breakEvenReads ?? 2,
    prices: c.prices ?? {},
  };
}

function resolveLessons(c: LessonsConfig): ResolvedLessons {
  return {
    store: c.store ?? (process.env.NIM_LESSONS_FILE ?? '.nim/lessons.jsonl'),
    ttlMs: c.ttlMs ?? 90 * 24 * 60 * 60 * 1000, // 90d default — lessons outlive a single memory-cache TTL
  };
}

function resolveLogCompact(c: LogCompactConfig): ResolvedLogCompact {
  return {
    maxLines: c.maxLines ?? 100,
    strategy: c.strategy ?? 'errors-only',
    escalateOnEmpty: c.escalateOnEmpty ?? true,
    ...(c.artifactDir ? { artifactDir: c.artifactDir } : {}),
  };
}

function resolveCompact(c: CompactConfig): ResolvedCompactConfig { return { outputSuffix: c.outputSuffix ?? '.distilled.md', maxInvariants: c.maxInvariants ?? 10 }; }
function resolveSearch(c: SearchConfig): ResolvedSearchConfig { return { topK: c.topK ?? 5, minScore: c.minScore ?? 0 }; }

/**
 * Resolve `harness.search.graph` — independent of `resolveSearch()`/
 * `ResolvedSearchConfig` per the ground-truth "do not mutate SearchConfig"
 * constraint. `git.enabled` defaults true (git history is always locally
 * available and safe to read); jira/slack/github/mcp all default disabled
 * with documented env-var NAME fields (never secret literals).
 */
export function resolveSearchGraphConfig(input: unknown = {}): ResolvedGraphSourcesConfig {
  const parsed = searchGraphSchema.parse(input ?? {});
  return {
    git: { enabled: parsed.git?.enabled ?? true },
    jira: {
      enabled: parsed.jira?.enabled ?? false,
      baseUrlEnv: parsed.jira?.baseUrlEnv ?? 'NIM_SEARCH_JIRA_BASE_URL',
      tokenEnv: parsed.jira?.tokenEnv ?? 'NIM_SEARCH_JIRA_TOKEN',
    },
    slack: {
      enabled: parsed.slack?.enabled ?? false,
      baseUrlEnv: parsed.slack?.baseUrlEnv ?? 'NIM_SEARCH_SLACK_BASE_URL',
      tokenEnv: parsed.slack?.tokenEnv ?? 'NIM_SEARCH_SLACK_TOKEN',
    },
    github: {
      enabled: parsed.github?.enabled ?? false,
      baseUrlEnv: parsed.github?.baseUrlEnv ?? 'NIM_SEARCH_GITHUB_BASE_URL',
      tokenEnv: parsed.github?.tokenEnv ?? 'NIM_SEARCH_GITHUB_TOKEN',
    },
    mcp: {
      enabled: parsed.mcp?.enabled ?? false,
      serverName: parsed.mcp?.serverName ?? null,
    },
  };
}

function resolveGrillConfig(c: GrillConfig): ResolvedGrillConfig {
  return {
    store: c.store ?? (process.env.NIM_GRILL_DIR ?? '.nim/grill'),
    domain: c.domain ?? 'custom',
    questionsPerBatch: c.questionsPerBatch ?? 5,
    minResolved: c.minResolved ?? 10,
  };
}

// ─── Public API ─────────────────────────────────────────────────────────

/**
 * Resolve a declarative HarnessConfig into concrete per-layer config, filling
 * defaults. Absent or `false` ⇒ `null` (disabled → no-op passthrough).
 * `enforcer.mode === 'off'` also disables the enforcer.
 */
export function resolveConfig(input: HarnessConfig = {}): ResolvedHarnessConfig {
  const parsed = harnessSchema.parse(input);
  if (parsed.guard && parsed.guard.costGate && parsed.lessons === false) {
    throw new Error('guard.costGate requires lessons storage; remove lessons:false or configure lessons');
  }
  const enforcer = parsed.enforcer ? resolveEnforcer(parsed.enforcer) : null;
  const guard = parsed.guard ? resolveGuard(parsed.guard) : null;
  return {
    guard,
    errorHandler: parsed.errorHandler ? resolveErrorHandler(parsed.errorHandler) : null,
    enforcer: enforcer && enforcer.mode === 'off' ? null : enforcer,
    monitor: parsed.monitor ? resolveMonitor(parsed.monitor) : null,
    context: parsed.context ? resolveContext(parsed.context) : null,
    memory: parsed.memory ? resolveMemory(parsed.memory) : null,
    knowledge: parsed.knowledge || null,
    execution: parsed.execution ? resolveExecution(parsed.execution) : null,
    cache: parsed.cache ? resolveCache(parsed.cache) : null,
    lessons: parsed.lessons ? resolveLessons(parsed.lessons) : null,
    logCompact: parsed.logCompact ? resolveLogCompact(parsed.logCompact) : null,
    compact: parsed.compact ? resolveCompact(parsed.compact) : null,
    search: parsed.search ? resolveSearch(parsed.search) : null,
    grill: parsed.grill ? resolveGrillConfig(parsed.grill) : null,
    costGateLessons: guard?.costGate ? resolveLessons(parsed.lessons || {}) : null,
    throttle: parsed.throttle ? resolveThrottleConfig(parsed.throttle) : null,
  };
}

/** Merge a skill's inline harness over a project nim.json (skill wins per-layer). */
export function mergeHarness(base: HarnessConfig, override: HarnessConfig): HarnessConfig {
  return { ...base, ...override };
}

/**
 * Load the `harness` block from a nim.json in `cwd` (if present). Returns an
 * empty config when the file is absent — never throws on a missing file.
 */
export function loadNimJson(cwd: string = process.cwd()): HarnessConfig {
  const file = resolve(cwd, 'nim.json');
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  return nimJsonSchema.parse(raw).harness ?? {};
}

/** Load the lifecycle profile separately from the runtime harness. */
export function loadHooksJson(cwd: string = process.cwd()): HooksConfig | null {
  const file = resolve(cwd, 'nim.json');
  if (!existsSync(file)) return null;
  const parsed = nimJsonSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  return resolveHooksConfig(parsed.hooks);
}

/** Load the `baseline` block from a nim.json in `cwd` (if present). Sibling to loadNimJson, same no-throw-on-missing contract. */
export function loadBaselineJson(cwd: string = process.cwd()): unknown {
  const file = resolve(cwd, 'nim.json');
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  return nimJsonSchema.parse(raw).baseline ?? {};
}

/** Load the `profile` block from a nim.json in `cwd` (if present). Sibling to loadNimJson, same no-throw-on-missing contract. */
export function loadProfileJson(cwd: string = process.cwd()): unknown {
  const file = resolve(cwd, 'nim.json');
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  return nimJsonSchema.parse(raw).profile ?? {};
}

/** Load the `workspace` block from a nim.json in `cwd` (if present). Sibling to loadNimJson, same no-throw-on-missing contract. */
export function loadWorkspaceJson(cwd: string = process.cwd()): unknown {
  const file = resolve(cwd, 'nim.json');
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  return nimJsonSchema.parse(raw).workspace ?? {};
}

/** Load the `workrule` block from a nim.json in `cwd` (if present). Sibling to loadNimJson, same no-throw-on-missing contract. */
export function loadWorkruleJson(cwd: string = process.cwd()): unknown {
  const file = resolve(cwd, 'nim.json');
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  return nimJsonSchema.parse(raw).workrule ?? {};
}

/** Load the top-level global-memory declarations; absent is a valid empty audit. */
export function loadGlobalMemJson(cwd: string = process.cwd()): unknown {
  const file = resolve(cwd, 'nim.json');
  if (!existsSync(file)) return {};
  return nimJsonSchema.parse(JSON.parse(readFileSync(file, 'utf8')) as unknown).globalmem ?? {};
}

/** Load the raw `harnessd` block (nim-harness). Absent nim.json or block ⇒ undefined (feature off). */
export function loadHarnessdJson(cwd: string = process.cwd()): unknown {
  const file = resolve(cwd, 'nim.json');
  if (!existsSync(file)) return undefined;
  return nimJsonSchema.parse(JSON.parse(readFileSync(file, 'utf8')) as unknown).harnessd;
}

export function resolveGlobalMemConfig(input: unknown = {}): ResolvedGlobalMemConfig {
  return { declarations: globalmemSchema.parse(input ?? {}).declarations ?? [] };
}

/** Validate + fill defaults for the `workrule` nim.json block. */
export function resolveWorkruleConfig(input: unknown = {}): { logFile: string } {
  const parsed = workruleSchema.parse(input ?? {});
  return { logFile: parsed.logFile ?? (process.env.NIM_WORKRULE_LOG ?? '.nim/agent-support-log.md') };
}
