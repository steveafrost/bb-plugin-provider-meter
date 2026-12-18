// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { readVercelSpend } from './sources/vercel-gateway.js';

const args = { start: '2026-11-01', end: '2026-11-09', allowanceUsd: 150 };

const okResponse = () => new Response(JSON.stringify({
  balance: 100,
  total_used: 50,
  token_pass: { remaining: '120', resets_at: '2026-12-20T08:00:00.000Z' },
}), { status: 200, headers: { 'content-type': 'application/json' } });

const reportResponse = () => new Response(JSON.stringify({ results: [] }), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

const authOf = (init?: RequestInit) =>
  (init?.headers as Record<string, string> | undefined)?.Authorization;

describe('readVercelSpend key fallbacks', () => {
  it('tries the configured key first and a fallback only after rejection', async () => {
    const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/credits')) {
        return authOf(init) === 'Bearer vck_bad'
          ? new Response('{}', { status: 401 })
          : okResponse();
      }
      return reportResponse();
    }) as unknown as typeof fetch;

    const result = await readVercelSpend(
      { ...args, key: 'vck_bad', fallbackKeys: ['vck_good'] },
      request,
    );

    expect(result.ok).toBe(true);
    const creditsAuth = (request as unknown as { mock: { calls: [string, RequestInit][] } })
      .mock.calls
      .filter(([url]) => url.includes('/v1/credits'))
      .map(([, init]) => authOf(init));
    expect(creditsAuth).toEqual(['Bearer vck_bad', 'Bearer vck_good']);
  });

  it('does not try a fallback when the configured key works', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes('/v1/credits') ? okResponse() : reportResponse()
    )) as unknown as typeof fetch;

    const result = await readVercelSpend(
      { ...args, key: 'vck_good', fallbackKeys: ['vck_other'] },
      request,
    );

    expect(result.ok).toBe(true);
    const calls = (request as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls;
    expect(calls.every(([, init]) => authOf(init) === 'Bearer vck_good')).toBe(true);
  });

  it('trims and dedupes candidates before requesting', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes('/v1/credits') ? okResponse() : reportResponse()
    )) as unknown as typeof fetch;

    const result = await readVercelSpend(
      { ...args, key: '  vck_same  ', fallbackKeys: ['vck_same', '   ', 'vck_same'] },
      request,
    );

    expect(result.ok).toBe(true);
    const creditsCalls = (request as unknown as { mock: { calls: [string, RequestInit][] } })
      .mock.calls
      .filter(([url]) => url.includes('/v1/credits'));
    expect(creditsCalls).toHaveLength(1);
    expect(authOf(creditsCalls[0]![1])).toBe('Bearer vck_same');
  });

  it('returns the first failure when every candidate fails', async () => {
    const firstRejected = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/credits')) {
        return authOf(init) === 'Bearer vck_first'
          ? new Response('{}', { status: 401 })
          : new Response('{}', { status: 503 });
      }
      return reportResponse();
    }) as unknown as typeof fetch;

    expect(await readVercelSpend(
      { ...args, key: 'vck_first', fallbackKeys: ['vck_second'] },
      firstRejected,
    )).toEqual({ ok: false, reason: 'unauthenticated' });

    const firstUnavailable = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/credits')) {
        return authOf(init) === 'Bearer vck_first'
          ? new Response('{}', { status: 503 })
          : new Response('{}', { status: 401 });
      }
      return reportResponse();
    }) as unknown as typeof fetch;

    expect(await readVercelSpend(
      { ...args, key: 'vck_first', fallbackKeys: ['vck_second'] },
      firstUnavailable,
    )).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('still reports unauthenticated with no candidates and makes no request', async () => {
    const request = vi.fn(async () => okResponse()) as unknown as typeof fetch;
    expect(await readVercelSpend(
      { ...args, key: '  ', fallbackKeys: ['', '   '] },
      request,
    )).toEqual({ ok: false, reason: 'unauthenticated' });
    expect((request as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(0);
  });
});
