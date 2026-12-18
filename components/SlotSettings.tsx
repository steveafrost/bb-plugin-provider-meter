import { useCallback, useEffect, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { Prerequisite, rpcContract } from '../server.js';
import { KIND_META, isChosenKind, type SubscriptionKind } from '../config.js';

type SectionData = Awaited<ReturnType<typeof fetchSection>>;
type SlotSpec = SectionData['slots'][number];
type FieldSpec = SlotSpec['fields'][number];
type Credentials = SectionData['credentials'];
/** A stored value, a draft value, or the field's own default, in one shape. */
type Draft = Record<string, string | number | boolean | null>;

async function fetchSection(rpc: ReturnType<typeof useRpc<typeof rpcContract>>) {
  return rpc.call('getSlotSettings', {});
}

/** Which credential a source reads with, or null when it needs none of ours. */
type CredentialKey = keyof Credentials;

/**
 * What each source reads with.
 *
 * `codex-usage` is absent on purpose rather than mapped to null: Codex reads BB's
 * own provider sign-in, which this plugin never sees. The first-run steps used to
 * present both keys as though every install needed them, which sent people to
 * fetch a key for a subscription they were not tracking.
 */
const SOURCE_CREDENTIAL: Partial<Record<string, CredentialKey>> = {
  'vercel-gateway': 'gatewayApiKey',
  'opencode-usage': 'opencodeApiKey',
  'openrouter-credits': 'openrouterApiKey',
  'deepseek-balance': 'deepseekApiKey',
  'moonshot-balance': 'moonshotApiKey',
  'fireworks-balance': 'fireworksApiKey',
  'anthropic-cost': 'anthropicAdminKey',
  'openai-cost': 'openaiAdminKey',
};

/**
 * The line under a slot's name: what has to be true before it can show a number.
 *
 * Written per source rather than per kind, because the source is what does the
 * reading. Each line answers the same three questions in the same order — where
 * the figure comes from, whether a credential is needed, and what is left to
 * type — so two slots with different sources can be compared by reading their
 * second sentence.
 *
 * Every line ends the same way, because it is now true of every kind: nothing
 * in this card has to be filled in before the row reports a number. The previous
 * default branch said the opposite — "nothing can read this plan, so enter the
 * spend yourself each period" — and the plans it described are no longer in the
 * catalogue.
 */
function slotNeeds(source: string): string {
  switch (source) {
    case 'vercel-gateway':
      return 'Reads your AI Gateway balance. Needs the AI Gateway key above.';
    // The one convenience worth naming: a machine already signed in to OpenCode
    // works with no key pasted at all, because the server falls back to the
    // credential in OpenCode's own auth file.
    case 'opencode-usage':
      return 'Reads OpenCode’s usage percentage. Works with no key if OpenCode is signed in on this machine.';
    case 'codex-usage':
      return 'Reads your plan’s quota through BB’s Codex provider. Nothing to enter — sign in on BB’s Providers page.';
    case 'antigravity-usage':
      return 'Reads the quota the Antigravity CLI reports for your Google plan. Nothing to enter — the CLI’s own sign-in is all it needs.';
    case 'openrouter-credits':
      return 'Reads your OpenRouter credit pool, or a key spending limit. Needs an OpenRouter API key (a management key for /credits).';
    case 'deepseek-balance':
      return 'Reads your DeepSeek USD balance. Needs a DeepSeek API key; a CNY-only balance is reported as unavailable.';
    case 'moonshot-balance':
      return 'Reads your Moonshot AI USD balance. Needs a Moonshot AI API key.';
    case 'fireworks-balance':
      return 'Reads your Fireworks credit balance through the reverse-engineered gRPC gateway (not a documented public API). Needs a Fireworks API key.';
    case 'anthropic-cost':
      return 'Reads daily USD spend from the Anthropic cost report. Needs an Anthropic Admin API key — a regular API key cannot read it.';
    case 'openai-cost':
      return 'Reads daily USD spend from the OpenAI costs report. Needs an OpenAI Admin API key — a regular API key cannot read it.';
    default:
      // Unreachable while every catalogue kind is read live, and written as a
      // neutral statement rather than an instruction so that a future source
      // added without its own sentence cannot tell the reader to type a figure
      // the collector would ignore.
      return 'This subscription is read automatically. Nothing to enter here.';
  }
}

/**
 * Which fields apply to the kind showing in the picker right now.
 *
 * Read from the draft rather than from the stored value, so changing the picker
 * redraws the card immediately. The server sends the rule for every choice
 * (`conditions`), which is what lets an unsaved pick hide a field before the
 * save lands — otherwise a user switching a slot from a manual plan to Vercel
 * would still be looking at a spend box the collector ignores, which is exactly
 * the confusion the per-kind rules exist to end.
 */
function rulesFor(field: FieldSpec, kind: string): { applies: boolean; required: boolean } {
  return field.conditions[kind] ?? { applies: field.applies, required: field.required };
}

/** One editable field inside an expanded slot. */
function Field({
  field, value, onChange,
}: {
  field: FieldSpec;
  value: string | number | boolean | null | undefined;
  onChange: (key: string, next: string | number | boolean | null) => void;
}) {
  const id = `sp-${field.key}`;
  const common = 'mt-1 w-full rounded-md border border-[var(--border)] bg-transparent px-2 py-1 text-sm';
  return (
    <div>
      <label htmlFor={id} className="text-xs font-medium">
        {field.label}
        {/* Still driven by the server's rule rather than removed outright: the
            picker is the one field marked, because a tracked slot cannot exist
            without a subscription named. No figure is marked any more — every
            source in the catalogue reads its own numbers and falls back to a
            catalogue default — so this renders at most once per card. */}
        {field.required ? (
          <span className="ml-1 text-[11px] font-normal text-muted-foreground">(required)</span>
        ) : null}
      </label>
      {field.kind === 'boolean' ? (
        <label className="mt-1 flex items-center gap-2 text-sm">
          <input
            id={id}
            type="checkbox"
            checked={value === null || value === undefined ? true : value === true}
            onChange={event => onChange(field.key, event.target.checked)}
          />
          <span className="text-muted-foreground">Measure this subscription</span>
        </label>
      ) : field.kind === 'select' ? (
        <select
          id={id}
          className={common}
          value={typeof value === 'string' ? value : String(field.placeholder ?? '')}
          onChange={event => onChange(field.key, event.target.value)}
        >
          {(field.options ?? []).map(option => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          className={common}
          type={field.kind === 'number' ? 'number' : 'text'}
          // An empty box is the honest representation of "on the default"; the
          // placeholder shows what the default is without claiming it was chosen.
          value={value === null || value === undefined ? '' : String(value)}
          placeholder={field.placeholder === null ? '' : String(field.placeholder)}
          step={field.kind === 'number' ? 'any' : undefined}
          onChange={event => {
            const raw = event.target.value;
            if (raw.trim() === '') return onChange(field.key, null);
            if (field.kind === 'number') {
              const parsed = Number(raw);
              return onChange(field.key, Number.isFinite(parsed) ? parsed : raw);
            }
            return onChange(field.key, raw);
          }}
        />
      )}
      <p className="mt-1 text-xs text-muted-foreground">{field.description}</p>
    </div>
  );
}

/**
 * Which keys the tracked slots depend on, and whether each one is set.
 *
 * Read-only about the keys: the host owns their storage and this component is
 * told a boolean, never a value. It exists because the first-run failure is
 * silent otherwise — a slot reads "Not configured" and the reader has no way to
 * tell whether that means "no key pasted" or "key rejected", so the page names
 * the missing key it already knows about. `null` for the whole summary when no
 * tracked slot needs a key: an untracked install has nothing to be told.
 */
function CredentialsSummary({
  credentials, needed,
}: {
  credentials: Credentials | undefined;
  needed: { name: string; key: CredentialKey; isSet: boolean }[];
}) {
  // Absent, not empty: a reload can briefly pair this app bundle with a server
  // that predates the field, and the settings page must still render its slots
  // rather than throw over a summary that is only there to help.
  if (!credentials || needed.length === 0) return null;
  // Only the missing keys are listed. Naming a key that is already set beside one
  // that is not makes the reader compare two lines to find the one that matters,
  // and the whole reason this summary exists is that the failure is otherwise
  // indistinguishable from the outside.
  const missing = needed.filter(entry => !entry.isSet && credentials[entry.key] !== undefined);
  if (missing.length === 0) return null;
  return (
    <div className="rounded-lg border border-[var(--border)] px-3 py-2 text-xs">
      <p className="font-medium">
        {missing.length === 1 ? 'One key is still needed.' : `${missing.length} keys are still needed.`}
      </p>
      <ul className="mt-1 space-y-1 text-muted-foreground">
        {missing.map(entry => (
          <li key={entry.key}>
            <span className="text-foreground">{credentials[entry.key].label}</span>
            {' — '}
            not set · needed by {entry.name}
          </li>
        ))}
      </ul>
      <p className="mt-1 text-muted-foreground">
        Paste them in the key fields above this section. Those belong to BB’s settings form and
        save there; “Save slots” below does not cover them.
      </p>
    </div>
  );
}

/**
 * What this kind needs that is not in place yet, named inside its own card.
 *
 * The credentials summary above the cards only speaks for keys this plugin
 * stores. Codex and Antigravity need something else — a CLI installed and signed
 * in — and a row that reads "Not configured" is indistinguishable from a bug to
 * anyone who has not been told which of the two is missing. Absent when nothing
 * is outstanding, and absent entirely for a server that predates the field.
 */
function PrerequisiteList({ entries }: { entries: Prerequisite[] | undefined }) {
  const unmet = (entries ?? []).filter(entry => !entry.isSet);
  if (unmet.length === 0) return null;
  return (
    <div className="mb-2 rounded-md border border-[var(--border)] px-2 py-1.5 text-xs">
      <ul className="space-y-1">
        {unmet.map(entry => (
          <li key={`${entry.kind}:${entry.label}`}>
            <span className="font-medium">Not set: {entry.label}</span>
            {' — '}
            <span className="text-muted-foreground">{entry.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Per-slot settings, one collapsible card each.
 *
 * Collapsed by default: five slots × four fields is twenty inputs, and only the
 * slot someone is changing needs to be open. The summary line carries enough to
 * recognise the slot without expanding it — which is the whole point of
 * collapsing rather than hiding.
 */
export function SlotSettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<SectionData | null>(null);
  const [open, setOpen] = useState<Record<number, boolean>>({});
  const [draft, setDraft] = useState<Draft>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await fetchSection(rpc));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [rpc]);

  useEffect(() => { void load(); }, [load]);

  if (error !== null && data === null) {
    return <p className="text-sm text-muted-foreground">Could not read slot settings: {error}</p>;
  }
  if (data === null) return <p className="text-sm text-muted-foreground">Loading slots…</p>;

  const pending = Object.keys(draft).length > 0;
  const section = data;

  /** The kind a slot would have if the draft were saved now. */
  function effectiveKind(slot: SlotSpec): string {
    const picker = slot.fields.find(field => field.key.endsWith('Kind'));
    const stored = draft[picker?.key ?? ''];
    if (typeof stored === 'string') return stored;
    return typeof picker?.value === 'string'
      ? picker.value
      : String(picker?.placeholder ?? 'none');
  }

  /** Every credential a tracked slot needs, named once per key. */
  function neededCredentials(): { name: string; key: CredentialKey; isSet: boolean }[] {
    const byKey = new Map<CredentialKey, string>();
    for (const slot of section.slots) {
      const kind = effectiveKind(slot);
      if (!isChosenKind(kind)) continue;
      const key = SOURCE_CREDENTIAL[KIND_META[kind as SubscriptionKind].source];
      if (!key) continue;
      const picker = slot.fields.find(field => field.key.endsWith('Kind'));
      const named = draft[`slot${slot.index + 1}Label`]
        ?? slot.fields.find(field => field.key.endsWith('Label'))?.value;
      const choice = picker?.options?.find(option => option.value === kind);
      const name = typeof named === 'string' && named.trim()
        ? named.trim()
        : (choice?.label ?? `Slot ${slot.index + 1}`);
      // One line per key, listing the first slot that wants it: five slots on
      // Vercel do not need the same key named five times.
      if (!byKey.has(key)) byKey.set(key, name);
    }
    return Array.from(byKey, ([key, name]) => ({
      key,
      name,
      isSet: section.credentials?.[key]?.isSet === true,
    }));
  }

  async function save() {
    setSaving(true);
    try {
      const result = await rpc.call('saveSlotSettings', { values: draft });
      if (result.ok) {
        setDraft({});
        setError(null);
        await load();
      } else {
        setError(result.error ?? 'Could not save.');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        Two saves. The key fields above belong to BB’s settings form and save there; slot changes
        below save on “Save slots”. Nothing in a slot has to be filled in for its row to show a
        percentage — every subscription in the list is read automatically.
      </p>
      <CredentialsSummary credentials={section.credentials} needed={neededCredentials()} />
      {section.slots.map(slot => {
        // Every slot is picked the same way, so the summary line is the same
        // question for all five: which subscription, then what it was called.
        const picker = slot.fields.find(field => field.key.endsWith('Kind'));
        const kind = effectiveKind(slot);
        const selected = kind;
        const choice = picker?.options?.find(option => option.value === selected);
        // A named slot wins over the kind's own label: the point of renaming one
        // is to tell two of the same subscription apart in the collapsed list.
        const named = draft[`slot${slot.index + 1}Label`]
          ?? slot.fields.find(field => field.key.endsWith('Label'))?.value;
        const name = typeof named === 'string' && named.trim()
          ? named.trim()
          : (choice?.label ?? `Slot ${slot.index + 1}`);
        const isOpen = open[slot.index] === true;
        const source = isChosenKind(kind) ? KIND_META[kind as SubscriptionKind].source : null;
        // Which fields are drawn. A field that does not apply is not rendered at
        // all: showing it greyed out would still leave boxes in every card and
        // the reader counting them. The `required` flag is carried through from
        // the server rather than derived here, because the (required) marker and
        // its explanation have to come from one rule.
        const visible = slot.fields
          .filter(field => rulesFor(field, kind).applies)
          .map(field => ({ field, required: rulesFor(field, kind).required }));

        return (
          <div key={slot.index} className="rounded-lg border border-[var(--border)]">
            <button
              type="button"
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm"
              aria-expanded={isOpen}
              onClick={() => setOpen(current => ({ ...current, [slot.index]: !isOpen }))}
            >
              <span className="text-muted-foreground">{isOpen ? '▾' : '▸'}</span>
              <span className="w-4 text-muted-foreground">{slot.index + 1}</span>
              <span className="flex-1 font-medium">{name}</span>
              <span className="text-xs text-muted-foreground">
                {choice?.value && choice.value !== 'none' ? 'Tracking' : 'Not tracked'}
              </span>
            </button>
            {isOpen ? (
              <div className="border-t border-[var(--border)] px-3 py-3">
                {/* The line that was missing: what this slot reads, whether it
                    needs a key, and what is left to type. Shown for every kind
                    including "Not tracked", because a slot nobody has picked is
                    the one where the reader most needs to know what picking
                    would commit them to. */}
                <p className="mb-2 text-xs text-muted-foreground">
                  {source === null
                    ? 'Nothing is read while this slot is “Not tracked”. Pick a subscription to see which '
                      + 'fields it needs and where its figure comes from.'
                    : slotNeeds(source)}
                </p>
                {source === null
                  ? null
                  : <PrerequisiteList entries={section.prerequisites?.[kind]} />}
                <div className="grid gap-3 sm:grid-cols-2">
                  {visible.map(({ field, required }) => (
                    <Field
                      key={field.key}
                      field={{ ...field, required }}
                      value={draft[field.key] !== undefined ? draft[field.key] : field.value}
                      onChange={(key, next) => setDraft(current => ({ ...current, [key]: next }))}
                    />
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
      {error !== null ? <p className="text-sm text-[var(--destructive,#dc2626)]">{error}</p> : null}
      <div className="flex items-center gap-2 pt-1">
        <button
          type="button"
          className="rounded-md bg-[var(--primary)] px-3 py-1.5 text-sm text-[var(--primary-foreground,#fff)] disabled:opacity-50"
          disabled={!pending || saving}
          onClick={() => void save()}
        >
          {saving ? 'Saving…' : 'Save slots'}
        </button>
        <button
          type="button"
          className="rounded-md border border-[var(--border)] px-3 py-1.5 text-sm disabled:opacity-50"
          disabled={!pending || saving}
          onClick={() => { setDraft({}); setError(null); }}
        >
          Discard
        </button>
        {pending ? (
          <span className="text-xs text-muted-foreground">Slot changes are not saved yet.</span>
        ) : null}
      </div>
    </div>
  );
}
