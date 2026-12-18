## What you get

Provider Meter puts each tracked AI subscription's remaining allowance, credit
balance, or API spend and live output speed in one compact sidebar meter. When
several threads stream at once, the live speed is the average per-stream rate of
the threads currently producing output, not their summed rate.
Enable the plugin and the meter sits in the sidebar footer; disable the plugin
to remove it. Each provider gets one row: a ring or segmented bar shows what is
left and its percentage, while live tokens per second shows whether it is
producing output now. There is no separate Live label or dot; 0 tok/s means
idle. Hovering the meter swaps the live speed for the provider's Average over
the last minute.

Provider Meter configures its own slots and settings, independent of
Subscription Pace. There is no navigation panel or sidebar icon.

## Providers and setup

Provider Meter tracks up to five slots across 10 provider kinds:

| Kind | What it reads | Needs a key? |
| --- | --- | --- |
| Vercel Token Pass | AI Gateway pass balance (`token_pass`) and daily report | Gateway key, auto-discovered |
| OpenCode Go | Usage percentage from the usage endpoint | API key, auto-discovered |
| ChatGPT / Codex | BB's signed-in Codex provider | No key in this plugin |
| Antigravity (Gemini) | `agy` CLI `/usage` report | No key in this plugin |
| OpenRouter | Credit pool (`total_credits`/`total_usage`) or key spending limit | OpenRouter key, auto-discovered |
| DeepSeek | USD account balance (balance only) | DeepSeek key, auto-discovered |
| Moonshot AI | USD available balance (balance only) | Moonshot AI key, auto-discovered |
| Fireworks AI | USD credit balance from the reverse-engineered gRPC gateway (balance only) | Fireworks key, auto-discovered |
| Anthropic Claude API | Daily USD cost report | **Admin API key** (`sk-ant-admin...`) |
| OpenAI API | Daily USD costs report | **Admin API key** (`sk-admin-...`) |

### Keys that need a specific kind of credential

- Anthropic Claude API reads `/v1/organizations/cost_report`, which requires
  an Anthropic **Admin API key** (`sk-ant-admin...`). A regular Anthropic API
  key cannot read organization costs and reports unavailable with that hint.
- OpenAI API reads `/v1/organizations/costs`, which requires an OpenAI
  **Admin API key** (`sk-admin-...`). A regular OpenAI API key cannot read
  organization costs and reports unavailable with that hint.
- Fireworks AI uses the reverse-engineered TLS gRPC endpoint
  `gateway.fireworks.ai:443` (`gateway.Gateway/ListAccounts` then
  `GetBalance`). It is **not a documented public API** and may change or stop
  working without notice.
- DeepSeek reports a balance only. It reads the USD entry; if only CNY is
  reported, the row reports unavailable and names CNY rather than converting.
- Moonshot AI reports a balance only; its balance docs state the balance is in
  USD. Fireworks reports a balance only in USD. OpenRouter reports a credit
  pool, not a renewal period, and uses its own `total_credits` as the
  denominator.
- Anthropic and OpenAI report daily USD spend and no limit. They show dollars
  spent until you enter an allowance in the slot; then they show a percentage
  of that allowance. Balance-only providers show dollars left until you enter
  an optional top-up or budget; then they also show a percentage of it. A
  negative reported balance stays truthful as debt in the snapshot and can
  show over 100% used; the strip clamps only its drawn share.

### Keys discovered automatically vs needing a paste

A stored secret in the plugin's settings always answers first. When no secret
is stored, the plugin reads standard places on this machine:

- Vercel AI Gateway: `~/.config/vercel/ai-gateway.env`
  (`VERCEL_TOKEN_PASS_API_KEY`) and `~/.pi/agent/auth.json`
  (`vercel-ai-gateway`).
- OpenCode: `~/.config/opencode/.env` (`OPENCODE_GO_API_KEY`) and
  `~/.local/share/opencode/auth.json` (`opencode*` entries).
- OpenRouter: `OPENROUTER_API_KEY` and Pi auth `openrouter`.
- DeepSeek: `DEEPSEEK_API_KEY` and Pi auth `deepseek`.
- Moonshot AI: `MOONSHOT_API_KEY` and Pi auth `moonshot`.
- Fireworks AI: `FIREWORKS_API_KEY` and Pi auth `fireworks`.
- Anthropic: `ANTHROPIC_ADMIN_KEY`, an `ANTHROPIC_API_KEY` only when it starts
  with `sk-ant-admin`, and Pi auth `anthropic` only when it starts with
  `sk-ant-admin`.
- OpenAI: `OPENAI_ADMIN_KEY`, an `OPENAI_API_KEY` only when it starts with
  `sk-admin`, and Pi auth `openai` only when it starts with `sk-admin`.

Pi auth entries are read only when their `type` is `api_key`; oauth entries are
ignored. Paste a key in the plugin's secret settings when it is not in one of
those places. Anthropic and OpenAI Admin keys usually need to be pasted or
placed in an admin environment variable because ordinary API keys cannot read
their cost endpoints.

### Providers skipped and why

Google Gemini, xAI, Groq, Mistral AI, and Together AI were evaluated and left
out: none publishes a usage or credits endpoint that a normal account key can
read. Adding a manual figure for them would not be a measurement.

## Live token rate

Token speed estimates generated model output from streaming text and reasoning
chunks at four characters per token. The live figure covers the last two
seconds; the average covers up to the last minute. Each thread is measured on
its own, and the overall figure is the arithmetic mean of the rates of threads
currently producing output. Idle threads stay out of the mean. A provider group
uses the same rule. Attribution reads the local
Otari gateway's in-flight requests using its master key from the environment or
Otari's own .env file. Otari is a separate local service; gauges still work
without it. With no gateway connection, a running stream appears as Unattributed
and a failed live read shows a dash instead of zero.
