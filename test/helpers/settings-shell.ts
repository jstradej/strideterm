import { mount } from "@vue/test-utils";
import { defineComponent, Fragment, h } from "vue";
import DialogOverlay from "../../src/components/dialogs/DialogOverlay.vue";
import SettingsDialog from "../../src/components/dialogs/SettingsDialog.vue";
import { useAppStore } from "../../src/stores/app.js";

/** Mirrors App's composition: SettingsDialog occupies the Settings base layer while
 * DialogOverlay renders nested modal layers above it. */
const SettingsShellHost = defineComponent({
  setup() {
    const store = useAppStore();
    return () => {
      const settingsLayer = store.dialogLayers.find((layer) => layer.name === "SettingsDialog");
      return h(Fragment, [...(settingsLayer ? [h(SettingsDialog, settingsLayer.props)] : []), h(DialogOverlay)]);
    };
  },
});

export function mountDialogShell(options: Parameters<typeof mount>[1] = {}) {
  return mount(SettingsShellHost, options);
}
