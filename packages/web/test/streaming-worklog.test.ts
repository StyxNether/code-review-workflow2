import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  EphemeralEventEnvelopeV1,
  EventEnvelopeV1,
} from '@crw2/workflow/protocol';
import { NodesTab } from '../src/pages/run-detail/NodesTab';
import {
  applyDurableToLiveActivity,
  applyEphemeralToLiveActivity,
  formatElapsed,
  visibleLiveEntries,
  type LiveActivityMap,
} from '../src/pages/run-detail/live-activity';
import type { WorkLog } from '../src/pages/run-detail/types';

const TS = '2026-01-01T00:00:00.000Z';
const RUN_ID = 'r-20260101-abcd';

function durable(
  type: EventEnvelopeV1['type'],
  data: Record<string, unknown>,
  seq = 0,
): EventEnvelopeV1 {
  return {
    version: 1,
    id: `${RUN_ID}:${seq}`,
    seq,
    ts: TS,
    runId: RUN_ID,
    type,
    data,
  } as EventEnvelopeV1;
}

function ephemeral(
  type: EphemeralEventEnvelopeV1['type'],
  data: Record<string, unknown>,
): EphemeralEventEnvelopeV1 {
  return {
    version: 1,
    ephemeral: true,
    runId: RUN_ID,
    ts: TS,
    type,
    data,
  } as EphemeralEventEnvelopeV1;
}

const startedEvent = durable('node.started', {
  nodeId: 'encode',
  nodeType: 'agent',
  executionKey: 'encode@1',
  attemptKey: 'encode@1@1',
  attempt: 1,
});

function apply(
  map: LiveActivityMap,
  events: Array<EventEnvelopeV1 | EphemeralEventEnvelopeV1>,
): LiveActivityMap {
  let next = map;
  for (const event of events) {
    if ((event as Partial<EphemeralEventEnvelopeV1>).ephemeral === true) {
      next = applyEphemeralToLiveActivity(next, event as EphemeralEventEnvelopeV1, Date.parse(TS));
    } else {
      next = applyDurableToLiveActivity(next, event as EventEnvelopeV1, Date.parse(TS));
    }
  }
  return next;
}

describe('live node activity reducer', () => {
  it('tracks reasoning/text deltas, final answer, tool lifecycle and completion', () => {
    let map: LiveActivityMap = {};
    map = apply(map, [startedEvent]);
    const first = map['encode@1@1'];
    expect(first?.nodeId).toBe('encode');
    expect(first?.completed).toBe(false);

    map = apply(map, [
      ephemeral('reasoning.delta', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        messageId: 'm1',
        delta: '先想一想，',
      }),
      ephemeral('reasoning.delta', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        messageId: 'm1',
        delta: '再写代码。',
      }),
      ephemeral('message.delta', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        messageId: 'm1',
        delta: '正在写',
      }),
      ephemeral('message.delta', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        messageId: 'm1',
        delta: '文件…',
      }),
      ephemeral('tool.started', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        callId: 'c1',
        tool: 'write_file',
        argsSummary: '{"path":"src/app.ts"}',
      }),
      ephemeral('tool.completed', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        callId: 'c1',
        tool: 'write_file',
        ok: true,
        durationMs: 12,
        preview: '写入成功',
      }),
      ephemeral('message.completed', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        messageId: 'm1',
        role: 'assistant',
        content: '最终回答',
      }),
    ]);
    const entry = map['encode@1@1'];
    expect(entry?.reasoning).toBe('先想一想，再写代码。');
    expect(entry?.text).toBe('正在写文件…');
    expect(entry?.finalText).toBe('最终回答');
    expect(entry?.tools).toEqual([
      {
        callId: 'c1',
        tool: 'write_file',
        argsSummary: '{"path":"src/app.ts"}',
        status: 'ok',
        durationMs: 12,
        preview: '写入成功',
      },
    ]);

    // A new message id resets the streaming buffers for the next model round.
    map = apply(map, [
      ephemeral('reasoning.delta', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        messageId: 'm2',
        delta: '第二轮',
      }),
    ]);
    expect(map['encode@1@1']?.reasoning).toBe('第二轮');
    expect(map['encode@1@1']?.text).toBe('');

    map = apply(map, [
      durable(
        'node.completed',
        { nodeId: 'encode', executionKey: 'encode@1', attemptKey: 'encode@1@1', outcome: 'completed' },
        1,
      ),
    ]);
    expect(map['encode@1@1']?.completed).toBe(true);
    expect(visibleLiveEntries(map, 'encode')).toHaveLength(1);
    expect(visibleLiveEntries(map, 'review')).toHaveLength(0);
    expect(formatElapsed(900)).toBe('1s');
    expect(formatElapsed(65_000)).toBe('1m05s');
  });

  it('marks a node running from durable state even before any delta arrives', () => {
    const map = apply({}, [startedEvent]);
    expect(Object.values(map)).toHaveLength(1);
    expect(map['encode@1@1']?.tools).toEqual([]);
    expect(map['encode@1@1']?.text).toBe('');
  });
});

const workLog = {
  logVersion: 1,
  recordId: 'wl_abc123',
  ts: TS,
  runId: RUN_ID,
  nodeId: 'encode',
  nodeType: 'agent',
  role: 'encoder',
  contextKey: `${RUN_ID}:encode`,
  executionKey: 'encode@1',
  attemptKey: 'encode@1@1',
  attempt: 1,
  specHash: 'spec-hash',
  rolePromptHash: 'role-hash',
  rolePrefixFingerprint: 'role-prefix',
  inputRefs: [{ kind: 'state', ref: 'requirement' }],
  outputRefs: [{ kind: 'state', ref: 'code_v1' }],
  modelOutput: { text: '最终回答内容', reasoning: '思考内容', textTruncated: false },
  decisions: [{ kind: 'encode.result', detail: 'files=1' }],
  toolEvents: [
    {
      callId: 'c1',
      name: 'write_file',
      argsSummary: '{"path":"src/app.ts"}',
      status: 'ok',
      durationMs: 12,
    },
  ],
  approvalIds: [],
  memory: { recalledIds: [], committedIds: [] },
  usage: [],
  budgetDelta: { spentTokens: 10, nodeExecutions: 1, toolRounds: 1 },
  durationMs: 20,
  outcome: 'completed',
} as unknown as WorkLog;

describe('NodesTab live activity and canonical WorkLog JSON (SSR)', () => {
  it('renders live reasoning, output deltas, tool args/results and elapsed time', () => {
    let map: LiveActivityMap = {};
    map = apply(map, [
      startedEvent,
      ephemeral('reasoning.delta', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        messageId: 'm1',
        delta: '模型正在思考',
      }),
      ephemeral('message.delta', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        messageId: 'm1',
        delta: '流式输出片段',
      }),
      ephemeral('tool.started', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        callId: 'c1',
        tool: 'write_file',
        argsSummary: '{"path":"src/app.ts"}',
      }),
      ephemeral('tool.completed', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        callId: 'c1',
        tool: 'write_file',
        ok: true,
        durationMs: 8,
        preview: '已写入 1 个文件',
      }),
    ]);
    const html = renderToStaticMarkup(
      createElement(NodesTab, {
        logs: [],
        liveActivity: map,
        selectedNodeId: null,
        onlySelected: true,
        onOnlySelectedChange: () => undefined,
        onSelectNode: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="live-activity-section"');
    expect(html).toContain('data-testid="live-activity"');
    expect(html).toContain('data-running="true"');
    expect(html).toContain('data-testid="live-reasoning"');
    expect(html).toContain('模型正在思考');
    expect(html).toContain('data-testid="live-output"');
    expect(html).toContain('流式输出片段');
    expect(html).toContain('data-testid="live-tool"');
    expect(html).toContain('write_file');
    expect(html).toContain('已写入 1 个文件');
    expect(html).toContain('src/app.ts');
    expect(html).toContain('耗时');
  });

  it('renders modelOutput, JSON view and download link and hides live entries covered by a WorkLog', () => {
    const map = apply({}, [
      startedEvent,
      ephemeral('message.delta', {
        nodeId: 'encode',
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        messageId: 'm1',
        delta: '旧实时内容',
      }),
    ]);
    const html = renderToStaticMarkup(
      createElement(NodesTab, {
        logs: [workLog],
        liveActivity: map,
        selectedNodeId: null,
        onlySelected: true,
        onOnlySelectedChange: () => undefined,
        onSelectNode: () => undefined,
      }),
    );
    expect(html).not.toContain('data-testid="live-activity-section"');
    expect(html).toContain('data-testid="worklog-model-output"');
    expect(html).toContain('data-testid="worklog-model-text"');
    expect(html).toContain('最终回答内容');
    expect(html).toContain('思考内容');
    expect(html).toContain('data-testid="worklog-json"');
    expect(html).toContain('data-testid="worklog-download-json"');
    expect(html).toContain(
      `/api/runs/${encodeURIComponent(RUN_ID)}/worklogs/${encodeURIComponent(workLog.recordId)}?download=1`,
    );
  });
});
