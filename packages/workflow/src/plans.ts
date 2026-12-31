import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { canonicalJson } from '@cra2/protocol';
import { BUILTIN_TEMPLATES, getBuiltinTemplate } from './templates.js';
import {
  parseWorkflowSpec,
  validateWorkflowSpec,
  type NodeSpec,
  type RoleSpec,
  type StateKeySpec,
  type WorkflowSpec,
} from './spec.js';
import { computeSpecHash, exportWorkflowMermaid } from './compiler.js';
import { BudgetExhaustedError, CrashSignalError, NodeExecutionError } from './contracts.js';
import { CappedBudget, type BudgetPort, type BudgetLimits } from './persistence.js';
import type { SeededVersionSpec } from './staging.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { ApprovalDecisionValue, ApprovalService } from './persistence.js';
import {
  RunRecordSchema,
  generateRunId,
  readJsonFileSafe,
  readStateSnapshotSafe,
  type RunRecord,
  type StateSnapshot,
} from './records.js';
import {
  OrchestratorPlanSchema,
  findTemplateForRef,
  validateOrchestratorPlan,
  type OrchestratorPlan,
} from './plan-schema.js';

export {
  TemplateParamsSchema,
  PlanBudgetSchema,
  PlannedNodeRefSchema,
  PlannedEdgeSchema,
  OrchestratorPlanSchema,
  OrchestratorRouteSchema,
  validateOrchestratorPlan,
  type TemplateParams,
  type PlanBudget,
  type PlannedNodeRef,
  type PlannedEdge,
  type OrchestratorPlan,
  type OrchestratorRoute,
  type PlanValidationResult,
} from './plan-schema.js';

/**
 * Restricted dynamic planning (Design §5.7): plans are Zod discriminated
 * unions that only reference the Spec's orchestration whitelist. Approved plans
 * are materialized into an immutable child Spec snapshot with its own
 * specHash + parent provenance and executed as a bounded child run; the
 * running graph is never modified.
 */

export interface PlanMaterialization {
  readonly spec: WorkflowSpec;
  readonly specHash: string;
  readonly mermaid: string;
  readonly provenance: {
    readonly parentRunId: string;
    readonly parentSpecHash: string;
    readonly planRecordId: string;
    readonly depth: number;
  };
}

function inferStateDeclaration(key: string, node: NodeSpec): StateKeySpec {
  const contract = 'contract' in node ? node.contract : undefined;
  if (contract === 'review_result' || node.type === 'merge' && node.strategy === 'findings') {
    return { reducer: { kind: 'replace' }, type: 'findings', initial: { findings: [], summary: '' } };
  }
  if (contract === 'fix_result' || node.type === 'merge' && node.strategy === 'fixes') {
    return { reducer: { kind: 'replace' }, type: 'fixes', initial: { fixes: [] } };
  }
  if (contract === 'code_result' || key.startsWith('code_')) {
    return { reducer: { kind: 'replace' }, type: 'ref', initial: null };
  }
  if (node.type === 'merge' && node.strategy === 'usage') {
    return { reducer: { kind: 'sumUsage' }, type: 'usage', initial: { calls: 0, inputTokens: 0, outputTokens: 0 } };
  }
  return { reducer: { kind: 'replace' }, type: 'json', initial: null };
}

/**
 * Materializes a validated plan into an immutable child WorkflowSpec with its
 * own specHash and parent provenance. The parent Spec is not modified.
 */
export function materializePlanSpec(input: {
  readonly parentSpec: WorkflowSpec;
  readonly parentSpecHash: string;
  readonly parentRunId: string;
  readonly plan: OrchestratorPlan;
  readonly planRecordId: string;
  readonly depth: number;
  readonly resolveTemplate?: (id: string) => WorkflowSpec | undefined;
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
}): PlanMaterialization {
  const parent = input.parentSpec;
  const orchestration = parent.orchestration;
  if (orchestration === undefined) {
    throw new NodeExecutionError('fatal', 'plan_not_allowed', 'Spec 未声明 orchestration');
  }
  const resolveTemplate = input.resolveTemplate ?? ((id: string) => getBuiltinTemplate(id));
  let childSpec: WorkflowSpec;
  if (input.plan.kind === 'run_template') {
    const template = resolveTemplate(input.plan.template);
    if (template === undefined) {
      throw new NodeExecutionError('fatal', 'plan_template_missing', `模板 "${input.plan.template}" 不可解析`);
    }
    const cloned = structuredClone(template) as WorkflowSpec;
    const state = { ...(cloned.state ?? {}) };
    const params = input.plan.params;
    if (params?.requirement !== undefined) {
      state.requirement = { ...(state.requirement ?? { reducer: { kind: 'replace' }, type: 'string' }), initial: params.requirement };
    }
    if (params?.maxIterations !== undefined) {
      const maxIterations = Math.min(Math.max(0, Math.floor(params.maxIterations)), 10);
      state.maxIterations = { reducer: { kind: 'replace' }, type: 'number', initial: maxIterations };
    }
    if (params?.roundsMode !== undefined) {
      state.roundsMode = { reducer: { kind: 'replace' }, type: 'string', initial: params.roundsMode };
    }
    if (params?.severeOnly !== undefined) {
      state.severeOnly = { reducer: { kind: 'replace' }, type: 'boolean', initial: params.severeOnly };
    }
    cloned.state = state;
    // Parent memory policy is authoritative: a plan child must never re-enable
    // memory that the parent disabled or restricts.
    if (parent.memory !== undefined) {
      cloned.memory = {
        ...(cloned.memory ?? {}),
        ...structuredClone(parent.memory),
      } as NonNullable<WorkflowSpec['memory']>;
    }
    cloned.id = `${parent.id}-plan-${input.planRecordId}`;
    cloned.name = `${template.name}（计划 ${input.planRecordId}）`;
    cloned.metadata = {
      tags: [...new Set([...(template.metadata?.tags ?? []), 'plan'])],
      ...(template.metadata?.templateOf !== undefined ? { templateOf: template.metadata.templateOf } : {}),
      parentRunId: input.parentRunId,
      parentSpecHash: input.parentSpecHash,
      planRecordId: input.planRecordId,
      depth: input.depth,
    };
    childSpec = cloned;
  } else if (input.plan.kind === 'run_nodes') {
    const roles = new Map<string, RoleSpec>();
    for (const role of parent.roles) roles.set(role.id, structuredClone(role) as RoleSpec);
    const state: Record<string, StateKeySpec> = {};
    for (const [key, declaration] of Object.entries(parent.state ?? {})) {
      state[key] = structuredClone(declaration) as StateKeySpec;
    }
    const mergedContracts: Record<string, NonNullable<WorkflowSpec['contracts']>[string]> = {};
    const mergeContracts = (
      source: WorkflowSpec['contracts'] | undefined,
      label: string,
    ): void => {
      for (const [name, ref] of Object.entries(source ?? {})) {
        const existing = mergedContracts[name];
        if (existing === undefined) {
          mergedContracts[name] = structuredClone(ref);
          continue;
        }
        let same = false;
        try {
          same = canonicalJson(existing) === canonicalJson(ref);
        } catch {
          same = JSON.stringify(existing) === JSON.stringify(ref);
        }
        if (!same) {
          throw new NodeExecutionError(
            'fatal',
            'plan_contract_conflict',
            `模板 ${label} 的契约 "${name}" 与已合并契约定义冲突`,
          );
        }
      }
    };
    mergeContracts(parent.contracts, parent.id);
    const nodes: NodeSpec[] = [];
    const refToNodeId = new Map<string, string>();
    input.plan.nodes.forEach((planned, index) => {
      const resolved = findTemplateForRef(planned.ref, resolveTemplate);
      if (resolved === undefined) {
        throw new NodeExecutionError('fatal', 'plan_node_missing', `计划节点引用不可解析：${planned.ref}`);
      }
      mergeContracts(resolved.template.contracts, resolved.template.id);
      for (const role of resolved.template.roles) {
        if (!roles.has(role.id)) roles.set(role.id, structuredClone(role) as RoleSpec);
      }
      const nodeId = planned.id ?? planned.ref.replace(':', '_');
      const uniqueId = nodes.some((node) => node.id === nodeId) ? `${nodeId}_${index + 1}` : nodeId;
      const cloned = structuredClone(resolved.node) as NodeSpec;
      (cloned as { id: string }).id = uniqueId;
      if (planned.type === 'agent' || planned.type === 'orchestrator') {
        if (planned.role !== undefined) (cloned as { role: string }).role = planned.role;
      }
      const refKey = planned.ref;
      const plannedKey = planned.id ?? planned.ref.replace(':', '_');
      refToNodeId.set(refKey, uniqueId);
      refToNodeId.set(plannedKey, uniqueId);
      const nodeInputs = 'inputs' in cloned && cloned.inputs !== undefined ? cloned.inputs : [];
      const nodeOutputs = 'outputs' in cloned && cloned.outputs !== undefined ? cloned.outputs : [];
      for (const key of nodeInputs) {
        if (state[key] === undefined) {
          state[key] = key.startsWith('code_')
            ? { reducer: { kind: 'replace' }, type: 'ref', initial: null }
            : key === 'requirement' || key.endsWith('_message')
              ? { reducer: { kind: 'replace' }, type: 'string', initial: '' }
              : { reducer: { kind: 'replace' }, type: 'json', initial: null };
        }
      }
      for (const key of nodeOutputs) {
        if (state[key] === undefined) state[key] = inferStateDeclaration(key, cloned);
      }
      nodes.push(cloned);
    });
    const edges = input.plan.edges.map((edge) => ({
      from: refToNodeId.get(edge.from) ?? edge.from,
      to: refToNodeId.get(edge.to) ?? edge.to,
      ...(edge.when !== undefined ? { when: edge.when } : {}),
    }));
    const entry = nodes[0]?.id;
    if (entry === undefined) throw new NodeExecutionError('fatal', 'plan_empty', '计划没有节点');
    const limits = {
      ...parent.limits,
      maxSteps: Math.min(parent.limits.maxSteps ?? orchestration.maxSteps, orchestration.maxSteps),
      maxNodeExecutions: Math.min(
        parent.limits.maxNodeExecutions ?? orchestration.maxPlanBudget.maxNodeExecutions ?? nodes.length * 2,
        orchestration.maxPlanBudget.maxNodeExecutions ?? Number.MAX_SAFE_INTEGER,
      ),
      ...(parent.limits.maxToolRounds !== undefined
        ? { maxToolRounds: parent.limits.maxToolRounds }
        : {}),
    };
    childSpec = {
      specVersion: 1,
      id: `${parent.id}-plan-${input.planRecordId}`,
      name: `动态计划 ${input.planRecordId}`,
      description: input.plan.rationale,
      roles: [...roles.values()],
      nodes,
      edges,
      entry,
      limits,
      ...(Object.keys(state).length > 0 ? { state } : {}),
      ...(Object.keys(mergedContracts).length > 0 ? { contracts: mergedContracts } : {}),
      ...(parent.memory !== undefined ? { memory: structuredClone(parent.memory) } : {}),
      metadata: {
        tags: ['plan'],
        templateOf: 'dynamic-plan',
        parentRunId: input.parentRunId,
        parentSpecHash: input.parentSpecHash,
        planRecordId: input.planRecordId,
        depth: input.depth,
      },
    };
  } else {
    throw new NodeExecutionError('fatal', 'plan_not_runnable', `计划类型 ${input.plan.kind} 不可物化`);
  }

  const validationOptions =
    input.knownTemplates !== undefined ? { knownTemplates: input.knownTemplates } : {};
  const validation = validateWorkflowSpec(childSpec, validationOptions);
  if (!validation.valid) {
    throw new NodeExecutionError(
      'fatal',
      'plan_materialization_invalid',
      `计划子 Spec 校验失败：${validation.errors.join('; ')}`,
      { details: validation.errors },
    );
  }
  const parsed = parseWorkflowSpec(childSpec, validationOptions);
  const nodeIds = new Set(parsed.nodes.map((node) => node.id));
  const collisions = Object.keys(parsed.state ?? {}).filter((key) => nodeIds.has(key));
  if (collisions.length > 0) {
    throw new NodeExecutionError(
      'fatal',
      'plan_materialization_invalid',
      `计划子 Spec 节点 id 与 state key 同名：${collisions.join(', ')}`,
    );
  }
  const specHash = computeSpecHash(parsed);
  return {
    spec: parsed,
    specHash,
    mermaid: exportWorkflowMermaid(parsed, specHash),
    provenance: {
      parentRunId: input.parentRunId,
      parentSpecHash: input.parentSpecHash,
      planRecordId: input.planRecordId,
      depth: input.depth,
    },
  };
}

// ---------------------------------------------------------------------------
// Plan records (SQLite)
// ---------------------------------------------------------------------------

export type PlanRecordStatus = 'proposed' | 'approved' | 'rejected' | 'executed' | 'failed';

export interface PlanRecord {
  readonly id: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly kind: string;
  readonly status: PlanRecordStatus;
  readonly plan: unknown;
  readonly specHash?: string;
  readonly spec?: WorkflowSpec;
  readonly childRunId?: string;
  readonly parentRunId?: string;
  readonly parentSpecHash?: string;
  readonly depth: number;
  readonly decision?: unknown;
  readonly reason?: string;
  readonly createdAt: string;
  readonly decidedAt?: string;
}

interface PlanRecordDbRow {
  id: string;
  run_id: string;
  node_id: string;
  kind: string;
  status: PlanRecordStatus;
  plan_json: string;
  spec_hash: string | null;
  spec_json: string | null;
  child_run_id: string | null;
  parent_run_id: string | null;
  parent_spec_hash: string | null;
  depth: number;
  decision_json: string | null;
  reason: string | null;
  created_at: string;
  decided_at: string | null;
}

function rowToPlanRecord(row: PlanRecordDbRow): PlanRecord {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    kind: row.kind,
    status: row.status,
    plan: JSON.parse(row.plan_json) as unknown,
    ...(row.spec_hash !== null ? { specHash: row.spec_hash } : {}),
    ...(row.spec_json !== null ? { spec: JSON.parse(row.spec_json) as WorkflowSpec } : {}),
    ...(row.child_run_id !== null ? { childRunId: row.child_run_id } : {}),
    ...(row.parent_run_id !== null ? { parentRunId: row.parent_run_id } : {}),
    ...(row.parent_spec_hash !== null ? { parentSpecHash: row.parent_spec_hash } : {}),
    depth: row.depth,
    ...(row.decision_json !== null ? { decision: JSON.parse(row.decision_json) as unknown } : {}),
    ...(row.reason !== null ? { reason: row.reason } : {}),
    createdAt: row.created_at,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
  };
}

export function createPlanRecord(
  owner: SqliteConnectionOwner,
  input: {
    readonly id?: string;
    readonly runId: string;
    readonly nodeId: string;
    readonly plan: OrchestratorPlan;
    readonly parentRunId?: string;
    readonly parentSpecHash?: string;
    readonly depth: number;
    readonly now?: string;
  },
): PlanRecord {
  const planRecordId = input.id ?? `pl_${randomBytes(6).toString('hex')}`;
  const now = input.now ?? new Date().toISOString();
  owner
    .prepare(
      `INSERT INTO plan_records
        (id, run_id, node_id, kind, status, plan_json, parent_run_id, parent_spec_hash, depth, created_at)
       VALUES (?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?)`,
    )
    .run(
      planRecordId,
      input.runId,
      input.nodeId,
      input.plan.kind,
      JSON.stringify(input.plan),
      input.parentRunId ?? null,
      input.parentSpecHash ?? null,
      input.depth,
      now,
    );
  return getPlanRecord(owner, planRecordId)!;
}

export function getPlanRecord(
  owner: SqliteConnectionOwner,
  planRecordId: string,
): PlanRecord | undefined {
  const row = owner
    .prepare('SELECT * FROM plan_records WHERE id = ?')
    .get(planRecordId) as PlanRecordDbRow | undefined;
  return row === undefined ? undefined : rowToPlanRecord(row);
}

export function listPlanRecords(owner: SqliteConnectionOwner, runId: string): PlanRecord[] {
  const rows = owner
    .prepare('SELECT * FROM plan_records WHERE run_id = ? ORDER BY created_at ASC, id ASC')
    .all(runId) as PlanRecordDbRow[];
  return rows.map(rowToPlanRecord);
}

export function updatePlanRecord(
  owner: SqliteConnectionOwner,
  planRecordId: string,
  patch: {
    readonly status?: PlanRecordStatus;
    readonly specHash?: string;
    readonly spec?: WorkflowSpec;
    readonly childRunId?: string;
    readonly decision?: unknown;
    readonly reason?: string;
    readonly decidedAt?: string;
  },
): PlanRecord {
  const existing = getPlanRecord(owner, planRecordId);
  if (existing === undefined) throw new Error(`计划记录不存在：${planRecordId}`);
  const now = patch.decidedAt ?? new Date().toISOString();
  owner
    .prepare(
      `UPDATE plan_records SET
         status = COALESCE(?, status),
         spec_hash = COALESCE(?, spec_hash),
         spec_json = COALESCE(?, spec_json),
         child_run_id = COALESCE(?, child_run_id),
         decision_json = COALESCE(?, decision_json),
         reason = COALESCE(?, reason),
         decided_at = COALESCE(?, decided_at)
       WHERE id = ?`,
    )
    .run(
      patch.status ?? null,
      patch.specHash ?? null,
      patch.spec !== undefined ? JSON.stringify(patch.spec) : null,
      patch.childRunId ?? null,
      patch.decision !== undefined ? JSON.stringify(patch.decision) : null,
      patch.reason ?? null,
      patch.status !== undefined || patch.decision !== undefined ? now : null,
      planRecordId,
    );
  return getPlanRecord(owner, planRecordId)!;
}

// ---------------------------------------------------------------------------
// Plan execution (approval policy + bounded child run)
// ---------------------------------------------------------------------------

export type PlanApprovalPolicy = 'explicit' | 'policy_allowed';

export interface PlanDecisionRequest {
  readonly kind: 'plan';
  readonly approvalId?: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly planRecordId: string;
  readonly plan: unknown;
  readonly specHash?: string;
  readonly prompt: string;
}

export interface PlanDecisionProvider {
  (
    request: PlanDecisionRequest,
  ):
    | Promise<{ readonly decision: ApprovalDecisionValue; readonly reason?: string; readonly actor?: string }>
    | { readonly decision: ApprovalDecisionValue; readonly reason?: string; readonly actor?: string };
}

export interface PlanChildRunRequest {
  readonly runId?: string;
  readonly spec: WorkflowSpec;
  readonly parentRunId: string;
  readonly depth: number;
  readonly budget: BudgetPort;
  readonly provenance: PlanMaterialization['provenance'];
  readonly kind: 'plan';
  /** Optional seed input/versions from the parent run (session code continuity). */
  readonly input?: Record<string, unknown>;
  readonly seedVersions?: readonly SeededVersionSpec[];
  /** Explicit human approval decision used to resume an interrupted child run. */
  readonly resume?: unknown;
  readonly signal?: AbortSignal;
}

export interface PlanChildRunResult {
  readonly runId: string;
  readonly status: string;
  readonly state: Record<string, unknown>;
  readonly specHash: string;
  readonly error?: { readonly code: string; readonly message: string; readonly retryable?: boolean };
  readonly interrupt?: { readonly nodeId: string; readonly value: unknown };
}

export interface PlanExecutionHost {
  readonly owner: SqliteConnectionOwner;
  readonly runId: string;
  readonly nodeId: string;
  readonly parentSpec: WorkflowSpec;
  readonly parentSpecHash: string;
  readonly depth: number;
  readonly executionNo: number;
  readonly attemptNo: number;
  readonly budget: BudgetPort;
  readonly approvalPolicy: PlanApprovalPolicy;
  readonly maxPlanSteps?: number;
  readonly autoApprovePlans?: boolean;
  readonly interactionMode: 'interactive' | 'non_interactive';
  readonly approvals: ApprovalService;
  readonly approvalProvider: PlanDecisionProvider;
  readonly resolveTemplate?: (id: string) => WorkflowSpec | undefined;
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
  readonly emitEvent: (type: string, data?: unknown) => void;
  readonly executeChildRun: (request: PlanChildRunRequest) => Promise<PlanChildRunResult>;
  /** Seed input/version sources attached to the child request (optional). */
  readonly childInput?: Record<string, unknown>;
  readonly seedVersions?: readonly SeededVersionSpec[];
  /** Runs root used to reload child state when replaying an executed plan. */
  readonly runsRoot?: string;
  readonly now?: () => Date;
}

export interface PlanExecutionResult {
  readonly ok: boolean;
  readonly status: 'executed' | 'approved' | 'rejected' | 'failed' | 'interrupted';
  readonly planRecordId: string;
  readonly planKind: OrchestratorPlan['kind'];
  readonly specHash?: string;
  readonly childRunId?: string;
  readonly childResult?: PlanChildRunResult;
  readonly reply?: string;
  readonly reason?: string;
  readonly errors?: readonly string[];
  readonly decision?: unknown;
  readonly mermaid?: string;
}

function planFallbackReply(reason: string): string {
  return `计划被拒绝：${reason}`;
}

function planHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface ChildRunLookup {
  readonly record?: RunRecord;
  readonly recordError?: string;
  readonly snapshot?: StateSnapshot;
  readonly snapshotError?: string;
}

function readChildRunLookup(
  runsRoot: string | undefined,
  childRunId: string,
): ChildRunLookup {
  if (runsRoot === undefined) return { recordError: '缺少 runsRoot，无法校验子 run 产物' };
  const childDir = path.join(runsRoot, childRunId);
  const recordRead = readJsonFileSafe<unknown>(path.join(childDir, 'run.json'));
  if (!recordRead.ok) {
    return {
      recordError: recordRead.missing
        ? `子 run ${childRunId} 缺少 run.json`
        : `子 run ${childRunId} 的 run.json 无法读取`,
    };
  }
  const parsed = RunRecordSchema.safeParse(recordRead.data);
  if (!parsed.success) return { recordError: `子 run ${childRunId} 的 run.json 无效` };
  const snapshotRead = readStateSnapshotSafe(childDir);
  if (!snapshotRead.ok || snapshotRead.data === undefined) {
    return {
      record: parsed.data,
      snapshotError: snapshotRead.missing
        ? `子 run ${childRunId} 缺少 state.json`
        : `子 run ${childRunId} 的 state.json 损坏`,
    };
  }
  return { record: parsed.data, snapshot: snapshotRead.data };
}

function storedDecision(
  record: PlanRecord,
): { readonly decision: ApprovalDecisionValue; readonly reason?: string; readonly actor?: string } | undefined {
  if (record.decision === null || typeof record.decision !== 'object' || Array.isArray(record.decision)) {
    return undefined;
  }
  const value = record.decision as { decision?: unknown; reason?: unknown; actor?: unknown };
  if (value.decision !== 'approve' && value.decision !== 'deny') return undefined;
  return {
    decision: value.decision,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(typeof value.actor === 'string' ? { actor: value.actor } : {}),
  };
}

/**
 * Validates, records, decides approval and (when approved) executes a plan as
 * an immutable bounded child run. Default policy requires explicit user
 * approval; policy_allowed auto-approves only when explicitly enabled and
 * records the actor/reason. Rejections never execute side effects. The plan
 * record id and child run id are deterministic per (run, node, execution,
 * attempt), so crash/replay never duplicates approval or child side effects.
 */
export async function executePlan(
  host: PlanExecutionHost,
  planInput: unknown,
  options: { readonly childResume?: unknown } = {},
): Promise<PlanExecutionResult> {
  const planRecordId = `pl_${planHash(
    `${host.runId}|${host.nodeId}|${host.executionNo}|${host.attemptNo}`,
  ).slice(0, 12)}`;
  const existingRecord = getPlanRecord(host.owner, planRecordId);
  const parsed = OrchestratorPlanSchema.safeParse(planInput);
  const recordPlan = parsed.success ? parsed.data : { kind: 'ask' as const, reply: '计划格式非法' };
  const kind: OrchestratorPlan['kind'] = parsed.success
    ? parsed.data.kind
    : ((existingRecord?.kind as OrchestratorPlan['kind'] | undefined) ?? 'ask');

  if (existingRecord !== undefined) {
    const existingMermaid =
      existingRecord.spec !== undefined && existingRecord.specHash !== undefined
        ? exportWorkflowMermaid(existingRecord.spec, existingRecord.specHash)
        : undefined;
    if (existingRecord.status === 'rejected') {
      const reason = existingRecord.reason ?? 'rejected';
      return {
        ok: false,
        status: 'rejected',
        planRecordId: existingRecord.id,
        planKind: kind,
        ...(existingRecord.specHash !== undefined ? { specHash: existingRecord.specHash } : {}),
        reason,
        decision: existingRecord.decision,
        ...(existingMermaid !== undefined ? { mermaid: existingMermaid } : {}),
        reply: planFallbackReply(reason),
      };
    }
    if (existingRecord.status === 'executed' && existingRecord.childRunId !== undefined) {
      const childRunId = existingRecord.childRunId;
      const failReplay = (reason: string, errorCode: string): PlanExecutionResult => ({
        ok: false,
        status: 'failed',
        planRecordId: existingRecord.id,
        planKind: kind,
        ...(existingRecord.specHash !== undefined ? { specHash: existingRecord.specHash } : {}),
        childRunId,
        childResult: {
          runId: childRunId,
          status: 'failed',
          state: {},
          specHash: existingRecord.specHash ?? '',
          error: { code: errorCode, message: reason },
        },
        reason,
        decision: existingRecord.decision,
        ...(existingMermaid !== undefined ? { mermaid: existingMermaid } : {}),
        reply: planFallbackReply(reason),
      });
      if (existingRecord.spec === undefined || existingRecord.specHash === undefined) {
        return failReplay(
          '计划记录缺少已物化 Spec 或 specHash，无法校验执行结果',
          'plan_record_incomplete',
        );
      }
      let recomputed: string;
      try {
        recomputed = computeSpecHash(existingRecord.spec);
      } catch (error) {
        return failReplay(
          `计划子 Spec 无效：${error instanceof Error ? error.message : String(error)}`,
          'plan_spec_hash_mismatch',
        );
      }
      if (recomputed !== existingRecord.specHash) {
        return failReplay(
          `计划子 Spec specHash 不一致：记录 ${existingRecord.specHash}，重算 ${recomputed}`,
          'plan_spec_hash_mismatch',
        );
      }
      const lookup = readChildRunLookup(host.runsRoot, childRunId);
      if (lookup.record === undefined) {
        return failReplay(
          lookup.recordError ?? `子 run ${childRunId} 缺少 run.json`,
          'plan_child_state_missing',
        );
      }
      if (lookup.record.specHash !== existingRecord.specHash) {
        return failReplay(
          `子 run specHash 不一致：计划 ${existingRecord.specHash}，子 run ${lookup.record.specHash}`,
          'plan_child_spec_mismatch',
        );
      }
      if (
        lookup.snapshot !== undefined &&
        lookup.snapshot.specHash !== undefined &&
        lookup.snapshot.specHash !== existingRecord.specHash
      ) {
        return failReplay(
          `子 run state 快照 specHash 不一致：计划 ${existingRecord.specHash}，快照 ${lookup.snapshot.specHash}`,
          'plan_child_state_mismatch',
        );
      }
      if (lookup.record.status === 'completed') {
        if (lookup.snapshot === undefined) {
          return failReplay(
            lookup.snapshotError ?? `子 run ${childRunId} 缺少状态快照`,
            'plan_child_state_missing',
          );
        }
        return {
          ok: true,
          status: 'executed',
          planRecordId: existingRecord.id,
          planKind: kind,
          ...(existingRecord.specHash !== undefined ? { specHash: existingRecord.specHash } : {}),
          childRunId,
          childResult: {
            runId: childRunId,
            status: 'completed',
            state: lookup.snapshot.state,
            specHash: lookup.record.specHash,
          },
          decision: existingRecord.decision,
          ...(existingMermaid !== undefined ? { mermaid: existingMermaid } : {}),
        };
      }
      const reason =
        lookup.record.error?.message ??
        lookup.snapshotError ??
        `计划子 run ${childRunId} 未成功（状态 ${lookup.record.status}）`;
      return {
        ok: false,
        status: lookup.record.status === 'interrupted' ? 'interrupted' : 'failed',
        planRecordId: existingRecord.id,
        planKind: kind,
        ...(existingRecord.specHash !== undefined ? { specHash: existingRecord.specHash } : {}),
        childRunId,
        childResult: {
          runId: childRunId,
          status: lookup.record.status,
          state: lookup.snapshot?.state ?? {},
          specHash: lookup.record.specHash,
          error: lookup.record.error ?? { code: 'plan_child_failed', message: reason },
        },
        reason,
        decision: existingRecord.decision,
        ...(existingMermaid !== undefined ? { mermaid: existingMermaid } : {}),
        reply: planFallbackReply(reason),
      };
    }
    if (existingRecord.status === 'failed') {
      const reason = existingRecord.reason ?? '计划子 run 失败';
      const childRunId = existingRecord.childRunId;
      let childResult: PlanChildRunResult;
      if (childRunId !== undefined) {
        const lookup = readChildRunLookup(host.runsRoot, childRunId);
        const specMismatch =
          lookup.record !== undefined &&
          existingRecord.specHash !== undefined &&
          lookup.record.specHash !== existingRecord.specHash;
        const snapshotMismatch =
          lookup.snapshot !== undefined &&
          existingRecord.specHash !== undefined &&
          lookup.snapshot.specHash !== undefined &&
          lookup.snapshot.specHash !== existingRecord.specHash;
        const childStatus =
          lookup.record !== undefined && lookup.record.status !== 'completed'
            ? lookup.record.status
            : 'failed';
        childResult = {
          runId: childRunId,
          status: specMismatch || snapshotMismatch ? 'failed' : childStatus,
          state: lookup.snapshot?.state ?? {},
          specHash: lookup.record?.specHash ?? existingRecord.specHash ?? '',
          error: {
            code: specMismatch
              ? 'plan_child_spec_mismatch'
              : snapshotMismatch
                ? 'plan_child_state_mismatch'
                : lookup.record?.error?.code ?? 'plan_child_failed',
            message: specMismatch
              ? `子 run specHash 与计划记录不一致：计划 ${existingRecord.specHash ?? ''}，子 run ${lookup.record?.specHash ?? ''}`
              : snapshotMismatch
                ? `子 run state 快照 specHash 与计划记录不一致：计划 ${existingRecord.specHash ?? ''}，快照 ${lookup.snapshot?.specHash ?? ''}`
                : lookup.record?.error?.message ?? reason,
            ...(lookup.record?.error?.retryable !== undefined
              ? { retryable: lookup.record.error.retryable }
              : {}),
          },
        };
      } else {
        childResult = {
          runId: `plan-failed-${existingRecord.id}`,
          status: 'failed',
          state: {},
          specHash: existingRecord.specHash ?? '',
          error: { code: 'plan_child_failed', message: reason },
        };
      }
      return {
        ok: false,
        status: 'failed',
        planRecordId: existingRecord.id,
        planKind: kind,
        ...(existingRecord.specHash !== undefined ? { specHash: existingRecord.specHash } : {}),
        ...(childRunId !== undefined ? { childRunId } : {}),
        childResult,
        reason,
        decision: existingRecord.decision,
        ...(existingMermaid !== undefined ? { mermaid: existingMermaid } : {}),
        reply: planFallbackReply(reason),
      };
    }
  }

  const validation = validateOrchestratorPlan(planInput, host.parentSpec, {
    ...(host.resolveTemplate !== undefined ? { resolveTemplate: host.resolveTemplate } : {}),
    ...(host.maxPlanSteps !== undefined ? { maxPlanSteps: host.maxPlanSteps } : {}),
  });
  let record: PlanRecord;
  if (existingRecord !== undefined) {
    record = existingRecord;
  } else {
    record = createPlanRecord(host.owner, {
      id: planRecordId,
      runId: host.runId,
      nodeId: host.nodeId,
      plan: recordPlan,
      parentRunId: host.runId,
      parentSpecHash: host.parentSpecHash,
      depth: host.depth + 1,
    });
    host.emitEvent('plan.proposed', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      kind,
      plan: recordPlan,
    });
  }
  if (!validation.ok || validation.value === undefined) {
    const reason = validation.errors.join('; ');
    updatePlanRecord(host.owner, record.id, {
      status: 'rejected',
      reason,
      decision: { decision: 'reject', reason, actor: 'policy' },
    });
    host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
    return {
      ok: false,
      status: 'rejected',
      planRecordId: record.id,
      planKind: kind,
      reason,
      errors: validation.errors,
      reply: planFallbackReply(reason),
    };
  }
  const plan = validation.value;
  if (plan.kind === 'ask' || plan.kind === 'finish') {
    updatePlanRecord(host.owner, record.id, {
      status: 'executed',
      decision: { decision: 'approve', reason: 'no_side_effect', actor: 'policy' },
    });
    host.emitEvent('plan.recorded', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      kind: plan.kind,
      reply: plan.reply,
    });
    return {
      ok: true,
      status: 'executed',
      planRecordId: record.id,
      planKind: plan.kind,
      reply: plan.reply,
    };
  }
  const maxDepth = host.parentSpec.orchestration?.maxDepth ?? host.parentSpec.limits.maxDepth ?? 2;
  if (host.depth + 1 > maxDepth) {
    const reason = `计划深度 ${host.depth + 1} 超过上限 maxDepth=${maxDepth}`;
    updatePlanRecord(host.owner, record.id, {
      status: 'rejected',
      reason,
      decision: { decision: 'reject', reason, actor: 'policy' },
    });
    host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
    return {
      ok: false,
      status: 'rejected',
      planRecordId: record.id,
      planKind: plan.kind,
      reason,
      reply: planFallbackReply(reason),
    };
  }
  const budgetCap = plan.kind === 'run_nodes' ? plan.budget : undefined;
  const orchestration = host.parentSpec.orchestration!;
  const effectiveBudget: BudgetLimits = {
    maxTokens: budgetCap?.maxTokens ?? orchestration.maxPlanBudget.maxTokens,
    maxToolRounds: budgetCap?.maxToolRounds ?? orchestration.maxPlanBudget.maxToolRounds,
    maxNodeExecutions: budgetCap?.maxNodeExecutions ?? orchestration.maxPlanBudget.maxNodeExecutions,
  };
  try {
    if (effectiveBudget.maxTokens !== undefined) {
      host.budget.checkHeadroom('tokens', effectiveBudget.maxTokens);
    }
    if (effectiveBudget.maxToolRounds !== undefined) {
      host.budget.checkHeadroom('tool_rounds', effectiveBudget.maxToolRounds);
    }
    if (effectiveBudget.maxNodeExecutions !== undefined) {
      host.budget.checkHeadroom('node_executions', effectiveBudget.maxNodeExecutions);
    }
  } catch (error) {
    const reason =
      error instanceof BudgetExhaustedError ? error.message : `计划预算检查失败：${String(error)}`;
    updatePlanRecord(host.owner, record.id, {
      status: 'rejected',
      reason,
      decision: { decision: 'reject', reason, actor: 'policy' },
    });
    host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
    return {
      ok: false,
      status: 'rejected',
      planRecordId: record.id,
      planKind: plan.kind,
      reason,
      reply: planFallbackReply(reason),
    };
  }
  let materialized: PlanMaterialization;
  if (existingRecord?.spec !== undefined && existingRecord.specHash !== undefined) {
    materialized = {
      spec: existingRecord.spec,
      specHash: existingRecord.specHash,
      mermaid: exportWorkflowMermaid(existingRecord.spec, existingRecord.specHash),
      provenance: {
        parentRunId: host.runId,
        parentSpecHash: host.parentSpecHash,
        planRecordId: record.id,
        depth: host.depth + 1,
      },
    };
  } else {
    try {
      materialized = materializePlanSpec({
        parentSpec: host.parentSpec,
        parentSpecHash: host.parentSpecHash,
        parentRunId: host.runId,
        plan,
        planRecordId: record.id,
        depth: host.depth + 1,
        ...(host.resolveTemplate !== undefined ? { resolveTemplate: host.resolveTemplate } : {}),
        ...(host.knownTemplates !== undefined ? { knownTemplates: host.knownTemplates } : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      updatePlanRecord(host.owner, record.id, {
        status: 'rejected',
        reason,
        decision: { decision: 'reject', reason, actor: 'policy' },
      });
      host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
      return {
        ok: false,
        status: 'rejected',
        planRecordId: record.id,
        planKind: plan.kind,
        reason,
        reply: planFallbackReply(reason),
      };
    }
    updatePlanRecord(host.owner, record.id, {
      specHash: materialized.specHash,
      spec: materialized.spec,
    });
  }

  // Approval policy: default explicit user approval; policy_allowed only auto-approves when enabled.
  let decision: { decision: ApprovalDecisionValue; reason?: string; actor?: string };
  const priorApproved =
    existingRecord?.status === 'approved' ? storedDecision(existingRecord) : undefined;
  if (priorApproved !== undefined) {
    decision = priorApproved;
  } else if (host.approvalPolicy === 'policy_allowed' && host.autoApprovePlans === true) {
    decision = { decision: 'approve', reason: 'policy_allowed', actor: 'policy' };
  } else if (host.interactionMode === 'non_interactive') {
    decision = { decision: 'deny', reason: 'non_interactive', actor: 'system' };
  } else {
    const approval = host.approvals.getOrCreate({
      runId: host.runId,
      nodeId: host.nodeId,
      executionNo: host.executionNo,
      attemptNo: host.attemptNo,
      toolCallId: `plan:${record.id}`,
      kind: 'plan',
      payload: {
        planRecordId: record.id,
        kind: plan.kind,
        specHash: materialized.specHash,
        mermaid: materialized.mermaid,
      },
    });
    if (approval.status === 'pending') {
      host.emitEvent('approval.requested', {
        approvalId: approval.id,
        kind: 'plan',
        planRecordId: record.id,
      });
      let answer: {
        readonly decision: ApprovalDecisionValue;
        readonly reason?: string;
        readonly actor?: string;
      };
      try {
        answer = await host.approvalProvider({
          kind: 'plan',
          approvalId: approval.id,
          runId: host.runId,
          nodeId: host.nodeId,
          planRecordId: record.id,
          plan,
          specHash: materialized.specHash,
          prompt: `批准执行动态计划 ${record.id}（${plan.kind}）？`,
        });
      } catch (error) {
        if (error instanceof CrashSignalError) throw error;
        // Fail closed: settle the pending approval row and plan record as denied
        // so a provider failure never leaves a dangling pending approval.
        answer = {
          decision: 'deny',
          reason: `approval_error: ${error instanceof Error ? error.message : String(error)}`,
          actor: 'system',
        };
      }
      decision = {
        decision: answer.decision,
        ...(answer.reason !== undefined ? { reason: answer.reason } : {}),
        actor: answer.actor ?? 'user',
      };
      const decided = host.approvals.decide(approval.id, decision);
      host.emitEvent('approval.resolved', {
        approvalId: approval.id,
        decision: decided.row.decision?.decision ?? decision.decision,
      });
      decision = {
        decision: decided.row.decision?.decision ?? decision.decision,
        ...(decided.row.decision?.reason !== undefined
          ? { reason: decided.row.decision.reason }
          : {}),
        actor: decided.row.decision?.actor ?? decision.actor,
      };
    } else {
      decision = {
        decision: approval.decision?.decision ?? 'deny',
        ...(approval.decision?.reason !== undefined ? { reason: approval.decision.reason } : {}),
        actor: approval.decision?.actor,
      };
    }
  }

  if (decision.decision !== 'approve') {
    const reason = decision.reason ?? 'denied';
    updatePlanRecord(host.owner, record.id, {
      status: 'rejected',
      reason,
      decision: { decision: 'deny', reason, actor: decision.actor },
    });
    host.emitEvent('plan.rejected', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      reason,
      specHash: materialized.specHash,
    });
    return {
      ok: false,
      status: 'rejected',
      planRecordId: record.id,
      planKind: plan.kind,
      specHash: materialized.specHash,
      reason,
      decision: { decision: 'deny', reason, actor: decision.actor },
      mermaid: materialized.mermaid,
      reply: planFallbackReply(reason),
    };
  }

  const childSeed = planHash(`plan-child:${record.id}`).slice(0, 4);
  const childRunId = generateRunId(new Date(record.createdAt), childSeed);
  updatePlanRecord(host.owner, record.id, {
    status: 'approved',
    decision: {
      decision: 'approve',
      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      actor: decision.actor,
    },
    childRunId,
  });
  if (existingRecord === undefined || existingRecord.status === 'proposed') {
    host.emitEvent('plan.recorded', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      kind: plan.kind,
      specHash: materialized.specHash,
      mermaid: materialized.mermaid,
      parentRunId: host.runId,
      parentSpecHash: host.parentSpecHash,
      depth: host.depth + 1,
      decision: {
        decision: 'approve',
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        actor: decision.actor,
      },
    });
  }
  const childBudget = new CappedBudget(host.budget, effectiveBudget);
  try {
    const childResult = await host.executeChildRun({
      runId: childRunId,
      spec: materialized.spec,
      parentRunId: host.runId,
      depth: host.depth + 1,
      budget: childBudget,
      provenance: materialized.provenance,
      kind: 'plan',
      ...(host.childInput !== undefined ? { input: host.childInput } : {}),
      ...(host.seedVersions !== undefined && host.seedVersions.length > 0
        ? { seedVersions: host.seedVersions }
        : {}),
      ...(options.childResume !== undefined ? { resume: options.childResume } : {}),
    });
    if (childResult.status === 'interrupted') {
      // Child approval interrupts propagate to the parent graph; keep the plan
      // record approved so the same child run resumes after approval.
      return {
        ok: true,
        status: 'interrupted',
        planRecordId: record.id,
        planKind: plan.kind,
        specHash: materialized.specHash,
        childRunId: childResult.runId,
        childResult,
        decision: {
          decision: 'approve',
          ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
          actor: decision.actor,
        },
        mermaid: materialized.mermaid,
      };
    }
    if (childResult.status === 'completed') {
      updatePlanRecord(host.owner, record.id, {
        status: 'executed',
        childRunId: childResult.runId,
      });
      return {
        ok: true,
        status: 'executed',
        planRecordId: record.id,
        planKind: plan.kind,
        specHash: materialized.specHash,
        childRunId: childResult.runId,
        childResult,
        decision: {
          decision: 'approve',
          ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
          actor: decision.actor,
        },
        mermaid: materialized.mermaid,
      };
    }
    const reason =
      childResult.error?.message ??
      `计划子 run ${childResult.runId} 未成功（状态 ${childResult.status}）`;
    updatePlanRecord(host.owner, record.id, {
      status: 'failed',
      childRunId: childResult.runId,
      reason,
    });
    host.emitEvent('plan.rejected', {
      planRecordId: record.id,
      nodeId: host.nodeId,
      reason,
      specHash: materialized.specHash,
    });
    return {
      ok: false,
      status: 'failed',
      planRecordId: record.id,
      planKind: plan.kind,
      specHash: materialized.specHash,
      childRunId: childResult.runId,
      childResult,
      reason,
      decision: {
        decision: 'approve',
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        actor: decision.actor,
      },
      mermaid: materialized.mermaid,
      reply: planFallbackReply(reason),
    };
  } catch (error) {
    if (error instanceof CrashSignalError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    updatePlanRecord(host.owner, record.id, { status: 'failed', reason });
    host.emitEvent('plan.rejected', { planRecordId: record.id, nodeId: host.nodeId, reason });
    throw error;
  }
}

export { BUILTIN_TEMPLATES };
