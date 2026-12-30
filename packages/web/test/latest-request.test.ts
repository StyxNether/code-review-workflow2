import { describe, expect, it } from 'vitest';
import { createLatestRequestGate } from '../src/latest-request';

describe('latest request gate', () => {
  it('only treats the most recent sequence as current', () => {
    const gate = createLatestRequestGate();
    const first = gate.next();
    expect(gate.isCurrent(first)).toBe(true);
    const second = gate.next();
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
  });

  it('invalidates in-flight requests on filter change or unmount', () => {
    const gate = createLatestRequestGate();
    const seq = gate.next();
    gate.invalidate();
    expect(gate.isCurrent(seq)).toBe(false);
    expect(gate.isCurrent(0)).toBe(false);
  });
});
