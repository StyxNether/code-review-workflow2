/**
 * Serializes a JSON-compatible value with deterministic object key ordering.
 *
 * Object keys are sorted by UTF-16 code unit, array order is preserved, and
 * object properties whose value is `undefined` are omitted (matching
 * `JSON.stringify`). Values outside the JSON data model throw instead of
 * producing ambiguous output.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set<object>());
}

function serialize(value: unknown, seen: Set<object>): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError('canonicalJson: non-finite numbers are not JSON-serializable');
      }
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'object':
      return serializeObject(value, seen);
    default:
      throw new TypeError(`canonicalJson: unsupported value of type ${typeof value}`);
  }
}

function serializeObject(value: object, seen: Set<object>): string {
  if (seen.has(value)) {
    throw new TypeError('canonicalJson: circular reference');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item: unknown) => {
        if (item === undefined) {
          throw new TypeError('canonicalJson: undefined is not allowed in an array');
        }
        return serialize(item, seen);
      });
      return `[${items.join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries = keys.map((key) => `${JSON.stringify(key)}:${serialize(record[key], seen)}`);
    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}
