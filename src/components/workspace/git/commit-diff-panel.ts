import { defineAsyncComponent } from "vue";
import DiffLoadingIndicator from "../../shared/DiffLoadingIndicator.vue";

/** One wrapper for the desktop and mobile layout, so switching between them does not show the loading state again. */
export const MonacoDiffPanel = defineAsyncComponent({
  loader: () => import("../../shared/MonacoDiffPanel.vue"),
  loadingComponent: DiffLoadingIndicator,
  delay: 0,
});
