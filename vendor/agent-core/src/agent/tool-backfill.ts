import type { RuntimeMessage } from './contracts.js';

export interface DanglingToolCall {
  toolCallId: string;
  toolName: string;
  /** Turn of the assistant message that issued the call, when present. */
  turnId?: string;
}

type BackfillMessage = Pick<RuntimeMessage, 'role' | 'toolCalls' | 'toolCallId' | 'turnId'>;

/** Lists assistant `toolCalls` that have no matching `tool` reply, in message order. */
export function findDanglingToolCalls(messages: readonly BackfillMessage[]): DanglingToolCall[] {
  const answered = new Set<string>();
  for (const message of messages) {
    if (message.role === 'tool' && message.toolCallId !== undefined) {
      answered.add(message.toolCallId);
    }
  }
  const dangling: DanglingToolCall[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant' || message.toolCalls === undefined) {
      continue;
    }
    for (const call of message.toolCalls) {
      if (answered.has(call.id)) {
        continue;
      }
      answered.add(call.id);
      dangling.push({
        toolCallId: call.id,
        toolName: call.name,
        ...(message.turnId !== undefined ? { turnId: message.turnId } : {}),
      });
    }
  }
  return dangling;
}

/** Error text of a synthetic tool reply backfilled after an interrupted run. */
export function danglingToolErrorContent(reason: string, toolName: string): string {
  return `错误：${reason}（工具 ${toolName} 未完成）`;
}
