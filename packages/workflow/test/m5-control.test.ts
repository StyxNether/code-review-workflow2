import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  getSqliteOwner,
  listIndexedWorkLogs,
  migrateSqliteSchema,
  parseWorkflowSpec,
  parseWorkLogRecord,
  readIndexedRunRecord,
  resumeWorkflow,
  runWorkflow,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  }
});

function spec() {
  return parseWorkflowSpec({
    specVersion: 1,
    id: 'approval-noexec',
    name: 'no-exec 继承',
    roles: [
      { id: 'runner', prompt: '执行工具', tools: ['run_command'], permissions: 'auto' },
    ],
    state: {
      result: { reducer: { kind: 'replace' }, type: 'string', initial: '' },
    },
    nodes: [
      {
        id: 'approve',
        type: 'human_approval',
        prompt: '继续？',
        config: { approvalKind: 'manual', autoPolicy: 'never' },
      },
      { id: 'run', type: 'agent', role: 'runner', task: '调用命令', outputs: ['result'] },
    ],
    edges: [{ from: 'approve', to: 'run', when: 'approved' }],
    entry: 'approve',
    limits: { maxNodeExecutions: 10, maxSteps: 20, maxToolRounds: 5, maxTotalTokens: 100_000 },
  });
}

describe('M5 run control: disableExec persistence and resume inheritance', () => {
  it('persists disableExec on the run record and keeps run_command disabled after resume', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-m5-noexec-'));
    tempDirs.push(dir);
    const owner = getSqliteOwner(path.join(dir, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const runsRoot = path.join(dir, 'runs');
    const model = new ScriptedChatModel([
      { toolCalls: [{ id: 't1', name: 'run_command', arguments: { command: 'echo SHOULD_NOT_RUN' } }] },
      { content: 'done' },
    ]);
    const core = createFakeCoreRuntime({ llm: model, appHome: dir });
    const runId = 'r-20260406-0001';
    const interrupted = await runWorkflow({
      spec: spec(),
      owner,
      core,
      runsRoot,
      runId,
      interactionMode: 'interactive',
      disableExec: true,
    });
    expect(interrupted.status).toBe('interrupted');
    expect(readIndexedRunRecord(owner, runId)?.disableExec).toBe(true);

    // Resume without passing disableExec: the run snapshot value must win.
    const resumed = await resumeWorkflow({
      owner,
      core,
      runsRoot,
      runId,
      resumeValue: 'approve',
      interactionMode: 'interactive',
    });
    expect(resumed.status).toBe('completed');
    const record = readIndexedRunRecord(owner, runId);
    expect(record?.disableExec).toBe(true);
    const logs = listIndexedWorkLogs(owner, runId).map((row) =>
      parseWorkLogRecord(JSON.parse(row.recordJson)),
    );
    const runLog = logs.find((log) => log.nodeId === 'run');
    expect(runLog).toBeDefined();
    expect(runLog!.toolEvents).toHaveLength(1);
    expect(runLog!.toolEvents[0]).toMatchObject({ name: 'run_command', status: 'error' });
    expect(runLog!.toolEvents[0]!.argsSummary).toContain('SHOULD_NOT_RUN');
    expect(resumed.state.result).toBe('done');
  });
});
