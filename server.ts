import { defineRpcContract, type BbPluginApi } from '@get-bb/plugin-sdk';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { createCollector } from './collector.js';
import {
  CODEX_PROVIDER, type ProviderState, type ProviderUsage,
} from './sources/codex-usage.js';
import { createAntigravityMonitor } from './sources/antigravity-usage.js';
import { createSampleStore } from './sources/opencode-history.js';
import { createSlotStore, kindChoices, type SlotValues } from './slots-store.js';
import { createBbLiveRateSource, createLiveRateTracker } from './live-rate.js';
import { attributeToProviders, createOtariRouteStore } from './otari-routes.js';
import {
  CATALOG, KIND_META, NO_KIND, SLOT_COUNT, UNTRACKED_META, isChosenKind, readSlots, type Source,
} from './config.js';

/** The subset of `providerStates()` this plugin reads, named so it stays checkable. */
type ProviderStateEntry = ProviderState & { providerId: string };

const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const slotSchema = z.object({
  index: z.number().int().nonnegative(),
  kind: z.string(),
  label: z.string(),
  source: z.enum([
    'vercel-gateway', 'opencode-usage', 'codex-usage', 'antigravity-usage',
    'openrouter-credits', 'deepseek-balance', 'moonshot-balance', 'fireworks-balance',
    'anthropic-cost', 'openai-cost',
  ]),
  status: z.enum(['ok', 'disabled', 'unauthenticated', 'unavailable']),
  allowanceUsd: z.number().finite().nonnegative(),
  allowanceEntered: z.boolean(),
  periodWindow: z.string().nullable(),
  // Declared or the RPC strips it, and the row would then derive dollars from a
  // weekly percentage using a monthly allowance.
  percentOfAllowance: z.boolean(),
  usedPercent: z.number().finite().nullable(),
  spentUsd: z.number().finite().nonnegative().nullable(),
  // Negative debt is truthful for a provider-reported balance; the UI clamps
  // only the drawn share.
  remainingUsd: z.number().finite().nullable(),
  ratePercentPerDay: z.number().finite().nonnegative().nullable(),
  // Declared or the RPC strips it, and the row then cannot say whether the rate
  // beside it is a trailing slope or a whole-period average.
  rateBasis: z.enum(['recent', 'period', 'none']),
  projectedPercent: z.number().finite().nullable(),
  hitDay: daySchema.nullable(),
  periodStart: daySchema,
  periodEnd: daySchema,
  renewal: daySchema,
  resetsAt: z.string().nullable(),
  daily: z.array(z.object({ day: daySchema, percent: z.number().finite() })),
  windows: z.array(z.object({
    key: z.string(),
    percent: z.number().finite(),
    resetsAt: z.string().nullable(),
  })),
  lastSpendDay: daySchema.nullable(),
  staleSince: daySchema.nullable(),
  // Declared or the RPC strips it, and the chart then cannot say why a slot has
  // no daily series: a refused report and a source that publishes no history are
  // different facts with different fixes.
  historyRefused: z.boolean(),
  // Declared or the RPC strips it: a hint the collector produces but the schema
  // omits would vanish between server and UI with no error anywhere.
  hint: z.string().nullable(),
});

const snapshotSchema = z.object({
  slots: z.array(slotSchema),
  overall: z.object({
    readable: z.number().int().nonnegative(),
    configured: z.number().int().nonnegative(),
    // Declared or the RPC strips it.
    attention: z.number().int().nonnegative(),
  }),
  observedAt: z.number().int().nonnegative().nullable(),
}).strict();

/**
 * Exported for the schema test. The RPC output schema strips unknown keys, so a
 * field added to the collector but not here vanishes silently between server and
 * UI; the test parses a real snapshot and asserts nothing was dropped.
 */
export { snapshotSchema };

const liveRateSnapshotSchema = z.object({
  tokensPerSecond: z.number().finite().nonnegative(),
  averageTokensPerSecond: z.number().finite().nonnegative(),
  providers: z.array(z.object({
    providerId: z.string(),
    tokensPerSecond: z.number().finite().nonnegative(),
    averageTokensPerSecond: z.number().finite().nonnegative(),
  }).strict()),
  windowMs: z.number().int().positive(),
  sampledAt: z.string(),
}).strict();

export { liveRateSnapshotSchema };

export const rpcContract = defineRpcContract({
  getLiveRate: {
    input: z.object({}).strict(),
    output: liveRateSnapshotSchema,
  },
  getSnapshot: {
    input: z.object({ refresh: z.boolean().optional().default(false) }).strict(),
    output: snapshotSchema,
  },
  getSlotSettings: {
    input: z.object({}).strict(),
    output: z.object({
      slots: z.array(z.object({
        index: z.number().int().nonnegative(),
        fields: z.array(z.object({
          key: z.string(),
          kind: z.enum(['boolean', 'number', 'select', 'text']),
          label: z.string(),
          description: z.string(),
          /** Stored value, or null when the slot is on its default. */
          value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
          /** What an unset field reads as, so the UI need not guess. */
          placeholder: z.union([z.string(), z.number()]).nullable(),
          options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
          /** Whether this field does anything for the kind the slot stores now. */
          applies: z.boolean(),
          /** Whether that kind needs a value here before it can report a number. */
          required: z.boolean(),
          /**
           * The same two judgements for every state the slot can be in, so the
           * page can redraw the moment the picker changes instead of showing
           * the previous kind's fields until the save lands.
           */
          conditions: z.record(z.string(), z.object({
            applies: z.boolean(),
            required: z.boolean(),
          })),
        })),
      })),
      /**
       * The host's two secrets as "set or not".
       *
       * Only a boolean crosses this RPC. The host owns secret storage and the
       * app is never given a value — `useSettings()` excludes secrets outright —
       * so without this the settings page cannot tell an unconfigured install
       * which key is still outstanding, which is the whole of its first-run
       * problem.
       */
      credentials: z.object({
        gatewayApiKey: z.object({ label: z.string(), isSet: z.boolean() }),
        opencodeApiKey: z.object({ label: z.string(), isSet: z.boolean() }),
        openrouterApiKey: z.object({ label: z.string(), isSet: z.boolean() }),
        deepseekApiKey: z.object({ label: z.string(), isSet: z.boolean() }),
        moonshotApiKey: z.object({ label: z.string(), isSet: z.boolean() }),
        fireworksApiKey: z.object({ label: z.string(), isSet: z.boolean() }),
        anthropicAdminKey: z.object({ label: z.string(), isSet: z.boolean() }),
        openaiAdminKey: z.object({ label: z.string(), isSet: z.boolean() }),
      }),
      /**
       * What each kind needs before it can report a number, keyed by kind.
       *
       * Beside `credentials` rather than inside it, because not every
       * prerequisite is a key this plugin stores: Codex needs BB's provider
       * signed in and Antigravity needs its CLI signed in, and neither is a
       * secret the settings form could hold.
       */
      prerequisites: z.record(z.string(), z.array(z.object({
        kind: z.enum(['cli', 'sign-in', 'credential']),
        label: z.string(),
        isSet: z.boolean(),
        detail: z.string(),
      }))),
    }).strict(),
  },
  saveSlotSettings: {
    input: z.object({ values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])) }).strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
});


/**
 * The slot fields, described for the settings page's own layout.
 *
 * These used to be setting descriptors, so the host rendered them — but a
 * descriptor is a flat scalar with no grouping, and twenty of them in one list
 * is what made the page unreadable. The same metadata is served as data so the
 * page can show one collapsible card per slot instead.
 */
/**
 * One judgement about one field for one kind.
 *
 * `applies` answers "does the collector read this for that kind at all?", and
 * `required` answers "can the row show a number without it?". They are separate
 * because they fail separately: every slot used to show all five fields, so a
 * Vercel slot displayed a spend box whose value the collector discards, and a
 * reader who filled all five still saw nothing and had nothing to tell them
 * which field was the one that mattered.
 */
export type FieldApplicability = { applies: boolean; required: boolean };

/**
 * The rules, in one place, keyed by kind.
 *
 * Each kind is judged by the source its metadata names rather than by a list of
 * kinds, so a new subscription that reuses an existing source needs nothing
 * added here. The three sources are not judged alike in one respect only —
 * Vercel's allowance is the denominator of its percentage and OpenCode's is a
 * figure the row can be scaled against — and that difference is written where
 * the description already has to explain it, not as a fourth rule.
 *
 * Nothing is marked `required` except the picker, because every remaining source
 * reads a figure the plugin can already look up: an allowance here is a scale or
 * a correction, never the measurement. The `ManualSpend` case is gone with the
 * source it served — a spend box on a live slot was the one field that changed
 * nothing when filled, because `readVercelSpend` and its siblings never read it.
 */
function applicability(kind: string, field: 'Kind' | 'Label' | 'Allowance' | 'RenewalDay'): FieldApplicability {
  const source = isChosenKind(kind) ? KIND_META[kind].source : null;
  switch (field) {
    case 'Kind':
      // An untracked slot is finished, not incomplete: "Not tracked" is a valid
      // answer, so the picker is not marked as something left undone.
      return { applies: true, required: source !== null };
    case 'Label':
      // Nothing to name when nothing is tracked, and the default name is the
      // kind's own — a slot that has never been picked has no kind to borrow.
      return { applies: source !== null, required: false };
    case 'Allowance':
      if (source === null) return { applies: false, required: false };
      // Two sources are given a share of a plan the provider never prices, and
      // both draw it against a catalogue figure that nothing can change. The
      // field is hidden for them: a box whose value cannot move the percentage,
      // the dollars or the ring is the same class of field as the spend box this
      // page removed, and asking someone to fill it in is what made setup feel
      // like work.
      //
      // Antigravity is the case that forced this. Its window is a share of a
      // weekly limit Google does not price at all, and the source reports
      // `percentOfAllowance: false`, so no figure here can reach a reading.
      // Codex is the same shape for the same reason, and OpenRouter supplies
      // its own `total_credits` denominator. Cost and balance kinds do read a
      // user allowance conditionally, so they keep the field.
      if (source === 'antigravity-usage' || source === 'codex-usage'
        || source === 'openrouter-credits') {
        return { applies: false, required: false };
      }
      // Never required now. It used to be required for a hand-entered plan, which
      // is the only case where the figure *was* the measurement. Every source
      // that still shows it reads it, and all of them carry a catalogue default,
      // so requiring one would teach the reader to ignore the mark.
      return { applies: true, required: false };
    case 'RenewalDay':
      // Never required: every source falls back to the catalogue day, and the
      // provider's own reset wins anyway.
      return { applies: source !== null, required: false };
  }
}

/** Every field's rule for every state the picker can be in. */
function conditionsFor(field: Parameters<typeof applicability>[1]): Record<string, FieldApplicability> {
  const conditions: Record<string, FieldApplicability> = {};
  for (const choice of kindChoices()) conditions[choice.value] = applicability(choice.value, field);
  return conditions;
}

/**
 * Exported for the test that pins each kind's advertised default.
 *
 * Every slot carries the same four possible fields, but only the ones the chosen
 * kind reads are shown: what the slot tracks, what to call it, and the figures
 * that source actually uses. Nothing here is fixed to a subscription, which is
 * what lets a provider be chosen and dropped freely.
 */
/**
 * What the plugin needs to know about each subscription before a slot can read it.
 *
 * This exists so a slot can say why it has no number *before* it is saved and
 * measured. Every source here does its reading somewhere this plugin cannot
 * see, and the commonest first-run failure is not a bug in the collector — it
 * is a credential nobody has supplied yet. Reporting that as "not set" beside
 * the card that needs it is cheaper than sending the reader to a row that says
 * "Not configured".
 */
export type Prerequisite = {
  kind: 'cli' | 'sign-in' | 'credential';
  label: string;
  isSet: boolean;
  /** Where the reader fixes it, in one sentence. */
  detail: string;
};

export function slotFieldSpecs(values: SlotValues) {
  const fields: {
    key: string; kind: 'boolean' | 'number' | 'select' | 'text';
    label: string; description: string;
    value: string | number | boolean | null;
    placeholder: string | number | null;
    options?: { value: string; label: string }[];
    applies: boolean;
    required: boolean;
    conditions: Record<string, FieldApplicability>;
  }[] = [];
  for (let index = 0; index < SLOT_COUNT; index++) {
    const n = index + 1;
    const chosen = typeof values[`slot${n}Kind`] === 'string' ? values[`slot${n}Kind`] as string : NO_KIND;
    // The kind decides the allowance default, because it decides which figure
    // the collector will actually use. Reading the default from anywhere else
    // advertised $20 for Vercel Token Pass while the collector used $80 — a user
    // trusting the field would have re-entered a figure the collector never
    // used, and nothing would have said so.
    const allowanceMeta = isChosenKind(chosen) ? KIND_META[chosen] : UNTRACKED_META;
    const source: Source | null = isChosenKind(chosen) ? allowanceMeta.source : null;
    const add = (field: {
      key: string; kind: 'boolean' | 'number' | 'select' | 'text';
      label: string; description: string;
      value: string | number | boolean | null;
      placeholder: string | number | null;
      options?: { value: string; label: string }[];
    }, fieldName: Parameters<typeof applicability>[1]) => {
      const current = applicability(chosen, fieldName);
      fields.push({ ...field, ...current, conditions: conditionsFor(fieldName) });
    };

    add({
      key: `slot${n}Kind`, kind: 'select',
      label: 'Subscription',
      description: 'Leave on “Not tracked” unless you want this slot filled.',
      value: isChosenKind(chosen) || chosen === NO_KIND ? chosen : null,
      placeholder: NO_KIND,
      options: kindChoices(),
    }, 'Kind');
    add({
      key: `slot${n}Label`, kind: 'text',
      label: 'Display name',
      description: `Optional. Defaults to ${allowanceMeta.label}.`,
      value: typeof values[`slot${n}Label`] === 'string' && (values[`slot${n}Label`] as string).trim()
        ? values[`slot${n}Label`] as string
        : null,
      placeholder: allowanceMeta.label,
    }, 'Label');
    // A zero allowance is the one value that means "no dollar figure", so it is
    // never advertised as a default: `$0` in a number field reads as a limit of
    // zero rather than as "this provider does not publish dollars". OpenCode is
    // the case — its percentage is of a per-model limit, so the plugin holds no
    // figure until the user supplies their model's.
    const known = allowanceMeta.allowanceUsd > 0;
    add({
      key: `slot${n}Allowance`, kind: 'number',
      label: 'Allowance per period (USD)',
      // Three states, because the figure means three different things and one
      // sentence used to serve all of them. The unknown-allowance branch must
      // state both states, because this figure is used conditionally. It used to
      // promise an estimate unconditionally: "enter that model's monthly limit to
      // see an estimated spend worked out from that percentage". That only holds
      // when the percentage shown is a share of the allowance typed here.
      // OpenCode's headline is now its weekly window, measured against a
      // different cap, so entering 100 produced no estimate and the row read "no
      // dollar limit set" — the description described a behaviour the collector
      // no longer has in the common case. It is still used when the monthly
      // window is the one driving the row (`percentOfAllowance`), which is the
      // fallback when no weekly reading is available, so neither "always" nor
      // "never" is true.
      description: source === 'codex-usage' || source === 'antigravity-usage'
        // Never shown for these two — `applicability` hides the field — and the
        // text says why rather than inviting a figure. It used to end by asking
        // for "your plan's monthly price if you want the row to derive spend from
        // it", which was false for both: they report a share of a plan the
        // provider never prices, the row marks every window
        // `percentOfAllowance: false`, and no figure typed here reached either
        // the percentage or the dollars. Kept as a sentence because a rule that
        // started showing the field again would otherwise show it with a
        // promise this plugin cannot keep.
        ? 'Not used: this plan reports a share of itself and no price, so no dollar figure is '
          + 'available and none is read. The row shows the share alone.'
        : source === 'openrouter-credits'
          ? 'Not used: OpenRouter reports its own credit pool, so the percentage and dollars use '
            + 'that provider-supplied denominator rather than a figure entered here.'
        : source === 'opencode-usage'
          ? 'No default: this provider reports a percentage of a per-model limit, and does not say '
            + "which model. Enter that model's monthly limit to derive spend when the monthly window "
            + 'drives this row. While the weekly window drives it, no dollar figure can be worked out: '
            + 'that percentage is measured against a different cap.'
          : source === 'vercel-gateway'
            ? `Defaults to $${allowanceMeta.allowanceUsd}. The percentage and the dollars on this row `
              + 'both divide by this figure, so correct it if your pass is a different size.'
            : (source === 'deepseek-balance' || source === 'moonshot-balance'
              || source === 'fireworks-balance')
              ? 'No default: this provider reports a remaining balance, not a limit. Optional: enter a '
                + 'USD top-up or budget to turn the balance into a percentage share; the row still '
                + 'prints the provider\'s remaining balance.'
              : (source === 'anthropic-cost' || source === 'openai-cost')
                ? 'No default: this provider reports daily USD cost, not a limit. Optional: enter your '
                  + 'own budget in USD to show a percentage spent; otherwise the row prints dollars spent.'
                : `Defaults to $${allowanceMeta.allowanceUsd}; set your plan's real figure. `
                  + 'Your spend is divided by this to make the percentage, and the row prints dollars against it.',
      value: typeof values[`slot${n}Allowance`] === 'number' ? values[`slot${n}Allowance`] as number : null,
      placeholder: known ? allowanceMeta.allowanceUsd : 'not set',
    }, 'Allowance');
    add({
      key: `slot${n}RenewalDay`, kind: 'number',
      label: 'Renewal day of the month',
      // Vercel now publishes `token_pass.resets_at`, and that wins. The wording
      // this replaced still said Vercel "does not [publish a reset], so its day
      // comes from here", which told the reader to fix a field the collector had
      // stopped reading — and left them no way to know the date was right.
      description: `Fallback only, default ${allowanceMeta.renewalDay}. `
        + 'Sources that publish their own reset — Vercel, OpenCode, Codex and Antigravity do — override this. '
        + 'It decides the period only when the provider returns no reset.',
      value: typeof values[`slot${n}RenewalDay`] === 'number' ? values[`slot${n}RenewalDay`] as number : null,
      placeholder: allowanceMeta.renewalDay,
    }, 'RenewalDay');
  }
  return fields;
}

/**
 * Open the host database read-only.
 *
 * `better-sqlite3` is already loaded in the server process — bb uses it for this
 * same file — so this adds no dependency. Read-only and short-lived: the caller
 * closes the connection before the store returns.
 */
function openHostDatabase(path: string, options: { readonly: boolean }) {
  // Resolved through require so the module graph never eagerly loads a native
  // addon that only an upgrade path needs.
  const req = createRequire(import.meta.url);
  const Database = req('better-sqlite3') as new (p: string, o: { readonly: boolean }) => {
    prepare(sql: string): { all(...args: unknown[]): unknown[] };
    close(): void;
  };
  return new Database(path, options);
}

/**
 * Splits one shell-style value into words, mirroring Python's
 * `shlex.split(value, comments=True)` for the syntax `ai-gateway.env` uses.
 *
 * Returns null on an unterminated quote so a malformed entry yields no key
 * rather than a guessed prefix of one. A `#` outside quotes starts a comment,
 * as it does in `shlex.split`.
 */
function shellWords(value: string): string[] | null {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < value.length; index++) {
    const ch = value[index]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && index + 1 < value.length) {
        const next = value[index + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          word += next;
          index++;
        } else if (next === '\n') {
          index++;
        } else {
          word += ch;
        }
      } else {
        word += ch;
      }
      continue;
    }
    if (ch === '#') break;
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === '\\') {
      if (index + 1 < value.length) {
        word += value[++index]!;
        inWord = true;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) {
        words.push(word);
        word = '';
        inWord = false;
      }
      continue;
    }
    word += ch;
    inWord = true;
  }
  if (quote !== null) return null;
  if (inWord) words.push(word);
  return words;
}

const uniqueKeys = (values: (string | null | undefined)[]): string[] => [
  ...new Set(values
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim())
    .filter(value => value.length > 0)),
];

/** Read one `NAME=value` assignment from a shell-style dotenv file. */
function readEnvFileValue(path: string, name: string): string | null {
  try {
    if (!existsSync(path)) return null;
    for (const rawLine of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0 || line.startsWith('#')) continue;
      const equals = line.indexOf('=');
      if (equals < 0) continue;
      if (line.slice(0, equals).trim() !== name) continue;
      const fields = shellWords(line.slice(equals + 1));
      if (fields === null) return null;
      const value = fields[0]?.trim() ?? '';
      return value.length > 0 ? value : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** Read one api-key entry from Pi's auth file, ignoring oauth entries. */
function readPiAuthKey(
  home: string,
  id: string,
  accept?: (value: string) => boolean,
): string | null {
  try {
    const path = join(home, '.pi', 'agent', 'auth.json');
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const entry = parsed[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const record = entry as { type?: unknown; key?: unknown };
    // Pi stores oauth tokens with type "oauth"; only api_key entries carry a
    // reusable provider key.
    if (record.type !== 'api_key') return null;
    if (typeof record.key !== 'string') return null;
    const value = record.key.trim();
    if (value.length === 0) return null;
    if (accept && !accept(value)) return null;
    return value;
  } catch {
    return null;
  }
}

const envKey = (
  env: NodeJS.ProcessEnv,
  name: string,
  accept?: (value: string) => boolean,
): string | null => {
  const raw = env[name];
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0) return null;
  if (accept && !accept(value)) return null;
  return value;
};

/** Anthropic Admin keys have a distinct prefix from ordinary API keys. */
export const isAnthropicAdminKey = (value: string): boolean => value.startsWith('sk-ant-admin');
/** OpenAI Admin keys have a distinct prefix from ordinary API keys. */
export const isOpenAiAdminKey = (value: string): boolean => value.startsWith('sk-admin');

/**
 * Vercel AI Gateway keys already on the machine, in preference order.
 *
 * Otari's credential file comes first because that is the file Otari itself
 * reads as its upstream credential; Pi's auth file is the second source. These
 * are offered as fallbacks only: the stored plugin secret still answers first,
 * and a discovered key never replaces one that works.
 */
export function readVercelGatewayKeys(home: string): string[] {
  return uniqueKeys([
    readEnvFileValue(join(home, '.config', 'vercel', 'ai-gateway.env'), 'VERCEL_TOKEN_PASS_API_KEY'),
    readPiAuthKey(home, 'vercel-ai-gateway'),
  ]);
}

/**
 * Reads the key OpenCode stored for itself, for use as a *fallback* only.
 *
 * `~/.config/opencode/.env` is the file Otari mounts as its upstream
 * credential; `~/.local/share/opencode/auth.json` is OpenCode's own sign-in.
 * Neither replaces a configured key, and every failure yields no candidate.
 */
export function readOpencodeAuthKeys(home: string): string[] {
  try {
    const path = join(home, '.local', 'share', 'opencode', 'auth.json');
    if (!existsSync(path)) return [];
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const keys: string[] = [];
    for (const [id, entry] of Object.entries(parsed)) {
      if (!id.startsWith('opencode')) continue;
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as { type?: unknown; key?: unknown };
      // Only api-type entries carry a key; oauth entries hold an access token
      // that the usage endpoint does not accept.
      if (record.type === 'oauth') continue;
      const value = record.key;
      if (typeof value === 'string' && value.trim().length > 0) keys.push(value.trim());
    }
    return keys;
  } catch {
    return [];
  }
}

export function readOpencodeKeys(home: string): string[] {
  return uniqueKeys([
    readEnvFileValue(join(home, '.config', 'opencode', '.env'), 'OPENCODE_GO_API_KEY'),
    ...readOpencodeAuthKeys(home),
  ]);
}

export function readOpenrouterKeys(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return uniqueKeys([
    envKey(env, 'OPENROUTER_API_KEY'),
    readPiAuthKey(home, 'openrouter'),
  ]);
}

export function readDeepseekKeys(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return uniqueKeys([
    envKey(env, 'DEEPSEEK_API_KEY'),
    readPiAuthKey(home, 'deepseek'),
  ]);
}

export function readMoonshotKeys(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return uniqueKeys([
    envKey(env, 'MOONSHOT_API_KEY'),
    readPiAuthKey(home, 'moonshot'),
  ]);
}

export function readFireworksKeys(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return uniqueKeys([
    envKey(env, 'FIREWORKS_API_KEY'),
    readPiAuthKey(home, 'fireworks'),
  ]);
}

export function readAnthropicKeys(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return uniqueKeys([
    envKey(env, 'ANTHROPIC_ADMIN_KEY'),
    envKey(env, 'ANTHROPIC_API_KEY', isAnthropicAdminKey),
    readPiAuthKey(home, 'anthropic', isAnthropicAdminKey),
  ]);
}

export function readOpenaiKeys(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return uniqueKeys([
    envKey(env, 'OPENAI_ADMIN_KEY'),
    envKey(env, 'OPENAI_API_KEY', isOpenAiAdminKey),
    readPiAuthKey(home, 'openai', isOpenAiAdminKey),
  ]);
}

const CREDENTIAL_LABELS = {
  gatewayApiKey: 'Vercel AI Gateway API key',
  opencodeApiKey: 'OpenCode API key',
  openrouterApiKey: 'OpenRouter API key',
  deepseekApiKey: 'DeepSeek API key',
  moonshotApiKey: 'Moonshot AI API key',
  fireworksApiKey: 'Fireworks API key',
  anthropicAdminKey: 'Anthropic Admin API key',
  openaiAdminKey: 'OpenAI Admin API key',
} as const;

type CredentialName = keyof typeof CREDENTIAL_LABELS;

/**
 * Asks BB's own Codex provider for the plan's usage.
 *
 * The plugin does not talk to OpenAI itself. `provider-codex` already holds the
 * sign-in and already reads the plan's quota, so asking it is both the shortest
 * path and the one that keeps the credential out of this plugin entirely. It is
 * resolved here because the SDK is server-only, and handed to the collector as
 * data so the collector stays pure enough to test with a fixture.
 *
 * `null` means no provider answered for that id — the provider is not enabled,
 * or not signed in. The slot reports that as unavailable rather than as zero,
 * because a plan with an unknown balance is not a plan with an empty one.
 */
async function codexUsage(bb: BbPluginApi): Promise<ProviderUsage | null> {
  try {
    const usage = await bb.sdk.system.usageLimits({ providerId: CODEX_PROVIDER });
    const entry = (usage as Record<string, ProviderUsage>)[CODEX_PROVIDER];
    return entry ?? null;
  } catch {
    // A provider that throws is a provider that could not answer. The row says
    // so; it does not fall back to a number this plugin made up.
    return null;
  }
}

/**
 * What BB knows about the Codex provider's setup, for explaining a blank slot.
 *
 * The quota call and the setup call fail in ways that look identical from the
 * slot — no percentage either way — but "install the CLI" and "your sign-in
 * expired" are different instructions. This is asked only when the quota did
 * not answer, so a working provider costs one request, not two.
 *
 * Both the install and the sign-in happen on BB's Providers page. This plugin
 * deliberately does not shell out to `npm i -g @openai/codex` or drive a login:
 * BB owns provider setup, and a widget should not be managing global packages
 * behind it.
 */
async function codexProviderState(bb: BbPluginApi): Promise<ProviderState | null> {
  try {
    const states = await bb.sdk.system.providerStates();
    const found = (states as { providers?: ProviderStateEntry[] }).providers
      ?.find(provider => provider.providerId === CODEX_PROVIDER);
    if (!found) return null;
    return {
      status: found.status,
      accountEmail: found.accountEmail,
      planLabel: found.planLabel,
      installedVersion: found.installedVersion,
      minimumSupportedVersion: found.minimumSupportedVersion,
      statusMessage: found.statusMessage,
      canInstall: found.canInstall,
      loginCommand: found.loginCommand,
    };
  } catch {
    // No answer about the setup is still no answer; the row falls back to the
    // generic hint rather than inventing a state.
    return null;
  }
}

export default function plugin(bb: BbPluginApi) {
  // Only credentials stay declarative. The host keeps them in its own 0600
  // secret files, never returns them to the app, and `bb plugin config` keeps
  // working for them. The slot fields need none of that, and the flat form the
  // host renders for every descriptor is what made the page unreadable.
  const credentialsHandle = bb.settings.define({
    gatewayApiKey: {
      type: 'string',
      label: 'Vercel AI Gateway API key',
      secret: true,
      description: 'Optional. The `vck_...` key bb already calls the AI Gateway with, read only for the credit balance and daily spend. When empty, the plugin finds a key in Otari\'s credential file or Pi\'s auth file on this machine.',
    },
    opencodeApiKey: {
      type: 'string',
      label: 'OpenCode API key',
      secret: true,
      description: 'Optional. The `oc_s_...` key bb already calls OpenCode with. Sent as a Bearer token to the usage endpoint. When empty, the plugin finds a key in ~/.config/opencode/.env or OpenCode\'s auth.json.',
    },
    openrouterApiKey: {
      type: 'string',
      label: 'OpenRouter API key',
      secret: true,
      description: 'Optional. OpenRouter API key used to read the credit pool or a key spending limit. When empty, the plugin checks OPENROUTER_API_KEY and Pi auth.json.',
    },
    deepseekApiKey: {
      type: 'string',
      label: 'DeepSeek API key',
      secret: true,
      description: 'Optional. DeepSeek API key used to read the USD account balance. When empty, the plugin checks DEEPSEEK_API_KEY and Pi auth.json.',
    },
    moonshotApiKey: {
      type: 'string',
      label: 'Moonshot AI API key',
      secret: true,
      description: 'Optional. Moonshot AI API key used to read the USD account balance. When empty, the plugin checks MOONSHOT_API_KEY and Pi auth.json.',
    },
    fireworksApiKey: {
      type: 'string',
      label: 'Fireworks API key',
      secret: true,
      description: 'Optional. Fireworks API key for the reverse-engineered gRPC balance endpoint (not a documented public API). When empty, the plugin checks FIREWORKS_API_KEY and Pi auth.json.',
    },
    anthropicAdminKey: {
      type: 'string',
      label: 'Anthropic Admin API key',
      secret: true,
      description: 'Optional. Anthropic Admin API key (`sk-ant-admin...`) for the organization cost report. A regular Anthropic API key cannot read it. When empty, the plugin checks ANTHROPIC_ADMIN_KEY, an admin-prefixed ANTHROPIC_API_KEY, and Pi auth.json.',
    },
    openaiAdminKey: {
      type: 'string',
      label: 'OpenAI Admin API key',
      secret: true,
      description: 'Optional. OpenAI Admin API key (`sk-admin-...`) for the organization costs report. A regular OpenAI API key cannot read it. When empty, the plugin checks OPENAI_ADMIN_KEY, an admin-prefixed OPENAI_API_KEY, and Pi auth.json.',
    },
    // The sidebar widget's shape, kept declarative because it is one scalar the
    // host already re-reads live into `useSettings()`: the strip re-renders the
    // moment this changes, with no extra RPC or refresh.
    stripStyle: {
      type: 'select',
      label: 'Sidebar widget style',
      description: 'Rings draw a small dial beside each subscription. Segmented bar draws a wide row of ticks between the name and the percentage, like an uptime bar.',
      options: ['rings', 'segmented'],
      experimental_optionLabels: { rings: 'Rings', segmented: 'Segmented bar' },
      default: 'rings',
    },
  });
  // Credentials are read through the descriptor handle; slot values come from
  // the plugin's own store so the settings page can lay them out per slot.
  const slots = createSlotStore({
    kv: bb.storage.kv,
    // An upgrade from the descriptor-based build leaves its choices in the
    // host's table. `experimental_dataDir` exists for reading bb-managed files a
    // plugin is migrating away from, which is exactly this and nothing else.
    legacy: {
      hostDbPath: bb.server.experimental_dataDir + '/bb.db',
      pluginId: bb.pluginId,
      open: openHostDatabase,
    },
  });

  // OpenCode publishes only a live percentage, so its trend has to be sampled.
  // The store lives in the plugin database rather than in memory because a
  // reload is routine and an in-memory series would restart from one point.
  const samples = createSampleStore(bb.storage.database() as never);
  const collector = createCollector({ samples });
  bb.onDispose(() => collector.dispose());
  const liveRate = createLiveRateTracker(createBbLiveRateSource(bb));
  const otariRoutes = createOtariRouteStore();

  // The Antigravity CLI takes about two seconds and rewrites its own state per
  // run, so its answer is shared across every slot and reused for a minute.
  const antigravity = createAntigravityMonitor();

  /**
   * What each kind needs before its row can show a number.
   *
   * Answered from things this side can see — BB's provider registry, a CLI's own
   * report, and whether a stored secret is set at all — so the settings page can
   * say "this is not installed" beside the card about to track it, rather than
   * leaving the reader to discover it from a row that says "Not configured".
   */
  async function prerequisites(
    credentials: Record<CredentialName, { label: string; isSet: boolean }>,
  ): Promise<Record<string, Prerequisite[]>> {
    // Asked for every kind the catalogue can offer, not only the ones a slot
    // tracks: the picker has to be able to say what Antigravity would need the
    // moment someone selects it, which is before any slot stores that kind.
    //
    // Both answers are cached by their source — the provider registry by BB, the
    // CLI report for a minute — so opening the page twice does not spawn twice.
    const offers = (source: Source) => CATALOG.some(kind => KIND_META[kind].source === source);
    const [codexState, antigravityUsage] = await Promise.all([
      offers('codex-usage') ? codexProviderState(bb) : Promise.resolve(null),
      offers('antigravity-usage') ? antigravity.read(false) : Promise.resolve(null),
    ]);

    const codexLogin = codexState?.loginCommand ?? 'codex';
    // `null` means BB listed no provider for the id, which is what happens both
    // when the provider is disabled and when its CLI is absent. That does not say
    // which step is missing, so both are listed — the same honesty `setupHint`
    // uses for the same state, and the alternative is telling someone to install
    // a CLI they may already have.
    const codexKnown: Prerequisite[] = codexState === null
      ? [
        {
          kind: 'cli',
          label: 'ChatGPT / Codex provider',
          isSet: false,
          detail: 'Enable BB\'s Codex provider on its Providers page, then install the CLI from '
            + 'https://developers.openai.com/codex/cli.',
        },
        {
          kind: 'sign-in',
          label: 'Codex sign-in',
          isSet: false,
          detail: `Run \`${codexLogin}\` in a terminal to sign in, then reload this plugin.`,
        },
      ]
      : [
        {
          kind: 'cli',
          label: 'Codex CLI',
          isSet: codexState.status !== 'not_installed',
          detail: 'Install it from https://developers.openai.com/codex/cli.',
        },
        {
          kind: 'sign-in',
          label: 'Codex sign-in',
          isSet: codexState.status === 'ready' || codexState.status === 'unknown',
          detail: `Run \`${codexLogin}\` in a terminal, then reload this plugin.`,
        },
      ];

    const antigravityEntries: Prerequisite[] = antigravityUsage === null
      ? []
      : [
        {
          kind: 'cli',
          label: 'Antigravity CLI (agy)',
          isSet: antigravityUsage.status !== 'not_installed',
          detail: 'Install it from https://antigravity.google.',
        },
        {
          kind: 'sign-in',
          label: 'Antigravity sign-in',
          isSet: antigravityUsage.status === 'ok',
          detail: 'Run `agy` in a terminal to sign in, then refresh.',
        },
      ];

    const credential = (
      key: CredentialName,
      label: string,
      detail: string,
    ): Prerequisite => ({
      kind: 'credential',
      label,
      isSet: credentials[key].isSet,
      detail,
    });
    return {
      'vercel-token-pass': [credential(
        'gatewayApiKey',
        'Vercel AI Gateway API key',
        'Works with no key when Otari, Pi or the machine environment already holds a Vercel AI '
          + 'Gateway key. Otherwise paste the `vck_...` key in the key field above the slots.',
      )],
      'opencode-go': [credential(
        'opencodeApiKey',
        'OpenCode API key',
        // A machine signed in to OpenCode or holding its .env needs no key
        // pasted here; both are discovered at read time.
        'Works with no key when ~/.config/opencode/.env or OpenCode\'s auth.json supplies one. '
          + 'Otherwise paste the `oc_s_...` key in the key field above the slots.',
      )],
      openrouter: [credential(
        'openrouterApiKey',
        'OpenRouter API key',
        'Needs an OpenRouter API key. A management key can read /credits; an ordinary key needs '
          + 'a spending limit for /key to produce a percentage. Discovered from OPENROUTER_API_KEY or Pi auth.',
      )],
      deepseek: [credential(
        'deepseekApiKey',
        'DeepSeek API key',
        'Needs a DeepSeek API key. Reads the USD balance; a balance reported only in CNY is '
          + 'reported as unavailable. Discovered from DEEPSEEK_API_KEY or Pi auth.',
      )],
      moonshot: [credential(
        'moonshotApiKey',
        'Moonshot AI API key',
        'Needs a Moonshot AI API key for the USD balance endpoint. Discovered from '
          + 'MOONSHOT_API_KEY or Pi auth.',
      )],
      fireworks: [credential(
        'fireworksApiKey',
        'Fireworks API key',
        'Needs a Fireworks API key for the reverse-engineered gRPC balance endpoint — not a '
          + 'documented public API, so it may change. Discovered from FIREWORKS_API_KEY or Pi auth.',
      )],
      anthropic: [credential(
        'anthropicAdminKey',
        'Anthropic Admin API key',
        'Needs an Anthropic Admin API key (`sk-ant-admin...`); a regular Anthropic API key cannot '
          + 'read the organization cost report. Discovered from ANTHROPIC_ADMIN_KEY, an admin-prefixed '
          + 'ANTHROPIC_API_KEY, or Pi auth.',
      )],
      openai: [credential(
        'openaiAdminKey',
        'OpenAI Admin API key',
        'Needs an OpenAI Admin API key (`sk-admin-...`); a regular OpenAI API key cannot read '
          + 'the organization costs report. Discovered from OPENAI_ADMIN_KEY, an admin-prefixed '
          + 'OPENAI_API_KEY, or Pi auth.',
      )],
      codex: codexKnown,
      antigravity: antigravityEntries,
    };
  }

  async function snapshot(refresh: boolean) {
    const credentials = await credentialsHandle.get() as Record<string, unknown>;
    const asKey = (name: string) =>
      typeof credentials[name] === 'string' ? credentials[name] as string : '';
    const current = readSlots(await slots.read());
    // Both answers are asked for in parallel: they are independent processes and
    // requests, and doing them in sequence made the panel wait for one before
    // starting the other. Neither is asked for unless a slot wants it — an
    // install that tracks neither Codex nor Antigravity should spawn nothing.
    const [codex, antigravityUsage] = await Promise.all([
      current.some(slot => slot.source === 'codex-usage') ? codexUsage(bb) : Promise.resolve(null),
      current.some(slot => slot.source === 'antigravity-usage')
        ? antigravity.read(refresh)
        : Promise.resolve(null),
    ]);
    const home = homedir();
    return collector.measure(
      current,
      {
        gateway: asKey('gatewayApiKey'),
        opencode: asKey('opencodeApiKey'),
        // Read fresh on every snapshot: signing in or changing a credential file
        // is a terminal action, so the plugin must not cache a stale verdict.
        opencodeFallbacks: readOpencodeKeys(home),
        gatewayFallbacks: readVercelGatewayKeys(home),
        openrouter: asKey('openrouterApiKey'),
        openrouterFallbacks: readOpenrouterKeys(home),
        deepseek: asKey('deepseekApiKey'),
        deepseekFallbacks: readDeepseekKeys(home),
        moonshot: asKey('moonshotApiKey'),
        moonshotFallbacks: readMoonshotKeys(home),
        fireworks: asKey('fireworksApiKey'),
        fireworksFallbacks: readFireworksKeys(home),
        anthropic: asKey('anthropicAdminKey'),
        anthropicFallbacks: readAnthropicKeys(home),
        openai: asKey('openaiAdminKey'),
        openaiFallbacks: readOpenaiKeys(home),
        codex,
        // Asked only when the quota did not answer: a working provider needs no
        // explanation, and the setup call is a second round trip.
        codexState: codex === null || codex.status !== 'ok'
          ? await codexProviderState(bb)
          : null,
        antigravity: antigravityUsage,
      },
      refresh,
    );
  }

  // One sample a day is the whole resolution the chart can use, but a daily
  // cron at a fixed hour can miss a day entirely if the machine is asleep, and
  // the missed day is the one that would have shown a spike. Hourly sampling
  // costs one request and the store keeps the first reading of each day.
  bb.background.schedule('opencode-sample', '17 * * * *', async () => {
    await snapshot(false);
  });

  bb.rpc.register(rpcContract, {
    getLiveRate: async () => {
      const [snapshot, shares] = await Promise.all([
        liveRate.refresh(),
        otariRoutes.shares(),
      ]);
      return {
        ...snapshot,
        providers: attributeToProviders(snapshot, shares),
      };
    },
    getSnapshot: async ({ refresh }) => snapshot(refresh),
    getSlotSettings: async () => {
      const values = await slots.read();
      const byIndex = new Map<number, ReturnType<typeof slotFieldSpecs>>();
      for (const field of slotFieldSpecs(values)) {
        const match = /^slot(\d+)/.exec(field.key);
        const index = match ? Number(match[1]) - 1 : 0;
        const list = byIndex.get(index) ?? [];
        list.push(field);
        byIndex.set(index, list);
      }
      // Read here because only the server can: the host never returns a secret
      // to the app, so "is it set?" has to be answered on this side. A length
      // check is the whole of what this does with each value — nothing from
      // here can reach the response except the boolean beside it.
      const stored = await credentialsHandle.get() as Record<string, unknown>;
      const isSet = (name: string) =>
        typeof stored[name] === 'string' && (stored[name] as string).trim().length > 0;
      // A stored secret is the first choice, but a key discovered on the machine
      // means the row can read without one, so the settings page must not claim
      // a key is still needed.
      const home = homedir();
      const status = (key: CredentialName, configured: string, discovered: string[]): {
        label: string; isSet: boolean;
      } => ({
        label: CREDENTIAL_LABELS[key],
        isSet: isSet(configured) || discovered.length > 0,
      });
      const credentials: Record<CredentialName, { label: string; isSet: boolean }> = {
        gatewayApiKey: status(
          'gatewayApiKey', 'gatewayApiKey', readVercelGatewayKeys(home),
        ),
        opencodeApiKey: status(
          'opencodeApiKey', 'opencodeApiKey', readOpencodeKeys(home),
        ),
        openrouterApiKey: status(
          'openrouterApiKey', 'openrouterApiKey', readOpenrouterKeys(home),
        ),
        deepseekApiKey: status(
          'deepseekApiKey', 'deepseekApiKey', readDeepseekKeys(home),
        ),
        moonshotApiKey: status(
          'moonshotApiKey', 'moonshotApiKey', readMoonshotKeys(home),
        ),
        fireworksApiKey: status(
          'fireworksApiKey', 'fireworksApiKey', readFireworksKeys(home),
        ),
        anthropicAdminKey: status(
          'anthropicAdminKey', 'anthropicAdminKey', readAnthropicKeys(home),
        ),
        openaiAdminKey: status(
          'openaiAdminKey', 'openaiAdminKey', readOpenaiKeys(home),
        ),
      };
      return {
        slots: Array.from({ length: SLOT_COUNT }, (_, index) => ({
          index,
          fields: byIndex.get(index) ?? [],
        })),
        credentials,
        prerequisites: await prerequisites(credentials),
      };
    },
    saveSlotSettings: async ({ values }) => {
      try {
        await slots.write(values as SlotValues);
        // A fresh figure or a changed subscription must be measured again: the
        // collector caches per credential, and the old answer belongs to the
        // settings that produced it. The Antigravity answer is cached for the
        // same minute and is forgotten too, because a slot may have just been
        // switched onto it and would otherwise wait out that cache.
        collector.invalidate();
        antigravity.invalidate();
        return { ok: true, error: null };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
