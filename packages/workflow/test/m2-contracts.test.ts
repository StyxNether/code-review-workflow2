import { describe, expect, it } from 'vitest';
import {
  BudgetExhaustedError,
  CancelledError,
  ContractError,
  DeniedError,
  RetryableNodeError,
  checkFixDiskClaims,
  checkReviewEvidence,
  classifyError,
  codeResultFromManifestFiles,
  computeBlockingCount,
  decideReviewRoute,
  extractJsonFence,
  isClean,
  resolveRetryPolicy,
  shouldRetryAttempt,
  validateCodeResult,
  validateFixResult,
  validateJsonSchemaValue,
  validateReviewResult,
  validateWorkflowSpec,
  type Finding,
} from '../src/index.js';

function finding(severity: '严重' | '一般' | '建议', location = 'a.ts:1', issue = 'bad'): Finding {
  return { severity, location, issue };
}

describe('M2 contracts: JSON fence extraction', () => {
  it('extracts the unique json fence and rejects zero/multiple/non-json/invalid fences', () => {
    expect(extractJsonFence('说明\n```json\n{"a":1}\n```\n结束')).toEqual({ ok: true, value: { a: 1 } });
    expect(extractJsonFence('plain text').ok).toBe(false);
    expect(extractJsonFence('```json\n{"a":1}\n```\n```json\n{"b":2}\n```').ok).toBe(false);
    expect(extractJsonFence('```ts\nconst a = 1\n```').ok).toBe(false);
    expect(extractJsonFence('```json\n{invalid}\n```').ok).toBe(false);
  });
});

describe('M2 contracts: ReviewResult', () => {
  it('validates findings, renumbers ids, warns on unknown fields and enforces summary', () => {
    const parsed = validateReviewResult({
      findings: [
        { severity: '严重', location: 'a.ts:1', issue: 'bug', extra: true },
        { severity: '建议', location: 'b.ts:2', issue: 'nit' },
      ],
      summary: '检查完毕',
      unknownTop: 1,
    });
    expect(parsed.ok).toBe(true);
    expect(parsed.value?.findings.map((f) => f.id)).toEqual(['f-1', 'f-2']);
    expect(parsed.warnings.some((w) => w.includes('unknownTop'))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes('"extra"'))).toBe(true);

    const noSummary = validateReviewResult({ findings: [], summary: '' });
    expect(noSummary.ok).toBe(false);
    const badSeverity = validateReviewResult({
      findings: [{ severity: 'blocker', location: 'a', issue: 'b' }],
      summary: 'x',
    });
    expect(badSeverity.ok).toBe(false);
  });

  it('checks iteration/code_version consistency with authority when provided', () => {
    const raw = {
      findings: [],
      summary: 'ok',
      iteration: 2,
      code_version: 'code_v3',
    };
    expect(validateReviewResult(raw, { expectedIteration: 2, expectedCodeVersion: 'code_v3' }).ok).toBe(true);
    const mismatch = validateReviewResult(raw, { expectedIteration: 1, expectedCodeVersion: 'code_v2' });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errors.join(' ')).toContain('iteration');
    expect(mismatch.errors.join(' ')).toContain('code_version');
  });

  it('empty findings evidence gate requires non-empty summary and tool/inline evidence', () => {
    const clean = { findings: [], summary: '检查过全部文件' };
    expect(checkReviewEvidence(clean, { successfulToolEvents: 1, inlineInputsDelivered: false })).toBeUndefined();
    expect(checkReviewEvidence(clean, { successfulToolEvents: 0, inlineInputsDelivered: true })).toBeUndefined();
    expect(checkReviewEvidence(clean, { successfulToolEvents: 0, inlineInputsDelivered: false })).toContain(
      '缺少执行证据',
    );
    expect(
      checkReviewEvidence({ findings: [], summary: '  ' }, { successfulToolEvents: 1, inlineInputsDelivered: true }),
    ).toContain('summary');
    const dirty = { findings: [finding('严重')], summary: '' };
    expect(checkReviewEvidence(dirty, { successfulToolEvents: 0, inlineInputsDelivered: false })).toBeUndefined();
  });
});

describe('M2 contracts: clean determination & round routing', () => {
  it('computes blocking count with severe_only and clean', () => {
    const findings = [finding('严重'), finding('一般'), finding('建议')];
    expect(computeBlockingCount(findings, false)).toBe(2);
    expect(computeBlockingCount(findings, true)).toBe(1);
    expect(isClean(findings, false)).toBe(false);
    expect(isClean([finding('建议'), finding('一般')], true)).toBe(true);
    expect(isClean([finding('严重')], true)).toBe(false);
  });

  it('routes limit first, then exact, then clean, else fix', () => {
    expect(decideReviewRoute({ blockingCount: 1, fixRounds: 3, maxIterations: 3, roundsMode: 'exact' })).toBe('finish');
    expect(decideReviewRoute({ blockingCount: 0, fixRounds: 1, maxIterations: 3, roundsMode: 'exact' })).toBe('polish');
    expect(decideReviewRoute({ blockingCount: 1, fixRounds: 1, maxIterations: 3, roundsMode: 'exact' })).toBe('fix');
    expect(decideReviewRoute({ blockingCount: 0, fixRounds: 1, maxIterations: 3, roundsMode: 'up-to' })).toBe('finish');
    expect(decideReviewRoute({ blockingCount: 1, fixRounds: 1, maxIterations: 3, roundsMode: 'up-to' })).toBe('fix');
  });
});

describe('M2 contracts: FixResult & CodeResult', () => {
  it('requires skipped note, covers all finding ids, normalizes deletion proposals', () => {
    const missing = validateFixResult({ fixes: [] }, { requiredFindingIds: ['f-1'] });
    expect(missing.ok).toBe(false);
    expect(missing.errors.join(' ')).toContain('缺少 finding_id');
    const skippedNoNote = validateFixResult({
      fixes: [{ finding_id: 'f-1', status: 'skipped', note: ' ' }],
      deleted: ['old.ts'],
    });
    expect(skippedNoNote.ok).toBe(false);
    const ok = validateFixResult(
      {
        fixes: [{ finding_id: 'f-1', status: 'fixed', note: 'done' }],
        deleted: ['old.ts', { path: 'legacy/a.ts', reason: '不再使用', finding_id: 'f-1' }],
      },
      { requiredFindingIds: ['f-1'] },
    );
    expect(ok.ok).toBe(true);
    expect(ok.value?.deleted).toEqual([
      { path: 'old.ts', reason: '' },
      { path: 'legacy/a.ts', reason: '不再使用', findingId: 'f-1' },
    ]);
    const unknown = validateFixResult(
      { fixes: [{ finding_id: 'f-9', status: 'fixed', note: 'x' }] },
      { requiredFindingIds: ['f-1'] },
    );
    expect(unknown.ok).toBe(false);
  });

  it('checks disk claims and CodeResult against staged files', () => {
    expect(checkFixDiskClaims([{ finding_id: 'f-1', status: 'fixed', note: '' }], [])).toContain(
      '没有任何文件改动',
    );
    expect(checkFixDiskClaims([{ finding_id: 'f-1', status: 'fixed', note: '' }], ['a.ts'])).toBeUndefined();
    expect(checkFixDiskClaims([{ finding_id: 'f-1', status: 'skipped', note: 'x' }], [])).toBeUndefined();

    expect(validateCodeResult({ files: [] }).ok).toBe(false);
    expect(validateCodeResult({ files: [{ path: 'a.ts', summary: 'x' }] }).ok).toBe(true);
    expect(codeResultFromManifestFiles(['a.ts', 'b.ts'])).toEqual({
      files: [{ path: 'a.ts' }, { path: 'b.ts' }],
    });
  });
});

describe('M2 contracts: error classification & retry policy', () => {
  it('classifies errors and retries retryable/contract once by default', () => {
    const policy = resolveRetryPolicy({});
    expect(policy.maxAttempts).toBe(2);
    expect(policy.retryOn).toEqual(['retryable', 'contract']);
    expect(shouldRetryAttempt(policy, 'retryable', 1)).toBe(true);
    expect(shouldRetryAttempt(policy, 'contract', 1)).toBe(true);
    expect(shouldRetryAttempt(policy, 'retryable', 2)).toBe(false);
    expect(shouldRetryAttempt(policy, 'budget', 1)).toBe(false);
    expect(shouldRetryAttempt(policy, 'denied', 1)).toBe(false);
    expect(shouldRetryAttempt(policy, 'cancelled', 1)).toBe(false);
    expect(shouldRetryAttempt(policy, 'fatal', 1)).toBe(false);
    const explicit = resolveRetryPolicy({ retry: { maxAttempts: 3, retryOn: ['retryable'] } });
    expect(shouldRetryAttempt(explicit, 'contract', 1)).toBe(false);
    expect(shouldRetryAttempt(explicit, 'retryable', 2)).toBe(true);
    expect(shouldRetryAttempt(explicit, 'retryable', 3)).toBe(false);
  });

  it('normalizes unknown errors and preserves categories', () => {
    expect(classifyError(new ContractError('x'))).toBeInstanceOf(ContractError);
    expect(classifyError(new BudgetExhaustedError('x')).category).toBe('budget');
    expect(classifyError(new CancelledError()).category).toBe('cancelled');
    expect(classifyError(new DeniedError('d', 'no')).category).toBe('denied');
    expect(classifyError(new RetryableNodeError('r', 'again')).category).toBe('retryable');
    const transient = Object.assign(new Error('rate limited'), { status: 429 });
    const classified = classifyError(transient);
    expect(classified.category).toBe('retryable');
    expect(classified.retryable).toBe(true);
    const fatal = classifyError(new Error('boom'));
    expect(fatal.category).toBe('fatal');
    expect(fatal.retryable).toBe(false);
  });
});


describe('M2 contracts: residual hardening fixes', () => {
  it('extracts line-based json fences even when string values contain triple backticks', () => {
    const payload = {
      findings: [
        {
          severity: '建议',
          location: 'a.ts:1',
          issue: '样式',
          suggestion: '用 ```js\nconst a = 1;\n``` 包裹示例',
        },
      ],
      summary: '检查完毕',
    };
    const fenced = `说明\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n结束`;
    expect(extractJsonFence(fenced)).toEqual({ ok: true, value: payload });

    const unclosed = extractJsonFence('```json\n{"a":1}\n');
    expect(unclosed.ok).toBe(false);
    expect(unclosed.error).toContain('未闭合');

    const inlineOpening = extractJsonFence('前缀 ```json\n{"a":1}\n```');
    expect(inlineOpening.ok).toBe(false);
    const badClosing = extractJsonFence('```json\n{"a":1}\n``` trailing');
    expect(badClosing.ok).toBe(false);
    expect(badClosing.error).toContain('未闭合');
    expect(extractJsonFence('```json\n{"a":1}\n```   ').ok).toBe(true);
  });

  it('validates JSON schema numbers, enums and types strictly', () => {
    expect(validateJsonSchemaValue({ minimum: 0 }, Number.NaN).ok).toBe(false);
    expect(validateJsonSchemaValue({ maximum: 10 }, Number.POSITIVE_INFINITY).ok).toBe(false);
    expect(validateJsonSchemaValue({ minimum: -5 }, Number.NEGATIVE_INFINITY).ok).toBe(false);
    expect(validateJsonSchemaValue({ minimum: 0 }, 3).ok).toBe(true);

    expect(validateJsonSchemaValue({ enum: [{ a: 1, b: 2 }] }, { b: 2, a: 1 }).ok).toBe(true);
    expect(validateJsonSchemaValue({ enum: [null] }, Number.NaN).ok).toBe(false);
    expect(validateJsonSchemaValue({ enum: [Number.NaN] }, null).ok).toBe(false);
    expect(validateJsonSchemaValue({ enum: [1] }, Number.POSITIVE_INFINITY).ok).toBe(false);

    expect(validateJsonSchemaValue({ type: 'strng' }, 'x').ok).toBe(false);
    expect(validateJsonSchemaValue({ type: ['string', 'weird'] }, 'x').ok).toBe(false);
    expect(validateJsonSchemaValue({ type: 'string', pattern: '^a' }, 'abc').ok).toBe(false);
  });

  it('rejects unsupported JSON Schema keywords during Spec validation', () => {
    const base = {
      specVersion: 1,
      id: 'schema-test',
      name: 'schema',
      roles: [{ id: 'reviewer', prompt: '审查', tools: [], permissions: 'auto' }],
      state: { out: { reducer: { kind: 'replace' }, type: 'json', initial: null } },
      nodes: [
        {
          id: 'n',
          type: 'agent',
          role: 'reviewer',
          task: '输出',
          outputs: ['out'],
          contract: 'c',
        },
      ],
      edges: [],
      entry: 'n',
      limits: {},
      contracts: { c: { type: 'object', required: ['ok'] } },
    };
    expect(validateWorkflowSpec(base).valid).toBe(true);
    const unsupported: Array<[string, unknown]> = [
      ['pattern', '^a'],
      ['const', 1],
      ['anyOf', [{ type: 'string' }]],
      ['oneOf', [{ type: 'string' }]],
      ['allOf', [{ type: 'string' }]],
      ['format', 'email'],
      ['minProperties', 1],
      ['uniqueItems', true],
    ];
    for (const [keyword, value] of unsupported) {
      const spec = {
        ...base,
        contracts: { c: { type: 'object', [keyword]: value } },
      };
      const result = validateWorkflowSpec(spec);
      expect(result.valid, keyword).toBe(false);
      expect(result.errors.join(' '), keyword).toContain(`不支持的 JSON Schema 关键字 "${keyword}"`);
    }
  });

  it('classifies only explicit abort/cancel errors as cancelled and defaults retryable by category', () => {
    const networkAborted = Object.assign(new Error('socket hang up: request aborted'), {
      code: 'ECONNRESET',
    });
    expect(classifyError(networkAborted).category).toBe('fatal');
    const cancelledMessage = new Error('request cancelled by upstream');
    expect(classifyError(cancelledMessage).category).toBe('fatal');
    const transient = Object.assign(new Error('service temporarily aborted'), { status: 503 });
    expect(classifyError(transient).category).toBe('retryable');

    const abortError = Object.assign(new Error('stopped'), { name: 'AbortError' });
    expect(classifyError(abortError)).toBeInstanceOf(CancelledError);
    const abortCode = Object.assign(new Error('stopped'), { code: 'ABORT_ERR' });
    expect(classifyError(abortCode).category).toBe('cancelled');
    const cancelCode = Object.assign(new Error('stopped'), { code: 'cancelled' });
    expect(classifyError(cancelCode).category).toBe('cancelled');
    const flagged = Object.assign(new Error('stopped'), { cancelled: true });
    expect(classifyError(flagged).category).toBe('cancelled');

    const retryableCategory = Object.assign(new Error('again'), { category: 'retryable' });
    const classified = classifyError(retryableCategory);
    expect(classified.category).toBe('retryable');
    expect(classified.retryable).toBe(true);
    const explicitNonRetryable = Object.assign(new Error('again'), {
      category: 'retryable',
      retryable: false,
    });
    expect(classifyError(explicitNonRetryable).retryable).toBe(false);
  });

  it('validates fix summary, trims deletion paths and checks deletion finding ids', () => {
    expect(validateFixResult({ fixes: [], summary: '   ' }).ok).toBe(false);
    expect(validateFixResult({ fixes: [], summary: 123 }).ok).toBe(false);
    expect(validateFixResult({ fixes: [], summary: '完成' }).ok).toBe(true);

    expect(validateFixResult({ fixes: [], deleted: [{ path: '   ' }] }).ok).toBe(false);
    const trimmed = validateFixResult({
      fixes: [],
      deleted: [{ path: '  old.ts  ', reason: 'x' }, '  next.ts  '],
    });
    expect(trimmed.ok).toBe(true);
    expect(trimmed.value?.deleted.map((item) => item.path)).toEqual(['old.ts', 'next.ts']);

    const unknownDeletionId = validateFixResult(
      {
        fixes: [{ finding_id: 'f-1', status: 'fixed', note: 'done' }],
        deleted: [{ path: 'old.ts', finding_id: 'f-9' }],
      },
      { requiredFindingIds: ['f-1'], allowedFindingIds: ['f-1'] },
    );
    expect(unknownDeletionId.ok).toBe(false);
    expect(unknownDeletionId.errors.join(' ')).toContain('未知 finding_id "f-9"');
    expect(
      validateFixResult(
        {
          fixes: [{ finding_id: 'f-1', status: 'fixed', note: 'done' }],
          deleted: [{ path: 'old.ts', finding_id: 'f-1' }],
        },
        { requiredFindingIds: ['f-1'] },
      ).ok,
    ).toBe(true);
    expect(
      validateFixResult({
        fixes: [],
        deleted: [{ path: 'old.ts', finding_id: '   ' }],
      }).ok,
    ).toBe(false);
  });
});
