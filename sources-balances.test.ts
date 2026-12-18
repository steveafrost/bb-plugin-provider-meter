// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { readDeepseekBalance } from './sources/deepseek-balance.js';
import { readMoonshotBalance } from './sources/moonshot-balance.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('readDeepseekBalance', () => {
  it('reads the USD balance and returns no invented percentage', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('https://api.deepseek.com/user/balance');
      return json({
        is_available: true,
        balance_infos: [
          { currency: 'CNY', total_balance: '800.00', granted_balance: '0.00', topped_up_balance: '800.00' },
          { currency: 'USD', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' },
        ],
      });
    }) as unknown as typeof fetch;
    const result = await readDeepseekBalance({ key: 'ds_key' }, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.usedPercent).toBeNull();
    expect(result.measure.remainingUsd).toBe(110);
    expect(result.measure.spentUsd).toBeNull();
    expect(result.measure.daily).toEqual([]);
  });

  it('refuses a CNY-only balance and names the currency instead of converting', async () => {
    const request = vi.fn(async () => json({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '110.00' }],
    })) as unknown as typeof fetch;
    const result = await readDeepseekBalance({ key: 'ds_key' }, request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unavailable');
    expect(result.hint).toContain('CNY');
    expect(result.hint).toMatch(/does not convert/i);
  });

  it('reports unavailable when the account is not available', async () => {
    const request = vi.fn(async () => json({ is_available: false, balance_infos: [] })) as unknown as typeof fetch;
    const result = await readDeepseekBalance({ key: 'ds_key' }, request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unavailable');
  });

  it('classifies 401 as unauthenticated and 500 as unavailable', async () => {
    const unauthorized = vi.fn(async () => json({}, 401)) as unknown as typeof fetch;
    expect(await readDeepseekBalance({ key: 'bad' }, unauthorized))
      .toEqual({ ok: false, reason: 'unauthenticated' });
    const failed = vi.fn(async () => json({}, 500)) as unknown as typeof fetch;
    expect(await readDeepseekBalance({ key: 'bad' }, failed))
      .toEqual({ ok: false, reason: 'unavailable' });
  });

  it('tries the configured key first and falls back only after rejection', async () => {
    const request = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return auth === 'Bearer configured'
        ? json({}, 401)
        : json({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '5.00' }] });
    }) as unknown as typeof fetch;
    const result = await readDeepseekBalance(
      { key: 'configured', fallbackKeys: ['discovered'] },
      request,
    );
    expect(result.ok).toBe(true);
    const auths = (request as unknown as { mock: { calls: [string, RequestInit][] } })
      .mock.calls.map(([, init]) => (init?.headers as Record<string, string>).Authorization);
    expect(auths).toEqual(['Bearer configured', 'Bearer discovered']);
  });
});

describe('readMoonshotBalance', () => {
  it('reads available_balance as USD with null usedPercent', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('https://api.moonshot.ai/v1/users/me/balance');
      return json({
        code: 0,
        data: { available_balance: 49.58894, voucher_balance: 46.58893, cash_balance: 3.00001 },
        scode: '0x0',
        status: true,
      });
    }) as unknown as typeof fetch;
    const result = await readMoonshotBalance({ key: 'moonshot_key' }, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.usedPercent).toBeNull();
    expect(result.measure.remainingUsd).toBeCloseTo(49.58894, 5);
    expect(result.measure.spentUsd).toBeNull();
  });

  it('rejects a failed status or missing balance as unavailable', async () => {
    const invalid = vi.fn(async () => json({ status: true, data: { available_balance: 'NaN' } })) as unknown as typeof fetch;
    expect(await readMoonshotBalance({ key: 'k' }, invalid))
      .toEqual({ ok: false, reason: 'unavailable' });
    const failedStatus = vi.fn(async () => json({ code: 1, status: false, data: {} })) as unknown as typeof fetch;
    expect(await readMoonshotBalance({ key: 'k' }, failedStatus))
      .toEqual({ ok: false, reason: 'unavailable' });
  });

  it('classifies 401 as unauthenticated', async () => {
    const request = vi.fn(async () => json({}, 401)) as unknown as typeof fetch;
    expect(await readMoonshotBalance({ key: 'bad' }, request))
      .toEqual({ ok: false, reason: 'unauthenticated' });
  });
});
