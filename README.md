# Provider Meter

A compact sidebar meter for tracked AI subscription allowances, credit balances,
API spend, and live output speed. Enable the plugin to show the meter; disable
the plugin to remove it. Each row shows the provider's remaining allowance or
balance as a ring or segmented bar, its percentage when a denominator exists,
and its live tokens per second from the local Otari gateway. When several threads
stream at once, the live speed is the average per-stream rate of the threads
currently producing output, not their summed rate. Hover the meter to swap live
speed for the provider's Average over the last minute.

When a provider publishes several quota windows, the row uses the window with
the highest used percentage — the limit you are most likely to hit next.

Provider Meter is independent of Subscription Pace and owns its own subscription
slots, settings, and sidebar footer placement. Configure slots from the plugin's
settings page. There is no navigation panel or left sidebar item.

## Providers and setup

The catalogue covers 10 provider kinds across five slots:

| Kind | Reading | Key requirement |
| --- | --- | --- |
| Vercel Token Pass | Pass balance and daily report | Gateway key, auto-discovered |
| OpenCode Go | Usage percentage | API key, auto-discovered |
| ChatGPT / Codex | BB's Codex provider quota | No key in this plugin |
| Antigravity (Gemini) | `agy` CLI `/usage` report | No key in this plugin |
| OpenRouter | Credit pool or key spending limit | OpenRouter key, auto-discovered |
| DeepSeek | USD balance (balance only) | DeepSeek key, auto-discovered |
| Moonshot AI | USD available balance (balance only) | Moonshot AI key, auto-discovered |
| Fireworks AI | USD credit balance (balance only, reverse-engineered gRPC) | Fireworks key, auto-discovered |
| Anthropic Claude API | Daily USD cost report | **Admin API key** (`sk-ant-admin...`) |
| OpenAI API | Daily USD costs report | **Admin API key** (`sk-admin-...`) |

Anthropic Claude API and OpenAI API need Admin API keys; regular API keys
cannot read organization cost reports. Fireworks AI reads the
reverse-engineered `gateway.fireworks.ai:443` gRPC balance endpoint, which is
not a documented public API and may change. DeepSeek, Moonshot AI, and
Fireworks are balance-only providers; Anthropic and OpenAI report daily USD
spend without a limit unless you enter an allowance in the slot. DeepSeek
reads USD only and reports a CNY-only balance as unavailable rather than
converting it. Negative reported balances stay truthful as debt; only the
drawn share is clamped.

### Automatic key discovery and pasting

The plugin checks its stored secret settings first, then discovers keys from:

- `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `MOONSHOT_API_KEY`,
  `FIREWORKS_API_KEY`, `ANTHROPIC_ADMIN_KEY`, `OPENAI_ADMIN_KEY`.
- `ANTHROPIC_API_KEY` only when it starts with `sk-ant-admin`;
  `OPENAI_API_KEY` only when it starts with `sk-admin`.
- `~/.config/vercel/ai-gateway.env` (`VERCEL_TOKEN_PASS_API_KEY`).
- `~/.config/opencode/.env` (`OPENCODE_GO_API_KEY`) and
  `~/.local/share/opencode/auth.json`.
- `~/.pi/agent/auth.json` `api_key` entries for `vercel-ai-gateway`,
  `openrouter`, `deepseek`, `moonshot`, `fireworks`, `anthropic` (admin prefix
  only), and `openai` (admin prefix only).

Paste a key in the plugin's secret settings when it is not found in those
places. Anthropic and OpenAI Admin keys generally need to be pasted or placed
in an Admin environment variable.

### Skipped providers

Google Gemini, xAI, Groq, Mistral AI, and Together AI were evaluated and
skipped: none publishes a usage or credits endpoint that a normal account key
can read.

## Development

```sh
npm test
npm run typecheck
npm run build
```

Install the local plugin directory with `bb plugin install <path>` and reload it
with `bb plugin reload provider-meter`.
