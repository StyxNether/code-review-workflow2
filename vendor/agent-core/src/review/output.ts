import path from 'node:path';
import {
  ReviewResultSchema,
  type ReviewFile,
  type ReviewFinding,
  type ReviewResult,
  type ReviewSeverity,
} from '@cra2/protocol';

export interface ParseReviewResultSuccess {
  ok: true;
  result: ReviewResult;
}

export interface ParseReviewResultFailure {
  ok: false;
  issues: string[];
}

function extractJsonObject(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return undefined;
  }
  // Tolerate a single fenced code block around the JSON payload.
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidateText = fenced?.[1]?.trim() ?? trimmed;
  const start = candidateText.indexOf('{');
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < candidateText.length; index += 1) {
    const char = candidateText[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return candidateText.slice(start, index + 1);
      }
    }
  }
  return undefined;
}

/** Extracts JSON and validates the single strict ReviewResult contract. */
export function parseReviewResult(raw: string): ParseReviewResultSuccess | ParseReviewResultFailure {
  const jsonText = extractJsonObject(raw);
  if (jsonText === undefined) {
    return { ok: false, issues: ['未找到 JSON 对象（必须只输出 ReviewResult JSON）'] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch (error) {
    return {
      ok: false,
      issues: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const validated = ReviewResultSchema.safeParse(parsed);
  if (!validated.success) {
    return {
      ok: false,
      issues: validated.error.issues.map((issue) => {
        const where = issue.path.length > 0 ? issue.path.join('.') : '(root)';
        return `${where}: ${issue.message}`;
      }),
    };
  }
  return { ok: true, result: validated.data };
}

function toPosix(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+/g, '/');
}

/** Marker used when a model-supplied path resolves outside the review root. */
export const OUTSIDE_ROOT_PATH = '<outside>';
/** Marker used when a model-supplied path cannot be mapped to a file. */
export const UNKNOWN_PATH = '<unknown>';

function normalizeRelativePosix(raw: string): string | undefined {
  let cleaned = toPosix(raw.trim());
  while (cleaned.startsWith('/')) {
    cleaned = cleaned.slice(1);
  }
  if (cleaned === '') {
    return undefined;
  }
  const normalized = path.posix.normalize(cleaned);
  if (normalized === '' || normalized === '.') {
    return undefined;
  }
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    return undefined;
  }
  return normalized;
}

/** Converts an absolute or backslash path inside the review root to POSIX relative form. */
export function toReviewRelativePath(raw: string, root: string): string {
  const trimmed = raw.trim();
  if (trimmed === '<stdin>') {
    return '<stdin>';
  }
  const posixRaw = toPosix(trimmed);
  const absoluteLike =
    path.isAbsolute(trimmed) ||
    /^[A-Za-z]:\//.test(posixRaw) ||
    trimmed.startsWith('\\\\') ||
    posixRaw.startsWith('//');
  if (absoluteLike) {
    let relative: string;
    try {
      relative = toPosix(path.relative(root, trimmed));
    } catch {
      return OUTSIDE_ROOT_PATH;
    }
    if (
      relative === '' ||
      relative === '.' ||
      relative === '..' ||
      relative.startsWith('../') ||
      path.isAbsolute(relative) ||
      /^[A-Za-z]:\//.test(relative) ||
      relative.startsWith('//')
    ) {
      return OUTSIDE_ROOT_PATH;
    }
    return normalizeRelativePosix(relative) ?? OUTSIDE_ROOT_PATH;
  }
  return normalizeRelativePosix(posixRaw) ?? OUTSIDE_ROOT_PATH;
}

function normalizeLocation(
  location: string,
  originalFile: string,
  normalizedFile: string,
  root: string,
  stdinMode: boolean,
): string {
  const trimmed = location.trim();
  if (trimmed === '') {
    return `${normalizedFile}:1`;
  }
  if (/^\d+(?:-\d+)?$/.test(trimmed)) {
    return `${normalizedFile}:${trimmed}`;
  }
  if (stdinMode && trimmed.startsWith('<stdin>')) {
    const match = /^<stdin>(?::\d+(?:-\d+)?(?::\d+)?)?$/.exec(trimmed);
    if (match !== null) {
      return trimmed;
    }
    return '<stdin>';
  }
  const lineMatch = /^(.*?)(:\d+(?:-\d+)?(?::\d+)?)$/.exec(trimmed);
  const prefix = lineMatch?.[1] ?? trimmed;
  const suffix = lineMatch?.[2] ?? '';
  let normalizedPrefix = toPosix(prefix);
  // Strip a leading "./" and normalize absolute/backslash/traversal paths.
  const normalizedRawFile = toPosix(originalFile);
  if (normalizedPrefix === normalizedRawFile) {
    normalizedPrefix = normalizedFile;
  } else if (
    path.isAbsolute(prefix) ||
    /^[A-Za-z]:\//.test(normalizedPrefix) ||
    normalizedPrefix.startsWith('//') ||
    normalizedPrefix.includes('..') ||
    normalizedPrefix.startsWith('./')
  ) {
    normalizedPrefix = toReviewRelativePath(prefix, root);
  } else {
    normalizedPrefix = normalizeRelativePosix(normalizedPrefix) ?? UNKNOWN_PATH;
  }
  if (normalizedPrefix === '' || normalizedPrefix === '.' || normalizedPrefix === normalizedFile) {
    return `${normalizedFile}${suffix !== '' ? suffix : ':1'}`;
  }
  if (normalizedPrefix === OUTSIDE_ROOT_PATH || normalizedPrefix === UNKNOWN_PATH) {
    return `${normalizedPrefix}${suffix}`;
  }
  // A model may report only the basename for a nested file; attach it to the
  // normalized relative path when it matches the reviewed file's basename.
  if (!normalizedPrefix.includes('/') && normalizedPrefix === path.posix.basename(normalizedFile)) {
    return `${normalizedFile}${suffix !== '' ? suffix : ':1'}`;
  }
  return `${normalizedPrefix}${suffix}`;
}

export interface NormalizeReviewOptions {
  root: string;
  stdinMode?: boolean;
  /** Known POSIX relative files that must be used verbatim when matched. */
  knownFiles?: readonly string[];
}

/** Normalizes file/location paths to POSIX relative-to-root form and revalidates. */
export function normalizeReviewResult(result: ReviewResult, options: NormalizeReviewOptions): ReviewResult {
  const stdinMode = options.stdinMode === true;
  const normalized: ReviewResult = {
    summary: result.summary,
    files: result.files.map((file): ReviewFile => {
      const filePath = stdinMode
        ? '<stdin>'
        : toReviewRelativePath(file.file, options.root);
      let normalizedFile = stdinMode ? '<stdin>' : filePath;
      if (!stdinMode && options.knownFiles !== undefined && !options.knownFiles.includes(normalizedFile)) {
        const matches = options.knownFiles.filter(
          (known) => known === normalizedFile || known.endsWith(`/${normalizedFile}`),
        );
        if (matches.length === 1 && matches[0] !== undefined) {
          normalizedFile = matches[0];
        }
      }
      return {
        file: normalizedFile,
        summary: file.summary,
        findings: file.findings.map((finding): ReviewFinding => {
          const uncertain = finding.uncertain ?? false;
          return {
            severity: finding.severity,
            location: normalizeLocation(finding.location, file.file, normalizedFile, options.root, stdinMode),
            issue: finding.issue,
            suggestion: finding.suggestion,
            uncertain,
          };
        }),
      };
    }),
  };
  return ReviewResultSchema.parse(normalized);
}

/** Renders the canonical ReviewResult as JSON. */
export function renderReviewJson(result: ReviewResult): string {
  return JSON.stringify(result, null, 2);
}

const SEVERITY_ORDER: readonly ReviewSeverity[] = ['严重', '一般', '建议'];

function renderFinding(finding: ReviewFinding): string[] {
  const lines: string[] = [];
  const uncertain = finding.uncertain ? '（不确定）' : '';
  lines.push(`- **${finding.location}**${uncertain}：${finding.issue}`);
  if (finding.suggestion.trim() !== '') {
    lines.push(`  - 建议：${finding.suggestion}`);
  }
  return lines;
}

/** Renders the canonical ReviewResult as a severity-grouped Markdown report. */
export function renderReviewMarkdown(result: ReviewResult): string {
  const lines: string[] = [];
  lines.push('# 代码审查报告');
  lines.push('');
  lines.push(result.summary.trim() === '' ? '（无总结）' : result.summary);
  lines.push('');
  for (const file of result.files) {
    lines.push(`## \`${file.file}\``);
    lines.push('');
    if (file.summary.trim() !== '') {
      lines.push(file.summary);
      lines.push('');
    }
    if (file.findings.length === 0) {
      lines.push('未发现问题。');
      lines.push('');
      continue;
    }
    for (const severity of SEVERITY_ORDER) {
      const findings = file.findings.filter((finding) => finding.severity === severity);
      if (findings.length === 0) {
        continue;
      }
      lines.push(`### ${severity}`);
      lines.push('');
      for (const finding of findings) {
        lines.push(...renderFinding(finding));
      }
      lines.push('');
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

/** True when any finding has severity `严重`. */
export function hasSevereFinding(result: ReviewResult): boolean {
  return result.files.some((file) => file.findings.some((finding) => finding.severity === '严重'));
}

/** CLI exit code: 1 only in JSON mode with at least one `严重` finding; otherwise 0. */
export function computeReviewExitCode(result: ReviewResult, format: 'markdown' | 'json'): 0 | 1 {
  return format === 'json' && hasSevereFinding(result) ? 1 : 0;
}
