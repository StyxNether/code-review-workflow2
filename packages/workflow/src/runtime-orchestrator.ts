import {
  BudgetExhaustedError,
  CancelledError,
  NodeExecutionError,
} from './contracts.js';
import type { WorkflowEventType } from './event-types.js';
import {
  executePlan,
  type OrchestratorRoute,
  type PlanExecutionHost,
  type PlanExecutionResult,
} from './plans.js';
import {
  RoundsValidationError,
  resolveRoundSettings,
  type RoundsConfig,
  type RoundsMode,
} from './rounds.js';
import {
  createChildInterruptState,
  handleChildInterrupt,
  type ChildInterruptState,
} from './runtime-child.js';
import {
  assignAgentOutputs,
  isRecord,
  readVersionRef,
  stateTypeOf,
  type NodeAttemptContext,
  type NodeRuntimeHost,
} from './runtime-host.js';
import { resolveStateDeclarations, type NodeSpec, type WorkflowSpec } from './spec.js';
import type { SeededVersionSpec } from './staging.js';
import type { WorkflowState } from './state.js';

// ---------------------------------------------------------------------------
// Orchestrator plans, routing and round resolution
// ---------------------------------------------------------------------------

export function deriveChildSeedVersions(
  host: NodeRuntimeHost,
  node: NodeSpec,
  state: WorkflowState,
): SeededVersionSpec[] {
  const seeds: SeededVersionSpec[] = [];
  const addSeed = (name: string | undefined): void => {
    if (name === undefined || seeds.some((seed) => seed.targetName === name)) return;
    try {
      if (host.versions.readVersion(name) === undefined) return;
    } catch {
      // Corrupt/missing sources surface when the child actually reads them.
      return;
    }
    seeds.push({ sourceRunDir: host.runDir, sourceVersion: name, targetName: name });
  };
  addSeed('code_base');
  if (isRecord(state.code_ref) && typeof state.code_ref.ref === 'string') {
    addSeed(state.code_ref.ref);
  }
  for (const inputKey of 'inputs' in node && node.inputs !== undefined ? node.inputs : []) {
    addSeed(readVersionRef(state[inputKey]));
  }
  return seeds;
}

/** Derives plan-child input keys that are safe to inherit from the parent state. */
export function buildPlanChildInput(
  host: NodeRuntimeHost,
  state: WorkflowState,
  childSpec: WorkflowSpec,
): Record<string, unknown> {
  const declarations = resolveStateDeclarations(childSpec);
  const input: Record<string, unknown> = {};
  if (declarations.has('code_ref') && isRecord(state.code_ref)) {
    input.code_ref = state.code_ref;
  }
  if (declarations.has('input_kind') && typeof state.input_kind === 'string') {
    const hasBaseVersion =
      host.versions.latestVersion() !== undefined ||
      (isRecord(state.code_ref) && typeof state.code_ref.ref === 'string');
    if (state.input_kind !== 'requirement' || hasBaseVersion) {
      input.input_kind = state.input_kind;
    }
  }
  if (declarations.has('requirement')) {
    const explicit = childSpec.state?.requirement?.initial;
    if (
      (typeof explicit !== 'string' || explicit.trim().length === 0) &&
      typeof state.requirement === 'string' &&
      state.requirement.trim().length > 0
    ) {
      input.requirement = state.requirement;
    }
  }
  if (
    declarations.has('maxIterations') &&
    childSpec.state?.maxIterations === undefined &&
    typeof state.maxIterations === 'number'
  ) {
    input.maxIterations = state.maxIterations;
  }
  if (
    declarations.has('roundsMode') &&
    childSpec.state?.roundsMode === undefined &&
    typeof state.roundsMode === 'string'
  ) {
    input.roundsMode = state.roundsMode;
  }
  if (
    declarations.has('severeOnly') &&
    childSpec.state?.severeOnly === undefined &&
    typeof state.severeOnly === 'boolean'
  ) {
    input.severeOnly = state.severeOnly;
  }
  return input;
}

export function buildPlanHostForOrchestrator(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'orchestrator' }>,
  ctx: NodeAttemptContext,
  state: WorkflowState,
): PlanExecutionHost {
  const seedVersions = deriveChildSeedVersions(host, node, state);
  return {
    owner: host.owner,
    runId: host.runId,
    nodeId: node.id,
    runsRoot: host.runsRoot,
    parentSpec: host.spec,
    parentSpecHash: host.specHash,
    depth: host.depth,
    executionNo: ctx.executionNo,
    attemptNo: ctx.attemptNo,
    budget: host.budget,
    approvalPolicy: host.planApprovalPolicy,
    ...(host.autoApprovePlans !== undefined ? { autoApprovePlans: host.autoApprovePlans } : {}),
    interactionMode: host.interactionMode,
    approvals: host.approvals,
    approvalProvider: async (request) => {
      const provided = await host.approvalProvider({
        kind: 'plan',
        ...(request.approvalId !== undefined ? { approvalId: request.approvalId } : {}),
        runId: request.runId,
        nodeId: request.nodeId,
        prompt: request.prompt,
        payload: request,
      });
      return {
        decision: provided.decision,
        ...(provided.reason !== undefined ? { reason: provided.reason } : {}),
        ...(provided.actor !== undefined ? { actor: provided.actor } : {}),
      };
    },
    ...(node.config?.maxPlanSteps !== undefined ? { maxPlanSteps: node.config.maxPlanSteps } : {}),
    resolveTemplate: host.resolveTemplate,
    ...(host.knownTemplates !== undefined ? { knownTemplates: host.knownTemplates } : {}),
    emitEvent: (type, data) => {
      host.emitEvent(type as WorkflowEventType, data);
    },
    ...(seedVersions.length > 0 ? { seedVersions } : {}),
    childInput: buildPlanChildInput(host, state, host.spec),
    executeChildRun: async (request) =>
      host.executeChildRun({
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        kind: 'plan',
        spec: request.spec,
        input: buildPlanChildInput(host, state, request.spec),
        parentRunId: request.parentRunId,
        depth: request.depth,
        budget: request.budget,
        provenance: request.provenance,
        ...(request.resume !== undefined ? { resume: request.resume } : {}),
        ...(request.seedVersions !== undefined && request.seedVersions.length > 0
          ? { seedVersions: request.seedVersions }
          : seedVersions.length > 0
            ? { seedVersions }
            : {}),
        signal: host.signal,
      }),
  };
}

export async function executePlanForOrchestrator(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'orchestrator' }>,
  ctx: NodeAttemptContext,
  state: WorkflowState,
  planInput: unknown,
): Promise<PlanExecutionResult> {
  const planHost = buildPlanHostForOrchestrator(host, node, ctx, state);
  let planResult = await executePlan(planHost, planInput);
  let interruptState: ChildInterruptState | undefined;
  while (
    planResult.childResult !== undefined &&
    planResult.childResult.status !== 'completed'
  ) {
    const child = planResult.childResult;
    if (child.status === 'interrupted') {
      interruptState ??= createChildInterruptState(host, node.id, ctx, 'plan', child.runId);
      const decision = await handleChildInterrupt(
        host,
        node.id,
        ctx,
        'plan',
        child,
        `计划子 run ${child.runId} 等待人工审批`,
        interruptState,
      );
      planResult = await executePlan(planHost, planInput, { childResume: decision });
      continue;
    }
    if (child.status === 'budget_exhausted') {
      const budgetError = new BudgetExhaustedError(
        `计划子 run ${child.runId} 预算耗尽：${child.error?.message ?? ''}`,
      );
      host.onBudgetExhausted(budgetError);
      throw budgetError;
    }
    if (child.status === 'cancelled') {
      throw new CancelledError(`计划子 run ${child.runId} 已取消`);
    }
    throw new NodeExecutionError(
      'fatal',
      child.error?.code ?? 'plan_child_failed',
      child.error?.message ?? `计划子 run ${child.runId} 失败（${child.status}）`,
    );
  }
  ctx.decisions.push({
    kind: 'plan',
    detail: `kind=${planResult.planKind} planRecordId=${planResult.planRecordId}${
      planResult.specHash !== undefined ? ` specHash=${planResult.specHash}` : ''
    }`,
    outcome: planResult.status,
    ...(planResult.reason !== undefined ? { reason: planResult.reason } : {}),
  });
  if (planResult.mermaid !== undefined) {
    ctx.decisions.push({ kind: 'plan.mermaid', detail: planResult.mermaid });
  }
  return planResult;
}

export function planOutputValues(planResult: PlanExecutionResult): Record<string, unknown> {
  return {
    kind: planResult.planKind,
    status: planResult.status,
    planRecordId: planResult.planRecordId,
    ...(planResult.specHash !== undefined ? { specHash: planResult.specHash } : {}),
    ...(planResult.childRunId !== undefined ? { childRunId: planResult.childRunId } : {}),
    ...(planResult.reply !== undefined ? { reply: planResult.reply } : {}),
    ...(planResult.reason !== undefined ? { reason: planResult.reason } : {}),
    ...(planResult.childResult !== undefined ? { childState: planResult.childResult.state } : {}),
  };
}

export function applyPlanChildUsage(delta: Record<string, unknown>, planResult: PlanExecutionResult): void {
  if (planResult.childResult === undefined) return;
  const childUsage = planResult.childResult.state.usage;
  if (isRecord(childUsage) && typeof childUsage.calls === 'number') {
    delta.usage = childUsage;
  }
}

const ORCHESTRATOR_AUX_OUTPUTS = new Set(['round_resolution', 'input_kind']);

export function orchestratorRouteDelta(
  host: NodeRuntimeHost,
  node: NodeSpec,
  outputRoute: Record<string, unknown>,
  extraDelta: Record<string, unknown>,
): Record<string, unknown> {
  const outputs = 'outputs' in node && node.outputs !== undefined ? node.outputs : [];
  const declarations = resolveStateDeclarations(host.spec);
  const delta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extraDelta)) {
    if (!declarations.has(key)) continue;
    if ((key === 'round_resolution' || key === 'input_kind') && !outputs.includes(key)) continue;
    delta[key] = value;
  }
  const primary =
    outputs.find((output) => output === 'orchestrator_route') ??
    outputs.find((output) => !ORCHESTRATOR_AUX_OUTPUTS.has(output));
  if (primary !== undefined) {
    const type = stateTypeOf(host, primary);
    if (type === 'string') {
      delta[primary] = typeof outputRoute.reply === 'string' ? outputRoute.reply : JSON.stringify(outputRoute);
    } else {
      delta[primary] = outputRoute;
    }
  }
  return delta;
}

export interface OrchestratorRoundDecision {
  readonly kind: string;
  readonly detail: string;
  readonly outcome?: string;
  readonly reason?: string;
}

export function resolveOrchestratorRounds(
  state: WorkflowState,
  intent: OrchestratorRoute['intent'],
  messageRound?: number,
  messageRoundsMode?: RoundsMode,
): { readonly delta: Record<string, unknown>; readonly decision?: OrchestratorRoundDecision } {
  if (!isRecord(state.round_context)) return { delta: {} };
  const context = state.round_context;
  const readNumber = (key: string): number | undefined =>
    typeof context[key] === 'number' ? (context[key] as number) : undefined;
  const readMode = (key: string): RoundsMode | undefined =>
    context[key] === 'up-to' || context[key] === 'exact' ? (context[key] as RoundsMode) : undefined;
  const configRaw = context.config;
  try {
    const resolution = resolveRoundSettings({
      ...(readNumber('cliRound') !== undefined ? { cliRound: readNumber('cliRound')! } : {}),
      ...(readMode('cliRoundsMode') !== undefined
        ? { cliRoundsMode: readMode('cliRoundsMode')! }
        : {}),
      ...(messageRound !== undefined ? { messageRound } : {}),
      ...(messageRoundsMode !== undefined ? { messageRoundsMode } : {}),
      ...(readNumber('sessionRound') !== undefined
        ? { sessionRound: readNumber('sessionRound')! }
        : {}),
      ...(readMode('sessionRoundsMode') !== undefined
        ? { sessionRoundsMode: readMode('sessionRoundsMode')! }
        : {}),
      ...(configRaw !== undefined && configRaw !== null
        ? { config: configRaw as unknown as RoundsConfig }
        : {}),
      intent,
    });
    const serialized = JSON.parse(JSON.stringify(resolution)) as Record<string, unknown>;
    return {
      delta: {
        maxIterations: resolution.rounds,
        roundsMode: resolution.roundsMode,
        round_resolution: serialized,
      },
      decision: {
        kind: 'orchestrator.rounds',
        detail: `rounds=${resolution.rounds} source=${resolution.roundsSource} mode=${resolution.roundsMode} modeSource=${resolution.roundsModeSource}`,
        outcome: 'resolved',
        ...(resolution.notes.length > 0 ? { reason: resolution.notes.join('; ') } : {}),
      },
    };
  } catch (error) {
    if (error instanceof RoundsValidationError) {
      throw new NodeExecutionError('fatal', 'rounds_invalid', error.message);
    }
    throw error;
  }
}

export function degradeOrchestratorOutput(
  host: NodeRuntimeHost,
  node: Extract<NodeSpec, { type: 'orchestrator' }>,
  ctx: NodeAttemptContext,
  state: WorkflowState,
  mode: 'route' | 'plan',
  reason: string,
): { readonly delta: Record<string, unknown> } {
  const reply = `编排器输出非法，已降级为直接回复（第 ${ctx.attemptNo} 次尝试）：${reason}`;
  ctx.decisions.push({
    kind: 'orchestrator.degraded',
    detail: `attempts=${ctx.attemptNo} mode=${mode}`,
    outcome: 'ask',
    reason,
  });
  if (mode === 'route') {
    const resolution = resolveOrchestratorRounds(state, 'ask', undefined, undefined);
    if (resolution.decision !== undefined) ctx.decisions.push(resolution.decision);
    const degradedRoute: Record<string, unknown> = {
      intent: 'ask',
      reply,
      degraded: true,
      degradation_reason: reason,
      attempts: ctx.attemptNo,
    };
    return { delta: orchestratorRouteDelta(host, node, degradedRoute, resolution.delta) };
  }
  const outputValue: Record<string, unknown> = {
    kind: 'ask',
    status: 'executed',
    reply,
    degraded: true,
    reason,
    attempts: ctx.attemptNo,
  };
  return { delta: assignAgentOutputs(host, node, { raw: outputValue, text: reply }) };
}
