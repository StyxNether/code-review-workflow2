import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import type { SqliteConnectionOwner } from './sqlite.js';

/**
 * Opaque handle for the LangGraph checkpoint saver so LangGraph types stay
 * inside the workflow package (Design §3.1). The engine passes this handle to
 * the compiler; SqliteSaver stores checkpoints in the same single-owner SQLite
 * connection as every other table.
 */
export interface WorkflowCheckpointer {
  readonly kind: 'sqlite-saver';
  readonly saver: unknown;
}

/**
 * Creates the LangGraph `SqliteSaver` bound to the single-connection owner.
 * `setup()` is invoked eagerly so checkpoint tables exist before the first
 * interrupt/resume call.
 */
export function createSqliteCheckpointer(owner: SqliteConnectionOwner): WorkflowCheckpointer {
  const saver = new SqliteSaver(owner.raw);
  // SqliteSaver.setup() is declared protected but is the documented lazy
  // schema initializer; invoking it through the instance avoids creating a
  // second connection.
  (saver as unknown as { setup(): void }).setup();
  return { kind: 'sqlite-saver', saver };
}

/** Returns the underlying LangGraph saver for the compiler (workflow-internal). */
export function unwrapCheckpointerSaver(checkpointer: WorkflowCheckpointer): unknown {
  return checkpointer.saver;
}
