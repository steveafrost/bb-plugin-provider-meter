import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DayTotal } from '../ledger.js';
import type { Measure, SourceResult } from './types.js';
import { bindingWindow } from './binding-window.js';

/**
 * Antigravity (Gemini), read from the CLI the account is already signed in to.
 *
 * `agy -p "/usage"` is the CLI's own quota command: it asks Google for this
 * account's limits and prints them. With `--output-format json` the same answer
 * arrives structured, so nothing has to be scraped out of a table:
 *
 *   { "status": "SUCCESS",
 *     "command": { "name": "usage", "data": { "groups": [{
 *       "name": "Gemini Models",
 *       "buckets": [
 *         { "id": "gemini-weekly", "name": "Weekly Limit Remaining",
 *           "window": "weekly", "remaining_fraction": 0.9899,
 *           "reset_time": "2026-12-13T01:37:01Z" },
 *         { "id": "gemini-5h", "name": "Five Hour Limit Remaining",
 *           "window": "5h", "remaining_fraction": 0.9599,
 *           "reset_time": "2026-12-06T06:37:01Z" }]}]}}}
 *
 * Two properties make this the right source rather than a convenience:
 *
 * - The percentage is the provider's own. `remaining_fraction` is what Google
 *   says is left, so `usedPercent` is that inverted and nothing is derived from
 *   a token count or a guessed ceiling.
 * - Each window carries its own reset instant, so the period is the provider's
 *   date rather than a configured renewal day.
 *
 * The CLI is spawned rather than an HTTP call being made directly, because the
 * request needs the OAuth token the CLI holds in the system keyring. Reading
 * that token to replay the call would duplicate Google's auth in a spending
 * widget, which is the same line this plugin refuses to cross for Codex.
 *
 * Nothing here logs in, installs anything, or repairs a sign-in: all three are
 * the CLI's own concern, so a failure reports which state it is in and stops.
 */

/** The report keyed by the group name, which is how the CLI labels a plan tier. */
type Group = {
  name: string;
  buckets: {
    name: string;
    window: string | null;
    usedPercent: number;
    resetsAt: string | null;
  }[];
};

export type AntigravityUsage =
  | { status: 'ok'; groups: Group[] }
  | { status: 'not_installed' }
  | { status: 'unauthenticated' }
  /**
   * The CLI answered, or could not be run, in a way that is neither missing nor
   * a rejected sign-in. `message` is the CLI's own sentence where it printed
   * one, because "quota endpoint timed out" is actionable and "unavailable" is
   * not.
   */
  | { status: 'error'; message: string };

/** The group this slot measures: Antigravity's Gemini models. */
const GEMINI_GROUP = /gemini/i;

/**
 * A reset at the Unix epoch is how the CLI says "this window does not apply".
 *
 * The live report carries a `Claude and GPT models` group whose buckets read
 * `remaining_fraction: 1` and `reset_time: 1970-01-01T00:00:00Z` for an account
 * that has never called those models. It is a placeholder, not a reset, and
 * drawing a period from it would put the window start in 1970.
 */
const isPlaceholderReset = (instant: string | null): boolean =>
  instant === null || Date.parse(instant) <= 0 || Number.isNaN(Date.parse(instant));

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

/**
 * The CLI's JSON envelope → what this plugin measures.
 *
 * Separated from the process call so every shape the CLI can answer with is
 * testable against a fixture, including the ones that only happen when nobody is
 * signed in — which is the state most installs will hit first.
 */
export function normalizeAntigravityReport(value: unknown): AntigravityUsage {
  const envelope = record(value);
  // An unauthenticated CLI still exits through the JSON envelope: `status` is
  // ERROR and `error` says the sign-in failed. It is distinguished from an
  // unreadable report here rather than by the exit code, because the exit code
  // is also non-zero for a report that parsed fine.
  if (envelope.status === 'ERROR') {
    const message = text(envelope.error) ?? text(envelope.response);
    return /auth|sign.?in|log.?in|credential/i.test(message ?? '')
      ? { status: 'unauthenticated' }
      : { status: 'error', message: message ?? 'The Antigravity CLI reported an error.' };
  }
  if (envelope.status !== 'SUCCESS') {
    return { status: 'error', message: text(envelope.error) ?? 'The Antigravity CLI returned no status.' };
  }
  const command = record(envelope.command);
  if (command.name !== 'usage') {
    return { status: 'error', message: 'The Antigravity CLI answered something other than a usage report.' };
  }
  const groups: Group[] = [];
  for (const rawGroup of Array.isArray(record(command.data).groups) ? record(command.data).groups as unknown[] : []) {
    const group = record(rawGroup);
    const name = text(group.name) ?? 'Antigravity';
    const buckets: Group['buckets'] = [];
    for (const rawBucket of Array.isArray(group.buckets) ? group.buckets as unknown[] : []) {
      const bucket = record(rawBucket);
      const fraction = bucket.remaining_fraction;
      // A fraction outside [0, 1] is not a quota reading. The plugin already
      // refuses such a number for OpenCode, and taking it here would render
      // "-50%" or "150% used" beside an empty bar.
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const resetsAt = text(bucket.reset_time);
      buckets.push({
        // The CLI's own label, which is the only thing that distinguishes two
        // windows of the same length. "Weekly Limit Remaining" is long for the
        // row's bar, so " Limit Remaining" is trimmed off; the remainder still
        // says which window it is.
        name: (text(bucket.name) ?? text(bucket.window) ?? 'Quota').replace(/\s*limit remaining$/i, ' limit'),
        window: text(bucket.window),
        usedPercent: (1 - fraction) * 100,
        resetsAt: isPlaceholderReset(resetsAt) ? null : resetsAt,
      });
    }
    groups.push({ name, buckets });
  }
  if (groups.length === 0) {
    return { status: 'error', message: 'The Antigravity CLI reported no quota groups.' };
  }
  return { status: 'ok', groups };
}

/**
 * Turns the report into a measurement.
 *
 * Two decisions are made here:
 *
 * - **Which group.** This slot is Antigravity's Gemini allowance, so the group
 *   Google names after Gemini is the one measured. A report that has no such
 *   group falls back to the first one with a live reset, because a renamed tier
 *   should not silently blank the row.
 * - **Which window.** The one closest to its own limit, exactly as the Codex
 *   slot reasons: the highest used percentage is the window the next requests
 *   are most likely to hit. The window's own reset is carried with it, and the
 *   other windows stay beside it in `windows`.
 */
export function readAntigravityUsage(
  usage: AntigravityUsage | undefined,
  today: string,
): SourceResult {
  if (usage === undefined) return { ok: false, reason: 'unavailable' };
  if (usage.status === 'not_installed') {
    return {
      ok: false,
      reason: 'unavailable',
      hint: 'The Antigravity CLI (agy) is not installed. Install it from https://antigravity.google, '
        + 'then run `agy` in a terminal to sign in.',
    };
  }
  if (usage.status === 'unauthenticated') {
    return {
      ok: false,
      reason: 'unauthenticated',
      hint: 'The Antigravity CLI is signed out. Run `agy` in a terminal to sign in, then refresh.',
    };
  }
  if (usage.status === 'error') {
    // The CLI ran and refused in a way that is not a missing credential, so the
    // fix is whatever it said. Never the raw stdout: an unauthenticated CLI can
    // print an OAuth URL, and that must not reach a row.
    return {
      ok: false,
      reason: 'unavailable',
      hint: `The Antigravity CLI could not read your quota: ${usage.message}`,
    };
  }

  const live = usage.groups.filter(group => group.buckets.some(bucket => bucket.resetsAt !== null));
  const group: Group | undefined = live.find(candidate => GEMINI_GROUP.test(candidate.name)) ?? live[0];
  const windows = (group?.buckets ?? []).filter(bucket => bucket.resetsAt !== null);
  if (windows.length === 0) {
    // A group with buckets but no usable reset is a plan with no quota this
    // period — 100% remaining forever. Reporting that as 0% used would be a
    // measurement the provider never made.
    return {
      ok: false,
      reason: 'unavailable',
      hint: 'Antigravity reported no quota window with a reset, which is what it does for an '
        + 'account with no usage left to track. Nothing is measured rather than measured as 0%.',
    };
  }

  const closest = bindingWindow(windows, window => window.usedPercent);

  const measure: Measure = {
    usedPercent: Math.max(0, closest.usedPercent),
    // Named rather than assumed: the row skips this window when drawing
    // sub-limits, and the CLI calls it "Weekly limit" or "Five Hour limit".
    periodWindow: closest.name,
    // Google publishes a share of a plan and no price, so there is no dollar
    // figure to carry. The row prints "no dollar limit set" instead.
    spentUsd: null,
    // The CLI publishes the current state of each window and nothing else, so
    // the chart draws a single marker rather than a curve it would have to
    // invent.
    daily: [] as DayTotal[],
    resetsAt: closest.resetsAt,
    // The weekly window runs seven days. Without this the period is rebuilt as a
    // calendar month, so a quota that resets on Saturday is drawn against a span
    // that began four weeks ago.
    periodDays: closest.window === 'weekly' ? 7 : null,
    // A window is a share of its own limit, which is not the monthly figure the
    // user may have typed as this slot's allowance.
    percentOfAllowance: false,
    lastActivity: today,
    windows: windows.map(window => ({
      key: window.name,
      percent: window.usedPercent,
      resetsAt: window.resetsAt,
    })),
  };
  return { ok: true, measure };
}

/** Runs the CLI once and returns its parsed report. Injected so it can be stubbed. */
export type AntigravityRunner = () => Promise<AntigravityUsage>;

/** Where a plugin-installed `agy` lands, beside the one on PATH. */
const LOCAL_AGY = join(homedir(), '.local', 'bin', 'agy');

const execFileAsync = promisify(execFile);

/**
 * One invocation of `agy -p /usage`.
 *
 * Details that are load-bearing rather than incidental:
 *
 * - `--log-file` is redirected to a temp file. The CLI writes a log per run
 *   under `~/.gemini/antigravity-cli/log`, which was 91,000 files and 1.3 GB on
 *   the machine this was written on; polling it hourly from a widget would keep
 *   that growth going for no benefit.
 * - `cwd` is the temp dir, so no project trust prompt is involved.
 * - The timeout is well under the collector's own, so a hung CLI reports a
 *   timeout instead of blanking every other slot when the shared abort fires.
 * - `NO_COLOR` keeps ANSI escapes out of a body that is parsed as JSON.
 */
export async function runAntigravityCli(): Promise<AntigravityUsage> {
  const binary = existsSync(LOCAL_AGY) ? LOCAL_AGY : 'agy';
  try {
    const { stdout } = await execFileAsync(
      binary,
      ['-p', '/usage', '--output-format', 'json', '--log-file', join(tmpdir(), 'provider-meter-agy.log')],
      {
        cwd: tmpdir(),
        timeout: 8_000,
        maxBuffer: 4 << 20,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1' },
      },
    );
    try {
      return normalizeAntigravityReport(JSON.parse(stdout));
    } catch {
      // Never surface the payload: it is the raw CLI output, and a sign-in
      // failure inside it can carry an OAuth URL.
      return { status: 'error', message: 'The Antigravity CLI printed something that is not JSON.' };
    }
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean; stdout?: unknown; stderr?: unknown };
    if (failure.code === 'ENOENT') return { status: 'not_installed' };
    // A killed process has a truncated body, so its stdout parses to nothing and
    // its real answer is the timeout. This is checked before the body for that
    // reason: "printed something that is not JSON" would be true and useless.
    if (failure.killed === true) {
      return { status: 'error', message: 'The Antigravity CLI did not answer within 8 seconds.' };
    }
    // `execFile` reports a non-zero exit as an error, and the CLI still prints
    // its JSON envelope for most of those — an unauthenticated run exits 1 with
    // `status: ERROR` and an error sentence. Reading it is what separates "signed
    // out" from "could not reach Google".
    const stdout = failure.stdout;
    if (typeof stdout === 'string' && stdout.trim().length > 0) {
      try {
        return normalizeAntigravityReport(JSON.parse(stdout));
      } catch {
        // Fall through: a body that does not parse says nothing about why.
      }
    }
    return {
      status: 'error',
      message: text(failure.stderr) ?? 'The Antigravity CLI could not be run.',
    };
  }
}

/**
 * The runner plus a short cache.
 *
 * A snapshot is fetched on every panel open and on every settings save, while
 * the CLI takes about two seconds and rewrites its own quota state each time.
 * The collector already caches a measurement for a minute, but it needs this
 * answer *before* that check, so without a cache here every render would spawn
 * a process. Sixty seconds matches the collector's own window, so the two agree
 * about what "fresh" means.
 */
export function createAntigravityMonitor(options: {
  run?: AntigravityRunner;
  now?: () => number;
  ttlMs?: number;
} = {}) {
  const run = options.run ?? runAntigravityCli;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? 60_000;
  let cached: { at: number; value: AntigravityUsage } | null = null;
  let pending: Promise<AntigravityUsage> | null = null;

  return {
    /** The last answer, refreshed when it is older than the TTL or `force`d. */
    async read(force = false): Promise<AntigravityUsage> {
      if (!force && cached !== null && now() - cached.at < ttlMs) return cached.value;
      // One process at a time: two slots on Antigravity share this reader, and
      // the hourly background job can land beside a panel refresh.
      pending ??= run()
        .then(value => {
          cached = { at: now(), value };
          return value;
        })
        .finally(() => { pending = null; });
      return pending;
    },
    /** Forget the last answer, for a settings change that must be re-asked. */
    invalidate(): void {
      cached = null;
    },
  };
}

export type AntigravityMonitor = ReturnType<typeof createAntigravityMonitor>;
