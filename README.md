# Provider Meter

A compact sidebar meter for tracked AI subscription allowances and live output
speed. Each row shows the subscription provider's remaining allowance as a ring
or segmented bar, its percentage left, and its live tokens per second from the
local Otari gateway. Hover the meter to swap live speed for the provider's
Average over the last minute. Click the meter to open the panel.

Provider Meter is independent of Subscription Pace and owns its own subscription
slots, settings, panel, and sidebar footer placement.

## Development

```sh
npm test
npm run typecheck
npm run build
```

Install the local plugin directory with `bb plugin install <path>` and reload it
with `bb plugin reload provider-meter`.
