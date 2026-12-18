// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  createAntigravityMonitor,
  normalizeAntigravityReport,
  readAntigravityUsage,
  type AntigravityUsage,
} from './sources/antigravity-usage.js';

/**
 * The Antigravity slot reads a CLI, not an HTTP endpoint, so these tests pin two
 * separate things: the shape the CLI answers with, and what the row says when it
 * cannot answer at all.
 *
 * The fixture below is a real report, copied from `agy -p /usage
 * --output-format json` on a signed-in machine. It matters that it is the real
 * shape rather than an idealised one: the report carries a second group whose
 * buckets are `remaining_fraction: 1` at a 1970 reset for models the account
 * never called, and a parser that trusted that pair would draw a Gemini period
 * starting in 1970.
 */

const TODAY = '2026-12-06';

/** `agy -p /usage --output-format json`, trimmed to the fields that are read. */
const report = (over: {
  weeklyFraction?: number;
  fiveHourFraction?: number;
  weeklyReset?: string;
} = {}) => ({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t99%\n',
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: over.weeklyFraction ?? 0.9,
              reset_time: over.weeklyReset ?? '2026-12-13T01:37:01Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: over.fiveHourFraction ?? 0.25,
              reset_time: '2026-12-06T06:37:01Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
});

describe('normalizeAntigravityReport', () => {
  it('inverts the remaining fraction the CLI reports', () => {
    const usage = normalizeAntigravityReport(report({ weeklyFraction: 0.9 }));
    expect(usage.status).toBe('ok');
    if (usage.status !== 'ok') return;
    const weekly = usage.groups[0]!.buckets[0]!;
    // 90% remaining is 10% used. Reporting the fraction as the percentage would
    // put a nearly full plan at 90% of its allowance.
    expect(weekly.usedPercent).toBeCloseTo(10, 6);
    expect(weekly.resetsAt).toBe('2026-12-13T01:37:01Z');
  });

  it('reads an epoch reset as "this window does not apply", not as a date', () => {
    const usage = normalizeAntigravityReport(report());
    if (usage.status !== 'ok') throw new Error('expected a parsed report');
    const unused = usage.groups[1]!.buckets[0]!;
    expect(unused.resetsAt).toBeNull();
  });

  it('turns a non-JSON body into an error rather than a thrown exception', () => {
    expect(normalizeAntigravityReport({ status: 'SUCCESS', command: { name: 'help' } }).status)
      .toBe('error');
  });

  it('reads a signed-out CLI as unauthenticated, not as a broken report', () => {
    // `agy` still exits through its JSON envelope when nobody is signed in. The
    // message is what separates "run agy to sign in" from "Google is down".
    const usage = normalizeAntigravityReport({
      status: 'ERROR',
      response: '',
      error: 'authentication failed or timed out',
    });
    expect(usage.status).toBe('unauthenticated');
  });

  it('keeps an unrelated CLI error as an error, with the CLI’s own sentence', () => {
    const usage = normalizeAntigravityReport({ status: 'ERROR', error: 'quota service unavailable' });
    expect(usage.status).toBe('error');
    if (usage.status !== 'error') return;
    expect(usage.message).toContain('quota service unavailable');
  });

  it('rejects a fraction that cannot be a quota reading', () => {
    const usage = normalizeAntigravityReport({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [{
            name: 'Gemini Models',
            buckets: [
              { name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: -0.5, reset_time: '2026-12-13T00:00:00Z' },
              { name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 2, reset_time: '2026-12-06T00:00:00Z' },
            ],
          }],
        },
      },
    });
    if (usage.status !== 'ok') throw new Error('expected a parsed report');
    // Neither is dropped into a bar as "-50%" or "150% used".
    expect(usage.groups[0]!.buckets).toEqual([]);
  });
});

describe('readAntigravityUsage', () => {
  const usage = (over: Parameters<typeof report>[0] = {}): AntigravityUsage => {
    const normalized = normalizeAntigravityReport(report(over));
    if (normalized.status !== 'ok') throw new Error('fixture did not parse');
    return normalized;
  };

  it('measures the Gemini weekly window against its own reset when it is closest', () => {
    // Weekly is 10% used and the five-hour window 5%, so weekly drives.
    const result = readAntigravityUsage(usage({ weeklyFraction: 0.9, fiveHourFraction: 0.95 }), TODAY);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.measure.usedPercent).toBeCloseTo(10, 6);
    expect(result.measure.resetsAt).toBe('2026-12-13T01:37:01Z');
    expect(result.measure.periodWindow).toBe('Weekly limit');
    // A weekly quota measured over a calendar month would print a span four
    // weeks longer than the truth and stretch the chart to match.
    expect(result.measure.periodDays).toBe(7);
  });

  it('reports the five-hour window when it is closer to its limit than the weekly one', () => {
    // Weekly is 10% used and five-hour is 75% used. The next requests are most
    // likely to hit the five-hour window, so it drives the meter.
    const result = readAntigravityUsage(usage({ weeklyFraction: 0.9, fiveHourFraction: 0.25 }), TODAY);
    if (!result.ok) throw new Error('expected a measurement');
    expect(result.measure.usedPercent).toBeCloseTo(75, 6);
    expect(result.measure.resetsAt).toBe('2026-12-06T06:37:01Z');
    expect(result.measure.periodWindow).toBe('Five Hour limit');
    expect(result.measure.windows.map(window => window.key)).toEqual(['Weekly limit', 'Five Hour limit']);
    expect(result.measure.windows[0]!.percent).toBeCloseTo(10, 6);
  });

  it('never turns the share into dollars', () => {
    // Google publishes a share of a plan it never prices, so the row must show
    // the share and nothing else.
    const result = readAntigravityUsage(usage(), TODAY);
    if (!result.ok) throw new Error('expected a measurement');
    expect(result.measure.spentUsd).toBeNull();
    expect(result.measure.percentOfAllowance).toBe(false);
  });

  it('names installation, not sign-in, when the CLI is absent', () => {
    const result = readAntigravityUsage({ status: 'not_installed' }, TODAY);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.hint).toContain('not installed');
    expect(result.hint).toContain('https://antigravity.google');
  });

  it('names sign-in, not installation, when the CLI is signed out', () => {
    const result = readAntigravityUsage({ status: 'unauthenticated' }, TODAY);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // A credential the provider actively rejected, which is the one case that
    // gets the "Not configured" row rather than "Unreadable".
    expect(result.reason).toBe('unauthenticated');
    expect(result.hint).toContain('signed out');
    expect(result.hint).not.toContain('not installed');
  });

  it('reports the CLI’s own message rather than a generic failure', () => {
    const result = readAntigravityUsage({ status: 'error', message: 'quota service unavailable' }, TODAY);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unavailable');
    expect(result.hint).toContain('quota service unavailable');
  });

  it('reports no measurement rather than 0% when every window is a placeholder', () => {
    // 100% remaining at an epoch reset is how the CLI describes an unused model
    // group. Reading it as a live window would show a permanent 0% line for a
    // plan that has no quota to track.
    const placeholder: AntigravityUsage = {
      status: 'ok',
      groups: [{
        name: 'Claude and GPT models',
        buckets: [{ name: 'Weekly limit', window: 'weekly', usedPercent: 0, resetsAt: null }],
      }],
    };
    const result = readAntigravityUsage(placeholder, TODAY);
    expect(result.ok).toBe(false);
  });

  it('falls back to the first live group rather than blanking a renamed tier', () => {
    const renamed: AntigravityUsage = {
      status: 'ok',
      groups: [{
        name: 'Google models',
        buckets: [{ name: 'Weekly limit', window: 'weekly', usedPercent: 42, resetsAt: '2026-12-13T01:37:01Z' }],
      }],
    };
    const result = readAntigravityUsage(renamed, TODAY);
    if (!result.ok) throw new Error('expected a measurement');
    expect(result.measure.usedPercent).toBe(42);
  });
});

describe('a failed CLI run', () => {
  // `execFile` reports a non-zero exit as an error, and the CLI prints its JSON
  // envelope anyway. Reading that stdout is what separates "signed out" from
  // "Google is unreachable": one wants `agy` run, the other a retry.
  it('names the timeout rather than the body a killed process left behind', () => {
    // A killed process prints half a JSON document, so reporting "not JSON" would
    // be true and would tell the reader nothing about what to do.
    const usage = readAntigravityUsage(
      { status: 'error', message: 'The Antigravity CLI did not answer within 8 seconds.' },
      TODAY,
    );
    expect(usage.ok).toBe(false);
    if (usage.ok) return;
    expect(usage.hint).toContain('8 seconds');
  });

  it('surfaces the CLI’s own message when it printed no envelope at all', () => {
    const usage = readAntigravityUsage(
      { status: 'error', message: 'error: model not recognized' },
      TODAY,
    );
    if (usage.ok) throw new Error('expected a failure');
    expect(usage.hint).toContain('model not recognized');
  });

  it('never lets an OAuth URL reach a hint', () => {
    // A signed-out run prints a consent URL on stderr. Forwarding it would put a
    // live auth link in a row that anyone looking at the panel could click, so
    // the row gets a sentence about signing in instead.
    const usage = readAntigravityUsage({ status: 'unauthenticated' }, TODAY);
    if (usage.ok) throw new Error('expected a failure');
    expect(usage.hint).not.toContain('https://accounts.google.com');
    expect(usage.hint).toContain('agy');
  });
});

describe('createAntigravityMonitor', () => {
  it('runs the CLI once for two reads inside the TTL', async () => {
    // A snapshot is taken on every panel open and every settings save. Without
    // this cache each one would spawn a two-second process.
    let runs = 0;
    const monitor = createAntigravityMonitor({
      run: async () => { runs += 1; return { status: 'not_installed' }; },
      now: () => 1_000,
      ttlMs: 60_000,
    });
    await monitor.read();
    await monitor.read();
    expect(runs).toBe(1);
  });

  it('re-runs after the TTL, and when a settings change invalidates it', async () => {
    let runs = 0;
    let clock = 0;
    const monitor = createAntigravityMonitor({
      run: async () => { runs += 1; return { status: 'not_installed' }; },
      now: () => clock,
      ttlMs: 60_000,
    });
    await monitor.read();
    clock = 60_001;
    await monitor.read();
    expect(runs).toBe(2);
    monitor.invalidate();
    await monitor.read();
    expect(runs).toBe(3);
  });

  it('shares one run between callers that arrive together', async () => {
    // The hourly background job and a panel refresh can land in the same tick,
    // and two processes reading the same quota file at once is the failure this
    // avoids.
    let runs = 0;
    const monitor = createAntigravityMonitor({
      run: async () => { runs += 1; return { status: 'not_installed' }; },
      now: () => 0,
    });
    await Promise.all([monitor.read(), monitor.read(), monitor.read()]);
    expect(runs).toBe(1);
  });
});
