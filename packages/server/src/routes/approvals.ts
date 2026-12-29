import type { Context, Hono } from 'hono';
import {
  ApprovalDecisionBodySchema,
  type ApprovalDecisionResponse,
  type ApprovalsListResponseDto,
} from '@crw2/workflow';
import type { ServerContext } from '../context.js';
import { parseWith, readJsonBody, requireParam } from '../http.js';

/** Approval inbox and idempotent decision routes (Design §12/§10.4). */
export function registerApprovalRoutes(app: Hono, ctx: ServerContext): void {
  app.get('/api/approvals', (c: Context) => {
    const status = c.req.query('status');
    const runId = c.req.query('runId');
    const approvals = ctx.listApprovals({
      ...(status !== undefined && status !== '' ? { status } : {}),
      ...(runId !== undefined && runId !== '' ? { runId } : {}),
    });
    const response: ApprovalsListResponseDto = { approvals };
    return c.json(response);
  });

  app.post('/api/approvals/:id/decision', async (c: Context) => {
    const approvalId = requireParam(c, 'id');
    const raw = await readJsonBody(c);
    const body = parseWith(ApprovalDecisionBodySchema, raw, '审批决定参数不正确');
    const outcome = ctx.decideApproval(approvalId, {
      decision: body.decision,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });
    const response: ApprovalDecisionResponse = {
      approvalId: outcome.approvalId,
      decision: outcome.decision,
      status: outcome.status,
      consumed: outcome.consumed,
      ...(outcome.decidedAt !== undefined ? { decidedAt: outcome.decidedAt } : {}),
    };
    return c.json(response);
  });
}
