import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { atomicWriteBytes } from '../util/fs.js';
import type { StorageDatabase } from './database.js';
import type { PatchJournalEntry, PatchJournalRecord, PatchJournalStore } from './patch-journal.js';
import { writePatchJournalArtifact } from './patch-journal.js';

export interface PatchRecoveryItem {
  journalId: string;
  rolledBack: string[];
  failed: { path: string; error: string }[];
}

export interface PatchRecoveryReport {
  recovered: PatchRecoveryItem[];
}

function rollbackEntry(entry: PatchJournalEntry): void {
  if (entry.kind === 'move' && entry.fromPath !== undefined) {
    if (!entry.beforeExists) {
      throw new Error('移动操作缺少写前状态');
    }
    if (entry.backupPath === undefined || !existsSync(entry.backupPath)) {
      throw new Error(`缺少写前快照备份：${entry.backupPath ?? '(无)'}`);
    }
    atomicWriteBytes(entry.path, readFileSync(entry.backupPath));
    if (existsSync(entry.fromPath)) {
      unlinkSync(entry.fromPath);
    }
    return;
  }
  if (entry.beforeExists) {
    if (entry.backupPath === undefined || !existsSync(entry.backupPath)) {
      throw new Error(`缺少写前快照备份：${entry.backupPath ?? '(无)'}`);
    }
    const bytes = readFileSync(entry.backupPath);
    atomicWriteBytes(entry.path, bytes);
    return;
  }
  if (existsSync(entry.path)) {
    unlinkSync(entry.path);
  }
}

/**
 * Startup recovery for incomplete apply_patch journals: rolls back every
 * entry that may have been written (in reverse order) so the workspace returns
 * to its pre-patch state as closely as possible.
 */
export function recoverIncompletePatchJournals(
  database: StorageDatabase,
  journalStore: PatchJournalStore,
): PatchRecoveryReport {
  const report: PatchRecoveryReport = { recovered: [] };
  const incomplete = journalStore.listIncomplete();
  for (const journal of incomplete) {
    const item: PatchRecoveryItem = { journalId: journal.id, rolledBack: [], failed: [] };
    const entries = journal.entries.map((entry) => ({ ...entry }));
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry === undefined || entry.status === 'rolled_back') {
        continue;
      }
      try {
        rollbackEntry(entry);
        entry.status = 'rolled_back';
        delete entry.error;
        item.rolledBack.push(entry.path);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        entry.status = 'failed';
        entry.error = message;
        item.failed.push({ path: entry.path, error: message });
      }
    }
    const status = item.failed.length > 0 ? 'failed' : 'rolled_back';
    const updated: PatchJournalRecord = journalStore.update(journal.id, {
      status,
      entries,
      finishedAt: database.now(),
    });
    if (updated.journalPath !== undefined) {
      try {
        writePatchJournalArtifact(database.dataDir, updated);
      } catch {
        // Recovery log refresh is best-effort; the DB row is authoritative.
      }
    }
    report.recovered.push(item);
  }
  return report;
}
