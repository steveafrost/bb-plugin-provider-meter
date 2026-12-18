declare const __BB_PLUGIN_ID__: string | undefined;

/**
 * The attributes a portalled node needs so bb's plugin CSS still applies.
 *
 * `bb plugin build` scopes every utility this plugin emits to
 * `:where([data-bb-plugin="provider-meter"], [data-bb-plugin-root]:not([data-bb-plugin]))`,
 * and the host serves a narrowed stylesheet whose scope is
 * `[data-bb-plugin-scope-provider-meter]` instead. Every one of those
 * selectors names an *ancestor*, so a portal that leaves the plugin's own
 * subtree matches none of them and silently loses each class it sets — the
 * strip rendered at its content width with no radius until this existed.
 *
 * bb's own app renders its portalled overlays through the same three
 * attributes, and the plugin registry ships that code as `@bb/portal-scope`.
 * It is vendored rather than imported because a plugin bundle cannot reach into
 * the app, and the id has to come from the build: `bb plugin build` defines
 * `__BB_PLUGIN_ID__`, so the value cannot drift from the manifest that scoped
 * the stylesheet in the first place. A build that defines no id still yields a
 * usable root, just without the plugin-specific arms.
 *
 * `data-bb-portaled-overlay` is not a CSS hook: it marks the node as owning an
 * overlay so host styling aimed at plugin content does not read it as the
 * plugin's own root.
 */
type PortalScopeProps = {
  'data-bb-portaled-overlay': '';
  'data-bb-plugin-root': '';
  'data-bb-plugin'?: string;
  [scopeAttribute: `data-bb-plugin-scope-${string}`]: '' | undefined;
};

/**
 * This plugin's id, as bb derives it from the package name.
 *
 * `bb plugin build` defines `__BB_PLUGIN_ID__` from the manifest, which is what
 * the served bundle uses, so the two cannot drift apart in a real install. The
 * literal covers the contexts that run this file without that build — vitest
 * above all, where the global is undefined and a missing id would silently
 * unscope the portal while every assertion about markup still passed.
 */
const FALLBACK_PLUGIN_ID = 'provider-meter';

export function usePortalScopeProps(): PortalScopeProps {
  const pluginId =
    typeof __BB_PLUGIN_ID__ === 'string' && __BB_PLUGIN_ID__.length > 0
      ? __BB_PLUGIN_ID__
      : FALLBACK_PLUGIN_ID;
  const props: PortalScopeProps = {
    'data-bb-portaled-overlay': '',
    'data-bb-plugin-root': '',
  };
  if (pluginId !== undefined) {
    props['data-bb-plugin'] = pluginId;
    // The narrowed stylesheet keys on this one, so a portal that sets only the
    // two documented attributes matches the slow stylesheet and not the fast
    // one. Both are set and neither is redundant while the host serves either.
    props[`data-bb-plugin-scope-${pluginId}`] = '';
  }
  return props;
}