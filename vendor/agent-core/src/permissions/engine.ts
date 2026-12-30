import { randomUUID } from 'node:crypto';
import {
  PermissionRuleSchema,
  type Approval,
  type ApprovalDecision,
  type ApprovalDecidedBy,
  type ApprovalPreview,
  type ApprovalScope,
  type PermissionMode,
  type PermissionRule,
  type RiskLevel,
  type ToolKind,
} from '@cra2/protocol';
import type { ApprovalStore } from '../storage/approval-store.js';
import type { ResolvedWorkspacePath, Workspace } from '../workspace/workspace.js';
import { maskCredentialContent, maskSecrets, redactValue } from './redact.js';
import { classifyCommand, deriveCommandPattern, type CommandRisk } from './risk.js';
import { ruleMatches, type RuleMatchContext } from './rules.js';

export const DEFAULT_APPROVAL_TIMEOUT_MS = 600_000;
/** Maximum in-memory audit events retained per engine (oldest dropped first). */
export const DEFAULT_AUDIT_LOG_LIMIT = 500;

export type PermissionAuditType =
  | 'approval.requested'
  | 'approval.resolved'
  | 'approval.expired'
  | 'approval.cancelled'
  | 'permission.mode_changed'
  | 'permission.denied'
  | 'permission.allowed';

export interface PermissionAuditEvent {
  type: PermissionAuditType;
  ts: string;
  sessionId: string;
  runId?: string;
  data: Record<string, unknown>;
}

export type ApprovalErrorCode = 'not_found' | 'conflict' | 'store_missing' | 'invalid_decision';

/** Approval lifecycle failure (conflict maps to HTTP 409 in M5). */
export class ApprovalError extends Error {
  readonly code: ApprovalErrorCode;

  constructor(message: string, code: ApprovalErrorCode) {
    super(message);
    this.name = 'ApprovalError';
    this.code = code;
  }
}

export interface PermissionRequest {
  sessionId: string;
  runId?: string;
  toolCallId?: string;
  tool: string;
  kind: ToolKind;
  args?: unknown;
  purpose?: string;
  command?: string;
  cwd?: string;
  paths?: readonly ResolvedWorkspacePath[];
  preview?: ApprovalPreview;
  mode: PermissionMode;
}

export interface PermissionDecision {
  effect: 'allow' | 'ask' | 'deny';
  risk: { level: RiskLevel; reasons: string[] };
  reason?: string;
  rule?: PermissionRule;
}

export interface PermissionEngineOptions {
  store?: ApprovalStore;
  /** Project/global rules (workspace/global/once scopes). */
  rules?: readonly PermissionRule[];
  audit?: (event: PermissionAuditEvent) => void;
  /** Bound for the in-memory audit ring (default DEFAULT_AUDIT_LOG_LIMIT). */
  auditLogLimit?: number;
  clock?: () => Date;
  approvalTimeoutMs?: number;
  workspace?: Workspace;
}

export interface ResolveApprovalInput {
  allow: boolean;
  scope: ApprovalScope;
  reason?: string;
}

export interface PermissionEngine {
  evaluate(request: PermissionRequest): PermissionDecision;
  requestApproval(request: PermissionRequest, decision: PermissionDecision): Approval;
  resolveApproval(id: string, input: ResolveApprovalInput, decidedBy?: ApprovalDecidedBy): Approval;
  cancelPendingApprovals(filter: { sessionId?: string; runId?: string }): Approval[];
  expirePendingApprovals(now?: Date): Approval[];
  addSessionRule(sessionId: string, rule: PermissionRule): void;
  getSessionRules(sessionId: string): PermissionRule[];
  clearSessionRules(sessionId?: string): void;
  setMode(sessionId: string, from: PermissionMode, to: PermissionMode, changedBy: string): void;
  getAuditLog(): PermissionAuditEvent[];
}

const SCOPE_PRIORITY: Record<PermissionRule['scope'], number> = {
  workspace: 0,
  global: 1,
  once: 2,
  session: 3,
};

function sortRules(rules: readonly PermissionRule[]): PermissionRule[] {
  return [...rules].sort((a, b) => SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope]);
}

function defaultRiskFor(kind: ToolKind, credential: boolean, outside: boolean): { level: RiskLevel; reasons: string[] } {
  if (credential) {
    return { level: 'high', reasons: ['凭证类路径访问'] };
  }
  if (outside) {
    return { level: 'high', reasons: ['工作区外访问'] };
  }
  if (kind === 'mutate') {
    return { level: 'medium', reasons: ['文件修改'] };
  }
  if (kind === 'execute') {
    return { level: 'high', reasons: ['命令执行'] };
  }
  return { level: 'low', reasons: ['只读操作'] };
}

/**
 * Permission engine implementing the ask/auto/full matrix, rule priority
 * (hard deny > session allow > session deny > project/global > mode default),
 * credential/outside-workspace gates, persisted approvals and audit events
 * (Design §7).
 */
export function createPermissionEngine(options: PermissionEngineOptions = {}): PermissionEngine {
  const clock = options.clock ?? (() => new Date());
  const sessionRules = new Map<string, PermissionRule[]>();
  const auditLog: PermissionAuditEvent[] = [];
  const auditLogLimit = Math.max(
    1,
    Math.floor(options.auditLogLimit ?? DEFAULT_AUDIT_LOG_LIMIT),
  );
  const projectRules = sortRules(options.rules ?? []);

  function emit(
    type: PermissionAuditType,
    sessionId: string,
    data: Record<string, unknown>,
    runId?: string,
  ): void {
    const event: PermissionAuditEvent = {
      type,
      ts: clock().toISOString(),
      sessionId,
      ...(runId !== undefined ? { runId } : {}),
      data,
    };
    auditLog.push(event);
    if (auditLog.length > auditLogLimit) {
      auditLog.splice(0, auditLog.length - auditLogLimit);
    }
    options.audit?.(event);
  }

  function requireStore(): ApprovalStore {
    if (options.store === undefined) {
      throw new ApprovalError('未注入 ApprovalStore，无法创建或处理审批。', 'store_missing');
    }
    return options.store;
  }

  function evaluate(request: PermissionRequest): PermissionDecision {
    const paths = request.paths ?? [];
    const deniedPath = paths.find((item) => item.denied);
    if (deniedPath !== undefined) {
      const decision: PermissionDecision = {
        effect: 'deny',
        risk: { level: 'forbidden', reasons: [deniedPath.denyReason ?? '数据目录禁止访问'] },
        reason: deniedPath.denyReason ?? '数据目录禁止访问',
      };
      emit(
        'permission.denied',
        request.sessionId,
        { tool: request.tool, reason: decision.reason, risk: decision.risk },
        request.runId,
      );
      return decision;
    }
    const outsideFromPaths = paths.some((item) => !item.insideWorkspace);
    const credentialFromPaths = paths.some((item) => item.credential);

    let commandRisk: CommandRisk | undefined;
    if (request.kind === 'execute' || request.command !== undefined) {
      commandRisk = classifyCommand(request.command ?? '', {
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
        ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
      });
      if (commandRisk.level === 'forbidden') {
        const decision: PermissionDecision = {
          effect: 'deny',
          risk: { level: commandRisk.level, reasons: commandRisk.reasons },
          reason: commandRisk.reasons.join('；'),
        };
        emit(
          'permission.denied',
          request.sessionId,
          { tool: request.tool, reason: decision.reason, risk: decision.risk },
          request.runId,
        );
        return decision;
      }
    }

    // Command-level path gates stay active in every mode (including `full`):
    // `cat .env` and `cat /etc/passwd` need explicit rules just like file tools.
    const outsideWorkspace = outsideFromPaths || commandRisk?.outsideWorkspace === true;
    const credential = credentialFromPaths || commandRisk?.credential === true;

    const baseRisk: { level: RiskLevel; reasons: string[] } =
      commandRisk !== undefined
        ? {
            level: commandRisk.level === 'forbidden' ? 'high' : commandRisk.level,
            reasons: commandRisk.reasons,
          }
        : defaultRiskFor(request.kind, credential, outsideWorkspace);

    // Keep empty relative paths for outside-workspace targets: a pathGlob
    // allow rule must not match a multi-file request where another target
    // lacks a workspace-relative path (Design §7.2).
    const relativePaths = paths.map((item) => item.relativePath);
    const context: RuleMatchContext = {
      tool: request.tool,
      kind: request.kind,
      ...(request.command !== undefined ? { command: request.command } : {}),
      ...(commandRisk?.unparseable === true ? { commandUnparseable: true } : {}),
      ...(paths[0]?.relativePath !== undefined && paths[0].relativePath !== ''
        ? { relativePath: paths[0].relativePath }
        : {}),
      ...(relativePaths.length > 0 ? { relativePaths } : {}),
      outsideWorkspace,
      credential,
    };

    const finish = (decision: PermissionDecision): PermissionDecision => {
      if (decision.effect === 'deny') {
        emit(
          'permission.denied',
          request.sessionId,
          { tool: request.tool, reason: decision.reason, risk: decision.risk },
          request.runId,
        );
      } else if (decision.effect === 'allow') {
        emit(
          'permission.allowed',
          request.sessionId,
          { tool: request.tool, reason: decision.reason, risk: decision.risk },
          request.runId,
        );
      }
      return decision;
    };

    // Rule priority: session explicit allow > session explicit deny > project/global > mode default.
    const rulesForSession = sessionRules.get(request.sessionId) ?? [];
    const sessionAllow = rulesForSession.find(
      (rule) => rule.effect === 'allow' && ruleMatches(rule, context),
    );
    if (sessionAllow !== undefined) {
      return finish({
        effect: 'allow',
        risk: baseRisk,
        reason: '会话显式允许规则',
        rule: sessionAllow,
      });
    }
    const sessionDeny = rulesForSession.find(
      (rule) => rule.effect === 'deny' && ruleMatches(rule, context),
    );
    if (sessionDeny !== undefined) {
      return finish({
        effect: 'deny',
        risk: baseRisk,
        reason: '会话显式拒绝规则',
        rule: sessionDeny,
      });
    }
    const projectRule = projectRules.find((rule) => ruleMatches(rule, context));
    if (projectRule !== undefined) {
      if (projectRule.effect === 'allow') {
        return finish({ effect: 'allow', risk: baseRisk, reason: '项目/全局允许规则', rule: projectRule });
      }
      if (projectRule.effect === 'deny') {
        return finish({ effect: 'deny', risk: baseRisk, reason: '项目/全局拒绝规则', rule: projectRule });
      }
      return finish({ effect: 'ask', risk: baseRisk, reason: '规则要求审批', rule: projectRule });
    }

    // Mode defaults.
    if (outsideWorkspace) {
      return finish({
        effect: 'deny',
        risk: { level: 'high', reasons: ['工作区外访问需要显式允许规则（outsideWorkspace）'] },
        reason: '工作区外访问需要显式允许规则（outsideWorkspace）',
      });
    }
    if (credential) {
      return finish({
        effect: 'ask',
        risk: { level: 'high', reasons: ['凭证类路径访问需要审批'] },
        reason: '凭证类路径访问需要审批',
      });
    }
    switch (request.kind) {
      case 'read':
      case 'search':
      case 'plan':
        return finish({ effect: 'allow', risk: baseRisk, reason: '只读工具自动放行' });
      case 'memory':
        if (request.mode === 'ask') {
          return finish({ effect: 'ask', risk: baseRisk, reason: 'ask 模式需要确认记忆写入' });
        }
        return finish({ effect: 'allow', risk: baseRisk, reason: '记忆工具自动放行' });
      case 'mutate':
        if (request.mode === 'ask') {
          return finish({ effect: 'ask', risk: baseRisk, reason: 'ask 模式需要确认文件修改' });
        }
        return finish({ effect: 'allow', risk: baseRisk, reason: `${request.mode} 模式允许工作区内文件修改` });
      case 'execute': {
        const risk = commandRisk ?? { level: 'high' as RiskLevel, reasons: ['缺少命令'] };
        if (request.mode === 'ask') {
          return finish({ effect: 'ask', risk, reason: 'ask 模式需要确认命令执行' });
        }
        if (request.mode === 'full') {
          if (commandRisk?.unparseable === true) {
            return finish({
              effect: 'ask',
              risk,
              reason: '无法可靠解析的复合命令需要显式审批',
            });
          }
          return finish({ effect: 'allow', risk, reason: 'full 模式允许普通命令' });
        }
        if (risk.level === 'low') {
          return finish({ effect: 'allow', risk, reason: 'auto 模式允许低风险命令' });
        }
        return finish({ effect: 'ask', risk, reason: `auto 模式需要审批${risk.level === 'high' ? '高风险' : '中风险'}命令` });
      }
    }
  }

  function requestApproval(request: PermissionRequest, decision: PermissionDecision): Approval {
    const store = requireStore();
    const paths = request.paths ?? [];
    // A command can touch credential paths even when its cwd/path arguments do
    // not (e.g. `cat .env`); recompute the command-level credential flag so
    // persisted approval command/args/preview are masked consistently.
    let commandCredential = false;
    if (request.kind === 'execute' || request.command !== undefined) {
      try {
        commandCredential =
          classifyCommand(request.command ?? '', {
            ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
            ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
          }).credential === true;
      } catch {
        commandCredential = false;
      }
    }
    const credential = paths.some((item) => item.credential) || commandCredential;
    const riskLevel: 'low' | 'medium' | 'high' =
      decision.risk.level === 'forbidden' ? 'high' : decision.risk.level;
    const reasons = decision.risk.reasons.length > 0 ? decision.risk.reasons : ['需要审批'];
    // Paths/arguments keep their shape (needed for audit) while secret-like
    // values are masked; credential preview content masks every value.
    const redactedArgs = redactValue(request.args ?? null, credential, ['path', 'cwd']);
    let preview: ApprovalPreview | undefined;
    if (request.preview !== undefined) {
      const masked = maskSecrets(request.preview.content);
      preview = {
        kind: request.preview.kind,
        content: credential ? maskCredentialContent(masked) : masked,
      };
    }
    const command =
      request.command !== undefined
        ? credential
          ? maskCredentialContent(maskSecrets(request.command))
          : maskSecrets(request.command)
        : undefined;
    const approval: Approval = {
      id: randomUUID(),
      sessionId: request.sessionId,
      runId: request.runId ?? 'run_unknown',
      toolCallId: request.toolCallId ?? randomUUID(),
      tool: request.tool,
      args: redactedArgs,
      ...(request.purpose !== undefined ? { purpose: maskSecrets(request.purpose) } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(preview !== undefined ? { preview } : {}),
      risk: { level: riskLevel, reasons },
      status: 'pending',
      createdAt: clock().toISOString(),
      timeoutMs: options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    };
    const created = store.create(approval);
    emit(
      'approval.requested',
      request.sessionId,
      {
        approvalId: created.id,
        tool: created.tool,
        risk: created.risk,
        ...(created.command !== undefined ? { command: created.command } : {}),
      },
      request.runId,
    );
    return created;
  }

  function deriveRuleFromApproval(approval: Approval): PermissionRule | undefined {
    if (approval.tool === 'run_command' && approval.command !== undefined) {
      // Masked (credential-touching) commands must not become session patterns.
      if (approval.command.includes('***')) {
        return undefined;
      }
      return PermissionRuleSchema.parse({
        tools: ['run_command'],
        commandPattern: deriveCommandPattern(approval.command),
        effect: 'allow',
        scope: 'session',
      });
    }
    const args =
      typeof approval.args === 'object' && approval.args !== null
        ? (approval.args as Record<string, unknown>)
        : {};
    const pathArg = typeof args.path === 'string' ? args.path : undefined;
    if (pathArg === undefined || options.workspace === undefined) {
      // Never derive a tool-wide session allow rule without a concrete path.
      return undefined;
    }
    try {
      const resolved = options.workspace.resolve(pathArg);
      if (!resolved.insideWorkspace || resolved.relativePath === '') {
        // Outside-workspace approvals stay one-shot; no tool-wide rule.
        return undefined;
      }
      return PermissionRuleSchema.parse({
        tools: [approval.tool],
        pathGlob: resolved.relativePath,
        ...(resolved.credential ? { credential: true } : {}),
        effect: 'allow',
        scope: 'session',
      });
    } catch {
      return undefined;
    }
  }

  function addSessionRule(sessionId: string, rule: PermissionRule): void {
    const parsed = PermissionRuleSchema.parse(rule);
    const existing = sessionRules.get(sessionId) ?? [];
    existing.push(parsed);
    sessionRules.set(sessionId, existing);
  }

  const engine: PermissionEngine = {
    evaluate,
    requestApproval,
    resolveApproval(id, input, decidedBy = 'user') {
      const store = requireStore();
      const existing = store.get(id);
      if (existing === undefined) {
        throw new ApprovalError(`审批不存在：${id}`, 'not_found');
      }
      if (existing.status !== 'pending') {
        throw new ApprovalError(`审批已处理（当前状态：${existing.status}），不能重复决定。`, 'conflict');
      }
      const decision: ApprovalDecision = {
        allow: input.allow,
        scope: input.scope,
        decidedBy,
        ...(input.reason !== undefined && input.reason !== ''
          ? { reason: maskSecrets(input.reason) }
          : {}),
      };
      const updated = store.decide(id, decision, clock().toISOString());
      if (updated === undefined) {
        throw new ApprovalError('审批已被其他请求处理，请刷新后重试。', 'conflict');
      }
      if (input.allow && input.scope === 'session_pattern') {
        const derivedRule = deriveRuleFromApproval(existing);
        if (derivedRule !== undefined) {
          addSessionRule(existing.sessionId, derivedRule);
        }
      }
      emit(
        'approval.resolved',
        existing.sessionId,
        {
          approvalId: id,
          allow: input.allow,
          scope: input.scope,
          decidedBy,
          ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        },
        existing.runId,
      );
      return updated;
    },
    cancelPendingApprovals(filter) {
      const store = requireStore();
      const cancelled = store.cancelPending(filter, clock().toISOString());
      for (const approval of cancelled) {
        emit(
          'approval.cancelled',
          approval.sessionId,
          { approvalId: approval.id, tool: approval.tool },
          approval.runId,
        );
      }
      return cancelled;
    },
    expirePendingApprovals(now) {
      const store = requireStore();
      const expired = store.expirePending(now ?? clock());
      for (const approval of expired) {
        emit(
          'approval.expired',
          approval.sessionId,
          { approvalId: approval.id, tool: approval.tool },
          approval.runId,
        );
      }
      return expired;
    },
    addSessionRule,
    getSessionRules(sessionId) {
      return [...(sessionRules.get(sessionId) ?? [])];
    },
    clearSessionRules(sessionId) {
      if (sessionId === undefined) {
        sessionRules.clear();
      } else {
        sessionRules.delete(sessionId);
      }
    },
    setMode(sessionId, from, to, changedBy) {
      emit('permission.mode_changed', sessionId, { from, to, changedBy });
    },
    getAuditLog() {
      return [...auditLog];
    },
  };
  return engine;
}
