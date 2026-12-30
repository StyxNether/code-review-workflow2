import { readFileSync, writeFileSync } from 'node:fs';
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import type { ZodError } from 'zod';
import { isRecord, type ApprovalPreview, type PlanItem, type ToolResult } from '@cra2/protocol';
import type {
  ApprovalHandler,
  CoreDurableEvent,
  CoreEphemeralEvent,
} from '../agent/contracts.js';
import { maskCredentialContent, maskSecrets } from '../permissions/redact.js';
import { createMessage, isAbortSignal } from '../util/abort.js';
import type { PermissionMode } from '@cra2/protocol';
import type { EnvInput } from '../command/env.js';
import { parsePatch } from '../files/patch-parser.js';
import type { ReadTracker } from '../files/read-tracker.js';
import type { MemoryPort } from '../memory/types.js';
import type {
  PermissionEngine,
  PermissionRequest,
  ResolveApprovalInput,
} from '../permissions/engine.js';
import { classifyCommand } from '../permissions/risk.js';
import type { PatchJournalStore } from '../storage/patch-journal.js';
import type { SnapshotStore } from '../storage/snapshot-store.js';
import { normalizeForCompare } from '../workspace/path-utils.js';
import type { ResolvedWorkspacePath, Workspace } from '../workspace/workspace.js';
import { finalizeToolResult, TOOL_OUTPUT_MAX_BYTES } from './artifacts.js';
import { errorResult, type ToolContext, type ToolDef } from './types.js';

export interface ToolExecutionRequest {
  tool: ToolDef<unknown>;
  rawArgs: unknown;
  sessionId: string;
  runId?: string;
  turnId?: string;
  toolCallId: string;
  workspace: Workspace;
  dataDir: string;
  permission: PermissionEngine;
  mode: PermissionMode;
  headless?: boolean;
  signal?: AbortSignal;
  tracker?: ReadTracker;
  snapshots?: SnapshotStore;
  patchJournals?: PatchJournalStore;
  memory?: MemoryPort;
  projectId?: string;
  env?: EnvInput;
  timeoutSources?: {
    settingsTimeoutMs?: number;
    execTimeoutSeconds?: number;
  };
  approvals?: ApprovalHandler;
  emitDurable: (event: CoreDurableEvent) => Promise<void> | void;
  emitEphemeral?: (event: CoreEphemeralEvent) => void;
  onPlanUpdate?: (items: PlanItem[]) => Promise<void> | void;
}

export interface ToolExecutionOutcome {
  result: ToolResult;
  /** Content safe to persist (credential values masked). */
  persistedContent: string;
  durationMs: number;
  credential: boolean;
}

export interface ToolExecutor {
  execute(request: ToolExecutionRequest): Promise<ToolExecutionOutcome>;
}

export interface ToolExecutorOptions {
  /** Max bytes returned to the model (default 64 KiB). */
  maxOutputBytes?: number;
  /** Injected clock for duration measurement. */
  now?: () => number;
  /** Observability sink for non-fatal artifact spill/masking failures. */
  onDiagnostic?: (message: string, error: unknown) => void;
}

interface PathContext {
  paths: ResolvedWorkspacePath[];
  command?: string;
  cwd?: string;
  purpose?: string;
  /** True when target paths could not be determined and masking must be conservative. */
  credentialFallback?: boolean;
}

function formatIssues(error: ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join('; ');
}

function summarizeArgs(rawArgs: unknown, credential = false): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(rawArgs ?? {});
  } catch {
    serialized = String(rawArgs);
  }
  const masked = maskSecrets(serialized);
  const safe = credential ? maskCredentialContent(masked) : masked;
  return safe.length > 400 ? `${safe.slice(0, 400)}…` : safe;
}

function extractPathContext(
  tool: ToolDef<unknown>,
  rawArgs: unknown,
  workspace: Workspace,
): PathContext {
  const args = isRecord(rawArgs) ? rawArgs : {};
  const paths: ResolvedWorkspacePath[] = [];
  const push = (input: string): ResolvedWorkspacePath | undefined => {
    try {
      const resolved = workspace.resolve(input);
      paths.push(resolved);
      return resolved;
    } catch {
      return undefined;
    }
  };
  const purpose = typeof args.purpose === 'string' && args.purpose !== '' ? maskSecrets(args.purpose) : undefined;
  let credentialFallback = false;

  switch (tool.name) {
    case 'read_file':
    case 'write_file':
    case 'edit_file': {
      if (typeof args.path === 'string' && args.path !== '') push(args.path);
      break;
    }
    case 'list_dir':
    case 'glob':
    case 'grep': {
      const target = typeof args.path === 'string' && args.path !== '' ? args.path : '.';
      push(target);
      break;
    }
    case 'apply_patch': {
      try {
        const parsed = parsePatch(typeof args.patch === 'string' ? args.patch : '');
        for (const operation of parsed.operations) {
          push(operation.path);
          if (operation.kind === 'update' && operation.moveTo !== undefined) {
            push(operation.moveTo);
          }
        }
      } catch {
        // An unparseable patch cannot be pre-classified safely; mask conservatively.
        credentialFallback = true;
      }
      break;
    }
    case 'run_command': {
      const cwdRaw = typeof args.cwd === 'string' && args.cwd !== '' ? args.cwd : '.';
      const resolved = push(cwdRaw);
      const command = typeof args.command === 'string' ? maskSecrets(args.command) : undefined;
      return {
        paths,
        ...(command !== undefined ? { command } : {}),
        cwd: resolved !== undefined ? resolved.realPath : cwdRaw,
        ...(purpose !== undefined ? { purpose } : {}),
      };
    }
    default:
      break;
  }
  return {
    paths,
    ...(purpose !== undefined ? { purpose } : {}),
    ...(credentialFallback ? { credentialFallback: true } : {}),
  };
}

const APPROVAL_PREVIEW_MAX_CHARS = 4000;
const APPROVAL_DIFF_TIMEOUT_MS = 100;
const APPROVAL_DIFF_MAX_INPUT_BYTES = 256 * 1024;
const APPROVAL_DIFF_MAX_INPUT_LINES = 2000;
const APPROVAL_PREVIEW_OMITTED = '（变更内容过大，已省略预览）';
const NO_NEWLINE_MARKER = '\\ No newline at end of file';

function countLines(text: string): number {
  if (text === '') {
    return 0;
  }
  let lines = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      lines += 1;
    }
  }
  // A trailing newline terminates the last line rather than adding an empty one.
  return text.endsWith('\n') ? lines : lines + 1;
}

/**
 * Clamps a preview to the character budget while keeping part of the boundary
 * line (and never splitting a surrogate pair) before the truncation marker.
 * A trailing no-newline marker stays visible after truncation.
 */
function clampApprovalPreview(text: string): string {
  if (text.length <= APPROVAL_PREVIEW_MAX_CHARS) {
    return text;
  }
  const markerSuffix = text.endsWith(`\n${NO_NEWLINE_MARKER}\n`) ? `\n${NO_NEWLINE_MARKER}\n` : '';
  let cut = Math.max(0, APPROVAL_PREVIEW_MAX_CHARS - markerSuffix.length);
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    const next = text.charCodeAt(cut);
    // A high surrogate followed by a low surrogate is one code point; step
    // back so the preview never ends with a lone surrogate.
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      cut -= 1;
    }
  }
  return `${text.slice(0, cut)}\n…[preview truncated]${markerSuffix}`;
}

/**
 * Builds a standard unified diff (`---`/`+++` headers and `@@` hunks) with the
 * diff library. Oversized inputs skip diffing entirely and diff computation is
 * bounded by a timeout so a huge write/edit never blocks the server thread.
 */
function buildDiffPreview(filePath: string, before: string, after: string): string {
  if (
    Buffer.byteLength(before, 'utf8') > APPROVAL_DIFF_MAX_INPUT_BYTES ||
    Buffer.byteLength(after, 'utf8') > APPROVAL_DIFF_MAX_INPUT_BYTES ||
    countLines(before) > APPROVAL_DIFF_MAX_INPUT_LINES ||
    countLines(after) > APPROVAL_DIFF_MAX_INPUT_LINES
  ) {
    return APPROVAL_PREVIEW_OMITTED;
  }
  const patch = createTwoFilesPatch(filePath, filePath, before, after, '', '', {
    context: 3,
    headerOptions: FILE_HEADERS_ONLY,
    timeout: APPROVAL_DIFF_TIMEOUT_MS,
  });
  return patch === undefined ? APPROVAL_PREVIEW_OMITTED : clampApprovalPreview(patch);
}

function buildApprovalPreview(tool: ToolDef<unknown>, rawArgs: unknown): ApprovalPreview | undefined {
  if (!isRecord(rawArgs)) {
    return undefined;
  }
  if (tool.name === 'write_file' && typeof rawArgs.path === 'string' && typeof rawArgs.content === 'string') {
    // Full-file write is previewed as a new-file unified diff (all lines added).
    return { kind: 'diff', content: buildDiffPreview(rawArgs.path, '', rawArgs.content) };
  }
  if (
    tool.name === 'edit_file' &&
    typeof rawArgs.path === 'string' &&
    typeof rawArgs.old_string === 'string' &&
    typeof rawArgs.new_string === 'string'
  ) {
    // The matched span is replaced verbatim; previewing the old/new span as a
    // unified diff yields real context, removal and addition lines.
    return {
      kind: 'diff',
      content: buildDiffPreview(rawArgs.path, rawArgs.old_string, rawArgs.new_string),
    };
  }
  if (tool.name === 'apply_patch' && typeof rawArgs.patch === 'string') {
    return { kind: 'diff', content: clampApprovalPreview(rawArgs.patch) };
  }
  return undefined;
}

function approvalInputFromHandler(value: ResolveApprovalInput | boolean): ResolveApprovalInput {
  if (typeof value === 'boolean') {
    return {
      allow: value,
      scope: 'once',
      ...(!value ? { reason: '用户拒绝' } : {}),
    };
  }
  return value;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw createMessage('AbortError', '运行已取消');
  }
}

async function awaitAbortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    throw createMessage('AbortError', '运行已取消');
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createMessage('AbortError', '运行已取消'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        // Forward the approval wait's rejection reason unchanged.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(error);
      },
    );
  });
}

/**
 * Unified tool executor: permission evaluation → persisted approval wait →
 * handler execution → output cap/spill → durable tool events. Concurrent
 * read-only calls may run in parallel; mutating/execute calls are serialized
 * per normalized target path/workspace.
 */
// Process-wide per-path write/exec locks (Design §6.4) shared by all runtimes.
const processLocks = new Map<string, Promise<void>>();

export function createToolExecutor(options: ToolExecutorOptions = {}): ToolExecutor {
  const maxOutputBytes = options.maxOutputBytes ?? TOOL_OUTPUT_MAX_BYTES;
  const now = options.now ?? ((): number => Date.now());
  const onDiagnostic = options.onDiagnostic;
  const diagnostic = (message: string, error: unknown): void => {
    onDiagnostic?.(message, error);
  };
  const locks = processLocks;

  async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    locks.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === tail) {
        locks.delete(key);
      }
    }
  }

  function lockKey(tool: ToolDef<unknown>, pathContext: PathContext, workspace: Workspace): string | undefined {
    if (tool.kind !== 'mutate' && tool.kind !== 'execute') {
      return undefined;
    }
    if (tool.name === 'run_command') {
      return `exec:${normalizeForCompare(workspace.rootReal, workspace.platform)}`;
    }
    if (tool.name === 'apply_patch') {
      return `mutate:${normalizeForCompare(workspace.rootReal, workspace.platform)}:apply_patch`;
    }
    const target = pathContext.paths[0];
    if (target === undefined) {
      return `mutate:${normalizeForCompare(workspace.rootReal, workspace.platform)}:global`;
    }
    return `mutate:${normalizeForCompare(target.realPath, workspace.platform)}`;
  }

    async function finishResult(
      request: ToolExecutionRequest,
      rawResult: ToolResult,
      credential: boolean,
      startedAt: number,
    ): Promise<ToolExecutionOutcome> {
      throwIfAborted(request.signal);
      // Even non-credential tool output can contain obvious secret patterns
      // (e.g. `echo sk-...`); mask them before artifacts/persistence while the
      // raw `result.content` remains available to this run's model inference.
      const sanitizeArtifact = credential
        ? (content: string): string => maskCredentialContent(maskSecrets(content))
        : (content: string): string => maskSecrets(content);
      if (rawResult.fullOutputPath !== undefined) {
        try {
          const full = readFileSync(rawResult.fullOutputPath, 'utf8');
          const sanitized = sanitizeArtifact(full);
          if (sanitized !== full) {
            writeFileSync(rawResult.fullOutputPath, sanitized, 'utf8');
          }
        } catch (error) {
          diagnostic('工具完整输出脱敏失败', error);
        }
      }
      const result = finalizeToolResult(rawResult, {
        dataDir: request.dataDir,
        sessionId: request.sessionId,
        callId: request.toolCallId,
        maxBytes: maxOutputBytes,
        sanitize: sanitizeArtifact,
        ...(onDiagnostic !== undefined ? { onDiagnostic } : {}),
      });
      const persistedContent = credential
        ? maskCredentialContent(maskSecrets(result.content))
        : maskSecrets(result.content);
    const durationMs = Math.max(0, now() - startedAt);
    const preview = maskSecrets(persistedContent).slice(0, 600);
    await request.emitDurable({
      type: 'tool.completed',
      data: {
        toolCallId: request.toolCallId,
        ok: result.ok,
        durationMs,
        ...(result.truncated === true ? { truncated: true } : {}),
        ...(result.fullOutputPath !== undefined ? { fullOutputPath: result.fullOutputPath } : {}),
        ...(result.ok ? { preview } : { preview, error: preview }),
      },
      ...(request.runId !== undefined ? { runId: request.runId } : {}),
    });
    return { result, persistedContent, durationMs, credential };
  }

  const executor: ToolExecutor = {
    async execute(request) {
      throwIfAborted(request.signal);
      const startedAt = now();
      const pathContext = extractPathContext(request.tool, request.rawArgs, request.workspace);
      const rawCommand =
        isRecord(request.rawArgs) && typeof request.rawArgs.command === 'string'
          ? request.rawArgs.command
          : pathContext.command;
      let commandTouchesCredential = false;
      if (rawCommand !== undefined) {
        try {
          commandTouchesCredential = classifyCommand(rawCommand, {
            ...(pathContext.cwd !== undefined ? { cwd: pathContext.cwd } : {}),
            workspace: request.workspace,
          }).credential;
        } catch {
          commandTouchesCredential = false;
        }
      }
      const credential =
        pathContext.paths.some((item) => item.credential) ||
        commandTouchesCredential ||
        pathContext.credentialFallback === true;
      const argsSummary = summarizeArgs(request.rawArgs, credential);

      await request.emitDurable({
        type: 'tool.started',
        data: {
          toolCallId: request.toolCallId,
          tool: request.tool.name,
          argsSummary,
          ...(pathContext.purpose !== undefined ? { purpose: pathContext.purpose } : {}),
        },
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
      });
      throwIfAborted(request.signal);

      const parsedInput = request.tool.parameters.safeParse(request.rawArgs);
      if (!parsedInput.success) {
        return finishResult(
          request,
          errorResult(`参数校验失败（${request.tool.name}）：${formatIssues(parsedInput.error)}`),
          credential,
          startedAt,
        );
      }

      const permissionRequest: PermissionRequest = {
        sessionId: request.sessionId,
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        toolCallId: request.toolCallId,
        tool: request.tool.name,
        kind: request.tool.kind,
        args: request.rawArgs,
        mode: request.mode,
        ...(pathContext.purpose !== undefined ? { purpose: pathContext.purpose } : {}),
        ...(pathContext.command !== undefined ? { command: pathContext.command } : {}),
        ...(pathContext.cwd !== undefined ? { cwd: pathContext.cwd } : {}),
        paths: pathContext.paths,
      };
      const decision = request.permission.evaluate(permissionRequest);
      throwIfAborted(request.signal);

      if (decision.effect === 'deny') {
        const reasons = decision.risk.reasons.join('；');
        const reason = decision.reason !== undefined && decision.reason !== '' ? decision.reason : reasons || '权限拒绝';
        return finishResult(request, errorResult(`权限拒绝：${reason}`), credential, startedAt);
      }

      if (decision.effect === 'ask') {
        if (request.headless === true) {
          const reason = decision.reason ?? decision.risk.reasons.join('；');
          return finishResult(
            request,
            errorResult(`操作需要审批（${reason}），但当前为非交互/headless 环境，已自动拒绝（未阻塞）。`),
            credential,
            startedAt,
          );
        }
        if (request.approvals === undefined) {
          return finishResult(
            request,
            errorResult(`操作需要审批（${decision.reason ?? '需审批'}），但未配置审批处理器，已拒绝。`),
            credential,
            startedAt,
          );
        }
        // Diff previews are only needed when an approval will actually be
        // created; auto/full/deny decisions skip diff computation entirely.
        const preview = buildApprovalPreview(request.tool, request.rawArgs);
        const approvalRequest: PermissionRequest =
          preview !== undefined ? { ...permissionRequest, preview } : permissionRequest;
        let approval;
        try {
          approval = request.permission.requestApproval(approvalRequest, decision);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return finishResult(request, errorResult(`无法创建审批：${message}`), credential, startedAt);
        }
        await request.emitDurable({
          type: 'approval.requested',
          data: {
            approvalId: approval.id,
            toolCallId: request.toolCallId,
            tool: request.tool.name,
            ...(approval.purpose !== undefined ? { purpose: approval.purpose } : {}),
            ...(approval.command !== undefined ? { command: approval.command } : {}),
            ...(approval.preview !== undefined ? { preview: approval.preview } : {}),
            risk: approval.risk,
            timeoutMs: approval.timeoutMs,
          },
          ...(request.runId !== undefined ? { runId: request.runId } : {}),
        });

        let handlerValue: ResolveApprovalInput | boolean;
        let approvalTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeoutPromise = new Promise<{ kind: 'timeout' }>((resolve) => {
            approvalTimer = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(1, approval.timeoutMs));
            if (typeof (approvalTimer as { unref?: () => void }).unref === 'function') {
              (approvalTimer as unknown as { unref: () => void }).unref();
            }
          });
          const handlerPromise = Promise.resolve(
            request.approvals({
              approval,
              request: approvalRequest,
              decision,
              ...(request.signal !== undefined ? { signal: request.signal } : {}),
            }),
          ).then((value) => ({ kind: 'value' as const, value }));
          const raced = await awaitAbortable(Promise.race([handlerPromise, timeoutPromise]), request.signal);
          if (raced.kind === 'timeout') {
            const deadline = new Date(Date.parse(approval.createdAt) + approval.timeoutMs + 1);
            let expiredApproval;
            try {
              expiredApproval = request.permission
                .expirePendingApprovals(deadline)
                .find((item) => item.id === approval.id);
            } catch {
              expiredApproval = undefined;
            }
            if (expiredApproval === undefined) {
              try {
                expiredApproval = request.permission.resolveApproval(
                  approval.id,
                  { allow: false, scope: 'once', reason: '审批超时' },
                  'timeout',
                );
              } catch {
                expiredApproval = undefined;
              }
            }
            if (expiredApproval !== undefined) {
              await request.emitDurable({
                type: 'approval.resolved',
                data: {
                  approvalId: expiredApproval.id,
                  toolCallId: request.toolCallId,
                  status: expiredApproval.status,
                  ...(expiredApproval.decision !== undefined
                    ? { decision: expiredApproval.decision }
                    : {}),
                },
                ...(request.runId !== undefined ? { runId: request.runId } : {}),
              });
            }
            return finishResult(
              request,
              errorResult(`审批超时（${String(approval.timeoutMs)}ms），已拒绝。`),
              credential,
              startedAt,
            );
          }
          handlerValue = raced.value;
        } catch (error) {
          if (isAbortSignal(request.signal)) {
            throw error;
          }
          // Treat an internal approval-handler failure as a denial rather than
          // letting the tool hang; the model receives an actionable message.
          handlerValue = {
            allow: false,
            scope: 'once',
            reason: `审批处理失败：${error instanceof Error ? error.message : String(error)}`,
          };
        } finally {
          if (approvalTimer !== undefined) {
            clearTimeout(approvalTimer);
          }
        }
        const input = approvalInputFromHandler(handlerValue);
        let resolved;
        try {
          resolved = request.permission.resolveApproval(approval.id, input, 'user');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return finishResult(request, errorResult(`审批处理失败：${message}`), credential, startedAt);
        }
        await request.emitDurable({
          type: 'approval.resolved',
          data: {
            approvalId: resolved.id,
            toolCallId: request.toolCallId,
            status: resolved.status,
            ...(resolved.decision !== undefined ? { decision: resolved.decision } : {}),
          },
          ...(request.runId !== undefined ? { runId: request.runId } : {}),
        });
        if (!input.allow) {
          const reason = input.reason !== undefined && input.reason !== '' ? input.reason : '用户拒绝';
          return finishResult(request, errorResult(`审批被拒绝：${reason}`), credential, startedAt);
        }
      }

      const run = async (): Promise<ToolExecutionOutcome> => {
        throwIfAborted(request.signal);
        const parsed = parsedInput;
        const ctx: ToolContext = {
          sessionId: request.sessionId,
          ...(request.runId !== undefined ? { runId: request.runId } : {}),
          ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
          toolCallId: request.toolCallId,
          workspace: request.workspace,
          dataDir: request.dataDir,
          ...(request.tracker !== undefined ? { tracker: request.tracker } : {}),
          ...(request.snapshots !== undefined ? { snapshots: request.snapshots } : {}),
          ...(request.patchJournals !== undefined ? { patchJournals: request.patchJournals } : {}),
          ...(request.memory !== undefined ? { memory: request.memory } : {}),
          ...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
          ...(request.env !== undefined ? { env: request.env } : {}),
          ...(request.timeoutSources !== undefined ? { timeoutSources: request.timeoutSources } : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
          ...(request.onPlanUpdate !== undefined
            ? { updatePlan: (items: PlanItem[]) => request.onPlanUpdate?.(items) }
            : {}),
          ...(request.emitEphemeral !== undefined
            ? {
                onOutput: (stream: 'stdout' | 'stderr', delta: string) => {
                  const maskedDelta = maskSecrets(delta);
                  request.emitEphemeral?.({
                    type: 'tool.delta',
                    toolCallId: request.toolCallId,
                    data: {
                      stream,
                      delta: credential ? maskCredentialContent(maskedDelta) : maskedDelta,
                    },
                  });
                },
              }
            : {}),
        };
        let result: ToolResult;
        try {
          result = await request.tool.handler(parsed.data, ctx);
          if (typeof result.content !== 'string') {
            result = errorResult(`工具 ${request.tool.name} 返回了无效结果`);
          }
        } catch (error) {
          if (isAbortSignal(request.signal)) {
            throw error;
          }
          result = errorResult(
            `工具 ${request.tool.name} 执行异常：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        throwIfAborted(request.signal);
        return finishResult(request, result, credential, startedAt);
      };

      const lock = lockKey(request.tool, pathContext, request.workspace);
      return lock === undefined ? run() : withLock(lock, run);
    },
  };
  return executor;
}
