import { z } from 'zod';
import { IsoDateTimeSchema } from './common.js';

export const PermissionModeSchema = z.enum(['ask', 'auto', 'full']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const RiskLevelSchema = z.enum(['low', 'medium', 'high', 'forbidden']);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const ApprovalStatusSchema = z.enum(['pending', 'approved', 'denied', 'expired', 'cancelled']);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalScopeSchema = z.enum(['once', 'session_pattern']);
export type ApprovalScope = z.infer<typeof ApprovalScopeSchema>;

export const ApprovalDecidedBySchema = z.enum(['user', 'timeout', 'cancel']);
export type ApprovalDecidedBy = z.infer<typeof ApprovalDecidedBySchema>;

export const ApprovalPreviewSchema = z.strictObject({
  kind: z.enum(['diff', 'files', 'json']),
  content: z.string(),
});
export type ApprovalPreview = z.infer<typeof ApprovalPreviewSchema>;

export const ApprovalRiskSchema = z.strictObject({
  level: z.enum(['low', 'medium', 'high']),
  reasons: z.array(z.string().min(1)).min(1),
});
export type ApprovalRisk = z.infer<typeof ApprovalRiskSchema>;

export const ApprovalDecisionSchema = z.strictObject({
  allow: z.boolean(),
  scope: ApprovalScopeSchema,
  reason: z.string().optional(),
  decidedBy: ApprovalDecidedBySchema,
});
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalSchema = z.strictObject({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  tool: z.string().min(1),
  args: z.unknown(),
  purpose: z.string().optional(),
  command: z.string().optional(),
  preview: ApprovalPreviewSchema.optional(),
  risk: ApprovalRiskSchema,
  status: ApprovalStatusSchema,
  decision: ApprovalDecisionSchema.optional(),
  createdAt: IsoDateTimeSchema,
  resolvedAt: IsoDateTimeSchema.optional(),
  timeoutMs: z.number().int().positive(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const PermissionEffectSchema = z.enum(['allow', 'ask', 'deny']);
export const PermissionRuleScopeSchema = z.enum(['once', 'session', 'workspace', 'global']);

export const PermissionRuleSchema = z
  .strictObject({
    tools: z.array(z.string().min(1)).min(1).optional(),
    commandPattern: z.string().min(1).optional(),
    pathGlob: z.string().min(1).optional(),
    /** Matches requests whose target lies outside the workspace root. */
    outsideWorkspace: z.boolean().optional(),
    /** Matches requests touching credential-class paths (`.env`, `*.pem`, ...). */
    credential: z.boolean().optional(),
    effect: PermissionEffectSchema,
    scope: PermissionRuleScopeSchema,
  })
  .refine(
    (rule) =>
      rule.tools !== undefined ||
      rule.commandPattern !== undefined ||
      rule.pathGlob !== undefined ||
      rule.outsideWorkspace === true ||
      rule.credential === true,
    {
      message:
        'permission rule requires at least one of tools, commandPattern, pathGlob, outsideWorkspace, credential',
    },
  );
export type PermissionRule = z.infer<typeof PermissionRuleSchema>;
