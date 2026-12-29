import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  closeAllSqliteOwners,
  closeSqliteOwner,
  compileWorkflow,
  createSqliteCheckpointer,
  getSqliteOwner,
  migrateSqliteSchema,
  parseWorkflowSpec,
  type NodeExecutor,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crw2-checkpoint-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

function approvalSpec() {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'approval-smoke',
    name: '审批中断冒烟',
    roles: [],
    state: {
      result: { reducer: { kind: 'replace' }, type: 'string', initial: 'not-run' },
    },
    nodes: [
      {
        id: 'approve',
        type: 'human_approval',
        prompt: '确认继续执行？',
        config: { approvalKind: 'manual', autoPolicy: 'never' },
      },
      {
        id: 'after',
        type: 'agent',
        role: 'fixer',
        task: '继续执行',
        outputs: ['result'],
      },
    ],
    edges: [{ from: 'approve', to: 'after', when: 'approved' }],
    entry: 'approve',
    limits: { maxNodeExecutions: 5, maxSteps: 10 },
  });
}

function setup(dbPath: string) {
  const owner = getSqliteOwner(dbPath);
  migrateSqliteSchema(owner);
  const checkpointer = createSqliteCheckpointer(owner);
  return { owner, checkpointer };
}

describe('SqliteSaver checkpointer interrupt/resume smoke', () => {
  it('interrupts on human_approval, persists checkpoint, resumes on approve', async () => {
    const dbPath = path.join(makeTempDir(), 'crw2.sqlite');
    const { checkpointer } = setup(dbPath);
    let executions = 0;
    const executors: Record<string, NodeExecutor> = {
      after: () => {
        executions += 1;
        return { result: 'executed' };
      },
    };
    const compiled = compileWorkflow(approvalSpec(), { checkpointer, executors });
    expect(compiled.hasCheckpointer).toBe(true);

    const initial = await compiled.invoke({}, { threadId: 't1' });
    expect(executions).toBe(0);
    expect(initial.result).toBe('not-run');
    expect(initial.approvalDecision ?? null).toBeNull();

    const paused = await compiled.getState('t1');
    expect(paused.interrupted).toBe(true);
    expect(paused.interrupts).toHaveLength(1);
    expect(paused.interrupts[0]?.nodeId).toBe('approve');
    expect(paused.interrupts[0]?.value).toMatchObject({
      kind: 'approval',
      approvalKind: 'manual',
      nodeId: 'approve',
      prompt: '确认继续执行？',
    });

    const resumed = await compiled.resume('t1', { decision: 'approve', reason: 'looks good' });
    expect(executions).toBe(1);
    expect(resumed.approvalDecision).toBe('approve');
    expect(resumed.result).toBe('executed');
    const finished = await compiled.getState('t1');
    expect(finished.interrupted).toBe(false);
    expect(finished.next).toEqual([]);

    closeSqliteOwner(dbPath);
  });

  it('routes denied approvals through onDeny/conditional routing without executing approved branch', async () => {
    const dbPath = path.join(makeTempDir(), 'crw2.sqlite');
    const { checkpointer } = setup(dbPath);
    let executions = 0;
    const compiled = compileWorkflow(approvalSpec(), {
      checkpointer,
      executors: {
        after: () => {
          executions += 1;
          return { result: 'executed' };
        },
      },
    });
    await compiled.invoke({}, { threadId: 't-deny' });
    const paused = await compiled.getState('t-deny');
    expect(paused.interrupted).toBe(true);
    const result = await compiled.resume('t-deny', 'deny');
    expect(executions).toBe(0);
    expect(result.approvalDecision).toBe('deny');
    expect(result.result).toBe('not-run');
    closeSqliteOwner(dbPath);
  });

  it('routes to onDeny target when denied and no conditional edge matches', async () => {
    const spec = parseWorkflowSpec({
      specVersion: 1,
      id: 'approval-ondeny',
      name: 'onDeny 冒烟',
      roles: [],
      state: {
        result: { reducer: { kind: 'replace' }, type: 'string', initial: 'not-run' },
        fallback_result: { reducer: { kind: 'replace' }, type: 'string', initial: 'none' },
      },
      nodes: [
        { id: 'approve', type: 'human_approval', prompt: '继续？', onDeny: 'fallback' },
        { id: 'after', type: 'agent', role: 'fixer', task: '执行', outputs: ['result'] },
        {
          id: 'fallback',
          type: 'agent',
          role: 'fixer',
          task: '拒绝处理',
          outputs: ['fallback_result'],
        },
      ],
      edges: [{ from: 'approve', to: 'after', when: 'approved' }],
      entry: 'approve',
      limits: { maxNodeExecutions: 5, maxSteps: 10 },
    });
    const dbPath = path.join(makeTempDir(), 'crw2.sqlite');
    const { checkpointer } = setup(dbPath);
    const visited: string[] = [];
    const compiled = compileWorkflow(spec, {
      checkpointer,
      executors: {
        after: () => {
          visited.push('after');
          return { result: 'approved-path' };
        },
        fallback: () => {
          visited.push('fallback');
          return { fallback_result: 'denied-path' };
        },
      },
    });
    await compiled.invoke({}, { threadId: 't-ondeny' });
    const result = await compiled.resume('t-ondeny', 'deny');
    expect(visited).toEqual(['fallback']);
    expect(result.result).toBe('not-run');
    expect(result.fallback_result).toBe('denied-path');
    expect(result.approvalDecision).toBe('deny');
    closeSqliteOwner(dbPath);
  });

  it('isolates checkpoints per thread id and rejects invalid resume payloads', async () => {
    const dbPath = path.join(makeTempDir(), 'crw2.sqlite');
    const { checkpointer } = setup(dbPath);
    const compiled = compileWorkflow(approvalSpec(), {
      checkpointer,
      executors: { after: () => ({ result: 'executed' }) },
    });
    await compiled.invoke({}, { threadId: 'thread-a' });
    await compiled.resume('thread-a', 'approve');
    await compiled.invoke({}, { threadId: 'thread-b' });

    const a = await compiled.getState('thread-a');
    const b = await compiled.getState('thread-b');
    expect(a.interrupted).toBe(false);
    expect(a.values.result).toBe('executed');
    expect(b.interrupted).toBe(true);
    expect(b.values.result).toBe('not-run');

    await expect(compiled.resume('thread-b', 'maybe')).rejects.toThrow(/恢复值无效/);
    closeSqliteOwner(dbPath);
  });

  it('survives closing and reopening the SQLite owner (checkpoint persisted in SqliteSaver tables)', async () => {
    const dbPath = path.join(makeTempDir(), 'crw2.sqlite');
    const first = setup(dbPath);
    const firstCompiled = compileWorkflow(approvalSpec(), {
      checkpointer: first.checkpointer,
      executors: { after: () => ({ result: 'executed' }) },
    });
    await firstCompiled.invoke({}, { threadId: 'persisted' });
    expect((await firstCompiled.getState('persisted')).interrupted).toBe(true);
    closeSqliteOwner(dbPath);

    const second = setup(dbPath);
    const secondCompiled = compileWorkflow(approvalSpec(), {
      checkpointer: second.checkpointer,
      executors: { after: () => ({ result: 'executed' }) },
    });
    const state = await secondCompiled.getState('persisted');
    expect(state.interrupted).toBe(true);
    const result = await secondCompiled.resume('persisted', 'approve');
    expect(result.result).toBe('executed');
    expect(result.approvalDecision).toBe('approve');
    closeSqliteOwner(dbPath);
  });

  it('requires a checkpointer for resume/getState', async () => {
    const compiled = compileWorkflow(approvalSpec(), {
      executors: { after: () => ({ result: 'executed' }) },
    });
    expect(compiled.hasCheckpointer).toBe(false);
    await expect(compiled.resume('t', 'approve')).rejects.toThrow(/需要 checkpointer/);
    await expect(compiled.getState('t')).rejects.toThrow(/需要 checkpointer/);
  });
});
