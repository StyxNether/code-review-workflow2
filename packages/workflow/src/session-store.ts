import { z } from 'zod';
import { IsoDateTimeSchema } from '@cra2/protocol';
import { RUN_ID_PATTERN, SESSION_ID_PATTERN } from './records-ids.js';
import { RUN_STATUSES } from './state.js';
import type { SqliteConnectionOwner } from './sqlite.js';

export const SESSION_ROUND_INTENTS = ['code', 'review', 'review_fix', 'ask', 'unknown'] as const;
export type SessionRoundIntent = (typeof SESSION_ROUND_INTENTS)[number];

export const SESSION_ROUND_SOURCES = [
  'cli',
  'message',
  'session',
  'config',
  'builtin',
  'intent',
] as const;
export type SessionRoundSource = (typeof SESSION_ROUND_SOURCES)[number];

export const SessionRoundsSettingsSchema = z.strictObject({
  maxIterations: z.number().int().min(0).max(20),
  roundsMode: z.enum(['up-to', 'exact']),
});

export const SessionSettingsSchema = z.strictObject({
  rounds: SessionRoundsSettingsSchema.optional(),
  severeOnly: z.boolean().optional(),
  modelRef: z.string().min(1).optional(),
  disableExec: z.boolean().optional(),
  roundsConfig: z
    .strictObject({
      default: z.number().int().min(0).max(20),
      limit: z.number().int().min(0).max(20),
    })
    .optional(),
  projectId: z.string().min(1).optional(),
});
export type SessionSettings = z.infer<typeof SessionSettingsSchema>;

export const SessionRoundRecordSchema = z.strictObject({
  roundNo: z.number().int().min(1),
  runId: z.string().regex(RUN_ID_PATTERN),
  intent: z.enum(SESSION_ROUND_INTENTS),
  status: z.enum(RUN_STATUSES),
  message: z.string(),
  reply: z.string(),
  selectedWorkflow: z.string().min(1),
  selectionReason: z.string().min(1),
  baseVersion: z.string().min(1).optional(),
  latestVersion: z.string().min(1).optional(),
  latestVersionRunId: z.string().regex(RUN_ID_PATTERN).optional(),
  /** Current session-round previous-round link (does not imply a run-tree parent). */
  previousRunId: z.string().regex(RUN_ID_PATTERN).optional(),
  /** Legacy session-round field kept for reading existing session files. */
  parentRunId: z.string().regex(RUN_ID_PATTERN).optional(),
  degraded: z.boolean().optional(),
  degradationReason: z.string().optional(),
  maxIterations: z.number().int().min(0).max(20),
  roundsMode: z.enum(['up-to', 'exact']),
  roundsSource: z.enum(SESSION_ROUND_SOURCES).optional(),
  roundsModeSource: z.enum(SESSION_ROUND_SOURCES).optional(),
  clampedFrom: z.number().int().min(0).optional(),
  severeOnly: z.boolean(),
  blockingCount: z.number().int().nonnegative().optional(),
  planKind: z.string().min(1).optional(),
  planStatus: z.string().min(1).optional(),
  planRecordId: z.string().min(1).optional(),
  specHash: z.string().min(1).optional(),
  error: z.string().min(1).optional(),
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema,
});
export type SessionRoundRecord = z.infer<typeof SessionRoundRecordSchema>;

export const SessionLatestVersionSchema = z.strictObject({
  versionName: z.string().min(1),
  runId: z.string().regex(RUN_ID_PATTERN),
  fingerprint: z.string().min(1),
  versionNo: z.number().int().nullable().optional(),
});
export type SessionLatestVersion = z.infer<typeof SessionLatestVersionSchema>;

export const SessionRecordSchema = z.strictObject({
  recordVersion: z.literal(1),
  id: z.string().regex(SESSION_ID_PATTERN),
  status: z.enum(['active', 'closed']),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  settings: SessionSettingsSchema,
  latestVersion: SessionLatestVersionSchema.optional(),
  rounds: z.array(SessionRoundRecordSchema),
  totalUsage: z
    .strictObject({
      calls: z.number().int().nonnegative().optional(),
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export type SessionErrorCode =
  | 'not_found'
  | 'exists'
  | 'corrupt'
  | 'hash_mismatch'
  | 'invalid_settings'
  | 'conflict';

export class SessionError extends Error {
  readonly code: SessionErrorCode;
  constructor(code: SessionErrorCode, message: string) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}

export interface SessionDbRow {
  id: string;
  status: string;
  latest_version: string | null;
  settings_json: string;
  record_json: string;
  created_at: string;
  updated_at: string;
}

export function getSessionRow(
  owner: SqliteConnectionOwner,
  sessionId: string,
): SessionDbRow | undefined {
  return owner
    .prepare('SELECT * FROM sessions WHERE id = ?')
    .get(sessionId) as SessionDbRow | undefined;
}

export function upsertSessionRow(owner: SqliteConnectionOwner, record: SessionRecord): void {
  owner
    .prepare(
      `INSERT INTO sessions
        (id, status, latest_version, settings_json, record_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         latest_version = excluded.latest_version,
         settings_json = excluded.settings_json,
         record_json = excluded.record_json,
         updated_at = excluded.updated_at`,
    )
    .run(
      record.id,
      record.status,
      record.latestVersion?.versionName ?? null,
      JSON.stringify(record.settings),
      JSON.stringify(record),
      record.createdAt,
      record.updatedAt,
    );
}

export function validateSettingInt(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new SessionError(
      'invalid_settings',
      `会话 ${name} 必须是 ${min}–${max} 的整数，收到 ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function renderSessionMarkdown(record: SessionRecord): string {
  const lines: string[] = [
    `# 会话 ${record.id}`,
    '',
    `- 状态：${record.status}`,
    `- 创建：${record.createdAt}`,
    `- 更新：${record.updatedAt}`,
    `- 轮次：${record.rounds.length}`,
    `- 最新版本：${record.latestVersion?.versionName ?? '无'}`,
    '',
    '## 轮次',
    '',
  ];
  for (const round of record.rounds) {
    lines.push(
      `- 第 ${round.roundNo} 轮 [${round.intent}] ${round.status} (run ${round.runId})`,
      `  - 用户：${round.message.slice(0, 200)}`,
      `  - 回复：${round.reply.slice(0, 300)}`,
      `  - 工作流：${round.selectedWorkflow}（${round.selectionReason}）`,
      `  - 轮次设置：${round.maxIterations} / ${round.roundsMode}${
        round.baseVersion !== undefined ? `，起点版本 ${round.baseVersion}` : ''
      }${round.latestVersion !== undefined ? `，终点版本 ${round.latestVersion}` : ''}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}
