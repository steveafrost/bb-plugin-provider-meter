import {
  addDays,
  daysBetween,
  nextRenewal,
  periodAt,
  type DayTotal,
} from './ledger.js';
import type { Slot } from './config.js';
import { readVercelSpend } from './sources/vercel-gateway.js';
import { readOpencodeUsage } from './sources/opencode-usage.js';
import {
  readCodexUsage, CODEX_PROVIDER, type ProviderState, type ProviderUsage,
} from './sources/codex-usage.js';
import { readAntigravityUsage, type AntigravityUsage } from './sources/antigravity-usage.js';
import { readOpenrouterCredits } from './sources/openrouter-credits.js';
import { readDeepseekBalance } from './sources/deepseek-balance.js';
import { readMoonshotBalance } from './sources/moonshot-balance.js';
import { readFireworksBalance } from './sources/fireworks-balance.js';
import { readAnthropicCost } from './sources/anthropic-cost.js';
import { readOpenAiCost } from './sources/openai-cost.js';
import type { Measure, SourceResult } from './sources/types.js';
import {
  createSampleStore,
  daysBefore,
  samplesToPercent,
  SAMPLE_KEEP_DAYS,
  type SampleStore,
} from './sources/opencode-history.js';

/**
 * Every failure a slot can report.
 *
 * There is deliberately no `unentered`: that status meant "this slot has a
 * figure the user has not typed yet", which is a state the plugin only had
 * while it offered plans it could not read. Every source left can only answer
 * or fail at answering.
 */
export type SlotStatus = 'ok' | 'disabled' | 'unauthenticated' | 'unavailable';

/** A cumulative percentage on one day. */
export type PercentPoint = { day: string; percent: number };

/** Where a slot's rate came from. See `SlotSnapshot['rateBasis']`. */
export type RateBasis = 'recent' | 'period' | 'none';

/** One subscription, already placed on the calendar. */
export type SlotSnapshot = {
  index: number;
  kind: string;
  label: string;
  source: Slot['source'];
  status: SlotStatus;
  allowanceUsd: number;
  /** True when the user typed the allowance, so dollars may be derived from it. */
  allowanceEntered: boolean;
  /** Percent of the allowance consumed. The one unit every source can produce. */
  usedPercent: number | null;
  /** Dollars, only where the provider reports dollars. */
  spentUsd: number | null;
  /** Dollars left, or null when the provider reported no spend to subtract. */
  remainingUsd: number | null;
  /** Percent gained per day over the trailing window; null without a series. */
  ratePercentPerDay: number | null;
  /**
   * Which rate `ratePercentPerDay` is, because the two are not interchangeable.
   *
   * `recent` is the trailing seven-day slope. `period` is this period's average,
   * used only when the provider refused to publish the history the trailing rate
   * needs — Vercel answers 402 on `/v1/report` while the AI Gateway pool balance
   * is negative. The average is coarser: one early burst lifts it all month and a
   * quiet week does not bring it back down. Anything drawn from it says so.
   * `none` means no rate is claimed and nothing is projected.
   */
  rateBasis: RateBasis;
  projectedPercent: number | null;
  /** The day the trailing rate crosses 100%, if it does before the renewal. */
  hitDay: string | null;
  periodStart: string;
  periodEnd: string;
  renewal: string;
  /** The exact instant the provider says the period resets, when it publishes one. */
  resetsAt: string | null;
  /** Cumulative percent by day across the period. One point means "now only". */
  daily: PercentPoint[];
  /** Other limits the provider publishes beside the period one. */
  windows: { key: string; percent: number; resetsAt: string | null }[];
  /** The `windows` key whose percentage became `usedPercent`, when one did. */
  periodWindow: string | null;
  /**
   * Whether `usedPercent` is a share of `allowanceUsd`.
   *
   * The row multiplies the percentage by the allowance to print dollars, which
   * is only arithmetic when both describe the same limit. OpenCode's weekly
   * share is not a share of the monthly figure the user entered, so that
   * multiplication would print a number wrong by the ratio between the windows.
   */
  percentOfAllowance: boolean;
  /**
   * The last day the source recorded any spend.
   *
   * A live balance cannot tell a quiet subscription from an exhausted one:
   * Token Pass stops accruing the moment the credit is gone, so a flat tail
   * looks identical to a subscription nobody used. Naming the last active day
   * is what lets the row say "no spend since Nov 3" instead of projecting a
   * future hit day off six dead days.
   */
  lastSpendDay: string | null;
  /**
   * Set when the slot measured nothing this period but its source has older
   * activity — the difference between a quiet period and a source that stopped
   * being written to.
   */
  staleSince: string | null;
  /**
   * True when the provider has a daily series but refused to publish it.
   *
   * Vercel answers 402 on `/v1/report` for as long as the AI Gateway pool
   * balance is negative, on every path. The balance endpoint still answers, so
   * the row keeps an exact percentage and loses only its history — which used to
   * mean the trend line vanished with nothing on screen to say why. Distinct from
   * `daily.length <= 1` on its own: Codex and Antigravity publish no history at
   * all, and their single point is permanent rather than a refusal.
   */
  historyRefused: boolean;
  /**
   * What the user can do about a failure, when the source knows.
   *
   * A status says a slot is unreadable; it cannot say whether that means "install
   * the CLI" or "your sign-in expired", and those are different clicks. The
   * source reports the difference so the row can name the fix.
   */
  hint: string | null;
};

/** Totals across the slots that could actually be read. */
export type Overall = {
  readable: number;
  configured: number;
  /**
   * How many readable slots have run out or are on pace to before they renew.
   *
   * This replaces a combined percentage. That figure was a weighted mean of
   * per-slot percentages, weighted by each slot's allowance — and an allowance
   * is only a real quantity when the provider reports dollars. OpenCode reports
   * a percentage of a *per-model* limit that the plugin cannot see, so its
   * weight was a guess and the headline inherited the error: the same 27% is
   * $27 on a $100 model and $4.05 on a $15 one. A count of subscriptions in
   * trouble needs no weights, so it cannot be wrong in that way.
   */
  attention: number;
};

export type Snapshot = {
  slots: SlotSnapshot[];
  overall: Overall;
  observedAt: number | null;
};

const CACHE_MS = 60_000;
const RECENT_DAYS = 7;
/**
 * The fewest elapsed days a period average may be drawn from.
 *
 * See `periodRate`: one day is a single reading divided by one, and a month
 * projected from it is contradicted as often as not.
 */
const MIN_PERIOD_DAYS = 2;

/** `2026-12-06T14:22:07Z` → `2026-12-06`. */
const dayOf = (instant: string): string | null => {
  const ms = Date.parse(instant);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().slice(0, 10);
};
/**
 * How far ahead a provider's stated reset may sit and still be believed.
 *
 * The reset instant becomes the period boundary, and the sample store is pruned
 * to everything on or after the period start. A far-future `resetsAt` would put
 * that start in the future, so `clear(since)` would delete the entire history
 * and `observe` would then refuse the new sample as out of range — the trend
 * would go blank and stay blank. A future reset is plausible (a month, or a
 * billing cycle starting mid-year); one more than a year out is not a reset, it
 * is a bad value, and the configured renewal day is the safer answer.
 */
const MAX_RESET_DAYS = 366;
const withinResetHorizon = (day: string, today: string): boolean => {
  const ahead = daysBetween(today, day);
  return ahead <= MAX_RESET_DAYS;
};

/** The day one month before `day`, clamped for short months. */
const monthBefore = (day: string): string => {
  const date = new Date(`${day}T00:00:00.000Z`);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const target = month === 0 ? year - 1 : year;
  const targetMonth = month === 0 ? 11 : month - 1;
  const lastDay = new Date(Date.UTC(target, targetMonth + 1, 0)).getUTCDate();
  const clamped = Math.min(date.getUTCDate(), lastDay);
  return `${target}-${String(targetMonth + 1).padStart(2, '0')}-${String(clamped).padStart(2, '0')}`;
};

/**
 * A provider-supplied reset is authoritative.
 *
 * OpenCode returns an exact `resetsAt`, and the real monthly anchor is per
 * subscriber — not the 1st, and not derivable from anything else we hold. When
 * a reset instant exists the period is rebuilt from it; otherwise the
 * configured renewal day decides.
 */
function periodFrom(
  now: number,
  slot: Slot,
  resetsAt: string | null,
  periodDays: number | null,
): { start: string; end: string; renewal: string } {
  const today = new Date(now).toISOString().slice(0, 10);
  const stated = resetsAt === null ? null : dayOf(resetsAt);
  // An absent, unparseable, or implausible reset falls through to the
  // configured renewal day rather than being trusted into the boundary.
  const resetDay = stated !== null && stated > today && withinResetHorizon(stated, today)
    ? stated
    : null;
  if (resetDay !== null) {
    // A window whose length the provider states is measured from its own reset,
    // not from a calendar month. Codex's weekly quota resets tomorrow; drawing
    // it against a month-long span would label the row with four weeks of
    // history it does not have and stretch the chart's x-axis to match.
    const start = periodDays === null ? monthBefore(resetDay) : daysBefore(resetDay, periodDays);
    return { start, end: today, renewal: resetDay };
  }
  const period = periodAt(now, slot.renewalDay);
  return { start: period.start, end: period.end, renewal: nextRenewal(period, slot.renewalDay) };
}

/**
 * Cumulative dollars → cumulative percent of the allowance, zero-filled.
 *
 * `scaleTo` pins the last point to a measured live percentage. A dollar report
 * that already has rows supplies both its own shape and its own total, so the
 * factor is 1 and rescaling changes nothing; the fallback path is where the
 * pool total stands in for a report that returned no rows at all.
 */
function percentSeries(
  daily: DayTotal[],
  start: string,
  end: string,
  allowanceUsd: number,
  scaleTo: number | null = null,
): PercentPoint[] {
  const byDay = new Map(daily.map(entry => [entry.day, entry.usd]));
  const total = Math.max(1, daysBetween(start, end));
  let running = 0;
  const points: PercentPoint[] = [];
  for (let i = 0; i < total; i++) {
    const day = addDays(start, i);
    running += byDay.get(day) ?? 0;
    points.push({ day, percent: allowanceUsd > 0 ? running / allowanceUsd * 100 : 0 });
  }
  const last = points[points.length - 1];
  if (scaleTo === null || last === undefined || last.percent <= 0) return points;
  const factor = scaleTo / last.percent;
  return points.map(point => ({ day: point.day, percent: point.percent * factor }));
}

/**
 * An already-sampled percentage series, zero-filled to the chart window.
 *
 * The sibling above divides cumulative dollars by the allowance and then
 * rescales to a live balance. A sampled series needs neither: each sample is
 * the provider's own percentage, so it is plotted where the provider put it and
 * the first sample is carried back to the period start as the level it already
 * had. Only the last observation is authoritative, so between one sample and the
 * next the line is flat by construction — that is the honest reading of "we
 * looked once a day", not a interpolation the source never published.
 */
function percentSeriesRaw(
  samples: { day: string; percent: number }[],
  start: string,
  end: string,
  today: string,
  livePercent: number | null,
): PercentPoint[] {
  const byDay = new Map(samples.map(sample => [sample.day, sample.percent]));
  // Today's stored sample is the *first* reading of the day — the store keeps it
  // that way so a cumulative counter does not make every day look like it ended
  // mid-surge. The live reading is later and equally real, so the drawn endpoint
  // uses it. Without this the chart's own label read 25% beside a row saying 30%
  // for the same subscription on the same screen.
  if (livePercent !== null && Number.isFinite(livePercent)) byDay.set(today, livePercent);
  const total = Math.max(1, daysBetween(start, end));
  const points: PercentPoint[] = [];
  let carried = 0;
  for (let i = 0; i < total; i++) {
    const day = addDays(start, i);
    const sample = byDay.get(day);
    if (sample !== undefined) carried = sample;
    points.push({ day, percent: carried });
  }
  return points;
}

/** Percent gained per day across the trailing window of a cumulative series. */
function recentRate(points: PercentPoint[]): number | null {
  if (points.length < 2) return null;
  const last = points[points.length - 1]!;
  const reference = points[Math.max(0, points.length - 1 - RECENT_DAYS)]!;
  const days = Math.max(1, daysBetween(reference.day, last.day) - 1);
  return Math.max(0, (last.percent - reference.percent) / days);
}

/**
 * The period's own average pace, for when the trailing window is unavailable.
 *
 * `recentRate` needs two readings. Vercel's `/v1/report` is the only thing that
 * supplies a second one, and it answers 402 for as long as the AI Gateway pool
 * balance is negative — every path, including a single-day window. The balance
 * endpoint still answers, so the row holds an exact percentage and an exact
 * period and nothing to difference it against, and the dashed line vanished
 * with no explanation on screen.
 *
 * `usedPercent / days elapsed` is arithmetic on two figures the provider did
 * report: the pass said 94% is gone and the pass said the period began on the
 * 20th. It is a slower signal than a seven-day rate — one early burst pulls it
 * up all month, and a quiet week does not pull it back down — which is why it
 * is labelled as a period average wherever it is drawn and never presented as
 * the trailing rate. Wrong-but-explained beats a chart that silently loses a
 * subscription's forecast.
 *
 * Null below two elapsed days: on the first day of a period every rate is one
 * day of noise divided by one, and projecting a month from it would name a hit
 * day that the second day routinely contradicts.
 */
function periodRate(
  usedPercent: number,
  start: string,
  today: string,
): number | null {
  const elapsed = daysBetween(start, today);
  if (elapsed < MIN_PERIOD_DAYS) return null;
  return Math.max(0, usedPercent / elapsed);
}

/**
 * The last day the source's own series moved.
 *
 * Read from the provider's daily numbers, not from the drawn curve: the curve is
 * zero-filled to the whole period, so its tail sits flat past the last entry
 * whenever the source stops reporting.
 */
function lastSpendDay(measure: Measure): string | null {
  let seen: string | null = null;
  for (const entry of measure.daily) {
    if (entry.usd > 0) seen = entry.day;
  }
  return seen;
}

/**
 * The credentials a measurement can need.
 *
 * `codex` is not a credential but the provider's own answer, fetched by the
 * caller through `bb.sdk.system.usageLimits()`. It arrives already resolved
 * because the SDK is only reachable from the server, while the collector is
 * kept pure so its tests can drive it with a fixture. Null means no provider
 * answered for that id, which the slot reports as unavailable rather than zero.
 */
export type CollectorKeys = {
  gateway: string;
  opencode: string;
  /**
   * Keys found on the machine, tried only after `opencode` is rejected.
   *
   * OpenCode writes its own credential to `auth.json`, and a machine signed in
   * there should not need the same key pasted into settings twice. But its key
   * is not interchangeable with the one the usage endpoint accepts, so these are
   * candidates and never a replacement.
   */
  opencodeFallbacks?: string[];
  /**
   * Vercel AI Gateway keys found on the machine, tried only after `gateway` is
   * rejected. Otari and Pi write their own credential files; a machine that
   * already holds a key there should not need it pasted into settings again.
   * These are candidates and never a replacement for the configured key.
   */
  gatewayFallbacks?: string[];
  /** Configured and discovered OpenRouter keys; configured first. */
  openrouter?: string;
  openrouterFallbacks?: string[];
  /** Configured and discovered DeepSeek keys; configured first. */
  deepseek?: string;
  deepseekFallbacks?: string[];
  /** Configured and discovered Moonshot AI keys; configured first. */
  moonshot?: string;
  moonshotFallbacks?: string[];
  /** Configured and discovered Fireworks AI keys; configured first. */
  fireworks?: string;
  fireworksFallbacks?: string[];
  /** Configured and discovered Anthropic Admin keys; configured first. */
  anthropic?: string;
  anthropicFallbacks?: string[];
  /** Configured and discovered OpenAI Admin keys; configured first. */
  openai?: string;
  openaiFallbacks?: string[];
  codex: ProviderUsage | null;
  /** What BB knows about the Codex provider itself, for explaining a failure. */
  codexState?: ProviderState | null;
  /**
   * The Antigravity CLI's answer, or null when it was not asked.
   *
   * A CLI run rather than a request: it arrives already resolved because
   * spawning a process is server-only work, and null means the caller could not
   * run it at all — which the slot reports as unavailable rather than as zero.
   */
  antigravity?: AntigravityUsage | null;
};

export function createCollector(options: {
  now?: () => number;
  fetch?: typeof fetch;
  /**
   * Where OpenCode observations accumulate. Absent means the source keeps its
   * single live point, which is the correct fallback: a collector with no store
   * cannot invent a series, and pretending otherwise would draw a line through
   * one observation.
   */
  samples?: SampleStore;
} = {}) {
  const now = options.now ?? Date.now;
  let cached: Snapshot | null = null;
  let pending: Promise<Snapshot> | null = null;
  let disposed = false;
  let key = '';

  const fingerprint = (slots: Slot[], keys: CollectorKeys) => JSON.stringify({
    // The Codex answer is fingerprinted by status, never by content: it changes
    // with every request, and folding it into the key would defeat the cache
    // and re-ask the provider on every render.
    keys: {
      gateway: keys.gateway,
      opencode: keys.opencode,
      // Discovered keys are part of the fingerprinted question: a key appearing
      // or disappearing on disk must invalidate a cached verdict.
      gatewayFallbacks: keys.gatewayFallbacks ?? [],
      opencodeFallbacks: keys.opencodeFallbacks ?? [],
      openrouter: keys.openrouter ?? '',
      openrouterFallbacks: keys.openrouterFallbacks ?? [],
      deepseek: keys.deepseek ?? '',
      deepseekFallbacks: keys.deepseekFallbacks ?? [],
      moonshot: keys.moonshot ?? '',
      moonshotFallbacks: keys.moonshotFallbacks ?? [],
      fireworks: keys.fireworks ?? '',
      fireworksFallbacks: keys.fireworksFallbacks ?? [],
      anthropic: keys.anthropic ?? '',
      anthropicFallbacks: keys.anthropicFallbacks ?? [],
      openai: keys.openai ?? '',
      openaiFallbacks: keys.openaiFallbacks ?? [],
      codex: keys.codex?.status ?? null,
      // Status only, for the same reason as Codex: the report changes with every
      // run, and folding it in would defeat the cache and re-spawn the CLI.
      antigravity: keys.antigravity?.status ?? null,
    },
    slots: slots.map(slot => [
      slot.index, slot.kind, slot.enabled, slot.label, slot.allowanceUsd,
      slot.renewalDay,
    ]),
  });

  /** A non-measurable slot still reports its calendar so the row can render. */
  function blank(slot: Slot, status: SlotStatus, hint: string | null = null): SlotSnapshot {
    const period = periodAt(now(), slot.renewalDay);
    return {
      index: slot.index,
      kind: slot.kind,
      label: slot.label,
      source: slot.source,
      status,
      allowanceUsd: slot.allowanceUsd,
      allowanceEntered: slot.allowanceEntered,
      usedPercent: null,
      spentUsd: null,
      remainingUsd: null,
      ratePercentPerDay: null,
      rateBasis: 'none',
      projectedPercent: null,
      hitDay: null,
      periodStart: period.start,
      periodEnd: period.end,
      renewal: nextRenewal(period, slot.renewalDay),
      resetsAt: null,
      daily: [],
      windows: [],
      periodWindow: null,
      percentOfAllowance: true,
      lastSpendDay: null,
      staleSince: null,
      historyRefused: false,
      hint,
    };
  }

  async function measureSlot(
    slot: Slot,
    keys: CollectorKeys,
    controller: AbortController,
  ): Promise<SlotSnapshot> {
    if (!slot.enabled) return blank(slot, 'disabled');

    const provisional = periodAt(now(), slot.renewalDay);
    // Read once: the sampled series needs today's date, and two separate reads
    // of a clock could disagree across a UTC midnight and date a figure to one
    // day while plotting it against another.
    const today = new Date(now()).toISOString().slice(0, 10);
    const request = options.fetch ?? fetch;
    const startInstant = `${provisional.start}T00:00:00.000Z`;
    const endInstant = new Date(now()).toISOString();
    const runSource = async (): Promise<SourceResult> => {
      switch (slot.source) {
        case 'vercel-gateway':
          return readVercelSpend(
            {
              key: keys.gateway,
              fallbackKeys: keys.gatewayFallbacks ?? [],
              start: provisional.start,
              end: provisional.end,
              // Passed in rather than read from the source's own $80 constant: the
              // row prints dollars against this figure, so the percentage beside it
              // must divide by the same one.
              allowanceUsd: slot.allowanceUsd,
            },
            request,
            controller.signal,
          );
        case 'opencode-usage':
          return readOpencodeUsage(
            { key: keys.opencode, fallbackKeys: keys.opencodeFallbacks ?? [] },
            request,
            controller.signal,
          );
        case 'antigravity-usage':
          return readAntigravityUsage(keys.antigravity ?? undefined, today);
        case 'openrouter-credits':
          return readOpenrouterCredits(
            { key: keys.openrouter ?? '', fallbackKeys: keys.openrouterFallbacks ?? [] },
            request,
            controller.signal,
          );
        case 'deepseek-balance':
          return readDeepseekBalance(
            { key: keys.deepseek ?? '', fallbackKeys: keys.deepseekFallbacks ?? [] },
            request,
            controller.signal,
          );
        case 'moonshot-balance':
          return readMoonshotBalance(
            { key: keys.moonshot ?? '', fallbackKeys: keys.moonshotFallbacks ?? [] },
            request,
            controller.signal,
          );
        case 'fireworks-balance':
          return readFireworksBalance(
            { key: keys.fireworks ?? '', fallbackKeys: keys.fireworksFallbacks ?? [] },
            undefined,
            controller.signal,
          );
        case 'anthropic-cost':
          return readAnthropicCost(
            {
              key: keys.anthropic ?? '',
              fallbackKeys: keys.anthropicFallbacks ?? [],
              start: startInstant,
              end: endInstant,
            },
            request,
            controller.signal,
          );
        case 'openai-cost':
          return readOpenAiCost(
            {
              key: keys.openai ?? '',
              fallbackKeys: keys.openaiFallbacks ?? [],
              start: startInstant,
              end: endInstant,
            },
            request,
            controller.signal,
          );
        case 'codex-usage':
          return readCodexUsage(keys.codex ?? undefined, today, keys.codexState ?? null);
      }
    };
    const result = await runSource();

    if (!result.ok) return blank(slot, result.reason, result.hint ?? null);
    const measure: Measure = result.measure;
    const window = periodFrom(now(), slot, measure.resetsAt, measure.periodDays ?? null);

    const isCostSource = slot.source === 'anthropic-cost' || slot.source === 'openai-cost';
    const isBalanceSource = slot.source === 'deepseek-balance'
      || slot.source === 'moonshot-balance' || slot.source === 'fireworks-balance';
    let usedPercent = measure.usedPercent;
    let spentUsd = measure.spentUsd;
    let providerRemaining = measure.remainingUsd ?? null;
    let percentOfAllowance = measure.percentOfAllowance ?? true;
    if (isCostSource) {
      const hasAllowance = slot.allowanceEntered && slot.allowanceUsd > 0;
      if (hasAllowance && measure.spentUsd !== null) {
        usedPercent = measure.spentUsd / slot.allowanceUsd * 100;
        percentOfAllowance = true;
      } else {
        // No denominator was supplied by the provider and none was entered:
        // keep the dollar figure without inventing a percentage of zero.
        usedPercent = null;
        percentOfAllowance = false;
      }
      providerRemaining = null;
    } else if (isBalanceSource) {
      if (slot.allowanceEntered && slot.allowanceUsd > 0 && providerRemaining !== null) {
        // An entered allowance is an optional top-up reference: the row can
        // show a share of it, but the provider's own remaining balance stays
        // the source of truth. Debt (negative remaining) produces >100% used
        // and is left truthful rather than clamped here.
        usedPercent = Math.max(0, (slot.allowanceUsd - providerRemaining) / slot.allowanceUsd * 100);
        percentOfAllowance = true;
      } else {
        usedPercent = null;
        percentOfAllowance = false;
      }
      spentUsd = measure.spentUsd;
    } else if (slot.source === 'openrouter-credits') {
      percentOfAllowance = false;
    }

    // A provider that publishes a daily series is drawn from it. One that only
    // publishes a live percentage — OpenCode — has no history to draw, so its
    // series is built from our own observations, persisted across reloads.
    // Without this every reading is a single marker and no trend is possible.
    if (slot.source === 'opencode-usage' && options.samples && usedPercent !== null) {
      // The boundary is the period *start*, not the reset instant: the reset is
      // the period's end, so using it as a cutoff deletes the very samples this
      // call is about to record.
      const since = measure.resetsAt === null
        ? daysBefore(today, SAMPLE_KEEP_DAYS)
        : window.start;
      // Samples from a finished period must not join this one: the counter
      // restarts at renewal, so an old high sample beside a new low one draws a
      // line that falls, which reads as spend reversing rather than resetting.
      options.samples.clear(since);
      // Keyed by the window that produced the reading. Each window's percentage
      // is a share of its own cap, so a monthly 19 and a weekly 36 are different
      // quantities: drawn on one line they show spend jumping for no reason, or
      // falling when a smaller-cap window takes over. Only samples recorded
      // under the window driving now are returned.
      const windowKey = measure.periodWindow ?? 'monthly';
      const series = options.samples.observe(
        today, usedPercent, now(), since, windowKey,
      );
      if (series.length > 1) {
        // Kept as percentages, not converted to dollars and back. The provider
        // publishes a share of a per-model limit this plugin cannot see, so any
        // dollar figure derived from it would be invented — and the round-trip
        // divided by that invented allowance, which zeroed the series.
        measure.samples = samplesToPercent(series);
      }
    }

    // Spend that stopped before the period end cannot be projected forward.
    // Token Pass reports nothing once the credit is gone, so a trailing rate
    // taken across those dead days is near zero and would name a hit day for
    // spend that is never coming. Report the quiet tail instead.
    const lastActive = lastSpendDay(measure);
    const endedEarly = lastActive !== null && lastActive < today;

    // A provider with a dollar series gets a real curve; one that only reports
    // a live percentage gets a single point, which the chart draws as a marker
    // rather than a line it cannot justify. A sampled series is already a
    // percentage, so it is drawn directly instead of being divided by dollars.
    // A dollar-only reading with no denominator has no percentage series to
    // draw at all, so it carries no points and no fabricated rate.
    let daily: PercentPoint[] = [];
    let trailing: number | null = null;
    let periodAverage: number | null = null;
    let ratePercentPerDay: number | null = null;
    let rateBasis: RateBasis = 'none';
    let projectedPercent: number | null = null;
    let hitDay: string | null = null;
    if (usedPercent !== null) {
      const samples = measure.samples ?? [];
      daily = samples.length > 0
        ? percentSeriesRaw(samples, window.start, window.end, today, usedPercent)
        : measure.daily.length > 0
          ? percentSeries(measure.daily, window.start, window.end, slot.allowanceUsd, usedPercent)
          : [{ day: today, percent: usedPercent }];

      // Three rates, in order of how much they actually describe this period, and
      // the row names the one it used because they are not interchangeable:
      //
      //   1. `recent` — the trailing seven days, the sharpest signal available.
      //   2. `period` — the whole period's average, used only when the provider
      //      refused to publish the history the trailing rate needs. Coarser, and
      //      reported as such rather than passed off as a trailing rate.
      //   3. none — a period too young to average, or spend that stopped early.
      //
      // Without step 2 a 402 from `/v1/report` silently removed the forecast from
      // a subscription that still had a perfectly good balance reading, which is
      // the state this whole path exists to get out of.
      trailing = endedEarly ? null : recentRate(daily);
      // Only a provider that has a history, and was refused it, falls back to the
      // period's average. A source that publishes no history at all keeps its
      // single point: Codex and Antigravity have no period spend to average, and a
      // line invented from "16% used, 24 days into a month" would be a rate their
      // providers never published.
      periodAverage = trailing === null && !endedEarly && measure.historyRefused === true
        ? periodRate(usedPercent, window.start, today)
        : null;
      ratePercentPerDay = trailing ?? periodAverage;
      rateBasis = trailing !== null
        ? 'recent'
        : periodAverage !== null
          ? 'period'
          : 'none';
      const daysLeft = Math.max(0, daysBetween(today, window.renewal) - 1);
      projectedPercent = ratePercentPerDay === null
        ? usedPercent
        : usedPercent + ratePercentPerDay * daysLeft;

      if (ratePercentPerDay !== null && ratePercentPerDay > 0 && usedPercent < 100) {
        const days = Math.ceil((100 - usedPercent) / ratePercentPerDay);
        if (days <= daysLeft) hitDay = addDays(today, days);
      } else if (usedPercent >= 100) {
        hitDay = today;
      }
    }

    const remainingUsd = usedPercent === null
      ? providerRemaining
      : providerRemaining !== null
        ? providerRemaining
        : spentUsd === null
          ? null
          : Math.max(0, slot.allowanceUsd - spentUsd);
    return {
      index: slot.index,
      kind: slot.kind,
      label: slot.label,
      source: slot.source,
      status: 'ok',
      allowanceUsd: measure.allowanceUsd ?? slot.allowanceUsd,
      allowanceEntered: slot.allowanceEntered,
      usedPercent,
      spentUsd,
      // Provider-reported remaining balance wins. Otherwise compute only when
      // a percentage exists, so a spend-only row with no denominator does not
      // claim zero dollars left.
      remainingUsd,
      ratePercentPerDay,
      rateBasis,
      projectedPercent,
      hitDay,
      periodStart: window.start,
      periodEnd: window.end,
      renewal: window.renewal,
      resetsAt: measure.resetsAt,
      daily,
      windows: measure.windows,
      periodWindow: measure.periodWindow ?? null,
      percentOfAllowance,
      lastSpendDay: lastActive,
      // Live sources: the newest record the provider holds predates this period,
      // so a zero here may be a source that has not caught up rather than a
      // period with no spend.
      staleSince: usedPercent === 0 && measure.lastActivity !== null
        && measure.lastActivity < window.start
        ? measure.lastActivity
        : null,
      historyRefused: measure.historyRefused === true,
      // A slot that measured successfully has nothing to explain.
      hint: null,
    };
  }

  /**
   * What the panel can say about all the slots at once.
   *
   * Three counts and nothing else. There is deliberately no combined percentage:
   * it was removed rather than fixed, because the arithmetic was sound but its
   * inputs were not. It was weighted by each slot's allowance, and OpenCode's
   * allowance is a per-model monthly limit the endpoint never names, so any
   * weight was a guess — the same 27% is $27 on a $100 model and $4.05 on a $15
   * one. A number whose error cannot be bounded must not be the largest thing
   * on screen.
   *
   * There is no "worst subscription" either. Ranking by used percent is not a
   * ranking of trouble: a plan at 95% on day 30 is not worse than one at 60% on
   * day 3, and each row already carries its own verdict.
   */
  function overall(slots: SlotSnapshot[]): Overall {
    // A disabled slot is the only one that was never asked for; every other
    // status was an attempt, successful or not.
    const configured = slots.filter(slot => slot.status !== 'disabled').length;
    const readable = slots.filter(slot => slot.status === 'ok');
    // "Attention" is deliberately not "over 100%". A slot at 60% on day 3 of a
    // 31-day period is in more trouble than one at 95% on day 30, and the
    // collector already knows the difference: `hitDay` is set when the trailing
    // rate runs the allowance out before it renews.
    const attention = readable.filter(slot =>
      slot.usedPercent !== null && (slot.usedPercent >= 100 || slot.hitDay !== null)).length;
    return {
      readable: readable.length,
      configured,
      attention,
    };
  }

  function measure(
    slots: Slot[],
    keys: CollectorKeys,
    refresh = false,
  ): Promise<Snapshot> {
    const next = fingerprint(slots, keys);
    if (next !== key) { key = next; cached = null; pending = null; }
    if (disposed) {
      return Promise.resolve({ slots: slots.map(s => blank(s, 'unavailable')), overall: overall([]), observedAt: null });
    }
    if (pending) return pending;
    if (!refresh && cached && cached.observedAt !== null && now() - cached.observedAt < CACHE_MS) {
      return Promise.resolve(cached);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);

    const work = async (): Promise<Snapshot> => {
      try {
        const resolved = await Promise.all(slots.map(slot => measureSlot(slot, keys, controller)));
        const snapshot: Snapshot = {
          slots: resolved,
          overall: overall(resolved),
          observedAt: now(),
        };
        if (!disposed && !controller.signal.aborted) cached = snapshot;
        return snapshot;
      } catch {
        const empty = slots.map(slot => blank(slot, 'unavailable'));
        return { slots: empty, overall: overall(empty), observedAt: null };
      } finally {
        clearTimeout(timer);
        pending = null;
      }
    };

    cached = null;
    pending = Promise.resolve().then(work);
    return pending;
  }

  return {
    measure,
    invalidate() { cached = null; pending = null; },
    dispose() { disposed = true; cached = null; pending = null; },
  };
}
