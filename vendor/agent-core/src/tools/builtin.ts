import { PlanItemSchema } from '@cra2/protocol';
import { z } from 'zod';
import { createCommandRunner } from '../command/runner.js';
import { applyPatch } from '../files/apply-patch.js';
import { editFile } from '../files/edit-file.js';
import { readFile } from '../files/read-file.js';
import { writeFile } from '../files/write-file.js';
import { createMemoryTools } from '../memory/tools.js';
import { globFiles } from '../search/glob.js';
import { grepFiles } from '../search/grep.js';
import { listDir } from '../search/list-dir.js';
import { errorResult, type ToolDef } from './types.js';

const ReadFileParams = z
  .object({
    path: z.string().min(1),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(2000).optional(),
  })
  .strict();

const WriteFileParams = z
  .object({
    path: z.string().min(1),
    content: z.string(),
    overwrite: z.boolean().optional(),
    purpose: z.string().optional(),
  })
  .strict();

const EditFileParams = z
  .object({
    path: z.string().min(1),
    old_string: z.string().min(1),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
    purpose: z.string().optional(),
  })
  .strict();

const ApplyPatchParams = z
  .object({
    patch: z.string().min(1),
    purpose: z.string().optional(),
  })
  .strict();

const ListDirParams = z
  .object({
    path: z.string().optional(),
    depth: z.number().int().min(1).max(3).optional(),
    respect_gitignore: z.boolean().optional(),
  })
  .strict();

const GlobParams = z
  .object({
    pattern: z.string().min(1),
    path: z.string().optional(),
    limit: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

const GrepParams = z
  .object({
    pattern: z.string().min(1),
    path: z.string().optional(),
    glob: z.string().optional(),
    type: z.string().optional(),
    literal: z.boolean().optional(),
    ignore_case: z.boolean().optional(),
    context: z.number().int().min(0).max(3).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict();

const RunCommandParams = z
  .object({
    command: z.string().min(1),
    purpose: z.string().min(1),
    cwd: z.string().optional(),
    timeout_ms: z.number().int().min(1).max(600_000).optional(),
  })
  .strict();

const UpdatePlanParams = z
  .object({
    items: z
      .array(
        z
          .object({
            id: z.string().min(1).optional(),
            title: z.string().min(1),
            status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

/**
 * Built-in file/search/command/plan/memory tools (Design §6.4).
 */
export function createBuiltinTools(): ToolDef<never>[] {
  const readFileTool: ToolDef<z.infer<typeof ReadFileParams>> = {
    name: 'read_file',
    description:
      '读取工作区内的文本文件。参数：path（相对工作区根）、offset（起始行，1-based，默认 1）、limit（最多行数，默认 2000）。返回带行号的内容；单行超过 2000 字符会截断；二进制/PDF/图片会被拒绝；输出受 2000 行 / 64 KiB 双上限约束并给出 next_offset。',
    parameters: ReadFileParams,
    kind: 'read',
    async handler(args, ctx) {
      return readFile(ctx.workspace, args, {
        sessionId: ctx.sessionId,
        ...(ctx.tracker !== undefined ? { tracker: ctx.tracker } : {}),
      });
    },
  };

  const writeFileTool: ToolDef<z.infer<typeof WriteFileParams>> = {
    name: 'write_file',
    description:
      '新建或覆盖工作区内的文本文件。参数：path、content、overwrite（默认 false：已存在文件需先 read_file 或显式 overwrite:true）、purpose。保留原编码/BOM/EOL，原子写入并生成写前快照；新文件默认 UTF-8 + LF；超过 10 MiB 拒绝。',
    parameters: WriteFileParams,
    kind: 'mutate',
    async handler(args, ctx) {
      return writeFile(ctx.workspace, args, {
        sessionId: ctx.sessionId,
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        ...(ctx.turnId !== undefined ? { turnId: ctx.turnId } : {}),
        ...(ctx.tracker !== undefined ? { tracker: ctx.tracker } : {}),
        ...(ctx.snapshots !== undefined ? { snapshots: ctx.snapshots } : {}),
      });
    },
  };

  const editFileTool: ToolDef<z.infer<typeof EditFileParams>> = {
    name: 'edit_file',
    description:
      '按内容锚定替换文件片段。参数：path、old_string、new_string、replace_all（默认 false，要求唯一匹配）、purpose。先精确匹配；0 匹配时做保守归一化（弯引号/破折号、行尾空白，不做 NFKC）整行匹配；0/多匹配返回诊断；保留编码/BOM/EOL，原子写 + 写前快照。',
    parameters: EditFileParams,
    kind: 'mutate',
    async handler(args, ctx) {
      return editFile(ctx.workspace, args, {
        sessionId: ctx.sessionId,
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        ...(ctx.turnId !== undefined ? { turnId: ctx.turnId } : {}),
        ...(ctx.tracker !== undefined ? { tracker: ctx.tracker } : {}),
        ...(ctx.snapshots !== undefined ? { snapshots: ctx.snapshots } : {}),
      });
    },
  };

  const applyPatchTool: ToolDef<z.infer<typeof ApplyPatchParams>> = {
    name: 'apply_patch',
    description:
      '应用 Codex 风格多文件补丁（*** Begin Patch / *** End Patch；Add/Update/Delete/Move、@@ 上下文、*** End of File）。参数：patch、purpose。内存全量预校验（全成全败），提交为 journaled 逐文件原子写 + 失败尽力回滚；上限 1 MiB / 20 文件 / 单文件 10 MiB。',
    parameters: ApplyPatchParams,
    kind: 'mutate',
    async handler(args, ctx) {
      if (ctx.patchJournals === undefined) {
        return errorResult('未配置 patch journal 存储，无法执行 apply_patch。');
      }
      return applyPatch(ctx.workspace, args, {
        dataDir: ctx.dataDir,
        patchJournals: ctx.patchJournals,
        sessionId: ctx.sessionId,
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        ...(ctx.turnId !== undefined ? { turnId: ctx.turnId } : {}),
        ...(ctx.tracker !== undefined ? { tracker: ctx.tracker } : {}),
        ...(ctx.snapshots !== undefined ? { snapshots: ctx.snapshots } : {}),
      });
    },
  };

  const listDirTool: ToolDef<z.infer<typeof ListDirParams>> = {
    name: 'list_dir',
    description:
      '列出工作区内目录树。参数：path（默认 "."）、depth（1–3，默认 2）、respect_gitignore（默认 true；仅显式指定 path 时允许 false）。默认忽略 .git/node_modules/dist/build/.venv/__pycache__；最多 400 行。',
    parameters: ListDirParams,
    kind: 'read',
    async handler(args, ctx) {
      return listDir(ctx.workspace, args);
    },
  };

  const globTool: ToolDef<z.infer<typeof GlobParams>> = {
    name: 'glob',
    description:
      '按 fast-glob 模式查找工作区内文件。参数：pattern、path（默认 "."）、limit（默认 200，上限 1000）。默认遵守 .gitignore 并忽略常见构建目录；返回相对路径排序列表。',
    parameters: GlobParams,
    kind: 'search',
    async handler(args, ctx) {
      return globFiles(ctx.workspace, args);
    },
  };

  const grepTool: ToolDef<z.infer<typeof GrepParams>> = {
    name: 'grep',
    description:
      '使用 ripgrep 搜索工作区内容。参数：pattern、path?、glob?、type?、literal?、ignore_case?、context?（0–3）、limit?（默认 100，上限 500）。输出 path:line:text 按文件分组；正则错误结构化返回；超时 10s。',
    parameters: GrepParams,
    kind: 'search',
    async handler(args, ctx) {
      return grepFiles(ctx.workspace, args);
    },
  };

  const runCommandTool: ToolDef<z.infer<typeof RunCommandParams>> = {
    name: 'run_command',
    description:
      '在工作区内非交互执行 shell 命令。参数：command、purpose（必填）、cwd?（工作区内目录）、timeout_ms?（优先级最高，上限 600s）。返回退出码、耗时、stdout/stderr（各 ≤ 8 KiB 头尾截断，完整输出落盘）；超时会终止进程树；不支持交互式/后台常驻命令。',
    parameters: RunCommandParams,
    kind: 'execute',
    async handler(args, ctx) {
      if (ctx.commandRunner === undefined && ctx.env === undefined) {
        return errorResult('未配置命令执行环境（env）或 commandRunner，无法运行命令。');
      }
      const runner =
        ctx.commandRunner ??
        createCommandRunner({
          workspace: ctx.workspace,
          dataDir: ctx.dataDir,
          env: ctx.env ?? {},
          ...(ctx.timeoutSources?.settingsTimeoutMs !== undefined
            ? { settingsTimeoutMs: ctx.timeoutSources.settingsTimeoutMs }
            : {}),
          ...(ctx.timeoutSources?.execTimeoutSeconds !== undefined
            ? { execTimeoutSeconds: ctx.timeoutSources.execTimeoutSeconds }
            : {}),
        });
      return runner.run(args, {
        sessionId: ctx.sessionId,
        ...(ctx.toolCallId !== undefined ? { callId: ctx.toolCallId } : {}),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        ...(ctx.onOutput !== undefined ? { onOutput: ctx.onOutput } : {}),
      });
    },
  };

  const updatePlanTool: ToolDef<z.infer<typeof UpdatePlanParams>> = {
    name: 'update_plan',
    description:
      '更新任务计划（状态栏与 UI 展示）。参数：items（[{id?, title, status: pending|in_progress|completed|cancelled}]）。不写入长期记忆。',
    parameters: UpdatePlanParams,
    kind: 'plan',
    async handler(args, ctx) {
      const items = args.items.map((item, index) => {
        const parsed = PlanItemSchema.safeParse({
          id: item.id ?? `plan-${String(index + 1)}`,
          title: item.title,
          status: item.status,
        });
        if (!parsed.success) {
          return undefined;
        }
        return parsed.data;
      });
      if (items.some((item) => item === undefined)) {
        return errorResult('计划项校验失败。');
      }
      const normalized = items as NonNullable<(typeof items)[number]>[];
      await ctx.updatePlan?.(normalized);
      return {
        ok: true,
        content: `已更新计划：${normalized
          .map((item) => `[${item.status}] ${item.id} ${item.title}`)
          .join('；')}`,
      };
    },
  };

  return [
    readFileTool,
    writeFileTool,
    editFileTool,
    applyPatchTool,
    listDirTool,
    globTool,
    grepTool,
    runCommandTool,
    updatePlanTool,
    ...createMemoryTools(),
  ] as unknown as ToolDef<never>[];
}
