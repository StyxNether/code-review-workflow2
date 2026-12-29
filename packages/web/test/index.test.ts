import { describe, expect, it } from 'vitest';
import { WEB_PACKAGE_NAME } from '../src/index.js';

describe('@crw2/web scaffold', () => {
  it('exposes its package name', () => {
    expect(WEB_PACKAGE_NAME).toBe('@crw2/web');
  });
});
