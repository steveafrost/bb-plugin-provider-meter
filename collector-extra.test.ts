// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createCollector, type CollectorKeys } from './collector.js';
import { readSlots } from './config.js';

const NOW = Date.parse('2026-11-09T12:00:00.000Z');
const today = '2026-11-09';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const baseKeys: CollectorKeys = {
  gateway: '',
  opencode: '',
  openrouter: 'or_key',
  deepseek: 'ds_key',
  moonshot: 'ms_key',
  fireworks: '',
  anthropic: 'ant_admin',
  openai: 'oa_admin',
  codex: null,
};

const router = (handlers: Partial<Record<
  'openrouter' | 'openrouterKey' | 'deepseek' | 'moonshot' | 'anthropic' | 'openai',
  () => Response
>> = {}) => vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes('openrouter.ai/api/v1/credits')) {
    return handlers.openrouter?.()
      ?? json({ data: { total_credits: 100, total_usage: 25 } });
  }
  if (url.includes('openrouter.ai/api/v1/key')) {
    return handlers.openrouterKey?.() ?? json({}, 401);
  }
  if (url.includes('api.deepseek.com/user/balance')) {
    return handlers.deepseek?.() ?? json({
      is_available: true,
      balance_infos: [{ currency: 'USD', total_balance: '49.50' }],
    });
  }
  if (url.includes('api.moonshot.ai/v1/users/me/balance')) {
    return handlers.moonshot?.() ?? json({
      code: 0,
      status: true,
      data: { available_balance: 12.5 },
    });
  }
  if (url.includes('api.anthropic.com/v1/organizations/cost_report')) {
    return handlers.anthropic?.() ?? json({
      data: [
        { starting_at: '2026-11-01T00:00:00Z', results: [{ amount: '3.00', currency: 'USD' }] },
        { starting_at: '2026-11-02T00:00:00Z', results: [{ amount: '2.00', currency: 'USD' }] },
      ],
      has_more: false,
      next_page: null,
    });
  }
  if (url.includes('api.openai.com/v1/organizations/costs')) {
    return handlers.openai?.() ?? json({
      data: [{
        start_time: Math.floor(Date.parse('2026-11-08T00:00:00Z') / 1000),
        results: [{ amount: { value: 2.5, currency: 'usd' } }],
      }],
      has_more: false,
      next_page: null,
    });
  }
  throw new Error(`unexpected url ${url}`);
}) as unknown as typeof fetch;

const makeCollector = (fetch: typeof globalThis.fetch) =>
  createCollector({ now: () => NOW, fetch });

describe('new provider kinds in the collector', () => {
  it('uses OpenRouter credits as the provider denominator, not percentOfAllowance', async () => {
    const snapshot = await makeCollector(router()).measure(
      readSlots({ slot1Kind: 'openrouter' }),
      baseKeys,
    );
    const slot = snapshot.slots[0]!;
    expect(slot.status).toBe('ok');
    expect(slot.usedPercent).toBeCloseTo(25, 5);
    expect(slot.spentUsd).toBeCloseTo(25, 5);
    expect(slot.remainingUsd).toBeCloseTo(75, 5);
    expect(slot.allowanceUsd).toBe(100);
    expect(slot.percentOfAllowance).toBe(false);
    expect(slot.rateBasis).toBe('none');
    expect(slot.projectedPercent).toBeCloseTo(25, 5);
    expect(slot.hitDay).toBeNull();
  });

  it('reads a DeepSeek balance as a dollar-only row with no invented rate', async () => {
    const snapshot = await makeCollector(router()).measure(
      readSlots({ slot1Kind: 'deepseek' }),
      baseKeys,
    );
    const slot = snapshot.slots[0]!;
    expect(slot.status).toBe('ok');
    expect(slot.usedPercent).toBeNull();
    expect(slot.spentUsd).toBeNull();
    expect(slot.remainingUsd).toBeCloseTo(49.5, 5);
    expect(slot.allowanceUsd).toBe(0);
    expect(slot.percentOfAllowance).toBe(false);
    expect(slot.ratePercentPerDay).toBeNull();
    expect(slot.rateBasis).toBe('none');
    expect(slot.projectedPercent).toBeNull();
    expect(slot.hitDay).toBeNull();
    expect(slot.daily).toEqual([]);
    expect(slot.staleSince).toBeNull();
  });

  it('turns a balance into a user-allowance share when the slot enters one', async () => {
    const snapshot = await makeCollector(router()).measure(
      readSlots({ slot1Kind: 'deepseek', slot1Allowance: 100 }),
      baseKeys,
    );
    const slot = snapshot.slots[0]!;
    expect(slot.usedPercent).toBeCloseTo(50.5, 5);
    expect(slot.remainingUsd).toBeCloseTo(49.5, 5);
    expect(slot.percentOfAllowance).toBe(true);
    expect(slot.daily).toEqual([{ day: today, percent: slot.usedPercent }]);
    expect(slot.rateBasis).toBe('none');
    expect(slot.projectedPercent).toBeCloseTo(50.5, 5);
  });

  it('keeps debt truthful as a negative remaining balance and over 100% used', async () => {
    const fetch = router({
      deepseek: () => json({
        is_available: true,
        balance_infos: [{ currency: 'USD', total_balance: '-5.00' }],
      }),
    });
    const snapshot = await makeCollector(fetch).measure(
      readSlots({ slot1Kind: 'deepseek', slot1Allowance: 100 }),
      baseKeys,
    );
    const slot = snapshot.slots[0]!;
    expect(slot.usedPercent).toBeCloseTo(105, 5);
    expect(slot.remainingUsd).toBeCloseTo(-5, 5);
    expect(slot.hitDay).toBe(today);
  });

  it('reads a Moonshot balance only', async () => {
    const snapshot = await makeCollector(router()).measure(
      readSlots({ slot1Kind: 'moonshot' }),
      baseKeys,
    );
    const slot = snapshot.slots[0]!;
    expect(slot.status).toBe('ok');
    expect(slot.usedPercent).toBeNull();
    expect(slot.remainingUsd).toBeCloseTo(12.5, 5);
    expect(slot.rateBasis).toBe('none');
  });

  it('reports Anthropic cost without a denominator and converts it when one is entered', async () => {
    const noAllowance = await makeCollector(router()).measure(
      readSlots({ slot1Kind: 'anthropic' }),
      baseKeys,
    );
    const raw = noAllowance.slots[0]!;
    expect(raw.status).toBe('ok');
    expect(raw.usedPercent).toBeNull();
    expect(raw.spentUsd).toBeCloseTo(5, 5);
    expect(raw.remainingUsd).toBeNull();
    expect(raw.percentOfAllowance).toBe(false);
    expect(raw.ratePercentPerDay).toBeNull();
    expect(raw.rateBasis).toBe('none');
    expect(raw.projectedPercent).toBeNull();
    expect(raw.hitDay).toBeNull();
    expect(raw.daily).toEqual([]);
    expect(raw.staleSince).toBeNull();

    const withAllowance = await makeCollector(router()).measure(
      readSlots({ slot1Kind: 'anthropic', slot1Allowance: 100 }),
      baseKeys,
    );
    const share = withAllowance.slots[0]!;
    expect(share.usedPercent).toBeCloseTo(5, 5);
    expect(share.spentUsd).toBeCloseTo(5, 5);
    expect(share.remainingUsd).toBeCloseTo(95, 5);
    expect(share.percentOfAllowance).toBe(true);
    expect(share.daily.at(-1)!.percent).toBeCloseTo(5, 5);
  });

  it('reports OpenAI cost with and without an allowance', async () => {
    const noAllowance = await makeCollector(router()).measure(
      readSlots({ slot1Kind: 'openai' }),
      baseKeys,
    );
    expect(noAllowance.slots[0]!.usedPercent).toBeNull();
    expect(noAllowance.slots[0]!.spentUsd).toBeCloseTo(2.5, 5);

    const withAllowance = await makeCollector(router()).measure(
      readSlots({ slot1Kind: 'openai', slot1Allowance: 50 }),
      baseKeys,
    );
    const slot = withAllowance.slots[0]!;
    expect(slot.usedPercent).toBeCloseTo(5, 5);
    expect(slot.remainingUsd).toBeCloseTo(47.5, 5);
    expect(slot.daily.at(-1)!.percent).toBeCloseTo(5, 5);
  });

  it('fingerprints every new key and discovered fallback list', async () => {
    const fetch = router();
    const collector = makeCollector(fetch);
    const slots = readSlots({ slot1Kind: 'deepseek' });

    await collector.measure(slots, baseKeys);
    const afterFirst = (fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    await collector.measure(slots, { ...baseKeys, deepseek: 'ds_other' });
    expect((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length)
      .toBeGreaterThan(afterFirst);

    const afterSecond = (fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    await collector.measure(slots, {
      ...baseKeys,
      deepseek: 'ds_other',
      deepseekFallbacks: ['ds_discovered'],
    });
    expect((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length)
      .toBeGreaterThan(afterSecond);
  });
});
