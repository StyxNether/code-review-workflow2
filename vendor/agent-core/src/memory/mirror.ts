import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { MemoryEntry, MemoryScope } from '@cra2/protocol';
import { atomicWriteBytes, safeFileSegment, sha256Hex } from '../util/fs.js';

const WHITESPACE = /[ \t\r\n]+/;

export interface MirrorWriteResult {
  dir: string;
  indexPath: string;
  files: string[];
}

/** Directory holding the read-only Markdown mirror for a memory scope. */
export function mirrorDirFor(appHome: string, scope: MemoryScope, projectId?: string): string {
  if (scope === 'user') {
    return path.join(appHome, 'memory', 'user');
  }
  const hash = sha256Hex(projectId ?? 'unknown').slice(0, 16);
  return path.join(appHome, 'memory', 'projects', hash);
}

function slugFor(key: string): string {
  return `${safeFileSegment(key, 'memory')}-${sha256Hex(key).slice(0, 6)}`;
}

/**
 * Atomically regenerates the Markdown mirror (`MEMORY.md` index + per-key topic
 * files) for one scope/project from SQLite-sourced entries. Writes topic files
 * first and the index last; stale generated `.md` files are removed.
 */
export function writeMemoryMirror(input: {
  appHome: string;
  scope: MemoryScope;
  projectId?: string;
  entries: readonly MemoryEntry[];
}): MirrorWriteResult {
  const dir = mirrorDirFor(input.appHome, input.scope, input.projectId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const groups = new Map<string, MemoryEntry[]>();
  for (const entry of input.entries) {
    if (entry.deletedAt !== undefined) {
      continue;
    }
    const list = groups.get(entry.key) ?? [];
    list.push(entry);
    groups.set(entry.key, list);
  }
  const keys = [...groups.keys()].sort();
  const files: string[] = [];
  const indexLines: string[] = [`# Memory (${input.scope})`, ''];

  for (const key of keys) {
    const entries = [...(groups.get(key) ?? [])].sort((a, b) => {
      const aActive = a.status === 'active' ? 0 : 1;
      const bActive = b.status === 'active' ? 0 : 1;
      return (
        aActive - bActive ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      );
    });
    const fileName = `${slugFor(key)}.md`;
    const lines: string[] = [`# ${key}`, ''];
    for (const entry of entries) {
      lines.push(
        `## ${entry.id} · ${entry.status}${entry.quarantined ? ' · quarantined' : ''}`,
      );
      lines.push('');
      lines.push(
        `- scope: ${entry.scope}${entry.projectId !== undefined ? ` (${entry.projectId})` : ''}`,
      );
      lines.push(`- kind: ${entry.kind}`);
      lines.push(`- origin: ${entry.origin}`);
      lines.push(`- importance: ${String(entry.importance)}`);
      lines.push(`- updated: ${entry.updatedAt}`);
      if (entry.validUntil !== undefined) {
        lines.push(`- validUntil: ${entry.validUntil}`);
      }
      lines.push('');
      lines.push(entry.content);
      lines.push('');
      lines.push('Evidence:');
      for (const item of entry.evidence) {
        lines.push(`- ${item}`);
      }
      lines.push('');
    }
    atomicWriteBytes(path.join(dir, fileName), lines.join('\n'));
    files.push(fileName);

    const primary = entries[0];
    if (primary !== undefined) {
      const summary = primary.content.replace(WHITESPACE, ' ').slice(0, 80);
      const labels = [primary.status, ...(primary.quarantined ? ['quarantined'] : [])].join(', ');
      indexLines.push(`- [${key}](${fileName}) — ${summary} (${labels})`);
    }
  }
  indexLines.push('');
  const indexPath = path.join(dir, 'MEMORY.md');
  atomicWriteBytes(indexPath, indexLines.join('\n'));
  files.push('MEMORY.md');

  const keep = new Set(files);
  try {
    for (const file of readdirSync(dir)) {
      if (file.endsWith('.md') && !keep.has(file)) {
        unlinkSync(path.join(dir, file));
      }
    }
  } catch {
    // Stale cleanup is best effort; the index has already been rewritten.
  }
  return { dir, indexPath, files };
}
