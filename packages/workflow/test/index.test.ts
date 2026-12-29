import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../../vendor/agent-protocol/src/index.js';
import { CORE_PACKAGE_NAME } from '../../../vendor/agent-core/src/index.js';
import { WORKFLOW_PACKAGE_NAME } from '../src/index.js';

describe('@crw2/workflow scaffold', () => {
  it('exposes its package name', () => {
    expect(WORKFLOW_PACKAGE_NAME).toBe('@crw2/workflow');
  });

  it('can consume the vendored core and protocol sources', () => {
    expect(CORE_PACKAGE_NAME).toBe('@cra2/core');
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
});
