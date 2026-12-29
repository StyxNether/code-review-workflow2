import { z } from 'zod';

export const ToolKindSchema = z.enum(['read', 'search', 'mutate', 'execute', 'memory', 'plan']);
export type ToolKind = z.infer<typeof ToolKindSchema>;

export const FileChangeSchema = z.strictObject({
  path: z.string().min(1),
  kind: z.enum(['create', 'update', 'delete', 'move']),
  fromPath: z.string().min(1).optional(),
  diff: z.string().optional(),
  addedLines: z.number().int().nonnegative().optional(),
  removedLines: z.number().int().nonnegative().optional(),
  beforeHash: z.string().min(1).optional(),
  afterHash: z.string().min(1).optional(),
});
export type FileChange = z.infer<typeof FileChangeSchema>;

export const ToolMetadataSchema = z.looseObject({
  files: z.array(FileChangeSchema).optional(),
  exitCode: z.number().int().optional(),
  durationMs: z.number().nonnegative().optional(),
});
export type ToolMetadata = z.infer<typeof ToolMetadataSchema>;

export const ToolResultSchema = z.strictObject({
  ok: z.boolean(),
  content: z.string(),
  truncated: z.boolean().optional(),
  fullOutputPath: z.string().optional(),
  metadata: ToolMetadataSchema.optional(),
});
export type ToolResult = z.infer<typeof ToolResultSchema>;

/** Arguments for paginated `read_file`. */
export const ReadRangeSchema = z.strictObject({
  path: z.string().min(1),
  offset: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(2000).default(2000),
});
export type ReadRange = z.infer<typeof ReadRangeSchema>;

/** Pagination metadata returned alongside a read result. */
export const ReadFileInfoSchema = z.strictObject({
  totalLines: z.number().int().nonnegative(),
  startLine: z.number().int().min(1),
  endLine: z.number().int().nonnegative(),
  truncated: z.boolean(),
  nextOffset: z.number().int().min(1).optional(),
  encoding: z.string().optional(),
});
export type ReadFileInfo = z.infer<typeof ReadFileInfoSchema>;
