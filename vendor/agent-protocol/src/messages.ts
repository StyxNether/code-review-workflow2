import { z } from 'zod';
import { IsoDateTimeSchema } from './common.js';

export const MessageRoleSchema = z.enum(['system', 'user', 'assistant', 'tool']);
export type MessageRole = z.infer<typeof MessageRoleSchema>;

/**
 * Persisted message kinds (Design §11.1): ordinary conversation messages plus
 * internal injected messages. Internal kinds are stored as `role: 'user'`
 * messages with literal content and are never rewritten after insertion.
 */
export const MessageKindSchema = z.enum([
  'user',
  'assistant',
  'tool',
  'internal_status',
  'internal_memory',
  'internal_environment',
  'internal_summary',
]);
export type MessageKind = z.infer<typeof MessageKindSchema>;

export const INTERNAL_MESSAGE_KINDS = [
  'internal_status',
  'internal_memory',
  'internal_environment',
  'internal_summary',
] as const;
export type InternalMessageKind = (typeof INTERNAL_MESSAGE_KINDS)[number];

export const ToolCallSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  args: z.unknown(),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

/** Persisted `content_json` payload: literal text kept verbatim. */
export const MessageContentSchema = z.strictObject({
  text: z.string(),
});
export type MessageContent = z.infer<typeof MessageContentSchema>;

/** Row shape of `messages` (append-only, `seq` unique per session). */
export const PersistedMessageSchema = z.strictObject({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  role: MessageRoleSchema,
  kind: MessageKindSchema,
  content: z.string(),
  toolCalls: z.array(ToolCallSchema).optional(),
  toolCallId: z.string().min(1).optional(),
  internal: z.boolean(),
  turnId: z.string().min(1).optional(),
  epoch: z.number().int().nonnegative(),
  coversSeqStart: z.number().int().nonnegative().optional(),
  coversSeqEnd: z.number().int().nonnegative().optional(),
  createdAt: IsoDateTimeSchema,
});
export type PersistedMessage = z.infer<typeof PersistedMessageSchema>;
