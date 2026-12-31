import type { SettingsFormValues } from './settings-form';

/**
 * Client-side mirrors of the shared server/CLI validation constraints (Design
 * §14, settings.ts, spec-patches, memory-schema). Server validation remains the
 * authority; these helpers only surface the same field errors earlier.
 */
export const CONFIG_ROUND_MAX = 20;
export const THINKING_MAX_LENGTH = 64;
export const MODEL_REF_MAX_LENGTH = 200;
export const CONTEXT_BUDGET_MIN = 1024;
export const CONTEXT_BUDGET_MAX = 1_000_000;
export const RATIONALE_MAX_LENGTH = 2000;
export const MEMORY_CONTENT_MAX_LENGTH = 1000;
export const MEMORY_REASON_MAX_LENGTH = 500;
export const MEMORY_SCOPE_ID_MAX_LENGTH = 200;

const BUDGET_THINKING_PATTERN = /^budget:(\d+)$/;
const PERMISSION_MODES = ['ask', 'auto', 'full'] as const;

export type FieldErrors = Record<string, string>;

export interface SettingsValidationOptions {
  thinkingLevels: readonly string[];
}

export interface SettingsFormPayload {
  modelRef: string | null;
  thinking: string | null;
  rounds: { default: number; limit: number };
  permissionMode: string;
  disableExec: boolean;
  parallelReview: boolean;
  severeOnly: boolean;
  contextTokenBudget: number | null;
}

export type SettingsValidationResult =
  | { ok: true; payload: SettingsFormPayload }
  | { ok: false; fieldErrors: FieldErrors };

function parseIntegerText(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '' || !/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

/** Mirrors validateThinkingSelector: known level from the shared table or budget:<n>. */
export function isValidThinkingSelector(value: string, levels: readonly string[]): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > THINKING_MAX_LENGTH) return false;
  if (levels.includes(trimmed)) return true;
  const match = BUDGET_THINKING_PATTERN.exec(trimmed);
  if (match === null) return false;
  const amount = Number(match[1]);
  return Number.isSafeInteger(amount) && amount > 0;
}

/** Validates the settings form and builds the PUT /api/config payload. */
export function validateSettingsForm(
  values: SettingsFormValues,
  options: SettingsValidationOptions,
): SettingsValidationResult {
  const fieldErrors: FieldErrors = {};

  const modelRef = values.modelRef.trim();
  if (modelRef.length > MODEL_REF_MAX_LENGTH) {
    fieldErrors.modelRef = `默认模型不能超过 ${MODEL_REF_MAX_LENGTH} 字符`;
  }

  const thinking = values.thinking.trim();
  if (thinking.length > 0 && !isValidThinkingSelector(thinking, options.thinkingLevels)) {
    fieldErrors.thinking =
      thinking.length > THINKING_MAX_LENGTH
        ? `思考挡位不能超过 ${THINKING_MAX_LENGTH} 字符`
        : `未知 thinking 挡位 ${JSON.stringify(thinking)}；可用挡位：${options.thinkingLevels.join(', ')}, budget:<n>`;
  }

  const roundDefault = parseIntegerText(values.roundDefault);
  if (roundDefault === null || roundDefault < 0 || roundDefault > CONFIG_ROUND_MAX) {
    fieldErrors.roundDefault = `默认轮次必须是 0–${CONFIG_ROUND_MAX} 的整数`;
  }
  const roundLimit = parseIntegerText(values.roundLimit);
  if (roundLimit === null || roundLimit < 0 || roundLimit > CONFIG_ROUND_MAX) {
    fieldErrors.roundLimit = `配置校验上限 limit 必须是 0–${CONFIG_ROUND_MAX} 的整数`;
  }
  if (
    fieldErrors.roundDefault === undefined &&
    fieldErrors.roundLimit === undefined &&
    roundDefault !== null &&
    roundLimit !== null &&
    roundDefault > roundLimit
  ) {
    fieldErrors.roundLimit = `轮次必须满足 0 ≤ default ≤ limit ≤ ${CONFIG_ROUND_MAX}`;
  }

  if (!(PERMISSION_MODES as readonly string[]).includes(values.permissionMode)) {
    fieldErrors.permissionMode = '权限模式必须是 ask、auto 或 full';
  }

  const budgetRaw = values.contextTokenBudget.trim();
  let contextTokenBudget: number | null = null;
  if (budgetRaw.length > 0) {
    const parsed = parseIntegerText(budgetRaw);
    if (
      parsed === null ||
      parsed < CONTEXT_BUDGET_MIN ||
      parsed > CONTEXT_BUDGET_MAX
    ) {
      fieldErrors.contextTokenBudget = `上下文 token 预算必须是 ${CONTEXT_BUDGET_MIN}–${CONTEXT_BUDGET_MAX} 的整数`;
    } else {
      contextTokenBudget = parsed;
    }
  }

  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  return {
    ok: true,
    payload: {
      modelRef: modelRef.length > 0 ? modelRef : null,
      thinking: thinking.length > 0 ? thinking : null,
      rounds: { default: roundDefault!, limit: roundLimit! },
      permissionMode: values.permissionMode,
      disableExec: values.disableExec,
      parallelReview: values.parallelReview,
      severeOnly: values.severeOnly,
      contextTokenBudget,
    },
  };
}

/** Mirrors SpecPatchProposeRequestSchema.rationale: trimmed, length 1–2000. */
export function validateRationale(
  raw: string,
  label = '提案理由',
): { ok: true; value: string } | { ok: false; message: string } {
  const value = raw.trim();
  if (value.length === 0) return { ok: false, message: `${label}不能为空` };
  if (value.length > RATIONALE_MAX_LENGTH) {
    return { ok: false, message: `${label}不能超过 ${RATIONALE_MAX_LENGTH} 字符` };
  }
  return { ok: true, value };
}

/** Mirrors SpecPatchDecisionRequestSchema.reason: optional, trimmed, max 2000. */
export function validateOptionalDecisionReason(
  raw: string,
  label = '决定理由',
): { ok: true; value?: string } | { ok: false; message: string } {
  const value = raw.trim();
  if (value.length === 0) return { ok: true };
  if (value.length > RATIONALE_MAX_LENGTH) {
    return { ok: false, message: `${label}不能超过 ${RATIONALE_MAX_LENGTH} 字符` };
  }
  return { ok: true, value };
}

export interface MemoryCorrectionInput {
  content: string;
  reason?: string;
}

export type MemoryCorrectionResult =
  | { ok: true; content: string; reason?: string }
  | { ok: false; fieldErrors: FieldErrors };

/** Mirrors MemoryCorrectRequestSchema: content 1–1000, optional reason 1–500. */
export function validateMemoryCorrection(input: MemoryCorrectionInput): MemoryCorrectionResult {
  const fieldErrors: FieldErrors = {};
  if (input.content.trim().length === 0) {
    fieldErrors.content = '修正内容不能为空';
  } else if (input.content.length > MEMORY_CONTENT_MAX_LENGTH) {
    fieldErrors.content = `修正内容不能超过 ${MEMORY_CONTENT_MAX_LENGTH} 字符`;
  }
  const reason = (input.reason ?? '').trim();
  if (reason.length > MEMORY_REASON_MAX_LENGTH) {
    fieldErrors.reason = `理由不能超过 ${MEMORY_REASON_MAX_LENGTH} 字符`;
  }
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  return { ok: true, content: input.content, ...(reason.length > 0 ? { reason } : {}) };
}

export interface MemoryCompactInput {
  scopeId: string;
  reason?: string;
}

export type MemoryCompactResult =
  | { ok: true; scopeId: string; reason?: string }
  | { ok: false; fieldErrors: FieldErrors };

/** Mirrors MemoryCompactRequestSchema: required scope id ≤200, optional reason ≤500. */
export function validateMemoryCompact(input: MemoryCompactInput): MemoryCompactResult {
  const fieldErrors: FieldErrors = {};
  const scopeId = input.scopeId.trim();
  if (scopeId.length === 0) {
    fieldErrors.scopeId = '请填写作用域 id';
  } else if (scopeId.length > MEMORY_SCOPE_ID_MAX_LENGTH) {
    fieldErrors.scopeId = `作用域 id 不能超过 ${MEMORY_SCOPE_ID_MAX_LENGTH} 字符`;
  }
  const reason = (input.reason ?? '').trim();
  if (reason.length > MEMORY_REASON_MAX_LENGTH) {
    fieldErrors.reason = `整理理由不能超过 ${MEMORY_REASON_MAX_LENGTH} 字符`;
  }
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  return { ok: true, scopeId, ...(reason.length > 0 ? { reason } : {}) };
}

/** Mirrors MemoryRollbackRequestSchema.reason: optional, trimmed, max 500. */
export function validateMemoryRollback(
  raw: string,
): { ok: true; value?: string } | { ok: false; message: string } {
  const value = raw.trim();
  if (value.length === 0) return { ok: true };
  if (value.length > MEMORY_REASON_MAX_LENGTH) {
    return { ok: false, message: `回滚理由不能超过 ${MEMORY_REASON_MAX_LENGTH} 字符` };
  }
  return { ok: true, value };
}
