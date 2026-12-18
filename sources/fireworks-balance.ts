import { Client, Metadata, credentials } from '@grpc/grpc-js';
import protobuf from 'protobufjs';
import type { SourceResult } from './types.js';

export type { SourceResult } from './types.js';

/**
 * Fireworks AI credit balance.
 *
 * Fireworks has no documented public balance API. This source copies the
 * minimal reverse-engineered TLS gRPC client already used by the Fireworks
 * usage plugin: it sends `x-api-key` metadata to `gateway.fireworks.ai:443`
 * and calls `gateway.Gateway/ListAccounts` then `gateway.Gateway/GetBalance`.
 * Because that gateway is not a public API, it may change or disappear; a
 * failure is reported as unavailable rather than as a zero balance.
 *
 * The response is a balance only, in USD (`Money.currency_code === "USD"`).
 * `usedPercent` is null; the collector derives a share only when the slot has
 * a user-entered allowance.
 */

const root = protobuf.parse(`syntax = "proto3";
package gateway;
message Money { string currency_code = 1; int64 units = 2; int32 nanos = 3; }
message Balance { Money money = 1; }
message GetBalanceRequest { string name = 1; }
message Account { string name = 1; }
message ListAccountsRequest {}
message ListAccountsResponse { repeated Account accounts = 1; }
`).root;

export type FireworksMoney = {
  currencyCode?: string;
  units?: string;
  nanos?: number;
};

/** Convert the gRPC Money value to a USD number, rejecting malformed amounts. */
export function balanceUsd(money: FireworksMoney | undefined): number {
  if (!money || money.currencyCode !== 'USD') throw new Error('Missing USD balance.');
  const units = money.units ?? '0';
  const nanos = money.nanos ?? 0;
  if (!/^-?\d+$/.test(units) || !Number.isInteger(nanos) || Math.abs(nanos) >= 1e9) {
    throw new Error('Invalid balance.');
  }
  const value = Number(units) + nanos / 1e9;
  if (!Number.isFinite(value) || !Number.isSafeInteger(Number(units))) {
    throw new Error('Invalid balance.');
  }
  return value;
}

export type FireworksBalanceClient = {
  close(): void;
  resolveAccount(key: string): Promise<string>;
  getBalance(name: string, key: string): Promise<FireworksMoney | undefined>;
};

export function createBalanceClient(): FireworksBalanceClient {
  const client = new Client('gateway.fireworks.ai:443', credentials.createSsl());
  function unary<T>(
    method: string,
    requestType: string,
    responseType: string,
    request: object,
    key: string,
  ): Promise<T> {
    const input = root.lookupType(`gateway.${requestType}`);
    const output = root.lookupType(`gateway.${responseType}`);
    const metadata = new Metadata();
    metadata.set('x-api-key', key);
    return new Promise((resolve, reject) => {
      client.makeUnaryRequest(
        `/gateway.Gateway/${method}`,
        (value: object) => Buffer.from(input.encode(input.fromObject(value)).finish()),
        (buffer: Buffer) => output.toObject(output.decode(buffer), { longs: String }) as T,
        request,
        metadata,
        { deadline: Date.now() + 20_000 },
        (error, response) => error ? reject(error) : response === undefined
          ? reject(new Error('Missing gateway response.')) : resolve(response),
      );
    });
  }
  return {
    close: () => client.close(),
    async resolveAccount(key: string): Promise<string> {
      const result = await unary<{ accounts?: { name?: string }[] }>(
        'ListAccounts', 'ListAccountsRequest', 'ListAccountsResponse', {}, key,
      );
      const name = result.accounts?.[0]?.name;
      if (!name || !/^accounts\/[^/]+$/.test(name)) throw new Error('No account found.');
      return name;
    },
    async getBalance(name: string, key: string): Promise<FireworksMoney | undefined> {
      return (await unary<{ money?: FireworksMoney }>(
        'GetBalance', 'GetBalanceRequest', 'Balance', { name }, key,
      )).money;
    },
  };
}

const candidatesFor = (key: string, fallbackKeys: string[] = []): string[] =>
  [...new Set([key, ...fallbackKeys].map(candidate => candidate.trim()))]
    .filter(candidate => candidate.length > 0);

const grpcFailureReason = (error: unknown): 'unauthenticated' | 'unavailable' => {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : null;
  // gRPC UNAUTHENTICATED (16) / PERMISSION_DENIED (7): the key was refused.
  return code === 16 || code === 7 ? 'unauthenticated' : 'unavailable';
};

export async function readFireworksBalance(
  args: { key: string; fallbackKeys?: string[] },
  clientFactory: () => FireworksBalanceClient = createBalanceClient,
  signal?: AbortSignal,
): Promise<SourceResult> {
  const candidates = candidatesFor(args.key, args.fallbackKeys);
  if (candidates.length === 0) return { ok: false, reason: 'unauthenticated' };
  let client: FireworksBalanceClient | null = null;
  try {
    client = clientFactory();
    let failure: SourceResult | null = null;
    for (const key of candidates) {
      if (signal?.aborted) return { ok: false, reason: 'unavailable' };
      try {
        const name = await client.resolveAccount(key);
        const money = await client.getBalance(name, key);
        const remaining = balanceUsd(money);
        return {
          ok: true,
          measure: {
            usedPercent: null,
            spentUsd: null,
            remainingUsd: remaining,
            daily: [],
            resetsAt: null,
            lastActivity: null,
            windows: [],
            percentOfAllowance: false,
          },
        };
      } catch (error) {
        const attemptFailure: SourceResult = {
          ok: false,
          reason: grpcFailureReason(error),
        };
        failure ??= attemptFailure;
      }
    }
    return failure ?? { ok: false, reason: 'unauthenticated' };
  } catch {
    return { ok: false, reason: 'unavailable' };
  } finally {
    try { client?.close(); } catch { /* closing a failed client is best effort */ }
  }
}
