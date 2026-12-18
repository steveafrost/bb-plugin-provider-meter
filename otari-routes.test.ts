import { describe, expect, it } from 'vitest';
import {
  attributeToProviders,
  createOtariRouteStore,
  sharesFromInFlight,
} from './otari-routes.js';

const jsonResponse = (body: unknown): Response =>
  ({ ok: true, json: async () => body }) as unknown as Response;

describe('subscription provider attribution', () => {
  it('counts the providers serving in-flight requests and ignores empty values', () => {
    expect(sharesFromInFlight({
      requests: [
        { provider: 'opencode-go' },
        { provider: null },
        { provider: 'opencode-go' },
        { provider: 'vercel-token-pass' },
        { provider: '' },
      ],
    })).toEqual([
      { providerId: 'opencode-go', count: 2 },
      { providerId: 'vercel-token-pass', count: 1 },
    ]);
    expect(sharesFromInFlight({ requests: 'nope' })).toEqual([]);
    expect(sharesFromInFlight(null)).toEqual([]);
  });

  it('gives each provider with in-flight requests the average per-stream rate', () => {
    expect(attributeToProviders(
      { tokensPerSecond: 90, averageTokensPerSecond: 60 },
      [
        { providerId: 'opencode-go', count: 2 },
        { providerId: 'codex', count: 1 },
      ],
    )).toEqual([
      { providerId: 'opencode-go', tokensPerSecond: 90, averageTokensPerSecond: 60 },
      { providerId: 'codex', tokensPerSecond: 90, averageTokensPerSecond: 60 },
    ]);
    expect(attributeToProviders(
      { tokensPerSecond: 90, averageTokensPerSecond: 60 },
      [{ providerId: 'opencode-go', count: 0 }],
    )).toEqual([]);
    expect(attributeToProviders(
      { tokensPerSecond: 90, averageTokensPerSecond: 60 },
      [],
    )).toEqual([]);
  });

  it('holds the last active provider through idle gaps and read failures', async () => {
    let nowMs = 1_000;
    let active = ['opencode-go'];
    let mode: 'ok' | 'fail' = 'ok';
    const fetchImpl = (async () => {
      if (mode === 'fail') throw new Error('gateway offline');
      return jsonResponse({
        requests: active.map(provider => ({ provider })),
      });
    }) as unknown as typeof fetch;

    const store = createOtariRouteStore({
      fetchImpl,
      readMasterKey: () => 'test-key',
      now: () => nowMs,
      cacheMs: 0,
      holdMs: 60_000,
    });

    expect(await store.shares()).toEqual([{ providerId: 'opencode-go', count: 1 }]);

    active = [];
    nowMs = 2_000;
    // In-flight is empty, but the provider remains named while rates decay.
    expect(await store.shares()).toEqual([{ providerId: 'opencode-go', count: 1 }]);

    mode = 'fail';
    nowMs = 3_000;
    expect(await store.shares()).toEqual([{ providerId: 'opencode-go', count: 1 }]);

    mode = 'ok';
    nowMs = 61_001;
    expect(await store.shares()).toEqual([]);

    active = ['codex'];
    expect(await store.shares()).toEqual([{ providerId: 'codex', count: 1 }]);
  });

  it('does nothing when no gateway key is available', async () => {
    let called = false;
    const store = createOtariRouteStore({
      fetchImpl: (async () => {
        called = true;
        return jsonResponse({ requests: [] });
      }) as unknown as typeof fetch,
      readMasterKey: () => null,
      now: () => 1_000,
      cacheMs: 0,
    });
    expect(await store.shares()).toEqual([]);
    expect(called).toBe(false);
  });
});
