import { z } from 'zod';
import {
  KIND_META, LEGACY_LOCKED_KIND, NO_KIND, SLOT_COUNT, isChosenKind, isKind,
} from './config.js';

/**
 * Slot configuration, stored by the plugin instead of the host's settings
 * schema.
 *
 * The host renders every setting descriptor as one flat list of fields with no
 * grouping or disclosure — `PluginSettingDescriptor` is a closed union of
 * scalar types, and the settings page maps over it directly. Five slots × four
 * fields therefore presents as twenty undifferentiated rows. Owning the values
 * is what lets the settings page show one collapsible card per slot.
 *
 * Keys keep the `slotN…` shape the descriptors used, so `readSlot`/`readSlots`
 * are unchanged: this store supplies the same record the host used to.
 */
export type SlotValues = Record<string, string | number | boolean | null>;

interface KvLike {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

const STORE_KEY = 'slotValues';
/** The host's own table, read once to carry an upgrade's choices across. */
const LEGACY_TABLE = 'plugin_settings';

const allowance = z.number().finite().positive();
const renewalDay = z.number().int().min(1).max(31);
const label = z.string();

/**
 * The kinds a write may name: the catalogue's, plus the off state.
 *
 * Strict on the way in, because a patch comes from the plugin's own picker and
 * anything else is a bug worth reporting under the field.
 */
const kind = z.string().refine(value => value === NO_KIND || isChosenKind(value), {
  message: 'unknown subscription',
});

/**
 * The kinds already in storage, which is a wider set than a write may name.
 *
 * A slot may still hold the name of a plan a previous build offered — `claude`,
 * `cursor`, `manual` — and this layer must keep it rather than discard it. A
 * read that dropped the value would replace it with the default and the slot
 * would silently become untracked *in storage*, so an older build could no
 * longer recover the choice, and nothing would distinguish "never set up" from
 * "set up for a plan this build cannot read". `readSlot` is where the value is
 * judged: it treats it as untracked and reports `enabled: false`.
 */
const storedKind = z.string();

/** One slot's editable fields, keyed as the descriptors were. */
function slotSchemas(kindSchema: z.ZodTypeAny): Record<string, z.ZodTypeAny> {
  const fields: Record<string, z.ZodTypeAny> = {};
  for (let index = 0; index < SLOT_COUNT; index++) {
    const n = index + 1;
    fields[`slot${n}Allowance`] = allowance;
    fields[`slot${n}RenewalDay`] = renewalDay;
    fields[`slot${n}Label`] = label;
    fields[`slot${n}Kind`] = kindSchema;
    // Kept so an install from the fixed-slot build keeps its on/off choice, and
    // so `readSlot`'s explicit "this row is ignored" stays true rather than
    // becoming an unknown-key failure the settings page would show as an error.
    fields[`slot${n}Enabled`] = z.boolean();
  }
  return fields;
}

/** What a patch may write. */
const FIELDS = slotSchemas(kind);
/**
 * What a stored value may be.
 *
 * The same field names and every rule but the kind, which is deliberately the
 * looser one: see `storedKind`.
 */
const STORED_FIELDS = slotSchemas(storedKind);

/**
 * Validate a patch and return only the fields it names.
 *
 * Throws with the offending key so the settings page can put the message under
 * the right input instead of failing the whole save.
 */
export function validatePatch(patch: SlotValues): SlotValues {
  const clean: SlotValues = {};
  for (const [key, value] of Object.entries(patch)) {
    const schema = FIELDS[key];
    if (!schema) throw new Error(`unknown setting "${key}"`);
    if (value === null) {
      clean[key] = null;
      continue;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new Error(`${key}: ${parsed.error.issues[0]?.message ?? 'invalid value'}`);
    }
    clean[key] = parsed.data as string | number | boolean;
  }
  return clean;
}

/**
 * The only defaults this store holds: which subscription each slot tracks.
 *
 * Money and renewal days are deliberately absent. They belong to the kind, and
 * `readSlot` resolves them from `KIND_META` at read time. Baking a figure in
 * here would freeze it: a slot that later switches subscription would carry the
 * previous kind's allowance, and a Codex slot — which defaults to $20 — would
 * inherit a figure chosen for a different plan and read as part-spent on day
 * one.
 *
 * There is no `Enabled` default either, and no switch: a slot is tracking
 * exactly when it names a kind, so there is no second state to keep in step.
 */
export function slotDefaults(): SlotValues {
  const values: SlotValues = {};
  for (let index = 0; index < SLOT_COUNT; index++) {
    values[`slot${index + 1}Kind`] = NO_KIND;
  }
  return values;
}

/**
 * Values a previous build stored through the host's descriptor schema.
 *
 * Those rows live in the host's database rather than the plugin's, and they
 * survive independently of the descriptors that created them. They are read
 * once, read-only, so an upgrade keeps the slots the user had already chosen;
 * the table itself is never written to or cleaned up from here.
 *
 * Failure is not an error — a fresh install has no rows, and a host that moved
 * its database simply yields defaults.
 */
async function readLegacyValues(
  hostDbPath: string | null,
  pluginId: string,
  open: (path: string, options: { readonly: boolean }) => {
    prepare(sql: string): { all(...args: unknown[]): unknown[] };
    close(): void;
  },
): Promise<SlotValues> {
  if (hostDbPath === null) return {};
  let db: ReturnType<typeof open> | null = null;
  try {
    db = open(hostDbPath, { readonly: true });
    const rows = db
      .prepare(`SELECT key, value FROM ${LEGACY_TABLE} WHERE plugin_id = ?`)
      .all(pluginId) as { key: string; value: string }[];
    const values: SlotValues = {};
    for (const row of rows) {
      if (!Object.hasOwn(FIELDS, row.key)) continue;
      try {
        values[row.key] = JSON.parse(row.value) as string | number | boolean | null;
      } catch {
        // A row the old build wrote as plain text rather than JSON: take it
        // verbatim and let validation decide whether it is usable.
        values[row.key] = row.value;
      }
    }
    return validateOrDiscard(values);
  } catch {
    return {};
  } finally {
    try { db?.close(); } catch { /* nothing to recover */ }
  }
}

/**
 * Writes down the kind an earlier build kept implicitly.
 *
 * Before slots were free, slots 1 and 2 had no kind stored: the build knew
 * their subscription from their position alone. An upgrade therefore holds the
 * figure someone typed for Vercel Token Pass with nothing saying it belongs to
 * Vercel Token Pass, and reading that absence as "untracked" would silently
 * stop measuring a subscription they had configured.
 *
 * The kind is inferred only where the slot carries evidence of having been set
 * up — some stored value of its own — and never where it was explicitly turned
 * off. A slot that was on by default with nothing entered leaves no evidence,
 * and inventing a kind for it would track a subscription nobody chose, which is
 * the failure this whole change exists to remove.
 */
function adoptLegacyKinds(values: SlotValues): SlotValues {
  let changed = false;
  const next = { ...values };
  for (const [key, kind] of Object.entries(LEGACY_LOCKED_KIND)) {
    const n = Number(key) + 1;
    if (next[`slot${n}Kind`] !== undefined) continue;
    if (next[`slot${n}Enabled`] === false) continue;
    const configured = ['Allowance', 'RenewalDay', 'Label', 'Enabled']
      .some(name => next[`slot${n}${name}`] !== undefined);
    if (!configured) continue;
    next[`slot${n}Kind`] = kind;
    changed = true;
  }
  return changed ? next : values;
}

/**
 * Keep whichever stored values still satisfy today's rules.
 *
 * Read through `STORED_FIELDS`, not `FIELDS`: a retired kind is kept so that
 * `readSlot` can report it as untracked with the value still on disk.
 */
function validateOrDiscard(values: SlotValues): SlotValues {
  const kept: SlotValues = {};
  for (const [key, value] of Object.entries(values)) {
    const schema = STORED_FIELDS[key];
    if (!schema || value === null) continue;
    const parsed = schema.safeParse(value);
    if (parsed.success) kept[key] = parsed.data as string | number | boolean;
  }
  return kept;
}

/**
 * Which keys this store may persist.
 *
 * Defaults are resolved by `readSlot` from the kind, so the only values worth
 * storing are ones the user actually entered.
 */
const STORED_KEYS = new Set(Object.keys(FIELDS));

function storedOnly(values: SlotValues): SlotValues {
  const kept: SlotValues = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined) continue;
    if (STORED_KEYS.has(key)) kept[key] = value;
  }
  return kept;
}

export interface SlotStore {
  /** Current values, defaults included, shaped for `readSlots`. */
  read(): Promise<SlotValues>;
  /** Merge a validated patch and return the merged values. */
  write(patch: SlotValues): Promise<SlotValues>;
  /** Forget every stored value; the slot list returns to its defaults. */
  reset(): Promise<SlotValues>;
}

export function createSlotStore(args: {
  kv: KvLike;
  legacy?: { hostDbPath: string | null; pluginId: string; open: Parameters<typeof readLegacyValues>[2] };
}): SlotStore {
  const defaults = slotDefaults();
  let cache: SlotValues | null = null;

  async function load(): Promise<SlotValues> {
    if (cache) return cache;
    const stored = await args.kv.get<SlotValues>(STORE_KEY);
    // Defaults are merged in at read time, never persisted, so a value here is
    // always one the user or an earlier build actually chose.
    const validated = stored ? validateOrDiscard(stored) : {};
    const chosen = adoptLegacyKinds(validated);
    if (stored) {
      cache = { ...defaults, ...chosen };
      // Persist an adopted kind so the inference happens once, not on every
      // load: from here on the slot's subscription is a value the user can see
      // and change, not something derived from its position.
      if (chosen !== validated) await args.kv.set(STORE_KEY, storedOnly(chosen));
      return cache;
    }
    // Nothing in our own store: this is either a first run or an upgrade from
    // the descriptor-based build. Inherit the old rows so the user does not
    // have to re-pick what they had already chosen, then persist them so the
    // host table is consulted exactly once.
    const inherited = adoptLegacyKinds(args.legacy
      ? await readLegacyValues(args.legacy.hostDbPath, args.legacy.pluginId, args.legacy.open)
      : {});
    cache = { ...defaults, ...inherited };
    if (Object.keys(inherited).length > 0) await args.kv.set(STORE_KEY, storedOnly(inherited));
    return cache;
  }

  return {
    async read() {
      return { ...await load() };
    },
    async write(patch) {
      const clean = validatePatch(patch);
      // A null means "back to the default", so it is removed rather than
      // stored as null — leaving it in would shadow the kind's own figure.
      const previous = storedOnly(await args.kv.get<SlotValues>(STORE_KEY) ?? {});
      for (const [key, value] of Object.entries(clean)) {
        if (value === null) delete previous[key];
        else previous[key] = value;
      }
      cache = { ...defaults, ...previous };
      await args.kv.set(STORE_KEY, previous);
      return { ...cache };
    },
    async reset() {
      cache = { ...defaults };
      await args.kv.set(STORE_KEY, {});
      return { ...cache };
    },
  };
}

/** Every kind's display metadata, for the settings page's picker. */
export function kindChoices(): { value: string; label: string }[] {
  return [
    { value: NO_KIND, label: 'Not tracked' },
    ...Object.keys(KIND_META).filter(isKind).map(kind => ({
      value: kind,
      label: KIND_META[kind].label,
    })),
  ];
}
