// @vitest-environment jsdom
import { cleanup } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { afterEach, describe, expect, it } from 'vitest';
import { SlotSettingsSection } from './components/SlotSettings.js';
import { slotFieldSpecs, type FieldApplicability } from './server.js';
import { KIND_META, NO_KIND, type SubscriptionKind } from './config.js';
import type { SlotValues } from './slots-store.js';

/**
 * Which fields the settings page shows, and what it says about them.
 *
 * The page used to show all five fields for every slot. That is how a slot
 * tracking Vercel came to offer "Spend so far this period" — a box the collector
 * never reads for a live source — and why filling every field still produced no
 * number with nothing on screen to say which one mattered. The spend box and the
 * plans that needed it are gone; these tests still pin the per-kind rules, and
 * add the rule that replaced them: nothing in a slot is required, because every
 * subscription left in the catalogue is read automatically.
 *
 * The rules are decided on the server so the app cannot grow its own copy.
 */

afterEach(cleanup);

const specs = (values: Record<string, string | number>) =>
  slotFieldSpecs(values as unknown as SlotValues);

/** One field's rule for one slot, by its bare name. */
const ruleFor = (kind: string, field: 'Kind' | 'Label' | 'Allowance' | 'RenewalDay') => {
  const spec = specs({ slot1Kind: kind }).find(entry => entry.key === `slot1${field}`);
  if (!spec) throw new Error(`no ${field} field for ${kind}`);
  return spec;
};

const VIEWS: { kind: string; field: 'Kind' | 'Label' | 'Allowance' | 'RenewalDay' }[] = [
  { kind: 'vercel-token-pass', field: 'Kind' },
  { kind: 'vercel-token-pass', field: 'Label' },
  { kind: 'vercel-token-pass', field: 'Allowance' },
  { kind: 'vercel-token-pass', field: 'RenewalDay' },
  { kind: 'opencode-go', field: 'Allowance' },
  { kind: 'codex', field: 'Allowance' },
  { kind: 'antigravity', field: 'Allowance' },
  { kind: 'antigravity', field: 'Kind' },
  { kind: NO_KIND, field: 'Kind' },
  { kind: NO_KIND, field: 'Allowance' },
];

describe('per-kind field rules', () => {
  it('offers no spend box at all, because no kind accepts a typed figure', () => {
    // The single concrete complaint was "Spend so far this period" beside a
    // Vercel slot, which the collector discarded. Hiding it for the live sources
    // was half the fix; the other half is that the plans which needed it are no
    // longer offered, so the field itself is gone. A field that reappears would
    // be a field nothing reads, which is exactly how the page became confusing.
    for (const kind of [...Object.keys(KIND_META), NO_KIND]) {
      const keys = specs({ slot1Kind: kind }).map(spec => spec.key);
      expect(keys, kind).not.toContain('slot1ManualSpend');
    }
  });

  it('requires no figure anywhere, because every kind is read automatically', () => {
    // An allowance used to be required for a hand-entered plan, where the figure
    // *was* the measurement. Nothing is required now: every kind carries a
    // catalogue default, and requiring a mark on a filled field teaches the
    // reader to ignore the mark. Note this asserts `required`, not `applies` —
    // some kinds have no allowance field at all, and that is the next test.
    for (const kind of [...Object.keys(KIND_META), NO_KIND]) {
      expect(ruleFor(kind, 'Allowance').required, kind).toBe(false);
      expect(ruleFor(kind, 'RenewalDay').required, kind).toBe(false);
      expect(ruleFor(kind, 'Label').required, kind).toBe(false);
    }
  });

  it('hides the allowance on a kind whose reading no figure can change', () => {
    // The rule this page already lives by: a field appears only when its source
    // reads it. Codex and Antigravity both publish a share of a plan the provider
    // never prices, and both report `percentOfAllowance: false`, so a figure
    // typed here cannot move the percentage, the dollars or the footer ring.
    // Leaving it on screen was asking for a number with no effect — the same
    // complaint that removed the spend box.
    for (const kind of ['codex', 'antigravity']) {
      expect(ruleFor(kind, 'Allowance').applies, kind).toBe(false);
      expect(ruleFor(kind, 'Allowance').required, kind).toBe(false);
      // The other fields are unaffected: a name and a fallback renewal day are
      // still things this slot reads.
      expect(ruleFor(kind, 'Label').applies, kind).toBe(true);
      expect(ruleFor(kind, 'RenewalDay').applies, kind).toBe(true);
    }
  });

  it('keeps the allowance where a figure does change the reading', () => {
    // The other side of the same rule. Vercel's percentage and dollars divide by
    // this figure, and OpenCode's is used when its monthly window drives the row,
    // so both must keep the field.
    for (const kind of ['vercel-token-pass', 'opencode-go']) {
      expect(ruleFor(kind, 'Allowance').applies, kind).toBe(true);
    }
  });

  it('keeps the picker as the one required control', () => {
    // "Kind" is the slot's on switch, so it is required for anything tracked —
    // the row cannot exist without a subscription named. For an untracked slot
    // it is not required: "Not tracked" is a finished answer, not an omission.
    for (const kind of Object.keys(KIND_META)) {
      expect(ruleFor(kind, 'Kind')).toMatchObject({ applies: true, required: true });
    }
    expect(ruleFor(NO_KIND, 'Kind')).toMatchObject({ applies: true, required: false });
  });

  it('shows only the picker on an untracked slot', () => {
    const applied = specs({ slot1Kind: NO_KIND })
      .filter(spec => spec.key.startsWith('slot1'))
      .filter(spec => spec.applies)
      .map(spec => spec.key.replace(/^slot1/, ''));
    expect(applied).toEqual(['Kind']);
  });

  it('never marks the renewal day as required', () => {
    // Every source falls back to the catalogue day, and all three live sources
    // publish a reset that overrides the field outright. Requiring it would
    // claim the row needs it, which is false for every kind in the catalogue.
    for (const kind of [...Object.keys(KIND_META), NO_KIND]) {
      expect(ruleFor(kind, 'RenewalDay').required, kind).toBe(false);
    }
  });

  it('describes the renewal day as a fallback rather than Vercel’s only source', () => {
    // It used to read "Vercel does not [publish a reset], so its day comes from
    // here". `/v1/credits` now returns `token_pass.resets_at`, and the source
    // prefers it, so that sentence sent the reader to correct a field the
    // collector had stopped reading.
    for (const kind of Object.keys(KIND_META)) {
      const text = ruleFor(kind, 'RenewalDay').description;
      expect(text, kind).toMatch(/fallback/i);
      expect(text, kind).not.toMatch(/Vercel does not/);
    }
  });

  it('never promises dollars on a plan that reports a share and no price', () => {
    // The description used to say "a scale, not a measurement" and then invite
    // the reader to type a price so the row could derive spend from it. On
    // Antigravity that invitation was false: the source marks every window
    // `percentOfAllowance: false`, so the row prints "no dollar limit set" and no
    // figure here reaches it. The field is hidden for both share-only plans now,
    // and its copy is asserted anyway so a future rule cannot resurrect the
    // promise without saying so here.
    for (const kind of ['codex', 'antigravity']) {
      const spec = ruleFor(kind, 'Allowance');
      expect(spec.applies, kind).toBe(false);
      expect(spec.description, kind).toMatch(/share of/i);
      expect(spec.description, kind).not.toMatch(/enter your plan's monthly price/i);
    }
  });

  it('reads the Vercel allowance default from the catalogue rather than a literal', () => {
    // $80 → $150 happened once already, and a hardcoded figure here would have
    // survived it. Whatever KIND_META says is what this field must advertise.
    const { allowanceUsd } = KIND_META['vercel-token-pass'];
    const spec = ruleFor('vercel-token-pass', 'Allowance');
    expect(spec.placeholder).toBe(allowanceUsd);
    expect(spec.description).toContain(`$${allowanceUsd}`);
  });

  it('sends the rule for every option the picker offers, so a switch redraws at once', () => {
    // The page reads `conditions` while the picker is unsaved. A kind missing
    // from that map would fall back to the stored kind's rule and keep showing a
    // field the new choice does not use — the same confusion, one save later.
    const spec = ruleFor('vercel-token-pass', 'Allowance');
    const options = ruleFor('vercel-token-pass', 'Kind').options ?? [];
    expect(options.length).toBeGreaterThan(1);
    for (const option of options) {
      const rule: FieldApplicability | undefined = spec.conditions[option.value];
      expect(rule, `no rule for ${option.value}`).toBeDefined();
      // A rule exists for every option, which is what this test is about. What
      // the rule *says* varies by source now: an untracked slot reads nothing,
      // and the two share-only plans have no allowance this field could feed.
      expect(rule!.applies, option.value).toBe(
        option.value !== NO_KIND && option.value !== 'codex'
          && option.value !== 'antigravity' && option.value !== 'openrouter',
      );
    }
  });

  it('keeps the wire keys the app already reads', () => {
    // Backward compatibility: the rule fields are additions, and a field object
    // that lost `value` or `placeholder` would break the inputs silently.
    const spec = ruleFor('vercel-token-pass', 'Allowance');
    expect(Object.keys(spec)).toEqual(expect.arrayContaining([
      'key', 'kind', 'label', 'description', 'value', 'placeholder', 'applies', 'required', 'conditions',
    ]));
  });

  it('agrees with the collector about which kind reads which source', () => {
    // The rules are keyed off `KIND_META[kind].source`, so this asserts the
    // mapping a reader would infer from the catalogue rather than restating the
    // switch: an allowance and a renewal day apply to every tracked kind, and
    // there is no source left whose kind shows neither.
    for (const [kind, meta] of Object.entries(KIND_META)) {
      // Every source here is one the collector dispatches to. A kind whose source
      // is not in this list would advertise a measurement nothing performs.
      expect([
        'vercel-gateway', 'opencode-usage', 'codex-usage', 'antigravity-usage',
        'openrouter-credits', 'deepseek-balance', 'moonshot-balance',
        'fireworks-balance', 'anthropic-cost', 'openai-cost',
      ], kind).toContain(meta.source);
      expect(ruleFor(kind, 'RenewalDay').applies, kind).toBe(true);
    }
    // The allowance is the one field that is not universal now: it is shown
    // exactly where a figure is read, which is the source-level rule above.
    for (const kind of ['vercel-token-pass', 'opencode-go']) {
      expect(ruleFor(kind, 'Allowance').applies, kind).toBe(true);
    }
    for (const kind of ['codex', 'antigravity', 'openrouter']) {
      expect(ruleFor(kind, 'Allowance').applies, kind).toBe(false);
    }
    // Cost and balance kinds accept an optional user allowance as denominator.
    for (const kind of ['anthropic', 'openai', 'deepseek', 'moonshot', 'fireworks']) {
      expect(ruleFor(kind, 'Allowance').applies, kind).toBe(true);
    }
  });
});

describe('the settings page renders the rules', () => {
  /** The section payload the host would serve for these slot values. */
  const section = (values: Record<string, string | number>) => {
    const fields = specs(values);
    const byIndex = new Map<number, typeof fields>();
    for (const field of fields) {
      const n = Number(/^slot(\d+)/.exec(field.key)?.[1] ?? 1) - 1;
      byIndex.set(n, [...(byIndex.get(n) ?? []), field]);
    }
    return {
      slots: Array.from({ length: 5 }, (_, index) => ({ index, fields: byIndex.get(index) ?? [] })),
      credentials: {
        gatewayApiKey: { label: 'Vercel AI Gateway API key', isSet: Boolean(values.gatewaySet) },
        opencodeApiKey: { label: 'OpenCode API key', isSet: Boolean(values.opencodeSet) },
      },
      prerequisites: {},
    };
  };

  const mount = async (
    values: Record<string, string | number>,
    // Folded over the payload's empty prerequisite map, so a test can describe
    // what a CLI-shaped kind is still missing without the fixture growing its
    // own copy of the server's judgement.
    prerequisites: Record<string, { kind: 'cli' | 'sign-in'; label: string; isSet: boolean; detail: string }[]> = {},
  ) => {
    const payload = { ...section(values), prerequisites };
    const view = renderSlot(
      { component: SlotSettingsSection },
      { id: 'slots' } as never,
      { settings: {}, rpc: { getSlotSettings: async () => payload } } as never,
    );
    await view.findByRole('button', { name: 'Save slots' });
    return { view, payload };
  };

  /** Expand one slot's card so its fields mount. */
  const expand = async (view: Awaited<ReturnType<typeof mount>>['view'], name: string) => {
    const button = await view.findByRole('button', { name: new RegExp(name) });
    button.click();
    return button;
  };

  it('shows no spend box on any card, and says how each provider is read', async () => {
    // The spend box is gone from every card, not just the live ones. What
    // replaces it is the sentence the reader actually needed: where the number
    // comes from and what, if anything, they must supply.
    const { view } = await mount({ slot1Kind: 'vercel-token-pass', slot2Kind: 'opencode-go' });
    await expand(view, 'Vercel Token Pass');
    expect(view.queryByLabelText(/Spend so far this period/)).toBeNull();
    expect(view.getByLabelText(/Allowance per period/)).toBeTruthy();
    expect(view.getByText(/Reads your AI Gateway balance\. Needs the AI Gateway key above\./)).toBeTruthy();
    await expand(view, 'OpenCode Go');
    expect(view.queryByLabelText(/Spend so far this period/)).toBeNull();
    expect(view.getAllByLabelText(/Allowance per period/).length).toBe(2);
    expect(view.getByText(/Works with no key if OpenCode is signed in on this machine/)).toBeTruthy();
  });

  it('names an unmet prerequisite inside the card that would rely on it', async () => {
    // Codex and Antigravity need something this plugin does not store — a CLI
    // installed and signed in — so the credentials summary above the cards cannot
    // speak for them. A row reading "Not configured" is otherwise the only
    // signal, and it does not say whether to install something or sign in.
    const { view } = await mount({ slot1Kind: 'antigravity' }, {
      antigravity: [
        { kind: 'cli', label: 'Antigravity CLI (agy)', isSet: true, detail: 'Install it from https://antigravity.google.' },
        { kind: 'sign-in', label: 'Antigravity sign-in', isSet: false, detail: 'Run `agy` in a terminal to sign in, then refresh.' },
      ],
    });
    await expand(view, 'Antigravity');
    expect(view.getByText(/Not set: Antigravity sign-in/)).toBeTruthy();
    // The installed CLI is not named: only what is outstanding is listed, and
    // listing what is already there beside it makes the reader compare lines.
    expect(view.queryByText(/Not set: Antigravity CLI/)).toBeNull();
  });

  it('says nothing about prerequisites once they are all met', async () => {
    const { view } = await mount({ slot1Kind: 'antigravity' }, {
      antigravity: [
        { kind: 'cli', label: 'Antigravity CLI (agy)', isSet: true, detail: 'Install it.' },
        { kind: 'sign-in', label: 'Antigravity sign-in', isSet: true, detail: 'Sign in.' },
      ],
    });
    await expand(view, 'Antigravity');
    expect(view.queryByText(/Not set:/)).toBeNull();
  });

  it('says Antigravity needs nothing entered, only its CLI signed in', async () => {
    const { view } = await mount({ slot1Kind: 'antigravity' });
    await expand(view, 'Antigravity');
    expect(view.getByText(/Reads the quota the Antigravity CLI reports/)).toBeTruthy();
    expect(view.queryByLabelText(/Spend so far this period/)).toBeNull();
  });

  it('says Codex needs nothing entered here', async () => {
    // The claim the setup copy is built on: Codex reads BB's own provider
    // sign-in, so there is no key and no figure to supply in this plugin.
    const { view } = await mount({ slot1Kind: 'codex' });
    await expand(view, 'ChatGPT / Codex');
    expect(view.getByText(/Nothing to enter — sign in on BB.s Providers page/)).toBeTruthy();
    // Only the picker is marked, because it is the only field the row needs.
    expect(view.queryAllByText('(required)').length).toBe(1);
  });

  it('marks the picker and nothing else as required', async () => {
    // A tracked slot cannot exist without a subscription named, so the picker
    // stays marked. No figure is: every source falls back to a catalogue
    // default, and a mark on a field that is already filled is a mark the reader
    // learns to ignore.
    const { view } = await mount({ slot1Kind: 'vercel-token-pass' });
    await expand(view, 'Vercel Token Pass');
    expect(view.getAllByText('(required)').length).toBe(1);
    expect(view.queryByText(/Required here:/)).toBeNull();
  });

  it('names the key a Vercel slot needs and says when it is missing', async () => {
    // The unconfigured-install case: one Vercel slot, no key pasted. The page
    // has to name the key, because the row it produces says only "Not
    // configured" — which does not say which of the two keys is outstanding.
    const { view } = await mount({ slot1Kind: 'vercel-token-pass' });
    expect(view.getByText('Vercel AI Gateway API key')).toBeTruthy();
    expect(view.getByText(/One key is still needed/)).toBeTruthy();
    expect(view.getByText(/needed by Vercel Token Pass/)).toBeTruthy();
  });

  it('says nothing about keys when no tracked slot needs one', async () => {
    // Codex needs no credential of this plugin's, and an untracked install needs
    // none at all. The summary is absent rather than claiming "all keys set",
    // which reads as a check the reader has to pass.
    const { view } = await mount({ slot1Kind: 'codex' });
    expect(view.queryByText(/still needed/)).toBeNull();
    expect(view.queryByText(/have the keys they need/)).toBeNull();
  });

  it('says the keys and the slots save separately', async () => {
    // The other half of the reported confusion: two save paths with nothing
    // saying which one covers what. Both the section and the first-run steps
    // carry it now.
    const { view } = await mount({ slot1Kind: 'vercel-token-pass' });
    expect(view.getByText(/Two saves/)).toBeTruthy();
    expect(view.getByText(/Save slots” below does not cover them/)).toBeTruthy();
  });

  it('says nothing once every key it needs is set', async () => {
    // A tick box the reader has to pass is noise: the row showing a percentage is
    // the confirmation. The summary only appears when something is missing.
    const { view } = await mount({ slot1Kind: 'vercel-token-pass', gatewaySet: 1 });
    expect(view.queryByText(/still needed/)).toBeNull();
    expect(view.queryByText(/Vercel AI Gateway API key/)).toBeNull();
  });
});


