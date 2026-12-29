import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import type { StorageDatabase } from './database.js';
import { workspacesTable } from './schema.js';

export interface WorkspaceRecord {
  id: string;
  path: string;
  pathReal: string;
  name: string;
  createdAt: string;
}

export interface CreateWorkspaceInput {
  path: string;
  pathReal: string;
  name?: string;
}

/** Storage port for registered workspaces. */
export interface WorkspaceStore {
  create(input: CreateWorkspaceInput): WorkspaceRecord;
  get(id: string): WorkspaceRecord | undefined;
  findByPathReal(pathReal: string): WorkspaceRecord | undefined;
  list(): WorkspaceRecord[];
  remove(id: string): boolean;
}

function rowToRecord(row: typeof workspacesTable.$inferSelect): WorkspaceRecord {
  return {
    id: row.id,
    path: row.path,
    pathReal: row.pathReal,
    name: row.name,
    createdAt: row.createdAt,
  };
}

/** SQLite-backed workspace registry. */
export function createWorkspaceStore(database: StorageDatabase): WorkspaceStore {
  const { orm, sqlite } = database;
  return {
    create(input) {
      const existing = orm
        .select()
        .from(workspacesTable)
        .where(eq(workspacesTable.pathReal, input.pathReal))
        .get();
      if (existing !== undefined) {
        return rowToRecord(existing);
      }
      const record: WorkspaceRecord = {
        id: randomUUID(),
        path: input.path,
        pathReal: input.pathReal,
        name: input.name?.trim() || path.basename(input.path) || input.path,
        createdAt: database.now(),
      };
      orm.insert(workspacesTable).values(record).run();
      return record;
    },
    get(id) {
      const row = orm.select().from(workspacesTable).where(eq(workspacesTable.id, id)).get();
      return row === undefined ? undefined : rowToRecord(row);
    },
    findByPathReal(pathReal) {
      const row = orm
        .select()
        .from(workspacesTable)
        .where(eq(workspacesTable.pathReal, pathReal))
        .get();
      return row === undefined ? undefined : rowToRecord(row);
    },
    list() {
      return orm.select().from(workspacesTable).orderBy(asc(workspacesTable.createdAt)).all().map(rowToRecord);
    },
    remove(id) {
      const result = sqlite.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
      return result.changes > 0;
    },
  };
}
