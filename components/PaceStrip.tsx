import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRpc, useSettings } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from '../server.js';
import type { SlotSnapshot, Snapshot } from '../collector.js';
import { usePortalScopeProps } from '../lib/portal-scope.js';
import { Icon } from './ui/icon.js';
import { providerLabel, type LiveRateProvider } from '../live-rate.js';
import { formatLiveRate, useLiveRate } from './useLiveRate.js';

/**
 * The always-on pace strip: one ring per readable subscription, and almost no
 * words.
 *
 * This used to be a sidebar-footer disclosure, which meant two clicks before
 * the only fact it carries was visible — and bb keeps one disclosure open
 * across every plugin, so opening anything else closed it. It is an app overlay
 * now, so bb mounts it once per window outside the route layout and it stays put
 * across navigation, and a content script hides bb's own footer row, which frees
 * the space it occupies.
 *
 * The cost of hiding that row was accepted deliberately: the Settings, mobile
 * app and bug-report buttons and the other plugins' footer icons go with it.
 * They remain reachable from the command palette and the plugin panels.
 *
 * The panel already carries every number a row can justify — dollars, the
 * projected hit day, the nested windows, the period dates — and repeating any of
 * it here would make this a second dashboard that has to be read rather than
 * seen. So a ring carries one fact: how much of that subscription's allowance is
 * **left**. The percentage beside it is the same fact as a number, for the
 * reader who wants to be sure of an arc.
 *
 * **The arc is the remaining share**, as in the Fireworks and Token Pass widgets
 * this follows: a full ring is an untouched allowance, an empty one is a spent
 * one. The opposite convention — filling as spend accumulates — would leave a
 * rarely used subscription drawn as an almost-empty circle, which at this size
 * reads as a broken icon rather than as good news.
 *
 * **Colour is a universal traffic light**, not the provider's chart colour:
 * green with more than half left and no forecast overspend, yellow with less
 * than half left or forecast to run out before its reset, red with 20% or less
 * left, including spent. Provider colours still identify the lines in the
 * panel, but in a row of rings they would read as decoration rather than as a
 * level.
 *
 * A subscription that cannot be read is listed by name rather than drawn: an
 * empty ring means "spent", and saying that about a source that failed is the
 * one lie this widget could tell.
 *
 * An empty (spent) allowance is hidden from the resting rows so they stay an
 * at-a-glance list of what is still worth spending. A second hover control
 * reveals them on demand — invisible until the card is hovered, like refresh.
 */

/**
 * How often the strip re-reads.
 *
 * Thirty minutes, matching what the widget promises a reader: recent figures
 * without asking. The collector's own 60-second cache means a poll after this
 * gap is always a fresh measurement, and two windows polling near each other
 * share one, so this costs no extra provider round trips. A poll while the
 * window is hidden is skipped — nobody is reading it, and waking a machine to
 * measure spend is spend.
 */
const REFRESH_MS = 30 * 60 * 1000;

/**
 * Below this the sidebar is a rail: one column of icons, with no room for a
 * name, a ring and a percentage. The strip hides rather than squashing, and the
 * rail's own glyph still opens the panel.
 */
const MIN_WIDTH = 180;

/**
 * How often to confirm the strip is portalled into the column bb is showing.
 *
 * bb swaps the whole panel — desktop panel, mobile drawer, and a remount on some
 * navigation changes — so a portal into the old node would render into a
 * detached tree and simply disappear. React cannot tell us that, and a
 * MutationObserver over the whole body would wake on every streamed token, so
 * this is one cheap lookup every two seconds instead.
 */
const HOST_CHECK_MS = 2000;

/** Ring geometry, in the SVG's own units, so the stroke scales with the size. */
const VIEW = 96;
const RADIUS = 40;
const STROKE = 14;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * The column the strip renders into: the sidebar card's own content stack.
 *
 * Not the sidebar root. bb puts its whole panel — rail, card, and the window
 * chrome around them — in one grid, and the row beneath the card is where that
 * chrome lives, so a strip appended to the root lands *below* the dark card
 * rather than inside it: full column width, transparent background, and reading
 * as part of the window rather than as part of the sidebar. Appending to the
 * flex column the thread list scrolls in puts it inside the card, under the
 * list and above the rail's settings glyph, which is where a level belongs.
 *
 * That column is found from its scrolling child rather than by repeating bb's
 * class list, so a utility rename cannot mis-target it: `[data-sidebar="content"]`
 * is the thread list, and its parent is the stack the strip joins. There is no
 * plugin API for this slot, so the lookup still depends on bb's markup and is
 * worth re-reading when the host changes its sidebar — but a selector that stops
 * matching fails visibly (nothing renders) rather than portalling somewhere
 * plausible.
 */
const CONTENT_REGION = '[data-sidebar="content"]';

/**
 * Where the strip renders: the sidebar's bottom row, which is the footer's own
 * cell.
 *
 * The card column was the previous anchor and it left a gap. bb's sidebar is a
 * two-row grid — the card, then a `auto` row holding the footer — and the footer
 * is a disclosure the content script hides. A hidden footer still reserves its
 * row, so the strip sat at the bottom of the *card* and the row beneath it
 * stayed empty: a visible band of sidebar below the widget, which is what this
 * fixes. Appending into the footer's own cell makes that row size to the strip
 * and leaves the widget flush with the sidebar's bottom edge, with only its own
 * margin as inset.
 *
 * Found from `[data-sidebar="footer"]` rather than by counting grid children,
 * so it does not depend on which row bb puts the rail in. If bb ever renders the
 * row without that marker the card column is still a sound anchor — the strip
 * then sits inside the card rather than under it, which is the previous, still
 * legible, layout.
 */
const FOOTER_ROW = '[data-sidebar="footer"]';

/**
 * The bottom-row cell in the panel bb is actually showing.
 *
 * bb renders a desktop panel and a mobile drawer from the same component, and a
 * closed one stays in the tree: the off-canvas desktop panel keeps its width but
 * is moved off the left edge, and a closed drawer is zero-width. Picking the
 * first match would therefore portal into a row nobody can see, so the best
 * candidate is chosen by geometry — on screen and wide enough first, then wide
 * enough, then anything, so that the strip's own visibility test decides rather
 * than a hidden node winning the lookup.
 */
function findSidebarBody(): HTMLElement | null {
  const resolves = (selector: string) =>
    Array.from(document.querySelectorAll<HTMLElement>(selector))
      .map(match => match.parentElement)
      .filter((row): row is HTMLElement => row !== null);
  const candidates = resolves(FOOTER_ROW);
  const rows = candidates.length > 0 ? candidates : resolves(CONTENT_REGION);
  const usable = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    return { wide: rect.width >= MIN_WIDTH, onScreen: rect.left + rect.width > 0 };
  };
  let wideOnly: HTMLElement | null = null;
  for (const row of rows) {
    const { wide, onScreen } = usable(row);
    if (wide && onScreen) return row;
    if (wide) wideOnly ??= row;
  }
  return wideOnly ?? rows[0] ?? null;
}

/**
 * Where to render, and whether the sidebar is wide enough to render into.
 *
 * A portal into the sidebar's own DOM rather than a fixed-position box measured
 * against it: bb already lays that column out as a flex column, so placing the
 * strip at the end of it puts the strip at the bottom and shrinks the thread list
 * by exactly the strip's height with no arithmetic, no viewport-relative
 * offsets, and nothing to recalculate on resize or on the framed window chrome.
 * The one thing CSS cannot decide is whether the column is wide enough to be
 * worth drawing in, which is what the observer reads.
 */
function useSidebarHost(): { host: HTMLElement | null; visible: boolean } {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    let attempts = 0;
    let retry: number | null = null;
    let check: number | null = null;
    let observer: ResizeObserver | null = null;
    let disposed = false;

    const measure = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect();
      // A rail is too narrow for a row, and an off-canvas panel is off-screen.
      const wide = rect.width >= MIN_WIDTH;
      const onScreen = rect.left + rect.width > 0;
      setVisible(wide && onScreen);
    };

    const attach = () => {
      if (disposed) return;
      const body = findSidebarBody();
      if (body === null) {
        // bb paints the sidebar in the same pass as its overlays, but a plugin
        // frontend reload can land first. Forty quarter-seconds covers either
        // and stops on its own.
        if (attempts++ < 40) retry = window.setTimeout(attach, 250);
        return;
      }
      setHost(body);
      measure(body);
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => measure(body));
        observer.observe(body);
      }
    };

    const reattachIfDetached = () => {
      if (disposed) return;
      const body = findSidebarBody();
      if (body === null) return;
      if (body !== host) {
        // Disconnect first: the observer being replaced must not keep the old
        // node alive or report into a stale closure.
        observer?.disconnect();
        observer = null;
        setHost(current => (current === body ? current : body));
        measure(body);
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(() => measure(body));
          observer.observe(body);
        }
        return;
      }
      measure(body);
    };

    attach();
    check = window.setInterval(reattachIfDetached, HOST_CHECK_MS);
    return () => {
      disposed = true;
      if (retry !== null) window.clearTimeout(retry);
      if (check !== null) window.clearInterval(check);
      observer?.disconnect();
    };
  }, [host]);

  return { host, visible };
}

/**
 * The snapshot, refreshed every half hour — or on demand from the hover action.
 *
 * The half-hourly read asks with `refresh: false`, which lands on the collector's
 * cache whenever anything else has just filled it, and the server's own
 * 60-second window bounds the rest. A poll this far apart is always past that
 * window, so it measures again without needing to demand a refresh — and
 * demanding one would make two open windows take turns bypassing a cache that
 * exists to keep the providers from being asked twice. The hover action is the
 * one case that does ask with `refresh: true`: the reader pressed a button that
 * says “refresh”, so an unchanged cached answer would be a lie.
 */
function useSnapshot() {
  const rpc = useRpc<typeof rpcContract>();
  const settings = useSettings();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Secrets are readable only on the server, so any change to the visible values
  // is enough to justify refetching rather than diffing each setting.
  const settingsKey = JSON.stringify(settings.values ?? {});
  // Only the newest read may write state, so a slow poll cannot overwrite a
  // manual refresh that landed after it (or the reverse).
  const newestRead = useRef(0);
  const alive = useRef(true);
  const manualInFlight = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setFailed(false);
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      const read = ++newestRead.current;
      rpc.call('getSnapshot', { refresh: false })
        .then(result => {
          if (!active || read !== newestRead.current) return;
          setSnapshot(result as Snapshot);
          setFailed(false);
        })
        .catch(() => { if (active && read === newestRead.current) setFailed(true); });
    };
    load();
    const timer = window.setInterval(load, REFRESH_MS);
    // Coming back to a window that has been open for hours should not wait for
    // the next tick to say something current.
    document.addEventListener('visibilitychange', load);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [rpc, settingsKey]);

  const refresh = useCallback(() => {
    if (manualInFlight.current) return;
    manualInFlight.current = true;
    setRefreshing(true);
    const read = ++newestRead.current;
    rpc.call('getSnapshot', { refresh: true })
      .then(result => {
        if (!alive.current || read !== newestRead.current) return;
        setSnapshot(result as Snapshot);
        setFailed(false);
      })
      .catch(() => { if (alive.current && read === newestRead.current) setFailed(true); })
      .finally(() => {
        manualInFlight.current = false;
        if (alive.current) setRefreshing(false);
      });
  }, [rpc]);

  return { snapshot, failed, refreshing, refresh };
}

/**
 * Whether the row is in trouble: over the limit, or forecast to be before the
 * reset. The same test the panel's header counts with, so a ring that leaves
 * green and the number that says "needs attention" always agree.
 */
const inTrouble = (slot: SlotSnapshot): boolean =>
  slot.usedPercent !== null && (slot.usedPercent >= 100 || slot.hitDay !== null);

/** The displayed remaining share, shared by the row, ring and strip's sort order. */
const remainingPercent = (slot: SlotSnapshot): number =>
  Math.max(0, 100 - (slot.usedPercent ?? 0));

const usd = (value: number): string =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);

/** What a dollar-only row says instead of "N% left". */
const dollarOnlyText = (slot: SlotSnapshot): string => {
  if (slot.remainingUsd !== null) return `${usd(slot.remainingUsd)} left`;
  if (slot.spentUsd !== null) return `${usd(slot.spentUsd)} spent`;
  return '—';
};

type RingState = 'good' | 'watch' | 'critical';

/**
 * Which shape a row draws its remaining share as: the default ring, or the
 * wider segmented bar in the `stripStyle` setting.
 */
type StripStyle = 'rings' | 'segmented';

/**
 * Remaining-share bands with the pace forecast as a second reason to watch.
 * Red is a hard low-allowance floor (including spent); yellow covers the middle
 * band and anything projected to run out early; green means comfortable.
 */
function ringState(slot: SlotSnapshot): RingState {
  const remaining = remainingPercent(slot);
  if (remaining <= 20) return 'critical';
  if (remaining <= 50 || inTrouble(slot)) return 'watch';
  return 'good';
}

const RING_COLOR: Record<RingState, string> = {
  good: 'var(--success)',
  watch: 'var(--warning)',
  critical: 'var(--destructive)',
};

const RING_TEXT: Record<RingState, string> = {
  good: 'var(--foreground)',
  watch: 'var(--warning-text)',
  critical: 'var(--destructive-text, var(--destructive, #dc2626))',
};

/**
 * One subscription's ring.
 *
 * `usedPercent` is a share of that subscription's own allowance, which is the
 * unit the whole plugin works in — so a ring three-quarters full means the same
 * thing beside Vercel's $150 pass and beside OpenCode's per-model limit, and
 * comparing two rings is comparing two answers to the same question.
 */
function Ring({ slot }: { slot: SlotSnapshot }) {
  if (slot.usedPercent === null) {
    // No share means no arc and no traffic-light colour: draw only a neutral
    // track, so the ring cannot be mistaken for a spent allowance.
    return (
      <svg
        width={16}
        height={16}
        viewBox={`0 0 ${VIEW} ${VIEW}`}
        aria-hidden
        style={{ display: 'block', flexShrink: 0 }}
      >
        <circle
          cx={VIEW / 2}
          cy={VIEW / 2}
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.18}
          strokeWidth={STROKE}
        />
      </svg>
    );
  }
  const used = Math.max(0, Math.min(100, slot.usedPercent));
  const remaining = 100 - used;
  // Every ring uses the same green/yellow/red scale, so its colour means the
  // same thing beside any provider and the provider palette stays on the chart.
  const state = ringState(slot);
  const color = RING_COLOR[state];
  const arc = remaining / 100;
  return (
    <svg
      width={16}
      height={16}
      viewBox={`0 0 ${VIEW} ${VIEW}`}
      aria-hidden
      style={{ display: 'block', flexShrink: 0 }}
    >
      {/* The track is always drawn, so a spent ring still reads as a ring.
          With no remaining arc to carry the colour, a spent track turns red
          itself: leaving it neutral would hide the one ring that is certainly
          in trouble. */}
      <circle
        cx={VIEW / 2}
        cy={VIEW / 2}
        r={RADIUS}
        fill="none"
        stroke={arc === 0 ? color : 'currentColor'}
        strokeOpacity={arc === 0 ? 0.4 : 0.18}
        strokeWidth={STROKE}
      />
      {arc > 0 ? (
        <circle
          cx={VIEW / 2}
          cy={VIEW / 2}
          r={RADIUS}
          fill="none"
          stroke={color}
          strokeWidth={STROKE}
          // A rounded cap on a zero-length arc paints a dot that reads as a tiny
          // amount left, so nothing is drawn at all when there is none.
          strokeLinecap={arc >= 1 ? 'butt' : 'round'}
          transform={`rotate(-90 ${VIEW / 2} ${VIEW / 2})`}
          strokeDasharray={`${CIRCUMFERENCE * arc} ${CIRCUMFERENCE}`}
        />
      ) : null}
    </svg>
  );
}

/**
 * One subscription's remaining share as a segmented bar — a row of ticks like
 * the heartbeat bars on an Uptime Kuma status page.
 *
 * The ticks are the same fact as the ring — what is left of this allowance —
 * drawn wide enough to use the empty stretch between a subscription name and
 * its percentage. Each tick is a fixed share of the allowance, lit from the
 * left in the ring's traffic light; any remaining share lights at least one
 * tick, so a small positive figure never reads as empty. A spent bar dims
 * every tick in red, as a spent ring does, rather than leaving a neutral empty
 * row.
 */
const SEGMENTS = 20;

function SegmentedBar({ slot }: { slot: SlotSnapshot }) {
  if (slot.usedPercent === null) {
    // A dollar-only row has no share to light ticks with: draw the neutral
    // track only, matching the ring above.
    return (
      <span
        aria-hidden
        className="flex h-2.5 min-w-10 flex-1 items-stretch gap-px"
        style={{ color: 'var(--foreground)' }}
      >
        {Array.from({ length: SEGMENTS }, (_, index) => (
          <span
            key={index}
            data-pace-tick=""
            className="min-w-0 flex-1 rounded-[1px]"
            style={{ background: 'color-mix(in oklab, currentColor 18%, transparent)' }}
          />
        ))}
      </span>
    );
  }
  const remaining = Math.max(0, Math.min(100, remainingPercent(slot)));
  const state = ringState(slot);
  const color = RING_COLOR[state];
  const lit = remaining <= 0 ? 0 : Math.max(1, Math.ceil((remaining / 100) * SEGMENTS));
  const dim = remaining <= 0
    ? `color-mix(in oklab, ${color} 40%, transparent)`
    : 'color-mix(in oklab, currentColor 18%, transparent)';
  return (
    <span
      aria-hidden
      className="flex h-2.5 min-w-10 flex-1 items-stretch gap-px"
      style={{ color: 'var(--foreground)' }}
    >
      {Array.from({ length: SEGMENTS }, (_, index) => (
        <span
          key={index}
          data-pace-tick=""
          data-lit={index < lit ? '' : undefined}
          className="min-w-0 flex-1 rounded-[1px]"
          style={{ background: index < lit ? color : dim }}
        />
      ))}
    </span>
  );
}

interface LiveReading {
  missing: boolean;
  tokensPerSecond: number;
  averageTokensPerSecond: number;
}

function liveReadingFor(
  providerId: string,
  snapshot: ReturnType<typeof useLiveRate>,
): LiveReading {
  const missing = snapshot.failed || snapshot.snapshot === null;
  const provider = (snapshot.snapshot?.providers ?? [])
    .find(entry => entry.providerId === providerId);
  return {
    missing,
    tokensPerSecond: provider?.tokensPerSecond ?? 0,
    averageTokensPerSecond: provider?.averageTokensPerSecond ?? 0,
  };
}

/**
 * The live speed sits at the right edge of a provider's row. Its live value
 * reserves three digits so ticking rates do not move the layout; hovering adds
 * the word Average before the minute value without moving the bar below.
 */
function LiveValue({ reading }: { reading: LiveReading }) {
  const active = !reading.missing && reading.tokensPerSecond > 0.05;
  const averageActive = !reading.missing && reading.averageTokensPerSecond > 0.05;
  const liveText = reading.missing ? '— tok/s' : formatLiveRate(reading.tokensPerSecond);
  const averageText = reading.missing
    ? '— tok/s'
    : formatLiveRate(reading.averageTokensPerSecond);
  return (
    <span
      className="flex shrink-0 items-baseline justify-end gap-1 whitespace-nowrap tabular-nums"
      title={reading.missing
        ? 'Live token speed and recent average are unavailable.'
        : `Live ${liveText}; average over the last minute ${averageText}`}
    >
      <span
        className="hidden group-hover/live:inline"
        style={{ color: 'var(--muted-foreground)' }}
      >
        Average
      </span>
      <span
        data-live-rate=""
        className="group-hover/live:hidden w-[9ch] text-right font-medium"
        style={{ color: active ? 'var(--foreground)' : 'var(--muted-foreground)' }}
      >
        <span data-live-live="">{liveText}</span>
      </span>
      <span
        className="hidden group-hover/live:inline w-[9ch] text-right font-medium"
        style={{ color: averageActive ? 'var(--foreground)' : 'var(--muted-foreground)' }}
      >
        <span data-live-average="">{averageText}</span>
      </span>
    </span>
  );
}

/**
 * One subscription block: name and live speed on the first line, then a ring
 * with its percentage (single line) or a full-width segmented bar and its
 * percentage (two lines). The reset date is deliberately absent. It is a second
 * fact per row and it turns four glanceable lines into a small table, which is
 * the panel's job — and the two rings it would most help compare are the two
 * the panel's rows already put side by side.
 */
function Row({
  slot,
  style,
  live,
}: {
  slot: SlotSnapshot;
  style: StripStyle;
  live: ReturnType<typeof useLiveRate>;
}) {
  const dollarOnly = slot.usedPercent === null;
  const state = ringState(slot);
  const remaining = remainingPercent(slot);
  const reading = liveReadingFor(slot.kind, live);
  const text = dollarOnly ? dollarOnlyText(slot) : `${remaining.toFixed(0)}% left`;
  const percentage = (
    <span
      className="shrink-0 tabular-nums font-medium"
      // The number follows the ring's traffic light, so a single glance at
      // the figure and the arc gives the same verdict. A dollar-only row has
      // no share verdict, so its money text stays neutral.
      style={{ color: dollarOnly ? 'var(--foreground)' : RING_TEXT[state] }}
    >
      {text}
    </span>
  );
  if (style === 'segmented') {
    return (
      <span
        data-live-provider={slot.kind}
        title={dollarOnly ? text : undefined}
        className="flex flex-col gap-0.5 text-[11px] leading-tight"
      >
        <span className="flex min-h-4 items-center gap-1.5">
          <span
            className="min-w-0 flex-1 truncate"
            style={{ color: 'var(--muted-foreground)' }}
          >
            {slot.label}
          </span>
          <LiveValue reading={reading} />
        </span>
        <span className="flex min-h-4 items-center gap-1.5">
          <SegmentedBar slot={slot} />
          {percentage}
        </span>
      </span>
    );
  }
  return (
    <span
      data-live-provider={slot.kind}
      title={dollarOnly ? text : undefined}
      className="flex min-h-4 items-center gap-1.5 text-[11px] leading-tight"
    >
      <Ring slot={slot} />
      <span
        className="min-w-0 flex-1 truncate"
        style={{ color: 'var(--muted-foreground)' }}
      >
        {slot.label}
      </span>
      <LiveValue reading={reading} />
      {percentage}
    </span>
  );
}

/** A live-rate row for a provider with no tracked subscription slot beside it. */
function LiveOnlyRow({
  providerId,
  label,
  reading,
}: {
  providerId: string;
  label: string;
  reading: LiveReading;
}) {
  return (
    <span
      data-live-provider={providerId}
      className="flex min-h-4 items-center gap-1.5 text-[11px] leading-tight"
    >
      <span
        className="min-w-0 flex-1 truncate"
        style={{ color: 'var(--muted-foreground)' }}
      >
        {label}
      </span>
      <LiveValue reading={reading} />
    </span>
  );
}

const ACTION_BUTTON = 'flex size-5 shrink-0 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-opacity duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';
const ACTION_ROW = 'flex items-center justify-end gap-1 overflow-hidden transition-opacity duration-150';
const ACTION_ROW_RESTING = 'h-0 opacity-0 group-hover/strip:h-5 group-hover/strip:opacity-100 focus-within:h-5 focus-within:opacity-100';

/**
 * The strip itself.
 *
 * The card is not a link or button: Provider Meter is an at-a-glance widget
 * with no panel to open. Enable the plugin to show it, disable the plugin to
 * remove it, and configure slots from the plugin's settings page.
 *
 * Refresh and reveal stay invisible until the card is hovered or the control
 * is focused, so the resting widget is still only rows and numbers — no
 * permanent chrome for occasional actions.
 *
 * The controls expand into their own row above the card instead of floating
 * over its top-right corner. bb clips the footer cell at its top edge, so an
 * overhanging button would be cut off. A real row stays inside the host and
 * never covers a provider name, live rate or percentage.
 */
function Strip({
  snapshot,
  failed,
  refreshing,
  onRefresh,
  style,
}: {
  snapshot: Snapshot | null;
  failed: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  style: StripStyle;
}) {
  const live = useLiveRate();
  const [revealHidden, setRevealHidden] = useState(false);
  // Highest remaining share first, so the healthiest allowance is at the top;
  // ties keep their configured slot order.
  const readable = (snapshot?.slots ?? [])
    .filter(slot => slot.status === 'ok')
    .sort((a, b) => {
      const aDollar = a.usedPercent === null;
      const bDollar = b.usedPercent === null;
      if (aDollar !== bDollar) return aDollar ? 1 : -1;
      if (aDollar) return a.index - b.index;
      return remainingPercent(b) - remainingPercent(a) || a.index - b.index;
    });
  // Allowances without capacity are hidden at rest: spent ones and ones whose
  // source gave no reading. Revealing puts the spent rows back in the same
  // remaining-share order, which leaves them at the bottom, and names the
  // unreadable ones. Nothing is dropped from the count, so a tracked slot with
  // no number is one hover away rather than missing from the widget.
  const spent = readable.filter(slot => slot.usedPercent !== null && remainingPercent(slot) <= 0);
  const shown = revealHidden
    ? readable
    : readable.filter(slot => slot.usedPercent === null || remainingPercent(slot) > 0);
  const unreadLabel = (snapshot?.slots ?? [])
    .filter(slot => slot.status !== 'ok' && slot.status !== 'disabled')
    .map(slot => slot.label);
  const hiddenCount = spent.length + unreadLabel.length;
  const allSpent = readable.length > 0 && spent.length === readable.length;
  // Every tracked slot owns its live row, readable or not. A tracked slot that
  // is currently unreadable or spent is hidden at rest, so drawing its live
  // rate as a live-only row would make it pop back into the widget whenever a
  // request was in flight — a slot with no capacity must stay behind the reveal
  // control. Only providers with no slot at all get their own live row.
  const trackedKinds = new Set((snapshot?.slots ?? [])
    .filter(slot => slot.status !== 'disabled')
    .map(slot => slot.kind));
  const liveProviders: LiveRateProvider[] = live.failed || live.snapshot === null
    ? []
    : live.snapshot.providers ?? [];
  const unmatchedLive = liveProviders
    .filter(provider => !trackedKinds.has(provider.providerId))
    .sort((a, b) => providerLabel(a.providerId).localeCompare(providerLabel(b.providerId)));
  const unattributed = !live.failed
    && live.snapshot !== null
    && liveProviders.length === 0
    && (live.snapshot.tokensPerSecond > 0.05 || live.snapshot.averageTokensPerSecond > 0.05)
    ? {
        providerId: 'unattributed',
        label: 'Unattributed',
        tokensPerSecond: live.snapshot.tokensPerSecond,
        averageTokensPerSecond: live.snapshot.averageTokensPerSecond,
      }
    : null;

  const notice = failed
    ? 'Provider Meter could not read its state.'
    : snapshot === null
      // Nothing tracked is not an error and has no ring to draw. Setup lives in
      // the panel; repeating it here would be the second dashboard this avoids,
      // and a strip that renders nothing at all reads as a broken plugin.
      ? 'Reading subscriptions…'
      : readable.length === 0 && unreadLabel.length === 0
        ? 'No subscription tracked'
        : null;

  return (
    <div data-pace-strip="" className="group/strip group/live relative mx-2 w-[calc(100%-1rem)] shrink-0">
      <div
        data-pace-actions=""
        className={`${ACTION_ROW} ${refreshing ? 'h-5 opacity-100' : ACTION_ROW_RESTING}`}
      >
        {hiddenCount > 0 ? (
          <button
            type="button"
            onClick={() => setRevealHidden(value => !value)}
            aria-label={revealHidden
              ? 'Hide hidden subscriptions'
              : `Show ${hiddenCount} hidden ${hiddenCount === 1 ? 'subscription' : 'subscriptions'}`}
            title={revealHidden ? 'Hide hidden subscriptions' : 'Show hidden subscriptions'}
            aria-pressed={revealHidden}
            className={ACTION_BUTTON}
          >
            <Icon name={revealHidden ? 'EyeOff' : 'Eye'} className="size-3" aria-hidden />
          </button>
        ) : null}
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label="Refresh subscriptions"
          title="Refresh subscriptions"
          className={`${ACTION_BUTTON} disabled:opacity-60`}
        >
          <Icon
            // BB's icon set has RotateCcw, not RefreshCw: an unknown name falls
            // back to Zap (a lightning bolt), which is not a refresh symbol.
            name="RotateCcw"
            className={`size-3 ${refreshing ? 'animate-spin' : ''}`}
            aria-hidden
          />
        </button>
      </div>
      <div
        data-pace-rows=""
        className="flex w-full flex-col gap-1 bg-transparent px-2 pt-1.5 pb-4 text-left"
      >
        {notice !== null ? (
          <span className="text-[11px] leading-tight" style={{ color: 'var(--muted-foreground)' }}>
            {notice}
          </span>
        ) : shown.length > 0 ? (
          shown.map(slot => <Row key={slot.index} slot={slot} style={style} live={live} />)
        ) : allSpent && !revealHidden ? (
          <span className="text-[11px] leading-tight" style={{ color: 'var(--muted-foreground)' }}>
            All allowances spent
          </span>
        ) : null}
        {unmatchedLive.map(provider => (
          <LiveOnlyRow
            key={provider.providerId}
            providerId={provider.providerId}
            label={providerLabel(provider.providerId)}
            reading={{
              missing: false,
              tokensPerSecond: provider.tokensPerSecond,
              averageTokensPerSecond: provider.averageTokensPerSecond,
            }}
          />
        ))}
        {unattributed !== null ? (
          <LiveOnlyRow
            providerId={unattributed.providerId}
            label={unattributed.label}
            reading={{
              missing: false,
              tokensPerSecond: unattributed.tokensPerSecond,
              averageTokensPerSecond: unattributed.averageTokensPerSecond,
            }}
          />
        ) : null}
        {notice === null && revealHidden && unreadLabel.length > 0 ? (
          <span className="text-[10px] leading-tight" style={{ color: 'var(--muted-foreground)' }}>
            {`No reading: ${unreadLabel.join(', ')}`}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The overlay entry point bb mounts.
 *
 * Renders into the sidebar card, not the page: the host's overlay container
 * offers no chrome or position of its own, and the sidebar is the place the
 * reader expects a level to be, beside the threads it belongs to.
 *
 * The wrapper takes its attributes from `usePortalScopeProps` because the
 * portal leaves the subtree bb scoped this plugin's stylesheet to. Without them
 * every class on the strip is inert and the widget degrades to unstyled text, so
 * they are required rather than decorative.
 *
 * Its width and layout are inline for two reasons. The row it joins is a flex
 * container, so a plain div shrinks to its content there and the strip drew
 * itself at 182px inside a 267px sidebar. And the scope attributes are matched
 * as ancestors, so a utility class on this element would not apply to the
 * element itself — the one case where a class cannot be used is the node that
 * carries the attribute.
 *
 * In the rail placement this host is the sidebar's bottom grid cell, whose row
 * keeps the settings cog's height even when the strip has only one or two rows
 * left. The strip hugs the bottom of that cell with a 16px bottom inset, which
 * puts its last row's centre 24px above the row's bottom edge — the same line
 * the 48px cog cell centres its button on — so the two stay level as rows are
 * revealed and the row grows upward.
 */
export function PaceStrip() {
  const { host, visible } = useSidebarHost();
  const { snapshot, failed, refreshing, refresh } = useSnapshot();
  const settings = useSettings();
  const scopeProps = usePortalScopeProps();
  const picked = settings.values?.stripStyle;
  // 'gauge' was the value before it was named: treat a stored one as segmented.
  const style: StripStyle = picked === 'segmented' || picked === 'gauge' ? 'segmented' : 'rings';

  if (host === null || !visible) return null;
  return createPortal(
    <div
      data-provider-meter-strip=""
      style={{
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'flex-end',
      }}
      {...scopeProps}
    >
      <Strip snapshot={snapshot} failed={failed} refreshing={refreshing} onRefresh={refresh} style={style} />
    </div>,
    host,
  );
}
