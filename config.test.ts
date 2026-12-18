import { describe, expect, it } from 'vitest';
import {
  CATALOG, KIND_META, NO_KIND, SLOT_COUNT, UNTRACKED_META, isKind, readSlot, readSlots,
} from './config.js';

describe('readSlot', () => {
  it('takes the kind a slot names, with no slot fixed to a subscription', () => {
    // Every position is free. A stored kind used to lose to the fixed one for
    // slots 1 and 2, which is what made a provider impossible to drop.
    const slots = readSlots({ slot1Kind: 'codex', slot2Kind: 'opencode-go' });
    expect(slots[0]!.kind).toBe('codex');
    expect(slots[1]!.kind).toBe('opencode-go');
    expect(slots[0]!.enabled).toBe(true);
    expect(slots[1]!.enabled).toBe(true);
  });

  it('starts every slot untracked when nothing has been chosen', () => {
    // A fresh install tracks nothing until the user says what they pay for.
    const slots = readSlots({});
    expect(slots.map(slot => slot.enabled)).toEqual([false, false, false, false, false]);
    expect(slots.map(slot => slot.label)).toEqual(['Slot 1', 'Slot 2', 'Slot 3', 'Slot 4', 'Slot 5']);
  });

  it('lets either of the two formerly fixed subscriptions sit in any slot', () => {
    for (let index = 0; index < SLOT_COUNT; index++) {
      expect(readSlot({ [`slot${index + 1}Kind`]: 'vercel-token-pass' }, index).kind)
        .toBe('vercel-token-pass');
      expect(readSlot({ [`slot${index + 1}Kind`]: 'opencode-go' }, index).kind)
        .toBe('opencode-go');
    }
  });

  it('drops a subscription by naming no kind, with no second switch to clear', () => {
    // The removal path: a slot that tracked something and now tracks nothing.
    expect(readSlot({ slot2Kind: 'none' }, 1).enabled).toBe(false);
    expect(readSlot({ slot2Kind: 'none' }, 1).label).toBe('Slot 2');
    // A stale `Enabled: true` from the fixed-slot build cannot resurrect it.
    expect(readSlot({ slot2Kind: 'none', slot2Enabled: true }, 1).enabled).toBe(false);
  });

  it('treats a slot as tracked only once it names a kind', () => {
    // `none` and an absent value both mean the slot is off, so "tracked" and
    // "chosen" cannot disagree.
    expect(readSlot({ slot3Kind: 'none' }, 2).enabled).toBe(false);
    expect(readSlot({ slot3Kind: 'none' }, 2).kind).toBe(NO_KIND);
    expect(readSlot({ slot3Kind: 'codex' }, 2).enabled).toBe(true);
    expect(readSlot({ slot3Kind: 'codex' }, 2).kind).toBe('codex');
  });

  it('gives an untracked slot no other subscription\'s figures', () => {
    // The placeholder reaches `blank()`'s allowance field, the collector's cache
    // fingerprint and the chart's scale — all of which read every slot. A
    // borrowed figure on slot 4 would widen the chart for a subscription that
    // does not exist.
    const untracked = readSlot({}, 3);
    expect(untracked.enabled).toBe(false);
    expect(untracked.label).toBe('Slot 4');
    expect(untracked.kind).toBe(NO_KIND);
    expect(untracked.allowanceUsd).toBe(UNTRACKED_META.allowanceUsd);
    expect(untracked.renewalDay).toBe(UNTRACKED_META.renewalDay);
    // An allowance the user typed in a slot they then emptied is still theirs,
    // so it is kept rather than replaced with the placeholder — the row does not
    // draw it, and re-tracking the same subscription should not lose it.
    expect(readSlot({ slot4Allowance: 55 }, 3).allowanceUsd).toBe(55);
  });
  it('names an untracked slot after its position, not its default kind', () => {
    // Borrowing the default kind's name would advertise a subscription the user
    // never picked, and the row would then read as a broken Codex slot.
    expect(readSlot({}, 2).label).toBe('Slot 3');
    expect(readSlot({ slot3Kind: 'codex' }, 2).label).toBe('ChatGPT / Codex');
  });

  it('disambiguates two slots tracking the same subscription', () => {
    const slots = readSlots({ slot3Kind: 'codex', slot4Kind: 'codex' });
    expect(slots[2]!.label).toBe('ChatGPT / Codex (slot 3)');
    expect(slots[3]!.label).toBe('ChatGPT / Codex (slot 4)');
  });

  it('lets the kind alone decide, ignoring a legacy Enabled row', () => {
    // An old build stored `slotNEnabled`; the current UI has no
    // switch for it. Honouring it would leave the slot off with no visible way
    // to turn it back on, so the stored row is deliberately not read.
    expect(readSlot({ slot3Kind: 'codex', slot3Enabled: false }, 2).enabled).toBe(true);
    expect(readSlot({ slot3Kind: 'none', slot3Enabled: true }, 2).enabled).toBe(false);
  });
  it('falls back to the kind default rather than to zero for a bad allowance', () => {
    // Zero would render as "everything spent", the worst failure for this widget.
    for (const allow of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      const slot = readSlot({ slot1Kind: 'vercel-token-pass', slot1Allowance: allow }, 0);
      expect(slot.allowanceUsd).toBe(KIND_META['vercel-token-pass'].allowanceUsd);
    }
  });

  it('rejects an out-of-range renewal day and keeps the default', () => {
    // Vercel Token Pass runs on the Vercel team cycle, which starts on the 20th;
    // the 1st was only ever an assumption and it disagrees with the real period.
    for (const day of [0, 32, 12.5, undefined]) {
      expect(readSlot({ slot1Kind: 'vercel-token-pass', slot1RenewalDay: day }, 0).renewalDay).toBe(20);
    }
    expect(readSlot({ slot1Kind: 'vercel-token-pass', slot1RenewalDay: 28 }, 0).renewalDay).toBe(28);
  });

  it('uses the slot label when set, trimmed, else the kind label', () => {
    expect(readSlot({ slot1Kind: 'vercel-token-pass', slot1Label: '  Work pass  ' }, 0).label).toBe('Work pass');
    expect(readSlot({ slot1Kind: 'vercel-token-pass', slot1Label: '   ' }, 0).label).toBe('Vercel Token Pass');
    expect(readSlot({ slot1Kind: 'vercel-token-pass' }, 0).label).toBe('Vercel Token Pass');
    // An untracked slot has no kind label to borrow, even when a name is typed:
    // the name is kept, because it is the user's own, but a blank one falls back
    // to the position rather than to a subscription that is not tracked.
    expect(readSlot({ slot1Label: 'Spare' }, 0).label).toBe('Spare');
    expect(readSlot({ slot1Label: '  ' }, 0).label).toBe('Slot 1');
  });

  it('picks a kind from the catalogue and ignores an unknown one', () => {
    expect(readSlot({ slot3Kind: 'codex' }, 2).kind).toBe('codex');
    // An unknown or absent kind leaves the slot untracked rather than promoting
    // it to a plausible subscription, which would name it and give it a
    // subscription's allowance and renewal day.
    expect(readSlot({ slot3Kind: 'not-a-kind' }, 2).kind).toBe(NO_KIND);
    expect(readSlot({ slot3Kind: 'not-a-kind' }, 2).enabled).toBe(false);
    expect(readSlot({}, 4).kind).toBe(NO_KIND);
    expect(readSlot({}, 4).enabled).toBe(false);
  });

  it('reads a kind this build no longer offers as untracked, not as another provider', () => {
    // The single most expensive mistake this file can make. An install that was
    // set up before this build may still hold `claude`, `cursor`, or one of the
    // other hand-entered plans, and that subscription is still being paid for.
    // Mapping the stale name onto a kind the plugin *can* read would silently
    // attribute a real Claude bill to Vercel and print a confident, wrong
    // number for it. Untracked is the only honest answer: the slot stops
    // claiming to measure anything until the user picks a readable plan.
    for (const stale of ['claude', 'copilot', 'cursor', 'gemini', 'anthropic-api', 'openai-api', 'manual']) {
      const slot = readSlot({ slot2Kind: stale, slot2Allowance: 100 }, 1);
      expect(slot.enabled, stale).toBe(false);
      expect(slot.kind, stale).toBe(NO_KIND);
      // The allowance the user typed is kept — it is theirs, and it is not what
      // makes the row claim anything — but nothing reads it while the slot is
      // untracked.
      expect(slot.allowanceUsd, stale).toBe(100);
      expect(slot.label, stale).toBe('Slot 2');
    }
  });

  it('carries the source for the chosen kind', () => {
    expect(readSlot({ slot1Kind: 'vercel-token-pass' }, 0).source).toBe('vercel-gateway');
    // OpenCode is read from its usage endpoint now, not a local database: the
    // database has no messages after 2026-05-11 and reported $0 for the period.
    expect(readSlot({ slot2Kind: 'opencode-go' }, 1).source).toBe('opencode-usage');
    expect(readSlot({ slot3Kind: 'codex' }, 2).source).toBe('codex-usage');
  });
});

describe('config catalogue', () => {
  it('declares five slots and a metadata entry for every kind', () => {
    expect(SLOT_COUNT).toBe(5);
    for (const kind of CATALOG) expect(KIND_META[kind]).toBeDefined();
  });

  it('offers exactly the subscriptions this plugin can read', () => {
    // The rule the catalogue now exists to enforce: a kind is listed only if
    // picking it produces a number with nothing typed in. Every plan that
    // needed a figure per period — Claude, Copilot, Cursor, both APIs, and the
    // blank "something else" — is gone, because demanding a number every month
    // is not tracking and it made setup the hard part.
    //
    // Antigravity's Gemini plan is here because its CLI publishes the quota: the
    // "Gemini" plan a hand-entered slot used to represent was the same
    // subscription read by bookkeeping, and it is the CLI that makes it a
    // measurement.
    expect([...CATALOG]).toEqual([
      'vercel-token-pass', 'opencode-go', 'codex', 'antigravity',
      'openrouter', 'deepseek', 'moonshot', 'fireworks', 'anthropic', 'openai',
    ]);
  });

  it('gives every kind a source that reads the provider itself', () => {
    // No `manual` source exists to fall back to, so this asserts the stronger
    // claim: every catalogue entry is measured by a source function, and the
    // four sources are exactly the four the collector can dispatch to.
    const sources = Object.values(KIND_META).map(meta => meta.source);
    const allSources = [
      'vercel-gateway', 'opencode-usage', 'codex-usage', 'antigravity-usage',
      'openrouter-credits', 'deepseek-balance', 'moonshot-balance',
      'fireworks-balance', 'anthropic-cost', 'openai-cost',
    ];
    expect(new Set(sources)).toEqual(new Set(allSources));
    for (const [kind, meta] of Object.entries(KIND_META)) {
      expect(allSources, kind).toContain(meta.source);
    }
    // New kinds never invent a dollar default and use the calendar default.
    for (const kind of ['openrouter', 'deepseek', 'moonshot', 'fireworks', 'anthropic', 'openai'] as const) {
      expect(KIND_META[kind].allowanceUsd, kind).toBe(0);
      expect(KIND_META[kind].renewalDay, kind).toBe(1);
    }
  });

  it('recognises only catalogue kinds', () => {
    expect(isKind('codex')).toBe(true);
    // A retired kind is not a kind: `isKind` is what `readSlot` and the store's
    // patch validator both lean on, so this is the gate that keeps `claude` out
    // of a slot rather than letting it reach a reader that cannot serve it.
    expect(isKind('claude')).toBe(false);
    expect(isKind('manual')).toBe(false);
    expect(isKind('nope')).toBe(false);
    expect(isKind(undefined)).toBe(false);
  });
});
