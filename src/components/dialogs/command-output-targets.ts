import type { WorkspaceState } from "../../../electron/shared/types/state.js";
import type { useAppStore } from "../../stores/app.js";
import { isPeerWindow } from "../../window-backend.js";
import { feedbackTargets } from "../workspace/browser-feedback.js";

export function commandOutputTargets(app: ReturnType<typeof useAppStore>, sessionId: string, workspaceId: string) {
  const ws: WorkspaceState | undefined = app.activeWorkspace;
  if (
    !ws ||
    ws.id !== workspaceId ||
    app.myActiveWorkspaceId !== workspaceId ||
    app.isRemoteTransport ||
    app.getApi()?.isRemote ||
    isPeerWindow()
  )
    return [];
  const source = ws.panels.find((panel) => workspaceId + ":" + panel.id === sessionId);
  if (!source || source.launch?.kind === "ssh" || source.sandboxShell || app.payload?.attention?.isolation?.[sessionId])
    return [];
  return feedbackTargets(
    ws,
    app.myActiveProfileId || "default",
    app.workspaceTabs,
    app.payload?.attention?.isolation,
  ).filter((item) => item.id !== sessionId);
}
