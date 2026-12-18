## What you get

Provider Meter shows each tracked AI subscription's remaining allowance, credit
balance, or API spend and live output speed in one compact sidebar meter.
Enable it and the meter sits in the sidebar footer; disable it to remove it.
Each provider gets one row: a ring or segmented bar shows its percentage left;
live tokens per second shows output now (0 means idle). When a provider
publishes several quota windows, the row uses the window with the highest used
percentage, the limit you are most likely to hit next. Hovering swaps live
speed for that provider's Average over the last minute.

Slots and settings live in this plugin, independent of Subscription Pace. There
is no navigation panel or sidebar icon.

## Providers and setup

Up to five slots, each set to one of 10 kinds:

- **Vercel Token Pass**: AI Gateway pass balance (`token_pass`) and daily
  report. Gateway key, auto-discovered.
- **OpenCode Go**: usage percentage. API key, auto-discovered.
- **ChatGPT / Codex**: BB's signed-in Codex provider. No key here.
- **Antigravity (Gemini)**: the signed-in `agy` CLI `/usage` report. No key.
- **OpenRouter**: credit pool (`total_credits`/`total_usage`) or a key
  spending limit. OpenRouter key, auto-discovered.
- **DeepSeek**: USD balance only. DeepSeek key, auto-discovered.
- **Moonshot AI**: USD balance only. Moonshot AI key, auto-discovered.
- **Fireworks AI**: USD credit balance only, from the reverse-engineered gRPC
  gateway at `gateway.fireworks.ai:443` (**not a documented public API**).
  Fireworks key, auto-discovered.
- **Anthropic Claude API**: daily USD cost report. Needs an **Admin API key**
  (`sk-ant-admin...`).
- **OpenAI API**: daily USD costs report. Needs an **Admin API key**
  (`sk-admin-...`).

Anthropic (`/v1/organizations/cost_report`) and OpenAI
(`/v1/organizations/costs`) need an Admin key; a regular key reports
unavailable.

DeepSeek, Moonshot AI and Fireworks report balances only. DeepSeek is read in
USD; a CNY-only balance reports unavailable rather than converting. Anthropic
and OpenAI report daily USD spend with no limit. Cost and balance rows show
dollars until you enter an allowance (or optional top-up/budget) in the slot,
then a percentage too. A negative reported balance stays truthful as debt; the
strip clamps only its drawn share. OpenRouter reports a credit pool, not a
renewal period, and divides by its own `total_credits`.

### Automatic key discovery

A stored secret in the plugin's settings always answers first. With no secret
stored, the plugin reads:

- Vercel: `~/.config/vercel/ai-gateway.env` (`VERCEL_TOKEN_PASS_API_KEY`) and
  `~/.pi/agent/auth.json` (`vercel-ai-gateway`).
- OpenCode: `~/.config/opencode/.env` (`OPENCODE_GO_API_KEY`) and
  `~/.local/share/opencode/auth.json`.
- OpenRouter, DeepSeek, Moonshot AI, Fireworks AI: the `OPENROUTER_API_KEY`,
  `DEEPSEEK_API_KEY`, `MOONSHOT_API_KEY` and `FIREWORKS_API_KEY` environment
  variables, then the matching Pi auth entry.
- Anthropic: `ANTHROPIC_ADMIN_KEY`, or an admin-prefixed `ANTHROPIC_API_KEY` or
  Pi auth entry.
- OpenAI: `OPENAI_ADMIN_KEY`, or an admin-prefixed `OPENAI_API_KEY` or Pi auth
  entry.

Pi auth entries count only when `type` is `api_key`; oauth entries are ignored.
Anthropic and OpenAI Admin keys usually need pasting or an admin env var.

Google Gemini, xAI, Groq, Mistral AI and Together AI were left out: none
publishes a usage or credits endpoint a normal account key can read.

## Live token rate

Token speed estimates generated output from streaming text and reasoning chunks
at four characters per token: the last two seconds for live, up to a minute for
the average. Each thread is measured separately, and the overall figure is the
mean rate of threads currently producing output; idle threads are excluded. A
provider group uses the same rule. Attribution reads the local Otari gateway's
in-flight requests with its master key. Otari is a separate local service;
gauges still work without it. Without it a running stream appears as
Unattributed, and a failed live read shows a dash instead of zero.
