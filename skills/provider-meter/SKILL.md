---
name: provider-meter
description: Read AI subscription spend pace across Vercel Token Pass, OpenCode Go, ChatGPT / Codex and Antigravity (Gemini) in up to five configurable slots, which subscriptions are in trouble or projected to run out before they reset, or explain why one shows no data. Use when asked about subscription usage, whether an allowance will run out, the pace or forecast for the current period, or how to set the plugin up.
---

# Provider Meter

One panel for several AI subscription allowances: how much of each is used, whether it lasts
to its reset, and which needs attention — one chart, plus a filter per subscription.

## Reading the panel

The unit is **percent of that subscription's own allowance**, because the providers disagree
on everything else: Vercel publishes dollars, OpenCode publishes percentages and no history.
That percent is the chart's y-axis, fixed at 0–110% so the allowance rule stays visible at any
scale. Each series continues past today as a dashed line at its trailing seven-day rate, landing
on the row's own "projected at renewal" figure. No rate (one reading, or spend that stopped
before today) means no dashed line, because a flat one would claim zero consumption rather than
an unknown rate; the caption names those slots and why.

- The header count — **there is no combined percentage, and do not invent one.** It says how
  many readable subscriptions are either over their limit or on pace to run out before they
  reset. The weighted headline this replaced was removed because its weights were not all real:
  OpenCode reports a percentage of a *per-model* monthly limit ($15–$100 by model) that it never
  names, so its weight was a guess and the headline inherited the error. There is no "closest to
  its limit" figure either: a plan at 95% on day 30 is not worse than one at 60% on day 3, so a
  ranking by percent would be wrong about which is in more trouble.
- `Resets Nov 20` — the provider's own reset when it publishes one, else the configured day.
- `A single dot` — that slot has one reading so far, so there is no trend to draw. Say that
  rather than describing the marker as a flat line. For Codex it is permanent, because its
  provider publishes only a current quota; for OpenCode it means sampling has not accumulated
  yet, and a line appears once it has.
- `No spend since Nov 3` — spend stopped before today. Nothing is projected past that day,
  because a flat tail there means the allowance ran out, not that usage slowed.

Filter buttons switch between `All subscriptions` and one slot. Only readable slots get a
button.

## The sidebar strip

A strip at the bottom of BB's sidebar, always visible (an app overlay, not a
disclosure), shows one ring per readable subscription, filled with the share that
is **left**, plus that percentage — no reset date, no dollars, no verdict. Every
ring uses the same traffic light: green with more than half left and no
forecast overspend, yellow with 20–50% left or forecast to run out before its
reset, red with 20% or less left (including spent). When asked how much is left
without opening the panel, this is the answer: quote the percentage it shows,
and open the panel — click the strip — for anything more. It re-reads every
thirty minutes, so a figure can be up to half an hour old; say so if freshness
matters.

Spent allowances (0% left) are hidden at rest; the second hover control on the
card reveals them again, and if every allowance is spent the card says "All
allowances spent". A subscription that could not be read is **named** under the
rings ("No reading: …"), never drawn as an empty ring — an empty ring means
spent. Untracked slots are omitted entirely; they are not broken subscriptions.

BB's own sidebar footer row is hidden while this plugin is installed, so the
Settings, mobile-app and report-bug buttons are not in the sidebar. Point at the
command palette for Settings, and at the plugin's own panel for this plugin. If
another plugin's footer icon seems missing, this is why.

## The five slots

Five slots, each naming its own kind. Nothing is fixed to a position: Vercel Token Pass can sit
in slot 4 and OpenCode Go in slot 1, and either can be dropped by setting the slot back to
`Not tracked`.

| Kind | Source |
| --- | --- |
| Vercel Token Pass | AI Gateway credits + per-day report |
| OpenCode Go | OpenCode's usage endpoint |
| ChatGPT / Codex | BB's Codex provider quota |
| Antigravity (Gemini) | The `agy` CLI's `/usage` report |

Those four are the whole catalogue, and every one is measured. A slot with no kind tracks
nothing and borrows no figures.

The catalogue used to list Claude, Copilot, Cursor, Gemini, the Anthropic and OpenAI APIs, and a
blank "something else", and each of those was a figure the user had to type in per period. That
was removed, not hidden: a kind is listed only if picking it produces a percentage with nothing
entered. **Do not offer to track a plan outside these four, and do not suggest entering a figure
by hand** — this build has no hand-entered source, no spend field, and no status for a missing
figure. ("Gemini" came back as Antigravity because its CLI publishes the quota; it is the same
subscription measured instead of typed.) An earlier install may still hold a stale kind such as
`claude` in a slot; it is read as `Off` (untracked) on purpose, because showing a Claude bill as a
Vercel number would be worse than showing nothing. If the user asks about one of those plans, say
the plugin cannot read it.

## Setup

Setup is close to zero, and saying so is part of the answer. **Three of the four providers need
nothing at all**, so do not present both keys as required.

1. **Vercel Token Pass** — the only provider that needs anything pasted: `gatewayApiKey`, a
   Vercel **AI Gateway** key (`vck_…`, Vercel → AI Gateway → API Keys). It cannot be discovered;
   there is no local file or environment variable holding it, which is why it is asked for once.
2. **ChatGPT / Codex** — nothing to enter in this plugin. It reads BB's own Codex provider, so the
   only setup is on BB's side: `bb plugin enable provider-codex` and a sign-in on BB's **Settings
   → Providers** page. No OpenAI key and no figure go here.
3. **OpenCode Go** — nothing to enter if OpenCode is signed in on this machine: the plugin falls
   back to the credential in `~/.local/share/opencode/auth.json`. `opencodeApiKey` is needed only
   when that sign-in is missing (`oc_s…`, from the OpenCode console).
4. **Antigravity (Gemini)** — nothing to enter if the `agy` CLI is installed and signed in. The
   plugin runs `agy -p /usage --output-format json` (at most once a minute, shared by every slot on
   it) and reads `remaining_fraction` per bucket. It never installs the CLI or drives a sign-in,
   and `/usage` spends no tokens. If it is missing or signed out the slot's card names which of the
   two it is; the row reads `Not configured`, never 0%.
5. **Per slot**, choose a subscription. `Not tracked` is the off state — there is no separate
   enable switch anywhere, so a slot is tracking exactly when it names a kind. A slot left on
   `Not tracked` draws nothing and borrows no figures. **Nothing in the card has to be filled in
   first**: the allowance defaults to the vendor's figure and is editable, and the renewal day is
   a fallback that a provider's own reset overrides. The picker is the only field marked
   required, because a tracked slot cannot exist without a subscription named.
   Allowance defaults: $150 for Token Pass, none for OpenCode Go, $20 nominal for Codex and
   Antigravity — and note the field is **hidden** on those last two, because neither provider
   prices its plan, so a figure there cannot change any reading. Do not tell a user to enter a
   Codex or Antigravity allowance; there is no control for it.
   **OpenCode Go has no default** because its percentage is of a per-model limit the endpoint
   does not name, and the weekly window that drives the headline is measured against a different
   cap than the monthly one, so entering a monthly limit produces no dollar estimate — the row
   shows the share only. Codex reports a bare percentage too, so its allowance is nominal and
   never shown as money. Antigravity reports a Google plan's remaining share and no price, so its
   allowance is nominal in the same way.

The slot fields live in the plugin's own store, not the host settings schema, and are edited on
the plugin's settings page as one collapsible card per slot. Only `gatewayApiKey` and
`opencodeApiKey` are declarative, so those are the only two keys `bb plugin config` knows.

Neither key needs to be created for this plugin: use the ones bb already calls these services
with. Never ask for or print a key value. A Vercel **gateway** key cannot read the team billing
period as an account figure, but `/v1/credits` does return the pass's own `token_pass.resets_at`,
so the configured renewal day is a fallback for that slot rather than its only source.

## What each source can and cannot do

- **Vercel**: `/v1/credits` is authoritative, and `token_pass` is the part that describes the
  pass — `remaining` and `resets_at`. Read it. `balance` and `total_used` beside it describe the
  whole AI Gateway pool and `total_used` is a **lifetime** figure, so it is the last resort, not
  the first: the row once read the pool total, clamped it to a monthly allowance, and pinned at
  100% while the pass had $29.23 of $150 left. Spend is `allowance - token_pass.remaining`,
  clamped at zero for a topped-up pass. `/v1/report?provider=token-pass` supplies the daily
  shape and stands in for the total only when `token_pass` is absent. It also returns **402**
  outright while the gateway balance is negative, so an empty report is normal and must not
  blank a row whose balance answered. The percentage is always `spend / the slot's configured
  allowance`, never a constant. The chart's last point is pinned to the row's figure, so a
  lagging report cannot contradict the headline.
- **OpenCode**: `/usage` returns `rolling`, `weekly` and `monthly` percentages plus the exact
  `resetsAt` for each. There is **no history and no dollar spend**; `/usage/history`, `/credits`,
  `/ledger`, `/limits` and every similar path 404. Its line is one point by nature.
  `weekly` drives the headline (falling back to `monthly`); `rolling` never does, because a
  five-hour window is not a period. Each percentage is of its **own** cap, not of the monthly
  one — live readings showed `weekly 36` above `monthly 32`, impossible under a shared
  denominator. A key discovered in `~/.local/share/opencode/auth.json` is tried only after the
  configured key is rejected: measured here, that file's `sk-h…` value returns 401 from `/usage`
  while the `oc_s…` key returns 200, so it can rescue a machine whose settings key is stale but
  must never displace a working one.
- Auth split: `/usage` accepts only `Authorization: Bearer`, never `X-Api-Key`, and wants a
  browser `User-Agent`. `/models` accepts either.
- **Codex**: read through BB, not through OpenAI. `bb.sdk.system.usageLimits({ providerId:
  'codex' })` returns the plan's own quota, which `provider-codex` fetches from
  `chatgpt.com/backend-api/wham/usage` — the endpoint the Codex client itself uses. The response
  is `used_percent` per window plus each window's `reset_at`, so the percentage is
  plan-authoritative and no allowance has to be guessed.
  **Setup is required**: `bb plugin enable provider-codex` and a Codex sign-in, both done on BB's
  **Settings → Providers** page. Without them `usageLimits` returns no entry for the id and the
  slot reads `Unavailable` — never 0%, because an unknown balance is not an empty one.
  To say *which* step is missing the plugin also reads `bb.sdk.system.providerStates()`, asked only
  when the quota did not answer, and puts the answer in `SlotSnapshot.hint`: CLI not installed,
  signed out, sign-in expired, CLI too old, or an error message from the provider. Every branch
  names Settings → Providers. The plugin never installs the CLI or drives a login — the SDK exposes
  neither (`providerStates` is read-only, and the sign-in flag is literally
  `internal_DO_NOT_USE_guidedSignIn`), and BB owns provider setup.
  Note that `providerStates()` omits a provider that has not registered at all, so an absent entry
  means the setup is incomplete without saying which part; that case names both.
  The response carries **no spend and no history**: windows only, so the chart is a single marker.
  A plan publishes a five-hour window and a weekly one; the slot reports the window whose reset
  is furthest out (the one that runs out at renewal) and draws the rest beneath it. Those are
  **nested** — the 5-hour cap is 20% of the monthly limit, the weekly cap 50% — so each is shown
  against its own cap ("9 of 20"), never as a bare percentage that would read as a share of the
  month.
  Because it reports a percentage and no dollars, the row prints the share and never a money
  figure.

- **Antigravity (Gemini)**: the quota is behind the OAuth token the `agy` CLI holds, so the
  plugin runs `agy -p /usage --output-format json` rather than calling Google itself. The JSON
  envelope carries `command.data.groups[].buckets[]`, each with a `remaining_fraction` and a
  `reset_time`; the row shows `1 - remaining_fraction` as the percentage, which makes it the
  provider's own number rather than a token count divided by a guessed ceiling. The **weekly**
  window drives the headline (longest reset, so the one that runs out at renewal); the five-hour
  window is listed beside it. Two traps: a bucket whose `reset_time` is `1970-01-01` is a
  placeholder for a model group the account has never used, so it is dropped rather than drawn as
  a permanent 0% window; and the CLI writes a log file per run (`~/.gemini/antigravity-cli/log`,
  91k files and 1.3 GB on this machine), so the invocation passes `--log-file` into the temp
  directory. The answer is cached for 60s and shared by every Antigravity slot — do not run the
  CLI per slot. It reports no spend and no history, so the row prints the share, never money, and
  the chart shows one marker. Missing CLI → `Unreadable` with an install hint; signed-out CLI →
  `Not configured` with a sign-in hint. The plugin never installs the CLI or drives a sign-in,
  and `/usage` spends no tokens.

## When a subscription shows no data

| State | Meaning | Fix |
| --- | --- | --- |
| `Not configured` | A needed credential is missing, or the provider rejected it | Add or replace the key |
| `Off` | The slot is on `Not tracked`, or it stores a kind this build no longer offers (a stale `claude` from an earlier install) | Pick one of the four subscriptions for it |
| `Unreadable` | A read failed — 5xx, network, or an unreadable response | Refresh; the key is not the problem |

For the Vercel gateway only a **401** means a bad key, and a 403 is `Unreadable` — do not tell a
user to re-enter a key the provider merely refused. OpenCode is different: it answers 401 for a
key sent in the wrong header as well as a bad one, so both 401 and 403 there mean `Not
configured`. An unreadable response is never shown as $0 spent — that would read as an
untouched allowance.

## Caveats worth stating

- Percentages are per subscription, so two lines both at 50% do not mean equal headroom.
- A quiet period and a dead source are different, and the panel distinguishes them with
  `No spend since …`.
- OpenCode on another machine is invisible only if it uses a different subscription; the usage
  endpoint is account-level, unlike reading a local `opencode.db`, which this plugin deliberately
  does not do.
