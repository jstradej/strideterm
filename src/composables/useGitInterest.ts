import { useId, watch } from "vue";
import { useAppStore } from "../stores/app.js";

/** Watch a checkout on the host. Fetching Git detail is a separate, opt-in resource interest. */
export function useGitInterest(
  scope: "summary" | "detail",
  workspaceId: () => string,
  rootPath: () => string = () => "",
): void {
  const store = useAppStore();
  const viewId = `git-${scope === "summary" ? "header" : "pane"}-${crypto.randomUUID?.() ?? useId()}`;
  let generation = 0;
  // Watch scalar keys so repeated state broadcasts don't renew the subscription.
  watch(
    [workspaceId, rootPath],
    ([id, root], _, onCleanup) => {
      const gitInterest = store.getApi()?.gitInterest;
      if (!id || !gitInterest) return;
      const send = (active: boolean) => {
        void gitInterest({ viewId, workspaceId: id, rootPath: root, scope, active, generation: ++generation }).catch(
          () => {},
        );
      };
      send(true);
      onCleanup(() => send(false));
    },
    { immediate: true },
  );
}
