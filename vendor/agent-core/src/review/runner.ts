import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { PermissionMode, PermissionRule, ReviewKind, ReviewResult, ReviewTarget, UsageSummary } from '@cra2/protocol';
import {
  createSessionAgent,
  type AgentEvent,
  type SessionAgentDiagnostic,
} from '../agent/session-agent.js';
import type { ChatModelPort } from '../llm/model.js';
import type { ContextManager } from '../context/manager.js';
import type { EnvInput } from '../command/env.js';
import { MAX_FILE_BYTES } from '../files/binary.js';
import { readFile } from '../files/read-file.js';
import type { ReadTracker } from '../files/read-tracker.js';
import type { MemoryService } from '../memory/service.js';
import { createPermissionEngine, type PermissionEngine } from '../permissions/engine.js';
import { maskSecrets } from '../permissions/redact.js';
import type { SessionRecord } from '../session/types.js';
import type { Storage } from '../storage/index.js';
import type { ToolDef } from '../tools/types.js';
import { createBuiltinTools } from '../tools/builtin.js';
import type { Workspace } from '../workspace/workspace.js';
import { ReviewError } from './errors.js';
import {
  buildInlineReviewPrompt,
  buildPerFileFailureSummary,
  buildProjectReviewPrompt,
  buildRetryPrompt,
  REVIEW_SYSTEM_PROMPT,
} from './prompts.js';
import {
  computeReviewExitCode,
  normalizeReviewResult,
  parseReviewResult,
  renderReviewJson,
  renderReviewMarkdown,
} from './output.js';
import { resolveReviewInputs, type ResolvedReviewInput } from './scan.js';

export const DEFAULT_REVIEW_MAX_ROUNDS = 30;

export interface ReviewRunnerOptions {
  storage: Storage;
  context: ContextManager;
  llm: ChatModelPort | ((session: SessionRecord) => ChatModelPort);
  memory?: MemoryService;
  /** Default model ref recorded on review sessions when llm is a factory. */
  modelRef?: string;
  createPermission?: (workspace: Workspace) => PermissionEngine;
  rules?: readonly PermissionRule[];
  projectId?: string;
  appHome?: string;
  dataDir?: string;
  env?: EnvInput;
  timeoutSources?: {
    settingsTimeoutMs?: number;
    execTimeoutSeconds?: number;
  };
  tracker?: ReadTracker;
  clock?: () => Date;
  /** Observable sink for terminal persistence diagnostics inside review sessions. */
  onDiagnostic?: (diagnostic: SessionAgentDiagnostic) => void;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxRounds?: number;
  reportDir?: string;
}

export interface ReviewRequest {
  paths?: readonly string[];
  stdin?: string;
  cwd: string;
  format?: 'markdown' | 'json';
  perFile?: boolean;
  allowExec?: boolean;
  permissionMode?: PermissionMode;
  maxRounds?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
  modelRef?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
}

export interface ReviewRunResult {
  reviewId: string;
  runId: string;
  sessionId: string;
  kind: ReviewKind;
  target: ReviewTarget;
  result: ReviewResult;
  format: 'markdown' | 'json';
  markdown: string;
  json: string;
  report: string;
  reportPath: string;
  exitCode: 0 | 1;
  usage: UsageSummary;
}

export interface ReviewRunner {
  run(request: ReviewRequest): Promise<ReviewRunResult>;
}

const REVIEW_TOOL_BASE = ['list_dir', 'glob', 'grep', 'read_file', 'memory_search'] as const;
const STDIN_MAX_LINES = 2000;
const STDIN_MAX_LINE_CHARS = 2000;

/** Formats stdin text with 1-based line numbers, matching read_file's caps. */
function formatStdinContent(stdin: string): { content: string; truncated: boolean } {
  if (stdin === '') {
    return { content: '（空输入）', truncated: false };
  }
  const allLines = stdin.split(/\r\n|\r|\n/);
  if (allLines.length > 0 && allLines[allLines.length - 1] === '') {
    allLines.pop();
  }
  const total = allLines.length;
  const shown = allLines.slice(0, STDIN_MAX_LINES);
  let lineTruncated = false;
  const formatted = shown.map((raw, index) => {
    let line = raw;
    if (line.length > STDIN_MAX_LINE_CHARS) {
      line = `${line.slice(0, STDIN_MAX_LINE_CHARS)}… [该行过长，已截断，原长度 ${String(raw.length)} 字符]`;
      lineTruncated = true;
    }
    return `${String(index + 1).padStart(4, ' ')} | ${line}`;
  });
  const cappedByLines = total > STDIN_MAX_LINES;
  const footer = cappedByLines
    ? `\n（已截断：仅显示前 ${String(STDIN_MAX_LINES)} 行，共 ${String(total)} 行）`
    : '';
  return {
    content: `${formatted.join('\n')}${footer}`,
    truncated: cappedByLines || lineTruncated,
  };
}

function reviewTools(allowExec: boolean): ToolDef<unknown>[] {
  const allowed = new Set<string>([...REVIEW_TOOL_BASE, ...(allowExec ? ['run_command'] : [])]);
  return (createBuiltinTools() as unknown as ToolDef<unknown>[]).filter((tool) => allowed.has(tool.name));
}

function mergeUsage(summaries: readonly UsageSummary[]): UsageSummary {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let hasCached = false;
  let cachedInput = 0;
  let reasoningTokens = 0;
  let hasReasoning = false;
  const byModel: Record<
    string,
    { calls: number; inputTokens: number; outputTokens: number; cachedTokens?: number; cacheHitRate?: number }
  > = {};
  for (const summary of summaries) {
    calls += summary.calls;
    inputTokens += summary.inputTokens;
    outputTokens += summary.outputTokens;
    if (summary.cachedTokens !== undefined) {
      hasCached = true;
      cachedTokens += summary.cachedTokens;
      cachedInput += summary.inputTokens;
    }
    if (summary.reasoningTokens !== undefined) {
      hasReasoning = true;
      reasoningTokens += summary.reasoningTokens;
    }
    for (const [model, item] of Object.entries(summary.byModel ?? {})) {
      const existing = byModel[model] ?? { calls: 0, inputTokens: 0, outputTokens: 0 };
      existing.calls += item.calls;
      existing.inputTokens += item.inputTokens;
      existing.outputTokens += item.outputTokens;
      if (item.cachedTokens !== undefined) {
        existing.cachedTokens = (existing.cachedTokens ?? 0) + item.cachedTokens;
      }
      byModel[model] = existing;
    }
  }
  for (const item of Object.values(byModel)) {
    if (item.cachedTokens !== undefined && item.inputTokens > 0) {
      item.cacheHitRate = Math.min(1, item.cachedTokens / item.inputTokens);
    }
  }
  return {
    calls,
    inputTokens,
    outputTokens,
    ...(hasCached ? { cachedTokens } : {}),
    ...(hasCached && cachedInput > 0 ? { cacheHitRate: Math.min(1, cachedTokens / cachedInput) } : {}),
    ...(hasReasoning ? { reasoningTokens } : {}),
    ...(Object.keys(byModel).length > 0 ? { byModel } : {}),
  };
}

function readReviewFileContent(input: {
  workspace: Workspace;
  permission: PermissionEngine;
  sessionId: string;
  file: string;
  mode: PermissionMode;
}): { content: string; truncated: boolean } {
  const resolved = input.workspace.resolve(input.file);
  if (resolved.denied) {
    throw new ReviewError(
      `禁止访问受保护路径：${input.file}（${resolved.denyReason ?? '数据目录'}）`,
      'permission_denied',
    );
  }
  if (!resolved.insideWorkspace) {
    throw new ReviewError(`路径位于审查根之外：${input.file}`, 'permission_denied');
  }
  if (!resolved.exists) {
    throw new ReviewError(`文件不存在：${input.file}`, 'not_found');
  }
  if (resolved.credential) {
    throw new ReviewError(
      `凭证类路径不能内嵌到审查 prompt 中；非交互/headless 审查已拒绝：${input.file}`,
      'permission_denied',
    );
  }
  const decision = input.permission.evaluate({
    sessionId: input.sessionId,
    tool: 'read_file',
    kind: 'read',
    args: { path: input.file },
    paths: [resolved],
    mode: input.mode,
  });
  if (decision.effect === 'deny') {
    throw new ReviewError(
      `权限拒绝：${decision.reason ?? decision.risk.reasons.join('；')}`,
      'permission_denied',
    );
  }
  if (decision.effect === 'ask') {
    throw new ReviewError(
      `读取 ${input.file} 需要审批（${decision.reason ?? decision.risk.reasons.join('；')}），但审查为非交互/headless 环境，已自动拒绝。`,
      'permission_denied',
    );
  }
  const result = readFile(input.workspace, { path: input.file }, { maxBytes: MAX_FILE_BYTES });
  if (!result.ok) {
    if (/不支持|二进制|PDF|图片|编码/.test(result.content)) {
      throw new ReviewError(result.content, 'unsupported_file');
    }
    if (/不存在/.test(result.content)) {
      throw new ReviewError(result.content, 'not_found');
    }
    throw new ReviewError(result.content, 'io_error');
  }
  return { content: result.content, truncated: result.truncated === true };
}

interface AskSuccess {
  result: ReviewResult;
  runId: string;
  sessionId: string;
  usage: UsageSummary;
}

/**
 * Review executor (Design §10.3): inline single-file/stdin quick review,
 * project review with restricted read tools, and isolated per-file reviews;
 * always validates the same ReviewResult contract and renders md/json from it.
 */
export function createReviewRunner(options: ReviewRunnerOptions): ReviewRunner {
  const { storage, context } = options;
  const dataDir = options.dataDir ?? storage.database.dataDir;

  function permissionFor(workspace: Workspace): PermissionEngine {
    if (options.createPermission !== undefined) {
      return options.createPermission(workspace);
    }
    return createPermissionEngine({
      store: storage.approvals,
      workspace,
      ...(options.rules !== undefined ? { rules: options.rules } : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
    });
  }

  function resolveModelRef(request: ReviewRequest): string {
    if (request.modelRef !== undefined && request.modelRef.trim() !== '') {
      return request.modelRef;
    }
    if (options.modelRef !== undefined && options.modelRef.trim() !== '') {
      return options.modelRef;
    }
    if (typeof options.llm !== 'function') {
      return options.llm.modelRef || options.llm.model || 'review/default';
    }
    return 'review/default';
  }

  async function askWithRetry(input: {
    sessionId: string;
    workspace: Workspace;
    permission: PermissionEngine;
    mode: PermissionMode;
    tools: ToolDef<unknown>[];
    maxRounds: number;
    prompt: string;
    signal?: AbortSignal;
    onEvent?: (event: AgentEvent) => void;
  }): Promise<AskSuccess> {
    const session = storage.sessions.getSession(input.sessionId);
    if (session === undefined) {
      throw new ReviewError(`审查会话不存在：${input.sessionId}`, 'not_found');
    }
    const tools = input.tools;
    const agent = createSessionAgent({
      sessionId: input.sessionId,
      storage,
      context,
      permission: input.permission,
      workspace: input.workspace,
      dataDir,
      llm: options.llm,
      ...(options.memory !== undefined ? { memory: options.memory } : {}),
      ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.timeoutSources !== undefined ? { timeoutSources: options.timeoutSources } : {}),
      ...(options.tracker !== undefined ? { tracker: options.tracker } : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      tools,
      systemPrompt: REVIEW_SYSTEM_PROMPT,
      maxRounds: input.maxRounds,
      runKind: 'review',
      headless: true,
      ...(options.onDiagnostic !== undefined ? { onDiagnostic: options.onDiagnostic } : {}),
      ...(input.onEvent !== undefined ? { eventSink: input.onEvent } : {}),
    });

    const send = async (text: string) => {
      try {
        return await agent.sendMessage({
          text,
          permissionMode: input.mode,
          tools,
          systemPrompt: REVIEW_SYSTEM_PROMPT,
          maxRounds: input.maxRounds,
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
      } catch (error) {
        if (error instanceof ReviewError) {
          throw error;
        }
        throw new ReviewError(
          `审查模型运行失败：${error instanceof Error ? error.message : String(error)}`,
          'model_error',
          { cause: error },
        );
      }
    };
    const assertOk = (result: Awaited<ReturnType<typeof send>>): void => {
      if (input.signal?.aborted || result.finishReason === 'cancelled') {
        throw new ReviewError('审查已取消', 'cancelled');
      }
      if (result.finishReason === 'error') {
        throw new ReviewError(
          `审查模型运行失败：${result.error?.message ?? '未知错误'}`,
          'model_error',
        );
      }
    };

    const first = await send(input.prompt);
    assertOk(first);
    const firstParsed = parseReviewResult(first.text);
    if (firstParsed.ok) {
      return {
        result: firstParsed.result,
        runId: first.runId,
        sessionId: first.run.sessionId,
        usage: first.usage,
      };
    }
    const second = await send(buildRetryPrompt(firstParsed.issues));
    assertOk(second);
    const secondParsed = parseReviewResult(second.text);
    if (secondParsed.ok) {
      return {
        result: secondParsed.result,
        runId: second.runId,
        sessionId: second.run.sessionId,
        usage: mergeUsage([first.usage, second.usage]),
      };
    }
    throw new ReviewError(
      `模型输出未通过 ReviewResult 校验（已重试一次）：${secondParsed.issues.join('；')}`,
      'invalid_model_output',
    );
  }

  function ensureWorkspaceId(root: string): string {
    const existing = storage.workspaces.findByPathReal(root);
    if (existing !== undefined) {
      return existing.id;
    }
    return storage.workspaces.create({
      path: root,
      pathReal: root,
      name: path.basename(root) || root,
    }).id;
  }

  async function createReviewSession(
    title: string,
    modelRef: string,
    permissionMode: PermissionMode,
    workspaceId: string,
  ): Promise<SessionRecord> {
    return storage.sessions.createSession({
      workspaceId,
      title,
      modelRef,
      permissionMode,
    });
  }

  async function persistResult(input: {
    kind: ReviewKind;
    target: ReviewTarget;
    result: ReviewResult;
    runId: string;
    sessionId: string;
    workspaceId: string;
    format: 'markdown' | 'json';
    usage: UsageSummary;
  }): Promise<ReviewRunResult> {
    // Mask obvious secret patterns before the result touches reports/DB/UI so
    // artifacts never persist credential-like text verbatim.
    const result: ReviewResult = {
      ...input.result,
      summary: maskSecrets(input.result.summary),
      files: input.result.files.map((file) => ({
        ...file,
        summary: maskSecrets(file.summary),
        findings: file.findings.map((finding) => ({
          ...finding,
          issue: maskSecrets(finding.issue),
          suggestion: maskSecrets(finding.suggestion),
        })),
      })),
    };
    const markdown = renderReviewMarkdown(result);
    const json = renderReviewJson(result);
    const report = input.format === 'json' ? json : markdown;
    const reportDir = options.reportDir ?? path.join(dataDir, 'artifacts', 'reviews');
    mkdirSync(reportDir, { recursive: true, mode: 0o700 });
    const reportPath = path.join(
      reportDir,
      `${input.runId}.${input.format === 'json' ? 'json' : 'md'}`,
    );
    writeFileSync(reportPath, report, 'utf8');
    const review = await storage.reviews.create({
      runId: input.runId,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      kind: input.kind,
      target: input.target,
      result,
      reportPath,
    });
    return {
      reviewId: review.id,
      runId: input.runId,
      sessionId: input.sessionId,
      kind: input.kind,
      target: input.target,
      result,
      format: input.format,
      markdown,
      json,
      report,
      reportPath,
      exitCode: computeReviewExitCode(result, input.format),
      usage: input.usage,
    };
  }

  async function runInlineOrStdin(
    resolved: ResolvedReviewInput,
    request: ReviewRequest,
    mode: PermissionMode,
    format: 'markdown' | 'json',
    modelRef: string,
    maxRounds: number,
  ): Promise<ReviewRunResult> {
    const workspaceId = ensureWorkspaceId(resolved.workspace.rootReal);
    const session = await createReviewSession(
      resolved.kind === 'stdin' ? '审查：<stdin>' : `审查：${resolved.files[0] ?? 'file'}`,
      modelRef,
      mode,
      workspaceId,
    );
    const permission = permissionFor(resolved.workspace);
    const allowExec = request.allowExec === true;
    let prompt: string;
    let stdinMode = false;
    if (resolved.kind === 'stdin') {
      stdinMode = true;
      const formatted = formatStdinContent(resolved.stdinContent ?? '');
      prompt = buildInlineReviewPrompt({
        file: '<stdin>',
        content: formatted.content,
        truncated: formatted.truncated,
        stdin: true,
        allowExec,
      });
    } else {
      const file = resolved.files[0];
      if (file === undefined) {
        throw new ReviewError('没有可审查的文件', 'no_files');
      }
      const read = readReviewFileContent({
        workspace: resolved.workspace,
        permission,
        sessionId: session.id,
        file,
        mode,
      });
      prompt = buildInlineReviewPrompt({
        file,
        content: read.content,
        truncated: read.truncated,
        allowExec,
      });
    }
    const asked = await askWithRetry({
      sessionId: session.id,
      workspace: resolved.workspace,
      permission,
      mode,
      tools: reviewTools(allowExec),
      maxRounds,
      prompt,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(request.onEvent !== undefined ? { onEvent: request.onEvent } : {}),
    });
    const result = normalizeReviewResult(asked.result, {
      root: resolved.root,
      stdinMode,
    });
    const target: ReviewTarget = {
      kind: resolved.kind,
      root: resolved.root,
      files: resolved.files,
    };
    return persistResult({
      kind: resolved.kind,
      target,
      result,
      runId: asked.runId,
      sessionId: asked.sessionId,
      workspaceId,
      format,
      usage: asked.usage,
    });
  }

  async function runProject(
    resolved: ResolvedReviewInput,
    request: ReviewRequest,
    mode: PermissionMode,
    format: 'markdown' | 'json',
    modelRef: string,
    maxRounds: number,
  ): Promise<ReviewRunResult> {
    const workspaceId = ensureWorkspaceId(resolved.workspace.rootReal);
    const session = await createReviewSession(
      `审查：${path.basename(resolved.root) || 'project'}`,
      modelRef,
      mode,
      workspaceId,
    );
    const permission = permissionFor(resolved.workspace);
    const allowExec = request.allowExec === true;
    const prompt = buildProjectReviewPrompt({
      root: resolved.root,
      files: resolved.files,
      truncated: resolved.truncated,
      allowExec,
    });
    const asked = await askWithRetry({
      sessionId: session.id,
      workspace: resolved.workspace,
      permission,
      mode,
      tools: reviewTools(allowExec),
      maxRounds,
      prompt,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(request.onEvent !== undefined ? { onEvent: request.onEvent } : {}),
    });
    const result = normalizeReviewResult(asked.result, {
      root: resolved.root,
      knownFiles: resolved.files,
    });
    const target: ReviewTarget = {
      kind: 'project',
      root: resolved.root,
      files: resolved.files,
      ...(resolved.truncated ? { truncated: true } : {}),
    };
    return persistResult({
      kind: 'project',
      target,
      result,
      runId: asked.runId,
      sessionId: asked.sessionId,
      workspaceId,
      format,
      usage: asked.usage,
    });
  }

  async function runPerFile(
    resolved: ResolvedReviewInput,
    request: ReviewRequest,
    mode: PermissionMode,
    format: 'markdown' | 'json',
    modelRef: string,
    maxRounds: number,
  ): Promise<ReviewRunResult> {
    const permission = permissionFor(resolved.workspace);
    const workspaceId = ensureWorkspaceId(resolved.workspace.rootReal);
    const allowExec = request.allowExec === true;
    const mergedFiles: ReviewResult['files'] = [];
    const usageParts: UsageSummary[] = [];
    let primaryRunId: string | undefined;
    let primarySessionId: string | undefined;
    let successCount = 0;
    let failureCount = 0;
    for (const file of resolved.files) {
      if (request.signal?.aborted) {
        throw new ReviewError('审查已取消', 'cancelled');
      }
      let session: SessionRecord;
      try {
        session = await createReviewSession(`审查：${file}`, modelRef, mode, workspaceId);
      } catch (error) {
        failureCount += 1;
        mergedFiles.push({
          file,
          findings: [],
          summary: buildPerFileFailureSummary(
            file,
            error instanceof Error ? error.message : String(error),
          ),
        });
        continue;
      }
      try {
        const read = readReviewFileContent({
          workspace: resolved.workspace,
          permission,
          sessionId: session.id,
          file,
          mode,
        });
        const prompt = buildInlineReviewPrompt({
          file,
          content: read.content,
          truncated: read.truncated,
          allowExec,
        });
        const asked = await askWithRetry({
          sessionId: session.id,
          workspace: resolved.workspace,
          permission,
          mode,
          tools: reviewTools(allowExec),
          maxRounds,
          prompt,
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
          ...(request.onEvent !== undefined ? { onEvent: request.onEvent } : {}),
        });
        const normalized = normalizeReviewResult(asked.result, { root: resolved.root });
        const matching = normalized.files.filter((entry) => entry.file === file);
        const entries = matching.length > 0 ? matching : normalized.files.slice(0, 1);
        if (entries.length === 0) {
          mergedFiles.push({
            file,
            findings: [],
            summary: normalized.summary,
          });
        } else {
          const findings = entries.flatMap((entry) =>
            entry.findings.map((finding) =>
              entry.file === file
                ? finding
                : finding.location.startsWith(`${entry.file}:`)
                  ? {
                      ...finding,
                      location: `${file}${finding.location.slice(entry.file.length)}`,
                    }
                  : finding,
            ),
          );
          const summaries = [
            ...new Set(entries.map((entry) => entry.summary).filter((summary) => summary.trim() !== '')),
          ];
          mergedFiles.push({
            file,
            findings,
            summary: summaries.join(' ') || normalized.summary,
          });
        }
        successCount += 1;
        usageParts.push(asked.usage);
        primaryRunId = primaryRunId ?? asked.runId;
        primarySessionId = primarySessionId ?? asked.sessionId;
      } catch (error) {
        if (error instanceof ReviewError && error.code === 'cancelled') {
          throw error;
        }
        failureCount += 1;
        mergedFiles.push({
          file,
          findings: [],
          summary: buildPerFileFailureSummary(
            file,
            error instanceof Error ? error.message : String(error),
          ),
        });
      }
    }
    if (successCount === 0 || primaryRunId === undefined || primarySessionId === undefined) {
      throw new ReviewError(
        `逐文件审查全部失败（${String(failureCount)} 个文件）`,
        'all_files_failed',
      );
    }
    const result: ReviewResult = {
      files: mergedFiles,
      summary: `逐文件隔离审查 ${String(resolved.files.length)} 个文件：成功 ${String(successCount)}，失败 ${String(failureCount)}。`,
    };
    const target: ReviewTarget = {
      kind: 'per-file',
      root: resolved.root,
      files: resolved.files,
      ...(resolved.truncated ? { truncated: true } : {}),
    };
    return persistResult({
      kind: 'per-file',
      target,
      result,
      runId: primaryRunId,
      sessionId: primarySessionId,
      workspaceId,
      format,
      usage: mergeUsage(usageParts),
    });
  }

  const runner: ReviewRunner = {
    async run(request) {
      try {
        const mode = request.permissionMode ?? 'auto';
        const format = request.format ?? 'markdown';
        const maxRounds = Math.min(
          50,
          Math.max(1, Math.floor(request.maxRounds ?? options.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS)),
        );
        const resolved = resolveReviewInputs({
          ...(request.paths !== undefined ? { paths: request.paths } : {}),
          ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
          cwd: request.cwd,
          ...(request.perFile !== undefined ? { perFile: request.perFile } : {}),
          dataDir,
          ...(options.appHome !== undefined ? { appHome: options.appHome } : {}),
          ...(request.maxFiles !== undefined
            ? { maxFiles: request.maxFiles }
            : options.maxFiles !== undefined
              ? { maxFiles: options.maxFiles }
              : {}),
          ...(request.maxTotalBytes !== undefined
            ? { maxTotalBytes: request.maxTotalBytes }
            : options.maxTotalBytes !== undefined
              ? { maxTotalBytes: options.maxTotalBytes }
              : {}),
        });
        const modelRef = resolveModelRef(request);
        if (resolved.kind === 'project') {
          return await runProject(resolved, request, mode, format, modelRef, maxRounds);
        }
        if (resolved.kind === 'per-file') {
          return await runPerFile(resolved, request, mode, format, modelRef, maxRounds);
        }
        return await runInlineOrStdin(resolved, request, mode, format, modelRef, maxRounds);
      } catch (error) {
        if (error instanceof ReviewError) {
          throw error;
        }
        if (request.signal?.aborted) {
          throw new ReviewError('审查已取消', 'cancelled', { cause: error });
        }
        throw new ReviewError(
          `审查执行失败：${error instanceof Error ? error.message : String(error)}`,
          'io_error',
          { cause: error },
        );
      }
    },
  };
  return runner;
}
