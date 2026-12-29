import { describe, expect, it } from 'vitest';
import { CLI_PACKAGE_NAME } from '../src/index.js';

describe('@crw2/cli scaffold', () => {
  it('exposes its package name', () => {
    expect(CLI_PACKAGE_NAME).toBe('@crw2/cli');
  });
});
