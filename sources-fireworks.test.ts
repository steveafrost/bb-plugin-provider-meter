// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  balanceUsd,
  readFireworksBalance,
  type FireworksBalanceClient,
} from './sources/fireworks-balance.js';

const client = (over: Partial<FireworksBalanceClient> = {}) => {
  const close = vi.fn<() => void>();
  return {
    close,
    resolveAccount: vi.fn(async () => 'accounts/acct-1'),
    getBalance: vi.fn(async () => ({
      currencyCode: 'USD',
      units: '12',
      nanos: 340_000_000,
    })),
    ...over,
  };
};

describe('balanceUsd', () => {
  it('combines int64 units and nanos into dollars', () => {
    expect(balanceUsd({ currencyCode: 'USD', units: '12', nanos: 340_000_000 })).toBeCloseTo(12.34, 6);
    expect(balanceUsd({ currencyCode: 'USD', units: '-5', nanos: 0 })).toBe(-5);
    expect(balanceUsd({ currencyCode: 'USD', units: '0', nanos: 0 })).toBe(0);
  });

  it('rejects non-USD and malformed amounts', () => {
    expect(() => balanceUsd(undefined)).toThrow();
    expect(() => balanceUsd({ currencyCode: 'EUR', units: '1', nanos: 0 })).toThrow();
    expect(() => balanceUsd({ currencyCode: 'USD', units: '1.5', nanos: 0 })).toThrow();
    expect(() => balanceUsd({ currencyCode: 'USD', units: '1', nanos: 1e9 })).toThrow();
  });
});

describe('readFireworksBalance', () => {
  it('reads the USD balance with an injected gRPC client and closes it', async () => {
    const fake = client();
    const result = await readFireworksBalance(
      { key: 'fw_key' },
      () => fake,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.usedPercent).toBeNull();
    expect(result.measure.remainingUsd).toBeCloseTo(12.34, 6);
    expect(result.measure.spentUsd).toBeNull();
    expect(result.measure.daily).toEqual([]);
    expect(fake.resolveAccount).toHaveBeenCalledWith('fw_key');
    expect(fake.getBalance).toHaveBeenCalledWith('accounts/acct-1', 'fw_key');
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('tries the configured key before discovered fallbacks', async () => {
    const fake = client({
      resolveAccount: vi.fn(async (key: string) => {
        if (key === 'bad') {
          const error = Object.assign(new Error('unauthorized'), { code: 16 });
          throw error;
        }
        return 'accounts/acct-2';
      }),
    });
    const result = await readFireworksBalance(
      { key: 'bad', fallbackKeys: ['good', 'good'] },
      () => fake,
    );
    expect(result.ok).toBe(true);
    expect(fake.resolveAccount).toHaveBeenCalledTimes(2);
    expect(fake.resolveAccount).toHaveBeenNthCalledWith(1, 'bad');
    expect(fake.resolveAccount).toHaveBeenNthCalledWith(2, 'good');
  });

  it('classifies gRPC UNAUTHENTICATED/PERMISSION_DENIED as unauthenticated', async () => {
    for (const code of [16, 7]) {
      const fake = client({
        resolveAccount: vi.fn(async () => {
          throw Object.assign(new Error('denied'), { code });
        }),
      });
      expect(await readFireworksBalance({ key: 'bad' }, () => fake))
        .toEqual({ ok: false, reason: 'unauthenticated' });
    }
    const broken = client({
      resolveAccount: vi.fn(async () => {
        throw Object.assign(new Error('gateway changed'), { code: 14 });
      }),
    });
    expect(await readFireworksBalance({ key: 'k' }, () => broken))
      .toEqual({ ok: false, reason: 'unavailable' });
  });

  it('returns unavailable for a malformed balance and still closes the client', async () => {
    const fake = client({
      getBalance: vi.fn(async () => ({ currencyCode: 'EUR', units: '1', nanos: 0 })),
    });
    expect(await readFireworksBalance({ key: 'k' }, () => fake))
      .toEqual({ ok: false, reason: 'unavailable' });
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('makes no client for empty candidates', async () => {
    const factory = vi.fn(() => client());
    expect(await readFireworksBalance({ key: ' ', fallbackKeys: [''] }, factory))
      .toEqual({ ok: false, reason: 'unauthenticated' });
    expect(factory).not.toHaveBeenCalled();
  });
});
