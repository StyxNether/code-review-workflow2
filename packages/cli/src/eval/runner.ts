import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ScriptedChatModel,
  VersionStore,
  closeSqliteOwner,
  createFakeCoreRuntime,
  getBuiltinTemplate,
  getSqliteOwner,
  listIndexedWorkLogs,
  loadWorkflowRegistry,
  migrateSqliteSchema,
  parseWorkLogRecord,
  parseWorkflowDocument,
  parseWorkflowSpec,
  resolveStateDeclarations,
  resumeWorkflow,
  runWorkflow,
  validateFixResult,
  validateReviewResult,
  validateWorkflowSpec,
  type RunWorkflowResult,
  type ScriptedModelEntry,
  type WorkLogRecord,
  type WorkflowSpec,
} from '@crw2/workflow';
import type {
  EvalCaseDefinition,
  EvalCaseReport,
  EvalCheckResult,
  EvalReport,
  EvalTraceSummary,
  EvalUsageSummary,
} from './types.js';

interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cachedUnknownCases: number;
  entries: number;
  entriesWithCached: number;
}

function addCheck(
  checks: EvalCheckResult[],
  name: string,
  passed: boolean,
  detail: string,
): void {
  checks.push({ name, passed, detail });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface ContractStateKeys {
  readonly findingsKey?: string;
  readonly fixesKey?: string;
}

/** Resolves the final findings/fixes state keys declared by the Spec. */
function resolveContractStateKeys(spec: WorkflowSpec): ContractStateKeys {
  const declarations = [...resolveStateDeclarations(spec).values()];
  const findingsKeys = declarations.filter((item) => item.type === 'findings').map((item) => item.key);
  const fixesKeys = declarations.filter((item) => item.type === 'fixes').map((item) => item.key);
  const pick = (keys: readonly string[], preferred: readonly string[]): string | undefined => {
    for (const key of preferred) {
      if (keys.includes(key)) return key;
    }
    return keys.length === 1 ? keys[0] : undefined;
  };
  return {
    findingsKey: pick(findingsKeys, ['review_result', 'review', 'merged_review']),
    fixesKey: pick(fixesKeys, ['fixes', 'fix_result']),
  };
}

/** Returns an error detail when `actual` does not contain expected subset, else undefined. */
function matchSubset(actual: unknown, expected: unknown, where: string): string | undefined {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${where} 期望数组，实际 ${JSON.stringify(actual)}`;
    if (actual.length !== expected.length) {
      return `${where} 数组长度不一致（期望 ${String(expected.length)}，实际 ${String(actual.length)}）`;
    }
    for (let index = 0; index < expected.length; index += 1) {
      const mismatch = matchSubset(actual[index], expected[index], `${where}[${String(index)}]`);
      if (mismatch !== undefined) return mismatch;
    }
    return undefined;
  }
  if (isRecord(expected)) {
    if (!isRecord(actual)) return `${where} 期望对象，实际 ${JSON.stringify(actual)}`;
    for (const [key, value] of Object.entries(expected)) {
      if (!(key in actual)) return `${where}.${key} 缺失`;
      const mismatch = matchSubset(actual[key], value, `${where}.${key}`);
      if (mismatch !== undefined) return mismatch;
    }
    return undefined;
  }
  if (!Object.is(actual, expected)) {
    return `${where} 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`;
  }
  return undefined;
}

function collectUsage(workLogs: readonly WorkLogRecord[]): UsageTotals {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  let entriesWithCached = 0;
  for (const log of workLogs) {
    for (const entry of log.usage) {
      calls += 1;
      inputTokens += entry.input;
      outputTokens += entry.output;
      if (entry.cachedTokens !== undefined) {
        cachedTokens = (cachedTokens ?? 0) + entry.cachedTokens;
        entriesWithCached += 1;
      }
    }
  }
  return {
    calls,
    inputTokens,
    outputTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    cachedUnknownCases: calls - entriesWithCached,
    entries: calls,
    entriesWithCached,
  };
}

function toUsageSummary(totals: UsageTotals): EvalUsageSummary {
  return {
    calls: totals.calls,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    ...(totals.cachedTokens !== undefined ? { cachedTokens: totals.cachedTokens } : {}),
    ...(totals.cachedTokens !== undefined && totals.inputTokens > 0
      ? { cacheHitRate: Math.min(1, totals.cachedTokens / totals.inputTokens) }
      : {}),
    ...(totals.entries > totals.entriesWithCached
      ? { cachedUnknownCases: totals.entries - totals.entriesWithCached }
      : {}),
  };
}

function emptyUsageSummary(): EvalUsageSummary {
  return { calls: 0, inputTokens: 0, outputTokens: 0 };
}

function collectTrace(
  workLogs: readonly WorkLogRecord[],
  modelCalls: number,
): { summary: EvalTraceSummary; toolNames: string[] } {
  const toolNames = new Set<string>();
  let toolEventCount = 0;
  const nodeWorkLogs: Record<string, number> = {};
  let deniedApprovalDecisions = 0;
  for (const log of workLogs) {
    nodeWorkLogs[log.nodeId] = (nodeWorkLogs[log.nodeId] ?? 0) + 1;
    for (const event of log.toolEvents) {
      toolNames.add(event.name);
      toolEventCount += 1;
    }
    for (const decision of log.decisions) {
      if (
        (decision.kind === 'approval' || decision.kind === 'human_approval') &&
        (decision.outcome === 'deny' || decision.outcome === 'denied')
      ) {
        deniedApprovalDecisions += 1;
      }
    }
  }
  return {
    summary: {
      modelCalls,
      toolNames: [...toolNames].sort(),
      toolEventCount,
      workLogCount: workLogs.length,
      nodeWorkLogs,
      deniedApprovalDecisions,
    },
    toolNames: [...toolNames].sort(),
  };
}

/** Collects the root run's work logs plus every descendant run's work logs. */
function collectRunTreeWorkLogs(
  owner: ReturnType<typeof getSqliteOwner>,
  rootRunId: string,
  rootLogs: readonly WorkLogRecord[],
): WorkLogRecord[] {
  const records: WorkLogRecord[] = [...rootLogs];
  const visited = new Set<string>([rootRunId]);
  let frontier = [rootRunId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const parentId of frontier) {
      const rows = owner
        .prepare('SELECT id FROM runs WHERE parent_run_id = ? ORDER BY id ASC')
        .all(parentId) as Array<{ id: string }>;
      for (const row of rows) {
        if (visited.has(row.id)) continue;
        visited.add(row.id);
        next.push(row.id);
        for (const logRow of listIndexedWorkLogs(owner, row.id)) {
          try {
            records.push(parseWorkLogRecord(JSON.parse(logRow.recordJson)));
          } catch {
            // Ignore corrupt projection rows; SQLite authority remains intact.
          }
        }
      }
    }
    frontier = next;
  }
  return records;
}

function evaluateCaseChecks(
  definition: EvalCaseDefinition,
  result: RunWorkflowResult,
  model: ScriptedChatModel,
  owner: ReturnType<typeof getSqliteOwner>,
  spec: WorkflowSpec,
  workLogs: readonly WorkLogRecord[],
): { checks: EvalCheckResult[]; usage: EvalUsageSummary; trace: EvalTraceSummary } {
  const checks: EvalCheckResult[] = [];
  const expect = definition.expect;
  const state = result.state as Record<string, unknown>;
  const contractKeys = resolveContractStateKeys(spec);

  if (expect.status !== undefined) {
    addCheck(
      checks,
      'status',
      result.status === expect.status,
      `期望 ${expect.status}，实际 ${result.status}`,
    );
  }
  if (expect.blockingCount !== undefined) {
    const actual = typeof state.blockingCount === 'number' ? state.blockingCount : undefined;
    addCheck(
      checks,
      'blockingCount',
      actual === expect.blockingCount,
      `期望 ${String(expect.blockingCount)}，实际 ${actual === undefined ? '缺失' : String(actual)}`,
    );
  }
  if (expect.state !== undefined) {
    for (const [key, value] of Object.entries(expect.state)) {
      const mismatch = matchSubset(state[key], value, `state.${key}`);
      addCheck(checks, `state.${key}`, mismatch === undefined, mismatch ?? '匹配');
    }
  }
  if (expect.versions !== undefined) {
    const actual = result.versions.map((version) => version.versionName);
    addCheck(
      checks,
      'versions',
      JSON.stringify(actual) === JSON.stringify(expect.versions),
      `期望 ${JSON.stringify(expect.versions)}，实际 ${JSON.stringify(actual)}`,
    );
  }
  if (expect.versionsInclude !== undefined) {
    const actual = result.versions.map((version) => version.versionName);
    const missing = expect.versionsInclude.filter((name) => !actual.includes(name));
    addCheck(
      checks,
      'versionsInclude',
      missing.length === 0,
      missing.length === 0 ? `包含 ${expect.versionsInclude.join(', ')}` : `缺少版本：${missing.join(', ')}`,
    );
  }
  if (expect.findingsCount !== undefined) {
    const findingsKey = contractKeys.findingsKey;
    const review = findingsKey !== undefined ? state[findingsKey] : undefined;
    const findings =
      isRecord(review) && Array.isArray(review.findings) ? review.findings.length : undefined;
    addCheck(
      checks,
      'findingsCount',
      findings === expect.findingsCount,
      findings === undefined
        ? `期望 ${String(expect.findingsCount)}，实际缺失（${findingsKey !== undefined ? `state.${findingsKey}` : '未声明 findings 状态键'}）`
        : `期望 ${String(expect.findingsCount)}，实际 ${String(findings)}`,
    );
  }
  if (expect.fixesCount !== undefined) {
    const fixesKey = contractKeys.fixesKey;
    const fixesState = fixesKey !== undefined ? state[fixesKey] : undefined;
    const fixes =
      isRecord(fixesState) && Array.isArray(fixesState.fixes) ? fixesState.fixes.length : undefined;
    addCheck(
      checks,
      'fixesCount',
      fixes === expect.fixesCount,
      fixes === undefined
        ? `期望 ${String(expect.fixesCount)}，实际缺失（${fixesKey !== undefined ? `state.${fixesKey}` : '未声明 fixes 状态键'}）`
        : `期望 ${String(expect.fixesCount)}，实际 ${String(fixes)}`,
    );
  }

  // Artifact manifests: every returned version must read back with matching hash.
  const versionStore = new VersionStore({ runDir: result.runDir, runId: result.runId, owner });
  const manifestErrors: string[] = [];
  for (const version of result.versions) {
    try {
      const read = versionStore.readVersion(version.versionName);
      if (read === undefined) {
        manifestErrors.push(`${version.versionName} 缺失`);
      } else if (
        read.manifest.fingerprint !== version.fingerprint ||
        read.manifest.fingerprint !== version.manifest.fingerprint
      ) {
        manifestErrors.push(`${version.versionName} fingerprint 不一致`);
      }
    } catch (error) {
      manifestErrors.push(
        `${version.versionName} 读取失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  addCheck(
    checks,
    'artifacts.manifests',
    manifestErrors.length === 0,
    manifestErrors.length === 0
      ? `${String(result.versions.length)} 个版本 manifest/指纹一致`
      : manifestErrors.join('; '),
  );

  if (expect.files !== undefined) {
    for (const [versionName, files] of Object.entries(expect.files)) {
      let versionRead: ReturnType<VersionStore['readVersion']>;
      try {
        versionRead = versionStore.readVersion(versionName);
      } catch (error) {
        versionRead = undefined;
        for (const filePath of Object.keys(files)) {
          addCheck(
            checks,
            `files.${versionName}.${filePath}`,
            false,
            `版本 ${versionName} 读取失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        continue;
      }
      if (versionRead === undefined) {
        for (const filePath of Object.keys(files)) {
          addCheck(checks, `files.${versionName}.${filePath}`, false, `版本不存在：${versionName}`);
        }
        continue;
      }
      for (const [filePath, expectation] of Object.entries(files)) {
        const buffer = versionRead.files.get(filePath);
        const exists = buffer !== undefined;
        const problems: string[] = [];
        if (expectation.exists !== undefined && expectation.exists !== exists) {
          problems.push(`exists 期望 ${String(expectation.exists)}，实际 ${String(exists)}`);
        }
        if (expectation.exists !== false && !exists) {
          problems.push('文件不存在');
        }
        if (exists) {
          const content = buffer!.toString('utf8');
          if (expectation.equals !== undefined && content !== expectation.equals) {
            problems.push('内容不等于期望值');
          }
          if (expectation.contains !== undefined && !content.includes(expectation.contains)) {
            problems.push(`未包含 ${JSON.stringify(expectation.contains)}`);
          }
          if (expectation.notContains !== undefined && content.includes(expectation.notContains)) {
            problems.push(`不应包含 ${JSON.stringify(expectation.notContains)}`);
          }
        }
        addCheck(
          checks,
          `files.${versionName}.${filePath}`,
          problems.length === 0,
          problems.length === 0 ? '满足文件断言' : problems.join('; '),
        );
      }
    }
  }

  if (expect.contracts !== undefined) {
    if (expect.contracts.reviewResult !== undefined) {
      const findingsKey = contractKeys.findingsKey;
      const present = findingsKey !== undefined && findingsKey in state;
      const validation = present
        ? validateReviewResult(state[findingsKey!])
        : {
            ok: false,
            errors: [findingsKey !== undefined ? `state.${findingsKey} 缺失` : '未声明 findings 状态键'],
          };
      const expectValid = expect.contracts.reviewResult;
      const contractValid = present && validation.ok;
      const detail = validation.ok ? 'review_result 契约有效' : validation.errors.join('; ');
      addCheck(
        checks,
        'contracts.reviewResult',
        expectValid ? contractValid : !contractValid,
        expectValid
          ? detail
          : contractValid
            ? `期望 review_result 契约无效，但 state.${findingsKey ?? ''} 契约有效`
            : 'review_result 契约无效（符合期望）',
      );
    }
    if (expect.contracts.fixResult !== undefined) {
      const fixesKey = contractKeys.fixesKey;
      const present = fixesKey !== undefined && fixesKey in state;
      const validation = present
        ? validateFixResult(state[fixesKey!])
        : {
            ok: false,
            errors: [fixesKey !== undefined ? `state.${fixesKey} 缺失` : '未声明 fixes 状态键'],
          };
      const expectValid = expect.contracts.fixResult;
      const contractValid = present && validation.ok;
      const detail = validation.ok ? 'fix_result 契约有效' : validation.errors.join('; ');
      addCheck(
        checks,
        'contracts.fixResult',
        expectValid ? contractValid : !contractValid,
        expectValid
          ? detail
          : contractValid
            ? `期望 fix_result 契约无效，但 state.${fixesKey ?? ''} 契约有效`
            : 'fix_result 契约无效（符合期望）',
      );
    }
    if (expect.contracts.stateKeys !== undefined) {
      for (const key of expect.contracts.stateKeys) {
        addCheck(checks, `contracts.stateKeys.${key}`, key in state, key in state ? '存在' : '缺失');
      }
    }
  }

  const { summary: trace, toolNames } = collectTrace(workLogs, model.callCount);
  const usageTotals = collectUsage(workLogs);
  const usage = toUsageSummary(usageTotals);

  if (expect.trajectory !== undefined) {
    const trajectory = expect.trajectory;
    if (trajectory.modelCalls !== undefined) {
      addCheck(
        checks,
        'trajectory.modelCalls',
        trace.modelCalls === trajectory.modelCalls,
        `期望 ${String(trajectory.modelCalls)}，实际 ${String(trace.modelCalls)}`,
      );
    }
    if (trajectory.minModelCalls !== undefined) {
      addCheck(
        checks,
        'trajectory.minModelCalls',
        trace.modelCalls >= trajectory.minModelCalls,
        `期望 >= ${String(trajectory.minModelCalls)}，实际 ${String(trace.modelCalls)}`,
      );
    }
    if (trajectory.maxModelCalls !== undefined) {
      addCheck(
        checks,
        'trajectory.maxModelCalls',
        trace.modelCalls <= trajectory.maxModelCalls,
        `期望 <= ${String(trajectory.maxModelCalls)}，实际 ${String(trace.modelCalls)}`,
      );
    }
    if (trajectory.requiredTools !== undefined) {
      const missing = trajectory.requiredTools.filter((name) => !toolNames.includes(name));
      addCheck(
        checks,
        'trajectory.requiredTools',
        missing.length === 0,
        missing.length === 0 ? `包含 ${trajectory.requiredTools.join(', ')}` : `缺少工具：${missing.join(', ')}`,
      );
    }
    if (trajectory.allowedTools !== undefined) {
      const extra = toolNames.filter((name) => !trajectory.allowedTools!.includes(name));
      addCheck(
        checks,
        'trajectory.allowedTools',
        extra.length === 0,
        extra.length === 0 ? `工具均在白名单：${toolNames.join(', ') || '无'}` : `出现未允许工具：${extra.join(', ')}`,
      );
    }
    if (trajectory.forbiddenTools !== undefined) {
      const used = trajectory.forbiddenTools.filter((name) => toolNames.includes(name));
      addCheck(
        checks,
        'trajectory.forbiddenTools',
        used.length === 0,
        used.length === 0 ? '未使用禁用工具' : `使用了禁用工具：${used.join(', ')}`,
      );
    }
    if (trajectory.toolEventCount !== undefined) {
      addCheck(
        checks,
        'trajectory.toolEventCount',
        trace.toolEventCount === trajectory.toolEventCount,
        `期望 ${String(trajectory.toolEventCount)}，实际 ${String(trace.toolEventCount)}`,
      );
    }
    if (trajectory.minToolEvents !== undefined) {
      addCheck(
        checks,
        'trajectory.minToolEvents',
        trace.toolEventCount >= trajectory.minToolEvents,
        `期望 >= ${String(trajectory.minToolEvents)}，实际 ${String(trace.toolEventCount)}`,
      );
    }
    if (trajectory.maxToolEvents !== undefined) {
      addCheck(
        checks,
        'trajectory.maxToolEvents',
        trace.toolEventCount <= trajectory.maxToolEvents,
        `期望 <= ${String(trajectory.maxToolEvents)}，实际 ${String(trace.toolEventCount)}`,
      );
    }
    if (trajectory.nodeWorkLogs !== undefined) {
      for (const [nodeId, expectedCount] of Object.entries(trajectory.nodeWorkLogs)) {
        const actual = trace.nodeWorkLogs[nodeId] ?? 0;
        addCheck(
          checks,
          `trajectory.nodeWorkLogs.${nodeId}`,
          actual === expectedCount,
          `期望 ${String(expectedCount)}，实际 ${String(actual)}`,
        );
      }
    }
    if (trajectory.maxAttemptsPerNode !== undefined) {
      // Count distinct attemptKey values; an interrupted human_approval attempt
      // has an interrupted + final WorkLog record for the same attemptKey.
      const attemptsByExecution = new Map<string, Set<string>>();
      for (const log of workLogs) {
        const key = `${log.nodeId}|${log.executionKey}`;
        const attempts = attemptsByExecution.get(key) ?? new Set<string>();
        attempts.add(log.attemptKey);
        attemptsByExecution.set(key, attempts);
      }
      const offenders = [...attemptsByExecution.entries()].filter(
        ([, attempts]) => attempts.size > trajectory.maxAttemptsPerNode!,
      );
      addCheck(
        checks,
        'trajectory.maxAttemptsPerNode',
        offenders.length === 0,
        offenders.length === 0
          ? `每节点单次执行尝试数 <= ${String(trajectory.maxAttemptsPerNode)}`
          : `超过上限：${offenders.map(([key, attempts]) => `${key}=${String(attempts.size)}`).join(', ')}`,
      );
    }
    if (trajectory.noDuplicateConsecutiveModelCalls !== undefined) {
      const duplicates: number[] = [];
      for (let index = 1; index < model.requests.length; index += 1) {
        if (JSON.stringify(model.requests[index]) === JSON.stringify(model.requests[index - 1])) {
          duplicates.push(index);
        }
      }
      const expectNoDuplicates = trajectory.noDuplicateConsecutiveModelCalls === true;
      addCheck(
        checks,
        'trajectory.noDuplicateConsecutiveModelCalls',
        expectNoDuplicates ? duplicates.length === 0 : duplicates.length > 0,
        expectNoDuplicates
          ? duplicates.length === 0
            ? '无相邻重复模型请求'
            : `存在相邻重复请求索引：${duplicates.map(String).join(', ')}`
          : duplicates.length > 0
            ? `存在相邻重复请求索引：${duplicates.map(String).join(', ')}`
            : '期望存在相邻重复模型请求，实际没有',
      );
    }
    if (trajectory.deniedApprovalDecisions !== undefined) {
      addCheck(
        checks,
        'trajectory.deniedApprovalDecisions',
        trace.deniedApprovalDecisions === trajectory.deniedApprovalDecisions,
        `期望 ${String(trajectory.deniedApprovalDecisions)}，实际 ${String(trace.deniedApprovalDecisions)}`,
      );
    }
  }

  if (expect.usage !== undefined) {
    const usageExpect = expect.usage;
    const cachedUnknown = usageTotals.cachedUnknownCases;
    const compareExact = (name: string, expected: number | undefined, actual: number | undefined): void => {
      if (expected === undefined) return;
      addCheck(
        checks,
        `usage.${name}`,
        actual === expected,
        `期望 ${String(expected)}，实际 ${actual === undefined ? '未知' : String(actual)}`,
      );
    };
    const compareMin = (name: string, expected: number | undefined, actual: number | undefined): void => {
      if (expected === undefined) return;
      addCheck(
        checks,
        `usage.${name}`,
        actual !== undefined && actual >= expected,
        `期望 >= ${String(expected)}，实际 ${actual === undefined ? '未知' : String(actual)}`,
      );
    };
    const compareMax = (name: string, expected: number | undefined, actual: number | undefined): void => {
      if (expected === undefined) return;
      addCheck(
        checks,
        `usage.${name}`,
        actual !== undefined && actual <= expected,
        `期望 <= ${String(expected)}，实际 ${actual === undefined ? '未知' : String(actual)}`,
      );
    };
    compareExact('calls', usageExpect.calls, usage.calls);
    compareMin('minCalls', usageExpect.minCalls, usage.calls);
    compareMax('maxCalls', usageExpect.maxCalls, usage.calls);
    compareExact('inputTokens', usageExpect.inputTokens, usage.inputTokens);
    compareMin('minInputTokens', usageExpect.minInputTokens, usage.inputTokens);
    compareMax('maxInputTokens', usageExpect.maxInputTokens, usage.inputTokens);
    compareExact('outputTokens', usageExpect.outputTokens, usage.outputTokens);
    compareMin('minOutputTokens', usageExpect.minOutputTokens, usage.outputTokens);
    compareMax('maxOutputTokens', usageExpect.maxOutputTokens, usage.outputTokens);
    if (usageExpect.cachedTokens !== undefined) {
      // Exact cached-token assertions must not pass on a partial sum when some
      // calls lacked cache metadata.
      const actualDetail =
        usage.cachedTokens === undefined ? '未知' : String(usage.cachedTokens);
      const pass = cachedUnknown === 0 && usage.cachedTokens === usageExpect.cachedTokens;
      addCheck(
        checks,
        'usage.cachedTokens',
        pass,
        cachedUnknown > 0
          ? `期望 ${String(usageExpect.cachedTokens)}，实际部分和 ${actualDetail}；${String(cachedUnknown)} 次调用缺少 cachedTokens 元数据（未知），无法精确断言`
          : `期望 ${String(usageExpect.cachedTokens)}，实际 ${actualDetail}`,
      );
    }
    compareMin('minCachedTokens', usageExpect.minCachedTokens, usage.cachedTokens);
    compareMax('maxCachedTokens', usageExpect.maxCachedTokens, usage.cachedTokens);
    compareMin('minCacheHitRate', usageExpect.minCacheHitRate, usage.cacheHitRate);
    compareMax('maxCacheHitRate', usageExpect.maxCacheHitRate, usage.cacheHitRate);
  }

  return { checks, usage, trace };
}

const EMPTY_TRACE: EvalTraceSummary = {
  modelCalls: 0,
  toolNames: [],
  toolEventCount: 0,
  workLogCount: 0,
  nodeWorkLogs: {},
  deniedApprovalDecisions: 0,
};

interface EvalRunOptions {
  readonly clock?: () => Date;
}

/**
 * Loads and validates an eval Spec file with sibling custom workflows from the
 * same directory registered as `knownTemplates`, so a custom eval Spec can
 * reference other custom workflows via subworkflow.specRef/orchestration.
 */
export function loadEvalSpecContext(specPath: string): {
  readonly spec: WorkflowSpec;
  readonly knownTemplates: Readonly<Record<string, WorkflowSpec>>;
} {
  const filePath = path.resolve(specPath);
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(
      `无法读取 Spec 文件 ${specPath}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // loadWorkflowRegistry only scans regular top-level files (symlinks skipped)
  // and performs two-pass validation, so sibling custom workflows compose.
  const registry = loadWorkflowRegistry({ workflowsDir: path.dirname(filePath) });
  if (registry.errors.length > 0) {
    const details = registry.errors
      .map((issue) => `${issue.file}: ${issue.errors.join('; ')}`)
      .join(' | ');
    throw new Error(
      `Spec 文件无效 ${specPath}：同目录工作流注册表错误：${details}`,
    );
  }
  let raw: unknown;
  try {
    raw = parseWorkflowDocument(text, filePath);
  } catch (error) {
    throw new Error(
      `Spec 文件无效 ${specPath}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const spec = parseWorkflowSpec(raw, { knownTemplates: registry.knownTemplates });
    const validation = validateWorkflowSpec(spec, { knownTemplates: registry.knownTemplates });
    if (!validation.valid) {
      throw new Error(validation.errors.join('; '));
    }
    return { spec, knownTemplates: registry.knownTemplates };
  } catch (error) {
    throw new Error(
      `Spec 文件无效 ${specPath}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function loadEvalSpecFile(specPath: string): WorkflowSpec {
  return loadEvalSpecContext(specPath).spec;
}

function resolveCaseSpec(definition: EvalCaseDefinition): {
  readonly spec: WorkflowSpec;
  readonly knownTemplates?: Readonly<Record<string, WorkflowSpec>>;
} {
  if (definition.spec !== undefined) {
    return loadEvalSpecContext(definition.spec);
  }
  const workflow = definition.workflow;
  if (workflow === undefined) throw new Error('评测用例缺少 workflow/spec');
  const template = getBuiltinTemplate(workflow);
  if (template === undefined) {
    throw new Error(`工作流不存在：${workflow}`);
  }
  return { spec: template };
}

async function runOneCase(
  definition: EvalCaseDefinition,
  options: EvalRunOptions,
): Promise<EvalCaseReport> {
  const started = Date.now();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-eval-'));
  const dbPath = path.join(tempDir, 'db.sqlite');
  const runsRoot = path.join(tempDir, 'runs');
  let traces: EvalTraceSummary = EMPTY_TRACE;
  let usage: EvalUsageSummary = emptyUsageSummary();
  let checks: EvalCheckResult[] = [];
  let error: string | undefined;
  try {
    const owner = getSqliteOwner(dbPath);
    migrateSqliteSchema(owner);
    try {
      const model = new ScriptedChatModel(
        definition.model.steps as unknown as readonly ScriptedModelEntry[],
      );
      const core = createFakeCoreRuntime({ llm: model, appHome: tempDir });
      const resolved = resolveCaseSpec(definition);
      const spec = resolved.spec;
      const knownTemplates = resolved.knownTemplates;
      const input: Record<string, unknown> = { ...definition.input };
      const declarations = resolveStateDeclarations(spec);
      let seedFiles: { targetName: string; files: { path: string; content: string }[] }[] | undefined;
      if (definition.files !== undefined) {
        const files = Object.entries(definition.files).map(([filePath, content]) => ({
          path: filePath,
          content,
        }));
        seedFiles = [{ targetName: 'code_base', files }];
        if (input.input_kind === undefined && declarations.has('input_kind')) {
          input.input_kind = 'existing';
        }
        if (input.code_ref === undefined && declarations.has('code_ref')) {
          input.code_ref = { kind: 'version', ref: 'code_base' };
        }
      }
      const approvalDecisions = definition.approvalDecisions ?? [];
      const interactive = approvalDecisions.length > 0;
      let result = await runWorkflow({
        owner,
        core,
        runsRoot,
        spec,
        input,
        ...(seedFiles !== undefined ? { seedFiles } : {}),
        ...(knownTemplates !== undefined ? { knownTemplates } : {}),
        ...(interactive ? { interactionMode: 'interactive' as const } : {}),
        defaultModelRef: 'fake:scripted',
        now: options.clock ?? (() => new Date('2026-01-01T00:00:00.000Z')),
      });
      let decisionIndex = 0;
      while (result.status === 'interrupted' && decisionIndex < approvalDecisions.length) {
        const step = approvalDecisions[decisionIndex]!;
        result = await resumeWorkflow({
          owner,
          core,
          runsRoot,
          runId: result.runId,
          resumeValue: {
            decision: step.decision,
            ...(step.reason !== undefined ? { reason: step.reason } : {}),
          },
          interactionMode: 'interactive',
          ...(knownTemplates !== undefined ? { knownTemplates } : {}),
          now: options.clock ?? (() => new Date('2026-01-01T00:00:00.000Z')),
        });
        decisionIndex += 1;
      }
      if (approvalDecisions.length > 0) {
        if (result.status === 'interrupted') {
          throw new Error(
            `human_approval 仍处于 interrupted（已消费 ${decisionIndex}/${approvalDecisions.length} 个 approvalDecisions）`,
          );
        }
        if (decisionIndex < approvalDecisions.length) {
          throw new Error(
            `approvalDecisions 未全部消费（${decisionIndex}/${approvalDecisions.length}）`,
          );
        }
      }
      const workLogs = collectRunTreeWorkLogs(owner, result.runId, result.workLogs);
      const evaluated = evaluateCaseChecks(definition, result, model, owner, spec, workLogs);
      checks = evaluated.checks;
      usage = evaluated.usage;
      traces = evaluated.trace;
    } finally {
      closeSqliteOwner(dbPath);
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
    } catch {
      // best-effort temp cleanup
    }
  }
  const passed = error === undefined && checks.length > 0 && checks.every((check) => check.passed);
  return {
    id: definition.id,
    title: definition.title,
    kind: definition.kind,
    status: passed ? 'pass' : 'fail',
    durationMs: Math.max(0, Date.now() - started),
    checks,
    usage,
    trace: traces,
    ...(error !== undefined ? { error } : {}),
  };
}

function aggregateUsage(items: readonly EvalCaseReport[]): EvalUsageSummary {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  let cachedUnknown = 0;
  for (const item of items) {
    calls += item.usage.calls;
    inputTokens += item.usage.inputTokens;
    outputTokens += item.usage.outputTokens;
    if (item.usage.cachedTokens !== undefined) {
      cachedTokens = (cachedTokens ?? 0) + item.usage.cachedTokens;
    }
    if (item.usage.cachedUnknownCases !== undefined) {
      cachedUnknown += item.usage.cachedUnknownCases;
    }
  }
  return {
    calls,
    inputTokens,
    outputTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(cachedTokens !== undefined && inputTokens > 0
      ? { cacheHitRate: Math.min(1, cachedTokens / inputTokens) }
      : {}),
    ...(cachedUnknown > 0 ? { cachedUnknownCases: cachedUnknown } : {}),
  };
}

/** Runs eval cases sequentially in isolated temp directories (no network). */
export async function runEvalCases(
  definitions: readonly EvalCaseDefinition[],
  options: EvalRunOptions = {},
): Promise<EvalReport> {
  const started = Date.now();
  const cases: EvalCaseReport[] = [];
  for (const definition of definitions) {
    cases.push(await runOneCase(definition, options));
  }
  const passed = cases.filter((item) => item.status === 'pass').length;
  const clock = options.clock ?? (() => new Date());
  return {
    generatedAt: clock().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    durationMs: Math.max(0, Date.now() - started),
    totals: aggregateUsage(cases),
    cases,
  };
}
