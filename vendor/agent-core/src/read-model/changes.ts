import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { SessionChange } from '@cra2/protocol';
import { summarizeDiff } from '../files/diff.js';
import { decodeBuffer } from '../files/encoding.js';
import { maskSecrets } from '../permissions/redact.js';
import { utf8HeadEnd } from '../util/utf8.js';
import type { SessionStore } from '../session/store.js';
import type { SnapshotStore } from '../storage/snapshot-store.js';
import type { WorkspaceStore } from '../storage/workspace-store.js';
import type { Workspace } from '../workspace/workspace.js';

const MAX_DIFF_INPUT_BYTES = 256 * 1024;

function readTextLimited(target: string): string | undefined {
  try {
    const bytes = readFileSync(target);
    const end = utf8HeadEnd(bytes, MAX_DIFF_INPUT_BYTES);
    const slice = end < bytes.length ? bytes.subarray(0, end) : bytes;
    const decoded = decodeBuffer(slice, { allowLossy: true });
    return decoded.ok ? decoded.decoded.text : slice.toString('utf8');
  } catch {
    return undefined;
  }
}

function toPosixRelative(root: string, target: string): string {
  const rel = path.relative(root, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return path.basename(target);
  }
  return rel.split(path.sep).join('/');
}

export interface ComputeSessionChangesOptions {
  storage: {
    snapshots: Pick<SnapshotStore, 'listBySession'>;
    sessions: Pick<SessionStore, 'getSession' | 'listTurns'>;
    workspaces: Pick<WorkspaceStore, 'get'>;
  };
  sessionId: string;
  /**
   * Required workspace factory so credential-class paths can always be
   * classified and masked in previews (fail-closed when missing).
   */
  workspaceFactory: (root: string) => Workspace;
}

/**
 * Derives the per-turn change list from write-time snapshots: each entry diffs
 * the pre-write backup against the current file state. Credential-class paths
 * are always masked (their raw bytes must never reach the browser).
 */
export function computeSessionChanges(options: ComputeSessionChangesOptions): SessionChange[] {
  const { storage, sessionId } = options;
  if (typeof options.workspaceFactory !== 'function') {
    throw new Error('computeSessionChanges 需要 workspaceFactory 以判定凭证路径并脱敏');
  }
  const snapshots = storage.snapshots.listBySession(sessionId);
  if (snapshots.length === 0) {
    return [];
  }
  const session = storage.sessions.getSession(sessionId);
  const workspaceRecord =
    session?.workspaceId !== undefined ? storage.workspaces.get(session.workspaceId) : undefined;
  const root = workspaceRecord?.pathReal ?? workspaceRecord?.path;
  let workspace: Workspace | undefined;
  if (root !== undefined) {
    try {
      workspace = options.workspaceFactory(root);
    } catch {
      workspace = undefined;
    }
  }
  const undoneTurns = new Set(
    storage.sessions
      .listTurns(sessionId)
      .filter((turn) => turn.status === 'undone')
      .map((turn) => turn.id),
  );
  const groups = new Map<string, Map<string, (typeof snapshots)[number]>>();
  for (const snapshot of snapshots) {
    if (snapshot.turnId !== undefined && undoneTurns.has(snapshot.turnId)) {
      continue;
    }
    const groupKey = snapshot.turnId ?? snapshot.id;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = new Map();
      groups.set(groupKey, group);
    }
    if (!group.has(snapshot.path)) {
      group.set(snapshot.path, snapshot);
    }
  }
  const changes: SessionChange[] = [];
  for (const group of groups.values()) {
    for (const snapshot of group.values()) {
      const resolved = workspace?.resolve(snapshot.path);
      // Fail closed: workspace classification or the write-time redacted flag
      // marks credential snapshots so raw bytes never enter the diff preview.
      const credential = resolved?.credential === true || snapshot.redacted === true;
      const existsNow = existsSync(snapshot.path);
      const beforeText =
        snapshot.beforeExists && snapshot.backupPath !== undefined && existsSync(snapshot.backupPath)
          ? (readTextLimited(snapshot.backupPath) ?? '')
          : '';
      const afterText = existsNow ? (readTextLimited(snapshot.path) ?? '') : '';
      const kind: SessionChange['kind'] =
        !snapshot.beforeExists && existsNow ? 'create' : snapshot.beforeExists && !existsNow ? 'delete' : 'update';
      const relativePath =
        root !== undefined ? toPosixRelative(root, snapshot.path) : path.basename(snapshot.path);
      let change: SessionChange;
      if (credential) {
        change = {
          snapshotId: snapshot.id,
          path: relativePath,
          ...(snapshot.turnId !== undefined ? { turnId: snapshot.turnId } : {}),
          ...(snapshot.runId !== undefined ? { runId: snapshot.runId } : {}),
          kind,
          existsNow,
          diff: '（凭证文件内容已脱敏）',
          addedLines: 0,
          removedLines: 0,
          credentialMasked: true,
        };
      } else {
        // Mask obvious secret patterns in file content before diffing so the
        // change panel/API stays consistent with approval previews; masking on
        // the content (not the rendered diff) preserves line counts and avoids
        // touching path headers.
        const maskedBefore = maskSecrets(beforeText);
        const maskedAfter = maskSecrets(afterText);
        const summary = summarizeDiff(relativePath, maskedBefore, maskedAfter);
        if (summary.diff.trim() === '' || (maskedBefore === maskedAfter && snapshot.beforeExists === existsNow)) {
          continue;
        }
        change = {
          snapshotId: snapshot.id,
          path: relativePath,
          ...(snapshot.turnId !== undefined ? { turnId: snapshot.turnId } : {}),
          ...(snapshot.runId !== undefined ? { runId: snapshot.runId } : {}),
          kind,
          existsNow,
          diff: summary.diff,
          addedLines: summary.addedLines,
          removedLines: summary.removedLines,
        };
      }
      changes.push(change);
    }
  }
  return changes.slice(-50);
}
