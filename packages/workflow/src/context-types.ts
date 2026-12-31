import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';
import { IDENTIFIER_PATTERN } from './spec.js';
import {
  assertRunId,
  assertSessionId,
  isValidRunId,
  isValidSessionId,
} from './records.js';

/** Default token estimate used when no core estimator is supplied (chars / 4). */
export function defaultEstimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

export class ContextRebuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextRebuildError';
  }
}

const NODE_ID_PATTERN = IDENTIFIER_PATTERN;
const EXECUTION_KEY_PATTERN = /^([A-Za-z][A-Za-z0-9_-]*)@([1-9]\d{0,14})$/;

export class ContextKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextKeyError';
  }
}

export interface ContextKeyParts {
  readonly kind: 'run' | 'session';
  readonly scopeId: string;
  readonly nodeId: string;
  readonly contextKey: string;
}

/**
 * Builds a contextKey: standalone run `<runId>:<nodeId>`, session
 * `<sessionId>:<nodeId>` (Design §4.2). Exactly one of runId/sessionId.
 */
export function makeContextKey(scope: {
  readonly runId?: string;
  readonly sessionId?: string;
  readonly nodeId: string;
}): string {
  const hasRun = scope.runId !== undefined;
  const hasSession = scope.sessionId !== undefined;
  if (hasRun === hasSession) {
    throw new ContextKeyError('makeContextKey 需要且只能提供 runId 或 sessionId 之一');
  }
  if (!NODE_ID_PATTERN.test(scope.nodeId)) {
    throw new ContextKeyError(`无效的 nodeId：${JSON.stringify(scope.nodeId)}`);
  }
  if (hasRun) {
    assertRunId(scope.runId);
    return `${scope.runId}:${scope.nodeId}`;
  }
  assertSessionId(scope.sessionId);
  return `${scope.sessionId}:${scope.nodeId}`;
}

/** Parses `<runId|sessionId>:<nodeId>` back into parts. */
export function parseContextKey(contextKey: string): ContextKeyParts {
  const separator = contextKey.indexOf(':');
  if (separator <= 0 || separator !== contextKey.lastIndexOf(':')) {
    throw new ContextKeyError(`无效的 contextKey：${JSON.stringify(contextKey)}`);
  }
  const scopeId = contextKey.slice(0, separator);
  const nodeId = contextKey.slice(separator + 1);
  if (!NODE_ID_PATTERN.test(nodeId)) {
    throw new ContextKeyError(`无效的 contextKey nodeId：${JSON.stringify(nodeId)}`);
  }
  if (isValidRunId(scopeId)) {
    return { kind: 'run', scopeId, nodeId, contextKey };
  }
  if (isValidSessionId(scopeId)) {
    return { kind: 'session', scopeId, nodeId, contextKey };
  }
  throw new ContextKeyError(
    `无效的 contextKey scopeId：${JSON.stringify(scopeId)}（必须为 runId 或 sessionId）`,
  );
}

/** Returns true when contextKey matches the whitelisted format. */
export function isValidContextKey(contextKey: string): boolean {
  try {
    parseContextKey(contextKey);
    return true;
  } catch {
    return false;
  }
}

/** Builds `<nodeId>@<executionNo>` (executionNo starts at 1). */
export function makeExecutionKey(nodeId: string, executionNo: number): string {
  if (!NODE_ID_PATTERN.test(nodeId)) {
    throw new ContextKeyError(`无效的 nodeId：${JSON.stringify(nodeId)}`);
  }
  if (!Number.isSafeInteger(executionNo) || executionNo < 1 || executionNo > 999_999_999_999_999) {
    throw new ContextKeyError(`executionNo 必须是 >= 1 的安全整数，收到 ${JSON.stringify(executionNo)}`);
  }
  return `${nodeId}@${executionNo}`;
}

export interface ExecutionKeyParts {
  readonly nodeId: string;
  readonly executionNo: number;
  readonly executionKey: string;
}

/** Parses `<nodeId>@<executionNo>`. */
export function parseExecutionKey(executionKey: string): ExecutionKeyParts {
  const match = EXECUTION_KEY_PATTERN.exec(executionKey);
  if (match === null) {
    throw new ContextKeyError(`无效的 executionKey：${JSON.stringify(executionKey)}`);
  }
  const executionNo = Number(match[2]!);
  if (!Number.isSafeInteger(executionNo)) {
    throw new ContextKeyError(`executionKey 数字超出安全范围：${JSON.stringify(executionKey)}`);
  }
  return {
    nodeId: match[1]!,
    executionNo,
    executionKey,
  };
}

/** Builds `<executionKey>@<attemptNo>` (attemptNo starts at 1). */
export function makeAttemptKey(executionKey: string, attemptNo: number): string {
  parseExecutionKey(executionKey);
  if (!Number.isSafeInteger(attemptNo) || attemptNo < 1 || attemptNo > 999_999_999_999_999) {
    throw new ContextKeyError(`attemptNo 必须是 >= 1 的安全整数，收到 ${JSON.stringify(attemptNo)}`);
  }
  return `${executionKey}@${attemptNo}`;
}

export interface AttemptKeyParts {
  readonly nodeId: string;
  readonly executionNo: number;
  readonly attemptNo: number;
  readonly executionKey: string;
  readonly attemptKey: string;
}

/** Parses `<nodeId>@<executionNo>@<attemptNo>`. */
export function parseAttemptKey(attemptKey: string): AttemptKeyParts {
  const separator = attemptKey.lastIndexOf('@');
  if (separator <= 0) {
    throw new ContextKeyError(`无效的 attemptKey：${JSON.stringify(attemptKey)}`);
  }
  const executionKey = attemptKey.slice(0, separator);
  const attemptPart = attemptKey.slice(separator + 1);
  if (!/^[1-9]\d{0,14}$/.test(attemptPart)) {
    throw new ContextKeyError(`无效的 attemptNo：${JSON.stringify(attemptPart)}`);
  }
  const attemptNo = Number(attemptPart);
  if (!Number.isSafeInteger(attemptNo)) {
    throw new ContextKeyError(`attemptNo 超出安全范围：${JSON.stringify(attemptKey)}`);
  }
  const execution = parseExecutionKey(executionKey);
  return {
    ...execution,
    attemptNo: attemptNo,
    attemptKey,
  };
}

export const ContextKeySchema = z
  .string()
  .min(1)
  .refine(isValidContextKey, 'contextKey 必须形如 <runId|sessionId>:<nodeId>');
export const ExecutionKeySchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}$/, 'executionKey 必须形如 <nodeId>@<executionNo>');
export const AttemptKeySchema = z
  .string()
  .regex(
    /^[A-Za-z][A-Za-z0-9_-]*@[1-9]\d{0,14}@[1-9]\d{0,14}$/,
    'attemptKey 必须形如 <nodeId>@<executionNo>@<attemptNo>',
  );

// ---------------------------------------------------------------------------
// Epoch binding
// ---------------------------------------------------------------------------

export const ContextBindingSchema = z.strictObject({
  specHash: z.string().min(1),
  rolePromptHash: z.string().min(1),
  toolSchemaHash: z.string().min(1),
});
export type ContextBinding = z.infer<typeof ContextBindingSchema>;

/** Returns true when all three binding hashes match. */
export function bindingsEqual(a: ContextBinding, b: ContextBinding): boolean {
  return (
    a.specHash === b.specHash &&
    a.rolePromptHash === b.rolePromptHash &&
    a.toolSchemaHash === b.toolSchemaHash
  );
}

export const NodeContextSchema = z.strictObject({
  contextKey: ContextKeySchema,
  sessionId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  nodeId: z.string().regex(NODE_ID_PATTERN),
  currentEpoch: z.number().int().min(1),
  binding: ContextBindingSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type NodeContextRow = z.infer<typeof NodeContextSchema>;

export const ContextEpochStatusSchema = z.enum(['active', 'archived']);

export const ArchivedCoversSeqSchema = z.strictObject({
  fromSeq: z.number().int().nonnegative(),
  toSeq: z.number().int().nonnegative(),
});
export type ArchivedCoversSeq = z.infer<typeof ArchivedCoversSeqSchema>;

export const NodeContextEpochSchema = z.strictObject({
  contextKey: ContextKeySchema,
  epochNo: z.number().int().min(1),
  binding: ContextBindingSchema,
  status: ContextEpochStatusSchema,
  archivedCoversSeq: ArchivedCoversSeqSchema.nullable(),
  oldRolePrefixFp: z.string().nullable(),
  newRolePrefixFp: z.string().nullable(),
  oldRequestPrefixFp: z.string().nullable(),
  newRequestPrefixFp: z.string().nullable(),
  oldTokens: z.number().int().nonnegative().nullable(),
  newTokens: z.number().int().nonnegative().nullable(),
  summaryMessageId: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type NodeContextEpochRow = z.infer<typeof NodeContextEpochSchema>;

export const NODE_MESSAGE_STATUSES = ['committed', 'abandoned'] as const;
export type NodeMessageStatus = (typeof NODE_MESSAGE_STATUSES)[number];

export const NodeMessageSchema = z.strictObject({
  id: z.number().int().nonnegative(),
  contextKey: ContextKeySchema,
  epochNo: z.number().int().min(1),
  executionKey: ExecutionKeySchema,
  attemptKey: AttemptKeySchema,
  attempt: z.number().int().min(1),
  seq: z.number().int().nonnegative(),
  role: z.string().min(1),
  contentRef: z.string().min(1),
  status: z.enum(NODE_MESSAGE_STATUSES),
  createdAt: IsoDateTimeSchema,
});
export type NodeMessageRow = z.infer<typeof NodeMessageSchema>;

export interface EnsureEpochParams {
  readonly contextKey: string;
  readonly binding: ContextBinding;
  /** Force opening a new epoch (e.g. compaction); drift also opens one. */
  readonly forceNewEpoch?: boolean;
  readonly rolePrefixFingerprint?: string;
  readonly requestPrefixFingerprint?: string;
  readonly tokenCount?: number;
  readonly now?: string;
}

export interface EnsureEpochResult {
  readonly context: NodeContextRow;
  readonly epoch: NodeContextEpochRow;
  readonly createdNewEpoch: boolean;
  readonly epochCreated: boolean;
}

export interface UpdateEpochProgressParams {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly rolePrefixFingerprint?: string;
  readonly requestPrefixFingerprint?: string;
  readonly tokenCount?: number;
  readonly now?: string;
}

export interface CompactContextParams {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly attempt: number;
  readonly summary: string;
  /** Rows with seq >= retainedFromSeq are copied into the new epoch as the retained tail. */
  readonly retainedFromSeq: number;
  readonly binding?: ContextBinding;
  readonly rolePrefixFingerprint?: string;
  readonly oldRolePrefixFp?: string;
  readonly newRolePrefixFp?: string;
  readonly oldRequestPrefixFp?: string;
  readonly newRequestPrefixFp?: string;
  readonly oldTokenCount?: number;
  readonly newTokenCount?: number;
  readonly estimateTokens?: (text: string) => number;
  readonly now?: string;
}

export interface CompactionResult {
  readonly context: NodeContextRow;
  readonly archivedEpoch: NodeContextEpochRow;
  readonly epoch: NodeContextEpochRow;
  readonly summaryMessage: NodeMessageRow;
  readonly retainedMessages: readonly NodeMessageRow[];
  /** Archived committed seq coverage; null when no committed row was archived. */
  readonly archivedCoversSeq: ArchivedCoversSeq | null;
  readonly summaryMessageId: string;
}

export interface AppendMessageParams {
  readonly contextKey: string;
  readonly epochNo: number;
  readonly executionKey: string;
  readonly attemptKey: string;
  readonly attempt: number;
  readonly role: string;
  readonly contentRef: string;
  readonly status?: NodeMessageStatus;
  readonly now?: string;
}

/** NodeContext store port implemented by the SQLite store (Design §8). */
export interface NodeContextStore {
  getContext(contextKey: string): NodeContextRow | undefined;
  getEpoch(contextKey: string, epochNo: number): NodeContextEpochRow | undefined;
  listEpochs(contextKey: string): NodeContextEpochRow[];
  ensureEpoch(params: EnsureEpochParams): EnsureEpochResult;
  updateEpochProgress(params: UpdateEpochProgressParams): NodeContextEpochRow;
  appendMessage(params: AppendMessageParams): NodeMessageRow;
  appendMessages(params: readonly AppendMessageParams[]): NodeMessageRow[];
  markAttemptAbandoned(contextKey: string, epochNo: number, attemptKey: string): number;
  listMessages(
    contextKey: string,
    epochNo: number,
    options?: { includeAbandoned?: boolean; attemptKey?: string },
  ): NodeMessageRow[];
  getPromptMessages(contextKey: string, epochNo: number): NodeMessageRow[];
  compactContext(params: CompactContextParams): CompactionResult;
}
