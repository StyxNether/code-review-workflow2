import type { PermissionRule, ToolKind } from '@cra2/protocol';
import { normalizeCommand } from './risk.js';

export interface RuleMatchContext {
  tool: string;
  kind: ToolKind;
  command?: string;
  relativePath?: string;
  outsideWorkspace: boolean;
  credential: boolean;
}

function escapeRegex(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/** Converts a glob pattern (`*`, `**`, `?`) into an anchored RegExp. */
export function globToRegExp(pattern: string, caseInsensitive = false): RegExp {
  const normalized = pattern.replace(/\\/g, '/');
  const source = escapeRegex(normalized)
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${source}$`, caseInsensitive ? 'i' : '');
}

/**
 * Command patterns match the whole normalized command. `*` spans spaces
 * within a single shell segment but never crosses shell operators (`;`, `&`,
 * `|`, newlines), so `pnpm test*` cannot match `pnpm test; rm -rf src`.
 */
export function matchCommandPattern(pattern: string, command: string): boolean {
  const normalizedPattern = normalizeCommand(pattern);
  const normalizedCommand = normalizeCommand(command);
  const source = escapeRegex(normalizedPattern)
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^;&|\\n]*')
    .replace(/\?/g, '[^;&|\\n]')
    .replace(/\u0000/g, '[^;&|\\n]*');
  return new RegExp(`^${source}$`).test(normalizedCommand);
}

/**
 * Path globs match the POSIX relative path. A pattern without `/` matches the
 * basename only when it contains wildcards (`*.env`); a literal filename like
 * `.env` matches only that exact workspace-root relative path.
 */
export function matchPathGlob(pattern: string, relativePath: string): boolean {
  const normalizedPath = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const regex = globToRegExp(pattern);
  if (regex.test(normalizedPath)) {
    return true;
  }
  if (!pattern.includes('/')) {
    if (!/[*?]/.test(pattern)) {
      return normalizedPath === pattern;
    }
    const basename = normalizedPath.split('/').pop() ?? normalizedPath;
    return regex.test(basename);
  }
  return false;
}

/**
 * True when a rule's selectors all match the request context. Gated requests
 * (credential paths / outside-workspace access) only match rules that
 * explicitly assert the corresponding flag — a generic allow rule never
 * bypasses the credential or workspace boundary.
 */
export function ruleMatches(rule: PermissionRule, context: RuleMatchContext): boolean {
  if (rule.tools !== undefined) {
    const toolMatch = rule.tools.some(
      (tool) => tool === '*' || tool === context.tool || tool === context.kind,
    );
    if (!toolMatch) {
      return false;
    }
  }
  if (rule.commandPattern !== undefined) {
    if (context.command === undefined || !matchCommandPattern(rule.commandPattern, context.command)) {
      return false;
    }
  }
  if (rule.pathGlob !== undefined) {
    if (context.relativePath === undefined || !matchPathGlob(rule.pathGlob, context.relativePath)) {
      return false;
    }
  }
  if (context.outsideWorkspace) {
    if (rule.outsideWorkspace !== true) {
      return false;
    }
  } else if (rule.outsideWorkspace === true) {
    return false;
  }
  if (context.credential) {
    if (rule.credential !== true) {
      return false;
    }
  } else if (rule.credential === true) {
    return false;
  }
  return true;
}
