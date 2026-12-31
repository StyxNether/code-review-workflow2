import {
  ContractError,
  checkCodeResultAgainstFiles,
  checkFixDiskClaims,
  checkReviewEvidence,
  codeResultFromManifestFiles,
  computeBlockingCount,
  extractJsonFence,
  validateBuiltinContract,
  validateCodeResult,
  validateFixResult,
  validateJsonSchemaValue,
  validateReviewResult,
  type CodeResult,
  type ContractValidationResult,
} from './contracts.js';
import type { ToolEvent } from './core-port.js';
import {
  assignAgentOutputs,
  findFindingsInput,
  hasInlineInput,
  isRecord,
  outputFeedsFindingMerge,
  stateTypeOf,
  versionArtifactRef,
  type NodeAttemptContext,
  type NodeRuntimeHost,
} from './runtime-host.js';
import { BUILTIN_CONTRACT_IDS, type NodeSpec, type WorkflowSpec } from './spec.js';
import {
  StagingError,
  manifestArtifactRef,
  normalizeVersionPath,
  sha256Buffer,
  type AttemptWorkspace,
} from './staging.js';
import type { ArtifactRef, FixesState, FixItem, WorkflowState } from './state.js';

// ---------------------------------------------------------------------------
// Agent / orchestrator contract handling
// ---------------------------------------------------------------------------

export function parseReviewContract(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  ctx: NodeAttemptContext,
  toolEvents: readonly ToolEvent[],
  text: string,
  baseVersion: string | undefined,
): Record<string, unknown> {
  const fence = extractJsonFence(text);
  if (!fence.ok) throw new ContractError(fence.error ?? 'review_result 解析失败');
  const validation = validateReviewResult(fence.value, {
    ...(typeof state.fixRounds === 'number' ? { expectedIteration: state.fixRounds } : {}),
    ...(baseVersion !== undefined ? { expectedCodeVersion: baseVersion } : {}),
  });
  if (!validation.ok || validation.value === undefined) {
    throw new ContractError(`review_result 契约校验失败：${validation.errors.join('; ')}`);
  }
  for (const warning of validation.warnings) {
    ctx.decisions.push({ kind: 'contract.warning', detail: warning });
  }
  const evidenceError = checkReviewEvidence(validation.value, {
    successfulToolEvents: toolEvents.filter((event) => event.status === 'ok').length,
    inlineInputsDelivered: hasInlineInput(node, state),
  });
  if (evidenceError !== undefined) throw new ContractError(evidenceError);
  const delta = assignAgentOutputs(host, node, { findings: validation.value });
  if (!outputFeedsFindingMerge(host.spec, node)) {
    delta.blockingCount = computeBlockingCount(
      validation.value.findings,
      state.severeOnly === true,
    );
  }
  ctx.decisions.push({
    kind: 'review.result',
    detail: `findings=${validation.value.findings.length}`,
    outcome: 'validated',
  });
  return delta;
}

function appendSkipNote(item: FixItem, path: string, reason: string): FixItem {
  const addition = `删除未获批准（${path}）：${reason}`;
  return {
    finding_id: item.finding_id,
    status: 'skipped',
    note: item.note.trim().length > 0 ? `${item.note}；${addition}` : addition,
  };
}

export async function parseFixContract(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  ctx: NodeAttemptContext,
  text: string,
  workspace: AttemptWorkspace,
  baseVersion: string | undefined,
): Promise<Record<string, unknown>> {
  const fence = extractJsonFence(text);
  if (!fence.ok) throw new ContractError(fence.error ?? 'fix_result 解析失败');
  const findingsState = findFindingsInput(node, state);
  const allFindings = findingsState?.findings ?? [];
  const allIds = allFindings
    .map((finding) => finding.id)
    .filter((id): id is string => id !== undefined);
  // up-to only requires blocking findings (severe+general, or severe only);
  // exact/polish rounds cover every finding from the latest review.
  const severeOnly = state.severeOnly === true;
  const blockingIds = allFindings
    .filter((finding) =>
      severeOnly ? finding.severity === '严重' : finding.severity !== '建议',
    )
    .map((finding) => finding.id)
    .filter((id): id is string => id !== undefined);
  const requiredIds = state.roundsMode === 'exact' ? allIds : blockingIds;
  const validation = validateFixResult(fence.value, {
    requiredFindingIds: requiredIds,
    allowedFindingIds: allIds,
  });
  if (!validation.ok || validation.value === undefined) {
    throw new ContractError(`fix_result 契约校验失败：${validation.errors.join('; ')}`);
  }
  for (const warning of validation.warnings) {
    ctx.decisions.push({ kind: 'contract.warning', detail: warning });
  }
  let fixes: FixItem[] = validation.value.fixes.map((item) => ({ ...item }));
  const approvedDeletions: Array<{ readonly approvalId: string; readonly path: string }> = [];
  const approvedPaths: string[] = [];
  const deniedProposals: Array<{
    readonly path: string;
    readonly reason: string;
    readonly findingId?: string;
  }> = [];

  for (const proposal of validation.value.deleted) {
    let normalizedPath: string;
    try {
      normalizedPath = normalizeVersionPath(proposal.path);
    } catch (error) {
      throw new ContractError(`删除提案路径非法：${error instanceof Error ? error.message : String(error)}`);
    }
    const existingPending = host.deletionApprovals
      .listByRun(host.runId)
      .find(
        (row) =>
          row.nodeId === node.id &&
          row.path === normalizedPath &&
          row.attemptKey === ctx.attemptKey &&
          (row.status === 'pending' || row.status === 'approved' || row.status === 'denied'),
      );
    let sha256: string;
    let size: number;
    if (existingPending !== undefined) {
      sha256 = existingPending.sha256;
      size = existingPending.size;
    } else {
      let content: string | undefined;
      try {
        content = workspace.read(normalizedPath);
      } catch {
        content = undefined;
      }
      if (content === undefined) {
        throw new ContractError(`删除提案文件不存在：${normalizedPath}`);
      }
      const buffer = Buffer.from(content, 'utf8');
      sha256 = sha256Buffer(buffer);
      size = buffer.length;
    }
    const defaultItem = fixes.find((item) => item.note.includes(normalizedPath));
    const reason =
      proposal.reason.trim().length > 0
        ? proposal.reason
        : defaultItem?.note.trim().length
          ? defaultItem.note
          : `fix_result 提议删除 ${normalizedPath}`;
    let approval =
      existingPending ??
      host.deletionApprovals.propose({
        runId: host.runId,
        nodeId: node.id,
        path: normalizedPath,
        sha256,
        size,
        reason,
        ...(proposal.findingId !== undefined ? { findingId: proposal.findingId } : {}),
        executionKey: ctx.executionKey,
        attemptKey: ctx.attemptKey,
      });
    if (!ctx.approvalIds.includes(approval.id)) ctx.approvalIds.push(approval.id);
    if (approval.status === 'pending') {
      host.emitEvent('approval.requested', {
        approvalId: approval.id,
        kind: 'deletion',
        nodeId: node.id,
        path: normalizedPath,
        sha256,
        size,
        reason,
      });
      let answer: { decision: 'approve' | 'deny'; reason?: string; actor?: string };
      if (host.interactionMode === 'non_interactive') {
        answer = { decision: 'deny', reason: 'non_interactive', actor: 'system' };
      } else if (host.autoApproveApprovals === true) {
        answer = { decision: 'approve', reason: 'auto_approved', actor: 'policy' };
      } else {
        try {
          const provided = await host.approvalProvider({
            kind: 'deletion',
            approvalId: approval.id,
            runId: host.runId,
            nodeId: node.id,
            prompt: `批准删除 ${normalizedPath}？`,
            path: normalizedPath,
            sha256,
            size,
            reason,
            payload: { path: normalizedPath, sha256, size, reason, findingId: proposal.findingId },
          });
          answer = {
            decision: provided.decision,
            ...(provided.reason !== undefined ? { reason: provided.reason } : {}),
            ...(provided.actor !== undefined ? { actor: provided.actor } : {}),
          };
        } catch (error) {
          answer = {
            decision: 'deny',
            reason: `approval_error: ${error instanceof Error ? error.message : String(error)}`,
            actor: 'system',
          };
        }
      }
      const decided = host.deletionApprovals.decide(approval.id, answer);
      approval = decided.row;
      host.emitEvent('approval.resolved', {
        approvalId: approval.id,
        kind: 'deletion',
        decision: approval.decision?.decision ?? answer.decision,
        ...(approval.decision?.reason !== undefined ? { reason: approval.decision.reason } : {}),
      });
    }
    ctx.decisions.push({
      kind: 'deletion',
      detail: `${normalizedPath} (${sha256}, ${size} bytes)`,
      outcome: approval.status === 'approved' ? 'approved' : 'denied',
      reason: approval.decision?.reason ?? approval.reason,
    });
    if (approval.status === 'approved') {
      const alreadyDeleted = workspace.deletedPaths().includes(normalizedPath);
      if (!alreadyDeleted) {
        let currentContent: string;
        try {
          currentContent = workspace.read(normalizedPath);
        } catch {
          throw new ContractError(`删除审批目标文件不存在：${normalizedPath}`);
        }
        const currentBuffer = Buffer.from(currentContent, 'utf8');
        if (
          sha256Buffer(currentBuffer) !== approval.sha256 ||
          currentBuffer.length !== approval.size
        ) {
          throw new ContractError(
            `删除审批哈希不匹配：${normalizedPath}（当前 ${sha256Buffer(currentBuffer)}/${currentBuffer.length}，审批 ${approval.sha256}/${approval.size}）`,
          );
        }
      }
      workspace.delete(normalizedPath);
      approvedPaths.push(normalizedPath);
      approvedDeletions.push({ approvalId: approval.id, path: normalizedPath });
    } else {
      deniedProposals.push({
        path: normalizedPath,
        reason: approval.decision?.reason ?? approval.reason,
        ...(proposal.findingId !== undefined
          ? { findingId: proposal.findingId }
          : approval.findingId !== undefined
            ? { findingId: approval.findingId }
            : {}),
      });
    }
  }

  for (const denied of deniedProposals) {
    let targetIndex = -1;
    if (denied.findingId !== undefined) {
      targetIndex = fixes.findIndex((item) => item.finding_id === denied.findingId);
    }
    if (targetIndex === -1) {
      targetIndex = fixes.findIndex((item) => item.note.includes(denied.path));
    }
    if (targetIndex === -1 && fixes.length === 1) targetIndex = 0;
    if (targetIndex >= 0) {
      fixes = fixes.map((item, index) =>
        index === targetIndex ? appendSkipNote(item, denied.path, denied.reason) : item,
      );
    }
  }

  const commitKey = `${ctx.attemptKey}:commit`;
  const existingVersion = host.versions.findVersionByCommitKey(commitKey);
  if (existingVersion !== undefined) {
    for (const approved of approvedDeletions) {
      host.deletionApprovals.markApplied(approved.approvalId, existingVersion.versionName);
    }
    const fixesState: FixesState = {
      fixes,
      ...(approvedPaths.length > 0 ? { deleted: [...approvedPaths].sort() } : {}),
    };
    const ref: ArtifactRef = {
      kind: 'version',
      ref: existingVersion.versionName,
      sha256: existingVersion.fingerprint,
    };
    ctx.outputRefs.push({ kind: 'version', ref: ref.ref, sha256: ref.sha256 ?? existingVersion.fingerprint });
    ctx.decisions.push({
      kind: 'version.commit',
      detail: `${existingVersion.versionName} fingerprint=${existingVersion.fingerprint}`,
      outcome: 'reused',
    });
    workspace.discard();
    const delta = assignAgentOutputs(host, node, { fixes: fixesState, ref });
    delta.fixRounds = Number(state.fixRounds ?? 0) + 1;
    return delta;
  }
  let preValidation: ReturnType<AttemptWorkspace['validation']>;
  try {
    preValidation = workspace.validation();
  } catch (error) {
    if (error instanceof StagingError) throw new ContractError(`staging 校验失败：${error.message}`);
    throw error;
  }
  const changed = [...new Set([...preValidation.changedPaths, ...preValidation.deletedPaths])].sort();
  const diskClaimError = checkFixDiskClaims(fixes, changed);
  if (diskClaimError !== undefined) throw new ContractError(diskClaimError);
  for (const changedPath of preValidation.changedPaths) {
    const buffer = preValidation.files.get(changedPath);
    if (buffer !== undefined && buffer.length === 0) {
      throw new ContractError(`staged 文件为空：${changedPath}`);
    }
  }

  let versionRef: ArtifactRef | undefined;
  if (changed.length > 0) {
    let committed;
    try {
      committed = workspace.commit({ commitKey });
    } catch (error) {
      if (error instanceof StagingError) {
        throw new ContractError(`版本提交校验失败：${error.message}`);
      }
      throw error;
    }
    for (const approved of approvedDeletions) {
      const firstApply = host.deletionApprovals.markApplied(approved.approvalId, committed.version);
      if (!firstApply) {
        ctx.decisions.push({
          kind: 'deletion.applied',
          detail: approved.path,
          outcome: 'already_applied',
        });
      }
    }
    versionRef = manifestArtifactRef(committed);
    ctx.decisions.push({
      kind: 'version.commit',
      detail: `${committed.version} fingerprint=${committed.fingerprint}`,
      outcome: committed.alreadyCommitted ? 'reused' : 'created',
    });
    ctx.outputRefs.push({
      kind: 'version',
      ref: committed.version,
      sha256: committed.fingerprint,
    });
  } else if (baseVersion !== undefined) {
    try {
      versionRef = versionArtifactRef(host, baseVersion);
    } catch {
      versionRef = undefined;
    }
  }

  const fixesState: FixesState = {
    fixes,
    ...(approvedPaths.length > 0 ? { deleted: [...approvedPaths].sort() } : {}),
  };
  const delta = assignAgentOutputs(host, node, {
    fixes: fixesState,
    ...(versionRef !== undefined ? { ref: versionRef } : {}),
  });
  delta.fixRounds = Number(state.fixRounds ?? 0) + 1;
  return delta;
}

export function parseCodeContract(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  ctx: NodeAttemptContext,
  text: string,
  workspace: AttemptWorkspace,
): Record<string, unknown> {
  void state;
  const commitKey = `${ctx.attemptKey}:commit`;
  const existingVersion = host.versions.findVersionByCommitKey(commitKey);
  const staged =
    existingVersion !== undefined
      ? existingVersion.manifest.files.map((file) => file.path)
      : workspace.listFiles();
  let codeResult: CodeResult;
  const fence = extractJsonFence(text);
  if (fence.ok) {
    const validation = validateCodeResult(fence.value);
    if (!validation.ok || validation.value === undefined) {
      throw new ContractError(`code_result 契约校验失败：${validation.errors.join('; ')}`);
    }
    for (const warning of validation.warnings) {
      ctx.decisions.push({ kind: 'contract.warning', detail: warning });
    }
    codeResult = validation.value;
  } else if (staged.length > 0 && (fence.error ?? '').includes('缺少')) {
    codeResult = codeResultFromManifestFiles(staged);
  } else {
    throw new ContractError(fence.error ?? 'code_result 解析失败');
  }
  const fileCheck = checkCodeResultAgainstFiles(codeResult, staged);
  if (fileCheck !== undefined) throw new ContractError(fileCheck);
  if (existingVersion !== undefined) {
    const ref: ArtifactRef = {
      kind: 'version',
      ref: existingVersion.versionName,
      sha256: existingVersion.fingerprint,
    };
    ctx.outputRefs.push({ kind: 'version', ref: ref.ref, sha256: existingVersion.fingerprint });
    ctx.decisions.push({
      kind: 'version.commit',
      detail: `${existingVersion.versionName} fingerprint=${existingVersion.fingerprint}`,
      outcome: 'reused',
    });
    return assignAgentOutputs(host, node, { ref, codeResult });
  }
  let validation: ReturnType<AttemptWorkspace['validation']>;
  try {
    validation = workspace.validation();
  } catch (error) {
    if (error instanceof StagingError) throw new ContractError(`staging 校验失败：${error.message}`);
    throw error;
  }
  for (const changedPath of validation.changedPaths) {
    const buffer = validation.files.get(changedPath);
    if (buffer !== undefined && buffer.length === 0) {
      throw new ContractError(`staged 文件为空：${changedPath}`);
    }
  }
  let committed;
  try {
    committed = workspace.commit({ commitKey });
  } catch (error) {
    if (error instanceof StagingError) {
      throw new ContractError(`版本提交校验失败：${error.message}`);
    }
    throw error;
  }
  const ref = manifestArtifactRef(committed);
  ctx.outputRefs.push({ kind: 'version', ref: committed.version, sha256: committed.fingerprint });
  ctx.decisions.push({
    kind: 'version.commit',
    detail: `${committed.version} fingerprint=${committed.fingerprint}`,
    outcome: committed.alreadyCommitted ? 'reused' : 'created',
  });
  const delta = assignAgentOutputs(host, node, { ref, codeResult });
  return delta;
}

/** Validates raw output against built-in contracts or spec-declared custom contracts. */
export function validateContractRaw(
  spec: WorkflowSpec,
  contract: string,
  raw: unknown,
  seen: Set<string> = new Set(),
): ContractValidationResult<unknown> {
  if ((BUILTIN_CONTRACT_IDS as readonly string[]).includes(contract)) {
    return validateBuiltinContract(contract, raw);
  }
  if (seen.has(contract)) {
    return { ok: false, errors: [`契约引用循环：${contract}`], warnings: [] };
  }
  seen.add(contract);
  const ref = spec.contracts?.[contract];
  if (ref === undefined) {
    return { ok: false, errors: [`未定义的契约 "${contract}"`], warnings: [] };
  }
  if (typeof ref === 'string') {
    return validateContractRaw(spec, ref, raw, seen);
  }
  return validateJsonSchemaValue(ref, raw);
}

export function assignCustomContractOutputs(
  host: NodeRuntimeHost,
  node: NodeSpec,
  value: unknown,
): Record<string, unknown> {
  const outputs = 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
  if (outputs.length === 0) return {};
  const delta: Record<string, unknown> = {};
  const coerce = (key: string, raw: unknown): unknown => {
    const type = stateTypeOf(host, key);
    return type === 'string' && typeof raw !== 'string' ? JSON.stringify(raw) : raw;
  };
  if (outputs.length === 1) {
    const key = outputs[0]!;
    delta[key] = coerce(key, value);
    return delta;
  }
  if (!isRecord(value)) {
    throw new ContractError(`节点 "${node.id}" 的自定义契约结果必须是对象才能映射到多个 outputs`);
  }
  for (const key of outputs) {
    if (!(key in value)) {
      throw new ContractError(`节点 "${node.id}" 的自定义契约结果缺少输出字段 "${key}"`);
    }
    delta[key] = coerce(key, value[key]);
  }
  return delta;
}

export async function parseAgentResult(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
  ctx: NodeAttemptContext,
  result: {
    readonly text: string;
    readonly toolEvents: readonly ToolEvent[];
  },
  workspace: AttemptWorkspace,
  baseVersion: string | undefined,
): Promise<Record<string, unknown>> {
  const contract = node.type === 'agent' ? node.contract : undefined;
  if (contract === 'review_result') {
    return parseReviewContract(host, node, state, ctx, result.toolEvents, result.text, baseVersion);
  }
  if (contract === 'fix_result') {
    return await parseFixContract(host, node, state, ctx, result.text, workspace, baseVersion);
  }
  if (contract === 'code_result') {
    return parseCodeContract(host, node, state, ctx, result.text, workspace);
  }
  if (contract !== undefined) {
    if (host.spec.contracts?.[contract] === undefined) {
      throw new ContractError(`节点 "${node.id}" 引用了未知契约 "${contract}"`);
    }
    const fence = extractJsonFence(result.text);
    if (!fence.ok) throw new ContractError(fence.error ?? `契约 ${contract} 解析失败`);
    const validation = validateContractRaw(host.spec, contract, fence.value);
    if (!validation.ok || validation.value === undefined) {
      throw new ContractError(`契约 ${contract} 校验失败：${validation.errors.join('; ')}`);
    }
    for (const warning of validation.warnings) {
      ctx.decisions.push({ kind: 'contract.warning', detail: warning });
    }
    const delta = assignCustomContractOutputs(host, node, validation.value);
    ctx.decisions.push({ kind: 'contract.result', detail: `contract=${contract}`, outcome: 'validated' });
    return delta;
  }
  // No contract: accept raw text or a JSON fence.
  const outputs = 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
  const first = outputs[0];
  const type = first !== undefined ? stateTypeOf(host, first) : undefined;
  if (first !== undefined && type === 'string') {
    return { [first]: result.text };
  }
  const fence = extractJsonFence(result.text);
  if (fence.ok) {
    return assignAgentOutputs(host, node, { raw: fence.value });
  }
  if (first !== undefined) {
    return assignAgentOutputs(host, node, { text: result.text });
  }
  return {};
}
