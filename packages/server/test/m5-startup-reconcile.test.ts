import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScriptedChatModel,
  closeAllSqliteOwners,
  createFakeCoreRuntime,
  createRunRecord,
  getSqliteOwner,
  indexRunRecord,
  migrateSqliteSchema,
  readJsonFileSafe,
} from '@crw2/workflow';
import { createServerContext } from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  closeAllSqliteOwners();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

describe('B-4: server startup runs the reconciler', () => {
  it('repairs run projections, quarantines orphans and logs a reconcile summary before serving', async () => {
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), 'crw2-startup-reconcile-'));
    tempDirs.push(appHome);
    const owner = getSqliteOwner(path.join(appHome, 'db.sqlite'));
    migrateSqliteSchema(owner);
    const runId = 'r-20260101-c001';
    indexRunRecord(
      owner,
      createRunRecord({
        id: runId,
        kind: 'run',
        specId: 'review-fix-loop',
        specHash: 'sha256:abc',
      }),
    );
    const runDir = path.join(appHome, 'runs', runId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'run.json'), '{broken', 'utf8');
    const orphanPath = path.join(runDir, 'worklogs', 'ghost@1', 'ghost@1@1.jsonl');
    fs.mkdirSync(path.dirname(orphanPath), { recursive: true });
    fs.writeFileSync(orphanPath, '{"orphan":true}\n', 'utf8');

    const infos: string[] = [];
    const errors: string[] = [];
    const core = createFakeCoreRuntime({ llm: new ScriptedChatModel([]), appHome });
    const ctx = await createServerContext({
      appHome,
      core,
      logger: {
        info: (message) => infos.push(message),
        error: (message) => errors.push(message),
      },
    });
    try {
      const runJson = readJsonFileSafe<Record<string, unknown>>(path.join(runDir, 'run.json'));
      expect(runJson.ok).toBe(true);
      expect(runJson.ok && runJson.data !== undefined ? runJson.data.id : undefined).toBe(runId);
      expect(fs.existsSync(orphanPath)).toBe(false);
      const quarantineDir = path.join(appHome, 'runs', '.reconcile-quarantine');
      expect(fs.existsSync(quarantineDir)).toBe(true);
      expect(infos.join(' ')).toContain('启动对账完成');
      expect(infos.join(' ')).toContain('重建 run.json=1');
      expect(errors).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});
