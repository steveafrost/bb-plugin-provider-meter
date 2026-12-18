import type { PluginContentScriptContext } from '@get-bb/plugin-sdk/app';

/**
 * Hides bb's sidebar footer row.
 *
 * The pace strip is an app overlay, and bb's footer row is the strip of chrome
 * at the bottom of the sidebar that held the plugin's own footer item, the
 * built-in Settings / mobile / report-bug buttons, and every other plugin's
 * icons. Drawing the strip in addition to that row would stack two bottom bars
 * in a column that only has room for one, so the row goes and the strip takes
 * the space.
 *
 * This was chosen knowing the cost: those built-in buttons and the other
 * plugins' footer icons are not reachable from the sidebar while this plugin is
 * installed. Settings and the plugin panels are still reachable from the command
 * palette, and any plugin's own panel from its nav panel route.
 *
 * Hiding existing app-shell DOM belongs in a content script rather than an
 * always-on stylesheet: the host retains the stylesheet for the lifetime of this
 * frontend generation and runs the returned disposer on replacement, so stopping
 * or unloading the plugin restores the footer without a reload.
 */

/**
 * `display: none` on the footer element only.
 *
 * Deliberately not `visibility: hidden` and not an inline style on the element:
 * display none removes it from the flex column so the sidebar body gives the
 * space to the strip, and it leaves no trace for bb to reconcile when the plugin
 * is disabled. The attribute selector is the same one bb's own sidebar tests and
 * stylesheet key off, so a bb release that renames it fails this plugin's guarded
 * assertion below rather than silently drawing two bars.
 *
 * The rail placement puts the settings cog in the same grid row as the strip's
 * footer cell, and that row grows to fit the strip when more rows are revealed.
 * The cog is centred in the row, so a growing row drags it upwards. Pinning its
 * cell to the bottom of the row keeps the cog where it sits at rest and level
 * with the strip's last row as the strip grows upward.
 */
const CSS = [
  '[data-sidebar="footer"]{display:none !important}',
  '[data-sidebar="sidebar"] > div.grid > .col-start-1.row-start-2{align-self:end !important}',
].join('');

export function mountHideFooter({ signal }: PluginContentScriptContext): VoidFunction {
  const style = document.createElement('style');
  style.dataset.providerMeter = 'hide-footer';
  style.textContent = CSS;
  document.head.appendChild(style);

  const dispose = () => style.remove();
  // The host aborts before running cleanup, so this covers both orders without
  // removing the style twice or leaving it behind.
  signal.addEventListener('abort', dispose, { once: true });
  return dispose;
}
