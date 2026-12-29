import { z } from 'zod';

/**
 * Declarative eval case schema (Design §15): deterministic workflow end-to-end
 * fixtures with scripted model steps and assertions over artifacts, contracts,
 * trajectory constraints and cost/cache/token metrics. No network is used.
 */

const UsageStepSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cachedTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cacheHitRate: z.number().min(0).max(1).optional(),
});

const ToolCallStepSchema = z.strictObject({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  arguments: z.union([z.record(z.string(), z.unknown()), z.string()]),
});

const ModelStepSchema = z.strictObject({
  content: z.string().optional(),
  reasoning: z.string().optional(),
  toolCalls: z.array(ToolCallStepSchema).optional(),
  usage: UsageStepSchema.optional(),
  finishReason: z.string().optional(),
  error: z
    .strictObject({
      code: z.string().min(1),
      message: z.string().min(1),
      retryable: z.boolean().optional(),
    })
    .optional(),
});

const FileExpectationSchema = z.strictObject({
  exists: z.boolean().optional(),
  equals: z.string().optional(),
  contains: z.string().optional(),
  notContains: z.string().optional(),
});

const ContractsExpectationSchema = z.strictObject({
  reviewResult: z.boolean().optional(),
  fixResult: z.boolean().optional(),
  stateKeys: z.array(z.string().min(1)).optional(),
});

const TrajectoryExpectationSchema = z.strictObject({
  modelCalls: z.number().int().nonnegative().optional(),
  minModelCalls: z.number().int().nonnegative().optional(),
  maxModelCalls: z.number().int().nonnegative().optional(),
  requiredTools: z.array(z.string().min(1)).optional(),
  allowedTools: z.array(z.string().min(1)).optional(),
  forbiddenTools: z.array(z.string().min(1)).optional(),
  toolEventCount: z.number().int().nonnegative().optional(),
  maxToolEvents: z.number().int().nonnegative().optional(),
  minToolEvents: z.number().int().nonnegative().optional(),
  nodeWorkLogs: z.record(z.string(), z.number().int().nonnegative()).optional(),
  maxAttemptsPerNode: z.number().int().nonnegative().optional(),
  noDuplicateConsecutiveModelCalls: z.boolean().optional(),
  deniedApprovalDecisions: z.number().int().nonnegative().optional(),
});

const UsageExpectationSchema = z.strictObject({
  calls: z.number().int().nonnegative().optional(),
  minCalls: z.number().int().nonnegative().optional(),
  maxCalls: z.number().int().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  minInputTokens: z.number().int().nonnegative().optional(),
  maxInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  minOutputTokens: z.number().int().nonnegative().optional(),
  maxOutputTokens: z.number().int().nonnegative().optional(),
  cachedTokens: z.number().int().nonnegative().optional(),
  minCachedTokens: z.number().int().nonnegative().optional(),
  maxCachedTokens: z.number().int().nonnegative().optional(),
  minCacheHitRate: z.number().min(0).max(1).optional(),
  maxCacheHitRate: z.number().min(0).max(1).optional(),
});

export const EvalExpectSchema = z.strictObject({
  status: z.enum(['completed', 'failed', 'cancelled', 'interrupted', 'running']).optional(),
  blockingCount: z.number().int().nonnegative().optional(),
  state: z.record(z.string(), z.unknown()).optional(),
  versions: z.array(z.string().min(1)).optional(),
  versionsInclude: z.array(z.string().min(1)).optional(),
  findingsCount: z.number().int().nonnegative().optional(),
  fixesCount: z.number().int().nonnegative().optional(),
  files: z.record(z.string(), z.record(z.string(), FileExpectationSchema)).optional(),
  contracts: ContractsExpectationSchema.optional(),
  trajectory: TrajectoryExpectationSchema.optional(),
  usage: UsageExpectationSchema.optional(),
});

const ApprovalDecisionStepSchema = z.strictObject({
  decision: z.enum(['approve', 'deny']),
  reason: z.string().max(500).optional(),
});

export const EvalCaseSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/),
    title: z.string().min(1).max(200),
    kind: z.literal('workflow').default('workflow'),
    /** Built-in template id (mutually exclusive with `spec`). */
    workflow: z.string().min(1).max(100).optional(),
    /** Path to a JSON/YAML Spec file (relative to the case file directory). */
    spec: z.string().min(1).max(300).optional(),
    input: z.record(z.string(), z.unknown()).default({}),
    files: z.record(z.string(), z.string()).optional(),
    /** Scripted approval decisions for interactive human_approval interrupts. */
    approvalDecisions: z.array(ApprovalDecisionStepSchema).optional(),
    model: z.strictObject({ steps: z.array(ModelStepSchema).min(1) }),
    expect: EvalExpectSchema,
  })
  .superRefine((value, ctx) => {
    const hasWorkflow = value.workflow !== undefined;
    const hasSpec = value.spec !== undefined;
    if (hasWorkflow === hasSpec) {
      ctx.addIssue({
        code: 'custom',
        path: ['workflow'],
        message: '必须且只能提供 workflow（内置模板）或 spec（Spec 文件）之一',
      });
    }
  });

export type EvalCaseDefinition = z.infer<typeof EvalCaseSchema>;
export type EvalFileExpectation = z.infer<typeof FileExpectationSchema>;

export interface EvalCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface EvalUsageSummary {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens?: number;
  readonly cacheHitRate?: number;
  readonly cachedUnknownCases?: number;
}

export interface EvalTraceSummary {
  readonly modelCalls: number;
  readonly toolNames: readonly string[];
  readonly toolEventCount: number;
  readonly workLogCount: number;
  readonly nodeWorkLogs: Readonly<Record<string, number>>;
  readonly deniedApprovalDecisions: number;
}

export interface EvalCaseReport {
  readonly id: string;
  readonly title: string;
  readonly kind: 'workflow';
  readonly status: 'pass' | 'fail';
  readonly durationMs: number;
  readonly checks: readonly EvalCheckResult[];
  readonly usage: EvalUsageSummary;
  readonly trace: EvalTraceSummary;
  readonly error?: string;
}

export interface EvalReport {
  readonly generatedAt: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly durationMs: number;
  readonly totals: EvalUsageSummary;
  readonly cases: readonly EvalCaseReport[];
}

/** Parses and strictly validates one eval case JSON payload. */
export function parseEvalCase(raw: unknown, source = 'case'): EvalCaseDefinition {
  const parsed = EvalCaseSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`评测用例 ${source} 校验失败：${issues}`);
  }
  return parsed.data as EvalCaseDefinition;
}
