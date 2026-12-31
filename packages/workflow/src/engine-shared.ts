import type { NodeExecutionError } from './contracts.js';
import { redactSecrets } from './redaction.js';
import type { NodeContextStore } from './context.js';
import type {
  ApprovalService,
  AttemptService,
  BudgetPort,
  DeletionApprovalService,
  StepJournalService,
} from './persistence.js';
import type { WorkLogRecord } from './records.js';
import type { NodeRuntimeHost } from './runtime.js';
import type { VersionRow, VersionStore } from './staging.js';
import type { RunStatus, WorkflowState } from './state.js';

export type RunControlErrorCode =
  | 'conflict'
  | 'not_found'
  | 'invalid_state'
  | 'hash_mismatch'
  | 'invalid_version'
  | 'invalid_options';

/** Typed run-control failure (conflict/lock/hash/version) for continue/restart. */
export class RunControlError extends Error {
  readonly code: RunControlErrorCode;
  constructor(code: RunControlErrorCode, message: string) {
    super(message);
    this.name = 'RunControlError';
    this.code = code;
  }
}

export interface WorkflowHostBundle {
  readonly host: NodeRuntimeHost;
  readonly controller: AbortController;
  readonly contextStore: NodeContextStore;
  readonly versions: VersionStore;
  readonly attempts: AttemptService;
  readonly journal: StepJournalService;
  readonly approvals: ApprovalService;
  readonly deletionApprovals: DeletionApprovalService;
  readonly budget: BudgetPort;
  getFirstError(): NodeExecutionError | undefined;
  isBudgetExhausted(): boolean;
  dispose(): void;
}

export const MAX_ERROR_MESSAGE_LENGTH = 2000;

/** Masks secrets and truncates engine error text before persistence/events. */
export function sanitizeErrorMessage(message: string): string {
  const redacted = redactSecrets(message);
  return redacted.length <= MAX_ERROR_MESSAGE_LENGTH
    ? redacted
    : `${redacted.slice(0, MAX_ERROR_MESSAGE_LENGTH)}...(已截断)`;
}

/** Returns a sanitized copy of a persisted run error object. */
export function sanitizeRunError<T extends { readonly message: string }>(error: T): T {
  return { ...error, message: sanitizeErrorMessage(error.message) };
}

/**
 * Recursively redacts secret-looking strings in event payloads and truncates
 * `message` fields so engine events never persist raw credentials or huge text.
 */
export function sanitizeEventData(value: unknown, seen: Set<object> = new Set()): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeEventData(item, seen));
    }
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(source)) {
      if (key === 'message' && typeof entry === 'string') {
        result[key] = sanitizeErrorMessage(entry);
      } else {
        result[key] = sanitizeEventData(entry, seen);
      }
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export interface RunWorkflowResult {
  readonly runId: string;
  readonly status: RunStatus;
  readonly state: WorkflowState;
  readonly error?: { readonly code: string; readonly message: string; readonly retryable?: boolean; readonly category?: string };
  readonly runDir: string;
  readonly specHash: string;
  readonly versions: readonly VersionRow[];
  readonly interrupt?: { readonly nodeId: string; readonly value: unknown };
  readonly workLogs: readonly WorkLogRecord[];
}
