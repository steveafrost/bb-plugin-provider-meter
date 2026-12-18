import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LiveRateProvider } from './live-rate.js';

/** One subscription provider with at least one request in flight. */
export interface ProviderShare {
  providerId: string;
  count: number;
}

export interface LiveRateTotals {
  tokensPerSecond: number;
  averageTokensPerSecond: number;
}

/**
 * Count the providers serving in-flight requests on the local Otari gateway.
 *
 * Otari's in-flight endpoint is process-local and read-only. It names the
 * upstream subscription provider that accepted each request (`opencode-go`,
 * `vercel-token-pass`, `codex`, `antigravity`), which is the attribution the BB
 * thread's own `providerId` cannot give: every Pi thread has provider `pi` even
 * when Otari routes it through another subscription.
 */
export function sharesFromInFlight(body: unknown): ProviderShare[] {
  if (typeof body !== 'object' || body === null) return [];
  const requests = (body as { requests?: unknown }).requests;
  if (!Array.isArray(requests)) return [];

  const counts = new Map<string, number>();
  for (const entry of requests) {
    if (typeof entry !== 'object' || entry === null) continue;
    const provider = (entry as { provider?: unknown }).provider;
    if (typeof provider !== 'string') continue;
    const id = provider.trim();
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([providerId, count]) => ({ providerId, count }))
    .sort((a, b) => a.providerId.localeCompare(b.providerId));
}

/**
 * Split the live aggregate across the providers actually serving requests.
 *
 * There is no per-thread provider id to join on, so the split follows the
 * in-flight request counts: one active provider takes the whole rate, and two
 * providers share it by how many requests each is running. The rate itself is
 * still measured from the streamed output, not invented here.
 */
export function attributeToProviders(
  totals: LiveRateTotals,
  shares: readonly ProviderShare[],
): LiveRateProvider[] {
  const totalCount = shares.reduce((sum, share) => sum + Math.max(0, share.count), 0);
  if (totalCount <= 0) return [];
  return shares.map(share => ({
    providerId: share.providerId,
    tokensPerSecond: totals.tokensPerSecond * (Math.max(0, share.count) / totalCount),
    averageTokensPerSecond:
      totals.averageTokensPerSecond * (Math.max(0, share.count) / totalCount),
  }));
}

const DEFAULT_ENV_FILE = join(homedir(), 'Docker', 'infrastructure', 'otari', '.env');

/** Read only the gateway management key from the local Otari env file. */
export function readOtariMasterKey(envFile = DEFAULT_ENV_FILE): string | null {
  const fromEnv = process.env.OTARI_MASTER_KEY?.trim();
  if (fromEnv) return fromEnv;
  try {
    for (const rawLine of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('OTARI_MASTER_KEY=')) continue;
      const value = line.slice('OTARI_MASTER_KEY='.length).trim().replace(/^['"]|['"]$/g, '');
      return value || null;
    }
  } catch {
    // Absent gateway or unreadable file is an unattributed state, not a crash.
  }
  return null;
}

export interface OtariRouteStoreOptions {
  fetchImpl?: typeof fetch;
  readMasterKey?: () => string | null;
  now?: () => number;
  url?: string;
  /** How long a provider stays remembered after its last in-flight request. */
  holdMs?: number;
  /** Minimum gap between gateway reads when several windows poll together. */
  cacheMs?: number;
}

/**
 * Polls Otari's in-flight registry and remembers the last active provider for a
 * minute, so the row keeps its provider name while the live and average rates
 * decay instead of flickering to Idle between requests.
 */
export function createOtariRouteStore(options: OtariRouteStoreOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const readMasterKey = options.readMasterKey ?? (() => readOtariMasterKey());
  const now = options.now ?? Date.now;
  const baseUrl = (options.url ?? process.env.OTARI_URL ?? 'http://127.0.0.1:8000')
    .replace(/\/+$/, '');
  const holdMs = options.holdMs ?? 60_000;
  const cacheMs = options.cacheMs ?? 800;

  let lastGood: ProviderShare[] = [];
  let lastActiveAt: number | null = null;
  let cachedResult: ProviderShare[] | null | undefined;
  let cachedAt = 0;
  let inflight: Promise<ProviderShare[] | null> | null = null;

  const fetchShares = async (): Promise<ProviderShare[] | null> => {
    const key = readMasterKey();
    if (!key) return null;
    try {
      const response = await fetchImpl(`${baseUrl}/api/v1/usage/in-flight`, {
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(600),
      });
      if (!response.ok) return null;
      return sharesFromInFlight(await response.json());
    } catch {
      return null;
    }
  };

  const remembered = (nowMs: number): ProviderShare[] => {
    if (lastActiveAt !== null && nowMs - lastActiveAt <= holdMs) return lastGood;
    return [];
  };

  return {
    async shares(): Promise<ProviderShare[]> {
      const nowMs = now();
      if (cachedResult !== undefined && nowMs - cachedAt < cacheMs) {
        return cachedResult === null ? remembered(nowMs) : cachedResult;
      }

      if (inflight === null) {
        inflight = fetchShares().finally(() => { inflight = null; });
      }
      const result = await inflight;
      cachedAt = nowMs;
      cachedResult = result;

      if (result !== null) {
        if (result.length > 0) {
          lastGood = result;
          lastActiveAt = nowMs;
          return result;
        }
        return remembered(nowMs);
      }
      return remembered(nowMs);
    },
  };
}
