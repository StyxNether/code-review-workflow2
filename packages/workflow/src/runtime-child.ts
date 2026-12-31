import { interrupt as interruptHumanApproval } from '@langchain/langgraph';
import { ContractError } from './contracts.js';
import type { ApprovalRow } from './persistence.js';
import {
  isRecord,
  type ChildRunResult,
  type NodeAttemptContext,
  type NodeRuntimeHost,
} from './runtime-host.js';

// ---------------------------------------------------------------------------
// Child run interrupt propagation
// ---------------------------------------------------------------------------

export function normalizeApprovalResumeValue(value: unknown): {
  readonly decision: 'approve' | 'deny';
  readonly reason?: string;
} {
  if (value === 'approve' || value === 'deny') return { decision: value };
  if (isRecord(value)) {
    const decision = value.decision;
    if (decision === 'approve' || decision === 'deny') {
      return {
        decision,
        ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
      };
    }
  }
  throw new ContractError(
    `human_approval 恢复值无效：期望 "approve" | "deny" 或 { decision }，收到 ${JSON.stringify(value)}`,
  );
}

export interface ChildInterruptState {
  readonly replayRows: readonly ApprovalRow[];
  replayIndex: number;
}

export function createChildInterruptState(
  host: NodeRuntimeHost,
  nodeId: string,
  ctx: { readonly executionNo: number; readonly attemptNo: number },
  prefix: string,
  childRunId: string,
): ChildInterruptState {
  const rows = host.owner
    .prepare(
      `SELECT id FROM approvals
       WHERE run_id = ? AND node_id = ? AND execution_no = ? AND attempt_no = ?
         AND kind = 'human_approval' AND tool_call_id LIKE ?
       ORDER BY rowid ASC`,
    )
    .all(host.runId, nodeId, ctx.executionNo, ctx.attemptNo, `${prefix}:${childRunId}:%`) as Array<{
    id: string;
  }>;
  const replayRows = rows
    .map((row) => host.approvals.getById(row.id))
    .filter((row): row is ApprovalRow => row !== undefined);
  return { replayRows, replayIndex: 0 };
}

export function childInterruptDetails(
  child: ChildRunResult,
  fallbackPrompt: string,
): {
  readonly childNodeId: string;
  readonly approvalId?: string;
  readonly prompt: string;
  readonly approvalKind: string;
} {
  const value = child.interrupt?.value;
  const record = isRecord(value) ? value : {};
  const childNodeId =
    child.interrupt?.nodeId ??
    (typeof record.nodeId === 'string' && record.nodeId.length > 0 ? record.nodeId : 'unknown');
  const approvalId = typeof record.approvalId === 'string' ? record.approvalId : undefined;
  const prompt =
    typeof record.prompt === 'string' && record.prompt.length > 0 ? record.prompt : fallbackPrompt;
  const approvalKind = typeof record.approvalKind === 'string' ? record.approvalKind : 'manual';
  return {
    childNodeId,
    ...(approvalId !== undefined ? { approvalId } : {}),
    prompt,
    approvalKind,
  };
}

/**
 * Propagates a child run's human_approval interrupt into the parent graph.
 * Previously answered parent interrupts are replayed first so LangGraph's
 * ordered resume slots stay aligned with the child's approval sequence.
 */
export async function handleChildInterrupt(
  host: NodeRuntimeHost,
  nodeId: string,
  ctx: NodeAttemptContext,
  prefix: string,
  child: ChildRunResult,
  fallbackPrompt: string,
  state: ChildInterruptState,
): Promise<{ readonly decision: 'approve' | 'deny'; readonly reason?: string }> {
  const info = childInterruptDetails(child, fallbackPrompt);
  const approvalKey = info.approvalId ?? info.childNodeId;
  const toolCallId = `${prefix}:${child.runId}:${approvalKey}`;
  while (
    state.replayIndex < state.replayRows.length &&
    state.replayRows[state.replayIndex]!.toolCallId !== toolCallId
  ) {
    const prior = state.replayRows[state.replayIndex]!;
    if (!ctx.approvalIds.includes(prior.id)) ctx.approvalIds.push(prior.id);
    interruptHumanApproval(prior.payload);
    state.replayIndex += 1;
  }
  const replayRow =
    state.replayIndex < state.replayRows.length &&
    state.replayRows[state.replayIndex]!.toolCallId === toolCallId
      ? state.replayRows[state.replayIndex]!
      : undefined;
  if (replayRow !== undefined) state.replayIndex += 1;
  const basePayload: Record<string, unknown> = {
    kind: 'approval',
    approvalKind: info.approvalKind,
    nodeId,
    prompt: info.prompt,
    childRunId: child.runId,
    childNodeId: info.childNodeId,
    ...(info.approvalId !== undefined ? { childApprovalId: info.approvalId } : {}),
  };
  let row: ApprovalRow;
  if (replayRow !== undefined) {
    row = replayRow;
  } else {
    row = host.approvals.getOrCreate({
      runId: host.runId,
      nodeId,
      executionNo: ctx.executionNo,
      attemptNo: ctx.attemptNo,
      toolCallId,
      kind: 'human_approval',
      payload: basePayload,
    });
    if (row.status === 'pending' && row.decision === undefined) {
      host.emitEvent('approval.requested', {
        approvalId: row.id,
        kind: 'human_approval',
        nodeId,
        prompt: info.prompt,
        childRunId: child.runId,
        childNodeId: info.childNodeId,
      });
    }
  }
  // Replayed approvals are still consumed by this attempt and must stay in its
  // audit trail even when the row already existed.
  if (!ctx.approvalIds.includes(row.id)) ctx.approvalIds.push(row.id);
  const storedPayload = isRecord(row.payload) ? row.payload : basePayload;
  const resumeRaw = interruptHumanApproval({ ...storedPayload, approvalId: row.id });
  const parsed = normalizeApprovalResumeValue(resumeRaw);
  let decision: 'approve' | 'deny' = parsed.decision;
  let reason = parsed.reason;
  if (row.status === 'pending') {
    const decided = host.approvals.decide(row.id, {
      decision,
      ...(reason !== undefined ? { reason } : {}),
      actor: 'user',
    });
    if (decided.row.decision !== undefined) {
      decision = decided.row.decision.decision;
      reason = decided.row.decision.reason;
    }
  } else if (row.decision !== undefined) {
    decision = row.decision.decision;
    reason = row.decision.reason;
  }
  host.emitEvent('approval.resolved', {
    approvalId: row.id,
    kind: 'human_approval',
    decision,
    ...(reason !== undefined ? { reason } : {}),
  });
  ctx.decisions.push({
    kind: 'human_approval',
    detail: info.prompt,
    outcome: decision,
    ...(reason !== undefined ? { reason } : {}),
  });
  return { decision, ...(reason !== undefined ? { reason } : {}) };
}
