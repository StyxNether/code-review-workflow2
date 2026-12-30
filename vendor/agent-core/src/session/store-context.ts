import { eq } from 'drizzle-orm';
import type { StorageDatabase } from '../storage/database.js';
import { StorageError } from '../storage/errors.js';
import { sessionsTable } from '../storage/schema.js';
import { rowToSession } from './store-rows.js';
import type { SessionStore } from './store.js';
import type { SessionRecord } from './types.js';

/** Shared handles and lookups passed to each session-store slice factory. */
export interface SessionStoreContext {
  readonly database: StorageDatabase;
  readonly orm: StorageDatabase['orm'];
  readonly sqlite: StorageDatabase['sqlite'];
  selectSession(id: string): SessionRecord | undefined;
  requireSessionExists(sessionId: string): void;
  getStore(): SessionStore;
}

export function createSessionStoreContext(
  database: StorageDatabase,
  getStore: () => SessionStore,
): SessionStoreContext {
  const { orm, sqlite } = database;

  function selectSession(id: string): SessionRecord | undefined {
    const row = orm.select().from(sessionsTable).where(eq(sessionsTable.id, id)).get();
    return row === undefined ? undefined : rowToSession(row);
  }

  function requireSessionExists(sessionId: string): void {
    if (selectSession(sessionId) === undefined) {
      throw new StorageError(`会话不存在：${sessionId}`, 'not_found');
    }
  }

  return { database, orm, sqlite, selectSession, requireSessionExists, getStore };
}
