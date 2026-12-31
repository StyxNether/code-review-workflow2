import { z } from 'zod';
import { SEVERITIES, type Finding, type FindingsState, type FixItem } from './state.js';
import type { ErrorCategory, RetryPolicy } from './spec.js';
import {
  SUPPORTED_JSON_SCHEMA_TYPES,
  validateJsonSchemaDefinition,
} from './spec-schema.js';

/**
 * Structured node contracts (Design §6): ReviewResult / FixResult / CodeResult,
 * evidence gate for clean reviews, clean/round routing, deletion proposals and
 * error classification/retry policy shared by all node types.
 */

export class NodeExecutionError extends Error {
  readonly category: ErrorCategory;
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(
    category: ErrorCategory,
    code: string,
    message: string,
    options: { readonly retryable?: boolean; readonly details?: unknown } = {},
  ) {
    super(message);
    this.name = 'NodeExecutionError';
    this.category = category;
    this.code = code;
    this.retryable = options.retryable ?? category === 'retryable';
    this.details = options.details;
  }
}

export class ContractError extends NodeExecutionError {
  constructor(message: string, details?: unknown) {
    super('contract', 'contract_violation', message, { retryable: false, details });
    this.name = 'ContractError';
  }
}

export class BudgetExhaustedError extends NodeExecutionError {
  constructor(message: string, details?: unknown) {
    super('budget', 'budget_exhausted', message, { retryable: false, details });
    this.name = 'BudgetExhaustedError';
  }
}

export class CancelledError extends NodeExecutionError {
  constructor(message = '节点执行已取消', details?: unknown) {
    super('cancelled', 'cancelled', message, { retryable: false, details });
    this.name = 'CancelledError';
  }
}

export class DeniedError extends NodeExecutionError {
  constructor(code: string, message: string, details?: unknown) {
    super('denied', code, message, { retryable: false, details });
    this.name = 'DeniedError';
  }
}

export class RetryableNodeError extends NodeExecutionError {
  constructor(code: string, message: string, details?: unknown) {
    super('retryable', code, message, { retryable: true, details });
    this.name = 'RetryableNodeError';
  }
}

/** Test hook to simulate a hard process crash at a specific point. */
export class CrashSignalError extends Error {
  constructor(message = 'simulated crash') {
    super(message);
    this.name = 'CrashSignalError';
  }
}

/** Normalizes unknown thrown values into a classified NodeExecutionError. */
export function classifyError(error: unknown): NodeExecutionError {
  if (error instanceof NodeExecutionError) return error;
  if (error instanceof CrashSignalError) {
    // Crash signals must never be swallowed as ordinary failures.
    return new NodeExecutionError('fatal', 'crash_signal', error.message, { retryable: false });
  }
  if (error instanceof Error) {
    const name = error.name;
    const message = error.message;
    const maybe = error as Error & {
      category?: unknown;
      code?: unknown;
      retryable?: unknown;
      status?: unknown;
      cancelled?: unknown;
      signal?: { readonly aborted?: unknown };
    };
    const code = typeof maybe.code === 'string' ? maybe.code : '';
    // Only explicit abort/cancel errors are cancellations; ordinary network
    // errors whose message mentions "aborted"/"cancelled" stay fatal/retryable.
    const explicitAbort =
      name === 'AbortError' ||
      name === 'APIUserAbortError' ||
      name === 'CancelledError' ||
      name === 'CanceledError' ||
      code === 'ABORT_ERR' ||
      code === 'aborted' ||
      code === 'cancelled' ||
      code === 'ERR_ABORTED' ||
      code === 'ERR_CANCELED' ||
      maybe.cancelled === true ||
      maybe.signal?.aborted === true;
    if (explicitAbort) {
      return new CancelledError(message);
    }
    if (
      maybe.category === 'retryable' ||
      maybe.category === 'contract' ||
      maybe.category === 'denied' ||
      maybe.category === 'budget' ||
      maybe.category === 'cancelled' ||
      maybe.category === 'fatal'
    ) {
      return new NodeExecutionError(
        maybe.category,
        code.length > 0 ? code : 'node_error',
        message,
        typeof maybe.retryable === 'boolean'
          ? { retryable: maybe.retryable }
          : maybe.category === 'retryable'
            ? {}
            : { retryable: false },
      );
    }
    const status = typeof maybe.status === 'number' ? maybe.status : undefined;
    const transient =
      maybe.retryable === true ||
      (status !== undefined && (status === 408 || status === 429 || status >= 500));
    if (transient) {
      return new RetryableNodeError(code.length > 0 ? code : 'retryable_error', message);
    }
    return new NodeExecutionError('fatal', code.length > 0 ? code : 'node_error', message, {
      retryable: false,
    });
  }
  return new NodeExecutionError('fatal', 'unknown_error', String(error), { retryable: false });
}

// ---------------------------------------------------------------------------
// Retry policy (Design §5.5)
// ---------------------------------------------------------------------------

export const DEFAULT_RETRY_CATEGORIES: readonly ErrorCategory[] = ['retryable', 'contract'];
/** Default total attempts including the first (retry once). */
export const DEFAULT_MAX_ATTEMPTS = 2;

export interface ResolvedRetryPolicy {
  readonly maxAttempts: number;
  readonly retryOn: readonly ErrorCategory[];
  readonly backoffMs: number;
}

export function resolveRetryPolicy(node: { readonly retry?: RetryPolicy }): ResolvedRetryPolicy {
  const retry: RetryPolicy | undefined = node.retry;
  const maxAttempts = retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`retry.maxAttempts 必须是 >= 1 的整数，收到 ${String(maxAttempts)}`);
  }
  const retryOn = retry?.retryOn ?? [...DEFAULT_RETRY_CATEGORIES];
  return {
    maxAttempts,
    retryOn,
    backoffMs: retry?.backoffMs ?? 0,
  };
}

/** Returns true when a failed attempt should be retried. */
export function shouldRetryAttempt(
  policy: ResolvedRetryPolicy,
  category: ErrorCategory,
  attemptNo: number,
): boolean {
  if (attemptNo >= policy.maxAttempts) return false;
  return policy.retryOn.includes(category);
}

// ---------------------------------------------------------------------------
// JSON fence extraction (final response contract channel)
// ---------------------------------------------------------------------------

export interface JsonFenceResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

/**
 * Extracts the unique ```json fenced block from a final answer and parses it.
 * Fences are line-based: an opening fence must start a line, and a closing
 * fence must be a line containing only three backticks, so backticks inside JSON
 * string values (e.g. markdown in a suggestion) never terminate the block.
 * Zero/multiple fences, unclosed/non-json fences or invalid JSON are contract errors.
 */
export function extractJsonFence(text: string): JsonFenceResult {
  const lines = text.split(/\r?\n/);
  const fences: Array<{ info: string; body: string }> = [];
  let open: { info: string; body: string[] } | undefined;
  for (const line of lines) {
    if (open === undefined) {
      if (line.startsWith('```')) {
        open = { info: line.slice(3).trim().toLowerCase(), body: [] };
      }
      continue;
    }
    if (line.trim() === '```') {
      fences.push({ info: open.info, body: open.body.join('\n') });
      open = undefined;
      continue;
    }
    open.body.push(line);
  }
  if (open !== undefined) {
    return { ok: false, error: '最终回答的代码围栏未闭合（缺少独占一行的结束 ```）' };
  }
  if (fences.length === 0) {
    return { ok: false, error: '最终回答缺少 ```json 代码围栏' };
  }
  if (fences.length > 1) {
    return { ok: false, error: `最终回答包含多个代码围栏（${fences.length} 个），只允许唯一一个 json 围栏` };
  }
  const fence = fences[0]!;
  if (fence.info !== 'json') {
    return { ok: false, error: `唯一围栏的语言必须是 json，收到 "${fence.info || '(空)'}"` };
  }
  try {
    return { ok: true, value: JSON.parse(fence.body) };
  } catch (error) {
    return {
      ok: false,
      error: `json 围栏解析失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// ReviewResult (Design §6.1)
// ---------------------------------------------------------------------------

const ReviewFindingInputSchema = z.object({
  severity: z.enum(SEVERITIES, {
    error: (issue) =>
      `severity 必须是 ${SEVERITIES.join(' / ')} 之一，收到 ${JSON.stringify(issue.input)}`,
  }),
  location: z.string().min(1, 'location 不能为空'),
  issue: z.string().min(1, 'issue 不能为空'),
  suggestion: z.string().optional(),
  uncertain: z.boolean().optional(),
  views: z.array(z.string().min(1)).optional(),
});

const ReviewResultInputSchema = z.object({
  findings: z.array(ReviewFindingInputSchema),
  summary: z.string().min(1, 'summary 不能为空（空 findings 时必须说明检查过什么）'),
  iteration: z.number().int().nonnegative().optional(),
  code_version: z.string().min(1).optional(),
});

const REVIEW_ALLOWED_TOP_KEYS = new Set(['findings', 'summary', 'iteration', 'code_version']);
const REVIEW_ALLOWED_FINDING_KEYS = new Set([
  'severity',
  'location',
  'issue',
  'suggestion',
  'uncertain',
  'views',
  'id',
]);

export interface ReviewEvidence {
  readonly successfulToolEvents: number;
  readonly inlineInputsDelivered: boolean;
}

export interface ContractParseOptions {
  readonly expectedIteration?: number;
  readonly expectedCodeVersion?: string;
}

export interface ContractValidationResult<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

function unknownKeyWarnings(
  raw: unknown,
  allowed: ReadonlySet<string>,
  path: string,
): string[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const warnings: string[] = [];
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (!allowed.has(key)) warnings.push(`${path} 包含未知字段 "${key}"（已忽略）`);
  }
  return warnings;
}

/**
 * Normalizes common model output variants without relaxing strict validation:
 * a missing `findings` array accompanied by `clean: true` means an empty list.
 */
function normalizeReviewResultInput(raw: unknown): { value: unknown; warnings: string[] } {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (record.findings === undefined && record.clean === true) {
      return {
        value: { ...record, findings: [] },
        warnings: ['review_result 缺少 findings 且 clean=true，已归一化为 findings: []'],
      };
    }
  }
  return { value: raw, warnings: [] };
}

/**
 * Validates a ReviewResult payload. Findings are renumbered f-1..f-N and
 * unknown fields produce warnings instead of hard failures.
 */
export function validateReviewResult(
  raw: unknown,
  options: ContractParseOptions = {},
): ContractValidationResult<FindingsState> {
  const warnings: string[] = [];
  const normalized = normalizeReviewResultInput(raw);
  warnings.push(...normalized.warnings);
  const candidate = normalized.value;
  const parsed = ReviewResultInputSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? `review_result.${issue.path.join('.')}` : 'review_result';
        return `${path}: ${issue.message}`;
      }),
      warnings,
    };
  }
  const errors: string[] = [];
  const data = parsed.data;
  warnings.push(...unknownKeyWarnings(candidate, REVIEW_ALLOWED_TOP_KEYS, 'review_result'));
  const rawFindings = Array.isArray((candidate as Record<string, unknown>).findings)
    ? ((candidate as Record<string, unknown>).findings as unknown[])
    : [];
  for (let index = 0; index < rawFindings.length; index += 1) {
    warnings.push(
      ...unknownKeyWarnings(rawFindings[index], REVIEW_ALLOWED_FINDING_KEYS, `review_result.findings[${index}]`),
    );
  }
  if (
    options.expectedIteration !== undefined &&
    data.iteration !== undefined &&
    data.iteration !== options.expectedIteration
  ) {
    errors.push(
      `review_result.iteration=${data.iteration} 与权威状态不一致（期望 ${options.expectedIteration}）`,
    );
  }
  if (
    options.expectedCodeVersion !== undefined &&
    data.code_version !== undefined &&
    data.code_version !== options.expectedCodeVersion
  ) {
    errors.push(
      `review_result.code_version="${data.code_version}" 与权威状态不一致（期望 "${options.expectedCodeVersion}"）`,
    );
  }
  if (errors.length > 0) return { ok: false, errors, warnings };
  const findings: Finding[] = data.findings.map((finding, index) => {
    const normalized: Finding = {
      id: `f-${index + 1}`,
      severity: finding.severity,
      location: finding.location,
      issue: finding.issue,
    };
    if (finding.suggestion !== undefined) normalized.suggestion = finding.suggestion;
    if (finding.uncertain !== undefined) normalized.uncertain = finding.uncertain;
    if (finding.views !== undefined && finding.views.length > 0) {
      normalized.views = [...new Set(finding.views)].sort();
    }
    return normalized;
  });
  return {
    ok: true,
    value: { findings, summary: data.summary },
    errors,
    warnings,
  };
}

/**
 * Empty findings gate (Design §6.1): a clean review needs a non-empty summary
 * AND evidence that the node actually inspected something (successful tool
 * event or inline inputs delivered). Otherwise it is a contract failure.
 */
export function checkReviewEvidence(
  result: { readonly findings: readonly Finding[]; readonly summary: string },
  evidence: ReviewEvidence,
): string | undefined {
  if (result.findings.length > 0) return undefined;
  if (result.summary.trim().length === 0) {
    return '空 findings 审查必须提供非空 summary 说明检查过什么';
  }
  if (evidence.successfulToolEvents <= 0 && !evidence.inlineInputsDelivered) {
    return '空 findings 审查缺少执行证据：没有成功工具事件且内联输入未送达';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Clean determination & round routing (Design §6.3)
// ---------------------------------------------------------------------------

/** Counts blocking findings: severe_only → 严重 only; default → 严重 + 一般. */
export function computeBlockingCount(
  findings: readonly Pick<Finding, 'severity'>[],
  severeOnly: boolean,
): number {
  if (severeOnly) return findings.filter((finding) => finding.severity === '严重').length;
  return findings.filter((finding) => finding.severity === '严重' || finding.severity === '一般').length;
}

export function isClean(findings: readonly Pick<Finding, 'severity'>[], severeOnly: boolean): boolean {
  return computeBlockingCount(findings, severeOnly) === 0;
}

export type ReviewRouteDecision = 'fix' | 'polish' | 'finish';

/**
 * Route after review (Design §6.3): limit first → exact mode → clean → fix.
 * `polish` is an exact-mode fix round after the code is already clean.
 */
export function decideReviewRoute(input: {
  readonly blockingCount: number;
  readonly fixRounds: number;
  readonly maxIterations: number;
  readonly roundsMode: 'up-to' | 'exact';
}): ReviewRouteDecision {
  if (input.fixRounds >= input.maxIterations) return 'finish';
  if (input.roundsMode === 'exact') return input.blockingCount > 0 ? 'fix' : 'polish';
  if (input.blockingCount === 0) return 'finish';
  return 'fix';
}

// ---------------------------------------------------------------------------
// FixResult (Design §6.1)
// ---------------------------------------------------------------------------

const FixItemInputSchema = z.object({
  finding_id: z.string().min(1, 'finding_id 不能为空'),
  status: z.enum(['fixed', 'partial', 'skipped']),
  note: z.string(),
});

export interface DeletionProposal {
  readonly path: string;
  readonly reason: string;
  readonly findingId?: string;
}

const DeletionProposalSchema = z.object({
  path: z.string().min(1, 'deleted.path 不能为空'),
  reason: z.string().optional(),
  finding_id: z.string().min(1).optional(),
});

export interface ParsedFixResult {
  readonly fixes: FixItem[];
  readonly deleted: DeletionProposal[];
}

const FIX_ALLOWED_TOP_KEYS = new Set(['fixes', 'deleted', 'summary']);
const FIX_ALLOWED_ITEM_KEYS = new Set(['finding_id', 'status', 'note']);

export function validateFixResult(
  raw: unknown,
  options: {
    readonly requiredFindingIds?: readonly string[];
    /** Known finding ids; when omitted, requiredFindingIds doubles as the known set. */
    readonly allowedFindingIds?: readonly string[];
  } = {},
): ContractValidationResult<ParsedFixResult> {
  const warnings: string[] = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['fix_result 必须是对象'], warnings };
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.fixes)) {
    return { ok: false, errors: ['fix_result.fixes 必须是数组'], warnings };
  }
  const errors: string[] = [];
  warnings.push(...unknownKeyWarnings(raw, FIX_ALLOWED_TOP_KEYS, 'fix_result'));
  if (record.summary !== undefined) {
    if (typeof record.summary !== 'string' || record.summary.trim().length === 0) {
      errors.push('fix_result.summary 必须是非空字符串');
    }
  }
  const hasFindingOptions =
    options.requiredFindingIds !== undefined || options.allowedFindingIds !== undefined;
  const allowed = hasFindingOptions
    ? new Set(options.allowedFindingIds ?? options.requiredFindingIds ?? [])
    : undefined;
  const required = new Set(options.requiredFindingIds ?? []);
  const fixes: FixItem[] = [];
  record.fixes.forEach((item, index) => {
    const parsed = FixItemInputSchema.safeParse(item);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(
          `fix_result.fixes[${index}].${issue.path.join('.')}: ${issue.message}`,
        );
      }
      return;
    }
    warnings.push(
      ...unknownKeyWarnings(item, FIX_ALLOWED_ITEM_KEYS, `fix_result.fixes[${index}]`),
    );
    if (parsed.data.status === 'skipped' && parsed.data.note.trim().length === 0) {
      errors.push(`fix_result.fixes[${index}]: status=skipped 必须提供非空 note`);
      return;
    }
    fixes.push(parsed.data);
  });

  const deleted: DeletionProposal[] = [];
  if (record.deleted !== undefined) {
    if (!Array.isArray(record.deleted)) {
      errors.push('fix_result.deleted 必须是数组');
    } else {
      record.deleted.forEach((entry, index) => {
        if (typeof entry === 'string') {
          const trimmed = entry.trim();
          if (trimmed.length === 0) {
            errors.push(`fix_result.deleted[${index}]: 路径不能为空`);
          } else {
            deleted.push({ path: trimmed, reason: '' });
          }
          return;
        }
        const parsed = DeletionProposalSchema.safeParse(entry);
        if (!parsed.success) {
          errors.push(`fix_result.deleted[${index}]: 必须是路径字符串或 { path, reason?, finding_id? }`);
          return;
        }
        const trimmedPath = parsed.data.path.trim();
        if (trimmedPath.length === 0) {
          errors.push(`fix_result.deleted[${index}]: 路径不能为空`);
          return;
        }
        let findingId: string | undefined;
        if (parsed.data.finding_id !== undefined) {
          findingId = parsed.data.finding_id.trim();
          if (findingId.length === 0) {
            errors.push(`fix_result.deleted[${index}].finding_id 不能为空`);
            return;
          }
          if (allowed !== undefined && !allowed.has(findingId)) {
            errors.push(
              `fix_result.deleted[${index}] 引用了未知 finding_id "${findingId}"`,
            );
            return;
          }
        }
        deleted.push({
          path: trimmedPath,
          reason: parsed.data.reason ?? '',
          ...(findingId !== undefined ? { findingId } : {}),
        });
      });
    }
  }

  if (errors.length > 0) return { ok: false, errors, warnings };

  if (hasFindingOptions && allowed !== undefined) {
    const seen = new Map<string, number>();
    for (const fix of fixes) {
      seen.set(fix.finding_id, (seen.get(fix.finding_id) ?? 0) + 1);
      if (!allowed.has(fix.finding_id)) {
        errors.push(`fix_result 包含未知 finding_id "${fix.finding_id}"`);
      }
    }
    for (const [findingId, count] of seen) {
      if (count > 1) errors.push(`fix_result 重复覆盖 finding_id "${findingId}"（${count} 次）`);
    }
    for (const id of required) {
      if (!seen.has(id)) errors.push(`fix_result 缺少 finding_id "${id}"（必须覆盖全部必需 findings）`);
    }
  }
  if (errors.length > 0) return { ok: false, errors, warnings };
  return { ok: true, value: { fixes, deleted }, errors, warnings };
}

/**
 * Disk claim check (Design §6.1): claiming fixed/partial must correspond to at
 * least one actual staged file change relative to the base version.
 */
export function checkFixDiskClaims(
  fixes: readonly FixItem[],
  changedPaths: readonly string[],
): string | undefined {
  const claimsChange = fixes.some((fix) => fix.status === 'fixed' || fix.status === 'partial');
  if (claimsChange && changedPaths.length === 0) {
    return 'fix_result 声称 fixed/partial，但整版本相对 base 没有任何文件改动';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// CodeResult (Design §6.2)
// ---------------------------------------------------------------------------

const CodeFileEntrySchema = z.object({
  path: z.string().min(1, 'path 不能为空'),
  summary: z.string().optional(),
});

const CodeResultInputSchema = z.object({
  files: z.array(CodeFileEntrySchema).min(1, 'CodeResult 至少需要 1 个文件'),
  summary: z.string().optional(),
});

const CODE_ALLOWED_TOP_KEYS = new Set(['files', 'summary']);
const CODE_ALLOWED_FILE_KEYS = new Set(['path', 'summary']);

export interface CodeResult {
  readonly files: Array<{ readonly path: string; readonly summary?: string }>;
  readonly summary?: string;
}

/** Accepts string file paths in code_result.files and normalizes them to `{path}`. */
function normalizeCodeResultInput(raw: unknown): { value: unknown; warnings: string[] } {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (Array.isArray(record.files)) {
      let changed = false;
      const files = record.files.map((entry) => {
        if (typeof entry === 'string' && entry.trim().length > 0) {
          changed = true;
          return { path: entry };
        }
        return entry;
      });
      if (changed) {
        return {
          value: { ...record, files },
          warnings: ['code_result.files 含字符串路径，已归一化为 {path} 对象'],
        };
      }
    }
  }
  return { value: raw, warnings: [] };
}

export function validateCodeResult(
  raw: unknown,
): ContractValidationResult<CodeResult> {
  const warnings: string[] = [];
  if (raw === null || raw === undefined) {
    return { ok: false, errors: ['code_result 缺失'], warnings };
  }
  const normalized = normalizeCodeResultInput(raw);
  warnings.push(...normalized.warnings);
  const candidate = normalized.value;
  const parsed = CodeResultInputSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map(
        (issue) => `code_result.${issue.path.join('.')}: ${issue.message}`,
      ),
      warnings,
    };
  }
  warnings.push(...unknownKeyWarnings(candidate, CODE_ALLOWED_TOP_KEYS, 'code_result'));
  parsed.data.files.forEach((file, index) => {
    warnings.push(...unknownKeyWarnings(file, CODE_ALLOWED_FILE_KEYS, `code_result.files[${index}]`));
  });
  return {
    ok: true,
    value: {
      files: parsed.data.files,
      ...(parsed.data.summary !== undefined ? { summary: parsed.data.summary } : {}),
    },
    errors: [],
    warnings,
  };
}

/** Builds a CodeResult from the committed manifest (when the model omits files). */
export function codeResultFromManifestFiles(
  paths: readonly string[],
): CodeResult {
  return { files: paths.map((filePath) => ({ path: filePath })) };
}

/** Validates CodeResult entries against files actually present in staging. */
export function checkCodeResultAgainstFiles(
  result: CodeResult,
  stagedPaths: readonly string[],
): string | undefined {
  const staged = new Set(stagedPaths);
  for (const file of result.files) {
    if (!staged.has(file.path)) {
      return `code_result 声明了文件 "${file.path}"，但 staging 中不存在该文件`;
    }
  }
  if (staged.size === 0) return 'CodeResult 至少需要 1 个文件，当前 staging 为空';
  return undefined;
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isFinite(a) && Number.isFinite(b) && a === b;
  }
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => jsonValuesEqual(item, b[index]));
  }
  if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const aKeys = Object.keys(aRecord);
    const bKeys = Object.keys(bRecord);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(
      (key) => Object.hasOwn(bRecord, key) && jsonValuesEqual(aRecord[key], bRecord[key]),
    );
  }
  return false;
}

/**
 * Validates a value against a JSON-Schema-like contract object (supported
 * subset: type, enum, required, properties, additionalProperties, items,
 * minLength/maxLength, minimum/maximum, minItems/maxItems). Unsupported
 * keywords are rejected instead of silently ignored.
 */
export function validateJsonSchemaValue(
  schema: unknown,
  raw: unknown,
): ContractValidationResult<unknown> {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (schema === undefined || schema === null || schema === true) {
    return { ok: true, value: raw, errors, warnings };
  }
  if (schema === false) {
    return { ok: false, errors: ['结果: 不允许任何值'], warnings };
  }
  const definitionIssues = validateJsonSchemaDefinition(schema, '结果');
  if (definitionIssues.length > 0) {
    return {
      ok: false,
      errors: definitionIssues.map((issue) => `${issue.path}: ${issue.message}`),
      warnings,
    };
  }
  const check = (node: unknown, value: unknown, path: string): void => {
    if (node === true || node === undefined || node === null) return;
    if (node === false) {
      errors.push(`${path}: 不允许任何值`);
      return;
    }
    if (typeof node !== 'object' || Array.isArray(node)) return;
    const s = node as Record<string, unknown>;
    if (Array.isArray(s.enum) && !s.enum.some((candidate) => jsonValuesEqual(candidate, value))) {
      errors.push(`${path}: 必须是枚举值之一 ${JSON.stringify(s.enum)}`);
    }
    const type = s.type;
    if (type !== undefined) {
      const types = Array.isArray(type)
        ? type.filter((entry): entry is string => typeof entry === 'string')
        : typeof type === 'string'
          ? [type]
          : [];
      const unknownTypes = types.filter((entry) => !SUPPORTED_JSON_SCHEMA_TYPES.has(entry));
      if (unknownTypes.length > 0) {
        errors.push(`${path}: 不支持的 JSON Schema type ${unknownTypes.join(', ')}`);
        return;
      }
      const matches = types.some((entry) => {
        switch (entry) {
          case 'object':
            return value !== null && typeof value === 'object' && !Array.isArray(value);
          case 'array':
            return Array.isArray(value);
          case 'string':
            return typeof value === 'string';
          case 'number':
            return typeof value === 'number' && Number.isFinite(value);
          case 'integer':
            return typeof value === 'number' && Number.isInteger(value);
          case 'boolean':
            return typeof value === 'boolean';
          case 'null':
            return value === null;
          default:
            return false;
        }
      });
      if (!matches) {
        errors.push(`${path}: 类型必须是 ${types.join(' | ')}`);
        return;
      }
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (Array.isArray(s.required)) {
        for (const key of s.required) {
          if (typeof key === 'string' && !Object.hasOwn(record, key)) {
            errors.push(`${path}: 缺少必填字段 "${key}"`);
          }
        }
      }
      const properties =
        s.properties !== undefined && typeof s.properties === 'object' && !Array.isArray(s.properties)
          ? (s.properties as Record<string, unknown>)
          : undefined;
      if (properties !== undefined) {
        for (const [key, sub] of Object.entries(properties)) {
          if (Object.hasOwn(record, key)) check(sub, record[key], `${path}.${key}`);
        }
        if (s.additionalProperties === false) {
          for (const key of Object.keys(record)) {
            if (!Object.hasOwn(properties, key)) {
              errors.push(`${path}: 不允许未知字段 "${key}"`);
            }
          }
        }
      } else if (s.additionalProperties === false && Object.keys(record).length > 0) {
        errors.push(`${path}: 不允许额外字段`);
      }
    }
    if (Array.isArray(value) && s.items !== undefined) {
      value.forEach((entry, index) => check(s.items, entry, `${path}[${index}]`));
    }
    if (typeof value === 'string') {
      if (typeof s.minLength === 'number' && value.length < s.minLength) {
        errors.push(`${path}: 长度小于 ${s.minLength}`);
      }
      if (typeof s.maxLength === 'number' && value.length > s.maxLength) {
        errors.push(`${path}: 长度大于 ${s.maxLength}`);
      }
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        errors.push(`${path}: 数字必须有限（不允许 NaN/Infinity）`);
      } else {
        if (typeof s.minimum === 'number' && value < s.minimum) {
          errors.push(`${path}: 小于最小值 ${s.minimum}`);
        }
        if (typeof s.maximum === 'number' && value > s.maximum) {
          errors.push(`${path}: 大于最大值 ${s.maximum}`);
        }
      }
    }
    if (Array.isArray(value)) {
      if (typeof s.minItems === 'number' && value.length < s.minItems) {
        errors.push(`${path}: 元素少于 ${s.minItems}`);
      }
      if (typeof s.maxItems === 'number' && value.length > s.maxItems) {
        errors.push(`${path}: 元素多于 ${s.maxItems}`);
      }
    }
  };
  check(schema, raw, '结果');
  return errors.length > 0
    ? { ok: false, errors, warnings }
    : { ok: true, value: raw, errors: [], warnings };
}

/** Dispatches built-in contract validation for the validate_contract tool. */
export function validateBuiltinContract(
  contract: string,
  raw: unknown,
  options: ContractParseOptions & { readonly requiredFindingIds?: readonly string[] } = {},
): ContractValidationResult<unknown> {
  switch (contract) {
    case 'review_result':
      return validateReviewResult(raw, options);
    case 'fix_result':
      return validateFixResult(raw, options);
    case 'code_result':
      return validateCodeResult(raw);
    default:
      return {
        ok: false,
        errors: [`未知内置契约 "${contract}"`],
        warnings: [],
      };
  }
}
