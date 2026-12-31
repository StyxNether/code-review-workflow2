import { CliUsageError } from './errors.js';

/** Declarative CLI flag definition. */
export interface FlagSpec {
  readonly name: string;
  readonly alias?: string;
  readonly takesValue?: boolean;
}

export interface ParsedArgs {
  readonly flags: ReadonlyMap<string, string | true>;
  readonly positionals: readonly string[];
}

/**
 * Parses CLI arguments with a closed option whitelist: unknown flags are
 * parameter errors (exit 2) instead of being silently ignored. Supports
 * `--name value`, `--name=value`, short aliases and `--` terminator.
 */
export function parseArgs(argv: readonly string[], specs: readonly FlagSpec[]): ParsedArgs {
  const byName = new Map<string, FlagSpec>();
  const byAlias = new Map<string, FlagSpec>();
  for (const spec of specs) {
    byName.set(spec.name, spec);
    if (spec.alias !== undefined) byAlias.set(spec.alias, spec);
  }
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  let endOfOptions = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (endOfOptions) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      endOfOptions = true;
      continue;
    }
    if (token.startsWith('--') && token.length > 2) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      const name = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
      const spec = byName.get(name);
      if (spec === undefined) {
        throw new CliUsageError(`未知选项：--${name}`);
      }
      if (spec.takesValue === true) {
        let value = inlineValue;
        if (value === undefined) {
          const next = argv[index + 1];
          if (next === undefined) {
            throw new CliUsageError(`选项 --${name} 需要一个值`);
          }
          value = next;
          index += 1;
        }
        if (value.length === 0) {
          throw new CliUsageError(`选项 --${name} 不能为空`);
        }
        flags.set(spec.name, value);
      } else {
        if (inlineValue !== undefined) {
          throw new CliUsageError(`选项 --${name} 不接受值`);
        }
        flags.set(spec.name, true);
      }
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      // Short options: `-x`, `-x value` or (for value flags) `-x=value`.
      // Any other `-token` is an unknown option rather than a positional so
      // typos like `-f=notes.txt` or `-abc` fail loudly instead of becoming
      // requirement text.
      const body = token.slice(1);
      const eq = body.indexOf('=');
      const key = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
      if (key.length !== 1) {
        throw new CliUsageError(`未知选项：${token}`);
      }
      const spec = byAlias.get(key);
      if (spec === undefined) {
        throw new CliUsageError(`未知选项：-${key}`);
      }
      if (spec.takesValue === true) {
        let value = inlineValue;
        if (value === undefined) {
          const next = argv[index + 1];
          if (next === undefined) {
            throw new CliUsageError(`选项 -${key} 需要一个值`);
          }
          value = next;
          index += 1;
        }
        if (value.length === 0) {
          throw new CliUsageError(`选项 -${key} 不能为空`);
        }
        flags.set(spec.name, value);
      } else {
        if (inlineValue !== undefined) {
          throw new CliUsageError(`选项 -${key} 不接受值`);
        }
        flags.set(spec.name, true);
      }
      continue;
    }
    positionals.push(token);
  }
  return { flags, positionals };
}

export function flagSet(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.has(name);
}

export function optionValue(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function requirePositionals(
  parsed: ParsedArgs,
  min: number,
  max: number,
  usage: string,
): void {
  if (parsed.positionals.length < min || parsed.positionals.length > max) {
    throw new CliUsageError(`参数数量不正确；用法：${usage}`);
  }
}
