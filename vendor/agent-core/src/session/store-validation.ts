import { DURABLE_EVENT_PAYLOAD_SCHEMAS, type DurableEventType } from '@cra2/protocol';
import { StorageError } from '../storage/errors.js';

/** Validates and serializes a durable event payload, throwing `invalid_data` on mismatch. */
export function validateEventPayload(type: DurableEventType, data: unknown): unknown {
  const schema = DURABLE_EVENT_PAYLOAD_SCHEMAS[type];
  if (schema === undefined) {
    throw new StorageError(`未知的 durable 事件类型：${String(type)}`, 'invalid_data');
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new StorageError(`事件 ${type} 数据校验失败：${parsed.error.message}`, 'invalid_data');
  }
  return parsed.data;
}
