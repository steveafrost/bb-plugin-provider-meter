import { parseReportDays, type DayTotal } from '../ledger.js';
import type { Measure, SourceResult } from './types.js';

export type { SourceResult } from './types.js';

/**
 * Vercel Token Pass, measured from the pass's own balance.
 *
 * The percentage is a share of the slot's *configured* allowance, never of a
 * constant. An account on a larger pass types its real figure into settings,
 * and the row prints its dollars against that figure. Dividing by a constant
 * instead made one row state two different truths — "$35.28 of $150.00 spent"
 * beside a "44%" that was 35.28/80 — and every pace verdict inherited it.
 *
 * `/v1/credits` answers for the pass directly: `token_pass.remaining` is the
 * pass's own balance and `token_pass.resets_at` its own reset, both live. That
 * object was added to the response after this source was written, and reading
 * only the sibling `balance`/`total_used` (which describe the whole AI Gateway
 * pool, not the pass) is what pinned the row at 100%: the pool's `total_used` is
 * a lifetime figure, so clamping it to a monthly allowance always yields the
 * full allowance. See the `Credits` type for the full account.
 *
 * `/v1/report?group_by=day` supplies the daily shape for the chart, and its
 * total stands in when the pass object is absent. It lags by several days. It
 * also returns 402 outright while the gateway balance is negative, so a report
 * that fails must not be treated as a failed read of the balance.
 *
 * Only 401 means a bad key. A 403 is what this key gets from every *platform*
 * billing path (`/v2/teams/...`), which is expected and is not a credential
 * error — the gateway key is a different credential class from a Vercel account
 * token and can never be widened into one.
 */

const GATEWAY = 'https://ai-gateway.vercel.sh/v1';

export function classifyGateway(status: number): 'ok' | 'unauthenticated' | 'unavailable' {
  if (status === 401) return 'unauthenticated';
  if (status >= 200 && status < 300) return 'ok';
  return 'unavailable';
}

/**
 * What `/v1/credits` reports.
 *
 * `balance` and `total_used` are the *AI Gateway pool*, not the Token Pass: the
 * pool is funded by anything you buy on top and by the pass alike, so
 * `total_used` is a lifetime figure for the key and says nothing about how much
 * of this period's pass is gone. It read 218 against a 150 pass on 2026-12-04.
 *
 * `token_pass` is the only field that describes the pass itself, and it was
 * added to the response after this source was written. Ignoring it is what made
 * the row sit at 100%: with no report rows (the endpoint returns 402 while the
 * gateway balance is negative) the fallback clamped the pool's lifetime
 * `total_used` to the allowance, and any lifetime total exceeds any monthly
 * allowance, so the row pinned to full every time. The pass actually had $29.23
 * of $150 left — 80%, not 100%.
 */
type Credits = {
  balance: number;
  totalUsed: number;
  /** Dollars of pass credit left this period, when the endpoint names the pass. */
  passRemaining: number | null;
  /** The pass's own reset instant, which makes `renewalDay` unnecessary. */
  passResetsAt: string | null;
};

/**
 * The pass's credit, per Vercel's docs.
 *
 * $150 since 2026-11-13, up from $80 for the same $30 a month. Kept as the
 * catalogue default so a fresh install measures against the figure Vercel
 * actually grants rather than the one it used to.
 */
export const TOKEN_PASS_CREDIT_USD = 150;

async function readCredits(
  key: string,
  request: typeof fetch,
  signal?: AbortSignal,
): Promise<Credits | SourceResult> {
  const response = await request(`${GATEWAY}/credits`, {
    headers: { Authorization: `Bearer ${key}` },
    redirect: 'error',
    signal,
  });
  const status = classifyGateway(response.status);
  if (status !== 'ok') return { ok: false, reason: status };
  const body = await response.json() as {
    balance?: unknown;
    total_used?: unknown;
    token_pass?: { remaining?: unknown; resets_at?: unknown } | null;
  };
  const balance = Number(body.balance);
  const totalUsed = Number(body.total_used);
  if (!Number.isFinite(balance) || !Number.isFinite(totalUsed)) {
    return { ok: false, reason: 'unavailable' };
  }
  // An absent or unusable `token_pass` is not a failed read: the pool figures
  // above still parsed, and older deployments of the endpoint omit it. The
  // caller falls back to the pool arithmetic exactly as it did before.
  const remaining = Number(body.token_pass?.remaining);
  const resetsAt = typeof body.token_pass?.resets_at === 'string'
    && !Number.isNaN(Date.parse(body.token_pass.resets_at))
    ? body.token_pass.resets_at
    : null;
  return {
    balance,
    totalUsed,
    passRemaining: Number.isFinite(remaining) && remaining >= 0 ? remaining : null,
    passResetsAt: resetsAt,
  };
}

/**
 * The report's daily rows, and whether the endpoint refused to answer.
 *
 * The two are different facts with the same shape. A report that answered with
 * no rows in the window is a period with no spend in it; a report that answered
 * 402 is Vercel declining to publish the series at all, which it does on every
 * path while the gateway pool balance is negative. Both used to collapse to an
 * empty array, so the source could not tell the row which one it had, and the
 * trend line disappeared with no explanation anywhere in the UI.
 *
 * Only 402 sets `refused`. A 500 or a 404 loses the history just as completely,
 * but the row prints the 402 explanation beside it and the fix it names — top up
 * the gateway balance — is wrong for either. Every other failure is a report that
 * could not be read this time, which is a transient the next refresh may clear.
 */
async function readReport(
  key: string,
  start: string,
  end: string,
  request: typeof fetch,
  signal?: AbortSignal,
): Promise<{ days: DayTotal[]; refused: boolean }> {
  const url = `${GATEWAY}/report?start_date=${start}&end_date=${end}`
    + '&group_by=day&provider=token-pass';
  const response = await request(url, {
    headers: { Authorization: `Bearer ${key}` },
    redirect: 'error',
    signal,
  });
  if (classifyGateway(response.status) !== 'ok') {
    return { days: [], refused: response.status === 402 };
  }
  return { days: parseReportDays(await response.json()), refused: false };
}

export async function readVercelSpend(
  args: { key: string; fallbackKeys?: string[]; start: string; end: string; allowanceUsd: number },
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<SourceResult> {
  // Deduplicated and trimmed so a discovered key identical to the configured one
  // is not requested twice, and ordered so the configured key always answers
  // first. Discovered keys are fallbacks only: a machine that already holds a
  // key should not need the same credential pasted into settings, but a bad key
  // on disk must never replace a configured key that works.
  const candidates = [...new Set(
    [args.key, ...(args.fallbackKeys ?? [])].map(candidate => candidate.trim()),
  )].filter(candidate => candidate.length > 0);
  if (candidates.length === 0) return { ok: false, reason: 'unauthenticated' };

  // The FIRST failure is the one reported. "Your key was rejected" tells the
  // user what to fix; an "unavailable" from a discovered key they never entered
  // would hide that behind a message they cannot act on.
  let failure: SourceResult | null = null;
  for (const key of candidates) {
    const attempt = await attemptVercelSpend(key, args, request, signal);
    if (attempt.ok) return attempt;
    failure ??= attempt;
  }
  return failure ?? { ok: false, reason: 'unauthenticated' };
}

async function attemptVercelSpend(
  key: string,
  args: { start: string; end: string; allowanceUsd: number },
  request: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<SourceResult> {
  // The slot's own allowance is the denominator for both the percentage and the
  // fallback cap. A non-positive figure cannot reach here (`readSlot` falls back
  // to the kind's default), but dividing by it would produce Infinity rather
  // than a number, so the catalogue's $150 stands in instead.
  const allowanceUsd = args.allowanceUsd > 0 ? args.allowanceUsd : TOKEN_PASS_CREDIT_USD;
  try {
    const credits = await readCredits(key, request, signal);
    if ('ok' in credits) return credits;

    // The report supplies the shape of the curve and nothing else. It is asked
    // for regardless of which total wins below, and it is refused outright while
    // the gateway balance is negative — 402 on every path, including the one that
    // never reads a model. A source that treated that as a failed read would
    // blank a row whose balance was answered perfectly well, so the refusal is
    // carried on the measure instead and the collector falls back to the period's
    // average pace.
    const reportResult = await readReport(key, args.start, args.end, request, signal);
    const measured = reportResult.days;
    const reported = measured.reduce((sum, entry) => sum + entry.usd, 0);

    // Three sources of truth, in order of how much they actually describe the
    // pass:
    //
    //   1. `token_pass.remaining` — the pass's own balance, live. `allowance -
    //      remaining` is this period's spend with no window arithmetic at all.
    //   2. the report's `provider=token-pass` rows — the pass's spend per day,
    //      summed over the period.
    //   3. the pool's lifetime `total_used`, clamped, which is only ever a
    //      guess that the pool is the pass and has been used since the epoch.
    //
    // The pass wins over the report when both answer. The report lags by days,
    // so a fresh reading from the pass is the more current of the two, and the
    // collector rescales the report's shape onto whatever percentage this
    // yields, which keeps the drawn line and the headline in agreement.
    const passSpent = credits.passRemaining === null
      ? null
      // Clamped at zero rather than allowed negative: a pass topped up between
      // periods can report more left than the allowance configured here, and
      // "-$10.00 of $150.00 spent" is not a thing the row should print.
      : Math.max(0, allowanceUsd - credits.passRemaining);

    const spentUsd = passSpent !== null
      ? passSpent
      : measured.length > 0
        ? reported
        : Math.min(credits.totalUsed, allowanceUsd);

    const lastActivity = measured.length > 0 ? measured[measured.length - 1]!.day : null;

    const measure: Measure = {
      usedPercent: spentUsd / allowanceUsd * 100,
      spentUsd,
      daily: measured,
      // The pass publishes its own reset, so the configured renewal day is a
      // fallback rather than the rule for this slot.
      resetsAt: credits.passResetsAt,
      lastActivity,
      windows: [],
      // A refused series is reported so the row can say why no trend is drawn.
      // An empty series that was never refused is not the same fact: it is a
      // period the provider measured and found no spend in, and the collector
      // already reports that as a single point at today.
      historyRefused: reportResult.refused,
    };
    return { ok: true, measure };
  } catch {
    // A thrown body or a transport failure is a failed read, never a zero.
    return { ok: false, reason: 'unavailable' };
  }
}

/** The $150 the docs promise, kept next to the code that assumes it. */
export const ALLOWANCE_USD = TOKEN_PASS_CREDIT_USD;
