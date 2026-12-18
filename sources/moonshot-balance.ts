import type { SourceResult } from './types.js';

export type { SourceResult } from './types.js';

/**
 * Moonshot AI / Kimi, measured from its account balance.
 *
 * `GET /v1/users/me/balance` returns:
 *
 *   { "code": 0, "status": true,
 *     "data": { "available_balance": 49.58894,
 *               "voucher_balance": 46.58893, "cash_balance": 3.00001 } }
 *
 * The balance endpoint has no period or limit. Moonshot's balance docs state
 * the balance fields are in USD (`unit: USD`), so `available_balance` is
 * `remainingUsd` directly. The source is balance-only and returns
 * `usedPercent: null`; the collector adds a percentage only if the slot has a
 * user-entered allowance.
 */

const BALANCE = 'https://api.moonshot.ai/v1/users/me/balance';

const candidatesFor = (key: string, fallbackKeys: string[] = []): string[] =>
  [...new Set([key, ...fallbackKeys].map(candidate => candidate.trim()))]
    .filter(candidate => candidate.length > 0);

async function attempt(
  key: string,
  request: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<SourceResult> {
  try {
    const response = await request(BALANCE, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      redirect: 'error',
      signal,
    });
    if (response.status === 401) return { ok: false, reason: 'unauthenticated' };
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, reason: 'unavailable' };
    }
    const body = await response.json() as {
      code?: unknown;
      status?: unknown;
      data?: { available_balance?: unknown };
    };
    if (body.status === false || (typeof body.code === 'number' && body.code !== 0)) {
      return { ok: false, reason: 'unavailable' };
    }
    const balance = Number(body.data?.available_balance);
    if (!Number.isFinite(balance)) return { ok: false, reason: 'unavailable' };
    return {
      ok: true,
      measure: {
        usedPercent: null,
        spentUsd: null,
        remainingUsd: balance,
        daily: [],
        resetsAt: null,
        lastActivity: null,
        windows: [],
        percentOfAllowance: false,
      },
    };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

export async function readMoonshotBalance(
  args: { key: string; fallbackKeys?: string[] },
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<SourceResult> {
  const candidates = candidatesFor(args.key, args.fallbackKeys);
  if (candidates.length === 0) return { ok: false, reason: 'unauthenticated' };
  let failure: SourceResult | null = null;
  for (const key of candidates) {
    const result = await attempt(key, request, signal);
    if (result.ok) return result;
    failure ??= result;
  }
  return failure ?? { ok: false, reason: 'unauthenticated' };
}
