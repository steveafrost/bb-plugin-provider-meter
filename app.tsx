import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { SlotSettingsSection } from './components/SlotSettings.js';
import { PaceStrip } from './components/PaceStrip.js';
import { mountHideFooter } from './hide-footer.js';

export default definePluginApp(app => {
  // Hides bb's own sidebar footer row, so the meter takes its place.
  app.contentScripts.register({ id: 'hide-sidebar-footer', mount: mountHideFooter });
  // The always-on sidebar meter: enable the plugin to show it, disable the
  // plugin to remove it. There is no navigation panel or sidebar icon.
  app.slots.experimental_appOverlay({
    id: 'provider-meter',
    component: PaceStrip,
  });
  // Slot configuration lives in the plugin's settings page.
  app.slots.settingsSection({
    id: 'slots',
    title: 'Slots',
    description: 'Each slot is one subscription. Expand a slot to change what it measures.',
    component: SlotSettingsSection,
  });
});
