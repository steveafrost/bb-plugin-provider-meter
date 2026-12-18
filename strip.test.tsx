// @vitest-environment jsdom
import { act, cleanup, fireEvent } from '@testing-library/react';
import { loadPluginApp, mountPluginContentScripts, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlotSnapshot, Snapshot } from './collector.js';

/**
 * The pace strip, rendered the way bb renders it — through the real
 * registration, not by mounting `PaceStrip` directly, so the test fails if the
 * registration is dropped rather than if the component merely stops being used.
 *
 * What it has to get right is narrower than the panel's: a ring for every
 * readable subscription, the remaining share of each, and no invented reading
 * for one that could not be read. Everything else belongs in the panel.
 *
 * The strip portals into the sidebar's bottom row, so each test builds the one
 * piece of sidebar markup it relies on: a grid cell holding `[data-sidebar="footer"]`,
 * which is the row the strip takes over. Measuring is stubbed because jsdom has
 * no layout — `getBoundingClientRect` returns zeros — and the strip hides itself
 * under 180px rather than trying to draw a name and a percentage into a rail.
 */

const WIDTH = 260;

let sidebar: HTMLDivElement;

beforeEach(() => {
  // bb's shape: a two-row grid, the card on top and the footer's row beneath it.
  // The content script hides the footer, and the strip renders into the row it
  // leaves behind so the widget sits flush with the sidebar's bottom edge.
  sidebar = document.createElement('div');
  sidebar.className = 'relative min-w-0 flex-1';
  sidebar.getBoundingClientRect = () =>
    ({ left: 0, width: WIDTH, height: 800, top: 0, bottom: 800, right: WIDTH, x: 0, y: 0,
      toJSON: () => ({}) }) as DOMRect;
  const footer = document.createElement('div');
  footer.dataset.sidebar = 'footer';
  sidebar.appendChild(footer);
  document.body.appendChild(sidebar);
});

afterEach(() => {
  cleanup();
  sidebar.remove();
  vi.useRealTimers();
});

const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}`;

const slot = (over: Partial<SlotSnapshot> & { index: number }): SlotSnapshot => ({
  kind: 'vercel-token-pass',
  label: 'Vercel Token Pass',
  source: 'vercel-gateway',
  status: 'ok',
  allowanceUsd: 150,
  allowanceEntered: false,
  periodWindow: null,
  percentOfAllowance: true,
  usedPercent: 20,
  spentUsd: 30,
  remainingUsd: 120,
  ratePercentPerDay: 1,
  rateBasis: 'recent',
  projectedPercent: 28,
  hitDay: null,
  periodStart: '2026-11-20',
  periodEnd: day(6),
  renewal: '2026-12-20',
  resetsAt: null,
  daily: [{ day: day(6), percent: 20 }],
  windows: [],
  lastSpendDay: day(6),
  staleSince: null,
  historyRefused: false,
  hint: null,
  ...over,
});

const snapshot = (slots: SlotSnapshot[]): Snapshot => {
  const readable = slots.filter(entry => entry.status === 'ok');
  return {
    slots,
    overall: {
      readable: readable.length,
      configured: slots.filter(entry => entry.status !== 'disabled').length,
      attention: readable.filter(entry =>
        entry.usedPercent !== null && (entry.usedPercent >= 100 || entry.hitDay !== null)).length,
    },
    observedAt: 1_800_000_000_000,
  };
};

/** The one app overlay this plugin registers. */
const overlay = async () => {
  const app = await loadPluginApp(() => import('./app.js'));
  const registration = app.appOverlays[0];
  if (!registration) throw new Error('the strip is not registered as an app overlay');
  return registration;
};

/**
 * Rendered into a detached container, so assertions read the portal's own output
 * rather than the host sidebar's other children.
 */
const strip = async (
  rpc: Record<string, unknown>,
  settings: Record<string, string | number | boolean> = {},
) => {
  const registration = await overlay();
  return renderSlot(
    { component: registration.component },
    {},
    {
      settings,
      // The live rate is a second RPC beside the pace snapshot; tests that are
      // not about it still need the call answered so the one-second poll does
      // not fill the log with rejections.
      rpc: {
        getLiveRate: () => ({
          tokensPerSecond: 0,
          averageTokensPerSecond: 0,
          providers: [],
          windowMs: 2_000,
          sampledAt: '2026-12-17T00:00:00.000Z',
        }),
        ...rpc,
      },
    } as never,
  );
};

/**
 * The strip is portalled into the sidebar, so its output is outside the slot's
 * own container. Everything is queried through the sidebar for that reason.
 */
const circlesIn = (element: HTMLElement) =>
  Array.from(element.querySelectorAll('svg circle'));

const stripWith = async (
  snap: Snapshot,
  settings: Record<string, string | number | boolean> = {},
) => strip({ getSnapshot: () => snap }, settings);

describe('the pace strip', () => {
  it('is registered as an app overlay, not a footer disclosure', async () => {
    // A disclosure was two clicks and was closed by any other plugin's, which is
    // the whole reason this is an overlay now.
    const app = await loadPluginApp(() => import('./app.js'));
    expect(app.appOverlays[0]?.id).toBe('provider-meter');
    expect(app.navPanels).toHaveLength(0);
    expect(app.experimentalSidebarFooterItems).toHaveLength(0);
  });

  it('registers a content script that hides bb’s footer row', async () => {
    // The strip takes the footer row's place, so the row has to go — and it has
    // to go from a content script, whose disposer the host runs when the plugin
    // stops, or the row would stay hidden after uninstalling.
    const app = await loadPluginApp(() => import('./app.js'));
    expect(app.contentScripts.map(script => script.id)).toContain('hide-sidebar-footer');

    const mounted = await mountPluginContentScripts(app, { pluginId: 'provider-meter' });
    const style = document.head.querySelector('style[data-provider-meter="hide-footer"]');
    expect(style?.textContent).toContain('[data-sidebar="footer"]');
    expect(style?.textContent).toContain('display:none');

    await mounted.lifecycle.dispose();
    expect(document.head.querySelector('style[data-provider-meter="hide-footer"]')).toBeNull();
  });

  it('states what is left, per subscription, as a number', async () => {
    // The ring is the glance; the number is there so the arc does not have to be
    // estimated. Remaining, not used: "8% left" is the fact that decides whether
    // to open the panel.
    const view = await stripWith(snapshot([slot({ index: 0, usedPercent: 92 })]));
    expect(await view.findByText('Vercel Token Pass')).toBeTruthy();
    expect(view.getByText('8% left')).toBeTruthy();
  });

  it('draws a wide segmented bar instead of rings when the strip style is segmented', async () => {
    // The segmented bar is the same remaining-share fact as the ring, drawn as a
    // row of uptime-style ticks across the free width between the name and the
    // percentage. It replaces the ring rather than sitting beside it.
    const view = await stripWith(
      snapshot([slot({ index: 0, usedPercent: 40 })]),
      { stripStyle: 'segmented' },
    );
    await view.findByText('Vercel Token Pass');
    expect(circlesIn(sidebar)).toHaveLength(0);
    const ticks = Array.from(sidebar.querySelectorAll('[data-pace-tick]'));
    expect(ticks).toHaveLength(20);
    // 60% left of 20 ticks is 12 lit, in the good-state colour.
    const lit = ticks.filter(tick => tick.hasAttribute('data-lit'));
    expect(lit).toHaveLength(12);
    expect((lit[0] as HTMLElement).style.background).toBe('var(--success)');
  });

  it('keeps rings as the default style', async () => {
    const view = await stripWith(snapshot([slot({ index: 0, usedPercent: 40 })]));
    await view.findByText('Vercel Token Pass');
    expect(circlesIn(sidebar).length).toBeGreaterThan(0);
    expect(sidebar.querySelectorAll('[data-pace-tick]')).toHaveLength(0);
  });

  it('sorts rows by highest remaining share first', async () => {
    // The widget answers "how much is left" at a glance, so the row with the
    // most left belongs at the top regardless of which slot it was configured in.
    const view = await stripWith(snapshot([
      slot({ index: 0, label: 'Vercel Token Pass', usedPercent: 90, remainingUsd: 0 }),
      slot({
        index: 1, label: 'OpenCode Go', kind: 'opencode-go', source: 'opencode-usage',
        allowanceUsd: 0, usedPercent: 20, spentUsd: null, remainingUsd: null,
      }),
      slot({
        index: 2, label: 'ChatGPT / Codex', kind: 'codex', source: 'codex-usage',
        usedPercent: 60, spentUsd: null, remainingUsd: null,
      }),
    ]));
    await view.findByText('OpenCode Go');
    const rows = Array.from(sidebar.querySelectorAll('span'))
      .map(node => node.textContent ?? '')
      .filter(text => /^\d+% left$/.test(text));
    expect(rows).toEqual(['80% left', '40% left', '10% left']);
  });

  it('draws the remaining share as the arc, so a fresh allowance is a full ring', async () => {
    // The Fireworks/Token Pass convention. Filling with spend instead would draw
    // a rarely used subscription as an almost-empty circle, which at 16px reads
    // as a broken icon rather than as good news.
    const view = await stripWith(snapshot([slot({ index: 0, usedPercent: 10 })]));
    await view.findByText('Vercel Token Pass');
    const circles = circlesIn(sidebar);
    // One track plus one arc.
    expect(circles).toHaveLength(2);
    const [drawn] = (circles[1]!.getAttribute('stroke-dasharray') ?? '').split(' ');
    expect(Number(drawn)).toBeCloseTo(2 * Math.PI * 40 * 0.9, 4);
  });

  it('draws no arc at all on a spent allowance once revealed', async () => {
    // A zero-length dash with a round cap paints a dot that reads as a tiny
    // amount left. Nothing is drawn instead; the neutral track turns red so
    // the spent ring still reads as critical rather than merely empty.
    const view = await stripWith(snapshot([slot({ index: 0, usedPercent: 100, remainingUsd: 0 })]));
    await view.findByText('All allowances spent');
    fireEvent.click(view.getByRole('button', { name: 'Show 1 hidden subscription' }));
    await view.findByText('Vercel Token Pass');
    expect(view.getByText('0% left')).toBeTruthy();
    const circles = circlesIn(sidebar);
    expect(circles).toHaveLength(1);
    expect(circles[0]!.getAttribute('stroke')).toBe('var(--destructive)');
  });

  it('uses the same green, yellow, red scale for every provider', async () => {
    // Provider chart colours make rings read as decoration, not as a level. A
    // universal traffic light — green with plenty left, yellow when low or
    // forecast to run out, red with 20% or less — means the same beside every
    // provider.
    const view = await stripWith(snapshot([
      slot({
        index: 0, kind: 'codex', label: 'ChatGPT / Codex', source: 'codex-usage',
        usedPercent: 100, spentUsd: null, remainingUsd: null,
      }),
      slot({
        index: 1, kind: 'opencode-go', label: 'OpenCode Go', source: 'opencode-usage',
        allowanceUsd: 0, usedPercent: 55, hitDay: day(9), spentUsd: null, remainingUsd: null,
      }),
      slot({ index: 2, label: 'Vercel Token Pass', usedPercent: 40 }),
    ]));
    await view.findByText('OpenCode Go');
    fireEvent.click(view.getByRole('button', { name: 'Show 1 hidden subscription' }));
    await view.findByText('ChatGPT / Codex');
    const arcs = circlesIn(sidebar)
      .filter(circle => circle.getAttribute('stroke') !== 'currentColor');
    expect(arcs).toHaveLength(3);
    // Rows sort by remaining share: healthy, watch, critical.
    expect(arcs.map(circle => circle.getAttribute('stroke'))).toEqual([
      'var(--success)',
      'var(--warning)',
      'var(--destructive)',
    ]);
    // No provider palette leaked into the rings.
    expect(arcs.every(circle => !(circle.getAttribute('stroke') ?? '').includes('#'))).toBe(true);
  });

  it('turns yellow under half left and red at twenty percent or less', async () => {
    const view = await stripWith(snapshot([
      slot({ index: 0, label: 'Plenty', usedPercent: 40 }), // 60% left
      slot({ index: 1, label: 'Watching', usedPercent: 70 }), // 30% left
      slot({ index: 2, label: 'Critical', usedPercent: 85 }), // 15% left
    ]));
    await view.findByText('Plenty');
    const arcs = circlesIn(sidebar)
      .filter(circle => circle.getAttribute('stroke') !== 'currentColor');
    expect(arcs.map(circle => circle.getAttribute('stroke'))).toEqual([
      'var(--success)',
      'var(--warning)',
      'var(--destructive)',
    ]);
  });

  it('hides spent allowances at rest and reveals them from a hover control', async () => {
    const view = await stripWith(snapshot([
      slot({ index: 0, label: 'Vercel Token Pass', usedPercent: 40 }),
      slot({
        index: 1, label: 'OpenCode Go', kind: 'opencode-go', source: 'opencode-usage',
        allowanceUsd: 0, usedPercent: 20, spentUsd: null, remainingUsd: null,
      }),
      slot({
        index: 2, label: 'ChatGPT / Codex', kind: 'codex', source: 'codex-usage',
        usedPercent: 100, spentUsd: null, remainingUsd: null,
      }),
    ]));
    await view.findByText('OpenCode Go');
    expect(view.queryByText('ChatGPT / Codex')).toBeNull();

    const reveal = view.getByRole('button', { name: 'Show 1 hidden subscription' });
    expect(reveal.getAttribute('aria-pressed')).toBe('false');
    // Hidden until hover/focus, like refresh, and outside the rows block.
    const actions = reveal.closest<HTMLElement>('[data-pace-actions]')!;
    const rows = view.getByText('OpenCode Go').closest<HTMLElement>('[data-pace-rows]')!;
    expect(actions.className).toContain('opacity-0');
    expect(actions.className).toContain('group-hover/strip:opacity-100');
    expect(actions.className).toContain('group-hover/strip:h-5');
    expect(reveal.querySelector('[data-icon="Eye"]')).not.toBeNull();
    expect(rows.contains(reveal)).toBe(false);
    expect(view.queryByRole('button', { name: /Vercel Token Pass/ })).toBeNull();

    fireEvent.click(reveal);
    expect(await view.findByText('ChatGPT / Codex')).toBeTruthy();
    expect(view.getByText('0% left')).toBeTruthy();
    const hide = view.getByRole('button', { name: 'Hide hidden subscriptions' });
    expect(hide.getAttribute('aria-pressed')).toBe('true');
    expect(hide.querySelector('[data-icon="EyeOff"]')).not.toBeNull();

    fireEvent.click(hide);
    expect(view.queryByText('ChatGPT / Codex')).toBeNull();
  });

  it('shows all allowances spent rather than a blank card', async () => {
    const view = await stripWith(snapshot([
      slot({ index: 0, label: 'Vercel Token Pass', usedPercent: 100 }),
    ]));
    expect(await view.findByText('All allowances spent')).toBeTruthy();
    expect(view.queryByText('Vercel Token Pass')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Show 1 hidden subscription' }));
    expect(await view.findByText('Vercel Token Pass')).toBeTruthy();
    expect(view.queryByText('All allowances spent')).toBeNull();
  });

  it('offers no reveal control when nothing is hidden', async () => {
    const view = await stripWith(snapshot([slot({ index: 0, usedPercent: 20 })]));
    await view.findByText('Vercel Token Pass');
    expect(view.queryByRole('button', { name: /hidden subscription/ })).toBeNull();
  });

  it('does not call a single unreadable slot spent', async () => {
    const view = await stripWith(snapshot([
      slot({ index: 0, status: 'unauthenticated', usedPercent: null, daily: [] }),
    ]));
    expect(view.queryByText('All allowances spent')).toBeNull();
    fireEvent.click(await view.findByRole('button', { name: 'Show 1 hidden subscription' }));
    expect(await view.findByText('No reading: Vercel Token Pass')).toBeTruthy();
  });

  it('names a subscription it cannot read instead of drawing an empty ring', async () => {
    // An empty ring means "spent". Drawing one for a source that failed is the
    // one lie this widget could tell, and it is also invisible: the reader would
    // see a spent subscription rather than a broken one. It is hidden at rest
    // like a spent allowance and named once the reveal control is used.
    const view = await stripWith(snapshot([
      slot({ index: 0 }),
      slot({
        index: 2, kind: 'antigravity', label: 'Antigravity (Gemini)', source: 'antigravity-usage',
        status: 'unauthenticated', usedPercent: null, spentUsd: null, remainingUsd: null, daily: [],
      }),
    ]));
    await view.findByText('Vercel Token Pass');
    expect(view.queryByText(/No reading/)).toBeNull();
    // One ring, for the one reader that answered.
    expect(sidebar.querySelectorAll('svg')).toHaveLength(1);
    fireEvent.click(view.getByRole('button', { name: 'Show 1 hidden subscription' }));
    expect(await view.findByText(/No reading: Antigravity \(Gemini\)/)).toBeTruthy();
    expect(sidebar.querySelectorAll('svg')).toHaveLength(1);
  });

  it('carries bb’s plugin scope onto the portalled root', async () => {
    // `bb plugin build` scopes every utility to [data-bb-plugin=provider-meter]
    // as an *ancestor*, so a portal that leaves the plugin's subtree matches no
    // class it sets. The strip rendered at its content width with no radius and
    // no padding when these attributes were missing, and no assertion here
    // noticed, because jsdom applies no stylesheet to measure.
    const view = await stripWith(snapshot([slot({ index: 0 })]));
    await view.findByText('Vercel Token Pass');
    const root = sidebar.querySelector<HTMLElement>('[data-provider-meter-strip]');
    expect(root?.getAttribute('data-bb-plugin-root')).toBe('');
    expect(root?.getAttribute('data-bb-portaled-overlay')).toBe('');
    expect(root?.getAttribute('data-bb-plugin')).toBe('provider-meter');
    // The narrowed stylesheet the host may serve keys on this one instead.
    expect(root?.getAttribute('data-bb-plugin-scope-provider-meter')).toBe('');
  });

  it('renders into the footer’s row, so it sits flush with the sidebar bottom', async () => {
    // The footer is hidden but still reserves its grid row, so anchoring to the
    // card column left a band of empty sidebar beneath the strip. Taking the
    // footer's own cell makes that row size to the widget instead.
    const view = await stripWith(snapshot([slot({ index: 0 })]));
    await view.findByText('Vercel Token Pass');
    const root = sidebar.querySelector<HTMLElement>('[data-provider-meter-strip]');
    expect(root?.parentElement).toBe(sidebar);
    // The footer is still there, hidden, and now holding the strip rather than
    // sitting above it.
    expect(sidebar.querySelector('[data-sidebar="footer"]')).not.toBeNull();
    // The row is a flex container, so the portal root has to fill it explicitly
    // or the strip draws itself at content width inside a much wider sidebar.
    expect(root?.style.width).toBe('100%');
  });

  it('omits an untracked slot entirely', async () => {
    // A slot on "Not tracked" is not a subscription that failed; it is one the
    // user does not have. Listing it as unreadable would invent a problem.
    const view = await stripWith(snapshot([
      slot({ index: 0 }),
      slot({ index: 1, kind: 'none', label: 'Slot 2', status: 'disabled', usedPercent: null, daily: [] }),
    ]));
    await view.findByText('Vercel Token Pass');
    expect(view.queryByText(/No reading/)).toBeNull();
    expect(view.queryByText('Slot 2')).toBeNull();
  });

  it('says so plainly when nothing is tracked, rather than drawing nothing', async () => {
    // An empty strip with no explanation reads as a broken plugin. The panel has
    // the setup steps; this says which state the plugin is in and stops.
    const view = await stripWith(snapshot([
      slot({ index: 0, kind: 'none', label: 'Slot 1', status: 'disabled', usedPercent: null, daily: [] }),
    ]));
    expect(await view.findByText('No subscription tracked')).toBeTruthy();
    expect(sidebar.querySelectorAll('svg')).toHaveLength(0);
  });

  it('carries no second fact per row', async () => {
    // A row is a ring, a name and a share. The reset date was here for one
    // iteration and it turned four glancing lines into a table — which is the
    // panel's job, and the panel already has it.
    const view = await stripWith(snapshot([slot({ index: 0, renewal: '2026-12-20' })]));
    await view.findByText('Vercel Token Pass');
    expect(view.queryByText('Dec 20')).toBeNull();
    expect(view.queryByText(/Resets|Renews/)).toBeNull();
  });

  it('reports its own failure rather than showing the last good rings', async () => {
    // A stale ring is worse than no ring: it states a level that may have changed
    // with nothing saying it is old.
    const view = await strip({ getSnapshot: () => Promise.reject(new Error('offline')) });
    expect(await view.findByText(/could not read its state/)).toBeTruthy();
    expect(sidebar.querySelectorAll('svg')).toHaveLength(0);
  });

  it('re-reads every half hour instead of only on mount', async () => {
    // The widget is always on screen, so a figure that never moves would be the
    // most confidently wrong thing in bb. Half an hour is past the collector's
    // one-minute cache, so each poll is a real measurement.
    vi.useFakeTimers();
    const getSnapshot = vi.fn(() => Promise.resolve(snapshot([slot({ index: 0 })])));
    const view = await strip({ getSnapshot });
    // Flushes the promise the first read returned inside act: `waitFor` polls on
    // the very clock this test is about to advance, so it would never settle.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(view.getByText('Vercel Token Pass')).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(29 * 60 * 1000); });
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60 * 1000); });
    expect(getSnapshot).toHaveBeenCalledTimes(2);
  });

  it('keeps the refresh control hidden until hovered or focused, and outside the rows', async () => {
    // The resting widget is only rows and numbers. A permanent refresh button
    // would add chrome to a glanceable strip; keeping it outside the rows stops
    // it from covering or becoming part of the meter content.
    const view = await stripWith(snapshot([slot({ index: 0 })]));
    const name = await view.findByText('Vercel Token Pass');
    const rows = name.closest<HTMLElement>('[data-pace-rows]')!;
    const refreshButton = view.getByRole('button', { name: 'Refresh subscriptions' });
    const actions = refreshButton.closest<HTMLElement>('[data-pace-actions]')!;
    expect(rows.contains(refreshButton)).toBe(false);
    expect(view.queryByRole('button', { name: /Vercel Token Pass/ })).toBeNull();
    expect(actions.className).toContain('opacity-0');
    expect(actions.className).toContain('h-0');
    // A supported host glyph, not RefreshCw, which falls back to a lightning bolt.
    expect(refreshButton.querySelector('[data-icon="RotateCcw"]')).not.toBeNull();
    // Named, because bb's sidebar is itself a `group`: an unnamed group-hover
    // would show the control on a hover anywhere in the sidebar.
    expect(actions.className).toContain('group-hover/strip:opacity-100');
    expect(actions.className).toContain('group-hover/strip:h-5');
    expect(actions.className).toContain('focus-within:h-5');
    expect(refreshButton.closest('.group\\/strip')).not.toBeNull();
    // The control expands into its own row inside the host above the card, so
    // bb's clip-path cannot cut it off and it never covers the rows.
    expect(rows.className).toContain('px-2');
    expect(rows.className).not.toContain('pr-6');
    expect(refreshButton.className).toContain('rounded-full');
    expect(refreshButton.className).toContain('bg-background');
    expect(refreshButton.className).not.toMatch(/absolute|bottom-full|top-1/);
    expect(actions.className).toContain('overflow-hidden');
  });

  it('asks the server to measure again when refreshed, and shows the new reading', async () => {
    // The half-hourly poll is allowed to take the collector's cached answer,
    // but a click on Refresh must bypass it: an unchanged cached figure after
    // asking for a fresh one would make the button look broken.
    const first = snapshot([slot({ index: 0, usedPercent: 20 })]);
    const second = snapshot([slot({ index: 0, usedPercent: 50 })]);
    const getSnapshot = vi.fn(({ refresh }: { refresh?: boolean }) =>
      Promise.resolve(refresh ? second : first));
    const view = await strip({ getSnapshot });
    await view.findByText('80% left');
    expect(getSnapshot).toHaveBeenCalledWith({ refresh: false });

    fireEvent.click(view.getByRole('button', { name: 'Refresh subscriptions' }));
    expect(await view.findByText('50% left')).toBeTruthy();
    expect(getSnapshot).toHaveBeenLastCalledWith({ refresh: true });
  });

  it('spins the refresh control while the measurement is in flight', async () => {
    let finish: (value: Snapshot) => void = () => {};
    const getSnapshot = vi.fn()
      .mockResolvedValueOnce(snapshot([slot({ index: 0 })]))
      .mockImplementationOnce(() => new Promise<Snapshot>(resolve => { finish = resolve; }));
    const view = await strip({ getSnapshot });
    await view.findByText('Vercel Token Pass');
    const refreshButton = view.getByRole('button', { name: 'Refresh subscriptions' }) as HTMLButtonElement;

    fireEvent.click(refreshButton);
    await vi.waitFor(() => expect(refreshButton.disabled).toBe(true));
    expect(refreshButton.querySelector('[data-icon]')?.className).toContain('animate-spin');

    await act(async () => { finish(snapshot([slot({ index: 0, usedPercent: 50 })])); });
    await view.findByText('50% left');
    expect(refreshButton.disabled).toBe(false);
  });

  it('renders into the row that is on screen, not the first one in the DOM', async () => {
    // bb renders a desktop panel and a mobile drawer from one component, and a
    // closed one stays in the tree. An off-canvas desktop panel keeps its width
    // but sits off the left edge, so picking the first match portals the strip
    // into a row nobody can see — the widget is then mounted and invisible.
    const offscreen = document.createElement('div');
    offscreen.className = 'relative min-w-0 flex-1';
    offscreen.getBoundingClientRect = () =>
      ({ left: -WIDTH, width: WIDTH, height: 800, top: 0, bottom: 800, right: 0, x: -WIDTH,
        y: 0, toJSON: () => ({}) }) as DOMRect;
    const offscreenFooter = document.createElement('div');
    offscreenFooter.dataset.sidebar = 'footer';
    offscreen.appendChild(offscreenFooter);
    // Before the visible one, which is what a portal keyed on document order hits.
    sidebar.before(offscreen);

    const view = await stripWith(snapshot([slot({ index: 0 })]));
    await view.findByText('Vercel Token Pass');
    expect(circlesIn(sidebar).length).toBeGreaterThan(0);
    expect(offscreen.querySelectorAll('svg')).toHaveLength(0);
    offscreen.remove();
  });

  it('puts the live rate beside the matching subscription row without Live chrome', async () => {
    const view = await strip({
      getSnapshot: () => snapshot([slot({
        index: 0,
        kind: 'opencode-go',
        label: 'OpenCode Go',
        source: 'opencode-usage',
        usedPercent: 53,
      })]),
      getLiveRate: () => ({
        tokensPerSecond: 128.4,
        averageTokensPerSecond: 37.2,
        providers: [{ providerId: 'opencode-go', tokensPerSecond: 128.4, averageTokensPerSecond: 37.2 }],
        windowMs: 2_000,
        sampledAt: '2026-12-17T00:00:00.000Z',
      }),
    }, { stripStyle: 'segmented' });
    const name = await view.findByText('OpenCode Go');
    const row = name.closest<HTMLElement>('[data-live-provider="opencode-go"]')!;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain('47% left');
    expect(row.querySelector('[data-pace-tick]')).not.toBeNull();
    // One provider, one row: the name is not repeated above the pace strip.
    expect(sidebar.querySelectorAll('[data-live-provider="opencode-go"]')).toHaveLength(1);
    expect(sidebar.querySelector('[data-live-tokens-per-second]')).toBeNull();
    expect(row.textContent).not.toContain('Live');

    const resting = row.querySelector<HTMLElement>('[data-live-live]')!;
    expect(resting.textContent).toBe('128 tok/s');
    expect(resting.closest('[data-live-rate]')!.className).toContain('group-hover/live:hidden');

    // Hovering replaces the live speed with the minute average in the same slot.
    const average = row.querySelector<HTMLElement>('[data-live-average]')!;
    expect(average.textContent).toBe('37 tok/s');
    expect(average.closest('.hidden')!.className).toContain('group-hover/live:inline');
    expect(row.textContent).toContain('Average');
    // Three digits plus the unit stay inside a fixed right-aligned box.
    const value = row.querySelector<HTMLElement>('[data-live-rate]')!;
    expect(value.className).toContain('w-[9ch]');
    expect(value.className).toContain('text-right');
    expect(value.parentElement?.className).toContain('tabular-nums');
    expect(row.querySelector('[title]')?.getAttribute('title'))
      .toContain('Live 128 tok/s; average over the last minute 37 tok/s');
  });

  it('shows every active provider once, sorted after the pace rows when untracked', async () => {
    const view = await strip({
      getSnapshot: () => snapshot([slot({ index: 0 })]),
      getLiveRate: () => ({
        tokensPerSecond: 64.8,
        averageTokensPerSecond: 40.8,
        providers: [
          { providerId: 'vercel-token-pass', tokensPerSecond: 24, averageTokensPerSecond: 12.4 },
          { providerId: 'opencode-go', tokensPerSecond: 50.4, averageTokensPerSecond: 41.2 },
          { providerId: 'codex', tokensPerSecond: 120, averageTokensPerSecond: 68.8 },
        ],
        windowMs: 2_000,
        sampledAt: '2026-12-17T00:00:00.000Z',
      }),
    });
    await view.findByText('80% left');
    const rows = Array.from(sidebar.querySelectorAll<HTMLElement>('[data-live-provider]'));
    expect(rows.map(row => row.dataset.liveProvider))
      .toEqual(['vercel-token-pass', 'codex', 'opencode-go']);
    expect(rows.map(row => row.querySelector('span')?.textContent))
      .toEqual(['Vercel Token Pass', 'ChatGPT / Codex', 'OpenCode Go']);
    expect(rows.map(row => row.querySelector('[data-live-live]')?.textContent))
      .toEqual(['24 tok/s', '120 tok/s', '50 tok/s']);
    expect(rows.every(row => row.querySelector('[data-live-rate]')?.className.includes('w-[9ch]')))
      .toBe(true);
  });

  it('does not pop a hidden tracked slot back in as a live-only row', async () => {
    // A tracked slot with no reading is hidden behind the reveal control. Its
    // provider still shows up in the live attribution when a request runs, and
    // drawing that as a live-only row made Vercel Token Pass reappear with a
    // tok/s figure equal to OpenCode Go's (both providers get the same
    // per-stream average). Only providers with no slot at all belong in a
    // live-only row.
    const view = await strip({
      getSnapshot: () => snapshot([
        slot({
          index: 0, label: 'Vercel Token Pass', status: 'unauthenticated',
          usedPercent: null, spentUsd: null, remainingUsd: null, daily: [], hint: 'No API key',
        }),
        slot({
          index: 1, kind: 'opencode-go', label: 'OpenCode Go', source: 'opencode-usage',
          allowanceUsd: 0, usedPercent: 53, spentUsd: null, remainingUsd: null,
        }),
      ]),
      getLiveRate: () => ({
        tokensPerSecond: 64.2,
        averageTokensPerSecond: 32.1,
        providers: [
          { providerId: 'opencode-go', tokensPerSecond: 64.2, averageTokensPerSecond: 32.1 },
          { providerId: 'vercel-token-pass', tokensPerSecond: 64.2, averageTokensPerSecond: 32.1 },
        ],
        windowMs: 2_000,
        sampledAt: '2026-12-17T00:00:00.000Z',
      }),
    });
    await view.findByText('OpenCode Go');
    expect(view.queryByText('Vercel Token Pass')).toBeNull();
    expect(sidebar.querySelector('[data-live-provider="vercel-token-pass"]')).toBeNull();
    const rows = Array.from(sidebar.querySelectorAll<HTMLElement>('[data-live-provider]'));
    expect(rows.map(row => row.dataset.liveProvider)).toEqual(['opencode-go']);
    expect(rows[0]!.querySelector('[data-live-live]')?.textContent).toBe('64 tok/s');
    expect(view.getByRole('button', { name: 'Show 1 hidden subscription' })).toBeTruthy();
  });

  it('shows 0 tok/s on an idle subscription without a Live label or dot', async () => {
    const view = await stripWith(snapshot([slot({ index: 0 })]));
    const name = await view.findByText('Vercel Token Pass');
    const row = name.closest<HTMLElement>('[data-live-provider="vercel-token-pass"]')!;
    expect(row.querySelector('[data-live-live]')?.textContent).toBe('0 tok/s');
    expect(row.querySelector('[data-live-average]')?.textContent).toBe('0 tok/s');
    expect(sidebar.querySelector('[data-live-tokens-per-second]')).toBeNull();
    expect(view.queryByText('Idle')).toBeNull();
    expect(row.textContent).not.toContain('Live');
    expect(row.querySelector('.size-1\\.5')).toBeNull();
  });

  it('shows Unattributed when a stream has no gateway provider', async () => {
    const view = await strip({
      getSnapshot: () => snapshot([slot({ index: 0 })]),
      getLiveRate: () => ({
        tokensPerSecond: 80,
        averageTokensPerSecond: 41,
        providers: [],
        windowMs: 2_000,
        sampledAt: '2026-12-17T00:00:00.000Z',
      }),
    });
    await view.findByText('80% left');
    await vi.waitFor(() => {
      const row = sidebar.querySelector<HTMLElement>('[data-live-provider="unattributed"]');
      expect(row?.querySelector('[data-live-live]')?.textContent).toBe('80 tok/s');
      expect(row?.querySelector('span')?.textContent).toBe('Unattributed');
    });
  });

  it('updates the live rate every second while the sidebar is visible', async () => {
    vi.useFakeTimers();
    let rate = 80;
    let average = 41;
    const getSnapshot = vi.fn(() => Promise.resolve(snapshot([slot({
      index: 0,
      kind: 'opencode-go',
      label: 'OpenCode Go',
      source: 'opencode-usage',
    })])));
    const getLiveRate = vi.fn(() => Promise.resolve({
      tokensPerSecond: rate,
      averageTokensPerSecond: average,
      providers: [{
        providerId: 'opencode-go',
        tokensPerSecond: rate,
        averageTokensPerSecond: average,
      }],
      windowMs: 2_000,
      sampledAt: '2026-12-17T00:00:00.000Z',
    }));
    const view = await strip({ getSnapshot, getLiveRate });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(view.getByText('80 tok/s')).toBeTruthy();
    expect(sidebar.querySelector('[data-live-average]')?.textContent).toContain('41 tok/s');
    expect(getLiveRate).toHaveBeenCalledTimes(1);

    rate = 156;
    average = 63.5;
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(view.getByText('156 tok/s')).toBeTruthy();
    expect(sidebar.querySelector('[data-live-average]')?.textContent).toContain('64 tok/s');
    expect(getLiveRate).toHaveBeenCalledTimes(2);
  });

  it('shows a dash rather than a zero rate when the live read fails', async () => {
    const view = await strip({
      getSnapshot: () => snapshot([slot({ index: 0 })]),
      getLiveRate: () => Promise.reject(new Error('offline')),
    });
    const name = await view.findByText('Vercel Token Pass');
    const row = name.closest<HTMLElement>('[data-live-provider="vercel-token-pass"]')!;
    await vi.waitFor(() => {
      expect(row.querySelector('[title]')?.getAttribute('title')).toContain('unavailable');
    });
    expect(row.querySelector('[data-live-live]')?.textContent).toBe('— tok/s');
    expect(row.querySelector('[data-live-average]')?.textContent).toBe('— tok/s');
  });

  it('hides itself in a rail rather than squashing a row into it', async () => {
    // A rail is one column of icons. The rail's own glyph still opens the panel,
    // so nothing is lost by staying out of its way.
    sidebar.getBoundingClientRect = () =>
      ({ left: 0, width: 48, height: 800, top: 0, bottom: 800, right: 48, x: 0, y: 0,
        toJSON: () => ({}) }) as DOMRect;
    const view = await stripWith(snapshot([slot({ index: 0 })]));
    // The snapshot still arrives; it is the drawing that stops.
    await vi.waitFor(() => expect(view.inspection.rpcCalls).toHaveLength(1));
    expect(view.queryByText('Vercel Token Pass')).toBeNull();
    expect(sidebar.querySelectorAll('svg')).toHaveLength(0);
  });
});
describe('dollar-only rows', () => {
  const balanceSlot = (over: Parameters<typeof slot>[0]) => slot({
    kind: 'deepseek',
    label: 'DeepSeek',
    source: 'deepseek-balance',
    usedPercent: null,
    spentUsd: null,
    remainingUsd: 49.59,
    daily: [],
    ...over,
  });

  it('shows the provider-reported remaining money and a neutral track with a title', async () => {
    const view = await stripWith(snapshot([balanceSlot({ index: 0 })]));
    await view.findByText('DeepSeek');
    expect(view.getByText('$49.59 left')).toBeTruthy();
    expect(view.getByTitle('$49.59 left')).toBeTruthy();
    expect(view.queryByText(/% left/)).toBeNull();
    const circles = circlesIn(sidebar);
    expect(circles).toHaveLength(1);
    expect(circles[0]!.getAttribute('stroke')).toBe('currentColor');
    expect(circles[0]!.getAttribute('stroke-dasharray')).toBeNull();
    expect(circles[0]!.getAttribute('stroke')).not.toContain('var(--');
  });

  it('shows dollars spent when there is no remaining balance', async () => {
    const view = await stripWith(snapshot([balanceSlot({
      index: 0,
      kind: 'anthropic',
      label: 'Anthropic Claude API',
      source: 'anthropic-cost',
      remainingUsd: null,
      spentUsd: 12.5,
    })]));
    await view.findByText('Anthropic Claude API');
    expect(view.getByText('$12.50 spent')).toBeTruthy();
    expect(view.getByTitle('$12.50 spent')).toBeTruthy();
  });

  it('shows an em dash when neither dollars figure was reported', async () => {
    const view = await stripWith(snapshot([balanceSlot({
      index: 0,
      remainingUsd: null,
      spentUsd: null,
    })]));
    await view.findByText('DeepSeek');
    expect(view.getByText('—')).toBeTruthy();
    expect(view.getByTitle('—')).toBeTruthy();
    expect(circlesIn(sidebar)).toHaveLength(1);
  });

  it('draws a neutral segmented track with no lit ticks', async () => {
    const view = await stripWith(
      snapshot([balanceSlot({ index: 0 })]),
      { stripStyle: 'segmented' },
    );
    await view.findByText('$49.59 left');
    const ticks = Array.from(sidebar.querySelectorAll<HTMLElement>('[data-pace-tick]'));
    expect(ticks).toHaveLength(20);
    expect(ticks.every(tick => !tick.hasAttribute('data-lit'))).toBe(true);
    expect(ticks[0]!.style.background).toContain('color-mix');
    expect(ticks[0]!.style.background).not.toContain('var(--success)');
  });

  it('sorts after percent rows and keeps slot order among dollar rows', async () => {
    const view = await stripWith(snapshot([
      balanceSlot({ index: 3, label: 'Late Dollar', remainingUsd: 42 }),
      slot({ index: 0, label: 'Low Percent', usedPercent: 90, remainingUsd: 15 }),
      balanceSlot({ index: 1, label: 'Early Dollar', kind: 'moonshot', source: 'moonshot-balance', remainingUsd: 7 }),
    ]));
    await view.findByText('Low Percent');
    const text = Array.from(sidebar.querySelectorAll('[data-live-provider]'))
      .map(node => node.textContent ?? '');
    const low = text.findIndex(entry => entry.includes('Low Percent'));
    const early = text.findIndex(entry => entry.includes('Early Dollar'));
    const late = text.findIndex(entry => entry.includes('Late Dollar'));
    expect(low).toBeGreaterThanOrEqual(0);
    expect(low).toBeLessThan(early);
    expect(early).toBeLessThan(late);
  });

  it('never hides a dollar-only row or counts it as spent or in trouble', async () => {
    const view = await stripWith(snapshot([
      balanceSlot({
        index: 0,
        remainingUsd: 0,
        hitDay: day(5),
      }),
      slot({
        index: 1,
        label: 'Spent Percent',
        usedPercent: 100,
        remainingUsd: 0,
      }),
    ]));
    await view.findByText('DeepSeek');
    expect(view.getByText('$0.00 left')).toBeTruthy();
    expect(view.queryByText('All allowances spent')).toBeNull();
    const circles = circlesIn(sidebar).filter(circle => circle.getAttribute('stroke') !== 'currentColor');
    // Only the hidden percent row would draw a coloured arc; the dollar row
    // stays neutral even with a hitDay set.
    expect(circles).toHaveLength(0);
    expect(view.getByRole('button', { name: 'Show 1 hidden subscription' })).toBeTruthy();
  });

  it('keeps a dollar-only row visible beside an all-spent percent row', async () => {
    const view = await stripWith(snapshot([
      balanceSlot({ index: 0 }),
      slot({ index: 1, label: 'Spent Percent', usedPercent: 100, remainingUsd: 0 }),
    ]));
    await view.findByText('DeepSeek');
    expect(view.queryByText('All allowances spent')).toBeNull();
    expect(view.queryByText('Spent Percent')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Show 1 hidden subscription' }));
    expect(await view.findByText('Spent Percent')).toBeTruthy();
  });
});
