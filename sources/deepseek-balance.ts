import type { SourceResult } from './types.js';

export type { SourceResult } from './types.js';

/**
 * DeepSeek, measured from its account balance.
 *
 * `GET /user/balance` returns a balance only — no period, no limit:
 *
 *   { "is_available": true,
 *     "balance_infos": [{ "currency": "CNY", "total_balance": "110.00", ... }] }
 *
 * The source uses the USD entry when present. If DeepSeek reports only another
 * currency, it refuses rather than converting: an exchange rate is not a
 * provider measurement, and the row cannot print a truthful dollar figure from
 * one. The hint names the currency the provider actually sent.
 */

const BALANCE = 'https://api.deepseek.com/user/balance';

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
      is_available?: unknown;
      balance_infos?: unknown;
    };
    if (body.is_available === false) {
      return {
        ok: false,
        reason: 'unavailable',
        hint: 'DeepSeek reports this account is not available for API calls.',
      };
    }
    const infos = Array.isArray(body.balance_infos)
      ? body.balance_infos.filter((entry): entry is Record<string, unknown> =>
        entry !== null && typeof entry === 'object')
      : [];
    const currencies = infos
      .map(entry => typeof entry.currency === 'string' ? entry.currency.toUpperCase() : null)
      .filter((currency): currency is string => currency !== null);
    const usd = infos.find(entry =>
      typeof entry.currency === 'string' && entry.currency.toUpperCase() === 'USD');
    if (!usd) {
      if (currencies.length > 0) {
        const named = [...new Set(currencies)].join(', ');
        return {
          ok: false,
          reason: 'unavailable',
          hint: `DeepSeek reports the balance only in ${named}; this meter reads USD only and does not convert currencies.`,
        };
      }
      return { ok: false, reason: 'unavailable' };
    }
    const total = Number(usd.total_balance);
    if (!Number.isFinite(total)) return { ok: false, reason: 'unavailable' };
    return {
      ok: true,
      measure: {
        // A balance has no period limit, so there is no share to report until
        // the slot supplies its own allowance reference.
        usedPercent: null,
        spentUsd: null,
        remainingUsd: total,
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

export async function readDeepseekBalance(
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
