import { createHash } from 'node:crypto';
import { canonicalJson } from '@cra2/protocol';
import {
  compileWorkflow,
  computeSpecHash,
} from './compiler.js';
import {
  applyJsonPatch,
  computeNormalizedJsonDiff,
  JsonPatchError,
  renderJsonDiffText,
  validateJsonPatchOperations,
  type JsonPatchLimits,
  type JsonPatchOperation,
} from './json-patch.js';
import {
  parseDiffOperations,
  rowToRevision,
  serializeDiffOperations,
  type SpecRevision,
  type SpecRevisionDbRow,
  type SpecRevisionStatus,
} from './spec-patch-helpers.js';
import {
  validateWorkflowSpec,
  type WorkflowSpec,
} from './spec.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { WorkflowEventType } from './event-types.js';

/**
 * Spec patch lifecycle (Design §5.7/§11): `propose_spec_patch` is the only
 * channel for agents/orchestrator to modify a Spec. A proposal is applied to a
 * copy of the base revision, validated (Zod + semantics + compile), diffed,
 * approved (explicit user approval by default; auto-approval only when the
 * policy explicitly allows it with actor/reason recorded) and stored as an
 * immutable `spec_revisions` row. Running runs keep their own snapshot.
 */

export const SPEC_PATCH_ALLOWED_ROOT_KEYS = [
  'name',
  'description',
  'roles',
  'nodes',
  'edges',
  'entry',
  'limits',
  'state',
  'orchestration',
  'contracts',
  'memory',
  'metadata',
] as const;

export const SPEC_PATCH_LIMITS: JsonPatchLimits = {
  maxOperations: 200,
  maxPatchBytes: 128 * 1024,
  maxPathLength: 512,
  maxPathDepth: 16,
  allowedRootKeys: SPEC_PATCH_ALLOWED_ROOT_KEYS,
  forbiddenKeys: ['__proto__', 'prototype', 'constructor'],
};

export type { SpecRevision, SpecRevisionStatus };
export type SpecPatchApprovalPolicy = 'explicit' | 'policy_allowed';

export type SpecPatchErrorCode =
  | 'invalid_input'
  | 'invalid_patch'
  | 'base_revision_not_found'
  | 'base_revision_not_approved'
  | 'base_revision_not_head'
  | 'workflow_mismatch'
  | 'revision_not_found'
  | 'revision_conflict'
  | 'approval_provider_error';

/** Caller overrides may only tighten numeric safety limits, never relax guards. */
function resolveSpecPatchLimits(overrides?: Partial<JsonPatchLimits>): JsonPatchLimits {
  if (overrides === undefined) return SPEC_PATCH_LIMITS;
  const tighten = (base: number, value: number | undefined): number => {
    if (value === undefined || !Number.isFinite(value)) return base;
    return Math.max(1, Math.min(base, Math.floor(value)));
  };
  return {
    maxOperations: tighten(SPEC_PATCH_LIMITS.maxOperations, overrides.maxOperations),
    maxPatchBytes: tighten(SPEC_PATCH_LIMITS.maxPatchBytes, overrides.maxPatchBytes),
    maxPathLength: tighten(SPEC_PATCH_LIMITS.maxPathLength, overrides.maxPathLength),
    maxPathDepth: tighten(SPEC_PATCH_LIMITS.maxPathDepth, overrides.maxPathDepth),
    allowedRootKeys: SPEC_PATCH_LIMITS.allowedRootKeys,
    forbiddenKeys: SPEC_PATCH_LIMITS.forbiddenKeys,
  };
}

export class SpecPatchError extends Error {
  readonly code: SpecPatchErrorCode;
  constructor(code: SpecPatchErrorCode, message: string) {
    super(message);
    this.name = 'SpecPatchError';
    this.code = code;
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function looseSpecHash(spec: unknown): string {
  let canonical: string;
  try {
    canonical = canonicalJson(spec as Record<string, unknown>);
  } catch {
    canonical = JSON.stringify(spec);
  }
  return `sha256:${sha256Hex(canonical)}`;
}

/** Loads an immutable Spec revision by id. */
export function getSpecRevision(
  owner: SqliteConnectionOwner,
  revisionId: string,
): SpecRevision | undefined {
  const row = owner
    .prepare('SELECT * FROM spec_revisions WHERE id = ?')
    .get(revisionId) as SpecRevisionDbRow | undefined;
  return row === undefined ? undefined : rowToRevision(row);
}

/** Lists all Spec revisions for a workflow in creation order. */
export function listSpecRevisions(
  owner: SqliteConnectionOwner,
  workflowId: string,
): SpecRevision[] {
  const rows = owner
    .prepare('SELECT * FROM spec_revisions WHERE workflow_id = ? ORDER BY created_at ASC, id ASC')
    .all(workflowId) as SpecRevisionDbRow[];
  return rows.map(rowToRevision);
}

/** Returns the newest approved revision for a workflow, if any. */
export function getLatestApprovedSpecRevision(
  owner: SqliteConnectionOwner,
  workflowId: string,
): SpecRevision | undefined {
  const row = owner
    .prepare(
      `SELECT * FROM spec_revisions
       WHERE workflow_id = ? AND status = 'approved'
       ORDER BY COALESCE(decided_at, created_at) DESC, rowid DESC LIMIT 1`,
    )
    .get(workflowId) as SpecRevisionDbRow | undefined;
  return row === undefined ? undefined : rowToRevision(row);
}

function insertRevisionRow(
  owner: SqliteConnectionOwner,
  input: {
    readonly id: string;
    readonly workflowId: string;
    readonly parentRevisionId?: string;
    readonly spec: unknown;
    readonly specHash: string;
    readonly patch?: readonly JsonPatchOperation[];
    readonly diff?: string;
    readonly actor: string;
    readonly rationale: string;
    readonly status: SpecRevisionStatus;
    readonly createdAt: string;
    readonly decidedAt?: string;
    readonly decidedBy?: string;
    readonly reason?: string;
  },
): SpecRevision {
  owner
    .prepare(
      `INSERT INTO spec_revisions
        (id, workflow_id, parent_revision_id, spec_json, spec_hash, patch_json, diff,
         actor, rationale, status, created_at, decided_at, decided_by, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.workflowId,
      input.parentRevisionId ?? null,
      JSON.stringify(input.spec),
      input.specHash,
      input.patch !== undefined ? JSON.stringify(input.patch) : null,
      input.diff ?? null,
      input.actor,
      input.rationale,
      input.status,
      input.createdAt,
      input.decidedAt ?? null,
      input.decidedBy ?? null,
      input.reason ?? null,
    );
  return getSpecRevision(owner, input.id)!;
}

function decideRevisionRow(
  owner: SqliteConnectionOwner,
  revisionId: string,
  input: {
    readonly status: 'approved' | 'rejected';
    readonly decidedBy: string;
    readonly reason?: string;
    readonly decidedAt: string;
  },
): { readonly row: SpecRevision; readonly changed: boolean } {
  const result = owner
    .prepare(
      `UPDATE spec_revisions
       SET status = ?, decided_at = ?, decided_by = ?, reason = ?
       WHERE id = ? AND status = 'proposed'`,
    )
    .run(input.status, input.decidedAt, input.decidedBy, input.reason ?? null, revisionId);
  return { row: getSpecRevision(owner, revisionId)!, changed: Number(result.changes) > 0 };
}

function alreadyDecidedResult(
  revision: SpecRevision,
  options: { readonly diffOperations?: readonly JsonPatchOperation[]; readonly diff?: string } = {},
): SpecPatchDecisionResult {
  return {
    ok: revision.status === 'approved',
    status: revision.status,
    revisionId: revision.id,
    revision,
    ...(revision.diff !== undefined
      ? { diff: revision.diff }
      : options.diff !== undefined
        ? { diff: options.diff }
        : {}),
    ...(options.diffOperations !== undefined ? { diffOperations: options.diffOperations } : {}),
    ...(revision.reason !== undefined ? { reason: revision.reason } : {}),
    ...(revision.decidedBy !== undefined ? { actor: revision.decidedBy } : {}),
    alreadyDecided: true,
  };
}

/**
 * Registers an approved base/initial Spec revision (idempotent). If no id is
 * supplied, a deterministic id from workflowId+specHash is used.
 */
export function registerSpecRevision(
  owner: SqliteConnectionOwner,
  input: {
    readonly workflowId: string;
    readonly spec: WorkflowSpec | unknown;
    readonly revisionId?: string;
    readonly parentRevisionId?: string;
    readonly actor?: string;
    readonly rationale?: string;
    readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
    readonly now?: () => Date;
    /**
     * Author-mode file edit: when this content hash already exists as an
     * approved base revision, bump its decided_at so it becomes the latest
     * approved head again (direct file edits bypass patch approval).
     */
    readonly promote?: boolean;
  },
): SpecRevision {
  const validation = validateWorkflowSpec(input.spec, {
    ...(input.knownTemplates !== undefined ? { knownTemplates: input.knownTemplates } : {}),
  });
  if (!validation.valid) {
    throw new SpecPatchError(
      'invalid_input',
      `基础 Spec 校验失败：${validation.errors.join('; ')}`,
    );
  }
  const spec = input.spec as WorkflowSpec;
  if (input.workflowId !== spec.id) {
    throw new SpecPatchError(
      'workflow_mismatch',
      `workflowId ${JSON.stringify(input.workflowId)} 与 spec.id ${JSON.stringify(spec.id)} 不一致`,
    );
  }
  if (input.parentRevisionId !== undefined) {
    const parent = getSpecRevision(owner, input.parentRevisionId);
    if (
      parent === undefined ||
      parent.workflowId !== input.workflowId ||
      parent.status !== 'approved'
    ) {
      throw new SpecPatchError(
        'revision_conflict',
        `父修订 ${input.parentRevisionId} 不存在、不属于该工作流或未批准`,
      );
    }
  }
  const specHash = computeSpecHash(spec);
  const revisionId =
    input.revisionId ??
    `rev_base_${specHash.replace(/^sha256:/, '').slice(0, 12)}`;
  if (!/^rev_[A-Za-z0-9_-]{4,64}$/.test(revisionId)) {
    throw new SpecPatchError('invalid_input', `无效的 revisionId：${JSON.stringify(revisionId)}`);
  }
  const nowDate = (input.now ?? (() => new Date()))();
  const now = nowDate.toISOString();
  const nextDecidedAt = (): string => {
    const head = getLatestApprovedSpecRevision(owner, input.workflowId);
    if (head?.decidedAt !== undefined) {
      const headMs = Date.parse(head.decidedAt);
      if (Number.isFinite(headMs) && headMs >= nowDate.getTime()) {
        return new Date(headMs + 1).toISOString();
      }
    }
    return now;
  };
  const existing = getSpecRevision(owner, revisionId);
  if (existing !== undefined) {
    if (
      existing.status !== 'approved' ||
      existing.specHash !== specHash ||
      existing.workflowId !== input.workflowId
    ) {
      throw new SpecPatchError(
        'revision_conflict',
        `revision ${revisionId} 已存在但状态、内容或 workflow 不一致`,
      );
    }
    if (input.promote === true) {
      const decidedAt = nextDecidedAt();
      owner
        .prepare('UPDATE spec_revisions SET decided_at = ?, decided_by = ? WHERE id = ?')
        .run(decidedAt, input.actor ?? 'author', existing.id);
      return getSpecRevision(owner, existing.id)!;
    }
    return existing;
  }
  return insertRevisionRow(owner, {
    id: revisionId,
    workflowId: input.workflowId,
    ...(input.parentRevisionId !== undefined ? { parentRevisionId: input.parentRevisionId } : {}),
    spec,
    specHash,
    actor: input.actor ?? 'system',
    rationale: input.rationale ?? 'base revision',
    status: 'approved',
    createdAt: now,
    decidedAt: nextDecidedAt(),
    decidedBy: input.actor ?? 'system',
  });
}

export interface SpecPatchApprovalRequest {
  readonly kind: 'spec_patch';
  readonly revisionId: string;
  readonly workflowId: string;
  readonly baseRevisionId: string;
  readonly rationale: string;
  readonly specHash: string;
  readonly diff: string;
  readonly prompt: string;
}

export interface SpecPatchApprovalAnswer {
  readonly decision: 'approve' | 'deny';
  readonly reason?: string;
  readonly actor?: string;
  /**
   * Settle only this waiting run without mutating the shared pending revision
   * (used when another run still waits on the same proposal).
   */
  readonly preserveRevision?: boolean;
}

export type SpecPatchApprovalProvider = (
  request: SpecPatchApprovalRequest,
) => Promise<SpecPatchApprovalAnswer> | SpecPatchApprovalAnswer;

export interface SpecPatchEventSink {
  (type: WorkflowEventType, data: Record<string, unknown>): void;
}

export interface ProposeSpecPatchOptions {
  /** Default explicit user approval; policy_allowed auto-approves only with autoApprove=true. */
  readonly approvalPolicy?: SpecPatchApprovalPolicy;
  readonly autoApprove?: boolean;
  readonly interactionMode?: 'interactive' | 'non_interactive';
  readonly approvalProvider?: SpecPatchApprovalProvider;
  readonly emitEvent?: SpecPatchEventSink;
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
  readonly now?: () => Date;
}

export interface ProposeSpecPatchInput {
  readonly workflowId: string;
  readonly baseRevisionId: string;
  readonly patch: unknown;
  readonly rationale: string;
  readonly actor?: string;
  readonly runId?: string;
  readonly nodeId?: string;
  readonly limits?: Partial<JsonPatchLimits>;
}

export interface SpecPatchDecisionResult {
  readonly ok: boolean;
  readonly status: SpecRevisionStatus;
  readonly revisionId: string;
  readonly revision?: SpecRevision;
  readonly diff?: string;
  readonly diffOperations?: readonly JsonPatchOperation[];
  readonly diffText?: string;
  readonly errors?: readonly string[];
  readonly reason?: string;
  readonly actor?: string;
  readonly alreadyDecided?: boolean;
}

function validateProposalInput(input: ProposeSpecPatchInput): void {
  if (typeof input.workflowId !== 'string' || input.workflowId.trim().length === 0) {
    throw new SpecPatchError('invalid_input', 'workflowId 不能为空');
  }
  if (typeof input.baseRevisionId !== 'string' || input.baseRevisionId.trim().length === 0) {
    throw new SpecPatchError('invalid_input', 'baseRevisionId 不能为空');
  }
  if (typeof input.rationale !== 'string' || input.rationale.trim().length === 0) {
    throw new SpecPatchError('invalid_input', 'rationale 不能为空');
  }
  if (input.rationale.length > 2000) {
    throw new SpecPatchError('invalid_input', 'rationale 不能超过 2000 字符');
  }
}

function emitSafely(
  sink: SpecPatchEventSink | undefined,
  type: WorkflowEventType,
  data: Record<string, unknown>,
): void {
  if (sink === undefined) return;
  try {
    sink(type, data);
  } catch {
    // Event projection failures must not corrupt the immutable revision.
  }
}

function proposalRevisionId(input: {
  readonly workflowId: string;
  readonly baseRevisionId: string;
  readonly patch: readonly JsonPatchOperation[];
  readonly rationale: string;
}): string {
  const digest = sha256Hex(
    canonicalJson({
      workflowId: input.workflowId,
      baseRevisionId: input.baseRevisionId,
      patch: input.patch as unknown as Record<string, unknown>[],
      rationale: input.rationale,
    } as unknown as Record<string, unknown>),
  ).slice(0, 16);
  return `rev_${digest}`;
}

/**
 * Proposes a JSON Patch against an approved base revision. Returns a pending
 * proposal when explicit approval is required, or an approved/rejected
 * revision when the policy auto-approves / non-interactive fail-closed denies.
 * Application, validation and compile failures record a rejected revision and
 * never replace the old approved revision.
 */
export async function proposeSpecPatch(
  owner: SqliteConnectionOwner,
  input: ProposeSpecPatchInput,
  options: ProposeSpecPatchOptions = {},
): Promise<SpecPatchDecisionResult> {
  validateProposalInput(input);
  const now = options.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const effectiveLimits = resolveSpecPatchLimits(input.limits);
  let operations: JsonPatchOperation[];
  try {
    operations = validateJsonPatchOperations(input.patch, effectiveLimits);
  } catch (error) {
    if (error instanceof JsonPatchError) {
      throw new SpecPatchError('invalid_patch', error.message);
    }
    throw error;
  }
  const baseRevision = getSpecRevision(owner, input.baseRevisionId);
  if (baseRevision === undefined) {
    throw new SpecPatchError(
      'base_revision_not_found',
      `基础 Spec 修订不存在：${input.baseRevisionId}`,
    );
  }
  if (baseRevision.workflowId !== input.workflowId) {
    throw new SpecPatchError(
      'workflow_mismatch',
      `基础修订 ${baseRevision.id} 属于工作流 ${baseRevision.workflowId}，与 ${input.workflowId} 不一致`,
    );
  }
  if (baseRevision.status !== 'approved') {
    throw new SpecPatchError(
      'base_revision_not_approved',
      `基础修订 ${baseRevision.id} 状态为 ${baseRevision.status}，只有 approved 修订可作为补丁基础`,
    );
  }
  const revisionId = proposalRevisionId({
    workflowId: input.workflowId,
    baseRevisionId: baseRevision.id,
    patch: operations,
    rationale: input.rationale,
  });
  const actor = input.actor ?? 'agent';
  const existing = getSpecRevision(owner, revisionId);
  if (existing !== undefined && existing.status !== 'proposed') {
    return {
      ok: existing.status === 'approved',
      status: existing.status,
      revisionId: existing.id,
      revision: existing,
      ...(existing.diff !== undefined ? { diff: existing.diff } : {}),
      ...(existing.reason !== undefined ? { reason: existing.reason } : {}),
      ...(existing.decidedBy !== undefined ? { actor: existing.decidedBy } : {}),
      alreadyDecided: true,
    };
  }
  // Patches are only accepted against the current head revision; stale bases
  // would otherwise silently revert newer approved changes.
  const currentHead = getLatestApprovedSpecRevision(owner, input.workflowId);
  if (currentHead !== undefined && currentHead.id !== baseRevision.id) {
    throw new SpecPatchError(
      'base_revision_not_head',
      `基础修订 ${baseRevision.id} 不是当前最新 approved 修订（当前 ${currentHead.id}），请基于最新修订重新提案`,
    );
  }

  let specHash: string;
  let diffOperations: JsonPatchOperation[] = [];
  let diff = '';
  if (existing !== undefined) {
    // Retry of a still-pending proposal: re-present it for approval instead of
    // leaving it permanently stuck after a crash/provider failure.
    specHash = existing.specHash;
    diff = existing.diff ?? '';
    if (diff.length > 0) {
      diffOperations = parseDiffOperations(diff);
    }
  } else {
    // Apply on a deep copy; the base revision row is immutable.
    let patchedRaw: unknown;
    try {
      patchedRaw = applyJsonPatch(baseRevision.spec, operations, effectiveLimits);
    } catch (error) {
      if (error instanceof JsonPatchError) {
        throw new SpecPatchError('invalid_patch', error.message);
      }
      throw error;
    }

    const rejectWithRecord = (result: {
      readonly specForRow: unknown;
      readonly specHash: string;
      readonly decidedBy: string;
      readonly reason: string;
    }): SpecPatchDecisionResult => {
      const revision = insertRevisionRow(owner, {
        id: revisionId,
        workflowId: input.workflowId,
        parentRevisionId: baseRevision.id,
        spec: result.specForRow,
        specHash: result.specHash,
        patch: operations,
        ...(diff.length > 0 ? { diff } : {}),
        actor,
        rationale: input.rationale,
        status: 'rejected',
        createdAt: nowIso,
        decidedAt: nowIso,
        decidedBy: result.decidedBy,
        reason: result.reason,
      });
      emitSafely(options.emitEvent, 'spec.patch_rejected', {
        revisionId: revision.id,
        workflowId: input.workflowId,
        baseRevisionId: baseRevision.id,
        specHash: result.specHash,
        reason: result.reason,
        decidedBy: result.decidedBy,
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      });
      return {
        ok: false,
        status: 'rejected',
        revisionId: revision.id,
        revision,
        ...(diff.length > 0 ? { diff } : {}),
        diffOperations,
        ...(diff.length > 0 ? { diffText: renderJsonDiffText(diffOperations) } : {}),
        errors: [result.reason],
        reason: result.reason,
        actor: result.decidedBy,
      };
    };

    // Compute a normalized diff against the applied raw result; a diff failure
    // is a rejection rather than an approval with an unreviewable empty diff.
    try {
      diffOperations = computeNormalizedJsonDiff(baseRevision.spec, patchedRaw);
      diff = serializeDiffOperations(diffOperations);
    } catch (error) {
      return rejectWithRecord({
        specForRow: patchedRaw,
        specHash: looseSpecHash(patchedRaw),
        decidedBy: 'diff',
        reason: `规范化 diff 失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }

    const validation = validateWorkflowSpec(patchedRaw, {
      ...(options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {}),
    });
    if (!validation.valid) {
      return rejectWithRecord({
        specForRow: patchedRaw,
        specHash: looseSpecHash(patchedRaw),
        decidedBy: 'validation',
        reason: `Spec 校验失败：${validation.errors.join('; ')}`,
      });
    }
    const patchedSpec = patchedRaw as WorkflowSpec;
    specHash = computeSpecHash(patchedSpec);

    // Compile validation (graph compilation) — invalid revisions are rejected
    // and the previous approved revision stays in place.
    try {
      compileWorkflow(patchedSpec, {
        ...(options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {}),
      });
    } catch (error) {
      return rejectWithRecord({
        specForRow: patchedSpec,
        specHash,
        decidedBy: 'compile',
        reason: `Spec 编译失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }

    insertRevisionRow(owner, {
      id: revisionId,
      workflowId: input.workflowId,
      parentRevisionId: baseRevision.id,
      spec: patchedSpec,
      specHash,
      patch: operations,
      ...(diff.length > 0 ? { diff } : {}),
      actor,
      rationale: input.rationale,
      status: 'proposed',
      createdAt: nowIso,
    });
    emitSafely(options.emitEvent, 'spec.patch_proposed', {
      revisionId,
      workflowId: input.workflowId,
      baseRevisionId: baseRevision.id,
      specHash,
      diff,
      rationale: input.rationale,
      actor,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
    });
  }

  const approveNow = (
    decidedBy: string,
    reason: string | undefined,
  ): SpecPatchDecisionResult => {
    const decided = decideRevisionRow(owner, revisionId, {
      status: 'approved',
      decidedBy,
      ...(reason !== undefined ? { reason } : {}),
      decidedAt: now().toISOString(),
    });
    if (!decided.changed && decided.row.status !== 'approved') {
      return alreadyDecidedResult(decided.row, { diffOperations, diff });
    }
    const approved = decided.row;
    emitSafely(options.emitEvent, 'spec.patch_approved', {
      revisionId: approved.id,
      workflowId: input.workflowId,
      baseRevisionId: baseRevision.id,
      specHash,
      diff,
      actor,
      decidedBy,
      ...(reason !== undefined ? { reason } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
    });
    return {
      ok: true,
      status: 'approved',
      revisionId: approved.id,
      revision: approved,
      diff,
      diffOperations,
      diffText: renderJsonDiffText(diffOperations),
      ...(reason !== undefined ? { reason } : {}),
      actor: decidedBy,
    };
  };

  const rejectNow = (
    decidedBy: string,
    reason: string,
  ): SpecPatchDecisionResult => {
    const decided = decideRevisionRow(owner, revisionId, {
      status: 'rejected',
      decidedBy,
      reason,
      decidedAt: now().toISOString(),
    });
    if (!decided.changed && decided.row.status !== 'rejected') {
      return alreadyDecidedResult(decided.row, { diffOperations, diff });
    }
    const rejected = decided.row;
    emitSafely(options.emitEvent, 'spec.patch_rejected', {
      revisionId: rejected.id,
      workflowId: input.workflowId,
      baseRevisionId: baseRevision.id,
      specHash,
      reason,
      decidedBy,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
    });
    return {
      ok: false,
      status: 'rejected',
      revisionId: rejected.id,
      revision: rejected,
      diff,
      diffOperations,
      diffText: renderJsonDiffText(diffOperations),
      errors: [reason],
      reason,
      actor: decidedBy,
    };
  };

  if (options.approvalPolicy === 'policy_allowed' && options.autoApprove === true) {
    return approveNow('policy', 'policy_allowed');
  }
  if (options.interactionMode === 'non_interactive') {
    return rejectNow('system', 'non_interactive');
  }
  if (options.approvalProvider !== undefined) {
    let answer: SpecPatchApprovalAnswer;
    try {
      answer = await options.approvalProvider({
        kind: 'spec_patch',
        revisionId,
        workflowId: input.workflowId,
        baseRevisionId: baseRevision.id,
        rationale: input.rationale,
        specHash,
        diff,
        prompt: `批准 Spec 补丁 ${revisionId}（${input.workflowId}）？`,
      });
    } catch (error) {
      // Transient provider failures must not permanently reject the
      // deterministic revisionId: keep the proposal pending so a retry can
      // re-present the same patch for approval.
      throw new SpecPatchError(
        'approval_provider_error',
        `审批提供器异常：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const decidedBy = answer.actor ?? 'user';
    if (answer.decision === 'approve') {
      return approveNow(decidedBy, answer.reason);
    }
    if (answer.preserveRevision === true) {
      const current = getSpecRevision(owner, revisionId);
      return {
        ok: false,
        status: 'rejected',
        revisionId,
        ...(current !== undefined ? { revision: current } : {}),
        diff,
        diffOperations,
        diffText: renderJsonDiffText(diffOperations),
        errors: [answer.reason ?? 'denied'],
        reason: answer.reason ?? 'denied',
        actor: decidedBy,
      };
    }
    return rejectNow(decidedBy, answer.reason ?? 'denied');
  }
  return {
    ok: true,
    status: 'proposed',
    revisionId,
    revision: getSpecRevision(owner, revisionId),
    diff,
    diffOperations,
    diffText: renderJsonDiffText(diffOperations),
    reason: 'awaiting_approval',
  };
}

export interface DecideSpecPatchOptions {
  readonly emitEvent?: SpecPatchEventSink;
  readonly runId?: string;
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
  readonly now?: () => Date;
}

/**
 * Explicitly approves or rejects a proposed revision. Repeated decisions are
 * idempotent and return the existing decision; approval re-runs compile
 * validation and rejects the revision if compilation fails.
 */
export function decideSpecPatch(
  owner: SqliteConnectionOwner,
  revisionId: string,
  input: {
    readonly decision: 'approve' | 'deny';
    readonly reason?: string;
    readonly actor?: string;
  },
  options: DecideSpecPatchOptions = {},
): SpecPatchDecisionResult {
  const existing = getSpecRevision(owner, revisionId);
  if (existing === undefined) {
    throw new SpecPatchError('revision_not_found', `Spec 修订不存在：${revisionId}`);
  }
  const actor = input.actor ?? 'user';
  const now = options.now ?? (() => new Date());
  if (existing.status !== 'proposed') {
    const ok = existing.status === 'approved';
    return {
      ok,
      status: existing.status,
      revisionId: existing.id,
      revision: existing,
      ...(existing.diff !== undefined ? { diff: existing.diff } : {}),
      ...(existing.reason !== undefined ? { reason: existing.reason } : {}),
      ...(existing.decidedBy !== undefined ? { actor: existing.decidedBy } : {}),
      alreadyDecided: true,
    };
  }
  if (input.decision === 'approve') {
    const rejectPolicy = (
      decidedBy: string,
      reason: string,
    ): SpecPatchDecisionResult => {
      const decided = decideRevisionRow(owner, revisionId, {
        status: 'rejected',
        decidedBy,
        reason,
        decidedAt: now().toISOString(),
      });
      if (!decided.changed) return alreadyDecidedResult(decided.row);
      emitSafely(options.emitEvent, 'spec.patch_rejected', {
        revisionId,
        workflowId: existing.workflowId,
        specHash: existing.specHash,
        reason,
        decidedBy,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
      });
      return {
        ok: false,
        status: 'rejected',
        revisionId,
        revision: decided.row,
        ...(existing.diff !== undefined ? { diff: existing.diff } : {}),
        errors: [reason],
        reason,
        actor: decidedBy,
      };
    };
    let recomputedHash: string;
    try {
      recomputedHash = computeSpecHash(existing.spec);
    } catch (error) {
      return rejectPolicy(
        'policy',
        `Spec 哈希重算失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (recomputedHash !== existing.specHash) {
      return rejectPolicy(
        'policy',
        `specHash 不一致：记录 ${existing.specHash}，重算 ${recomputedHash}`,
      );
    }
    const currentHead = getLatestApprovedSpecRevision(owner, existing.workflowId);
    if (
      existing.parentRevisionId !== undefined &&
      currentHead !== undefined &&
      currentHead.id !== existing.parentRevisionId
    ) {
      const reason = `stale_base: 基础修订 ${existing.parentRevisionId} 已不是最新 approved 修订（当前 ${currentHead.id}）`;
      return rejectPolicy('policy', reason);
    }
    try {
      compileWorkflow(existing.spec, {
        ...(options.knownTemplates !== undefined ? { knownTemplates: options.knownTemplates } : {}),
      });
    } catch (error) {
      const reason = `Spec 编译失败：${error instanceof Error ? error.message : String(error)}`;
      return rejectPolicy('compile', reason);
    }
    const decided = decideRevisionRow(owner, revisionId, {
      status: 'approved',
      decidedBy: actor,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      decidedAt: now().toISOString(),
    });
    if (!decided.changed) return alreadyDecidedResult(decided.row);
    emitSafely(options.emitEvent, 'spec.patch_approved', {
      revisionId,
      workflowId: existing.workflowId,
      specHash: existing.specHash,
      diff: existing.diff,
      actor,
      decidedBy: actor,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
    });
    return {
      ok: true,
      status: 'approved',
      revisionId,
      revision: decided.row,
      ...(existing.diff !== undefined ? { diff: existing.diff } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      actor,
    };
  }
  const reason = input.reason ?? 'denied';
  const decided = decideRevisionRow(owner, revisionId, {
    status: 'rejected',
    decidedBy: actor,
    reason,
    decidedAt: now().toISOString(),
  });
  if (!decided.changed) return alreadyDecidedResult(decided.row);
  emitSafely(options.emitEvent, 'spec.patch_rejected', {
    revisionId,
    workflowId: existing.workflowId,
    specHash: existing.specHash,
    reason,
    decidedBy: actor,
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
  });
  return {
    ok: false,
    status: 'rejected',
    revisionId,
    revision: decided.row,
    ...(existing.diff !== undefined ? { diff: existing.diff } : {}),
    errors: [reason],
    reason,
    actor,
  };
}

/**
 * Thin service facade carrying default approval configuration for server/UI
 * integrations (HTTP routes land in M5) and agents.
 */
export class SpecPatchService {
  constructor(
    private readonly owner: SqliteConnectionOwner,
    private readonly defaults: ProposeSpecPatchOptions = {},
  ) {}

  registerBase(input: Parameters<typeof registerSpecRevision>[1]): SpecRevision {
    return registerSpecRevision(this.owner, {
      ...(this.defaults.knownTemplates !== undefined && input.knownTemplates === undefined
        ? { knownTemplates: this.defaults.knownTemplates }
        : {}),
      ...input,
    });
  }

  get(revisionId: string): SpecRevision | undefined {
    return getSpecRevision(this.owner, revisionId);
  }

  list(workflowId: string): SpecRevision[] {
    return listSpecRevisions(this.owner, workflowId);
  }

  latestApproved(workflowId: string): SpecRevision | undefined {
    return getLatestApprovedSpecRevision(this.owner, workflowId);
  }

  propose(
    input: ProposeSpecPatchInput,
    options: ProposeSpecPatchOptions = {},
  ): Promise<SpecPatchDecisionResult> {
    return proposeSpecPatch(this.owner, input, { ...this.defaults, ...options });
  }

  decide(
    revisionId: string,
    input: { readonly decision: 'approve' | 'deny'; readonly reason?: string; readonly actor?: string },
    options: DecideSpecPatchOptions = {},
  ): SpecPatchDecisionResult {
    return decideSpecPatch(this.owner, revisionId, input, {
      ...(this.defaults.knownTemplates !== undefined
        ? { knownTemplates: this.defaults.knownTemplates }
        : {}),
      ...options,
    });
  }
}
