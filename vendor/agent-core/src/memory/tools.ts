import { z } from 'zod';
import { MemoryError } from './errors.js';
import { errorResult, okResult, type ToolDef } from '../tools/types.js';

const MemorySearchParams = z
  .object({
    query: z.string().min(1),
    scope: z.enum(['project', 'user', 'all']).optional(),
    limit: z.number().int().min(1).max(8).optional(),
  })
  .strict();

const RememberParams = z
  .object({
    content: z.string().min(1).max(1000),
    kind: z.enum(['semantic', 'episodic', 'procedural']),
    scope: z.enum(['project', 'user']),
    evidence: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    key: z.string().min(1).optional(),
    importance: z.number().min(0).max(1).optional(),
    ttl: z.number().int().positive().optional(),
  })
  .strict();

/**
 * Memory tools (Design §6.4): `memory_search` is read-only; `remember` always
 * writes an origin=tool candidate that stays quarantined pending confirmation.
 */
export function createMemoryTools(): ToolDef<never>[] {
  const memorySearchTool: ToolDef<z.infer<typeof MemorySearchParams>> = {
    name: 'memory_search',
    description:
      '检索项目/用户长期记忆（仅 active、非隔离、未删除；中文 FTS5 trigram，查询含不足 3 字符的词时回退 LIKE）。参数：query、scope?（project/user/all，默认 all）、limit?（默认 8）。只读，返回 id、内容、scope、来源、更新时间/有效期。',
    parameters: MemorySearchParams,
    kind: 'search',
    async handler(args, ctx) {
      if (ctx.memory === undefined) {
        return errorResult('未配置记忆服务，无法检索记忆。');
      }
      const result = ctx.memory.searchMemories(args.query, {
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
      });
      if (result.entries.length === 0) {
        return okResult('未找到匹配的记忆。');
      }
      return okResult(result.content);
    },
  };

  const rememberTool: ToolDef<z.infer<typeof RememberParams>> = {
    name: 'remember',
    description:
      '写入候选记忆（origin=tool，默认 quarantined=true 隔离、不注入上下文，待用户确认）。参数：content（≤1000 字）、kind（semantic/episodic/procedural）、scope（project/user）、evidence（必填，字符串或字符串数组）、key?（省略自动生成归一化键）、importance?（0-1）、ttl?（秒）。证据缺失或包含密钥/凭证会被拒绝。',
    parameters: RememberParams,
    kind: 'memory',
    async handler(args, ctx) {
      if (ctx.memory === undefined) {
        return errorResult('未配置记忆服务，无法写入记忆。');
      }
      try {
        const evidence = typeof args.evidence === 'string' ? [args.evidence] : args.evidence;
        const result = await ctx.memory.remember(
          {
            kind: args.kind,
            scope: args.scope,
            content: args.content,
            evidence,
            ...(args.key !== undefined ? { key: args.key } : {}),
            ...(args.importance !== undefined ? { importance: args.importance } : {}),
            ...(args.ttl !== undefined ? { ttl: args.ttl } : {}),
          },
          {
            origin: 'tool',
            source: 'tool',
            sessionId: ctx.sessionId,
            actor: 'tool',
            ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
          },
        );
        if (result.entry.quarantined) {
          return okResult(
            `已写入隔离候选记忆 ${result.entry.id}（key=${result.entry.key}，quarantined=true；待用户确认后才会注入上下文，结果：${result.action}）`,
          );
        }
        return okResult(`已写入记忆 ${result.entry.id}（key=${result.entry.key}，结果：${result.action}）`);
      } catch (error) {
        if (error instanceof MemoryError) {
          return errorResult(error.message);
        }
        throw error;
      }
    },
  };

  return [memorySearchTool, rememberTool] as unknown as ToolDef<never>[];
}
