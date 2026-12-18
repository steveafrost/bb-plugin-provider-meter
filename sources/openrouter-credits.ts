import type { Measure, SourceResult } from './types.js';

export type { SourceResult } from './types.js';

/**
 * OpenRouter, measured from its credits pool.
 *
 * `GET /api/v1/credits` returns a credit pool rather than a renewing plan:
 *
 *   { "data": { "total_credits": 100.5, "total_usage": 25.75 } }
 *
 * The provider supplies both sides of the ratio, so `usedPercent` is
 * `total_usage / total_credits` and `allowanceUsd` carries `total_credits` as
 * the denominator. That is why `percentOfAllowance` is false: the slot's own
 * configured allowance is not the number the provider measured against.
 *
 * OpenRouter documents that `/credits` is a management-key operation and can
 * answer 403 "Only management keys can perform this operation" for ordinary
 * inference keys. When `/credits` refuses, the source tries `/api/v1/key`,
 * whose `data.limit`, `data.limit_remaining` and `data.usage` can still give a
 * spending-limit share. A key with no limit at all cannot produce a percentage;
 * that is reported as unavailable with a hint naming the key type, rather than
 * inventing a denominator.
 */

const API = 'https://openrouter.ai/api/v1';

type OpenRouterKey = {
  limit: number | null;
  limitRemaining: number | null;
  usage: number | null;
};

const finiteNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
};

const candidatesFor = (key: string, fallbackKeys: string[] = []): string[] =>
  [...new Set([key, ...fallbackKeys].map(candidate => candidate.trim()))]
    .filter(candidate => candidate.length > 0);

const creditsFailureHint =
  'OpenRouter refused /credits for this key type. Credits require a management key; '
  + 'or use a key with a spending limit so /key can report a percentage.';

async function readCredits(
  key: string,
  request: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<
  | { kind: 'ok'; measure: Measure }
  | { kind: 'refused'; reason: 'unauthenticated' | 'unavailable' }
  | { kind: 'failed'; result: SourceResult }
> {
  const response = await request(`${API}/credits`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    redirect: 'error',
    signal,
  });
  if (response.status === 401 || response.status === 403) {
    return {
      kind: 'refused',
      reason: response.status === 401 ? 'unauthenticated' : 'unavailable',
    };
  }
  if (response.status < 200 || response.status >= 300) {
    return { kind: 'failed', result: { ok: false, reason: 'unavailable' } };
  }
  const body = await response.json() as {
    data?: { total_credits?: unknown; total_usage?: unknown };
  };
  const totalCredits = finiteNumber(body.data?.total_credits);
  const totalUsage = finiteNumber(body.data?.total_usage);
  if (totalCredits === null || totalUsage === null || totalCredits <= 0 || totalUsage < 0) {
    return { kind: 'failed', result: { ok: false, reason: 'unavailable' } };
  }
  const measure: Measure = {
    usedPercent: totalUsage / totalCredits * 100,
    spentUsd: totalUsage,
    remainingUsd: totalCredits - totalUsage,
    allowanceUsd: totalCredits,
    daily: [],
    resetsAt: null,
    lastActivity: null,
    windows: [],
    percentOfAllowance: false,
  };
  return { kind: 'ok', measure };
}

async function readKey(
  key: string,
  request: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; key: OpenRouterKey } | { ok: false; result: SourceResult }> {
  const response = await request(`${API}/key`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    redirect: 'error',
    signal,
  });
  if (response.status === 401) {
    return { ok: false, result: { ok: false, reason: 'unauthenticated' } };
  }
  if (response.status === 403) {
    return { ok: false, result: { ok: false, reason: 'unavailable', hint: creditsFailureHint } };
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, result: { ok: false, reason: 'unavailable' } };
  }
  const body = await response.json() as { data?: Record<string, unknown> };
  const data = body.data;
  if (!data || typeof data !== 'object') {
    return { ok: false, result: { ok: false, reason: 'unavailable' } };
  }
  return {
    ok: true,
    key: {
      limit: finiteNumber(data.limit),
      limitRemaining: finiteNumber(data.limit_remaining),
      usage: finiteNumber(data.usage),
    },
  };
}

async function attempt(
  key: string,
  request: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<SourceResult> {
  try {
    const credits = await readCredits(key, request, signal);
    if (credits.kind === 'ok') return { ok: true, measure: credits.measure };
    if (credits.kind === 'failed') return credits.result;

    // /credits was refused (401/403). Ask /key before deciding: an inference
    // key with a spending limit can still produce a real percentage.
    const keyResult = await readKey(key, request, signal);
    if (!keyResult.ok) {
      const failure = keyResult.result;
      // Preserve a 401 from /key as unauthenticated, but add the management-key
      // hint when /credits was the endpoint that refused the key type.
      if (failure.ok) return failure;
      if (failure.reason === 'unavailable' && failure.hint === undefined) {
        return { ok: false, reason: 'unavailable', hint: creditsFailureHint };
      }
      return failure;
    }
    const { limit, limitRemaining, usage } = keyResult.key;
    if (limit === null || limit <= 0) {
      return { ok: false, reason: 'unavailable', hint: creditsFailureHint };
    }
    const remaining = limitRemaining !== null
      ? limitRemaining
      : limit - (usage !== null ? Math.max(0, usage) : 0);
    const spent = usage !== null && usage >= 0
      ? usage
      : Math.max(0, limit - remaining);
    const measure: Measure = {
      usedPercent: (limit - remaining) / limit * 100,
      spentUsd: spent,
      remainingUsd: remaining,
      allowanceUsd: limit,
      daily: [],
      resetsAt: null,
      lastActivity: null,
      windows: [],
      // Provider-supplied limit is the denominator, not the slot allowance.
      percentOfAllowance: false,
    };
    return { ok: true, measure };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

export async function readOpenrouterCredits(
  args: { key: string; fallbackKeys?: string[] },
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<SourceResult> {
  const candidates = candidatesFor(args.key, args.fallbackKeys);
  if (candidates.length === 0) return { ok: false, reason: 'unauthenticated' };
  let failure: SourceResult | null = null;
  for (const key of candidates) {
    const attemptResult = await attempt(key, request, signal);
    if (attemptResult.ok) return attemptResult;
    failure ??= attemptResult;
  }
  return failure ?? { ok: false, reason: 'unauthenticated' };
}
