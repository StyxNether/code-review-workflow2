import fs from 'node:fs';
import path from 'node:path';
import {
  RunRecordSchema,
  VersionStore,
  WorkflowSpecSchema,
  computeSpecHash,
  createEventEnvelope,
  createEphemeralEventEnvelope,
  exportWorkflowMermaid,
  isValidRunId,
  listIndexedWorkLogs,
  listPlanRecords,
  listRunEventsForRun,
  parseWorkflowSpec,
  parseWorkLogRecord,
  readIndexedRunRecord,
  readJsonFileSafe,
  readStateSnapshotSafe,
  subscribeRunEvents,
  subscribeEphemeralRunEvents,
  type ApprovalDto,
  type ApprovalRow,
  type ApprovalService,
  type DeletionApprovalRow,
  type DeletionApprovalService,
  type EventEnvelopeV1,
  type Finding,
  type FixItem,
  type GraphEdgeDto,
  type GraphNodeDto,
  type NodeGraphStatus,
  type NodeType,
  type EphemeralRunEvent,
  type PersistedRunEvent,
  type PlanRecord,
  type RunDetailDto,
  type RunRecord,
  type RunSpecResponseDto,
  type RunSummaryDto,
  type SqliteConnectionOwner,
  type VersionSummaryDto,
  type WorkLogOutcome,
  type WorkLogRecord,
  type WorkflowSpec,
} from '@crw2/workflow';
import { ApiError } from './errors.js';
import { isPlainObject } from './guards.js';
import type { RunEventBroker } from './sse.js';
import type { EffectiveWorkflowSpec, ServerLogger } from './types.js';

const STALE_RUNNING_MS = 30 * 60 * 1000;

/** Exhaustive work-log outcome -> graph status mapping (no accidental completed). */
const WORKLOG_OUTCOME_STATUS: Record<WorkLogOutcome, NodeGraphStatus> = {
  completed: 'completed',
  failed: 'failed',
  abandoned: 'abandoned',
  interrupted: 'failed',
  denied: 'failed',
  cancelled: 'failed',
  budget_exhausted: 'failed',
};

export type RunEventRow = ReturnType<typeof listRunEventsForRun>[number];

function approvalPrompt(payload: unknown): string | undefined {
  if (isPlainObject(payload) && typeof payload.prompt === 'string') return payload.prompt;
  return undefined;
}

function findingsFromState(state: Record<string, unknown>): Finding[] {
  const review = state.review_result;
  if (isPlainObject(review) && Array.isArray(review.findings)) {
    return review.findings as unknown as Finding[];
  }
  return [];
}

function fixesFromState(state: Record<string, unknown>): FixItem[] {
  const fixes = state.fixes;
  if (isPlainObject(fixes) && Array.isArray(fixes.fixes)) {
    return fixes.fixes as unknown as FixItem[];
  }
  return [];
}

export function toApprovalDtoFromApproval(row: ApprovalRow): ApprovalDto {
  const payload = row.payload;
  return {
    id: row.id,
    source: 'approval',
    runId: row.runId,
    nodeId: row.nodeId,
    kind: row.kind,
    status: row.status,
    payload,
    ...(approvalPrompt(payload) !== undefined ? { prompt: approvalPrompt(payload) } : {}),
    ...(row.decision !== undefined ? { decision: row.decision } : {}),
    ...(row.consumedAt !== undefined ? { consumedAt: row.consumedAt } : {}),
    createdAt: row.createdAt,
  };
}

export function toApprovalDtoFromDeletion(row: DeletionApprovalRow): ApprovalDto {
  return {
    id: row.id,
    source: 'deletion',
    runId: row.runId,
    nodeId: row.nodeId,
    kind: 'deletion',
    status: row.status,
    payload: {
      path: row.path,
      sha256: row.sha256,
      size: row.size,
      reason: row.reason,
      ...(row.findingId !== undefined ? { findingId: row.findingId } : {}),
    },
    prompt: `批准删除 ${row.path}？`,
    path: row.path,
    sha256: row.sha256,
    size: row.size,
    reason: row.reason,
    ...(row.findingId !== undefined ? { findingId: row.findingId } : {}),
    ...(row.decision !== undefined ? { decision: row.decision } : {}),
    ...(row.appliedAt !== undefined ? { appliedAt: row.appliedAt } : {}),
    ...(row.appliedVersion !== undefined ? { appliedVersion: row.appliedVersion } : {}),
    createdAt: row.createdAt,
  };
}

function nodeLabel(node: WorkflowSpec['nodes'][number]): string {
  return node.id;
}

export interface RunDetailDeps {
  readonly owner: SqliteConnectionOwner;
  readonly now: () => Date;
  readonly logger: ServerLogger;
  readonly sanitize: (text: string) => string;
  readonly approvals: ApprovalService;
  readonly deletions: DeletionApprovalService;
  readonly knownTemplates: Readonly<Record<string, WorkflowSpec>>;
  readonly runDirOf: (runId: string) => string;
  readonly getEffectiveWorkflowSpec: (workflowId: string) => EffectiveWorkflowSpec | undefined;
  readonly isActiveRun: (runId: string) => boolean;
}

export interface RunDetailService {
  readRunRecord(runId: string): RunRecord | undefined;
  isPossiblyInterrupted(record: RunRecord, updatedAt?: string): boolean;
  listRunSummaries(filter?: {
    search?: string;
    status?: string;
    sessionId?: string;
  }): RunSummaryDto[];
  readRunSpec(runId: string): RunSpecResponseDto;
  getRunDetail(runId: string): RunDetailDto;
  envelopeForRow(runId: string, row: RunEventRow): EventEnvelopeV1;
  listRunEvents(runId: string, after?: number, limit?: number): EventEnvelopeV1[];
}

/**
 * Assembles run records, summaries, specs and details (the report inputs)
 * from SQLite indexes and on-disk run projections.
 */
export function createRunDetailService(deps: RunDetailDeps): RunDetailService {
  const {
    owner,
    now,
    logger,
    sanitize,
    approvals,
    deletions,
    knownTemplates,
    runDirOf,
    getEffectiveWorkflowSpec,
    isActiveRun,
  } = deps;

  function sanitizeRunRecord(record: RunRecord): RunRecord {
    if (record.error === undefined) return record;
    const cleanMessage = sanitize(record.error.message);
    if (cleanMessage === record.error.message) return record;
    return { ...record, error: { ...record.error, message: cleanMessage } };
  }

  function readRunRecord(runId: string): RunRecord | undefined {
    if (!isValidRunId(runId)) return undefined;
    const indexed = readIndexedRunRecord(owner, runId);
    if (indexed !== undefined) return indexed;
    const read = readJsonFileSafe<unknown>(path.join(runDirOf(runId), 'run.json'));
    if (!read.ok) return undefined;
    const parsed = RunRecordSchema.safeParse(read.data);
    return parsed.success ? (parsed.data as RunRecord) : undefined;
  }

  function isPossiblyInterrupted(record: RunRecord, updatedAt?: string): boolean {
    if (record.status !== 'running') return false;
    if (isActiveRun(record.id)) return false;
    const reference = updatedAt ?? record.startedAt;
    const timestamp = Date.parse(reference);
    if (!Number.isFinite(timestamp)) return false;
    return now().getTime() - timestamp > STALE_RUNNING_MS;
  }

  function listRunSummaries(filter?: {
    search?: string;
    status?: string;
    sessionId?: string;
  }): RunSummaryDto[] {
    const rows = owner
      .prepare('SELECT id, record_json, updated_at FROM runs ORDER BY updated_at DESC, id DESC')
      .all() as Array<{ id: string; record_json: string; updated_at: string }>;
    const result: RunSummaryDto[] = [];
    const search = filter?.search?.trim().toLowerCase();
    for (const row of rows) {
      let record: RunRecord;
      try {
        const parsed = RunRecordSchema.safeParse(JSON.parse(row.record_json));
        if (!parsed.success) continue;
        record = parsed.data as RunRecord;
      } catch {
        continue;
      }
      if (filter?.status !== undefined && filter.status !== '' && record.status !== filter.status) {
        continue;
      }
      if (filter?.sessionId !== undefined && record.sessionId !== filter.sessionId) {
        continue;
      }
      if (search !== undefined && search.length > 0) {
        const haystack = [record.id, record.specId, record.status, record.sessionId ?? '', record.modelRef ?? '']
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(search)) continue;
      }
      result.push({
        record: sanitizeRunRecord(record),
        possiblyInterrupted: isPossiblyInterrupted(record, row.updated_at),
      });
    }
    return result;
  }

  interface ResolvedSnapshotSpec {
    readonly spec: WorkflowSpec;
    readonly warning?: string;
  }

  function parseSnapshotSpec(
    raw: unknown,
  ): { readonly ok: true; readonly spec: WorkflowSpec } | { readonly ok: false; readonly error: string } {
    try {
      return { ok: true, spec: parseWorkflowSpec(raw, { knownTemplates }) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  function resolveSnapshotSpec(
    record: RunRecord,
    raw: unknown,
    hasSnapshot: boolean,
  ): ResolvedSnapshotSpec {
    // Rescan workflows first so knownTemplates reflects deleted/added custom
    // subworkflows when validating a historical snapshot.
    const effective = getEffectiveWorkflowSpec(record.specId);
    if (hasSnapshot) {
      const parsed = parseSnapshotSpec(raw);
      if (parsed.ok) return { spec: parsed.spec };
      // A historical snapshot may reference a custom subworkflow that was later
      // deleted (or another semantic failure): degrade to the structurally valid
      // recorded snapshot with a warning instead of failing the detail/report.
      const structural = WorkflowSpecSchema.safeParse(raw);
      if (structural.success) {
        return {
          spec: structural.data as WorkflowSpec,
          warning: `Spec 快照语义校验失败，已降级展示原始快照（可能依赖已删除的自定义子工作流）：${sanitize(parsed.error)}`,
        };
      }
      if (effective !== undefined) {
        return {
          spec: effective.spec,
          warning: 'Spec 快照语义校验失败，当前展示为工作流最新定义，可能与本次运行不一致',
        };
      }
      throw new ApiError(500, 'internal', `运行 ${record.id} 的 Spec 快照不可读`);
    }
    if (effective === undefined) {
      throw new ApiError(500, 'internal', `运行 ${record.id} 的 Spec 快照不可读`);
    }
    return {
      spec: effective.spec,
      warning: 'Spec 快照缺失或损坏，当前展示为工作流最新定义，可能与本次运行不一致',
    };
  }

  function readRunSpec(runId: string): RunSpecResponseDto {
    const record = readRunRecord(runId);
    if (record === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    const read = readJsonFileSafe<unknown>(path.join(runDirOf(runId), 'spec.json'));
    const resolved = resolveSnapshotSpec(record, read.data, read.ok);
    const spec = resolved.spec;
    const specHash = computeSpecHash(spec);
    return {
      runId,
      specId: spec.id,
      ...(record.specRevision !== undefined ? { specRevision: record.specRevision } : {}),
      specHash,
      spec,
      mermaid: exportWorkflowMermaid(spec, specHash),
      source: 'snapshot',
      ...(resolved.warning !== undefined ? { specSnapshotWarning: resolved.warning } : {}),
    };
  }

  function getRunDetail(runId: string): RunDetailDto {
    const record = readRunRecord(runId);
    if (record === undefined) {
      throw new ApiError(404, 'not_found', `运行不存在：${runId}`);
    }
    const runDir = runDirOf(runId);
    const stateRead = readStateSnapshotSafe(runDir);
    const state = stateRead.ok && stateRead.data !== undefined ? stateRead.data.state : {};
    const specRead = readJsonFileSafe<unknown>(path.join(runDir, 'spec.json'));
    const resolvedSpec = resolveSnapshotSpec(record, specRead.data, specRead.ok);
    const spec = resolvedSpec.spec;
    const specSnapshotWarning = resolvedSpec.warning;
    const specHash = computeSpecHash(spec);
    const mermaid = exportWorkflowMermaid(spec, specHash);

    let versions: VersionSummaryDto[] = [];
    try {
      const store = new VersionStore({ runDir, runId, owner, now });
      versions = store.listVersions().map((row) => ({
        versionName: row.versionName,
        versionNo: row.versionNo,
        fingerprint: row.fingerprint,
        createdAt: row.createdAt,
        manifest: row.manifest,
      }));
    } catch (error) {
      logger.error(`读取版本列表失败：${runId}`, error);
    }

    const workLogs: WorkLogRecord[] = [];
    for (const row of listIndexedWorkLogs(owner, runId)) {
      try {
        const log = parseWorkLogRecord(JSON.parse(row.recordJson));
        if (log.error !== undefined) {
          const cleanMessage = sanitize(log.error.message);
          workLogs.push(
            cleanMessage === log.error.message
              ? log
              : { ...log, error: { ...log.error, message: cleanMessage } },
          );
        } else {
          workLogs.push(log);
        }
      } catch {
        // Skip corrupt work log rows; the report degrades gracefully.
      }
    }

    const approvalRows = approvals.listByRun(runId).map(toApprovalDtoFromApproval);
    const deletionRows = deletions.listByRun(runId).map(toApprovalDtoFromDeletion);

    let plans: PlanRecord[] = [];
    try {
      plans = listPlanRecords(owner, runId);
    } catch (error) {
      logger.error(`读取计划记录失败：${runId}`, error);
    }

    const childRows = owner
      .prepare('SELECT record_json FROM runs WHERE parent_run_id = ? ORDER BY updated_at ASC, id ASC')
      .all(runId) as Array<{ record_json: string }>;
    const children: RunRecord[] = [];
    for (const row of childRows) {
      try {
        const parsed = RunRecordSchema.safeParse(JSON.parse(row.record_json));
        if (parsed.success) children.push(sanitizeRunRecord(parsed.data as RunRecord));
      } catch {
        // ignore corrupt child record
      }
    }

    const events = listRunEventsForRun(owner, runId);
    const eventStatus = new Map<string, NodeGraphStatus>();
    for (const event of events) {
      if (!isPlainObject(event.data)) continue;
      const nodeId = typeof event.data.nodeId === 'string' ? event.data.nodeId : undefined;
      if (nodeId === undefined) continue;
      if (event.type === 'node.started') eventStatus.set(nodeId, 'running');
      else if (event.type === 'node.completed') eventStatus.set(nodeId, 'completed');
      else if (event.type === 'node.failed') eventStatus.set(nodeId, 'failed');
      else if (event.type === 'node.retried') eventStatus.set(nodeId, 'retried');
      else if (event.type === 'node.abandoned') eventStatus.set(nodeId, 'abandoned');
    }

    const nodes: GraphNodeDto[] = spec.nodes.map((node) => {
      const logs = workLogs.filter((log) => log.nodeId === node.id);
      const lastLog = logs[logs.length - 1];
      const executions = new Set(logs.map((log) => log.executionKey)).size;
      let status: NodeGraphStatus = eventStatus.get(node.id) ?? 'idle';
      if (!eventStatus.has(node.id) && lastLog !== undefined) {
        status = WORKLOG_OUTCOME_STATUS[lastLog.outcome] ?? 'failed';
      }
      return {
        id: node.id,
        type: node.type as NodeType,
        ...('role' in node && typeof node.role === 'string' ? { role: node.role } : {}),
        label: nodeLabel(node),
        entry: spec.entry === node.id,
        status,
        executions,
        attempts: new Set(logs.map((log) => log.attemptKey)).size,
        ...(lastLog !== undefined
          ? {
              lastOutcome: lastLog.outcome,
              lastDurationMs: lastLog.durationMs,
              context: {
                contextKey: lastLog.contextKey,
                executionKey: lastLog.executionKey,
                attemptKey: lastLog.attemptKey,
                attempt: lastLog.attempt,
              },
            }
          : {}),
      };
    });
    const edges: GraphEdgeDto[] = spec.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      ...(edge.when !== undefined ? { when: edge.when } : {}),
      ...(edge.label !== undefined ? { label: edge.label } : {}),
    }));

    const indexedUpdatedAt = owner
      .prepare('SELECT updated_at FROM runs WHERE id = ?')
      .get(runId) as { updated_at: string } | undefined;
    return {
      record: sanitizeRunRecord(record),
      possiblyInterrupted: isPossiblyInterrupted(record, indexedUpdatedAt?.updated_at),
      state,
      spec,
      specHash,
      ...(record.specRevision !== undefined ? { specRevision: record.specRevision } : {}),
      graph: { nodes, edges, mermaid },
      versions,
      workLogs,
      approvals: approvalRows,
      deletionApprovals: deletionRows,
      plans,
      children,
      findings: findingsFromState(state),
      fixes: fixesFromState(state),
      reportAvailable: fs.existsSync(runDir),
      eventsCount: events.length,
      ...(specSnapshotWarning !== undefined ? { specSnapshotWarning } : {}),
    };
  }

  function envelopeForRow(runId: string, row: RunEventRow): EventEnvelopeV1 {
    const record = readIndexedRunRecord(owner, runId);
    return createEventEnvelope({
      runId,
      ...(record?.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      seq: row.seq,
      ts: row.createdAt,
      type: row.type,
      data: row.data,
    });
  }

  function listRunEvents(runId: string, after = -1, limit?: number): EventEnvelopeV1[] {
    const record = readIndexedRunRecord(owner, runId);
    return listRunEventsForRun(owner, runId, {
      afterSeq: after,
      ...(limit !== undefined ? { limit } : {}),
    }).map((row) =>
      createEventEnvelope({
        runId,
        ...(record?.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
        seq: row.seq,
        ts: row.createdAt,
        type: row.type,
        data: row.data,
      }),
    );
  }

  return {
    readRunRecord,
    isPossiblyInterrupted,
    listRunSummaries,
    readRunSpec,
    getRunDetail,
    envelopeForRow,
    listRunEvents,
  };
}

export interface RunEventBridgeDeps {
  readonly broker: RunEventBroker;
  readonly logger: ServerLogger;
}

/**
 * Bridges persisted run events (durable) and live-only activity events
 * (ephemeral) into the SSE broker.
 */
export function bridgeRunEvents(deps: RunEventBridgeDeps): () => void {
  const { broker, logger } = deps;
  const unsubscribeDurable = subscribeRunEvents((event: PersistedRunEvent) => {
    try {
      const envelope = createEventEnvelope({
        runId: event.runId,
        ...(event.sessionId !== undefined ? { sessionId: event.sessionId } : {}),
        seq: event.seq,
        ts: event.ts,
        type: event.type,
        data: event.data,
      });
      broker.publish(envelope);
    } catch (error) {
      logger.error('构建事件信封失败', error);
    }
  });
  const unsubscribeEphemeral = subscribeEphemeralRunEvents((event: EphemeralRunEvent) => {
    try {
      const envelope = createEphemeralEventEnvelope({
        runId: event.runId,
        ...(event.sessionId !== undefined ? { sessionId: event.sessionId } : {}),
        ts: event.ts,
        type: event.type,
        data: event.data,
      });
      broker.publishEphemeral(envelope);
    } catch (error) {
      logger.error('构建实时事件信封失败', error);
    }
  });
  return () => {
    unsubscribeDurable();
    unsubscribeEphemeral();
  };
}
