import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createCollector } from './collector.js';
import { createSampleStore } from './sources/opencode-history.js';
import { CATALOG, KIND_META, NO_KIND, readSlots } from './config.js';

/**
 * The sources the collector can dispatch to.
 *
 * Named once here so the structural tests can assert that every catalogue kind
 * lands on one of them. There is no `manual` member, and that is the point: the
 * hand-entered path was removed rather than left unreachable.
 */
const LIVE_SOURCES = [
  'vercel-gateway', 'opencode-usage', 'codex-usage', 'antigravity-usage',
  'openrouter-credits', 'deepseek-balance', 'moonshot-balance',
  'fireworks-balance', 'anthropic-cost', 'openai-cost',
] as const;

const NOW = Date.parse('2026-11-09T12:00:00.000Z');
const now = () => NOW;

/**
 * Five slots, each naming the subscription the suite tests it as.
 *
 * The fixtures used to set only `slotNEnabled`, because a locked slot knew its
 * own kind from its position. Every slot now takes its kind from settings, so a
 * test that wants Vercel Token Pass in slot 1 has to say so, exactly as a user
 * would.
 */
const slotValues = (over: Record<string, unknown> = {}) => ({
  slot1Kind: 'vercel-token-pass',
  slot2Kind: 'opencode-go',
  ...over,
});

/**
 * An $80 pass, stated rather than defaulted.
 *
 * These were written when the Token Pass granted $80 and the catalogue default
 * matched, so the allowance was left implicit. Vercel raised the grant to $150
 * on 2026-11-13, and a test that says "$16.00 of the pass is 20%" is asserting
 * arithmetic, not the catalogue — leaving it implicit made it assert the
 * default instead, and it broke the moment the default moved. Stating the pass
 * size keeps each test's own claim intact and puts the default where it belongs:
 * in the tests that are about the default.
 */
const SMALL_PASS = { slot1Allowance: 80 } as const;

const keys = { gateway: 'vck_test', opencode: 'oc_s_test', codex: null };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const credits = (balance: number, totalUsed: number) => json({ balance, total_used: totalUsed });

/**
 * `/v1/credits` as it actually answers now: a `token_pass` object beside the
 * pool figures.
 *
 * The object is the only part of the response that describes the pass. Its
 * absence is why every fixture above still exercises the pool fallback.
 */
const creditsWithPass = (args: {
  balance: number;
  totalUsed: number;
  passRemaining: number;
  resetsAt?: string | null;
}) => json({
  balance: args.balance,
  total_used: args.totalUsed,
  token_pass: {
    remaining: String(args.passRemaining),
    // The endpoint sends an ISO instant. A null here is the case where the field
    // is absent, which must fall back to the configured renewal day.
    ...(args.resetsAt === null ? {} : { resets_at: args.resetsAt ?? '2026-12-20T08:00:00.000Z' }),
  },
});

const report = (days: { day: string; usd: number }[]) => json({
  results: days.map(entry => ({ day: entry.day, total_cost: entry.usd })),
});

const usage = (over: Partial<Record<'rolling' | 'weekly' | 'monthly', number>> = {}) => json({
  usage: {
    rolling: { status: 'ok', percent: over.rolling ?? 9, resetsAt: '2026-11-09T18:00:11Z' },
    // Four days out, not seven: a weekly window resetting exactly seven days
    // from NOW would begin today, which is a degenerate period that no real
    // reading produces and that puts every stored sample outside the window.
    weekly: { status: 'ok', percent: over.weekly ?? 20, resetsAt: '2026-11-13T00:00:00Z' },
    monthly: { status: 'ok', percent: over.monthly ?? 17, resetsAt: '2026-12-06T14:22:07Z' },
  },
});

/**
 * A fetch that answers by URL. Routing on the path rather than the call order
 * keeps each test's intent readable and stops a reordered call from silently
 * feeding one source another's fixture.
 */
const router = (handlers: {
  credits?: () => Response;
  report?: () => Response;
  usage?: () => Response;

}) => vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes('/v1/credits')) return handlers.credits?.() ?? credits(2.36, 82.64);
  if (url.includes('/v1/report')) return handlers.report?.() ?? report([]);
  if (url.includes('/v1/usage')) return handlers.usage?.() ?? usage();
  throw new Error(`unexpected url ${url}`);
}) as unknown as typeof fetch;

const collector = (fetch: typeof globalThis.fetch) => createCollector({ now, fetch });

/** A Codex window as the provider publishes it: a percent and its own reset. */
const WEEKLY_AT_28 = {
  label: 'Weekly limit',
  usedPercent: 28,
  resetsAt: '2026-11-20T00:00:00.000Z',
};

describe('Vercel Token Pass', () => {
  it('reads the pass-only spend the report attributes to token-pass', async () => {
    const snapshot = await collector(router({
      report: () => report([{ day: '2026-10-20', usd: 80.02 }]),
    })).measure(readSlots(slotValues(SMALL_PASS)), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.status).toBe('ok');
    expect(vercel.allowanceUsd).toBe(80);
    expect(vercel.spentUsd).toBeCloseTo(80.02, 5);
    expect(vercel.usedPercent).toBeCloseTo(100.025, 2);
    // The pass is spent out, so nothing is left of it — the pool may still hold
    // the gateway's own $5, but that money is not the pass's to spend.
    expect(vercel.remainingUsd).toBe(0);
  });

  it('falls back to pool arithmetic when the report has no days', async () => {
    // The pool is $85 = $80 pass + $5 gateway credit, and the pass is drawn
    // down first. total_used 82.64 therefore means the pass is fully spent and
    // the remaining 2.64 came from the free credit, leaving exactly the 2.36
    // balance the endpoint reports. Pass spend is min(total_used, $80).
    const snapshot = await collector(router({ credits: () => credits(2.36, 82.64) }))
      .measure(readSlots(slotValues(SMALL_PASS)), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.spentUsd).toBeCloseTo(80, 5);
    expect(vercel.usedPercent).toBeCloseTo(100, 5);
    expect(vercel.remainingUsd).toBe(0);
  });

  it('anchors the period to the 20th, not the 1st', async () => {
    const snapshot = await collector(router({})).measure(readSlots(slotValues()), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.periodStart).toBe('2026-10-20');
    expect(vercel.renewal).toBe('2026-11-20');
  });

  it('treats 401 as a credential problem and 403 as an unreadable one', async () => {
    const unauth = await collector(router({ credits: () => json({}, 401) }))
      .measure(readSlots(slotValues()), keys);
    expect(unauth.slots[0]!.status).toBe('unauthenticated');

    const forbidden = await collector(router({ credits: () => json({}, 403) }))
      .measure(readSlots(slotValues()), keys);
    expect(forbidden.slots[0]!.status).toBe('unavailable');
  });

  it('never reports a failed read as a zero balance', async () => {
    const snapshot = await collector(router({ credits: () => json({ broken: true }) }))
      .measure(readSlots(slotValues()), keys);
    expect(snapshot.slots[0]!.status).toBe('unavailable');
    expect(snapshot.slots[0]!.usedPercent).toBeNull();
  });

  it('draws the report series when the report has days', async () => {
    const snapshot = await collector(router({
      report: () => report([
        { day: '2026-10-20', usd: 8 },
        { day: '2026-10-21', usd: 8 },
      ]),
    })).measure(readSlots(slotValues(SMALL_PASS)), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.daily.length).toBe(21);
    // The report is now the authority, so the last point equals the headline
    // with no rescaling: $16.00 of an $80 pass is 20%.
    expect(vercel.daily.at(-1)!.percent).toBeCloseTo(vercel.usedPercent!, 6);
    expect(vercel.daily.at(-1)!.percent).toBeCloseTo(20, 5);
    expect(vercel.daily[0]!.percent).toBeCloseTo(10, 5);
  });

  it('keeps the drawn line inside the allowance rule the headline reports', async () => {
    const snapshot = await collector(router({
      // A report that overstates spend relative to the pass, as the real one does.
      report: () => report([{ day: '2026-10-20', usd: 90 }]),
    })).measure(readSlots(slotValues(SMALL_PASS)), keys);
    const vercel = snapshot.slots[0]!;
    // $90 of an $80 pass is genuinely over, and the row must say so rather than
    // quietly clamping to 100.
    expect(vercel.usedPercent).toBeCloseTo(112.5, 2);
  });

  it('stops projecting when spend ended before today', async () => {
    // Spend stops 2026-10-25 but NOW is 2026-11-09, which is the live Token Pass
    // shape: the credit ran out and the gateway reports no further cost.
    const snapshot = await collector(router({
      report: () => report([
        { day: '2026-10-20', usd: 40 },
        { day: '2026-10-25', usd: 40 },
      ]),
    })).measure(readSlots(slotValues(SMALL_PASS)), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.lastSpendDay).toBe('2026-10-25');
    // A trailing rate across fifteen dead days would name a hit day for spend
    // that is never coming, so no rate is reported — and the row says the limit
    // was already reached instead of naming a future day it cannot project.
    expect(vercel.ratePercentPerDay).toBeNull();
    expect(vercel.usedPercent).toBeCloseTo(100, 5);
    expect(vercel.hitDay).toBe('2026-11-09');
  });

  it('still projects when spend runs up to today', async () => {
    const snapshot = await collector(router({
      report: () => report([
        { day: '2026-10-20', usd: 10 },
        { day: '2026-11-09', usd: 60 },
      ]),
    })).measure(readSlots(slotValues()), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.lastSpendDay).toBe('2026-11-09');
    expect(vercel.ratePercentPerDay).not.toBeNull();
  });

  it('measures the percentage against the allowance the row prints', async () => {
    // A larger pass than the $80 the catalogue advertises. The row prints its
    // dollars against the figure in settings, so the percentage beside them must
    // divide by that same figure. Dividing by the $80 constant instead produced
    // "$35.28 of $150.00 spent" beside a "44%" that was really 35.28/80 = 23.5%,
    // and the hit-day projection inherited the error.
    const snapshot = await collector(router({
      report: () => report([{ day: '2026-11-09', usd: 35.28 }]),
    })).measure(readSlots(slotValues({ slot1Allowance: 150 })), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.spentUsd).toBeCloseTo(35.28, 2);
    expect(vercel.usedPercent).toBeCloseTo(23.52, 2);
    // The two figures now agree, which is the whole assertion: the percentage is
    // the dollars over the same allowance the row shows.
    expect(vercel.usedPercent).toBeCloseTo(vercel.spentUsd! / 150 * 100, 6);
  });

  it('caps the no-report fallback at the configured allowance, not $80', async () => {
    // The same mismatch reached the fallback path: total_used is pool-wide, so it
    // is capped at the pass. Capping at the constant reported a $150 pass as
    // fully spent once $80 of it was gone.
    const snapshot = await collector(router({ credits: () => credits(55, 95) }))
      .measure(readSlots(slotValues({ slot1Allowance: 150 })), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.spentUsd).toBeCloseTo(95, 5);
    expect(vercel.usedPercent).toBeCloseTo(95 / 150 * 100, 5);
    expect(vercel.remainingUsd).toBeCloseTo(55, 5);
  });

  it('reads the pass balance rather than the pool lifetime total', async () => {
    // The live bug, in the figure it produced. `/v1/credits` gained a
    // `token_pass` object that this source did not read, so the row fell through
    // to the pool's lifetime `total_used` ($218.19), clamped it to the $150
    // allowance, and reported a pass with $29.23 left as 100% spent.
    const snapshot = await collector(router({
      credits: () => creditsWithPass({
        balance: -0.22,
        totalUsed: 218.19,
        passRemaining: 29.23,
      }),
      // The report answers 402 while the gateway balance is negative, which is
      // why the pool fallback was the only thing left running.
      report: () => json({ error: { type: 'insufficient_funds' } }, 402),
    })).measure(readSlots(slotValues({ slot1Allowance: 150 })), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.status).toBe('ok');
    expect(vercel.spentUsd).toBeCloseTo(120.77, 2);
    expect(vercel.usedPercent).toBeCloseTo(120.77 / 150 * 100, 2);
    expect(vercel.usedPercent).toBeCloseTo(80.51, 2);
    expect(vercel.remainingUsd).toBeCloseTo(29.23, 2);
    // The old code answered 100 here, which is the assertion that pins the fix.
    expect(vercel.usedPercent).toBeLessThan(100);
  });

  it('projects from the period average when the report is refused', async () => {
    // THE REFUSED-REPORT CASE. `/v1/report` answers 402 on every path while the
    // AI Gateway pool balance is negative — the live state on 2026-12-07 — so the
    // row had one point, `ratePercentPerDay` was null, and the dashed trend line
    // silently disappeared with nothing on screen saying why. The pass still
    // answers exactly, so its period average is real arithmetic on two figures
    // the provider did publish: 94% used, 18 days into a period that began Nov 20.
    const snapshot = await collector(router({
      credits: () => creditsWithPass({
        balance: -0.22, totalUsed: 238, passRemaining: 8.69,
        resetsAt: '2026-11-20T08:00:00.000Z',
      }),
      report: () => json({ error: { type: 'insufficient_funds' } }, 402),
    })).measure(readSlots(slotValues({ slot1Allowance: 150, slot1RenewalDay: 20 })), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.status).toBe('ok');
    expect(vercel.usedPercent).toBeCloseTo(94.207, 2);
    // The series is still one point: the average is not a history, and the chart
    // must keep drawing a marker rather than a curve it cannot justify.
    expect(vercel.daily).toHaveLength(1);
    expect(vercel.historyRefused).toBe(true);
    // The period began 2026-10-20, so 21 days have elapsed: 4.49%/day.
    expect(vercel.rateBasis).toBe('period');
    expect(vercel.ratePercentPerDay).toBeCloseTo(94.207 / 21, 2);
    // The old code reported null here and drew no line at all, which is the
    // assertion that pins this fix.
    expect(vercel.ratePercentPerDay).not.toBeNull();
    // A forecast from it outruns the allowance, so a hit day is named.
    expect(vercel.projectedPercent).toBeGreaterThan(100);
    expect(vercel.hitDay).not.toBeNull();
  });

  it('does not blame the gateway balance for a report that failed another way', async () => {
    // A 500 loses the history just as completely as a 402, but the row prints
    // "top up the AI Gateway balance" beside it and that fix is wrong here. The
    // refusal flag is what the row keys that sentence on, so it stays false.
    const snapshot = await collector(router({
      credits: () => creditsWithPass({
        balance: 5, totalUsed: 100, passRemaining: 40,
        resetsAt: '2026-11-20T08:00:00.000Z',
      }),
      report: () => json({ error: 'internal' }, 500),
    })).measure(readSlots(slotValues({ slot1Allowance: 150 })), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.status).toBe('ok');
    expect(vercel.historyRefused).toBe(false);
    expect(vercel.rateBasis).toBe('none');
    expect(vercel.ratePercentPerDay).toBeNull();
  });

  it('prefers the trailing rate whenever the report does answer', async () => {
    // The period average is the fallback, never the first choice: a seven-day
    // slope reacts to a burst last week, and averaging the whole period does not.
    const snapshot = await collector(router({
      credits: () => creditsWithPass({
        balance: 1, totalUsed: 100, passRemaining: 30,
        resetsAt: '2026-11-20T08:00:00.000Z',
      }),
      report: () => report([
        { day: '2026-10-25', usd: 50 },
        { day: '2026-11-09', usd: 8 },
      ]),
    })).measure(readSlots(slotValues({ slot1Allowance: 150 })), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.historyRefused).toBe(false);
    expect(vercel.rateBasis).toBe('recent');
    expect(vercel.daily.length).toBeGreaterThan(1);
  });

  it('claims no rate when a provider publishes no history at all', async () => {
    // Codex and Antigravity never publish a daily series, so their single point
    // is permanent rather than a refusal. Inventing a period average from "28%
    // of a month, 24 days in" would state a rate the provider never published.
    const snapshot = await collector(router({})).measure(
      readSlots(slotValues({ slot3Kind: 'codex' })),
      { ...keys, codex: { status: 'ok', planLabel: null, windows: [WEEKLY_AT_28] } },
    );
    const codex = snapshot.slots[2]!;
    expect(codex.status).toBe('ok');
    expect(codex.daily).toHaveLength(1);
    expect(codex.historyRefused).toBe(false);
    expect(codex.rateBasis).toBe('none');
    expect(codex.ratePercentPerDay).toBeNull();
  });

  it('takes the pass reset as the period boundary when the endpoint sends one', async () => {
    // The configured renewal day is 20 by default, and the live reset agrees with
    // it here — so the assertion is on the instants that disagree, where only
    // the pass's own date gives the right window.
    const snapshot = await collector(router({
      credits: () => creditsWithPass({
        balance: 0,
        totalUsed: 100,
        passRemaining: 50,
        resetsAt: '2026-11-25T08:00:00.000Z',
      }),
    })).measure(readSlots(slotValues({ slot1Allowance: 150, slot1RenewalDay: 20 })), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.renewal).toBe('2026-11-25');
    expect(vercel.periodEnd).toBe('2026-11-09');
  });

  it('prefers the live pass to a lagging report without letting them disagree', async () => {
    // The report lags, so it is the shape and not the total. Whatever total the
    // pass supplies, the drawn line is rescaled onto it — so the last point
    // equals the headline and the chart cannot contradict the row above it.
    //
    // No `resets_at` here on purpose: a pass-supplied reset moves the window
    // start to a month before it, and these report days have to fall inside the
    // window for the shape to exist at all.
    const snapshot = await collector(router({
      credits: () => creditsWithPass({
        balance: 0, totalUsed: 100, passRemaining: 75, resetsAt: null,
      }),
      report: () => report([
        { day: '2026-10-20', usd: 10 },
        { day: '2026-10-21', usd: 10 },
      ]),
    })).measure(readSlots(slotValues({ slot1Allowance: 150 })), keys);
    const vercel = snapshot.slots[0]!;
    // $150 - $75 left is $75 spent, so half the pass is gone — not the $20 the
    // report has caught up to.
    expect(vercel.spentUsd).toBeCloseTo(75, 5);
    expect(vercel.usedPercent).toBeCloseTo(50, 5);
    expect(vercel.daily.at(-1)!.percent).toBeCloseTo(vercel.usedPercent!, 6);
  });

  it('clamps a topped-up pass at zero spend rather than reporting negative', async () => {
    // A pass can hold more than the configured allowance — a top-up, or a
    // settings figure left behind by a smaller pass. `allowance - remaining` goes
    // negative, and "-$10.00 of $150.00 spent" is not a thing the row may print.
    const snapshot = await collector(router({
      credits: () => creditsWithPass({
        balance: 40, totalUsed: 10, passRemaining: 160,
      }),
    })).measure(readSlots(slotValues({ slot1Allowance: 150 })), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.spentUsd).toBe(0);
    expect(vercel.usedPercent).toBe(0);
  });
});

describe('OpenCode Go', () => {
  it('rejects a negative percentage instead of rendering it as spend', async () => {
    // The endpoint cannot mean "-50% used". Taken at face value it renders
    // "-50%" beside an empty bar with no warning, and the collector would
    // project a hit day further out than the real one.
    //
    // Every window is made unusable here. Only one of them drives the meter,
    // so a negative reading left in another would otherwise be ignored and this
    // test would pass without proving that anything rejects it.
    const snapshot = await collector(router({
      usage: () => json({
        usage: {
          rolling: { status: 'ok', percent: -50, resetsAt: '2026-11-09T18:00:11Z' },
          weekly: { status: 'ok', percent: -50, resetsAt: '2026-11-16T00:00:00Z' },
          monthly: { status: 'ok', percent: -50, resetsAt: '2026-12-06T14:22:07Z' },
        },
      }),
    })).measure(readSlots(slotValues()), keys);
    const opencode = snapshot.slots[1]!;
    expect(opencode.usedPercent).not.toBe(-50);
    expect(opencode.status).not.toBe('ok');
  });

  it('uses the highest remaining valid window when the weekly one is unusable', async () => {
    // A window the endpoint stops publishing should not blank a plan that is
    // otherwise readable. The monthly window is nearer its limit than rolling,
    // so it drives.
    const snapshot = await collector(router({
      usage: () => json({
        usage: {
          rolling: { status: 'ok', percent: 9, resetsAt: '2026-11-09T18:00:11Z' },
          weekly: { status: 'ok', percent: -50, resetsAt: '2026-11-16T00:00:00Z' },
          monthly: { status: 'ok', percent: 17, resetsAt: '2026-12-06T14:22:07Z' },
        },
      }),
    })).measure(readSlots(slotValues()), keys);
    const opencode = snapshot.slots[1]!;
    expect(opencode.status).toBe('ok');
    expect(opencode.usedPercent).toBe(17);
    expect(opencode.periodWindow).toBe('monthly');
    // A monthly share *is* a share of the allowance the user entered, so the
    // row may derive dollars from it.
    expect(opencode.percentOfAllowance).toBe(true);
  });

  it('uses the weekly percentage and the provider reset date', async () => {
    const snapshot = await collector(router({})).measure(readSlots(slotValues()), keys);
    const opencode = snapshot.slots[1]!;
    expect(opencode.status).toBe('ok');
    // The weekly window is the closest to its limit (20% used, above rolling 9
    // and monthly 17), so it drives the meter.
    expect(opencode.usedPercent).toBe(20);
    expect(opencode.periodWindow).toBe('weekly');
    expect(opencode.spentUsd).toBeNull();
    expect(opencode.resetsAt).toBe('2026-11-13T00:00:00Z');
    expect(opencode.renewal).toBe('2026-11-13');
    // A week before the reset, not a calendar month. The month rule would have
    // claimed 2026-10-13 and drawn four weeks of history that do not exist.
    expect(opencode.periodStart).toBe('2026-11-06');
  });

  it('uses rolling when it is the window closest to its limit', async () => {
    // All three windows are eligible: a five-hour window at 85% is more likely
    // to stop the next request than a weekly at 40% or a monthly at 30%.
    const snapshot = await collector(router({
      usage: () => json({
        usage: {
          rolling: { status: 'ok', percent: 85, resetsAt: '2026-11-09T18:00:11Z' },
          weekly: { status: 'ok', percent: 40, resetsAt: '2026-11-13T00:00:00Z' },
          monthly: { status: 'ok', percent: 30, resetsAt: '2026-12-06T14:22:07Z' },
        },
      }),
    })).measure(readSlots(slotValues({ slot2Allowance: 100 })), keys);
    const opencode = snapshot.slots[1]!;
    expect(opencode.status).toBe('ok');
    expect(opencode.usedPercent).toBe(85);
    expect(opencode.periodWindow).toBe('rolling');
    expect(opencode.resetsAt).toBe('2026-11-09T18:00:11Z');
    // A rolling share is not a share of the monthly allowance.
    expect(opencode.percentOfAllowance).toBe(false);
  });

  it('does not derive dollars from a weekly share of a monthly allowance', async () => {
    // The figure in settings is the monthly limit; the headline is now the
    // weekly share. Multiplying one by the other prints a number wrong by the
    // ratio between the windows, in the same notation as a measured one.
    //
    // The allowance is set explicitly: without one the row already refuses to
    // derive dollars, so the test would pass on the wrong reason and would keep
    // passing if the provenance check were removed.
    const snapshot = await collector(router({}))
      .measure(readSlots(slotValues({ slot2Allowance: 100 })), keys);
    const opencode = snapshot.slots[1]!;
    expect(opencode.allowanceEntered).toBe(true);
    expect(opencode.allowanceUsd).toBe(100);
    expect(opencode.percentOfAllowance).toBe(false);
    // Still no dollars: the endpoint never reports any.
    expect(opencode.spentUsd).toBeNull();
    expect(opencode.remainingUsd).toBeNull();
  });

  it('still derives dollars when the monthly window is the one that drove', async () => {
    // The complement of the test above, so removing the flag cannot pass both:
    // a monthly share *is* a share of the allowance the user typed.
    const snapshot = await collector(router({
      usage: () => json({
        usage: {
          rolling: { status: 'ok', percent: 9, resetsAt: '2026-11-09T18:00:11Z' },
          weekly: { status: 'ok', percent: -50, resetsAt: '2026-11-13T00:00:00Z' },
          monthly: { status: 'ok', percent: 17, resetsAt: '2026-12-06T14:22:07Z' },
        },
      }),
    })).measure(readSlots(slotValues({ slot2Allowance: 100 })), keys);
    const opencode = snapshot.slots[1]!;
    expect(opencode.periodWindow).toBe('monthly');
    expect(opencode.percentOfAllowance).toBe(true);
  });

  it('reports the rolling and weekly windows alongside the monthly one', async () => {
    const snapshot = await collector(router({})).measure(readSlots(slotValues()), keys);
    expect(snapshot.slots[1]!.windows.map(w => [w.key, w.percent])).toEqual([
      ['rolling', 9], ['weekly', 20], ['monthly', 17],
    ]);
  });

  it('sends the key as a bearer token with a browser agent', async () => {
    const spy = router({});
    await collector(spy).measure(readSlots(slotValues()), keys);
    const call = (spy as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls
      .find(([url]) => url.includes('/v1/usage'))!;
    const headers = call[1].headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer oc_s_test');
    expect(headers['X-Api-Key']).toBeUndefined();
    expect(headers['User-Agent']).toContain('Mozilla');
  });

  it('treats a rejected key as unauthenticated', async () => {
    const snapshot = await collector(router({ usage: () => json({}, 401) }))
      .measure(readSlots(slotValues()), keys);
    expect(snapshot.slots[1]!.status).toBe('unauthenticated');
  });

  it('uses a discovered key only after the configured one is rejected', async () => {
    // A machine signed in to OpenCode should not need the same credential
    // pasted into settings twice. The discovered key is a fallback: it answers
    // only once the configured key has failed.
    const snapshot = await collector(router({})).measure(
      readSlots(slotValues()),
      { ...keys, opencode: 'sk-h_stale', opencodeFallbacks: ['oc_s_working'] },
    );
    expect(snapshot.slots[1]!.status).toBe('ok');
  });

  it('never lets a failing fallback replace a working key', async () => {
    // The dangerous direction. If the loop kept the last attempt rather than
    // returning the first success, a bad discovered key would blank a slot that
    // the configured key reads fine — turning a working panel into a broken one
    // because an unrelated file on the machine held a stale credential.
    const spy = router({});
    const snapshot = await collector(spy).measure(
      readSlots(slotValues()),
      { ...keys, opencodeFallbacks: ['sk-h_stale'] },
    );
    expect(snapshot.slots[1]!.status).toBe('ok');
    expect(snapshot.slots[1]!.usedPercent).toBe(20);
    // Only the configured key was sent: the fallback is not even attempted
    // once the first key answers, so a dead credential is never transmitted.
    const sent = (spy as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls
      .filter(([url]) => url.includes('/v1/usage'))
      .map(([, init]) => (init.headers as Record<string, string>).Authorization);
    expect(sent).toEqual(['Bearer oc_s_test']);
  });

  it('does not mask a rejected key with the fallback\'s failure reason', async () => {
    // Both keys are rejected. The reason reported must be the configured key's
    // — "your key was rejected" is actionable — not whatever the discovered key
    // happened to return.
    let call = 0;
    const snapshot = await collector(vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/credits')) return credits(2.36, 82.64);
      if (url.includes('/v1/report')) return report([]);
      if (url.includes('/v1/usage')) {
        call += 1;
        return call === 1 ? json({}, 401) : json({}, 503);
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch).measure(
      readSlots(slotValues()),
      { ...keys, opencodeFallbacks: ['sk-h_stale'] },
    );
    expect(snapshot.slots[1]!.status).toBe('unauthenticated');
  });

  it('is a single point when nothing has been sampled yet', async () => {
    const snapshot = await collector(router({})).measure(readSlots(slotValues()), keys);
    expect(snapshot.slots[1]!.daily).toEqual([{ day: '2026-11-09', percent: 20 }]);
    expect(snapshot.slots[1]!.ratePercentPerDay).toBeNull();
  });

  it('draws a trend once earlier days have been sampled', async () => {
    // OpenCode publishes only a live percentage, so the series comes from our
    // own observations. Two earlier days plus today is the minimum that can
    // produce a slope at all.
    const store = createSampleStore(new Database(':memory:'));
    // 11-03 is before this period began (the window starts 11-06), so it is a
    // finished period's sample and must not appear on this chart.
    store.observe('2026-11-03', 4, 0, '2026-11-03', 'weekly');
    // Below the live 20%, because a cumulative counter only rises. A stored
    // sample above the live reading is a counter that went backwards, which
    // yields a negative rate and no trend to assert.
    store.observe('2026-11-06', 3, 0, '2026-11-06', 'weekly');

    const snapshot = await createCollector({ now, fetch: router({}), samples: store })
      .measure(readSlots(slotValues()), keys);
    const opencode = snapshot.slots[1]!;
    // The series is zero-filled from the period start and carries each sampled
    // level forward, ending on the live reading.
    expect(opencode.daily.length).toBeGreaterThan(1);
    expect(opencode.daily.at(-1)!.percent).toBeCloseTo(20, 5);
    expect(opencode.daily[0]!.percent).toBeCloseTo(3, 5);
    expect(opencode.ratePercentPerDay).toBeGreaterThan(0);
  });

  it('ends the drawn line on the live reading, not on the first sample of the day', async () => {
    // The store keeps the FIRST reading of a day, because the counter is
    // cumulative and the last reading would make every day look like it ended
    // mid-surge. But the live read is later and just as real, and the chart
    // labels its own endpoint: leaving the stored 9% there printed "OpenCode Go
    // 9%" on the chart beside a row reading 20% for the same subscription.
    const store = createSampleStore(new Database(':memory:'));
    // Two samples must survive, or the collector takes its single-point branch
    // and the drawn series never passes through here at all.
    store.observe('2026-11-06', 9, 0, '2026-11-06', 'weekly');
    store.observe('2026-11-09', 9, 0, '2026-11-06', 'weekly');

    const snapshot = await createCollector({ now, fetch: router({}), samples: store })
      .measure(readSlots(slotValues()), keys);
    const opencode = snapshot.slots[1]!;
    expect(opencode.usedPercent).toBe(20);
    // 11-06 was sampled at 9% and today's stored sample also says 9%, but the
    // provider now reports 20% — so the drawn line must end at 20, not 9.
    expect(opencode.daily.at(-1)!.percent).toBeCloseTo(20, 5);
  });

  it('does not draw a monthly sample beside a weekly one', async () => {
    // Each window's percentage is a share of its OWN cap, so the same number
    // means different things under different windows. Live readings showed
    // weekly 36 beside monthly 32 — impossible if both were shares of one
    // budget. A stored monthly sample therefore cannot join a weekly series: it
    // would draw the line starting above where the weekly window really began,
    // or falling when the window changed, which reads as spend reversing.
    const store = createSampleStore(new Database(':memory:'));
    // Both on earlier days: today's point is pinned to the live reading, so a
    // sample stored for today would be overwritten and prove nothing.
    store.observe('2026-11-06', 19, 0, '2026-11-06', 'monthly');
    store.observe('2026-11-07', 18, 0, '2026-11-06', 'weekly');

    const snapshot = await createCollector({ now, fetch: router({}), samples: store })
      .measure(readSlots(slotValues()), keys);
    const opencode = snapshot.slots[1]!;
    expect(opencode.periodWindow).toBe('weekly');
    // The monthly 19 is absent and the weekly 18 is present. The live reading
    // is 20, so 18 can only come from the weekly sample.
    expect(opencode.daily.map(point => point.percent)).not.toContain(19);
    expect(opencode.daily.map(point => point.percent)).toContain(18);
  });

  it('keeps the first reading of a day so the series cannot drift upward', async () => {
    const store = createSampleStore(new Database(':memory:'));
    store.observe('2026-11-09', 12, 0, '2026-11-06', 'weekly');
    store.observe('2026-11-09', 17, 0, '2026-11-06', 'weekly');
    // A cumulative counter read twice in a day reports more the second time;
    // the first reading is the one that matches when the day began.
    expect(store.read('2026-11-06', 'weekly')).toEqual([{ day: '2026-11-09', percent: 12 }]);
  });

  it('drops samples from a finished period', async () => {
    const store = createSampleStore(new Database(':memory:'));
    store.observe('2026-10-01', 90, 0, '2026-10-01', 'weekly');
    store.clear('2026-11-06');
    // Drawing a 90% sample beside this period's 17% would show spend going
    // backwards, which reads as a refund rather than a renewal.
    expect(store.read('2026-10-01', 'weekly')).toEqual([]);
  });
});

describe('a provider value that cannot be true', () => {
  /** A usage body with an arbitrary monthly reset instant. */
  const withReset = (resetsAt: string) => json({
    usage: { monthly: { status: 'ok', percent: 17, resetsAt } },
  });
  it('ignores a reset more than a year out instead of trusting it', async () => {
    // The reset becomes the period start, and the sample store is pruned to
    // everything on or after it. A reset in 2099 would put that start in the
    // future and wipe every recorded sample, blanking the trend for good.
    const store = createSampleStore(new Database(':memory:'));
    store.observe('2026-11-01', 5, Date.parse('2026-11-01T12:00:00Z'), '2026-10-20', 'weekly');
    store.observe('2026-11-05', 9, Date.parse('2026-11-05T12:00:00Z'), '2026-10-20', 'weekly');
    const before = store.read('2026-10-20', 'weekly').length;
    expect(before).toBe(2);
    const snapshot = await createCollector({
      now,
      fetch: router({ usage: () => withReset('2099-01-01T00:00:00Z') }),
      samples: store,
    }).measure(readSlots(slotValues()), keys);
    // The history survives, and the slot still reports its live percentage.
    expect(store.read('2026-10-20', 'weekly').length).toBeGreaterThanOrEqual(before);
    const opencode = snapshot.slots.find(slot => slot.kind === 'opencode-go')!;
    expect(opencode.status).toBe('ok');
    expect(opencode.usedPercent).toBeCloseTo(17, 1);
  });
  it('still believes a reset inside the horizon', async () => {
    const snapshot = await collector(router({ usage: () => withReset('2026-12-06T14:22:07Z') }))
      .measure(readSlots(slotValues()), keys);
    const opencode = snapshot.slots.find(slot => slot.kind === 'opencode-go')!;
    expect(opencode.periodStart).toBe('2026-11-06');
    expect(opencode.renewal).toBe('2026-12-06');
  });
  it('caps how many provider-named windows reach a snapshot', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`window${i}`, { status: 'ok', percent: i, resetsAt: null }]),
    );
    const snapshot = await collector(router({
      usage: () => json({ usage: { ...many, monthly: { status: 'ok', percent: 17, resetsAt: null } } }),
    })).measure(readSlots(slotValues()), keys);
    const opencode = snapshot.slots.find(slot => slot.kind === 'opencode-go')!;
    expect(opencode.windows.length).toBeLessThanOrEqual(8);
  });
});

describe('combined view', () => {
  it('counts subscriptions in trouble instead of averaging their percentages', async () => {
    const snapshot = await collector(router({})).measure(readSlots(slotValues(SMALL_PASS)), keys);
    // Vercel is spent out at 100%, OpenCode is at 17% with no projection, so one
    // of the two needs attention. The old headline was a weighted mean — 90.78%
    // here — which reported a number whose weight for OpenCode was the $10
    // subscription price standing in for a per-model limit nobody can read.
    expect(snapshot.overall.readable).toBe(2);
    expect(snapshot.overall.attention).toBe(1);
  });

  it('counts a slot that is on pace to run out even when it has not yet', async () => {
    // This is the case a combined average could not express at all: 62.5% used
    // is unremarkable until you know it happened in the last week. Neither slot
    // is over its limit, so the count can only come from the pace branch — and
    // it is the only thing that distinguishes this snapshot from a quiet one.
    const snapshot = await collector(router({
      credits: () => credits(30, 50),
      report: () => report([
        { day: '2026-11-08', usd: 45 },
        { day: '2026-11-09', usd: 5 },
      ]),
    })).measure(readSlots(slotValues(SMALL_PASS)), keys);
    const vercel = snapshot.slots[0]!;
    expect(vercel.usedPercent).toBeCloseTo(62.5, 5);
    expect(vercel.hitDay).not.toBeNull();
    const opencode = snapshot.slots.find(slot => slot.kind === 'opencode-go')!;
    expect(opencode.usedPercent).toBe(20);
    expect(opencode.hitDay).toBeNull();
    // Nothing is at or over 100%, so a count of 1 proves the pace half ran.
    expect(snapshot.overall.attention).toBe(1);
  });
  it('reads the plan percentage BB publishes, with no denominator to invent', async () => {
    // The provider reports how much of the plan is gone. That number needs no
    // allowance behind it, which is the whole reason this slot stopped counting
    // tokens: a percentage cannot be wrong about a ceiling it never used.
    const snapshot = await collector(router({})).measure(
      readSlots(slotValues({ slot3Kind: 'codex' })),
      { ...keys, codex: { status: 'ok', planLabel: 'Plus', windows: [WEEKLY_AT_28] } },
    );
    const codex = snapshot.slots.find(slot => slot.kind === 'codex')!;
    expect(codex.status).toBe('ok');
    expect(codex.usedPercent).toBeCloseTo(28, 5);
    expect(codex.resetsAt).toBe(WEEKLY_AT_28.resetsAt);
    // A metered plan is not billed per token, so no dollar figure exists and
    // none is invented from the percentage.
    expect(codex.spentUsd).toBeNull();
    expect(codex.remainingUsd).toBeNull();
  });
  it('reports the window closest to its limit, not the one that resets last', async () => {
    // Codex publishes a five-hour window and a weekly one. The five-hour window
    // at 91% is the one the next requests will hit first, so it drives the
    // meter even though the weekly window has the later reset.
    const snapshot = await collector(router({})).measure(
      readSlots(slotValues({ slot3Kind: 'codex' })),
      {
        ...keys,
        codex: {
          status: 'ok',
          planLabel: 'Plus',
          windows: [
            { label: 'Five hour limit', usedPercent: 91, resetsAt: '2026-11-09T17:00:00.000Z' },
            WEEKLY_AT_28,
          ],
        },
      },
    );
    const codex = snapshot.slots.find(slot => slot.kind === 'codex')!;
    expect(codex.usedPercent).toBeCloseTo(91, 5);
    expect(codex.resetsAt).toBe('2026-11-09T17:00:00.000Z');
    expect(codex.periodWindow).toBe('Five hour limit');
    // Both windows stay in the snapshot, so the weekly reading is still there.
    expect(codex.windows.map(window => window.key)).toContain('Weekly limit');
  });
  it('treats a provider that never answered as unavailable, not as zero', async () => {
    // No provider registered for the id: either it is not enabled or nobody is
    // signed in. A plan with an unknown balance is not a plan with an empty one,
    // and a 0% row would read as "nothing spent".
    const snapshot = await collector(router({})).measure(
      readSlots(slotValues({ slot3Kind: 'codex' })),
      { ...keys, codex: null },
    );
    const codex = snapshot.slots.find(slot => slot.kind === 'codex')!;
    expect(codex.status).toBe('unavailable');
    expect(codex.usedPercent).toBeNull();
  });
  it('maps a rejected sign-in to unauthenticated rather than unavailable', async () => {
    const snapshot = await collector(router({})).measure(
      readSlots(slotValues({ slot3Kind: 'codex' })),
      { ...keys, codex: { status: 'unauthenticated' } },
    );
    const codex = snapshot.slots.find(slot => slot.kind === 'codex')!;
    expect(codex.status).toBe('unauthenticated');
    expect(codex.usedPercent).toBeNull();
  });
  it('does not count an unreadable slot as being in trouble', async () => {
    // An unreadable slot has no percentage, so it cannot be over its limit. It
    // also must not be counted as "fine": it simply drops out of both counts,
    // and `readable` is what tells the reader it was not looked at.
    const snapshot = await collector(router({ usage: () => json({}, 500) }))
      .measure(readSlots(slotValues(SMALL_PASS)), keys);
    expect(snapshot.overall.readable).toBe(1);
    expect(snapshot.overall.attention).toBe(1);
    expect(snapshot.slots[1]!.status).toBe('unavailable');
  });
});

describe('slots', () => {
  it('leaves an untracked slot out of the totals but keeps its row', async () => {
    // Untracking is now the only off switch: the slot names no subscription
    // rather than carrying a separate flag beside it, so there is no state where
    // "off" and "tracks OpenCode" can disagree.
    const snapshot = await collector(router({}))
      .measure(readSlots(slotValues({ slot2Kind: 'none' })), keys);
    expect(snapshot.slots[1]!.status).toBe('disabled');
    expect(snapshot.overall.readable).toBe(1);
    expect(snapshot.overall.configured).toBe(1);
  });

  it('does not call any endpoint for a slot that is off', async () => {
    const spy = router({});
    await collector(spy).measure(readSlots(slotValues({ slot2Kind: 'none' })), keys);
    const urls = (spy as unknown as { mock: { calls: [string][] } }).mock.calls.map(([url]) => url);
    expect(urls.some(url => url.includes('/v1/usage'))).toBe(false);
  });

  it('tracks whichever subscription a slot names, in any slot', async () => {
    // The point of the change: Vercel Token Pass in slot 3 and OpenCode in slot
    // 1 must read exactly as they did in slots 1 and 2, because a slot is a
    // position now and nothing else.
    const snapshot = await collector(router({}))
      .measure(readSlots({ slot1Kind: 'opencode-go', slot3Kind: 'vercel-token-pass' }), keys);
    expect(snapshot.slots[0]!.source).toBe('opencode-usage');
    expect(snapshot.slots[0]!.status).toBe('ok');
    expect(snapshot.slots[2]!.source).toBe('vercel-gateway');
    expect(snapshot.slots[2]!.status).toBe('ok');
  });

  it('measures an Antigravity slot from the CLI report, on its own weekly reset', async () => {
    // The fourth source, end to end: the CLI's report enters as data and leaves
    // as a percentage and a reset date, with no dollar figure and no history the
    // CLI never published.
    const snapshot = await collector(router({}))
      .measure(readSlots(slotValues({ slot3Kind: 'antigravity' })), {
        ...keys,
        antigravity: {
          status: 'ok',
          groups: [{
            name: 'Gemini Models',
            buckets: [
              { name: 'Weekly limit', window: 'weekly', usedPercent: 12, resetsAt: '2026-11-16T00:00:00.000Z' },
              { name: 'Five Hour limit', window: '5h', usedPercent: 80, resetsAt: '2026-11-09T17:00:00.000Z' },
            ],
          }],
        },
      });
    const antigravity = snapshot.slots[2]!;
    expect(antigravity.status).toBe('ok');
    // The five-hour window at 80% is closer to its limit than the weekly one at
    // 12%, so it drives the meter.
    expect(antigravity.usedPercent).toBeCloseTo(80, 5);
    expect(antigravity.resetsAt).toBe('2026-11-09T17:00:00.000Z');
    expect(antigravity.periodWindow).toBe('Five Hour limit');
    // A share of a plan Google never prices: no dollars, and the row must not
    // derive any from the slot's nominal allowance.
    expect(antigravity.spentUsd).toBeNull();
    expect(antigravity.percentOfAllowance).toBe(false);
    // No history endpoint exists, so the series is a marker rather than a curve.
    expect(antigravity.daily).toEqual([{ day: '2026-11-09', percent: 80 }]);
    expect(antigravity.ratePercentPerDay).toBeNull();
  });

  it('leaves an Antigravity slot unreadable rather than 0% when the CLI was never run', async () => {
    // No answer at all is the state a fresh install is in: the CLI is missing or
    // signed out. A 0% row would read as "nothing spent on Gemini".
    const snapshot = await collector(router({}))
      .measure(readSlots(slotValues({ slot2Kind: 'antigravity' })), { ...keys, antigravity: null });
    expect(snapshot.slots[1]!.status).toBe('unavailable');
    expect(snapshot.slots[1]!.usedPercent).toBeNull();
  });

  it('measures a slot naming a readable kind, and never asks for a typed figure', async () => {
    // What replaced the manual slot. A kind is only in the catalogue if the
    // plugin can read it, so every tracked slot in this suite comes back with a
    // measured percentage and no path asks the user for a number.
    const snapshot = await collector(router({}))
      .measure(readSlots(slotValues({ slot3Kind: 'codex' })), {
        ...keys,
        codex: { status: 'ok', planLabel: 'Plus', windows: [WEEKLY_AT_28] },
      });
    const codex = snapshot.slots[2]!;
    expect(codex.status).toBe('ok');
    expect(codex.usedPercent).toBeCloseTo(28, 5);
  });

  it('has no manual source left for the collector to dispatch to', async () => {
    // The structural claim behind removing the hand-entered path: no slot the
    // catalogue can produce reaches a manual measurement, and no slot status
    // reports a missing figure, because no such status exists any more. A
    // regression that re-added a typed-figure source would have to reintroduce
    // both the `manual` source and `unentered` to satisfy the types, and this
    // test would then fail on the assertion below.
    const snapshot = await collector(router({}))
      .measure(readSlots(slotValues({ slot3Kind: 'codex', slot4Kind: 'opencode-go' })), keys);
    for (const slot of snapshot.slots) {
      expect(LIVE_SOURCES).toContain(slot.source);
      expect(['ok', 'disabled', 'unauthenticated', 'unavailable']).toContain(slot.status);
    }
    // No slot named a `manual` kind, so every slot above is tracked. The one
    // that was not asked for still reports a live source name — untracked slots
    // carry a placeholder — which is why `enabled` is what decides, never the
    // source string alone.
    // And the catalogue itself names only those sources, so the claim above is
    // not just true of this fixture.
    for (const kind of CATALOG) expect(LIVE_SOURCES).toContain(KIND_META[kind].source);
  });

  it('reads a stale kind as an untracked slot, so nothing is measured for it', async () => {
    // The end-to-end version of the requirement that matters most. A slot still
    // storing `claude` from an earlier build must produce a disabled row: no
    // endpoint is called for it, it contributes nothing to the totals, and its
    // label does not turn into a provider the plugin can read. If `readSlot`
    // ever mapped the stale name onto Vercel, this slot would come back `ok`
    // with a real balance under the name of a Claude subscription.
    const spy = router({});
    const snapshot = await collector(spy)
      .measure(readSlots(slotValues({ slot2Kind: 'claude', slot2Allowance: 100 })), keys);
    expect(snapshot.slots[1]!.status).toBe('disabled');
    expect(snapshot.slots[1]!.kind).toBe(NO_KIND);
    expect(snapshot.slots[1]!.label).toBe('Slot 2');
    expect(snapshot.slots[1]!.usedPercent).toBeNull();
    expect(snapshot.overall.configured).toBe(1);
    expect(snapshot.overall.readable).toBe(1);
    const urls = (spy as unknown as { mock: { calls: [string][] } }).mock.calls.map(([url]) => url);
    expect(urls.some(url => url.includes('/v1/usage'))).toBe(false);
  });
});

describe('caching', () => {
  it('serves a second call from cache and refetches only when forced', async () => {
    const spy = router({});
    const c = collector(spy);
    await c.measure(readSlots(slotValues()), keys);
    const afterFirst = (spy as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    await c.measure(readSlots(slotValues()), keys);
    expect((spy as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(afterFirst);
    await c.measure(readSlots(slotValues()), keys, true);
    expect((spy as unknown as { mock: { calls: unknown[] } }).mock.calls.length)
      .toBeGreaterThan(afterFirst);
  });

  it('drops the cache when a setting changes', async () => {
    const spy = router({});
    const c = collector(spy);
    await c.measure(readSlots(slotValues()), keys);
    const before = (spy as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    // A different gateway key is a different question, so it must refetch.
    await c.measure(readSlots(slotValues()), { ...keys, gateway: 'vck_other' });
    expect((spy as unknown as { mock: { calls: unknown[] } }).mock.calls.length)
      .toBeGreaterThan(before);
  });

  it('drops the cache when a discovered gateway key appears', async () => {
    const spy = router({});
    const c = collector(spy);
    await c.measure(readSlots(slotValues()), { ...keys, gateway: '' });
    const before = (spy as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    await c.measure(readSlots(slotValues()), { ...keys, gateway: '', gatewayFallbacks: ['vck_found'] });
    expect((spy as unknown as { mock: { calls: unknown[] } }).mock.calls.length)
      .toBeGreaterThan(before);
  });

  it('uses a discovered gateway key when the configured one is empty', async () => {
    const snapshot = await collector(router({})).measure(
      readSlots(slotValues()),
      { ...keys, gateway: '', gatewayFallbacks: ['vck_found'] },
    );
    expect(snapshot.slots[0]!.status).toBe('ok');
  });

  it('invalidate() forces the next call to refetch', async () => {
    const spy = router({});
    const c = collector(spy);
    await c.measure(readSlots(slotValues()), keys);
    const before = (spy as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    c.invalidate();
    await c.measure(readSlots(slotValues()), keys);
    expect((spy as unknown as { mock: { calls: unknown[] } }).mock.calls.length)
      .toBeGreaterThan(before);
  });
});
