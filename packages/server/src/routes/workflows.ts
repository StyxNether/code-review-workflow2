import type { Context, Hono } from 'hono';
import {
  SpecPatchDecisionRequestSchema,
  SpecPatchProposeRequestSchema,
  WorkflowValidateRequestSchema,
  compileWorkflow,
  exportWorkflowMermaid,
  parseWorkflowDocument,
  validateWorkflowSpec,
  type SpecRevision,
  type SpecRevisionDto,
  type SpecPatchProposeResponseDto,
  type WorkflowCatalogSummaryDto,
  type WorkflowDetailResponseDto,
  type WorkflowListResponseDto,
  type WorkflowSpec,
  type WorkflowValidateResponseDto,
} from '@crw2/workflow';
import type { ServerContext } from '../context.js';
import { ApiError } from '../errors.js';
import { parseWith, readJsonBody, requireParam } from '../http.js';

/** Known templates for cross-workflow validation: shared registry (effective > raw > builtin). */
function knownTemplatesFor(ctx: ServerContext): Record<string, WorkflowSpec> {
  ctx.refreshWorkflows();
  return { ...ctx.getKnownTemplates() };
}

/**
 * Catalog metadata follows the latest approved revision (effective spec), not
 * the raw workflow file/builtin source, so list and detail stay consistent
 * after an approved Spec patch.
 */
export function workflowCatalogSummary(
  ctx: ServerContext,
  entry: ReturnType<ServerContext['listWorkflows']>[number],
): WorkflowCatalogSummaryDto {
  const latest = ctx.specPatches.latestApproved(entry.id);
  const revisions = ctx.specPatches.list(entry.id);
  const spec = latest?.spec ?? entry.spec;
  return {
    id: entry.id,
    name: spec.name,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    tags: spec.metadata?.tags ?? [],
    source: entry.source,
    specHash: latest?.specHash ?? entry.specHash,
    ...(latest !== undefined ? { latestRevisionId: latest.id } : {}),
    revisionCount: revisions.length,
    pendingPatches: revisions.filter((revision) => revision.status === 'proposed').length,
  };
}

function toRevisionDto(revision: SpecRevision, includeSpec = false): SpecRevisionDto {
  return {
    id: revision.id,
    workflowId: revision.workflowId,
    ...(revision.parentRevisionId !== undefined ? { parentRevisionId: revision.parentRevisionId } : {}),
    ...(includeSpec ? { spec: revision.spec } : {}),
    specHash: revision.specHash,
    ...(revision.patch !== undefined ? { patch: [...revision.patch] } : {}),
    ...(revision.diff !== undefined ? { diff: revision.diff } : {}),
    actor: revision.actor,
    rationale: revision.rationale,
    status: revision.status,
    createdAt: revision.createdAt,
    ...(revision.decidedAt !== undefined ? { decidedAt: revision.decidedAt } : {}),
    ...(revision.decidedBy !== undefined ? { decidedBy: revision.decidedBy } : {}),
    ...(revision.reason !== undefined ? { reason: revision.reason } : {}),
  };
}

/** Workflow catalog, Spec/mermaid view and Spec patch lifecycle routes. */
export function registerWorkflowRoutes(app: Hono, ctx: ServerContext): void {
  app.get('/api/workflows', (c: Context) => {
    const workflows: WorkflowCatalogSummaryDto[] = ctx
      .listWorkflows()
      .map((entry) => workflowCatalogSummary(ctx, entry));
    const errors = ctx.getWorkflowFileErrors();
    const response: WorkflowListResponseDto = { workflows, ...(errors.length > 0 ? { errors } : {}) };
    return c.json(response);
  });

  app.post('/api/workflows/validate', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(WorkflowValidateRequestSchema, raw, '工作流校验参数不正确');
    const knownTemplates = knownTemplatesFor(ctx);
    const errors: string[] = [];
    let parsed: unknown = body.spec;
    if (body.content !== undefined) {
      const trimmed = body.content.trimStart();
      const fileName = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'workflow.json' : 'workflow.yaml';
      try {
        parsed = parseWorkflowDocument(body.content, fileName);
      } catch (error) {
        errors.push(ctx.sanitize(error instanceof Error ? error.message : String(error)));
      }
    }
    let response: WorkflowValidateResponseDto = { valid: false, errors };
    if (errors.length === 0) {
      const validation = validateWorkflowSpec(parsed, { knownTemplates });
      if (!validation.valid) {
        response = { valid: false, errors: validation.errors.map((message) => ctx.sanitize(message)) };
      } else {
        try {
          const compiled = compileWorkflow(parsed, { knownTemplates });
          response = {
            valid: true,
            errors: [],
            specId: compiled.spec.id,
            specHash: compiled.specHash,
            mermaid: compiled.mermaid,
          };
        } catch (error) {
          response = {
            valid: false,
            errors: [ctx.sanitize(error instanceof Error ? error.message : String(error))],
          };
        }
      }
    }
    return c.json(response);
  });

  app.get('/api/workflows/:id', (c: Context) => {
    const workflowId = requireParam(c, 'id');
    const effective = ctx.getEffectiveWorkflowSpec(workflowId);
    if (effective === undefined) {
      throw new ApiError(404, 'not_found', `工作流不存在：${workflowId}`);
    }
    const revisions = ctx.specPatches.list(workflowId);
    const latest = ctx.specPatches.latestApproved(workflowId);
    const knownTemplates = knownTemplatesFor(ctx);
    const validation = validateWorkflowSpec(effective.spec, { knownTemplates });
    const response: WorkflowDetailResponseDto = {
      workflowId,
      name: effective.spec.name,
      ...(effective.spec.description !== undefined ? { description: effective.spec.description } : {}),
      source: effective.source,
      spec: effective.spec,
      specHash: effective.specHash,
      mermaid: exportWorkflowMermaid(effective.spec, effective.specHash),
      validation: { valid: validation.valid, errors: validation.errors },
      ...(latest !== undefined ? { latestApprovedRevisionId: latest.id } : {}),
      revisions: revisions.map((revision) => toRevisionDto(revision, false)),
    };
    return c.json(response);
  });

  app.get('/api/workflows/:id/revisions', (c: Context) => {
    const workflowId = requireParam(c, 'id');
    // Effective lookup rescans files, so hot-added/deleted custom workflows are
    // reflected instead of serving stale revisions or 404ing.
    if (ctx.getEffectiveWorkflowSpec(workflowId) === undefined) {
      throw new ApiError(404, 'not_found', `工作流不存在：${workflowId}`);
    }
    const revisions = ctx.specPatches.list(workflowId);
    return c.json({ workflowId, revisions: revisions.map((revision) => toRevisionDto(revision, false)) });
  });

  app.get('/api/workflows/:id/patches', (c: Context) => {
    const workflowId = requireParam(c, 'id');
    if (ctx.getEffectiveWorkflowSpec(workflowId) === undefined) {
      throw new ApiError(404, 'not_found', `工作流不存在：${workflowId}`);
    }
    const revisions = ctx.specPatches.list(workflowId);
    return c.json({ workflowId, patches: revisions.map((revision) => toRevisionDto(revision, false)) });
  });

  app.post('/api/workflows/:id/patches', async (c: Context) => {
    const workflowId = requireParam(c, 'id');
    const raw = await readJsonBody(c);
    const body = parseWith(SpecPatchProposeRequestSchema, raw, '补丁提案参数不正确');
    const effective = ctx.getEffectiveWorkflowSpec(workflowId);
    if (effective === undefined) {
      throw new ApiError(404, 'not_found', `工作流不存在：${workflowId}`);
    }
    const baseRevisionId = body.baseRevisionId ?? effective.revisionId;
    if (baseRevisionId === undefined) {
      throw new ApiError(409, 'conflict', '工作流没有可用的已批准基础修订');
    }
    const result = await ctx.specPatches.propose(
      {
        workflowId,
        baseRevisionId,
        patch: body.patch,
        rationale: body.rationale,
        actor: 'user',
      },
      { approvalPolicy: 'explicit', interactionMode: 'interactive', now: ctx.now },
    );
    const response: SpecPatchProposeResponseDto = {
      ok: result.ok,
      status: result.status,
      revisionId: result.revisionId,
      ...(result.revision !== undefined ? { revision: toRevisionDto(result.revision, true) } : {}),
      ...(result.diff !== undefined ? { diff: result.diff } : {}),
      ...(result.diffText !== undefined ? { diffText: result.diffText } : {}),
      ...(result.errors !== undefined ? { errors: [...result.errors] } : {}),
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    };
    return c.json(response, result.status === 'proposed' ? 201 : 200);
  });

  app.post('/api/workflows/:id/patches/:revisionId/approve', async (c: Context) => {
    const workflowId = requireParam(c, 'id');
    const revisionId = requireParam(c, 'revisionId');
    const raw = await readJsonBody(c, { allowEmpty: true });
    const body = parseWith(SpecPatchDecisionRequestSchema, raw, '补丁审批参数不正确');
    const existing = ctx.specPatches.get(revisionId);
    if (existing === undefined) {
      throw new ApiError(404, 'not_found', `Spec 修订不存在：${revisionId}`);
    }
    if (existing.workflowId !== workflowId) {
      throw new ApiError(404, 'not_found', `Spec 修订 ${revisionId} 不属于工作流 ${workflowId}`);
    }
    const result = ctx.specPatches.decide(
      revisionId,
      {
        decision: 'approve',
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
        actor: 'user',
      },
      { now: ctx.now },
    );
    ctx.resolveSpecPatchWaiter(
      revisionId,
      result.status === 'approved' ? 'approve' : 'deny',
      result.reason ?? body.reason,
      'user',
    );
    const response: SpecPatchProposeResponseDto = {
      ok: result.ok,
      status: result.status,
      revisionId: result.revisionId,
      ...(result.revision !== undefined ? { revision: toRevisionDto(result.revision, true) } : {}),
      ...(result.diff !== undefined ? { diff: result.diff } : {}),
      ...(result.diffText !== undefined ? { diffText: result.diffText } : {}),
      ...(result.errors !== undefined ? { errors: [...result.errors] } : {}),
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    };
    return c.json(response);
  });

  app.post('/api/workflows/:id/patches/:revisionId/reject', async (c: Context) => {
    const workflowId = requireParam(c, 'id');
    const revisionId = requireParam(c, 'revisionId');
    const raw = await readJsonBody(c, { allowEmpty: true });
    const body = parseWith(SpecPatchDecisionRequestSchema, raw, '补丁审批参数不正确');
    const existing = ctx.specPatches.get(revisionId);
    if (existing === undefined) {
      throw new ApiError(404, 'not_found', `Spec 修订不存在：${revisionId}`);
    }
    if (existing.workflowId !== workflowId) {
      throw new ApiError(404, 'not_found', `Spec 修订 ${revisionId} 不属于工作流 ${workflowId}`);
    }
    const result = ctx.specPatches.decide(
      revisionId,
      {
        decision: 'deny',
        reason: body.reason ?? 'rejected_by_user',
        actor: 'user',
      },
      { now: ctx.now },
    );
    ctx.resolveSpecPatchWaiter(revisionId, 'deny', result.reason ?? body.reason, 'user');
    const response: SpecPatchProposeResponseDto = {
      ok: result.ok,
      status: result.status,
      revisionId: result.revisionId,
      ...(result.revision !== undefined ? { revision: toRevisionDto(result.revision, true) } : {}),
      ...(result.diff !== undefined ? { diff: result.diff } : {}),
      ...(result.diffText !== undefined ? { diffText: result.diffText } : {}),
      ...(result.errors !== undefined ? { errors: [...result.errors] } : {}),
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    };
    return c.json(response);
  });
}
