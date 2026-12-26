import { reactive } from "vue";

/** What coming back to the dashboard restores. Kept for this window, never stored. */
export const dashboardView = reactive({
  scrollTop: 0,
  expanded: {} as Record<string, boolean>,
  /** The detail panel the user opened: `undefined` = not chosen yet in this window, `null` = closed. */
  detail: undefined as string | null | undefined,
  /** "Customize" asks Settings › Appearance to start at the dashboard section. */
  revealSettings: false,
});
