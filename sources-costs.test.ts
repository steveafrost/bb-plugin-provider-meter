// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { parseAnthropicCostPage, readAnthropicCost } from './sources/anthropic-cost.js';
import { parseOpenAiCostPage, readOpenAiCost } from './sources/openai-cost.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const START = '2026-11-01T00:00:00.000Z';
const END = '2026-11-09T12:00:00.000Z';
const args = { key: 'admin_key', start: START, end: END };

describe('readAnthropicCost', () => {
  it('sends the Admin headers and period and aggregates daily results', async () => {
    const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin + url.pathname)
        .toBe('https://api.anthropic.com/v1/organizations/cost_report');
      expect(url.searchParams.get('starting_at')).toBe(START);
      expect(url.searchParams.get('ending_at')).toBe(END);
      expect(url.searchParams.get('bucket_width')).toBe('1d');
      expect(url.searchParams.get('page')).toBeNull();
      const headers = init?.headers as Record<string, string>;
      expect(headers['Authorization']).toBe('Bearer admin_key');
      expect(headers['anthropic-version']).toBe('2026-10-21');
      return json({
        data: [{
          starting_at: '2026-11-01T00:00:00Z',
          results: [
            { amount: '1.25', currency: 'USD' },
            { amount: '0.75', currency: 'USD' },
            { amount: '9.00', currency: 'EUR' },
          ],
        }],
        has_more: false,
        next_page: null,
      });
    }) as unknown as typeof fetch;
    const result = await readAnthropicCost(args, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.usedPercent).toBeNull();
    expect(result.measure.spentUsd).toBeCloseTo(2, 6);
    expect(result.measure.daily).toEqual([{ day: '2026-11-01', usd: 2 }]);
    expect(result.measure.lastActivity).toBe('2026-11-01');
  });

  it('follows has_more/next_page until the last page', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => {
      const page = new URL(String(input)).searchParams.get('page');
      if (page === null) {
        return json({
          data: [{ starting_at: '2026-11-01T00:00:00Z', results: [{ amount: '1', currency: 'USD' }] }],
          has_more: true,
          next_page: 'page-2',
        });
      }
      expect(page).toBe('page-2');
      return json({
        data: [{ starting_at: '2026-11-02T00:00:00Z', results: [{ amount: '2', currency: 'USD' }] }],
        has_more: false,
        next_page: null,
      });
    }) as unknown as typeof fetch;
    const result = await readAnthropicCost(args, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.daily).toEqual([
      { day: '2026-11-01', usd: 1 },
      { day: '2026-11-02', usd: 2 },
    ]);
    expect(result.measure.spentUsd).toBeCloseTo(3, 6);
    expect((request as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(2);
  });

  it('classifies 401 as unauthenticated and 403 as an Admin-key hint', async () => {
    const unauthorized = vi.fn(async () => json({}, 401)) as unknown as typeof fetch;
    expect(await readAnthropicCost(args, unauthorized))
      .toEqual({ ok: false, reason: 'unauthenticated' });

    const forbidden = vi.fn(async () => json({}, 403)) as unknown as typeof fetch;
    const result = await readAnthropicCost(args, forbidden);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unavailable');
    expect(result.hint).toMatch(/Admin API key/i);
    expect(result.hint).toContain('sk-ant-admin');
  });

  it('returns unavailable for malformed pages', () => {
    expect(parseAnthropicCostPage({ data: 'not-an-array' }).days).toEqual([]);
    expect(parseAnthropicCostPage({ data: [{ starting_at: 'nope', results: [] }] }).days).toEqual([]);
  });
});

describe('readOpenAiCost', () => {
  it('sends Unix period bounds and aggregates USD daily amounts', async () => {
    const startSeconds = Math.floor(Date.parse(START) / 1000);
    const endSeconds = Math.floor(Date.parse(END) / 1000);
    const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin + url.pathname).toBe('https://api.openai.com/v1/organizations/costs');
      expect(url.searchParams.get('start_time')).toBe(String(startSeconds));
      expect(url.searchParams.get('end_time')).toBe(String(endSeconds));
      expect(url.searchParams.get('bucket_width')).toBe('1d');
      expect(url.searchParams.get('limit')).toBe('31');
      expect(url.searchParams.get('page')).toBeNull();
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer admin_key');
      return json({
        object: 'page',
        data: [{
          object: 'bucket',
          start_time: Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000),
          end_time: Math.floor(Date.parse('2026-11-02T00:00:00Z') / 1000),
          results: [
            { amount: { value: 0.06, currency: 'usd' } },
            { amount: { value: '0.04', currency: 'USD' } },
            { amount: { value: 5, currency: 'eur' } },
          ],
        }],
        has_more: false,
        next_page: null,
      });
    }) as unknown as typeof fetch;
    const result = await readOpenAiCost(args, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.usedPercent).toBeNull();
    expect(result.measure.spentUsd).toBeCloseTo(0.1, 6);
    expect(result.measure.daily).toEqual([{ day: '2026-11-01', usd: 0.1 }]);
  });

  it('follows has_more/next_page and merges buckets on the same day', async () => {
    const day = Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000);
    const request = vi.fn(async (input: RequestInfo | URL) => {
      const page = new URL(String(input)).searchParams.get('page');
      if (page === null) {
        return json({
          data: [{ start_time: day, results: [{ amount: { value: 1, currency: 'usd' } }] }],
          has_more: true,
          next_page: 'next',
        });
      }
      expect(page).toBe('next');
      return json({
        data: [{ start_time: day, results: [{ amount: { value: 2, currency: 'usd' } }] }],
        has_more: false,
        next_page: null,
      });
    }) as unknown as typeof fetch;
    const result = await readOpenAiCost(args, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.daily).toEqual([{ day: '2026-11-01', usd: 3 }]);
    expect(result.measure.spentUsd).toBeCloseTo(3, 6);
  });

  it('classifies 401 as unauthenticated and 403 as an Admin-key hint', async () => {
    const unauthorized = vi.fn(async () => json({}, 401)) as unknown as typeof fetch;
    expect(await readOpenAiCost(args, unauthorized))
      .toEqual({ ok: false, reason: 'unauthenticated' });

    const forbidden = vi.fn(async () => json({}, 403)) as unknown as typeof fetch;
    const result = await readOpenAiCost(args, forbidden);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unavailable');
    expect(result.hint).toMatch(/Admin API key/i);
    expect(result.hint).toContain('sk-admin');
  });

  it('returns unavailable for malformed pages', () => {
    expect(parseOpenAiCostPage({ data: { nope: true } }).days).toEqual([]);
    expect(parseOpenAiCostPage({
      data: [{ start_time: 'bad', results: [{ amount: { value: 1, currency: 'usd' } }] }],
    }).days).toEqual([]);
  });
});
