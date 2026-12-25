import { detectDesktopOs } from "../lib/desktop-os.js";
import { onMounted, onUnmounted } from "vue";
import { useAppStore } from "../stores/app.js";
import { useTerminalStore } from "../stores/terminal.js";
import { useNotificationStore } from "../stores/notifications.js";
import { rlog } from "../lib/renderer-log.js";
import { userFacingMessage } from "../lib/error-message.js";
import { shortcutTabDirection } from "../app/helpers.js";
import type { Transport } from "../transport.js";
import type { StatePayload } from "../../electron/shared/types/state.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

export function useKeyboardShortcuts(
  api: Transport,
  { onNewWorkspace, onQuickOpen }: { onNewWorkspace?: () => void; onQuickOpen?: () => void } = {},
) {
  const appStore = useAppStore();
  const termStore = useTerminalStore();
  const notifStore = useNotificationStore();

  // Registered directly as a raw `keydown` DOM listener, so a rejection from
  // any of the awaited actions below has nowhere useful to go — the browser
  // can't surface it, and it would otherwise fail silently mid-keystroke.
  // The try/catch wraps the whole handler (rather than each await site
  // individually) since the many early `return`s inside make per-site
  // wrapping far more invasive for the same result.
  async function handleKeydown(event: KeyboardEvent) {
    try {
      await handleKeydownInner(event);
    } catch (err) {
      const message = userFacingMessage(err, "Unknown error");
      rlog("error", "[keyboard-shortcut] handler failed", {
        key: event.key,
        code: event.code,
        error: message,
      });
      notifStore.showError("Keyboard shortcut failed", message);
    }
  }

  async function handleKeydownInner(event: KeyboardEvent) {
    if (event.target instanceof Element && event.target.closest("dialog[open]")) return;
    // The workspace stays mounted behind Settings. Its shortcuts must not restart a terminal,
    // close a tab or replace the settings draft while someone is editing it.
    if (appStore.dialogLayers[0]?.name === "SettingsDialog") {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && ["n", "r", "w"].includes(event.key.toLowerCase())) {
        event.preventDefault();
      }
      return;
    }

    // This listener runs during capture, before the Files pane can consume its own shortcuts.
    const target = event.target;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && target instanceof Element) {
      const key = event.key.toLowerCase();
      if (key === "n" && target.closest("[data-active-files]")) return;
      if (["r", "\\"].includes(key) && target.closest("[data-active-files] .fc")) return;
    }

    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const digitMatch = event.code?.match(/^Digit([1-9])$/);
      if (digitMatch) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const workspaces = appStore.filteredWorkspaces.filter((ws: AnyApi) => ws.kind !== "group");
        const index = parseInt(digitMatch[1], 10) - 1;
        if (index < workspaces.length) {
          await notifStore.visitWorkspace(workspaces[index].id, appStore.activateWorkspaceInGrid);
          termStore.focusActiveTerminal();
        }
        return;
      }
    }

    // Let Commander handle the original event, including when its filter has focus.
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "n") {
      if (event.metaKey && detectDesktopOs() === "macos") {
        if (appStore.dialogLayers.length || document.querySelector('[aria-modal="true"]')) return;
        const pane = document.querySelector("[data-active-files]");
        if (
          pane?.querySelector(".fc") &&
          (target === document.body ||
            target === pane ||
            (target instanceof Element &&
              (target.matches(".tab--active") ||
                (pane.contains(target) &&
                  target.closest(".fc, .file-toolbar") &&
                  !target.closest(".fct, .fce, .monaco-editor, .fcp__path-input, .fm-diff-inline")))))
        )
          return;
        if (!api.isRemote) {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (!event.repeat) appStore.openNewWindowModal();
          return;
        }
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!notifStore.pinned && !notifStore.panelOpen) {
        notifStore.togglePanel();
      }
      notifStore.requestFocus();
      return;
    }

    // Ctrl/Cmd+Shift+H — open or leave the dashboard. Shift+D belongs to Commander's compare.
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "h") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat || appStore.dialogLayers.length) return;
      if (appStore.dashboardOpen) appStore.dashboardOpen = false;
      else appStore.openDashboard();
      return;
    }

    if (appStore.dashboardOpen && swallowOnDashboard(event)) return;

    // Ctrl/Cmd+Shift+G — toggle workspace grid (enable cols with active workspace, or disable)
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "g") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (appStore.isGridVisible) {
        await appStore.disableWorkspaceGrid();
      } else {
        await appStore.enableWorkspaceGrid("grid");
      }
      return;
    }

    // Alt+1..4 — focus grid cell by index
    // Alt+Shift+1..4 — open picker for grid cell by index
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const digitMatch = event.code?.match(/^Digit([1-4])$/);
      if (digitMatch && appStore.isGridVisible) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const cellIndex = parseInt(digitMatch[1], 10) - 1;
        if (!event.shiftKey) {
          const grid = appStore.workspaceGrid;
          const wsId = grid?.cellWorkspaceIds?.[cellIndex];
          if (wsId) {
            await appStore.activateWorkspace(wsId);
            termStore.focusActiveTerminal();
          }
        }
        // Alt+Shift+1..4: open picker — handled by focusGridCellPicker event
        // (picker opens on the WorkspaceCell component; dispatch a custom event)
        if (event.shiftKey) {
          window.dispatchEvent(new CustomEvent("open-grid-cell-picker", { detail: { cellIndex } }));
        }
        return;
      }
    }

    // Ctrl+\ — cycle grid layouts when grid exists
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === "\\") {
      const grid = appStore.workspaceGrid;
      if (grid) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const layouts = ["cols", "rows", "grid", "top-split", "left-split"];
        const currentIdx = layouts.indexOf(grid.layout);
        const nextLayout = layouts[(currentIdx + 1) % layouts.length];
        await appStore.setGridLayout(nextLayout);
        return;
      }
    }

    if (!(event.ctrlKey || event.metaKey)) return;

    // Cmd/Ctrl+Shift+W — close the current window directly (multi-window only)
    if (event.shiftKey && event.key.toLowerCase() === "w" && appStore.myWindowId) {
      event.preventDefault();
      event.stopImmediatePropagation();
      (window as AnyApi).strideterm?.closeWindow?.();
      return;
    }

    // Cmd/Ctrl+W — cascade: close active tab → workspace → window
    if (!event.shiftKey && !event.altKey && event.key.toLowerCase() === "w") {
      const activeWs =
        (appStore.payload as AnyApi)?.workspace?.workspace || (appStore.payload as AnyApi)?.workspace?.project;
      const activeViewId = appStore.activeViewId;
      const panels: AnyApi[] = activeWs?.panels || [];
      if (activeWs && activeViewId && panels.length > 1) {
        // Multiple panels: close the active tab
        event.preventDefault();
        event.stopImmediatePropagation();
        appStore.closeTab(activeViewId);
        return;
      }
      if (appStore.myWindowId) {
        // Last panel (or no workspace): try to navigate away, else close window
        const others = appStore.filteredWorkspaces.filter(
          (ws: AnyApi) => ws.id !== activeWs?.id && ws.kind !== "group",
        );
        if (others.length > 0) {
          // Navigate to the next workspace in this profile
          event.preventDefault();
          event.stopImmediatePropagation();
          await appStore.activateWorkspaceInGrid(others[0].id);
          termStore.focusActiveTerminal();
        } else {
          // No workspaces left in this profile — close the window
          event.preventDefault();
          event.stopImmediatePropagation();
          (window as AnyApi).strideterm?.closeWindow?.();
        }
        return;
      }
      // Single window (no myWindowId) — fall through to browser default
    }

    if (event.key.toLowerCase() === "n") {
      event.preventDefault();
      onNewWorkspace?.();
      return;
    }

    if (event.key.toLowerCase() === "r" && appStore.activeSessionId) {
      event.preventDefault();
      const nextPayload = await api.restartTerminal(appStore.activeSessionId);
      appStore.adoptPayload(nextPayload as StatePayload);
      termStore.focusActiveTerminal();
      return;
    }

    const direction = shortcutTabDirection(event);
    if (direction !== 0) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.shiftKey) {
        // Ctrl/Cmd+Shift+PgUp/PgDown — switch workspace. Always cycles through
        // all workspaces sequentially; star filtering happens via display, not navigation.
        const all = (appStore.filteredWorkspaces as Array<{ id: string; starred?: boolean; kind?: string }>).filter(
          (ws) => ws.kind !== "group",
        );
        if (all.length < 2) return;
        const list = all;
        const activeId = appStore.myActiveWorkspaceId || null;
        const currentIdx = list.findIndex((ws) => ws.id === activeId);
        const target =
          currentIdx === -1
            ? direction > 0
              ? list[0]
              : list[list.length - 1]
            : list[(currentIdx + direction + list.length) % list.length];
        await notifStore.visitWorkspace(target.id, appStore.activateWorkspaceInGrid);
        termStore.focusActiveTerminal();
        return;
      }
      const tabs = appStore.workspaceTabs;
      if (tabs.length < 2) return;
      const currentIndex = tabs.findIndex((tab) => tab.id === appStore.activeViewId);
      const nextIndex = (currentIndex + direction + tabs.length) % tabs.length;
      await appStore.activateView(tabs[nextIndex].id);
      termStore.focusActiveTerminal();
    }
  }

  // The workspace is hidden behind the dashboard: nothing may close, restart or rearrange it unseen.
  // Workspace switching, new workspace and notifications work as usual and leave the dashboard.
  function swallowOnDashboard(event: KeyboardEvent): boolean {
    const command = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const closeTab = command && !event.shiftKey && !event.altKey && key === "w";
    const restart = command && !event.altKey && key === "r";
    const tabCycle = command && !event.shiftKey && shortcutTabDirection(event) !== 0;
    const grid =
      (command && !event.altKey && (event.shiftKey ? key === "g" : event.key === "\\")) ||
      (event.altKey && !command && /^Digit[1-4]$/.test(event.code));
    if (!closeTab && !restart && !tabCycle && !grid) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (closeTab && !appStore.dialogLayers.length) appStore.dashboardOpen = false;
    return true;
  }

  // Recognise two complete, unmodified taps. Never swallow terminal shortcuts
  // or OS/browser print. No timer is scheduled just to wait for the next key.
  let down = -Infinity;
  let lastTap = -Infinity;
  function resetControl() {
    down = lastTap = -Infinity;
  }
  function controlEvent(event: KeyboardEvent) {
    if (
      !onQuickOpen ||
      event.key !== "Control" ||
      event.repeat ||
      event.isComposing ||
      event.altKey ||
      event.shiftKey ||
      event.metaKey ||
      appStore.dialogLayers.length ||
      document.querySelector('dialog[open], [aria-modal="true"]')
    ) {
      resetControl();
      return;
    }
    const now = event.timeStamp;
    if (event.type === "keydown") {
      if (Number.isFinite(down)) resetControl();
      else down = now;
      return;
    }
    if (now - down > 300) {
      resetControl();
      return;
    }
    down = -Infinity;
    if (now - lastTap <= 400) {
      resetControl();
      onQuickOpen();
    } else lastTap = now;
  }

  onMounted(() => {
    window.addEventListener("keydown", handleKeydown, true);
    window.addEventListener("keydown", controlEvent, true);
    window.addEventListener("keyup", controlEvent, true);
    window.addEventListener("blur", resetControl);
    window.addEventListener("pointerdown", resetControl, true);
    window.addEventListener("wheel", resetControl, true);
  });

  onUnmounted(() => {
    window.removeEventListener("keydown", handleKeydown, true);
    window.removeEventListener("keydown", controlEvent, true);
    window.removeEventListener("keyup", controlEvent, true);
    window.removeEventListener("blur", resetControl);
    window.removeEventListener("pointerdown", resetControl, true);
    window.removeEventListener("wheel", resetControl, true);
  });
}
