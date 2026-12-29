import { MemoryCandidateSchema } from '@cra2/protocol';
import type { MemoryKind, MemoryScope } from '@cra2/protocol';
import { sha256Hex } from '../util/fs.js';
import { MemoryError } from './errors.js';

export interface NormalizedMemoryCandidate {
  kind: MemoryKind;
  scope: MemoryScope;
  projectId?: string;
  key: string;
  content: string;
  evidence: string[];
  importance: number;
  validFrom: string;
  validUntil?: string;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{4,}/i,
  /(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|client[_-]?secret|secret|password|passwd|pwd)\s*[:=]\s*[^\s,;]+/i,
  /bearer\s+[A-Za-z0-9._-]{8,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
];

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CHINA_MOBILE_PATTERN = /(^|[^0-9])1[3-9][0-9]{9}([^0-9]|$)/g;

/** Returns true when the text contains a credential-like secret that must not be stored. */
export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/** Masks email addresses and mainland mobile numbers with typed placeholders. */
export function maskPii(text: string): string {
  return text
    .replace(EMAIL_PATTERN, '[email]')
    .replace(CHINA_MOBILE_PATTERN, (_match, before: string, after: string) => `${before}[phone]${after}`);
}

/** Normalizes a topic key: lowercase, slug-ish separators, length capped. */
export function normalizeMemoryKey(key: string): string {
  const normalized = key
    .trim()
    .toLowerCase()
    .replace(/[ \t\r\n]+/g, '-')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
    .slice(0, 120);
  return normalized === '' ? 'memory' : normalized;
}

/** Generates a deterministic normalized key when the candidate omitted `key`. */
export function generateMemoryKey(scope: MemoryScope, kind: MemoryKind, content: string): string {
  const hash = sha256Hex(content.trim().toLowerCase()).slice(0, 12);
  return `${scope}.auto.${kind}.${hash}`;
}

function fail(message: string, code: MemoryError['code'] = 'validation'): never {
  throw new MemoryError(message, code);
}

/**
 * Validates and sanitizes a candidate memory (Design §9.3):
 * schema → secret rejection → PII masking → evidence required → key/importance/ttl.
 */
export function validateMemoryCandidate(
  raw: unknown,
  options: { projectId?: string; now: Date },
): NormalizedMemoryCandidate {
  const parsed = MemoryCandidateSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
      .join('; ');
    fail(`记忆候选校验失败：${detail}`);
  }
  const candidate = parsed.data;
  // Project scope comes only from caller context, never from candidate payload.
  const projectId = options.projectId;
  if (candidate.scope === 'project' && (projectId === undefined || projectId.trim() === '')) {
    fail('scope=project 的记忆需要 projectId');
  }

  const rawContent = candidate.content.trim();
  if (rawContent === '') {
    fail('记忆内容不能为空');
  }
  const rawEvidence = candidate.evidence.map((item) => item.trim());
  const scanTargets = [rawContent, ...rawEvidence, candidate.key ?? ''];
  if (scanTargets.some((text) => containsSecret(text))) {
    fail('记忆存储被拒绝：检测到疑似密钥、令牌或口令等凭证，禁止写入记忆', 'secret_rejected');
  }

  const content = maskPii(rawContent);
  if (content.length > 1000) {
    fail('记忆内容超过 1000 字符上限');
  }
  const evidence = rawEvidence.map((item) => maskPii(item)).filter((item) => item.length > 0);
  if (evidence.length === 0) {
    fail('evidence 必填且必须是非空字符串数组');
  }
  const key =
    candidate.key !== undefined && candidate.key.trim() !== ''
      ? normalizeMemoryKey(maskPii(candidate.key))
      : generateMemoryKey(candidate.scope, candidate.kind, content);
  const importance = candidate.importance ?? 0.5;
  const validFrom = options.now.toISOString();
  let validUntil: string | undefined;
  if (candidate.ttl !== undefined) {
    validUntil = new Date(options.now.getTime() + candidate.ttl * 1000).toISOString();
  }
  return {
    kind: candidate.kind,
    scope: candidate.scope,
    ...(candidate.scope === 'project' && projectId !== undefined ? { projectId } : {}),
    key,
    content,
    evidence,
    importance,
    validFrom,
    ...(validUntil !== undefined ? { validUntil } : {}),
  };
}
