// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { readOpenrouterCredits } from './sources/openrouter-credits.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const authOf = (init?: RequestInit): string | null =>
  (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;

describe('readOpenrouterCredits', () => {
  it('reads the provider credit pool and carries its denominator', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('https://openrouter.ai/api/v1/credits');
      return json({ data: { total_credits: 100.5, total_usage: 25.75 } });
    }) as unknown as typeof fetch;
    const result = await readOpenrouterCredits({ key: 'or_key' }, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.usedPercent).toBeCloseTo(25.75 / 100.5 * 100, 6);
    expect(result.measure.spentUsd).toBeCloseTo(25.75, 5);
    expect(result.measure.remainingUsd).toBeCloseTo(74.75, 5);
    expect(result.measure.allowanceUsd).toBe(100.5);
    expect(result.measure.percentOfAllowance).toBe(false);
    expect(result.measure.daily).toEqual([]);
    expect(result.measure.resetsAt).toBeNull();
  });

  it('refuses a non-positive credit pool instead of dividing by zero', async () => {
    const request = vi.fn(async () => json({ data: { total_credits: 0, total_usage: 10 } })) as unknown as typeof fetch;
    expect(await readOpenrouterCredits({ key: 'or_key' }, request))
      .toEqual({ ok: false, reason: 'unavailable' });
  });

  it('falls back to /key when /credits returns 403 and derives a limit share', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/credits')) return json({}, 403);
      if (url.endsWith('/key')) {
        return json({ data: { limit: 50, limit_remaining: 20, usage: 30 } });
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;
    const result = await readOpenrouterCredits({ key: 'or_inference' }, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.usedPercent).toBeCloseTo(60, 5);
    expect(result.measure.spentUsd).toBeCloseTo(30, 5);
    expect(result.measure.remainingUsd).toBeCloseTo(20, 5);
    expect(result.measure.allowanceUsd).toBe(50);
    expect(result.measure.percentOfAllowance).toBe(false);
  });

  it('uses usage over limit when limit_remaining is absent', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith('/credits')
        ? json({}, 401)
        : json({ data: { limit: 80, limit_remaining: null, usage: 40 } })
    )) as unknown as typeof fetch;
    const result = await readOpenrouterCredits({ key: 'or_key' }, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.usedPercent).toBeCloseTo(50, 5);
    expect(result.measure.remainingUsd).toBeCloseTo(40, 5);
    expect(result.measure.spentUsd).toBeCloseTo(40, 5);
  });

  it('hints at the key type when /credits is refused and /key has no limit', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith('/credits')
        ? json({}, 403)
        : json({ data: { limit: null, limit_remaining: null, usage: 2 } })
    )) as unknown as typeof fetch;
    const result = await readOpenrouterCredits({ key: 'or_key' }, request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unavailable');
    expect(result.hint).toMatch(/\/credits/);
    expect(result.hint).toMatch(/management key/i);
  });

  it('returns unauthenticated when both endpoints reject the key', async () => {
    const request = vi.fn(async () => json({}, 401)) as unknown as typeof fetch;
    expect(await readOpenrouterCredits({ key: 'or_bad' }, request))
      .toEqual({ ok: false, reason: 'unauthenticated' });
  });

  it('tries the configured key before discovered fallbacks', async () => {
    const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/credits')) {
        return authOf(init) === 'Bearer or_bad'
          ? json({}, 401)
          : json({ data: { total_credits: 10, total_usage: 5 } });
      }
      return json({}, 401);
    }) as unknown as typeof fetch;
    const result = await readOpenrouterCredits(
      { key: ' or_bad ', fallbackKeys: ['or_good', 'or_good', ' '] },
      request,
    );
    expect(result.ok).toBe(true);
    const calls = (request as unknown as { mock: { calls: [string, RequestInit][] } })
      .mock.calls.filter(([url]) => url.endsWith('/credits'));
    expect(calls.map(([, init]) => authOf(init))).toEqual(['Bearer or_bad', 'Bearer or_good']);
  });

  it('makes no request with no key candidates', async () => {
    const request = vi.fn() as unknown as typeof fetch;
    expect(await readOpenrouterCredits({ key: ' ', fallbackKeys: [''] }, request))
      .toEqual({ ok: false, reason: 'unauthenticated' });
    expect((request as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(0);
  });
});
