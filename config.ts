/**
 * What a slot *is* and how its spend gets measured.
 *
 * The settings schema in the plugin SDK is a closed union of `boolean`,
 * `number`, `string`, `select` and `project` — there is no repeatable field and
 * no array type. Five slots therefore means five statically declared field
 * names per property, generated once from `SLOT_KEYS` so the schema and the
 * reader can never disagree about how many slots exist.
 *
 * Every slot takes its kind from `CATALOG`, so all five are the user's choice:
 * any provider can be tracked in any slot, and any slot can be emptied again
 * without touching a setting the plugin owns. Nothing here is fixed to a
 * subscription, because which subscriptions someone pays for is exactly what
 * the plugin is meant to discover from them, not decide for them.
 *
 * Every kind here is read live, by one of three sources. Two of them use a
 * credential bb already calls the provider with — the Vercel AI Gateway key and
 * the OpenCode key — and neither can be widened: the gateway key is a different
 * credential class from a Vercel account token and is refused by every platform
 * billing path. Codex needs no credential of its own at all, because BB's own
 * provider is already signed in.
 *
 * The catalogue used to also list plans nothing here can read — Claude,
 * Copilot, Cursor, Gemini, the Anthropic and OpenAI APIs, and a blank "something
 * else" — and every one of those was a figure the user had to type in each
 * period. That is not tracking, and the setup it demanded is why starting the
 * plugin was hard work. A kind may only be listed here if picking it produces a
 * number without the user entering one.
 */

/** Every kind a slot can be. */
export const CATALOG = [
  'vercel-token-pass',
  'opencode-go',
  'codex',
  'antigravity',
  'openrouter',
  'deepseek',
  'moonshot',
  'fireworks',
  'anthropic',
  'openai',
] as const;
export type SubscriptionKind = (typeof CATALOG)[number];

/**
 * How a slot's spend is observed, which is the whole of its accuracy.
 *
 * There is deliberately no `manual` member. A hand-entered source was a fourth
 * kind of answer that measured nothing: the row was only as current as the last
 * time someone typed, and it made the plugin advertise subscriptions it could
 * not see.
 */
export type Source =
  | 'vercel-gateway'
  | 'opencode-usage'
  | 'codex-usage'
  | 'antigravity-usage'
  | 'openrouter-credits'
  | 'deepseek-balance'
  | 'moonshot-balance'
  | 'fireworks-balance'
  | 'anthropic-cost'
  | 'openai-cost';

export type KindMeta = {
  label: string;
  source: Source;
  /**
   * Default allowance in dollars, or for a plan that publishes only a share,
   * the figure that share is taken against. Never displayed as spend: a slot
   * reporting a bare percent has measured no money.
   */
  allowanceUsd: number;
  /** Default renewal day of the month. */
  renewalDay: number;
  /** What the number in the settings actually measures. */
  measures: string;
};

/**
 * Defaults are deliberately the vendor's published allowance where one exists,
 * and a conservative placeholder where it does not. An allowance that is wrong
 * for the account is the one thing the user must correct, so every slot's
 * allowance is editable and every snapshot reports what it used.
 */
export const KIND_META: Record<SubscriptionKind, KindMeta> = {
  'vercel-token-pass': {
    label: 'Vercel Token Pass',
    source: 'vercel-gateway',
    // $150 of Token Pass credit per billing period, per Vercel's docs. Raised
    // from $80 on 2026-11-13 at the same $30 a month, so a fresh install that
    // kept the old figure divided this period's spend by a denominator 47% too
    // small and reported the pass as further along than it was.
    allowanceUsd: 150,
    // A fallback only: `/v1/credits` returns `token_pass.resets_at` and the
    // source prefers it. Where that object is absent the observed plan-change
    // anchor is the 20th, not the 1st.
    renewalDay: 20,
    measures: 'The pass balance from the AI Gateway credits endpoint (token_pass), against the allowance the pass grants.',
  },
  'opencode-go': {
    label: 'OpenCode Go',
    source: 'opencode-usage',
    /**
     * Zero, and deliberately not the $10 subscription price.
     *
     * The endpoint reports a percentage of a limit that is set *per model* —
     * $100 on DeepSeek V4.1 Flash, $15 on DeepSeek V4 Pro, and different again
     * for every other model — and it reports no model, so the plugin cannot
     * tell which limit the percentage is of. The $10 price that used to sit
     * here was read as the allowance and printed as money: 27% showed as
     * "$2.70 of $10.00, $7.30 left" when the truth was $27 of $100.
     *
     * Zero means "no dollar figure", so the row names the share instead of
     * inventing a denominator. A user who knows their model's limit can enter
     * it in settings and the row then estimates the spend from the provider's
     * percentage — marked `≈` and attributed, never printed as measured;
     * nobody gets a wrong number by default.
     */
    allowanceUsd: 0,
    // The live `resetsAt` overrides this whenever the endpoint answers; the
    // real monthly reset is per-subscriber (observed 2026-12-06T14:22Z).
    renewalDay: 1,
    measures: 'The monthly percentage the usage endpoint reports, which is a share of a per-model dollar limit.',
  },
  codex: {
    label: 'ChatGPT / Codex',
    // Measured, not typed, and measured by the provider itself: BB's Codex
    // provider reads the plan's own quota endpoint and reports the share of it
    // already spent. The plugin asks BB rather than OpenAI, so no sign-in is
    // duplicated here.
    source: 'codex-usage',
    // The provider reports a percentage and no price, so there is no spend to
    // divide. This figure is a nominal plan value, never a measurement: the row
    // draws the percentage against it but never turns it into dollars, because
    // a figure the plugin chose is not one it may multiply out and present as a
    // spend. `allowanceEntered` is what tells the row the difference.
    allowanceUsd: 20,
    // A ChatGPT plan renews monthly, and the provider publishes the exact
    // reset instant, which overrides this whenever it is present.
    renewalDay: 1,
    measures: 'The share of your plan the provider reports as used, with its own reset date.',
  },
  antigravity: {
    label: 'Antigravity (Gemini)',
    // Measured by the CLI's own `/usage` command, which asks Google for the
    // account's quota and prints it. Nothing is derived here either: the CLI
    // reports a remaining fraction per window, so the percentage is the
    // provider's own number inverted, not a token count divided by a ceiling.
    source: 'antigravity-usage',
    // Google publishes a share of a plan whose price it never states. This is a
    // nominal scale for the chart, never money: the row refuses to multiply a
    // percentage by a figure the user did not enter, and this one is the
    // plugin's own placeholder.
    allowanceUsd: 20,
    // The CLI reports a reset instant for every window and it wins whenever it
    // is present. The weekly window is the one that runs out at renewal.
    renewalDay: 1,
    measures: 'The remaining share the Antigravity CLI reports per window, and each window’s own reset.',
  },
  openrouter: {
    label: 'OpenRouter',
    source: 'openrouter-credits',
    // The provider reports its own credit pool (`total_credits`), so there is
    // no default allowance to invent. The collector carries the provider's
    // denominator on the snapshot instead.
    allowanceUsd: 0,
    renewalDay: 1,
    measures: 'The credit pool OpenRouter reports (total_usage of total_credits); no renewal period is published.',
  },
  deepseek: {
    label: 'DeepSeek',
    source: 'deepseek-balance',
    allowanceUsd: 0,
    renewalDay: 1,
    measures: 'The USD account balance DeepSeek reports; no period limit is published.',
  },
  moonshot: {
    label: 'Moonshot AI',
    source: 'moonshot-balance',
    allowanceUsd: 0,
    renewalDay: 1,
    measures: 'The USD available balance Moonshot AI reports; no period limit is published.',
  },
  fireworks: {
    label: 'Fireworks AI',
    source: 'fireworks-balance',
    allowanceUsd: 0,
    renewalDay: 1,
    measures: 'The USD credit balance read from Fireworks’ internal gRPC gateway; not a documented public API and no period limit.',
  },
  anthropic: {
    label: 'Anthropic Claude API',
    source: 'anthropic-cost',
    allowanceUsd: 0,
    renewalDay: 1,
    measures: 'Daily USD spend from the Anthropic Admin API cost report; an entered allowance is needed for a percentage.',
  },
  openai: {
    label: 'OpenAI API',
    source: 'openai-cost',
    allowanceUsd: 0,
    renewalDay: 1,
    measures: 'Daily USD spend from the OpenAI Admin API costs report; an entered allowance is needed for a percentage.',
  },
};

export const isKind = (value: unknown): value is SubscriptionKind =>
  typeof value === 'string' && (CATALOG as readonly string[]).includes(value);

/**
 * The kinds an earlier build fixed to slots 1 and 2.
 *
 * Read only by the store's one-time upgrade: an install that predates free
 * slots has the figure the user typed for each of those two but no kind stored
 * beside it, so the kind is inferred from its position exactly once and written
 * down. New installs start with every slot untracked, because a default here
 * would track a subscription nobody picked — which is the thing this map exists
 * to stop being permanent.
 */
export const LEGACY_LOCKED_KIND: Record<number, SubscriptionKind> = {
  0: 'vercel-token-pass',
  1: 'opencode-go',
};

export const isChosenKind = (value: unknown): value is SubscriptionKind =>
  typeof value === 'string' && value !== NO_KIND && isKind(value);

/**
 * The kind a slot has when it names no subscription.
 *
 * Spelled `none`, and not a member of `CATALOG`, so that an untracked slot's own
 * data says what it is. `readSlot` uses this rather than picking a plausible
 * subscription, so an untracked slot never borrows another kind's name,
 * allowance or figures — and a stale kind from an earlier build resolves here
 * too, rather than to whichever provider happened to be first in the catalogue.
 */
export const NO_KIND = 'none';
/** A slot's kind, or `none` when it tracks nothing. */
export type SlotKind = SubscriptionKind | typeof NO_KIND;

/**
 * What an untracked slot holds for the fields it does not use.
 *
 * These reach the collector's cache fingerprint and the chart's scale (both read
 * every slot, disabled or not) and the settings page's placeholders, so they
 * cannot be undefined. They are deliberately not any subscription's figures: a
 * borrowed $150 on an empty slot 4 would widen a chart for a plan that does not
 * exist, and it is the kind of leak that reads as a real measurement once the
 * slot is picked up again.
 *
 * The allowance is not zero either. Zero means "no dollar figure set" for
 * OpenCode, and a placeholder of zero anywhere else reads as a limit of zero.
 */
export const UNTRACKED_META: KindMeta = {
  label: 'Not tracked',
  // No source reads an untracked slot. The union has no "none" member because
  // every *tracked* slot must have one, so this names Vercel's and is never
  // reached: the collector returns before measuring a disabled slot, and the
  // row renders its state instead of a number. Every reader narrows on
  // `enabled`/`chosen` first.
  source: 'vercel-gateway',
  allowanceUsd: 20,
  renewalDay: 1,
  measures: 'Nothing: this slot is not tracked.',
};

/** One slot, fully resolved. */
export type Slot = {
  index: number;
  kind: SlotKind;
  enabled: boolean;
  label: string;
  /**
   * The allowance in dollars, or for a plan that publishes only a percentage,
   * the figure that percentage is taken against. A slot that reports a bare
   * percent carries a nominal allowance so the row has a scale to draw on; the
   * number itself is never displayed as money, which `allowanceEntered` below
   * is what enforces.
   */
  allowanceUsd: number;
  /**
   * True when the allowance above came from the user's own settings rather
   * than from `KIND_META`.
   *
   * The row only turns a percentage into dollars when this is true. A plan
   * default is a figure the plugin picked — a placeholder for a plan whose
   * price it cannot read — so multiplying by it would print arithmetic on an
   * invented number in the notation reserved for a figure the user supplied.
   * Codex is exactly that case: it reports a bare percentage and carries a
   * nominal $20 default, so `≈ $5.60 of $20.00` would be a plan price this
   * plugin guessed, presented as a spend.
   */
  allowanceEntered: boolean;
  renewalDay: number;
  source: Source;
};

export const SLOT_COUNT = 5;

/**
 * Reads one slot out of the flat settings map.
 *
 * Every field falls back to the kind's default rather than to zero, because a
 * zero allowance would silently read as "everything spent" on a slot the user
 * had just enabled, which is the worst possible failure mode for a spending
 * widget.
 */
export function readSlot(values: Record<string, unknown>, index: number): Slot {
  const rawKind = values[`slot${index + 1}Kind`];
  // A slot with no stored choice is untracked, not silently given a default
  // kind: a slot the user never opened must not start measuring something, and
  // naming it after a guess would advertise a subscription they never picked.
  // The picker's own default is `none`, so nothing is lost.
  //
  // A stored kind the catalogue no longer contains — `claude`, `cursor`, or any
  // other hand-entered plan an earlier build offered — is untracked for the same
  // reason and by the same branch. `isChosenKind` is a membership test, so a
  // retired kind fails it exactly as an absent one does. That matters more than
  // it looks: the alternative, falling back to a kind that *is* in the catalogue,
  // would attribute a subscription the user still pays for to a provider this
  // plugin can read, and show them a confident number for the wrong account.
  const chosen = isChosenKind(rawKind) ? rawKind : null;
  const kind: SlotKind = chosen ?? NO_KIND;
  const meta = chosen === null ? UNTRACKED_META : KIND_META[chosen];
  const field = (name: string) => values[`slot${index + 1}${name}`];

  const allowance = field('Allowance');
  const renewal = field('RenewalDay');

  return {
    index,
    kind,
    // A slot is on only once it names a kind, so "tracked" and "chosen" can
    // never disagree.
    //
    // A slot never reads `slotNEnabled`, even when an old build left one behind:
    // a switch the current UI cannot show would be a state the user cannot see
    // or change, so the kind is the only thing that decides.
    enabled: chosen !== null,
    label: typeof field('Label') === 'string' && (field('Label') as string).trim()
      ? (field('Label') as string).trim()
      : chosen === null
        // An untracked slot has no subscription name to borrow, and naming it
        // after the default kind would advertise a subscription the user never
        // picked.
        ? `Slot ${index + 1}`
        : meta.label,
    // Whether the user typed this figure is a separate fact from the figure
    // itself, and the row needs it: a default is a placeholder the plugin
    // chose, so it may be drawn against but never multiplied out into dollars.
    allowanceEntered: typeof allowance === 'number' && Number.isFinite(allowance) && allowance > 0,
    allowanceUsd: typeof allowance === 'number' && Number.isFinite(allowance) && allowance > 0
      ? allowance
      // An untracked slot takes `UNTRACKED_META`'s placeholder rather than a
      // figure the user entered in a different slot. It is not displayed — a
      // disabled row renders its state, not a number — but it would otherwise
      // reach the collector's cache fingerprint and the chart's scale, both of
      // which read every slot, disabled or not.
      : meta.allowanceUsd,
    renewalDay: typeof renewal === 'number' && Number.isInteger(renewal) && renewal >= 1 && renewal <= 31
      ? renewal
      : meta.renewalDay,
    source: meta.source,
  };
}

/** Every slot in the settings map, in order. */
export function readSlots(values: Record<string, unknown>): Slot[] {
  const slots = Array.from({ length: SLOT_COUNT }, (_, index) => readSlot(values, index));
  // Two slots tracking the same subscription would print the same name twice,
  // and the chart legend would be unreadable. Where a name repeats, every copy
  // gains its slot number — appending only to the later one would leave the
  // first looking authoritative for both.
  const seen = new Map<string, number>();
  for (const slot of slots) seen.set(slot.label, (seen.get(slot.label) ?? 0) + 1);
  return slots.map(slot => seen.get(slot.label)! > 1
    ? { ...slot, label: `${slot.label} (slot ${slot.index + 1})` }
    : slot);
}
