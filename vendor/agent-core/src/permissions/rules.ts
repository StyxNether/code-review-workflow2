import type { PermissionRule, ToolKind } from '@cra2/protocol';
import { normalizeCommand } from './risk.js';

export interface RuleMatchContext {
  tool: string;
  kind: ToolKind;
  command?: string;
  /** True when the command contains unparseable shell constructs. */
  commandUnparseable?: boolean;
  relativePath?: string;
  /** All relative paths touched by the request; empty strings mark outside-workspace targets. */
  relativePaths?: readonly string[];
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
 * Command patterns match the whole normalized command. Exact patterns compare
 * literally after whitespace normalization. Wildcards (`*`, `**`, `?`) span
 * spaces within a single shell segment but never cross shell operators,
 * substitutions, redirects or newlines (`; & | < > $ ( ) \` \r \n`), so
 * `pnpm test*` cannot match `pnpm test; rm -rf src`, `pnpm test $(...)`,
 * `pnpm test > out.txt` or a newline-separated compound command.
 */
export function matchCommandPattern(pattern: string, command: string): boolean {
  const normalizedPattern = normalizeCommand(pattern);
  const normalizedCommand = normalizeCommand(command);
  if (!/[*?]/.test(normalizedPattern)) {
    return normalizedPattern === normalizedCommand;
  }
  const segmentChar = '[^;&|<>`$()\\r\\n]';
  const source = escapeRegex(normalizedPattern)
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, `${segmentChar}*`)
    .replace(/\?/g, segmentChar)
    .replace(/\u0000/g, `${segmentChar}*`);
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
  if (context.commandUnparseable === true && rule.effect === 'allow') {
    // Unparseable commands may only be auto-allowed by an explicit exact
    // command pattern (same literal command the user approved), never by
    // wildcard or tool-wide allow rules.
    if (rule.commandPattern === undefined || /[*?]/.test(rule.commandPattern)) {
      return false;
    }
  }
  if (rule.commandPattern !== undefined) {
    if (context.command === undefined || !matchCommandPattern(rule.commandPattern, context.command)) {
      return false;
    }
  }
  if (rule.pathGlob !== undefined) {
    const candidates =
      context.relativePaths !== undefined && context.relativePaths.length > 0
        ? context.relativePaths
        : context.relativePath !== undefined
          ? [context.relativePath]
          : [];
    if (candidates.length === 0) {
      return false;
    }
    const matches = candidates.map((candidate) => matchPathGlob(rule.pathGlob ?? '', candidate));
    // Allow rules must cover every target path; deny/ask rules trigger when
    // any target path matches (e.g. a multi-file patch touching a denied dir).
    const matched = rule.effect === 'allow' ? matches.every(Boolean) : matches.some(Boolean);
    if (!matched) {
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
