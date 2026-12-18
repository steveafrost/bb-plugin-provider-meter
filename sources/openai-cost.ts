import type { DayTotal } from '../ledger.js';
import type { Measure, SourceResult } from './types.js';

export type { SourceResult } from './types.js';

/**
 * OpenAI API cost, read from the Admin API organization costs report.
 *
 * A regular OpenAI API key cannot read `/v1/organizations/...`; the endpoint
 * requires an Admin API key (`sk-admin-...`). 401 is a rejected credential;
 * 403 is reported with a hint that an Admin key is required.
 *
 * Endpoint used:
 *   GET https://api.openai.com/v1/organizations/costs
 *     ?start_time=<unix>&end_time=<unix>&bucket_width=1d&limit=31[&page=...]
 *
 * Response shape (trimmed):
 *   { "data": [{ "start_time": 1730419200,
 *                "results": [{ "amount": { "value": 0.06, "currency": "usd" } }] }],
 *     "has_more": false, "next_page": null }
 *
 * Amounts are aggregated into daily USD DayTotal rows. The source returns
 * `usedPercent: null` because OpenAI publishes cost, not a limit; the collector
 * turns that into a share only when the slot has a user-entered allowance.
 */

const COSTS = 'https://api.openai.com/v1/organizations/costs';
const MAX_PAGES = 50;

const ADMIN_HINT =
  'OpenAI costs require an Admin API key (`sk-admin-...`); '
  + 'a regular OpenAI API key cannot read organization costs.';

const candidatesFor = (key: string, fallbackKeys: string[] = []): string[] =>
  [...new Set([key, ...fallbackKeys].map(candidate => candidate.trim()))]
    .filter(candidate => candidate.length > 0);

const unixSeconds = (value: string): number | null => {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  return Math.floor(parsed / 1000);
};

const dayOfStartTime = (value: unknown): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (value.trim().length > 0 && Number.isFinite(numeric)) {
      const ms = numeric > 1e12 ? numeric : numeric * 1000;
      return new Date(ms).toISOString().slice(0, 10);
    }
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
};

export type OpenAiCostPage = {
  data?: unknown;
  has_more?: unknown;
  next_page?: unknown;
};

/** Parse one page of the costs report into day totals. Exported for tests. */
export function parseOpenAiCostPage(body: OpenAiCostPage): {
  days: DayTotal[];
  nextPage: string | null;
  hasMore: boolean;
} {
  const days = new Map<string, number>();
  const buckets = Array.isArray(body.data) ? body.data : [];
  for (const rawBucket of buckets) {
    if (!rawBucket || typeof rawBucket !== 'object') continue;
    const bucket = rawBucket as Record<string, unknown>;
    const day = dayOfStartTime(bucket.start_time);
    if (day === null) continue;
    let total = 0;
    let sawAmount = false;
    const results = Array.isArray(bucket.results) ? bucket.results : [];
    for (const rawResult of results) {
      if (!rawResult || typeof rawResult !== 'object') continue;
      const result = rawResult as Record<string, unknown>;
      const amount = result.amount;
      if (!amount || typeof amount !== 'object') continue;
      const money = amount as Record<string, unknown>;
      const currency = typeof money.currency === 'string' ? money.currency.toLowerCase() : '';
      if (currency !== 'usd') continue;
      const value = Number(money.value);
      if (!Number.isFinite(value)) continue;
      total += value;
      sawAmount = true;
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
    const startTime = unixSeconds(args.start);
    const endTime = unixSeconds(args.end);
    if (startTime === null || endTime === null) return { ok: false, reason: 'unavailable' };
    const byDay = new Map<string, number>();
    let page: string | null = null;
    const seenPages = new Set<string>();
    for (let index = 0; index < MAX_PAGES; index++) {
      const url = new URL(COSTS);
      url.searchParams.set('start_time', String(startTime));
      url.searchParams.set('end_time', String(endTime));
      url.searchParams.set('bucket_width', '1d');
      url.searchParams.set('limit', '31');
      if (page !== null) url.searchParams.set('page', page);
      const response = await request(url.toString(), {
        headers: {
          Authorization: `Bearer ${key}`,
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
      const parsed = parseOpenAiCostPage(await response.json() as OpenAiCostPage);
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

export async function readOpenAiCost(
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
