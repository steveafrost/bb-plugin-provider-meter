## What you get

Provider Meter puts each tracked AI subscription's remaining allowance and live
output speed in one compact sidebar meter. Each provider gets one row: a ring or
segmented bar shows what is left and its percentage, while live tokens per
second shows whether it is producing output now. There is no separate Live label
or dot; 0 tok/s means idle. Hovering the meter swaps the live speed for the
provider's Average over the last minute.

Click the meter to open the Provider Meter panel. The panel charts each
subscription against its own allowance, forecasts renewal, and shows the
details behind each row. Provider Meter configures its own slots and settings,
independent of Subscription Pace.

## Providers and setup

Provider Meter tracks up to five slots across Vercel Token Pass, OpenCode Go,
ChatGPT / Codex, and Antigravity (Gemini). It shares no tracked state with
Subscription Pace, so configure the subscriptions you want in Provider Meter's
settings.

- Vercel Token Pass needs a Vercel AI Gateway key entered in the plugin.
- OpenCode Go reads a key from the plugin or the existing OpenCode sign-in on
  this machine.
- ChatGPT / Codex reads BB's signed-in Codex provider.
- Antigravity (Gemini) runs the signed-in agy CLI's /usage report. The agy CLI
  is a separate install.

## Live token rate

Token speed estimates generated model output from streaming text and reasoning
chunks at four characters per token. The live figure covers the last two
seconds; the average covers up to the last minute. Attribution reads the local
Otari gateway's in-flight requests using its master key from the environment or
Otari's own .env file. Otari is a separate local service; gauges still work
without it. With no gateway connection, a running stream appears as Unattributed
and a failed live read shows a dash instead of zero.
