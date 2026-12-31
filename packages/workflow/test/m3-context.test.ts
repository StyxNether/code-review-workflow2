import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextRebuildError,
  CrashSignalError,
  ScriptedChatModel,
  SqliteNodeContextStore,
  closeAllSqliteOwners,
  computePromptState,
  computeRequestPrefixFingerprint,
  computeRolePrefixFingerprint,
  computeSpecHash,
  createFakeCoreRuntime,
  createInitialState,
  createNodeExecutors,
  createWorkflowHost,
  getSqliteOwner,
  listRunEventsForRun,
  migrateSqliteSchema,
  normalizeCallUsage,
  parseWorkflowSpec,
  readJsonFileSafe,
  runWorkflow,
  verifyNodeContextRebuild,
  type WorkflowSpec,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m3-context-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'db.sqlite');
  const owner = getSqliteOwner(dbPath);
  migrateSqliteSchema(owner);
  return { dir, dbPath, owner, runsRoot: path.join(dir, 'runs') };
}

function fence(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

function simpleAgentSpec(options: {
  readonly rolePrompt?: string;
  readonly tools?: readonly string[];
  readonly task?: string;
  readonly contract?: string;
  readonly outputs?: readonly string[];
} = {}): WorkflowSpec {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'm3-context-demo',
    name: 'M3 上下文演示',
    roles: [
      {
        id: 'encoder',
        prompt: options.rolePrompt ?? '你是编码工程师。',
        tools: [...(options.tools ?? ['read_file'])],
        permissions: 'auto',
      },
    ],
    state: {
      out: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
      review_result: {
        reducer: { kind: 'replace' },
        type: 'findings',
        initial: { findings: [], summary: '' },
      },
    },
    nodes: [
      {
        id: 'encode',
        type: 'agent',
        role: 'encoder',
        task: options.task ?? '完成编码任务',
        outputs: [...(options.outputs ?? ['out'])],
        ...(options.contract !== undefined ? { contract: options.contract } : {}),
      },
    ],
    edges: [],
    entry: 'encode',
    limits: { maxNodeExecutions: 5, maxSteps: 10, maxToolRounds: 5, maxTotalTokens: 100_000 },
  });
}

describe('M3 fingerprints and usage normalization', () => {
  it('locks canonical role/request prefix definitions and tool schema ordering', () => {
    const toolsA = [
      { name: 'write_file', description: 'write', parameters: { type: 'object', b: 2, a: 1 } },
      { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
    ];
    const toolsB = [...toolsA].reverse();
    const role = {
      roleId: 'encoder',
      rolePromptVersion: 'v1',
      rolePromptHash: 'rph-1',
      tools: toolsA,
    };
    const fp1 = computeRolePrefixFingerprint(role);
    const fp2 = computeRolePrefixFingerprint({ ...role, tools: toolsB });
    expect(fp1).toBe(fp2);
    expect(fp1).toMatch(/^sha256:[a-f0-9]{64}$/);
    const fpChangedTool = computeRolePrefixFingerprint({
      ...role,
      tools: [{ name: 'write_file', description: 'write2', parameters: { type: 'object' } }],
    });
    expect(fpChangedTool).not.toBe(fp1);
    const fpChangedPrompt = computeRolePrefixFingerprint({ ...role, rolePromptHash: 'rph-2' });
    expect(fpChangedPrompt).not.toBe(fp1);
    const fpChangedVersion = computeRolePrefixFingerprint({ ...role, rolePromptVersion: 'v2' });
    expect(fpChangedVersion).not.toBe(fp1);

    const requestBase = {
      rolePrefixFingerprint: fp1,
      epochNo: 1,
      summaryHash: null,
      committedHistoryHash: 'sha256:hist1',
    };
    const req1 = computeRequestPrefixFingerprint(requestBase);
    expect(computeRequestPrefixFingerprint(requestBase)).toBe(req1);
    expect(computeRequestPrefixFingerprint({ ...requestBase, epochNo: 2 })).not.toBe(req1);
    expect(computeRequestPrefixFingerprint({ ...requestBase, summaryHash: 'sha256:s' })).not.toBe(req1);
    expect(
      computeRequestPrefixFingerprint({ ...requestBase, committedHistoryHash: 'sha256:hist2' }),
    ).not.toBe(req1);

    const core = createFakeCoreRuntime();
    const portFp = core.context.fingerprint({
      systemPrompt: 'prompt',
      tools: toolsA,
      history: [],
      epoch: 1,
      roleId: role.roleId,
      rolePromptVersion: role.rolePromptVersion,
      rolePromptHash: role.rolePromptHash,
    });
    expect(portFp.rolePrefixFingerprint).toBe(fp1);
  });

  it('normalizes provider usage shapes and derives cacheHitRate', () => {
    expect(
      normalizeCallUsage({ input_tokens: 100, output_tokens: 20, cached_tokens: 40 }),
    ).toEqual({ inputTokens: 100, outputTokens: 20, cachedTokens: 40, cacheHitRate: 0.4 });
    expect(
      normalizeCallUsage({ promptTokens: 50, completionTokens: 7, cache_read_input_tokens: 10 }),
    ).toEqual({ inputTokens: 50, outputTokens: 7, cachedTokens: 10, cacheHitRate: 0.2 });
    expect(normalizeCallUsage({ inputTokens: 10, outputTokens: 1, cacheHitRate: 0.9 })).toMatchObject({
      cacheHitRate: 0.9,
    });
    expect(normalizeCallUsage(null)).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
});

describe('M3 NodeContext store: compaction, drift and rebuild verification', () => {
  const binding = { specHash: 'sha256:spec1', rolePromptHash: 'rph1', toolSchemaHash: 'tsh1' };
  const contextKey = 'r-20260101-a001:review';

  function seedStore(owner: ReturnType<typeof getSqliteOwner>) {
    const store = new SqliteNodeContextStore(owner);
    store.ensureEpoch({
      contextKey,
      binding,
      rolePrefixFingerprint: 'sha256:role1',
      now: '2026-01-01T00:00:00.000Z',
    });
    for (let index = 0; index < 6; index += 1) {
      store.appendMessage({
        contextKey,
        epochNo: 1,
        executionKey: 'review@1',
        attemptKey: 'review@1@1',
        attempt: 1,
        role: index % 2 === 0 ? 'user' : 'assistant',
        contentRef: `msg-${index}`,
        now: `2026-01-01T00:00:0${index}.000Z`,
      });
    }
    const state = computePromptState(store, {
      contextKey,
      epochNo: 1,
      rolePrefixFingerprint: 'sha256:role1',
    });
    store.updateEpochProgress({
      contextKey,
      epochNo: 1,
      rolePrefixFingerprint: 'sha256:role1',
      requestPrefixFingerprint: state.requestPrefixFingerprint,
      tokenCount: state.tokenCount,
    });
    return { store, oldState: state };
  }

  it('compacts into a new epoch with summary + retained tail without editing old rows', () => {
    const { owner } = setupEnv();
    const { store, oldState } = seedStore(owner);
    const oldRowsBefore = store.listMessages(contextKey, 1);
    const result = store.compactContext({
      contextKey,
      epochNo: 1,
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      attempt: 1,
      summary: '归档摘要：前四条消息',
      retainedFromSeq: 4,
      rolePrefixFingerprint: 'sha256:role1',
      now: '2026-01-01T00:01:00.000Z',
    });
    expect(result.epoch).toMatchObject({
      epochNo: 2,
      status: 'active',
      summaryMessageId: result.summaryMessageId,
    });
    expect(result.archivedEpoch).toMatchObject({
      epochNo: 1,
      status: 'archived',
      archivedCoversSeq: { fromSeq: 0, toSeq: 3 },
    });
    expect(result.archivedCoversSeq).toEqual({ fromSeq: 0, toSeq: 3 });
    expect(result.archivedEpoch.oldRequestPrefixFp).toBe(oldState.requestPrefixFingerprint);
    expect(result.archivedEpoch.newRequestPrefixFp).toBe(result.epoch.newRequestPrefixFp);
    expect(result.archivedEpoch.oldTokens).toBe(oldState.tokenCount);
    expect(result.epoch.newTokens).toBeLessThan(oldState.tokenCount);
    expect(result.archivedEpoch.oldRolePrefixFp).toBe('sha256:role1');
    expect(result.archivedEpoch.newRolePrefixFp).toBe('sha256:role1');

    // Old rows are untouched.
    const oldRowsAfter = store.listMessages(contextKey, 1);
    expect(oldRowsAfter).toEqual(oldRowsBefore);
    expect(oldRowsAfter.map((row) => row.contentRef)).toEqual([
      'msg-0',
      'msg-1',
      'msg-2',
      'msg-3',
      'msg-4',
      'msg-5',
    ]);
    // New epoch: summary row + retained tail copies.
    const newRows = store.listMessages(contextKey, 2);
    expect(newRows.map((row) => row.seq)).toEqual([0, 1, 2]);
    expect(String(newRows[0]!.id)).toBe(result.summaryMessageId);
    expect(newRows[0]!.role).toBe('system');
    expect(newRows[0]!.contentRef).toBe('summary:归档摘要：前四条消息');
    expect(newRows.slice(1).map((row) => row.contentRef)).toEqual(['msg-4', 'msg-5']);
    expect(result.retainedMessages.map((row) => row.contentRef)).toEqual(['msg-4', 'msg-5']);
    expect(store.getContext(contextKey)?.currentEpoch).toBe(2);

    // Rebuild verification matches the stored prefix fingerprint from compaction.
    const rebuilt = verifyNodeContextRebuild(store, {
      contextKey,
      rolePrefixFingerprint: 'sha256:role1',
    });
    expect(rebuilt.epochNo).toBe(2);
    expect(rebuilt.requestPrefixFingerprint).toBe(result.epoch.newRequestPrefixFp);
    expect(rebuilt.messages.map((row) => row.contentRef)).toEqual([
      'summary:归档摘要：前四条消息',
      'msg-4',
      'msg-5',
    ]);

    // Archived epochs reject appends; new epoch continues monotonically.
    expect(() =>
      store.appendMessage({
        contextKey,
        epochNo: 1,
        executionKey: 'review@1',
        attemptKey: 'review@1@1',
        attempt: 1,
        role: 'user',
        contentRef: 'late',
      }),
    ).toThrow(/已归档/);
    const appended = store.appendMessage({
      contextKey,
      epochNo: 2,
      executionKey: 'review@2',
      attemptKey: 'review@2@1',
      attempt: 1,
      role: 'user',
      contentRef: 'next',
    });
    expect(appended.seq).toBe(3);
    const afterAppendState = computePromptState(store, {
      contextKey,
      epochNo: 2,
      rolePrefixFingerprint: 'sha256:role1',
    });
    store.updateEpochProgress({
      contextKey,
      epochNo: 2,
      requestPrefixFingerprint: afterAppendState.requestPrefixFingerprint,
      tokenCount: afterAppendState.tokenCount,
    });
    expect(
      verifyNodeContextRebuild(store, { contextKey, rolePrefixFingerprint: 'sha256:role1' }).messages.map(
        (row) => row.contentRef,
      ),
    ).toEqual(['summary:归档摘要：前四条消息', 'msg-4', 'msg-5', 'next']);
  });

  it('records old/new fingerprints and tokens when binding drifts into a new epoch', () => {
    const { owner } = setupEnv();
    const { store } = seedStore(owner);
    const drifted = store.ensureEpoch({
      contextKey,
      binding: { ...binding, rolePromptHash: 'rph2' },
      rolePrefixFingerprint: 'sha256:role2',
      now: '2026-01-01T00:02:00.000Z',
    });
    expect(drifted.createdNewEpoch).toBe(true);
    expect(drifted.epoch.epochNo).toBe(2);
    const archived = store.getEpoch(contextKey, 1)!;
    expect(archived.status).toBe('archived');
    expect(archived.oldRolePrefixFp).toBe('sha256:role1');
    expect(archived.newRolePrefixFp).toBe('sha256:role2');
    expect(archived.oldRequestPrefixFp).toBeTruthy();
    expect(archived.newRequestPrefixFp).toBeTruthy();
    expect(archived.oldTokens).toBeGreaterThan(0);
    expect(archived.newTokens).toBe(0);
    expect(store.listEpochs(contextKey).map((epoch) => epoch.status)).toEqual(['archived', 'active']);
  });

  it('rejects rebuild verification when the stored request prefix was tampered', () => {
    const { owner } = setupEnv();
    const { store } = seedStore(owner);
    owner
      .prepare(`UPDATE node_context_epochs SET new_request_prefix_fp = 'sha256:tampered' WHERE context_key = ? AND epoch_no = 1`)
      .run(contextKey);
    expect(() =>
      verifyNodeContextRebuild(store, { contextKey, rolePrefixFingerprint: 'sha256:role1' }),
    ).toThrow(ContextRebuildError);
    try {
      verifyNodeContextRebuild(store, { contextKey, rolePrefixFingerprint: 'sha256:role1' });
    } catch (error) {
      expect((error as Error).message).toContain('restart-from-version');
    }
  });

  it('excludes abandoned attempts from rebuilt prompt history', () => {
    const { owner } = setupEnv();
    const store = new SqliteNodeContextStore(owner);
    store.ensureEpoch({ contextKey, binding, rolePrefixFingerprint: 'sha256:role1' });
    store.appendMessage({
      contextKey,
      epochNo: 1,
      executionKey: 'review@1',
      attemptKey: 'review@1@1',
      attempt: 1,
      role: 'assistant',
      contentRef: 'failed-attempt',
      status: 'abandoned',
    });
    store.appendMessage({
      contextKey,
      epochNo: 1,
      executionKey: 'review@1',
      attemptKey: 'review@1@2',
      attempt: 2,
      role: 'assistant',
      contentRef: 'good-attempt',
      status: 'committed',
    });
    const state = computePromptState(store, {
      contextKey,
      epochNo: 1,
      rolePrefixFingerprint: 'sha256:role1',
    });
    expect(state.messages.map((row) => row.contentRef)).toEqual(['good-attempt']);
    store.updateEpochProgress({
      contextKey,
      epochNo: 1,
      requestPrefixFingerprint: state.requestPrefixFingerprint,
      tokenCount: state.tokenCount,
    });
    expect(
      verifyNodeContextRebuild(store, { contextKey, rolePrefixFingerprint: 'sha256:role1' }).messages,
    ).toHaveLength(1);
    // sanity: updateEpochProgress rejects archived epochs
    store.ensureEpoch({ contextKey, binding: { ...binding, specHash: 'sha256:spec2' } });
    expect(() => store.updateEpochProgress({ contextKey, epochNo: 1, tokenCount: 1 })).toThrow(/已归档/);
  });

  it('counts archivedCoversSeq from archived committed rows only and uses null for empty archives', () => {
    const { owner } = setupEnv();
    const store = new SqliteNodeContextStore(owner);
    const emptyKey = 'r-20260101-a021:encode';
    store.ensureEpoch({ contextKey: emptyKey, binding, rolePrefixFingerprint: 'sha256:role1' });
    store.appendMessage({
      contextKey: emptyKey,
      epochNo: 1,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      role: 'user',
      contentRef: 'm0',
    });
    store.appendMessage({
      contextKey: emptyKey,
      epochNo: 1,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      role: 'assistant',
      contentRef: 'm1-abandoned',
      status: 'abandoned',
    });
    store.appendMessage({
      contextKey: emptyKey,
      epochNo: 1,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      role: 'user',
      contentRef: 'm2',
    });
    const emptyArchive = store.compactContext({
      contextKey: emptyKey,
      epochNo: 1,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      summary: '只保留提交尾段',
      retainedFromSeq: 0,
      rolePrefixFingerprint: 'sha256:role1',
    });
    expect(emptyArchive.retainedMessages.map((row) => row.contentRef)).toEqual(['m0', 'm2']);
    expect(emptyArchive.archivedCoversSeq).toBeNull();
    expect(emptyArchive.archivedEpoch.archivedCoversSeq).toBeNull();
    expect(store.getEpoch(emptyKey, 1)?.archivedCoversSeq).toBeNull();

    const seqZeroKey = 'r-20260101-a022:encode';
    store.ensureEpoch({ contextKey: seqZeroKey, binding, rolePrefixFingerprint: 'sha256:role1' });
    store.appendMessage({
      contextKey: seqZeroKey,
      epochNo: 1,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      role: 'user',
      contentRef: 'old-0',
    });
    store.appendMessage({
      contextKey: seqZeroKey,
      epochNo: 1,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      role: 'assistant',
      contentRef: 'old-1-abandoned',
      status: 'abandoned',
    });
    store.appendMessage({
      contextKey: seqZeroKey,
      epochNo: 1,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      role: 'user',
      contentRef: 'keep-2',
    });
    const seqZeroArchive = store.compactContext({
      contextKey: seqZeroKey,
      epochNo: 1,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      summary: '保留 seq2',
      retainedFromSeq: 2,
      rolePrefixFingerprint: 'sha256:role1',
    });
    expect(seqZeroArchive.retainedMessages.map((row) => row.contentRef)).toEqual(['keep-2']);
    expect(seqZeroArchive.archivedCoversSeq).toEqual({ fromSeq: 0, toSeq: 0 });
    expect(seqZeroArchive.archivedEpoch.archivedCoversSeq).toEqual({ fromSeq: 0, toSeq: 0 });
  });

  it('rejects appending to an active epoch that is not the current epoch', () => {
    const { owner } = setupEnv();
    const store = new SqliteNodeContextStore(owner);
    const activeKey = 'r-20260101-a023:encode';
    store.ensureEpoch({ contextKey: activeKey, binding, rolePrefixFingerprint: 'sha256:role1' });
    store.appendMessage({
      contextKey: activeKey,
      epochNo: 1,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      attempt: 1,
      role: 'user',
      contentRef: 'initial',
    });
    owner.prepare('UPDATE node_contexts SET current_epoch = 2 WHERE context_key = ?').run(activeKey);
    expect(() =>
      store.appendMessage({
        contextKey: activeKey,
        epochNo: 1,
        executionKey: 'encode@1',
        attemptKey: 'encode@1@1',
        attempt: 1,
        role: 'user',
        contentRef: 'late',
      }),
    ).toThrow(/不是当前纪元/);
  });

  it('requires a stored request prefix fingerprint when verifying rebuild', () => {
    const { owner } = setupEnv();
    const store = new SqliteNodeContextStore(owner);
    const missingKey = 'r-20260101-a024:encode';
    store.ensureEpoch({ contextKey: missingKey, binding });
    expect(store.getEpoch(missingKey, 1)?.newRequestPrefixFp).toBeNull();
    expect(() =>
      verifyNodeContextRebuild(store, { contextKey: missingKey, rolePrefixFingerprint: 'sha256:role1' }),
    ).toThrow(ContextRebuildError);
    try {
      verifyNodeContextRebuild(store, { contextKey: missingKey, rolePrefixFingerprint: 'sha256:role1' });
    } catch (error) {
      expect((error as Error).message).toContain('尚未记录');
    }
  });
});

describe('M3 runtime context layout, cache metrics and retries', () => {
  it('builds stable system/history prefixes with tail status/memory/task and records cache metrics', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = simpleAgentSpec({ tools: ['write_file'] });
    const model = new ScriptedChatModel([
      {
        toolCalls: [
          { id: 'w1', name: 'write_file', arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' } },
        ],
        usage: { inputTokens: 100, outputTokens: 5, cachedTokens: 40 },
      },
      {
        content: '完成结果',
        usage: { inputTokens: 120, outputTokens: 5, cachedTokens: 60 },
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const runId = 'r-20260101-a010';
    const result = await runWorkflow({
      spec,
      owner,
      core,
      runsRoot,
      runId,
      toolOverrides: {
        write_file: async (args) => ({ ok: true, content: `已写入 ${String(args.path)}` }),
      },
    });
    expect(result.status).toBe('completed');
    expect(model.requests).toHaveLength(2);
    const first = model.requests[0]!;
    const second = model.requests[1]!;
    expect(first[0]!.role).toBe('system');
    expect(first[0]!.content).toContain('编码工程师');
    expect(first[1]!.role).toBe('user');
    expect(first[1]!.content).toContain('<agent_status>');
    expect(first[1]!.content).toContain('"nodeId":"encode"');
    expect(first[2]!.role).toBe('user');
    expect(first[2]!.content).toContain('任务：完成编码任务');
    // Request 2 extends request 1 without rewriting the stable prefix.
    expect(second.slice(0, first.length).map((message) => message.content)).toEqual(
      first.map((message) => message.content),
    );
    expect(second[second.length - 1]!.role).toBe('tool');
    expect(second[second.length - 1]!.content).toContain('已写入 src/a.ts');

    const log = result.workLogs.find((entry) => entry.nodeId === 'encode')!;
    expect(log.usage).toHaveLength(2);
    const [u1, u2] = log.usage;
    expect(u1).toMatchObject({
      callIndex: 0,
      contextKey: `${runId}:encode`,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      epochNo: 1,
      role: 'encoder',
      cachedTokens: 40,
      cacheHitRate: 0.4,
    });
    expect(u2).toMatchObject({
      callIndex: 1,
      contextKey: `${runId}:encode`,
      executionKey: 'encode@1',
      attemptKey: 'encode@1@1',
      epochNo: 1,
      role: 'encoder',
      cachedTokens: 60,
      cacheHitRate: 0.5,
    });
    expect(u1!.rolePrefixFingerprint).toBe(u2!.rolePrefixFingerprint);
    expect(u1!.rolePrefixFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(u1!.requestPrefixFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(u1!.requestPrefixFingerprint).not.toBe(u2!.requestPrefixFingerprint);
    expect(u1!.prefixFingerprint).toBe(u1!.requestPrefixFingerprint);

    const runJson = readJsonFileSafe<Record<string, unknown>>(path.join(result.runDir, 'run.json'));
    expect(runJson.ok).toBe(true);
    const runJsonData = runJson.ok ? runJson.data : undefined;
    expect(runJsonData).toBeDefined();
    const cache = runJsonData?.cache as Record<string, unknown> | undefined;
    expect(cache).toMatchObject({ calls: 2, cachedCalls: 2, cachedTokens: 100 });
    expect(cache?.cacheHitRate).toBeCloseTo(100 / 220, 6);
    expect((cache?.rolePrefixFingerprints as string[]).length).toBe(1);
    expect((cache?.requestPrefixFingerprints as string[]).length).toBe(2);
    const stateUsage = result.state.usage as Record<string, unknown>;
    expect(stateUsage.cachedTokens).toBe(100);
    expect(stateUsage.cacheHitRate).toBeCloseTo(100 / 220, 6);

    // Stored epoch prefix matches rebuilt prompt state after the completed attempt.
    const store = new SqliteNodeContextStore(owner);
    const rebuilt = computePromptState(store, {
      contextKey: `${runId}:encode`,
      rolePrefixFingerprint: u1!.rolePrefixFingerprint!,
      estimateTokens: core.context.estimateTokens,
    });
    expect(store.getEpoch(`${runId}:encode`, 1)?.newRequestPrefixFp).toBe(
      rebuilt.requestPrefixFingerprint,
    );
    const rows = store.listMessages(`${runId}:encode`, 1);
    expect(rows.every((row) => row.status === 'committed')).toBe(true);
    expect(rows).toHaveLength(5); // status + task + assistant/tool + final assistant
  });

  it('marks failed contract attempt abandoned and keeps subsequent prompt clean', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = simpleAgentSpec({
      tools: [],
      outputs: ['review_result'],
      contract: 'review_result',
      task: '检查需求',
    });
    const model = new ScriptedChatModel([
      { content: '没有 JSON 围栏', usage: { inputTokens: 10, outputTokens: 2 } },
      {
        content: fence({
          findings: [{ severity: '一般', location: 'a.ts:1', issue: '边界问题' }],
          summary: '检查完成',
        }),
        usage: { inputTokens: 14, outputTokens: 4 },
      },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const runId = 'r-20260101-a011';
    const result = await runWorkflow({ spec, owner, core, runsRoot, runId });
    expect(result.status).toBe('completed');
    expect(model.requests).toHaveLength(2);
    const retryPrompt = model.requests[1]!.map((message) => message.content).join('\n');
    expect(retryPrompt).not.toContain('没有 JSON 围栏');
    expect(retryPrompt).toContain('<contract_errors>');
    const rows = new SqliteNodeContextStore(owner)
      .listMessages(`${runId}:encode`, 1)
      .map((row) => `${row.attemptKey}:${row.status}:${row.contentRef.slice(0, 20)}`);
    expect(rows.some((row) => row.startsWith('encode@1@1:abandoned'))).toBe(true);
    expect(rows.some((row) => row.startsWith('encode@1@2:committed'))).toBe(true);
    // Stored epoch fingerprint stays consistent with the rebuilt committed history.
    const store = new SqliteNodeContextStore(owner);
    const log = result.workLogs.find((entry) => entry.attemptKey === 'encode@1@2')!;
    const rebuilt = computePromptState(store, {
      contextKey: `${runId}:encode`,
      rolePrefixFingerprint: log.usage[0]!.rolePrefixFingerprint!,
      estimateTokens: core.context.estimateTokens,
    });
    expect(store.getEpoch(`${runId}:encode`, 1)?.newRequestPrefixFp).toBe(
      rebuilt.requestPrefixFingerprint,
    );
  });

  it('compacts context into a new epoch during a later execution and records events', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = simpleAgentSpec({ tools: [], task: '这是一个很长的任务描述用于触发上下文压缩阈值检查。' });
    const specHash = computeSpecHash(spec);
    const node = spec.nodes[0]!;
    const state = createInitialState(spec, {});
    const model = new ScriptedChatModel([
      { content: '第一轮结果', usage: { inputTokens: 20, outputTokens: 4 } },
      { content: '第二轮结果', usage: { inputTokens: 24, outputTokens: 4 } },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const host = createWorkflowHost({
      owner,
      core,
      runId: 'r-20260101-a012',
      runDir: path.join(runsRoot, 'r-20260101-a012'),
      runsRoot,
      spec,
      specHash,
      contextTokenBudget: 60,
    });
    fs.mkdirSync(host.host.runDir, { recursive: true });
    const executor = createNodeExecutors(host.host)[node.id]!;
    const delta1 = await executor({ node, spec, state });
    expect(delta1.out).toBe('第一轮结果');
    const state2 = { ...state, out: delta1.out as string, _nodeExecutions: ['encode'] };
    const delta2 = await executor({ node, spec, state: state2 });
    expect(delta2.out).toBe('第二轮结果');
    expect(model.requests).toHaveLength(2);
    const secondRequest = model.requests[1]!.map((message) => message.content).join('\n');
    expect(secondRequest).toContain('<context_summary>');
    expect(secondRequest).toContain('上下文压缩');

    const store = new SqliteNodeContextStore(owner);
    const epochs = store.listEpochs('r-20260101-a012:encode');
    expect(epochs.map((epoch) => epoch.status)).toEqual(['archived', 'active']);
    expect(epochs[0]!.archivedCoversSeq).not.toBeNull();
    expect(epochs[0]!.oldTokens).toBeGreaterThan(0);
    expect(epochs[1]!.newTokens).toBeGreaterThan(0);
    expect(epochs[1]!.summaryMessageId).toBeTruthy();
    const events = listRunEventsForRun(owner, 'r-20260101-a012').map((event) => event.type);
    expect(events).toContain('context.compacted');
    expect(events).toContain('context.epoch_started');
    const usageLogs = host.attempts.listAttempts('r-20260101-a012', 'encode');
    expect(usageLogs.length).toBe(2);
  });

  it('drifts to a new epoch for session-scoped context when spec/role prompt changes', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const sessionId = 's-20260101-a013';
    const spec1 = simpleAgentSpec({ rolePrompt: '审查角色版本一', tools: [] });
    const spec2 = simpleAgentSpec({ rolePrompt: '审查角色版本二', tools: [] });
    const model1 = new ScriptedChatModel([{ content: '第一次' }]);
    const model2 = new ScriptedChatModel([{ content: '第二次' }]);
    const core1 = createFakeCoreRuntime({ llm: model1, appHome: dir });
    const core2 = createFakeCoreRuntime({ llm: model2, appHome: dir });
    const r1 = await runWorkflow({
      spec: spec1,
      owner,
      core: core1,
      runsRoot,
      sessionId,
      runId: 'r-20260101-a014',
    });
    expect(r1.status).toBe('completed');
    const r2 = await runWorkflow({
      spec: spec2,
      owner,
      core: core2,
      runsRoot,
      sessionId,
      runId: 'r-20260101-a015',
    });
    expect(r2.status).toBe('completed');
    const store = new SqliteNodeContextStore(owner);
    const contextKey = `${sessionId}:encode`;
    const epochs = store.listEpochs(contextKey);
    expect(epochs.map((epoch) => epoch.status)).toEqual(['archived', 'active']);
    expect(epochs[1]!.epochNo).toBe(2);
    expect(epochs[0]!.oldRolePrefixFp).not.toBe(epochs[0]!.newRolePrefixFp);
    expect(epochs[1]!.binding).toMatchObject({
      specHash: r2.specHash,
    });
    const events2 = listRunEventsForRun(owner, 'r-20260101-a015');
    const epochEvent = events2.find((event) => event.type === 'context.epoch_started');
    expect(epochEvent?.data).toMatchObject({ contextKey, epochNo: 2, reason: 'drift' });
    const log2 = r2.workLogs.find((entry) => entry.nodeId === 'encode')!;
    expect(log2.usage[0]!.epochNo).toBe(2);
    expect(log2.contextKey).toBe(contextKey);
  });

  it('replays a crashed step after restart and rebuilds the same committed prompt', async () => {
    const { owner, runsRoot, dir } = setupEnv();
    const spec = simpleAgentSpec({ tools: ['write_file'] });
    const specHash = computeSpecHash(spec);
    const node = spec.nodes[0]!;
    const state = createInitialState(spec, {});
    const runId = 'r-20260101-a016';
    const runDir = path.join(runsRoot, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const model = new ScriptedChatModel([
      {
        toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'a.ts', content: 'x' } }],
        usage: { inputTokens: 10, outputTokens: 2 },
      },
      { content: '崩溃后完成', usage: { inputTokens: 12, outputTokens: 2 } },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    let writeCount = 0;
    const toolOverrides = {
      write_file: async () => {
        writeCount += 1;
        return { ok: true, content: 'written' };
      },
    };
    let shouldCrash = true;
    const bundle1 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      toolOverrides,
      testHooks: {
        afterStep: (kind) => {
          if (kind === 'tool' && shouldCrash) {
            shouldCrash = false;
            throw new CrashSignalError('crash after tool step');
          }
        },
      },
    });
    await expect(
      createNodeExecutors(bundle1.host)[node.id]!({ node, spec, state }),
    ).rejects.toBeInstanceOf(CrashSignalError);
    expect(model.callCount).toBe(1);
    expect(writeCount).toBe(1);
    const bundle2 = createWorkflowHost({
      owner,
      core,
      runId,
      runDir,
      runsRoot,
      spec,
      specHash,
      toolOverrides,
    });
    const delta = await createNodeExecutors(bundle2.host)[node.id]!({ node, spec, state });
    expect(delta.out).toBe('崩溃后完成');
    expect(model.callCount).toBe(2); // first LLM + tool replayed; final LLM invoked once
    expect(writeCount).toBe(1);
    const store = new SqliteNodeContextStore(owner);
    const rows = store.listMessages(`${runId}:encode`, 1);
    const committed = rows.filter((row) => row.status === 'committed');
    // status + task + assistant(tool call) + tool result + final assistant
    expect(committed).toHaveLength(5);
    const log = bundle2.attempts.listAttempts(runId, 'encode')[0]!;
    expect(log.status).toBe('completed');
    const workLogPath = path.join(runDir, 'worklogs/encode@1/encode@1@1.jsonl');
    expect(fs.existsSync(workLogPath)).toBe(true);
    const workLogLine = JSON.parse(fs.readFileSync(workLogPath, 'utf8').trim().split('\n')[0]!) as {
      rolePrefixFingerprint: string;
    };
    const rebuilt = verifyNodeContextRebuild(store, {
      contextKey: `${runId}:encode`,
      rolePrefixFingerprint: workLogLine.rolePrefixFingerprint,
      estimateTokens: core.context.estimateTokens,
    });
    expect(rebuilt.epochNo).toBe(1);
    expect(rebuilt.requestPrefixFingerprint).toBe(
      store.getEpoch(`${runId}:encode`, 1)?.newRequestPrefixFp,
    );
  });
});
