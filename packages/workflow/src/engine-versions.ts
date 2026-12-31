import path from 'node:path';
import { RunControlError } from './engine-shared.js';
import type { SqliteConnectionOwner } from './sqlite.js';

export interface RunVersionLocation {
  readonly runId: string;
  readonly runDir: string;
  readonly versionName: string;
  readonly versionNo: number | null;
  readonly fingerprint: string;
  readonly createdAt: string;
}

export function collectRunTreeIds(owner: SqliteConnectionOwner, rootRunId: string): string[] {
  const visited = new Set<string>([rootRunId]);
  const ordered: string[] = [rootRunId];
  let frontier = [rootRunId];
  // The visited set breaks cycles; no artificial depth cap (deep/restarted
  // trees must stay fully visible to artifact verification and restarts).
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const parentId of frontier) {
      const rows = owner
        .prepare('SELECT id FROM runs WHERE parent_run_id = ? ORDER BY id ASC')
        .all(parentId) as Array<{ id: string }>;
      for (const row of rows) {
        if (visited.has(row.id)) continue;
        visited.add(row.id);
        ordered.push(row.id);
        next.push(row.id);
      }
    }
    frontier = next;
  }
  return ordered;
}

/** Lists every code version across a run and its descendant child runs. */
export function listVersionLocationsForRunTree(
  owner: SqliteConnectionOwner,
  runsRoot: string,
  rootRunId: string,
): RunVersionLocation[] {
  const locations: RunVersionLocation[] = [];
  for (const runId of collectRunTreeIds(owner, rootRunId)) {
    const rows = owner
      .prepare(
        `SELECT version_name, version_no, fingerprint, created_at FROM code_versions
         WHERE run_id = ? ORDER BY COALESCE(version_no, 0) ASC, version_name ASC`,
      )
      .all(runId) as Array<{
      version_name: string;
      version_no: number | null;
      fingerprint: string;
      created_at: string;
    }>;
    for (const row of rows) {
      locations.push({
        runId,
        runDir: path.join(path.resolve(runsRoot), runId),
        versionName: row.version_name,
        versionNo: row.version_no,
        fingerprint: row.fingerprint,
        createdAt: row.created_at,
      });
    }
  }
  return locations;
}

/** Returns the latest numeric `code_vN` version location across a run tree. */
export function findLatestVersionLocation(
  owner: SqliteConnectionOwner,
  runsRoot: string,
  rootRunId: string,
): RunVersionLocation | undefined {
  const numeric = listVersionLocationsForRunTree(owner, runsRoot, rootRunId).filter(
    (location) => location.versionNo !== null,
  );
  numeric.sort((left, right) => {
    const diff = (right.versionNo ?? 0) - (left.versionNo ?? 0);
    if (diff !== 0) return diff;
    return left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0;
  });
  return numeric[0];
}

export function normalizeFromVersionRequest(
  raw: unknown,
  locations: readonly RunVersionLocation[],
  parentRunId: string,
): RunVersionLocation | undefined {
  if (raw === undefined) {
    const numeric = locations.filter((location) => location.versionNo !== null);
    numeric.sort((left, right) => {
      const diff = (right.versionNo ?? 0) - (left.versionNo ?? 0);
      if (diff !== 0) return diff;
      return left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0;
    });
    return numeric[0];
  }
  let text: string;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    text = `code_v${raw}`;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) text = `code_v${trimmed}`;
    else if (/^v\d+$/.test(trimmed)) text = `code_${trimmed}`;
    else if (/^code_v\d+$/.test(trimmed)) text = trimmed;
    else {
      throw new RunControlError(
        'invalid_version',
        `无效的 fromVersion：${JSON.stringify(raw)}（期望 code_vN / vN / N）`,
      );
    }
  } else {
    throw new RunControlError(
      'invalid_version',
      `无效的 fromVersion：${JSON.stringify(raw)}（期望 code_vN / vN / N）`,
    );
  }
  const location = locations.find((candidate) => candidate.versionName === text);
  if (location === undefined) {
    throw new RunControlError(
      'invalid_version',
      `run ${parentRunId} 中不存在版本 ${JSON.stringify(text)}`,
    );
  }
  return location;
}
