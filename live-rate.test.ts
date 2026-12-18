import { describe, expect, it } from 'vitest';
import {
  charsInDelta,
  createLiveRateTracker,
  createLiveRateWindow,
  providerLabel,
  type LiveDeltaRow,
} from './live-rate.js';

describe('live tokens per second', () => {
  it('counts characters as code points rather than UTF-16 units', () => {
    expect(charsInDelta('four')).toBe(4);
    expect(charsInDelta('a😀')).toBe(2);
    expect(charsInDelta(undefined)).toBe(0);
  });

  it('names a provider id for the display label', () => {
    expect(providerLabel('opencode-go')).toBe('OpenCode Go');
    expect(providerLabel('vercel-token-pass')).toBe('Vercel Token Pass');
    expect(providerLabel('codex')).toBe('ChatGPT / Codex');
    expect(providerLabel('antigravity')).toBe('Antigravity (Gemini)');
    expect(providerLabel('pi')).toBe('Pi');
    expect(providerLabel('claude-code')).toBe('Claude');
    expect(providerLabel('acp-hermes-forge')).toBe('Forge (Hermes)');
    expect(providerLabel('acp-omp')).toBe('OMP');
    expect(providerLabel('')).toBe('Unknown');
  });

  it('keeps each provider rate separate while the total stays their sum', () => {
    const window = createLiveRateWindow(2_000, 60_000);
    window.record(10_000, 40, 10_000, 'pi');
    window.record(10_000, 80, 10_000, 'codex');

    expect(window.tokensPerSecond(10_000, 'pi')).toBeCloseTo(5);
    expect(window.tokensPerSecond(10_000, 'codex')).toBeCloseTo(10);
    expect(window.tokensPerSecond(10_000)).toBeCloseTo(15);
    expect(window.averageTokensPerSecond(10_000, 'pi')).toBeCloseTo(5);
    expect(window.averageTokensPerSecond(10_000, 'codex')).toBeCloseTo(10);
  });

  it('turns characters over the trailing window into tokens per second', () => {
    const window = createLiveRateWindow(2_000);
    window.record(9_000, 80, 10_000);
    // 80 chars / 4 chars per token / 2 seconds.
    expect(window.tokensPerSecond(10_000)).toBeCloseTo(10);
    // The rate covers the fixed two-second window, then drops to zero as soon
    // as the only sample falls out of it.
    expect(window.tokensPerSecond(10_999)).toBeCloseTo(10);
    expect(window.tokensPerSecond(11_001)).toBe(0);
  });

  it('keeps the average over the longer window while the live rate drops to zero', () => {
    const window = createLiveRateWindow(2_000, 60_000);
    window.record(10_000, 80, 10_000);

    // Live has a fixed two-second window; the average stretches over however
    // much time has actually been observed, capped at one minute.
    expect(window.tokensPerSecond(10_000)).toBeCloseTo(10);
    expect(window.averageTokensPerSecond(10_000)).toBeCloseTo(10);
    expect(window.tokensPerSecond(30_000)).toBe(0);
    expect(window.averageTokensPerSecond(30_000)).toBeCloseTo(1);
    expect(window.averageTokensPerSecond(70_000)).toBe(0);
  });

  it('baselines an active thread without counting its full history', async () => {
    const rows: LiveDeltaRow[] = [
      { seq: 1, createdAt: 1_000, chars: 4_000 },
      { seq: 2, createdAt: 10_500, chars: 40 },
    ];
    const tracker = createLiveRateTracker({
      listActiveThreads: async () => [{ id: 'thread-a', providerId: 'pi' }],
      listEvents: async ({ order, afterSeq, limit }) => {
        if (order === 'desc') return [...rows].reverse().slice(0, limit);
        return rows.filter(row => afterSeq === undefined || row.seq > afterSeq).slice(0, limit);
      },
    }, { now: () => 11_000, averageWindowMs: 10_000 });

    const snapshot = await tracker.refresh();
    expect(snapshot.tokensPerSecond).toBeCloseTo(5);
    expect(snapshot.averageTokensPerSecond).toBeCloseTo(5);
    expect(snapshot.windowMs).toBe(2_000);
  });

  it('adds only new events after the cursor and lets old ones expire', async () => {
    const rows: LiveDeltaRow[] = [
      { seq: 1, createdAt: 10_500, chars: 40 },
    ];
    let nowMs = 11_000;
    const calls: Array<number | undefined> = [];
    const tracker = createLiveRateTracker({
      listActiveThreads: async () => [{ id: 'thread-a', providerId: 'pi' }],
      listEvents: async ({ order, afterSeq, limit }) => {
        calls.push(afterSeq);
        if (order === 'desc') return [...rows].reverse().slice(0, limit);
        return rows.filter(row => afterSeq === undefined || row.seq > afterSeq).slice(0, limit);
      },
    }, { now: () => nowMs });

    await tracker.refresh();
    rows.push({ seq: 2, createdAt: 11_500, chars: 80 });
    nowMs = 12_000;
    expect((await tracker.refresh()).tokensPerSecond).toBeCloseTo(15);
    expect(calls).toContain(1);

    // The first sample falls out of the two-second window; only seq 2 remains
    // live, while the longer average still spans the observed 2.5 seconds.
    nowMs = 13_000;
    const later = await tracker.refresh();
    expect(later.tokensPerSecond).toBeCloseTo(10);
    expect(later.averageTokensPerSecond).toBeCloseTo(12);
  });

  it('groups live and average rates by the provider each active thread runs', async () => {
    const rowsByThread: Record<string, LiveDeltaRow[]> = {
      'thread-a': [{ seq: 1, createdAt: 10_000, chars: 40 }],
      'thread-b': [{ seq: 1, createdAt: 10_000, chars: 80 }],
    };
    const tracker = createLiveRateTracker({
      listActiveThreads: async () => [
        { id: 'thread-a', providerId: 'pi' },
        { id: 'thread-b', providerId: 'codex' },
      ],
      listEvents: async ({ threadId, order, afterSeq, limit }) => {
        const rows = rowsByThread[threadId] ?? [];
        if (order === 'desc') return [...rows].reverse().slice(0, limit);
        return rows.filter(row => afterSeq === undefined || row.seq > afterSeq).slice(0, limit);
      },
    }, { now: () => 10_000 });

    const snapshot = await tracker.refresh();
    expect(snapshot.tokensPerSecond).toBeCloseTo(15);
    expect(snapshot.providers).toEqual([
      { providerId: 'codex', tokensPerSecond: 10, averageTokensPerSecond: 10 },
      { providerId: 'pi', tokensPerSecond: 5, averageTokensPerSecond: 5 },
    ]);
  });
});
