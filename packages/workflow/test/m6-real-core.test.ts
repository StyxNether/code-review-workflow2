import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  createCoreRuntimePort,
  createFakeCoreRuntime,
  probeRealCore,
  type ToolDefinition,
} from '../src/index.js';
import { jsonSchemaToZod } from '../src/real-core-adapter.js';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-realcore-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  }
});

describe('M6 real vendored core adapter', () => {
  it('probes the synced H1 core and exposes the shared port surface', async () => {
    const probe = await probeRealCore();
    expect(probe.available).toBe(true);
    expect(probe.exports).toEqual(
      expect.arrayContaining([
        'createConfigService',
        'createModel',
        'probe',
        'createTaskRuntime',
        'createWorkspace',
      ]),
    );
    const dir = tempDir();
    const core = await createCoreRuntimePort({ appHome: dir, envPrefix: 'CRW2', env: {} });
    expect(core.apiVersion).toBe(1);
    expect(core.appHome).toBe(path.resolve(dir));
    for (const key of ['llm', 'tools', 'permission', 'context', 'createTaskRuntime', 'close']) {
      expect(core[key as keyof typeof core]).toBeDefined();
    }
    // Canonical port fingerprints are identical between fake and real builders.
    const fingerprintInput = {
      systemPrompt: 'system',
      tools: [
        {
          name: 'read_file',
          description: 'read',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
      history: [{ role: 'user' as const, content: 'hi' }],
      epoch: 2,
      roleId: 'reviewer',
      rolePromptVersion: null,
      rolePromptHash: 'sha256:abc',
      summaryHash: null,
    };
    const fake = createFakeCoreRuntime({ appHome: dir });
    expect(core.context.fingerprint(fingerprintInput)).toEqual(
      fake.context.fingerprint(fingerprintInput),
    );
    await core.close();
    await fake.close();
  });

  it('resolves models from shared models.json and reports missing configuration clearly', async () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, 'models.json'),
      JSON.stringify({
        default: 'Provider/model-x',
        providers: [
          {
            name: 'Provider',
            base_url: 'https://example.invalid',
            api_key: 'sk-test-not-real',
            models: [
              {
                name: 'model-x',
                thinking: { selected: 'low', levels: ['off', 'low', 'high'] },
              },
            ],
          },
        ],
      }),
      'utf8',
    );
    const core = await createCoreRuntimePort({ appHome: dir, envPrefix: 'CRW2', env: {} });
    const model = core.llm.createModel({ modelRef: 'Provider/model-x', model: 'model-x' });
    expect(model.modelRef).toBe('Provider/model-x');
    const withThinking = core.llm.createModel({
      modelRef: 'Provider/model-x',
      model: 'model-x',
      thinking: 'high',
    });
    expect(withThinking.model).toBe('model-x');
    await core.close();

    const emptyDir = tempDir();
    const bare = await createCoreRuntimePort({ appHome: emptyDir, envPrefix: 'CRW2', env: {} });
    expect(() => bare.llm.createModel({ modelRef: 'default', model: 'default' })).toThrow(
      /未配置可用模型|API key/,
    );
    await expect(bare.llm.probe({ modelRef: 'default', model: 'default' })).rejects.toThrow(
      /未配置可用模型|API key/,
    );
  });

  it('bridges H2 tools/permissions/approvals through the real H1 TaskRuntime', async () => {
    const dir = tempDir();
    const core = await createCoreRuntimePort({ appHome: dir, envPrefix: 'CRW2', env: {} });
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'call-1', name: 'write_note', arguments: { note: 'hello', count: 2 } },
        ],
        usage: { inputTokens: 12, outputTokens: 3 },
      },
      { content: 'done', usage: { inputTokens: 8, outputTokens: 2 } },
    ]);
    const executed: Array<{ note: string; count: number }> = [];
    const tools: ToolDefinition[] = [
      {
        name: 'write_note',
        description: 'write a note',
        parameters: {
          type: 'object',
          properties: {
            note: { type: 'string', description: 'note text' },
            count: { type: 'integer' },
          },
          required: ['note'],
        },
        kind: 'mutate',
        sideEffect: 'staging',
        execute: async (args) => {
          executed.push({ note: String(args.note), count: Number(args.count) });
          return { ok: true, content: 'written' };
        },
      },
    ];
    const approvalRequests: string[] = [];
    const runtime = core.createTaskRuntime({
      llm: model,
      tools,
      permission: core.permission.create({ mode: 'ask' }),
      context: core.context,
    });
    const result = await runtime.runTask({
      systemPrompt: 'system',
      tools,
      history: [],
      task: 'write the note',
      approvals: (request) => {
        approvalRequests.push(request.tool);
        return { allow: true, reason: 'ok', decidedBy: 'user' };
      },
      budget: { maxRounds: 4 },
      signal: new AbortController().signal,
    });
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('done');
    expect(executed).toEqual([{ note: 'hello', count: 2 }]);
    expect(approvalRequests).toEqual(['write_note']);
    expect(result.toolEvents).toHaveLength(1);
    expect(result.toolEvents[0]).toMatchObject({
      callId: 'call-1',
      name: 'write_note',
      status: 'ok',
    });
    expect(result.usage.calls).toBe(2);
    expect(result.messages.some((message) => message.role === 'assistant')).toBe(true);
    expect(result.messages.some((message) => message.role === 'tool')).toBe(true);
    await core.close();
  });

  it('fails closed as a denied tool event when the H2 approval handler denies', async () => {
    const dir = tempDir();
    const core = await createCoreRuntimePort({ appHome: dir, envPrefix: 'CRW2', env: {} });
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'call-1', name: 'mutate_file', arguments: { path: 'a.txt' } }] },
      { content: 'stopped' },
    ]);
    let executed = false;
    const tools: ToolDefinition[] = [
      {
        name: 'mutate_file',
        description: 'mutate',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
        kind: 'mutate',
        sideEffect: 'staging',
        execute: () => {
          executed = true;
          return { ok: true, content: 'changed' };
        },
      },
    ];
    const runtime = core.createTaskRuntime({
      llm: model,
      tools,
      permission: core.permission.create({ mode: 'ask' }),
      context: core.context,
    });
    const result = await runtime.runTask({
      systemPrompt: 'system',
      tools,
      history: [],
      task: 'mutate',
      approvals: () => ({ allow: false, reason: 'denied_by_user', decidedBy: 'user' }),
      budget: { maxRounds: 4 },
      signal: new AbortController().signal,
    });
    expect(executed).toBe(false);
    expect(result.toolEvents[0]?.status).toBe('denied');
    expect(result.toolEvents[0]?.approval).toMatchObject({ allow: false, reason: 'denied_by_user' });
    expect(result.finishReason).toBe('stop');
    await core.close();
  });

  it('preserves required JSON schema fields and rejects invalid tool arguments before execution', async () => {
    const schema = jsonSchemaToZod({
      type: 'object',
      properties: { note: { type: 'string' }, count: { type: 'integer' } },
      required: ['note'],
      additionalProperties: false,
    });
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ note: 'hi', count: 2 }).success).toBe(true);
    expect(schema.safeParse({ note: 1 }).success).toBe(false);
    expect(schema.safeParse({ note: 'hi', extra: true }).success).toBe(false);

    const dir = tempDir();
    const core = await createCoreRuntimePort({ appHome: dir, envPrefix: 'CRW2', env: {} });
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'c1', name: 'needs_note', arguments: {} }] },
      { content: 'after invalid call' },
    ]);
    let called = 0;
    const tools: ToolDefinition[] = [
      {
        name: 'needs_note',
        description: 'requires note',
        parameters: {
          type: 'object',
          properties: { note: { type: 'string' } },
          required: ['note'],
        },
        kind: 'read',
        sideEffect: 'none',
        execute: () => {
          called += 1;
          return { ok: true, content: 'ok' };
        },
      },
    ];
    const runtime = core.createTaskRuntime({
      llm: model,
      tools,
      permission: core.permission.create({ mode: 'auto' }),
      context: core.context,
    });
    const result = await runtime.runTask({
      systemPrompt: 's',
      tools,
      history: [],
      task: 'call needs_note without note',
      approvals: () => ({ allow: true }),
      budget: { maxRounds: 4 },
      signal: new AbortController().signal,
    });
    expect(called).toBe(0);
    expect(result.toolEvents[0]?.status).not.toBe('ok');
    await core.close();
  });

  it('rethrows control errors from tools and aborts the H1 loop early', async () => {
    const dir = tempDir();
    const core = await createCoreRuntimePort({ appHome: dir, envPrefix: 'CRW2', env: {} });
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'c1', name: 'budget_tool', arguments: {} }] },
      { content: 'should not be reached' },
    ]);
    const controlError = Object.assign(new Error('budget exhausted'), { category: 'budget' });
    let called = 0;
    const tools: ToolDefinition[] = [
      {
        name: 'budget_tool',
        description: 'throws control error',
        parameters: { type: 'object' },
        kind: 'read',
        sideEffect: 'none',
        execute: () => {
          called += 1;
          throw controlError;
        },
      },
    ];
    const runtime = core.createTaskRuntime({
      llm: model,
      tools,
      permission: core.permission.create({ mode: 'auto' }),
      context: core.context,
    });
    await expect(
      runtime.runTask({
        systemPrompt: 's',
        tools,
        history: [],
        task: 'trigger control error',
        approvals: () => ({ allow: true }),
        budget: { maxRounds: 4 },
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(controlError);
    expect(called).toBe(1);
    await core.close();
  });

  it('auto mode skips approvals for read tools and allows mutations', async () => {
    const dir = tempDir();
    const core = await createCoreRuntimePort({ appHome: dir, envPrefix: 'CRW2', env: {} });
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'c1', name: 'read_thing', arguments: { path: 'a' } },
          { id: 'c2', name: 'write_thing', arguments: { path: 'a' } },
        ],
      },
      { content: 'ok' },
    ]);
    const calls: string[] = [];
    let asked = 0;
    const tools: ToolDefinition[] = [
      {
        name: 'read_thing',
        description: 'read',
        parameters: { type: 'object' },
        kind: 'read',
        sideEffect: 'none',
        execute: () => {
          calls.push('read');
          return { ok: true, content: 'data' };
        },
      },
      {
        name: 'write_thing',
        description: 'write',
        parameters: { type: 'object' },
        kind: 'mutate',
        sideEffect: 'staging',
        execute: () => {
          calls.push('write');
          return { ok: true, content: 'saved' };
        },
      },
    ];
    const runtime = core.createTaskRuntime({
      llm: model,
      tools,
      permission: core.permission.create({ mode: 'auto' }),
      context: core.context,
    });
    const result = await runtime.runTask({
      systemPrompt: 's',
      tools,
      history: [],
      task: 't',
      approvals: () => {
        asked += 1;
        return { allow: false };
      },
      budget: { maxRounds: 4 },
      signal: new AbortController().signal,
    });
    expect(asked).toBe(0);
    expect(calls).toEqual(['read', 'write']);
    expect(result.toolEvents.every((event) => event.status === 'ok')).toBe(true);
    await core.close();
  });
});
