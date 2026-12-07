import { watch } from "vue";

import { useAppStore } from "../stores/app.js";
import { useNotificationStore } from "../stores/notifications.js";
import { isPeerWindow } from "../window-backend.js";
import { useRemoteConnection } from "./useRemoteConnection.js";

const DEDUPE_KEY = "tunnel-degraded";

// cloudflared keeps running after its connection dies, so the only signal is the runtime's
// `degraded` tunnel status. One Notification Center entry per transition into it; the dedupe key
// keeps a reload of the window from adding a second entry.
export function useTunnelHealthNotice(): void {
  // Only a window of this desktop can restart its tunnel; a browser, phone or peer window would be told to act where it cannot.
  if ((useAppStore().getApi?.() as { isRemote?: boolean } | undefined)?.isRemote || isPeerWindow()) return;
  const { tunnelDegraded, tunnel } = useRemoteConnection();
  const notifications = useNotificationStore();
  let toastId: string | null = null;

  watch(
    tunnelDegraded,
    (degraded) => {
      if (!degraded) {
        if (toastId !== null) notifications.dismissPersistentToast(toastId);
        toastId = null;
        return;
      }
      toastId = notifications.pushPersistentToast({
        kind: "warning",
        title: "Cloudflare tunnel stopped working",
        body: `${String(tunnel.value.error || "").trim() || "The public URL does not work."} Click to open Remote Access and restart the tunnel.`,
        action: "open-tunnel-settings",
        dedupeKey: DEDUPE_KEY,
      });
    },
    { immediate: true },
  );
}
