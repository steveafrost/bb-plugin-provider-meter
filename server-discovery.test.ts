// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';

vi.mock('./sources/antigravity-usage.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./sources/antigravity-usage.js')>();
  return {
    ...actual,
    // The settings page asks every offered source's prerequisite state; do not
    // spawn the real CLI from a discovery test.
    createAntigravityMonitor: () => ({
      read: async () => ({ status: 'not_installed' }),
      invalidate: () => {},
    }),
  };
});

const { default: plugin } = await import('./server.js');

const ENV_NAMES = [
  'OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'MOONSHOT_API_KEY', 'FIREWORKS_API_KEY',
  'ANTHROPIC_ADMIN_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_ADMIN_KEY', 'OPENAI_API_KEY',
];

const homes: string[] = [];
let previousHome: string | undefined;
let previousEnv: Record<string, string | undefined> = {};

const makeHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'provider-meter-plugin-discovery-'));
  homes.push(home);
  return home;
};

const write = (home: string, relative: string, contents: string) => {
  const path = join(home, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, contents);
};

beforeEach(() => {
  previousHome = process.env.HOME;
  previousEnv = {};
  for (const name of ENV_NAMES) {
    previousEnv[name] = process.env[name];
    delete process.env[name];
  }
  const home = makeHome();
  process.env.HOME = home;
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  for (const name of ENV_NAMES) {
    const value = previousEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

describe('discovered keys through getSlotSettings and snapshot', () => {
  it('reports a discovered key as set and measures with it', async () => {
    const home = process.env.HOME!;
    write(home, '.pi/agent/auth.json', JSON.stringify({
      deepseek: { type: 'api_key', key: 'ds_discovered' },
    }));
    write(home, '.config/opencode/.env', 'OPENCODE_GO_API_KEY=oc_s_env\n');

    const calls: { url: string; auth: string | null }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        auth: (init?.headers as Record<string, string> | undefined)?.Authorization ?? null,
      });
      if (url.includes('api.deepseek.com/user/balance')) {
        return json({
          is_available: true,
          balance_infos: [{ currency: 'USD', total_balance: '42.50' }],
        });
      }
      throw new Error(`unexpected url ${url}`);
    }));

    const { bb, harness } = createFakePluginHost({ pluginId: 'provider-meter' });
    plugin(bb);
    try {
      const settings = await harness.behavior.callRpc('getSlotSettings', {}) as {
        credentials: Record<string, { isSet: boolean }>;
        prerequisites: Record<string, { isSet: boolean; detail: string }[]>;
      };
      expect(settings.credentials.deepseekApiKey!.isSet).toBe(true);
      expect(settings.credentials.opencodeApiKey!.isSet).toBe(true);
      expect(settings.credentials.gatewayApiKey!.isSet).toBe(false);
      expect(settings.credentials.anthropicAdminKey!.isSet).toBe(false);
      expect(settings.prerequisites.deepseek![0]!.isSet).toBe(true);
      expect(settings.prerequisites['opencode-go']![0]!.isSet).toBe(true);
      expect(settings.prerequisites.anthropic![0]!.detail).toMatch(/sk-ant-admin/);
      expect(settings.prerequisites.openai![0]!.detail).toMatch(/sk-admin/);
      expect(settings.prerequisites.fireworks![0]!.detail).toMatch(/reverse-engineered/i);

      expect(await harness.behavior.callRpc('saveSlotSettings', {
        values: { slot1Kind: 'deepseek' },
      })).toEqual({ ok: true, error: null });

      const snapshot = await harness.behavior.callRpc('getSnapshot', { refresh: false }) as {
        slots: {
          status: string; usedPercent: number | null; remainingUsd: number | null; label: string;
        }[];
      };
      expect(snapshot.slots[0]).toMatchObject({
        status: 'ok',
        label: 'DeepSeek',
        usedPercent: null,
        remainingUsd: 42.5,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toContain('api.deepseek.com/user/balance');
      expect(calls[0]!.auth).toBe('Bearer ds_discovered');
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it('tries a configured secret before a discovered key', async () => {
    const home = process.env.HOME!;
    write(home, '.pi/agent/auth.json', JSON.stringify({
      deepseek: { type: 'api_key', key: 'ds_discovered' },
    }));
    const auths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      auths.push((init?.headers as Record<string, string>).Authorization ?? '');
      return json({
        is_available: true,
        balance_infos: [{ currency: 'USD', total_balance: '10.00' }],
      });
    }));

    const { bb, harness } = createFakePluginHost({ pluginId: 'provider-meter' });
    plugin(bb);
    try {
      await harness.behavior.setSettings({ deepseekApiKey: 'ds_configured' });
      await harness.behavior.callRpc('saveSlotSettings', {
        values: { slot1Kind: 'deepseek' },
      });
      const snapshot = await harness.behavior.callRpc('getSnapshot', { refresh: false }) as {
        slots: { status: string; remainingUsd: number | null }[];
      };
      expect(snapshot.slots[0]).toMatchObject({ status: 'ok', remainingUsd: 10 });
      expect(auths).toEqual(['Bearer ds_configured']);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
