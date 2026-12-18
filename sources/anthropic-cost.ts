import type { DayTotal } from '../ledger.js';
import type { Measure, SourceResult } from './types.js';

export type { SourceResult } from './types.js';

/**
 * Anthropic Claude API cost, read from the Admin API cost report.
 *
 * This is not a normal Anthropic API key endpoint: `/v1/organizations/...`
 * only answers an Admin API key (`sk-ant-admin...`). A regular API key gets
 * 401/403, which is reported with a hint naming the Admin key requirement.
 *
 * Endpoint used:
 *   GET https://api.anthropic.com/v1/organizations/cost_report
 *     ?starting_at=<RFC3339>&ending_at=<RFC3339>&bucket_width=1d[&page=...]
 *
 * The current public docs describe the newer Analytics cost endpoint as beta;
 * the `cost_report` endpoint is the documented usage-and-cost report whose
 * response shape is stable and includes daily buckets with per-result `amount`
 * and `currency` strings. Its documented example sends
 * `anthropic-version: 2026-10-21` and `Authorization: Bearer`, which is what
 * this source sends.
 *
 * Response shape (trimmed):
 *   { "data": [{ "starting_at": "2025-08-01T00:00:00Z",
 *                "results": [{ "amount": "123.78912", "currency": "USD" }] }],
 *     "has_more": false, "next_page": null }
 *
 * All amounts are USD; the source aggregates results into daily USD totals and
 * returns `usedPercent: null` because the provider publishes cost, not a limit.
 * The collector turns that into a share only when the slot has an allowance.
 */

const COST_REPORT = 'https://api.anthropic.com/v1/organizations/cost_report';
const MAX_PAGES = 50;

const ADMIN_HINT =
  'Anthropic cost reports require an Admin API key (`sk-ant-admin...`); '
  + 'a regular Anthropic API key cannot read organization costs.';

const candidatesFor = (key: string, fallbackKeys: string[] = []): string[] =>
  [...new Set([key, ...fallbackKeys].map(candidate => candidate.trim()))]
    .filter(candidate => candidate.length > 0);

const isoInstant = (value: string, fallback: string): string => {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? fallback : new Date(parsed).toISOString();
};

const dayOfStartingAt = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10);
};

export type AnthropicCostPage = {
  data?: unknown;
  has_more?: unknown;
  next_page?: unknown;
};

/** Parse one page of the cost report into day totals. Exported for tests. */
export function parseAnthropicCostPage(body: AnthropicCostPage): {
  days: DayTotal[];
  nextPage: string | null;
  hasMore: boolean;
} {
  const days = new Map<string, number>();
  const buckets = Array.isArray(body.data) ? body.data : [];
  for (const rawBucket of buckets) {
    if (!rawBucket || typeof rawBucket !== 'object') continue;
    const bucket = rawBucket as Record<string, unknown>;
    const day = dayOfStartingAt(bucket.starting_at);
    if (day === null) continue;
    let total = 0;
    let sawAmount = false;
    const results = Array.isArray(bucket.results) ? bucket.results : [];
    for (const rawResult of results) {
      if (!rawResult || typeof rawResult !== 'object') continue;
      const result = rawResult as Record<string, unknown>;
      const currency = typeof result.currency === 'string'
        ? result.currency.toUpperCase()
        : 'USD';
      if (currency !== 'USD') continue;
      const amount = Number(result.amount);
      if (!Number.isFinite(amount)) continue;
      total += amount;
      sawAmount = true;
    }
    if (!sawAmount) {
      // Some API versions put a single amount on the bucket rather than a
      // results array. Accept that shape without double-counting when results
      // were already present.
      const direct = Number(bucket.amount ?? bucket.cost_usd);
      if (Number.isFinite(direct)) {
        total += direct;
        sawAmount = true;
      }
    }
    if (sawAmount) days.set(day, (days.get(day) ?? 0) + total);
  }
  const rows = [...days.entries()]
    .map(([day, usd]) => ({ day, usd }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const hasMore = body.has_more === true;
  const nextPage = hasMore && (typeof body.next_page === 'string' || typeof body.next_page === 'number')
    && String(body.next_page).length > 0
    ? String(body.next_page)
    : null;
  return { days: rows, nextPage, hasMore };
}

async function attempt(
  key: string,
  args: { start: string; end: string },
  request: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<SourceResult> {
  try {
    const startingAt = isoInstant(args.start, args.start);
    const endingAt = isoInstant(args.end, args.end);
    const byDay = new Map<string, number>();
    let page: string | null = null;
    const seenPages = new Set<string>();
    for (let index = 0; index < MAX_PAGES; index++) {
      const url = new URL(COST_REPORT);
      url.searchParams.set('starting_at', startingAt);
      url.searchParams.set('ending_at', endingAt);
      url.searchParams.set('bucket_width', '1d');
      if (page !== null) url.searchParams.set('page', page);
      const response = await request(url.toString(), {
        headers: {
          Authorization: `Bearer ${key}`,
          'anthropic-version': '2026-10-21',
          Accept: 'application/json',
        },
        redirect: 'error',
        signal,
      });
      if (response.status === 401) return { ok: false, reason: 'unauthenticated' };
      if (response.status === 403) {
        return { ok: false, reason: 'unavailable', hint: ADMIN_HINT };
      }
      if (response.status < 200 || response.status >= 300) {
        return { ok: false, reason: 'unavailable' };
      }
      const parsed = parseAnthropicCostPage(await response.json() as AnthropicCostPage);
      for (const day of parsed.days) {
        byDay.set(day.day, (byDay.get(day.day) ?? 0) + day.usd);
      }
      if (!parsed.hasMore || parsed.nextPage === null) break;
      if (seenPages.has(parsed.nextPage)) break;
      seenPages.add(parsed.nextPage);
      page = parsed.nextPage;
    }
    const daily = [...byDay.entries()]
      .map(([day, usd]) => ({ day, usd }))
      .sort((a, b) => a.day.localeCompare(b.day));
    const spent = daily.reduce((sum, day) => sum + day.usd, 0);
    const lastActivity = [...daily].reverse().find(day => day.usd > 0)?.day ?? null;
    const measure: Measure = {
      usedPercent: null,
      spentUsd: spent,
      daily,
      resetsAt: null,
      lastActivity,
      windows: [],
      percentOfAllowance: false,
    };
    return { ok: true, measure };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

export async function readAnthropicCost(
  args: { key: string; fallbackKeys?: string[]; start: string; end: string },
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<SourceResult> {
  const candidates = candidatesFor(args.key, args.fallbackKeys);
  if (candidates.length === 0) return { ok: false, reason: 'unauthenticated' };
  let failure: SourceResult | null = null;
  for (const key of candidates) {
    const result = await attempt(key, args, request, signal);
    if (result.ok) return result;
    failure ??= result;
  }
  return failure ?? { ok: false, reason: 'unauthenticated' };
}
