import fs from 'node:fs';
import path from 'node:path';
import { flagSet, optionValue, parseArgs, type FlagSpec } from '../args.js';
import { CliError, CliUsageError, formatErrorMessage } from '../errors.js';
import { defaultEvalCasesDir, resolveRepoRoot } from '../paths.js';
import type { CliRuntime } from '../runtime.js';
import { parseEvalCase, type EvalCaseDefinition } from '../eval/types.js';
import { loadEvalSpecFile, runEvalCases } from '../eval/runner.js';
import { renderEvalJson, renderEvalMarkdown } from '../eval/report.js';
import { sanitizeCliText, sanitizeCliValue } from './shared.js';

export const EVAL_HELP = `用法：crw2 eval [选项]

运行确定性评测用例（工作流端到端；不联网）：读取 eval/cases/*.json，用 fake
CoreRuntimePort + 脚本化假模型运行内置工作流，断言产物、契约、轨迹约束与
成本/缓存/token 指标，输出 Markdown 或 JSON 报告。

选项：
      --fixture <id|file>   只运行指定用例（id、文件名或 JSON 文件路径）
      --cases-dir <dir>     指定评测用例目录（默认仓库 eval/cases）
      --json                输出 JSON 报告（默认 Markdown）
  -o, --out <file>          将报告写入文件
  -h, --help                显示本帮助

退出码：0 全部通过；1 存在失败用例；2 参数/用例文件错误。`;

const EVAL_FLAGS: readonly FlagSpec[] = [
  { name: 'fixture', takesValue: true },
  { name: 'cases-dir', takesValue: true },
  { name: 'json' },
  { name: 'out', alias: 'o', takesValue: true },
  { name: 'help', alias: 'h' },
];

function isInsideBase(base: string, target: string): boolean {
  const relative = path.relative(path.resolve(base), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Resolves symlinks when the target exists; falls back to the lexical path. */
function resolveRealPath(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function isInsideBaseReal(base: string, target: string): boolean {
  return isInsideBase(resolveRealPath(base), resolveRealPath(target));
}

function isInsideAnyReal(target: string, roots: readonly string[]): boolean {
  return roots.some((root) => isInsideBaseReal(root, target));
}

function readCaseFile(filePath: string, specRoots: readonly string[]): EvalCaseDefinition {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  } catch (error) {
    throw new CliError(`无法读取评测用例 ${filePath}：${formatErrorMessage(error)}`, 2);
  }
  let definition: EvalCaseDefinition;
  try {
    definition = parseEvalCase(raw, path.basename(filePath));
  } catch (error) {
    throw new CliError(formatErrorMessage(error), 2);
  }
  if (definition.spec === undefined) return definition;
  const specPath = path.isAbsolute(definition.spec)
    ? path.resolve(definition.spec)
    : path.resolve(path.dirname(filePath), definition.spec);
  if (!isInsideAnyReal(specPath, specRoots)) {
    throw new CliError(
      `Spec 文件路径必须位于当前目录、用例目录或仓库内：${definition.spec}`,
      2,
    );
  }
  // Validate existence/parse/semantics up front (with sibling custom workflows
  // available as knownTemplates) so missing or invalid case Specs are case-file
  // errors (exit 2), not failed eval cases (exit 1).
  try {
    loadEvalSpecFile(specPath);
  } catch (error) {
    throw new CliError(formatErrorMessage(error), 2);
  }
  return { ...definition, spec: specPath };
}

function loadAllCases(casesDir: string, specRoots: readonly string[]): EvalCaseDefinition[] {
  if (!fs.existsSync(casesDir)) {
    throw new CliError(`评测用例目录不存在：${casesDir}`, 2);
  }
  const files = fs
    .readdirSync(casesDir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  const seen = new Map<string, string>();
  const definitions: EvalCaseDefinition[] = [];
  for (const name of files) {
    const file = path.join(casesDir, name);
    const definition = readCaseFile(file, specRoots);
    const duplicate = seen.get(definition.id);
    if (duplicate !== undefined) {
      throw new CliError(`评测用例 id 重复：${definition.id}（${duplicate} 与 ${name}）`, 2);
    }
    seen.set(definition.id, name);
    definitions.push(definition);
  }
  return definitions;
}

function selectCases(
  casesDir: string,
  fixture: string | undefined,
  cwd: string,
): EvalCaseDefinition[] {
  const specRoots = [cwd, casesDir, resolveRepoRoot()];
  if (fixture !== undefined && fixture.trim().length > 0) {
    const trimmed = fixture.trim();
    const candidates = [
      path.resolve(cwd, trimmed),
      path.resolve(casesDir, trimmed),
      path.resolve(casesDir, `${trimmed}.json`),
    ];
    const looksLikePath =
      path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes(String.fromCharCode(92)) || trimmed.endsWith('.json');
    const fixtureRoots = [cwd, casesDir];
    let rejectedExisting = false;
    for (const candidate of candidates) {
      if (!isInsideAnyReal(candidate, fixtureRoots)) {
        if (fs.existsSync(candidate)) rejectedExisting = true;
        continue;
      }
      if (fs.existsSync(candidate) && candidate.endsWith('.json')) {
        return [readCaseFile(candidate, specRoots)];
      }
    }
    if (looksLikePath) {
      if (rejectedExisting) {
        throw new CliError('--fixture 文件路径必须位于当前目录或用例目录内', 2);
      }
      throw new CliError(`未找到评测用例文件：${trimmed}`, 2);
    }
    const all = loadAllCases(casesDir, specRoots);
    const matched = all.filter(
      (item) => item.id === trimmed || path.basename(trimmed, '.json') === item.id,
    );
    if (matched.length === 0) {
      throw new CliError(
        `未找到评测用例 "${trimmed}"（可用：${all.map((item) => item.id).join(', ')}）`,
        2,
      );
    }
    return matched;
  }
  return loadAllCases(casesDir, specRoots);
}

export async function runEvalCommand(
  argv: readonly string[],
  runtime: CliRuntime,
): Promise<number> {
  const io = runtime.io;
  const parsed = parseArgs(argv, EVAL_FLAGS);
  if (flagSet(parsed, 'help')) {
    io.writeOut(`${EVAL_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(
      `eval 不接受位置参数：${parsed.positionals.join(' ')}（使用 --fixture）`,
    );
  }
  const casesDir = path.resolve(
    io.cwd,
    optionValue(parsed, 'cases-dir') ??
      runtime.options.evalCasesDir ??
      defaultEvalCasesDir(),
  );
  const definitions = selectCases(casesDir, optionValue(parsed, 'fixture'), io.cwd);
  if (definitions.length === 0) {
    throw new CliError(`评测用例目录为空：${casesDir}`, 2);
  }
  const report = await runEvalCases(definitions, { clock: () => io.now() });
  const sanitized = sanitizeCliValue(report, runtime);
  const rendered = flagSet(parsed, 'json')
    ? renderEvalJson(sanitized)
    : renderEvalMarkdown(sanitized);
  const outPath = optionValue(parsed, 'out');
  if (outPath !== undefined) {
    const absolute = path.resolve(io.cwd, outPath);
    try {
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, rendered, 'utf8');
    } catch (error) {
      throw new CliError(
        `写入评测报告失败：${sanitizeCliText(formatErrorMessage(error), runtime)}`,
        2,
      );
    }
  } else {
    io.writeOut(rendered);
  }
  return report.failed === 0 ? 0 : 1;
}
