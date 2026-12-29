import { z } from 'zod';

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
  files: z.array(ReviewFileSchema),
  summary: z.string(),
});
export type ReviewResult = z.infer<typeof ReviewResultSchema>;
