/**
 * RFC 6902 JSON Patch implementation with size/path limits plus a deterministic
 * normalized JSON diff (Design §5.7). Used by `propose_spec_patch`; no
 * arbitrary code or prototype-touching paths are ever allowed.
 */

export type JsonPatchOperation =
  | { readonly op: 'add'; readonly path: string; readonly value: unknown }
  | { readonly op: 'remove'; readonly path: string }
  | { readonly op: 'replace'; readonly path: string; readonly value: unknown }
  | { readonly op: 'move'; readonly path: string; readonly from: string }
  | { readonly op: 'copy'; readonly path: string; readonly from: string }
  | { readonly op: 'test'; readonly path: string; readonly value: unknown };

export interface JsonPatchLimits {
  readonly maxOperations: number;
  readonly maxPatchBytes: number;
  readonly maxPathLength: number;
  readonly maxPathDepth: number;
  /** When provided, the first pointer segment must be one of these keys. */
  readonly allowedRootKeys?: readonly string[];
  /** Disallowed property names at any depth (prototype pollution guard). */
  readonly forbiddenKeys?: readonly string[];
}

export const DEFAULT_JSON_PATCH_LIMITS: JsonPatchLimits = {
  maxOperations: 200,
  maxPatchBytes: 128 * 1024,
  maxPathLength: 512,
  maxPathDepth: 16,
  forbiddenKeys: ['__proto__', 'prototype', 'constructor'],
};

export type JsonPatchErrorCode =
  | 'invalid_patch'
  | 'patch_too_large'
  | 'too_many_operations'
  | 'path_not_allowed'
  | 'path_too_deep'
  | 'path_too_long'
  | 'invalid_pointer'
  | 'path_missing'
  | 'target_missing'
  | 'array_index_invalid'
  | 'test_failed'
  | 'move_into_child'
  | 'not_json';

export class JsonPatchError extends Error {
  readonly code: JsonPatchErrorCode;
  readonly path?: string;
  constructor(code: JsonPatchErrorCode, message: string, path?: string) {
    super(path === undefined ? message : `${message}（路径 ${path}）`);
    this.name = 'JsonPatchError';
    this.code = code;
    if (path !== undefined) this.path = path;
  }
}

const OP_NAMES = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test']);
const ALLOWED_OP_FIELDS: Record<string, readonly string[]> = {
  add: ['op', 'path', 'value'],
  remove: ['op', 'path'],
  replace: ['op', 'path', 'value'],
  move: ['op', 'path', 'from'],
  copy: ['op', 'path', 'from'],
  test: ['op', 'path', 'value'],
};

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function assertJsonValue(value: unknown, path: string, seen: Set<object> = new Set()): void {
  if (value === null) return;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return;
    case 'number':
      if (!Number.isFinite(value)) {
        throw new JsonPatchError('not_json', `补丁值包含非有限数字：${String(value)}`, path);
      }
      return;
    case 'object': {
      if (seen.has(value)) {
        throw new JsonPatchError('not_json', '补丁值存在循环引用', path);
      }
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          value.forEach((item, index) => assertJsonValue(item, `${path}[${index}]`, seen));
          return;
        }
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
          throw new JsonPatchError('not_json', '补丁值必须只包含纯 JSON 对象', path);
        }
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
          assertJsonValue(entry, `${path}.${key}`, seen);
        }
        return;
      } finally {
        seen.delete(value);
      }
    }
    default:
      throw new JsonPatchError(
        'not_json',
        `补丁值包含不可序列化的 ${typeof value} 类型`,
        path,
      );
  }
}

/** Decodes a JSON Pointer (RFC 6901) into tokens; rejects invalid escapes. */
export function parseJsonPointer(pointer: string): string[] {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) {
    throw new JsonPatchError('invalid_pointer', `JSON Pointer 必须以 / 开头：${JSON.stringify(pointer)}`);
  }
  return pointer
    .slice(1)
    .split('/')
    .map((raw) => {
      let token = '';
      for (let index = 0; index < raw.length; index += 1) {
        const ch = raw[index]!;
        if (ch === '~') {
          const next = raw[index + 1];
          if (next === '0') token += '~';
          else if (next === '1') token += '/';
          else {
            throw new JsonPatchError(
              'invalid_pointer',
              `JSON Pointer 含无效转义：${JSON.stringify(pointer)}`,
            );
          }
          index += 1;
        } else {
          token += ch;
        }
      }
      return token;
    });
}

/** Escapes a token for inclusion in a JSON Pointer. */
export function escapeJsonPointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

function validatePointer(
  pointer: unknown,
  limits: JsonPatchLimits,
  options: { readonly allowRoot: boolean },
): string[] {
  if (typeof pointer !== 'string') {
    throw new JsonPatchError('invalid_patch', 'path/from 必须是字符串');
  }
  if (pointer.length > limits.maxPathLength) {
    throw new JsonPatchError(
      'path_too_long',
      `路径长度 ${pointer.length} 超过上限 ${limits.maxPathLength}`,
      pointer,
    );
  }
  const tokens = parseJsonPointer(pointer);
  if (tokens.length === 0 && !options.allowRoot) {
    throw new JsonPatchError('path_not_allowed', '不允许直接替换或操作根文档', pointer);
  }
  if (tokens.length > limits.maxPathDepth) {
    throw new JsonPatchError(
      'path_too_deep',
      `路径深度 ${tokens.length} 超过上限 ${limits.maxPathDepth}`,
      pointer,
    );
  }
  const forbidden = new Set(limits.forbiddenKeys ?? []);
  for (const token of tokens) {
    if (forbidden.has(token)) {
      throw new JsonPatchError('path_not_allowed', `路径包含禁止的字段名 ${JSON.stringify(token)}`, pointer);
    }
  }
  if (limits.allowedRootKeys !== undefined) {
    const rootKey = tokens[0];
    if (rootKey === undefined || !limits.allowedRootKeys.includes(rootKey)) {
      throw new JsonPatchError(
        'path_not_allowed',
        `路径根字段 ${JSON.stringify(rootKey ?? '')} 不在允许白名单（${limits.allowedRootKeys.join(', ')}）`,
        pointer,
      );
    }
  }
  return tokens;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseArrayIndex(token: string, length: number, allowAppend: boolean): number | '-' {
  if (token === '-') {
    if (!allowAppend) {
      throw new JsonPatchError('array_index_invalid', '该操作不允许使用数组追加下标 -');
    }
    return '-';
  }
  if (!/^(?:0|[1-9]\d*)$/.test(token)) {
    throw new JsonPatchError('array_index_invalid', `无效的数组下标 ${JSON.stringify(token)}`);
  }
  const index = Number(token);
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new JsonPatchError('array_index_invalid', `无效的数组下标 ${JSON.stringify(token)}`);
  }
  if (allowAppend) {
    if (index > length) {
      throw new JsonPatchError(
        'array_index_invalid',
        `数组下标 ${index} 超过长度 ${length}（add 允许 0..length）`,
      );
    }
  } else if (index >= length) {
    throw new JsonPatchError('target_missing', `数组下标 ${index} 不存在（长度 ${length}）`);
  }
  return index;
}

function getAtTokens(document: unknown, tokens: readonly string[]): unknown {
  let current: unknown = document;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (Array.isArray(current)) {
      const arrayIndex = parseArrayIndex(token, current.length, false);
      current = current[arrayIndex as number];
    } else if (isPlainObject(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, token)) {
        throw new JsonPatchError('path_missing', '路径不存在', `/${tokens.slice(0, index + 1).join('/')}`);
      }
      current = current[token];
    } else {
      throw new JsonPatchError('path_missing', '路径中途遇到非容器值', `/${tokens.slice(0, index + 1).join('/')}`);
    }
  }
  return current;
}

function resolveParent(
  document: unknown,
  tokens: readonly string[],
): { readonly parent: unknown; readonly token: string } {
  if (tokens.length === 0) {
    throw new JsonPatchError('path_not_allowed', '不能在根文档上执行该操作');
  }
  const parentTokens = tokens.slice(0, -1);
  const parent = getAtTokens(document, parentTokens);
  return { parent, token: tokens[tokens.length - 1]! };
}

function applyAdd(document: unknown, tokens: readonly string[], value: unknown): void {
  const { parent, token } = resolveParent(document, tokens);
  if (Array.isArray(parent)) {
    const index = parseArrayIndex(token, parent.length, true);
    if (index === '-') parent.push(value);
    else parent.splice(index, 0, value);
    return;
  }
  if (isPlainObject(parent)) {
    parent[token] = value;
    return;
  }
  throw new JsonPatchError('path_missing', 'add 的父容器不是对象或数组');
}

function applyRemove(document: unknown, tokens: readonly string[]): unknown {
  const { parent, token } = resolveParent(document, tokens);
  if (Array.isArray(parent)) {
    const index = parseArrayIndex(token, parent.length, false) as number;
    return parent.splice(index, 1)[0];
  }
  if (isPlainObject(parent)) {
    if (!Object.prototype.hasOwnProperty.call(parent, token)) {
      throw new JsonPatchError('target_missing', 'remove 目标不存在');
    }
    const removed = parent[token];
    delete parent[token];
    return removed;
  }
  throw new JsonPatchError('path_missing', 'remove 的父容器不是对象或数组');
}

function applyReplace(document: unknown, tokens: readonly string[], value: unknown): void {
  const { parent, token } = resolveParent(document, tokens);
  if (Array.isArray(parent)) {
    const index = parseArrayIndex(token, parent.length, false) as number;
    parent[index] = value;
    return;
  }
  if (isPlainObject(parent)) {
    if (!Object.prototype.hasOwnProperty.call(parent, token)) {
      throw new JsonPatchError('target_missing', 'replace 目标不存在');
    }
    parent[token] = value;
    return;
  }
  throw new JsonPatchError('path_missing', 'replace 的父容器不是对象或数组');
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => deepEqual(item, right[index]))
    );
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    for (let index = 0; index < leftKeys.length; index += 1) {
      const key = leftKeys[index]!;
      if (key !== rightKeys[index]) return false;
      if (!deepEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Validates raw patch input (operations, limits, paths) and returns a
 * normalized copy. Throws JsonPatchError with a readable message/code.
 */
export function validateJsonPatchOperations(
  input: unknown,
  limitsInput: Partial<JsonPatchLimits> = {},
): JsonPatchOperation[] {
  const limits: JsonPatchLimits = { ...DEFAULT_JSON_PATCH_LIMITS, ...limitsInput };
  if (!Array.isArray(input)) {
    throw new JsonPatchError('invalid_patch', '补丁必须是操作数组');
  }
  if (input.length === 0) {
    throw new JsonPatchError('invalid_patch', '补丁至少需要 1 个操作');
  }
  if (input.length > limits.maxOperations) {
    throw new JsonPatchError(
      'too_many_operations',
      `补丁操作数 ${input.length} 超过上限 ${limits.maxOperations}`,
    );
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(input);
  } catch {
    throw new JsonPatchError('invalid_patch', '补丁无法序列化为 JSON');
  }
  if (Buffer.byteLength(encoded, 'utf8') > limits.maxPatchBytes) {
    throw new JsonPatchError(
      'patch_too_large',
      `补丁大小 ${Buffer.byteLength(encoded, 'utf8')} 字节超过上限 ${limits.maxPatchBytes}`,
    );
  }
  const operations: JsonPatchOperation[] = [];
  input.forEach((raw, index) => {
    if (!isPlainObject(raw)) {
      throw new JsonPatchError('invalid_patch', `patch[${index}] 必须是对象`);
    }
    const op = raw.op;
    if (typeof op !== 'string' || !OP_NAMES.has(op)) {
      throw new JsonPatchError('invalid_patch', `patch[${index}].op 不支持：${JSON.stringify(op)}`);
    }
    const allowedFields = ALLOWED_OP_FIELDS[op]!;
    const extra = Object.keys(raw).filter((key) => !allowedFields.includes(key));
    if (extra.length > 0) {
      throw new JsonPatchError(
        'invalid_patch',
        `patch[${index}] 包含不允许的字段：${extra.join(', ')}`,
      );
    }
    const pathTokens = validatePointer(raw.path, limits, { allowRoot: false });
    const requiresValue = op === 'add' || op === 'replace' || op === 'test';
    const requiresFrom = op === 'move' || op === 'copy';
    if (requiresValue) {
      if (!Object.prototype.hasOwnProperty.call(raw, 'value')) {
        throw new JsonPatchError('invalid_patch', `patch[${index}] 的 ${op} 操作必须包含 value`);
      }
      assertJsonValue(raw.value, String(raw.path));
    }
    if (requiresFrom) {
      if (typeof raw.from !== 'string') {
        throw new JsonPatchError('invalid_patch', `patch[${index}] 的 ${op} 操作必须包含 from`);
      }
      validatePointer(raw.from, limits, { allowRoot: false });
    }
    switch (op) {
      case 'add':
        operations.push({ op: 'add', path: raw.path as string, value: cloneJson(raw.value) });
        break;
      case 'remove':
        operations.push({ op: 'remove', path: raw.path as string });
        break;
      case 'replace':
        operations.push({ op: 'replace', path: raw.path as string, value: cloneJson(raw.value) });
        break;
      case 'move':
        operations.push({ op: 'move', path: raw.path as string, from: raw.from as string });
        break;
      case 'copy':
        operations.push({ op: 'copy', path: raw.path as string, from: raw.from as string });
        break;
      case 'test':
        operations.push({ op: 'test', path: raw.path as string, value: cloneJson(raw.value) });
        break;
    }
    void pathTokens;
  });
  return operations;
}

/**
 * Applies a validated patch to a deep copy of `document`. The input document
 * is never mutated; any failure throws JsonPatchError and leaves the caller's
 * base untouched.
 */
export function applyJsonPatch<T>(
  document: T,
  patchInput: unknown,
  limitsInput: Partial<JsonPatchLimits> = {},
): T {
  const limits: JsonPatchLimits = { ...DEFAULT_JSON_PATCH_LIMITS, ...limitsInput };
  const operations = validateJsonPatchOperations(patchInput, limits);
  const working = cloneJson(document);
  if (!isPlainObject(working) && !Array.isArray(working)) {
    throw new JsonPatchError('invalid_patch', '目标文档必须是对象或数组');
  }
  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index]!;
    try {
      const targetTokens = validatePointer(operation.path, limits, { allowRoot: false });
      switch (operation.op) {
        case 'add':
          applyAdd(working, targetTokens, cloneJson(operation.value));
          break;
        case 'remove':
          applyRemove(working, targetTokens);
          break;
        case 'replace':
          applyReplace(working, targetTokens, cloneJson(operation.value));
          break;
        case 'move': {
          const fromTokens = validatePointer(operation.from, limits, { allowRoot: false });
          if (operation.path === operation.from) {
            // RFC6902: `from` must exist even for a same-location move.
            getAtTokens(working, fromTokens);
            break;
          }
          if (operation.path.startsWith(`${operation.from}/`)) {
            throw new JsonPatchError('move_into_child', 'move 目标不能是 from 的子路径');
          }
          const value = applyRemove(working, fromTokens);
          applyAdd(working, targetTokens, value);
          break;
        }
        case 'copy': {
          const fromTokens = validatePointer(operation.from, limits, { allowRoot: false });
          const value = cloneJson(getAtTokens(working, fromTokens));
          applyAdd(working, targetTokens, value);
          break;
        }
        case 'test': {
          const actual = getAtTokens(working, targetTokens);
          if (!deepEqual(actual, operation.value)) {
            throw new JsonPatchError(
              'test_failed',
              `test 操作不匹配：期望 ${JSON.stringify(operation.value)}，实际 ${JSON.stringify(actual)}`,
              operation.path,
            );
          }
          break;
        }
      }
    } catch (error) {
      if (error instanceof JsonPatchError) {
        throw new JsonPatchError(error.code, `patch[${index}] 失败：${error.message}`, error.path);
      }
      throw error;
    }
  }
  return working as T;
}

/**
 * Computes a deterministic normalized JSON Patch-style diff between two JSON
 * values. Object keys are visited in sorted order (removed, added, changed);
 * arrays that differ are replaced as a whole. Used for `spec_revisions.diff`.
 */
export function computeNormalizedJsonDiff(
  base: unknown,
  next: unknown,
  options: { readonly maxOperations?: number } = {},
): JsonPatchOperation[] {
  const maxOperations = options.maxOperations ?? 1000;
  const operations: JsonPatchOperation[] = [];
  const visit = (left: unknown, right: unknown, pointer: string): void => {
    if (deepEqual(left, right)) return;
    if (isPlainObject(left) && isPlainObject(right)) {
      const leftKeys = Object.keys(left);
      const rightKeys = Object.keys(right);
      const rightSet = new Set(rightKeys);
      const leftSet = new Set(leftKeys);
      for (const key of leftKeys.filter((candidate) => !rightSet.has(candidate)).sort()) {
        operations.push({
          op: 'remove',
          path: `${pointer}/${escapeJsonPointerToken(key)}`,
        });
      }
      for (const key of rightKeys.filter((candidate) => !leftSet.has(candidate)).sort()) {
        operations.push({
          op: 'add',
          path: `${pointer}/${escapeJsonPointerToken(key)}`,
          value: cloneJson(right[key]),
        });
      }
      for (const key of leftKeys.filter((candidate) => rightSet.has(candidate)).sort()) {
        visit(left[key], right[key], `${pointer}/${escapeJsonPointerToken(key)}`);
      }
      if (operations.length > maxOperations) {
        throw new JsonPatchError(
          'too_many_operations',
          `规范化 diff 操作数超过上限 ${maxOperations}`,
        );
      }
      return;
    }
    operations.push({ op: 'replace', path: pointer, value: cloneJson(right) });
    if (operations.length > maxOperations) {
      throw new JsonPatchError(
        'too_many_operations',
        `规范化 diff 操作数超过上限 ${maxOperations}`,
      );
    }
  };
  visit(base, next, '');
  return operations;
}

/** Renders normalized diff operations as readable `- / +` lines. */
export function renderJsonDiffText(operations: readonly JsonPatchOperation[]): string {
  const lines: string[] = [];
  for (const operation of operations) {
    switch (operation.op) {
      case 'add':
        lines.push(`+ ${operation.path} = ${JSON.stringify(operation.value)}`);
        break;
      case 'remove':
        lines.push(`- ${operation.path}`);
        break;
      case 'replace':
        lines.push(`~ ${operation.path} = ${JSON.stringify(operation.value)}`);
        break;
      case 'move':
        lines.push(`> ${operation.from} -> ${operation.path}`);
        break;
      case 'copy':
        lines.push(`= ${operation.from} -> ${operation.path}`);
        break;
      case 'test':
        lines.push(`? ${operation.path} == ${JSON.stringify(operation.value)}`);
        break;
    }
  }
  return lines.join('\n');
}
