export interface LatestRequestGate {
  /** Starts a new request and returns its sequence token. */
  next(): number;
  /** True only while `seq` is the most recently started request. */
  isCurrent(seq: number): boolean;
  /** Invalidates all in-flight requests (filter change, unmount, run switch). */
  invalidate(): void;
}

/**
 * Monotonic request gate so slower earlier responses cannot overwrite newer
 * page state (search/filter switches, polling races, prop changes).
 */
export function createLatestRequestGate(): LatestRequestGate {
  let current = 0;
  return {
    next() {
      current += 1;
      return current;
    },
    isCurrent(seq: number) {
      return seq === current;
    },
    invalidate() {
      current += 1;
    },
  };
}
