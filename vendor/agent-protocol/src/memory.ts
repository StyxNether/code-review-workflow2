import { z } from 'zod';
import { IsoDateTimeSchema } from './common.js';

export const MemoryScopeSchema = z.enum(['project', 'user']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryKindSchema = z.enum(['semantic', 'episodic', 'procedural']);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const MemoryStatusSchema = z.enum(['active', 'superseded', 'expired']);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const MemoryEntrySchema = z
  .strictObject({
    id: z.string().min(1),
    scope: MemoryScopeSchema,
    projectId: z.string().min(1).optional(),
    kind: MemoryKindSchema,
    key: z.string().min(1),
    content: z.string().min(1).max(1000),
    evidence: z.array(z.string().min(1)).optional(),
    status: MemoryStatusSchema,
    supersedes: z.string().min(1).optional(),
    validFrom: IsoDateTimeSchema.optional(),
    validUntil: IsoDateTimeSchema.optional(),
    importance: z.number().min(0).max(1),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    lastUsedAt: IsoDateTimeSchema.optional(),
    accessCount: z.number().int().nonnegative(),
  })
  .superRefine((entry, ctx) => {
    if (entry.scope === 'project' && entry.projectId === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'projectId is required when scope is "project"',
        path: ['projectId'],
      });
    }
  });
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;
