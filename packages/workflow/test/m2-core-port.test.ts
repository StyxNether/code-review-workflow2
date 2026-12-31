import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_PORT_API_VERSION,
  CoreUnavailableError,
  ScriptedChatModel,
  ScriptedModelError,
  adaptCoreRuntime,
  corePortMarkers,
  createCoreRuntimePort,
  createFakeCoreRuntime,
  probeRealCore,
  type ChatMessage,
  type CoreRuntimePort,
  type ToolDefinition,
} from '../src/index.js';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-coreport-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4 });
});

describe('CoreRuntimePort v1 fake implementation', () => {
  it('exposes the port surface, context fingerprint helpers and scripted llm behavior', async () => {
    const model = new ScriptedChatModel([
      { content: 'hi', usage: { inputTokens: 3, outputTokens: 2 } },
      { error: { code: 'rate_limit', message: 'slow down', retryable: true } },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: tempDir() });
    expect(core.apiVersion).toBe(CORE_PORT_API_VERSION);
    expect(corePortMarkers.portVersion).toBe(1);
    const fp1 = core.context.fingerprint({
      systemPrompt: 'sys',
      tools: [],
      history: [{ role: 'user', content: 'hi' }],
      epoch: 1,
    });
    const fp2 = core.context.fingerprint({
      systemPrompt: 'sys',
      tools: [],
      history: [{ role: 'user', content: 'hi' }],
      epoch: 1,
    });
    expect(fp1).toEqual(fp2);
    expect(fp1.rolePrefixFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    const fp3 = core.context.fingerprint({
      systemPrompt: 'sys',
      tools: [],
      history: [{ role: 'user', content: 'different' }],
      epoch: 1,
    });
    expect(fp3.requestPrefixFingerprint).not.toBe(fp1.requestPrefixFingerprint);
    expect(core.context.estimateTokens('abcd')).toBe(1);

    const llm = core.llm.createModel({ modelRef: 'fake:scripted', model: 'scripted' });
    const first = await llm.invoke([{ role: 'user', content: 'hello' }]);
    expect(first.content).toBe('hi');
    await expect(llm.invoke([{ role: 'user', content: 'again' }])).rejects.toBeInstanceOf(
      ScriptedModelError,
    );
  });

  it('runs a tool-calling task through TaskRuntime with approvals and usage', async () => {
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'call-1', name: 'write_note', arguments: { note: 'hello' } },
        ],
      },
      { content: 'done', usage: { inputTokens: 5, outputTokens: 1 } },
    ]);
    const core = createFakeCoreRuntime({ llm: model });
    const executed: string[] = [];
    const tools: ToolDefinition[] = [
      {
        name: 'write_note',
        description: 'write a note',
        parameters: { type: 'object', properties: { note: { type: 'string' } } },
        kind: 'mutate',
        sideEffect: 'staging',
        execute: async (args) => {
          executed.push(String(args.note));
          return { ok: true, content: 'written' };
        },
      },
    ];
    const approvals: string[] = [];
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
      task: 'do it',
      approvals: (request) => {
        approvals.push(request.toolCallId);
        return { allow: true, reason: 'ok', decidedBy: 'user' };
      },
      budget: { maxRounds: 5 },
      signal: new AbortController().signal,
    });
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('done');
    expect(executed).toEqual(['hello']);
    expect(approvals).toEqual(['call-1']);
    expect(result.usage.calls).toBe(2);
    expect(result.toolEvents).toHaveLength(1);
    expect(result.toolEvents[0]?.status).toBe('ok');
    expect(result.messages.some((message) => message.role === 'tool')).toBe(true);
  });

  it('reports denied permission as a structured tool error without asking approval', async () => {
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 'c1', name: 'danger', arguments: {} }] },
      { content: 'finished' },
    ]);
    const core = createFakeCoreRuntime({ llm: model });
    const tools: ToolDefinition[] = [
      {
        name: 'danger',
        description: 'danger',
        parameters: { type: 'object' },
        kind: 'execute',
        sideEffect: 'external',
        execute: () => ({ ok: true, content: 'ran' }),
      },
    ];
    let asked = 0;
    const runtime = core.createTaskRuntime({
      llm: model,
      tools,
      permission: core.permission.create({ mode: 'ask', deny: ['danger'] }),
    });
    const result = await runtime.runTask({
      systemPrompt: 's',
      tools,
      history: [],
      task: 't',
      approvals: () => {
        asked += 1;
        return { allow: true };
      },
      budget: { maxRounds: 4 },
      signal: new AbortController().signal,
    });
    expect(asked).toBe(0);
    expect(result.toolEvents[0]?.status).toBe('denied');
    expect(result.finishReason).toBe('stop');
  });

  it('propagates cancellation as finishReason cancelled', async () => {
    const controller = new AbortController();
    const model = new ScriptedChatModel([{ content: 'never' }]);
    const core = createFakeCoreRuntime({ llm: model });
    const runtime = core.createTaskRuntime({
      llm: model,
      permission: core.permission.create({ mode: 'auto' }),
    });
    controller.abort();
    const result = await runtime.runTask({
      systemPrompt: 's',
      tools: [],
      history: [],
      task: 't',
      approvals: () => ({ allow: true }),
      budget: { maxRounds: 2 },
      signal: controller.signal,
    });
    expect(result.finishReason).toBe('cancelled');
    expect(result.error?.code).toBe('cancelled');
    expect(model.callCount).toBe(0);
  });
});

describe('Cross-repo CoreRuntimePort contract suite (fake always, real core when available)', () => {
  async function assertSharedContract(label: string, core: CoreRuntimePort): Promise<void> {
    expect(core.apiVersion, label).toBe(1);
    for (const key of ['llm', 'tools', 'permission', 'context', 'createTaskRuntime', 'close']) {
      expect(core[key as keyof CoreRuntimePort], `${label}:${key}`).toBeDefined();
    }
    const model = new ScriptedChatModel([{ content: JSON.stringify({ lab: label }) }]);
    const runtime = core.createTaskRuntime({
      llm: model,
      tools: [],
      permission: core.permission.create({ mode: 'auto' }),
      context: core.context,
    });
    const result = await runtime.runTask({
      systemPrompt: 'contract',
      tools: [],
      history: [],
      task: 'contract task',
      approvals: () => ({ allow: true }),
      budget: { maxRounds: 3 },
      signal: new AbortController().signal,
    });
    expect(result.finishReason, label).toBe('stop');
    expect(result.text, label).toContain(label);
    expect(result.usage.calls, label).toBeGreaterThanOrEqual(1);
    expect(result.messages.length, label).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(result.toolEvents), label).toBe(true);
  }

  it('fake port satisfies the shared contract', async () => {
    const core = createFakeCoreRuntime({ appHome: tempDir() });
    await assertSharedContract('fake', core);
    await core.close();
  });

  it('probes the vendored real core and runs the same contract when available', { timeout: 30_000 }, async () => {
    const probe = await probeRealCore();
    expect(Array.isArray(probe.exports)).toBe(true);
    if (!probe.available) {
      expect(probe.reason).toBeTruthy();
      expect(probe.reason).toMatch(/createCore|CORE_API_VERSION/);
      // adapter must fail clearly rather than silently falling back
      await expect(createCoreRuntimePort({ appHome: tempDir() })).rejects.toBeInstanceOf(
        CoreUnavailableError,
      );
      return;
    }
    const core = await createCoreRuntimePort({ appHome: tempDir(), envPrefix: 'CRW2', env: {} });
    try {
      await assertSharedContract('real', core);
    } finally {
      await core.close();
    }
  });

  it('adaptCoreRuntime rejects incomplete core shapes', () => {
    expect(() => adaptCoreRuntime({ apiVersion: 1 } as unknown as CoreRuntimePort)).toThrow(
      CoreUnavailableError,
    );
  });
});

describe('ScriptedChatModel', () => {
  it('records requests, supports handler scripts and estimates usage', async () => {
    const model = new ScriptedChatModel((index) => ({ content: `reply-${index}` }));
    const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }];
    const first = await model.invoke(messages);
    const second = await model.invoke(messages);
    expect(first.content).toBe('reply-0');
    expect(second.content).toBe('reply-1');
    expect(model.callCount).toBe(2);
    expect(first.usage?.inputTokens).toBeGreaterThan(0);
  });
});

describe('CoreRuntimePort context and fake runtime fidelity', () => {
  it('includes environment in buildRequest and keeps fingerprint aligned with injected tails', () => {
    const core = createFakeCoreRuntime({ appHome: tempDir() });
    const input = {
      systemPrompt: 'sys',
      tools: [],
      history: [{ role: 'user' as const, content: 'hi' }],
      status: '{"node":"n"}',
      memories: [{ id: 'm1', content: 'remember me' }],
      environment: 'cwd=/staging',
      epoch: 2,
    };
    const bundle = core.context.buildRequest(input);
    const joined = bundle.messages.map((message) => message.content).join('\n');
    expect(joined).toContain('<agent_status>');
    expect(joined).toContain('<role_memory>');
    expect(joined).toContain('<environment>');
    expect(joined).toContain('cwd=/staging');
    expect(core.context.fingerprint(input).requestPrefixFingerprint).toBe(
      bundle.requestPrefixFingerprint,
    );
    const changed = core.context.fingerprint({ ...input, environment: 'cwd=/elsewhere' });
    expect(changed.requestPrefixFingerprint).not.toBe(bundle.requestPrefixFingerprint);
  });

  it('honours maxContextTokens by trimming oldest history and createModel returns configured models', async () => {
    const model = new ScriptedChatModel((callIndex, messages) => ({
      content: callIndex === 0 ? `history=${messages.length}` : 'done',
    }));
    const core = createFakeCoreRuntime({ llm: model });
    const runtime = core.createTaskRuntime({
      llm: model,
      permission: core.permission.create({ mode: 'auto' }),
      context: core.context,
    });
    const result = await runtime.runTask({
      systemPrompt: 'sys',
      tools: [],
      history: [
        { role: 'user', content: `OLDEST ${'x'.repeat(300)}` },
        { role: 'user', content: `kept ${'y'.repeat(20)}` },
      ],
      task: 'TASK',
      approvals: () => ({ allow: true }),
      budget: { maxRounds: 3, maxContextTokens: 30 },
      signal: new AbortController().signal,
    });
    expect(result.finishReason).toBe('stop');
    const firstRequest = model.requests[0]!.map((message) => message.content).join('\n');
    expect(firstRequest).not.toContain('OLDEST');
    expect(firstRequest).toContain('kept');
    expect(firstRequest).toContain('TASK');

    const explicit = new ScriptedChatModel([], { modelRef: 'p/custom', model: 'custom' });
    const withLlm = createFakeCoreRuntime({ llm: explicit });
    expect(withLlm.llm.createModel({ modelRef: 'other', model: 'other' })).toBe(explicit);
    const bare = createFakeCoreRuntime({});
    const created = bare.llm.createModel({ modelRef: 'p/model-b', model: 'model-b' });
    expect(created.modelRef).toBe('p/model-b');
    expect(created.model).toBe('model-b');
  });
});
