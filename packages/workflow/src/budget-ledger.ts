import { randomBytes } from 'node:crypto';
import { BudgetExhaustedError, NodeExecutionError } from './contracts.js';
import type { SqliteConnectionOwner } from './sqlite.js';
import type { NodeBudget, NodeLimits, WorkflowLimits } from './spec.js';

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

// ---------------------------------------------------------------------------
// Shared budget ledger (atomic reserve + settle, Design §5.3)
// ---------------------------------------------------------------------------

export type BudgetKind = 'tokens' | 'tool_rounds' | 'node_executions';

export interface BudgetLimits {
  readonly maxTokens?: number;
  readonly maxToolRounds?: number;
  readonly maxNodeExecutions?: number;
}

export interface BudgetSnapshot {
  readonly maxTokens?: number;
  readonly maxToolRounds?: number;
  readonly maxNodeExecutions?: number;
  readonly reservedTokens: number;
  readonly spentTokens: number;
  readonly toolRounds: number;
  readonly nodeExecutions: number;
  readonly exhausted: boolean;
}

export interface BudgetReservation {
  readonly id: string;
  readonly kind: BudgetKind;
  readonly amount: number;
  readonly status: 'held' | 'settled' | 'released';
}

export interface BudgetPort {
  reserve(input: {
    readonly kind: BudgetKind;
    readonly amount: number;
    readonly idempotencyKey?: string;
  }): BudgetReservation;
  settle(reservationId: string, actual: number): void;
  release(reservationId: string): void;
  snapshot(): BudgetSnapshot;
  checkHeadroom(kind: BudgetKind, amount: number): void;
}

interface ReservationDbRow {
  id: string;
  run_id: string;
  scope_kind: string;
  scope_id: string;
  kind: BudgetKind;
  amount: number;
  status: 'held' | 'settled' | 'released';
  idempotency_key: string | null;
  created_at: string;
  settled_at: string | null;
}

const ROOT_SCOPE = { kind: 'run', id: 'root' } as const;

function normalizeLimit(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} 必须是非负整数，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * SQLite-backed atomic budget ledger shared across parallel branches,
 * subworkflows, plan child runs and memory/compaction calls. Reservations are
 * persisted before work starts; settlement records actual usage and refunds
 * the unused reservation; exhaustion raises non-retryable BudgetExhaustedError.
 */
export class SharedBudgetLedger implements BudgetPort {
  private readonly runId: string;
  private readonly limits: BudgetLimits;
  private exhaustedFlag = false;

  constructor(
    private readonly owner: SqliteConnectionOwner,
    runId: string,
    limits: BudgetLimits,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.runId = runId;
    this.limits = {
      ...(limits.maxTokens !== undefined
        ? { maxTokens: normalizeLimit(limits.maxTokens, 'maxTokens') }
        : {}),
      ...(limits.maxToolRounds !== undefined
        ? { maxToolRounds: normalizeLimit(limits.maxToolRounds, 'maxToolRounds') }
        : {}),
      ...(limits.maxNodeExecutions !== undefined
        ? { maxNodeExecutions: normalizeLimit(limits.maxNodeExecutions, 'maxNodeExecutions') }
        : {}),
    };
    this.ensureRow();
  }

  private ensureRow(): void {
    const now = this.now().toISOString();
    this.owner.transaction(() => {
      const row = this.owner
        .prepare(
          'SELECT * FROM budget_ledger WHERE run_id = ? AND scope_kind = ? AND scope_id = ?',
        )
        .get(this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id) as
        | {
            max_tokens: number | null;
            max_tool_rounds: number | null;
            max_node_executions: number | null;
          }
        | undefined;
      if (row === undefined) {
        this.owner
          .prepare(
            `INSERT INTO budget_ledger
              (run_id, scope_kind, scope_id, max_tokens, max_tool_rounds, max_node_executions, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            this.runId,
            ROOT_SCOPE.kind,
            ROOT_SCOPE.id,
            this.limits.maxTokens ?? null,
            this.limits.maxToolRounds ?? null,
            this.limits.maxNodeExecutions ?? null,
            now,
          );
      } else {
        const tightened = {
          max_tokens: minLimit(row.max_tokens, this.limits.maxTokens),
          max_tool_rounds: minLimit(row.max_tool_rounds, this.limits.maxToolRounds),
          max_node_executions: minLimit(
            row.max_node_executions,
            this.limits.maxNodeExecutions,
          ),
        };
        this.owner
          .prepare(
            `UPDATE budget_ledger SET max_tokens = ?, max_tool_rounds = ?, max_node_executions = ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(
            tightened.max_tokens,
            tightened.max_tool_rounds,
            tightened.max_node_executions,
            now,
            this.runId,
            ROOT_SCOPE.kind,
            ROOT_SCOPE.id,
          );
      }
    });
  }

  private ledgerRow(): {
    max_tokens: number | null;
    max_tool_rounds: number | null;
    max_node_executions: number | null;
    reserved_tokens: number;
    spent_tokens: number;
    tool_rounds: number;
    node_executions: number;
  } {
    return this.owner
      .prepare(
        `SELECT max_tokens, max_tool_rounds, max_node_executions, reserved_tokens, spent_tokens, tool_rounds, node_executions
         FROM budget_ledger WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
      )
      .get(this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id) as {
      max_tokens: number | null;
      max_tool_rounds: number | null;
      max_node_executions: number | null;
      reserved_tokens: number;
      spent_tokens: number;
      tool_rounds: number;
      node_executions: number;
    };
  }

  private heldFor(kind: BudgetKind): number {
    const row = this.owner
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM budget_reservations
         WHERE run_id = ? AND scope_kind = ? AND scope_id = ? AND kind = ? AND status = 'held'`,
      )
      .get(this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id, kind) as { total: number };
    return row.total;
  }

  snapshot(): BudgetSnapshot {
    const row = this.ledgerRow();
    const reservedTokens =
      row.reserved_tokens > 0 ? row.reserved_tokens : this.heldFor('tokens');
    const toolHeld = this.heldFor('tool_rounds');
    const nodeHeld = this.heldFor('node_executions');
    const persistedExhausted =
      (row.max_tokens !== null && row.spent_tokens + reservedTokens > row.max_tokens) ||
      (row.max_tool_rounds !== null && row.tool_rounds + toolHeld > row.max_tool_rounds) ||
      (row.max_node_executions !== null && row.node_executions + nodeHeld > row.max_node_executions);
    return {
      ...(row.max_tokens !== null ? { maxTokens: row.max_tokens } : {}),
      ...(row.max_tool_rounds !== null ? { maxToolRounds: row.max_tool_rounds } : {}),
      ...(row.max_node_executions !== null ? { maxNodeExecutions: row.max_node_executions } : {}),
      reservedTokens,
      spentTokens: row.spent_tokens,
      toolRounds: row.tool_rounds,
      nodeExecutions: row.node_executions,
      exhausted: this.exhaustedFlag || persistedExhausted,
    };
  }

  private exceededMessageForRow(row: {
    max_tokens: number | null;
    max_tool_rounds: number | null;
    max_node_executions: number | null;
    spent_tokens: number;
    tool_rounds: number;
    node_executions: number;
  }): string | undefined {
    if (row.max_tokens !== null && row.spent_tokens > row.max_tokens) {
      return `token 预算实际消耗 ${row.spent_tokens} 超过上限 ${row.max_tokens}`;
    }
    if (row.max_tool_rounds !== null && row.tool_rounds > row.max_tool_rounds) {
      return `工具轮次实际消耗 ${row.tool_rounds} 超过上限 ${row.max_tool_rounds}`;
    }
    if (row.max_node_executions !== null && row.node_executions > row.max_node_executions) {
      return `节点执行实际消耗 ${row.node_executions} 超过上限 ${row.max_node_executions}`;
    }
    return undefined;
  }

  checkHeadroom(kind: BudgetKind, amount: number): void {
    this.assertWithinLimits(kind, amount);
  }

  private assertWithinLimits(kind: BudgetKind, amount: number): void {
    const row = this.ledgerRow();
    const held = this.heldFor(kind);
    if (kind === 'tokens' && row.max_tokens !== null) {
      if (row.spent_tokens + held + amount > row.max_tokens) {
        this.exhaustedFlag = true;
        throw new BudgetExhaustedError(
          `token 预算耗尽：已用 ${row.spent_tokens} + 已预占 ${held} + 本次 ${amount} 超过上限 ${row.max_tokens}`,
          { kind, limit: row.max_tokens, spent: row.spent_tokens, held, requested: amount },
        );
      }
    } else if (kind === 'tool_rounds' && row.max_tool_rounds !== null) {
      if (row.tool_rounds + held + amount > row.max_tool_rounds) {
        this.exhaustedFlag = true;
        throw new BudgetExhaustedError(
          `工具轮次预算耗尽：已用 ${row.tool_rounds} + 已预占 ${held} + 本次 ${amount} 超过上限 ${row.max_tool_rounds}`,
          { kind, limit: row.max_tool_rounds, spent: row.tool_rounds, held, requested: amount },
        );
      }
    } else if (kind === 'node_executions' && row.max_node_executions !== null) {
      if (row.node_executions + held + amount > row.max_node_executions) {
        this.exhaustedFlag = true;
        throw new BudgetExhaustedError(
          `节点执行预算耗尽：已用 ${row.node_executions} + 已预占 ${held} + 本次 ${amount} 超过上限 ${row.max_node_executions}`,
          { kind, limit: row.max_node_executions, spent: row.node_executions, held, requested: amount },
        );
      }
    }
  }

  reserve(input: {
    readonly kind: BudgetKind;
    readonly amount: number;
    readonly idempotencyKey?: string;
  }): BudgetReservation {
    if (!Number.isInteger(input.amount) || input.amount < 0) {
      throw new Error(`预算预占金额必须是非负整数，收到 ${JSON.stringify(input.amount)}`);
    }
    const now = this.now().toISOString();
    return this.owner.transaction(() => {
      if (input.idempotencyKey !== undefined) {
        const existing = this.owner
          .prepare(
            'SELECT * FROM budget_reservations WHERE run_id = ? AND idempotency_key = ?',
          )
          .get(this.runId, input.idempotencyKey) as ReservationDbRow | undefined;
        if (existing !== undefined) {
          if (existing.kind !== input.kind || existing.amount !== input.amount) {
            throw new NodeExecutionError(
              'fatal',
              'budget_reservation_conflict',
              `预算预占幂等键 "${input.idempotencyKey}" 冲突：已有 ${existing.kind}/${existing.amount}，本次 ${input.kind}/${input.amount}`,
            );
          }
          return { id: existing.id, kind: existing.kind, amount: existing.amount, status: existing.status };
        }
      }
      this.assertWithinLimits(input.kind, input.amount);
      const reservationId = id('br');
      this.owner
        .prepare(
          `INSERT INTO budget_reservations
            (id, run_id, scope_kind, scope_id, kind, amount, status, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'held', ?, ?)`,
        )
        .run(
          reservationId,
          this.runId,
          ROOT_SCOPE.kind,
          ROOT_SCOPE.id,
          input.kind,
          input.amount,
          input.idempotencyKey ?? null,
          now,
        );
      if (input.kind === 'tokens') {
        this.owner
          .prepare(
            `UPDATE budget_ledger SET reserved_tokens = reserved_tokens + ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(input.amount, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
      }
      return { id: reservationId, kind: input.kind, amount: input.amount, status: 'held' };
    });
  }

  private getReservation(reservationId: string): ReservationDbRow {
    const row = this.owner
      .prepare('SELECT * FROM budget_reservations WHERE id = ? AND run_id = ?')
      .get(reservationId, this.runId) as ReservationDbRow | undefined;
    if (row === undefined) throw new Error(`预算预占不存在：${reservationId}`);
    return row;
  }

  settle(reservationId: string, actual: number): void {
    if (!Number.isInteger(actual) || actual < 0) {
      throw new Error(`预算结算金额必须是非负整数，收到 ${JSON.stringify(actual)}`);
    }
    const now = this.now().toISOString();
    let exceededMessage: string | undefined;
    this.owner.transaction(() => {
      const reservation = this.getReservation(reservationId);
      if (reservation.status === 'released') return;
      if (reservation.status === 'settled') {
        // Replay of an already settled reservation: re-derive over-limit from
        // the persisted ledger instead of swallowing BudgetExhaustedError.
        const message = this.exceededMessageForRow(this.ledgerRow());
        if (message !== undefined) {
          this.exhaustedFlag = true;
          exceededMessage = message;
        }
        return;
      }
      this.owner
        .prepare(
          `UPDATE budget_reservations SET status = 'settled', amount = ?, settled_at = ? WHERE id = ?`,
        )
        .run(actual, now, reservationId);
      if (reservation.kind === 'tokens') {
        this.owner
          .prepare(
            `UPDATE budget_ledger
             SET reserved_tokens = MAX(0, reserved_tokens - ?), spent_tokens = spent_tokens + ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(reservation.amount, actual, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
      } else if (reservation.kind === 'tool_rounds') {
        this.owner
          .prepare(
            `UPDATE budget_ledger SET tool_rounds = tool_rounds + ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(actual, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
      } else {
        this.owner
          .prepare(
            `UPDATE budget_ledger SET node_executions = node_executions + ?, updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(actual, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
      }
      const message = this.exceededMessageForRow(this.ledgerRow());
      if (message !== undefined) {
        this.exhaustedFlag = true;
        exceededMessage = message;
      }
    });
    if (exceededMessage !== undefined) {
      throw new BudgetExhaustedError(exceededMessage);
    }
  }

  release(reservationId: string): void {
    const now = this.now().toISOString();
    this.owner.transaction(() => {
      const reservation = this.getReservation(reservationId);
      if (reservation.status !== 'held') return;
      this.owner
        .prepare(`UPDATE budget_reservations SET status = 'released', settled_at = ? WHERE id = ?`)
        .run(now, reservationId);
      if (reservation.kind === 'tokens') {
        this.owner
          .prepare(
            `UPDATE budget_ledger SET reserved_tokens = MAX(0, reserved_tokens - ?), updated_at = ?
             WHERE run_id = ? AND scope_kind = ? AND scope_id = ?`,
          )
          .run(reservation.amount, now, this.runId, ROOT_SCOPE.kind, ROOT_SCOPE.id);
      }
    });
  }
}

function minLimit(current: number | null, next: number | undefined): number | null {
  if (next === undefined) return current;
  if (current === null) return next;
  return Math.min(current, next);
}

/**
 * Derives a stricter budget view (e.g. subworkflow or plan child run) that
 * reserves through the shared parent ledger while also enforcing local caps.
 */
export class CappedBudget implements BudgetPort {
  private readonly localReserved: Record<BudgetKind, number> = {
    tokens: 0,
    tool_rounds: 0,
    node_executions: 0,
  };
  private readonly localSpent: Record<BudgetKind, number> = {
    tokens: 0,
    tool_rounds: 0,
    node_executions: 0,
  };
  private readonly records = new Map<
    string,
    { kind: BudgetKind; amount: number; status: 'held' | 'settled' | 'released' }
  >();
  private readonly idempotencyMap = new Map<string, string>();
  private readonly restoredIdempotencyKeys = new Set<string>();
  private localExhausted = false;
  private readonly caps: BudgetLimits;

  constructor(
    private readonly parent: BudgetPort,
    caps: BudgetLimits,
  ) {
    this.caps = {
      ...(caps.maxTokens !== undefined
        ? { maxTokens: normalizeLimit(caps.maxTokens, 'maxTokens') }
        : {}),
      ...(caps.maxToolRounds !== undefined
        ? { maxToolRounds: normalizeLimit(caps.maxToolRounds, 'maxToolRounds') }
        : {}),
      ...(caps.maxNodeExecutions !== undefined
        ? { maxNodeExecutions: normalizeLimit(caps.maxNodeExecutions, 'maxNodeExecutions') }
        : {}),
    };
  }

  private capFor(kind: BudgetKind): number | undefined {
    return kind === 'tokens'
      ? this.caps.maxTokens
      : kind === 'tool_rounds'
        ? this.caps.maxToolRounds
        : this.caps.maxNodeExecutions;
  }

  /**
   * Seeds already-settled child consumption (e.g. crash recovery from
   * persisted work logs) so rebuilt local caps keep counting prior work.
   */
  restoreConsumed(consumed: {
    readonly tokens?: number;
    readonly toolRounds?: number;
    readonly nodeExecutions?: number;
    /** Idempotency keys already included in the restored aggregates. */
    readonly idempotencyKeys?: readonly string[];
  }): void {
    if (consumed.tokens !== undefined) {
      this.localSpent.tokens = Math.max(this.localSpent.tokens, consumed.tokens);
    }
    if (consumed.toolRounds !== undefined) {
      this.localSpent.tool_rounds = Math.max(this.localSpent.tool_rounds, consumed.toolRounds);
    }
    if (consumed.nodeExecutions !== undefined) {
      this.localSpent.node_executions = Math.max(
        this.localSpent.node_executions,
        consumed.nodeExecutions,
      );
    }
    for (const key of consumed.idempotencyKeys ?? []) this.restoredIdempotencyKeys.add(key);
    for (const kind of ['tokens', 'tool_rounds', 'node_executions'] as const) {
      const cap = this.capFor(kind);
      if (cap !== undefined && this.localSpent[kind] > cap) this.localExhausted = true;
    }
  }

  snapshot(): BudgetSnapshot {
    const parent = this.parent.snapshot();
    return {
      ...(this.caps.maxTokens !== undefined ? { maxTokens: this.caps.maxTokens } : {}),
      ...(this.caps.maxToolRounds !== undefined ? { maxToolRounds: this.caps.maxToolRounds } : {}),
      ...(this.caps.maxNodeExecutions !== undefined
        ? { maxNodeExecutions: this.caps.maxNodeExecutions }
        : {}),
      reservedTokens: this.localReserved.tokens,
      spentTokens: this.localSpent.tokens,
      toolRounds: this.localSpent.tool_rounds,
      nodeExecutions: this.localSpent.node_executions,
      exhausted: parent.exhausted || this.localExhausted,
    };
  }

  private assertLocal(kind: BudgetKind, amount: number): void {
    const cap = this.capFor(kind);
    if (cap === undefined) return;
    if (this.localSpent[kind] + this.localReserved[kind] + amount > cap) {
      this.localExhausted = true;
      throw new BudgetExhaustedError(
        `子作用域 ${kind} 预算耗尽：已用 ${this.localSpent[kind]} + 已预占 ${this.localReserved[kind]} + 本次 ${amount} 超过上限 ${cap}`,
      );
    }
  }

  reserve(input: {
    readonly kind: BudgetKind;
    readonly amount: number;
    readonly idempotencyKey?: string;
  }): BudgetReservation {
    if (input.idempotencyKey !== undefined) {
      const existingId = this.idempotencyMap.get(input.idempotencyKey);
      if (existingId !== undefined) {
        const existing = this.records.get(existingId);
        if (existing !== undefined) {
          if (existing.kind !== input.kind || existing.amount !== input.amount) {
            throw new NodeExecutionError(
              'fatal',
              'budget_reservation_conflict',
              `子作用域预算预占幂等键 "${input.idempotencyKey}" 冲突：已有 ${existing.kind}/${existing.amount}，本次 ${input.kind}/${input.amount}`,
            );
          }
          return {
            id: existingId,
            kind: existing.kind,
            amount: existing.amount,
            status: existing.status,
          };
        }
      }
    }
    this.assertLocal(input.kind, input.amount);
    const inner = this.parent.reserve(input);
    const reservationId = `cap_${inner.id}`;
    if (inner.status === 'held') {
      this.localReserved[input.kind] += input.amount;
      this.records.set(reservationId, { kind: input.kind, amount: input.amount, status: 'held' });
    } else {
      if (inner.status === 'settled') {
        const restoredKey =
          input.idempotencyKey !== undefined &&
          this.restoredIdempotencyKeys.has(input.idempotencyKey);
        if (restoredKey) {
          // This settled reservation was already included in the restored
          // aggregates; replaying its idempotency key must not charge it twice.
          this.restoredIdempotencyKeys.delete(input.idempotencyKey!);
        } else {
          this.localSpent[input.kind] += inner.amount;
        }
      }
      this.records.set(reservationId, { kind: input.kind, amount: inner.amount, status: inner.status });
    }
    if (input.idempotencyKey !== undefined) {
      this.idempotencyMap.set(input.idempotencyKey, reservationId);
    }
    return {
      id: reservationId,
      kind: input.kind,
      amount: inner.status === 'held' ? input.amount : inner.amount,
      status: inner.status,
    };
  }

  private throwIfLocalExceeded(kind: BudgetKind): void {
    const cap = this.capFor(kind);
    if (cap !== undefined && this.localSpent[kind] > cap) {
      this.localExhausted = true;
      throw new BudgetExhaustedError(
        `子作用域 ${kind} 实际消耗 ${this.localSpent[kind]} 超过上限 ${cap}`,
      );
    }
  }

  settle(reservationId: string, actual: number): void {
    if (!Number.isInteger(actual) || actual < 0) {
      throw new Error(`预算结算金额必须是非负整数，收到 ${JSON.stringify(actual)}`);
    }
    const local = this.records.get(reservationId);
    if (local === undefined) throw new Error(`子作用域预算预占不存在：${reservationId}`);
    const innerId = reservationId.slice('cap_'.length);
    if (local.status === 'released') return;
    if (local.status === 'settled') {
      // Replay: delegate to parent (which rethrows over-limit) and re-check
      // the local cap using the persisted local spend.
      this.parent.settle(innerId, actual);
      this.throwIfLocalExceeded(local.kind);
      return;
    }
    // Parent first: if it fails, local state stays retryable (no leak).
    this.parent.settle(innerId, actual);
    this.localReserved[local.kind] = Math.max(0, this.localReserved[local.kind] - local.amount);
    this.localSpent[local.kind] += actual;
    local.status = 'settled';
    this.throwIfLocalExceeded(local.kind);
  }

  release(reservationId: string): void {
    const local = this.records.get(reservationId);
    if (local === undefined || local.status !== 'held') return;
    // Parent first: a parent failure leaves the local reservation held so it
    // can be retried instead of leaking a released local state.
    this.parent.release(reservationId.slice('cap_'.length));
    this.localReserved[local.kind] = Math.max(0, this.localReserved[local.kind] - local.amount);
    local.status = 'released';
  }

  checkHeadroom(kind: BudgetKind, amount: number): void {
    this.assertLocal(kind, amount);
    this.parent.checkHeadroom(kind, amount);
  }
}

/**
 * Limit priority (Design §5.3): effective = min(explicit node, role, spec,
 * config default) for each dimension; missing upper levels inherit downward.
 */
export function resolveEffectiveLimits(input: {
  readonly node?: NodeLimits & NodeBudget;
  /** Unflattened node.limits/node.budget so neither spread can shadow the other. */
  readonly nodeLimits?: NodeLimits;
  readonly nodeBudget?: NodeBudget;
  readonly role?: { readonly maxToolRounds?: number; readonly maxTotalTokens?: number };
  readonly spec?: WorkflowLimits;
  readonly defaults?: BudgetLimits;
}): {
  readonly maxToolRounds?: number;
  readonly maxTotalTokens?: number;
  readonly timeoutMs?: number;
  readonly maxNodeExecutions?: number;
} {
  const values = (
    dimension: 'maxToolRounds' | 'maxTotalTokens' | 'timeoutMs' | 'maxNodeExecutions',
  ): number | undefined => {
    const nodeBudget = input.nodeBudget;
    const nodeLimits = input.nodeLimits;
    const raw: Array<number | undefined> = [
      input.node?.[dimension],
      dimension === 'maxTotalTokens' ? input.node?.maxTokens : undefined,
      dimension === 'maxTotalTokens'
        ? nodeLimits?.maxTotalTokens
        : dimension === 'maxToolRounds'
          ? nodeLimits?.maxToolRounds
          : dimension === 'timeoutMs'
            ? nodeLimits?.timeoutMs
            : undefined,
      dimension === 'maxTotalTokens'
        ? nodeBudget?.maxTokens
        : dimension === 'maxToolRounds'
          ? nodeBudget?.maxToolRounds
          : dimension === 'maxNodeExecutions'
            ? nodeBudget?.maxNodeExecutions
            : dimension === 'timeoutMs'
              ? nodeBudget?.timeoutMs
              : undefined,
      dimension === 'maxToolRounds' || dimension === 'maxTotalTokens'
        ? input.role?.[dimension]
        : undefined,
      dimension === 'maxToolRounds'
        ? input.spec?.maxToolRounds
        : dimension === 'maxTotalTokens'
          ? input.spec?.maxTotalTokens
          : dimension === 'timeoutMs'
            ? input.spec?.timeoutMs
            : input.spec?.maxNodeExecutions,
      dimension === 'maxNodeExecutions'
        ? input.defaults?.maxNodeExecutions
        : dimension === 'maxToolRounds'
          ? input.defaults?.maxToolRounds
          : dimension === 'maxTotalTokens'
            ? input.defaults?.maxTokens
            : undefined,
    ];
    const candidates: number[] = [];
    for (const value of raw) {
      if (typeof value === 'number' && Number.isFinite(value)) candidates.push(value);
    }
    if (candidates.length === 0) return undefined;
    return Math.min(...candidates);
  };
  const maxToolRounds = values('maxToolRounds');
  const maxTotalTokens = values('maxTotalTokens');
  const timeoutMs = values('timeoutMs');
  const maxNodeExecutions = values('maxNodeExecutions');
  return {
    ...(maxToolRounds !== undefined ? { maxToolRounds } : {}),
    ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxNodeExecutions !== undefined ? { maxNodeExecutions } : {}),
  };
}
