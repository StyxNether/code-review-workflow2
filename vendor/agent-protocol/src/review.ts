import { z } from 'zod';
import { IsoDateTimeSchema } from './common.js';

export const ReviewSeveritySchema = z.enum(['严重', '一般', '建议']);
export type ReviewSeverity = z.infer<typeof ReviewSeveritySchema>;

export const ReviewFindingSchema = z.strictObject({
  severity: ReviewSeveritySchema,
  location: z.string().min(1),
  issue: z.string().min(1),
  suggestion: z.string(),
  uncertain: z.boolean().default(false),
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const ReviewFileSchema = z.strictObject({
  file: z.string().min(1),
  findings: z.array(ReviewFindingSchema),
  summary: z.string(),
});
export type ReviewFile = z.infer<typeof ReviewFileSchema>;

export const ReviewResultSchema = z.strictObject({
  /** At least one reviewed file so an empty object never passes as a valid review. */
  files: z.array(ReviewFileSchema).min(1, 'ReviewResult.files 至少需要 1 项'),
  /** Non-empty overall summary (whitespace-only is rejected like an empty string). */
  summary: z
    .string()
    .min(1, 'ReviewResult.summary 不能为空')
    .refine((value) => value.trim().length > 0, {
      message: 'ReviewResult.summary 不能仅包含空白字符',
    }),
});
export type ReviewResult = z.infer<typeof ReviewResultSchema>;

/** Review execution modes supported by the ReviewRunner (Design §10.3). */
export const ReviewKindSchema = z.enum(['inline', 'stdin', 'project', 'per-file']);
export type ReviewKind = z.infer<typeof ReviewKindSchema>;

export const ReviewTargetSchema = z.strictObject({
  kind: ReviewKindSchema,
  root: z.string().min(1),
  /** POSIX relative paths to the reviewed files; `<stdin>` for stdin input. */
  files: z.array(z.string().min(1)),
  /** True when the project scan hit the file/size gate. */
  truncated: z.boolean().optional(),
});
export type ReviewTarget = z.infer<typeof ReviewTargetSchema>;

/** Persisted row shape of `reviews` (Design §11.1 / §10.3). */
export const ReviewRecordSchema = z.strictObject({
  id: z.string().min(1),
  runId: z.string().min(1),
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  kind: ReviewKindSchema,
  target: ReviewTargetSchema,
  result: ReviewResultSchema,
  reportPath: z.string().min(1).optional(),
  createdAt: IsoDateTimeSchema,
});
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>;
