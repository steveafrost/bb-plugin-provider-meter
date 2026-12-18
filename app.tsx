import { useCallback, useEffect, useState } from 'react';
import { definePluginApp, useRpc, useSettings } from '@get-bb/plugin-sdk/app';
import { SlotSettingsSection } from './components/SlotSettings.js';
import type { rpcContract } from './server.js';
import type { SlotSnapshot, Snapshot } from './collector.js';
import { CombinedChart } from './components/CombinedChart.js';
import { SlotRow } from './components/SlotRow.js';
import { PaceStrip } from './components/PaceStrip.js';
import { mountHideFooter } from './hide-footer.js';

function useSnapshot() {
  const rpc = useRpc<typeof rpcContract>();
  const settings = useSettings();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  // Secrets are readable only on the server, so any change to the visible
  // values is enough to justify refetching rather than diffing each setting.
  const settingsKey = JSON.stringify(settings.values ?? {});

  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailed(false);
    rpc.call('getSnapshot', { refresh: refresh > 0 })
      .then(result => { if (active) setSnapshot(result as Snapshot); })
      .catch(() => { if (active) setFailed(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [rpc, settingsKey, refresh]);

  return { snapshot, loading, failed, refresh: useCallback(() => setRefresh(n => n + 1), []) };
}

/**
 * First-run setup, spelled out for whoever just installed this.
 *
 * Four steps at most, and the honest ordering is: one optional paste, then pick
 * subscriptions. Two of the three providers need nothing at all here — Codex
 * reads BB's own provider sign-in, and OpenCode works from the credential it
 * already stores on this machine — so presenting both keys as required was the
 * previous version's real defect, and it is what made setup feel like work. The
 * Vercel key has no local file or environment variable this plugin can find, so
 * it is the one thing that genuinely has to be pasted, once.
 */
function SetupSteps() {
  const steps = [
    {
      title: 'Vercel Token Pass: paste the AI Gateway key once',
      detail: 'The vck_ key, in the key field above the slots. This is the only provider that needs '
        + 'anything pasted — there is no local file this plugin can read it from.',
    },
    {
      title: 'Codex: nothing to do here',
      detail: 'It reads your plan’s quota through BB’s own Codex provider. Sign in on BB’s Providers '
        + 'page if you have not already; nothing goes in this plugin.',
    },
    {
      title: 'OpenCode Go: nothing to do if OpenCode is signed in',
      detail: 'It reads OpenCode’s usage percentage, using the credential OpenCode already stores on '
        + 'this machine. Paste the OpenCode key only if that sign-in is missing.',
    },
    {
      title: 'Pick a subscription in a slot',
      detail: 'All five slots are yours to fill, and a slot can be emptied again by setting it back '
        + 'to “Not tracked”. The row shows a percentage and its reset date as soon as one is picked.',
    },
  ];
  return (
    <div className="rounded-lg border border-dashed border-border px-4 py-6">
      <h2 className="text-sm font-medium">Set up subscription tracking</h2>
      <p className="mt-1 text-xs text-muted-foreground">
        One optional key, then pick a subscription. Two of the three providers need no setup at all,
        and the key stays on this machine.
      </p>
      <ol className="mt-4 space-y-3">
        {steps.map((step, i) => (
          <li key={step.title} className="flex gap-3">
            <span
              aria-hidden
              className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium tabular-nums"
            >
              {i + 1}
            </span>
            <span className="min-w-0">
              <span className="block text-sm">{step.title}</span>
              <span className="block text-xs text-muted-foreground">{step.detail}</span>
            </span>
          </li>
        ))}
      </ol>
      <p className="mt-4 text-xs text-muted-foreground">
        Find the key field under Tools → Provider Meter → Settings, above the slots.
      </p>
    </div>
  );
}

/**
 * Why a tracked subscription has no line.
 *
 * The chart can only draw a percentage. Naming the reason beside the slot is
 * what turns "my subscription is missing" into "it needs a number".
 */
const UNPLOTTED_REASON: Partial<Record<SlotSnapshot['status'], string>> = {
  unauthenticated: 'credential missing or rejected',
  unavailable: 'could not be read this time',
};

function PacePage() {
  const { snapshot, loading, failed, refresh } = useSnapshot();
  const slots = snapshot?.slots ?? [];
  const overall = snapshot?.overall ?? null;
  const readable = slots.filter(slot => slot.status === 'ok');
  // Tracked, but with no percentage to plot. Built from every non-disabled slot
  // rather than from `readable`: the commonest case is a plan whose figure has
  // not been entered, and that slot is not `ok`, so filtering on `readable`
  // would silently omit exactly the subscription the reader is looking for.
  const unplotted = slots
    .filter(slot => slot.status !== 'disabled' && slot.usedPercent === null)
    .map(slot => `${slot.label} (${UNPLOTTED_REASON[slot.status] ?? 'nothing to plot'})`);

  return (
    // min-h-0 is what lets this column shrink inside the host pane; without it a
    // flex child keeps its content height and the overflow never engages, so the
    // bottom of the panel is simply unreachable.
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border flex w-full max-w-5xl flex-col gap-6 px-4 pb-10 pt-4 md:px-6 md:pt-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Provider Meter</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {overall === null || overall.readable === 0
              ? 'Nothing readable yet.'
              : overall.attention === 0
                ? `${overall.readable} of ${overall.configured} tracked subscriptions readable, none in trouble.`
                // Two different counts govern two different words: the noun
                // agrees with the number readable, the verb with the number in
                // trouble. Pluralising only the verb printed "1 of 1 readable
                // subscriptions needs attention".
                : `${overall.attention} of ${overall.readable} readable ${overall.readable === 1 ? 'subscription' : 'subscriptions'} ${overall.attention === 1 ? 'needs' : 'need'} attention.`}
          </p>
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          className="rounded-md border border-border px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground disabled:opacity-60"
        >
          {loading ? 'Reading…' : 'Refresh'}
        </button>
      </header>

      {failed ? (
        <p role="alert" className="rounded-md border border-border px-3 py-2 text-sm text-[var(--warning-text)]">
          The plugin could not read its own state. Try Refresh; if it persists, check the plugin logs.
        </p>
      ) : null}

      {loading && !snapshot ? (
        <div
          role="status"
          className="rounded-lg border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground"
        >
          Reading subscriptions…
        </div>
      ) : null}

      {!loading && snapshot && overall !== null && overall.readable === 0 ? <SetupSteps /> : null}

      {overall !== null && overall.readable > 0 ? (
        <section className="rounded-lg border border-border p-4">
          {/* No combined percentage. It used to sit here as a weighted mean of
              per-slot percentages, weighted by allowance — but OpenCode reports
              a percentage of a per-model limit the plugin cannot read, so its
              weight was invented and the headline carried that error. A count of
              subscriptions in trouble stood here next, and it went too: the
              header already says how many need attention, and the rows below say
              which. What is left is the chart, and it claims nothing on its own. */}
          <CombinedChart slots={readable} />
          {unplotted.length > 0 ? (
            // The chart can only draw a slot that reports a percentage. Printing
            // the names it left out stops a tracked subscription from silently
            // vanishing from the graph, which reads as "nothing to see here".
            <p className="mt-2 text-xs text-muted-foreground">
              Not on the chart: {unplotted.join(', ')}.
            </p>
          ) : null}

          <p className="mt-2 text-xs text-muted-foreground">
            Each line is a percentage of its own plan, which is the only unit Vercel (dollars)
            and OpenCode (a percentage) can be compared in. There is no combined total: the
            two plans&rsquo; allowances are not the same kind of number, so weighting one
            against the other would be arithmetic on a guess.
          </p>
        </section>
      ) : null}

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold">Subscriptions</h2>
        {slots.map(slot => <SlotRow key={slot.index} slot={slot} />)}
        {!loading && slots.length === 0 ? (
          <p className="text-sm text-muted-foreground">No subscriptions configured.</p>
        ) : null}
      </section>
      </div>
    </div>
  );
}

// A namespaced declared icon rather than a BB icon name: an unknown name renders
// as the surface's generic glyph with no error, so the plugin points at its own
// mark in the manifest's `bb.branding.experimental_icons`.
export const METER_ICON = 'provider-meter/meter';

export default definePluginApp(app => {
  app.slots.navPanel({
    id: 'provider-meter',
    title: 'Provider Meter',
    icon: METER_ICON,
    path: 'provider-meter',
    component: PacePage,
  });
  // Hides bb's own sidebar footer row, so the strip below takes its place.
  // Styling app-shell DOM this plugin does not own belongs in a content script:
  // the host keeps it for this frontend generation and runs its disposer when
  // the plugin stops, which is what makes the row come back without a reload.
  app.contentScripts.register({ id: 'hide-sidebar-footer', mount: mountHideFooter });
  // One ring per readable subscription, always visible, and no words. The panel
  // is where the numbers that need reading live; this is the glance that says
  // whether to open it at all, so it repeats none of them.
  //
  // An app overlay rather than a sidebar footer disclosure: a disclosure is
  // click-to-open and bb keeps only one open across every plugin, so the figure
  // was two clicks and one other plugin away.
  app.slots.experimental_appOverlay({
    id: 'provider-meter',
    component: PaceStrip,
  });
  // The host renders every declarative descriptor as one flat row, so per-slot
  // disclosure has to be ours. The two API keys stay declarative, above this
  // section: the host owns their secret storage and `bb plugin config` keeps
  // working on them, neither of which the slot fields need.
  app.slots.settingsSection({
    id: 'slots',
    title: 'Slots',
    description: 'Each slot is one subscription. Expand a slot to change what it measures.',
    component: SlotSettingsSection,
  });
});
