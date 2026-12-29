import { describe, expect, it } from 'vitest';
import {
  flagSet,
  optionValue,
  parseArgs,
  requirePositionals,
} from '../src/args.js';
import { CliUsageError } from '../src/errors.js';

describe('CLI arg parser', () => {
  it('parses boolean flags, value options, aliases, = syntax and positionals', () => {
    const parsed = parseArgs(
      ['-f', 'a.js', 'hello', '--max-iter=2', '--json', '--', '--literal'],
      [
        { name: 'file', alias: 'f', takesValue: true },
        { name: 'max-iter', takesValue: true },
        { name: 'json' },
        { name: 'out', alias: 'o', takesValue: true },
      ],
    );
    expect(flagSet(parsed, 'json')).toBe(true);
    expect(optionValue(parsed, 'file')).toBe('a.js');
    expect(optionValue(parsed, 'max-iter')).toBe('2');
    expect(parsed.positionals).toEqual(['hello', '--literal']);
  });

  it('keeps "-" as a positional (stdin marker) and allows negative option values', () => {
    const parsed = parseArgs(['-', '--max-iter', '-1'], [
      { name: 'max-iter', takesValue: true },
    ]);
    expect(parsed.positionals).toEqual(['-']);
    expect(optionValue(parsed, 'max-iter')).toBe('-1');
  });

  it('rejects unknown flags, missing values, empty values and unexpected values', () => {
    expect(() => parseArgs(['--nope'], [])).toThrow(CliUsageError);
    expect(() => parseArgs(['--file'], [{ name: 'file', takesValue: true }])).toThrow(
      /需要一个值/,
    );
    expect(() => parseArgs(['--file='], [{ name: 'file', takesValue: true }])).toThrow(
      /不能为空/,
    );
    expect(() => parseArgs(['--json=1'], [{ name: 'json' }])).toThrow(/不接受值/);
    expect(() => parseArgs(['-x'], [])).toThrow(/未知选项/);
  });

  it('validates positional counts', () => {
    const parsed = parseArgs(['a', 'b'], []);
    expect(() => requirePositionals(parsed, 1, 1, 'cmd')).toThrow(/参数数量不正确/);
    expect(() => requirePositionals(parsed, 2, 2, 'cmd')).not.toThrow();
  });
});
