// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readVercelGatewayKeys } from './server.js';

const homes: string[] = [];

const makeHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'provider-meter-vercel-'));
  homes.push(home);
  return home;
};

const writeEnv = (home: string, contents: string) => {
  mkdirSync(join(home, '.config', 'vercel'), { recursive: true });
  writeFileSync(join(home, '.config', 'vercel', 'ai-gateway.env'), contents);
};

const writeAuth = (home: string, contents: string) => {
  mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
  writeFileSync(join(home, '.pi', 'agent', 'auth.json'), contents);
};

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('readVercelGatewayKeys', () => {
  it('reads an unquoted env value', () => {
    const home = makeHome();
    writeEnv(home, 'VERCEL_TOKEN_PASS_API_KEY=vck_unquoted\n');
    expect(readVercelGatewayKeys(home)).toEqual(['vck_unquoted']);
  });

  it('reads quoted env values and takes the first shell word', () => {
    const double = makeHome();
    writeEnv(double, 'VERCEL_TOKEN_PASS_API_KEY="vck_double"\n');
    expect(readVercelGatewayKeys(double)).toEqual(['vck_double']);

    const single = makeHome();
    writeEnv(single, "VERCEL_TOKEN_PASS_API_KEY='vck_single' extra\n");
    expect(readVercelGatewayKeys(single)).toEqual(['vck_single']);
  });

  it('ignores comments and blank lines, including inline comments', () => {
    const home = makeHome();
    writeEnv(home, [
      '',
      '# VERCEL_TOKEN_PASS_API_KEY=vck_commented',
      'OTHER_KEY=not-this-one',
      'VERCEL_TOKEN_PASS_API_KEY=vck_live # trailing comment',
      '',
    ].join('\n'));
    expect(readVercelGatewayKeys(home)).toEqual(['vck_live']);
  });

  it('returns no candidates for missing files', () => {
    expect(readVercelGatewayKeys(makeHome())).toEqual([]);
  });

  it('returns no candidates for a malformed env file', () => {
    const home = makeHome();
    writeEnv(home, 'VERCEL_TOKEN_PASS_API_KEY="unterminated\n');
    expect(readVercelGatewayKeys(home)).toEqual([]);
  });

  it('reads the auth.json key and ignores malformed JSON', () => {
    const good = makeHome();
    writeAuth(good, JSON.stringify({ 'vercel-ai-gateway': { type: 'api_key', key: 'vck_auth' } }));
    expect(readVercelGatewayKeys(good)).toEqual(['vck_auth']);

    const bad = makeHome();
    writeAuth(bad, '{ not json');
    expect(readVercelGatewayKeys(bad)).toEqual([]);
  });

  it('ignores empty or non-string auth.json values', () => {
    const empty = makeHome();
    writeAuth(empty, JSON.stringify({ 'vercel-ai-gateway': { type: 'api_key', key: '   ' } }));
    expect(readVercelGatewayKeys(empty)).toEqual([]);

    const number = makeHome();
    writeAuth(number, JSON.stringify({ 'vercel-ai-gateway': { type: 'api_key', key: 42 } }));
    expect(readVercelGatewayKeys(number)).toEqual([]);
  });

  it('prefers the env file, dedupes, and trims candidates', () => {
    const home = makeHome();
    writeEnv(home, 'VERCEL_TOKEN_PASS_API_KEY="  vck_same  "\n');
    writeAuth(home, JSON.stringify({ 'vercel-ai-gateway': { type: 'api_key', key: 'vck_same' } }));
    expect(readVercelGatewayKeys(home)).toEqual(['vck_same']);

    const both = makeHome();
    writeEnv(both, 'VERCEL_TOKEN_PASS_API_KEY=vck_env\n');
    writeAuth(both, JSON.stringify({ 'vercel-ai-gateway': { type: 'api_key', key: 'vck_pi' } }));
    expect(readVercelGatewayKeys(both)).toEqual(['vck_env', 'vck_pi']);
  });
});
