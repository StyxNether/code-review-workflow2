export type TabMoveKey = 'ArrowRight' | 'ArrowLeft' | 'Home' | 'End';

/**
 * Maps a roving-tablist key to the next tab index (wrapping at both ends).
 * Returns null for keys the tablist does not handle.
 */
export function nextTabIndex(currentIndex: number, key: string, count: number): number | null {
  if (count <= 0) return null;
  const index = Math.min(Math.max(currentIndex, 0), count - 1);
  if (key === 'ArrowRight') return (index + 1) % count;
  if (key === 'ArrowLeft') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}
