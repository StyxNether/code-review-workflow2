import fs from 'node:fs';
import path from 'node:path';
import { exportWorkflowMermaid } from '@crw2/workflow';
import { flagSet, optionValue, parseArgs, type FlagSpec } from '../args.js';
import { CliError, CliUsageError, formatErrorMessage } from '../errors.js';
import type { CliRuntime } from '../runtime.js';
import { resolveWorkflowChoiceReadOnly, sanitizeCliText } from './shared.js';

export const GRAPH_HELP = `用法：crw2 graph [选项]

导出与编译器一致的 mermaid 图。

选项：
      --spec <id|file>      内置模板/自定义工作流 id 或 Spec 文件（默认 review-fix-loop）
      --workflow <id|file>  同 --spec
  -o, --out <file>          写入文件（默认输出到 stdout）
  -h, --help                显示本帮助

退出码：0 成功；2 参数/Spec/配置错误。`;

const GRAPH_FLAGS: readonly FlagSpec[] = [
  { name: 'spec', takesValue: true },
  { name: 'workflow', takesValue: true },
  { name: 'out', alias: 'o', takesValue: true },
  { name: 'help', alias: 'h' },
];

export async function runGraphCommand(
  argv: readonly string[],
  runtime: CliRuntime,
): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, GRAPH_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${GRAPH_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`graph 不接受位置参数：${parsed.positionals.join(' ')}`);
  }
  const specArg = optionValue(parsed, 'spec');
  const workflowArg = optionValue(parsed, 'workflow');
  if (specArg !== undefined && workflowArg !== undefined) {
    throw new CliUsageError('--spec 与 --workflow 不能同时使用');
  }
  try {
    // Resolve read-only so `graph` never migrates, reconciles or rewrites data;
    // custom workflow ids still use the same approved Spec revision as `run`.
    const resolved = resolveWorkflowChoiceReadOnly(
      runtime,
      specArg ?? workflowArg ?? 'review-fix-loop',
    );
    const mermaid = resolved.spec.id === undefined ? '' : renderMermaid(resolved);
    const outPath = optionValue(parsed, 'out');
    if (outPath !== undefined) {
      const absolute = path.resolve(io.cwd, outPath);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, `${mermaid}\n`, 'utf8');
      io.writeOut(`已写入：${sanitizeCliText(absolute, runtime)}\n`);
    } else {
      io.writeOut(`${mermaid}\n`);
    }
    return 0;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(sanitizeCliText(formatErrorMessage(error), runtime), 2);
  }
}

function renderMermaid(resolved: { spec: Parameters<typeof exportWorkflowMermaid>[0]; specHash: string }): string {
  return exportWorkflowMermaid(resolved.spec, resolved.specHash);
}
