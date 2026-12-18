# Provider Meter

A compact sidebar meter for tracked AI subscription allowances and live output
speed. Enable the plugin to show the meter; disable the plugin to remove it.
Each row shows the subscription provider's remaining allowance as a ring or
segmented bar, its percentage left, and its live tokens per second from the
local Otari gateway. Hover the meter to swap live speed for the provider's
Average over the last minute.

Provider Meter is independent of Subscription Pace and owns its own subscription
slots, settings, and sidebar footer placement. Configure slots from the plugin's
settings page. There is no navigation panel or left sidebar item.

## Development

```sh
npm test
npm run typecheck
npm run build
```

Install the local plugin directory with `bb plugin install <path>` and reload it
with `bb plugin reload provider-meter`.
