import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  createConfigService,
  createModel as createH1Model,
  createTaskRuntime as createH1TaskRuntime,
  createWorkspace,
  probe as probeH1Model,
  type ApprovalHandler as H1ApprovalHandler,
  type ChatMessage as H1ChatMessage,
  type ChatModelPort as H1ChatModelPort,
  type ChatStreamEvent as H1ChatStreamEvent,
  type ConfigService as H1ConfigService,
  type CoreEvent as H1CoreEvent,
  type Message as H1RuntimeMessage,
  type PermissionDecision as H1PermissionDecision,
  type PermissionEngine as H1PermissionEngine,
  type PermissionRequest as H1PermissionRequest,
  type ResolveApprovalInput as H1ResolveApprovalInput,
  type ResolvedModel as H1ResolvedModel,
  type TaskResult as H1TaskResult,
  type TaskRunInput as H1TaskRunInput,
  type TaskRuntimeOptions as H1TaskRuntimeOptions,
  type ToolContext as H1ToolContext,
  type ToolDef as H1ToolDef,
} from '@cra2/core';
import type { Approval as H1Approval } from '@cra2/protocol';
import { checkPortPermission, createPortContextBuilder } from './port-context.js';
import {
  CoreUnavailableError,
  normalizeCallUsage,
  type ChatMessage,
  type ChatModelPort,
  type ChatModelResponse,
  type ChatStreamEvent,
  type CoreOptions,
  type CoreRuntimePort,
  type PermissionCheckRequest,
  type PermissionCheckResult,
  type PermissionEngine,
  type PermissionMode,
  type PermissionRule,
  type TaskResult,
  type TaskRunInput,
  type TaskRuntime,
  type TaskRuntimeOptions,
  type ToolDefinition,
  type ToolEvent,
  type ToolResult,
} from './core-port.js';

/**
 * Real-core adapter (Design §9.1): assembles the CoreRuntimePort over the
 * vendored H1 M5 building blocks without opening H1's own SQLite schema (H2
 * keeps `db.sqlite` as the single authority). H1's TaskRuntime is wrapped so
 * H2 JSON-schema tools, permission checks and approval callbacks plug into the
 * H1 agent loop while H2's canonical context/fingerprint semantics are kept.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function withDescription(schema: z.ZodTypeAny, description: string | undefined): z.ZodTypeAny {
  return description !== undefined && description.length > 0 ? schema.describe(description) : schema;
}

/**
 * Converts a JSON Schema tool parameter definition into a permissive Zod
 * schema: property types/descriptions are preserved for the LLM, while
 * required-field enforcement stays with H2's tool handler (which validates the
 * exact Zod contract). Unknown JSON Schema keywords degrade to `z.unknown()`.
 */
export function jsonSchemaToZod(schema: unknown, depth = 0): z.ZodTypeAny {
  if (depth > 12 || !isRecord(schema)) return z.unknown();
  const description = typeof schema.description === 'string' ? schema.description : undefined;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const values = schema.enum;
    if (values.every((value): value is string => typeof value === 'string')) {
      return withDescription(z.enum(values as [string, ...string[]]), description);
    }
    const literals = values.map((value) => z.literal(value as string | number | boolean | null));
    if (literals.length === 1) return withDescription(literals[0]!, description);
    return withDescription(
      z.union(literals as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]),
      description,
    );
  }
  if ('const' in schema) {
    const constant = schema.const;
    if (
      typeof constant === 'string' ||
      typeof constant === 'number' ||
      typeof constant === 'boolean' ||
      constant === null
    ) {
      return withDescription(z.literal(constant), description);
    }
  }
  const rawType = schema.type;
  const types = Array.isArray(rawType)
    ? rawType.filter((item): item is string => typeof item === 'string')
    : typeof rawType === 'string'
      ? [rawType]
      : [];
  if (types.length > 1) {
    const branches = types.map((type) => jsonSchemaToZod({ ...schema, type }, depth + 1));
    return withDescription(
      z.union(branches as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]),
      description,
    );
  }
  const type = types[0];
  if (type === 'string') {
    let value = z.string();
    if (typeof schema.minLength === 'number') value = value.min(schema.minLength);
    if (typeof schema.maxLength === 'number') value = value.max(schema.maxLength);
    if (typeof schema.pattern === 'string') {
      try {
        value = value.regex(new RegExp(schema.pattern));
      } catch {
        // invalid upstream pattern degrades to an unconstrained string
      }
    }
    return withDescription(value, description);
  }
  if (type === 'number' || type === 'integer') {
    let value = type === 'integer' ? z.number().int() : z.number();
    if (typeof schema.minimum === 'number') value = value.min(schema.minimum);
    if (typeof schema.maximum === 'number') value = value.max(schema.maximum);
    if (typeof schema.exclusiveMinimum === 'number') value = value.gt(schema.exclusiveMinimum);
    if (typeof schema.exclusiveMaximum === 'number') value = value.lt(schema.exclusiveMaximum);
    return withDescription(value, description);
  }
  if (type === 'boolean') return withDescription(z.boolean(), description);
  if (type === 'null') return withDescription(z.null(), description);
  if (type === 'array') {
    const itemSchema = schema.items !== undefined ? jsonSchemaToZod(schema.items, depth + 1) : z.unknown();
    let value = z.array(itemSchema);
    if (typeof schema.minItems === 'number') value = value.min(schema.minItems);
    if (typeof schema.maxItems === 'number') value = value.max(schema.maxItems);
    return withDescription(value, description);
  }
  if (type === 'object' || isRecord(schema.properties)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((item): item is string => typeof item === 'string')
        : [],
    );
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, value] of Object.entries(properties)) {
      const propertySchema = jsonSchemaToZod(value, depth + 1);
      shape[key] = required.has(key) ? propertySchema : propertySchema.optional();
    }
    const objectSchema =
      schema.additionalProperties === false ? z.strictObject(shape) : z.object(shape).passthrough();
    return withDescription(objectSchema, description);
  }
  return withDescription(z.unknown(), description);
}

function resolveH1Model(
  config: H1ConfigService,
  request: {
    readonly modelRef?: string;
    readonly model?: string;
    readonly provider?: string | null;
    readonly thinking?: string;
  },
): H1ResolvedModel {
  const thinking = request.thinking?.trim();
  const modelRef = request.modelRef?.trim();
  const model = request.model?.trim();
  const provider = request.provider?.trim();
  const base = thinking !== undefined && thinking.length > 0 ? { thinking } : {};
  const providerPart = provider !== undefined && provider.length > 0 ? { provider } : {};
  let resolved: H1ResolvedModel | null = null;
  try {
    if (modelRef !== undefined && modelRef.length > 0 && modelRef !== 'default') {
      if (modelRef.includes('/')) {
        try {
          resolved = config.resolveModel({ ...base, modelRef });
        } catch {
          resolved = config.resolveModel({ ...base, ...providerPart, model: modelRef });
        }
      } else {
        resolved = config.resolveModel({ ...base, ...providerPart, model: modelRef });
      }
    } else if (model !== undefined && model.length > 0 && model !== 'default') {
      resolved = config.resolveModel({ ...base, ...providerPart, model });
    } else {
      resolved = config.resolveModel(base);
    }
  } catch (error) {
    throw new CoreUnavailableError(
      `模型配置错误：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (resolved === null) {
    throw new CoreUnavailableError(
      '未配置可用模型或 API key：请在 models.json 配置供应商/模型/密钥，或设置 CRW2_<PROVIDER>_API_KEY 环境变量',
    );
  }
  return resolved;
}

function h2ToH1ChatMessage(message: ChatMessage): H1ChatMessage {
  return {
    role: message.role,
    content: message.content,
    ...(message.toolCalls !== undefined && message.toolCalls.length > 0
      ? {
          toolCalls: message.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          })),
        }
      : {}),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    ...(message.name !== undefined ? { name: message.name } : {}),
  };
}

function normalizeH1Response(response: Awaited<ReturnType<H1ChatModelPort['invoke']>>): ChatModelResponse {
  return {
    content: response.content,
    ...(response.reasoning !== undefined ? { reasoning: response.reasoning } : {}),
    ...(response.finishReason !== undefined ? { finishReason: response.finishReason } : {}),
    ...(response.toolCalls !== undefined && response.toolCalls.length > 0
      ? {
          toolCalls: response.toolCalls.map((call) => ({
            id: call.id !== undefined && call.id !== '' ? call.id : `call-${randomUUID()}`,
            name: call.name,
            arguments: call.arguments,
          })),
        }
      : {}),
    ...(response.usage !== undefined ? { usage: normalizeCallUsage(response.usage) } : {}),
  };
}

function wrapH1Model(model: H1ChatModelPort): ChatModelPort {
  return {
    modelRef: model.modelRef,
    model: model.model,
    async invoke(messages, options) {
      const response = await model.invoke(messages.map(h2ToH1ChatMessage), options);
      return normalizeH1Response(response);
    },
    async *stream(messages, options): AsyncIterable<ChatStreamEvent> {
      const iterable: AsyncIterable<H1ChatStreamEvent> = model.stream(
        messages.map(h2ToH1ChatMessage),
        options,
      );
      for await (const event of iterable) {
        if (event.type === 'done') {
          yield { type: 'done', response: normalizeH1Response(event.response) };
        } else {
          yield { type: event.type, delta: event.delta };
        }
      }
    },
  };
}

function h2ToH1RuntimeMessage(message: ChatMessage): H1RuntimeMessage {
  return {
    role: message.role,
    content: message.content,
    ...(message.toolCalls !== undefined && message.toolCalls.length > 0
      ? {
          toolCalls: message.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            args: parseJsonObject(call.arguments),
          })),
        }
      : {}),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    ...(message.name !== undefined ? { name: message.name } : {}),
  };
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function h1ToH2RuntimeMessage(message: H1RuntimeMessage): ChatMessage {
  return {
    role: message.role,
    content: message.content,
    ...(message.toolCalls !== undefined && message.toolCalls.length > 0
      ? {
          toolCalls: message.toolCalls.map((call) => ({
            id: call.id !== undefined && call.id !== '' ? call.id : `call-${randomUUID()}`,
            name: call.name,
            arguments: JSON.stringify(call.args ?? {}),
          })),
        }
      : {}),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
  };
}

/**
 * Permission engine implementing both H2 `check` and the H1 PermissionEngine
 * lifecycle in memory: H2 owns approval persistence and decisions, so H1's
 * approval store is intentionally bypassed while H1's tool executor still
 * calls the same callbacks. The configured mode/allow/deny/rules are always
 * honored (H1 passes `mode: 'auto'` by default, which must not bypass ask).
 */
class BridgePermissionEngine implements PermissionEngine, H1PermissionEngine {
  private readonly approvals = new Map<string, H1Approval>();
  private resolutionListener:
    | ((approvalId: string, resolution: {
        readonly reason?: string;
        readonly decidedBy: 'user' | 'timeout' | 'cancel';
      }) => void)
    | undefined;

  constructor(
    private readonly policy: {
      readonly mode: PermissionMode;
      readonly allow?: readonly string[];
      readonly deny?: readonly string[];
      readonly rules?: readonly PermissionRule[];
    },
    private readonly approvalTimeoutMs = 600_000,
  ) {}

  setResolutionListener(
    listener:
      | ((approvalId: string, resolution: {
          readonly reason?: string;
          readonly decidedBy: 'user' | 'timeout' | 'cancel';
        }) => void)
      | undefined,
  ): void {
    this.resolutionListener = listener;
  }

  check(request: PermissionCheckRequest): PermissionCheckResult {
    return checkPortPermission(this.policy, request);
  }

  evaluate(request: H1PermissionRequest): H1PermissionDecision {
    const kind = request.kind;
    const sideEffect =
      kind === 'mutate' ? 'staging' : kind === 'execute' ? 'external' : 'none';
    const result = this.check({
      tool: request.tool,
      args: isRecord(request.args) ? request.args : {},
      ...(kind !== undefined ? { kind } : {}),
      sideEffect,
    });
    const risk: H1PermissionDecision['risk'] =
      result === 'deny'
        ? { level: 'high', reasons: ['策略拒绝'] }
        : result === 'allow'
          ? { level: 'low', reasons: ['策略允许'] }
          : kind === 'execute'
            ? { level: 'high', reasons: ['命令执行可能产生外部副作用'] }
            : kind === 'mutate'
              ? { level: 'medium', reasons: ['写入操作'] }
              : { level: 'medium', reasons: ['需要审批'] };
    return {
      effect: result,
      risk,
      ...(result === 'deny' ? { reason: '策略拒绝' } : {}),
      ...(result === 'ask'
        ? {
            reason:
              kind === 'execute'
                ? '命令执行可能产生外部副作用'
                : kind === 'mutate'
                  ? '写入操作需要审批'
                  : '需要审批',
          }
        : {}),
    };
  }

  requestApproval(request: H1PermissionRequest, decision: H1PermissionDecision): H1Approval {
    const approval: H1Approval = {
      id: randomUUID(),
      sessionId: request.sessionId,
      runId: request.runId ?? 'run_unknown',
      toolCallId: request.toolCallId ?? randomUUID(),
      tool: request.tool,
      args: request.args ?? {},
      ...(request.purpose !== undefined ? { purpose: request.purpose } : {}),
      risk: {
        level: decision.risk.level === 'forbidden' ? 'high' : decision.risk.level,
        reasons: decision.risk.reasons.length > 0 ? [...decision.risk.reasons] : ['需要审批'],
      },
      status: 'pending',
      createdAt: new Date().toISOString(),
      timeoutMs: this.approvalTimeoutMs,
    };
    this.approvals.set(approval.id, approval);
    return approval;
  }

  resolveApproval(
    id: string,
    input: H1ResolveApprovalInput,
    decidedBy: 'user' | 'timeout' | 'cancel' = 'user',
  ): H1Approval {
    const existing = this.approvals.get(id);
    if (existing === undefined) {
      throw new Error(`审批不存在：${id}`);
    }
    const updated: H1Approval = {
      ...existing,
      status: input.allow ? 'approved' : 'denied',
      decision: {
        allow: input.allow,
        scope: input.scope,
        decidedBy,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
      resolvedAt: new Date().toISOString(),
    };
    this.approvals.set(id, updated);
    this.resolutionListener?.(id, {
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      decidedBy,
    });
    return updated;
  }

  cancelPendingApprovals(_filter: { readonly sessionId?: string; readonly runId?: string }): H1Approval[] {
    const cancelled: H1Approval[] = [];
    for (const [id, approval] of this.approvals) {
      if (approval.status === 'pending') {
        const next: H1Approval = { ...approval, status: 'cancelled', resolvedAt: new Date().toISOString() };
        this.approvals.set(id, next);
        cancelled.push(next);
      }
    }
    return cancelled;
  }

  expirePendingApprovals(_now?: Date): H1Approval[] {
    return [];
  }

  addSessionRule(
    _sessionId: string,
    _rule: Parameters<H1PermissionEngine['addSessionRule']>[1],
  ): void {}

  getSessionRules(sessionId: string): ReturnType<H1PermissionEngine['getSessionRules']> {
    void sessionId;
    return [];
  }

  clearSessionRules(_sessionId?: string): void {}

  setMode(
    sessionId: string,
    from: Parameters<H1PermissionEngine['setMode']>[1],
    to: Parameters<H1PermissionEngine['setMode']>[2],
    changedBy: string,
  ): void {
    void sessionId;
    void from;
    void to;
    void changedBy;
  }

  getAuditLog(): ReturnType<H1PermissionEngine['getAuditLog']> {
    return [];
  }

  getPolicy(): { readonly mode: PermissionMode } {
    return { mode: this.policy.mode };
  }
}

function toH1PermissionEngine(engine: PermissionEngine): H1PermissionEngine {
  if (engine instanceof BridgePermissionEngine) return engine;
  const policy: { readonly mode: PermissionMode } = { mode: 'ask' };
  return {
    evaluate(request) {
      const kind = request.kind;
      const sideEffect = kind === 'mutate' ? 'staging' : kind === 'execute' ? 'external' : 'none';
      const effect = engine.check({
        tool: request.tool,
        args: isRecord(request.args) ? request.args : {},
        ...(kind !== undefined ? { kind } : {}),
        sideEffect,
      });
      const risk: H1PermissionDecision['risk'] = {
        level: effect === 'allow' ? 'low' : effect === 'ask' ? 'medium' : 'high',
        reasons: [effect === 'allow' ? '策略允许' : effect === 'ask' ? '需要审批' : '策略拒绝'],
      };
      return {
        effect,
        risk,
        ...(effect === 'deny' ? { reason: '策略拒绝' } : {}),
        ...(effect === 'ask' ? { reason: '需要审批' } : {}),
      };
    },
    requestApproval(request, decision) {
      const bridge = new BridgePermissionEngine(policy);
      return bridge.requestApproval(request, decision);
    },
    resolveApproval(id, input, decidedBy = 'user') {
      return {
        id,
        sessionId: 'runtime',
        runId: 'runtime',
        toolCallId: id,
        tool: 'tool',
        args: {},
        risk: { level: 'low', reasons: ['策略允许'] },
        status: input.allow ? 'approved' : 'denied',
        decision: {
          allow: input.allow,
          scope: input.scope,
          decidedBy,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
        createdAt: new Date().toISOString(),
        timeoutMs: 600_000,
      };
    },
    cancelPendingApprovals: () => [],
    expirePendingApprovals: () => [],
    addSessionRule: () => undefined,
    getSessionRules: () => [],
    clearSessionRules: () => undefined,
    setMode: () => undefined,
    getAuditLog: () => [],
  };
}

function isControlError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  const category = (error as { category?: unknown }).category;
  return (
    name === 'CrashSignalError' ||
    category === 'budget' ||
    category === 'cancelled' ||
    category === 'fatal'
  );
}

type H1ToolResult = Awaited<ReturnType<H1ToolDef<Record<string, unknown>>['handler']>>;

function toH1Tool(
  tool: ToolDefinition,
  signal: AbortSignal,
  recordToolResult: (callId: string, result: ToolResult) => void,
  captureControlError: (error: unknown) => void,
): H1ToolDef<Record<string, unknown>> {
  const parameters = jsonSchemaToZod(tool.parameters) as unknown as z.ZodType<Record<string, unknown>>;
  return {
    name: tool.name,
    description: tool.description,
    parameters,
    kind: tool.kind ?? 'read',
    handler: async (args, ctx: H1ToolContext): Promise<H1ToolResult> => {
      if (tool.execute === undefined) {
        return { ok: false, content: `错误：工具 "${tool.name}" 未提供执行器` };
      }
      const callId = ctx.toolCallId ?? `${tool.name}-call`;
      const effectiveSignal =
        ctx.signal !== undefined && ctx.signal !== signal
          ? AbortSignal.any([signal, ctx.signal])
          : signal;
      try {
        const result = await tool.execute(args as Record<string, unknown>, {
          callId,
          signal: effectiveSignal,
        });
        recordToolResult(callId, result);
        return result as unknown as H1ToolResult;
      } catch (error) {
        if (isControlError(error)) {
          captureControlError(error);
          const abort = new Error('control error');
          abort.name = 'AbortError';
          throw abort;
        }
        throw error;
      }
    },
  };
}

function bridgeApprovalHandler(
  h2Handler: TaskRunInput['approvals'],
  recordResponse: (toolCallId: string, response: Awaited<ReturnType<TaskRunInput['approvals']>>) => void,
  toolDescriptions: ReadonlyMap<string, string>,
  pendingControllers: Map<string, AbortController>,
): H1ApprovalHandler {
  return async (context) => {
    const request = context.request;
    const toolCallId = request.toolCallId ?? context.approval.toolCallId;
    const purpose = request.purpose ?? toolDescriptions.get(request.tool);
    const controller = new AbortController();
    pendingControllers.set(context.approval.id, controller);
    const contextSignal = context.signal;
    const onContextAbort = (): void => {
      controller.abort(contextSignal?.reason);
    };
    if (contextSignal?.aborted === true) controller.abort(contextSignal.reason);
    else contextSignal?.addEventListener('abort', onContextAbort, { once: true });
    try {
      const response = await h2Handler({
        toolCallId,
        tool: request.tool,
        args: isRecord(request.args) ? request.args : {},
        ...(request.kind !== undefined ? { kind: request.kind } : {}),
        ...(purpose !== undefined ? { purpose } : {}),
        risk: {
          level: context.decision.risk.level === 'forbidden' ? 'high' : context.decision.risk.level,
          reasons: [...context.decision.risk.reasons],
        },
        signal: controller.signal,
      });
      recordResponse(toolCallId, response);
      return {
        allow: response.allow,
        scope: 'once',
        ...(response.reason !== undefined ? { reason: response.reason } : {}),
      };
    } finally {
      contextSignal?.removeEventListener('abort', onContextAbort);
      pendingControllers.delete(context.approval.id);
    }
  };
}

function convertTaskResult(
  result: H1TaskResult,
  approvalResponses: ReadonlyMap<string, Awaited<ReturnType<TaskRunInput['approvals']>>>,
  toolResults: ReadonlyMap<string, ToolResult>,
  inputMessageCount: number,
  signal: AbortSignal,
): TaskResult {
  const toolEvents: ToolEvent[] = result.toolEvents.map((event) => {
    const approval = approvalResponses.get(event.toolCallId);
    const cached = toolResults.get(event.toolCallId);
    const content = cached?.content ?? event.contentPreview ?? '';
    let status: ToolEvent['status'];
    if (event.ok) {
      status = 'ok';
    } else if (approval !== undefined && !approval.allow) {
      status = 'denied';
    } else if (/权限拒绝|未获批准|需要审批|审批被拒绝/.test(content)) {
      status = 'denied';
    } else if (signal.aborted) {
      status = 'cancelled';
    } else {
      status = 'error';
    }
    const eventResult: ToolResult = cached ?? { ok: event.ok, content };
    return {
      callId: event.toolCallId,
      name: event.tool,
      args: isRecord(event.args) ? event.args : {},
      status,
      durationMs: event.durationMs,
      result: eventResult,
      ...(status === 'ok'
        ? {}
        : { error: { code: status, message: content.length > 0 ? content : '工具调用失败' } }),
      ...(approval !== undefined ? { approval } : {}),
    };
  });
  const error =
    result.error !== undefined
      ? {
          code: result.error.code === 'budget_exceeded' ? 'budget_exhausted' : result.error.code,
          message: result.error.message,
          ...(result.error.retryable !== undefined ? { retryable: result.error.retryable } : {}),
        }
      : undefined;
  const finishReason: TaskResult['finishReason'] =
    result.finishReason === 'cancelled' && result.error?.code === 'timeout'
      ? 'error'
      : result.finishReason;
  const emittedMessages =
    result.messages.length >= inputMessageCount
      ? result.messages.slice(inputMessageCount)
      : result.messages;
  return {
    text: result.text,
    messages: emittedMessages.map(h1ToH2RuntimeMessage),
    usage: result.usage,
    toolEvents,
    finishReason,
    ...(error !== undefined ? { error } : {}),
  };
}

/**
 * Assembles the CoreRuntimePort over `@cra2/core` (H1 M5+). Config service
 * reads shared `<appHome>/models.json` and CRW2_* env; storage stays H2-owned.
 */
export function createRealCoreRuntimePort(options: CoreOptions): CoreRuntimePort {
  const config = createConfigService({
    appHome: options.appHome,
    envPrefix: options.envPrefix ?? 'CRW2',
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });
  const context = createPortContextBuilder();
  const appHome = path.resolve(options.appHome);
  const modelOptions = options.fetch !== undefined ? { fetch: options.fetch } : {};

  const llm: CoreRuntimePort['llm'] = {
    createModel(input) {
      const resolved = resolveH1Model(config, input);
      return wrapH1Model(createH1Model(resolved, modelOptions));
    },
    async probe(input) {
      const resolved = resolveH1Model(config, input);
      const result = await probeH1Model(resolved, modelOptions);
      return {
        ok: result.status === 'ok',
        status: result.status,
        message: result.detail.length > 0 ? result.detail : result.status === 'ok' ? '模型连通性正常' : result.status,
        model: result.model,
        modelRef: result.modelRef,
      };
    },
  };

  const permission = {
    create(policyOptions: {
      readonly mode: PermissionMode;
      readonly allow?: readonly string[];
      readonly deny?: readonly string[];
      readonly rules?: readonly PermissionRule[];
    }): PermissionEngine {
      return new BridgePermissionEngine(
        policyOptions,
        options.approvalTimeoutMs ?? 600_000,
      );
    },
  };

  const port: CoreRuntimePort = {
    apiVersion: 1,
    appHome,
    config,
    llm,
    tools: {
      registry: {
        get: () => undefined,
        list: () => [],
        register: () => undefined,
      },
      workspaceFactory: (root: string) => ({
        root,
        resolve: (relativePath: string) => path.resolve(root, relativePath),
      }),
      executor: {
        execute: async (definition, args, toolContext) => {
          if (definition.execute === undefined) {
            return { ok: false, content: `错误：工具 "${definition.name}" 未提供执行器` };
          }
          return definition.execute(args, toolContext);
        },
      },
    },
    permission,
    memory: {},
    storage: {},
    context,
    createTaskRuntime(taskOptions: TaskRuntimeOptions): TaskRuntime {
      const h1Permission = toH1PermissionEngine(taskOptions.permission);
      return {
        async runTask(input: TaskRunInput): Promise<TaskResult> {
          const tools = input.tools.length > 0 ? input.tools : taskOptions.tools ?? [];
          let capturedControlError: unknown;
          const approvalResponses = new Map<
            string,
            Awaited<ReturnType<TaskRunInput['approvals']>>
          >();
          const pendingApprovalControllers = new Map<string, AbortController>();
          if (h1Permission instanceof BridgePermissionEngine) {
            h1Permission.setResolutionListener((approvalId, resolution) => {
              const pending = pendingApprovalControllers.get(approvalId);
              if (pending !== undefined) {
                pendingApprovalControllers.delete(approvalId);
                pending.abort({
                  decision: 'deny',
                  reason: resolution.reason ?? 'approval_timeout',
                  actor: 'system',
                  decidedBy: resolution.decidedBy,
                });
              }
            });
          }
          const toolResults = new Map<string, ToolResult>();
          const toolDescriptions = new Map(tools.map((tool) => [tool.name, tool.description] as const));
          const controller = new AbortController();
          const onParentAbort = (): void => controller.abort(input.signal.reason);
          if (input.signal.aborted) controller.abort(input.signal.reason);
          else input.signal.addEventListener('abort', onParentAbort, { once: true });
          const h1Tools = tools.map((tool) =>
            toH1Tool(
              tool,
              controller.signal,
              (callId, result) => toolResults.set(callId, result),
              (error) => {
                capturedControlError = error;
                controller.abort(error);
              },
            ),
          );
          let h1Workspace;
          try {
            h1Workspace = createWorkspace({ root: os.tmpdir(), dataDir: appHome, appHome });
          } catch {
            try {
              h1Workspace = createWorkspace({ root: appHome, dataDir: appHome });
            } catch {
              h1Workspace = createWorkspace({ root: os.tmpdir() });
            }
          }
          const h1RuntimeOptions: H1TaskRuntimeOptions = {
            llm: taskOptions.llm as unknown as H1ChatModelPort,
            tools: h1Tools,
            permission: h1Permission,
            workspace: h1Workspace,
            dataDir: appHome,
          };
          const runtime = createH1TaskRuntime(h1RuntimeOptions);
          const inputMessageCount =
            input.history.length + (typeof input.task === 'string' ? 1 : input.task.length);
          // Forward live-only streaming/tool events to the H2 workflow layer.
          // H1 durable events (usage.updated etc.) are ignored here because H2
          // owns persistence and WorkLog accounting.
          const toolNames = new Map<string, string>();
          const forwardCoreEvent = (event: H1CoreEvent): void => {
            const sink = input.eventSink ?? taskOptions.eventSink;
            if (sink === undefined) return;
            const record = event as unknown as {
              readonly type?: unknown;
              readonly messageId?: unknown;
              readonly toolCallId?: unknown;
              readonly data?: unknown;
            };
            const type = typeof record.type === 'string' ? record.type : '';
            const payload =
              record.data !== null &&
              typeof record.data === 'object' &&
              !Array.isArray(record.data)
                ? (record.data as Record<string, unknown>)
                : {};
            const messageId =
              typeof record.messageId === 'string'
                ? record.messageId
                : typeof payload.messageId === 'string'
                  ? payload.messageId
                  : undefined;
            if (type === 'message.delta' || type === 'reasoning.delta') {
              const delta = typeof payload.delta === 'string' ? payload.delta : '';
              if (delta.length === 0) return;
              sink({
                type,
                ...(messageId !== undefined ? { messageId } : {}),
                data: { delta },
              });
              return;
            }
            if (type === 'message.completed') {
              const role = typeof payload.role === 'string' ? payload.role : 'assistant';
              const content = typeof payload.content === 'string' ? payload.content : '';
              if (role !== 'assistant' || content.length === 0) return;
              sink({
                type,
                ...(messageId !== undefined ? { messageId } : {}),
                data: { messageId, role, content },
              });
              return;
            }
            if (type === 'tool.started') {
              const callId =
                typeof payload.toolCallId === 'string'
                  ? payload.toolCallId
                  : typeof record.toolCallId === 'string'
                    ? record.toolCallId
                    : undefined;
              const tool = typeof payload.tool === 'string' ? payload.tool : undefined;
              if (callId === undefined || tool === undefined) return;
              toolNames.set(callId, tool);
              const argsSummary =
                typeof payload.argsSummary === 'string'
                  ? payload.argsSummary.slice(0, 400)
                  : JSON.stringify(payload.args ?? {}).slice(0, 400);
              sink({
                type,
                toolCallId: callId,
                data: { toolCallId: callId, tool, argsSummary },
              });
              return;
            }
            if (type === 'tool.completed') {
              const callId =
                typeof payload.toolCallId === 'string'
                  ? payload.toolCallId
                  : typeof record.toolCallId === 'string'
                    ? record.toolCallId
                    : undefined;
              if (callId === undefined) return;
              const tool = toolNames.get(callId) ?? 'tool';
              const preview = typeof payload.preview === 'string' ? payload.preview.slice(0, 600) : '';
              const error = typeof payload.error === 'string' ? payload.error.slice(0, 600) : undefined;
              const status =
                typeof payload.status === 'string'
                  ? payload.status
                  : payload.ok === true
                    ? 'ok'
                    : error !== undefined && /取消/.test(error)
                      ? 'cancelled'
                      : error !== undefined && /拒绝|审批/.test(error)
                        ? 'denied'
                        : 'error';
              sink({
                type,
                toolCallId: callId,
                data: {
                  toolCallId: callId,
                  tool,
                  ok: payload.ok === true,
                  status,
                  durationMs:
                    typeof payload.durationMs === 'number' && Number.isFinite(payload.durationMs)
                      ? Math.max(0, payload.durationMs)
                      : 0,
                  preview,
                  ...(error !== undefined ? { error } : {}),
                },
              });
            }
          };
          const h1Input: H1TaskRunInput = {
            systemPrompt: input.systemPrompt,
            tools: h1Tools,
            history: input.history.map(h2ToH1RuntimeMessage),
            task:
              typeof input.task === 'string'
                ? input.task
                : input.task.map(h2ToH1RuntimeMessage),
            approvals: bridgeApprovalHandler(
              input.approvals,
              (toolCallId, response) => {
                approvalResponses.set(toolCallId, response);
              },
              toolDescriptions,
              pendingApprovalControllers,
            ),
            budget: {
              maxRounds: input.budget.maxRounds,
              ...(input.budget.maxContextTokens !== undefined
                ? { maxContextTokens: input.budget.maxContextTokens }
                : {}),
              ...(input.budget.maxTotalTokens !== undefined
                ? { maxTotalTokens: input.budget.maxTotalTokens }
                : {}),
              ...(input.budget.timeoutMs !== undefined ? { timeoutMs: input.budget.timeoutMs } : {}),
            },
            signal: controller.signal,
            eventSink: forwardCoreEvent,
          };
          try {
            const result = await runtime.runTask(h1Input);
            if (capturedControlError !== undefined) throw capturedControlError;
            return convertTaskResult(
              result,
              approvalResponses,
              toolResults,
              inputMessageCount,
              controller.signal,
            );
          } finally {
            input.signal.removeEventListener('abort', onParentAbort);
            if (h1Permission instanceof BridgePermissionEngine) {
              h1Permission.setResolutionListener(undefined);
            }
          }
        },
      };
    },
    async close() {
      // H2 owns the database/process lifecycle; the assembled real core holds
      // no H1 storage handle to close.
    },
  };
  return port;
}
