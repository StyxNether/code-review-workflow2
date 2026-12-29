/**
 * Named condition registry and controlled expression evaluator for edge `when`
 * clauses (Design §5.1/§5.3). No arbitrary JavaScript is ever evaluated.
 */

export const NAMED_CONDITIONS = [
  'always',
  'clean',
  'not_clean',
  'limit_reached',
  'needs_fix',
  'exact_mode',
  'approved',
  'denied',
  'interrupted',
] as const;
export type NamedCondition = (typeof NAMED_CONDITIONS)[number];

const NAMED_CONDITION_SET = new Set<string>(NAMED_CONDITIONS);

export interface ConditionContext {
  readonly fixRounds: number;
  readonly maxIterations: number;
  readonly blockingCount: number;
  readonly roundsMode: 'up-to' | 'exact';
  readonly approvalDecision?: 'approve' | 'deny';
  readonly interrupted?: boolean;
}

export interface ConditionState {
  readonly fixRounds?: unknown;
  readonly maxIterations?: unknown;
  readonly blockingCount?: unknown;
  readonly clean?: unknown;
  readonly roundsMode?: unknown;
  readonly approvalDecision?: unknown;
  readonly status?: unknown;
  readonly interrupted?: unknown;
  readonly [key: string]: unknown;
}

function readNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Builds the named-condition evaluation context from workflow state. Later
 * milestones populate explicit counters; missing values fall back to safe
 * defaults so routing never throws.
 */
export function conditionContextFromState(state: ConditionState): ConditionContext {
  const fixRounds = readNumber(state.fixRounds, 0);
  const maxIterations = readNumber(state.maxIterations, 3);
  const clean =
    readBoolean(state.clean) ??
    (typeof state.blockingCount === 'number' ? state.blockingCount === 0 : false);
  const blockingCount =
    typeof state.blockingCount === 'number' ? state.blockingCount : clean ? 0 : 1;
  const roundsMode = state.roundsMode === 'exact' ? 'exact' : 'up-to';
  const approvalDecision =
    state.approvalDecision === 'approve' || state.approvalDecision === 'deny'
      ? state.approvalDecision
      : undefined;
  const interrupted =
    readBoolean(state.interrupted) ?? (state.status === 'interrupted' ? true : false);
  return {
    fixRounds,
    maxIterations,
    blockingCount,
    roundsMode,
    approvalDecision,
    interrupted,
  };
}

const NAMED_CONDITION_FNS: Record<NamedCondition, (ctx: ConditionContext) => boolean> = {
  always: () => true,
  clean: (ctx) => ctx.blockingCount === 0,
  not_clean: (ctx) => ctx.blockingCount > 0,
  limit_reached: (ctx) => ctx.fixRounds >= ctx.maxIterations,
  needs_fix: (ctx) => ctx.blockingCount > 0 && ctx.fixRounds < ctx.maxIterations,
  exact_mode: (ctx) => ctx.roundsMode === 'exact',
  approved: (ctx) => ctx.approvalDecision === 'approve',
  denied: (ctx) => ctx.approvalDecision === 'deny',
  interrupted: (ctx) => ctx.interrupted === true,
};

/** Returns true when `name` is in the registered named-condition table. */
export function isNamedCondition(name: string): name is NamedCondition {
  return NAMED_CONDITION_SET.has(name);
}

/** Evaluates a registered named condition against the derived context. */
export function evaluateNamedCondition(name: NamedCondition, ctx: ConditionContext): boolean {
  return NAMED_CONDITION_FNS[name](ctx);
}

// ---------------------------------------------------------------------------
// Controlled expression lexer/parser/evaluator
// ---------------------------------------------------------------------------

export type ExpressionTokenType =
  | 'number'
  | 'string'
  | 'boolean'
  | 'null'
  | 'identifier'
  | 'operator'
  | 'punctuation'
  | 'eof';

export interface ExpressionToken {
  readonly type: ExpressionTokenType;
  readonly value: string;
  readonly position: number;
}

export type ExpressionNode =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'stateRef'; path: readonly string[] }
  | { kind: 'unary'; operator: '!' | '-'; operand: ExpressionNode }
  | { kind: 'binary'; operator: string; left: ExpressionNode; right: ExpressionNode };

export class ConditionExpressionError extends Error {
  readonly position?: number;
  constructor(message: string, position?: number) {
    super(position === undefined ? message : `${message}（位置 ${position}）`);
    this.name = 'ConditionExpressionError';
    this.position = position;
  }
}

const OPERATOR_TOKENS = [
  '===',
  '!==',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '<',
  '>',
  '+',
  '-',
  '*',
  '/',
  '%',
  '!',
] as const;

const PUNCTUATION_TOKENS = new Set(['(', ')', '.', ',']);

/** Tokenizes a controlled expression; throws ConditionExpressionError on invalid input. */
export function tokenizeConditionExpression(input: string): ExpressionToken[] {
  const tokens: ExpressionToken[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < input.length && /[0-9]/.test(input[i]!)) i += 1;
      if (input[i] === '.' && /[0-9]/.test(input[i + 1] ?? '')) {
        i += 1;
        while (i < input.length && /[0-9]/.test(input[i]!)) i += 1;
      }
      tokens.push({ type: 'number', value: input.slice(start, i), position: start });
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let value = '';
      let closed = false;
      while (i < input.length) {
        const current = input[i]!;
        if (current === '\\') {
          const next = input[i + 1];
          if (next === undefined) throw new ConditionExpressionError('字符串转义不完整', i);
          const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" };
          value += escapes[next] ?? next;
          i += 2;
          continue;
        }
        if (current === quote) {
          closed = true;
          i += 1;
          break;
        }
        value += current;
        i += 1;
      }
      if (!closed) throw new ConditionExpressionError('字符串未闭合', start);
      tokens.push({ type: 'string', value, position: start });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < input.length && /[A-Za-z0-9_$]/.test(input[i]!)) i += 1;
      const value = input.slice(start, i);
      if (value === 'true' || value === 'false') {
        tokens.push({ type: 'boolean', value, position: start });
      } else if (value === 'null') {
        tokens.push({ type: 'null', value, position: start });
      } else {
        tokens.push({ type: 'identifier', value, position: start });
      }
      continue;
    }
    const operator = OPERATOR_TOKENS.find((op) => input.startsWith(op, i));
    if (operator !== undefined) {
      tokens.push({ type: 'operator', value: operator, position: i });
      i += operator.length;
      continue;
    }
    if (PUNCTUATION_TOKENS.has(ch)) {
      tokens.push({ type: 'punctuation', value: ch, position: i });
      i += 1;
      continue;
    }
    throw new ConditionExpressionError(`受控表达式包含不允许的字符 "${ch}"`, i);
  }
  tokens.push({ type: 'eof', value: '', position: input.length });
  return tokens;
}

class ExpressionParser {
  private index = 0;
  constructor(private readonly tokens: readonly ExpressionToken[]) {}

  private peek(): ExpressionToken {
    return this.tokens[this.index]!;
  }

  private next(): ExpressionToken {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  private matchOperator(...operators: string[]): string | undefined {
    const token = this.peek();
    if (token.type === 'operator' && operators.includes(token.value)) {
      this.index += 1;
      return token.value;
    }
    return undefined;
  }

  private expectPunctuation(value: string): void {
    const token = this.next();
    if (token.type !== 'punctuation' || token.value !== value) {
      throw new ConditionExpressionError(`期望 "${value}"，实际为 "${token.value || '结尾'}"`, token.position);
    }
  }

  parse(): ExpressionNode {
    const node = this.parseOr();
    const token = this.peek();
    if (token.type !== 'eof') {
      throw new ConditionExpressionError(`表达式存在多余内容 "${token.value}"`, token.position);
    }
    return node;
  }

  private parseOr(): ExpressionNode {
    let left = this.parseAnd();
    let op: string | undefined;
    while ((op = this.matchOperator('||')) !== undefined) {
      const right = this.parseAnd();
      left = { kind: 'binary', operator: op, left, right };
    }
    return left;
  }

  private parseAnd(): ExpressionNode {
    let left = this.parseEquality();
    let op: string | undefined;
    while ((op = this.matchOperator('&&')) !== undefined) {
      const right = this.parseEquality();
      left = { kind: 'binary', operator: op, left, right };
    }
    return left;
  }

  private parseEquality(): ExpressionNode {
    let left = this.parseComparison();
    let op: string | undefined;
    while ((op = this.matchOperator('===', '!==', '==', '!=')) !== undefined) {
      const right = this.parseComparison();
      left = { kind: 'binary', operator: op, left, right };
    }
    return left;
  }

  private parseComparison(): ExpressionNode {
    let left = this.parseAdditive();
    let op: string | undefined;
    while ((op = this.matchOperator('<', '<=', '>', '>=')) !== undefined) {
      const right = this.parseAdditive();
      left = { kind: 'binary', operator: op, left, right };
    }
    return left;
  }

  private parseAdditive(): ExpressionNode {
    let left = this.parseMultiplicative();
    let op: string | undefined;
    while ((op = this.matchOperator('+', '-')) !== undefined) {
      const right = this.parseMultiplicative();
      left = { kind: 'binary', operator: op, left, right };
    }
    return left;
  }

  private parseMultiplicative(): ExpressionNode {
    let left = this.parseUnary();
    let op: string | undefined;
    while ((op = this.matchOperator('*', '/', '%')) !== undefined) {
      const right = this.parseUnary();
      left = { kind: 'binary', operator: op, left, right };
    }
    return left;
  }

  private parseUnary(): ExpressionNode {
    const op = this.matchOperator('!', '-');
    if (op !== undefined) {
      return { kind: 'unary', operator: op as '!' | '-', operand: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExpressionNode {
    const token = this.next();
    if (token.type === 'number') {
      return { kind: 'literal', value: Number(token.value) };
    }
    if (token.type === 'string') {
      return { kind: 'literal', value: token.value };
    }
    if (token.type === 'boolean') {
      return { kind: 'literal', value: token.value === 'true' };
    }
    if (token.type === 'null') {
      return { kind: 'literal', value: null };
    }
    if (token.type === 'punctuation' && token.value === '(') {
      const expr = this.parseOr();
      this.expectPunctuation(')');
      return expr;
    }
    if (token.type === 'identifier') {
      if (token.value !== 'state') {
        throw new ConditionExpressionError(
          `受控表达式只能访问 state.* 字段，不能使用 "${token.value}"`,
          token.position,
        );
      }
      const path: string[] = [];
      while (this.peek().type === 'punctuation' && this.peek().value === '.') {
        this.next();
        const segment = this.next();
        if (segment.type !== 'identifier') {
          throw new ConditionExpressionError('state 路径后必须跟字段名', segment.position);
        }
        if (segment.value === 'constructor' || segment.value === '__proto__' || segment.value === 'prototype') {
          throw new ConditionExpressionError(`state 路径不允许访问 "${segment.value}"`, segment.position);
        }
        path.push(segment.value);
      }
      if (path.length === 0) {
        throw new ConditionExpressionError('state 后必须通过点号访问字段，如 state.fixRounds', token.position);
      }
      return { kind: 'stateRef', path };
    }
    throw new ConditionExpressionError(`意外的表达式标记 "${token.value || '结尾'}"`, token.position);
  }
}

/** Parses a controlled expression into an AST; throws ConditionExpressionError on invalid syntax. */
export function parseConditionExpression(input: string): ExpressionNode {
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new ConditionExpressionError('条件表达式不能为空');
  const tokens = tokenizeConditionExpression(trimmed);
  return new ExpressionParser(tokens).parse();
}

function readStatePath(state: Record<string, unknown>, path: readonly string[]): unknown {
  let current: unknown = state;
  for (const segment of path) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    if (Array.isArray(current)) return undefined;
    const record = current as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, segment)) return undefined;
    current = record[segment];
  }
  return current;
}

/** Evaluates a parsed controlled expression AST against state. */
export function evaluateExpressionNode(node: ExpressionNode, state: ConditionState): unknown {
  switch (node.kind) {
    case 'literal':
      return node.value;
    case 'stateRef':
      return readStatePath(state, node.path);
    case 'unary': {
      const operand = evaluateExpressionNode(node.operand, state);
      if (node.operator === '!') return !operand;
      if (typeof operand !== 'number') {
        throw new ConditionExpressionError('一元 "-" 只能用于数字');
      }
      return -operand;
    }
    case 'binary': {
      const left = evaluateExpressionNode(node.left, state);
      if (node.operator === '&&') {
        return Boolean(left) && Boolean(evaluateExpressionNode(node.right, state));
      }
      if (node.operator === '||') {
        return Boolean(left) || Boolean(evaluateExpressionNode(node.right, state));
      }
      const right = evaluateExpressionNode(node.right, state);
      switch (node.operator) {
        case '===':
          return left === right;
        case '!==':
          return left !== right;
        case '==':
          return left === right || (typeof left !== 'object' && typeof right !== 'object' && String(left) === String(right));
        case '!=':
          return !(left === right || (typeof left !== 'object' && typeof right !== 'object' && String(left) === String(right)));
        case '<':
          return compareOrdered(left, right, (a, b) => a < b);
        case '<=':
          return compareOrdered(left, right, (a, b) => a <= b);
        case '>':
          return compareOrdered(left, right, (a, b) => a > b);
        case '>=':
          return compareOrdered(left, right, (a, b) => a >= b);
        case '+':
          if (typeof left === 'string' || typeof right === 'string') return `${String(left)}${String(right)}`;
          return assertNumber(left, '+') + assertNumber(right, '+');
        case '-':
          return assertNumber(left, '-') - assertNumber(right, '-');
        case '*':
          return assertNumber(left, '*') * assertNumber(right, '*');
        case '/': {
          const divisor = assertNumber(right, '/');
          if (divisor === 0) throw new ConditionExpressionError('表达式除数为 0');
          return assertNumber(left, '/') / divisor;
        }
        case '%': {
          const divisor = assertNumber(right, '%');
          if (divisor === 0) throw new ConditionExpressionError('表达式除数为 0');
          return assertNumber(left, '%') % divisor;
        }
        default:
          throw new ConditionExpressionError(`不支持的运算符 "${node.operator}"`);
      }
    }
  }
}

function assertNumber(value: unknown, operator: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConditionExpressionError(`运算符 "${operator}" 需要数字操作数`);
  }
  return value;
}

function compareOrdered(
  left: unknown,
  right: unknown,
  compare: (a: number | string, b: number | string) => boolean,
): boolean {
  if (typeof left === 'number' && typeof right === 'number') return compare(left, right);
  if (typeof left === 'string' && typeof right === 'string') return compare(left, right);
  return false;
}

export interface CompiledCondition {
  readonly source: string;
  readonly kind: 'named' | 'expression';
  readonly named?: NamedCondition;
  readonly ast?: ExpressionNode;
}

/**
 * Compiles a `when` condition string into either a named condition or a safe
 * expression AST. Throws ConditionExpressionError when invalid.
 */
export function compileCondition(source: string): CompiledCondition {
  const trimmed = source.trim();
  if (isNamedCondition(trimmed)) {
    return { source: trimmed, kind: 'named', named: trimmed };
  }
  const ast = parseConditionExpression(trimmed);
  return { source: trimmed, kind: 'expression', ast };
}

/** Evaluates a compiled condition against workflow state. */
export function evaluateCondition(condition: CompiledCondition, state: ConditionState): boolean {
  if (condition.kind === 'named') {
    return evaluateNamedCondition(condition.named!, conditionContextFromState(state));
  }
  return Boolean(evaluateExpressionNode(condition.ast!, state));
}

/** Evaluates a raw condition source string against state (compiles first). */
export function evaluateConditionSource(source: string, state: ConditionState): boolean {
  return evaluateCondition(compileCondition(source), state);
}

/** Validates a condition string and returns a readable error message when invalid. */
export function describeConditionError(source: string): string | undefined {
  try {
    compileCondition(source);
    return undefined;
  } catch (error) {
    return error instanceof ConditionExpressionError ? error.message : String(error);
  }
}


/** Lists top-level `state.<key>` roots referenced by a compiled condition expression. */
export function listStateReferenceRoots(source: string): string[] {
  const compiled = compileCondition(source);
  if (compiled.kind !== 'expression' || compiled.ast === undefined) return [];
  const roots = new Set<string>();
  const visit = (node: ExpressionNode): void => {
    switch (node.kind) {
      case 'literal':
        return;
      case 'stateRef':
        if (node.path[0] !== undefined) roots.add(node.path[0]);
        return;
      case 'unary':
        visit(node.operand);
        return;
      case 'binary':
        visit(node.left);
        visit(node.right);
        return;
    }
  };
  visit(compiled.ast);
  return [...roots];
}
