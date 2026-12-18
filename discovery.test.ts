// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readAnthropicKeys,
  readDeepseekKeys,
  readFireworksKeys,
  readMoonshotKeys,
  readOpencodeKeys,
  readOpenaiKeys,
  readOpenrouterKeys,
  readVercelGatewayKeys,
} from './server.js';

const homes: string[] = [];
const makeHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'provider-meter-discovery-'));
  homes.push(home);
  return home;
};

const write = (home: string, relative: string, contents: string) => {
  const path = join(home, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, contents);
};

const writePiAuth = (home: string, entries: Record<string, unknown>) =>
  write(home, '.pi/agent/auth.json', JSON.stringify(entries));

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('environment discovery', () => {
  it('reads each provider environment variable and trims it', () => {
    const home = makeHome();
    const env = {
      OPENROUTER_API_KEY: ' or_env ',
      DEEPSEEK_API_KEY: ' ds_env ',
      MOONSHOT_API_KEY: ' ms_env ',
      FIREWORKS_API_KEY: ' fw_env ',
      ANTHROPIC_ADMIN_KEY: ' sk-ant-admin_env ',
      OPENAI_ADMIN_KEY: ' sk-admin_env ',
    };
    expect(readOpenrouterKeys(home, env)).toEqual(['or_env']);
    expect(readDeepseekKeys(home, env)).toEqual(['ds_env']);
    expect(readMoonshotKeys(home, env)).toEqual(['ms_env']);
    expect(readFireworksKeys(home, env)).toEqual(['fw_env']);
    expect(readAnthropicKeys(home, env)).toEqual(['sk-ant-admin_env']);
    expect(readOpenaiKeys(home, env)).toEqual(['sk-admin_env']);
  });

  it('accepts ordinary API env vars only when they carry the Admin prefix', () => {
    const home = makeHome();
    const ordinary = {
      ANTHROPIC_API_KEY: 'sk-ant-api03-not-admin',
      OPENAI_API_KEY: 'sk-proj-not-admin',
    };
    expect(readAnthropicKeys(home, ordinary)).toEqual([]);
    expect(readOpenaiKeys(home, ordinary)).toEqual([]);

    const adminPrefixed = {
      ANTHROPIC_ADMIN_KEY: 'sk-ant-admin-main',
      ANTHROPIC_API_KEY: 'sk-ant-admin-fallback',
      OPENAI_ADMIN_KEY: 'sk-admin-main',
      OPENAI_API_KEY: 'sk-admin-fallback',
    };
    expect(readAnthropicKeys(home, adminPrefixed))
      .toEqual(['sk-ant-admin-main', 'sk-ant-admin-fallback']);
    expect(readOpenaiKeys(home, adminPrefixed))
      .toEqual(['sk-admin-main', 'sk-admin-fallback']);
  });

  it('reads process.env by default', () => {
    const home = makeHome();
    const previous = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = ' or_process ';
    try {
      expect(readOpenrouterKeys(home)).toEqual(['or_process']);
    } finally {
      if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previous;
    }
  });
});

describe('Pi auth.json discovery', () => {
  it('reads api_key entries for every provider and dedupes in order', () => {
    const home = makeHome();
    writePiAuth(home, {
      'vercel-ai-gateway': { type: 'api_key', key: ' vck_pi ' },
      openrouter: { type: 'api_key', key: 'or_pi' },
      deepseek: { type: 'api_key', key: 'ds_pi' },
      moonshot: { type: 'api_key', key: 'ms_pi' },
      fireworks: { type: 'api_key', key: 'fw_pi' },
      anthropic: { type: 'api_key', key: 'sk-ant-admin_pi' },
      openai: { type: 'api_key', key: 'sk-admin_pi' },
    });
    const env = { OPENROUTER_API_KEY: 'or_pi', DEEPSEEK_API_KEY: 'ds_env' };
    expect(readVercelGatewayKeys(home)).toEqual(['vck_pi']);
    // Duplicate between env and Pi collapses, with env first.
    expect(readOpenrouterKeys(home, env)).toEqual(['or_pi']);
    expect(readDeepseekKeys(home, env)).toEqual(['ds_env', 'ds_pi']);
    expect(readMoonshotKeys(home, {})).toEqual(['ms_pi']);
    expect(readFireworksKeys(home, {})).toEqual(['fw_pi']);
    expect(readAnthropicKeys(home, {})).toEqual(['sk-ant-admin_pi']);
    expect(readOpenaiKeys(home, {})).toEqual(['sk-admin_pi']);
  });

  it('ignores oauth entries and non-admin Anthropic/OpenAI keys', () => {
    const home = makeHome();
    writePiAuth(home, {
      openai: { type: 'oauth', key: 'sk-admin_oauth' },
      anthropic: { type: 'api_key', key: 'sk-ant-api-not-admin' },
      openrouter: { type: 'oauth', key: 'or_oauth' },
    });
    expect(readOpenaiKeys(home, {})).toEqual([]);
    expect(readAnthropicKeys(home, {})).toEqual([]);
    expect(readOpenrouterKeys(home, {})).toEqual([]);
  });

  it('ignores malformed or non-object auth files and blank keys', () => {
    const malformed = makeHome();
    writePiAuth(malformed, { openrouter: { type: 'api_key', key: 'or_before' } });
    write(malformed, '.pi/agent/auth.json', '{ not json');
    expect(readOpenrouterKeys(malformed, {})).toEqual([]);

    const wrongShape = makeHome();
    writePiAuth(wrongShape, { openrouter: { type: 'api_key', key: '   ' } });
    expect(readOpenrouterKeys(wrongShape, {})).toEqual([]);

    const array = makeHome();
    writePiAuth(array, {});
    write(array, '.pi/agent/auth.json', '[]');
    expect(readOpenrouterKeys(array, {})).toEqual([]);
  });
});

describe('Vercel and OpenCode file discovery', () => {
  it('reads Vercel credentials from Otari env file and Pi auth, deduped', () => {
    const home = makeHome();
    write(home, '.config/vercel/ai-gateway.env', 'VERCEL_TOKEN_PASS_API_KEY="vck_env"\n');
    writePiAuth(home, { 'vercel-ai-gateway': { type: 'api_key', key: 'vck_env' } });
    expect(readVercelGatewayKeys(home)).toEqual(['vck_env']);

    writePiAuth(home, { 'vercel-ai-gateway': { type: 'api_key', key: 'vck_pi' } });
    expect(readVercelGatewayKeys(home)).toEqual(['vck_env', 'vck_pi']);
  });

  it('reads OpenCode from ~/.config/opencode/.env before its auth.json', () => {
    const home = makeHome();
    write(home, '.config/opencode/.env', 'OPENCODE_GO_API_KEY=oc_s_env\n');
    write(home, '.local/share/opencode/auth.json', JSON.stringify({
      opencode: { type: 'api_key', key: 'oc_s_auth' },
      other: { type: 'api_key', key: 'not_opencode' },
    }));
    expect(readOpencodeKeys(home)).toEqual(['oc_s_env', 'oc_s_auth']);
  });

  it('dedupes the OpenCode env file against auth.json and ignores oauth entries', () => {
    const home = makeHome();
    write(home, '.config/opencode/.env', 'OPENCODE_GO_API_KEY="oc_s_same"\n');
    write(home, '.local/share/opencode/auth.json', JSON.stringify({
      opencode: { type: 'api_key', key: 'oc_s_same' },
      'opencode-oauth': { type: 'oauth', key: 'oc_s_oauth' },
    }));
    expect(readOpencodeKeys(home)).toEqual(['oc_s_same']);
  });

  it('returns no candidates for malformed env files', () => {
    const home = makeHome();
    write(home, '.config/opencode/.env', 'OPENCODE_GO_API_KEY="unterminated\n');
    expect(readOpencodeKeys(home)).toEqual([]);
    write(home, '.config/vercel/ai-gateway.env', 'VERCEL_TOKEN_PASS_API_KEY="unterminated\n');
    expect(readVercelGatewayKeys(home)).toEqual([]);
  });
});
