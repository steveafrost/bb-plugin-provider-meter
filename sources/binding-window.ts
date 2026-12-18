/**
 * Pick the quota window a plan is most likely to hit next.
 *
 * A provider can publish several percentages at once — Codex's five-hour and
 * weekly limits, OpenCode's rolling, weekly and monthly windows, Antigravity's
 * five-hour and weekly limits — and each is a share of its own ceiling. The
 * highest percentage is the one with the least room left, so it is the limit
 * the next requests will meet first.
 *
 * Choosing by reset date instead hid an exhausted five-hour window behind a
 * healthy weekly one: the meter read "82% left" while every request was already
 * getting a 429.
 *
 * On equal percentages the earlier reset wins, so the choice stays stable
 * across readings and matches the window that clears first.
 */
export type BindingWindow = {
  resetsAt: string | null;
};

export function bindingWindow<T extends BindingWindow>(
  windows: readonly T[],
  percentOf: (window: T) => number,
): T {
  if (windows.length === 0) throw new Error('bindingWindow needs at least one window');
  return windows.reduce((best, candidate) => {
    const candidatePercent = percentOf(candidate);
    const bestPercent = percentOf(best);
    if (candidatePercent !== bestPercent) {
      return candidatePercent > bestPercent ? candidate : best;
    }
    return resetTime(candidate.resetsAt) < resetTime(best.resetsAt) ? candidate : best;
  });
}

function resetTime(resetsAt: string | null): number {
  if (resetsAt === null) return Infinity;
  const at = Date.parse(resetsAt);
  return Number.isNaN(at) ? Infinity : at;
}
