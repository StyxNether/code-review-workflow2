import type { EphemeralEventEnvelopeV1, EventEnvelopeV1 } from '@crw2/workflow/protocol';

export type LiveToolStatus = 'running' | 'ok' | 'error' | 'denied' | 'cancelled';

export interface LiveToolActivity {
  callId: string;
  tool: string;
  argsSummary: string;
  status: LiveToolStatus;
  durationMs?: number;
  preview?: string;
  error?: string;
}

export interface LiveNodeActivity {
  nodeId: string;
  nodeType?: string;
  executionKey?: string;
  attemptKey?: string;
  attempt?: number;
  startedAtMs: number;
  lastEventAtMs: number;
  messageId?: string;
  /** Accumulated streaming text for the current message. */
  text: string;
  /** Accumulated provider-supplied reasoning (never fabricated). */
  reasoning: string;
  /** Final assistant answer delivered by message.completed. */
  finalText?: string;
  tools: LiveToolActivity[];
  completed: boolean;
}

export type LiveActivityMap = Readonly<Record<string, LiveNodeActivity>>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function activityKey(data: Record<string, unknown>, fallback: string): string {
  return asString(data.attemptKey) ?? fallback;
}

function initialActivity(
  nodeId: string,
  data: Record<string, unknown>,
  nowMs: number,
): LiveNodeActivity {
  return {
    nodeId,
    ...(asString(data.nodeType) !== undefined ? { nodeType: asString(data.nodeType) } : {}),
    ...(asString(data.executionKey) !== undefined ? { executionKey: asString(data.executionKey) } : {}),
    ...(asString(data.attemptKey) !== undefined ? { attemptKey: asString(data.attemptKey) } : {}),
    ...(asNumber(data.attempt) !== undefined ? { attempt: asNumber(data.attempt) } : {}),
    startedAtMs: nowMs,
    lastEventAtMs: nowMs,
    text: '',
    reasoning: '',
    tools: [],
    completed: false,
  };
}

/**
 * Applies a durable node lifecycle event (node.started/completed/failed/...)
 * to the live activity map so a node shows up before its first delta and is
 * marked finished when the durable completion arrives. Non-node events are
 * ignored. Returns the same map reference when nothing changes.
 */
export function applyDurableToLiveActivity(
  map: LiveActivityMap,
  event: EventEnvelopeV1,
  nowMs: number,
): LiveActivityMap {
  const data = asRecord(event.data);
  if (data === undefined) return map;
  const nodeId = asString(data.nodeId);
  if (nodeId === undefined) return map;
  const parsedTs = Date.parse(event.ts);
  const tsMs = Number.isFinite(parsedTs) ? parsedTs : nowMs;
  const key = activityKey(data, nodeId);
  const existing = map[key];
  if (event.type === 'node.started') {
    const next = initialActivity(nodeId, data, tsMs);
    return { ...map, [key]: next };
  }
  if (
    event.type === 'node.completed' ||
    event.type === 'node.failed' ||
    event.type === 'node.abandoned' ||
    event.type === 'node.retried'
  ) {
    if (existing === undefined) return map;
    return {
      ...map,
      [key]: {
        ...existing,
        lastEventAtMs: tsMs,
        completed: true,
      },
    };
  }
  return map;
}

/**
 * Applies one live-only event (message/reasoning deltas, completed answer,
 * tool start/result) to the live activity map. Event payloads are attributed
 * by attemptKey (or nodeId fallback) and never persisted.
 */
export function applyEphemeralToLiveActivity(
  map: LiveActivityMap,
  event: EphemeralEventEnvelopeV1,
  nowMs: number,
): LiveActivityMap {
  const data = asRecord(event.data);
  if (data === undefined) return map;
  const nodeId = asString(data.nodeId);
  if (nodeId === undefined) return map;
  const key = activityKey(data, nodeId);
  const existing = map[key] ?? initialActivity(nodeId, data, nowMs);
  const incomingMessageId = asString(data.messageId);
  const messageChanged =
    incomingMessageId !== undefined &&
    existing.messageId !== undefined &&
    incomingMessageId !== existing.messageId;
  const base: LiveNodeActivity = {
    ...existing,
    ...(asString(data.nodeType) !== undefined ? { nodeType: asString(data.nodeType) } : {}),
    ...(asString(data.executionKey) !== undefined ? { executionKey: asString(data.executionKey) } : {}),
    ...(asString(data.attemptKey) !== undefined ? { attemptKey: asString(data.attemptKey) } : {}),
    ...(asNumber(data.attempt) !== undefined ? { attempt: asNumber(data.attempt) } : {}),
    lastEventAtMs: nowMs,
    ...(messageChanged || (existing.messageId === undefined && incomingMessageId !== undefined)
      ? {
          messageId: incomingMessageId,
          text: '',
          reasoning: '',
          finalText: undefined,
        }
      : incomingMessageId !== undefined
        ? { messageId: incomingMessageId }
        : {}),
  };
  if (event.type === 'message.delta') {
    const delta = asString(data.delta) ?? '';
    if (delta.length === 0) return map;
    return { ...map, [key]: { ...base, text: base.text + delta } };
  }
  if (event.type === 'reasoning.delta') {
    const delta = asString(data.delta) ?? '';
    if (delta.length === 0) return map;
    return { ...map, [key]: { ...base, reasoning: base.reasoning + delta } };
  }
  if (event.type === 'message.completed') {
    const role = asString(data.role) ?? 'assistant';
    if (role !== 'assistant') return map;
    const content = asString(data.content) ?? '';
    if (content.length === 0) return map;
    return { ...map, [key]: { ...base, finalText: content } };
  }
  if (event.type === 'tool.started') {
    const callId = asString(data.callId) ?? '';
    const tool = asString(data.tool) ?? 'tool';
    if (callId.length === 0) return map;
    const argsSummary = asString(data.argsSummary) ?? '';
    const index = base.tools.findIndex((entry) => entry.callId === callId);
    const tools =
      index >= 0
        ? base.tools.map((entry, entryIndex) =>
            entryIndex === index
              ? { ...entry, tool, argsSummary, status: 'running' as const }
              : entry,
          )
        : [...base.tools, { callId, tool, argsSummary, status: 'running' as const }];
    return { ...map, [key]: { ...base, tools } };
  }
  if (event.type === 'tool.completed') {
    const callId = asString(data.callId) ?? '';
    if (callId.length === 0) return map;
    const rawStatus = asString(data.status);
    const status: LiveToolStatus =
      data.ok === true
        ? 'ok'
        : rawStatus === 'denied' || rawStatus === 'cancelled' || rawStatus === 'error'
          ? rawStatus
          : 'error';
    const durationMs = asNumber(data.durationMs);
    const preview = asString(data.preview);
    const error = asString(data.error);
    const index = base.tools.findIndex((entry) => entry.callId === callId);
    const updated: LiveToolActivity =
      index >= 0
        ? {
            ...base.tools[index]!,
            status,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(preview !== undefined ? { preview } : {}),
            ...(error !== undefined ? { error } : {}),
          }
        : {
            callId,
            tool: asString(data.tool) ?? 'tool',
            argsSummary: '',
            status,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(preview !== undefined ? { preview } : {}),
            ...(error !== undefined ? { error } : {}),
          };
    const tools =
      index >= 0
        ? base.tools.map((entry, entryIndex) => (entryIndex === index ? updated : entry))
        : [...base.tools, updated];
    return { ...map, [key]: { ...base, tools } };
  }
  return map;
}

/** Live entries visible for a node filter (null = every node). */
export function visibleLiveEntries(
  map: LiveActivityMap,
  selectedNodeId: string | null,
): LiveNodeActivity[] {
  return Object.values(map)
    .filter((entry) => selectedNodeId === null || entry.nodeId === selectedNodeId)
    .sort((left, right) => right.lastEventAtMs - left.lastEventAtMs);
}

/** Formats elapsed wall time for a live node card. */
export function formatElapsed(ms: number): string {
  const safe = Math.max(0, Math.round(ms / 1000));
  if (safe < 60) return `${safe}s`;
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${minutes}m${String(seconds).padStart(2, '0')}s`;
}
