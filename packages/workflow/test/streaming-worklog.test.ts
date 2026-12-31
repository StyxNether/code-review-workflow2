import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CrashSignalError,
  ScriptedChatModel,
  WorkLogRecordSchema,
  closeAllSqliteOwners,
  continueWorkflow,
  createEphemeralEventEnvelope,
  createFakeCoreRuntime,
  createWorkLogModelOutput,
  createWorkLogRecord,
  createCoreRuntimePort,
  getSqliteOwner,
  migrateSqliteSchema,
  parseWorkflowSpec,
  runWorkflow,
  subscribeEphemeralRunEvents,
  type CoreRuntimePort,
  type EphemeralRunEvent,
  type WorkflowSpec,
} from '../src/index.js';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-stream-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  }
});

const fence = (value: unknown): string => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

function oneAgentSpec(options: { readonly contract?: 'code_result' } = {}): WorkflowSpec {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'stream-demo',
    name: 'stream demo',
    roles: [{ id: 'encoder', prompt: '编码', tools: ['write_file'], permissions: 'auto' }],
    state: { code_v1: { reducer: { kind: 'replace' }, type: 'ref', initial: null } },
    nodes: [
      {
        id: 'encode',
        type: 'agent',
        role: 'encoder',
        task: '写文件',
        outputs: ['code_v1'],
        ...(options.contract !== undefined ? { contract: options.contract } : {}),
      },
    ],
    edges: [],
    entry: 'encode',
    limits: { maxNodeExecutions: 4, maxToolRounds: 6, maxTotalTokens: 100_000 },
  });
}

describe('live streaming events and fixed-format WorkLog', () => {
  it('streams reasoning/text deltas and tool events as ephemeral events without persisting them', async () => {
    const dir = tempDir();
    const runId = 'r-20260101-a001';
    const events: EphemeralRunEvent[] = [];
    const unsubscribe = subscribeEphemeralRunEvents((event) => {
      if (event.runId === runId) events.push(event);
    });
    const model = new ScriptedChatModel(
      [
        {
          reasoning: '先写入目标文件，再返回完成结果。',
          toolCalls: [
            {
              id: 'c1',
              name: 'write_file',
              arguments: { path: 'src/app.ts', content: 'export const a = 1;\n' },
            },
          ],
        },
        {
          reasoning: '文件已经写入，可以结束。',
          content: fence({ files: [{ path: 'src/app.ts' }], summary: '实现完成' }),
        },
      ],
      { streamChunkSize: 6 },
    );
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    let result: Awaited<ReturnType<typeof runWorkflow>>;
    try {
      const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
      migrateSqliteSchema(owner);
      result = await runWorkflow({
        spec: oneAgentSpec({ contract: 'code_result' }),
        owner,
        core,
        runsRoot: path.join(dir, 'runs'),
        runId,
      });
      expect(result.status).toBe('completed');
    } finally {
      unsubscribe();
      await core.close();
    }

    const types = events.map((event) => event.type);
    expect(types).toContain('reasoning.delta');
    expect(types).toContain('message.delta');
    expect(types).toContain('message.completed');
    expect(types).toContain('tool.started');
    expect(types).toContain('tool.completed');
    // Deltas carry attempt attribution and never fabricated reasoning.
    const reasoningDeltas = events
      .filter((event) => event.type === 'reasoning.delta')
      .map((event) => event.data as { nodeId: string; delta: string; attemptKey: string });
    expect(reasoningDeltas.every((event) => event.nodeId === 'encode')).toBe(true);
    expect(reasoningDeltas.every((event) => event.attemptKey === 'encode@1@1')).toBe(true);
    expect(reasoningDeltas.map((event) => event.delta).join('')).toBe(
      '先写入目标文件，再返回完成结果。文件已经写入，可以结束。',
    );
    const textDeltas = events
      .filter((event) => event.type === 'message.delta')
      .map((event) => (event.data as { delta: string }).delta)
      .join('');
    expect(textDeltas).toContain('实现完成');
    const toolStarted = events.find((event) => event.type === 'tool.started');
    expect(toolStarted?.data).toMatchObject({
      nodeId: 'encode',
      callId: 'c1',
      tool: 'write_file',
    });
    expect(String((toolStarted?.data as { argsSummary: string }).argsSummary)).toContain(
      'src/app.ts',
    );
    const toolCompleted = events.find((event) => event.type === 'tool.completed');
    expect(toolCompleted?.data).toMatchObject({
      callId: 'c1',
      tool: 'write_file',
      ok: true,
      status: 'ok',
    });

    // Live-only events are absent from the durable event log / log.jsonl.
    const logLines = fs
      .readFileSync(path.join(result.runDir, 'log.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string });
    expect(logLines.some((entry) => entry.type === 'reasoning.delta')).toBe(false);
    expect(logLines.some((entry) => entry.type === 'message.delta')).toBe(false);
    expect(logLines.some((entry) => entry.type === 'message.completed')).toBe(false);
    expect(logLines.some((entry) => entry.type === 'node.completed')).toBe(true);

    // Every attempt has a strict WorkLogRecord including sanitized model output.
    const logs = result.workLogs.filter((log) => log.nodeId === 'encode');
    expect(logs).toHaveLength(1);
    const log = logs[0]!;
    expect(WorkLogRecordSchema.parse(log)).toEqual(log);
    expect(log.modelOutput?.reasoning).toBe('文件已经写入，可以结束。');
    expect(log.modelOutput?.text).toContain('实现完成');
    expect(log.toolEvents).toEqual([
      expect.objectContaining({ callId: 'c1', name: 'write_file', status: 'ok' }),
    ]);
    expect(log.usage).toHaveLength(2);
  });

  it('writes an immutable WorkLog for every retried attempt and enforces the strict schema', async () => {
    const dir = tempDir();
    const model = new ScriptedChatModel(
      [
        {
          toolCalls: [
            {
              id: 'w1',
              name: 'write_file',
              arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' },
            },
          ],
        },
        // Attempt 1 violates code_result (empty files) and is abandoned.
        { content: fence({ files: [], summary: '缺少文件' }) },
        {
          toolCalls: [
            {
              id: 'w2',
              name: 'write_file',
              arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' },
            },
          ],
        },
        { content: fence({ files: [{ path: 'src/a.ts' }], summary: '实现完成' }) },
      ],
      { streamChunkSize: 1000 },
    );
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    try {
      const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
      migrateSqliteSchema(owner);
      const result = await runWorkflow({
        spec: oneAgentSpec({ contract: 'code_result' }),
        owner,
        core,
        runsRoot: path.join(dir, 'runs'),
        runId: 'r-20260101-a002',
      });
      expect(result.status).toBe('completed');
      const logs = result.workLogs.filter((log) => log.nodeId === 'encode');
      expect(logs.map((log) => log.outcome)).toEqual(['abandoned', 'completed']);
      expect(logs.every((log) => WorkLogRecordSchema.safeParse(log).success)).toBe(true);
      expect(logs[0]?.error?.category).toBe('contract');
      expect(logs[1]?.modelOutput?.text).toContain('实现完成');
    } finally {
      await core.close();
    }

    const valid = createWorkLogRecord({
      runId: 'r-20260101-a002',
      nodeId: 'encode',
      nodeType: 'agent',
      contextKey: 'r-20260101-a002:encode',
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      specHash: 'abc',
      rolePromptHash: 'def',
      rolePrefixFingerprint: 'ghi',
      outcome: 'completed',
    });
    expect(WorkLogRecordSchema.safeParse({ ...valid, unexpected: true }).success).toBe(false);
    expect(WorkLogRecordSchema.safeParse({ ...valid, outcome: 'unknown' }).success).toBe(false);

    const long = createWorkLogModelOutput({
      text: 'x'.repeat(5000),
      reasoning: 'sk-secret-value-should-be-masked',
    });
    expect(long?.text).toHaveLength(4000);
    expect(long?.textTruncated).toBe(true);
    expect(long?.reasoning).not.toContain('secret-value');
    // Passing an already-truncated modelOutput through createWorkLogRecord
    // must preserve truncation flags instead of dropping them on re-sanitize.
    const described = createWorkLogRecord({
      runId: 'r-20260101-a002',
      nodeId: 'encode',
      nodeType: 'agent',
      contextKey: 'r-20260101-a002:encode',
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      specHash: 'abc',
      rolePromptHash: 'def',
      rolePrefixFingerprint: 'ghi',
      outcome: 'completed',
      ...(long !== undefined ? { modelOutput: long } : {}),
    });
    expect(described.modelOutput?.text).toHaveLength(4000);
    expect(described.modelOutput?.textTruncated).toBe(true);
    const longReasoning = createWorkLogModelOutput({
      text: 'ok',
      reasoning: 'y'.repeat(5000),
    });
    const describedReasoning = createWorkLogRecord({
      runId: 'r-20260101-a002',
      nodeId: 'encode',
      nodeType: 'agent',
      contextKey: 'r-20260101-a002:encode',
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      specHash: 'abc',
      rolePromptHash: 'def',
      rolePrefixFingerprint: 'ghi',
      outcome: 'completed',
      ...(longReasoning !== undefined ? { modelOutput: longReasoning } : {}),
    });
    expect(describedReasoning.modelOutput?.reasoning).toHaveLength(4000);
    expect(describedReasoning.modelOutput?.reasoningTruncated).toBe(true);
  });

  it('retains WorkLog modelOutput from cached LLM replay without re-calling the model or streaming deltas', async () => {
    const dir = tempDir();
    const runId = 'r-20260101-a005';
    const model = new ScriptedChatModel(
      [
        {
          reasoning: '第一轮思考。',
          toolCalls: [
            {
              id: 'w1',
              name: 'write_file',
              arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' },
            },
          ],
        },
        {
          reasoning: '缓存重放的思考。',
          content: fence({ files: [{ path: 'src/a.ts' }], summary: '实现完成' }),
        },
      ],
      { streamChunkSize: 6 },
    );
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const runsRoot = path.join(dir, 'runs');
    let llmSteps = 0;
    let crashed = false;
    try {
      await expect(
        runWorkflow({
          spec: oneAgentSpec({ contract: 'code_result' }),
          owner,
          core,
          runsRoot,
          runId,
          testHooks: {
            afterStep: (kind) => {
              if (kind !== 'llm') return;
              llmSteps += 1;
              if (llmSteps === 2 && !crashed) {
                crashed = true;
                throw new CrashSignalError('simulated crash after final llm step');
              }
            },
          },
        }),
      ).rejects.toBeInstanceOf(CrashSignalError);
      expect(model.callCount).toBe(2);
      const replayEvents: EphemeralRunEvent[] = [];
      const unsubscribe = subscribeEphemeralRunEvents((event) => {
        if (event.runId === runId) replayEvents.push(event);
      });
      try {
        const continued = await continueWorkflow({ owner, core, runsRoot, runId });
        expect(continued.status).toBe('completed');
        expect(model.callCount).toBe(2);
        // Cached replay must not re-emit incremental model deltas.
        expect(
          replayEvents.some(
            (event) => event.type === 'message.delta' || event.type === 'reasoning.delta',
          ),
        ).toBe(false);
        const log = continued.workLogs.find((entry) => entry.nodeId === 'encode');
        expect(log?.modelOutput?.text).toContain('实现完成');
        expect(log?.modelOutput?.reasoning).toBe('缓存重放的思考。');
      } finally {
        unsubscribe();
      }
    } finally {
      await core.close();
    }
  });

  it('validates the ephemeral event envelope (no seq/id) and rejects malformed frames', () => {
    const envelope = createEphemeralEventEnvelope({
      runId: 'r-20260101-a003',
      type: 'message.delta',
      data: { delta: 'hi' },
    });
    expect(envelope.ephemeral).toBe(true);
    expect('seq' in envelope).toBe(false);
    expect('id' in envelope).toBe(false);
    expect(() =>
      createEphemeralEventEnvelope({
        runId: 'r-20260101-a003',
        type: 'not.an.event' as never,
        data: {},
      }),
    ).toThrow();
  });

  it('forwards real-core streaming events and records provider reasoning in the WorkLog', async () => {
    const dir = tempDir();
    const realCore = await createCoreRuntimePort({ appHome: dir, envPrefix: 'CRW2', env: {} });
    const scripted = new ScriptedChatModel(
      [
        {
          reasoning: '真实通道思考一',
          toolCalls: [
            {
              id: 'w1',
              name: 'write_file',
              arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' },
            },
          ],
        },
        {
          reasoning: '真实通道思考二',
          content: fence({ files: [{ path: 'src/a.ts' }], summary: '实现完成' }),
        },
      ],
      { streamChunkSize: 5 },
    );
    const core: CoreRuntimePort = {
      ...realCore,
      llm: {
        ...realCore.llm,
        createModel: () => ({
          modelRef: scripted.modelRef,
          model: scripted.model,
          invoke: (messages, options) => scripted.invoke(messages, options),
          stream: (messages, options) => scripted.stream(messages, options),
        }),
      },
    };
    const runId = 'r-20260101-a004';
    const events: EphemeralRunEvent[] = [];
    const unsubscribe = subscribeEphemeralRunEvents((event) => {
      if (event.runId === runId) events.push(event);
    });
    try {
      const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
      migrateSqliteSchema(owner);
      const result = await runWorkflow({
        spec: oneAgentSpec({ contract: 'code_result' }),
        owner,
        core,
        runsRoot: path.join(dir, 'runs'),
        runId,
      });
      expect(result.status).toBe('completed');
      const reasoning = events
        .filter((event) => event.type === 'reasoning.delta')
        .map((event) => (event.data as { delta: string }).delta)
        .join('');
      expect(reasoning).toBe('真实通道思考一真实通道思考二');
      expect(events.some((event) => event.type === 'tool.started')).toBe(true);
      expect(events.some((event) => event.type === 'tool.completed')).toBe(true);
      expect(events.some((event) => event.type === 'message.delta')).toBe(true);
      const log = result.workLogs.find((entry) => entry.nodeId === 'encode');
      expect(log?.modelOutput?.reasoning).toBe('真实通道思考二');
      expect(log?.modelOutput?.text).toContain('实现完成');
    } finally {
      unsubscribe();
      await core.close();
    }
  });
});
