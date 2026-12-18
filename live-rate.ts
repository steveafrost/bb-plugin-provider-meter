import type { BbPluginApi } from '@get-bb/plugin-sdk';

/**
 * The streaming output events that carry model-generated text.
 *
 * Tool output (`item/commandExecution/outputDelta`, `item/fileChange/outputDelta`)
 * is deliberately absent: it is not model output, so counting it would report a
 * fast token rate while an agent waits on a shell command. Reasoning and plan
 * text are included because providers bill and emit them as generated tokens.
 */
export const LIVE_DELTA_EVENT_TYPES = [
  'item/agentMessage/delta',
  'item/reasoning/textDelta',
  'item/reasoning/summaryTextDelta',
  'item/plan/delta',
] as const;

/**
 * A trailing window short enough to react when a turn stops, long enough that
 * chunk arrival noise does not make the number jump every second.
 */
export const LIVE_RATE_WINDOW_MS = 2_000;

/** The longer window behind the quiet `avg` figure beside the live rate. */
export const LIVE_AVG_WINDOW_MS = 60_000;

/** bb rejects an event page larger than 100 rows, so every read stays below it. */
const EVENT_PAGE_LIMIT = 100;

/**
 * Models tokenize differently, and a streaming delta carries text rather than a
 * token count. Four characters per token is the common English/code estimate;
 * the widget labels this figure as an estimate so it does not claim the
 * precision of a provider's own token usage event.
 */
export const CHARS_PER_TOKEN = 4;

export interface LiveDeltaRow {
  seq: number;
  createdAt: number;
  chars: number;
}

export interface LiveRateProviderThread {
  id: string;
  providerId: string;
}

export interface LiveRateSource {
  listActiveThreads(): Promise<LiveRateProviderThread[]>;
  listEvents(args: {
    threadId: string;
    afterSeq?: number;
    order: 'asc' | 'desc';
    limit: number;
  }): Promise<LiveDeltaRow[]>;
}

export interface LiveRateProvider {
  providerId: string;
  tokensPerSecond: number;
  averageTokensPerSecond: number;
}

export interface LiveRateSnapshot {
  tokensPerSecond: number;
  averageTokensPerSecond: number;
  /** One entry per provider with a thread currently running. */
  providers: LiveRateProvider[];
  windowMs: number;
  sampledAt: string;
}

const SERVICE_LABELS: Record<string, string> = {
  'vercel-token-pass': 'Vercel Token Pass',
  'opencode-go': 'OpenCode Go',
  codex: 'ChatGPT / Codex',
  antigravity: 'Antigravity (Gemini)',
  pi: 'Pi',
  'claude-code': 'Claude',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  muse: 'Muse',
  flare: 'Flare',
  'acp-omp': 'OMP',
  'acp-antigravity': 'Antigravity',
  'acp-hermes-agent': 'Hermes Agent',
};

/** A short, human name for a provider id, without asking bb for a catalog. */
export function providerLabel(providerId: string): string {
  const id = providerId.trim();
  if (!id) return 'Unknown';
  const known = SERVICE_LABELS[id];
  if (known) return known;

  const capitalize = (word: string) =>
    word === 'omp' ? 'OMP' : `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

  if (id.startsWith('acp-hermes-')) {
    const suffix = id.slice('acp-hermes-'.length);
    const name = suffix.split(/[-_]+/).filter(Boolean).map(capitalize).join(' ');
    return name ? `${name} (Hermes)` : 'Hermes';
  }
  const base = id.startsWith('acp-') ? id.slice(4) : id;
  const label = base.split(/[-_]+/).filter(Boolean).map(capitalize).join(' ');
  return label || 'Unknown';
}

export function charsInDelta(value: unknown): number {
  return typeof value === 'string' ? Array.from(value).length : 0;
}

/** Identifies the stream a delta belongs to. */
export interface LiveRateOwner {
  /** Stable id for one thread; rates are averaged per thread, never pooled. */
  threadId: string;
  /** The BB provider the thread runs on, used for grouped readings. */
  providerId: string;
}

/** Narrows a reading to one thread or one provider; omitted means all threads. */
export interface LiveRateFilter {
  threadId?: string;
  providerId?: string;
}

const DEFAULT_OWNER: LiveRateOwner = { threadId: 'thread', providerId: 'unknown' };

/**
 * Sliding character count backing the trailing live and average rates.
 *
 * Samples carry both an owner thread and its provider. A reading is the mean
 * of the per-thread rates of threads that produced output in the trailing live
 * window, not a sum of everyone's output: concurrent threads each stream at
 * their own speed, and adding those speeds would report a combined rate that
 * no single generation runs at. Idle threads stay out of the mean so waiting
 * does not drag it down. Callers can narrow a reading with a thread or provider
 * filter and still get the same per-thread mean for that group.
 */
export function createLiveRateWindow(
  windowMs = LIVE_RATE_WINDOW_MS,
  averageWindowMs = LIVE_AVG_WINDOW_MS,
) {
  const retentionMs = Math.max(windowMs, averageWindowMs);
  let samples: { atMs: number; chars: number; threadId: string; providerId: string }[] = [];
  // The earliest sample observed per thread bounds that thread's first minute.
  // Without it a freshly started stream would divide a few seconds of output
  // by a full minute and understate its average until the window filled. Each
  // thread keeps its own start so a late arrival is not averaged over another
  // thread's idle time.
  const threadObservedSince = new Map<string, number>();
  const threadProvider = new Map<string, string>();

  const prune = (nowMs: number) => {
    const cutoff = nowMs - retentionMs;
    if (samples.length === 0) return;
    if (samples.some(sample => sample.atMs <= cutoff)) {
      samples = samples.filter(sample => sample.atMs > cutoff);
    }
    if (threadObservedSince.size === 0) return;
    const liveThreads = new Set(samples.map(sample => sample.threadId));
    for (const threadId of [...threadObservedSince.keys()]) {
      if (liveThreads.has(threadId)) continue;
      threadObservedSince.delete(threadId);
      threadProvider.delete(threadId);
    }
  };

  const streamingRates = (nowMs: number) => {
    prune(nowMs);
    const liveCutoff = nowMs - windowMs;
    const liveChars = new Map<string, number>();
    const averageChars = new Map<string, number>();
    const observedMsByThread = new Map<string, number>();

    for (const sample of samples) {
      const start = threadObservedSince.get(sample.threadId);
      if (start === undefined) continue;
      const observedMs = Math.min(averageWindowMs, Math.max(windowMs, nowMs - start));
      observedMsByThread.set(sample.threadId, observedMs);
      if (sample.atMs >= liveCutoff) {
        liveChars.set(sample.threadId, (liveChars.get(sample.threadId) ?? 0) + sample.chars);
      }
      if (sample.atMs >= nowMs - observedMs) {
        averageChars.set(sample.threadId, (averageChars.get(sample.threadId) ?? 0) + sample.chars);
      }
    }

    const rates: {
      threadId: string;
      providerId: string;
      tokensPerSecond: number;
      averageTokensPerSecond: number;
    }[] = [];
    for (const [threadId, chars] of liveChars) {
      if (chars <= 0) continue;
      const observedMs = observedMsByThread.get(threadId) ?? windowMs;
      const average = averageChars.get(threadId) ?? 0;
      rates.push({
        threadId,
        providerId: threadProvider.get(threadId) ?? 'unknown',
        tokensPerSecond: (chars / CHARS_PER_TOKEN) / (windowMs / 1000),
        // Never divide by less than the live window: a single chunk should not
        // make the average spike above the rate the same chunk produced.
        averageTokensPerSecond: (average / CHARS_PER_TOKEN) / (observedMs / 1000),
      });
    }
    return rates;
  };

  const meanRate = (
    nowMs: number,
    filter: LiveRateFilter | undefined,
    field: 'tokensPerSecond' | 'averageTokensPerSecond',
  ): number => {
    const rates = streamingRates(nowMs).filter(rate => {
      if (filter?.threadId !== undefined && rate.threadId !== filter.threadId) return false;
      if (filter?.providerId !== undefined && rate.providerId !== filter.providerId) return false;
      return true;
    });
    if (rates.length === 0) return 0;
    return rates.reduce((total, rate) => total + rate[field], 0) / rates.length;
  };

  return {
    record(
      atMs: number,
      chars: number,
      nowMs = Date.now(),
      owner: LiveRateOwner = DEFAULT_OWNER,
    ): void {
      if (!Number.isFinite(atMs) || !Number.isFinite(chars) || chars <= 0) return;
      // Clamp a slightly future event timestamp so it cannot outlive its window.
      const at = Math.min(atMs, nowMs);
      if (at <= nowMs - retentionMs) return;
      prune(nowMs);

      const threadId = owner.threadId || DEFAULT_OWNER.threadId;
      const providerId = owner.providerId || DEFAULT_OWNER.providerId;
      const start = threadObservedSince.get(threadId);
      threadObservedSince.set(threadId, start === undefined ? at : Math.min(start, at));
      threadProvider.set(threadId, providerId);
      samples.push({ atMs: at, chars, threadId, providerId });
    },
    tokensPerSecond(nowMs = Date.now(), filter?: LiveRateFilter): number {
      return meanRate(nowMs, filter, 'tokensPerSecond');
    },
    averageTokensPerSecond(nowMs = Date.now(), filter?: LiveRateFilter): number {
      return meanRate(nowMs, filter, 'averageTokensPerSecond');
    },
  };
}

/**
 * Polls active threads' streaming text deltas and returns a live output-token
 * estimate. Cursors keep each poll to only the events that arrived since the
 * previous one; the first sight of a thread baselines its newest events so a
 * long-running session cannot dump its whole history into one reading.
 */
export function createLiveRateTracker(
  source: LiveRateSource,
  options?: { windowMs?: number; averageWindowMs?: number; now?: () => number },
) {
  const windowMs = options?.windowMs ?? LIVE_RATE_WINDOW_MS;
  const averageWindowMs = options?.averageWindowMs ?? LIVE_AVG_WINDOW_MS;
  const retentionMs = Math.max(windowMs, averageWindowMs);
  const now = options?.now ?? Date.now;
  const window = createLiveRateWindow(windowMs, averageWindowMs);
  const cursors = new Map<string, number>();
  const activeProviders = new Set<string>();
  let inflight: Promise<LiveRateSnapshot> | null = null;

  const snapshot = (nowMs: number): LiveRateSnapshot => ({
    tokensPerSecond: window.tokensPerSecond(nowMs),
    averageTokensPerSecond: window.averageTokensPerSecond(nowMs),
    providers: [...activeProviders]
      .sort((a, b) => a.localeCompare(b))
      .map(providerId => ({
        providerId,
        tokensPerSecond: window.tokensPerSecond(nowMs, { providerId }),
        averageTokensPerSecond: window.averageTokensPerSecond(nowMs, { providerId }),
      })),
    windowMs,
    sampledAt: new Date(nowMs).toISOString(),
  });

  const run = async (nowMs: number): Promise<LiveRateSnapshot> => {
    const threads = await source.listActiveThreads();
    activeProviders.clear();
    for (const thread of threads) activeProviders.add(thread.providerId || 'unknown');
    let failedThreads = 0;
    let lastError: unknown = null;

    for (const thread of threads) {
      try {
        const providerId = thread.providerId || 'unknown';
        const cursor = cursors.get(thread.id);
        if (cursor === undefined) {
          // New to us: read the latest page backwards, keep only events still
          // inside the window, then continue from the newest sequence.
          const recent = await source.listEvents({
            threadId: thread.id,
            order: 'desc',
            limit: EVENT_PAGE_LIMIT,
          });
          let newest = 0;
          for (const row of recent) {
            if (row.seq > newest) newest = row.seq;
            if (row.createdAt > nowMs - retentionMs) {
              window.record(row.createdAt, row.chars, nowMs, { threadId: thread.id, providerId });
            }
          }
          cursors.set(thread.id, newest);
          continue;
        }

        let nextCursor = cursor;
        // A busy thread can emit more than one page between polls; keep paging
        // until the page is short so no delta is silently left behind.
        while (true) {
          const rows = await source.listEvents({
            threadId: thread.id,
            afterSeq: nextCursor,
            order: 'asc',
            limit: EVENT_PAGE_LIMIT,
          });
          if (rows.length === 0) break;
          let advanced = false;
          for (const row of rows) {
            if (row.seq > nextCursor) {
              nextCursor = row.seq;
              advanced = true;
            }
            if (row.createdAt > nowMs - retentionMs) {
              window.record(row.createdAt, row.chars, nowMs, { threadId: thread.id, providerId });
            }
          }
          if (!advanced || rows.length < EVENT_PAGE_LIMIT) break;
        }
        cursors.set(thread.id, nextCursor);
      } catch (error) {
        failedThreads += 1;
        lastError = error;
      }
    }

    if (threads.length > 0 && failedThreads === threads.length) {
      throw lastError instanceof Error ? lastError : new Error('Could not read active thread events.');
    }
    return snapshot(nowMs);
  };

  return {
    refresh(): Promise<LiveRateSnapshot> {
      if (inflight !== null) return inflight;
      const runNow = now();
      const pending = run(runNow).finally(() => {
        if (inflight === pending) inflight = null;
      });
      inflight = pending;
      return pending;
    },
    snapshot(): LiveRateSnapshot {
      return snapshot(now());
    },
  };
}

/**
 * The bb SDK adapter. Only threads currently running a turn are polled; their
 * deltas are normalized by bb across providers, which is why no per-provider
 * code appears here.
 */
export function createBbLiveRateSource(bb: BbPluginApi): LiveRateSource {
  return {
    async listActiveThreads() {
      const rows = await bb.sdk.threads.list({ includeHidden: true });
      return rows
        .filter(row => (row.status === 'active' || row.status === 'starting')
          && !row.archivedAt && !row.deletedAt)
        .map(row => ({ id: row.id, providerId: row.providerId || 'unknown' }));
    },
    async listEvents({ threadId, afterSeq, order, limit }) {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        types: LIVE_DELTA_EVENT_TYPES,
        order,
        limit: String(limit),
        ...(afterSeq === undefined ? {} : { afterSeq: String(afterSeq) }),
      });
      const deltas: LiveDeltaRow[] = [];
      for (const row of rows) {
        const data = row.data as { delta?: unknown };
        deltas.push({
          seq: row.seq,
          createdAt: row.createdAt,
          chars: charsInDelta(data.delta),
        });
      }
      return deltas;
    },
  };
}
