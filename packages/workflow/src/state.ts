import { z } from 'zod';
import { canonicalJson } from '@cra2/protocol';
import type { WorkflowSpec } from './spec.js';
import { resolveStateDeclarations, type StateReducerSpec, type StateValueType } from './spec.js';

/** JSON value restricted to what can be checkpointed and stored in SQLite. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Workflow state is a JSON-serializable map of declared keys only. */
export type WorkflowState = Record<string, JsonValue>;

export const ARTIFACT_REF_KINDS = ['state', 'file', 'artifact', 'memory', 'inline', 'version', 'manifest', 'report'] as const;
export type ArtifactRefKind = (typeof ARTIFACT_REF_KINDS)[number];

export const ArtifactRefSchema = z.strictObject({
  kind: z.enum(ARTIFACT_REF_KINDS),
  ref: z.string().min(1),
  sha256: z.string().min(1).optional(),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

export const SEVERITIES = ['严重', '一般', '建议'] as const;
export type Severity = (typeof SEVERITIES)[number];

const SEVERITY_RANK: Record<Severity, number> = { 严重: 3, 一般: 2, 建议: 1 };

export const FindingSchema = z.strictObject({
  id: z.string().min(1).optional(),
  severity: z.enum(SEVERITIES),
  location: z.string().min(1),
  issue: z.string().min(1),
  suggestion: z.string().optional(),
  uncertain: z.boolean().optional(),
  views: z.array(z.string().min(1)).optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export interface FindingsState {
  findings: Finding[];
  summary: string;
}

export const FixItemSchema = z.strictObject({
  finding_id: z.string().min(1),
  status: z.enum(['fixed', 'partial', 'skipped']),
  note: z.string(),
});
export type FixItem = z.infer<typeof FixItemSchema>;

export interface FixesState {
  fixes: FixItem[];
  deleted?: string[];
}

export interface ModelUsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  cacheHitRate?: number;
}

export interface UsageTotals extends ModelUsageTotals {
  byModel?: Record<string, ModelUsageTotals>;
}

export interface LatchedError {
  code: string;
  message: string;
  retryable?: boolean;
  category?: string;
  nodeId?: string;
  executionKey?: string;
  attemptKey?: string;
  details?: JsonValue;
}

export const TERMINAL_STATUSES = [
  'cancelled',
  'failed',
  'budget_exhausted',
  'interrupted',
  'completed',
] as const;
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

export const RUN_STATUSES = [
  'queued',
  'running',
  ...TERMINAL_STATUSES,
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

const TERMINAL_PRIORITY: Record<TerminalStatus, number> = {
  cancelled: 5,
  failed: 4,
  budget_exhausted: 3,
  interrupted: 2,
  completed: 1,
};

/**
 * Resolves the terminal status from a set of candidate statuses using the
 * Design §5.3 precedence: cancelled > failed > budget_exhausted > interrupted > completed.
 */
export function resolveTerminalStatus(statuses: Iterable<RunStatus>): RunStatus {
  let winner: TerminalStatus | undefined;
  for (const status of statuses) {
    if (!isTerminalStatus(status)) continue;
    if (winner === undefined || TERMINAL_PRIORITY[status] > TERMINAL_PRIORITY[winner]) {
      winner = status;
    }
  }
  return winner ?? 'completed';
}

/** Returns true when `status` is one of the terminal statuses. */
export function isTerminalStatus(status: RunStatus): status is TerminalStatus {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

// ---------------------------------------------------------------------------
// JSON serializability
// ---------------------------------------------------------------------------

export class NonSerializableStateError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'NonSerializableStateError';
  }
}

/**
 * Asserts that a value only contains JSON primitives, plain objects and arrays
 * (no messages, class instances, functions, bigint, undefined or non-finite
 * numbers). Throws NonSerializableStateError with a path.
 */
export function assertJsonSerializable(value: unknown, path = 'state'): void {
  const seen = new Set<object>();
  const visit = (current: unknown, currentPath: string): void => {
    if (current === null) return;
    switch (typeof current) {
      case 'string':
      case 'boolean':
        return;
      case 'number':
        if (!Number.isFinite(current)) {
          throw new NonSerializableStateError(`${currentPath}: 非有限数字不可序列化`);
        }
        return;
      case 'object': {
        if (seen.has(current)) {
          throw new NonSerializableStateError(`${currentPath}: 存在循环引用`);
        }
        seen.add(current);
        try {
          if (Array.isArray(current)) {
            for (let index = 0; index < current.length; index += 1) {
              if (!Object.hasOwn(current, index)) {
                throw new NonSerializableStateError(
                  `${currentPath}[${index}]: 稀疏数组空洞不可序列化`,
                );
              }
              visit(current[index], `${currentPath}[${index}]`);
            }
            for (const key of Object.keys(current)) {
              const index = Number(key);
              if (!Number.isInteger(index) || index < 0 || index >= current.length || String(index) !== key) {
                throw new NonSerializableStateError(
                  `${currentPath}.${key}: 数组不允许额外属性`,
                );
              }
            }
            return;
          }
          const prototype = Object.getPrototypeOf(current);
          if (prototype !== Object.prototype && prototype !== null) {
            throw new NonSerializableStateError(
              `${currentPath}: 只允许纯 JSON 对象，禁止原始消息或类实例`,
            );
          }
          for (const [key, entry] of Object.entries(current as Record<string, unknown>)) {
            if (entry === undefined) {
              throw new NonSerializableStateError(`${currentPath}.${key}: 不允许 undefined`);
            }
            visit(entry, `${currentPath}.${key}`);
          }
          return;
        } finally {
          seen.delete(current);
        }
      }
      default:
        throw new NonSerializableStateError(
          `${currentPath}: 不允许 ${typeof current} 类型的值（state 仅含 JSON 可序列化数据）`,
        );
    }
  };
  visit(value, path);
}

// ---------------------------------------------------------------------------
// Deterministic reducers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeFindingsState(value: unknown, side: string): FindingsState {
  if (value === null || value === undefined) return { findings: [], summary: '' };
  if (Array.isArray(value)) {
    return { findings: value as Finding[], summary: '' };
  }
  if (!isRecord(value) || !Array.isArray(value.findings)) {
    throw new TypeError(
      `mergeFindings: ${side} 必须是 { findings: [...], summary?: string } 或 findings 数组`,
    );
  }
  const summary = typeof value.summary === 'string' ? value.summary : '';
  return { findings: value.findings as Finding[], summary };
}

function normalizeSeverity(severity: unknown): Severity {
  if (severity === '严重' || severity === '一般' || severity === '建议') return severity;
  throw new TypeError(`mergeFindings: 未知严重度 ${JSON.stringify(severity)}`);
}

function dedupeSortedStrings(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

interface FindingEntry {
  severity: Severity;
  location: string;
  issue: string;
  suggestion?: string;
  uncertain?: boolean;
  views: string[];
}

function mergeFindingEntry(existing: FindingEntry, incoming: FindingEntry): FindingEntry {
  const severity =
    SEVERITY_RANK[incoming.severity] > SEVERITY_RANK[existing.severity]
      ? incoming.severity
      : existing.severity;
  const suggestion = existing.suggestion ?? incoming.suggestion;
  const uncertain =
    existing.uncertain === undefined && incoming.uncertain === undefined
      ? undefined
      : (existing.uncertain ?? false) || (incoming.uncertain ?? false)
        ? true
        : false;
  const entry: FindingEntry = {
    severity,
    location: existing.location,
    issue: existing.issue,
    views: dedupeSortedStrings([...existing.views, ...incoming.views]),
  };
  if (suggestion !== undefined) entry.suggestion = suggestion;
  if (uncertain !== undefined) entry.uncertain = uncertain;
  return entry;
}

/**
 * Deterministic findings merge (Design §5.3):
 * - dedupe by (location, issue), keeping the more severe entry and merging views;
 * - severity order 严重 > 一般 > 建议;
 * - order: branch order first (left then right), and within each branch by location then issue;
 * - renumber ids deterministically f-1..f-N.
 */
export function mergeFindingsReducer(left: unknown, right: unknown): FindingsState {
  const leftState = normalizeFindingsState(left, 'left');
  const rightState = normalizeFindingsState(right, 'right');
  const entries = new Map<string, { index: number; entry: FindingEntry }>();
  let ordinal = 0;
  const consume = (source: Finding[], viewsFallback: boolean): void => {
    const sortedSource = [...source].sort((leftRaw, rightRaw) => {
      const leftLoc = isRecord(leftRaw) && typeof leftRaw.location === 'string' ? leftRaw.location : '';
      const rightLoc = isRecord(rightRaw) && typeof rightRaw.location === 'string' ? rightRaw.location : '';
      if (leftLoc !== rightLoc) return leftLoc < rightLoc ? -1 : 1;
      const leftIssue = isRecord(leftRaw) && typeof leftRaw.issue === 'string' ? leftRaw.issue : '';
      const rightIssue = isRecord(rightRaw) && typeof rightRaw.issue === 'string' ? rightRaw.issue : '';
      if (leftIssue !== rightIssue) return leftIssue < rightIssue ? -1 : 1;
      return 0;
    });
    for (const raw of sortedSource) {
      if (!isRecord(raw)) throw new TypeError('mergeFindings: finding 必须是对象');
      const severity = normalizeSeverity(raw.severity);
      const location = raw.location;
      const issue = raw.issue;
      if (typeof location !== 'string' || location.length === 0) {
        throw new TypeError('mergeFindings: finding.location 必须是非空字符串');
      }
      if (typeof issue !== 'string' || issue.length === 0) {
        throw new TypeError('mergeFindings: finding.issue 必须是非空字符串');
      }
      const rawViews = Array.isArray(raw.views)
        ? raw.views.filter((view): view is string => typeof view === 'string' && view.length > 0)
        : [];
      const entry: FindingEntry = {
        severity,
        location,
        issue,
        views: dedupeSortedStrings(rawViews),
      };
      if (typeof raw.suggestion === 'string' && raw.suggestion.length > 0) {
        entry.suggestion = raw.suggestion;
      }
      if (typeof raw.uncertain === 'boolean') entry.uncertain = raw.uncertain;
      void viewsFallback;
      const key = canonicalJson([location, issue]);
      const existing = entries.get(key);
      if (existing === undefined) {
        entries.set(key, { index: ordinal, entry });
        ordinal += 1;
      } else {
        entries.set(key, { index: existing.index, entry: mergeFindingEntry(existing.entry, entry) });
      }
    }
  };
  consume(leftState.findings, false);
  consume(rightState.findings, true);
  const ordered = [...entries.values()].sort((a, b) => {
    if (a.index !== b.index) return a.index - b.index;
    if (a.entry.location !== b.entry.location) {
      return a.entry.location < b.entry.location ? -1 : 1;
    }
    if (a.entry.issue !== b.entry.issue) return a.entry.issue < b.entry.issue ? -1 : 1;
    return 0;
  });
  const findings: Finding[] = ordered.map(({ entry }, index) => {
    const finding: Finding = {
      id: `f-${index + 1}`,
      severity: entry.severity,
      location: entry.location,
      issue: entry.issue,
    };
    if (entry.suggestion !== undefined) finding.suggestion = entry.suggestion;
    if (entry.uncertain !== undefined) finding.uncertain = entry.uncertain;
    if (entry.views.length > 0) finding.views = entry.views;
    return finding;
  });
  const summaries: string[] = [];
  for (const summary of [leftState.summary, rightState.summary]) {
    if (summary.length > 0 && !summaries.includes(summary)) summaries.push(summary);
  }
  return { findings, summary: summaries.join(' / ') };
}

function addOptionalNumber(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}

function normalizeUsage(value: unknown, side: string): UsageTotals {
  if (value === null || value === undefined) return emptyUsage();
  if (!isRecord(value)) throw new TypeError(`sumUsage: ${side} 必须是 usage 对象`);
  const read = (key: string): number => {
    const raw = value[key];
    if (raw === undefined) return 0;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      throw new TypeError(`sumUsage: ${side}.${key} 必须是非负有限数字`);
    }
    return raw;
  };
  const usage: UsageTotals = {
    calls: read('calls'),
    inputTokens: read('inputTokens'),
    outputTokens: read('outputTokens'),
  };
  if (value.cachedTokens !== undefined) usage.cachedTokens = read('cachedTokens');
  if (value.reasoningTokens !== undefined) usage.reasoningTokens = read('reasoningTokens');
  if (value.byModel !== undefined) {
    if (!isRecord(value.byModel)) {
      throw new TypeError(`sumUsage: ${side}.byModel 必须是 usage 对象映射`);
    }
    const byModel: Record<string, ModelUsageTotals> = {};
    for (const [model, raw] of Object.entries(value.byModel)) {
      // defineProperty keeps model names such as "__proto__" as own data
      // properties instead of invoking the prototype setter.
      Object.defineProperty(byModel, model, {
        value: normalizeModelUsage(raw, `${side}.byModel.${model}`),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    usage.byModel = byModel;
  }
  return usage;
}

function normalizeModelUsage(value: unknown, path: string): ModelUsageTotals {
  if (!isRecord(value)) throw new TypeError(`sumUsage: ${path} 必须是 usage 对象`);
  const read = (key: string): number => {
    const raw = value[key];
    if (raw === undefined) return 0;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      throw new TypeError(`sumUsage: ${path}.${key} 必须是非负有限数字`);
    }
    return raw;
  };
  const usage: ModelUsageTotals = {
    calls: read('calls'),
    inputTokens: read('inputTokens'),
    outputTokens: read('outputTokens'),
  };
  if (value.cachedTokens !== undefined) usage.cachedTokens = read('cachedTokens');
  if (value.reasoningTokens !== undefined) usage.reasoningTokens = read('reasoningTokens');
  return usage;
}

function emptyUsage(): UsageTotals {
  return { calls: 0, inputTokens: 0, outputTokens: 0 };
}

function sumModelUsage(a: ModelUsageTotals, b: ModelUsageTotals): ModelUsageTotals {
  const summed: ModelUsageTotals = {
    calls: a.calls + b.calls,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
  const cached = addOptionalNumber(a.cachedTokens, b.cachedTokens);
  if (cached !== undefined) summed.cachedTokens = cached;
  const reasoning = addOptionalNumber(a.reasoningTokens, b.reasoningTokens);
  if (reasoning !== undefined) summed.reasoningTokens = reasoning;
  return summed;
}

function finalizeCacheHitRate(usage: ModelUsageTotals): void {
  if (usage.cachedTokens !== undefined && usage.inputTokens > 0) {
    usage.cacheHitRate = Math.min(1, usage.cachedTokens / usage.inputTokens);
  }
}

/** Deterministic usage summation used by the `sumUsage` reducer. */
export function sumUsageReducer(left: unknown, right: unknown): UsageTotals {
  const a = normalizeUsage(left, 'left');
  const b = normalizeUsage(right, 'right');
  const summed: UsageTotals = {
    calls: a.calls + b.calls,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
  const cached = addOptionalNumber(a.cachedTokens, b.cachedTokens);
  if (cached !== undefined) summed.cachedTokens = cached;
  const reasoning = addOptionalNumber(a.reasoningTokens, b.reasoningTokens);
  if (reasoning !== undefined) summed.reasoningTokens = reasoning;
  finalizeCacheHitRate(summed);
  if (a.byModel !== undefined || b.byModel !== undefined) {
    const byModel: Record<string, ModelUsageTotals> = {};
    const models = dedupeSortedStrings([
      ...Object.keys(a.byModel ?? {}),
      ...Object.keys(b.byModel ?? {}),
    ]);
    for (const model of models) {
      const merged = sumModelUsage(
        a.byModel?.[model] ?? emptyUsage(),
        b.byModel?.[model] ?? emptyUsage(),
      );
      finalizeCacheHitRate(merged);
      Object.defineProperty(byModel, model, {
        value: merged,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    summed.byModel = byModel;
  }
  return summed;
}

/**
 * Deterministic findings merge over an ordered list of inputs (shared by the
 * compiler's default merge executor and NodeRuntime so both stay identical).
 */
export function mergeFindingsStates(values: readonly unknown[]): FindingsState {
  let accumulator: unknown = null;
  for (const value of values) accumulator = mergeFindingsReducer(accumulator, value);
  return accumulator === null ? { findings: [], summary: '' } : (accumulator as FindingsState);
}

/**
 * Deterministic fixes merge over ordered inputs: last item per finding_id wins
 * and deleted paths are unioned + sorted (shared by compiler/runtime).
 */
export function mergeFixesStates(values: readonly unknown[]): FixesState {
  const fixes = new Map<string, FixItem>();
  const deleted = new Set<string>();
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (!isRecord(value)) throw new TypeError('merge(fixes): 输入必须是 { fixes: [...] } 对象');
    if (Array.isArray(value.fixes)) {
      for (const item of value.fixes) {
        if (!isRecord(item)) throw new TypeError('merge(fixes): fix item 必须是对象');
        if (typeof item.finding_id !== 'string' || item.finding_id.length === 0) {
          throw new TypeError('merge(fixes): fix item 缺少 finding_id');
        }
        fixes.set(item.finding_id, item as unknown as FixItem);
      }
    }
    if (Array.isArray(value.deleted)) {
      for (const path of value.deleted) if (typeof path === 'string') deleted.add(path);
    }
  }
  const result: FixesState = { fixes: [...fixes.values()] };
  if (deleted.size > 0) result.deleted = [...deleted].sort();
  return result;
}

/** Deterministic usage summation over ordered inputs (shared by compiler/runtime). */
export function mergeUsageStates(values: readonly unknown[]): UsageTotals {
  let accumulator: unknown = null;
  for (const value of values) accumulator = sumUsageReducer(accumulator, value);
  return accumulator === null
    ? { calls: 0, inputTokens: 0, outputTokens: 0 }
    : (accumulator as UsageTotals);
}

/** First fatal error wins; siblings aborting later never overwrite the latched error. */
export function errorLatchReducer(left: unknown, right: unknown): LatchedError | null {
  if (left !== null && left !== undefined) return left as LatchedError;
  if (right === null || right === undefined) return null;
  if (!isRecord(right) || typeof right.code !== 'string' || typeof right.message !== 'string') {
    throw new TypeError('errorLatch: 错误对象必须包含 code 与 message');
  }
  return right as unknown as LatchedError;
}

/**
 * Appends arrays with optional stable dedupe by the listed fields (first seen
 * wins). Non-array updates are rejected.
 */
export function appendReducer(dedupeBy?: readonly string[]) {
  return (left: unknown, right: unknown): JsonValue[] => {
    const base = left === null || left === undefined ? [] : left;
    if (!Array.isArray(base)) throw new TypeError('append reducer: 当前 state 值必须是数组');
    const incoming = right === null || right === undefined ? [] : right;
    const items = Array.isArray(incoming) ? incoming : [incoming];
    const result: JsonValue[] = [...(base as JsonValue[])];
    if (dedupeBy === undefined || dedupeBy.length === 0) {
      for (const item of items) result.push(item as JsonValue);
      return result;
    }
    const seen = new Set<string>();
    for (const existing of result) {
      seen.add(dedupeKey(existing, dedupeBy));
    }
    for (const item of items) {
      const key = dedupeKey(item, dedupeBy);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(item as JsonValue);
      }
    }
    return result;
  };
}

function dedupeKey(item: unknown, fields: readonly string[]): string {
  if (!isRecord(item)) return canonicalJson(item as JsonValue);
  const picked: Record<string, unknown> = {};
  for (const field of fields) picked[field] = item[field];
  return canonicalJson(picked as JsonValue);
}

/** Replace reducer: newest update wins. */
export function replaceReducer(left: unknown, right: unknown): JsonValue {
  return (right === undefined ? left : right) as JsonValue;
}

/** Returns the pure reducer function for a reducer declaration. */
export function createReducer(
  spec: StateReducerSpec,
): (left: unknown, right: unknown) => unknown {
  switch (spec.kind) {
    case 'replace':
      return replaceReducer;
    case 'append':
      return appendReducer(spec.dedupeBy);
    case 'mergeFindings':
      return mergeFindingsReducer;
    case 'sumUsage':
      return sumUsageReducer;
    case 'errorLatch':
      return errorLatchReducer;
  }
}

/** Applies the declared reducer for `key` on a plain state object. */
export function applyStateReducer(
  spec: WorkflowSpec,
  state: WorkflowState,
  key: string,
  value: unknown,
): WorkflowState {
  const declarations = resolveStateDeclarations(spec);
  const declaration = declarations.get(key);
  if (declaration === undefined) {
    throw new Error(`未声明的 state key "${key}"`);
  }
  const reducer = createReducer(declaration.reducer);
  const next = reducer(state[key] ?? null, value);
  const nextState: WorkflowState = { ...state, [key]: next as JsonValue };
  validateStateValue(declaration.type, nextState[key], `state.${key}`);
  return nextState;
}

// ---------------------------------------------------------------------------
// Runtime state value validation
// ---------------------------------------------------------------------------

/** Validates that a value matches a declared state value type. */
export function validateStateValue(type: StateValueType, value: unknown, path: string): void {
  const fail = (message: string): never => {
    throw new TypeError(`${path}: ${message}（声明类型 ${type}）`);
  };
  switch (type) {
    case 'json':
      assertJsonSerializable(value, path);
      return;
    case 'string':
      if (typeof value !== 'string') fail('必须是字符串');
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('必须是有限数字');
      return;
    case 'boolean':
      if (typeof value !== 'boolean') fail('必须是布尔值');
      return;
    case 'array':
      if (!Array.isArray(value)) fail('必须是数组');
      assertJsonSerializable(value, path);
      return;
    case 'object':
      if (!isRecord(value)) fail('必须是对象');
      assertJsonSerializable(value, path);
      return;
    case 'findings': {
      if (!isRecord(value) || !Array.isArray(value.findings)) {
        fail('必须是 { findings: [...], summary: string } 对象');
      }
      const record = value as Record<string, unknown>;
      if (typeof record.summary !== 'string') fail('summary 必须是字符串');
      FindingSchema.array().parse(record.findings);
      assertJsonSerializable(record, path);
      return;
    }
    case 'fixes': {
      if (!isRecord(value) || !Array.isArray(value.fixes)) fail('必须是 { fixes: [...], deleted?: [...] }');
      else {
        FixItemSchema.array().parse(value.fixes);
        if (value.deleted !== undefined && !Array.isArray(value.deleted)) fail('deleted 必须是字符串数组');
        if (value.deleted !== undefined) {
          for (const item of value.deleted as unknown[]) {
            if (typeof item !== 'string') fail('deleted 必须是字符串数组');
          }
        }
      }
      return;
    }
    case 'usage':
      normalizeUsage(value, path);
      return;
    case 'error':
      if (value === null) return;
      errorLatchReducer(null, value);
      return;
    case 'ref':
      if (value === null) return;
      ArtifactRefSchema.parse(value);
      return;
    case 'route':
      if (!isRecord(value)) fail('必须是路由对象');
      assertJsonSerializable(value, path);
      return;
  }
}

/** Validates an update object against declared state keys and value types. */
export function validateStateUpdate(spec: WorkflowSpec, update: Record<string, unknown>): void {
  assertJsonSerializable(update, 'update');
  const declarations = resolveStateDeclarations(spec);
  for (const [key, value] of Object.entries(update)) {
    const declaration = declarations.get(key);
    if (declaration === undefined) {
      throw new Error(`节点写入未声明的 state key "${key}"`);
    }
    if (value === undefined) continue;
    validateStateValue(declaration.type, value, `state.${key}`);
  }
}

/**
 * Builds the initial state from declared defaults (including engine control
 * keys), then overlays caller-provided initial input after validation.
 */
export function createInitialState(
  spec: WorkflowSpec,
  input: Record<string, unknown> = {},
): WorkflowState {
  assertJsonSerializable(input, 'input');
  const declarations = resolveStateDeclarations(spec);
  const state: Record<string, unknown> = {};
  for (const [key, declaration] of declarations) {
    state[key] = declaration.initial;
  }
  for (const [key, value] of Object.entries(input)) {
    const declaration = declarations.get(key);
    if (declaration === undefined) {
      throw new Error(`初始输入包含未声明的 state key "${key}"`);
    }
    validateStateValue(declaration.type, value, `input.${key}`);
    state[key] = value;
  }
  for (const [key, declaration] of declarations) {
    validateStateValue(declaration.type, state[key], `state.${key}`);
  }
  return state as WorkflowState;
}

/**
 * Snapshot serializer for persisted state snapshots: canonical JSON ensures
 * byte-identical output for identical states.
 */
export function serializeStateSnapshot(state: WorkflowState): string {
  assertJsonSerializable(state);
  return canonicalJson(state);
}
